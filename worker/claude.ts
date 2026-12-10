import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { clip, clipJson, type WorkerEventBody } from '../shared/domain.js';
import { childEnv } from './config.js';
import type { TurnRunner } from './turn.js';

const INTERRUPT_GRACE_MS = 10_000;

export const claudeRunner: TurnRunner = async ({ cmd, cwd, emit, askPermission, signal }) => {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  let closeInput!: () => void;
  const inputClosed = new Promise<void>((resolve) => (closeInput = resolve));
  async function* input(): AsyncGenerator<SDKUserMessage> {
    yield { type: 'user', message: { role: 'user', content: cmd.text }, parent_tool_use_id: null };
    await inputClosed;
  }

  const hardStop = new AbortController();
  const q = query({
    prompt: input(),
    options: {
      cwd,
      permissionMode: cmd.mode,
      allowDangerouslySkipPermissions: cmd.mode === 'bypassPermissions',
      resume: cmd.resume,
      abortController: hardStop,
      env: childEnv(process.env),
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      pathToClaudeCodeExecutable: process.env.CLAUDE_PATH || undefined,
      canUseTool: async (toolName, toolInput) =>
        (await askPermission(toolName, toolInput))
          ? { behavior: 'allow', updatedInput: toolInput }
          : { behavior: 'deny', message: 'Denied in Claude Bridge.' },
    },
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

function toEvents(m: SDKMessage): WorkerEventBody[] {
  if (m.type === 'system' && m.subtype === 'init') return [{ type: 'claude_session', claudeSessionId: m.session_id }];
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
