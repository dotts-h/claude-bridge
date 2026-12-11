import { z } from 'zod';

export const AUTHORS = ['human', 'bot'] as const;
export type Author = (typeof AUTHORS)[number];

export const MODES = ['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'] as const;
export type PermissionMode = (typeof MODES)[number];

const MODE_RANK: Record<PermissionMode, number> = { plan: 0, dontAsk: 1, default: 1, acceptEdits: 2, bypassPermissions: 3 };

export function modeRank(mode: PermissionMode): number {
  return MODE_RANK[mode];
}

export const PROTOCOL_VERSION = 2;

export type SessionPolicy = {
  mode: PermissionMode;
  model?: string;
  allowedTools: string[];
  disallowedTools: string[];
};

export type WorkerCaps = {
  maxMode: PermissionMode;
  models?: string[];
  maxAllowedTools: string[];
  protocol: number;
};

export const TOOL_RULE = /^[\w.-]+(\(.+\))?$/;

function toolName(rule: string): string {
  const i = rule.indexOf('(');
  return i === -1 ? rule : rule.slice(0, i);
}

export function ruleCovered(rule: string, cap: readonly string[]): boolean {
  const name = toolName(rule);
  return cap.some((c) => c === '*' || c === rule || c === name || (c.startsWith('mcp__') && name.startsWith(`${c}__`)));
}

function needsProtocol2(p: SessionPolicy): boolean {
  return p.mode === 'dontAsk' || p.model !== undefined || p.allowedTools.length > 0 || p.disallowedTools.length > 0;
}

export function policyViolation(p: SessionPolicy, caps: WorkerCaps): string | undefined {
  if (modeRank(p.mode) > modeRank(caps.maxMode)) return `this worker allows modes up to ${caps.maxMode}`;
  if (needsProtocol2(p) && caps.protocol < PROTOCOL_VERSION) {
    return 'this worker is too old for dontAsk, model or tool lists; update and restart it';
  }
  if (p.model !== undefined && caps.models && !caps.models.includes(p.model)) {
    return `this worker allows the models ${caps.models.join(', ') || '(none)'}, not ${p.model}`;
  }
  const uncovered = p.allowedTools.filter((r) => !ruleCovered(r, caps.maxAllowedTools));
  if (uncovered.length > 0) {
    return `this worker does not let a session pre-approve ${uncovered.join(', ')} (its maxAllowedTools is ${caps.maxAllowedTools.join(', ') || 'empty'})`;
  }
  return undefined;
}

export type TurnOutcome = 'success' | 'error' | 'interrupted';

export type WorkerEventBody =
  | { type: 'claude_session'; claudeSessionId: string; model?: string; permissionMode?: string }
  | { type: 'assistant_text'; text: string }
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; content: string; isError: boolean }
  | { type: 'permission_requested'; requestId: string; toolName: string; input: unknown }
  | { type: 'permission_resolved'; requestId: string; allow: false; by: 'timeout' }
  | { type: 'turn_ended'; messageId: string; outcome: TurnOutcome; detail?: string };

export type EventBody =
  | WorkerEventBody
  | ({ type: 'session_created'; cwd: string; worker: string; resume?: string } & Partial<SessionPolicy> & { mode: PermissionMode })
  | { type: 'message_queued'; messageId: string; author: Author; text: string }
  | { type: 'message_started'; messageId: string }
  | { type: 'message_cancelled'; messageId: string }
  | { type: 'permission_resolved'; requestId: string; allow: boolean; by: Author }
  | { type: 'mode_changed'; mode: PermissionMode; by: Author }
  | { type: 'interrupt_requested'; by: Author };

export type BridgeEvent = EventBody & { seq: number; at: string; sessionId: string };

export type QueuedMessage = { messageId: string; author: Author; text: string };
export type PendingPermission = { requestId: string; toolName: string; input: unknown };

export type Turn = { kind: 'idle' } | { kind: 'running'; messageId: string; startedAt: string; toolCalls: number };

export type LastTurn = { messageId: string; outcome: TurnOutcome; detail?: string; endedAt: string };

export type SessionState = SessionPolicy & {
  id: string;
  createdAt: string;
  cwd: string;
  worker: string;
  claudeSessionId?: string;
  reportedModel?: string;
  title?: string;
  turn: Turn;
  queue: QueuedMessage[];
  pendingPermissions: PendingPermission[];
  messageIds: Set<string>;
  lastTurn?: LastTurn;
  lastText?: string;
  lastSeq: number;
};

export type SessionStatus = 'idle' | 'queued' | 'running' | 'waiting_permission';

