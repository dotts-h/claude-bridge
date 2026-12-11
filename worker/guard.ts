import fs from 'node:fs';
import path from 'node:path';

type Rule = { fields: string[]; reach: 'target' | 'tree'; writes?: boolean };

const FILE_TOOLS: Record<string, Rule> = {
  Read: { fields: ['file_path'], reach: 'target' },
  Write: { fields: ['file_path'], reach: 'target', writes: true },
  Edit: { fields: ['file_path'], reach: 'target', writes: true },
  MultiEdit: { fields: ['file_path'], reach: 'target', writes: true },
  NotebookEdit: { fields: ['notebook_path'], reach: 'target', writes: true },
  NotebookRead: { fields: ['notebook_path'], reach: 'target' },
  Glob: { fields: ['path', 'pattern'], reach: 'tree' },
  Grep: { fields: ['path'], reach: 'tree' },
  LS: { fields: ['path'], reach: 'tree' },
};

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

const SETTINGS_FILE = /(^|[\\/])\.claude[\\/]settings(\.local)?\.json$/i;
const SETTINGS_MENTION = /\.claude[\\/]+settings/i;

const WINDOWS_PATH = /[A-Za-z]:[\\/][^\s"'`;|&<>]*/g;
const ROOTED_PATH = /(?<![\w.~:$%-])[\\/]{1,2}[^\s"'`;|&<>]+/g;
const QUOTED = /"([^"]+)"|'([^']+)'/g;
const ABSOLUTE = /^([A-Za-z]:)?[\\/]/;

export type GuardInput = { toolName: string; input: unknown; cwd: string; deniedRoots: string[]; platform?: NodeJS.Platform };

export function toolCallViolation({ toolName, input, cwd, deniedRoots, platform = process.platform }: GuardInput): string | undefined {
  const fields = (input ?? {}) as Record<string, unknown>;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const resolve = (raw: string) => realDeepest(p.resolve(cwd, nativePath(raw, platform)), p);
  const hit = (raw: string, reach: Rule['reach']) => {
    const target = resolve(raw);
    return deniedRoots.find((d) => isInside(p, d, target) || (reach === 'tree' && isInside(p, target, d)));
  };

  const rule = FILE_TOOLS[toolName];
  if (rule) {
    for (const f of rule.fields) {
      const raw = f === 'path' && rule.reach === 'tree' && !fields.path ? cwd : fields[f];
      if (typeof raw !== 'string' || raw === '') continue;
      const value = f === 'pattern' ? globBase(raw) : raw;
      if (value === '') continue;
      const denied = hit(value, rule.reach);
      if (denied) return `${toolName} on ${raw} is inside the worker's deny list (${denied})`;
      if (rule.writes && SETTINGS_FILE.test(resolve(value))) {
        return `${toolName} may not change Claude settings files (${raw}) through the bridge`;
      }
    }
    return undefined;
  }

  if (SHELL_TOOLS.has(toolName)) {
    const denied = hit(cwd, 'tree');
    if (denied) return `${toolName} may not run in ${cwd}: it is on, or contains, the worker's deny list (${denied})`;
    const command = typeof fields.command === 'string' ? fields.command : '';
    if (SETTINGS_MENTION.test(command)) return `${toolName} may not touch Claude settings files through the bridge`;
    for (const raw of commandPaths(command)) {
      const d = hit(raw, 'target');
      if (d) return `${toolName} command refers to ${raw}, inside the worker's deny list (${d})`;
    }
    return undefined;
  }

  for (const [key, raw] of Object.entries(fields)) {
    if (typeof raw !== 'string' || !ABSOLUTE.test(raw)) continue;
    const d = hit(raw, 'target');
    if (d) return `${toolName} argument ${key} (${raw}) is inside the worker's deny list (${d})`;
  }
  return undefined;
}

export function commandPaths(command: string): string[] {
  const found = new Set<string>();
  for (const m of command.matchAll(QUOTED)) {
    const q = (m[1] ?? m[2])!;
    if (ABSOLUTE.test(q)) found.add(q);
  }
  for (const m of command.matchAll(WINDOWS_PATH)) found.add(m[0]);
  for (const m of command.matchAll(ROOTED_PATH)) found.add(m[0]);
  return [...found];
}

export function nativePath(raw: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return raw;
  const unc = raw.match(/^[\\/]{2}[?.][\\/](UNC[\\/])?(.*)$/i);
  if (unc) return unc[1] ? `\\\\${unc[2]}` : unc[2]!;
  const admin = raw.match(/^[\\/]{2}(?:localhost|127\.0\.0\.1)[\\/]([A-Za-z])\$(.*)$/i);
  if (admin) return `${admin[1]}:${admin[2] || '\\'}`;
  const drive = raw.match(/^\/(?:mnt\/|cygdrive\/)?([A-Za-z])(\/.*)?$/);
  if (drive) return `${drive[1]}:${drive[2] ?? '\\'}`;
  return raw;
}

function globBase(pattern: string): string {
  const i = pattern.search(/[*?[{]/);
  return i === -1 ? pattern : pattern.slice(0, i);
}

function isInside(p: typeof path.win32, root: string, target: string): boolean {
  const rel = p.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

function realDeepest(target: string, p: typeof path.win32): string {
  const rest: string[] = [];
  let dir = target;
  for (;;) {
    try {
      return p.join(fs.realpathSync.native(dir), ...rest.reverse());
    } catch {
      const parent = p.dirname(dir);
      if (parent === dir) return target;
      rest.push(p.basename(dir));
      dir = parent;
    }
  }
}
