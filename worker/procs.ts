import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

export type ProcInfo = { pid: number; ppid: number; start: string; name: string };
type ProcRecord = Omit<ProcInfo, 'ppid'>;
type RegistryFile = { owner: ProcRecord; procs: ProcRecord[] };

export type SpawnRequest = {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
};

const WINDOWS_LIST = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  "Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() }), $_.Name }",
];
const POSIX_LIST = ['-A', '-o', 'pid=,ppid=,lstart=,comm='];
const SNAPSHOT_MS = 15_000;
const FILE_PREFIX = 'claude-procs-';

export function parseProcessList(text: string, platform: NodeJS.Platform = process.platform): ProcInfo[] {
  return text.split(/\r?\n/).flatMap((line): ProcInfo[] => {
    if (!line.trim()) return [];
    if (platform === 'win32') {
      const [pid, ppid, start, ...name] = line.split('|');
      return [{ pid: Number(pid), ppid: Number(ppid), start: start ?? '', name: name.join('|') }];
    }
    const t = line.trim().split(/\s+/);
    if (t.length < 8) return [];
    return [{ pid: Number(t[0]), ppid: Number(t[1]), start: t.slice(2, 7).join(' '), name: path.basename(t.slice(7).join(' ')) }];
  });
}

function listCommand(): [string, string[]] {
  return process.platform === 'win32' ? ['powershell.exe', WINDOWS_LIST] : ['ps', POSIX_LIST];
}

export function listProcesses(): ProcInfo[] {
  const [cmd, args] = listCommand();
  return parseProcessList(execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }));
}

async function listProcessesAsync(): Promise<ProcInfo[]> {
  const [cmd, args] = listCommand();
  const { stdout } = await promisify(execFile)(cmd, args, { encoding: 'utf8', windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
  return parseProcessList(stdout);
}

const imageName = (name: string) => name.toLowerCase().replace(/\.exe$/, '');

function sameProcess(rec: ProcRecord, live: ProcInfo | undefined): boolean {
  if (!live || imageName(live.name) !== imageName(rec.name)) return false;
  return rec.start === '' || rec.start === live.start;
}

function startedAfter(child: ProcInfo, parent: ProcInfo | undefined): boolean {
  if (process.platform !== 'win32' || !parent || !/^\d+$/.test(child.start) || !/^\d+$/.test(parent.start)) return true;
  return BigInt(child.start) >= BigInt(parent.start);
}

function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      continue;
    }
  }
}

function killRecorded(procs: ProcRecord[], live: ProcInfo[]): number {
  const byPid = new Map(live.map((p) => [p.pid, p]));
  const doomed = procs.filter((r) => sameProcess(r, byPid.get(r.pid)));
  for (const r of doomed) killTree(r.pid);
  return doomed.length;
}

function readRegistry(file: string): RegistryFile | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as RegistryFile;
  } catch {
    return undefined;
  }
}

export function cleanStale(dir: string, log: (line: string) => void): number {
  if (!fs.existsSync(dir)) return 0;
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(FILE_PREFIX) && f.endsWith('.json'));
  if (files.length === 0) return 0;
  const live = listProcesses();
  const byPid = new Map(live.map((p) => [p.pid, p]));
  let killed = 0;
  for (const f of files) {
    const file = path.join(dir, f);
    const reg = readRegistry(file);
    if (reg && sameProcess(reg.owner, byPid.get(reg.owner.pid))) continue;
    const n = reg ? killRecorded(reg.procs, live) : 0;
    if (n > 0) log(`killed ${n} Claude process(es) left by worker pid ${reg!.owner.pid}`);
    killed += n;
    fs.rmSync(file, { force: true });
  }
  return killed;
}

