// Durable record of a Muse turn that stopped for approval.
//
// Deliberately small: the prompt and the approval text are NOT stored, only their SHA-256 hashes, the
// prompt length and which occurrence of that prompt this turn was. A resume hashes what it finds on the
// page and compares, so the record is enough to identify the turn without keeping the conversation.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PENDING_TTL_MS = 30 * 60 * 1000;

const dirFor = (profileDir) => path.join(profileDir, 'muse-pending');
const fileFor = (profileDir, id) => path.join(dirFor(profileDir), `${id}.json`);

export const hashText = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

export function recordPending({ profileDir, account, promptHash, promptLength, occurrence, sentAt, chatMode, chatIdentity }) {
  const id = hashText(`${account || 'default'}|${sentAt}|${promptHash}`).slice(0, 12);
  fs.mkdirSync(dirFor(profileDir), { recursive: true });
  const record = {
    id,
    account: account || null,
    promptHash,
    promptLength,
    occurrence,
    sentAt,
    status: 'waiting',
    // Which chat this turn lives in, when the request ran in its own chat. The chat is what ties a
    // later resume to this request without keeping any of the conversation.
    chatMode: chatMode || null,
    chatIdentity: chatIdentity || null,
  };
  fs.writeFileSync(fileFor(profileDir, id), JSON.stringify(record, null, 2));
  return record;
}

export function readPending(profileDir, id) {
  const file = fileFor(profileDir, id);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function listPending(profileDir) {
  const dir = dirFor(profileDir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export const isExpired = (record, now = Date.now()) => now - Date.parse(record.sentAt) >= PENDING_TTL_MS;

// Statuses whose outcome was never verified. Expiry and loss are in here on purpose: a request that
// timed out or vanished from the page may still have run, so neither is a resolution.
export const UNRESOLVED_STATUSES = ['waiting', 'unverified', 'expired', 'lost'];

/**
 * A record in this profile with the same prompt hash whose outcome was never verified, if there is one.
 * This guard does NOT expire: the 30 minute window limits how long a turn can be looked for, and it
 * must never be read as "the request is over". Sending the prompt again while one of these exists would
 * repeat a sensitive action on a guess. Nothing in this tool clears a record: this connector has no
 * verified resolution path, so the uncertain request stays with the person in the original Muse
 * conversation.
 */
export function findUnsettledByHash(profileDir, { account, promptHash }) {
  return (
    listPending(profileDir).find(
      (r) =>
        UNRESOLVED_STATUSES.includes(r.status) &&
        r.promptHash === promptHash &&
        (r.account || null) === (account || null)
    ) || null
  );
}

/**
 * Read-only inspection of the records. There is deliberately no clear or delete helper: a shell command
 * is not an authorization boundary for the tools that call this connector, so the only place an
 * uncertain request is resolved is the original Muse conversation.
 */
export function describePending(profileDir) {
  return listPending(profileDir).map((r) => ({
    id: r.id,
    status: r.status,
    account: r.account || 'default',
    sentAt: r.sentAt,
  }));
}

export function closePending(profileDir, id, status) {
  const record = readPending(profileDir, id);
  if (!record) return;
  fs.writeFileSync(
    fileFor(profileDir, id),
    JSON.stringify({ ...record, status, closedAt: new Date().toISOString() }, null, 2)
  );
}

// Read-only: node pending.js <profile dir> list
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , profileDir, command] = process.argv;
  if (!profileDir || command !== 'list') {
    console.log('usage: node pending.js <profile dir> list');
    process.exit(1);
  }
  const rows = describePending(profileDir);
  if (!rows.length) console.log('no records');
  for (const r of rows) console.log(`${r.id}  ${r.status.padEnd(10)} ${r.sentAt}  account=${r.account}`);
}
