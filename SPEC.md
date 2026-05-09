# Codex ↔ Telegram VS Code Proxy Specification

## 0. Intent

Build a Telegram remote-control surface for the *actual* VS Code Codex session, without using a separate OpenAI API bot and without spawning an unrelated Codex thread.

The proxy interposes on the local Codex CLI/app-server process that the VS Code extension already launches. The proxy forwards traffic transparently while observing thread/turn IDs, assistant events, approval requests, and the current runtime state. Telegram replies are injected as app-server JSON-RPC requests into the same process.

## 1. Non-goals

- Do not automate keyboard/mouse input.
- Do not scrape or mutate VS Code webview DOM.
- Do not edit Codex session JSONL files as a control channel.
- Do not call the OpenAI API directly.
- Do not expose Codex app-server or proxy IPC to the public internet.

## 2. External facts the design relies on

The OpenAI Codex IDE setting `chatgpt.cliExecutable` exists and can point the extension to a specific Codex CLI executable path, but is marked development-only and may make parts of the extension behave unexpectedly.

The Codex IDE extension uses the Codex CLI, while app-server is a JSON-RPC-style local server used for rich clients. The app-server supports stdio by default, an initialize/initialized handshake, thread start/resume/list/read, turn/start, turn/steer, turn/interrupt, item and turn notifications, approvals, and source-kind filters including `vscode`.

Codex CLI/IDE can authenticate either with ChatGPT or an API key. With ChatGPT auth, usage follows ChatGPT subscription/workspace rules; with API key auth, usage is billed through the OpenAI Platform. The CLI and IDE extension share cached login details.

Telegram Bot API supports HTTP long polling with `getUpdates`, callbacks via `callback_query`, and text output via `sendMessage`.

## 3. Architecture

```text
Telegram user
   ⇄ Telegram Bot API
codex-teleproxy-daemon
   ⇄ localhost JSONL IPC
codex-teleproxy shim, launched by VS Code as chatgpt.cliExecutable
   ⇄ stdio JSONL / JSON-RPC
real codex app-server
   ⇄ OpenAI/Codex auth/session machinery
VS Code Codex UI
```

The daemon/shim split prevents multiple VS Code windows from each running their own Telegram poller. Each VS Code-launched proxy connects to a single local daemon.

## 4. Components

### 4.1 Proxy shim

Responsibilities:

- Spawn the real Codex CLI with the same argv VS Code supplied.
- Proxy VS Code stdin to real Codex stdin.
- Proxy real Codex stdout to VS Code stdout.
- Proxy real Codex stderr to VS Code stderr.
- Parse line-delimited JSON messages without breaking raw pass-through.
- Track request IDs originated by VS Code.
- Track request IDs originated by the proxy.
- Track server-initiated request IDs, especially approval requests.
- Send extracted state/events to the daemon.
- Accept daemon commands and inject JSON-RPC requests/responses into the real app-server.

The shim must be fail-open. If Telegram/daemon is down, VS Code Codex should still work normally.

### 4.2 Telegram daemon

Responsibilities:

- Poll Telegram or accept webhooks.
- Enforce allowed Telegram user IDs.
- Maintain connected proxy instances.
- Select target proxy/thread.
- Format Codex assistant deltas, turn completion, errors, command summaries, and approvals for Telegram.
- Convert Telegram text to proxy commands:
  - active turn -> `turn/steer`
  - idle loaded thread -> `turn/start`
  - approval button -> JSON-RPC response to pending server request
  - interrupt command -> `turn/interrupt`

### 4.3 Local IPC

Use `127.0.0.1` TCP JSONL for cross-platform MVP. Upgrade to Unix domain sockets/named pipes plus token auth later.

Messages:

```ts
type DaemonEvent =
  | { type: "hello"; state: ProxyState }
  | { type: "state"; state: Partial<ProxyState> & { instanceId: string } }
  | { type: "codex-notification"; instanceId: string; message: JsonRpcMessage }
  | { type: "approval-request"; instanceId: string; requestId: JsonRpcId; method: string; params: any }
  | { type: "proxy-result"; instanceId: string; requestId: JsonRpcId; result?: any; error?: any }
  | { type: "proxy-error"; instanceId: string; message: string; details?: any };

type DaemonCommand =
  | { type: "inject"; instanceId: string; mode: "auto" | "steer" | "start"; text: string }
  | { type: "approval-decision"; instanceId: string; requestId: JsonRpcId; decision: any }
  | { type: "interrupt"; instanceId: string }
  | { type: "ping" };
```

