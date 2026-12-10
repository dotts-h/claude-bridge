# Claude Bridge design

## Goal

One Claude Code session that a person in a browser and a bot over HTTP can both drive. They take turns, and each sees the other's messages live. Claude runs on a workstation that never accepts inbound connections. The hub runs on a NAS and is reachable only over Tailscale.

## Components

- `hub/` is a Node HTTP server. It serves the web UI, the REST API, the MCP endpoint at `/mcp`, and a websocket endpoint at `/worker` for workers. It owns the event log and the per-session message queue.
- `worker/` is a Node process on the workstation. It dials out to the hub's `/worker` websocket with a worker token and runs Claude through the Claude Agent SDK.
- `shared/` holds the event types and the hub-worker wire protocol, used by both sides.

## Data shape

The event log is the source of truth. Each session is one append-only JSONL file, `data/sessions/<sessionId>.jsonl`. Every line is an event:

```ts
type Event = { seq: number; at: string; sessionId: string } & EventBody;

type EventBody =
  | { type: 'session_created'; cwd: string; mode: PermissionMode; worker: string; resume?: string }
  | { type: 'message_queued'; messageId: string; author: 'human' | 'bot'; text: string }
  | { type: 'message_started'; messageId: string }
  | { type: 'message_cancelled'; messageId: string }
  | { type: 'claude_session'; claudeSessionId: string }
  | { type: 'assistant_text'; text: string }
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; content: string; isError: boolean }
  | { type: 'permission_requested'; requestId: string; toolName: string; input: unknown }
  | { type: 'permission_resolved'; requestId: string; allow: boolean; by: Author | 'timeout' }
  | { type: 'turn_ended'; messageId: string; outcome: 'success' | 'error' | 'interrupted'; detail?: string }
  | { type: 'mode_changed'; mode: PermissionMode; by: Author }
  | { type: 'interrupt_requested'; by: Author };
```

Session state is `reduce(events)`, a pure reducer:

```ts
type SessionState = {
  id; cwd; mode; worker; claudeSessionId?;
  turn: { kind: 'idle' } | { kind: 'running'; messageId };
  queue: QueuedMessage[];                 // queued, not started, not cancelled
  pendingPermissions: Map<requestId, PermissionRequest>;
  lastSeq: number;
};
```

On start the hub replays every JSONL file through the reducer. A restart loses nothing. A session that was `running` when the hub stopped stays `running` until the worker reports the turn's end. If the worker reconnects without that session in its active list, the hub appends `turn_ended { outcome: 'error', detail: 'worker lost the turn' }`.

## Turn-taking

The hub enforces one message in flight. After every append, the hub runs one pure function, `nextDispatch(state, workerOnline)`. It returns the head of the queue when the turn is idle and the worker is online, else nothing. On a dispatch the hub appends `message_started` and sends the worker a `run` command. A message that arrives while a turn runs is appended as `message_queued` and the UI shows it as queued.

Interrupt stops the running turn and cancels every queued message (`message_cancelled`). A person who hits Interrupt wants Claude to stop, not to start the bot's queued message a second later.

## Worker model: one SDK query per turn

Each `run` command carries everything the worker needs: `{ sessionId, messageId, cwd, mode, resume: claudeSessionId?, text }`. The worker starts one `query()` per turn with `resume` set to the Claude session id from the previous turn, and ends it on the `result` message. The worker holds no session state between turns, so a worker restart only loses the turn in flight. The cost is one Claude Code process start per turn, about a second or two.

The worker passes the prompt as a one-message async stream that stays open until the `result` message, because `canUseTool` needs streaming input. It maps SDK messages to event bodies: `system/init` gives `claude_session`, top-level assistant `text` blocks give `assistant_text`, `tool_use` blocks give `tool_use`, and user `tool_result` blocks give `tool_result`. Subagent messages are skipped. `canUseTool` sends `permission_requested` and waits for the hub's `permission` command, or denies after `permissionTimeoutSec`. Interrupt calls `query.interrupt()` and hard-aborts after 10 seconds. Whatever happens, the turn ends with exactly one `turn_ended`, sent from the code that wraps the runner.

## Wire protocol (websocket, JSON)

Worker to hub: `hello { workerId, epoch, active: messageId[], roots, maxMode }` and `event { n, sessionId, messageId, body }`.
Hub to worker: `run`, `interrupt { sessionId, messageId }`, `permission { sessionId, requestId, allow }`, and `ack { n }`.

Delivery is at least once with deduplication. The worker numbers every event with `n` and keeps it in an outbox until the hub acks it. On reconnect it sends `hello` first, then replays the outbox. `hello.active` lists the turns that are running or still have unacked events, so the hub does not declare a turn lost when its final events are still in the outbox. The hub drops an event whose `n` it has seen for the same `epoch`, and drops any event whose `messageId` is not the session's running turn.

On `hello` the hub reconciles. A running turn the worker does not list ends as `error` ("worker lost the turn"). A turn the worker lists but the hub no longer considers running gets an `interrupt`. Permission answers for a listed turn are sent again. The hub pings every 20 seconds and drops a worker that misses a pong. The worker drops a connection that has carried no ping for 60 seconds and reconnects. A `run` for a session whose previous turn the worker still holds aborts that turn first, then runs.

## API

Three tokens: `HUB_HUMAN_TOKEN` for the UI, `HUB_BOT_TOKEN` for the bot, `HUB_WORKER_TOKEN` for workers. Every `/api` and `/mcp` route needs a human or bot token, or returns 401. The author of a message is the token's role. A body `author` that disagrees gets 403. The UI asks for the token once and keeps it in `localStorage`. The page renders all model output with `textContent` under a strict Content-Security-Policy, so injected markup cannot run and read the token.

The routes are listed in the README. `POST /messages` accepts an optional `messageId` so a bot that retries does not queue a message twice. A second answer to a permission request gets 409.

REST and MCP both call one `Bridge` service object, so they cannot drift. The UI uses the same long-poll endpoint as the bot.

## Safety

- The worker exits at start if `ANTHROPIC_API_KEY` is set, in any letter case, even empty. It removes that key and its own tokens from the environment Claude sees.
- The worker resolves every `cwd` with `realpath` and rejects it unless `path.relative` puts it inside an allowed root, and neither inside nor above a denied root. A prefix match would let `C:\work` admit `C:\work-secret`.
- The worker rejects a turn whose mode is above `maxMode`, ranking `plan < default < acceptEdits < bypassPermissions`. The hub learns `maxMode` from `hello` and rejects such sessions up front.
- Text fields and tool inputs are clipped at 16,000 characters per event.
- The hub binds `127.0.0.1` by default. On the NAS it sits behind `tailscale serve` or Traefik restricted to the tailnet.

## Tests

No test starts Claude. The worker takes a `TurnRunner` function. Tests pass a fake runner that emits scripted events and asks for permission. The end-to-end tests run the real hub over HTTP and the real worker connection code with the fake runner. They cover 401 on every route, token-derived authors, the queue, the permission round-trip and its 409, interrupt, the allowlist, the mode cap, and the log surviving a hub restart.

## Known gaps

- The working folder is where Claude starts, not a sandbox. Shell tools can reach other paths, so approve them with care.
- The bot has the same powers as the human: it can create sessions and answer permission requests, as the brief asks. A prompt-injected bot can approve its own tool calls.
- If the worker process dies, a Claude child process can outlive it.
