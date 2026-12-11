import { afterEach, describe, expect, it } from 'vitest';
import type { RunCommand } from '../shared/domain.js';
import type { WorkerConfig } from '../worker/config.js';
import type { WorkerClient } from '../worker/client.js';
import type { TurnRunner } from '../worker/turn.js';
import { BOT, HUMAN, api, eventsUntil, gate, startHub, startWorker, tempDir, waitForWorker } from './helpers.js';

const seen: RunCommand[] = [];
let release = gate();

const fakeClaude: TurnRunner = async ({ cmd, emit, askPermission, signal }) => {
  seen.push(cmd);
  emit({ type: 'claude_session', claudeSessionId: 'cs-1', model: cmd.model ? `resolved-${cmd.model}` : 'default-model' });
  if (cmd.text === 'slow') await release.opened;
  if (cmd.text === 'hang') await new Promise((resolve) => signal.addEventListener('abort', resolve));
  if (cmd.text === 'use a tool') {
    const allowed = await askPermission('Bash', { command: 'ls' });
    emit({ type: 'assistant_text', text: allowed ? 'tool allowed' : 'tool denied' });
  } else {
    emit({ type: 'assistant_text', text: `done ${cmd.text}` });
  }
  return signal.aborted ? { outcome: 'interrupted' } : { outcome: 'success' };
};

let hub: Awaited<ReturnType<typeof startHub>>;
let worker: WorkerClient | undefined;
afterEach(async () => {
  release.open();
  release = gate();
  seen.length = 0;
  worker?.stop();
  worker = undefined;
  await hub.close();
});

async function setup(body: Record<string, unknown> = {}, opts: { botCanApprove?: boolean; worker?: Partial<WorkerConfig> } = {}) {
  const root = tempDir();
  hub = await startHub(undefined, { botCanApprove: opts.botCanApprove });
  worker = startWorker(hub.wsUrl, root, fakeClaude, opts.worker);
  await waitForWorker(hub.url);
  const created = await api(hub.url, BOT, 'POST', '/api/sessions', { cwd: root, ...body });
  return { root, created, id: created.body?.id as string };
}

const send = (id: string, text: string, token = BOT) => api(hub.url, token, 'POST', `/api/sessions/${id}/messages`, { text });

describe('bot cannot approve', () => {
  it('refuses a bot allow with 403, but lets the bot deny and the human allow', async () => {
    const { id } = await setup();
    await send(id, 'use a tool');
    const [req] = (await eventsUntil(hub.url, id, (es) => es.some((e) => e.type === 'permission_requested'))).filter(
      (e) => e.type === 'permission_requested',
    );
    if (req?.type !== 'permission_requested') throw new Error('no request');
    const botAllow = await api(hub.url, BOT, 'POST', `/api/sessions/${id}/permissions/${req.requestId}`, { allow: true });
    expect(botAllow.status).toBe(403);
    expect(botAllow.body.error).toMatch(/HUB_BOT_CAN_APPROVE/);
    expect((await api(hub.url, HUMAN, 'GET', `/api/sessions/${id}`)).body.status).toBe('waiting_permission');

    const humanAllow = await api(hub.url, HUMAN, 'POST', `/api/sessions/${id}/permissions/${req.requestId}`, { allow: true });
    expect(humanAllow.status).toBe(200);
    const events = await eventsUntil(hub.url, id, (es) => es.some((e) => e.type === 'turn_ended'));
    expect(events.some((e) => e.type === 'assistant_text' && e.text === 'tool allowed')).toBe(true);
  });

  it('lets the bot deny, and allow when the hub is configured to permit it', async () => {
    const { id } = await setup({}, { botCanApprove: true });
    await send(id, 'use a tool');
    const events = await eventsUntil(hub.url, id, (es) => es.some((e) => e.type === 'permission_requested'));
    const req = events.find((e) => e.type === 'permission_requested');
    if (req?.type !== 'permission_requested') throw new Error('no request');
    expect((await api(hub.url, BOT, 'POST', `/api/sessions/${id}/permissions/${req.requestId}`, { allow: true })).status).toBe(200);
  });

  it('refuses a bot allow over MCP too', async () => {
    const { id } = await setup();
    await send(id, 'use a tool');
    const events = await eventsUntil(hub.url, id, (es) => es.some((e) => e.type === 'permission_requested'));
    const req = events.find((e) => e.type === 'permission_requested');
    if (req?.type !== 'permission_requested') throw new Error('no request');
    const r = await mcpCall(BOT, 'answer_permission', { sessionId: id, requestId: req.requestId, allow: true });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/cannot allow/);
  });
});

