# Claude Bridge

Claude Bridge lets a person in a browser and a bot over HTTP drive the same Claude Code session. They take turns, and each sees the other's messages as they arrive.

It has two parts:

- The **hub** is a small Node web app. It serves the web UI, a REST API, an MCP endpoint, and keeps every session's event log on disk. It runs in Docker on a NAS and is reachable only over Tailscale.
- The **worker** runs on the machine that has Claude Code logged in. It opens an outbound websocket to the hub and runs Claude through the Claude Agent SDK. The hub never connects into that machine.

Only one message runs at a time. A message that arrives while Claude is busy waits in the queue, and the UI marks it as queued. Tool permission requests appear in the UI with Allow and Deny buttons. By default only the person can allow a request; the bot can deny one. [docs/design.md](docs/design.md) explains the event model and the choices behind it.

## Security model

- Three tokens. The browser uses `HUB_HUMAN_TOKEN`, the bot uses `HUB_BOT_TOKEN`, and the worker uses the worker token. The hub decides who sent a message from the token, so the bot cannot post as the human.
- The bot token cannot allow a tool permission request. It gets `403` with a message that says so, from REST and from MCP. It can still deny one. Set `HUB_BOT_CAN_APPROVE=true` on the hub to let it allow too. The bot can still create sessions in any mode up to the worker's `maxMode` and pre-approve tools up to its `maxAllowedTools`, so those two settings are the real limit on what a bot can grant itself.
- The worker refuses to start if `ANTHROPIC_API_KEY` is set. Claude runs on the logged-in subscription only, and the worker removes its own tokens from the environment Claude sees.
- The worker runs Claude only in folders under `allowedRoots` that are neither inside nor above a folder in `deniedRoots`, after resolving symlinks and junctions. The working folder is where Claude starts, not a sandbox: in `acceptEdits` mode Claude can still ask to run shell commands, which you approve or deny.
- The worker caps the permission mode at `maxMode` (default `acceptEdits`), the model at `allowedModels`, and the tool rules a session may pre-approve at `maxAllowedTools` (default none). The hub and the worker both reject a session that asks for more.
- Every tool call, in every mode including `bypassPermissions`, passes a check in the worker before it runs. The worker logs the call. It denies file tools whose path is inside a `deniedRoots` folder (after resolving links, also for files that do not exist yet), searches rooted above one, shell commands that run in or above one or name a path inside one, and any change to `.claude/settings.json` or `.claude/settings.local.json`. For any other tool, MCP tools included, it checks the arguments that look like absolute paths. The check fails closed. The command scan is a tripwire, not a boundary: `cd ..\..`, `~`, environment variables, a network path such as `\\<this-pc>\D$`, or a script Claude writes and then runs get past it. To keep Claude out of a folder for certain, deny the worker's Windows user access to it, or run the worker as a separate user.
- Allow rules in your own `~/.claude/settings.json` and in a project's `.claude/settings*.json` also pre-approve tools, on top of a session's `allowedTools`.
- The hub listens on `127.0.0.1` outside Docker. In Docker, the compose file publishes the port on `127.0.0.1` only, and Tailscale exposes it to the tailnet. Never use Tailscale Funnel or a public port for the hub.

## Run the hub on the NAS

You need Docker with Compose and Tailscale on the NAS.

1. Copy the repo to the NAS and go to `deploy/`.
2. Create `deploy/.env` from `deploy/.env.example`. Generate each token with `openssl rand -hex 32`.
3. Build and start the container:

   ```sh
   docker compose up -d --build
   ```

   The hub now listens on `127.0.0.1:8787` on the NAS and stores its data in `deploy/data/`.
4. Expose it to the tailnet with HTTPS:

   ```sh
   tailscale serve --bg 8787
   ```

   `tailscale serve status` prints the address, in the form `https://<nas-name>.<tailnet>.ts.net`.
5. Open that address in a browser on the tailnet and enter `HUB_HUMAN_TOKEN`.

If the NAS already runs Traefik, you can route to the container instead of using `tailscale serve`. Attach an `ipAllowList` middleware with `sourceRange: ["100.64.0.0/10", "fd7a:115c:a1e0::/48"]` so only tailnet addresses get through, and bind the Traefik entrypoint to the NAS's Tailscale IP.

## Install the worker on Windows

You need Node 22, Git, and Claude Code logged in to your subscription (`claude` works in a terminal). `ANTHROPIC_API_KEY` must not be set.

1. Clone the repo and build:

   ```powershell
   git clone https://github.com/dotts-h/claude-bridge.git
   cd claude-bridge
   npm ci
   npm run build
   ```

