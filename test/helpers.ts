import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BridgeEvent } from '../shared/domain.js';
import { Bridge, type BridgeOptions } from '../hub/bridge.js';
import { createHubServer } from '../hub/server.js';
import { EventStore } from '../hub/store.js';
import { WorkerClient } from '../worker/client.js';
import type { WorkerConfig } from '../worker/config.js';
import type { TurnRunner } from '../worker/turn.js';

export const HUMAN = 'human-token-0123456789abcdef';
export const BOT = 'bot-token-0123456789abcdefgh';
export const WORKER = 'worker-token-0123456789abcd';

export function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
}

export async function startHub(dataDir = tempDir(), options: BridgeOptions = {}, keepaliveMs?: number) {
  const server = createHubServer({
    bridge: new Bridge(new EventStore(dataDir), options),
    humanToken: HUMAN,
    botToken: BOT,
    workerToken: WORKER,
    publicDir: fileURLToPath(new URL('../hub/public', import.meta.url)),
    keepaliveMs,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    dataDir,
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function api(base: string, token: string | undefined, method: string, route: string, body?: unknown) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

export async function eventsUntil(
  base: string,
  sessionId: string,
  done: (events: BridgeEvent[]) => boolean,
  timeoutMs = 5000,
): Promise<BridgeEvent[]> {
  const events: BridgeEvent[] = [];
  const deadline = Date.now() + timeoutMs;
  while (!done(events)) {
    if (Date.now() > deadline) throw new Error(`timed out; saw ${events.map((e) => e.type).join(', ')}`);
    const after = events.at(-1)?.seq ?? 0;
    const r = await api(base, BOT, 'GET', `/api/sessions/${sessionId}/events?after=${after}&wait=1`);
    events.push(...(r.body as BridgeEvent[]));
  }
  return events;
}

export function startWorker(wsUrl: string, root: string, runner: TurnRunner, extra: Partial<WorkerConfig> = {}) {
  const client = new WorkerClient(
    {
      hubUrl: wsUrl,
      workerId: 'test-worker',
      maxMode: 'acceptEdits',
      permissionTimeoutSec: 600,
      maxAllowedTools: [],
      disallowedTools: [],
      ...extra,
      allowedRoots: [fs.realpathSync.native(root)],
      deniedRoots: (extra.deniedRoots ?? []).map((d) => fs.realpathSync.native(d)),
    },
    WORKER,
    runner,
    () => {},
  );
  client.start();
  return client;
}

export async function waitForWorker(base: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while ((await api(base, HUMAN, 'GET', '/api/workers')).body.length === 0) {
    if (Date.now() > deadline) throw new Error('worker never connected');
    await new Promise((r) => setTimeout(r, 25));
  }
}

export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}