## 5. JSON-RPC pass-through rules

### 5.1 Client → server

When VS Code sends a request:

```json
{ "method": "turn/start", "id": 12, "params": { "threadId": "thr_123", "input": [{ "type": "text", "text": "..." }] } }
```

Proxy actions:

1. Record `id -> method` in `vscodeRequests`.
2. Infer state from params.
3. Forward raw JSONL to real Codex.

When VS Code sends a response to a server-initiated request:

1. If Telegram has already answered that server request ID, swallow VS Code's late response.
2. Otherwise forward to Codex and mark request resolved.

### 5.2 Server → client

When real Codex sends a response:

1. If the ID belongs to `proxyRequests`, consume it and notify daemon.
2. Otherwise infer state and forward raw JSONL to VS Code.

When real Codex sends a notification:

1. Infer state.
2. Notify daemon.
3. Forward raw JSONL to VS Code.

When real Codex sends a server-initiated request:

1. Record pending server request.
2. If it is an approval/user-input/tool-call request, notify daemon.
3. Forward it to VS Code as usual.
4. Race VS Code and Telegram. First valid response wins.

## 6. State model

```ts
interface ProxyState {
  instanceId: string;
  pid: number;
  argv: string[];
  cwd: string;
  connectedAt: number;
  currentThreadId?: string;
  activeTurnId?: string;
  active?: boolean;
  waitingOnApproval?: boolean;
  lastAssistantText?: string;
}
```

State sources:

- `thread/start`, `thread/resume`, `thread/fork` responses give thread IDs.
- `turn/start` responses give turn IDs.
- `turn/started` notifications give turn IDs.
- `turn/completed` clears active turn.
- `thread/status/changed` tells whether a thread is active and whether it is waiting on approval.
- Approval request payloads include `threadId` and `turnId`.

## 7. Injection

### 7.1 Active turn steering

If a Telegram message arrives while the target thread has an active turn and known `activeTurnId`, inject:

```json
{
  "method": "turn/steer",
  "id": "tg-1",
  "params": {
    "threadId": "thr_123",
    "expectedTurnId": "turn_456",
    "input": [{ "type": "text", "text": "Telegram from mobile: check middleware first" }]
  }
}
```

The response is consumed by the proxy, while resulting notifications are still forwarded to VS Code.

### 7.2 Idle thread follow-up

If no active turn exists but a current thread is loaded:

```json
{
  "method": "turn/start",
  "id": "tg-2",
  "params": {
    "threadId": "thr_123",
    "input": [{ "type": "text", "text": "Telegram from mobile: continue with regression tests" }]
  }
}
```

This should append to the same loaded thread because it is sent into the same app-server process VS Code is using.

### 7.3 Interrupt

```json
{
  "method": "turn/interrupt",
  "id": "tg-3",
  "params": { "threadId": "thr_123", "turnId": "turn_456" }
}
```

## 8. Approval relay

Codex app-server can send server-initiated approval requests such as:

- `item/commandExecution/requestApproval`
- `item/fileChange/requestApproval`
- `tool/requestUserInput`
- experimental dynamic tool calls

The proxy forwards them to VS Code and also sends a Telegram approval message with buttons:

```text
Accept | Accept for session | Decline | Cancel
```

Important unknown: the docs describe the approval decisions but do not show the full JSON-RPC response envelope. The proxy must trace the response shape produced by VS Code and then mirror it exactly. The scaffold currently sends:

```json
{ "id": 123, "result": "accept" }
```

but this may need to become, for example:

```json
{ "id": 123, "result": { "decision": "accept" } }
```

or another shape. First dev task: capture actual VS Code approval response and update `approvalDecisionFor()`.

## 9. Telegram UX

Commands:

```text
/status       list connected proxy instances and active thread/turn state
/select ID    choose a VS Code/Codex instance
/steer TEXT   force turn/steer
/startturn TEXT force turn/start
/interrupt    cancel active turn
/help          command help
```

Plain text defaults to auto mode:

- active turn + known turn ID -> `turn/steer`
- otherwise -> `turn/start`

Approval requests use inline keyboard callbacks.

## 10. Logging and protocol discovery

