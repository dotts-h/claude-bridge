import { afterEach, describe, expect, it } from 'vitest';
import type { BridgeEvent } from '../shared/domain.js';
import type { WorkerClient } from '../worker/client.js';
import type { TurnRunner } from '../worker/turn.js';
import { BOT, HUMAN, api, eventsUntil, gate, startHub, startWorker, tempDir, waitForWorker } from './helpers.js';

const release = gate();

const fakeClaude: TurnRunner = async ({ cmd, emit, askPermission, signal }) => {
  emit({ type: 'claude_session', claudeSessionId: cmd.resume ?? 'fake-session' });
  if (cmd.text === 'slow') await release.opened;
  if (cmd.text === 'hang') {
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
    throw new Error('aborted');
  }
  if (cmd.text === 'use a tool') {
    const allowed = await askPermission('Bash', { command: 'ls' });
    emit({ type: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'ls' } });
    emit({ type: 'assistant_text', text: allowed ? 'tool allowed' : 'tool denied' });
    return { outcome: 'success' };
  }
  emit({ type: 'assistant_text', text: `echo: ${cmd.text} (resume=${cmd.resume ?? 'none'})` });
  return { outcome: 'success' };
};

const turnsEnded = (n: number) => (events: BridgeEvent[]) => events.filter((e) => e.type === 'turn_ended').length >= n;

let hub: Awaited<ReturnType<typeof startHub>>;
let worker: WorkerClient | undefined;
afterEach(async () => {
  worker?.stop();
  worker = undefined;
  await hub.close();
});

async function setup(mode = 'default') {
  const root = tempDir();
  hub = await startHub();
  worker = startWorker(hub.wsUrl, root, fakeClaude);
  await waitForWorker(hub.url);
  const created = await api(hub.url, BOT, 'POST', '/api/sessions', { cwd: root, mode });
  expect(created.status).toBe(200);
  return { root, id: created.body.id as string };
}

describe('end to end with a fake Claude', () => {
  it('lets the bot and the human take turns and both see the shared transcript', async () => {
    const { id } = await setup();
    const botMsg = await api(hub.url, BOT, 'POST', `/api/sessions/${id}/messages`, { text: 'slow', author: 'bot' });
    const humanMsg = await api(hub.url, HUMAN, 'POST', `/api/sessions/${id}/messages`, { text: 'hello', author: 'human' });
    expect(botMsg.body.queued).toBe(false);
    expect(humanMsg.body.queued).toBe(true);

    const busy = await api(hub.url, HUMAN, 'GET', `/api/sessions/${id}`);
    expect(busy.body.status).toBe('running');
    expect(busy.body.queue.map((m: { text: string }) => m.text)).toEqual(['hello']);

    release.open();
    const events = await eventsUntil(hub.url, id, turnsEnded(2));
    const transcript = events.flatMap((e) =>
      e.type === 'message_queued' ? [`${e.author}: ${e.text}`] : e.type === 'assistant_text' ? [`claude: ${e.text}`] : [],
    );
    expect(transcript).toEqual([
      'bot: slow',
      'human: hello',
      'claude: echo: slow (resume=none)',
      'claude: echo: hello (resume=fake-session)',
    ]);
    const humanView = await api(hub.url, HUMAN, 'GET', `/api/sessions/${id}/events?after=0&wait=0`);
    expect(humanView.body).toEqual(events);
  });

  it('rejects a body author that does not match the token', async () => {
    const { id } = await setup();
    const r = await api(hub.url, BOT, 'POST', `/api/sessions/${id}/messages`, { text: 'hi', author: 'human' });
    expect(r.status).toBe(403);
  });

  it('round-trips a tool permission request and refuses a second answer', async () => {
    const { id } = await setup();
    await api(hub.url, HUMAN, 'POST', `/api/sessions/${id}/messages`, { text: 'use a tool' });
    const asked = await eventsUntil(hub.url, id, (es) => es.some((e) => e.type === 'permission_requested'));
    const req = asked.find((e) => e.type === 'permission_requested')!;
    if (req.type !== 'permission_requested') throw new Error('unreachable');
    expect(req.toolName).toBe('Bash');

    const pending = await api(hub.url, HUMAN, 'GET', `/api/sessions/${id}`);
    expect(pending.body.pendingPermissions).toHaveLength(1);

    const answer = await api(hub.url, HUMAN, 'POST', `/api/sessions/${id}/permissions/${req.requestId}`, { allow: true });
    expect(answer.status).toBe(200);
    const events = await eventsUntil(hub.url, id, turnsEnded(1));
    expect(events.some((e) => e.type === 'assistant_text' && e.text === 'tool allowed')).toBe(true);
    expect(events.find((e) => e.type === 'permission_resolved')).toMatchObject({ allow: true, by: 'human' });

    const again = await api(hub.url, BOT, 'POST', `/api/sessions/${id}/permissions/${req.requestId}`, { allow: false });
    expect(again.status).toBe(409);
    expect((await api(hub.url, BOT, 'POST', `/api/sessions/${id}/permissions/nope`, { allow: false })).status).toBe(404);
  });

  it('interrupt stops the running turn and cancels queued messages', async () => {
    const { id } = await setup();
    await api(hub.url, BOT, 'POST', `/api/sessions/${id}/messages`, { text: 'hang' });
    await api(hub.url, HUMAN, 'POST', `/api/sessions/${id}/messages`, { text: 'queued' });
    await eventsUntil(hub.url, id, (es) => es.some((e) => e.type === 'claude_session'));
    expect((await api(hub.url, HUMAN, 'POST', `/api/sessions/${id}/interrupt`)).status).toBe(200);
    const events = await eventsUntil(hub.url, id, turnsEnded(1));
    expect(events.find((e) => e.type === 'turn_ended')).toMatchObject({ outcome: 'interrupted' });
    expect(events.some((e) => e.type === 'message_cancelled')).toBe(true);
    const after = await api(hub.url, HUMAN, 'GET', `/api/sessions/${id}`);
    expect(after.body).toMatchObject({ status: 'idle', queued: 0 });
  });

  it('refuses to run Claude outside the allowed folders', async () => {
    await setup();
    const outside = tempDir();
    const other = await api(hub.url, BOT, 'POST', '/api/sessions', { cwd: outside, mode: 'default' });
    await api(hub.url, BOT, 'POST', `/api/sessions/${other.body.id}/messages`, { text: 'hi' });
    const events = await eventsUntil(hub.url, other.body.id, turnsEnded(1));
    expect(events.find((e) => e.type === 'turn_ended')).toMatchObject({ outcome: 'error' });
    expect(events.some((e) => e.type === 'assistant_text')).toBe(false);
  });

  it('refuses a permission mode above the worker maximum', async () => {
    await setup();
    const r = await api(hub.url, BOT, 'POST', '/api/sessions', { cwd: tempDir(), mode: 'bypassPermissions' });
    expect(r.status).toBe(400);
  });

  it('keeps the transcript across a hub restart', async () => {
    const { id } = await setup();
    await api(hub.url, BOT, 'POST', `/api/sessions/${id}/messages`, { text: 'before restart' });
    const before = await eventsUntil(hub.url, id, turnsEnded(1));
    worker?.stop();
    worker = undefined;
    await hub.close();
    hub = await startHub(hub.dataDir);
    const after = await api(hub.url, HUMAN, 'GET', `/api/sessions/${id}/events?after=0&wait=0`);
    expect(after.body).toEqual(before);
  });
});
