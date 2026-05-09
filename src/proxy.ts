#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { JsonlReader, writeJsonl } from "./common/jsonl.js";
import { DaemonCommand, DaemonEvent, isRequest, isResponse, JsonRpcId, JsonRpcMessage, ProxyState } from "./common/types.js";
import { Logger } from "./common/log.js";

const log = new Logger("proxy");
const instanceId = crypto.randomUUID();
const argv = process.argv.slice(2);
const defaultDaemonHost = process.env.TELEPROXY_DEFAULT_HOST || "127.0.0.1";
const host = process.env.TELEPROXY_HOST || defaultDaemonHost;
const port = Number(process.env.TELEPROXY_PORT || 47873);
const codexQueueDelayMs = Number(process.env.TELEPROXY_CODEX_QUEUE_DELAY_MS || 500);
const requestedRealCodex = process.env.CODEX_REAL_CLI?.trim() || "codex";

const state: ProxyState = {
  instanceId,
  pid: process.pid,
  argv,
  cwd: process.cwd(),
  connectedAt: Date.now(),
};

const vscodeRequests = new Map<JsonRpcId, string>();
const vscodeRequestParams = new Map<JsonRpcId, any>();
const vscodeRequestMessages = new Map<JsonRpcId, JsonRpcMessage>();
const vscodeRequestRetries = new Map<JsonRpcId, number>();
const proxyRequests = new Map<JsonRpcId, string>();
const serverRequests = new Map<JsonRpcId, { method: string; params: any; answeredByTelegram?: boolean }>();
let proxySeq = 0;
let daemon: net.Socket | null = null;
let daemonReconnectTimer: NodeJS.Timeout | undefined;
let spawnRetryUsed = false;
let lastSshTunnelStartAttempt = 0;
let daemonReconnectDelayMs = 1_000;
let daemonBackpressureDrops = 0;
let telegramRequestQueueTimer: NodeJS.Timeout | undefined;
let lastTelegramRequestAt = 0;
const telegramRequestQueue: JsonRpcMessage[] = [];

function envFlag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function shouldBypassTeleproxy(): boolean {
  return envFlag("TELEPROXY_BYPASS")
    || envFlag("TELEPROXY_DISABLED")
    || fs.existsSync(path.join(os.homedir(), ".codex-teleproxy", "vscode-bypass.enabled"))
    || fs.existsSync(path.join(path.dirname(process.argv[1] || ""), "teleproxy.disabled"));
}

