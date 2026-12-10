// Approval-pending behaviour, proved locally against the stub. No request leaves this machine.
//
// The rule under test: an explicit resume by request id may READ a turn, and must never SEND one.
// Unknown, lost, expired, closed, mismatched or wrong-account resumes are named errors with zero sends.
// A plain call whose prompt matches a request in an uncertain state (waiting or unverified) is
// refused rather than sent twice. There is no override: no caller can supply the user's authority
// to repeat a sensitive action. A reply is never returned as belonging to the original turn,
// because the page gives no stable turn id; the result is reported as unverified instead.
//
// Zero sends is proved by the stub's own counter: it keeps SENDS in the profile's localStorage and
// prints it in every reply, so a later reply saying SENDS: 1 means exactly one send ever happened.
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
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-approval-'));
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
  MUSE_SELECTOR_APPROVAL: '#approval',
  MUSE_SELECTOR_LOGIN_WALL: '',
};

async function withServer(env, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'server.js')],
    env: { ...process.env, ...common, ...env },
    stderr: 'pipe',
  });
  if (process.env.MUSE_TEST_DEBUG) transport.stderr.on('data', (d) => process.stderr.write(d));
  const client = new Client({ name: 'muse-mcp-approval-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

const text = (res) => res.content.map((c) => c.text ?? '').join('\n');
const ask = (client, args) => client.callTool({ name: 'ask_muse', arguments: args });
const results = [];
// Read the stub's own send counter from the profile's localStorage, with the server closed so the
// profile is not locked.
async function readSends(profileDir) {
  const { chromium } = await import('playwright');
  const ctx = await chromium.launchPersistentContext(profileDir, { headless: true });
  try {
    const page = await ctx.newPage();
    await page.goto(`${stubFile}?mode=quiet`);
    return Number(await page.evaluate(() => localStorage.getItem('muse-stub-sends') || 0));
  } finally {
    await ctx.close().catch(() => {});
  }
}
const pass = (name, detail = '') => results.push(`PASS  ${name}${detail ? ` - ${detail}` : ''}`);

const PROMPT = 'send a message to my friend';
const waitingUrl = (q = '') => `${stubFile}?mode=approval-then-reply&delay=2500${q}`;

const single = { MUSE_CHAT_URL: waitingUrl(), MUSE_USER_DATA_DIR: path.join(profiles, 'main') };
const pendingDir = path.join(profiles, 'main', 'muse-pending');

let requestId;
await withServer(single, async (client) => {
  const first = await ask(client, { prompt: PROMPT });
  const firstText = text(first);
  assert.equal(first.isError, true, `expected an approval stop: ${firstText.slice(0, 120)}`);
  assert.match(firstText, /^MUSE_NEEDS_APPROVAL/);
  const idMatch = firstText.match(/Request id ([0-9a-f]{12})/);
  assert.ok(idMatch, 'approval error must carry a request id');
  requestId = idMatch[1];
  pass('approval stops the call and names the request', requestId);

  const files = fs.readdirSync(pendingDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(pendingDir, files[0]), 'utf8'));
  assert.equal(record.promptHash.length, 64, 'prompt is stored as a sha-256 hash');
  assert.ok(!JSON.stringify(record).includes('friend'), 'the raw prompt must not be stored');
  assert.ok(!('prompt' in record) && !('approvalText' in record), 'no raw prompt or approval text is kept');
  pass('stored record keeps hashes only', Object.keys(record).sort().join(','));

  const unknown = await ask(client, { prompt: PROMPT, resume: 'deadbeef0000' });
  assert.equal(unknown.isError, true);
  assert.match(text(unknown), /^MUSE_UNKNOWN_REQUEST/);
  pass('unknown id is refused', 'no send');

  const mismatch = await ask(client, { prompt: 'a different question', resume: requestId });
  assert.equal(mismatch.isError, true);
  assert.match(text(mismatch), /^MUSE_REQUEST_PROMPT_MISMATCH/);
  pass('resume with the wrong prompt is refused', 'no send');

  const dup = await ask(client, { prompt: PROMPT });
  assert.equal(dup.isError, true);
  assert.match(text(dup), /^MUSE_APPROVAL_PENDING/);
  assert.match(text(dup), new RegExp(requestId));
  pass('identical prompt while one is waiting is refused', 'no second send');

  // No override: a caller cannot claim authority to repeat the request. Any attempt is refused.
  const resent = await ask(client, { prompt: PROMPT, resubmit: true });
  assert.equal(resent.isError, true, 'resubmission while a request is open must be refused');
  assert.match(text(resent), /^MUSE_APPROVAL_PENDING/);
  pass('attempted resubmission while pending is refused', 'no override exists, no send');

  const waiting = await ask(client, { prompt: PROMPT, resume: requestId });
  assert.equal(waiting.isError, true);
  assert.match(text(waiting), /^MUSE_NEEDS_APPROVAL/);
  assert.match(text(waiting), new RegExp(requestId));
  pass('resume before approval says still waiting', 'no send');

  // A reply appearing is returned only as an explicit unverified result, with the failing check named.
  await new Promise((r) => setTimeout(r, 3500));
  const done = await ask(client, { prompt: PROMPT, resume: requestId });
  assert.ok(!done.isError, 'the unverified reply comes back so the caller can decide');
  assert.match(text(done), /^UNVERIFIED \(/, 'the flag is the first thing in the result');
  assert.match(text(done), /promptItemMatches|replyBubbles|textStable|unknown/, 'and it names the failed check');
  assert.match(text(done), /Treat it as unconfirmed/);
  assert.match(text(done), /STUB REPLY/, 'the text itself is there, after the flag');
  pass('an unverifiable reply is returned flagged', 'text back, unconfirmed, failing check named');

  // An unverified outcome counts as unknown, so the same prompt is refused from then on, restart or not.
  const closed = await ask(client, { prompt: PROMPT, resume: requestId });
  assert.equal(closed.isError, true);
  assert.match(text(closed), /^MUSE_OUTCOME_UNCERTAIN/);
  pass('resuming an unverified request is refused', 'the guard holds: no send');

});

// The stub keeps its send counter in the profile, so it survives the session. One send happened in
// the block above; every refusal in it added nothing.
const sendsAfterRefusals = await readSends(path.join(profiles, 'main'));
assert.equal(sendsAfterRefusals, 1, `every refusal must send nothing, but the stub counted ${sendsAfterRefusals} sends`);
pass('all nine refusals sent nothing', `stub counter still 1`);

// The request is now closed as unverified. An identical prompt must not be sent on top of an unknown
// outcome: the tool reports the uncertainty and leaves the repeat to the user in Muse.
await withServer(single, async (client) => {
  const again = await ask(client, { prompt: PROMPT });
  assert.equal(again.isError, true, 'an unknown outcome must not be repeated');
  assert.match(text(again), /^MUSE_OUTCOME_UNCERTAIN/);
  assert.match(text(again), /req_[0-9a-f]{8}_[0-9a-f]{4}/, 'the refusal names the request it is holding');
  assert.ok(!text(again).includes('STUB REPLY'));
  pass('the same prompt is not resent after an unknown outcome', 'named error, no send');

  // The guard is exact-repeat protection only. A paraphrase is a different hash and is sent, so an
  // uncertain outcome does not wedge the connector; it also means a paraphrase is NOT protected.
  const other = await ask(client, { prompt: `${PROMPT} please` });
  assert.equal(other.isError, true);
  assert.match(text(other), /^MUSE_NEEDS_APPROVAL/);
  pass('a paraphrase is sent: the guard is exact text only', 'per prompt hash, not per intent');
});
assert.equal(await readSends(path.join(profiles, 'main')), 2, 'one original send plus one different request');
pass('the refusals added no sends', 'stub counter 2');

// An earlier identical turn is put where the original was, and the pending turn is gone. The resume
// must not hand back that older reply as the answer to this request.
const impostorProfile = path.join(profiles, 'impostor');
await withServer(
  { MUSE_CHAT_URL: waitingUrl('&impostor=1'), MUSE_USER_DATA_DIR: impostorProfile },
  async (client) => {
    const first = await ask(client, { prompt: 'the same request as last week' });
    assert.equal(first.isError, true);
    assert.match(text(first), /^MUSE_NEEDS_APPROVAL/);
    const id = text(first).match(/Request id ([0-9a-f]{12})/)[1];
    await new Promise((r) => setTimeout(r, 3200)); // the turn finishes, but an older identical one now sits in its place
    const res = await ask(client, { prompt: 'the same request as last week', resume: id });
    assert.ok(!res.isError, 'the text comes back so the caller can decide');
    assert.match(text(res), /^UNVERIFIED \(turnIdentity\)/, 'and it is flagged with the check that failed');
    assert.match(text(res), /may belong to a different turn/, 'the flag says the text may not be this turn');
    assert.ok(
      text(res).indexOf('UNVERIFIED') < text(res).indexOf('OLD TURN REPLY'),
      'the flag comes before the text it is about'
    );
    pass('an identical earlier turn is flagged, never presented as the answer', 'UNVERIFIED (turnIdentity), no send');
  }
);
assert.equal(await readSends(impostorProfile), 1, 'the impostor case sent exactly once');
pass('the impostor case sent nothing after the first call', 'stub counter 1');

const expiryProfile = path.join(profiles, 'expiry');
await withServer({ MUSE_CHAT_URL: waitingUrl('&forget=1'), MUSE_USER_DATA_DIR: expiryProfile }, async (client) => {
  const created = await ask(client, { prompt: 'expire me' });
  const id = text(created).match(/Request id ([0-9a-f]{12})/)[1];
  const file = path.join(expiryProfile, 'muse-pending', `${id}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(
    file,
    JSON.stringify({ ...record, sentAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() }, null, 2)
  );
  const res = await ask(client, { prompt: 'expire me', resume: id });
  assert.equal(res.isError, true);
  assert.match(text(res), /^MUSE_REQUEST_EXPIRED/);
  pass('expired request is refused', 'no send');

  // Expiry stops the status poll. It must not clear the guard: the turn may still have run.
  const again = await ask(client, { prompt: 'expire me' });
  assert.equal(again.isError, true, 'an expired record must still block the same prompt');
  assert.match(text(again), /^MUSE_OUTCOME_UNCERTAIN/);
  assert.match(text(again), new RegExp(id));
  pass('expiry does not clear the duplicate-send guard', 'named error, no send');
  fs.writeFileSync(path.join(work, 'expired-id'), id);
});
assert.equal(await readSends(expiryProfile), 1, 'expiry sent nothing new');
pass('the expired case sent exactly once', 'stub counter 1');

// A restart is a new process reading the same profile from disk: the guard must survive it.
await withServer({ MUSE_CHAT_URL: waitingUrl('&forget=1'), MUSE_USER_DATA_DIR: expiryProfile }, async (client) => {
  const again = await ask(client, { prompt: 'expire me' });
  assert.equal(again.isError, true, 'the guard must survive a restart');
  assert.match(text(again), /^MUSE_OUTCOME_UNCERTAIN/);
  pass('the guard survives a restart', 'record read from disk, no send');
});
assert.equal(await readSends(expiryProfile), 1, 'the restart sent nothing new');
pass('the restart sent nothing', 'stub counter still 1');

// Inspection is read-only, and there is no command that removes a record. A shell command is not an
// authorization boundary for the tools that call this connector.
const { execFileSync } = await import('node:child_process');
const expiredId = fs.readFileSync(path.join(work, 'expired-id'), 'utf8');
const listing = execFileSync(process.execPath, [path.join(root, 'pending.js'), expiryProfile, 'list'], {
  encoding: 'utf8',
});
assert.match(listing, new RegExp(expiredId), 'the listing shows the record');
assert.match(listing, /expired/);
assert.ok(fs.existsSync(path.join(expiryProfile, 'muse-pending', `${expiredId}.json`)), 'listing must not remove it');
let cleared;
try {
  cleared = execFileSync(process.execPath, [path.join(root, 'pending.js'), expiryProfile, 'clear', expiredId], {
    encoding: 'utf8',
    stdio: 'pipe',
  });
} catch (err) {
  cleared = String(err.stdout || '') + String(err.stderr || '');
}
assert.match(cleared, /usage/, 'there is no clear command');
assert.ok(
  fs.existsSync(path.join(expiryProfile, 'muse-pending', `${expiredId}.json`)),
  'the record must still be there after the attempt'
);
pass('the records are inspectable and nothing removes them', 'list works, clear is not a command');

// And the refusal still holds afterwards, in yet another process.
await withServer({ MUSE_CHAT_URL: waitingUrl(), MUSE_USER_DATA_DIR: expiryProfile }, async (client) => {
  const again = await ask(client, { prompt: 'expire me' });
  assert.equal(again.isError, true);
  assert.match(text(again), /^MUSE_OUTCOME_UNCERTAIN/);
  assert.match(text(again), /original Muse conversation/);
  pass('the refusal holds with no way out of it in the tool', 'points at Muse, no send');
});
assert.equal(await readSends(expiryProfile), 1, 'no send at any point in the expiry profile');
pass('the expiry profile sent exactly once, ever', 'stub counter 1');

await withServer(
  { MUSE_CHAT_URL: waitingUrl('&forget=1'), MUSE_USER_DATA_DIR: path.join(profiles, 'lost') },
  async (client) => {
    const created = await ask(client, { prompt: 'vanish' });
    const id = text(created).match(/Request id ([0-9a-f]{12})/)[1];
    const res = await ask(client, { prompt: 'vanish', resume: id });
    assert.equal(res.isError, true);
    assert.match(text(res), /^MUSE_APPROVAL_LOST/);
    assert.match(text(res), /nothing was sent/i);
    pass('lost turn is refused', 'no send');

    // Lost is not resolved: the turn left the page, which does not mean it did not run.
    const again = await ask(client, { prompt: 'vanish' });
    assert.equal(again.isError, true);
    assert.match(text(again), /^MUSE_OUTCOME_UNCERTAIN/);
    pass('a lost turn still blocks the same prompt', 'named error, no send');
  }
);
assert.equal(await readSends(path.join(profiles, 'lost')), 1, 'the lost case sent exactly once');
pass('the lost case sent nothing after the first call', 'stub counter 1');

await withServer(
  {
    MUSE_ACCOUNTS: 'alpha,beta',
    MUSE_CHAT_URL_ALPHA: waitingUrl(),
    MUSE_CHAT_URL_BETA: waitingUrl(),
    MUSE_USER_DATA_DIR: path.join(profiles, 'multi'),
  },
  async (client) => {
    const created = await ask(client, { prompt: 'belongs to alpha', account: 'alpha' });
    const id = text(created).match(/Request id ([0-9a-f]{12})/)[1];
    const res = await ask(client, { prompt: 'belongs to alpha', account: 'beta', resume: id });
    assert.equal(res.isError, true);
    assert.match(text(res), /^MUSE_REQUEST_OTHER_ACCOUNT/);
    assert.match(text(res), /alpha/);
    pass('wrong-account resume is refused', 'names the owning account, no send');
  }
);

console.log(results.join('\n'));
console.log(`\n${results.length} approval checks passed. Stub only: no request left this machine.`);
