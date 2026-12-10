import { randomUUID } from 'node:crypto';
import {
  modeRank,
  nextDispatch,
  reduce,
  type Author,
  type BridgeEvent,
  type EventBody,
  type HubToWorker,
  type PermissionMode,
  type SessionState,
  type WorkerToHub,
} from '../shared/domain.js';
import type { EventStore } from './store.js';

export class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type WorkerInfo = { workerId: string; roots: string[]; maxMode: PermissionMode };

type WorkerLink = WorkerInfo & { epoch: string; lastN: number; send: (cmd: HubToWorker) => void };

export type SessionSummary = {
  id: string;
  createdAt: string;
  cwd: string;
  mode: PermissionMode;
  worker: string;
  workerOnline: boolean;
  claudeSessionId?: string;
  title?: string;
  status: 'idle' | 'running';
  queued: number;
  pendingPermissions: number;
  lastSeq: number;
};

export type CreateSessionInput = { cwd: string; mode: PermissionMode; resume?: string; worker?: string };

const MAX_EVENTS_PER_POLL = 500;

export class Bridge {
  private readonly sessions = new Map<string, SessionState>();
  private readonly logs = new Map<string, BridgeEvent[]>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly workers = new Map<string, WorkerLink>();

  constructor(private readonly store: EventStore) {
    for (const events of store.loadAll()) {
      let state: SessionState | undefined;
      for (const e of events) state = reduce(state, e);
      if (!state) continue;
      this.sessions.set(state.id, state);
      this.logs.set(state.id, events);
    }
  }

  listWorkers(): WorkerInfo[] {
    return [...this.workers.values()].map(({ workerId, roots, maxMode }) => ({ workerId, roots, maxMode }));
  }

  listSessions(): SessionSummary[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((s) => ({
        id: s.id,
        createdAt: s.createdAt,
        cwd: s.cwd,
        mode: s.mode,
        worker: s.worker,
        workerOnline: this.workers.has(s.worker),
        claudeSessionId: s.claudeSessionId,
        title: s.title,
        status: s.turn.kind,
        queued: s.queue.length,
        pendingPermissions: s.pendingPermissions.length,
        lastSeq: s.lastSeq,
      }));
  }

  getSession(id: string): SessionState {
    const s = this.sessions.get(id);
    if (!s) throw new BridgeError(404, 'no such session');
    return s;
  }

  createSession(input: CreateSessionInput): SessionSummary {
    const worker = input.worker ?? this.workers.keys().next().value;
    if (!worker) throw new BridgeError(409, 'no worker is connected; pass "worker" explicitly');
    const link = this.workers.get(worker);
    if (link && modeRank(input.mode) > modeRank(link.maxMode)) {
      throw new BridgeError(400, `worker ${worker} allows modes up to ${link.maxMode}`);
    }
    const id = randomUUID();
    this.append(id, { type: 'session_created', cwd: input.cwd, mode: input.mode, worker, resume: input.resume });
    return this.listSessions().find((s) => s.id === id)!;
  }

  sendMessage(id: string, text: string, author: Author, messageId?: string): { messageId: string; queued: boolean } {
    const s = this.getSession(id);
    if (messageId && s.messageIds.has(messageId)) {
      return { messageId, queued: s.queue.some((m) => m.messageId === messageId) };
    }
    const mid = messageId ?? randomUUID();
    this.append(id, { type: 'message_queued', messageId: mid, author, text });
    return { messageId: mid, queued: this.getSession(id).queue.some((m) => m.messageId === mid) };
  }

  async events(id: string, after: number, waitMs: number, limit = MAX_EVENTS_PER_POLL): Promise<BridgeEvent[]> {
    const log = this.logs.get(id);
    if (!log) throw new BridgeError(404, 'no such session');
    const pick = () => log.filter((e) => e.seq > after).slice(0, Math.min(limit, MAX_EVENTS_PER_POLL));
    const ready = pick();
    if (ready.length > 0 || waitMs <= 0) return ready;
    await new Promise<void>((resolve) => {
      const set = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      set.add(done);
    });
    return pick();
  }

  interrupt(id: string, by: Author): void {
    const s = this.getSession(id);
    this.append(id, { type: 'interrupt_requested', by });
    for (const m of s.queue) this.append(id, { type: 'message_cancelled', messageId: m.messageId });
    if (s.turn.kind !== 'running') return;
    const link = this.workers.get(s.worker);
    if (link) {
      link.send({ type: 'interrupt', sessionId: id, messageId: s.turn.messageId });
    } else {
      this.append(id, { type: 'turn_ended', messageId: s.turn.messageId, outcome: 'interrupted', detail: 'worker offline' });
    }
  }

