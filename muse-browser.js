// Browser automation for the Muse web chat. No HTTP calls to Muse: Playwright drives the page.
// Every failure is a MuseError carrying a stable code (MUSE_*) and a human-actionable message.
//
// Selectors below were confirmed against the live Muse chat on 10 Dec 2026: the chat lives at
// https://muse.ai/ itself, the composer is a textarea[placeholder="Message"], the send control is
// button[aria-label="Send"] (it only exists once the composer has text), and every bubble is
// [data-message-item="true"] with data-message-role="assistant"|"user".
//
// The approval wait is detected STRUCTURALLY, not by a Muse-specific selector: a dialog, overlay or
// alert that appears after the prompt is sent and was not on the page before is treated as Muse
// asking the user something, and its text is handed back. MUSE_SELECTOR_APPROVAL overrides that when
// the exact selector is known.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PENDING_TTL_MS,
  closePending,
  findUnsettledByHash,
  hashText,
  isExpired,
  readPending,
  recordPending,
} from './pending.js';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));

export class MuseError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

function intFromEnv(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function configFromEnv(env = process.env) {
  let approvalRegex = null;
  if (env.MUSE_APPROVAL_TEXT) {
    try {
      approvalRegex = new RegExp(env.MUSE_APPROVAL_TEXT, 'i');
    } catch {
      approvalRegex = null;
    }
  }
  const baseDir = env.MUSE_USER_DATA_DIR || path.join(SERVER_DIR, 'browser-profile');
  const chatUrl = env.MUSE_CHAT_URL || 'https://muse.ai/';
  // Optional multi-account mode: MUSE_ACCOUNTS names one persistent browser profile per account.
  // Each name gets its own Chromium user-data dir (its own cookie jar, so its own Muse login), and
  // calls to different accounts can run at the same time because they are separate browsers.
  const accounts = [];
  for (const raw of String(env.MUSE_ACCOUNTS || '').split(',')) {
    const name = raw.trim();
    if (!name) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(name)) {
      throw new MuseError(
        'MUSE_BAD_ACCOUNTS',
        `MUSE_ACCOUNTS has an unusable account name ${JSON.stringify(name)}: use letters, digits, ` +
          'dashes or underscores, up to 32 characters.'
      );
    }
    if (accounts.some((a) => a.name.toLowerCase() === name.toLowerCase())) {
      throw new MuseError('MUSE_BAD_ACCOUNTS', `MUSE_ACCOUNTS lists ${JSON.stringify(name)} more than once.`);
    }
    const suffix = name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    accounts.push({
      name,
      userDataDir: env[`MUSE_ACCOUNT_DIR_${suffix}`] || path.join(baseDir, name),
      chatUrl: env[`MUSE_CHAT_URL_${suffix}`] || chatUrl,
    });
  }
  let defaultAccount = null;
  if (accounts.length) {
    const wanted = String(env.MUSE_DEFAULT_ACCOUNT || accounts[0].name).trim();
    const hit = accounts.find((a) => a.name.toLowerCase() === wanted.toLowerCase());
    if (!hit) {
      throw new MuseError(
        'MUSE_BAD_ACCOUNTS',
        `MUSE_DEFAULT_ACCOUNT is ${JSON.stringify(wanted)}, which is not one of the configured accounts ` +
          `(${accounts.map((a) => a.name).join(', ')}).`
      );
    }
    defaultAccount = hit.name;
  }
  return {
    chatUrl,
    userDataDir: baseDir,
    accounts,
    defaultAccount,
    headless: String(env.MUSE_HEADLESS ?? 'false').toLowerCase() === 'true',
    // Hard cap per call. Muse tasks that browse or run code can run for minutes: raise it if needed.
    timeoutMs: intFromEnv(env.MUSE_TIMEOUT_MS, 180000),
    // The reply is only returned once its text has been unchanged for this long AND nothing says
    // Muse is still working. Long enough that a pause mid-answer does not look like the end.
    settleMs: intFromEnv(env.MUSE_SETTLE_MS, 6000),
    pollMs: 250,
    sendWaitMs: intFromEnv(env.MUSE_SEND_WAIT_MS, 20000),
    // Which chat a request runs in is a per-request choice, defaulting to the persistent chat so the
    // existing behaviour and context are unchanged. There is no install-level default to drift from it.
    defaultChatMode: 'persistent',
    selectors: {
      // The control that starts a new chat or branch. Empty until muse_inspect reports what the page offers.
      newChat: env.MUSE_SELECTOR_NEW_CHAT || '',
      items: env.MUSE_SELECTOR_ITEMS || '[data-message-item="true"]',
      input: env.MUSE_SELECTOR_INPUT || 'textarea[placeholder="Message"]',
      send: env.MUSE_SELECTOR_SEND || 'button[aria-label="Send"]',
      reply: env.MUSE_SELECTOR_REPLY || '[data-message-item="true"][data-message-role="assistant"]',
      // Checked INSIDE the newest reply bubble, never page-wide: old history keeps placeholders.
      streaming: env.MUSE_SELECTOR_STREAMING || '[data-slot="skeleton"]',
      // Anything that means "Muse is still working", whatever the text is doing.
      stop: env.MUSE_SELECTOR_STOP || 'button[aria-label*="stop" i]',
      loginWall: env.MUSE_SELECTOR_LOGIN_WALL || '',
      // Optional override; the structural detector below works without it.
      approval: env.MUSE_SELECTOR_APPROVAL || '',
    },
    approvalRegex,
  };
}

function remaining(deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw new MuseError('MUSE_TIMEOUT', 'timed out before the reply arrived');
  return left;
}

const squeeze = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

// Containers that mean "the page is asking the user something".
const OVERLAY_SELECTORS = ['[role="dialog"]', '[role="alertdialog"]', '[aria-modal="true"]', 'dialog[open]'];

