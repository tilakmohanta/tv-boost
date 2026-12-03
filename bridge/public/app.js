'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  serial: localStorage.getItem('serial') || null,
  devices: [],
  view: null,
  packages: null,
  apps: null,
};

// ------------------------------------------------------------ API
async function api(path, body) {
  const opts = { headers: { 'X-TV-Boost': '1' } };
  if (body !== undefined) {
    opts.method = 'POST';
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try { res = await fetch(path, opts); } catch {
    throw new Error('Cannot reach the TV Boost app. Is Termux still running it?');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}
const q = (path) => `${path}?serial=${encodeURIComponent(state.serial || '')}`;

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), isErr ? 5000 : 2500);
}

async function busy(btn, fn) {
  btn && (btn.disabled = true);
  try { return await fn(); } catch (e) { toast(e.message, true); } finally { btn && (btn.disabled = false); }
}

// ------------------------------------------------------------ navigation
function go(view) {
  state.view = view;
  $$('.view').forEach((v) => (v.hidden = v.id !== `view-${view}`));
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.go === view));
  history.replaceState(null, '', `#${view}`);
  if (view === 'boost' && state.serial) loadStats();
  if (view === 'apps' && state.serial && !state.apps) loadApps();
}
$$('[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));

// ------------------------------------------------------------ devices
function connected() { return state.devices.find((d) => d.serial === state.serial && d.state === 'device'); }

function selectDevice(serial) {
  if (state.serial !== serial) { state.packages = null; state.apps = null; }
  state.serial = serial;
  serial ? localStorage.setItem('serial', serial) : localStorage.removeItem('serial');
  renderDevices();
}

function renderDevices() {
  const pill = $('#tvPill');
  const dev = state.devices.find((d) => d.serial === state.serial);
  pill.classList.toggle('on', dev?.state === 'device');
  pill.classList.toggle('wait', dev?.state === 'unauthorized');
  $('#tvName').textContent = dev ? (dev.model || dev.serial) + (dev.state === 'unauthorized' ? ' (allow on TV)' : '') : 'No TV';

  const list = $('#deviceList');
  if (!state.devices.length) { list.innerHTML = '<p class="muted">None yet.</p>'; return; }
  list.innerHTML = state.devices.map((d) => `
    <div class="item">
      <div class="grow">
        <div class="name">${esc(d.model || 'Android TV')}</div>
        <div class="sub">${esc(d.serial)}</div>
      </div>
      ${d.state === 'device'
        ? (d.serial === state.serial ? '<span class="badge good">In use</span>' : `<button class="btn small" data-use="${esc(d.serial)}">Use</button>`)
        : `<span class="badge warn">${d.state === 'unauthorized' ? 'Press Allow on TV' : esc(d.state)}</span>`}
      <button class="btn small ghost" data-disc="${esc(d.serial)}" aria-label="Disconnect">✕</button>
    </div>`).join('');
}

$('#deviceList').addEventListener('click', (e) => {
  const use = e.target.closest('[data-use]');
  const disc = e.target.closest('[data-disc]');
  if (use) { selectDevice(use.dataset.use); toast('Ready'); go('remote'); }
  if (disc) busy(disc, async () => {
    await api('/api/disconnect', { serial: disc.dataset.disc });
    if (state.serial === disc.dataset.disc) selectDevice(null);
    await refreshStatus();
  });
});

async function refreshStatus() {
  try {
    const s = await api('/api/status');
    $('#adbMissing').hidden = s.adb;
    if (!s.adb) $('#adbMissing').textContent = s.error;
    state.devices = s.devices;
    // Auto-select: keep current if still present, else first ready TV.
    if (!state.devices.some((d) => d.serial === state.serial)) {
      const first = state.devices.find((d) => d.state === 'device');
      selectDevice(first ? first.serial : state.serial);
    }
    renderDevices();
  } catch (e) {
    $('#tvPill').className = 'pill';
    $('#tvName').textContent = 'App offline';
  }
}

async function connect(address, btn) {
  return busy(btn, async () => {
    toast('Connecting… watch the TV screen');
    const r = await api('/api/connect', { address });
    localStorage.setItem('lastAddr', address);
    await refreshStatus();
    if (r.state === 'device') { selectDevice(r.serial); toast('Connected! 🎉'); go('remote'); }
    else if (r.state === 'unauthorized') { selectDevice(r.serial); toast(r.message); pollAuthorized(r.serial); }
    else toast(r.message, true);
  });
}

function pollAuthorized(serial, tries = 30) {
  setTimeout(async () => {
    await refreshStatus();
    const d = state.devices.find((x) => x.serial === serial);
    if (d?.state === 'device') { toast('Connected! 🎉'); go('remote'); }
    else if (tries > 0) pollAuthorized(serial, tries - 1);
  }, 2000);
}

$('#connectForm').addEventListener('submit', (e) => {
  e.preventDefault();
  connect($('#addr').value.trim(), e.submitter);
});
$('#addr').value = localStorage.getItem('lastAddr') || '';

$('#pairForm').addEventListener('submit', (e) => {
  e.preventDefault();
  busy(e.submitter, async () => {
    const r = await api('/api/pair', { address: $('#pairAddr').value.trim(), code: $('#pairCode').value.trim() });
    toast(r.message);
    $('#addr').value = $('#pairAddr').value.split(':')[0] + ':';
    $('#addr').focus();
  });
});

$('#scanBtn').addEventListener('click', (e) => busy(e.currentTarget, async () => {
  const box = $('#scanResults');
  box.innerHTML = '<p class="muted">Scanning your Wi-Fi… (about 10 seconds)</p>';
  const r = await api('/api/scan');
  if (!r.found.length) {
    box.innerHTML = `<p class="muted">No TV found${r.phoneIp ? ` on ${esc(r.phoneIp.replace(/\.\d+$/, '.x'))}` : ''}. Check debugging is on (step 1), or type the TV's IP below.</p>`;
    return;
  }
  box.innerHTML = r.found.map((f) => `
    <div class="item">
      <div class="grow"><div class="name">${esc(f.name)}</div><div class="sub">${esc(f.address)} · ${esc(f.kind.replace(/-/g, ' '))}</div></div>
      ${f.kind === 'pairing'
        ? `<button class="btn small" data-pair="${esc(f.address)}">Pair</button>`
        : `<button class="btn small primary" data-connect="${esc(f.address)}">Connect</button>`}
    </div>`).join('');
}));
$('#scanResults').addEventListener('click', (e) => {
  const c = e.target.closest('[data-connect]');
  const p = e.target.closest('[data-pair]');
  if (c) connect(c.dataset.connect, c);
  if (p) { $('#pairAddr').value = p.dataset.pair; $('details').open = true; $('#pairCode').focus(); }
});

// ------------------------------------------------------------ remote
function needTv() {
  if (connected()) return true;
  toast('Connect a TV first', true);
  go('setup');
  return false;
}

function sendKey(key, long = false) {
  if (!needTv()) return;
  navigator.vibrate?.(8);
  api('/api/key', { serial: state.serial, key, long }).catch((e) => toast(e.message, true));
}

$$('[data-key]').forEach((btn) => {
  let timer, repeat, longFired;
  const start = (e) => {
    e.preventDefault();
    btn.classList.add('pressed');
    longFired = false;
    if (btn.hasAttribute('data-repeat')) {
      sendKey(btn.dataset.key);
      timer = setTimeout(() => (repeat = setInterval(() => sendKey(btn.dataset.key), 140)), 400);
    } else {
      // OK / Home: long press sends a long-press key event (context menus).
      timer = setTimeout(() => { longFired = true; sendKey(btn.dataset.key, true); }, 600);
    }
  };
  const end = (e) => {
    if (!btn.classList.contains('pressed')) return;
    btn.classList.remove('pressed');
    clearTimeout(timer); clearInterval(repeat);
    if (!btn.hasAttribute('data-repeat') && !longFired && e.type !== 'pointerleave') sendKey(btn.dataset.key);
  };
  btn.addEventListener('pointerdown', start);
  btn.addEventListener('pointerup', end);
  btn.addEventListener('pointerleave', end);
  btn.addEventListener('pointercancel', end);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
});

const KEYMAP = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'ok', Escape: 'back', Backspace: 'back', h: 'home', ' ': 'playpause', '+': 'volup', '=': 'volup', '-': 'voldown', m: 'mute' };
document.addEventListener('keydown', (e) => {
  if (state.view !== 'remote' || e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey) return;
  const k = KEYMAP[e.key];
  if (k) { e.preventDefault(); sendKey(k); }
});

