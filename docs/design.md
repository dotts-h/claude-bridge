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
  | { type: 'session_created'; cwd: string; mode: PermissionMode; worker: string; resume?: string;
      model?: string; allowedTools?: string[]; disallowedTools?: string[] }
  | { type: 'message_queued'; messageId: string; author: 'human' | 'bot'; text: string }
  | { type: 'message_started'; messageId: string }
  | { type: 'message_cancelled'; messageId: string }
  | { type: 'claude_session'; claudeSessionId: string; model?: string; permissionMode?: string }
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
type SessionState = SessionPolicy & {   // mode, model?, allowedTools, disallowedTools
  id; cwd; worker; claudeSessionId?; reportedModel?;
  turn: { kind: 'idle' } | { kind: 'running'; messageId; startedAt; toolCalls };
  queue: QueuedMessage[];                 // queued, not started, not cancelled
  pendingPermissions: PermissionRequest[];
  lastTurn?: { messageId; outcome; detail?; endedAt };
  lastText?: string;
  lastSeq: number;
};
```

`sessionStatus(state)` derives one of `idle`, `queued`, `running` and `waiting_permission` from `turn`, `queue` and `pendingPermissions`. It is never stored, so it cannot disagree with them. The list, the session view, the wait endpoint and the UI all use it.

On start the hub replays every JSONL file through the reducer. A restart loses nothing. A session that was `running` when the hub stopped stays `running` until the worker reports the turn's end. If the worker reconnects without that session in its active list, the hub appends `turn_ended { outcome: 'error', detail: 'worker lost the turn' }`.

## Turn-taking

The hub enforces one message in flight. After every append, the hub runs one pure function, `nextDispatch(state, workerOnline)`. It returns the head of the queue when the turn is idle and the worker is online, else nothing. On a dispatch the hub appends `message_started` and sends the worker a `run` command. A message that arrives while a turn runs is appended as `message_queued` and the UI shows it as queued.

Interrupt stops the running turn and cancels every queued message (`message_cancelled`). A person who hits Interrupt wants Claude to stop, not to start the bot's queued message a second later.

## Waiting for a session

`GET /api/sessions/:id/wait` and the MCP tool `wait_idle` hold the request until `waitReached(state, until, workerOnline, messageId?)` is true or the timeout passes. `until=idle` means no running turn and an empty queue. `until=attention` also returns for a pending permission request and for a worker that went offline while work was running or queued, because nothing will change until a person acts. With `messageId` the wait ends when that message is neither queued nor running, whatever else is queued, and the result carries that message's own outcome from its `turn_ended` or `message_cancelled` event. A caller that waits before its message starts therefore cannot mistake an earlier idle state, or another message's result, for its own. An unknown `messageId` gets 404 before the wait starts.

The wait reuses the per-session waiter set that the events long-poll uses. Every append wakes it, and so do a worker's `hello` and its disconnect, which change `workerOnline` without an event. A waiter is removed when the client disconnects. The REST route sends its headers at once and then a space every 20 seconds until the JSON body. JSON allows leading whitespace, and the bytes keep Node `fetch` (300-second header and body timeouts) and proxies from closing a wait of up to an hour.

## Worker model: one SDK query per turn

Each `run` command carries everything the worker needs: `{ sessionId, messageId, cwd, mode, model?, allowedTools, disallowedTools, resume: claudeSessionId?, text }`. The worker starts one `query()` per turn with `resume` set to the Claude session id from the previous turn, and ends it on the `result` message. The worker holds no session state between turns, so a worker restart only loses the turn in flight. The cost is one Claude Code process start per turn, about a second or two.

The worker passes the prompt as a one-message async stream that stays open until the `result` message, because `canUseTool` needs streaming input. It maps SDK messages to event bodies: `system/init` gives `claude_session`, top-level assistant `text` blocks give `assistant_text`, `tool_use` blocks give `tool_use`, and user `tool_result` blocks give `tool_result`. Subagent messages are skipped. `canUseTool` sends `permission_requested` and waits for the hub's `permission` command, or denies after `permissionTimeoutSec`. Interrupt calls `query.interrupt()` and hard-aborts after 10 seconds. Whatever happens, the turn ends with exactly one `turn_ended`, sent from the code that wraps the runner.

`sdkOptions()` builds the SDK options as a pure function, so tests check them without the SDK. It passes `model`, `allowedTools`, and the session's `disallowedTools` merged with the worker's. In `dontAsk` the SDK denies unlisted tools itself, and the worker's `canUseTool` also denies at once rather than asking the hub. In `bypassPermissions` the SDK never calls `canUseTool`, and in `acceptEdits` it does not call it for edits. So the guard runs as a `PreToolUse` hook, which fires in every mode and for subagents too. The hook logs each call and asks `toolCallViolation()` in `worker/guard.ts`, a pure function over the tool name, its input, the hook's `cwd` and `deniedRoots`. It resolves each path against the cwd, through the deepest folder that exists (so a new file under a junction into a denied root is caught), and understands `/d/...`, `/mnt/d/...`, `\\?\` and `\\localhost\D$` spellings on Windows. Any exception in the hook denies the call.

## Claude processes

The SDK option `spawnClaudeCodeProcess` hands process creation to the worker's `ChildRegistry` (`worker/procs.ts`). It spawns Claude (on POSIX as the leader of a new process group), records `{ pid, start, name }` in `run/claude-procs-<workerPid>.json` beside the config, and every 15 seconds while a turn runs records the processes Claude started, by walking parent ids in an OS process listing. The start time is the OS creation time, so a recorded pid that the OS has since given to another process never matches. When a Claude process exits, the worker kills its recorded descendants that are still alive. When the worker exits (normal exit, Ctrl+C, SIGTERM, SIGHUP from a closed console, SIGBREAK, an uncaught exception or rejection), it kills every recorded tree. On Windows, a child that Node starts without `detached` also dies with the worker, because libuv puts children in a job object that kills them when the parent goes; the registry is what catches processes that leave that job, such as a detached background shell.

A worker that was killed outright runs none of that. On its next start it reads each `claude-procs-*.json` whose owner is no longer running (pid and start time), kills the recorded processes that still match, and deletes the file. A file whose owner is alive is left alone, so a second worker or `--cleanup` never kills a live worker's children.

## Wire protocol (websocket, JSON)

Worker to hub: `hello { workerId, epoch, active: messageId[], roots, maxMode, models?, maxAllowedTools, protocol }` and `event { n, sessionId, messageId, body }`.

`protocol` is 2 for workers that understand `dontAsk`, `model` and tool lists, and defaults to 1 for older ones. An old worker would drop a `run` with an unknown mode as malformed and silently ignore the new fields, so the hub refuses those features for it at session creation, mode change and dispatch.

Hub to worker: `run`, `interrupt { sessionId, messageId }`, `permission { sessionId, requestId, allow }`, and `ack { n }`.

Delivery is at least once with deduplication. The worker numbers every event with `n` and keeps it in an outbox until the hub acks it. On reconnect it sends `hello` first, then replays the outbox. `hello.active` lists the turns that are running or still have unacked events, so the hub does not declare a turn lost when its final events are still in the outbox. The hub drops an event whose `n` it has seen for the same `epoch`, and drops any event whose `messageId` is not the session's running turn.

On `hello` the hub reconciles. A running turn the worker does not list ends as `error` ("worker lost the turn"). A turn the worker lists but the hub no longer considers running gets an `interrupt`. Permission answers for a listed turn are sent again. The hub pings every 20 seconds and drops a worker that misses a pong. The worker drops a connection that has carried no ping for 60 seconds and reconnects. A `run` for a session whose previous turn the worker still holds aborts that turn first, then runs.

## API

Three tokens: `HUB_HUMAN_TOKEN` for the UI, `HUB_BOT_TOKEN` for the bot, `HUB_WORKER_TOKEN` for workers. Every `/api` and `/mcp` route needs a human or bot token, or returns 401. The author of a message is the token's role. A body `author` that disagrees gets 403. A bot that allows a permission request gets 403 unless the hub runs with `HUB_BOT_CAN_APPROVE=true`. Denying stays open to the bot, because a deny can only make a run safer. The check lives in `Bridge.answerPermission`, so REST and MCP share it. The UI asks for the token once and keeps it in `localStorage`. The page renders all model output with `textContent` under a strict Content-Security-Policy, so injected markup cannot run and read the token.

The routes are listed in the README. `POST /messages` accepts an optional `messageId` so a bot that retries does not queue a message twice. A second answer to a permission request gets 409.

REST and MCP both call one `Bridge` service object, so they cannot drift. The UI uses the same long-poll endpoint as the bot.

## Safety

- The worker exits at start if `ANTHROPIC_API_KEY` is set, in any letter case, even empty. It removes that key and its own tokens from the environment Claude sees.
- The worker resolves every `cwd` with `realpath` and rejects it unless `path.relative` puts it inside an allowed root, and neither inside nor above a denied root. A prefix match would let `C:\work` admit `C:\work-secret`.
- One pure function, `policyViolation(policy, caps)` in `shared/domain.ts`, decides whether a worker allows a session's mode, model and `allowedTools`. Modes rank `plan < dontAsk = default < acceptEdits < bypassPermissions`. A model must be in `allowedModels` when that is set. Each allowed tool rule must be covered by `maxAllowedTools`: the same rule, its bare tool name, its `mcp__server` prefix, or `*`. The hub calls it with the caps from `hello` at create, mode change and dispatch. The worker calls it again before each turn, and its answer is the one that counts.
- A tool call into a denied root is refused by the `PreToolUse` hook in every mode. A shell command is checked by its cwd and the absolute paths it names. That scan is a tripwire, and an OS permission is the real boundary.
- Text fields and tool inputs are clipped at 16,000 characters per event.
- The hub binds `127.0.0.1` by default. On the NAS it sits behind `tailscale serve` or Traefik restricted to the tailnet.

## Tests

No test starts Claude. The worker takes a `TurnRunner` function. Tests pass a fake runner that emits scripted events and asks for permission. The end-to-end tests run the real hub over HTTP and the real worker connection code with the fake runner. They cover 401 on every route, token-derived authors, the queue, the permission round-trip and its 409, the bot's 403 on allow, model and tool policy at both ends, `dontAsk`, the wait endpoint and `wait_idle`, interrupt, the allowlist, the mode cap, and the log surviving a hub restart. The guard and `sdkOptions` have unit tests with real junctions or symlinks. The process tests spawn node stand-ins for Claude, with a detached grandchild, and kill the stand-in worker in each way that matters. The launcher test starts a real hub and worker on a free port. On Windows a test renders the task XML, and `scripts/test-task-install.ps1` registers and removes a real task. CI lints the rendered launchd plist on macOS.

## Known gaps

- The working folder is where Claude starts, not a sandbox. Shell tools can reach other paths, so approve them with care.
- The bot can create sessions in any mode up to `maxMode` and pre-approve tools up to `maxAllowedTools`. A prompt-injected bot can grant itself that much without a person.
- Event fields are clipped at 16,000 characters, so the event log is a record for watching a run, not a full audit trail. Claude Code's own transcript has the full text.
- A Claude process is recorded without a start time until its first process snapshot, which takes one to a few seconds on Windows (a PowerShell CIM query). In that window it is matched by image name only.
- On Windows a process's parent id is not cleared when the parent exits, so the descendant walk accepts a child only if it started after its parent. Otherwise a reused pid could pull an unrelated process into the tree.
