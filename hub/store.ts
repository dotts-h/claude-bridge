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

function parses(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

function repairTail(file: string, text: string): string {
  if (text.length === 0 || text.endsWith('\n')) return text;
  const keep = text.slice(0, text.lastIndexOf('\n') + 1);
  if (parses(text.slice(keep.length))) {
    fs.appendFileSync(file, '\n');
    return `${text}\n`;
  }
  console.warn(`dropping a torn final line in ${path.basename(file)}`);
  fs.truncateSync(file, Buffer.byteLength(keep));
  return keep;
}

function readLog(file: string): BridgeEvent[] {
  const events: BridgeEvent[] = [];
  const text = repairTail(file, fs.readFileSync(file, 'utf8'));
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as BridgeEvent);
    } catch {
      console.warn(`skipping unreadable line in ${path.basename(file)}`);
    }
  }
  return events;
}