function compareVersions(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const delta = (a[i] || 0) - (b[i] || 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

function extensionVersion(dirName: string): number[] {
  const match = /^openai\.chatgpt-(\d+(?:\.\d+)*)-win32-x64$/.exec(dirName);
  return match ? match[1].split(".").map((part) => Number(part) || 0) : [];
}

function findBundledCodexCandidates(): string[] {
  if (process.platform !== "win32") return [];
  const extensionsDir = path.join(os.homedir(), ".vscode", "extensions");
  try {
    return fs.readdirSync(extensionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^openai\.chatgpt-\d+(?:\.\d+)*-win32-x64$/.test(entry.name))
      .map((entry) => {
        const dir = path.join(extensionsDir, entry.name);
        return {
          codex: path.join(dir, "bin", "windows-x86_64", "codex.exe"),
          mtimeMs: fs.statSync(dir).mtimeMs,
          version: extensionVersion(entry.name),
        };
      })
      .filter((candidate) => fs.existsSync(candidate.codex))
      .sort((a, b) => compareVersions(b.version, a.version) || b.mtimeMs - a.mtimeMs)
      .map((candidate) => candidate.codex);
  } catch (err: any) {
    log.line("real.discovery.error", { message: err?.message || String(err) });
    return [];
  }
}

function resolveRealCodex(preferred: string): string {
  if (preferred && fs.existsSync(preferred)) return preferred;

  const candidates = findBundledCodexCandidates();
  if (candidates.length > 0 && (preferred === "codex" || preferred.includes("openai.chatgpt") || path.isAbsolute(preferred))) {
    log.line("real.discovery.selected", { requested: preferred, selected: candidates[0] });
    return candidates[0];
  }

  return preferred || "codex";
}

function nextProxyId(prefix = "tg"): string {
  return `${prefix}-${process.pid}-${++proxySeq}`;
}

function shouldAutostartSshTunnel(): boolean {
  return process.env.TELEPROXY_SSH_AUTOSTART === "1" && (host === "127.0.0.1" || host === "localhost");
}

function maybeStartSshTunnel(reason: string): void {
  if (!shouldAutostartSshTunnel()) return;
  const now = Date.now();
  if (now - lastSshTunnelStartAttempt < 30_000) return;
  lastSshTunnelStartAttempt = now;

  const sshExe = process.env.TELEPROXY_SSH_EXE || (process.platform === "win32" ? "ssh.exe" : "ssh");
  const sshHost = process.env.TELEPROXY_SSH_HOST?.trim();
  if (!sshHost) {
    log.line("sshTunnel.startSkipped", { reason, message: "TELEPROXY_SSH_HOST is required when TELEPROXY_SSH_AUTOSTART=1" });
    return;
  }
  const remotePort = Number(process.env.TELEPROXY_SSH_REMOTE_PORT || port);
  const controlPort = Number(process.env.TELEPROXY_CONTROL_PORT || port + 1);
  const remoteControlPort = Number(process.env.TELEPROXY_SSH_REMOTE_CONTROL_PORT || controlPort);
  const args = [
    "-N",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=30",
    "-L", `${port}:127.0.0.1:${remotePort}`,
    "-L", `${controlPort}:127.0.0.1:${remoteControlPort}`,
    sshHost,
  ];
  try {
    const child = spawn(sshExe, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    log.line("sshTunnel.start", { reason, sshExe, sshHost, localPort: port, controlPort, remotePort, remoteControlPort });
  } catch (err: any) {
    log.line("sshTunnel.startError", { reason, sshExe, sshHost, message: err?.message || String(err) });
  }
}

function notifyDaemon(evt: DaemonEvent): void {
  if (!daemon || daemon.destroyed) return;
  if (daemon.writableNeedDrain && isDroppableDaemonEvent(evt)) {
    daemonBackpressureDrops++;
    if (daemonBackpressureDrops === 1 || daemonBackpressureDrops % 100 === 0) {
      log.line("daemon.eventDropped", {
        dropped: daemonBackpressureDrops,
        eventType: evt.type,
        method: evt.type === "codex-notification" ? evt.message.method : undefined,
      });
    }
    return;
  }
  writeJsonl(daemon, evt);
}

function updateState(patch: Partial<ProxyState>): void {
  Object.assign(state, patch);
  notifyDaemon({ type: "state", state: { instanceId, ...patch } });
}

function workspaceCwdFromParams(params: any): string | undefined {
  const cwd = params?.workspaceCwd ?? params?.cwd ?? params?.workingDirectory ?? params?.item?.cwd;
  return typeof cwd === "string" && cwd.trim() ? cwd.trim() : undefined;
}

function updateWorkspaceFromParams(params: any): void {
  const workspaceCwd = workspaceCwdFromParams(params);
  if (workspaceCwd && workspaceCwd !== state.workspaceCwd) updateState({ workspaceCwd });
}

function modelStateFromParams(params: any): Partial<ProxyState> {
  const settings = params?.collaborationMode?.settings || {};
  const model = params?.model ?? params?.turn?.model ?? settings.model;
  const effort = params?.effort ?? params?.reasoningEffort ?? params?.turn?.effort ?? params?.turn?.reasoningEffort ?? settings.reasoning_effort;
  const patch: Partial<ProxyState> = {};
  if (typeof model === "string" && model.trim()) patch.currentModel = model.trim();
  if (typeof effort === "string" && effort.trim()) patch.currentEffort = effort.trim();
  return patch;
}

function modelStateFromResult(result: any): Partial<ProxyState> {
  const root = result?.thread || result?.turn || result || {};
  const model = result?.model ?? root?.model;
  const effort = result?.reasoningEffort ?? result?.effort ?? root?.reasoningEffort ?? root?.effort;
  const patch: Partial<ProxyState> = {};
  if (typeof model === "string" && model.trim()) patch.currentModel = model.trim();
  if (typeof effort === "string" && effort.trim()) patch.currentEffort = effort.trim();
  return patch;
}

function threadStateFromResult(result: any): Partial<ProxyState> {
  const thread = result?.thread || result;
  const patch: Partial<ProxyState> = {};
  if (typeof thread?.id === "string" && thread.id.trim()) patch.currentThreadId = thread.id.trim();
  const name = typeof thread?.name === "string" && thread.name.trim()
    ? thread.name.trim()
    : typeof thread?.preview === "string" && thread.preview.trim()
      ? thread.preview.trim().split(/\r?\n/)[0].slice(0, 96)
      : undefined;
  if (name) patch.currentThreadName = name;
  return patch;
}

function connectDaemon(): void {
  maybeStartSshTunnel("connectDaemon");
  if (daemonReconnectTimer) {
    clearTimeout(daemonReconnectTimer);
    daemonReconnectTimer = undefined;
  }
  const sock = net.connect({ host, port });
  const connectTimeout = setTimeout(() => {
    log.line("daemon.timeout", { host, port, instanceId });
    sock.destroy(new Error(`daemon connection timed out after 15000ms`));
  }, 15_000);

  sock.once("connect", () => {
    clearTimeout(connectTimeout);
    daemon = sock;
    daemonReconnectDelayMs = 1_000;
    sock.setKeepAlive(true, 30_000);
    writeJsonl(sock, { type: "hello", state } satisfies DaemonEvent);
    log.line("daemon.connected", { host, port, instanceId });
  });
  sock.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "ECONNREFUSED" || err.code === "ECONNRESET" || err.code === "ETIMEDOUT") {
      maybeStartSshTunnel(`daemon.${err.code}`);
    }
    log.line("daemon.error", { message: err.message });
  });
  sock.on("close", () => {
    clearTimeout(connectTimeout);
    if (daemon === sock) daemon = null;
    log.line("daemon.closed");
    scheduleDaemonReconnect();
  });
  sock.on("drain", () => {
    if (daemonBackpressureDrops > 0) {
      log.line("daemon.backpressureRecovered", { dropped: daemonBackpressureDrops });
      daemonBackpressureDrops = 0;
    }
  });
  const reader = new JsonlReader(sock, "daemon");
  reader.on("message", (msg: DaemonCommand) => handleDaemonCommand(msg));
  reader.on("error", (err) => log.line("daemon.readerError", { message: err.message }));
}

