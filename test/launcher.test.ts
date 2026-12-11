import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, expect, it } from 'vitest';
import { tempDir } from './helpers.js';

const dir = tempDir();
const bridge = (...args: string[]) => promisify(execFile)(process.execPath, ['scripts/bridge.mjs', ...args, '--dir', dir]);
const pids = () => ['hub', 'worker'].map((n) => JSON.parse(fs.readFileSync(path.join(dir, 'run', `${n}.pid.json`), 'utf8')).pid as number);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

afterAll(() => bridge('stop').catch(() => undefined));

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}

it('starts a local hub and worker from an env dir, refuses to double-start, and stops both', { timeout: 90_000 }, async () => {
  const port = await freePort();
  await bridge('init', '--port', String(port));
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'worker.config.json'), 'utf8')).hubUrl).toBe(`ws://127.0.0.1:${port}`);

  expect((await bridge('start')).stdout).toMatch(/up: .* with worker local/);
  const [hub, worker] = pids();
  expect((await fetch(`http://127.0.0.1:${port}/healthz`)).ok).toBe(true);
  expect((await bridge('start')).stdout).toMatch(/hub already running/);
  expect(pids()).toEqual([hub, worker]);
  expect((await bridge('status')).stdout).toMatch(/workers: local/);

  await bridge('stop');
  expect(alive(hub!) || alive(worker!)).toBe(false);
  expect((await bridge('status')).stdout).toMatch(/hub: stopped[\s\S]*worker: stopped/);
});
