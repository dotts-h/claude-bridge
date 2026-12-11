import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { MODES, PROTOCOL_VERSION, TOOL_RULE, type PermissionMode, type WorkerCaps } from '../shared/domain.js';

export type WorkerConfig = {
  hubUrl: string;
  workerId: string;
  allowedRoots: string[];
  deniedRoots: string[];
  maxMode: PermissionMode;
  permissionTimeoutSec: number;
  allowedModels?: string[];
  maxAllowedTools: string[];
  disallowedTools: string[];
};

export function workerCaps(c: WorkerConfig): WorkerCaps {
  return { maxMode: c.maxMode, models: c.allowedModels, maxAllowedTools: c.maxAllowedTools, protocol: PROTOCOL_VERSION };
}

const configSchema = z.object({
  hubUrl: z.string().regex(/^wss?:\/\//, 'hubUrl must start with ws:// or wss://'),
  workerId: z.string().regex(/^[\w-]{1,40}$/),
  allowedRoots: z.array(z.string()).min(1),
  deniedRoots: z.array(z.string()).default([]),
  maxMode: z.enum(MODES).default('acceptEdits'),
  permissionTimeoutSec: z.number().int().positive().default(600),
  allowedModels: z.array(z.string().min(1)).optional(),
  maxAllowedTools: z.array(z.union([z.literal('*'), z.string().regex(TOOL_RULE)])).default([]),
  disallowedTools: z.array(z.string().regex(TOOL_RULE)).default([]),
});

export function loadConfig(file: string): WorkerConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read ${file}: ${(err as Error).message}`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`invalid ${file}: ${parsed.error.message}`);
  const c = parsed.data;
  const allowedRoots = c.allowedRoots.flatMap((r) => {
    const real = realOrUndefined(r);
    if (!real) console.warn(`allowed root does not exist, skipping: ${r}`);
    return real ? [real] : [];
  });
  if (allowedRoots.length === 0) throw new Error('no allowed root exists');
  return { ...c, allowedRoots, deniedRoots: c.deniedRoots.map((r) => realOrUndefined(r) ?? path.resolve(r)) };
}

function realOrUndefined(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveAllowedCwd(cwd: string, config: Pick<WorkerConfig, 'allowedRoots' | 'deniedRoots'>): string {
  const real = realOrUndefined(cwd);
  if (!real) throw new Error(`folder does not exist: ${cwd}`);
  if (!config.allowedRoots.some((r) => isInside(r, real))) throw new Error(`folder is outside the allowed roots: ${cwd}`);
  if (config.deniedRoots.some((d) => isInside(d, real) || isInside(real, d))) {
    throw new Error(`folder is on, or contains a folder on, the deny list: ${cwd}`);
  }
  return real;
}

export function assertNoApiKey(env: NodeJS.ProcessEnv): void {
  if (Object.keys(env).some((k) => k.toUpperCase() === 'ANTHROPIC_API_KEY')) {
    throw new Error('ANTHROPIC_API_KEY is set. Claude Bridge runs only on the logged-in Claude subscription. Unset it and start again.');
  }
}

const SECRET_ENV = /^(ANTHROPIC_API_KEY|WORKER_TOKEN|HUB_.*)$/i;

export function childEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !SECRET_ENV.test(e[0])),
  );
}
