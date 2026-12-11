// The office page and the source itself: the approval block sits in the detail panel, the secondary
// controls stay inside «أدوات المكتب», there is no emoji, and no source file contains an approve path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { officePage } from '../office.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const html = officePage();

test('the approval block lives in the detail panel, not on the first screen', () => {
  const detailAt = html.indexOf('id="gw-detail"');
  const resumeAt = html.indexOf('استئناف');
  assert.ok(detailAt > 0 && resumeAt > detailAt, 'the Resume control is inside the detail panel');

  const attentionAt = html.indexOf('id="gw-attention"');
  const attentionBlock = html.slice(attentionAt, attentionAt + 400);
  assert.ok(!attentionBlock.includes('استئناف'), 'the attention list has no action buttons of its own');
});

test('Open in Muse is the primary action, Resume is secondary and gated, decline stays inside أدوات المكتب', () => {
  assert.match(html, /افتح في Muse/);
  assert.match(html, /استئناف/);
  assert.match(html, /أدوات المكتب/);

  // Approval happens in Muse first, so the link to it is the primary control.
  const open = html.slice(html.indexOf('id="gw-open-muse"') - 60, html.indexOf('id="gw-open-muse"') + 20);
  assert.match(open, /btn-warning/, 'Open in Muse is the primary button');
  const resume = html.slice(html.indexOf('id="gw-resume"') - 60, html.indexOf('id="gw-resume"') + 170);
  assert.match(resume, /btn-outline-secondary/, 'Resume is secondary');
  assert.match(resume, /disabled/, 'Resume starts disabled: pressing it before Muse could only say still waiting');
  assert.match(html, /state\.opened\.add\(item\.approvalId\)/, 'Resume unlocks only after the person opened Muse');

  const toolsAt = html.indexOf('class="gw-tools"');
  const declineAt = html.indexOf('gw-decline');
  assert.ok(toolsAt > 0 && declineAt > toolsAt, 'decline is a secondary control inside أدوات المكتب');
});

test('no emoji in the office page', () => {
  // Emoji and pictographs; the page is Arabic text, Latin ids and CSS only.
  const emoji = /[\u{1F300}-\u{1FAFF}\u{1F000}-\u{1F2FF}\u{2600}-\u{27BF}\u{FE0F}]/u;
  assert.ok(!emoji.test(html), 'the page must not contain emoji');
});

test('the page is RTL Arabic and the question is escaped, never injected as markup', () => {
  assert.match(html, /dir="rtl"/);
  assert.match(html, /const esc = /, 'a single escape helper is used for page values');
  assert.match(html, /esc\(item\.question/, 'the approval question is escaped before it is rendered');
});

test('no source file has an approve, deny or page-click path', () => {
  const files = ['gateway.js', 'server.js', 'office.js', 'approvals.js', 'providers/muse/index.js'];
  const forbidden = [
    { name: 'page click', re: /\.click\s*\(/ },
    { name: 'approve method', re: /\b(?:async\s+)?approve\s*\(/ },
    { name: 'deny method', re: /\b(?:async\s+)?deny\s*\(/ },
    { name: 'auto approve flag', re: /auto[-_]?approve/i },
    { name: 'answer an approval card', re: /answerApproval|clickApproval|submitApproval/ },
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const rule of forbidden) {
      assert.ok(!rule.re.test(source), `${file} contains a ${rule.name} path`);
    }
  }
});

test('the only actions the server exposes are resume and decline', () => {
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const routes = [...source.matchAll(/'\/actions\/[a-z\/]+'/g)].map((m) => m[0]);
  assert.deepEqual(routes.sort(), ["'/actions/approval/decline'", "'/actions/approval/resume'"]);
});
