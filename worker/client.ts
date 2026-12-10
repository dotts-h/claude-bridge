import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  clipJson,
  hubToWorkerSchema,
  modeRank,
  type HubToWorker,
  type RunCommand,
  type WorkerEventBody,
  type WorkerToHub,
} from '../shared/domain.js';
import { resolveAllowedCwd, type WorkerConfig } from './config.js';
import type { TurnResult, TurnRunner } from './turn.js';

type OutboxEntry = Extract<WorkerToHub, { type: 'event' }>;
type ActiveTurn = { messageId: string; abort: AbortController; answers: Map<string, (allow: boolean) => void> };

const MAX_BACKOFF_MS = 30_000;

export class WorkerClient {
  private readonly epoch = randomUUID();
  private readonly outbox: OutboxEntry[] = [];
  private readonly turns = new Map<string, ActiveTurn>();
  private nextN = 1;
  private ws?: WebSocket;
  private stopped = false;
  private backoffMs = 1000;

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
    for (const t of this.turns.values()) t.abort.abort();
    this.ws?.close();
  }

  get idle(): boolean {
    return this.turns.size === 0 && this.outbox.length === 0;
  }

  private connect(): void {
    const ws = new WebSocket(`${this.config.hubUrl.replace(/\/$/, '')}/worker`, {
      headers: { authorization: `Bearer ${this.token}` },
    });
    this.ws = ws;
    ws.on('open', () => {
      this.backoffMs = 1000;
      this.log(`connected to hub as ${this.config.workerId}`);
      const active = new Set([...[...this.turns.values()].map((t) => t.messageId), ...this.outbox.map((e) => e.messageId)]);
      this.send({
        type: 'hello',
        workerId: this.config.workerId,
        epoch: this.epoch,
        active: [...active],
        roots: this.config.allowedRoots,
        maxMode: this.config.maxMode,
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
      if (this.ws === ws) this.ws = undefined;
      if (this.stopped) return;
      setTimeout(() => this.connect(), this.backoffMs).unref();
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
        if (!this.turns.has(cmd.sessionId)) void this.runTurn(cmd);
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

  private async runTurn(cmd: RunCommand): Promise<void> {
    const turn: ActiveTurn = { messageId: cmd.messageId, abort: new AbortController(), answers: new Map() };
    this.turns.set(cmd.sessionId, turn);
    const emit = (body: WorkerEventBody) => this.emit(cmd.sessionId, cmd.messageId, body);
    this.log(`turn ${cmd.messageId} started in ${cmd.cwd} (${cmd.mode})`);
    let result: TurnResult;
    try {
      if (modeRank(cmd.mode) > modeRank(this.config.maxMode)) {
        throw new Error(`permission mode ${cmd.mode} is above this worker's maxMode ${this.config.maxMode}`);
      }
      const cwd = resolveAllowedCwd(cmd.cwd, this.config);
      result = await this.runner({
        cmd,
        cwd,
        emit,
        signal: turn.abort.signal,
        askPermission: (toolName, input) => this.askPermission(turn, emit, toolName, input),
      });
    } catch (err) {
      result = turn.abort.signal.aborted
        ? { outcome: 'interrupted' }
        : { outcome: 'error', detail: err instanceof Error ? err.message : String(err) };
    } finally {
      this.turns.delete(cmd.sessionId);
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
