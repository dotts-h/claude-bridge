import { fileURLToPath } from 'node:url';
import { loadDotEnv, requireToken } from '../shared/env.js';
import { Bridge } from './bridge.js';
import { createHubServer } from './server.js';
import { EventStore } from './store.js';

loadDotEnv();
const host = process.env.HUB_HOST ?? '127.0.0.1';
const port = Number(process.env.HUB_PORT ?? 8787);
const dataDir = process.env.HUB_DATA_DIR ?? 'data';

const server = createHubServer({
  bridge: new Bridge(new EventStore(dataDir)),
  humanToken: requireToken('HUB_HUMAN_TOKEN'),
  botToken: requireToken('HUB_BOT_TOKEN'),
  workerToken: requireToken('HUB_WORKER_TOKEN'),
  publicDir: fileURLToPath(new URL('../../hub/public', import.meta.url)),
});

server.listen(port, host, () => console.log(`claude-bridge hub listening on http://${host}:${port}`));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
