#!/usr/bin/env node
// TV Boost bridge: a tiny zero-dependency HTTP server that drives an
// Android / Google TV over ADB and serves the TV Boost PWA.
// Runs on the same Wi-Fi as the TV (Termux on Android, or macOS/Linux/Windows).
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const dgram = require('dgram');
const os = require('os');
const { execFile, spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 8765;
const HOST = '127.0.0.1'; // localhost only: nobody else on the network can reach the bridge
const ADB = process.env.ADB_PATH || 'adb';
const PUBLIC = path.join(__dirname, 'public');
const IS_TERMUX = (process.env.PREFIX || '').includes('com.termux');

// ---------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function adb(args, { timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(ADB, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') {
          return reject(new HttpError(500, IS_TERMUX
            ? 'adb is missing. In Termux run: pkg install android-tools'
            : 'adb is missing. Install Android platform-tools (macOS: brew install android-platform-tools).'));
        }
        if (err.killed) return reject(new HttpError(504, 'The TV took too long to answer.'));
        const msg = String(stderr || stdout || err.message).trim();
        return reject(new HttpError(502, msg || 'adb command failed'));
      }
      resolve(String(stdout));
    });
  });
}

const shell = (serial, cmd, opts) => adb(['-s', serial, 'shell', cmd], opts);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SERIAL_RE = /^[A-Za-z0-9._:\-]{1,80}$/;
const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const HOST_RE = /^(\d{1,3}\.){3}\d{1,3}$|^[A-Za-z0-9][A-Za-z0-9.\-]{0,252}$/;

function checkPkg(pkg) {
  if (typeof pkg !== 'string' || !PKG_RE.test(pkg) || pkg.length > 200) throw new HttpError(400, 'Invalid package name');
  return pkg;
}

function parseHostPort(input, defaultPort) {
  if (typeof input !== 'string') throw new HttpError(400, 'Enter the TV address');
  const m = input.trim().match(/^([^:\s]+)(?::(\d{1,5}))?$/);
  if (!m || !HOST_RE.test(m[1])) throw new HttpError(400, 'That does not look like an IP address, e.g. 192.168.1.40');
  const port = Number(m[2] || defaultPort);
  if (!port || port > 65535) throw new HttpError(400, 'Invalid port');
  return `${m[1]}:${port}`;
}

// ---------------------------------------------------------------- devices

async function listDevices() {
  const out = await adb(['devices', '-l'], { timeout: 10000 });
  return out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean).map((line) => {
    const [serial, state, ...rest] = line.split(/\s+/);
    const props = Object.fromEntries(rest.map((p) => p.split(':')).filter((p) => p.length === 2));
    return { serial, state, model: (props.model || '').replace(/_/g, ' '), network: serial.includes(':') || serial.includes('._adb') };
  });
}

async function requireDevice(serial) {
  if (typeof serial !== 'string' || !SERIAL_RE.test(serial)) throw new HttpError(400, 'Pick a TV first');
  const dev = (await listDevices()).find((d) => d.serial === serial);
  if (!dev) throw new HttpError(404, 'That TV is no longer connected. Reconnect it in Setup.');
  if (dev.state === 'unauthorized') throw new HttpError(409, 'Press "Allow" on the TV screen to approve this phone, then try again.');
  if (dev.state !== 'device') throw new HttpError(409, `TV is ${dev.state}. Reconnect it in Setup.`);
  return serial;
}

// A persistent `adb shell` per TV so remote key presses don't pay
// process-startup cost on every tap.
const sessions = new Map();
function fire(serial, cmd) {
  let s = sessions.get(serial);
  if (!s || s.exitCode !== null || s.killed) {
    s = spawn(ADB, ['-s', serial, 'shell'], { stdio: ['pipe', 'ignore', 'ignore'] });
    s.on('exit', () => sessions.get(serial) === s && sessions.delete(serial));
    s.on('error', () => sessions.get(serial) === s && sessions.delete(serial));
    s.stdin.on('error', () => {});
    sessions.set(serial, s);
  }
  s.stdin.write(cmd + '\n');
}

// ---------------------------------------------------------------- remote

const KEYS = {
  power: 26, sleep: 223, wakeup: 224, home: 3, back: 4, menu: 82, settings: 176,
  up: 19, down: 20, left: 21, right: 22, ok: 23, enter: 66, del: 67,
  volup: 24, voldown: 25, mute: 164, chup: 166, chdown: 167,
  playpause: 85, play: 126, pause: 127, stop: 86, next: 87, prev: 88, ff: 90, rew: 89,
  search: 84, assist: 219, input: 178, info: 165, guide: 172, captions: 175, apps: 284,
};

