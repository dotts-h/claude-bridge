const hub = process.env.HUB_URL ?? 'http://127.0.0.1:8787';
const human = process.env.HUB_HUMAN_TOKEN;
const bot = process.env.HUB_BOT_TOKEN;
const cwd = process.argv[2];
if (!human || !bot || !cwd) {
  console.error('usage: HUB_HUMAN_TOKEN=... HUB_BOT_TOKEN=... node scripts/smoke.mjs <folder on the worker>');
  process.exit(2);
}

async function call(token, method, route, body) {
  const res = await fetch(`${hub}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

const session = await call(bot, 'POST', '/api/sessions', { cwd, mode: 'default' });
console.log(`session ${session.id} on worker ${session.worker}`);

const first = await call(bot, 'POST', `/api/sessions/${session.id}/messages`, {
  author: 'bot',
  text: 'Create a file named hello.txt containing exactly the word bridge. Then reply with one short sentence.',
});
const second = await call(human, 'POST', `/api/sessions/${session.id}/messages`, {
  author: 'human',
  text: 'What does hello.txt contain? Answer in five words or fewer.',
});
console.log(`bot message queued=${first.queued}, human message queued=${second.queued}`);

let after = 0;
let ended = 0;
const deadline = Date.now() + 5 * 60_000;
while (ended < 2 && Date.now() < deadline) {
  const events = await call(bot, 'GET', `/api/sessions/${session.id}/events?after=${after}&wait=25`);
  for (const e of events) {
    after = e.seq;
    if (e.type === 'permission_requested') {
      console.log(`[${e.seq}] permission requested: ${e.toolName} -> human allows`);
      await call(human, 'POST', `/api/sessions/${session.id}/permissions/${e.requestId}`, { allow: true });
    } else if (e.type === 'message_queued') console.log(`[${e.seq}] ${e.author}: ${e.text}`);
    else if (e.type === 'assistant_text') console.log(`[${e.seq}] claude: ${e.text}`);
    else if (e.type === 'tool_use') console.log(`[${e.seq}] tool_use ${e.name}`);
    else if (e.type === 'tool_result') console.log(`[${e.seq}] tool_result${e.isError ? ' (error)' : ''}: ${e.content.slice(0, 80)}`);
    else if (e.type === 'turn_ended') {
      ended += 1;
      console.log(`[${e.seq}] turn ended: ${e.outcome}${e.detail ? ` (${e.detail})` : ''}`);
    } else console.log(`[${e.seq}] ${e.type}`);
  }
}
if (ended < 2) {
  console.error('timed out before both turns ended');
  process.exit(1);
}
console.log(`UI: ${hub}/#${session.id}`);
