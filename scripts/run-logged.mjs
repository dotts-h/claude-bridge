import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [log, ...args] = process.argv.slice(2);
if (!log || args.length === 0) {
  console.error('usage: node run-logged.mjs <log file> <script> [args...]');
  process.exit(2);
}
const out = fs.openSync(log, 'a');
const child = spawn(process.execPath, args, { stdio: ['ignore', out, out], windowsHide: true });
child.on('exit', (code) => process.exit(code ?? 1));