function escapeText(text) {
  // `input text` uses %s for spaces; single-quote everything else for the device shell.
  const t = text.replace(/[\r\n\t]+/g, ' ').replace(/ /g, '%s');
  return `'${t.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------- TV health

async function memAvailableKb(serial) {
  const out = await shell(serial, 'grep MemAvailable /proc/meminfo');
  const m = out.match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

async function getStats(serial) {
  const out = await shell(serial, [
    'echo @@INFO', 'getprop ro.product.manufacturer', 'getprop ro.product.model', 'getprop ro.build.version.release', 'getprop ro.build.version.sdk',
    'echo @@MEM', 'grep -E "MemTotal|MemAvailable" /proc/meminfo',
    'echo @@DF', 'df -k /data 2>/dev/null | tail -n 1',
    'echo @@ANIM', 'settings get global window_animation_scale', 'settings get global transition_animation_scale', 'settings get global animator_duration_scale',
    'echo @@UP', 'cat /proc/uptime',
    'echo @@CPU', 'cat /proc/loadavg', 'nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo',
  ].join('; '));
  const sec = {};
  let cur = null;
  for (const line of out.split('\n')) {
    const m = line.match(/^@@(\w+)/);
    if (m) { cur = m[1]; sec[cur] = []; } else if (cur && line.trim()) sec[cur].push(line.trim());
  }
  const kb = (name) => { const l = (sec.MEM || []).find((x) => x.startsWith(name)); return l ? Number(l.match(/(\d+)/)[1]) : null; };
  const df = (sec.DF && sec.DF[0] || '').split(/\s+/);
  // df -k: Filesystem 1K-blocks Used Available Use% Mounted
  const nums = df.filter((x) => /^\d+$/.test(x)).map(Number);
  const anim = (sec.ANIM || []).map((v) => (v === 'null' || v === '' ? 1 : Number(v)));
  const [info = []] = [sec.INFO];
  const load = (sec.CPU && sec.CPU[0] || '').split(' ').map(Number);
  return {
    manufacturer: info[0] || '', model: info[1] || '', android: info[2] || '', sdk: Number(info[3]) || null,
    memTotalKb: kb('MemTotal'), memAvailableKb: kb('MemAvailable'),
    storageTotalKb: nums[0] || null, storageUsedKb: nums[1] || null, storageFreeKb: nums[2] || null,
    animations: { window: anim[0] ?? 1, transition: anim[1] ?? 1, animator: anim[2] ?? 1 },
    uptimeSec: Math.round(Number((sec.UP && sec.UP[0] || '0').split(' ')[0])),
    load1: load[0] || 0, cores: Number(sec.CPU && sec.CPU[1]) || null,
  };
}

async function foregroundPkg(serial) {
  const out = await shell(serial, 'dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity|ResumedActivity" | head -n 1');
  const m = out.match(/([A-Za-z0-9_.]+)\/[A-Za-z0-9_.$]+/);
  return m ? m[1] : null;
}

async function listPkgs(serial, flag) {
  const out = await shell(serial, `pm list packages ${flag}`.trim());
  return out.split('\n').map((l) => l.replace(/^package:/, '').trim()).filter((p) => PKG_RE.test(p));
}

async function topProcesses(serial) {
  const [out, user] = await Promise.all([shell(serial, 'dumpsys meminfo', { timeout: 30000 }), listPkgs(serial, '-3')]);
  const userSet = new Set(user);
  const lines = out.split('\n');
  const start = lines.findIndex((l) => /Total (PSS|RSS) by process/.test(l));
  const procs = [];
  for (let i = start + 1; start >= 0 && i < lines.length; i++) {
    const m = lines[i].match(/^\s*([\d,]+)K:\s+(\S+)\s+\(pid\s+(\d+)/);
    if (!m) { if (procs.length) break; continue; }
    const name = m[2];
    const pkg = name.split(':')[0];
    procs.push({ name, pkg, kb: Number(m[1].replace(/,/g, '')), pid: Number(m[3]), stoppable: userSet.has(pkg) });
  }
  return procs.slice(0, 12);
}

// Packages that must never be disabled: doing so can leave the TV without a
// home screen, settings, keyboard or Google services.
const PROTECTED_RE = /^(android|com\.android\.(systemui|settings|shell|phone|packageinstaller|permissioncontroller|providers\..+|inputdevices|networkstack.*|wifi.*|bluetooth|externalstorage|keychain|location.*|se|server\..+|tv\.settings)|com\.google\.android\.(gms|gsf|packageinstaller|permissioncontroller|tv\.remote\.service|tvlauncher|leanbacklauncher|apps\.tv\.launcherx|tungsten\.setupwraith|tvsetup|apps\.tv\.dreamx|networkstack.*|ext\..+|modulemetadata|webview|trichromelibrary)|com\.google\.android\.inputmethod.*|.*\.launcher.*|.*launcher$|.*inputmethod.*|.*keyboard.*|.*\.setupwizard.*|.*\.tvsettings.*|.*\.systemui.*)$/i;
const isProtected = (pkg) => PROTECTED_RE.test(pkg);

async function packageOverview(serial) {
  const [all, system, user, disabled] = await Promise.all([
    listPkgs(serial, ''), listPkgs(serial, '-s'), listPkgs(serial, '-3'), listPkgs(serial, '-d'),
  ]);
  const sys = new Set(system); const dis = new Set(disabled); const usr = new Set(user);
  return all.sort().map((pkg) => ({
    pkg, system: sys.has(pkg) && !usr.has(pkg), disabled: dis.has(pkg), protected: isProtected(pkg),
  }));
}

async function launchableApps(serial) {
  const found = new Set();
  for (const cat of ['android.intent.category.LEANBACK_LAUNCHER', 'android.intent.category.LAUNCHER']) {
    try {
      const out = await shell(serial, `cmd package query-activities --brief -a android.intent.action.MAIN -c ${cat}`);
      for (const m of out.matchAll(/([A-Za-z][A-Za-z0-9_.]+)\/[A-Za-z0-9_.$]+/g)) found.add(m[1]);
      for (const m of out.matchAll(/packageName=([A-Za-z0-9_.]+)/g)) found.add(m[1]);
    } catch { /* older Android: fall through */ }
    if (found.size) break;
  }
  if (!found.size) for (const p of await listPkgs(serial, '-3')) found.add(p);
  const disabled = new Set(await listPkgs(serial, '-d'));
  return [...found].filter((p) => PKG_RE.test(p) && !disabled.has(p)).sort();
}

async function boost(serial) {
  const log = [];
  const before = await memAvailableKb(serial);
  const [user, fg, ime] = await Promise.all([
    listPkgs(serial, '-3'),
    foregroundPkg(serial).catch(() => null),
    shell(serial, 'settings get secure default_input_method').then((s) => s.trim().split('/')[0]).catch(() => null),
  ]);
  const ps = await shell(serial, 'ps -A -o NAME 2>/dev/null || ps');
  const running = new Set(ps.split('\n').map((l) => l.trim().split(/\s+/).pop().split(':')[0]));
  const keep = new Set([fg, ime].filter(Boolean));
  const toStop = user.filter((p) => running.has(p) && !keep.has(p) && !isProtected(p));
  if (toStop.length) {
    await shell(serial, toStop.map((p) => `am force-stop ${p}`).join('; '), { timeout: 60000 });
    log.push(`Closed ${toStop.length} background app${toStop.length > 1 ? 's' : ''}: ${toStop.join(', ')}`);
  } else log.push('No background apps were running.');
  if (fg) log.push(`Kept the app on screen open: ${fg}`);
  await shell(serial, 'am kill-all');
  log.push('Asked Android to drop cached background processes.');
  try {
    await shell(serial, 'pm trim-caches 999G', { timeout: 60000 });
    log.push('Cleared app caches.');
  } catch (e) { log.push(`Could not clear caches (${e.message}).`); }
  await sleep(2000);
  const after = await memAvailableKb(serial);
  const freedMb = before && after ? Math.round((after - before) / 1024) : null;
  if (freedMb !== null) log.push(freedMb > 0 ? `Freed about ${freedMb} MB of memory.` : 'Memory was already in good shape.');
  return { log, beforeKb: before, afterKb: after, freedMb, stopped: toStop };
}

// ---------------------------------------------------------------- discovery

function localIPv4() {
  // os.networkInterfaces() is blocked on newer Android (Termux), so ask the
  // kernel which source address it would use. No packet is sent.
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const done = (ip) => { try { sock.close(); } catch {} resolve(ip); };
    sock.on('error', () => done(fallbackIPv4()));
    sock.connect(53, '192.0.2.1', () => {
      try { done(sock.address().address); } catch { done(fallbackIPv4()); }
    });
  });
}
function fallbackIPv4() {
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  } catch {}
  return null;
}

function probe(ip, port, timeout = 600) {
  return new Promise((resolve) => {
    const s = net.connect({ host: ip, port });
    const end = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeout, () => end(false));
    s.once('connect', () => end(true));
    s.once('error', () => end(false));
  });
}

async function scan() {
  const ip = await localIPv4();
  const results = [];
  // 1) mDNS: Android 11+ "Wireless debugging" advertises itself.
  try {
    const out = await adb(['mdns', 'services'], { timeout: 4000 });
    for (const line of out.split('\n')) {
      const m = line.match(/^(\S+)\s+(_adb[-\w]*\._tcp)\S*\s+(\d+\.\d+\.\d+\.\d+):(\d+)/);
      if (m) results.push({ address: `${m[3]}:${m[4]}`, name: m[1], kind: m[2].includes('pairing') ? 'pairing' : 'wireless-debugging' });
    }
  } catch {}
  // 2) Classic network debugging on port 5555 across the /24.
  if (ip && /^(10|172|192)\./.test(ip)) {
    const base = ip.split('.').slice(0, 3).join('.');
    const hosts = Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`).filter((h) => h !== ip);
    let idx = 0;
    const worker = async () => {
      while (idx < hosts.length) {
        const h = hosts[idx++];
        if (await probe(h, 5555)) results.push({ address: `${h}:5555`, name: h, kind: 'network-debugging' });
      }
    };
    await Promise.all(Array.from({ length: 64 }, worker));
  }
  return { phoneIp: ip, found: results };
}

