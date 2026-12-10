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
  return {
    chatUrl: env.MUSE_CHAT_URL || 'https://muse.ai/',
    userDataDir: env.MUSE_USER_DATA_DIR || path.join(SERVER_DIR, 'browser-profile'),
    headless: String(env.MUSE_HEADLESS ?? 'false').toLowerCase() === 'true',
    // Hard cap per call. Muse tasks that browse or run code can run for minutes: raise it if needed.
    timeoutMs: intFromEnv(env.MUSE_TIMEOUT_MS, 180000),
    // The reply is only returned once its text has been unchanged for this long AND nothing says
    // Muse is still working. Long enough that a pause mid-answer does not look like the end.
    settleMs: intFromEnv(env.MUSE_SETTLE_MS, 6000),
    pollMs: 250,
    sendWaitMs: intFromEnv(env.MUSE_SEND_WAIT_MS, 20000),
    selectors: {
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

function approvalError(detail) {
  return new MuseError(
    'MUSE_NEEDS_APPROVAL',
    'Muse is waiting for your approval in the app, so the task is neither finished nor refused. ' +
      `What the page is asking: "${detail}". Open the Muse app, approve or decline, then call ask_muse again.`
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

/**
 * Send one prompt to the Muse chat and return the assistant reply text.
 * Throws MuseError with an actionable message on every failure path.
 */
export async function askMuse({ prompt, context, cfg, log = () => {} }) {
  const body = String(prompt ?? '').trim();
  if (!body) throw new MuseError('MUSE_EMPTY_PROMPT', 'ask_muse needs a non-empty "prompt".');
  const extra = String(context ?? '').trim();
  const message = extra ? `${extra}\n\n${body}` : body;

  const deadline = Date.now() + cfg.timeoutMs;
  fs.mkdirSync(cfg.userDataDir, { recursive: true });

  let browserContext = null;
  try {
    browserContext = await chromium.launchPersistentContext(cfg.userDataDir, {
      headless: cfg.headless,
      viewport: { width: 1280, height: 900 },
      args: ['--disable-blink-features=AutomationControlled'],
      timeout: Math.min(cfg.timeoutMs, 60000),
    });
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

    // The chat is a single-page app: wait for the composer before counting anything.
    await page
      .locator(cfg.selectors.input)
      .first()
      .waitFor({ state: 'visible', timeout: Math.min(remaining(deadline), 45000) })
      .catch(() => {
        throw new MuseError(
          'MUSE_PAGE_LOAD',
          `the chat did not finish loading at ${cfg.chatUrl} (no composer after 45s). ` +
            'Check MUSE_CHAT_URL, and that the profile is signed in.'
        );
      });

    // A card already open from an earlier task: say so instead of typing into it.
    const before = await visibleOverlays(page);
    const staleApproval = await detectApproval(page, cfg, null);
    if (staleApproval) throw approvalError(staleApproval);
    const baselineOverlayKeys = new Set(before.map((o) => o.key));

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
      if (approval) throw approvalError(approval);
      await page.waitForTimeout(cfg.pollMs);
    }
    if ((await items.count()) <= baselineItems) {
      throw new MuseError(
        'MUSE_SEND_FAILED',
        `the prompt never appeared in the chat, so nothing was asked. Tried ${how} on ` +
          `${JSON.stringify(cfg.selectors.send || 'Enter')}. Check MUSE_SELECTOR_SEND and the composer state.`
      );
    }

    let lastText = '';
    let stableSince = 0;
    let sawReply = false;
    while (Date.now() < deadline) {
      const approval = await detectApproval(page, cfg, baselineOverlayKeys);
      if (approval) throw approvalError(approval);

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
            return text;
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

// One browser profile cannot serve two calls at once: serialise them.
let chain = Promise.resolve();
export function askMuseQueued(args) {
  const run = chain.then(() => askMuse(args));
  chain = run.catch(() => {});
  return run;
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
