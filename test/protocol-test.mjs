// Tests for the request protocol around ask_muse: readiness vs queue acceptance, durable state, crash
// recovery before and after a send, account isolation, fail-closed attribution and sanitized failures.
// Local stub only: nothing leaves this machine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const stubUrl = (mode = 'ok') => `${pathToFileURL(path.join(root, 'stub', 'muse-chat.html')).href}?mode=${mode}`;

const results = [];
const pass = (name, detail = '') => results.push(`PASS  ${name}${detail ? ` - ${detail}` : ''}`);
const text = (res) => res.content.map((c) => c.type === 'text' ? c.text : '').join('\n');
const json = async (client, name, args = {}) => JSON.parse(text(await client.callTool({ name, arguments: args })));

function env(overrides) {
  return {
    ...process.env,
    MUSE_HEADLESS: 'true',
    MUSE_TIMEOUT_MS: '20000',
    MUSE_SETTLE_MS: '400',
    MUSE_SEND_WAIT_MS: '3000',
    MUSE_SELECTOR_INPUT: '#prompt',
    MUSE_SELECTOR_SEND: '#send',
    MUSE_SELECTOR_REPLY: '.message.assistant',
    MUSE_SELECTOR_STREAMING: '.message.assistant[data-streaming="true"]',
    MUSE_SELECTOR_LOGIN_WALL: '#login-wall',
    MUSE_SELECTOR_APPROVAL: '',
    ...overrides,
  };
}

