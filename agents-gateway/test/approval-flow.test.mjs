// The approval flow, proved with a stub. No browser, no network, no Muse account, no prompt sent.
//
// The rule under test: approval is the person's, in Muse. The office can show it, link to it, read the
// turn after it, or close the request and refuse the prompt afterwards. It cannot approve, and it cannot
// make the prompt go out a second time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../gateway.js';
import { createStubMuse } from './support/stub-muse.js';

const PROMPT = 'send a message to my friend';

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-approval-'));
  return { dir, stateDir: path.join(dir, 'state') };
}

function makeGateway(stub, stateDir, logs = []) {
  return new Gateway({ muse: stub, stateDir, log: (line) => logs.push(line) });
}

test('a waiting approval is visible with its exact question and request id', async () => {
  const { stateDir } = workspace();
  const stub = createStubMuse();
  const gw = makeGateway(stub, stateDir);

  const out = await gw.ask({ prompt: PROMPT, account: null });
  assert.equal(out.kind, 'approval');
  assert.equal(stub.sends, 1, 'exactly one send');

  // One /state poll is all it takes.
  const state = gw.state();
  assert.equal(state.attention.count, 1);
  const item = state.attention.items[0];
  assert.equal(item.requestId, 'a1b2c3d4e5f6');
  assert.equal(item.approvalId, out.approval.approvalId);
  assert.match(item.question, /connect to Google Drive and read report\.md/);
  assert.equal(item.status, 'waiting');
  assert.ok(item.waitingMs >= 0, 'waiting time is computed');
  assert.equal(item.resumable, true);
  assert.equal(item.source, 'office');

  const desk = state.desks.find((d) => d.id === 'muse');
  assert.equal(desk.state, 'waiting-approval', 'the desk moves to waiting-approval');

  // The office view carries no prompt text.
  assert.ok(!JSON.stringify(state).includes(PROMPT), 'no prompt text in the state payload');
});

test('resume after approving in Muse reads the turn without sending the prompt again', async () => {
  const { stateDir } = workspace();
  const logs = [];
  const stub = createStubMuse();
  const gw = makeGateway(stub, stateDir, logs);
  const asked = await gw.ask({ prompt: PROMPT });

  // The person approves in the Muse app. This is the only place approval happens, and it is outside the gateway.
  stub.simulateHumanApprovalInMuse();

  const out = await gw.resume(asked.approval.approvalId);
  assert.equal(out.kind, 'reply');
  assert.match(out.reply, /STUB REPLY/);
  assert.equal(stub.sends, 1, 'the prompt was sent exactly once, ever');
  assert.equal(stub.resumes, 1);
  assert.equal(stub.resumeCalls[0].prompt, PROMPT, 'the prompt is passed only as the locator for the turn');
  assert.equal(stub.resumeCalls[0].id, 'a1b2c3d4e5f6');

  const record = gw.store.get(asked.approval.approvalId);
  assert.equal(record.status, 'done');
  assert.equal(record.decision.action, 'resume');
  assert.equal(record.locator, undefined, 'the locator is wiped when the record closes');

  const state = gw.state();
  assert.equal(state.attention.count, 0, 'the attention queue clears');
  assert.equal(state.desks.find((d) => d.id === 'muse').state, 'done');

  const events = gw.store.events().map((e) => e.code);
  assert.ok(events.includes('RESUME_READ'), 'the resume is logged');
  assert.ok(logs.every((line) => !line.includes(PROMPT)), 'no prompt text in the log');
});

test('decline closes the request, records the decision, and the same prompt is refused afterwards', async () => {
  const { stateDir } = workspace();
  const stub = createStubMuse();
  const gw = makeGateway(stub, stateDir);
  const asked = await gw.ask({ prompt: PROMPT });

  const out = await gw.decline(asked.approval.approvalId);
  assert.equal(out.kind, 'declined');
  assert.equal(stub.sends, 1);
  assert.equal(stub.resumes, 0, 'declining never touches the connector');

  const record = gw.store.get(asked.approval.approvalId);
  assert.equal(record.status, 'failed');
  assert.equal(record.decision.action, 'decline');
  assert.equal(record.closeReason, 'declined-by-user');
  assert.equal(gw.state().attention.count, 0);
  assert.equal(gw.state().desks.find((d) => d.id === 'muse').state, 'failed');

  const again = await gw.ask({ prompt: PROMPT });
  assert.equal(again.kind, 'refused');
  assert.equal(again.code, 'MUSE_REQUEST_CLOSED');
  assert.equal(stub.sends, 1, 'the declined prompt never goes out again');

  // The guard is on disk: a restart does not reopen it.
  const restarted = makeGateway(createStubMuse(), stateDir);
  const afterRestart = await restarted.ask({ prompt: PROMPT });
  assert.equal(afterRestart.kind, 'refused');
  assert.equal(afterRestart.code, 'MUSE_REQUEST_CLOSED');
});

