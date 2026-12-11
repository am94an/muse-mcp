# Approval flow in the office

A Muse request can stop in the Muse client and wait for the person to allow it. This is how the office
shows that stop, reads the turn after the person approves it, and closes a request the person declines,
without ever answering Muse's card on their behalf.

Three moves, and nothing else:

| Move | What it does | What it never does |
| --- | --- | --- |
| `ask` | Sends a prompt through the connector. If Muse stops for approval, keeps a record and puts it in the attention queue. | Retry, or send a second copy while one is waiting |
| `resume` | Reads the turn that is already in the chat, by request id. | Sends the prompt again, or loops until it is ready |
| `decline` | Closes the request here, records the decision, refuses that prompt from then on. | Calls the connector, or denies anything inside Muse |

## Where the flow lives

```
gateway.js            ask / resume / decline / state, and the two guards
approvals.js          durable approval records, the closed-prompt guard, the field-only event log
server.js             token-gated HTTP: GET /state, POST /actions/approval/{resume,decline}
office.js             the office page: attention queue, agent card detail panel, «أدوات المكتب»
providers/muse/       the seam to muse-mcp: askMuseQueued in-process, approval error parsing, pending records
test/                 stub-based tests: no browser, no network, no Muse account
```

## The record

One record per request that stopped for approval.

| Field | Meaning |
| --- | --- |
| `approvalId` | The office's own id (`ap_…`), what the two endpoints take |
| `requestId` | The connector's request id, the one `muse_resume` needs |
| `question` | What the page was asking, copied from the connector's `MUSE_NEEDS_APPROVAL` wording |
| `account`, `chatMode`, `chatIdentity` | Which profile, which kind of chat, which chat |
| `waitingSince` | When the stop was recorded; the office computes the waiting time from it |
| `status` | `waiting`, then `done` / `unverified` / `failed` / `expired` / `lost` / `closed` / `uncertain` |
| `decision` | `{ action: 'resume' \| 'decline', by: 'user', at }` once the person acts |
| `promptHash` | SHA-256 of the prompt; the only thing the closed-prompt guard compares |
| `locator` | Private. The prompt and context, used only as a locator for a resume. Wiped when the record closes |

The office never shows `locator` or `promptHash`. `publicView()` returns the id, the wording, the
metadata and a `resumable` flag, nothing more.

## States

```
ask ──► reply (done)                                    verified turn
  └──► approval (waiting) ──► resume ──► done            verified turn, prompt not re-sent
                          │          └─► unverified      text back, flagged, never resent
                          ├─► still waiting              message, record unchanged, no retry loop
                          ├─► lost / expired             closed, prompt refused afterwards
                          └─► decline ──► failed         closed by the person, prompt refused afterwards
```

The desk moves with it: `sent` → `waiting-approval` → `running` (on resume) → `done` or `failed`. Every
transition writes a field-only event (`approvalId`, `requestId`, `from`, `to`, `code`, `at`), to memory
and to `events.jsonl`.

## Surfacing: what `/state` carries

`GET /state` returns:

```json
{
  "desks": [{ "id": "muse", "state": "waiting-approval", "approvalId": "ap_1a2b3c4d", "requestId": "a1b2c3d4e5f6" }],
  "attention": {
    "count": 1,
    "items": [{
      "approvalId": "ap_1a2b3c4d",
      "requestId": "a1b2c3d4e5f6",
      "question": "Muse wants to connect to Google Drive and read report.md before it can continue.",
      "account": "main",
      "chatMode": "persistent",
      "chatIdentity": null,
      "deepLink": "https://muse.ai/",
      "status": "waiting",
      "waitingSince": "2026-12-11T00:12:00.000Z",
      "waitingMs": 42000,
      "resumable": true,
      "source": "office"
    }]
  },
  "connector": { "pending": 1, "unreconciled": 0 }
}
```

Two sources are merged by request id:

- **office records** — created by `ask`, so the wording is known and a resume is possible.
- **connector pending records** — read from muse-mcp's own `muse-pending` files. A request that stopped
  before a gateway restart is still visible, with `source: "connector"`, no wording (the connector keeps
  only hashes) and `resumable: false`, so the office offers only "Open in Muse" for it.

