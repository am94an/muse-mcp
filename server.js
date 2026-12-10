#!/usr/bin/env node
// Local stdio MCP server for Muse.
//
// Two processes, one engine:
//   - this entry owns the tool surface and the durable request state;
//   - worker.js owns Playwright and one browser profile per account.
// A browser that will not start, hangs or dies is a state transition here, not a lost tool call.
//
// Tools:
//   ask_muse     the original blocking call, kept for compatibility (reply text, or the named error)
//   muse_ask     queue a request and return its id at once, so a long answer cannot time a client out
//   muse_request state of one request: queued / sent / waiting-approval / done / unverified / failed / uncertain
//   muse_resume  continue a request the user approved in Muse; it never sends the prompt again
//   muse_status  readiness per account, distinct from mere queue acceptance
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { repairEnv } from './env-repair.js';

// Some MCP hosts hand a server only its configured env block instead of merging it into their own.
// Chromium cannot start on Windows without SYSTEMROOT, so repair that before Playwright is loaded.
const restoredEnv = repairEnv();
console.log = (...args) => console.error(...args);
if (restoredEnv.length) {
  console.error(`[muse-mcp] restored missing environment variables: ${restoredEnv.join(', ')}`);
}

const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = await import('zod');
const { configFromEnv, MuseError, resolveAccount } = await import('./muse-browser.js');
const { RequestStore } = await import('./requests.js');
const { readPending } = await import('./pending.js');

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const cfg = configFromEnv();
// State lives beside the browser profiles: one store per install, keyed by account, and isolated
// automatically when a different profile directory is used (which is what the tests do).
const STATE_DIR = process.env.MUSE_STATE_DIR || path.join(cfg.userDataDir, '.muse-state');
const store = new RequestStore(STATE_DIR);

const APPROVAL_CODES = ['MUSE_NEEDS_APPROVAL', 'MUSE_APPROVAL_STILL_WAITING', 'MUSE_APPROVAL_LOST'];
const waiters = new Map();
const workers = new Map();
// Read-only inspections are not requests: they are never stored and never counted as answers.
const inspections = new Map();
const touch = (id, patch) => (store.get(id) ? store.update(id, patch) : null);

function notify(id) {
  for (const resolve of waiters.get(id) || []) resolve();
  waiters.delete(id);
}

function setState(id, status, patch = {}) {
  const record = store.update(id, { status, ...patch });
  // Only a reportable state releases a waiting caller: "sent" is progress, not an answer.
  if (RequestStore.TERMINAL.includes(status)) notify(id);
  return record;
}

function waitFor(id, ms) {
  const record = store.get(id);
  if (!record || RequestStore.TERMINAL.includes(record.status)) return Promise.resolve(record);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve(store.get(id));
    };
    const timer = setTimeout(() => {
      waiters.set(id, (waiters.get(id) || []).filter((fn) => fn !== done));
      resolve(store.get(id));
    }, ms);
    waiters.set(id, [...(waiters.get(id) || []), done]);
  });
}

/** Why a turn failed attribution, in words, without page text, selectors or paths. */
function conditionWhy(condition) {
  if (condition === 'promptItemMatches') {
    return 'the bubble that carried this prompt no longer holds the prompt text, so the newest replies may belong to another turn';
  }
  if (condition === 'replyBubbles') return 'no new assistant bubble appeared after this prompt';
  if (condition === 'textStable') return 'the reply text changed between the first read and the second';
  if (condition === 'chatIdentity') {
    return 'the chat this request was sent to is no longer the chat on the page, so the reply cannot be tied to it';
  }
  if (condition === 'turnIdentity') {
    return (
      'the page gives no stable identifier for this turn, so the text below may belong to a different turn ' +
      'in the same chat'
    );
  }
  return 'the turn could not be described';
}

