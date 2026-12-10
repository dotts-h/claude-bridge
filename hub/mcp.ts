import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { MODES, type Author } from '../shared/domain.js';
import { BridgeError, type Bridge } from './bridge.js';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

async function run(fn: () => unknown): Promise<ToolResult> {
  try {
    const value = await fn();
    return { content: [{ type: 'text', text: JSON.stringify(value ?? { ok: true }) }] };
  } catch (err) {
    if (err instanceof BridgeError) return { content: [{ type: 'text', text: err.message }], isError: true };
    throw err;
  }
}

function buildServer(bridge: Bridge, author: Author): McpServer {
  const server = new McpServer({ name: 'claude-bridge', version: '0.1.0' });
  const mode = z.enum(MODES);

  server.registerTool(
    'list_sessions',
    { description: 'List bridge sessions with status, queue length and pending permission count.' },
    () => run(() => bridge.listSessions()),
  );
  server.registerTool(
    'create_session',
    {
      description: 'Start a Claude Code session in a folder the worker allows.',
      inputSchema: { cwd: z.string(), mode: mode.default('default'), resume: z.string().optional(), worker: z.string().optional() },
    },
    (a) => run(() => bridge.createSession(a)),
  );
  server.registerTool(
    'send_message',
    {
      description: 'Send a message to Claude. It queues if Claude is busy. Pass messageId to make retries safe.',
      inputSchema: { sessionId: z.string(), text: z.string().min(1), messageId: z.string().optional() },
    },
    (a) => run(() => bridge.sendMessage(a.sessionId, a.text, author, a.messageId)),
  );
  server.registerTool(
    'get_events',
    {
      description: 'Read transcript events with seq greater than "after". Waits up to waitSeconds for new ones.',
      inputSchema: { sessionId: z.string(), after: z.number().int().default(0), waitSeconds: z.number().min(0).max(25).default(20) },
    },
    (a) => run(() => bridge.events(a.sessionId, a.after, a.waitSeconds * 1000)),
  );
  server.registerTool(
    'interrupt',
    { description: 'Stop the running turn and cancel queued messages.', inputSchema: { sessionId: z.string() } },
    (a) => run(() => bridge.interrupt(a.sessionId, author)),
  );
  server.registerTool(
    'answer_permission',
    {
      description: 'Allow or deny a pending tool permission request.',
      inputSchema: { sessionId: z.string(), requestId: z.string(), allow: z.boolean() },
    },
    (a) => run(() => bridge.answerPermission(a.sessionId, a.requestId, a.allow, author)),
  );
  server.registerTool(
    'set_mode',
    { description: 'Change the permission mode for later turns.', inputSchema: { sessionId: z.string(), mode } },
    (a) => run(() => bridge.setMode(a.sessionId, a.mode, author)),
  );
  return server;
}

export async function handleMcp(bridge: Bridge, author: Author, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const server = buildServer(bridge, author);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
