import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Bridge } from '../hub/bridge.js';
import { EventStore } from '../hub/store.js';
import type { HubToWorker } from '../shared/domain.js';
import { tempDir } from './helpers.js';

function online(bridge: Bridge) {
  const sent: HubToWorker[] = [];
  const link = bridge.connectWorker((cmd) => sent.push(cmd));
  link.onMessage({ type: 'hello', workerId: 'w', epoch: 'e1', active: [], roots: ['/r'], maxMode: 'acceptEdits', maxAllowedTools: [], protocol: 2 });
  return { sent, link };
}

describe('bridge queue', () => {
  it('runs one message at a time and queues the rest in order', () => {
    const bridge = new Bridge(new EventStore(tempDir()));
    const { sent, link } = online(bridge);
    const { id } = bridge.createSession({ cwd: '/r', mode: 'default' });

    const first = bridge.sendMessage(id, 'one', 'bot');
    const second = bridge.sendMessage(id, 'two', 'human');
    expect(first.queued).toBe(false);
    expect(second.queued).toBe(true);
    expect(sent.filter((c) => c.type === 'run').map((c) => c.type === 'run' && c.text)).toEqual(['one']);
    expect(bridge.getSession(id).queue.map((m) => m.text)).toEqual(['two']);

    link.onMessage({
      type: 'event',
      n: 1,
      sessionId: id,
      messageId: first.messageId,
      body: { type: 'turn_ended', messageId: first.messageId, outcome: 'success' },
    });
    expect(sent.filter((c) => c.type === 'run').map((c) => c.type === 'run' && c.text)).toEqual(['one', 'two']);
    expect(bridge.getSession(id).queue).toEqual([]);
  });

  it('holds messages while no worker is connected and dispatches on hello', () => {
    const bridge = new Bridge(new EventStore(tempDir()));
    const id = bridge.createSession({ cwd: '/r', mode: 'default', worker: 'w' }).id;
    expect(bridge.sendMessage(id, 'hi', 'bot').queued).toBe(true);
    const { sent } = online(bridge);
    expect(sent.find((c) => c.type === 'run')).toMatchObject({ text: 'hi', cwd: '/r' });
  });

  it('treats a repeated client messageId as the same message', () => {
    const bridge = new Bridge(new EventStore(tempDir()));
    const id = bridge.createSession({ cwd: '/r', mode: 'default', worker: 'w' }).id;
    bridge.sendMessage(id, 'hi', 'bot', 'retry-1');
    bridge.sendMessage(id, 'hi', 'bot', 'retry-1');
    expect(bridge.getSession(id).queue).toHaveLength(1);
  });

  it('ranks plan below default so a capped worker still accepts it', () => {
    const bridge = new Bridge(new EventStore(tempDir()));
    online(bridge);
    expect(bridge.createSession({ cwd: '/r', mode: 'plan' }).mode).toBe('plan');
    expect(() => bridge.createSession({ cwd: '/r', mode: 'bypassPermissions' })).toThrow(/up to acceptEdits/);
  });

  it('drops an event replayed after a reconnect with the same epoch', () => {
    const bridge = new Bridge(new EventStore(tempDir()));
    const first = online(bridge);
    const id = bridge.createSession({ cwd: '/r', mode: 'default' }).id;
    const { messageId } = bridge.sendMessage(id, 'hi', 'bot');
    const text = { type: 'event' as const, n: 1, sessionId: id, messageId, body: { type: 'assistant_text' as const, text: 'once' } };
    first.link.onMessage(text);
    first.link.onClose();
    const second = bridge.connectWorker(() => {});
    second.onMessage({ type: 'hello', workerId: 'w', epoch: 'e1', active: [messageId], roots: ['/r'], maxMode: 'acceptEdits', maxAllowedTools: [], protocol: 2 });
    second.onMessage(text);
    expect(bridge.getSession(id).lastSeq).toBe(4);
  });

  it('ignores worker events for a turn that is not running and drops duplicates by n', () => {
    const bridge = new Bridge(new EventStore(tempDir()));
    const { link } = online(bridge);
    const id = bridge.createSession({ cwd: '/r', mode: 'default' }).id;
    const { messageId } = bridge.sendMessage(id, 'hi', 'bot');
    const text = { type: 'event' as const, n: 1, sessionId: id, messageId, body: { type: 'assistant_text' as const, text: 'hello' } };
    link.onMessage(text);
    link.onMessage(text);
    link.onMessage({ ...text, n: 2, messageId: 'stale' });
    expect(bridge.getSession(id).lastSeq).toBe(4);
  });
});

