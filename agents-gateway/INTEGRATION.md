# Wiring this into agents-gateway

This directory is a working, tested module set. It is not a change to muse-mcp: muse-mcp owns the tool
surface, the gateway consumes it in-process, and nothing in this branch edits a muse-mcp file. Its own
suite (68 checks) passes on this commit untouched.

Everything here was built and tested against muse-mcp 1.2.0 on main (`c5c6511`).

## Files

| File | What it is |
| --- | --- |
| `gateway.js` | `ask` / `resume` / `decline` / `state`, the two send guards, desk state, field-only events |
| `approvals.js` | Durable approval records, the closed-prompt guard, `publicView()` |
| `server.js` | Token-gated HTTP: `GET /state`, `POST /actions/approval/resume`, `POST /actions/approval/decline` |
| `office.js` | The office page: attention queue, agent card detail panel, «أدوات المكتب» |
| `providers/muse/index.js` | The seam to muse-mcp: `askMuseQueued` in-process, approval-error parsing, pending records |
| `test/` | Stub-based tests, offline: no browser, no network, no Muse account |
| `scripts/preview-office.mjs` | Local preview of the page with a scripted approval |

## The five touch points

1. **Provider.** Copy `providers/muse/index.js` next to your gateway. It imports muse-mcp by path
   (`MUSE_MCP_DIR`) and exposes exactly `ask`, `resume`, `pending`, `accounts`, `chatUrl`. It has no
   approve, deny or click method, and it must not gain one.

2. **Ask.** Where the gateway currently calls `askMuseQueued` directly, call `gateway.ask({ prompt,
   context, account, mode })`. It returns `{ kind: 'reply' }`, `{ kind: 'approval', approval }`,
   `{ kind: 'refused', code, message }` or `{ kind: 'error' }`. The approval case is what the office
   shows; the refused case must never be retried.

3. **`/state`.** Add `gateway.state()` to the payload. `state().attention.items` is the list the office
   renders; each item carries `requestId`, `question`, `account`, `chatMode`, `chatIdentity`, `deepLink`,
   `waitingSince`, `waitingMs`, `resumable` and `source` (`office` for a record this gateway created,
   `connector` for one it found in muse-mcp's pending files after a restart). `state().desks` is the
   per-desk state: `sent`, `waiting-approval`, `running`, `done`, `failed`.

4. **Two routes.** `POST /actions/approval/resume` and `POST /actions/approval/decline`, both taking
   `{ id }` (the `approvalId`). They must sit behind the gateway's existing token gate. Do not add an
   approve route: approval happens in the Muse client, and a route for it would be a way to bypass that.

5. **The panel.** Copy the approval block from `office.js` into the agent card detail panel: the quoted
   wording, the request id, the account, the chat mode, the waiting time, then **Open in Muse** (primary)
   and **Resume** (secondary, disabled until the person has opened that chat in Muse). Decline / cancel
   stays inside «أدوات المكتب». Nothing new on the first screen.

## Environment

| Variable | Meaning |
| --- | --- |
| `MUSE_MCP_DIR` | The muse-mcp checkout (the directory holding `muse-browser.js`) |
| `GATEWAY_TOKEN` | Required by `server.js`; 16 characters or more |
| `GATEWAY_STATE_DIR` | Where `approvals.json` and `events.jsonl` live |

The Muse connector reads the same variables muse-mcp already uses: `MUSE_CHAT_URL`, `MUSE_ACCOUNTS`,
`MUSE_ACCOUNT_DIR_<NAME>`, `MUSE_HEADLESS`, `MUSE_TIMEOUT_MS`, and the selectors.

## Verify

```bash
cd agents-gateway && npm test
```

24 checks, offline. They cover: the approval surfaced with its question and id; resume reading the turn
with the send counter unchanged; decline closing the request and the prompt being refused afterwards,
including after a restart; still-waiting, lost and expired handled with no retry; unverified never
treated as an answer and never resent; no approve path in the gateway, the routes or the sources.

## What must not change

- **No approve path.** No function, route or button may approve, deny, click or answer Muse's card.
- **Decline closes; it does not deny.** The gateway closes its own record and refuses that prompt. If the
  dialog is still open in Muse, the person denies it there.
- **The prompt is a locator, not a payload.** It is kept only while a request waits, never returned by an
  endpoint, never logged, and wiped when the record closes. Only its SHA-256 survives, for the guard.
- **An unknown outcome is never resent.** `unverified`, `lost`, `expired` and `uncertain` all keep the
  prompt refused, in memory and after a restart.