/** Visible dialogs/overlays/alerts, with their text. Used to notice a card that was not there before. */
async function visibleOverlays(page) {
  const found = [];
  for (const sel of OVERLAY_SELECTORS) {
    const loc = page.locator(sel);
    const n = Math.min(await loc.count().catch(() => 0), 5);
    for (let i = 0; i < n; i += 1) {
      const el = loc.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const text = squeeze(await el.innerText().catch(() => ''), 400);
      if (text) found.push({ key: `${sel}|${text.slice(0, 120)}`, text });
    }
  }
  // Alerts only count when they carry a control: a bare toast is not a question.
  const alerts = page.locator('[role="alert"]');
  const an = Math.min(await alerts.count().catch(() => 0), 5);
  for (let i = 0; i < an; i += 1) {
    const el = alerts.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    if ((await el.locator('button, [role="button"]').count().catch(() => 0)) === 0) continue;
    const text = squeeze(await el.innerText().catch(() => ''), 400);
    if (text) found.push({ key: `alert|${text.slice(0, 120)}`, text });
  }
  const seen = new Set();
  return found.filter((o) => (seen.has(o.key) ? false : (seen.add(o.key), true)));
}

/**
 * Returns a short description of a request for the user, or null.
 * Explicit selector and text pattern win; otherwise any overlay that appeared after the prompt went
 * out counts, which is what a Sentinel approval card looks like without knowing its markup.
 */
async function detectApproval(page, cfg, baselineKeys) {
  if (cfg.selectors.approval) {
    const el = page.locator(cfg.selectors.approval).first();
    if ((await el.count()) > 0 && (await el.isVisible().catch(() => false))) {
      const text = squeeze(await el.innerText().catch(() => ''), 400);
      return text || 'an approval request';
    }
  }
  if (cfg.approvalRegex) {
    const body = await page.evaluate(() => document.body.innerText).catch(() => '');
    const match = body.match(cfg.approvalRegex);
    if (match) return squeeze(match[0], 400);
  }
  if (baselineKeys) {
    const fresh = (await visibleOverlays(page)).filter((o) => !baselineKeys.has(o.key));
    if (fresh.length) return fresh[0].text;
  }
  return null;
}

function approvalError(detail, requestId) {
  const id = requestId ? ` Request id ${requestId}.` : '';
  return new MuseError(
    'MUSE_NEEDS_APPROVAL',
    'Muse is waiting for your approval in the Muse client, so the task is neither finished nor refused. ' +
      `What the page is asking: "${detail}".${id} Approve or deny it in Muse (the Muse app or the Muse web ` +
      'client), then call ask_muse again with the same prompt and context: it reads the finished turn ' +
      'instead of sending the prompt again.'
  );
}

/** What a signed-out Muse page shows: its own login form at the site root, with no chat composer. */
async function signedOutHint(page) {
  try {
    const form = page.locator(
      'input[placeholder*="mobile" i], input[placeholder*="email" i], input[type="email"], input[type="tel"]'
    );
    if ((await form.count().catch(() => 0)) > 0 && (await form.first().isVisible().catch(() => false))) {
      return 'a sign-in form (the mobile number or email field)';
    }
    const login = page.getByRole('button', { name: /^(log in|sign in|continue with)/i });
    if ((await login.count().catch(() => 0)) > 0 && (await login.first().isVisible().catch(() => false))) {
      return 'a "Log in" control';
    }
  } catch {
    /* page changed under us: no hint, the caller keeps its generic message */
  }
  return null;
}

function notLoggedInError(hint, url) {
  return new MuseError(
    'MUSE_NOT_LOGGED_IN',
    `not logged in: the chat never appeared and ${url} shows ${hint}. Sign this browser profile in once ` +
      '(npm run login, or npm run login -- --account <name> when accounts are configured), then retry.'
  );
}

async function composeText(page, cfg, text, deadline) {
  const input = page.locator(cfg.selectors.input).first();
  try {
    await input.waitFor({ state: 'visible', timeout: Math.min(remaining(deadline), 30000) });
  } catch {
    throw new MuseError(
      'MUSE_INPUT_NOT_FOUND',
      `could not find the chat input with selector ${JSON.stringify(cfg.selectors.input)}. ` +
        'Set MUSE_SELECTOR_INPUT to the text box selector (run "npm run login" to list candidates).'
    );
  }
  await input.click();
  const isFormField = await input.evaluate((el) => el.tagName === 'TEXTAREA' || el.tagName === 'INPUT');
  if (isFormField) {
    await input.fill(text);
  } else {
    await page.keyboard.insertText(text);
  }
}

async function sendPrompt(page, cfg, deadline) {
  // Muse only renders the send button once the composer holds text, so this runs after typing.
  if (cfg.selectors.send) {
    const button = page.locator(cfg.selectors.send).first();
    try {
      await button.waitFor({ state: 'visible', timeout: Math.min(remaining(deadline), 10000) });
      await button.click();
      return 'button';
    } catch {
      await page.keyboard.press('Enter');
      return 'enter';
    }
  }
  await page.keyboard.press('Enter');
  return 'enter';
}

/** True when the page itself says Muse is still working, regardless of what the text is doing. */
async function looksBusy(page, cfg) {
  try {
    if (await page.locator(cfg.selectors.input).first().isDisabled().catch(() => false)) return 'composer disabled';
    const stop = page.locator(cfg.selectors.stop).first();
    if ((await stop.count().catch(() => 0)) > 0 && (await stop.isVisible().catch(() => false))) {
      return 'stop control present';
    }
  } catch {
    /* the page changed under us: treat as not busy, the loop will re-check */
  }
  return null;
}

const CHAT_MODES = ['fresh', 'persistent'];

/**
 * What stably names the chat on screen. The address is the strongest handle: it survives a restart and
 * can be opened again directly. Id-like segments are folded to <id> so a shape can be reported without
 * copying anyone's conversation link.
 */
