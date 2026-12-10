import { loadDotEnv, requireToken } from '../shared/env.js';
import { claudeRunner } from './claude.js';
import { WorkerClient } from './client.js';
import { assertNoApiKey, loadConfig, type WorkerConfig } from './config.js';

loadDotEnv();
let config: WorkerConfig;
try {
  assertNoApiKey(process.env);
  config = loadConfig(process.env.WORKER_CONFIG ?? 'worker.config.json');
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
const client = new WorkerClient(config, requireToken('WORKER_TOKEN'), claudeRunner, (line) =>
  console.log(`${new Date().toISOString()} ${line}`),
);
console.log(`claude-bridge worker ${config.workerId}: roots ${config.allowedRoots.join(', ')}; maxMode ${config.maxMode}`);
client.start();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    client.stop();
    setTimeout(() => process.exit(0), 500);
  });
}
