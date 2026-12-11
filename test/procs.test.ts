import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ChildRegistry, cleanStale, listProcesses, parseProcessList } from '../worker/procs.js';
import { tempDir } from './helpers.js';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const leftovers: number[] = [];

afterEach(() => {
  for (const pid of leftovers.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      continue;
    }
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

function firstLine(child: ChildProcess): Promise<string> {
  return new Promise((resolve) => readline.createInterface({ input: child.stdout! }).once('line', resolve));
}

async function startWorkerLike(dir: string) {
  const worker = spawn(process.execPath, [fixture('worker-like.mjs'), dir], { stdio: ['pipe', 'pipe', 'inherit'] });
  const [, child, grandchild] = (await firstLine(worker)).split(' ').map(Number);
  leftovers.push(worker.pid!, child!, grandchild!);
  return { worker, pids: [child!, grandchild!] };
}

describe('Claude child processes', { timeout: 60_000 }, () => {
  it('kills the whole tree it spawned', async () => {
    const registry = new ChildRegistry(tempDir());
    const child = registry.spawn({ command: process.execPath, args: [fixture('fake-claude.mjs')], env: process.env });
    const grandchild = Number((await firstLine(child)).split(' ')[1]);
    leftovers.push(child.pid!, grandchild);
    await registry.snapshot();
    expect(registry.tracked()).toEqual(expect.arrayContaining([child.pid, grandchild]));
    expect(registry.killAll()).toBeGreaterThan(0);
    await until(() => !alive(child.pid!) && !alive(grandchild));
  });

  it('kills what a Claude process left behind when it exits on its own', async () => {
    const dir = tempDir();
    const registry = new ChildRegistry(dir);
    const child = registry.spawn({ command: process.execPath, args: [fixture('fake-claude.mjs')], env: process.env });
    const grandchild = Number((await firstLine(child)).split(' ')[1]);
    leftovers.push(child.pid!, grandchild);
    await registry.snapshot();
    child.stdin!.write('die\n');
    await until(() => !alive(grandchild));
    await until(() => fs.readdirSync(dir).length === 0);
  });

  it('kills the tree when the worker exits normally or crashes', async () => {
    for (const how of ['exit', 'throw']) {
      const { worker, pids } = await startWorkerLike(tempDir());
      expect(pids.every(alive)).toBe(true);
      worker.stdin!.write(`${how}\n`);
      await until(() => pids.every((p) => !alive(p)));
    }
  });

  it('cleans up after a worker that was killed outright, on the next start', async () => {
    const dir = tempDir();
    const { worker, pids } = await startWorkerLike(dir);
    worker.kill('SIGKILL');
    await until(() => worker.exitCode !== null || worker.signalCode !== null);
    const detachedGrandchild = pids[1]!;
    expect(alive(detachedGrandchild)).toBe(true);
    expect(cleanStale(dir, () => {})).toBeGreaterThanOrEqual(1);
    await until(() => pids.every((p) => !alive(p)));
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('leaves the children of a live worker alone', async () => {
    const dir = tempDir();
    const { worker, pids } = await startWorkerLike(dir);
    expect(cleanStale(dir, () => {})).toBe(0);
    expect(pids.every(alive)).toBe(true);
    worker.stdin!.write('exit\n');
    await until(() => pids.every((p) => !alive(p)));
  });

  it('does not kill a process that only reuses a recorded pid', async () => {
    const dir = tempDir();
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
    leftovers.push(bystander.pid!);
    await until(() => listProcesses().some((p) => p.pid === bystander.pid));
    const live = listProcesses().find((p) => p.pid === bystander.pid)!;
    const record = (start: string) => ({ owner: { pid: 1_999_999, start: 'gone', name: 'node' }, procs: [{ ...live, start }] });
    fs.writeFileSync(path.join(dir, 'claude-procs-1999999.json'), JSON.stringify(record('a different start time')));
    expect(cleanStale(dir, () => {})).toBe(0);
    expect(alive(bystander.pid!)).toBe(true);
    fs.writeFileSync(path.join(dir, 'claude-procs-1999999.json'), JSON.stringify(record(live.start)));
    expect(cleanStale(dir, () => {})).toBe(1);
    await until(() => !alive(bystander.pid!));
  });

  it('parses both process listing formats', () => {
    expect(parseProcessList('12|4|134100000000000000|claude.exe\r\n', 'win32')).toEqual([
      { pid: 12, ppid: 4, start: '134100000000000000', name: 'claude.exe' },
    ]);
    expect(parseProcessList('  12     1 Thu Dec 11 21:32:00 2026 /usr/local/bin/node\n', 'darwin')).toEqual([
      { pid: 12, ppid: 1, start: 'Thu Dec 11 21:32:00 2026', name: 'node' },
    ]);
  });
});