function isDroppableDaemonEvent(evt: DaemonEvent): boolean {
  if (evt.type !== "codex-notification") return false;
  return evt.message.method === "item/agentMessage/delta"
    || evt.message.method === "item/commandExecution/outputDelta"
    || evt.message.method === "thread/tokenUsage/updated"
    || evt.message.method === "account/rateLimits/updated";
}

function scheduleDaemonReconnect(): void {
  if (daemon || daemonReconnectTimer) return;
  const delayMs = daemonReconnectDelayMs + Math.floor(Math.random() * Math.min(1_000, daemonReconnectDelayMs));
  daemonReconnectDelayMs = Math.min(30_000, Math.ceil(daemonReconnectDelayMs * 1.8));
  daemonReconnectTimer = setTimeout(() => {
    daemonReconnectTimer = undefined;
    connectDaemon();
  }, delayMs);
  log.line("daemon.reconnectScheduled", { delayMs, nextDelayMs: daemonReconnectDelayMs, host, port });
}

function inferStateFromClient(msg: JsonRpcMessage): void {
  if (!msg.method) return;
  const p = msg.params || {};
  updateWorkspaceFromParams(p);
  const optimisticThreadMethods = new Set(["thread/start", "thread/resume", "thread/fork", "thread/read"]);
  if (typeof p.threadId === "string" && !optimisticThreadMethods.has(msg.method)) updateState({ currentThreadId: p.threadId });
  const modelPatch = modelStateFromParams(p);
  if (msg.method === "turn/start") updateState({ active: true, activeTurnId: undefined, ...modelPatch });
  else if (Object.keys(modelPatch).length > 0) updateState(modelPatch);
  if (msg.method === "turn/steer") updateState({ active: true });
  if (msg.method === "turn/interrupt") updateState({ active: false });
}

