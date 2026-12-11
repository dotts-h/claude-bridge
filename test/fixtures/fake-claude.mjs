import { spawn } from 'node:child_process';
import readline from 'node:readline';

const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore', detached: true });
grandchild.unref();
console.log(`grandchild ${grandchild.pid}`);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line === 'die') process.exit(0);
});
setInterval(() => {}, 1e9);
