# agents-gateway

A local Muse + Instinct gateway with a visual agent office: a Tabler dashboard, a Three.js office floor,
and the approval flow that lets the office show what Muse is asking for, resume after the person approves
it in Muse, and close a request they decline.

## Run

```bash
npm install          # nothing to install: the gateway has no dependencies
GATEWAY_TOKEN=$(node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))") \
MUSE_MCP_DIR=/path/to/muse-mcp \
node server.js
```

Open `http://127.0.0.1:4319/office?token=$GATEWAY_TOKEN` once; it sets a cookie and redirects.

| Variable | Meaning |
| --- | --- |
| `GATEWAY_TOKEN` | Required. 16 characters or more. Every route needs it |
| `MUSE_MCP_DIR` | The muse-mcp checkout (the directory holding `muse-browser.js`) |
| `GATEWAY_STATE_DIR` | Where approval records and the event log live (default `./.gateway-state/`) |
| `PORT` | Default `4319` |

The Muse connector is read from the environment the way muse-mcp reads it: `MUSE_CHAT_URL`,
`MUSE_ACCOUNTS`, `MUSE_ACCOUNT_DIR_<NAME>`, `MUSE_HEADLESS`, `MUSE_TIMEOUT_MS`, and the selectors.

## Tests

```bash
npm test
```

24 checks, offline, against a stub: no browser, no network, no Muse account, nothing sent.

## Preview the office without a Muse account

```bash
GATEWAY_TOKEN=preview-token-0123456789abcdef node scripts/preview-office.mjs
```

It seeds one waiting approval from the same stub the tests use and prints the URL.

## The approval flow

`ask` → waiting approval → `resume` (read the turn, never re-send) or `decline` (close, never re-send).

- Approval always happens in the Muse client, by the person. There is no approve path in this code.
- A prompt is never sent twice: while one approval is waiting, and after any close, the same prompt is
  refused.
- The office shows the page's own wording, the request id, the account, the chat and the waiting time,
  in the attention queue and the agent card detail panel. Decline sits inside «أدوات المكتب».

`DESIGN.md` has the states, the endpoints, the `/state` shape and the failure table. `SECURITY.md` has
the constraints and how each one is enforced.

## Files

```
gateway.js              ask / resume / decline / state
approvals.js            approval records, closed-prompt guard, field-only event log
server.js               token-gated HTTP surface
office.js               the office page
providers/muse/index.js the seam to muse-mcp (askMuseQueued in-process)
test/                   stub-based tests
scripts/preview-office.mjs  local preview with a scripted approval
```