export class ChildRegistry {
  private readonly file: string;
  private readonly owner: ProcRecord;
  private readonly roots = new Map<number, ProcRecord>();
  private readonly descendants = new Map<number, ProcRecord & { root: number }>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly dir: string,
    private readonly log: (line: string) => void = () => {},
  ) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, `${FILE_PREFIX}${process.pid}.json`);
    const me = listProcesses().find((p) => p.pid === process.pid);
    this.owner = { pid: process.pid, start: me?.start ?? '', name: me?.name ?? path.basename(process.execPath) };
  }

  spawn(req: SpawnRequest): ChildProcess {
    const child = spawn(req.command, req.args, {
      cwd: req.cwd,
      env: req.env,
      signal: req.signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const pid = child.pid;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) if (line.trim()) this.log(`claude[${pid}]: ${line}`);
    });
    if (pid === undefined) return child;
    this.roots.set(pid, { pid, start: '', name: path.basename(req.command) });
    this.persist();
    child.once('exit', () => {
      this.roots.delete(pid);
      if (this.roots.size === 0) this.stopSnapshots();
      void this.reap(pid);
    });
    void this.snapshot();
    this.timer ??= setInterval(() => void this.snapshot(), SNAPSHOT_MS).unref();
    return child;
  }

  tracked(): number[] {
    return [...this.roots.keys(), ...this.descendants.keys()];
  }

  async snapshot(): Promise<void> {
    if (this.roots.size === 0) return;
    let live: ProcInfo[];
    try {
      live = await listProcessesAsync();
    } catch (err) {
      return this.log(`process snapshot failed: ${(err as Error).message}`);
    }
    const byPid = new Map(live.map((p) => [p.pid, p]));
    for (const [pid, rec] of this.roots) {
      const info = byPid.get(pid);
      if (info && rec.start === '') this.roots.set(pid, { pid, start: info.start, name: info.name });
    }
    const children = new Map<number, ProcInfo[]>();
    for (const p of live) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
    const stack = [...this.roots.keys()].map((pid) => ({ pid, root: pid }));
    while (stack.length > 0) {
      const { pid, root } = stack.pop()!;
      for (const c of children.get(pid) ?? []) {
        if (this.roots.has(c.pid) || this.descendants.has(c.pid) || !startedAfter(c, byPid.get(pid))) continue;
        this.descendants.set(c.pid, { pid: c.pid, start: c.start, name: c.name, root });
        stack.push({ pid: c.pid, root });
      }
    }
    for (const [pid, rec] of this.descendants) if (!sameProcess(rec, byPid.get(pid))) this.descendants.delete(pid);
    this.persist();
  }

  private async reap(root: number): Promise<void> {
    const orphans = [...this.descendants.values()].filter((d) => d.root === root);
    try {
      const n = orphans.length > 0 ? killRecorded(orphans, await listProcessesAsync()) : 0;
      if (n > 0) this.log(`killed ${n} process(es) left behind by Claude process ${root}`);
    } catch (err) {
      this.log(`could not reap processes left by ${root}: ${(err as Error).message}`);
    }
    for (const d of orphans) this.descendants.delete(d.pid);
    this.persist();
  }

  killAll(): number {
    this.stopSnapshots();
    const procs = [...this.roots.values(), ...this.descendants.values()];
    let killed = 0;
    if (procs.length > 0) {
      try {
        killed = killRecorded(procs, listProcesses());
      } catch {
        for (const r of this.roots.values()) killTree(r.pid);
        killed = this.roots.size;
      }
    }
    this.roots.clear();
    this.descendants.clear();
    fs.rmSync(this.file, { force: true });
    return killed;
  }

  private stopSnapshots(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private persist(): void {
    const procs = [...this.roots.values(), ...this.descendants.values()];
    if (procs.length === 0) {
      fs.rmSync(this.file, { force: true });
      return;
    }
    const body: RegistryFile = { owner: this.owner, procs };
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(body));
    fs.renameSync(tmp, this.file);
  }
}

export function killChildrenOnExit(registry: ChildRegistry, stop: () => void, log: (line: string) => void): void {
  process.on('exit', () => registry.killAll());
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const signal of signals) {
    process.on(signal, () => {
      log(`${signal}: stopping`);
      stop();
      setTimeout(() => process.exit(0), 500);
    });
  }
  for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
    process.on(event, (err) => {
      log(`${event}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      process.exit(1);
    });
  }
}