/** Counts only. This is what makes a failure diagnosable without copying the conversation anywhere. */
function turnCounts(turn) {
  turn = turn || {};
  const parts = [
    `promptItemMatches=${turn.promptItemMatches}`,
    `replyBubbles=${turn.replyBubbles}`,
    `textStable=${turn.textStable}`,
  ];
  if (typeof turn.promptItemsMatchingHash === 'number') parts.push(`promptItemsMatchingHash=${turn.promptItemsMatchingHash}`);
  if (typeof turn.itemsInPage === 'number') parts.push(`itemsInPage=${turn.itemsInPage}`);
  if (typeof turn.promptItemIndex === 'number') parts.push(`promptItemIndex=${turn.promptItemIndex}`);
  if (typeof turn.boundaryChars === 'number') parts.push(`boundaryChars=${turn.boundaryChars}`);
  if (typeof turn.firstReadChars === 'number') parts.push(`firstReadChars=${turn.firstReadChars}`);
  if (typeof turn.secondReadChars === 'number') parts.push(`secondReadChars=${turn.secondReadChars}`);
  if (typeof turn.stableWindowMs === 'number') parts.push(`stableWindowMs=${turn.stableWindowMs}`);
  if (turn.secondReadAt) parts.push(`secondReadAt=${turn.secondReadAt}`);
  return parts.join(', ');
}

function onWorkerMessage(worker, msg) {
  // An inspection has no stored request behind it, so it resolves its own caller and touches nothing.
  if (msg.type === 'inspect-result' || (msg.type === 'error' && msg.id && inspections.has(msg.id))) {
    const settle = inspections.get(msg.id);
    inspections.delete(msg.id);
    worker.inflight = null;
    if (settle) settle(msg.type === 'inspect-result' ? { ok: true, report: msg.report } : { ok: false, error: msg });
    nextInQueue(worker);
    return;
  }
  if (msg.type === 'ready') {
    worker.state = 'ready';
    worker.pid = msg.pid || worker.pid || null;
    return;
  }
  const id = worker.inflight;
  if (!id) return;
  if (msg.type === 'state') {
    if (msg.state === 'sent') setState(id, 'sent', { sentAt: msg.sentAt, stage: 'prompt-sent' });
    // The status becomes waiting-approval when the turn is actually parked and the worker reports it
    // with the Muse request id; until then it is progress on a request that is still running.
    else if (msg.state === 'waiting-approval') setState(id, 'sent', { stage: 'waiting-approval' });
    return;
  }
  if (msg.type === 'result') {
    const turn = msg.turn || { kind: 'unverified', basis: 'none' };
    if (turn.kind === 'verified') {
      setState(id, 'done', { reply: msg.reply, turn, stage: 'done' });
    } else {
      // Fail closed: a reply that cannot be tied to this request is not returned as its answer.
      setState(id, 'unverified', {
        turn,
        // Kept, not returned as a confirmed answer: the text goes back flagged, with its failing check.
        reply: msg.reply || null,
        stage: 'attribution',
        error: {
          code: 'MUSE_RESULT_UNVERIFIED',
          stage: 'attribution',
          message:
            'a reply appeared but cannot be tied to this request: ' +
            `${conditionWhy(turn.failedCondition)}. ` +
            `Structure only: ${turnCounts(turn)}. No text is returned; read the answer in the original ` +
            'Muse conversation.',
        },
      });
    }
    worker.inflight = null;
    nextInQueue(worker);
    return;
  }
  if (msg.type === 'error') {
    const status = APPROVAL_CODES.includes(msg.code)
      ? 'waiting-approval'
      : msg.code === 'MUSE_RESULT_UNVERIFIED'
        ? 'unverified'
        : 'failed';
    setState(id, status, {
      stage: msg.stage || 'browser-execution',
      error: { code: msg.code, stage: msg.stage, classification: msg.classification, message: msg.message },
    });
    worker.inflight = null;
    nextInQueue(worker);
  }
}

