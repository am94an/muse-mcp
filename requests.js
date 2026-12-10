// Durable request state: what was asked, what state it reached, and the evidence for both.
//
// It survives a restart of the MCP entry and of the browser worker, and it is the dedupe record: a
// prompt that was already sent is found here even after a crash, so it is never sent twice.
//
// Nothing in here holds the prompt text. Only its SHA-256, its length, the account, and the states.
import fs from 'node:fs';
import path from 'node:path';

// What a restart has to close out. "waiting-approval" is deliberately NOT here: a turn parked for the
// user's approval is a resting state that survives a restart, and its own record on disk governs expiry.
const OPEN = ['queued', 'sent', 'running'];
const TERMINAL = ['done', 'unverified', 'failed', 'uncertain', 'waiting-approval'];

export class RequestStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'requests.json');
    fs.mkdirSync(dir, { recursive: true });
    this.records = this.#recover();
  }

  /**
   * A fresh process cannot know what a browser did after a prompt was handed over. So anything that was
   * open is closed out here: sent-but-unfinished becomes "uncertain" (never resent), and never-sent
   * becomes "failed" (safe to ask again). The previous status is kept as evidence.
   */
  #recover() {
    let records = {};
    try {
      records = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      records = {};
    }
    let changed = false;
    for (const record of Object.values(records)) {
      if (!OPEN.includes(record.status)) continue;
      changed = true;
      record.previousStatus = record.status;
      record.updatedAt = new Date().toISOString();
      record.evidence = { ...(record.evidence || {}), recoveredAt: record.updatedAt, reason: 'connector-restart' };
      if (record.sentAt) {
        record.status = 'uncertain';
        record.stage = 'recovered-after-restart';
        record.error = {
          code: 'MUSE_OUTCOME_UNCERTAIN',
          stage: 'recovered-after-restart',
          message:
            'the connector restarted while this request was open, so whether it ran is unknown. Nothing will be ' +
            'resent: check that chat in Muse.',
        };
      } else {
        record.status = 'failed';
        record.stage = 'recovered-after-restart';
        record.error = {
          code: 'MUSE_NOT_SENT',
          stage: 'recovered-after-restart',
          message: 'the connector restarted before this request was sent, so nothing was sent. It is safe to ask again.',
        };
      }
    }
    this.records = records;
    if (changed || !fs.existsSync(this.file)) this.save();
    return records;
  }

  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.records, null, 2));
      fs.renameSync(tmp, this.file);
    } catch {
      // state is a safety net, not a reason to fail a call
    }
  }

  create({ hash, account, promptChars, resumeId = null, chatMode = null }) {
    const id = `req_${hash.slice(0, 8)}_${Math.random().toString(16).slice(2, 6)}`;
    const at = new Date().toISOString();
    const record = {
      id,
      hash,
      account: account || null,
      promptChars,
      resumeId,
      // Which chat the request was told to run in, so a report can say where a result came from.
      chatMode: chatMode || null,
      status: 'queued',
      stage: 'queued',
      createdAt: at,
      updatedAt: at,
      sentAt: null,
      reply: null,
      turn: null,
      error: null,
    };
    this.records[id] = record;
    this.save();
    return record;
  }

  update(id, patch) {
    const record = this.records[id];
    if (!record) return null;
    Object.assign(record, patch, { updatedAt: new Date().toISOString() });
    this.save();
    return record;
  }

  get(id) {
    return this.records[id] || null;
  }

  /** The dedupe lookup: any record for this prompt on this account, whatever its state. */
  byHash(hash, account) {
    return Object.values(this.records).filter((r) => r.hash === hash && (r.account || null) === (account || null));
  }

  counts() {
    const out = {};
    for (const record of Object.values(this.records)) out[record.status] = (out[record.status] || 0) + 1;
    return out;
  }

  static get OPEN() {
    return OPEN;
  }

  static get TERMINAL() {
    return TERMINAL;
  }
}
