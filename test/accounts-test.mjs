// Multi-account behaviour, proved locally against the stub page. No request leaves this machine.
//
// What each check proves:
//  - routing: a call with account "alpha" runs in alpha's profile (the page reports the marker that
//    profile's localStorage holds, and localStorage is per Chromium user-data dir);
//  - isolation: a third account that never wrote a marker does NOT see alpha's or beta's;
//  - default: a call without an account uses the configured default;
//  - unknown account: a named error that lists what is configured, with no browser launched;
//  - concurrency: two accounts run at the same time, and two calls to ONE account wait for each other.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const stubFile = pathToFileURL(path.join(root, 'stub', 'muse-chat.html')).href;
const stub = (q) => `${stubFile}?${q}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-accounts-'));
const profiles = path.join(work, 'profiles');

const common = {
  MUSE_HEADLESS: 'true',
  MUSE_TIMEOUT_MS: '60000',
  MUSE_SETTLE_MS: '400',
  MUSE_SEND_WAIT_MS: '8000',
  MUSE_SELECTOR_INPUT: '#prompt',
  MUSE_SELECTOR_SEND: '#send',
  MUSE_SELECTOR_REPLY: '.message.assistant',
  MUSE_SELECTOR_STREAMING: '.message.assistant[data-streaming="true"]',
  MUSE_SELECTOR_APPROVAL: '',
  MUSE_SELECTOR_LOGIN_WALL: '',
};

const multiEnv = {
  ...common,
  MUSE_ACCOUNTS: 'alpha,beta,gamma,delta,epsilon',
  MUSE_CHAT_URL_ALPHA: stub('mode=ok&tag=alpha'),
  MUSE_CHAT_URL_BETA: stub('mode=ok&tag=beta'),
  MUSE_CHAT_URL_GAMMA: stub('mode=ok'),
  MUSE_CHAT_URL_DELTA: stub('mode=ok&delay=2500'),
  MUSE_CHAT_URL_EPSILON: stub('mode=ok&delay=2500'),
  MUSE_USER_DATA_DIR: profiles,
};

const singleEnv = {
  ...common,
  MUSE_CHAT_URL: stub('mode=ok'),
  MUSE_USER_DATA_DIR: path.join(work, 'single-profile'),
};

async function withServer(env, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'server.js')],
    env: { ...process.env, ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'muse-mcp-accounts-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

const text = (res) => res.content.map((c) => c.text ?? '').join('\n');
const results = [];
const pass = (name, detail = '') => results.push(`PASS  ${name}${detail ? ` - ${detail}` : ''}`);
const ask = (client, args) => client.callTool({ name: 'ask_muse', arguments: args });

await withServer(multiEnv, async (client) => {
  // 1. The tool advertises the account parameter, and prompt is still the only required field.
  const { tools } = await client.listTools();
  const askTool = tools.find((t) => t.name === 'ask_muse');
  assert.ok(askTool, 'ask_muse is advertised');
  assert.deepEqual(askTool.inputSchema.required, ['prompt']);
  assert.equal(askTool.inputSchema.properties.account.type, 'string');
  pass('account parameter is advertised', 'optional, prompt still the only required field');

  // 2. Routing: the reply carries the marker of the profile that ran it.
  const a = await ask(client, { prompt: 'who are you', account: 'alpha' });
  assert.ok(!a.isError, `alpha failed: ${text(a)}`);
  assert.match(text(a), /ACCOUNT-TAG: alpha/);
  const b = await ask(client, { prompt: 'who are you', account: 'beta' });
  assert.match(text(b), /ACCOUNT-TAG: beta/);
  pass('calls are routed to the named account', 'alpha and beta each ran in their own profile');

  // 3. Isolation: gamma has its own empty profile, so it sees neither alpha's nor beta's marker.
  const g = await ask(client, { prompt: 'who are you', account: 'gamma' });
  assert.match(text(g), /ACCOUNT-TAG: no-tag/, 'a fresh account must not inherit another account session');
  const a2 = await ask(client, { prompt: 'still you?', account: 'alpha' });
  assert.match(text(a2), /ACCOUNT-TAG: alpha/, 'alpha profile should still hold its own marker');
  pass('profiles are isolated', 'gamma started clean; alpha kept its own marker');

  // 4. Default account when the caller does not name one.
  const d = await ask(client, { prompt: 'default please' });
  assert.match(text(d), /ACCOUNT-TAG: alpha/, 'first configured account should be the default');
  pass('default account used when none is named', 'alpha');

  // 5. Unknown account is a named error that lists the configured names, and starts no browser.
  const started = Date.now();
  const bad = await ask(client, { prompt: 'hi', account: 'nope' });
  const tookMs = Date.now() - started;
  assert.equal(bad.isError, true);
  assert.match(text(bad), /^MUSE_UNKNOWN_ACCOUNT/);
  assert.match(text(bad), /alpha, beta, gamma/);
  assert.ok(tookMs < 3000, `should fail before launching a browser, took ${tookMs}ms`);
  pass('unknown account fails fast and names the choices', `${tookMs}ms, no browser`);

  // 6 and 7 are measured against each other rather than against a fixed number of seconds, so a slow
  // machine cannot turn a real result into a failure. Each of these calls sleeps 2.5s before answering.
  //   two DIFFERENT accounts together  -> about one sleep (they overlap)
  //   two calls to the SAME account    -> about two sleeps (one profile cannot serve two browsers)
  let t0 = Date.now();
  const [p1, p2] = await Promise.all([
    ask(client, { prompt: 'parallel one', account: 'delta' }),
    ask(client, { prompt: 'parallel two', account: 'epsilon' }),
  ]);
  const parallelMs = Date.now() - t0;
  assert.ok(!p1.isError && !p2.isError, `parallel calls failed: ${text(p1)} / ${text(p2)}`);

  t0 = Date.now();
  const [s1, s2] = await Promise.all([
    ask(client, { prompt: 'serial one', account: 'delta' }),
    ask(client, { prompt: 'serial two', account: 'delta' }),
  ]);
  const serialMs = Date.now() - t0;
  assert.ok(!s1.isError && !s2.isError, `serial calls failed: ${text(s1)} / ${text(s2)}`);

  assert.ok(
    parallelMs < serialMs * 0.75,
    `different accounts should overlap: ${parallelMs}ms together vs ${serialMs}ms serialised`
  );
  pass('different accounts run in parallel', `two turns: ${(parallelMs / 1000).toFixed(1)}s together`);
  pass('same account serialises', `the same two turns one after another: ${(serialMs / 1000).toFixed(1)}s`);

  // 8. Each account really got its own directory on disk.
  for (const name of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
    assert.ok(fs.existsSync(path.join(profiles, name)), `${name} profile dir missing`);
  }
  pass('one browser profile per account', fs.readdirSync(profiles).sort().join(', '));
});

await withServer(singleEnv, async (client) => {
  // 9. Without MUSE_ACCOUNTS the server is unchanged: no account parameter, and asking for one is a
  //    named error rather than a silent fallback.
  const { tools } = await client.listTools();
  assert.match(
    tools.find((t) => t.name === 'ask_muse').inputSchema.properties.account.description,
    /Not available/,
    'single-profile mode should say the account parameter is not available'
  );
  const res = await ask(client, { prompt: 'hi', account: 'alpha' });
  assert.equal(res.isError, true);
  assert.match(text(res), /^MUSE_UNKNOWN_ACCOUNT/);
  assert.match(text(res), /MUSE_ACCOUNTS/);
  const ok = await ask(client, { prompt: 'plain call' });
  assert.ok(!ok.isError, `single-profile call failed: ${text(ok)}`);
  assert.match(text(ok), /STUB REPLY/);
  pass('single-profile mode unchanged', 'account parameter says it is unavailable, plain calls still work');
});

console.log(results.join('\n'));
console.log(`\n${results.length} account checks passed. Stub only: no request left this machine.`);
