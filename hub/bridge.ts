import { randomUUID } from 'node:crypto';
import {
  nextDispatch,
  policyViolation,
  reduce,
  sessionStatus,
  waitReached,
  type Author,
  type BridgeEvent,
  type EventBody,
  type Hello,
  type HubToWorker,
  type LastTurn,
  type PermissionMode,
  type SessionPolicy,
  type SessionState,
  type SessionStatus,
  type TurnOutcome,
  type WaitUntil,
  type WorkerCaps,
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

export type WorkerInfo = WorkerCaps & { workerId: string; roots: string[] };

type WorkerLink = WorkerInfo & { epoch: string; send: (cmd: HubToWorker) => void };

export type SessionSummary = SessionPolicy & {
  id: string;
  createdAt: string;
  cwd: string;
  worker: string;
  workerOnline: boolean;
  claudeSessionId?: string;
  reportedModel?: string;
  title?: string;
  status: SessionStatus;
  queued: number;
  pendingPermissions: number;
  turnStartedAt?: string;
  turnToolCalls?: number;
  lastTurn?: LastTurn;
  lastText?: string;
  lastSeq: number;
};

export type CreateSessionInput = {
  cwd: string;
  mode: PermissionMode;
  resume?: string;
  worker?: string;
  model?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
};

export type MessageOutcome = { messageId: string; outcome: TurnOutcome | 'cancelled' | 'pending'; detail?: string };

export type WaitResult = SessionSummary & { reached: boolean; message?: MessageOutcome };

export type BridgeOptions = { botCanApprove?: boolean };

export const BOT_CANNOT_APPROVE =
  'the bot token cannot allow tool permission requests; a person must answer in the UI (it may still deny). Set HUB_BOT_CAN_APPROVE=true on the hub to change this.';

const MAX_EVENTS_PER_POLL = 500;

export class Bridge {
  private readonly sessions = new Map<string, SessionState>();
  private readonly logs = new Map<string, BridgeEvent[]>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly workers = new Map<string, WorkerLink>();
  private readonly lastEventN = new Map<string, number>();

  constructor(
    private readonly store: EventStore,
    private readonly options: BridgeOptions = {},
  ) {
    for (const events of store.loadAll()) {
      let state: SessionState | undefined;
      for (const e of events) state = reduce(state, e);
      if (!state) continue;
      this.sessions.set(state.id, state);
      this.logs.set(state.id, events);
    }
  }

  listWorkers(): WorkerInfo[] {
    return [...this.workers.values()].map(({ workerId, roots, maxMode, models, maxAllowedTools, protocol }) => ({
      workerId,
      roots,
      maxMode,
      models,
      maxAllowedTools,
      protocol,
    }));
  }

  listSessions(): SessionSummary[] {
    return [...this.sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((s) => this.summarize(s));
  }

  summary(id: string): SessionSummary {
    return this.summarize(this.getSession(id));
  }

  private summarize(s: SessionState): SessionSummary {
    return {
      id: s.id,
      createdAt: s.createdAt,
      cwd: s.cwd,
      mode: s.mode,
      model: s.model,
      allowedTools: s.allowedTools,
      disallowedTools: s.disallowedTools,
      worker: s.worker,
      workerOnline: this.workers.has(s.worker),
      claudeSessionId: s.claudeSessionId,
      reportedModel: s.reportedModel,
      title: s.title,
      status: sessionStatus(s),
      queued: s.queue.length,
      pendingPermissions: s.pendingPermissions.length,
      turnStartedAt: s.turn.kind === 'running' ? s.turn.startedAt : undefined,
      turnToolCalls: s.turn.kind === 'running' ? s.turn.toolCalls : undefined,
      lastTurn: s.lastTurn,
      lastText: s.lastText,
      lastSeq: s.lastSeq,
    };
  }

  getSession(id: string): SessionState {
    const s = this.sessions.get(id);
    if (!s) throw new BridgeError(404, 'no such session');
    return s;
  }

  createSession(input: CreateSessionInput): SessionSummary {
    const worker = input.worker ?? this.workers.keys().next().value;
    if (!worker) throw new BridgeError(409, 'no worker is connected; pass "worker" explicitly');
    const policy: SessionPolicy = {
      mode: input.mode,
      model: input.model,
      allowedTools: input.allowedTools ?? [],
      disallowedTools: input.disallowedTools ?? [],
    };
    this.checkPolicy(worker, policy);
    const id = randomUUID();
    this.append(id, { type: 'session_created', cwd: input.cwd, worker, resume: input.resume, ...policy });
    return this.summary(id);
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

  async events(id: string, after: number, waitMs: number, limit = MAX_EVENTS_PER_POLL, signal?: AbortSignal): Promise<BridgeEvent[]> {
    const log = this.logs.get(id);
    if (!log) throw new BridgeError(404, 'no such session');
    const pick = () => log.filter((e) => e.seq > after).slice(0, Math.min(limit, MAX_EVENTS_PER_POLL));
    const ready = pick();
    if (ready.length > 0 || waitMs <= 0) return ready;
    await this.nextChange(id, waitMs, signal);
    return pick();
  }

  wait(id: string, until: WaitUntil, timeoutMs: number, messageId?: string, signal?: AbortSignal): Promise<WaitResult> {
    const s = this.getSession(id);
    if (messageId !== undefined && !s.messageIds.has(messageId)) {
      throw new BridgeError(404, 'no such message in this session');
    }
    return this.waitFor(id, until, timeoutMs, messageId, signal);
  }

  private async waitFor(id: string, until: WaitUntil, timeoutMs: number, messageId?: string, signal?: AbortSignal): Promise<WaitResult> {
    const deadline = Date.now() + timeoutMs;
    const reached = () => {
      const s = this.getSession(id);
      return waitReached(s, until, this.workers.has(s.worker), messageId);
    };
    while (!reached() && Date.now() < deadline && !signal?.aborted) {
      await this.nextChange(id, deadline - Date.now(), signal);
    }
    return { ...this.summary(id), reached: reached(), message: messageId === undefined ? undefined : this.messageOutcome(id, messageId) };
  }

  private messageOutcome(id: string, messageId: string): MessageOutcome {
    const log = this.logs.get(id)!;
    for (let i = log.length - 1; i >= 0; i--) {
      const e = log[i]!;
      if (e.type === 'turn_ended' && e.messageId === messageId) return { messageId, outcome: e.outcome, detail: e.detail };
      if (e.type === 'message_cancelled' && e.messageId === messageId) return { messageId, outcome: 'cancelled' };
    }
    return { messageId, outcome: 'pending' };
  }

  private nextChange(id: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const set = this.waiters.get(id) ?? new Set();
      this.waiters.set(id, set);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        set.delete(done);
        if (set.size === 0 && this.waiters.get(id) === set) this.waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
      set.add(done);
    });
  }

  private wake(id: string): void {
    for (const wake of [...(this.waiters.get(id) ?? [])]) wake();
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
    if (by === 'bot' && allow && !this.options.botCanApprove) throw new BridgeError(403, BOT_CANNOT_APPROVE);
    if (!s.pendingPermissions.some((p) => p.requestId === requestId)) {
      const seen = this.logs.get(id)!.some((e) => e.type === 'permission_requested' && e.requestId === requestId);
      throw new BridgeError(seen ? 409 : 404, seen ? 'permission request already resolved' : 'no such permission request');
    }
    this.append(id, { type: 'permission_resolved', requestId, allow, by });
    this.workers.get(s.worker)?.send({ type: 'permission', sessionId: id, requestId, allow });
  }

  setMode(id: string, mode: PermissionMode, by: Author): void {
    const s = this.getSession(id);
    this.checkPolicy(s.worker, { ...s, mode });
    if (s.mode !== mode) this.append(id, { type: 'mode_changed', mode, by });
  }

  private checkPolicy(worker: string, policy: SessionPolicy): void {
    const link = this.workers.get(worker);
    const problem = link && policyViolation(policy, link);
    if (problem) throw new BridgeError(400, `worker ${worker}: ${problem}`);
  }

  connectWorker(send: (cmd: HubToWorker) => void): { onMessage: (msg: WorkerToHub) => void; onClose: () => void } {
    let link: WorkerLink | undefined;
    return {
      onMessage: (msg) => {
        if (msg.type === 'hello') {
          link = linkFromHello(msg, send);
          this.workers.set(msg.workerId, link);
          this.reconcile(link, new Set(msg.active));
          return;
        }
        if (!link) return;
        const key = `${link.workerId}:${link.epoch}`;
        if (msg.n > (this.lastEventN.get(key) ?? 0)) {
          this.lastEventN.set(key, msg.n);
          this.acceptWorkerEvent(msg.sessionId, msg.messageId, msg.body);
        }
        send({ type: 'ack', n: msg.n });
      },
      onClose: () => {
        if (!link || this.workers.get(link.workerId) !== link) return;
        this.workers.delete(link.workerId);
        for (const s of this.sessions.values()) if (s.worker === link.workerId) this.wake(s.id);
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
      this.wake(s.id);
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
    const problem = policyViolation(s, link);
    if (problem) {
      this.append(id, { type: 'turn_ended', messageId: next.messageId, outcome: 'error', detail: `worker ${s.worker}: ${problem}` });
      return;
    }
    link.send({
      type: 'run',
      sessionId: id,
      messageId: next.messageId,
      cwd: s.cwd,
      mode: s.mode,
      model: s.model,
      allowedTools: s.allowedTools,
      disallowedTools: s.disallowedTools,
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
    this.wake(sessionId);
    if (body.type === 'message_queued' || body.type === 'turn_ended') this.dispatch(sessionId);
  }
}

function linkFromHello(msg: Hello, send: (cmd: HubToWorker) => void): WorkerLink {
  const { workerId, roots, maxMode, models, maxAllowedTools, protocol, epoch } = msg;
  return { workerId, roots, maxMode, models, maxAllowedTools, protocol, epoch, send };
}