2. Create `.env` in the repo folder with one line, `WORKER_TOKEN=<the hub's HUB_WORKER_TOKEN>`.
3. Copy `worker.config.example.json` to `worker.config.json`. Set `hubUrl` to the hub's tailnet address with `wss://`. List every folder Claude may work in under `allowedRoots`, and the folders it must never enter under `deniedRoots`. The other settings are in [Worker settings](#worker-settings).
4. Try it in the foreground first:

   ```powershell
   node dist\worker\main.js
   ```

   You should see `connected to hub as <workerId>`. Stop it with Ctrl+C.
5. Register it to start at logon:

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\install-worker.ps1
   ```

   The task is named `ClaudeBridgeWorker` and writes to `worker.log` in the repo folder. Pass `-WorkDir <folder>` to keep `.env`, `worker.config.json` and the log in another folder. Pass `-DryRun` to print the task XML without registering anything. Running the script again with the same settings changes nothing; with new settings it replaces the task and restarts the worker.

6. Check it:

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\status-worker.ps1
   ```

   This prints the task state, its last result and the worker processes. To remove the task, run `scripts\uninstall-worker.ps1`. It stops the worker and kills any Claude process the worker left behind.

`scripts\test-task-install.ps1` registers a task named `ClaudeBridgeWorkerTest` that runs a harmless script, checks that it runs, that a second install changes nothing, and that uninstall removes it and stops the script. It leaves no task behind.

## Install the worker on macOS

Do steps 1 to 4 above, then:

```sh
scripts/install-worker-macos.sh            # add --work-dir <folder> to keep .env and the config elsewhere
scripts/status-worker-macos.sh
```

This writes `~/Library/LaunchAgents/com.claude-bridge.worker.plist` from `scripts/launchd/worker.plist.template` and loads it. launchd starts the worker at login and restarts it 30 seconds after a crash. The log is `worker.log` in the work folder. `--dry-run` prints the plist and changes nothing. `scripts/uninstall-worker-macos.sh` removes it.

## Worker settings

`worker.config.json`:

| Key | Default | Meaning |
| --- | --- | --- |
| `hubUrl` | | `ws://` or `wss://` address of the hub |
| `workerId` | | Name the hub shows for this worker |
| `allowedRoots` | | Folders a session may start in |
| `deniedRoots` | `[]` | Folders no session may start in or above, and that tool calls may not touch |
| `maxMode` | `acceptEdits` | Highest permission mode a session may use |
| `allowedModels` | any | Model names a session may ask for, compared exactly, for example `["opus", "sonnet"]`. A session that names no model runs the first one |
| `maxAllowedTools` | `[]` | Tool rules a session may pre-approve. `Bash` covers `Bash(npm test:*)`, `mcp__server` covers that server's tools, `*` covers everything |
| `disallowedTools` | `[]` | Tool rules removed from every session, for example `mcp__claude_ai_Gmail` |
| `permissionTimeoutSec` | `600` | How long a permission request waits for an answer before it is denied |

The worker records each Claude process it starts, and the processes those start, in `run/` next to `worker.config.json`. When the worker exits, crashes, or gets Ctrl+C, a console close or a stop signal, it kills them. If it was killed outright, it kills what is left the next time it starts. `node dist/worker/main.js --cleanup` does only that.

## Run an unattended build

An unattended run needs no `bypassPermissions`. Pre-approve the tools the job needs and use `dontAsk`, which denies every other tool at once instead of waiting for a person:

```sh
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' "$HUB/api/sessions" -d '{
  "cwd": "C:/work/addon", "mode": "dontAsk", "model": "opus",
  "allowedTools": ["Read", "Edit", "Write", "Glob", "Grep", "Bash(npm test:*)", "Bash(git:*)"],
  "disallowedTools": ["WebFetch"]
}'
```

Pre-approving a build or test command together with `Edit` or `Write` amounts to pre-approving any shell command, because Claude can edit what the command runs (a `package.json` script, a git hook). The list keeps an honest run on track and stops tools it does not need; the Windows account the worker runs as is the boundary.

The worker must allow it: `maxMode` at least `default`, `opus` in `allowedModels` (or no `allowedModels`), and `maxAllowedTools` covering each rule, for example `["Read", "Edit", "Write", "Glob", "Grep", "Bash"]`. Send the brief, then wait for it to finish without polling:

```sh
curl -s ... -d '{"text":"<brief>"}' "$HUB/api/sessions/<id>/messages"     # returns messageId
curl -s -H "authorization: Bearer $TOKEN" "$HUB/api/sessions/<id>/wait?until=attention&timeout=3600"
```

`wait` returns when the session is idle, or with `until=attention` also when it needs a person (a permission request, or the worker went offline). It returns `reached: false` at the timeout; call it again. While it waits the hub sends a space every 20 seconds, so proxies and HTTP clients do not time the request out. `claude_session` events and `reportedModel` show the model Claude actually ran.

## Bot API

Every request needs `Authorization: Bearer <token>`. A missing or wrong token gets `401`.

