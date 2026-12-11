import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HubToWorker, WorkerToHub } from '../shared/domain.js';
import type { TurnRunner } from '../worker/turn.js';
import { startWorker, tempDir } from './helpers.js';

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((f) => f()));

async function fakeHub() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.on('listening', r));
  const received: WorkerToHub[] = [];
  const socket = new Promise<WebSocket>((resolve) =>
    wss.on('connection', (ws) => {
      ws.on('message', (d) => received.push(JSON.parse(String(d))));
      resolve(ws);
    }),
  );
  cleanup.push(() => wss.close());
  return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, received, socket };
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

it('stops a stale turn and runs the new one when the hub sends a run for a busy session', async () => {
  const hub = await fakeHub();
  const root = tempDir();
  const runner: TurnRunner = async ({ cmd, emit, signal }) => {
    if (cmd.text === 'hang') await new Promise((r) => signal.addEventListener('abort', r));
    if (signal.aborted) throw new Error('aborted');
    emit({ type: 'assistant_text', text: `ran ${cmd.text}` });
    return { outcome: 'success' };
  };
  const worker = startWorker(hub.url, root, runner);
  cleanup.push(() => worker.stop());
  const ws = await hub.socket;
  const send = (cmd: HubToWorker) => ws.send(JSON.stringify(cmd));
  const run = { type: 'run' as const, sessionId: 's1', cwd: root, mode: 'default' as const, allowedTools: [], disallowedTools: [] };

  send({ ...run, messageId: 'm1', text: 'hang' });
  send({ ...run, messageId: 'm2', text: 'next' });

  const ended = () => hub.received.flatMap((m) => (m.type === 'event' && m.body.type === 'turn_ended' ? [m.body] : []));
  await until(() => ended().length === 2);
  expect(ended()).toEqual([
    { type: 'turn_ended', messageId: 'm1', outcome: 'interrupted' },
    { type: 'turn_ended', messageId: 'm2', outcome: 'success' },
  ]);
  expect(hub.received.some((m) => m.type === 'event' && m.body.type === 'assistant_text' && m.body.text === 'ran next')).toBe(true);
});