describe('model and tool policy', () => {
  it('passes model and tool lists to the worker and reports the model Claude ran', async () => {
    const { id, created } = await setup(
      { model: 'opus', mode: 'dontAsk', allowedTools: ['Read', 'Bash(npm test:*)'], disallowedTools: ['WebFetch'] },
      { worker: { allowedModels: ['opus'], maxAllowedTools: ['Read', 'Bash'], disallowedTools: ['mcp__claude_ai_Gmail'] } },
    );
    expect(created.status).toBe(200);
    await send(id, 'hi');
    await eventsUntil(hub.url, id, (es) => es.some((e) => e.type === 'turn_ended'));
    expect(seen[0]).toMatchObject({
      model: 'opus',
      mode: 'dontAsk',
      allowedTools: ['Read', 'Bash(npm test:*)'],
      disallowedTools: ['WebFetch', 'mcp__claude_ai_Gmail'],
    });
    const s = await api(hub.url, HUMAN, 'GET', `/api/sessions/${id}`);
    expect(s.body).toMatchObject({ model: 'opus', reportedModel: 'resolved-opus', status: 'idle', lastTurn: { outcome: 'success' } });
    expect(s.body.lastText).toBe('done hi');
  });

  it('rejects a model, tool rule or mode the worker does not allow', async () => {
    const worker = { allowedModels: ['opus'], maxAllowedTools: ['Read'] };
    expect((await setup({ model: 'haiku' }, { worker })).created).toMatchObject({ status: 400, body: { error: /models opus, not haiku/ } });
    await closeAll();
    expect((await setup({ allowedTools: ['Bash'] }, { worker })).created).toMatchObject({ status: 400, body: { error: /pre-approve Bash/ } });
    await closeAll();
    expect((await setup({ allowedTools: ['Bash; rm'] }, { worker })).created.status).toBe(400);
  });

  it('denies an unlisted tool in dontAsk mode without asking anyone', async () => {
    const { id } = await setup({ mode: 'dontAsk' });
    await send(id, 'use a tool');
    const events = await eventsUntil(hub.url, id, (es) => es.some((e) => e.type === 'turn_ended'));
    expect(events.some((e) => e.type === 'permission_requested')).toBe(false);
    expect(events.some((e) => e.type === 'assistant_text' && e.text === 'tool denied')).toBe(true);
  });

  it('takes model and tool lists over MCP create_session', async () => {
    const root = tempDir();
    hub = await startHub();
    worker = startWorker(hub.wsUrl, root, fakeClaude, { maxAllowedTools: ['Read'] });
    await waitForWorker(hub.url);
    const r = await mcpCall(BOT, 'create_session', { cwd: root, mode: 'dontAsk', model: 'sonnet', allowedTools: ['Read'] });
    expect(JSON.parse(r.content[0]!.text)).toMatchObject({ mode: 'dontAsk', model: 'sonnet', allowedTools: ['Read'] });
  });
});