function workerFor(target) {
  const key = target.accountKey;
  const existing = workers.get(key);
  if (existing && existing.child) return existing;

  const worker = { key, account: target.name || null, child: null, state: 'starting', lastError: null, inflight: null, queue: [], pid: null };
  const child = spawn(process.execPath, [path.join(SERVER_DIR, 'worker.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      // The worker gets exactly one profile, resolved here, so accounts cannot share a browser.
      MUSE_ACCOUNTS: '',
      MUSE_USER_DATA_DIR: target.userDataDir,
      MUSE_CHAT_URL: target.chatUrl,
      MUSE_WORKER_PROFILE: target.userDataDir,
      MUSE_WORKER_ACCOUNT: target.name || '',
    },
  });
  worker.child = child;
  workers.set(key, worker);

  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      try {
        onWorkerMessage(worker, JSON.parse(line));
      } catch {
        // a malformed line is dropped, never fatal
      }
    }
  });
  child.stderr.on('data', () => {});

  child.on('exit', (code) => {
    const lost = worker.inflight;
    worker.child = null;
    worker.state = 'crashed';
    worker.lastError = {
      code: 'MUSE_WORKER_CRASH',
      stage: 'browser-execution',
      message: `the browser worker${worker.account ? ` for ${worker.account}` : ''} exited with code ${code}`,
    };
    if (lost && store.get(lost)) {
      const record = store.get(lost);
      if (record.status === 'waiting-approval') {
        // The turn is parked in Muse, not running: it is still waiting for the user. A resume reads it
        // without sending, so the record stays where it was.
        setState(lost, 'waiting-approval', { stage: 'browser-restarted', error: worker.lastError });
      } else if (record.sentAt) {
        // The prompt may have reached Muse: the outcome is unknown, so it is never resent.
        setState(lost, 'uncertain', {
          stage: 'browser-execution',
          error: {
            code: 'MUSE_OUTCOME_UNCERTAIN',
            stage: 'browser-execution',
            message:
              'the browser process died after the prompt was sent, so whether it ran is unknown. Nothing was ' +
              'resent: check that chat in Muse.',
          },
        });
      } else {
        setState(lost, 'failed', { stage: 'browser-execution', error: worker.lastError });
      }
    }
    // Requests still queued behind the crash were never sent: they fail cleanly and can be asked again.
    for (const queued of worker.queue.splice(0)) {
      setState(queued.id, 'failed', {
        stage: 'browser-execution',
        error: {
          code: 'MUSE_NOT_SENT',
          stage: 'browser-execution',
          message: 'the browser process died before this request was sent, so nothing was sent. It is safe to ask again.',
        },
      });
    }
    worker.inflight = null;
  });

  return worker;
}

/**
 * A resume id that lives under another account is that account's business. The worker only sees its own
 * profile, so the cross-account check has to happen here, where every profile is known.
 */
function otherAccountFor(target, resumeId) {
  if (!resumeId) return null;
  for (const account of cfg.accounts) {
    if (account.userDataDir === target.userDataDir) continue;
    if (readPending(account.userDataDir, resumeId)) return account.name;
  }
  return null;
}

const json = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });

/**
 * One browser profile serves one call at a time, so requests for the same account wait in a line.
 * Different accounts have different workers, so they still run at the same time.
 */
function dispatch(worker, record, payload) {
  if (worker.inflight) {
    worker.queue.push({ id: record.id, payload });
    touch(record.id, { stage: 'queued-behind-another-request' });
    return;
  }
  worker.inflight = record.id;
  touch(record.id, { stage: worker.state === 'ready' ? 'browser-ready' : 'browser-starting' });
  try {
    worker.child.stdin.write(`${JSON.stringify(payload)}\n`);
  } catch (err) {
    const settle = inspections.get(record.id);
    if (settle) {
      inspections.delete(record.id);
      settle({ ok: false, error: { code: 'MUSE_WORKER_WRITE', message: String(err && err.message) } });
    } else {
      setState(record.id, 'failed', {
        stage: 'worker-write',
        error: { code: 'MUSE_WORKER_WRITE', stage: 'worker-write', message: String(err && err.message) },
      });
    }
    worker.inflight = null;
  }
}

function nextInQueue(worker) {
  const next = worker.queue.shift();
  if (!next) return;
  const record = store.get(next.id);
  if (!record || RequestStore.TERMINAL.includes(record.status)) return nextInQueue(worker);
  dispatch(worker, record, next.payload);
}
const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

function hashOfMessage(prompt, context) {
  const body = String(prompt || '').trim();
  const extra = String(context || '').trim();
  return createHash('sha256').update(extra ? `${extra}\n\n${body}` : body).digest('hex');
}

function enqueue({ prompt, context, target, resumeId = null, mode = null }) {
  const hash = hashOfMessage(prompt, context);
  // The persisted dedupe: an unknown outcome for this exact prompt is never sent again, even after a
  // restart. "unverified" counts as unknown: a reply came back that could not be tied to the request,
  // so whether the request ran is exactly what is unknown. Same rule in both chat modes.
  const uncertain = store.byHash(hash, target.name).find((r) => r.status === 'uncertain' || r.status === 'unverified');
  if (uncertain) return { refused: uncertain };

  const record = store.create({
    hash,
    account: target.name,
    promptChars: String(prompt || '').length,
    resumeId,
    chatMode: mode || 'persistent',
  });
  const worker = workerFor(target);
  dispatch(worker, record, { type: resumeId ? 'resume' : 'ask', id: record.id, prompt, context, resumeId, mode });
  return { record };
}

