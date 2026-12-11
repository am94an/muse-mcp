// The office HTTP surface: token-gated, same-origin, and with no approve route at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../gateway.js';
import { createOfficeServer } from '../server.js';
import { createStubMuse } from './support/stub-muse.js';

const TOKEN = 'test-token-0123456789abcdef';
const PROMPT = 'send a message to my friend';

async function start(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-server-'));
  const logs = [];
  const stub = createStubMuse();
  const gateway = new Gateway({ muse: stub, stateDir: path.join(dir, 'state'), log: (l) => logs.push(l) });
  const server = createOfficeServer({ gateway, token: TOKEN, log: (l) => logs.push(l) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(() => server.close());
  const call = (p, opts = {}) =>
    fetch(`http://127.0.0.1:${port}${p}`, {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body,
      redirect: 'manual',
    });
  return { gateway, stub, logs, call, port };
}

test('every route needs the token', async (t) => {
  const { call } = await start(t);
  const unauth = await call('/state');
  assert.equal(unauth.status, 401);

  const authed = await call('/state', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(authed.status, 200);
  const body = await authed.json();
  assert.equal(body.attention.count, 0);
  assert.ok(Array.isArray(body.desks));
});

test('the page is exchanged for a cookie once, and then served without the token in the URL', async (t) => {
  const { call } = await start(t);
  const bad = await call('/office?token=wrong');
  assert.equal(bad.status, 401);

  const first = await call(`/office?token=${TOKEN}`);
  assert.equal(first.status, 302);
  const cookie = first.headers.get('set-cookie');
  assert.match(cookie, /gw_token=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);

  const page = await call('/office', { headers: { cookie: `gw_token=${TOKEN}` } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /أدوات المكتب/);
  assert.match(html, /افتح في Muse/);
});

test('resume and decline are the only actions, and there is no approve route', async (t) => {
  const { call, stub } = await start(t);
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

  const approve = await call('/actions/approval/approve', { method: 'POST', headers, body: JSON.stringify({ id: 'x' }) });
  assert.equal(approve.status, 404, 'no approve endpoint exists');

  const missing = await call('/actions/approval/resume', { method: 'POST', headers, body: JSON.stringify({}) });
  assert.equal(missing.status, 400);

  const unknown = await call('/actions/approval/decline', { method: 'POST', headers, body: JSON.stringify({ id: 'ap_nope' }) });
  assert.equal(unknown.status, 400);

  const unauth = await call('/actions/approval/decline', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ap_nope' }) });
  assert.equal(unauth.status, 401);
  assert.equal(stub.sends, 0);
});

test('a POST from another origin is refused', async (t) => {
  const { call } = await start(t);
  const res = await call('/actions/approval/decline', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ id: 'ap_nope' }),
  });
  assert.equal(res.status, 403);
});

test('a waiting approval is in /state within one poll, and no prompt text or token is in the state or the logs', async (t) => {
  const { gateway, call, logs } = await start(t);
  const asked = await gateway.ask({ prompt: PROMPT });
  assert.equal(asked.kind, 'approval');

  const res = await call('/state', { headers: { authorization: `Bearer ${TOKEN}` } });
  const text = await res.text();
  const body = JSON.parse(text);
  assert.equal(body.attention.count, 1);
  assert.equal(body.attention.items[0].requestId, 'a1b2c3d4e5f6');
  assert.match(body.attention.items[0].question, /Google Drive/);
  assert.ok(!text.includes(PROMPT), 'no prompt text');
  assert.ok(!text.includes(TOKEN), 'no token');

  assert.ok(logs.length > 0);
  for (const line of logs) {
    assert.ok(!line.includes(TOKEN), `token leaked into a log line: ${line}`);
    assert.ok(!line.includes(PROMPT), `prompt leaked into a log line: ${line}`);
  }
});
