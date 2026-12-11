import path from 'node:path';
import { cliArgs, loadDotEnv, requireToken } from '../shared/env.js';
import { createClaudeRunner } from './claude.js';
import { WorkerClient } from './client.js';
import { assertNoApiKey, loadConfig, type WorkerConfig } from './config.js';
import { ChildRegistry, cleanStale, killChildrenOnExit } from './procs.js';

const args = cliArgs({ 'env-file': { type: 'string' }, config: { type: 'string' }, cleanup: { type: 'boolean' } });
loadDotEnv(args['env-file']);
const configPath = path.resolve(args.config ?? process.env.WORKER_CONFIG ?? 'worker.config.json');
const runDir = path.join(path.dirname(configPath), 'run');
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

if (args.cleanup) {
  log(`cleanup: killed ${cleanStale(runDir, log)} leftover Claude process(es)`);
  process.exit(0);
}

let config: WorkerConfig;
try {
  assertNoApiKey(process.env);
  config = loadConfig(configPath);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
cleanStale(runDir, log);
const registry = new ChildRegistry(runDir, log);
const client = new WorkerClient(config, requireToken('WORKER_TOKEN'), createClaudeRunner(registry), log);
killChildrenOnExit(registry, () => client.stop(), log);
console.log(
  `claude-bridge worker ${config.workerId}: roots ${config.allowedRoots.join(', ')}; maxMode ${config.maxMode}; ` +
    `models ${config.allowedModels?.join(', ') ?? 'any'}; maxAllowedTools ${config.maxAllowedTools.join(', ') || 'none'}`,
);
client.start();