$('#typeForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#typeText').value;
  if (!text || !needTv()) return;
  busy(e.submitter, async () => {
    await api('/api/text', { serial: state.serial, text, submit: true });
    $('#typeText').value = '';
    toast('Sent');
  });
});

// ------------------------------------------------------------ boost
const mb = (kb) => (kb == null ? '?' : kb >= 1048576 ? `${(kb / 1048576).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);
function bar(pct) {
  const cls = pct > 85 ? 'high' : pct > 65 ? 'mid' : '';
  return `<div class="bar"><i class="${cls}" style="width:${Math.min(100, Math.max(2, pct)).toFixed(0)}%"></i></div>`;
}
function uptime(sec) {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600);
  return d ? `${d}d ${h}h` : `${h}h ${Math.floor((sec % 3600) / 60)}m`;
}

async function loadStats() {
  if (!connected()) { $('#stats').innerHTML = '<p class="muted">Connect a TV in Setup first.</p>'; return; }
  try {
    const s = await api(q('/api/stats'));
    $('#devTitle').textContent = `${s.manufacturer} ${s.model}`.trim() || 'TV health';
    const memUsed = s.memTotalKb && s.memAvailableKb != null ? (1 - s.memAvailableKb / s.memTotalKb) * 100 : 0;
    const diskUsed = s.storageTotalKb ? (s.storageUsedKb / s.storageTotalKb) * 100 : 0;
    const cpu = s.cores ? (s.load1 / s.cores) * 100 : 0;
    const animVal = s.animations.window;
    $('#stats').innerHTML = `
      <div class="stat"><div class="label">Memory free</div><div class="value">${mb(s.memAvailableKb)}</div><div class="muted">of ${mb(s.memTotalKb)}</div>${bar(memUsed)}</div>
      <div class="stat"><div class="label">Storage free</div><div class="value">${mb(s.storageFreeKb)}</div><div class="muted">of ${mb(s.storageTotalKb)}</div>${bar(diskUsed)}</div>
      <div class="stat"><div class="label">CPU load</div><div class="value">${s.load1.toFixed(1)}</div><div class="muted">${s.cores || '?'} cores</div>${bar(cpu)}</div>
      <div class="stat"><div class="label">On for</div><div class="value">${uptime(s.uptimeSec)}</div><div class="muted">Android ${esc(s.android)}</div>${bar(Math.min(100, (s.uptimeSec / (7 * 86400)) * 100))}</div>`;
    $$('#animSeg button').forEach((b) => b.classList.toggle('active', Number(b.dataset.scale) === animVal));
    if (diskUsed > 90) toast('Storage is almost full, which slows the TV a lot. Turn off or uninstall apps you don\'t use.', true);
  } catch (e) {
    $('#stats').innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
}
$('#refreshStats').addEventListener('click', loadStats);

$('#boostBtn').addEventListener('click', (e) => {
  if (!needTv()) return;
  const btn = e.currentTarget;
  btn.classList.add('busy'); btn.textContent = 'Boosting…';
  $('#boostLog').innerHTML = '';
  busy(btn, async () => {
    const r = await api('/api/boost', { serial: state.serial });
    $('#boostLog').innerHTML = r.log.map((l) => `<li>${esc(l)}</li>`).join('');
    toast(r.freedMb > 0 ? `Done! Freed ${r.freedMb} MB` : 'Done!');
    loadStats();
  }).finally(() => { btn.classList.remove('busy'); btn.textContent = '🚀 Boost now'; });
});

$('#animSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !needTv()) return;
  busy(b, async () => {
    const r = await api('/api/animations', { serial: state.serial, scale: Number(b.dataset.scale) });
    $$('#animSeg button').forEach((x) => x.classList.toggle('active', x === b));
    toast(r.message);
  });
});

$('#loadProcs').addEventListener('click', (e) => {
  if (!needTv()) return;
  $('#procs').innerHTML = '<p class="muted">Measuring… (a few seconds)</p>';
  busy(e.currentTarget, async () => {
    const { processes } = await api(q('/api/processes'));
    $('#procs').innerHTML = processes.map((p) => `
      <div class="item">
        <div class="grow"><div class="name">${esc(prettyName(p.pkg))}</div><div class="sub">${esc(p.name)}</div></div>
        <span class="badge">${mb(p.kb)}</span>
        ${p.stoppable ? `<button class="btn small" data-stop="${esc(p.pkg)}">Stop</button>` : ''}
      </div>`).join('') || '<p class="muted">Nothing to show.</p>';
  });
});
$('#procs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-stop]');
  if (b) busy(b, async () => { toast((await api('/api/stop-app', { serial: state.serial, pkg: b.dataset.stop })).message); b.closest('.item').remove(); });
});

async function loadPackages(btn) {
  if (!needTv()) return;
  $('#pkgs').innerHTML = '<p class="muted">Loading…</p>';
  await busy(btn, async () => {
    state.packages = (await api(q('/api/packages'))).packages;
    renderPackages();
  });
}
function renderPackages() {
  if (!state.packages) return;
  const f = $('#pkgFilter').value.trim().toLowerCase();
  const kind = $('#pkgKind').value;
  const rows = state.packages.filter((p) =>
    (!f || p.pkg.toLowerCase().includes(f) || prettyName(p.pkg).toLowerCase().includes(f)) &&
    (kind === 'all' || (kind === 'disabled' ? p.disabled : kind === 'system' ? p.system : !p.system)));
  $('#pkgs').innerHTML = rows.slice(0, 300).map((p) => `
    <div class="item">
      <div class="grow"><div class="name">${esc(prettyName(p.pkg))}</div><div class="sub">${esc(p.pkg)}</div></div>
      ${p.protected ? '<span class="badge" title="Core system app">🔒</span>'
        : p.disabled ? `<button class="btn small" data-enable="${esc(p.pkg)}">Turn on</button>`
        : `<button class="btn small danger" data-disable="${esc(p.pkg)}">Turn off</button>`}
    </div>`).join('') || '<p class="muted">No matches.</p>';
}
$('#loadPkgs').addEventListener('click', (e) => loadPackages(e.currentTarget));
$('#pkgFilter').addEventListener('input', renderPackages);
$('#pkgKind').addEventListener('change', renderPackages);
$('#pkgs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-enable],[data-disable]');
  if (!b) return;
  const enable = b.hasAttribute('data-enable');
  const pkg = b.dataset.enable || b.dataset.disable;
  if (!enable && !confirm(`Turn off "${prettyName(pkg)}"?\n\n${pkg}\n\nIt stops running and disappears from the TV. You can turn it back on here anytime.`)) return;
  busy(b, async () => {
    toast((await api('/api/package', { serial: state.serial, pkg, enable })).message);
    const p = state.packages.find((x) => x.pkg === pkg);
    if (p) p.disabled = !enable;
    state.apps = null;
    renderPackages();
  });
});

$('#rebootBtn').addEventListener('click', (e) => {
  if (!needTv() || !confirm('Restart the TV now?')) return;
  busy(e.currentTarget, async () => toast((await api('/api/reboot', { serial: state.serial })).message));
});

// ------------------------------------------------------------ apps
const KNOWN = {
  'com.netflix.ninja': 'Netflix', 'com.google.android.youtube.tv': 'YouTube', 'com.google.android.youtube.tvkids': 'YouTube Kids',
  'com.google.android.youtube.tvmusic': 'YouTube Music', 'com.amazon.amazonvideo.livingroom': 'Prime Video', 'com.disney.disneyplus': 'Disney+',
  'in.startv.hotstar': 'JioHotstar', 'com.jio.media.stb.ondemand': 'JioCinema', 'com.spotify.tv.android': 'Spotify', 'com.hbo.hbonow': 'Max',
  'com.wbd.stream': 'Max', 'com.android.vending': 'Play Store', 'com.google.android.apps.tv.launcherx': 'Google TV Home',
  'com.android.tv.settings': 'Settings', 'com.plexapp.android': 'Plex', 'org.xbmc.kodi': 'Kodi', 'com.apple.atve.androidtv.appletv': 'Apple TV',
  'com.google.android.tv': 'Live Channels', 'com.android.chrome': 'Chrome', 'com.sonyliv': 'Sony LIV', 'com.graymatrix.did': 'ZEE5',
  'com.mxtech.videoplayer.television': 'MX Player', 'com.google.android.play.games': 'Play Games', 'com.google.android.katniss': 'Google Assistant',
};
function prettyName(pkg) {
  if (KNOWN[pkg]) return KNOWN[pkg];
  const parts = pkg.split('.').filter((p) => !/^(com|org|net|in|tv|android|app|apps|google|leanback|androidtv|atv|mobile|ninja|livingroom)$/i.test(p));
  const w = parts[parts.length - 1] || pkg.split('.').pop();
  return w.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\b\w/g, (c) => c.toUpperCase());
}
function hue(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }

async function loadApps(btn) {
  if (!connected()) return;
  $('#apps').innerHTML = '<p class="muted">Loading apps…</p>';
  await busy(btn, async () => {
    state.apps = (await api(q('/api/apps'))).apps;
    renderApps();
  });
}
function renderApps() {
  if (!state.apps) return;
  const f = $('#appFilter').value.trim().toLowerCase();
  const fav = JSON.parse(localStorage.getItem('favApps') || '{}');
  const rows = state.apps
    .filter((p) => !f || p.toLowerCase().includes(f) || prettyName(p).toLowerCase().includes(f))
    .sort((a, b) => (fav[b] || 0) - (fav[a] || 0) || prettyName(a).localeCompare(prettyName(b)));
  $('#apps').innerHTML = rows.map((p) => {
    const n = prettyName(p);
    return `<button class="app" data-launch="${esc(p)}">
      <span class="ico" style="background:hsl(${hue(p)} 55% 42%)">${esc(n.charAt(0))}</span>
      <span class="name">${esc(n)}</span><span class="sub">${esc(p)}</span></button>`;
  }).join('') || '<p class="muted">No apps found.</p>';
}
$('#loadApps').addEventListener('click', (e) => loadApps(e.currentTarget));
$('#appFilter').addEventListener('input', renderApps);
$('#apps').addEventListener('click', (e) => {
  const b = e.target.closest('[data-launch]');
  if (!b || !needTv()) return;
  const pkg = b.dataset.launch;
  busy(b, async () => {
    await api('/api/launch', { serial: state.serial, pkg });
    const fav = JSON.parse(localStorage.getItem('favApps') || '{}');
    fav[pkg] = (fav[pkg] || 0) + 1;
    localStorage.setItem('favApps', JSON.stringify(fav));
    toast(`Opening ${prettyName(pkg)}`);
  });
});

// ------------------------------------------------------------ boot
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

(async () => {
  await refreshStatus();
  const wanted = location.hash.slice(1);
  go(['remote', 'boost', 'apps', 'setup'].includes(wanted) ? wanted : connected() ? 'remote' : 'setup');
  setInterval(() => document.visibilityState === 'visible' && refreshStatus(), 5000);
  // Reconnect automatically to the last TV after a restart of the app/TV.
  const last = localStorage.getItem('lastAddr');
  if (!connected() && last) api('/api/connect', { address: last }).then(refreshStatus).catch(() => {});
})();