function inferStateFromServer(msg: JsonRpcMessage): void {
  if (isResponse(msg)) {
    const reqMethod = vscodeRequests.get(msg.id!);
    if (reqMethod === "thread/start" || reqMethod === "thread/resume" || reqMethod === "thread/fork" || reqMethod === "thread/read") {
      updateState({ ...threadStateFromResult(msg.result), ...modelStateFromResult(msg.result) });
    }
    if (reqMethod === "turn/start" || reqMethod === "review/start") {
      const id = msg.result?.turn?.id;
      updateState({ ...(typeof id === "string" ? { activeTurnId: id } : {}), active: true, ...modelStateFromResult(msg.result) });
    }
    return;
  }

  if (!msg.method) return;
  const p = msg.params || {};
  updateWorkspaceFromParams(p);
  if (msg.method === "thread/started" && typeof p.thread?.id === "string") updateState({ currentThreadId: p.thread.id });
  if (msg.method === "turn/started" && typeof p.turn?.id === "string") {
    updateState({
      ...(typeof p.threadId === "string" ? { currentThreadId: p.threadId } : {}),
      activeTurnId: p.turn.id,
      active: true,
      ...modelStateFromParams(p),
    });
  }
  if (msg.method === "turn/completed" && typeof p.turn?.id === "string") {
    updateState({
      ...(typeof p.threadId === "string" && p.threadId === state.currentThreadId ? { currentThreadId: p.threadId } : {}),
      activeTurnId: undefined,
      active: false,
      waitingOnApproval: false,
    });
  }
  if (msg.method === "thread/status/changed") {
    const flags = p.status?.activeFlags || [];
    if (!p.threadId || p.threadId === state.currentThreadId) {
      updateState({
        active: p.status?.type === "active",
        waitingOnApproval: Array.isArray(flags) && flags.includes("waitingOnApproval"),
      });
    }
  }
  if (msg.method === "thread/name/updated") {
    if (!p.threadId || p.threadId === state.currentThreadId) {
      updateState({
        currentThreadName: typeof p.threadName === "string" ? p.threadName : state.currentThreadName,
      });
    }
  }
  if (msg.method === "item/agentMessage/delta") {
    const text = p.delta || p.text || "";
    if (typeof text === "string" && text) {
      updateState({ lastAssistantText: (state.lastAssistantText || "") + text });
    }
  }
}

function writeToCodex(msg: unknown): void {
  writeJsonl(real.stdin!, msg);
}

function drainTelegramRequestQueue(): void {
  if (telegramRequestQueueTimer) {
    clearTimeout(telegramRequestQueueTimer);
    telegramRequestQueueTimer = undefined;
  }
  if (telegramRequestQueue.length === 0) return;

  const now = Date.now();
  const waitMs = Math.max(0, codexQueueDelayMs - (now - lastTelegramRequestAt));
  if (waitMs > 0) {
    telegramRequestQueueTimer = setTimeout(drainTelegramRequestQueue, waitMs);
    return;
  }

  const msg = telegramRequestQueue.shift()!;
  lastTelegramRequestAt = Date.now();
  log.line("telegram.queue.sent", {
    id: msg.id,
    method: msg.method,
    remaining: telegramRequestQueue.length,
  });
  writeToCodex(msg);

  if (telegramRequestQueue.length > 0) {
    telegramRequestQueueTimer = setTimeout(drainTelegramRequestQueue, codexQueueDelayMs);
  }
}

function sendTelegramRequestToCodex(msg: JsonRpcMessage): void {
  telegramRequestQueue.push(msg);
  log.line("telegram.queue.enqueued", {
    id: msg.id,
    method: msg.method,
    depth: telegramRequestQueue.length,
  });
  drainTelegramRequestQueue();
}

function sendToCodex(msg: unknown): void {
  const rpc = msg as JsonRpcMessage;
  writeToCodex(msg);
}

function handleClientMessage(msg: JsonRpcMessage, raw: string): void {
  log.line("client.to.server", msg);

  // A response to a server-initiated request. If Telegram already answered, swallow the VS Code response.
  if (isResponse(msg) && serverRequests.has(msg.id!)) {
    const pending = serverRequests.get(msg.id!)!;
    if (pending.answeredByTelegram) {
      log.line("client.response.swallowed", { id: msg.id, method: pending.method });
      return;
    }
    serverRequests.delete(msg.id!);
  }

  if (isRequest(msg)) {
    vscodeRequests.set(msg.id!, msg.method!);
    vscodeRequestParams.set(msg.id!, msg.params);
    vscodeRequestMessages.set(msg.id!, msg);
    vscodeRequestRetries.set(msg.id!, 0);
    inferStateFromClient(msg);
  }
  if (isRequest(msg)) writeToCodex(msg);
  else real.stdin!.write(`${raw}\n`);
}

