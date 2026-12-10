import { z } from 'zod';

export const AUTHORS = ['human', 'bot'] as const;
export type Author = (typeof AUTHORS)[number];

export const MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'] as const;
export type PermissionMode = (typeof MODES)[number];

const MODE_RANK: Record<PermissionMode, number> = { plan: 0, default: 1, acceptEdits: 2, bypassPermissions: 3 };

export function modeRank(mode: PermissionMode): number {
  return MODE_RANK[mode];
}

export type TurnOutcome = 'success' | 'error' | 'interrupted';

export type WorkerEventBody =
  | { type: 'claude_session'; claudeSessionId: string }
  | { type: 'assistant_text'; text: string }
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; content: string; isError: boolean }
  | { type: 'permission_requested'; requestId: string; toolName: string; input: unknown }
  | { type: 'permission_resolved'; requestId: string; allow: false; by: 'timeout' }
  | { type: 'turn_ended'; messageId: string; outcome: TurnOutcome; detail?: string };

export type EventBody =
  | WorkerEventBody
  | { type: 'session_created'; cwd: string; mode: PermissionMode; worker: string; resume?: string }
  | { type: 'message_queued'; messageId: string; author: Author; text: string }
  | { type: 'message_started'; messageId: string }
  | { type: 'message_cancelled'; messageId: string }
  | { type: 'permission_resolved'; requestId: string; allow: boolean; by: Author }
  | { type: 'mode_changed'; mode: PermissionMode; by: Author }
  | { type: 'interrupt_requested'; by: Author };

export type BridgeEvent = EventBody & { seq: number; at: string; sessionId: string };

export type QueuedMessage = { messageId: string; author: Author; text: string };
export type PendingPermission = { requestId: string; toolName: string; input: unknown };

export type Turn = { kind: 'idle' } | { kind: 'running'; messageId: string };

export type SessionState = {
  id: string;
  createdAt: string;
  cwd: string;
  mode: PermissionMode;
  worker: string;
  claudeSessionId?: string;
  title?: string;
  turn: Turn;
  queue: QueuedMessage[];
  pendingPermissions: PendingPermission[];
  messageIds: Set<string>;
  lastSeq: number;
};

export function reduce(state: SessionState | undefined, event: BridgeEvent): SessionState {
  if (event.type === 'session_created') {
    return {
      id: event.sessionId,
      createdAt: event.at,
      cwd: event.cwd,
      mode: event.mode,
      worker: event.worker,
      claudeSessionId: event.resume,
      turn: { kind: 'idle' },
      queue: [],
      pendingPermissions: [],
      messageIds: new Set(),
      lastSeq: event.seq,
    };
  }
  if (!state) throw new Error(`event ${event.type} before session_created in ${event.sessionId}`);
  const s: SessionState = { ...state, lastSeq: event.seq };
  switch (event.type) {
    case 'message_queued':
      s.queue = [...s.queue, { messageId: event.messageId, author: event.author, text: event.text }];
      s.messageIds = new Set(s.messageIds).add(event.messageId);
      s.title ??= event.text.slice(0, 80);
      break;
    case 'message_started':
      s.queue = s.queue.filter((m) => m.messageId !== event.messageId);
      s.turn = { kind: 'running', messageId: event.messageId };
      break;
    case 'message_cancelled':
      s.queue = s.queue.filter((m) => m.messageId !== event.messageId);
      break;
    case 'claude_session':
      s.claudeSessionId = event.claudeSessionId;
      break;
    case 'permission_requested':
      s.pendingPermissions = [
        ...s.pendingPermissions,
        { requestId: event.requestId, toolName: event.toolName, input: event.input },
      ];
      break;
    case 'permission_resolved':
      s.pendingPermissions = s.pendingPermissions.filter((p) => p.requestId !== event.requestId);
      break;
    case 'turn_ended':
      if (s.turn.kind === 'running' && s.turn.messageId === event.messageId) {
        s.turn = { kind: 'idle' };
        s.pendingPermissions = [];
      }
      break;
    case 'mode_changed':
      s.mode = event.mode;
      break;
    case 'assistant_text':
    case 'tool_use':
    case 'tool_result':
    case 'interrupt_requested':
      break;
  }
  return s;
}

export function nextDispatch(state: SessionState, workerOnline: boolean): QueuedMessage | undefined {
  if (!workerOnline || state.turn.kind !== 'idle') return undefined;
  return state.queue[0];
}

export const MAX_FIELD_CHARS = 16_000;

export function clip(text: string, max = MAX_FIELD_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… [${text.length - max} more characters clipped]`;
}

export function clipJson(value: unknown): unknown {
  const json = JSON.stringify(value) ?? 'null';
  return json.length <= MAX_FIELD_CHARS ? value : { clipped: clip(json) };
}

export type RunCommand = {
  type: 'run';
  sessionId: string;
  messageId: string;
  cwd: string;
  mode: PermissionMode;
  resume?: string;
  text: string;
};

export type HubToWorker =
  | RunCommand
  | { type: 'interrupt'; sessionId: string; messageId: string }
  | { type: 'permission'; sessionId: string; requestId: string; allow: boolean }
  | { type: 'ack'; n: number };

export type WorkerToHub =
  | { type: 'hello'; workerId: string; epoch: string; active: string[]; roots: string[]; maxMode: PermissionMode }
  | { type: 'event'; n: number; sessionId: string; messageId: string; body: WorkerEventBody };

const modeSchema = z.enum(MODES);
const outcomeSchema = z.enum(['success', 'error', 'interrupted']);

const workerEventBodySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('claude_session'), claudeSessionId: z.string() }),
  z.object({ type: z.literal('assistant_text'), text: z.string() }),
  z.object({ type: z.literal('tool_use'), toolUseId: z.string(), name: z.string(), input: z.unknown() }),
  z.object({ type: z.literal('tool_result'), toolUseId: z.string(), content: z.string(), isError: z.boolean() }),
  z.object({ type: z.literal('permission_requested'), requestId: z.string(), toolName: z.string(), input: z.unknown() }),
  z.object({ type: z.literal('permission_resolved'), requestId: z.string(), allow: z.literal(false), by: z.literal('timeout') }),
  z.object({
    type: z.literal('turn_ended'),
    messageId: z.string(),
    outcome: outcomeSchema,
    detail: z.string().optional(),
  }),
]);

export const workerToHubSchema: z.ZodType<WorkerToHub> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    workerId: z.string().min(1),
    epoch: z.string().min(1),
    active: z.array(z.string()),
    roots: z.array(z.string()),
    maxMode: modeSchema,
  }),
  z.object({
    type: z.literal('event'),
    n: z.number().int(),
    sessionId: z.string(),
    messageId: z.string(),
    body: workerEventBodySchema,
  }),
]) as z.ZodType<WorkerToHub>;

export const hubToWorkerSchema: z.ZodType<HubToWorker> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('run'),
    sessionId: z.string(),
    messageId: z.string(),
    cwd: z.string(),
    mode: modeSchema,
    resume: z.string().optional(),
    text: z.string(),
  }),
  z.object({ type: z.literal('interrupt'), sessionId: z.string(), messageId: z.string() }),
  z.object({ type: z.literal('permission'), sessionId: z.string(), requestId: z.string(), allow: z.boolean() }),
  z.object({ type: z.literal('ack'), n: z.number().int() }),
]);

export const modeInput = modeSchema;