export function sessionStatus(s: SessionState): SessionStatus {
  if (s.turn.kind === 'running') return s.pendingPermissions.length > 0 ? 'waiting_permission' : 'running';
  return s.queue.length > 0 ? 'queued' : 'idle';
}

export const WAIT_UNTIL = ['idle', 'attention'] as const;
export type WaitUntil = (typeof WAIT_UNTIL)[number];

export function waitReached(s: SessionState, until: WaitUntil, workerOnline: boolean, messageId?: string): boolean {
  const status = sessionStatus(s);
  if (until === 'attention' && (status === 'waiting_permission' || (!workerOnline && status !== 'idle'))) return true;
  if (messageId === undefined) return status === 'idle';
  const pending = s.queue.some((m) => m.messageId === messageId) || (s.turn.kind === 'running' && s.turn.messageId === messageId);
  return s.messageIds.has(messageId) && !pending;
}

const LAST_TEXT_CHARS = 500;

export function reduce(state: SessionState | undefined, event: BridgeEvent): SessionState {
  if (event.type === 'session_created') {
    return {
      id: event.sessionId,
      createdAt: event.at,
      cwd: event.cwd,
      mode: event.mode,
      model: event.model,
      allowedTools: event.allowedTools ?? [],
      disallowedTools: event.disallowedTools ?? [],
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
      s.turn = { kind: 'running', messageId: event.messageId, startedAt: event.at, toolCalls: 0 };
      s.lastText = undefined;
      break;
    case 'message_cancelled':
      s.queue = s.queue.filter((m) => m.messageId !== event.messageId);
      break;
    case 'claude_session':
      s.claudeSessionId = event.claudeSessionId;
      s.reportedModel = event.model ?? s.reportedModel;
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
        s.lastTurn = { messageId: event.messageId, outcome: event.outcome, detail: event.detail, endedAt: event.at };
      }
      break;
    case 'mode_changed':
      s.mode = event.mode;
      break;
    case 'assistant_text':
      s.lastText = clip(event.text, LAST_TEXT_CHARS);
      break;
    case 'tool_use':
      if (s.turn.kind === 'running') s.turn = { ...s.turn, toolCalls: s.turn.toolCalls + 1 };
      break;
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

export type RunCommand = SessionPolicy & {
  type: 'run';
  sessionId: string;
  messageId: string;
  cwd: string;
  resume?: string;
  text: string;
};

export type HubToWorker =
  | RunCommand
  | { type: 'interrupt'; sessionId: string; messageId: string }
  | { type: 'permission'; sessionId: string; requestId: string; allow: boolean }
  | { type: 'ack'; n: number };

export type Hello = { type: 'hello'; workerId: string; epoch: string; active: string[]; roots: string[] } & WorkerCaps;

export type WorkerToHub = Hello | { type: 'event'; n: number; sessionId: string; messageId: string; body: WorkerEventBody };

const modeSchema = z.enum(MODES);
const outcomeSchema = z.enum(['success', 'error', 'interrupted']);

const workerEventBodySchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('claude_session'),
    claudeSessionId: z.string(),
    model: z.string().optional(),
    permissionMode: z.string().optional(),
  }),
  z.object({ type: z.literal('assistant_text'), text: z.string() }),
  z.object({ type: z.literal('tool_use'), toolUseId: z.string(), name: z.string(), input: z.unknown() }),
  z.object({ type: z.literal('tool_result'), toolUseId: z.string(), content: z.string(), isError: z.boolean() }),
  z.object({ type: z.literal('permission_requested'), requestId: z.string(), toolName: z.string(), input: z.unknown() }),
  z.object({
    type: z.literal('permission_resolved'),
    requestId: z.string(),
    allow: z.literal(false),
    by: z.literal('timeout'),
  }),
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
    models: z.array(z.string()).optional(),
    maxAllowedTools: z.array(z.string()).default([]),
    protocol: z.number().int().default(1),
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
    model: z.string().optional(),
    allowedTools: z.array(z.string()).default([]),
    disallowedTools: z.array(z.string()).default([]),
    resume: z.string().optional(),
    text: z.string(),
  }),
  z.object({ type: z.literal('interrupt'), sessionId: z.string(), messageId: z.string() }),
  z.object({ type: z.literal('permission'), sessionId: z.string(), requestId: z.string(), allow: z.boolean() }),
  z.object({ type: z.literal('ack'), n: z.number().int() }),
]) as z.ZodType<HubToWorker>;

export const toolRulesInput = z
  .array(z.string().regex(TOOL_RULE, 'not a tool rule such as Read, Bash(npm test:*) or mcp__server'))
  .max(200)
  .default([]);
export const modelInput = z.string().regex(/^[\w.:[\]-]{1,100}$/, 'not a model name');