// ---------------------------------------------------------------- API

const routes = {
  'GET /api/status': async () => {
    try {
      const devices = await listDevices();
      return { adb: true, devices };
    } catch (e) {
      return { adb: false, error: e.message, devices: [] };
    }
  },
  'GET /api/scan': () => scan(),
  'POST /api/connect': async (b) => {
    const target = parseHostPort(b.address, 5555);
    const out = (await adb(['connect', target], { timeout: 15000 })).trim();
    if (/unable|failed|cannot|refused|no route/i.test(out)) {
      throw new HttpError(502, `${out}. Check the IP, and that Network/USB debugging is on in the TV's Developer options.`);
    }
    for (let i = 0; i < 10; i++) {
      const d = (await listDevices()).find((x) => x.serial === target);
      if (d && d.state === 'device') return { serial: target, state: 'device', message: 'Connected.' };
      if (d && d.state === 'unauthorized') return { serial: target, state: 'unauthorized', message: 'Look at the TV: tick "Always allow" and press Allow.' };
      await sleep(400);
    }
    return { serial: target, state: 'unknown', message: out };
  },
  'POST /api/pair': async (b) => {
    const target = parseHostPort(b.address, 0);
    const code = String(b.code || '').trim();
    if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'The pairing code is the 6 digits shown on the TV.');
    const out = (await adb(['pair', target, code], { timeout: 20000 })).trim();
    if (!/success/i.test(out)) throw new HttpError(502, out || 'Pairing failed');
    return { message: 'Paired! Now connect using the IP address & port shown under "Wireless debugging" (not the pairing port).' };
  },
  'POST /api/disconnect': async (b) => {
    if (!SERIAL_RE.test(String(b.serial || ''))) throw new HttpError(400, 'Invalid TV');
    sessions.get(b.serial)?.kill();
    return { message: (await adb(['disconnect', b.serial])).trim() };
  },
  'POST /api/key': async (b) => {
    const code = KEYS[b.key];
    if (!code) throw new HttpError(400, 'Unknown key');
    const serial = await requireDevice(b.serial);
    fire(serial, `input keyevent ${b.long ? '--longpress ' : ''}${code}`);
    return { ok: true };
  },
  'POST /api/text': async (b) => {
    const text = String(b.text || '');
    if (!text || text.length > 500) throw new HttpError(400, 'Type 1 to 500 characters');
    const serial = await requireDevice(b.serial);
    fire(serial, `input text ${escapeText(text)}`);
    if (b.submit) fire(serial, `input keyevent ${KEYS.enter}`);
    return { ok: true };
  },
  'GET /api/stats': async (_, q) => getStats(await requireDevice(q.get('serial'))),
  'GET /api/processes': async (_, q) => ({ processes: await topProcesses(await requireDevice(q.get('serial'))) }),
  'GET /api/apps': async (_, q) => ({ apps: await launchableApps(await requireDevice(q.get('serial'))) }),
  'GET /api/packages': async (_, q) => ({ packages: await packageOverview(await requireDevice(q.get('serial'))) }),
  'POST /api/launch': async (b) => {
    const serial = await requireDevice(b.serial); const pkg = checkPkg(b.pkg);
    let out = await shell(serial, `monkey -p ${pkg} -c android.intent.category.LEANBACK_LAUNCHER 1 2>&1`);
    if (/No activities found/i.test(out)) out = await shell(serial, `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 2>&1`);
    if (/No activities found/i.test(out)) throw new HttpError(422, 'This app cannot be opened from the home screen.');
    return { ok: true };
  },
  'POST /api/stop-app': async (b) => {
    const serial = await requireDevice(b.serial); const pkg = checkPkg(b.pkg);
    if (isProtected(pkg)) throw new HttpError(403, 'That is a core system app, so it is left running.');
    await shell(serial, `am force-stop ${pkg}`);
    return { message: `Stopped ${pkg}` };
  },
  'POST /api/boost': async (b) => boost(await requireDevice(b.serial)),
  'POST /api/animations': async (b) => {
    const serial = await requireDevice(b.serial);
    const scale = Number(b.scale);
    if (![0, 0.5, 1].includes(scale)) throw new HttpError(400, 'Scale must be 0, 0.5 or 1');
    await shell(serial, ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']
      .map((k) => `settings put global ${k} ${scale}`).join('; '));
    return { message: scale === 0 ? 'Animations off: menus open instantly.' : scale === 0.5 ? 'Animations 2× faster.' : 'Animations back to normal.' };
  },
  'POST /api/package': async (b) => {
    const serial = await requireDevice(b.serial); const pkg = checkPkg(b.pkg);
    if (b.enable) {
      const out = await shell(serial, `pm enable --user 0 ${pkg} 2>&1 || pm enable ${pkg} 2>&1`);
      return { message: out.trim() || `Re-enabled ${pkg}` };
    }
    if (isProtected(pkg)) throw new HttpError(403, 'Core system app: disabling it could break the TV, so it is locked.');
    const out = await shell(serial, `pm disable-user --user 0 ${pkg} 2>&1`);
    if (!/disabled/i.test(out)) throw new HttpError(502, out.trim() || 'The TV refused to disable this app');
    return { message: `Disabled ${pkg}. You can turn it back on anytime.` };
  },
  'POST /api/reboot': async (b) => {
    const serial = await requireDevice(b.serial);
    sessions.get(serial)?.kill();
    await adb(['-s', serial, 'reboot'], { timeout: 15000 }).catch(() => {});
    return { message: 'Restarting the TV. Reconnect in about a minute.' };
  },
};