function isServerOverloaded(msg: JsonRpcMessage): boolean {
  return msg.error?.code === -32001 && typeof msg.error?.message === "string" && /server overloaded/i.test(msg.error.message);
}

function maybeRetryVscodeRequest(msg: JsonRpcMessage): boolean {
  if (!isResponse(msg) || msg.id === undefined || !isServerOverloaded(msg)) return false;
  if (vscodeRequests.get(msg.id) !== "getAuthStatus") return false;
  const original = vscodeRequestMessages.get(msg.id);
  if (!original) return false;

  const retries = vscodeRequestRetries.get(msg.id) || 0;
  if (retries >= 5) return false;

  const nextRetries = retries + 1;
  vscodeRequestRetries.set(msg.id, nextRetries);
  const delayMs = Math.min(15000, 750 * 2 ** (nextRetries - 1));
    log.line("client.retry", { id: msg.id, method: "getAuthStatus", retry: nextRetries, delayMs, error: msg.error });
  setTimeout(() => {
    if (!vscodeRequestMessages.has(msg.id!)) return;
    writeToCodex(original);
  }, delayMs);
  return true;
}

function handleServerMessage(msg: JsonRpcMessage, raw: string): void {
  log.line("server.to.client", msg);
  inferStateFromServer(msg);

  // Response to proxy's own injected request. Do not forward to VS Code; VS Code did not ask for it.
  if (isResponse(msg) && proxyRequests.has(msg.id!)) {
    const method = proxyRequests.get(msg.id!)!;
    proxyRequests.delete(msg.id!);
    notifyDaemon({ type: "proxy-result", instanceId, requestId: msg.id!, result: msg.result, error: msg.error });
    log.line("proxy.response", { id: msg.id, method, result: msg.result, error: msg.error });
    return;
  }

  if (maybeRetryVscodeRequest(msg)) return;

  if (isResponse(msg)) {
    notifyDaemon({
      type: "codex-response",
      instanceId,
      requestId: msg.id!,
      requestMethod: vscodeRequests.get(msg.id!),
      requestParams: vscodeRequestParams.get(msg.id!),
      message: msg,
    });
    vscodeRequests.delete(msg.id!);
    vscodeRequestParams.delete(msg.id!);
    vscodeRequestMessages.delete(msg.id!);
    vscodeRequestRetries.delete(msg.id!);
  }

  // Server-initiated request to the client: approvals, tool input, dynamic tool calls.
  if (isRequest(msg)) {
    serverRequests.set(msg.id!, { method: msg.method!, params: msg.params });
    if (msg.method!.includes("requestApproval") || msg.method === "tool/requestUserInput" || msg.method === "item/tool/call") {
      updateState({ waitingOnApproval: true, currentThreadId: msg.params?.threadId || state.currentThreadId, activeTurnId: msg.params?.turnId || state.activeTurnId });
      notifyDaemon({ type: "approval-request", instanceId, requestId: msg.id!, method: msg.method!, params: msg.params });
    }
  }

  if (msg.method) notifyDaemon({ type: "codex-notification", instanceId, message: msg });
  process.stdout.write(`${raw}\n`);
}