/** The compatibility front door: same text in, same text out as before. */
function render(record) {
  if (!record) return fail('MUSE_UNKNOWN_REQUEST: no request with that id.');
  if (record.status === 'done' && record.turn && record.turn.kind === 'verified') {
    return { content: [{ type: 'text', text: record.reply }] };
  }
  if (record.status === 'unverified') {
    // The text is returned because the caller asked to decide for itself, but the flag comes first and
    // says which check failed, so it can never be read as a confirmed answer.
    const condition = (record.turn && record.turn.failedCondition) || 'unknown';
    const mode = (record.turn && record.turn.chatMode) || record.chatMode || 'unspecified';
    return {
      content: [
        {
          type: 'text',
          text:
            `UNVERIFIED (${condition}): this text came back from the Muse chat, but it could not be confirmed as ` +
            `the answer to this request: ${conditionWhy(condition)}. Chat mode: ${mode}. Structure only: ` +
            `${turnCounts(record.turn)}. Treat it as unconfirmed, and read the conversation in Muse before ` +
            'acting on it.\n\n' +
            String(record.reply || ''),
        },
      ],
    };
  }
  if (record.error) return fail(`${record.error.code}: ${record.error.message}`);
  return fail(
    `MUSE_STILL_RUNNING: request ${record.id} is still ${record.status}. Read it with muse_request and id ${record.id}.`
  );
}

const server = new McpServer({ name: 'muse-mcp', version: '1.1.0' });

server.registerTool(
  'ask_muse',
  {
    title: 'Ask Muse',
    description:
      'Send a task to the Muse web chat in a browser and return the assistant reply as plain text. ' +
      'Muse runs on its own cloud machine: it browses and writes code itself, but it only returns text here. ' +
      'Files it creates stay on that machine and are not returned. Long tasks are normal (cap 180s by default). ' +
      'If Muse stops to ask the user for an approval in the Muse client, the call fails with ' +
      'MUSE_NEEDS_APPROVAL and a request id instead of waiting out the timeout: tell the user to approve ' +
      'or deny it in Muse, then call again with the same prompt, which reads the finished turn rather ' +
      'than sending it a second time.',
    inputSchema: {
      prompt: z.string().min(1).describe('The task or question to send to Muse.'),
      context: z
        .string()
        .optional()
        .describe('Optional context prepended to the prompt, separated by a blank line (file contents, prior steps).'),
      resume: z
        .string()
        .optional()
        .describe(
          'Request id from a MUSE_NEEDS_APPROVAL error. Reads that turn after the user approves it in Muse and ' +
            'never sends the prompt again. Pass the same prompt and context that produced the request.'
        ),
      mode: z
        .enum(['fresh', 'persistent'])
        .optional()
        .describe(
          'Which chat the request runs in. "fresh": a new chat is started for this request, so the chat itself ' +
            'proves which reply belongs to it. "persistent": the existing chat, where attribution is structural ' +
            'and a reply that cannot be tied to the request comes back flagged unverified.'
        ),
      account: z
        .string()
        .optional()
        .describe(
          cfg.accounts.length
            ? `Which Muse account to use: one of ${cfg.accounts.map((a) => a.name).join(', ')}. ` +
              `Defaults to ${cfg.defaultAccount}. Each account is a separate browser profile, so calls to ` +
              'different accounts can run at the same time; two calls to the same account wait for each other.'
            : 'Not available: this server runs a single browser profile. Set MUSE_ACCOUNTS to a ' +
              'comma-separated list of account names to turn multi-account on.'
        ),
    },
  },
  async ({ prompt, context, account, resume, mode }) => {
    try {
      const target = resolveAccount(cfg, account);
      const callCfg = { ...cfg, userDataDir: target.userDataDir, chatUrl: target.chatUrl, accountName: target.name };
      const other = otherAccountFor(target, resume);
      if (other) {
        return fail(
          `MUSE_REQUEST_OTHER_ACCOUNT: request ${resume} belongs to account "${other}", so nothing was sent ` +
            `here. Retry with account: "${other}".`
        );
      }
      const queued = enqueue({ prompt, context, target, resumeId: resume || null, mode });
      if (queued.refused) {
        return fail(
          `MUSE_OUTCOME_UNCERTAIN: a request with this exact prompt (id ${queued.refused.id}) was sent and its ` +
            'outcome was never verified, so nothing was sent now. Check what happened in the original Muse ' +
            'conversation; this connector will not repeat a sensitive action on an unknown outcome.'
        );
      }
      const record = await waitFor(queued.record.id, callCfg.timeoutMs + 15000);
      console.error(`[muse-mcp] ${queued.record.id} -> ${record ? record.status : 'gone'}`);
      return render(record);
    } catch (err) {
      const message =
        err instanceof MuseError ? err.message : `ask_muse failed: ${err && err.message ? err.message : String(err)}`;
      console.error(`[muse-mcp] error: ${message}`);
      return fail(message);
    }
  }
);