describe('wait until idle', () => {
  it('holds the request until the queue drains and reports the last outcome', async () => {
    const { id } = await setup();
    await send(id, 'slow');
    const { messageId } = (await send(id, 'second')).body;
    expect((await api(hub.url, BOT, 'GET', `/api/sessions/${id}`)).body.status).toBe('running');
    const waiting = api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?until=idle&timeout=10`);
    await new Promise((r) => setTimeout(r, 100));
    release.open();
    const r = await waiting;
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ reached: true, status: 'idle', queued: 0, lastTurn: { messageId, outcome: 'success' } });
  });

  it('returns reached=false at the timeout, and 404 for an unknown session', async () => {
    const { id } = await setup();
    await send(id, 'hang');
    const started = Date.now();
    const r = await api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?timeout=0.3`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(r.body).toMatchObject({ reached: false, status: 'running' });
    expect((await api(hub.url, BOT, 'GET', '/api/sessions/nope/wait?timeout=1')).status).toBe(404);
    expect((await api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?timeout=99999`)).status).toBe(400);
  });

  it('stops for a pending permission with until=attention', async () => {
    const { id } = await setup();
    await send(id, 'use a tool');
    const r = await api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?until=attention&timeout=10`);
    expect(r.body).toMatchObject({ reached: true, status: 'waiting_permission', pendingPermissions: 1 });
  });

  it('stops for an offline worker with until=attention', async () => {
    const { id } = await setup();
    await send(id, 'hang');
    const waiting = api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?until=attention&timeout=10`);
    await new Promise((r) => setTimeout(r, 100));
    worker?.stop();
    worker = undefined;
    expect((await waiting).body).toMatchObject({ reached: true, workerOnline: false });
  });

  it('waits for a given message even when it was queued behind another', async () => {
    const { id } = await setup();
    await send(id, 'slow');
    const { messageId } = (await send(id, 'later')).body;
    const waiting = api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?messageId=${messageId}&timeout=10`);
    release.open();
    expect((await waiting).body).toMatchObject({ reached: true, lastTurn: { messageId }, message: { messageId, outcome: 'success' } });
  });

  it('returns for a given message once it ran, even while later messages wait, and reports a cancel', async () => {
    const { id } = await setup();
    const first = (await send(id, 'slow')).body.messageId;
    const second = (await send(id, 'hang')).body.messageId;
    const third = (await send(id, 'third')).body.messageId;
    const waitFirst = api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?messageId=${first}&timeout=10`);
    release.open();
    expect((await waitFirst).body).toMatchObject({ reached: true, status: 'running', message: { messageId: first, outcome: 'success' } });
    await api(hub.url, HUMAN, 'POST', `/api/sessions/${id}/interrupt`);
    const third_ = await api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?messageId=${third}&timeout=10`);
    expect(third_.body).toMatchObject({ reached: true, message: { messageId: third, outcome: 'cancelled' } });
    const second_ = await api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?messageId=${second}&timeout=10`);
    expect(second_.body).toMatchObject({ reached: true, message: { messageId: second, outcome: 'interrupted' } });
    expect((await api(hub.url, BOT, 'GET', `/api/sessions/${id}/wait?messageId=nope&timeout=10`)).status).toBe(404);
  });

  it('runs the first allowed model when a session names none', async () => {
    const { id } = await setup({}, { worker: { allowedModels: ['opus', 'sonnet'] } });
    await send(id, 'hi');
    await eventsUntil(hub.url, id, (es) => es.some((e) => e.type === 'turn_ended'));
    expect(seen[0]?.model).toBe('opus');
  });

  it('keeps a long wait alive with whitespace before the JSON body', async () => {
    const root = tempDir();
    hub = await startHub(undefined, {}, 30);
    worker = startWorker(hub.wsUrl, root, fakeClaude);
    await waitForWorker(hub.url);
    const id = (await api(hub.url, BOT, 'POST', '/api/sessions', { cwd: root })).body.id as string;
    await send(id, 'hang');
    const res = await fetch(`${hub.url}/api/sessions/${id}/wait?timeout=0.2`, { headers: { authorization: `Bearer ${BOT}` } });
    const text = await res.text();
    expect(text).toMatch(/^ +{/);
    expect(JSON.parse(text)).toMatchObject({ reached: false, status: 'running' });
  });

  it('offers wait_idle over MCP', async () => {
    const { id } = await setup();
    await send(id, 'quick');
    const r = await mcpCall(BOT, 'wait_idle', { sessionId: id, timeoutSeconds: 5 });
    expect(JSON.parse(r.content[0]!.text)).toMatchObject({ reached: true, status: 'idle', lastTurn: { outcome: 'success' } });
  });
});

async function closeAll() {
  worker?.stop();
  worker = undefined;
  await hub.close();
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${hub.url}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json();
  if (!body.result) throw new Error(JSON.stringify(body));
  return body.result as { content: { text: string }[]; isError?: boolean };
}
