import type { HookCallback, Options, SDKMessage, SDKUserMessage, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { clip, clipJson, type WorkerEventBody } from '../shared/domain.js';
import { childEnv } from './config.js';
import { toolCallViolation } from './guard.js';
import type { ChildRegistry } from './procs.js';
import type { TurnContext, TurnRunner } from './turn.js';

const INTERRUPT_GRACE_MS = 10_000;
const LOGGED_INPUT_CHARS = 300;

export function preToolUseHook(deniedRoots: string[], sessionCwd: string, log: (line: string) => void): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    try {
      log(`tool ${input.tool_name} ${clip(JSON.stringify(input.tool_input) ?? '', LOGGED_INPUT_CHARS)}`);
      const reason = toolCallViolation({ toolName: input.tool_name, input: input.tool_input, cwd: input.cwd || sessionCwd, deniedRoots });
      if (!reason) return {};
      log(`denied ${input.tool_name}: ${reason}`);
      return deny(reason);
    } catch (err) {
      return deny(`Claude Bridge could not check this tool call (${(err as Error).message}), so it is denied.`);
    }
  };
}

function deny(reason: string) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } };
}

export function sdkOptions(
  ctx: Pick<TurnContext, 'cmd' | 'cwd' | 'askPermission' | 'deniedRoots' | 'log'>,
  extra: { abortController?: AbortController; spawn?: Options['spawnClaudeCodeProcess'] } = {},
): Options {
  const { cmd, cwd } = ctx;
  return {
    cwd,
    permissionMode: cmd.mode,
    allowDangerouslySkipPermissions: cmd.mode === 'bypassPermissions',
    model: cmd.model,
    allowedTools: cmd.allowedTools,
    disallowedTools: cmd.disallowedTools,
    resume: cmd.resume,
    abortController: extra.abortController,
    env: childEnv(process.env),
    settingSources: ['user', 'project', 'local'],
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    pathToClaudeCodeExecutable: process.env.CLAUDE_PATH || undefined,
    spawnClaudeCodeProcess: extra.spawn,
    hooks: { PreToolUse: [{ hooks: [preToolUseHook(ctx.deniedRoots, cwd, ctx.log)] }] },
    canUseTool: async (toolName, toolInput) =>
      (await ctx.askPermission(toolName, toolInput))
        ? { behavior: 'allow', updatedInput: toolInput }
        : { behavior: 'deny', message: 'Denied in Claude Bridge.' },
  };
}

export function createClaudeRunner(registry: ChildRegistry): TurnRunner {
  return async (ctx) => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const { cmd, emit, signal } = ctx;
    let closeInput!: () => void;
    const inputClosed = new Promise<void>((resolve) => (closeInput = resolve));
    async function* input(): AsyncGenerator<SDKUserMessage> {
      yield { type: 'user', message: { role: 'user', content: cmd.text }, parent_tool_use_id: null };
      await inputClosed;
    }

    const hardStop = new AbortController();
    const q = query({
      prompt: input(),
      options: sdkOptions(ctx, { abortController: hardStop, spawn: (o) => registry.spawn(o) as SpawnedProcess }),
    });

    const onAbort = () => {
      q.interrupt().catch(() => hardStop.abort());
      setTimeout(() => hardStop.abort(), INTERRUPT_GRACE_MS).unref();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      for await (const m of q) {
        if (m.type === 'result') {
          if (signal.aborted) return { outcome: 'interrupted' };
          if (m.subtype === 'success') return m.is_error ? { outcome: 'error', detail: clip(m.result, 2000) } : { outcome: 'success' };
          return { outcome: 'error', detail: m.errors.join('; ') || m.subtype };
        }
        for (const body of toEvents(m)) emit(body);
      }
      return signal.aborted ? { outcome: 'interrupted' } : { outcome: 'error', detail: 'Claude exited without a result' };
    } finally {
      closeInput();
      signal.removeEventListener('abort', onAbort);
    }
  };
}

export function toEvents(m: SDKMessage): WorkerEventBody[] {
  if (m.type === 'system' && m.subtype === 'init') {
    return [{ type: 'claude_session', claudeSessionId: m.session_id, model: m.model, permissionMode: m.permissionMode }];
  }
  if (m.type === 'assistant' && m.parent_tool_use_id === null) {
    return m.message.content.flatMap((b): WorkerEventBody[] => {
      if (b.type === 'text' && b.text.trim()) return [{ type: 'assistant_text', text: clip(b.text) }];
      if (b.type === 'tool_use') return [{ type: 'tool_use', toolUseId: b.id, name: b.name, input: clipJson(b.input) }];
      return [];
    });
  }
  if (m.type === 'user' && m.parent_tool_use_id === null && Array.isArray(m.message.content)) {
    return m.message.content.flatMap((b): WorkerEventBody[] =>
      b.type === 'tool_result'
        ? [{ type: 'tool_result', toolUseId: b.tool_use_id, content: clip(resultText(b.content)), isError: b.is_error === true }]
        : [],
    );
  }
  return [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c: { type?: string; text?: string }) => (c.type === 'text' ? (c.text ?? '') : `[${c.type ?? 'block'}]`))
    .join('\n');
}
