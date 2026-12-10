#!/usr/bin/env node
// Local stdio MCP server exposing one tool: ask_muse.
// stdout carries the MCP protocol only; every log line goes to stderr.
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
const { askMuseQueued, configFromEnv, MuseError, resolveAccount, withHardCap } = await import('./muse-browser.js');

const cfg = configFromEnv();

const server = new McpServer({ name: 'muse-mcp', version: '1.0.0' });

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
  async ({ prompt, context, account, resume }) => {
    try {
      const target = resolveAccount(cfg, account);
      const callCfg = { ...cfg, userDataDir: target.userDataDir, chatUrl: target.chatUrl, accountName: target.name };
      const tag = target.name ? `[${target.name}] ` : '';
      const reply = await withHardCap(
        askMuseQueued({
          prompt,
          context,
          cfg: callCfg,
          accountKey: target.accountKey,
          resumeId: resume || null,
          log: (m) => console.error(`[muse-mcp] ${tag}${m}`),
        }),
        callCfg.timeoutMs + 15000
      );
      return { content: [{ type: 'text', text: reply }] };
    } catch (err) {
      const message =
        err instanceof MuseError
          ? err.message
          : `ask_muse failed: ${err && err.message ? err.message : String(err)}`;
      console.error(`[muse-mcp] error: ${message}`);
      return { content: [{ type: 'text', text: message }], isError: true };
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