Log all parsed messages to `~/.codex-teleproxy/logs`:

- `client.to.server`
- `server.to.client`
- `daemon.inject`
- `daemon.approvalDecision`
- `proxy.response`
- parse errors and raw lines

Add a redaction layer before serious use:

- API keys
- bearer tokens
- auth headers
- `.env` values
- private file contents
- long command output

The logs are essential for discovering exact VS Code behavior and approval response shapes.

## 11. Failure modes

- Real Codex binary path wrong: proxy exits and VS Code Codex fails to start.
- Daemon not running: proxy should still pass through all Codex traffic.
- Telegram offline: VS Code remains authoritative.
- Approval race: first valid response wins; late response is swallowed.
- Proxy injection rejected by app-server: report error to Telegram; do not block VS Code.
- Protocol changes: transparent pass-through still works if parsing fails, but Telegram features may degrade.
- Multiple VS Code windows: daemon target selection matters; default to most recent, allow `/select`.

## 12. Security posture

- Keep daemon IPC on loopback only.
- Add shared-secret authentication to IPC before running long-term.
- Allowlist Telegram user IDs.
- Do not allow Telegram groups unless you really want that attack surface.
- Never store Telegram token in repo.
- Do not use `OPENAI_API_KEY` for this design.
- Prefer ChatGPT login for Codex, so usage stays on your Codex/ChatGPT subscription path.
- Keep Codex sandbox/approval settings conservative.
- Make all destructive approvals explicit.

## 13. MVP implementation plan

### Phase 0: Observe

1. Set up proxy as `chatgpt.cliExecutable`.
2. Verify VS Code launches the proxy with `app-server` args.
3. Confirm JSONL traffic flows and VS Code UI still works.
4. Capture initialize/thread/turn/event messages.

Exit criteria: VS Code Codex works exactly as before with proxy pass-through.

### Phase 1: Telegram receive-only

1. Run daemon with Telegram polling.
2. Show `/status` from proxy state.
3. Stream `item/agentMessage/delta` in batched chunks.
4. Send `turn/completed` messages.

Exit criteria: phone receives live Codex output from VS Code thread.

### Phase 2: Active steering

1. Implement `/steer` -> `turn/steer`.
2. Implement plain text auto-steer if active.
3. Swallow proxy-owned request responses.
4. Confirm VS Code UI updates from the resulting notifications.

Exit criteria: Telegram can steer an active VS Code Codex turn.

### Phase 3: Idle follow-up

1. Implement plain text `turn/start` when idle.
2. Verify same VS Code panel updates.
3. Verify conversation history is preserved.

Exit criteria: Telegram can start the next turn in the same VS Code-loaded thread.

### Phase 4: Approval bridge

1. Capture VS Code approval response shapes.
2. Update approval mapper.
3. Add Telegram approval buttons.
4. Implement race: VS Code and Telegram first response wins.

Exit criteria: phone can approve/decline command and file-change approvals.

### Phase 5: Hardening

1. IPC auth token.
2. Redaction.
3. Tests with fake app-server.
4. Message chunking and rate limiting.
5. Persistent daemon state.
6. Multi-window routing.

## 14. Test harness

Create a fake app-server that echoes JSON-RPC:

- Accepts initialize/initialized.
- Responds to thread/start.
- Responds to turn/start and emits turn/started, item/agentMessage/delta, turn/completed.
- Emits fake approval requests.

Use it to verify the proxy before putting it between VS Code and real Codex.

## 15. Open questions

1. What exact argv does VS Code pass through `chatgpt.cliExecutable` on your platform?
2. Does the extension always use stdio app-server, or can it use another subcommand in some flows?
3. What exact JSON-RPC result shape does VS Code send for each approval class?
4. Does VS Code UI reliably render notifications produced by proxy-injected `turn/start`?
5. Does `turn/steer` while VS Code owns the turn create any client-side UI edge cases?
6. Do string request IDs from proxy ever collide/confuse the extension? They should not, but test.

## 16. Source notes

- Codex IDE settings: `chatgpt.cliExecutable`, extension uses CLI.
- Codex app-server: stdio/WebSocket, initialize/initialized, thread and turn APIs, events, approvals.
- Codex authentication: ChatGPT login vs API key billing, shared cached login.
- Telegram Bot API: long polling, callback queries, sendMessage limits.
