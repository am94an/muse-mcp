# muse-mcp

An MCP server for **Muse** (muse.ai): `ask_muse` sends a prompt to the Muse web chat in a real browser
and returns the assistant's reply as text, and five small tools around it expose the request itself -
its id, its state, whether the browser is actually ready, and a read-only look at the chat.

Muse has no public API and no API key, so this drives the web client the way a person does — Playwright,
a persistent Chromium profile you sign into once, and the reply read out of the page. It is a stdio
MCP server: any client that can launch a local MCP server can use it. Built and tested with
**Hermes Agent** and **OpenCode**.

- Model Context Protocol server, stdio transport, no network listener
- `ask_muse`: one prompt in, one answer out
- `muse_ask` and `muse_request`: a request id and its state, so a long answer cannot time a client out
- `muse_status`: readiness, reported apart from queue acceptance
- `muse_inspect`: a read-only look at the chat, which cannot send anything
- Persistent browser profile: you log in to Muse once
- Named tool errors instead of silent failures or empty answers
- Nothing to configure beyond the login in the default mode: the Muse page selectors are built in

![MCP Inspector connected to muse-mcp, listing the ask_muse tool and its schema](docs/screenshot-tools.png)

*MCP Inspector 2.18.0 connected to this server. The capture is against the bundled test fixture in
`stub/`, not a live Muse account: it shows the tool exactly as a client sees it.*

## The tool

### `ask_muse`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `prompt` | string | yes | The task or question to send to Muse. |
| `context` | string | no | Context prepended to the prompt, separated by a blank line (file contents, earlier steps, a spec). |
| `mode` | `persistent` \| `fresh` | no | Which chat the request runs in. Default `persistent`, the existing chat. `fresh` starts a new chat for this request, so the chat itself proves which reply belongs to it. |
| `resume` | string | no | Request id from a `MUSE_NEEDS_APPROVAL` error. Reads that turn after you approve it in Muse, and never sends the prompt again. |
| `account` | string | no | Which Muse account, when `MUSE_ACCOUNTS` is set. Each account is its own browser profile. |

Returns the assistant reply as plain text. If a single Muse turn arrives as several bubbles, all of
them come back in order. Every failure is an MCP tool error whose message starts with a stable code:

| Code | Meaning |
| --- | --- |
| `MUSE_NEEDS_APPROVAL` | Muse stopped and is asking you something in the app. The error quotes what the page is asking. |
| `MUSE_NOT_LOGGED_IN` | The saved session is gone. Run `npm run login`. |
| `MUSE_NO_REPLY` | The prompt went out but nothing came back. |
| `MUSE_TIMEOUT` | No finished reply within the cap. Carries whatever Muse had written when the clock ran out. |
| `MUSE_SEND_FAILED` | The prompt never reached the chat. |
| `MUSE_PAGE_LOAD` | The chat page did not load. |
| `MUSE_INPUT_NOT_FOUND` | The composer selector did not match (Muse changed its page). |
| `MUSE_BROWSER` | Anything else from the browser layer. |
| `MUSE_RESULT_UNVERIFIED` | A reply came back but could not be tied to the request. The text is included and prefixed `UNVERIFIED (<check>)`, with the failing check named and structural counts only. |
| `MUSE_NOT_SENT` | The prompt never reached the browser. Nothing was sent, and the same prompt can be asked again. |
| `MUSE_OUTCOME_UNCERTAIN` | The browser died after the prompt may have gone out. That exact prompt is refused from then on, including after a restart. |
| `MUSE_APPROVAL_PENDING`, `MUSE_APPROVAL_STILL_WAITING` | Muse is still asking for approval on this request, so nothing new is sent while it is open. |
| `MUSE_APPROVAL_LOST` | The approval card went away without an approval. Nothing was sent; check the chat in Muse. |
| `MUSE_STILL_RUNNING` | That request is still in flight. Read it with `muse_request` and the id the error gives. |
| `MUSE_FRESH_CHAT_UNSUPPORTED` | `fresh` mode was asked for but no control that starts a new chat is configured. Run `muse_inspect`, then set `MUSE_SELECTOR_NEW_CHAT`. Nothing was sent. |
| `MUSE_CHAT_MODE_INVALID` | `mode` was neither `persistent` nor `fresh`. Nothing was sent. |
| `MUSE_CHAT_IDENTITY_UNKNOWN` | A new chat was started but the page address did not change, so the request could not be tied to it afterwards. Nothing was sent. |
| `MUSE_CHAT_NOT_FOUND` | A resume could not find the chat the request recorded. Read the answer in Muse. |
| `MUSE_INSPECT_REFUSED` | `muse_inspect` reached a step that would type, click or send, so it stopped without touching the page. |
| `MUSE_UNKNOWN_REQUEST`, `MUSE_REQUEST_OTHER_ACCOUNT` | No request with that id, or the request belongs to another account. Nothing was sent. |
| `MUSE_REQUEST_PROMPT_MISMATCH`, `MUSE_REQUEST_CLOSED`, `MUSE_REQUEST_EXPIRED`, `MUSE_REQUEST_AMBIGUOUS` | A resume was refused: the prompt does not match the record, the request is already finished, the record is too old to trust, or it cannot be told apart from another one. Nothing was sent. |
| `MUSE_UNKNOWN_ACCOUNT`, `MUSE_BAD_ACCOUNTS` | The account named is not configured, or `MUSE_ACCOUNTS` has a bad or duplicate name. The error lists the names that are valid. |
| `MUSE_EMPTY_PROMPT` | `prompt` was empty after trimming. |
| `MUSE_HARD_CAP` | An internal wait hit its cap and was stopped. The per-call cap is `MUSE_TIMEOUT_MS`. |