async function withServer(overrides, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'server.js')],
    env: env(overrides),
    stderr: 'pipe',
  });
  if (process.env.MUSE_TEST_DEBUG) transport.stderr.on('data', (d) => process.stderr.write(d));
  const client = new Client({ name: 'muse-protocol-test', version: '0.1.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

async function poll(client, id, until = ['done', 'unverified', 'failed', 'uncertain', 'waiting-approval'], budget = 30000) {
  const deadline = Date.now() + budget;
  let last = null;
  while (Date.now() < deadline) {
    last = await json(client, 'muse_request', { id, waitMs: 4000 });
    if (until.includes(last.status)) return last;
  }
  throw new Error(`request ${id} did not settle: ${JSON.stringify(last)}`);
}


/**
 * The worker's pid comes from muse_status, so the same kill works on every platform: taskkill on
 * Windows, SIGKILL elsewhere. No test hook in the product, and no /proc dependency.
 */
async function workerPid(client, budget = 20000) {
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    const status = await json(client, 'muse_status');
    const pids = Object.values(status.accounts || {})
      .map((account) => account.pid)
      .filter(Boolean);
    if (pids.length) return pids[0];
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the entry never reported a worker pid');
}

function killPid(pid) {
  if (process.platform === 'win32') {
    const out = spawnSync('taskkill', ['/PID', String(pid), '/F'], { encoding: 'utf8' });
    if (out.status !== 0 && !/not found|no running instance/i.test(`${out.stdout}${out.stderr}`)) {
      throw new Error(`taskkill failed: ${out.stdout}${out.stderr}`);
    }
    return;
  }
  process.kill(pid, 'SIGKILL');
}

async function waitForStatus(client, id, wanted, budget = 15000) {
  const deadline = Date.now() + budget;
  let last = null;
  while (Date.now() < deadline) {
    last = await json(client, 'muse_request', { id, waitMs: 0 });
    if (wanted.includes(last.status)) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('status never became ' + wanted.join('/') + ': ' + JSON.stringify(last));
}

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-protocol-'));
const profileFor = (name) => {
  const dir = path.join(workspace, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

try {
  // 1. Queue acceptance is reported apart from browser readiness, and the state moves on its own.
  {
    const profile = profileFor('queue');
    await withServer({ MUSE_CHAT_URL: stubUrl('ok'), MUSE_USER_DATA_DIR: profile }, async (client) => {
      const asked = await json(client, 'muse_ask', { prompt: 'a queued task' });
      assert.match(asked.requestId, /^req_[0-9a-f]{8}_[0-9a-f]{4}$/);
      assert.equal(asked.status, 'queued', 'acceptance is queued, not done');
      assert.ok(['cold', 'starting', 'ready'].includes(asked.worker), `worker readiness reported: ${asked.worker}`);
      const done = await poll(client, asked.requestId, ['done']);
      assert.match(done.reply, /STUB REPLY/);
      assert.equal(done.turn.kind, 'verified', 'a reply that passes the structural check is verified');
      assert.ok(done.turn.basis, 'the basis of the attribution is recorded');
      const status = await json(client, 'muse_status');
      assert.equal(status.accounts.default.worker, 'ready');
      assert.equal(status.accounts.default.browser, 'open');
      pass('queue acceptance vs readiness', `queued -> done, turn ${done.turn.kind}`);
    });
  }

  // 2. Fail closed: a reply that cannot be tied to this request is never handed back as the answer.
  {
    const profile = profileFor('rewrite');
    await withServer({ MUSE_CHAT_URL: stubUrl('rewrite'), MUSE_USER_DATA_DIR: profile }, async (client) => {
      const asked = await json(client, 'muse_ask', { prompt: 'the boundary moves' });
      const settled = await poll(client, asked.requestId);
      assert.equal(settled.status, 'unverified', `expected unverified, got ${settled.status}`);
      assert.equal(settled.reply, null, 'no reply text is exposed for an unverified turn');
      assert.equal(settled.turn.kind, 'unverified');
      assert.equal(settled.turn.promptItemMatches, false, 'the reason is recorded');
      assert.match(settled.error.code, /^MUSE_RESULT_UNVERIFIED$/);
      const blocking = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'the boundary moves again' } });
      assert.equal(blocking.isError, true);
      assert.match(text(blocking), /^MUSE_RESULT_UNVERIFIED/);
      assert.ok(!text(blocking).includes('STUB REPLY'), 'the reply text must not leak through the blocking path');
      pass('fail-closed attribution', 'unverified turn: no text, reason recorded');
    });
  }

  // 3. A crash before the send is a clean failure, and it does not poison the prompt.
  //    The browser is killed while the composer is still loading, so nothing can have been sent.
  {
    const profile = profileFor('crash-before');
    {
      await withServer({ MUSE_CHAT_URL: stubUrl('slowstart'), MUSE_USER_DATA_DIR: profile }, async (client) => {
        const asked = await json(client, 'muse_ask', { prompt: 'never sent' });
        killPid(await workerPid(client));
        const failed = await poll(client, asked.requestId, ['failed', 'uncertain']);
        assert.equal(failed.status, 'failed', 'nothing was sent, so this is a plain failure');
        assert.equal(failed.sentAt, null);
        assert.equal(failed.error.code, 'MUSE_WORKER_CRASH');
        const status = await json(client, 'muse_status');
        assert.equal(status.accounts.default.worker, 'crashed');
      });
      await withServer({ MUSE_CHAT_URL: stubUrl('ok'), MUSE_USER_DATA_DIR: profile }, async (client) => {
        const retry = await json(client, 'muse_ask', { prompt: 'never sent' });
        assert.ok(!retry.refused, 'a prompt that was never sent can be asked again');
        const done = await poll(client, retry.requestId, ['done']);
        assert.equal(done.status, 'done');
        pass('crash before send', 'failed and retryable, not poisoned');
      });
    }
  }

  // 4. A crash after the send is an unknown outcome: it is never resent, and that survives a restart.
  {
    const profile = profileFor('crash-after');
    {
      let requestId = null;
      await withServer({ MUSE_CHAT_URL: stubUrl('ok'), MUSE_USER_DATA_DIR: profile }, async (client) => {
        const asked = await json(client, 'muse_ask', { prompt: 'may have run' });
        requestId = asked.requestId;
        await waitForStatus(client, asked.requestId, ['sent']);
        killPid(await workerPid(client));
        const lost = await poll(client, asked.requestId, ['uncertain', 'failed']);
        assert.equal(lost.status, 'uncertain', 'a crash after sending is an unknown outcome');
        assert.ok(lost.sentAt, 'the state records that the prompt went out');
        assert.equal(lost.error.code, 'MUSE_OUTCOME_UNCERTAIN');
      });
      // A fresh entry over the same profile and state: the refusal has to come from disk, not memory.
      await withServer({ MUSE_CHAT_URL: stubUrl('ok'), MUSE_USER_DATA_DIR: profile }, async (client) => {
        const again = await json(client, 'muse_ask', { prompt: 'may have run' });
        assert.equal(again.refused, true, 'the unknown outcome is still refused after a restart');
        assert.equal(again.requestId, requestId);
        const blocking = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'may have run' } });
        assert.equal(blocking.isError, true);
        assert.match(text(blocking), /^MUSE_OUTCOME_UNCERTAIN/);
        const state = JSON.parse(fs.readFileSync(path.join(profile, '.muse-state', 'requests.json'), 'utf8'));
        const record = Object.values(state).find((r) => r.id === requestId);
        assert.equal(record.status, 'uncertain', 'the persisted state keeps the uncertain outcome');
        pass('crash after send', 'uncertain, refused, and still refused after a restart');
      });
    }
  }

  // 5. Recovery closes out whatever a restart interrupted, with the previous state kept as evidence.
  {
    const profile = profileFor('recovery');
    const stateDir = path.join(profile, '.muse-state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'requests.json'),
      JSON.stringify({
        req_deadbeef_0001: { id: 'req_deadbeef_0001', hash: 'x', account: null, status: 'sent', stage: 'prompt-sent', sentAt: '2026-12-10T20:00:00.000Z' },
        req_deadbeef_0002: { id: 'req_deadbeef_0002', hash: 'y', account: null, status: 'queued', stage: 'queued', sentAt: null },
        req_deadbeef_0003: { id: 'req_deadbeef_0003', hash: 'z', account: null, status: 'waiting-approval', stage: 'waiting-approval', sentAt: '2026-12-10T20:00:00.000Z' },
      })
    );
    await withServer({ MUSE_CHAT_URL: stubUrl('ok'), MUSE_USER_DATA_DIR: profile }, async (client) => {
      const status = await json(client, 'muse_status');
      assert.equal(status.recovered, 2, 'the two interrupted requests were closed out');
      const sent = await json(client, 'muse_request', { id: 'req_deadbeef_0001' });
      assert.equal(sent.status, 'uncertain');
      assert.equal(sent.error.code, 'MUSE_OUTCOME_UNCERTAIN');
      const queued = await json(client, 'muse_request', { id: 'req_deadbeef_0002' });
      assert.equal(queued.status, 'failed');
      assert.equal(queued.error.code, 'MUSE_NOT_SENT');
      const parked = await json(client, 'muse_request', { id: 'req_deadbeef_0003' });
      assert.equal(parked.status, 'waiting-approval', 'a turn parked for approval survives a restart');
      pass('restart recovery', 'sent -> uncertain, queued -> failed, approval kept');
    });
  }

  // 6. Accounts stay isolated: separate workers, separate profiles, same prompt is fine on both.
  {
    const base = path.join(workspace, 'multi');
    fs.mkdirSync(base, { recursive: true });
    const envs = {
      MUSE_ACCOUNTS: 'alpha,beta',
      MUSE_ACCOUNT_DIR_ALPHA: path.join(base, 'alpha'),
      MUSE_ACCOUNT_DIR_BETA: path.join(base, 'beta'),
      MUSE_DEFAULT_ACCOUNT: 'alpha',
      MUSE_CHAT_URL: stubUrl('ok'),
      MUSE_CHAT_URL_ALPHA: `${stubUrl('ok')}&tag=alpha`,
      MUSE_CHAT_URL_BETA: `${stubUrl('ok')}&tag=beta`,
    };
    await withServer(envs, async (client) => {
      const [a, b] = await Promise.all([
        json(client, 'muse_ask', { prompt: 'same words', account: 'alpha' }),
        json(client, 'muse_ask', { prompt: 'same words', account: 'beta' }),
      ]);
      assert.notEqual(a.requestId, b.requestId, 'the same prompt on two accounts is two requests');
      const [da, db] = await Promise.all([poll(client, a.requestId, ['done']), poll(client, b.requestId, ['done'])]);
      assert.match(da.reply, /ACCOUNT-TAG: alpha/);
      assert.match(db.reply, /ACCOUNT-TAG: beta/);
      const status = await json(client, 'muse_status');
      assert.equal(status.accounts.alpha.worker, 'ready');
      assert.equal(status.accounts.beta.worker, 'ready');
      assert.ok(fs.existsSync(path.join(base, 'alpha', 'Default')), 'alpha has its own browser profile');
      assert.ok(fs.existsSync(path.join(base, 'beta', 'Default')), 'beta has its own browser profile');
      pass('account isolation', 'two workers, two profiles, no cross-talk');
    });
  }

  // 7. A real launch failure is reported with a code and a stage, and carries no paths.
  {
    const profile = profileFor('nobrowser');
    const emptyBrowsers = path.join(workspace, 'empty-browsers');
    fs.mkdirSync(emptyBrowsers, { recursive: true });
    await withServer(
      { MUSE_CHAT_URL: stubUrl('ok'), MUSE_USER_DATA_DIR: profile, PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers },
      async (client) => {
        const asked = await json(client, 'muse_ask', { prompt: 'no browser here' });
        const failed = await poll(client, asked.requestId, ['failed', 'uncertain']);
        assert.equal(failed.status, 'failed');
        assert.match(failed.error.code, /^MUSE_/);
        assert.ok(failed.error.stage, 'the failure names its stage');
        assert.ok(failed.error.classification, 'the failure is classified');
        const blob = JSON.stringify(failed);
        assert.ok(!blob.includes(workspace), 'no absolute path in the sanitized error');
        assert.ok(!blob.includes(os.tmpdir()), 'no temp path in the sanitized error');
        pass('sanitized failure', `${failed.error.code} at ${failed.error.stage} (${failed.error.classification})`);
      }
    );
  }
} finally {
  // A killed worker's browser can still hold its profile files for a moment, especially on Windows.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(workspace, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

console.log(results.join('\n'));
console.log(`${results.length} checks passed`);