server.registerTool(
  'muse_ask',
  {
    title: 'Queue a Muse task',
    description:
      'Queue a task and return its request id at once, so a long answer cannot time the client out. ' +
      'Read the result with muse_request. Nothing is sent twice: the same prompt on the same account ' +
      'returns the request that is already open.',
    inputSchema: {
      prompt: z.string().min(1).describe('The task or question to send to Muse.'),
      mode: z
        .enum(['fresh', 'persistent'])
        .optional()
        .describe(
          'Which chat the request runs in. "fresh": a new chat is started for this request, so the chat itself ' +
            'proves which reply belongs to it. "persistent": the existing chat, where attribution is structural ' +
            'and a reply that cannot be tied to the request comes back flagged unverified.'
        ),
      context: z.string().optional().describe('Optional context prepended to the prompt.'),
      account: z.string().optional().describe('Which account to use, when more than one is configured.'),
    },
  },
  async ({ prompt, context, account, mode }) => {
    try {
      const target = resolveAccount(cfg, account);
      const queued = enqueue({ prompt, context, target, mode });
      if (queued.refused) {
        return json({
          requestId: queued.refused.id,
          status: queued.refused.status,
          refused: true,
          error: queued.refused.error,
        });
      }
      const worker = workers.get(target.accountKey);
      return json({
        requestId: queued.record.id,
        status: queued.record.status,
        // Queue acceptance is not readiness: say which one this is.
        worker: worker ? worker.state : 'starting',
        account: target.name,
        next: `muse_request with id ${queued.record.id}`,
      });
    } catch (err) {
      return fail(err instanceof MuseError ? err.message : String(err && err.message));
    }
  }
);

server.registerTool(
  'muse_request',
  {
    title: 'Request state',
    description: 'Read one request: state, stage, the reply when it is verified, or the named error when it is not.',
    inputSchema: {
      id: z.string().describe('Request id from ask_muse or muse_ask.'),
      waitMs: z.number().int().min(0).max(120000).optional().describe('Wait up to this long for the next change.'),
    },
  },
  async ({ id, waitMs = 0 }) => {
    const record = await waitFor(id, waitMs);
    if (!record) return json({ id, status: 'unknown', note: 'no request with that id' });
    return json({
      id: record.id,
      status: record.status,
      stage: record.stage,
      account: record.account,
      sentAt: record.sentAt,
      updatedAt: record.updatedAt,
      turn: record.turn,
      // Verified or not, the text is reported; "attribution" is what says whether it is confirmed.
      attribution: record.turn ? record.turn.kind : null,
      chatMode: (record.turn && record.turn.chatMode) || record.chatMode || null,
      chatIdentity: record.turn ? record.turn.chatIdentity || null : null,
      reply: ['done', 'unverified'].includes(record.status) ? record.reply || null : null,
      error: record.error,
    });
  }
);

server.registerTool(
  'muse_resume',
  {
    title: 'Resume after approval',
    description:
      'Continue a request the user approved in Muse. It reads the turn that is already there and never sends ' +
      'the prompt again; pass the same prompt so the turn can be located.',
    inputSchema: {
      id: z.string().describe('Request id that is waiting for approval.'),
      prompt: z.string().min(1).describe('The same prompt as the original request. It is not sent.'),
      context: z.string().optional().describe('The same context as the original request. It is not sent.'),
      account: z.string().optional().describe('Which account the request belongs to.'),
    },
  },
  async ({ id, prompt, context, account }) => {
    try {
      const target = resolveAccount(cfg, account);
      const other = otherAccountFor(target, id);
      if (other) {
        return fail(
          `MUSE_REQUEST_OTHER_ACCOUNT: request ${id} belongs to account "${other}", so nothing was sent ` +
            `here. Retry with account: "${other}".`
        );
      }
      const record = store.get(id);
      if (!record) return json({ id, status: 'unknown', note: 'no request with that id' });
      if (!['waiting-approval', 'sent', 'running'].includes(record.status)) {
        return json({ id, status: record.status, note: 'nothing to resume: this request is not waiting' });
      }
      const worker = workerFor(target);
      dispatch(worker, record, { type: 'resume', id, prompt, context, resumeId: id });
      return json({ id, status: 'resuming', note: 'reading the turn; nothing was sent' });
    } catch (err) {
      return fail(err instanceof MuseError ? err.message : String(err && err.message));
    }
  }
);

