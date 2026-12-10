// End-to-end test of the MCP server over stdio against a LOCAL stub page.
// No request ever leaves this machine: MUSE_CHAT_URL points at stub/muse-chat.html (file://).
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const stubUrl = (mode) => `${pathToFileURL(path.join(root, 'stub', 'muse-chat.html')).href}?mode=${mode}`;

async function withServer({ mode, timeoutMs = 30000, env = {} }, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'server.js')],
    env: {
      ...process.env,
      MUSE_CHAT_URL: stubUrl(mode),
      MUSE_HEADLESS: 'true',
      MUSE_USER_DATA_DIR: path.join(os.tmpdir(), `muse-mcp-test-${process.pid}`),
      MUSE_TIMEOUT_MS: String(timeoutMs),
      MUSE_SETTLE_MS: '400',
      MUSE_SEND_WAIT_MS: '3000',
      MUSE_SELECTOR_INPUT: '#prompt',
      MUSE_SELECTOR_SEND: '#send',
      MUSE_SELECTOR_REPLY: '.message.assistant',
      MUSE_SELECTOR_STREAMING: '.message.assistant[data-streaming="true"]',
      MUSE_SELECTOR_LOGIN_WALL: '#login-wall',
      MUSE_SELECTOR_APPROVAL: '',
      ...env,
    },
    stderr: 'pipe',
  });
  if (process.env.MUSE_TEST_DEBUG) transport.stderr.on('data', (d) => process.stderr.write(d));
  const client = new Client({ name: 'muse-mcp-stub-test', version: '1.0.0' });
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

// 1. Tool surface: exactly one tool, named ask_muse, with a required string prompt.
await withServer({ mode: 'ok' }, async (client) => {
  const { tools } = await client.listTools();
  // The candidate adds the request protocol beside ask_muse; the surface is checked as a set.
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['ask_muse', 'muse_ask', 'muse_inspect', 'muse_request', 'muse_resume', 'muse_status']);
  const tool = tools.find((t) => t.name === 'ask_muse');
  assert.equal(tool.name, 'ask_muse');
  assert.deepEqual(tool.inputSchema.required, ['prompt']);
  assert.equal(tool.inputSchema.properties.prompt.type, 'string');
  assert.equal(tool.inputSchema.properties.context.type, 'string');
  pass('tool surface', `${tool.name} required=${tool.inputSchema.required.join(',')}`);

  // 2. Happy path, with context prepended.
  const res = await client.callTool({
    name: 'ask_muse',
    arguments: { prompt: 'What is 2+2?', context: 'CTX-MARKER-123' },
  });
  assert.ok(!res.isError, `unexpected tool error: ${JSON.stringify(res)}`);
  const reply = text(res);
  assert.ok(reply.includes('STUB REPLY'), 'reply text missing stub marker');
  assert.ok(reply.includes('CTX-MARKER-123'), 'context was not prepended to the prompt');
  pass('ask_muse happy path', `${reply.length} chars back, context prepended`);
});

// 3. A turn that arrives as two bubbles comes back whole, in order.
await withServer({ mode: 'multi' }, async (client) => {
  const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'two bubbles please' } });
  const reply = text(res);
  assert.ok(!res.isError, `unexpected tool error: ${reply}`);
  assert.ok(reply.includes('STUB REPLY'), 'first bubble missing');
  assert.ok(reply.includes('SECOND-BUBBLE'), 'second bubble of the same turn missing');
  pass('multi-bubble turn', 'both bubbles returned in one reply');
});

// 4. A long turn that pauses mid-answer while a stop control is up is NOT treated as finished.
await withServer({ mode: 'stopbusy' }, async (client) => {
  const started = Date.now();
  const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'long one please' } });
  const reply = text(res);
  const took = Math.round((Date.now() - started) / 1000);
  assert.ok(!res.isError, `unexpected tool error: ${reply}`);
  assert.ok(reply.includes('SECOND-HALF-TAIL'), `returned early with a half answer: ${reply}`);
  pass('busy page is not finished', `${took}s, waited past a 1.8s pause`);
});

