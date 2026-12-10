// Browser execution for ONE account, in its own process.
//
// It owns Playwright and the profile directory it is given; the MCP entry owns the tool surface and the
// request state. A browser that will not start, hangs or dies is therefore a state transition for the
// tools instead of a lost tool call.
//
// Protocol: newline-delimited JSON.
//   in : {type:'ask', id, prompt, context, resumeId} | {type:'resume', id, resumeId} | {type:'inspect', id}
//        | {type:'ping'}
//   out: {type:'ready'} | {type:'state', id, state, ...} | {type:'result', id, reply, turn}
//        | {type:'inspect-result', id, report} | {type:'error', id, code, stage, classification, message}
import path from 'node:path';
import readline from 'node:readline';
import { askMuse, configFromEnv, inspectChat, MuseError } from './muse-browser.js';

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

const cfg = {
  ...configFromEnv(process.env),
  userDataDir: process.env.MUSE_WORKER_PROFILE,
  accountName: process.env.MUSE_WORKER_ACCOUNT || null,
};
const log = (m) => process.stderr.write(`[muse-worker${cfg.accountName ? ` ${cfg.accountName}` : ''}] ${m}\n`);

function sanitize(value, max = 2000) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((token) => {
      const bare = token.replace(/[),.;:'"]+$/, '');
      if (/^[A-Za-z]:[\\/]/.test(bare) || /^[\\/]/.test(bare)) {
        return `<path:${(bare.split(/[\\/]/).filter(Boolean).pop() || 'unknown').slice(0, 60)}>`;
      }
      return token;
    })
    .join(' ')
    .slice(0, max);
}

function classify(text) {
  const t = String(text || '');
  if (/Executable doesn't exist|Executable doesn.t exist|ENOENT[^]*chrom/i.test(t)) return 'browser-build-missing';
  if (/ProcessSingleton|SingletonLock|profile[^]*in use|EBUSY|EPERM|Access is denied/i.test(t)) return 'profile-in-use';
  if (/Cannot find module|ERR_MODULE_NOT_FOUND/i.test(t)) return 'module-missing';
  if (/Timeout|timed out/i.test(t)) return 'page-timeout';
  return 'other';
}

function reportError(id, stage, err) {
  const code = err instanceof MuseError ? err.code : 'MUSE_BROWSER';
  const message = err instanceof MuseError ? err.message.replace(new RegExp(`^${err.code}: `), '') : String(err && err.message);
  send({
    type: 'error',
    id,
    code,
    stage,
    classification: classify(message),
    message: sanitize(message),
    errorName: (err && err.name) || 'Error',
  });
}

async function runInspect(id) {
  try {
    const report = await inspectChat({ cfg, log });
    send({ type: 'inspect-result', id, report });
  } catch (err) {
    reportError(id, 'inspect', err);
  }
}

async function run(id, payload, stage) {
  try {
    const result = await askMuse({
      prompt: payload.prompt,
      context: payload.context,
      cfg,
      resumeId: payload.resumeId || null,
      mode: payload.mode || null,
      log,
      onEvent: (event) => {
        if (event.type === 'sent') {
          send({ type: 'state', id, state: 'sent', sentAt: event.sentAt });
        } else if (event.type === 'waiting-approval') {
          send({ type: 'state', id, state: 'waiting-approval', museRequestId: event.requestId });
        }
      },
    });
    send({ type: 'result', id, reply: result.reply, turn: result.turn });
  } catch (err) {
    reportError(id, stage, err);
  }
}

// The pid is reported so a client can see which process is serving it, and stop it if it has to.
send({ type: 'ready', account: cfg.accountName, pid: process.pid });

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'ping') {
    send({ type: 'ready', account: cfg.accountName, pid: process.pid });
    return;
  }
  if (msg.type === 'ask') {
    run(msg.id, msg, 'ask');
    return;
  }
  if (msg.type === 'inspect') {
    // Read-only: the same profile and page, no prompt, no approval answered, nothing resumed.
    runInspect(msg.id);
    return;
  }
  if (msg.type === 'resume') {
    // A resume never carries the prompt again: it reads the turn that is already there.
    run(msg.id, msg, 'resume');
  }
});
