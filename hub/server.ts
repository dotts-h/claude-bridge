import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { AUTHORS, MODES, WAIT_UNTIL, modelInput, toolRulesInput, workerToHubSchema, type Author, type HubToWorker } from '../shared/domain.js';
import { BridgeError, type Bridge } from './bridge.js';
import { handleMcp } from './mcp.js';

export type HubOptions = {
  bridge: Bridge;
  humanToken: string;
  botToken: string;
  workerToken: string;
  publicDir: string;
  pingMs?: number;
  keepaliveMs?: number;
};

const MAX_BODY_BYTES = 1_000_000;
const MAX_WAIT_SECONDS = 25;
export const MAX_IDLE_WAIT_SECONDS = 3600;

const createBody = z.object({
  cwd: z.string().min(1),
  mode: z.enum(MODES).default('default'),
  resume: z.string().min(1).optional(),
  worker: z.string().min(1).optional(),
  model: modelInput.optional(),
  allowedTools: toolRulesInput,
  disallowedTools: toolRulesInput,
});
const waitQuery = z.object({
  until: z.enum(WAIT_UNTIL).default('idle'),
  timeout: z.coerce.number().min(0).max(MAX_IDLE_WAIT_SECONDS).default(300),
  messageId: z.string().min(1).max(100).optional(),
});
const messageBody = z.object({ text: z.string().min(1), author: z.enum(AUTHORS).optional(), messageId: z.string().min(1).max(100).optional() });
const permissionBody = z.object({ allow: z.boolean() });
const modeBody = z.object({ mode: z.enum(MODES) });

const STATIC: Record<string, string> = {
  '/': 'index.html',
  '/app.js': 'app.js',
  '/style.css': 'style.css',
};
const CONTENT_TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

