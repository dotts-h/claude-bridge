import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  clipJson,
  hubToWorkerSchema,
  policyViolation,
  type HubToWorker,
  type RunCommand,
  type WorkerEventBody,
  type WorkerToHub,
} from '../shared/domain.js';
import { resolveAllowedCwd, workerCaps, type WorkerConfig } from './config.js';
import type { TurnResult, TurnRunner } from './turn.js';

type OutboxEntry = Extract<WorkerToHub, { type: 'event' }>;
type ActiveTurn = {
  messageId: string;
  abort: AbortController;
  answers: Map<string, (allow: boolean) => void>;
  done: Promise<void>;
};

const MAX_BACKOFF_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 60_000;

export class WorkerClient {
  private readonly epoch = randomUUID();
  private readonly outbox: OutboxEntry[] = [];
  private readonly turns = new Map<string, ActiveTurn>();
  private nextN = 1;
  private ws?: WebSocket;
  private stopped = false;
  private backoffMs = 1000;
  private reconnectTimer?: NodeJS.Timeout;

  constructor(
    private readonly config: WorkerConfig,
    private readonly token: string,
    private readonly runner: TurnRunner,
    private readonly log: (line: string) => void = console.log,
  ) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    for (const t of this.turns.values()) t.abort.abort();
    this.ws?.close();
  }

  private connect(): void {
    const ws = new WebSocket(`${this.config.hubUrl.replace(/\/$/, '')}/worker`, {
      headers: { authorization: `Bearer ${this.token}` },
      handshakeTimeout: 10_000,
    });
    this.ws = ws;
    let heartbeat: NodeJS.Timeout | undefined;
    const beat = () => {
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => ws.terminate(), HEARTBEAT_TIMEOUT_MS).unref();
    };
    ws.on('ping', beat);
    ws.on('open', () => {
      beat();
      this.backoffMs = 1000;
      this.log(`connected to hub as ${this.config.workerId}`);
      const active = new Set([...[...this.turns.values()].map((t) => t.messageId), ...this.outbox.map((e) => e.messageId)]);
      this.send({
        type: 'hello',
        workerId: this.config.workerId,
        epoch: this.epoch,
        active: [...active],
        roots: this.config.allowedRoots,
        ...workerCaps(this.config),
      });
      for (const e of this.outbox) this.send(e);
    });
    ws.on('message', (data) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(data));
      } catch {
        return this.log('ignoring non-JSON hub message');
      }
      const parsed = hubToWorkerSchema.safeParse(raw);
      if (parsed.success) this.handle(parsed.data);
      else this.log(`ignoring malformed hub message: ${parsed.error.message}`);
    });
    ws.on('error', (err) => this.log(`hub connection error: ${err.message}`));
    ws.on('close', () => {
      clearTimeout(heartbeat);
      if (this.ws === ws) this.ws = undefined;
      if (this.stopped) return;
      this.reconnectTimer = setTimeout(() => this.connect(), this.backoffMs);
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    });
  }

  private send(msg: WorkerToHub): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private handle(cmd: HubToWorker): void {
    switch (cmd.type) {
      case 'ack': {
        while (this.outbox.length > 0 && this.outbox[0]!.n <= cmd.n) this.outbox.shift();
        return;
      }
      case 'run':
        this.startTurn(cmd);
        return;
      case 'interrupt': {
        const t = this.turns.get(cmd.sessionId);
        if (t?.messageId === cmd.messageId) t.abort.abort();
        return;
      }
      case 'permission':
        this.turns.get(cmd.sessionId)?.answers.get(cmd.requestId)?.(cmd.allow);
        return;
    }
  }

  private emit(sessionId: string, messageId: string, body: WorkerEventBody): void {
    const entry: OutboxEntry = { type: 'event', n: this.nextN++, sessionId, messageId, body };
    this.outbox.push(entry);
    this.send(entry);
  }

  private startTurn(cmd: RunCommand): void {
    const stale = this.turns.get(cmd.sessionId);
    if (stale?.messageId === cmd.messageId) return;
    stale?.abort.abort();
    const turn: ActiveTurn = { messageId: cmd.messageId, abort: new AbortController(), answers: new Map(), done: Promise.resolve() };
    this.turns.set(cmd.sessionId, turn);
    turn.done = (stale?.done ?? Promise.resolve()).then(() => this.runTurn(cmd, turn));
  }

  private async runTurn(cmd: RunCommand, turn: ActiveTurn): Promise<void> {
    const emit = (body: WorkerEventBody) => this.emit(cmd.sessionId, cmd.messageId, body);
    this.log(`turn ${cmd.messageId} started in ${cmd.cwd} (${cmd.mode}${cmd.model ? `, ${cmd.model}` : ''})`);
    let result: TurnResult;
    try {
      if (turn.abort.signal.aborted) throw new Error('interrupted before start');
      const problem = policyViolation(cmd, workerCaps(this.config));
      if (problem) throw new Error(problem);
      const cwd = resolveAllowedCwd(cmd.cwd, this.config);
      result = await this.runner({
        cmd: {
          ...cmd,
          model: cmd.model ?? this.config.allowedModels?.[0],
          disallowedTools: [...new Set([...cmd.disallowedTools, ...this.config.disallowedTools])],
        },
        cwd,
        deniedRoots: this.config.deniedRoots,
        emit,
        log: this.log,
        signal: turn.abort.signal,
        askPermission: (toolName, input) => {
          if (cmd.mode !== 'dontAsk') return this.askPermission(turn, emit, toolName, input);
          this.log(`denied ${toolName}: not pre-approved and the session is in dontAsk mode`);
          return Promise.resolve(false);
        },
      });
    } catch (err) {
      result = turn.abort.signal.aborted
        ? { outcome: 'interrupted' }
        : { outcome: 'error', detail: err instanceof Error ? err.message : String(err) };
    } finally {
      if (this.turns.get(cmd.sessionId) === turn) this.turns.delete(cmd.sessionId);
    }
    this.log(`turn ${cmd.messageId} ended: ${result.outcome}${result.detail ? ` (${result.detail})` : ''}`);
    emit({ type: 'turn_ended', messageId: cmd.messageId, ...result });
  }

  private askPermission(
    turn: ActiveTurn,
    emit: (body: WorkerEventBody) => void,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<boolean> {
    const requestId = randomUUID();
    return new Promise<boolean>((resolve) => {
      const finish = (allow: boolean) => {
        clearTimeout(timer);
        turn.abort.signal.removeEventListener('abort', onAbort);
        turn.answers.delete(requestId);
        resolve(allow);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => {
        emit({ type: 'permission_resolved', requestId, allow: false, by: 'timeout' });
        finish(false);
      }, this.config.permissionTimeoutSec * 1000);
      turn.answers.set(requestId, finish);
      turn.abort.signal.addEventListener('abort', onAbort, { once: true });
      emit({ type: 'permission_requested', requestId, toolName, input: clipJson(input) });
    });
  }
}