That merge is what makes the approval show up within one `/state` poll of it appearing, restart or not.

## The UI

- The approval appears in the existing attention queue as an item with the question and the request id.
- Clicking it opens the agent card detail panel, which holds the block: the page's wording, the request
  id, the account, the chat mode, the waiting time, then **Open in Muse** (the primary control) and
  **Resume** (secondary). Approval happens in Muse first, so Resume starts disabled with a line saying
  so, and unlocks once the person has opened that chat in Muse. Pressing it before that could only
  return "still waiting", and the page does not invite that.
- Opening the panel narrows the page instead of covering it, and the 3D view refits its camera to the
  space left, so the office stays centred and fully visible at both widths.
- **Decline / cancel** is a secondary control and stays inside «أدوات المكتب», together with "copy the
  request id" and "refresh". No new first-screen elements, no emoji.
- `/office#<requestId>` opens that approval directly. The token entry point accepts `&open=<requestId>`
  and redirects to that hash, so a link can land on one approval without putting the token in a URL that
  stays in the address bar.

## Failure handling

Every connector refusal gets its own message; none of them falls back to a retry.

| Connector code | Office behaviour |
| --- | --- |
| `MUSE_NEEDS_APPROVAL` on ask | Record created, attention item, desk `waiting-approval` |
| `MUSE_APPROVAL_STILL_WAITING` / `MUSE_NEEDS_APPROVAL` on resume | "Still waiting in Muse; approve or deny it there, then press Resume again." Record unchanged. One attempt, no loop |
| `MUSE_APPROVAL_LOST` | Closed as `lost`, message says nothing was sent and the prompt will not be sent again |
| `MUSE_REQUEST_EXPIRED` | Closed as `expired`, same rule |
| `MUSE_REQUEST_CLOSED` | Refused, nothing changes |
| `MUSE_OUTCOME_UNCERTAIN` | Closed as `uncertain`, prompt refused |
| `MUSE_APPROVAL_UNIDENTIFIED` | Refused with "open the Muse chat"; nothing was sent twice |
| Unverified turn | Text returned flagged, record `unverified`, prompt refused afterwards |
| Anything else | Record stays `waiting`, the code is shown, nothing is closed or retried |

## The seam to muse-mcp 1.2.0

`providers/muse/index.js` imports the connector in-process and depends on exactly four things, all
checked against muse-mcp main at `c5c6511`:

1. `askMuseQueued({ accountKey, prompt, context, cfg, mode })` → `{ reply, turn }`, or a `MuseError`.
2. The approval error's wording: `What the page is asking: "<detail>". Request id <12 hex>.` — the only
   place the question and the id come from. A stale approval names no id; then the newest
   `muse-pending` record for the same prompt hash is used, and if that is missing the call fails with
   `MUSE_APPROVAL_UNIDENTIFIED` rather than guessing.
3. `askMuseQueued({ resumeId })` for a resume: it reads, never sends.
4. `listPending` / `readPending` / `isExpired` from `pending.js` for the pending approvals in `/state`.

No file in muse-mcp is modified by this flow. Its own suite is untouched.

## Tests

`npm test` runs four files, 24 checks, offline:

- `test/approval-flow.test.mjs` — the five required behaviours plus the guards: surfaced with question
  and id; resume reads without a second send; decline closes and the prompt is refused afterwards
  (including after a restart); still-waiting and lost are named with no retry; unverified is never an
  answer and never resent; one live approval per prompt; a connector-only approval is surfaced without a
  resume the office cannot do; the gateway has no approve-shaped method.
- `test/server.test.mjs` — token on every route, cookie exchange, no approve route, same-origin POSTs, and
  no prompt text or token in `/state` or the logs.
- `test/office.test.mjs` — the block is in the detail panel, decline stays inside «أدوات المكتب», no
  emoji, the question is escaped, and no source file contains a click/approve path.
- `test/providers.test.mjs` — the approval error parse against the connector's real sentence, including a
  question with quotes in it and an id-less stale approval.

## What was not verified

Everything above is proved against a stub. Nothing here has been run against a live Muse approval: no
prompt was sent, no account was used, and no approval card was touched.