// ---------------------------------------------------------------- HTTP

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json' });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 16 * 1024) { reject(new HttpError(413, 'Too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { reject(new HttpError(400, 'Bad JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Only answer requests addressed to localhost (blocks DNS-rebinding).
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return send(res, 403, 'Forbidden');

  if (url.pathname.startsWith('/api/')) {
    // Custom header forces a CORS preflight that we never approve, so other
    // websites open in the same browser cannot drive the TV.
    if (req.headers['x-tv-boost'] !== '1') return json(res, 403, { error: 'Forbidden' });
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return json(res, 404, { error: 'Not found' });
    try {
      const body = req.method === 'POST' ? await readBody(req) : {};
      json(res, 200, await handler(body, url.searchParams));
    } catch (e) {
      json(res, e.status || 500, { error: e.message || 'Something went wrong' });
    }
    return;
  }

  // Static files
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' };
    if (rel === '/sw.js') headers['Service-Worker-Allowed'] = '/';
    send(res, 200, data, headers);
  });
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`TV Boost is already running at http://localhost:${PORT}`);
    openBrowser();
    process.exit(0);
  }
  throw e;
});

function openBrowser() {
  if (process.argv.includes('--no-open')) return;
  const url = `http://localhost:${PORT}`;
  const cmd = IS_TERMUX ? 'termux-open-url' : process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try { spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
}

server.listen(PORT, HOST, () => {
  console.log('\n  📺  TV Boost is running');
  console.log(`      Open http://localhost:${PORT} in Chrome on this ${IS_TERMUX ? 'phone' : 'computer'}.`);
  console.log('      Keep this window open while you use it. Press Ctrl+C to stop.\n');
  adb(['start-server'], { timeout: 15000 }).catch((e) => console.log(`  ⚠️  ${e.message}\n`));
  openBrowser();
});

process.on('SIGINT', () => { for (const s of sessions.values()) s.kill(); process.exit(0); });
