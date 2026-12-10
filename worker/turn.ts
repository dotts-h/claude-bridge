import type { RunCommand, TurnOutcome, WorkerEventBody } from '../shared/domain.js';

export type TurnContext = {
  cmd: RunCommand;
  cwd: string;
  emit: (body: WorkerEventBody) => void;
  askPermission: (toolName: string, input: Record<string, unknown>) => Promise<boolean>;
  signal: AbortSignal;
};

export type TurnResult = { outcome: TurnOutcome; detail?: string };

export type TurnRunner = (ctx: TurnContext) => Promise<TurnResult>;
