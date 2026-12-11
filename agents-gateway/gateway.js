// The gateway's approval flow.
//
// Three moves, and nothing else:
//   ask     - send a prompt; if Muse stops for approval, keep a record the office can show
//   resume  - read the turn after the person approved it in Muse (never sends)
//   decline - close the request here, record the decision, never send that prompt again
//
// What is deliberately absent: any way to approve, click, deny or answer Muse's own approval card.
// Approval happens in the Muse client by the person. This module cannot reach it, and no code path here
// pretends to.
import { ApprovalStore, WAITING, hashPrompt } from './approvals.js';

const CLOSED_STATUSES = new Set(['done', 'unverified', 'failed', 'expired', 'lost', 'closed', 'uncertain']);

export class Gateway {
  constructor({ muse, stateDir, now = () => new Date(), log = () => {} }) {
    if (!muse) throw new Error('Gateway needs a Muse provider');
    this.muse = muse;
    this.store = new ApprovalStore(stateDir, { now });
    this.now = now;
    this.log = log;
    this.desks = new Map();
  }

  #desk(id, patch = {}) {
    const desk = this.desks.get(id) || { id, name: 'Muse', state: 'idle', requestId: null, approvalId: null, note: null };
    Object.assign(desk, patch, { updatedAt: this.now().toISOString() });
    this.desks.set(id, desk);
    return desk;
  }

  #event(entry) {
    const row = this.store.event(entry);
    // Field-only line: ids and codes, never a prompt, never page text.
    this.log(`[approval] ${row.from || '-'} -> ${row.to || '-'} ${row.code || ''} ${row.requestId || ''}`.trim());
    return row;
  }

  /** Every record whose prompt hash and account match, whatever its state. */
  #forPrompt(promptHash, account) {
    return this.store.list().filter((r) => r.promptHash === promptHash && (r.account || null) === (account || null));
  }

  /**
   * Send a prompt through the connector.
   * Returns one of:
   *   { kind: 'reply', reply, attribution }
   *   { kind: 'approval', approval }        - Muse stopped and is asking the person
   *   { kind: 'refused', code, message }    - nothing was sent, and nothing will be
   *   { kind: 'error', code, message }      - the connector failed; nothing is retried here
   */
  async ask({ prompt, context = null, account = null, mode = null, deskId = 'muse' }) {
    const promptHash = hashPrompt(prompt, context);

    // Guard 1: a prompt this gateway already closed is closed for good.
    const closed = this.store.closedFor(promptHash, account);
    if (closed) {
      this.#desk(deskId, { state: 'failed', note: 'declined' });
      this.#event({ requestId: closed.requestId, from: 'gateway', to: 'refused', code: 'MUSE_REQUEST_CLOSED' });
      return {
        kind: 'refused',
        code: 'MUSE_REQUEST_CLOSED',
        message:
          'This exact prompt was already closed in the office (declined or finished), so it was not sent again. ' +
          'Nothing here re-opens it; repeat it in Muse if you want it run.',
      };
    }

    // Guard 2: one live approval per prompt. A second copy is never sent while one is waiting.
    const waiting = this.#forPrompt(promptHash, account).find((r) => r.status === WAITING);
    if (waiting) {
      this.#desk(deskId, { state: 'waiting-approval', requestId: waiting.requestId, approvalId: waiting.id });
      this.#event({ approvalId: waiting.id, requestId: waiting.requestId, from: 'gateway', to: 'refused', code: 'MUSE_APPROVAL_PENDING' });
      return {
        kind: 'refused',
        code: 'MUSE_APPROVAL_PENDING',
        approvalId: waiting.id,
        message: 'This prompt is already waiting for approval in Muse. Nothing was sent twice.',
      };
    }

    this.#desk(deskId, { state: 'sent', requestId: null, approvalId: null, note: null });
    this.#event({ from: 'office', to: 'muse', code: 'ASK_SENT' });

    let outcome;
    try {
      outcome = await this.muse.ask({ prompt, context, account, mode, onEvent: (e) => this.#onConnectorEvent(deskId, e) });
    } catch (err) {
      const code = err && err.code ? err.code : 'MUSE_UNKNOWN';
      // The connector's own refusals are final: never retried here.
      if (code === 'MUSE_APPROVAL_PENDING' || code === 'MUSE_OUTCOME_UNCERTAIN' || code === 'MUSE_APPROVAL_UNIDENTIFIED') {
        this.#desk(deskId, { state: 'failed', note: code });
        this.#event({ from: 'muse', to: 'refused', code });
        return { kind: 'refused', code, message: String(err.message || code) };
      }
      this.#desk(deskId, { state: 'failed', note: code });
      this.#event({ from: 'muse', to: 'office', code });
      return { kind: 'error', code, message: String(err.message || code) };
    }

    if (outcome.kind === 'approval') {
      const record = this.store.create({
        requestId: outcome.requestId,
        account: outcome.account ?? account,
        chatMode: outcome.chatMode,
        chatIdentity: outcome.chatIdentity,
        question: outcome.question,
        deepLink: outcome.deepLink,
        prompt,
        context,
      });
      this.#desk(deskId, { state: 'waiting-approval', requestId: record.requestId, approvalId: record.id, note: null });
      this.#event({ approvalId: record.id, requestId: record.requestId, from: 'muse', to: 'waiting-approval', code: 'MUSE_NEEDS_APPROVAL' });
      return { kind: 'approval', approval: ApprovalStore.publicView(record, this.now()) };
    }

    this.#desk(deskId, { state: 'done', note: outcome.attribution === 'unverified' ? 'unverified' : null });
    this.#event({ from: 'muse', to: 'done', code: outcome.attribution === 'unverified' ? 'MUSE_RESULT_UNVERIFIED' : 'DONE' });
    return { kind: 'reply', reply: outcome.reply, attribution: outcome.attribution };
  }

  #onConnectorEvent(deskId, event) {
    if (!event || !event.type) return;
    if (event.type === 'state' && event.state === 'running') this.#desk(deskId, { state: 'running' });
  }

  /**
   * The person says they approved in Muse, and presses Resume.
   * This only reads the turn. If it is not ready yet, the answer says so and stops: there is no retry
   * loop here, because a loop would turn "press Resume again" into an automatic re-read the person did
   * not ask for.
   */
  async resume(approvalId) {
    const record = this.store.get(approvalId);
    if (!record) return { kind: 'error', code: 'APPROVAL_UNKNOWN', message: 'No approval with that id.' };
    if (record.status !== WAITING) {
      return {
        kind: 'refused',
        code: 'MUSE_REQUEST_CLOSED',
        message: `This request is already ${record.status}. Nothing was sent and nothing was read again.`,
      };
    }
    if (!record.locator) {
      return {
        kind: 'error',
        code: 'APPROVAL_NOT_RESUMABLE',
        message: 'The gateway has no locator for this request (it was made outside the office). Read it in Muse.',
      };
    }

    this.#desk('muse', { state: 'running', approvalId: record.id, requestId: record.requestId });
    this.#event({ approvalId: record.id, requestId: record.requestId, from: 'office', to: 'muse', code: 'RESUME_REQUESTED' });

    let outcome;
    try {
      outcome = await this.muse.resume({
        requestId: record.requestId,
        prompt: record.locator.prompt,
        context: record.locator.context,
        account: record.account,
      });
    } catch (err) {
      const code = err && err.code ? err.code : 'MUSE_UNKNOWN';
      return this.#resumeFailed(record, code, String(err && err.message ? err.message : code));
    }

    const verified = outcome.attribution === 'verified';
    this.store.close(record.id, {
      status: verified ? 'done' : 'unverified',
      decision: { action: 'resume', by: 'user' },
      reason: verified ? 'resumed-and-read' : 'resumed-unverified',
    });
    this.#desk('muse', { state: 'done', note: verified ? null : 'unverified', approvalId: record.id });
    this.#event({
      approvalId: record.id,
      requestId: record.requestId,
      from: 'muse',
      to: verified ? 'done' : 'unverified',
      code: verified ? 'RESUME_READ' : 'MUSE_RESULT_UNVERIFIED',
    });
    return {
      kind: verified ? 'reply' : 'unverified',
      reply: outcome.reply,
      attribution: outcome.attribution,
      approval: ApprovalStore.publicView(this.store.get(record.id), this.now()),
      message: verified
        ? 'The turn was read without sending the prompt again.'
        : 'A reply came back but cannot be tied to this request. The text is shown unconfirmed, and this prompt ' +
          'will not be sent again. Read the conversation in Muse before acting on it.',
    };
  }

  /** Named failures from a resume. Each one is a clear message and zero sends. */
  #resumeFailed(record, code, message) {
    const stillWaiting = code === 'MUSE_APPROVAL_STILL_WAITING' || code === 'MUSE_NEEDS_APPROVAL';
    if (stillWaiting) {
      this.#desk('muse', { state: 'waiting-approval', approvalId: record.id, requestId: record.requestId });
      this.#event({ approvalId: record.id, requestId: record.requestId, from: 'muse', to: 'waiting-approval', code });
      return {
        kind: 'still-waiting',
        code,
        message:
          'Muse is still waiting for your approval. Approve or deny it in the Muse app, then press Resume again. ' +
          'Nothing was sent and nothing was retried.',
        approval: ApprovalStore.publicView(this.store.get(record.id), this.now()),
      };
    }

    const closes = {
      MUSE_APPROVAL_LOST: { status: 'lost', reason: 'approval-lost' },
      MUSE_REQUEST_EXPIRED: { status: 'expired', reason: 'expired' },
      MUSE_REQUEST_CLOSED: { status: 'closed', reason: 'closed-by-connector' },
      MUSE_OUTCOME_UNCERTAIN: { status: 'uncertain', reason: 'outcome-uncertain' },
      MUSE_UNKNOWN_REQUEST: { status: 'lost', reason: 'request-unknown' },
      MUSE_REQUEST_PROMPT_MISMATCH: { status: 'closed', reason: 'prompt-mismatch' },
      MUSE_REQUEST_AMBIGUOUS: { status: 'closed', reason: 'ambiguous-turn' },
    };
    const target = closes[code];
    if (target) {
      this.store.close(record.id, { ...target, code, decision: null });
      this.#desk('muse', { state: 'failed', note: code, approvalId: record.id });
      this.#event({ approvalId: record.id, requestId: record.requestId, from: 'muse', to: target.status, code });
      return {
        kind: target.status === 'lost' ? 'lost' : target.status === 'expired' ? 'expired' : 'refused',
        code,
        message: `${message} Nothing was sent, and this prompt will not be sent again by the office.`,
        approval: ApprovalStore.publicView(this.store.get(record.id), this.now()),
      };
    }

    // Anything else leaves the record where it was: an unknown failure is not a reason to close it.
    this.store.update(record.id, { lastError: { code, message } });
    this.#desk('muse', { state: 'waiting-approval', note: code, approvalId: record.id });
    this.#event({ approvalId: record.id, requestId: record.requestId, from: 'muse', to: 'waiting-approval', code });
    return { kind: 'error', code, message, approval: ApprovalStore.publicView(this.store.get(record.id), this.now()) };
  }

  /**
   * Decline / cancel. The request is closed here, the decision is recorded, and that prompt is refused
   * from then on. The office does not deny anything inside Muse: if the dialog is still open there, the
   * person closes it in Muse. This never calls the connector and never sends.
   */
  async decline(approvalId) {
    const record = this.store.get(approvalId);
    if (!record) return { kind: 'error', code: 'APPROVAL_UNKNOWN', message: 'No approval with that id.' };
    if (CLOSED_STATUSES.has(record.status)) {
      return {
        kind: 'refused',
        code: 'MUSE_REQUEST_CLOSED',
        message: `This request is already ${record.status}. Nothing changed.`,
        approval: ApprovalStore.publicView(record, this.now()),
      };
    }
    this.store.close(record.id, {
      status: 'failed',
      code: 'MUSE_REQUEST_CLOSED',
      reason: 'declined-by-user',
      decision: { action: 'decline', by: 'user' },
    });
    this.#desk('muse', { state: 'failed', note: 'declined', approvalId: record.id, requestId: record.requestId });
    this.#event({ approvalId: record.id, requestId: record.requestId, from: 'office', to: 'failed', code: 'MUSE_REQUEST_CLOSED' });
    return {
      kind: 'declined',
      approval: ApprovalStore.publicView(this.store.get(record.id), this.now()),
      message:
        'Declined and closed. This prompt will not be sent again by the office. If the approval is still open ' +
        'in Muse, deny it there; nothing here answers Muse\'s card for you.',
    };
  }

  /**
   * What the office polls. Pending approvals come from two places and are merged by request id:
   * the office's own records (with the page's wording) and the connector's pending records (so a
   * request that stopped before a gateway restart is still visible, without its wording).
   */
  state() {
    const now = this.now();
    const approvals = this.store.list().map((r) => ApprovalStore.publicView(r, now));
    const byRequest = new Map(approvals.filter((a) => a.status === WAITING).map((a) => [a.requestId, a]));

    let pending = [];
    try {
      pending = this.muse.pending();
    } catch {
      pending = [];
    }
    const unreconciled = [];
    for (const row of pending) {
      if (row.status !== 'waiting' || row.expired) continue;
      if (byRequest.has(row.requestId)) continue;
      unreconciled.push({
        approvalId: null,
        requestId: row.requestId,
        account: row.account,
        chatMode: row.chatMode,
        chatIdentity: row.chatIdentity,
        question: null,
        deepLink: (row.chatIdentity && row.chatIdentity.url) || null,
        status: WAITING,
        waitingSince: row.sentAt,
        waitingMs: Number.isFinite(Date.parse(row.sentAt)) ? Math.max(0, now.getTime() - Date.parse(row.sentAt)) : null,
        promptChars: null,
        decision: null,
        lastError: null,
        resumable: false,
        source: 'connector',
      });
    }

    const attention = [
      ...approvals.filter((a) => a.status === WAITING).map((a) => ({ ...a, source: 'office' })),
      ...unreconciled,
    ].sort((a, b) => Date.parse(a.waitingSince) - Date.parse(b.waitingSince));

    return {
      generatedAt: now.toISOString(),
      desks: [...this.desks.values()],
      attention: { count: attention.length, items: attention },
      approvals,
      connector: { pending: pending.length, unreconciled: unreconciled.length },
    };
  }
}