  answerPermission(id: string, requestId: string, allow: boolean, by: Author): void {
    const s = this.getSession(id);
    if (!s.pendingPermissions.some((p) => p.requestId === requestId)) {
      const seen = this.logs.get(id)!.some((e) => e.type === 'permission_requested' && e.requestId === requestId);
      throw new BridgeError(seen ? 409 : 404, seen ? 'permission request already resolved' : 'no such permission request');
    }
    this.append(id, { type: 'permission_resolved', requestId, allow, by });
    this.workers.get(s.worker)?.send({ type: 'permission', sessionId: id, requestId, allow });
  }

  setMode(id: string, mode: PermissionMode, by: Author): void {
    const s = this.getSession(id);
    const link = this.workers.get(s.worker);
    if (link && modeRank(mode) > modeRank(link.maxMode)) {
      throw new BridgeError(400, `worker ${s.worker} allows modes up to ${link.maxMode}`);
    }
    if (s.mode !== mode) this.append(id, { type: 'mode_changed', mode, by });
  }

  connectWorker(send: (cmd: HubToWorker) => void): { onMessage: (msg: WorkerToHub) => void; onClose: () => void } {
    let link: WorkerLink | undefined;
    return {
      onMessage: (msg) => {
        if (msg.type === 'hello') {
          link = { workerId: msg.workerId, roots: msg.roots, maxMode: msg.maxMode, epoch: msg.epoch, lastN: 0, send };
          const previous = this.workers.get(msg.workerId);
          if (previous?.epoch === msg.epoch) link.lastN = previous.lastN;
          this.workers.set(msg.workerId, link);
          this.reconcile(link, new Set(msg.active));
          return;
        }
        if (!link) return;
        if (msg.n > link.lastN) {
          link.lastN = msg.n;
          this.acceptWorkerEvent(msg.sessionId, msg.messageId, msg.body);
        }
        send({ type: 'ack', n: msg.n });
      },
      onClose: () => {
        if (link && this.workers.get(link.workerId) === link) this.workers.delete(link.workerId);
      },
    };
  }

  private reconcile(link: WorkerLink, active: Set<string>): void {
    for (const s of this.sessions.values()) {
      if (s.worker !== link.workerId) continue;
      if (s.turn.kind === 'running') {
        if (!active.has(s.turn.messageId)) {
          this.append(s.id, { type: 'turn_ended', messageId: s.turn.messageId, outcome: 'error', detail: 'worker lost the turn' });
        } else {
          this.resendAnswers(link, s);
        }
      }
      this.dispatch(s.id);
    }
    const running = new Set([...this.sessions.values()].flatMap((s) => (s.turn.kind === 'running' ? [s.turn.messageId] : [])));
    for (const messageId of active) {
      if (running.has(messageId)) continue;
      const owner = [...this.sessions.values()].find((s) => s.messageIds.has(messageId));
      if (owner) link.send({ type: 'interrupt', sessionId: owner.id, messageId });
    }
  }

  private resendAnswers(link: WorkerLink, s: SessionState): void {
    const log = this.logs.get(s.id)!;
    const started = log.findLastIndex((e) => e.type === 'message_started');
    for (const e of log.slice(started)) {
      if (e.type === 'permission_resolved' && e.by !== 'timeout') {
        link.send({ type: 'permission', sessionId: s.id, requestId: e.requestId, allow: e.allow });
      }
    }
  }

  private acceptWorkerEvent(sessionId: string, messageId: string, body: EventBody): void {
    const s = this.sessions.get(sessionId);
    if (!s || s.turn.kind !== 'running' || s.turn.messageId !== messageId) return;
    if (body.type === 'turn_ended' && body.messageId !== messageId) return;
    this.append(sessionId, body);
  }

  private dispatch(id: string): void {
    const s = this.sessions.get(id)!;
    const link = this.workers.get(s.worker);
    const next = nextDispatch(s, link !== undefined);
    if (!next || !link) return;
    this.append(id, { type: 'message_started', messageId: next.messageId });
    link.send({
      type: 'run',
      sessionId: id,
      messageId: next.messageId,
      cwd: s.cwd,
      mode: s.mode,
      resume: s.claudeSessionId,
      text: next.text,
    });
  }

  private append(sessionId: string, body: EventBody): void {
    const prev = this.sessions.get(sessionId);
    const event = { ...body, seq: (prev?.lastSeq ?? 0) + 1, at: new Date().toISOString(), sessionId } as BridgeEvent;
    this.store.append(event);
    this.sessions.set(sessionId, reduce(prev, event));
    const log = this.logs.get(sessionId) ?? [];
    log.push(event);
    this.logs.set(sessionId, log);
    for (const wake of [...(this.waiters.get(sessionId) ?? [])]) wake();
    if (body.type === 'message_queued' || body.type === 'turn_ended') this.dispatch(sessionId);
  }
}
