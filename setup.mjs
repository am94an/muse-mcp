#!/usr/bin/env node
// One-action installer: dependencies, browser, both harness configs, then the one-time login.
// It never edits a config file it cannot parse: it writes the block beside the file and says where.
// Usage: node setup.mjs [--no-install] [--no-login] [--home <dir>]   (flags are for testing)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
};
const HOME = value('--home') || os.homedir();
const NODE = process.execPath;
const PROFILE = path.join(ROOT, 'browser-profile');

const line = (s = '') => console.log(s);
const ok = (s) => console.log(`  ok    ${s}`);
const warn = (s) => console.log(`  note  ${s}`);

const env = {
  MUSE_USER_DATA_DIR: PROFILE,
  MUSE_CHAT_URL: 'https://muse.ai/',
  MUSE_HEADLESS: 'false',
  MUSE_TIMEOUT_MS: '180000',
};
const serverBlock = {
  command: NODE,
  args: [path.join(ROOT, 'server.js')],
  cwd: ROOT,
  env,
  timeout: 240,
  idle_timeout_seconds: 900,
};
const opencodeBlock = {
  type: 'local',
  command: [NODE, path.join(ROOT, 'server.js')],
  cwd: ROOT,
  environment: env,
  codemode: false,
};

line('');
line('Muse for Hermes and OpenCode - setup');
line(`  folder  ${ROOT}`);
line('');

// 1. Dependencies and the browser Playwright drives.
if (flag('--no-install')) {
  warn('skipped npm install and browser download (--no-install)');
} else {
  for (const [label, cmd, cmdArgs] of [
    ['dependencies', 'npm', ['install', '--no-audit', '--no-fund']],
    ['Chromium for Playwright', 'npx', ['playwright', 'install', 'chromium']],
  ]) {
    line(`Installing ${label}...`);
    const run = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit', shell: true });
    if (run.status !== 0) {
      line('');
      line(`Install failed at "${label}". The output above says why. Nothing else was changed.`);
      process.exit(1);
    }
    ok(label);
  }
}

// 2. Hermes: merge mcp_servers.muse into ~/.hermes/config.yaml.
function setupHermes() {
  const file = path.join(HOME, '.hermes', 'config.yaml');
  if (!fs.existsSync(file)) {
    warn(`Hermes: no config at ${file} yet, so nothing was written.`);
    warn('        Start Hermes once (it creates that file), then run this setup again.');
    return;
  }
  const original = fs.readFileSync(file, 'utf8');
  let doc;
  try {
    doc = YAML.parseDocument(original);
    if (doc.errors && doc.errors.length) throw new Error(doc.errors[0].message);
  } catch (err) {
    const side = path.join(HOME, '.hermes', 'muse-block.yaml');
    fs.writeFileSync(side, YAML.stringify({ mcp_servers: { muse: serverBlock } }));
    warn(`Hermes: could not read ${file} safely (${err.message}).`);
    warn(`        Nothing there was changed. Paste ${side} under mcp_servers: yourself.`);
    return;
  }
  doc.setIn(['mcp_servers', 'muse'], serverBlock);
  const backup = `${file}.before-muse`;
  fs.copyFileSync(file, backup);
  fs.writeFileSync(file, doc.toString());
  ok(`Hermes: mcp_servers.muse written to ${file} (backup ${path.basename(backup)})`);
}

// 3. OpenCode: merge mcp.servers.muse into opencode.json.
function setupOpenCode() {
  const candidates = [
    path.join(process.cwd(), 'opencode.json'),
    path.join(HOME, '.config', 'opencode', 'opencode.json'),
    path.join(HOME, '.config', 'opencode', 'opencode.jsonc'),
  ];
  const file = candidates.find((p) => fs.existsSync(p));
  if (!file) {
    warn('OpenCode: no opencode.json found in this folder or in ~/.config/opencode.');
    warn('          Nothing was written. Paste examples/opencode.json into yours.');
    return;
  }
  const original = fs.readFileSync(file, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(original);
  } catch (err) {
    const side = `${file}.muse-block.json`;
    fs.writeFileSync(side, `${JSON.stringify({ mcp: { servers: { muse: opencodeBlock } } }, null, 2)}\n`);
    warn(`OpenCode: could not read ${file} as JSON (${err.message}).`);
    warn(`          Nothing there was changed. Paste ${side} into it yourself.`);
    return;
  }
  parsed.mcp = parsed.mcp && typeof parsed.mcp === 'object' ? parsed.mcp : {};
  parsed.mcp.servers = parsed.mcp.servers && typeof parsed.mcp.servers === 'object' ? parsed.mcp.servers : {};
  parsed.mcp.servers.muse = opencodeBlock;
  const backup = `${file}.before-muse`;
  fs.copyFileSync(file, backup);
  fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
  ok(`OpenCode: mcp.servers.muse written to ${file} (backup ${path.basename(backup)})`);
}

line('');
setupHermes();
setupOpenCode();
line('');

// 4. The one-time login, in the same persistent profile the harnesses will use.
if (flag('--no-login')) {
  warn('skipped the Muse login (--no-login)');
} else {
  line('Last step: sign in to Muse once. A browser window opens now.');
  line('Sign in, then press Enter in this window. Nothing is sent to Muse here.');
  line('');
  const run = spawnSync(NODE, [path.join(ROOT, 'login-and-probe.js')], { cwd: ROOT, stdio: 'inherit' });
  if (run.status !== 0) {
    line('');
    line('The login window ended with an error (above). Run "npm run login" to try again.');
    process.exit(run.status || 1);
  }
  ok('Muse session saved in browser-profile');
}

line('');
line('Done. Hermes and OpenCode pick the tool up the next time they start.');
line('');