function tokenMatches(presented: string, expected: string): boolean {
  return timingSafeEqual(digest(presented), digest(expected));
}

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BridgeError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BridgeError(400, 'body is not JSON');
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new BridgeError(400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

type Route = {
  method: string;
  pattern: RegExp;
  handle: (m: {
    bridge: Bridge;
    author: Author;
    params: string[];
    url: URL;
    req: IncomingMessage;
    res: ServerResponse;
    signal: AbortSignal;
    keepaliveMs: number;
  }) => Promise<unknown> | unknown;
};

const STREAMED = Symbol('streamed');

const ROUTES: Route[] = [
  { method: 'GET', pattern: /^\/api\/workers$/, handle: ({ bridge }) => bridge.listWorkers() },
  { method: 'GET', pattern: /^\/api\/sessions$/, handle: ({ bridge }) => bridge.listSessions() },
  {
    method: 'POST',
    pattern: /^\/api\/sessions$/,
    handle: async ({ bridge, req }) => bridge.createSession(parse(createBody, await readJson(req))),
  },
  {
    method: 'GET',
    pattern: /^\/api\/sessions\/([\w-]+)$/,
    handle: ({ bridge, params }) => {
      const s = bridge.getSession(params[0]!);
      return {
        ...bridge.summary(s.id),
        queue: s.queue,
        pendingPermissions: s.pendingPermissions,
        turn: s.turn,
      };
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/sessions\/([\w-]+)\/events$/,
    handle: ({ bridge, params, url, signal }) => {
      const after = Number(url.searchParams.get('after') ?? 0) || 0;
      const wait = Math.min(Math.max(Number(url.searchParams.get('wait') ?? MAX_WAIT_SECONDS) || 0, 0), MAX_WAIT_SECONDS);
      const limit = Number(url.searchParams.get('limit') ?? 0) || undefined;
      return bridge.events(params[0]!, after, wait * 1000, limit, signal);
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/sessions\/([\w-]+)\/wait$/,
    handle: async ({ bridge, params, url, res, signal, keepaliveMs }) => {
      const q = parse(waitQuery, Object.fromEntries(url.searchParams));
      bridge.getSession(params[0]!);
      res.writeHead(200, { 'content-type': 'application/json', ...SECURITY_HEADERS });
      const keepalive = setInterval(() => res.write(' '), keepaliveMs);
      try {
        res.end(JSON.stringify(await bridge.wait(params[0]!, q.until, q.timeout * 1000, q.messageId, signal)));
      } finally {
        clearInterval(keepalive);
      }
      return STREAMED;
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions\/([\w-]+)\/messages$/,
    handle: async ({ bridge, params, req, author }) => {
      const body = parse(messageBody, await readJson(req));
      if (body.author && body.author !== author) throw new BridgeError(403, `this token sends as ${author}, not ${body.author}`);
      return bridge.sendMessage(params[0]!, body.text, author, body.messageId);
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions\/([\w-]+)\/interrupt$/,
    handle: ({ bridge, params, author }) => bridge.interrupt(params[0]!, author),
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions\/([\w-]+)\/permissions\/([\w-]+)$/,
    handle: async ({ bridge, params, req, author }) =>
      bridge.answerPermission(params[0]!, params[1]!, parse(permissionBody, await readJson(req)).allow, author),
  },
  {
    method: 'POST',
    pattern: /^\/api\/sessions\/([\w-]+)\/mode$/,
    handle: async ({ bridge, params, req, author }) => bridge.setMode(params[0]!, parse(modeBody, await readJson(req)).mode, author),
  },
];

export function createHubServer(opts: HubOptions): http.Server {
  const { bridge } = opts;

  const authorFor = (req: IncomingMessage): Author | undefined => {
    const token = bearer(req);
    if (!token) return undefined;
    if (tokenMatches(token, opts.humanToken)) return 'human';
    if (tokenMatches(token, opts.botToken)) return 'bot';
    return undefined;
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://hub');
      try {
        if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
        const file = STATIC[url.pathname];
        if (req.method === 'GET' && file) {
          res.writeHead(200, { 'content-type': CONTENT_TYPES[path.extname(file)]!, ...SECURITY_HEADERS });
          return res.end(fs.readFileSync(path.join(opts.publicDir, file)));
        }
        const author = authorFor(req);
        if (url.pathname === '/mcp' || url.pathname.startsWith('/api/')) {
          if (!author) return send(res, 401, { error: 'missing or wrong bearer token' });
        }
        if (url.pathname === '/mcp') {
          if (req.method !== 'POST') return send(res, 405, { error: 'stateless MCP endpoint: use POST' });
          return await handleMcp(bridge, author!, req, res, await readJson(req));
        }
        const route = ROUTES.find((r) => r.method === req.method && r.pattern.test(url.pathname));
        if (!route) return send(res, 404, { error: 'not found' });
        const params = url.pathname.match(route.pattern)!.slice(1);
        const aborted = new AbortController();
        res.on('close', () => aborted.abort());
        const result = await route.handle({
          bridge,
          author: author!,
          params,
          url,
          req,
          res,
          signal: aborted.signal,
          keepaliveMs: opts.keepaliveMs ?? 20_000,
        });
        if (result !== STREAMED) send(res, 200, result ?? { ok: true });
      } catch (err) {
        if (err instanceof BridgeError) return send(res, err.status, { error: err.message });
        console.error(err);
        if (!res.headersSent) send(res, 500, { error: 'internal error' });
        else res.end();
      }
    })();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4_000_000 });
  server.on('upgrade', (req, socket, head) => {
    const token = bearer(req);
    if (new URL(req.url ?? '/', 'http://hub').pathname !== '/worker' || !token || !tokenMatches(token, opts.workerToken)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachWorker(bridge, ws, opts.pingMs ?? 20_000));
  });
  server.on('close', () => {
    for (const ws of wss.clients) ws.terminate();
  });
  return server;
}

function attachWorker(bridge: Bridge, ws: WebSocket, pingMs: number): void {
  const link = bridge.connectWorker((cmd: HubToWorker) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(cmd));
  });
  let alive = true;
  ws.on('pong', () => (alive = true));
  const pinger = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, pingMs);
  ws.on('message', (data) => {
    let raw: unknown;
    try {
      raw = JSON.parse(String(data));
    } catch {
      return ws.close(1008, 'bad json');
    }
    const msg = workerToHubSchema.safeParse(raw);
    if (!msg.success) return ws.close(1008, 'bad message');
    link.onMessage(msg.data);
  });
  ws.on('close', () => {
    clearInterval(pinger);
    link.onClose();
  });
}
