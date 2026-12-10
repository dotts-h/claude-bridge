# Claude Bridge

Claude Bridge lets a person in a browser and a bot over HTTP drive the same Claude Code session. They take turns, and each sees the other's messages as they arrive.

It has two parts:

- The **hub** is a small Node web app. It serves the web UI, a REST API, an MCP endpoint, and keeps every session's event log on disk. It runs in Docker on a NAS and is reachable only over Tailscale.
- The **worker** runs on the machine that has Claude Code logged in. It opens an outbound websocket to the hub and runs Claude through the Claude Agent SDK. The hub never connects into that machine.

Only one message runs at a time. A message that arrives while Claude is busy waits in the queue, and the UI marks it as queued. Tool permission requests appear in the UI with Allow and Deny buttons, and the bot can answer them through the API. [docs/design.md](docs/design.md) explains the event model and the choices behind it.

## Security model

- Three tokens. The browser uses `HUB_HUMAN_TOKEN`, the bot uses `HUB_BOT_TOKEN`, and the worker uses the worker token. The hub decides who sent a message from the token, so the bot cannot post as the human.
- The worker refuses to start if `ANTHROPIC_API_KEY` is set. Claude runs on the logged-in subscription only, and the worker removes its own tokens from the environment Claude sees.
- The worker runs Claude only in folders under `allowedRoots` that are neither inside nor above a folder in `deniedRoots`, after resolving symlinks and junctions. The working folder is where Claude starts, not a sandbox: in `acceptEdits` mode Claude can still ask to run shell commands, which you approve or deny.
- The worker caps the permission mode at `maxMode` (default `acceptEdits`). The hub and the worker both reject a session that asks for more.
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
3. Copy `worker.config.example.json` to `worker.config.json`. Set `hubUrl` to the hub's tailnet address with `wss://`. List every folder Claude may work in under `allowedRoots`, and the folders it must never enter under `deniedRoots`.
4. Try it in the foreground first:

   ```powershell
   node dist\worker\main.js
   ```

   You should see `connected to hub as <workerId>`. Stop it with Ctrl+C.
5. Register it to start at logon:

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\install-worker.ps1
   ```

   The task is named `ClaudeBridgeWorker` and writes to `worker.log` in the repo folder. To remove it, run `scripts\uninstall-worker.ps1`.

The worker runs the same way on macOS. A launchd entry for it does not exist yet.

## Bot API

Every request needs `Authorization: Bearer <token>`. A missing or wrong token gets `401`.

| Method and path | Body | Result |
| --- | --- | --- |
| `GET /api/sessions` | | Sessions, newest first, with `status`, `queued`, and `pendingPermissions` |
| `POST /api/sessions` | `{ "cwd", "mode"?, "resume"?, "worker"? }` | The new session. `resume` takes a Claude Code session id |
| `GET /api/sessions/:id` | | The session with its `queue` and `pendingPermissions` |
| `GET /api/sessions/:id/events?after=N&wait=S&limit=L` | | Events with `seq > N`. Waits up to `S` seconds (max 25) when there are none |
| `POST /api/sessions/:id/messages` | `{ "text", "author"?, "messageId"? }` | `{ messageId, queued }`. Reusing a `messageId` makes a retry safe. `author` must match the token |
| `POST /api/sessions/:id/interrupt` | | Stops the running turn and cancels queued messages |
| `POST /api/sessions/:id/permissions/:requestId` | `{ "allow": true }` | `409` if already answered |
| `POST /api/sessions/:id/mode` | `{ "mode" }` | Applies from the next turn |
| `GET /api/workers` | | Connected workers with their allowed roots and `maxMode` |

Modes, from most to least restricted, are `plan`, `default`, `acceptEdits`, and `bypassPermissions`.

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

`POST /mcp` is a stateless streamable-HTTP MCP endpoint with the same bearer token. Its tools are `list_sessions`, `create_session`, `send_message`, `get_events`, `interrupt`, `answer_permission`, and `set_mode`. The token decides the author, as with REST.

The bot must reach the hub over the tailnet. A bot whose tool calls come from a hosted service outside the tailnet cannot reach it.

## Develop

```sh
npm ci
npm run lint
npm test
npm run build
```

Tests start the real hub and the real worker connection code, with a fake turn runner in place of Claude. No test calls Claude.

To run both parts locally, fill in `.env` from `.env.example`, then run `npm run hub` and `npm run worker` in two terminals. The UI is at `http://127.0.0.1:8787`.
