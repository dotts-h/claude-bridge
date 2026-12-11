import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ChildRegistry, killChildrenOnExit } from '../../dist/worker/procs.js';

const registry = new ChildRegistry(process.argv[2]);
killChildrenOnExit(registry, () => {}, () => {});
const fake = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const child = registry.spawn({ command: process.execPath, args: [fake], cwd: path.dirname(fake), env: process.env });
readline.createInterface({ input: child.stdout }).once('line', async (line) => {
  await registry.snapshot();
  console.log(`ready ${child.pid} ${line.split(' ')[1]}`);
});
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line === 'exit') process.exit(0);
  if (line === 'throw') setTimeout(() => { throw new Error('boom'); });
});
