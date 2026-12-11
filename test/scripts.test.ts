import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { tempDir } from './helpers.js';

const run = promisify(execFile);

it.runIf(process.platform === 'win32')('prints the Task Scheduler XML on a dry run without registering anything', { timeout: 60_000 }, async () => {
  const dir = fs.realpathSync.native(tempDir());
  const ps = (...args: string[]) =>
    run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/install-worker.ps1', ...args]);
  const { stdout } = await ps('-TaskName', 'ClaudeBridgeDryRunTest', '-WorkDir', dir, '-DryRun');
  expect(stdout).toContain('<LogonTrigger>');
  expect(stdout).toContain(path.join(process.cwd(), 'scripts', 'run-logged.mjs'));
  expect(stdout).toContain(`--env-file &quot;${path.join(dir, '.env')}&quot; --config &quot;${path.join(dir, 'worker.config.json')}&quot;`);
  expect(stdout).toMatch(/settings-hash:[0-9a-f]{16}</);
  expect((await ps('-TaskName', 'ClaudeBridgeDryRunTest', '-WorkDir', dir, '-DryRun')).stdout).toBe(stdout);
  const listed = await run('schtasks.exe', ['/Query', '/TN', 'ClaudeBridgeDryRunTest']).catch(() => undefined);
  expect(listed).toBeUndefined();
});
