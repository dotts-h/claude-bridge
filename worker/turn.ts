import type { RunCommand, TurnOutcome, WorkerEventBody } from '../shared/domain.js';

export type TurnContext = {
  cmd: RunCommand;
  cwd: string;
  deniedRoots: string[];
  emit: (body: WorkerEventBody) => void;
  askPermission: (toolName: string, input: Record<string, unknown>) => Promise<boolean>;
  log: (line: string) => void;
  signal: AbortSignal;
};

export type TurnResult = { outcome: TurnOutcome; detail?: string };

export type TurnRunner = (ctx: TurnContext) => Promise<TurnResult>;
