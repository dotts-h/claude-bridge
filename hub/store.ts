import fs from 'node:fs';
import path from 'node:path';
import type { BridgeEvent } from '../shared/domain.js';

export class EventStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'sessions');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  append(event: BridgeEvent): void {
    fs.appendFileSync(path.join(this.dir, `${event.sessionId}.jsonl`), `${JSON.stringify(event)}\n`);
  }

  loadAll(): BridgeEvent[][] {
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => readLog(path.join(this.dir, f)))
      .filter((events) => events.length > 0);
  }
}

function readLog(file: string): BridgeEvent[] {
  const events: BridgeEvent[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as BridgeEvent);
    } catch {
      console.warn(`skipping unreadable line in ${path.basename(file)}`);
    }
  }
  return events;
}
