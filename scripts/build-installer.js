#!/usr/bin/env node
// Builds dist/install.sh: a single self-contained Termux installer with the
// bridge + PWA embedded, so it can be hosted anywhere (GitHub, Gist, Vercel...).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const tgz = execFileSync('tar', ['-czf', '-', '--exclude', '.DS_Store', '-C', root, 'bridge'], {
  env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 64 * 1024 * 1024,
});
const b64 = tgz.toString('base64').match(/.{1,76}/g).join('\n');
const out = fs.readFileSync(path.join(__dirname, 'install.template.sh'), 'utf8')
  .replace('@@PAYLOAD@@', () => b64)
  .replace('@@VERSION@@', `v${pkg.version}`);
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist', 'install.sh'), out, { mode: 0o755 });
// Landing page served next to the installer (Vercel output directory = dist/)
fs.cpSync(path.join(root, 'site'), path.join(root, 'dist'), { recursive: true });
console.log(`dist/install.sh written (${(out.length / 1024).toFixed(0)} KB)`);
