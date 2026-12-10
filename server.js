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
const { askMuseQueued, configFromEnv, MuseError, withHardCap } = await import('./muse-browser.js');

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
      'If Muse stops to ask the user for an approval in the app, the call fails with MUSE_NEEDS_APPROVAL ' +
      'instead of waiting out the timeout: relay that to the user rather than retrying.',
    inputSchema: {
      prompt: z.string().min(1).describe('The task or question to send to Muse.'),
      context: z
        .string()
        .optional()
        .describe('Optional context prepended to the prompt, separated by a blank line (file contents, prior steps).'),
    },
  },
  async ({ prompt, context }) => {
    try {
      const reply = await withHardCap(
        askMuseQueued({ prompt, context, cfg, log: (m) => console.error(`[muse-mcp] ${m}`) }),
        cfg.timeoutMs + 15000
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
console.error(
  `[muse-mcp] ready. url=${cfg.chatUrl} profile=${cfg.userDataDir} headless=${cfg.headless} timeout=${cfg.timeoutMs}ms`
);