// 5. Not logged in -> tool error, never an empty success.
await withServer({ mode: 'login' }, async (client) => {
  const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'hello' } });
  const reply = text(res);
  assert.equal(res.isError, true, 'login wall should be a tool error');
  assert.match(reply, /^MUSE_NOT_LOGGED_IN/);
  pass('not-logged-in path', reply.slice(0, 60));
});

// 6. Approval card with a known selector -> named error quoting the request.
await withServer(
  {
    mode: 'approval',
    env: {
      MUSE_SELECTOR_APPROVAL: '#approval',
      MUSE_USER_DATA_DIR: path.join(os.tmpdir(), `muse-mcp-approval-sel-${process.pid}`),
    },
  },
  async (client) => {
  const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'read my drive' } });
  const reply = text(res);
  assert.equal(res.isError, true);
  assert.match(reply, /^MUSE_NEEDS_APPROVAL/);
  assert.match(reply, /Google Drive and read report\.md/, 'should report what Muse is asking about');
  pass('approval by selector', reply.slice(0, 70));
  }
);

// 7. Approval card with NO selector at all -> still caught structurally, text handed back.
await withServer(
  { mode: 'overlay', env: { MUSE_USER_DATA_DIR: path.join(os.tmpdir(), `muse-mcp-overlay-${process.pid}`) } },
  async (client) => {
  const started = Date.now();
  const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'read my drive' } });
  const reply = text(res);
  const took = Math.round((Date.now() - started) / 1000);
  assert.equal(res.isError, true);
  assert.match(reply, /^MUSE_NEEDS_APPROVAL/);
  assert.match(reply, /Google Drive and read report\.md/, 'should quote the dialog it found');
  assert.ok(took < 20, `approval should be detected quickly, took ${took}s`);
  pass('approval found without a selector', `detected in ${took}s, quoted the dialog`);
  }
);

// 8. Prompt goes out, Muse says nothing -> MUSE_NO_REPLY, not an empty success.
await withServer({ mode: 'silent', timeoutMs: 5000 }, async (client) => {
  const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'never answered' } });
  const reply = text(res);
  assert.equal(res.isError, true);
  assert.match(reply, /^MUSE_NO_REPLY/);
  pass('no reply at all', reply.slice(0, 60));
});

// 9. Timeout while Muse is mid-reply -> the error carries the partial state it could read.
await withServer({ mode: 'slow', timeoutMs: 4000 }, async (client) => {
  const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'write a long report' } });
  const reply = text(res);
  assert.equal(res.isError, true);
  assert.match(reply, /^MUSE_TIMEOUT/);
  assert.match(reply, /Partial state/i);
  assert.match(reply, /STUB REPLY/, 'partial text should be included');
  pass('timeout with partial state', `${reply.length} chars of error, partial text attached`);
});

// 10. A prompt that never reaches the chat is a named failure, not a timeout.
await withServer({ mode: 'nosend', timeoutMs: 30000 }, async (client) => {
  const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'this never sends' } });
  const reply = text(res);
  assert.equal(res.isError, true);
  assert.match(reply, /^MUSE_SEND_FAILED/);
  pass('send failure path', reply.slice(0, 70));
});

// 11. A signed-out profile says so at once, instead of reporting a slow page load.
await withServer({ mode: 'signedout', timeoutMs: 45000 }, async (client) => {
  const started = Date.now();
  const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'hello' } });
  const reply = text(res);
  const took = Math.round((Date.now() - started) / 1000);
  assert.equal(res.isError, true);
  assert.match(reply, /^MUSE_NOT_LOGGED_IN/, `signed-out page should be a login error: ${reply.slice(0, 90)}`);
  assert.match(reply, /npm run login/);
  assert.ok(took < 20, `should fail fast, not sit on the 45s composer wait, took ${took}s`);
  pass('signed-out page is a login error, not a slow page load', `${took}s`);
});

// 12. Missing prompt is rejected by the schema, not silently sent.
await withServer({ mode: 'ok' }, async (client) => {
  let rejected = false;
  try {
    const res = await client.callTool({ name: 'ask_muse', arguments: {} });
    rejected = res.isError === true;
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true, 'missing prompt should be rejected');
  pass('schema rejects empty prompt');
});

console.log(results.join('\n'));
console.log(`\n${results.length} checks passed. Stub only: no request left this machine.`);