export function chatIdentityOf(page) {
  const url = String(page.url());
  // The shape says how a chat is addressed (path segment, query, hash) with the ids folded out, so it
  // can be reported. The hash lets two chats be compared without copying either address anywhere.
  const shape = url
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\/[A-Za-z0-9_-]{10,}(?=[/?#]|$)/g, '/<id>')
    .replace(/([?&][^=]+=)[^&#]+/g, '$1<id>');
  return { url, shape, hash: hashText(url).slice(0, 12) };
}

/**
 * Start a new chat for this request and return the identity of the chat that is now open. A fresh chat
 * has to prove it is a different chat: if the address does not change, this request could not be found
 * again later, so it refuses rather than sending into an unknown chat.
 */
async function startFreshChat({ page, cfg, deadline, log }) {
  if (!cfg.selectors.newChat) {
    throw new MuseError(
      'MUSE_FRESH_CHAT_UNSUPPORTED',
      'fresh mode needs the control that starts a new chat, and none is configured. Run muse_inspect to see ' +
        'which controls the page offers, set MUSE_SELECTOR_NEW_CHAT to it, then retry. Nothing was sent.'
    );
  }
  const control = page.locator(cfg.selectors.newChat).first();
  const present = (await control.count()) > 0 && (await control.isVisible().catch(() => false));
  if (!present) {
    throw new MuseError(
      'MUSE_FRESH_CHAT_UNSUPPORTED',
      `the new-chat control ${JSON.stringify(cfg.selectors.newChat)} is not visible on the page, so no fresh ` +
        'chat was started and nothing was sent. Run muse_inspect and check MUSE_SELECTOR_NEW_CHAT.'
    );
  }
  const before = chatIdentityOf(page);
  await control.click();
  const until = Math.min(deadline, Date.now() + 20000);
  while (Date.now() < until) {
    const now = chatIdentityOf(page);
    if (now.url !== before.url) {
      log(`fresh chat opened: ${now.shape}`);
      return now;
    }
    await page.waitForTimeout(cfg.pollMs);
  }
  throw new MuseError(
    'MUSE_CHAT_IDENTITY_UNKNOWN',
    'a new chat was started but the page address did not change, so this request could not be tied to that ' +
      'chat afterwards. Nothing was sent. Use mode "persistent" for this site, or tell me what identifies a ' +
      'chat here (run muse_inspect and read its chatIdentity section).'
  );
}

/**
 * Send one prompt to the Muse chat and return the assistant reply text.
 * Throws MuseError with an actionable message on every failure path.
 */
/**
 * The one place a browser is started, so ask, resume and any diagnostic share the same options.
 */
export function launchBrowser(cfg, { timeoutMs = cfg.timeoutMs } = {}) {
  return chromium.launchPersistentContext(cfg.userDataDir, {
    headless: cfg.headless,
    viewport: { width: 1280, height: 900 },
    args: ['--disable-blink-features=AutomationControlled'],
    timeout: Math.min(timeoutMs, 60000),
  });
}

/**
 * What this reply is allowed to be called. The page exposes no stable per-turn id, so the basis is
 * structural and says so: the first item after our baseline must be our own prompt, the assistant
 * bubbles must be new, and the joined text must read the same on a second pass. Anything else is
 * "unverified", and an unverified reply is never handed back as the answer.
 */
async function describeTurn({
  page,
  cfg,
  items,
  baselineItems,
  baselineReplies,
  promptHash,
  replyText,
  stableWindowMs,
  mode = 'persistent',
  identityAtStart = null,
}) {
  const basis = mode === 'fresh' ? 'own-chat+single-prompt+stable-text' : 'prompt-item-boundary+new-replies+second-read';
  const secondReadAt = Date.now();
  let promptItemMatches = false;
  let boundaryChars = 0;
  try {
    const boundary = (await items.nth(baselineItems).innerText().catch(() => '')).trim();
    boundaryChars = boundary.length;
    promptItemMatches = hashText(boundary) === promptHash;
  } catch {
    promptItemMatches = false;
  }
  const replies = page.locator(cfg.selectors.reply);
  const total = await replies.count();
  const parts = [];
  for (let i = baselineReplies; i < total; i += 1) {
    const t = (await replies.nth(i).innerText().catch(() => '')).trim();
    if (t) parts.push(t);
  }
  const joined = parts.join('\n\n').trim();
  const textStable = joined === String(replyText).trim();
  // In fresh mode the chat is the proof: it was created for this request, so the bubbles in it are this
  // request's. The prompt-hash check is reported but not required, because Muse may rewrite that bubble.
  const identityNow = chatIdentityOf(page);
  const chatIdentityHeld = identityAtStart ? identityNow.url === identityAtStart.url : true;
  const kind =
    (mode === 'fresh' ? chatIdentityHeld : promptItemMatches) && parts.length > 0 && textStable
      ? 'verified'
      : 'unverified';

  const turn = {
    kind,
    basis,
    chatMode: mode,
    chatIdentity: identityAtStart ? identityAtStart.shape : identityNow.shape,
    chatIdentityHash: identityNow.hash,
    chatIdentityHeld,
    promptItemMatches,
    promptItemIndex: baselineItems,
    boundaryChars,
    replyBubbles: parts.length,
    baselineReplies,
    repliesInPage: total,
    textStable,
    firstReadChars: String(replyText).trim().length,
    secondReadChars: joined.length,
    secondReadAt: new Date(secondReadAt).toISOString(),
    stableWindowMs: Math.max(0, Math.round(stableWindowMs || 0)),
    replyHash: hashText(replyText).slice(0, 16),
  };

  // When a check fails, the counts that would explain it are worth the extra reads. On a verified
  // turn nothing else is scanned: the page can hold a long history and every read is a round trip.
  if (kind === 'unverified') {
    try {
      const totalItems = await items.count();
      let promptItems = 0;
      let emptyItems = 0;
      for (let i = 0; i < totalItems; i += 1) {
        const t = (await items.nth(i).innerText().catch(() => '')).trim();
        if (!t) emptyItems += 1;
        else if (hashText(t) === promptHash) promptItems += 1;
      }
      turn.itemsInPage = totalItems;
      turn.baselineItems = baselineItems;
      turn.promptItemsMatchingHash = promptItems;
      turn.emptyItems = emptyItems;
    } catch {
      turn.itemsInPage = null;
    }
    turn.failedCondition =
      mode === 'fresh'
        ? !chatIdentityHeld
          ? 'chatIdentity'
          : parts.length === 0
            ? 'replyBubbles'
            : 'textStable'
        : !promptItemMatches
          ? 'promptItemMatches'
          : parts.length === 0
            ? 'replyBubbles'
            : 'textStable';
  }
  return turn;
}

export async function askMuse({ prompt, context, cfg, resumeId = null, mode = null, log = () => {}, onEvent = () => {} }) {
  const body = String(prompt ?? '').trim();
  if (!body) throw new MuseError('MUSE_EMPTY_PROMPT', 'ask_muse needs a non-empty "prompt".');
  const extra = String(context ?? '').trim();
  const message = extra ? `${extra}\n\n${body}` : body;

  // Which chat this request runs in changes what the reply can be tied to, so the caller says it per
  // request; persistent keeps the existing chat and the existing behaviour. Every result names its mode.
  const chatMode = String(mode || cfg.defaultChatMode || 'persistent').trim().toLowerCase();
  if (!CHAT_MODES.includes(chatMode)) {
    throw new MuseError(
      'MUSE_CHAT_MODE_INVALID',
      `mode must be "fresh" (a new chat per request, so the chat itself proves which reply is this ` +
        `request's) or "persistent" (the existing chat, where attribution is structural). Got ${JSON.stringify(chatMode)}. ` +
        'Nothing was sent.'
    );
  }

  const deadline = Date.now() + cfg.timeoutMs;
  const accountName = cfg.accountName || null;
  const promptHash = hashText(message);
  const promptLength = message.length;
  fs.mkdirSync(cfg.userDataDir, { recursive: true });

  // Resuming is explicit and by id: it never sends, and it never guesses which turn was meant.
  if (resumeId) {
    return resumeTurn({ resumeId, cfg, accountName, promptHash, promptLength, deadline, log });
  }
  // Same prompt already unsettled: refuse to send a second copy. There is no override parameter on
  // purpose - a caller cannot supply the user's authority to repeat a sensitive action.
  const unsettled = findUnsettledByHash(cfg.userDataDir, { account: accountName, promptHash });
  if (unsettled && unsettled.status === 'waiting') {
    throw new MuseError(
      'MUSE_APPROVAL_PENDING',
      `a request with this exact prompt is already waiting for approval (id ${unsettled.id}), so nothing was ` +
        `sent. Approve or deny it in Muse, then call ask_muse again with resume: "${unsettled.id}" to check on ` +
        'it. Nothing here can send a second copy while that request is open.'
    );
  }
  if (unsettled) {
    throw new MuseError(
      'MUSE_OUTCOME_UNCERTAIN',
      `a request with this exact prompt (id ${unsettled.id}) was sent and its outcome was never verified ` +
        `(status: ${unsettled.status}), so nothing was sent now. It may still be waiting for approval, it may ` +
        'have run, or it may have been answered; this connector cannot tell from the page, and it will not ' +
        'repeat a sensitive action on an unknown outcome. This guard does not expire and this tool has no ' +
        'way to clear it, so that request stays with you in the original Muse conversation: check what ' +
        'happened there, and repeat it there if you want it repeated. Asking again with different words is a ' +
        'new request the tool cannot connect to this one.'
    );
  }

  let browserContext = null;
  try {
    browserContext = await launchBrowser(cfg);
    const page = browserContext.pages()[0] ?? (await browserContext.newPage());

    try {
      await page.goto(cfg.chatUrl, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(remaining(deadline), 60000),
      });
    } catch (err) {
      throw new MuseError('MUSE_PAGE_LOAD', `page did not load: ${cfg.chatUrl} (${err.message})`);
    }
    log(`opened ${cfg.chatUrl}`);

    if (/[\/](login|signin|sign-in|auth)(\/|$|\?)/i.test(page.url())) {
      throw new MuseError(
        'MUSE_NOT_LOGGED_IN',
        `not logged in: Muse redirected to ${page.url()}. Run "npm run login", sign in once, then retry.`
      );
    }
    if (cfg.selectors.loginWall) {
      const wall = page.locator(cfg.selectors.loginWall).first();
      const visible = (await wall.count()) > 0 && (await wall.isVisible().catch(() => false));
      if (visible) {
        throw new MuseError(
          'MUSE_NOT_LOGGED_IN',
          'not logged in: the login prompt is on the page. Run "npm run login", sign in once, then retry.'
        );
      }
    }

    // A signed-out profile lands on Muse's login page at the site root: say that, do not wait it out.
    const early = await signedOutHint(page);
    if (early) throw notLoggedInError(early, page.url());

    // The chat is a single-page app: wait for the composer before counting anything.
    try {
      await page
        .locator(cfg.selectors.input)
        .first()
        .waitFor({ state: 'visible', timeout: Math.min(remaining(deadline), 45000) });
    } catch {
      const late = await signedOutHint(page);
      if (late) throw notLoggedInError(late, page.url());
      throw new MuseError(
        'MUSE_PAGE_LOAD',
        `the chat did not finish loading at ${cfg.chatUrl} (no composer after 45s). ` +
          'Check MUSE_CHAT_URL, and that the profile is signed in.'
      );
    }

    // fresh mode: this request gets its own chat before anything is typed, so the chat is the proof later.
    let identity = null;
    if (chatMode === 'fresh') {
      identity = await startFreshChat({ page, cfg, deadline, log });
    }

    // A card already open from an earlier task: say so instead of typing into it.
    const before = await visibleOverlays(page);
    const staleApproval = await detectApproval(page, cfg, null);
    if (staleApproval) throw approvalError(staleApproval);
    const baselineOverlayKeys = new Set(before.map((o) => o.key));

    // The prompt has gone out: from here on, an approval card means the turn is waiting, and the
    // record is what lets a later call read the finished turn instead of sending it again.
    const rememberApproval = async (detail) => {
      // Which occurrence of this exact message is ours: needed to find the same turn later.
      const count = await items.count();
      let occurrence = 0;
      for (let i = 0; i < count; i += 1) {
        const t = (await items.nth(i).innerText().catch(() => '')).trim();
        if (hashText(t) === promptHash) occurrence += 1;
      }
      const record = recordPending({
        profileDir: cfg.userDataDir,
        account: accountName,
        promptHash,
        promptLength,
        occurrence: Math.max(occurrence, 1),
        sentAt: new Date().toISOString(),
        chatMode,
        chatIdentity: identity ? identity.url : null,
      });
      log(`waiting for approval (request ${record.id}); resume it with that id, nothing is resent`);
      onEvent({ type: 'waiting-approval', requestId: record.id });
      return approvalError(detail, record.id);
    };

    const items = page.locator(cfg.selectors.items);
    const replies = page.locator(cfg.selectors.reply);
    const baselineItems = await items.count();
    const baselineReplies = await replies.count();

    await composeText(page, cfg, message, deadline);
    const how = await sendPrompt(page, cfg, deadline);
    log(`prompt sent via ${how} (${message.length} chars), waiting for the reply`);

    // Nothing in the chat means the message never went out: say that, do not sit on the timeout.
    const sendDeadline = Math.min(deadline, Date.now() + cfg.sendWaitMs);
    while (Date.now() < sendDeadline) {
      if ((await items.count()) > baselineItems) break;
      const approval = await detectApproval(page, cfg, baselineOverlayKeys);
      if (approval) throw await rememberApproval(approval);
      await page.waitForTimeout(cfg.pollMs);
    }
    if ((await items.count()) <= baselineItems) {
      throw new MuseError(
        'MUSE_SEND_FAILED',
        `the prompt never appeared in the chat, so nothing was asked. Tried ${how} on ` +
          `${JSON.stringify(cfg.selectors.send || 'Enter')}. Check MUSE_SELECTOR_SEND and the composer state.`
      );
    }

    onEvent({ type: 'sent', sentAt: new Date().toISOString() });

    let lastText = '';
    let stableSince = 0;
    let sawReply = false;
    while (Date.now() < deadline) {
      const approval = await detectApproval(page, cfg, baselineOverlayKeys);
      if (approval) throw await rememberApproval(approval);

      const count = await replies.count();
      if (count > baselineReplies) {
        // A single turn can arrive as several bubbles: return all of them, in order.
        const parts = [];
        for (let i = baselineReplies; i < count; i += 1) {
          const t = (await replies.nth(i).innerText().catch(() => '')).trim();
          if (t) parts.push(t);
        }
        const text = parts.join('\n\n').trim();
        if (text) {
          sawReply = true;
          if (text !== lastText) {
            lastText = text;
            stableSince = Date.now();
          }
          const stillStreaming = cfg.selectors.streaming
            ? (await replies.nth(count - 1).locator(cfg.selectors.streaming).count()) > 0
            : false;
          const busy = await looksBusy(page, cfg);
          if (!stillStreaming && !busy && Date.now() - stableSince >= cfg.settleMs) {
            log('reply settled');
            const turn = await describeTurn({
              page,
              cfg,
              items,
              baselineItems,
              baselineReplies,
              promptHash,
              replyText: text,
              stableWindowMs: Date.now() - stableSince,
              mode: chatMode,
              identityAtStart: identity,
            });
            return { reply: text, turn };
          }
        }
      }
      await page.waitForTimeout(cfg.pollMs);
    }

    const seconds = Math.round(cfg.timeoutMs / 1000);
    if (lastText) {
      throw new MuseError(
        'MUSE_TIMEOUT',
        `no finished reply within ${seconds}s. Partial state, what Muse had written when the clock ran out ` +
          `(may be mid-stream, treat as incomplete): "${squeeze(lastText, 1500)}". ` +
          'Raise MUSE_TIMEOUT_MS for long tasks.'
      );
    }
    if (!sawReply) {
      throw new MuseError(
        'MUSE_NO_REPLY',
        `the prompt went out but Muse produced nothing in ${seconds}s: no assistant bubble matched ` +
          `${JSON.stringify(cfg.selectors.reply)} and no approval prompt appeared. ` +
          'Check MUSE_SELECTOR_REPLY, or raise MUSE_TIMEOUT_MS if Muse was still working.'
      );
    }
    throw new MuseError('MUSE_TIMEOUT', `no usable reply within ${seconds}s.`);
  } catch (err) {
    if (err instanceof MuseError) throw err;
    throw new MuseError('MUSE_BROWSER', `browser automation failed: ${err.message}`);
  } finally {
    if (browserContext) await browserContext.close().catch(() => {});
  }
}

/** The same request id living under another configured account, if any. */
function otherAccountFor(cfg, resumeId, currentDir) {
  for (const a of cfg.accounts || []) {
    if (a.userDataDir === currentDir) continue;
    if (readPending(a.userDataDir, resumeId)) return a.name;
  }
  return null;
}

/**
 * Read the turn a request left waiting. It never types and never sends: every failure here is a named
 * error and nothing reaches Muse.
 */
async function resumeTurn({ resumeId, cfg, accountName, promptHash, promptLength, deadline, log }) {
  const record = readPending(cfg.userDataDir, resumeId);
  if (!record) {
    const other = otherAccountFor(cfg, resumeId, cfg.userDataDir);
    if (other) {
      throw new MuseError(
        'MUSE_REQUEST_OTHER_ACCOUNT',
        `request ${resumeId} belongs to account "${other}", so nothing was sent here. Retry with account: "${other}".`
      );
    }
    throw new MuseError(
      'MUSE_UNKNOWN_REQUEST',
      `there is no request ${resumeId} in this profile, so nothing was sent. Check the id, or call ask_muse ` +
        'without resume to send a new request.'
    );
  }
  if ((record.account || null) !== (accountName || null)) {
    throw new MuseError(
      'MUSE_REQUEST_OTHER_ACCOUNT',
      `request ${resumeId} belongs to account "${record.account}", so nothing was sent here. Retry with ` +
        `account: "${record.account}".`
    );
  }
  if (record.promptHash !== promptHash || record.promptLength !== promptLength) {
    throw new MuseError(
      'MUSE_REQUEST_PROMPT_MISMATCH',
      `request ${resumeId} was sent with a different prompt, so nothing was sent. Pass resume with the same ` +
        'prompt and context that produced the request.'
    );
  }
  if (record.status !== 'waiting') {
    const uncertain = record.status === 'unverified';
    throw new MuseError(
      'MUSE_REQUEST_CLOSED',
      `request ${resumeId} is already ${record.status}, so nothing was sent. ` +
        (uncertain
          ? 'Its outcome was never verified, so read the conversation in Muse; this connector will not send a ' +
            'second copy of a request whose outcome is unknown.'
          : 'To ask again, call ask_muse without resume.')
    );
  }
  if (isExpired(record)) {
    closePending(cfg.userDataDir, record.id, 'expired');
    const minutes = Math.round(PENDING_TTL_MS / 60000);
    throw new MuseError(
      'MUSE_REQUEST_EXPIRED',
      `request ${resumeId} is older than ${minutes} minutes and can no longer be matched to a turn, so ` +
        'nothing was sent. Read the result in Muse: this record still blocks an identical prompt from being ' +
        'sent again, because the request may have run, and this tool has no way to clear it.'
    );
  }

  let browserContext = null;
  try {
    browserContext = await launchBrowser(cfg);
    const page = browserContext.pages()[0] ?? (await browserContext.newPage());
    try {
      await page.goto(cfg.chatUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(remaining(deadline), 60000) });
    } catch (err) {
      throw new MuseError('MUSE_PAGE_LOAD', `page did not load: ${cfg.chatUrl} (${err.message})`);
    }
    log(`resuming request ${record.id} for account ${accountName || 'default'}; nothing is being sent`);

    if (/[\/](login|signin|sign-in|auth)(\/|$|\?)/i.test(page.url())) {
      throw new MuseError('MUSE_NOT_LOGGED_IN', `not logged in: Muse redirected to ${page.url()}. Sign this profile in, then retry.`);
    }
    const early = await signedOutHint(page);
    if (early) throw notLoggedInError(early, page.url());
    try {
      await page.locator(cfg.selectors.input).first().waitFor({ state: 'visible', timeout: Math.min(remaining(deadline), 45000) });
    } catch {
      const late = await signedOutHint(page);
      if (late) throw notLoggedInError(late, page.url());
      throw new MuseError('MUSE_PAGE_LOAD', `the chat did not finish loading at ${cfg.chatUrl}.`);
    }

    // A request that ran in its own chat is read in that chat. The chat is the proof, so nothing is
    // matched against the prompt and nothing is sent: open it, read the reply, read it again.
    if (record.chatMode === 'fresh' && record.chatIdentity) {
      try {
        await page.goto(record.chatIdentity, { waitUntil: 'domcontentloaded', timeout: Math.min(remaining(deadline), 60000) });
      } catch (err) {
        throw new MuseError(
          'MUSE_CHAT_NOT_FOUND',
          `the chat this request ran in could not be opened (${err.message}). Nothing was sent; open it in Muse ` +
            'and read the answer there.'
        );
      }
      const replies = page.locator(cfg.selectors.reply);
      const readAll = async () => {
        const total = await replies.count();
        const found = [];
        for (let i = 0; i < total; i += 1) {
          const t = (await replies.nth(i).innerText().catch(() => '')).trim();
          if (t) found.push(t);
        }
        return found;
      };
      const until = Math.min(deadline, Date.now() + 20000);
      let parts = [];
      while (Date.now() < until) {
        parts = await readAll();
        if (parts.length) break;
        await page.waitForTimeout(cfg.pollMs);
      }
      const text = parts.join('\n\n').trim();
      if (!text) {
        closePending(cfg.userDataDir, record.id, 'lost');
        throw new MuseError(
          'MUSE_APPROVAL_LOST',
          `request ${record.id} ran in its own chat, and that chat holds no reply, so nothing was read and ` +
            'nothing was sent. Open the chat in Muse to see what happened.'
        );
      }
      await page.waitForTimeout(500);
      const second = (await readAll()).join('\n\n').trim();
      const textStable = second === text;
      const identityNow = chatIdentityOf(page);
      const turn = {
        kind: textStable ? 'verified' : 'unverified',
        basis: 'own-chat+single-prompt+stable-text',
        chatMode: 'fresh',
        chatIdentity: identityNow.shape,
        chatIdentityHeld: identityNow.url === record.chatIdentity,
        replyBubbles: parts.length,
        textStable,
        firstReadChars: text.length,
        secondReadChars: second.length,
        secondReadAt: new Date().toISOString(),
        ...(textStable ? {} : { failedCondition: 'textStable' }),
      };
      closePending(cfg.userDataDir, record.id, turn.kind === 'verified' ? 'done' : 'unverified');
      log(`read request ${record.id} from its own chat (${parts.length} bubbles, stable=${textStable})`);
      return { reply: text, turn };
    }

    const items = page.locator(cfg.selectors.items);
    const anchorDeadline = Math.min(deadline, Date.now() + 8000);
    let anchor = -1;
    while (anchor === -1 && Date.now() < anchorDeadline) {
      const total = await items.count();
      const matches = [];
      for (let i = 0; i < total; i += 1) {
        const t = (await items.nth(i).innerText().catch(() => '')).trim();
        if (hashText(t) === promptHash) matches.push(i);
      }
      if (matches.length > record.occurrence) {
        throw new MuseError(
          'MUSE_REQUEST_AMBIGUOUS',
          `this conversation now holds ${matches.length} copies of that message but the request was the ` +
            `${record.occurrence}, so there is no single turn to read and nothing was sent. Read the result in ` +
            'Muse, then call ask_muse without resume if you need to ask again.'
        );
      }
      if (matches.length === record.occurrence) anchor = matches[record.occurrence - 1];
      else await page.waitForTimeout(cfg.pollMs);
    }
    if (anchor === -1) {
      closePending(cfg.userDataDir, record.id, 'lost');
      throw new MuseError(
        'MUSE_APPROVAL_LOST',
        `request ${record.id} is no longer in this conversation, so there is nothing to resume and nothing ` +
          'was sent. Call ask_muse without resume to send it as a new request.'
      );
    }

    // A reply appearing here is NOT returned as the answer to this request. The browser exposes no
    // stable per-turn id that has been verified, so a reply could only be attributed by the message text,
    // and an identical earlier turn would then be passed off as this one. Refuse, and send nothing.
    let sawReply = false;
    while (Date.now() < deadline) {
      const approval = await detectApproval(page, cfg, null);
      if (approval) throw approvalError(approval, record.id);
      const total = await items.count();
      for (let i = anchor + 1; i < total; i += 1) {
        const el = items.nth(i);
        const role = await el.getAttribute('data-message-role').catch(() => null);
        if (role !== 'assistant') continue;
        const t = (await el.innerText().catch(() => '')).trim();
        if (t) {
          sawReply = true;
          break;
        }
      }
      if (sawReply) break;
      await page.waitForTimeout(cfg.pollMs);
    }
    if (sawReply) {
      // The text is handed back flagged, never as the answer: this chat holds a reply after our prompt,
      // but nothing in the page ties that reply to this request. The caller decides what to do with it,
      // and the record stays unsettled so the same prompt is never sent again.
      const readBubbles = async () => {
        const total = await items.count();
        const found = [];
        for (let i = anchor + 1; i < total; i += 1) {
          const el = items.nth(i);
          const role = await el.getAttribute('data-message-role').catch(() => null);
          if (role !== 'assistant') continue;
          const t = (await el.innerText().catch(() => '')).trim();
          if (t) found.push(t);
        }
        return found;
      };
      const parts = await readBubbles();
      const text = parts.join('\n\n').trim();
      await page.waitForTimeout(400);
      const second = (await readBubbles()).join('\n\n').trim();
      const identity = chatIdentityOf(page);
      const turn = {
        kind: 'unverified',
        basis: 'prompt-item-boundary+new-replies+second-read',
        chatMode: 'persistent',
        chatIdentity: identity.shape,
        chatIdentityHash: identity.hash,
        chatIdentityHeld: true,
        promptItemMatches: true,
        promptItemIndex: anchor,
        replyBubbles: parts.length,
        textStable: second === text,
        failedCondition: 'turnIdentity',
        firstReadChars: text.length,
        secondReadChars: second.length,
        secondReadAt: new Date().toISOString(),
      };
      closePending(cfg.userDataDir, record.id, 'unverified');
      return { reply: text, turn };
    }
    const waited = Math.round(cfg.timeoutMs / 1000);
    throw new MuseError(
      'MUSE_APPROVAL_STILL_WAITING',
      `request ${record.id} is still waiting for approval after ${waited}s and nothing was sent. Approve or ` +
        `deny it in Muse, then call ask_muse again with resume: "${record.id}".`
    );
  } catch (err) {
    if (err instanceof MuseError) throw err;
    throw new MuseError('MUSE_BROWSER', `browser automation failed while resuming: ${err.message}`);
  } finally {
    if (browserContext) await browserContext.close().catch(() => {});
  }
}

// One browser profile cannot serve two calls at once, so calls are serialised PER PROFILE.
// Different accounts use different profiles (different browsers), so they do not wait for each other.
const queues = new Map();
export function askMuseQueued({ accountKey = 'default', ...args }) {
  const previous = queues.get(accountKey) || Promise.resolve();
  const run = previous.then(() => askMuse(args));
  queues.set(accountKey, run.catch(() => {}));
  return run;
}

/**
 * Pick the account a call runs as. Without MUSE_ACCOUNTS this is the single default profile, so the
 * server behaves exactly as before. With it, an unknown name is a named error, never a silent fallback.
 */
export function resolveAccount(cfg, requested) {
  const names = cfg.accounts.map((a) => a.name);
  if (!cfg.accounts.length) {
    if (requested) {
      throw new MuseError(
        'MUSE_UNKNOWN_ACCOUNT',
        `this server has no accounts configured, so ${JSON.stringify(requested)} cannot be used. ` +
          'Set MUSE_ACCOUNTS to a comma-separated list of account names to turn multi-account mode on.'
      );
    }
    return { name: null, userDataDir: cfg.userDataDir, chatUrl: cfg.chatUrl, accountKey: 'default' };
  }
  const name = String(requested || cfg.defaultAccount);
  const hit = cfg.accounts.find((a) => a.name.toLowerCase() === name.toLowerCase());
  if (!hit) {
    throw new MuseError(
      'MUSE_UNKNOWN_ACCOUNT',
      `no account named ${JSON.stringify(name)}. Configured accounts: ${names.join(', ')}. ` +
        'Each one needs its own one-time login: npm run login -- --account <name>.'
    );
  }
  return { ...hit, accountKey: hit.name };
}

export function withHardCap(promise, ms, label = 'ask_muse') {
  let timer;
  const cap = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new MuseError('MUSE_HARD_CAP', `${label} hit the hard cap of ${Math.round(ms / 1000)}s and was stopped.`)),
      ms
    );
  });
  return Promise.race([promise, cap]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// Read-only inspection
// ---------------------------------------------------------------------------

/** The only page methods an inspection may call. Anything else is refused, not silently skipped. */
const INSPECT_ALLOWED = new Set([
  'goto',
  'url',
  'title',
  'locator',
  'count',
  'nth',
  'first',
  'last',
  'innerText',
  'getAttribute',
  'isVisible',
  'waitForSelector',
  'waitForLoadState',
]);

/**
 * A page you cannot write through. Every property is checked against the allowlist above; a method
 * that could type, click, press, evaluate or navigate is replaced by a function that throws. Locators
 * come back wrapped the same way, so locator(...).click() is refused too.
 */
export function readOnlyPage(target, allowed = INSPECT_ALLOWED, path = 'page', state = { refused: 0 }) {
  const wrap = (value) => {
    if (!value || typeof value !== 'object') return value;
    // A pending result is returned as it is: only what it resolves to is ever read, and refusing its
    // own plumbing (.then/.catch) would break ordinary reads.
    if (typeof value.then === 'function') return value;
    return new Proxy(value, {
      get(object, property) {
        const raw = Reflect.get(object, property);
        if (typeof raw !== 'function') return raw;
        if (!allowed.has(property)) {
          return () => {
            state.refused += 1;
            throw new MuseError(
              'MUSE_INSPECT_REFUSED',
              `the inspection reached for ${path}.${String(property)}, which is not a read. It stopped instead of ` +
                'acting, because an inspection must never send, type, click or answer anything.'
            );
          };
        }
        return (...args) => wrap(raw.apply(object, args));
      },
    });
  };
  return { page: wrap(target), state };
}

/**
 * Look at the chat without touching it: opens the configured profile, goes to the configured URL, and
 * reports the structure it finds. It cannot send a prompt, answer an approval or resume anything,
 * because the page it holds refuses every non-read method.
 */
export async function inspectChat({ cfg, log = () => {} }) {
  if (!cfg || !cfg.chatUrl) {
    throw new MuseError('MUSE_INSPECT_REFUSED', 'there is no configured chat URL to inspect, so nothing was opened.');
  }
  const target = cfg.chatUrl;
  let context = null;
  try {
    context = await launchBrowser(cfg);
    const raw = context.pages()[0] ?? (await context.newPage());
    const { page, state } = readOnlyPage(raw);
    // The single navigation an inspection is allowed, and only to the URL already configured.
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });

    const landed = String(page.url());
    const samePage = landed.split('?')[0].replace(/\/+$/, '') === target.split('?')[0].replace(/\/+$/, '');

    const items = page.locator(cfg.selectors.items);
    const itemCount = await items.count();
    const assistant = page.locator(cfg.selectors.reply);
    const assistantCount = await assistant.count();
    const composer = page.locator(cfg.selectors.input);
    const composerCount = await composer.count();
    const composerVisible = composerCount > 0 && (await composer.first().isVisible().catch(() => false));
    const passwordFields = await page.locator('input[type="password"]').count();
    const overlays = await page.locator('[role="dialog"], [role="alertdialog"], [role="alert"]').count();

    let newestChars = 0;
    let newestStreamingMarkers = 0;
    if (assistantCount > 0) {
      const newest = assistant.nth(assistantCount - 1);
      newestChars = (await newest.innerText().catch(() => '')).trim().length;
      if (cfg.selectors.streaming) {
        newestStreamingMarkers = await newest.locator(cfg.selectors.streaming).count();
      }
    }

    // What would let a request be tied to its own chat: a control that starts one, and a handle that
    // names the chat afterwards. Names and shapes only, never the text of a conversation.
    const affordances = [];
    for (const [kind, selector] of [
      ['button', 'button'],
      ['link', 'a'],
      ['role=button', '[role="button"]'],
    ]) {
      const controls = page.locator(selector);
      const total = Math.min(await controls.count().catch(() => 0), 120);
      for (let i = 0; i < total; i += 1) {
        const el = controls.nth(i);
        const label = String((await el.getAttribute('aria-label').catch(() => '')) || '');
        const body = String((await el.innerText().catch(() => '')) || '');
        const name = (label || body).replace(/\s+/g, ' ').trim();
        if (!name || name.length > 60) continue;
        if (!/new chat|new conversation|new task|branch|fork|sub-?chat|new thread/i.test(name)) continue;
        const href = await el.getAttribute('href').catch(() => null);
        affordances.push({
          kind,
          name,
          ...(href ? { hrefShape: href.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>').replace(/[A-Za-z0-9_-]{10,}/g, '<id>') } : {}),
        });
        if (affordances.length >= 6) break;
      }
      if (affordances.length >= 6) break;
    }

    // Sidebar entries: whether a chat list exists, and what its links look like, without their ids.
    const sidebarLinks = page.locator('nav a[href], aside a[href], [class*="sidebar" i] a[href]');
    const sidebarTotal = await sidebarLinks.count().catch(() => 0);
    const hrefShapes = [];
    for (let i = 0; i < Math.min(sidebarTotal, 12); i += 1) {
      const href = await sidebarLinks.nth(i).getAttribute('href').catch(() => null);
      if (!href) continue;
      const shape = href.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>').replace(/[A-Za-z0-9_-]{10,}/g, '<id>');
      if (!hrefShapes.includes(shape)) hrefShapes.push(shape);
      if (hrefShapes.length >= 5) break;
    }

    const identity = chatIdentityOf(page);
    const markers = {
      messageIds: await page.locator('[data-message-id]').count().catch(() => 0),
      chatIds: await page.locator('[data-chat-id]').count().catch(() => 0),
      conversationIds: await page.locator('[data-conversation-id]').count().catch(() => 0),
    };

    // Roles are read for the most recent items only: a long history would be dozens of round trips.
    const scanFrom = Math.max(0, itemCount - 25);
    let userItems = 0;
    let assistantItems = 0;
    let otherItems = 0;
    for (let i = scanFrom; i < itemCount; i += 1) {
      const role = await items.nth(i).getAttribute('data-message-role').catch(() => null);
      if (role === 'user') userItems += 1;
      else if (role === 'assistant') assistantItems += 1;
      else otherItems += 1;
    }

    log(`inspected ${itemCount} items, ${assistantCount} assistant bubbles, nothing sent`);
    return {
      status: 'ok',
      landedOnConfiguredUrl: samePage,
      composerVisible,
      loginFormVisible: passwordFields > 0,
      signedOutLikely: !composerVisible && itemCount === 0,
      approvalVisible: overlays > 0,
      items: itemCount,
      assistantBubbles: assistantCount,
      newestAssistantChars: newestChars,
      newestAssistantStreamingMarkers: newestStreamingMarkers,
      scanned: { from: scanFrom, to: itemCount, userItems, assistantItems, otherItems },
      chatIdentity: {
        shape: identity.shape,
        pathSegments: new URL(identity.url).pathname.split('/').filter(Boolean).length,
        hasQuery: new URL(identity.url).search.length > 1,
        hasHash: new URL(identity.url).hash.length > 1,
        markers,
        sidebarLinks: sidebarTotal,
        sidebarHrefShapes: hrefShapes,
      },
      newChatAffordances: affordances,
      newChatConfigured: Boolean(cfg.selectors.newChat),
      chatModeConfigured: cfg.defaultChatMode || 'persistent',
      readOnly: { guard: 'method-allowlist', refusedCalls: state.refused, typed: 0, clicked: 0, sent: 0 },
    };
  } catch (err) {
    if (err instanceof MuseError) throw err;
    throw new MuseError('MUSE_BROWSER', `inspection failed: ${err.message}`);
  } finally {
    if (context) await context.close().catch(() => {});
  }
}
