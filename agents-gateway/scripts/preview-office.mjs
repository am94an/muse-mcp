// Local preview of the office with a scripted approval, for screenshots and for looking at the UI
// without a Muse account, a browser profile or a network call.
//
//   GATEWAY_TOKEN=... node scripts/preview-office.mjs
//
// It uses the same stub the tests use: the prompt is counted, never sent anywhere.
import { Gateway } from '../gateway.js';
import { createOfficeServer } from '../server.js';
import { createStubMuse } from '../test/support/stub-muse.js';

const token = process.env.GATEWAY_TOKEN || 'preview-token-0123456789abcdef';
const port = Number(process.env.PORT || 4319);
const stub = createStubMuse();
const gateway = new Gateway({ muse: stub, stateDir: process.env.GATEWAY_STATE_DIR || '/tmp/gw-preview-state' });

const asked = await gateway.ask({ prompt: 'send a message to my friend' });
if (asked.kind !== 'approval') {
  console.error('the stub did not produce an approval:', asked);
  process.exit(1);
}

const server = createOfficeServer({ gateway, token });
server.listen(port, '127.0.0.1', () => {
  console.log(`http://127.0.0.1:${port}/office?token=${token}#${asked.approval.requestId}`);
});
