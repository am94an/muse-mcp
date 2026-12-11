// Durable approval records for the office, and the guard that keeps a closed prompt closed.
//
// One record per Muse request that stopped for approval. A record carries what the office has to show
// (the page's own wording, the request id, when it started waiting) and what a resume needs (the prompt,
// used only as a locator for the turn that is already there - it is never sent again).
//
// The prompt text is private: publicView() never returns it, the gateway never logs it, and it is wiped
// when the record closes. Only its SHA-256 survives, and that hash is what the closed-prompt guard
// compares, so a declined request stays declined across restarts without keeping what was asked.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

/** Same recipe as muse-mcp: context, a blank line, then the prompt. Both sides must agree on it. */
export function hashPrompt(prompt, context) {
  const body = String(prompt ?? '').trim();
  const extra = String(context ?? '').trim();
  return createHash('sha256').update(extra ? `${extra}\n\n${body}` : body).digest('hex');
}

export const WAITING = 'waiting';

export class ApprovalStore {
  constructor(dir, { now = () => new Date() } = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'approvals.json');
    this.logFile = path.join(dir, 'events.jsonl');
    this.now = now;
    fs.mkdirSync(dir, { recursive: true });
    this.data = this.#load();
  }

  #load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        records: raw.records && typeof raw.records === 'object' ? raw.records : {},
        closed: Array.isArray(raw.closed) ? raw.closed : [],
        events: Array.isArray(raw.events) ? raw.events : [],
      };
    } catch {
      return { records: {}, closed: [], events: [] };
    }
  }

  #save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      // best effort: the file is inside the gateway state directory either way
    }
  }

  /** A new record for a request that just stopped for approval. */
  create({ requestId, account, chatMode, chatIdentity, question, deepLink, prompt, context }) {
    const id = `ap_${randomBytes(4).toString('hex')}`;
    const at = this.now().toISOString();
    const record = {
      id,
      requestId: String(requestId || ''),
      account: account || null,
      chatMode: chatMode || null,
      chatIdentity: chatIdentity || null,
      question: question || null,
      deepLink: deepLink || null,
      promptHash: hashPrompt(prompt, context),
      promptChars: String(prompt ?? '').length,
      status: WAITING,
      waitingSince: at,
      updatedAt: at,
      decision: null,
      lastError: null,
      // Private: the locator a resume passes back to the connector. Never sent, never logged, wiped on close.
      locator: { prompt: String(prompt ?? ''), context: context ? String(context) : null },
    };
    this.data.records[id] = record;
    this.#save();
    return record;
  }

  get(id) {
    return this.data.records[id] || null;
  }

  list() {
    return Object.values(this.data.records);
  }

  update(id, patch) {
    const record = this.data.records[id];
    if (!record) return null;
    Object.assign(record, patch, { updatedAt: this.now().toISOString() });
    this.#save();
    return record;
  }

  /**
   * Close a record. The status is the connector's own vocabulary where it has one (`done`, `unverified`,
   * `failed`, `expired`, `lost`, `closed`), so the office and the connector never disagree about a
   * request. Closing wipes the locator and, for every close, adds the prompt hash to the closed guard:
   * a closed prompt is never sent again by this gateway.
   */
  close(id, { status, code, reason, decision = null }) {
    const record = this.data.records[id];
    if (!record) return null;
    const at = this.now().toISOString();
    record.status = status;
    record.updatedAt = at;
    record.closedAt = at;
    record.closeReason = reason || null;
    if (decision) record.decision = { ...decision, at };
    if (code) record.lastError = { code, message: reason || code };
    delete record.locator;
    if (!this.data.closed.some((c) => c.promptHash === record.promptHash && c.account === record.account)) {
      this.data.closed.push({
        promptHash: record.promptHash,
        account: record.account,
        requestId: record.requestId,
        approvalId: record.id,
        at,
        reason: reason || status,
      });
    }
    this.#save();
    return record;
  }

  /** The closed-prompt guard: has this exact prompt on this account already been closed? */
  closedFor(promptHash, account) {
    return (
      this.data.closed.find((c) => c.promptHash === promptHash && (c.account || null) === (account || null)) || null
    );
  }

  /** Field-only event log. No prompt text, no tokens, no page text. */
  event({ approvalId = null, requestId = null, from = null, to = null, code = null }) {
    const entry = { at: this.now().toISOString(), approvalId, requestId, from, to, code };
    this.data.events.push(entry);
    if (this.data.events.length > 500) this.data.events.splice(0, this.data.events.length - 500);
    try {
      fs.appendFileSync(this.logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // a log write must not fail a request
    }
    return entry;
  }

  events() {
    return [...this.data.events];
  }

  /**
   * What the office and any HTTP client may see. The locator, the prompt hash and the prompt text stay
   * out: the id and the character count are enough to identify a request without keeping the words.
   */
  static publicView(record, now = new Date()) {
    if (!record) return null;
    const since = Date.parse(record.waitingSince);
    return {
      approvalId: record.id,
      requestId: record.requestId,
      account: record.account,
      chatMode: record.chatMode,
      chatIdentity: record.chatIdentity,
      question: record.question,
      deepLink: record.deepLink,
      status: record.status,
      waitingSince: record.waitingSince,
      waitingMs: Number.isFinite(since) ? Math.max(0, now.getTime() - since) : null,
      promptChars: record.promptChars,
      decision: record.decision ? { action: record.decision.action, at: record.decision.at } : null,
      lastError: record.lastError ? { code: record.lastError.code } : null,
      resumable: record.status === WAITING && Boolean(record.locator),
    };
  }
}
