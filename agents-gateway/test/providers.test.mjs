// The seam to muse-mcp: its approval error is the only place the page's wording and the request id come
// from, so the parse is tested against the connector's real sentence, including a question with quotes
// in it and a stale approval that names no id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readApprovalError } from '../providers/muse/index.js';

// The sentence muse-mcp's approvalError() builds (muse-browser.js), with a question of our own.
function approvalMessage(detail, requestId) {
  const id = requestId ? ` Request id ${requestId}.` : '';
  return (
    'Muse is waiting for your approval in the Muse client, so the task is neither finished nor refused. ' +
    `What the page is asking: "${detail}".${id} Approve or deny it in Muse (the Muse app or the Muse web ` +
    'client), then call ask_muse again with the same prompt and context: it reads the finished turn ' +
    'instead of sending the prompt again.'
  );
}

test('the question and the request id are read from the connector wording', () => {
  const parsed = readApprovalError(
    approvalMessage('Approve: Muse wants to connect to Google Drive and read report.md before it can continue.', 'a1b2c3d4e5f6')
  );
  assert.equal(parsed.requestId, 'a1b2c3d4e5f6');
  assert.equal(parsed.question, 'Approve: Muse wants to connect to Google Drive and read report.md before it can continue.');
});

test('quotes inside the question do not cut it short', () => {
  const detail = 'Muse wants to run "npm install" and then "npm test" in your project folder.';
  const parsed = readApprovalError(approvalMessage(detail, 'deadbeefcafe'));
  assert.equal(parsed.question, detail);
  assert.equal(parsed.requestId, 'deadbeefcafe');
});

test('a stale approval with no request id yields a null id, never a guessed one', () => {
  const parsed = readApprovalError(approvalMessage('Muse wants to open a new tab.', null));
  assert.equal(parsed.requestId, null);
  assert.equal(parsed.question, 'Muse wants to open a new tab.');
});

test('an unrelated error yields nothing rather than a wrong value', () => {
  const parsed = readApprovalError('MUSE_TIMEOUT: the page did not answer in 180s.');
  assert.deepEqual(parsed, { question: null, requestId: null });
});
