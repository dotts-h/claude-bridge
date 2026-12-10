import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { BOT, HUMAN, api, startHub } from './helpers.js';

let hub: Awaited<ReturnType<typeof startHub>>;
afterEach(() => hub.close());

describe('hub auth', () => {
  it('rejects every API route and /mcp without a valid bearer token', async () => {
    hub = await startHub();
    const routes: [string, string][] = [
      ['GET', '/api/sessions'],
      ['POST', '/api/sessions'],
      ['GET', '/api/sessions/x/events'],
      ['POST', '/api/sessions/x/messages'],
      ['POST', '/api/sessions/x/interrupt'],
      ['POST', '/api/sessions/x/permissions/y'],
      ['POST', '/api/sessions/x/mode'],
      ['POST', '/mcp'],
    ];
    for (const [method, route] of routes) {
      const body = method === 'GET' ? undefined : {};
      expect((await api(hub.url, undefined, method, route, body)).status, `${method} ${route}`).toBe(401);
      expect((await api(hub.url, 'wrong-token', method, route, body)).status, `${method} ${route}`).toBe(401);
    }
    expect((await api(hub.url, BOT, 'GET', '/api/sessions')).status).toBe(200);
    expect((await api(hub.url, HUMAN, 'GET', '/api/sessions')).status).toBe(200);
  });

  it('refuses a worker websocket with a client token', async () => {
    hub = await startHub();
    const ws = new WebSocket(`${hub.wsUrl}/worker`, { headers: { authorization: `Bearer ${HUMAN}` } });
    const status = await new Promise<number | undefined>((resolve) => {
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => resolve(undefined));
      ws.on('open', () => resolve(101));
    });
    expect(status).not.toBe(101);
  });

  it('serves the UI without a token so the page can ask for one', async () => {
    hub = await startHub();
    const res = await fetch(`${hub.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
  });
});
