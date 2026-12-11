// A scripted stand-in for muse-mcp. Same three methods as providers/muse/index.js, no browser, no
// network, no Muse account. It counts what reached it, which is how the tests prove that a resume read
// a turn instead of sending the prompt again.
import { MuseCallError } from '../../providers/muse/index.js';

export function createStubMuse({
  question = 'Muse wants to connect to Google Drive and read report.md before it can continue.',
  requestId = 'a1b2c3d4e5f6',
  reply = 'STUB REPLY: the turn was read.',
  account = null,
} = {}) {
  const stub = {
    kind: 'stub',
    sends: 0,
    resumes: 0,
    resumeCalls: [],
    pendingRows: [],
    // The script for the next resume: 'verified' | 'still-waiting' | 'lost' | 'unverified' | 'expired' | 'closed'
    resumeScript: 'verified',
    // Set by the test to stand in for the person approving in the Muse app. Nothing in the gateway calls this.
    simulateHumanApprovalInMuse() {
      stub.approved = true;
    },
    approved: false,

    accounts() {
      return [{ name: account, chatUrl: 'https://muse.ai/' }];
    },
    chatUrl() {
      return 'https://muse.ai/';
    },

    async ask({ prompt }) {
      stub.sends += 1;
      stub.lastAsk = { prompt };
      if (!stub.approved) {
        // The same normalized shape the live provider returns when the connector stops for approval.
        return {
          kind: 'approval',
          requestId,
          question,
          account,
          chatMode: 'persistent',
          chatIdentity: null,
          deepLink: 'https://muse.ai/',
        };
      }
      return { kind: 'reply', reply, attribution: 'verified', chatMode: 'persistent', chatIdentity: null };
    },

    async resume({ requestId: id, prompt }) {
      stub.resumes += 1;
      stub.resumeCalls.push({ id, prompt });
      const script = stub.resumeScript;
      if (script === 'still-waiting') {
        throw new MuseCallError('MUSE_APPROVAL_STILL_WAITING', 'request is still waiting for approval and nothing was sent.');
      }
      if (script === 'lost') throw new MuseCallError('MUSE_APPROVAL_LOST', 'the turn is no longer in this conversation.');
      if (script === 'expired') throw new MuseCallError('MUSE_REQUEST_EXPIRED', 'the record is older than 30 minutes.');
      if (script === 'closed') throw new MuseCallError('MUSE_REQUEST_CLOSED', 'the request is already closed.');
      if (script === 'unverified') {
        return { kind: 'reply', reply, attribution: 'unverified', chatMode: 'persistent', chatIdentity: null };
      }
      return { kind: 'reply', reply, attribution: 'verified', chatMode: 'persistent', chatIdentity: null };
    },

    pending() {
      return stub.pendingRows;
    },
  };
  return stub;
}