| Method and path | Body | Result |
| --- | --- | --- |
| `GET /api/sessions` | | Sessions, newest first, with `status`, `queued`, `pendingPermissions`, `lastTurn` and `reportedModel` |
| `POST /api/sessions` | `{ "cwd", "mode"?, "model"?, "allowedTools"?, "disallowedTools"?, "resume"?, "worker"? }` | The new session. `resume` takes a Claude Code session id |
| `GET /api/sessions/:id` | | The session with its `queue`, `pendingPermissions` and progress |
| `GET /api/sessions/:id/wait?until=idle\|attention&timeout=S&messageId=M` | | Waits up to `S` seconds (default 300, max 3600) for the session to be idle, then returns it with `reached`. With `messageId` it waits only until that message has run or was cancelled, and `message.outcome` is `success`, `error`, `interrupted` or `cancelled`. `404` for an unknown session or message |
| `GET /api/sessions/:id/events?after=N&wait=S&limit=L` | | Events with `seq > N`. Waits up to `S` seconds (max 25) when there are none |
| `POST /api/sessions/:id/messages` | `{ "text", "author"?, "messageId"? }` | `{ messageId, queued }`. Reusing a `messageId` makes a retry safe. `author` must match the token |
| `POST /api/sessions/:id/interrupt` | | Stops the running turn and cancels queued messages |
| `POST /api/sessions/:id/permissions/:requestId` | `{ "allow": true }` | `409` if already answered. `403` for a bot allow unless `HUB_BOT_CAN_APPROVE=true` |
| `POST /api/sessions/:id/mode` | `{ "mode" }` | Applies from the next turn |
| `GET /api/workers` | | Connected workers with their allowed roots, `maxMode`, `models` and `maxAllowedTools` |

Modes, from most to least restricted, are `plan`, `dontAsk` and `default` (same rank), `acceptEdits`, and `bypassPermissions`. `dontAsk` runs pre-approved tools and denies the rest without asking.

A session's `status` is `idle`, `queued` (messages wait, nothing runs, usually because the worker is offline), `running`, or `waiting_permission`. `lastTurn` holds the last turn's `outcome`, `detail` and `endedAt`. While a turn runs, `turnStartedAt` and `turnToolCalls` show progress (top-level tool calls; a subagent's calls are not counted), and `lastText` holds the start of Claude's last message.

Event types, in the order a turn produces them: `message_queued`, `message_started`, `claude_session`, `assistant_text`, `tool_use`, `permission_requested`, `permission_resolved`, `tool_result`, `turn_ended`. `turn_ended.outcome` is `success`, `error`, or `interrupted`. Sessions also log `session_created`, `message_cancelled`, `mode_changed`, and `interrupt_requested`.

A bot loop needs three calls:

```sh
HUB=https://<nas-name>.<tailnet>.ts.net
TOKEN=<HUB_BOT_TOKEN>
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"text":"Summarise the README","author":"bot"}' "$HUB/api/sessions/<id>/messages"
curl -s -H "authorization: Bearer $TOKEN" "$HUB/api/sessions/<id>/events?after=0&wait=25"
```

### MCP

`POST /mcp` is a stateless streamable-HTTP MCP endpoint with the same bearer token. Its tools are `list_sessions`, `create_session`, `send_message`, `get_events`, `wait_idle`, `interrupt`, `answer_permission`, and `set_mode`. `wait_idle` waits up to 50 seconds by default (max 600), because many MCP clients time out a tool call after about a minute; call it again while `reached` is false. The token decides the author, as with REST.

The bot must reach the hub over the tailnet. A bot whose tool calls come from a hosted service outside the tailnet cannot reach it.

## Develop

```sh
npm ci
npm run lint
npm test
npm run build
```

`npm test` builds first. Tests start the real hub and the real worker connection code, with a fake turn runner in place of Claude. No test calls Claude. The child-process tests use small node scripts in `test/fixtures` as stand-ins for Claude.

## Run a hub and worker locally

`scripts/bridge.mjs` runs both from one folder that holds `.env`, `worker.config.json`, the hub's `data/`, `logs/` and `run/` (PID files), on Windows and macOS:

```sh
npm run bridge -- init --dir ../bridge-local --port 8790    # writes .env with fresh tokens and worker.config.json
npm run bridge -- start --dir ../bridge-local               # waits until the hub answers and the worker connects
npm run bridge -- status --dir ../bridge-local
npm run bridge -- stop --dir ../bridge-local                # also kills any Claude process the worker left
```

`start` does nothing for a part that is already running. `init` never overwrites a file. Edit `worker.config.json` before `start`. The hub and the worker also take the folder's files directly: `node dist/hub/main.js --env-file <dir>/.env --data-dir <dir>/data` and `node dist/worker/main.js --env-file <dir>/.env --config <dir>/worker.config.json`.