describe('worker protocol', () => {
  it('refuses new session features on a worker that predates them, at create and at dispatch', () => {
    const bridge = new Bridge(new EventStore(tempDir()));
    const id = bridge.createSession({ cwd: '/r', mode: 'dontAsk', worker: 'w' }).id;
    const sent: HubToWorker[] = [];
    bridge.connectWorker((cmd) => sent.push(cmd)).onMessage({
      type: 'hello',
      workerId: 'w',
      epoch: 'e1',
      active: [],
      roots: ['/r'],
      maxMode: 'acceptEdits',
      maxAllowedTools: [],
      protocol: 1,
    });
    expect(() => bridge.createSession({ cwd: '/r', mode: 'default', model: 'opus' })).toThrow(/too old/);
    expect(bridge.createSession({ cwd: '/r', mode: 'default' }).mode).toBe('default');
    bridge.sendMessage(id, 'hi', 'bot');
    expect(sent.some((c) => c.type === 'run')).toBe(false);
    expect(bridge.getSession(id).lastTurn).toMatchObject({ outcome: 'error', detail: expect.stringMatching(/too old/) });
  });

  it('caps a mode change by the same policy as session creation', () => {
    const bridge = new Bridge(new EventStore(tempDir()));
    online(bridge);
    const id = bridge.createSession({ cwd: '/r', mode: 'default' }).id;
    expect(() => bridge.setMode(id, 'bypassPermissions', 'bot')).toThrow(/up to acceptEdits/);
    bridge.setMode(id, 'dontAsk', 'bot');
    expect(bridge.getSession(id).mode).toBe('dontAsk');
  });
});

describe('event log on disk', () => {
  it('restores sessions, queue and claude session id after a restart', () => {
    const dir = tempDir();
    const a = new Bridge(new EventStore(dir));
    const { link } = online(a);
    const id = a.createSession({ cwd: '/r', mode: 'acceptEdits' }).id;
    const { messageId } = a.sendMessage(id, 'first', 'human');
    a.sendMessage(id, 'second', 'bot');
    link.onMessage({ type: 'event', n: 1, sessionId: id, messageId, body: { type: 'claude_session', claudeSessionId: 'cs-1' } });

    const b = new Bridge(new EventStore(dir));
    const s = b.getSession(id);
    expect(s.mode).toBe('acceptEdits');
    expect(s.claudeSessionId).toBe('cs-1');
    expect(s.turn).toMatchObject({ kind: 'running', messageId });
    expect(s.queue.map((m) => [m.author, m.text])).toEqual([['bot', 'second']]);
  });

  it('skips a torn final line left by a crash', async () => {
    const dir = tempDir();
    const a = new Bridge(new EventStore(dir));
    const id = a.createSession({ cwd: '/r', mode: 'default', worker: 'w' }).id;
    a.sendMessage(id, 'kept', 'bot');
    fs.appendFileSync(path.join(dir, 'sessions', `${id}.jsonl`), '{"seq":3,"ty');
    const b = new Bridge(new EventStore(dir));
    expect(b.getSession(id).queue.map((m) => m.text)).toEqual(['kept']);
    expect((await b.events(id, 0, 0)).map((e) => e.seq)).toEqual([1, 2]);

    b.sendMessage(id, 'after the crash', 'bot');
    const c = new Bridge(new EventStore(dir));
    expect(c.getSession(id).queue.map((m) => m.text)).toEqual(['kept', 'after the crash']);
  });

  it('keeps a complete final event that lost only its newline', () => {
    const dir = tempDir();
    const a = new Bridge(new EventStore(dir));
    const id = a.createSession({ cwd: '/r', mode: 'default', worker: 'w' }).id;
    a.sendMessage(id, 'first', 'bot');
    const file = path.join(dir, 'sessions', `${id}.jsonl`);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n$/, ''));

    const b = new Bridge(new EventStore(dir));
    b.sendMessage(id, 'second', 'bot');
    const c = new Bridge(new EventStore(dir));
    expect(c.getSession(id).queue.map((m) => m.text)).toEqual(['first', 'second']);
  });

  it('marks a running turn lost when the worker comes back without it', () => {
    const bridge = new Bridge(new EventStore(tempDir()));
    online(bridge);
    const id = bridge.createSession({ cwd: '/r', mode: 'default' }).id;
    bridge.sendMessage(id, 'hi', 'bot');
    const restarted = bridge.connectWorker(() => {});
    restarted.onMessage({ type: 'hello', workerId: 'w', epoch: 'e2', active: [], roots: [], maxMode: 'acceptEdits', maxAllowedTools: [], protocol: 2 });
    expect(bridge.getSession(id).turn).toEqual({ kind: 'idle' });
  });
});