function handleDaemonCommand(cmd: DaemonCommand): void {
  if (cmd.type === "ping") return;
  if (cmd.instanceId !== instanceId) return;

  if (cmd.type === "inject") {
    const threadId = state.currentThreadId;
    if (!threadId) {
      notifyDaemon({ type: "proxy-error", instanceId, message: "No current threadId known yet." });
      return;
    }
    const id = nextProxyId(cmd.mode);
    const shouldSteer = cmd.mode === "steer" || (cmd.mode === "auto" && state.active && state.activeTurnId);
    const method = shouldSteer ? "turn/steer" : "turn/start";
    const params: any = shouldSteer
      ? { threadId, expectedTurnId: state.activeTurnId, input: [{ type: "text", text: cmd.text }] }
      : { threadId, input: [{ type: "text", text: cmd.text }] };
    proxyRequests.set(id, method);
    sendTelegramRequestToCodex({ method, id, params });
    log.line("daemon.inject", { id, method, params });
    return;
  }

  if (cmd.type === "rpc-request") {
    const id = cmd.requestId ?? nextProxyId("rpc");
    proxyRequests.set(id, cmd.method);
    sendTelegramRequestToCodex({ method: cmd.method, id, params: cmd.params ?? {} });
    log.line("daemon.rpcRequest", { id, method: cmd.method, params: cmd.params });
    return;
  }

  if (cmd.type === "approval-decision") {
    const pending = serverRequests.get(cmd.requestId);
    if (!pending) {
      notifyDaemon({ type: "proxy-error", instanceId, message: "Approval request no longer pending.", details: { requestId: cmd.requestId } });
      return;
    }
    pending.answeredByTelegram = true;
    // WARNING: response shape may need to be learned from VS Code traces. This default is intentionally simple.
    sendToCodex({ id: cmd.requestId, result: cmd.decision });
    updateState({ waitingOnApproval: false });
    log.line("daemon.approvalDecision", { id: cmd.requestId, decision: cmd.decision });
    return;
  }

  if (cmd.type === "interrupt") {
    if (!state.currentThreadId || !state.activeTurnId) return;
    const id = nextProxyId("interrupt");
    proxyRequests.set(id, "turn/interrupt");
    sendTelegramRequestToCodex({ method: "turn/interrupt", id, params: { threadId: state.currentThreadId, turnId: state.activeTurnId } });
  }
}

let real: ReturnType<typeof spawn>;

function startRealCodex(realCodex: string): ReturnType<typeof spawn> {
  log.line("real.spawn", { realCodex, argv });
  const child = spawn(realCodex, argv, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, CODEX_REAL_CLI: realCodex },
  });

  child.on("exit", (code, signal) => {
    log.line("real.exit", { code, signal });
    process.exit(code ?? 1);
  });
  child.on("error", (err: NodeJS.ErrnoException) => {
    log.line("real.error", { realCodex, code: err.code, message: err.message });

    if (!spawnRetryUsed && (err.code === "ENOENT" || err.code === "EINVAL")) {
      spawnRetryUsed = true;
      const retry = findBundledCodexCandidates().find((candidate) => candidate !== realCodex);
      if (retry) {
        log.line("real.spawn.retry", { failed: realCodex, retry });
        real = startRealCodex(retry);
        return;
      }
    }

    console.error(`[codex-teleproxy] failed to spawn real Codex CLI '${realCodex}': ${err.message}`);
    process.exit(1);
  });
  child.stderr!.on("data", (chunk) => {
    log.line("real.stderr", chunk.toString());
    process.stderr.write(chunk);
  });

  const serverReader = new JsonlReader(child.stdout!, "codex-stdout");
  serverReader.on("message", (msg, raw) => handleServerMessage(msg, raw));
  serverReader.on("raw", (line) => process.stdout.write(`${line}\n`));
  serverReader.on("parse-error", (e) => log.line("server.parseError", e));

  return child;
}

function startDirectCodex(realCodex: string): void {
  console.error("[codex-teleproxy] bypass enabled; starting Codex directly.");
  const child = spawn(realCodex, argv, {
    stdio: "inherit",
    env: { ...process.env, CODEX_REAL_CLI: realCodex },
  });
  child.on("exit", (code, signal) => {
    log.line("direct.exit", { code, signal });
    process.exit(code ?? 1);
  });
  child.on("error", (err: NodeJS.ErrnoException) => {
    log.line("direct.error", { realCodex, code: err.code, message: err.message });
    console.error(`[codex-teleproxy] failed to spawn direct Codex CLI '${realCodex}': ${err.message}`);
    process.exit(1);
  });
}

const resolvedRealCodex = resolveRealCodex(requestedRealCodex);
if (shouldBypassTeleproxy()) {
  startDirectCodex(resolvedRealCodex);
} else {
  connectDaemon();
  real = startRealCodex(resolvedRealCodex);

  const clientReader = new JsonlReader(process.stdin, "vscode-stdin");
  clientReader.on("message", (msg, raw) => handleClientMessage(msg, raw));
  clientReader.on("raw", (line) => real.stdin!.write(`${line}\n`));
  clientReader.on("parse-error", (e) => log.line("client.parseError", e));
  clientReader.on("end", () => real.stdin!.end());
}
