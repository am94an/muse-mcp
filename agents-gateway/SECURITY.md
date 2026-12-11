# Security notes: the approval flow

The approval decision belongs to the person, in the Muse client. The office can show the stop, link to
it, read the turn after it, and close a request. It cannot approve, and it cannot make a prompt go out
twice.

## The hard constraints, and where each one is enforced

**Never auto-approve.** No code path approves, clicks or answers an approval card.

- The provider's whole surface is `ask`, `resume`, `pending`, `accounts`, `chatUrl`. There is no approve,
  deny or click method anywhere in `providers/`, `gateway.js` or `server.js`.
- `resume` maps to `askMuseQueued({ resumeId })`, which reads the turn and never sends.
- `POST /actions/approval/approve` returns 404: the route does not exist.
- Tests: `no code path can approve`, `the only actions the server exposes are resume and decline`,
  `no source file has an approve, deny or page-click path`.

**Never bypass Muse's approval.** The office never talks to Muse's dialog. It reads what the connector
reports and, after the person says they approved, asks the connector to read the turn. If the person has
not approved, the connector answers `MUSE_APPROVAL_STILL_WAITING` and the office shows that; it does not
try again on its own.

**Never re-send a prompt after an unknown outcome.** Three layers, and none of them weakens another:

1. muse-mcp's own guard: a record whose outcome was never verified (`waiting`, `unverified`, `expired`,
   `lost`) blocks the same prompt, in memory and across restarts, and `unverified` counts as unknown.
2. The gateway's waiting guard: while one approval for this exact prompt is `waiting`, a second `ask` is
   refused with `MUSE_APPROVAL_PENDING` before the connector is called at all.
3. The gateway's closed guard: once a record closes — resumed, declined, lost, expired, unverified — the
   prompt hash and account are kept in `approvals.json` and the same prompt is refused with
   `MUSE_REQUEST_CLOSED`, including after a restart.

A decline is therefore final at the office: the prompt cannot be sent again from here. Repeating it is
the person's decision, made in Muse.

**A declined request is closed and never retried.** `decline` writes `status: failed`,
`closeReason: declined-by-user`, a `decision` entry, and the closed-guard row. It never calls the
connector, so nothing can reach Muse from a decline.

## What is stored, and what is not

- **Prompt text.** Kept only while a request is waiting, inside the record's private `locator`, because
  a resume needs the exact prompt as the locator for the turn. It is never returned by any endpoint
  (`publicView()` strips it), never written to a log, and deleted the moment the record closes. Only its
  SHA-256 survives, and only to refuse it later.
- **The page's approval wording.** Kept so the office can show what Muse is asking. It is Muse's page
  text, so it is treated as untrusted: it is escaped before rendering (`esc()` in `office.js`), never
  inserted as markup, never used to build a URL, and never acted on as an instruction. If it is missing,
  the office says so and points at Muse instead of guessing.
- **The connector's request id and chat identity.** Kept; needed to resume and to deep-link.
- **Files.** `approvals.json` and `events.jsonl` are written `0600` inside the gateway state directory.
  Events are fields only: `approvalId`, `requestId`, `from`, `to`, `code`, `at`. No prompt, no page text,
  no token.
- **Logs.** Request lines are `method` + `path` only, so a token in a query string and a body cannot reach
  a log file. Test: `a waiting approval is in /state within one poll, and no prompt text or token is in
  the state or the logs`.

## The HTTP surface

- Every route needs the token: `Authorization: Bearer …` or the `gw_token` cookie.
- The page is opened once with `?token=…`, which is exchanged for an `HttpOnly; SameSite=Strict` cookie
  and a redirect to `/office`, so the token does not stay in the address bar.
- The server refuses to start without `GATEWAY_TOKEN` of at least 16 characters.
- POSTs must be `application/json` and same-origin (`Origin` must match `Host`), so another site cannot
  drive the office through the browser.
- Bodies are capped at 8 KB, responses are `no-store`, and the page is `X-Frame-Options: DENY`.
- `/health` is the only route without the token, and it returns `{ ok: true }` and nothing else.

## Limits worth knowing

- **Not proved against a live approval.** Everything is tested against a stub. Approval detection on the
  real site is muse-mcp's job, and its own docs say the dialog's markup is matched by a configurable
  selector; a site change can make detection fail. A failure is reported as a named error, never as a
  successful reply.
- **The 30 minute window.** muse-mcp can only match a turn for 30 minutes. After that the office closes
  the record as `expired` and refuses the prompt; it does not pretend the request is over.
- **Paraphrases are not protected.** The guard compares exact prompt text. A reworded request is a
  different hash. This is muse-mcp's documented limit and the office inherits it.
- **Decline is not a deny.** The office closes its own record. If the dialog is still open in Muse, the
  person denies it there; nothing in the office answers Muse's card, and the office says so in the
  message it shows after a decline.
- **Restarts.** Approval records are on disk, so a restart does not lose a waiting request. A record the
  gateway did not create is still surfaced from the connector's own pending files, but without the
  wording and without a resume, because the gateway has no locator for it.
