// Proves the server survives a host that passes ONLY its configured env block.
// 1) the repair logic itself, simulated for Windows from any platform
// 2) a real server process started with almost no environment at all
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { repairEnv } from '../env-repair.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const results = [];
const pass = (name, detail = '') => results.push(`PASS  ${name}${detail ? ` - ${detail}` : ''}`);

// --- 1. Windows repair from an empty environment -------------------------------------------
{
  const env = {};
  const restored = repairEnv(env, 'win32', 'C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\demo', 'C:\\Users\\demo\\AppData\\Local\\Temp');
  assert.equal(env.SYSTEMROOT, 'C:\\Windows', 'SYSTEMROOT is what Chromium needs on Windows');
  assert.equal(env.WINDIR, 'C:\\Windows');
  assert.equal(env.USERPROFILE, 'C:\\Users\\demo');
  assert.equal(env.HOMEDRIVE, 'C:');
  assert.equal(env.HOMEPATH, '\\Users\\demo');
  assert.equal(env.TEMP, 'C:\\Users\\demo\\AppData\\Local\\Temp');
  assert.ok(env.PATH.includes('C:\\Program Files\\nodejs'), 'node directory must be on PATH');
  assert.ok(/system32/i.test(env.PATH), 'system directories must be on PATH');
  assert.ok(env.COMSPEC.toLowerCase().endsWith('cmd.exe'));
  assert.ok(restored.includes('SYSTEMROOT') && restored.includes('PATH'));
  pass('windows env repaired from empty', `${restored.length} variables restored`);
}

// --- 2. It never overwrites what is already set --------------------------------------------
{
  const env = { SYSTEMROOT: 'D:\\WinNT', PATH: 'C:\\custom', USERPROFILE: 'E:\\me' };
  repairEnv(env, 'win32', 'C:\\n\\node.exe', 'C:\\Users\\A', 'C:\\t');
  assert.equal(env.SYSTEMROOT, 'D:\\WinNT', 'an existing SYSTEMROOT must win');
  assert.equal(env.WINDIR, 'D:\\WinNT', 'WINDIR should follow the existing SYSTEMROOT');
  assert.equal(env.PATH, 'C:\\custom', 'an existing PATH must not be rewritten');
  assert.equal(env.USERPROFILE, 'E:\\me');
  pass('existing variables untouched');
}

// --- 3. USERPROFILE rebuilt from HOMEDRIVE + HOMEPATH --------------------------------------
{
  const env = { HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\demo' };
  repairEnv(env, 'win32', 'C:\\n\\node.exe', 'C:\\fallback', 'C:\\t');
  assert.equal(env.USERPROFILE, 'C:\\Users\\demo');
  pass('USERPROFILE rebuilt from HOMEDRIVE/HOMEPATH');
}

// --- 4. A server started with only its MUSE_ block still works -----------------------------
{
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'server.js')],
    // Deliberately no PATH, no HOME, no SYSTEMROOT: the replaced-env case.
    env: {
      MUSE_CHAT_URL: `${pathToFileURL(path.join(root, 'stub', 'muse-chat.html')).href}?mode=ok`,
      MUSE_HEADLESS: 'true',
      MUSE_USER_DATA_DIR: path.join(os.tmpdir(), `muse-mcp-envtest-${process.pid}`),
      MUSE_TIMEOUT_MS: '30000',
      MUSE_SETTLE_MS: '400',
      MUSE_SEND_WAIT_MS: '3000',
      MUSE_SELECTOR_INPUT: '#prompt',
      MUSE_SELECTOR_SEND: '#send',
      MUSE_SELECTOR_REPLY: '.message.assistant',
      MUSE_SELECTOR_STREAMING: '.message.assistant[data-streaming="true"]',
      MUSE_SELECTOR_LOGIN_WALL: '#login-wall',
      MUSE_SELECTOR_APPROVAL: '',
    },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const client = new Client({ name: 'muse-mcp-env-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === 'ask_muse'), 'ask_muse is advertised');
    const res = await client.callTool({ name: 'ask_muse', arguments: { prompt: 'stripped env check' } });
    const reply = res.content.map((c) => c.text ?? '').join('\n');
    assert.ok(!res.isError, `tool failed in a stripped environment: ${reply}`);
    assert.ok(reply.includes('STUB REPLY'), 'no reply text');
    assert.match(stderr, /restored missing environment variables/, 'server should say what it repaired');
    pass('server healthy with only the MUSE_ block', 'Chromium launched, reply returned');
  } finally {
    await client.close().catch(() => {});
  }
}

console.log(results.join('\n'));
console.log(`\n${results.length} env checks passed.`);