server.registerTool(
  'muse_status',
  {
    title: 'Connector status',
    description: 'Readiness per account and the state of every request. Queue acceptance is reported apart from browser readiness.',
    inputSchema: {},
  },
  async () => {
    const accounts = {};
    for (const [key, worker] of workers) {
      accounts[key] = {
        account: worker.account,
        worker: worker.state,
        pid: worker.pid,
        browser: worker.state === 'ready' ? 'open' : 'not open',
        inFlight: worker.inflight,
        lastError: worker.lastError,
      };
    }
    return json({
      accounts,
      requests: store.counts(),
      stateDir: path.basename(STATE_DIR),
      recovered: Object.values(store.records).filter((r) => r.stage === 'recovered-after-restart').length,
    });
  }
);

server.registerTool(
  'muse_inspect',
  {
    title: 'Inspect the chat without sending',
    description:
      'Read-only look at the configured Muse chat: opens the saved browser profile, goes to the configured ' +
      'URL and reports the structure it finds (message items, assistant bubbles, whether a composer or a ' +
      'login form is showing). It sends no prompt, answers no approval and resumes nothing. If any step ' +
      'reached for a write, it stops and says so instead of acting.',
    inputSchema: {
      account: z.string().optional().describe('Which account profile to open.'),
      timeoutSeconds: z.number().int().min(5).max(300).optional().describe('How long to wait for the inspection (default 60).'),
    },
  },
  async ({ account, timeoutSeconds }) => {
    try {
      const target = resolveAccount(cfg, account);
      const worker = workerFor(target);
      const id = `inspect-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const waitMs = (timeoutSeconds ?? 60) * 1000;
      const outcome = await new Promise((resolve) => {
        inspections.set(id, resolve);
        const timer = setTimeout(() => {
          if (!inspections.has(id)) return;
          inspections.delete(id);
          resolve({
            ok: false,
            error: {
              code: 'MUSE_INSPECT_TIMEOUT',
              message: `the inspection did not finish within ${Math.round(waitMs / 1000)}s. Nothing was sent; ` +
                'the browser may still be starting, or the profile may be busy with another request.',
            },
          });
        }, waitMs);
        if (typeof timer.unref === 'function') timer.unref();
        dispatch(worker, { id }, { type: 'inspect', id });
      });
      if (!outcome.ok) {
        const code = outcome.error && outcome.error.code ? outcome.error.code : 'MUSE_BROWSER';
        const message = outcome.error && outcome.error.message ? outcome.error.message : 'the inspection failed';
        return fail(`${code}: ${message}`);
      }
      return json({
        status: 'ok',
        note: 'read-only: nothing was sent, nothing was answered, nothing was resumed',
        ...outcome.report,
      });
    } catch (err) {
      return fail(err instanceof MuseError ? err.message : String(err && err.message));
    }
  }
);

await server.connect(new StdioServerTransport());

const accountLine = cfg.accounts.length
  ? cfg.accounts.map((a) => `${a.name}=${a.userDataDir}`).join(' ')
  : `default=${cfg.userDataDir}`;
console.error(
  `[muse-mcp] ready. url=${cfg.chatUrl} accounts: ${accountLine} default=${cfg.defaultAccount || 'default'} ` +
    `headless=${cfg.headless} timeout=${cfg.timeoutMs}ms`
);

// The workers must not outlive the entry: a browser left behind is exactly the surprise that makes a
// connector untrustworthy.
const shutdown = () => {
  for (const worker of workers.values()) {
    if (!worker.child) continue;
    try {
      worker.child.kill();
    } catch {
      // already gone
    }
  }
};
process.on('exit', shutdown);
process.on('SIGTERM', () => {
  shutdown();
  process.exit(0);
});
process.on('SIGINT', () => {
  shutdown();
  process.exit(0);
});
