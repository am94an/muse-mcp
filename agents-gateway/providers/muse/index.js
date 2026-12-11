// The gateway's Muse provider: one seam between the office and muse-mcp.
//
// In production this imports muse-mcp in-process (`askMuseQueued`), which is what the gateway already
// did. Nothing here can approve, deny, click or answer an approval card: the only two mutations are
// `ask` (send a new prompt) and `resume` (read a turn that is already there). Approval itself happens
// in the Muse client, by the person, outside this process.
//
// The seam exists so the approval flow can be tested with a stub: tests inject a provider with the same
// three methods and never touch a browser, a network or a Muse account.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashPrompt } from '../../approvals.js';

export class MuseCallError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'MuseCallError';
    this.code = code;
  }
}

// muse-mcp's approval error is a sentence with two machine-readable pieces in it. Both are matched
// narrowly, and a miss is allowed: the office shows the connector's own wording instead of guessing.
const QUESTION = /What the page is asking: "([\s\S]*?)"\.(?:\s+Request id|\s+Approve)/;
const REQUEST_ID = /Request id ([0-9a-f]{12})\b/;

export function readApprovalError(message) {
  const text = String(message || '');
  const question = QUESTION.exec(text);
  const id = REQUEST_ID.exec(text);
  return {
    question: question ? question[1].trim() : null,
    requestId: id ? id[1] : null,
  };
}

const codeOf = (err) => (err && err.code) || 'MUSE_UNKNOWN';

export async function createLiveMuse({ mcpDir = process.env.MUSE_MCP_DIR, env = process.env } = {}) {
  if (!mcpDir) {
    throw new Error(
      'MUSE_MCP_DIR is not set: point it at the muse-mcp checkout (the directory that holds muse-browser.js).'
    );
  }
  const browser = await import(pathToFileURL(path.join(mcpDir, 'muse-browser.js')).href);
  const pending = await import(pathToFileURL(path.join(mcpDir, 'pending.js')).href);
  const cfg = browser.configFromEnv(env);

  const target = (account) => browser.resolveAccount(cfg, account);

  /** Newest pending record for this exact prompt on this account, used when the error names no id. */
  const pendingFor = (dir, accountName, prompt, context) => {
    const hash = hashPrompt(prompt, context);
    return (
      pending
        .listPending(dir)
        .filter((r) => r.promptHash === hash && (r.account || null) === (accountName || null))
        .sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt))[0] || null
    );
  };

  return {
    kind: 'live',

    accounts() {
      if (!cfg.accounts.length) return [{ name: null, chatUrl: cfg.chatUrl }];
      return cfg.accounts.map((a) => ({ name: a.name, chatUrl: a.chatUrl }));
    },

    chatUrl(account) {
      try {
        return target(account).chatUrl;
      } catch {
        return cfg.chatUrl;
      }
    },

    /**
     * Send a prompt. Returns a reply, or the approval that stopped it. Every other failure is a named
     * error and is never retried here: retrying is the caller's decision, and only where it is safe.
     */
    async ask({ prompt, context, account, mode, onEvent = () => {} }) {
      const t = target(account);
      const callCfg = { ...cfg, userDataDir: t.userDataDir, chatUrl: t.chatUrl, accountName: t.name };
      try {
        const result = await browser.askMuseQueued({
          accountKey: t.accountKey,
          prompt,
          context,
          cfg: callCfg,
          mode,
          onEvent,
        });
        return {
          kind: 'reply',
          reply: result && result.reply,
          attribution: result && result.turn ? result.turn.kind : 'unknown',
          chatMode: result && result.turn ? result.turn.chatMode : mode || null,
          chatIdentity: result && result.turn ? result.turn.chatIdentity || null : null,
        };
      } catch (err) {
        const code = codeOf(err);
        if (code === 'MUSE_NEEDS_APPROVAL') {
          const parsed = readApprovalError(err.message);
          const record = parsed.requestId ? null : pendingFor(t.userDataDir, t.name, prompt, context);
          const requestId = parsed.requestId || (record && record.id) || null;
          if (!requestId) {
            throw new MuseCallError(
              'MUSE_APPROVAL_UNIDENTIFIED',
              'Muse is waiting for an approval, but the connector named no request id, so the office cannot ' +
                'tie the approval to a request. Open the Muse chat to see it; nothing was sent twice.'
            );
          }
          const known = pending.readPending(t.userDataDir, requestId);
          return {
            kind: 'approval',
            requestId,
            question: parsed.question,
            account: t.name,
            chatMode: (known && known.chatMode) || mode || null,
            chatIdentity: (known && known.chatIdentity) || null,
            deepLink: (known && known.chatIdentity && known.chatIdentity.url) || t.chatUrl,
          };
        }
        throw new MuseCallError(code, String(err && err.message ? err.message : err));
      }
    },

    /** Read a turn that is already there. Never sends; the prompt is only a locator. */
    async resume({ requestId, prompt, context, account }) {
      const t = target(account);
      const callCfg = { ...cfg, userDataDir: t.userDataDir, chatUrl: t.chatUrl, accountName: t.name };
      try {
        const result = await browser.askMuseQueued({
          accountKey: t.accountKey,
          prompt,
          context,
          cfg: callCfg,
          resumeId: requestId,
        });
        return {
          kind: 'reply',
          reply: result && result.reply,
          attribution: result && result.turn ? result.turn.kind : 'unknown',
          chatMode: result && result.turn ? result.turn.chatMode : null,
          chatIdentity: result && result.turn ? result.turn.chatIdentity || null : null,
        };
      } catch (err) {
        const code = codeOf(err);
        if (code === 'MUSE_NEEDS_APPROVAL') {
          const parsed = readApprovalError(err.message);
          throw new MuseCallError('MUSE_APPROVAL_STILL_WAITING', parsed.question ? `still asking: ${parsed.question}` : String(err.message));
        }
        throw new MuseCallError(code, String(err && err.message ? err.message : err));
      }
    },

    /** Pending approvals straight from the connector's own records, so a restart loses nothing. */
    pending() {
      const rows = [];
      for (const account of this.accounts()) {
        const dir = account.name ? target(account.name).userDataDir : cfg.userDataDir;
        for (const r of pending.listPending(dir)) {
          rows.push({
            requestId: r.id,
            account: r.account || null,
            sentAt: r.sentAt,
            status: r.status,
            chatMode: r.chatMode || null,
            chatIdentity: r.chatIdentity || null,
            expired: pending.isExpired(r),
          });
        }
      }
      return rows;
    },
  };
}