### The request protocol

`ask_muse` is the whole tool for most clients. The other five expose the request it creates, which is
what you want when an answer can outlive a client timeout.

| Tool | What it does |
| --- | --- |
| `muse_ask` | Queues the same task and returns a request id at once. |
| `muse_request` | Reads one request: state, stage, the reply when it is verified, or the named error. |
| `muse_resume` | Continues a request the user approved in Muse. It never sends the prompt again. |
| `muse_status` | Worker readiness per account (with the worker's pid), the request in flight, and how many are in each state. |
| `muse_inspect` | Read-only: opens the saved profile, goes to the configured chat and reports its structure. It sends no prompt, answers no approval and resumes nothing; if any step reached for a write it stops and says so. |

### Which chat a request runs in

`mode` is a per-request choice, and every result says which one produced it:

- `persistent` (the default): the existing chat. Context is kept, and a reply is tied to the request by
  structure: the bubble carrying the prompt must still hold it, new assistant bubbles must appear, and the
  text must read the same twice. When that does not hold, the text still comes back, flagged
  `UNVERIFIED (<check>)` with the failing check named.
- `fresh`: a new chat is started for the request (needs `MUSE_SELECTOR_NEW_CHAT`), so the chat itself is the
  proof and the structural checks are not needed. The chat's address is recorded with the request, which is
  how a resume after a restart reads that same chat without sending anything.

Neither mode ever sends the same prompt twice after an unknown outcome, and that guard survives a restart.

States: `queued`, `sent`, `waiting-approval`, `running`, `done`, `unverified`, `failed`, `uncertain`.
Queue acceptance is not readiness: `muse_ask` reports `queued` and the worker state as two fields.

Three rules the states exist to enforce:

- **An unknown outcome is never resent.** If the browser dies after the prompt went out, the request
  becomes `uncertain` and that exact prompt is refused from then on, including after a restart. Check
  the chat in Muse; repeating it is your decision, made there.
- **A reply is only trusted when it can be tied to the request.** Muse's page exposes no stable
  per-turn id, so attribution rests on structure: the bubble that carried the prompt must still be
  there, the reply bubbles must be new, and the text must read the same twice. When that fails the
  reply still comes back, marked `unverified` and prefixed `UNVERIFIED (<check>)`, so you can decide
  what to do with text that may belong to an earlier turn. It is never presented as a verified answer.
- **State outlives the process.** Requests are stored next to the browser profiles, so a restart closes
  out whatever it interrupted: a request that had been sent becomes `uncertain`, one that had not
  becomes `failed` and can be asked again.

## Requirements

- Node.js 18 or newer
- Windows 10/11, macOS, or Linux
- A Muse account at [muse.ai](https://muse.ai/)
- About 200 MB of disk for the Chromium build Playwright downloads

## Install

### Windows, one step

Unzip the folder anywhere and double-click **`setup.cmd`**. Then sign in to Muse in the window it
opens and press Enter. That is the whole install.

`setup.cmd` checks for Node, installs the dependencies, downloads Chromium, adds the tool to
`~/.hermes/config.yaml` and to `opencode.json` when those files already exist, and starts the one-time
login. It never rewrites a config file it cannot parse: it writes the block beside the file and tells
you where to paste it, and it keeps a `.before-muse` backup of any file it does edit.

### Manual, any OS

```bash
npm install
npx playwright install chromium
npm run login     # sign in to Muse once, press Enter
```

`npm run login` opens Chromium with the persistent profile in `browser-profile/` and waits. Everything
after that reuses the session. The same command prints candidate page selectors if Muse ever changes
its markup.

## Register it in a client

### Hermes Agent

`~/.hermes/config.yaml`, under the existing `mcp_servers:` key:

```yaml
mcp_servers:
  muse:
    command: 'node'
    args: ['C:\muse-mcp\server.js']
    cwd: 'C:\muse-mcp'
    env:
      MUSE_USER_DATA_DIR: 'C:\muse-mcp\browser-profile'
      MUSE_CHAT_URL: 'https://muse.ai/'
      MUSE_HEADLESS: 'false'
      MUSE_TIMEOUT_MS: '180000'
    timeout: 240
    idle_timeout_seconds: 900
```

Then `/reload mcp` in a running session. `timeout` is Hermes' tool-call timeout in seconds; if your
build reads it in milliseconds, use `240000`.

### OpenCode

`opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "muse": {
        "type": "local",
        "command": ["node", "C:\\muse-mcp\\server.js"],
        "cwd": "C:\\muse-mcp",
        "environment": {
          "MUSE_USER_DATA_DIR": "C:\\muse-mcp\\browser-profile",
          "MUSE_CHAT_URL": "https://muse.ai/",
          "MUSE_HEADLESS": "false",
          "MUSE_TIMEOUT_MS": "180000"
        },
        "codemode": false
      }
    }
  }
}
```

`codemode: false` exposes the tool directly instead of through Code Mode.

### Any other MCP client

Most clients take a stdio server as a command plus arguments and an environment map:

```json
{
  "mcpServers": {
    "muse": {
      "command": "node",
      "args": ["/absolute/path/to/muse-mcp/server.js"],
      "env": { "MUSE_USER_DATA_DIR": "/absolute/path/to/muse-mcp/browser-profile" }
    }
  }
}
```

## Example

The server advertises six tools. `ask_muse` is unchanged:

```json
{
  "tools": [
    {
      "name": "ask_muse",
      "description": "Send a task to the Muse web chat in a browser and return the assistant reply as plain text. ...",
      "inputSchema": {
        "type": "object",
        "properties": {
          "prompt": { "type": "string", "minLength": 1 },
          "context": { "type": "string" },
          "mode": { "type": "string", "enum": ["fresh", "persistent"] },
          "resume": { "type": "string" },
          "account": { "type": "string" }
        },
        "required": ["prompt"]
      }
    }
  ]
}
```

A call:

```json
{ "name": "ask_muse", "arguments": { "prompt": "Reply with exactly: PONG-1 and nothing else." } }
```

and the result:

```json
{ "content": [{ "type": "text", "text": "PONG-1" }] }
```

`muse_ask`, `muse_request`, `muse_resume` and `muse_status` are described under
[the request protocol](#the-request-protocol) above.

That pair is from the first live check against the real Muse chat: the reply bubble was complete and
visible three seconds after the prompt was sent.

## How it works

1. Launches Chromium with a persistent user-data directory, so the Muse session survives restarts.
2. Opens the chat (`https://muse.ai/` — the site root is the chat), waits for the composer.
3. Types the prompt (with `context` first, if given) and clicks the send button, or presses Enter.
4. Waits for a new assistant bubble, then returns it once its text has stopped changing and nothing on
   the page says Muse is still working: no skeleton in the newest bubble, no visible stop control, no
   disabled composer.
5. Closes the browser. One browser process per account profile serves one call at a time, so calls to
   the same account queue while calls to different accounts run together.

The MCP entry and the browser are separate processes. `server.js` owns the tools and the request state
and never loads Playwright; `worker.js` owns the browser. A browser that will not start, hangs or dies
is therefore a state on a request instead of a dead tool call.

Two behaviours worth knowing:

- **Approval prompts are detected structurally.** A dialog, overlay or alert that appears after the
  prompt went out and was not there before is treated as Muse asking the user something, and its own
  text comes back in a `MUSE_NEEDS_APPROVAL` error. No Muse-specific selector is needed;
  `MUSE_SELECTOR_APPROVAL` overrides it if the exact markup is known.
- **A stripped environment is repaired.** Some MCP hosts pass a server only the variables from its
  config instead of their whole environment. The server fills in what Chromium needs (`SYSTEMROOT`,
  `USERPROFILE`, `TEMP`, `PATH` on Windows) and never overwrites a variable that is already set.

## Configuration

Everything is optional; the defaults are the values verified against the live page.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MUSE_CHAT_URL` | `https://muse.ai/` | Page to open. |
| `MUSE_USER_DATA_DIR` | `./browser-profile` | Persistent Chromium profile (the saved login). |
| `MUSE_HEADLESS` | `false` | `true` hides the browser window. |
| `MUSE_TIMEOUT_MS` | `180000` | Hard cap per call, milliseconds. Raise it for long agentic tasks. |
| `MUSE_SETTLE_MS` | `6000` | Reply text must be unchanged this long before it is returned. |
| `MUSE_SEND_WAIT_MS` | `20000` | How long to wait for the prompt to appear in the chat. |
| `MUSE_SELECTOR_INPUT` | `textarea[placeholder="Message"]` | Composer. |
| `MUSE_SELECTOR_SEND` | `button[aria-label="Send"]` | Send button. Empty string = press Enter. |
| `MUSE_SELECTOR_REPLY` | `[data-message-item="true"][data-message-role="assistant"]` | Assistant bubbles. |
| `MUSE_SELECTOR_STREAMING` | `[data-slot="skeleton"]` | "Still writing", checked inside the newest bubble. |
| `MUSE_SELECTOR_STOP` | `button[aria-label*="stop" i]` | A visible stop control means still working. |
| `MUSE_SELECTOR_APPROVAL` | *(empty)* | Optional exact selector for the approval card. |
| `MUSE_APPROVAL_TEXT` | *(empty)* | Optional regex on page text for the approval prompt. |
| `MUSE_SELECTOR_NEW_CHAT` | *(empty)* | Control that starts a new chat. Required for `mode: "fresh"`. |
| `MUSE_SELECTOR_ITEMS` | `[data-message-item="true"]` | Every message in the chat, both roles. |
| `MUSE_SELECTOR_LOGIN_WALL` | *(empty)* | Optional exact selector for the signed-out page. |
| `MUSE_STATE_DIR` | `<profile>/.muse-state` | Where request state lives, so it outlives the process. |
| `MUSE_ACCOUNTS` | *(empty)* | Comma-separated account names, e.g. `work,personal`. One browser profile each. |
| `MUSE_ACCOUNT_DIR_<NAME>` | `./browser-profile/<name>` | Profile directory for one account. |
| `MUSE_CHAT_URL_<NAME>` | `MUSE_CHAT_URL` | Page for one account, if it differs. |
| `MUSE_DEFAULT_ACCOUNT` | first in `MUSE_ACCOUNTS` | Account used when a call does not name one. |

## Several accounts

One Muse login lives in one browser profile, so two accounts means two profiles. Set `MUSE_ACCOUNTS`
to a comma-separated list of names and the server keeps one Chromium profile per name, each holding
its own saved login:

```yaml
env:
  MUSE_ACCOUNTS: 'work,personal'
```

Sign in to each one once:

```bash
npm run login -- --account work
npm run login -- --account personal
```

`ask_muse` then takes an optional `account` argument. Calls to different accounts are separate
browsers, so they can run at the same time; two calls to the same account wait for each other, because
one profile cannot serve two browsers at once. Naming an account that is not configured fails with
`MUSE_UNKNOWN_ACCOUNT` and lists the names that are, rather than quietly using the default.

What this does not do. It does not give a single Muse account more throughput, and it does not switch
accounts inside a page: Muse's web app has no account switcher, so switching means signing that
profile in again. Whether you may hold more than one Muse account is between you and Muse, and this
tool creates no accounts.

## Limitations

- **It drives a web UI, so Muse can break it.** The selectors and the settle rule were confirmed
  against the live chat on 10 December 2026. If Muse redesigns its page, `npm run login` prints
  candidate selectors and the `MUSE_SELECTOR_*` variables are the fix. This is not a supported API.
- **Muse can stop and ask for approval.** Muse runs on its own cloud machine and some actions need the
  account holder to approve them. The tool reports `MUSE_NEEDS_APPROVAL` with the page's own wording
  instead of hanging, but it cannot approve anything for you.
- **Text only.** Files, images and artifacts Muse creates stay in Muse's own environment. Nothing is
  downloaded, and there is no tool calling: the client does the work, Muse answers.
- **One profile, one account, one call at a time, per account.** A call costs a browser launch and a
  page load. Without `MUSE_ACCOUNTS` the tool uses the single profile `npm run login` created, and
  calls run one after another; more than one account showing in Muse's own app does not give it
  several. With `MUSE_ACCOUNTS`, each account has its own profile, so calls to different accounts run
  at the same time while calls to one account still queue.
- **Automating your own account carries risk.** Muse's terms may treat scripted traffic as abuse, and
  an account can be limited or suspended. That risk is yours to accept before you use it on an account
  you care about. Nothing here tries to hide the traffic or get past a check.
- **The structural turn check has not held on the live page yet.** Muse exposes no stable per-turn id,
  so a reply is tied to its request by the prompt boundary, the new bubbles and a second read. Against
  the local fixture those checks hold. On the one live run so far (10 December 2026) the prompt-bubble
  check failed on the real page, so a reply that fails them comes back flagged rather than withheld.
  That is also why `fresh` mode exists: a chat started for the request holds exactly one prompt and one
  reply, so the chat itself ties the answer to the request. Treat structural attribution in
  `persistent` mode as unconfirmed on the real page until a live run verifies it.
- **Not a Muse API client.** It does not call or replay Muse's internal endpoints; it operates the page
  in a browser.

## Development

```bash
npm test
```

68 checks, no network, none of them against the real Muse. 48 drive the real server over stdio against
`stub/muse-chat.html`, a local `file://` fixture that mimics the chat: the tool surface, a reply with
context, a turn split into two bubbles, a turn that pauses mid-answer with a stop control up, approval
by selector, approval found with no selector, no reply, a timeout with partial state, a send that never
lands, an empty prompt rejected by the schema, a missing session, and the account and approval paths
(12 stub, 9 account, 27 approval). Four cover the environment repair, including a server started with
nothing but its `MUSE_*` variables still launching Chromium. Sixteen cover the request protocol: queue
acceptance against readiness, attribution both ways (a verified turn, and an unverified one returned
flagged with the failing check named), `persistent` and `fresh` modes, a browser killed before and
after a send, restart recovery, resume by chat identity, account isolation, and a sanitized launch
failure. The crash checks kill the worker process itself, so the product carries no test hooks.

```
server.js            MCP entry: tool registration, request state, error mapping
worker.js            the browser process: Playwright and one profile per account
requests.js          durable request state: ids, states, dedupe, restart recovery
muse-browser.js      Playwright automation and reply extraction
env-repair.js        fills in a stripped environment before Chromium starts
login-and-probe.js   one-time login, and a selector probe for when the page changes
setup.mjs/.cmd       the Windows one-step installer
stub/                the local fixture the tests drive
test/                the test suite
examples/            ready-to-paste client config
```

## Contributing

Issues and pull requests are welcome. For a page change, the useful report includes the output of
`npm run login` (it lists candidate selectors) and the `MUSE_*` error code you saw. Run `npm test`
before sending a pull request; it needs no Muse account and no network.

## License

MIT. See [LICENSE](LICENSE).
