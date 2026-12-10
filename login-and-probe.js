#!/usr/bin/env node
// LIVE-RUN helper, run by hand, once. Opens the browser with the same persistent profile
// the MCP server uses so you can sign in to Muse, then prints selector candidates
// for MUSE_SELECTOR_INPUT / _SEND / _REPLY. It types nothing and sends nothing.
import { chromium } from 'playwright';
import readline from 'node:readline';
import { configFromEnv, resolveAccount } from './muse-browser.js';

const cfg = configFromEnv();

const flagIndex = process.argv.indexOf('--account');
const requested = flagIndex > -1 ? process.argv[flagIndex + 1] : null;
if (cfg.accounts.length && !requested) {
  console.error(`This server has accounts configured: ${cfg.accounts.map((a) => a.name).join(', ')}.`);
  console.error('Sign in to one at a time, so each profile keeps its own Muse login:');
  for (const a of cfg.accounts) {
    console.error(`  npm run login -- --account ${a.name}    (profile ${a.userDataDir})`);
  }
  process.exit(1);
}
let target;
try {
  target = resolveAccount(cfg, requested);
} catch (err) {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
}
const label = target.name ? `account "${target.name}"` : 'the default profile';

console.log(`Opening ${target.chatUrl} with ${label} (profile ${target.userDataDir})`);
console.log('Sign in and open the Muse chat, then come back here and press Enter.\n');

const context = await chromium.launchPersistentContext(target.userDataDir, {
  headless: false,
  viewport: { width: 1280, height: 900 },
});
const page = context.pages()[0] ?? (await context.newPage());
await page.goto(target.chatUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => {
  console.error(`could not open the page: ${e.message}`);
});

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await new Promise((resolve) => rl.question('Press Enter when the chat is open... ', resolve));
rl.close();

const report = await page.evaluate(() => {
  const describe = (el) => ({
    tag: el.tagName.toLowerCase(),
    id: el.id || null,
    class: el.className && typeof el.className === 'string' ? el.className.slice(0, 120) : null,
    placeholder: el.getAttribute('placeholder'),
    ariaLabel: el.getAttribute('aria-label'),
    testid: el.getAttribute('data-testid'),
  });
  const inputs = [...document.querySelectorAll('textarea, input[type="text"], [contenteditable="true"]')]
    .filter((el) => el.offsetParent !== null)
    .map(describe);
  const buttons = [...document.querySelectorAll('button, [role="button"]')]
    .filter((el) => el.offsetParent !== null)
    .slice(0, 15)
    .map(describe);
  const bubbles = [...document.querySelectorAll('div, article, li')]
    .filter((el) => el.offsetParent !== null && el.innerText && el.innerText.trim().length > 20)
    .slice(-15)
    .map((el) => ({ ...describe(el), text: el.innerText.trim().slice(0, 60) }));
  return { url: location.href, title: document.title, inputs, buttons, bubbles };
});

console.log(`\npage: ${report.title} - ${report.url}`);
console.log('\ninput candidates (MUSE_SELECTOR_INPUT):');
for (const i of report.inputs) console.log(' ', JSON.stringify(i));
console.log('\nbutton candidates (MUSE_SELECTOR_SEND):');
for (const b of report.buttons) console.log(' ', JSON.stringify(b));
console.log('\nlargest text blocks, for finding the assistant bubble (MUSE_SELECTOR_REPLY):');
for (const b of report.bubbles) console.log(' ', JSON.stringify(b));

await context.close();
console.log('\nDone. Put the selectors you pick in the harness config, then run a single live ask_muse call.');