test('still-waiting and approval-lost are named, and neither retries on its own', async () => {
  const { stateDir } = workspace();
  const stub = createStubMuse();
  const gw = makeGateway(stub, stateDir);
  const asked = await gw.ask({ prompt: PROMPT });
  const id = asked.approval.approvalId;

  stub.resumeScript = 'still-waiting';
  const waiting = await gw.resume(id);
  assert.equal(waiting.kind, 'still-waiting');
  assert.match(waiting.message, /still waiting for your approval/);
  assert.equal(stub.resumes, 1, 'exactly one resume attempt: no retry loop');
  assert.equal(gw.store.get(id).status, 'waiting', 'the record stays where it was');
  assert.equal(gw.state().attention.count, 1);

  stub.resumeScript = 'lost';
  const lost = await gw.resume(id);
  assert.equal(lost.kind, 'lost');
  assert.match(lost.message, /will not be sent again/);
  assert.equal(stub.sends, 1);
  assert.equal(gw.store.get(id).status, 'lost');
  assert.equal(gw.state().attention.count, 0);

  // A lost turn may still have run, so the prompt stays refused.
  const again = await gw.ask({ prompt: PROMPT });
  assert.equal(again.kind, 'refused');
  assert.equal(stub.sends, 1);
});

test('an expired request is named and stays closed', async () => {
  const { stateDir } = workspace();
  const stub = createStubMuse();
  const gw = makeGateway(stub, stateDir);
  const asked = await gw.ask({ prompt: PROMPT });

  stub.resumeScript = 'expired';
  const out = await gw.resume(asked.approval.approvalId);
  assert.equal(out.kind, 'expired');
  assert.equal(gw.store.get(asked.approval.approvalId).status, 'expired');
  assert.equal(stub.sends, 1);
  assert.equal((await gw.ask({ prompt: PROMPT })).code, 'MUSE_REQUEST_CLOSED');
});

test('an unverified outcome is never treated as an answer, and never resent', async () => {
  const { stateDir } = workspace();
  const stub = createStubMuse({ reply: 'MAYBE THIS TURN' });
  const gw = makeGateway(stub, stateDir);
  const asked = await gw.ask({ prompt: PROMPT });

  stub.resumeScript = 'unverified';
  const out = await gw.resume(asked.approval.approvalId);
  assert.equal(out.kind, 'unverified');
  assert.match(out.message, /cannot be tied to this request/);
  assert.equal(out.reply, 'MAYBE THIS TURN', 'the text comes back flagged, not hidden');
  assert.equal(gw.store.get(asked.approval.approvalId).status, 'unverified');

  const again = await gw.ask({ prompt: PROMPT });
  assert.equal(again.kind, 'refused');
  assert.equal(stub.sends, 1, 'unverified counts as unknown: no second send');
});

test('one live approval per prompt: a second ask is refused, not queued', async () => {
  const { stateDir } = workspace();
  const stub = createStubMuse();
  const gw = makeGateway(stub, stateDir);
  await gw.ask({ prompt: PROMPT });
  const second = await gw.ask({ prompt: PROMPT });
  assert.equal(second.kind, 'refused');
  assert.equal(second.code, 'MUSE_APPROVAL_PENDING');
  assert.equal(stub.sends, 1);
});

test('a pending approval the gateway did not create is still surfaced, without a resume it cannot do', async () => {
  const { stateDir } = workspace();
  const stub = createStubMuse();
  stub.pendingRows = [
    { requestId: 'deadbeefcafe', account: null, sentAt: new Date().toISOString(), status: 'waiting', chatMode: 'persistent', chatIdentity: null, expired: false },
  ];
  const gw = makeGateway(stub, stateDir);
  const state = gw.state();
  assert.equal(state.attention.count, 1);
  const item = state.attention.items[0];
  assert.equal(item.requestId, 'deadbeefcafe');
  assert.equal(item.question, null, 'the connector keeps no page wording');
  assert.equal(item.resumable, false, 'no locator, so the office does not offer a resume');
  assert.equal(item.source, 'connector');
});

test('no code path can approve: the gateway exposes no approve, deny or answer', () => {
  const { stateDir } = workspace();
  const gw = makeGateway(createStubMuse(), stateDir);
  for (const name of ['approve', 'deny', 'answer', 'answerApproval', 'autoApprove', 'approveAll']) {
    assert.equal(typeof gw[name], 'undefined', `gateway must not have ${name}()`);
  }
  assert.deepEqual(
    Object.getOwnPropertyNames(Object.getPrototypeOf(gw)).filter((n) => /approv|deny|answer|click/i.test(n)),
    [],
    'no approval-shaped method exists on the gateway'
  );
});
