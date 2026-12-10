# When a request stops for approval

Some requests stop in the Muse client and wait for the person to allow them. The dialog is part of
the client, not the conversation, so the page shows a turn with no answer and nothing else.

`ask_muse` handles that without sending anything twice.

## What the tool does

- The call returns an error, `MUSE_NEEDS_APPROVAL`, naming a request id.
- A record is kept next to the browser profile: request id, account, which occurrence of the prompt
  this was, a SHA-256 of the prompt and its length, when it was sent, and its status. The prompt text
  itself is not stored.
- Nothing is resent. The person approves or denies in Muse.

## Checking on it later

`muse_request` with the request id shows the state without touching the browser, and `muse_status`
shows every request at once. To read the turn itself, call `ask_muse` again with
`resume: "<request id>"` (or `muse_resume` with the same id and prompt). A resume only reads; it never
sends. These are refused, each
with a named error and zero sends:

| Situation | Error |
| --- | --- |
| Still waiting for approval | `MUSE_APPROVAL_STILL_WAITING` |
| No record with that id | `MUSE_REQUEST_UNKNOWN` |
| Record belongs to another account | `MUSE_REQUEST_OTHER_ACCOUNT` |
| Resume sent with a different prompt | `MUSE_REQUEST_PROMPT_MISMATCH` |
| Record already closed | `MUSE_REQUEST_CLOSED` |
| Older than the 30 minute window | `MUSE_REQUEST_EXPIRED` (the guard stays) |
| The turn is gone from the conversation | `MUSE_APPROVAL_LOST` |
| More copies of that message than the record expected | `MUSE_REQUEST_AMBIGUOUS` |

## Why a reply is not returned

The page gives no stable identifier for a single turn. A reply can only be matched by its message
text, and an earlier identical turn looks the same. Returning text on that basis would hand back the
wrong answer with no sign anything was wrong.

So when something is written after the request, the tool reports `MUSE_RESULT_UNVERIFIED` and points
at the original conversation. The text is never passed off as the result.

## Repeating a request

There is no override parameter, because a calling model cannot supply the person's authority to repeat
a sensitive action. While a record for the same prompt was never verified - waiting, unverified,
expired, or lost - a plain call with that prompt is refused: `MUSE_APPROVAL_PENDING` or
`MUSE_OUTCOME_UNCERTAIN`.

That guard does not expire and it survives a restart, because the records live in the browser profile
on disk. The 30 minute window limits how long a turn can be looked for; it is not a statement that the
request is over, and it never re-opens the door to sending again.

Nothing in this tool clears it. This connector has no verified resolution path, so an uncertain request
stays with the person in the original Muse conversation: they check what happened there, and repeat it
there if they want it repeated. `node pending.js "<profile dir>" list` shows the records and is
read-only; there is no command that removes one, because a shell command is not an authorization
boundary for the tools that call this connector.

Two limits worth knowing. The guard matches the exact prompt text by hash, so a paraphrase of the same
intent is not protected: it is a different request as far as the tool can tell. And records are per
account, so the same text under a different account is a different record.

## What is assumed, not proved

Approval detection, the request record, and every path above are tested against `stub/muse-chat.html`,
a local page built to behave like the real one. None of it has been run against a live approval on the
real site. The approval dialog's own markup is matched by a configurable selector, so a change on the
site can make detection fail; a failure is reported as a named error, never as a successful reply.
