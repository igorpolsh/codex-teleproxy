#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { JsonlReader, writeJsonl } from "./common/jsonl.js";
import { DaemonCommand, DaemonEvent, JsonRpcId, ProxyState } from "./common/types.js";
import { Logger } from "./common/log.js";
import { extractLocalFileLinks, formatEventForTelegram, markdownToTelegramHtml, TelegramBot } from "./telegram.js";

const log = new Logger("daemon");
const host = process.env.TELEPROXY_HOST || "127.0.0.1";
const port = Number(process.env.TELEPROXY_PORT || 47873);
const controlPort = Number(process.env.TELEPROXY_CONTROL_PORT || port + 1);
const defaultProxyCommandQueueDelayMs = Number(process.env.TELEPROXY_CODEX_QUEUE_DELAY_MS || 500);
const token = process.env.TELEGRAM_BOT_TOKEN;
const allowed = new Set((process.env.TELEGRAM_ALLOWED_USER_IDS || "").split(",").map(s => Number(s.trim())).filter(Boolean));
const allowedRemoteAddresses = new Set((process.env.TELEPROXY_ALLOWED_REMOTE_ADDRS || "").split(",").map(s => normalizeRemoteAddress(s)).filter(Boolean));
const controlToken = process.env.TELEPROXY_CONTROL_TOKEN?.trim();
const fixedChatId = process.env.TELEGRAM_CHAT_ID ? Number(process.env.TELEGRAM_CHAT_ID) : undefined;
const stateFile = process.env.TELEPROXY_STATE_FILE || path.join(os.homedir(), ".codex-teleproxy", "state.json");
const defaultMirrorCommandExecutions = process.env.TELEPROXY_MIRROR_COMMANDS === "1";
const defaultRenameThreadsToCwd = process.env.TELEPROXY_RENAME_THREADS_TO_CWD !== "0";

if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required");
if (allowed.size === 0) throw new Error("TELEGRAM_ALLOWED_USER_IDS is required");

interface ProxyConn {
  socket?: net.Socket;
  heartbeatTimer?: NodeJS.Timeout;
  state: ProxyState;
  assistantBuffer: string;
  assistantHeaderSent: boolean;
  resetAssistantHeaderAfterFlush: boolean;
  assistantFlushing: boolean;
  flushTimer?: NodeJS.Timeout;
  threadNames: Map<string, string>;
  threadRenameInflight: Map<string, string>;
  history: HistoryEntry[];
  seenItemIds: Set<string>;
  sentNotificationKeys: Set<string>;
  replayedTopicKeys: Set<string>;
  pendingTelegramUserEchoes: Map<string, number>;
}

interface HistoryEntry {
  threadId: string;
  turnId?: string;
  itemId?: string;
  role: "user" | "assistant" | "command" | "system";
  text: string;
  phase?: string;
  model?: string;
  effort?: string;
  at: number;
}

interface SafeSendOptions {
  replyMarkup?: any;
  messageThreadId?: number;
  instanceId?: string;
  rich?: boolean;
  recreateOnMissingThread?: boolean;
}

interface PersistedTopic {
  chatId: number;
  threadId: string;
  messageThreadId: number;
  name?: string;
}

interface PersistedFileLink {
  token: string;
  label: string;
  filePath: string;
}

interface PersistedHistoryReplay {
  chatId: number;
  threadId: string;
  messageThreadId: number;
}

interface RuntimeSettings {
  codexQueueDelayMs?: number;
  mirrorCommandExecutions?: boolean;
  renameThreadsToCwd?: boolean;
}

const proxies = new Map<string, ProxyConn>();
const knownChatIds = loadKnownChatIds();
if (fixedChatId) knownChatIds.add(fixedChatId);
const selectedByChatId = new Map<number, string>();
const topicByChatAndInstance = new Map<string, number>();
const instanceByChatAndTopic = new Map<string, string>();
const topicByChatAndThread = loadTopicRecords();
const topicNamesByChatAndThread = loadTopicNames();
const threadByChatAndTopic = new Map<string, string>();
for (const [key, topicId] of topicByChatAndThread) {
  const [chatId, threadId] = key.split(":", 2);
  threadByChatAndTopic.set(reverseTopicKey(Number(chatId), topicId), threadId);
}
const approvalTokens = new Map<string, { chatId: number; instanceId: string; requestId: string | number; method: string }>();
const pendingHistoryReads = new Map<JsonRpcId, { chatId: number; instanceId: string; threadId: string; messageThreadId: number }>();
const pendingThreadLists = new Map<JsonRpcId, { chatId: number; instanceId: string; replay: boolean }>();
const pendingThreadRenames = new Map<JsonRpcId, { instanceId: string; threadId: string; name: string }>();
const fileLinksByToken = loadFileLinks();
const replayedHistoryKeys = loadHistoryReplayKeys();
const runtimeSettings = loadRuntimeSettings();
let proxyCommandQueueDelayMs = runtimeSettings.codexQueueDelayMs ?? defaultProxyCommandQueueDelayMs;
let mirrorCommandExecutions = runtimeSettings.mirrorCommandExecutions ?? defaultMirrorCommandExecutions;
let renameThreadsToCwd = runtimeSettings.renameThreadsToCwd ?? defaultRenameThreadsToCwd;
const topicCreationsByThread = new Map<string, Promise<number | undefined>>();
const topicCreateCooldownUntil = new Map<string, number>();
const topicCreateNoticeUntil = new Map<string, number>();
const topicEditCooldownUntil = new Map<string, number>();
const confirmedLoadedThreads = new Set<string>();
let approvalSeq = 0;
let rpcSeq = 0;
let proxyCommandQueueTimer: NodeJS.Timeout | undefined;
let lastProxyCommandAt = 0;
const proxyCommandQueue: Array<{ instanceId: string; cmd: DaemonCommand }> = [];

function loadKnownChatIds(): Set<number> {
  try {
    const json = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const ids = Array.isArray(json?.knownChatIds) ? json.knownChatIds : [];
    return new Set(ids.map((id: unknown) => Number(id)).filter((id: number) => Number.isFinite(id) && id !== 0));
  } catch {
    return new Set();
  }
}

function loadTopicRecords(): Map<string, number> {
  try {
    const json = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const topics = Array.isArray(json?.topics) ? json.topics : [];
    const out = new Map<string, number>();
    for (const topic of topics) {
      const chatId = Number(topic?.chatId);
      const threadId = typeof topic?.threadId === "string" ? topic.threadId : "";
      const messageThreadId = Number(topic?.messageThreadId);
      if (Number.isFinite(chatId) && chatId !== 0 && threadId && Number.isFinite(messageThreadId)) {
        out.set(threadTopicKey(chatId, threadId), messageThreadId);
      }
    }
    return out;
  } catch {
    return new Map();
  }
}

function loadTopicNames(): Map<string, string> {
  try {
    const json = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const topics = Array.isArray(json?.topics) ? json.topics : [];
    const out = new Map<string, string>();
    for (const topic of topics) {
      const chatId = Number(topic?.chatId);
      const threadId = typeof topic?.threadId === "string" ? topic.threadId : "";
      const name = typeof topic?.name === "string" ? topic.name.trim() : "";
      if (Number.isFinite(chatId) && chatId !== 0 && threadId && name) {
        out.set(threadTopicKey(chatId, threadId), name);
      }
    }
    return out;
  } catch {
    return new Map();
  }
}

function loadFileLinks(): Map<string, PersistedFileLink> {
  try {
    const json = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const links = Array.isArray(json?.fileLinks) ? json.fileLinks : [];
    const out = new Map<string, PersistedFileLink>();
    for (const link of links) {
      const token = typeof link?.token === "string" ? link.token : "";
      const label = typeof link?.label === "string" ? link.label : "";
      const filePath = typeof link?.filePath === "string" ? link.filePath : "";
      if (token && filePath) out.set(token, { token, label: label || path.basename(filePath), filePath });
    }
    return out;
  } catch {
    return new Map();
  }
}

function loadHistoryReplayKeys(): Set<string> {
  try {
    const json = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const replays = Array.isArray(json?.historyReplays) ? json.historyReplays : [];
    const out = new Set<string>();
    for (const replay of replays) {
      const chatId = Number(replay?.chatId);
      const threadId = typeof replay?.threadId === "string" ? replay.threadId : "";
      const messageThreadId = Number(replay?.messageThreadId);
      if (Number.isFinite(chatId) && chatId !== 0 && threadId && Number.isFinite(messageThreadId)) {
        out.add(historyReplayKey(chatId, messageThreadId, threadId));
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

function loadRuntimeSettings(): RuntimeSettings {
  try {
    const json = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const settings = json?.settings || {};
    const codexQueueDelayMs = Number(settings.codexQueueDelayMs);
    return {
      codexQueueDelayMs: Number.isFinite(codexQueueDelayMs) && codexQueueDelayMs >= 0 ? codexQueueDelayMs : undefined,
      mirrorCommandExecutions: typeof settings.mirrorCommandExecutions === "boolean" ? settings.mirrorCommandExecutions : undefined,
      renameThreadsToCwd: typeof settings.renameThreadsToCwd === "boolean" ? settings.renameThreadsToCwd : undefined,
    };
  } catch {
    return {};
  }
}

function persistState(): void {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const topics: PersistedTopic[] = [];
    for (const [key, messageThreadId] of topicByChatAndThread) {
      const [chatIdText, threadId] = key.split(":", 2);
      topics.push({ chatId: Number(chatIdText), threadId, messageThreadId, name: topicNamesByChatAndThread.get(key) });
    }
    const historyReplays: PersistedHistoryReplay[] = [...replayedHistoryKeys].map((key) => {
      const [chatId, messageThreadId, threadId] = key.split(":", 3);
      return { chatId: Number(chatId), messageThreadId: Number(messageThreadId), threadId };
    }).filter((replay) => topicByChatAndThread.get(threadTopicKey(replay.chatId, replay.threadId)) === replay.messageThreadId);
    fs.writeFileSync(stateFile, JSON.stringify({
      knownChatIds: [...knownChatIds],
      topics,
      fileLinks: [...fileLinksByToken.values()],
      historyReplays,
      settings: {
        codexQueueDelayMs: proxyCommandQueueDelayMs,
        mirrorCommandExecutions,
        renameThreadsToCwd,
      },
    }, null, 2));
  } catch (err: any) {
    log.line("state.persistError", { stateFile, message: err?.message || String(err) });
  }
}

function writeToProxy(instanceId: string, cmd: DaemonCommand): void {
  const p = proxies.get(instanceId);
  if (!p || !p.socket) return;
  writeJsonl(p.socket, cmd);
}

function shouldQueueProxyCommand(cmd: DaemonCommand): boolean {
  return cmd.type === "rpc-request" || cmd.type === "inject";
}

function drainProxyCommandQueue(): void {
  if (proxyCommandQueueTimer) {
    clearTimeout(proxyCommandQueueTimer);
    proxyCommandQueueTimer = undefined;
  }
  if (proxyCommandQueue.length === 0) return;

  const now = Date.now();
  const waitMs = Math.max(0, proxyCommandQueueDelayMs - (now - lastProxyCommandAt));
  if (waitMs > 0) {
    proxyCommandQueueTimer = setTimeout(drainProxyCommandQueue, waitMs);
    return;
  }

  const next = proxyCommandQueue.shift()!;
  lastProxyCommandAt = Date.now();
  log.line("proxyCommand.queue.sent", {
    instanceId: next.instanceId,
    type: next.cmd.type,
    method: next.cmd.type === "rpc-request" ? next.cmd.method : undefined,
    remaining: proxyCommandQueue.length,
  });
  writeToProxy(next.instanceId, next.cmd);

  if (proxyCommandQueue.length > 0) {
    proxyCommandQueueTimer = setTimeout(drainProxyCommandQueue, proxyCommandQueueDelayMs);
  }
}

function sendToProxy(instanceId: string, cmd: DaemonCommand): void {
  if (!shouldQueueProxyCommand(cmd)) {
    writeToProxy(instanceId, cmd);
    return;
  }
  proxyCommandQueue.push({ instanceId, cmd });
  log.line("proxyCommand.queue.enqueued", {
    instanceId,
    type: cmd.type,
    method: cmd.type === "rpc-request" ? cmd.method : undefined,
    depth: proxyCommandQueue.length,
  });
  drainProxyCommandQueue();
}

function nextRpcId(prefix = "daemon"): string {
  return `${prefix}-${Date.now()}-${++rpcSeq}`;
}

function chooseProxy(chatId: number): ProxyConn | undefined {
  const selectedInstanceId = selectedByChatId.get(chatId);
  if (selectedInstanceId && proxies.has(selectedInstanceId)) return proxies.get(selectedInstanceId);
  const latest = [...proxies.values()].sort((a, b) => b.state.connectedAt - a.state.connectedAt)[0];
  if (latest) selectedByChatId.set(chatId, latest.state.instanceId);
  return latest;
}

function selectedChatsForInstance(instanceId: string): number[] {
  const out: number[] = [];
  for (const chatId of knownChatIds) {
    if (selectedByChatId.get(chatId) === instanceId) out.push(chatId);
  }
  return out;
}

function topicTargetsForInstance(instanceId: string): Array<{ chatId: number; messageThreadId: number }> {
  const out: Array<{ chatId: number; messageThreadId: number }> = [];
  const p = proxies.get(instanceId);
  const threadId = p?.state.currentThreadId;
  if (!threadId) return out;
  for (const chatId of knownChatIds) {
    const topicId = topicByChatAndThread.get(threadTopicKey(chatId, threadId));
    if (topicId !== undefined) {
      topicByChatAndInstance.set(topicKey(chatId, instanceId), topicId);
      instanceByChatAndTopic.set(reverseTopicKey(chatId, topicId), instanceId);
      out.push({ chatId, messageThreadId: topicId });
    }
  }
  return out;
}

function topicTargetsForThread(instanceId: string, threadId: string): Array<{ chatId: number; messageThreadId: number }> {
  const out: Array<{ chatId: number; messageThreadId: number }> = [];
  for (const chatId of knownChatIds) {
    const topicId = topicByChatAndThread.get(threadTopicKey(chatId, threadId));
    if (topicId === undefined) continue;
    instanceByChatAndTopic.set(reverseTopicKey(chatId, topicId), instanceId);
    topicByChatAndInstance.set(topicKey(chatId, instanceId), topicId);
    out.push({ chatId, messageThreadId: topicId });
  }
  return out;
}

function instanceForTopic(chatId: number, messageThreadId?: number): string | undefined {
  if (messageThreadId === undefined) return undefined;
  const reverseKey = reverseTopicKey(chatId, messageThreadId);
  const routed = instanceByChatAndTopic.get(reverseKey);
  if (routed && proxies.has(routed)) return routed;

  const threadId = threadByChatAndTopic.get(reverseKey);
  if (!threadId) return undefined;
  for (const p of proxies.values()) {
    if (p.state.currentThreadId === threadId) {
      instanceByChatAndTopic.set(reverseKey, p.state.instanceId);
      topicByChatAndInstance.set(topicKey(chatId, p.state.instanceId), messageThreadId);
      return p.state.instanceId;
    }
  }
  return undefined;
}

function rememberChat(chatId: number): void {
  const previousSize = knownChatIds.size;
  knownChatIds.add(chatId);
  if (knownChatIds.size !== previousSize) persistState();
}

function topicKey(chatId: number, instanceId: string): string {
  return `${chatId}:${instanceId}`;
}

function threadTopicKey(chatId: number, threadId: string): string {
  return `${chatId}:${threadId}`;
}

function loadedThreadKey(instanceId: string, threadId: string): string {
  return `${instanceId}:${threadId}`;
}

function markLoadedThread(instanceId: string, threadId?: string): void {
  if (threadId) confirmedLoadedThreads.add(loadedThreadKey(instanceId, threadId));
}

function isLoadedThread(instanceId: string, threadId: string): boolean {
  return confirmedLoadedThreads.has(loadedThreadKey(instanceId, threadId));
}

function hasPersistedTopicForThread(threadId: string): boolean {
  for (const chatId of knownChatIds) {
    if (topicByChatAndThread.has(threadTopicKey(chatId, threadId))) return true;
  }
  return false;
}

function reverseTopicKey(chatId: number, messageThreadId: number): string {
  return `${chatId}:${messageThreadId}`;
}

function historyReplayKey(chatId: number, messageThreadId: number, threadId: string): string {
  return `${chatId}:${messageThreadId}:${threadId}`;
}

function isMissingThreadError(err: any): boolean {
  const message = String(err?.message || err);
  return message.includes("message thread not found") || message.includes("TOPIC_ID_INVALID");
}

function normalizeRemoteAddress(address?: string): string {
  let out = (address || "").trim().toLowerCase();
  if (out.startsWith("[") && out.includes("]")) out = out.slice(1, out.indexOf("]"));
  const zoneIndex = out.indexOf("%");
  if (zoneIndex >= 0) out = out.slice(0, zoneIndex);
  if (out.startsWith("::ffff:")) out = out.slice("::ffff:".length);
  if (out === "localhost") return "127.0.0.1";
  return out;
}

function remoteAddressCandidates(address?: string): Set<string> {
  const normalized = normalizeRemoteAddress(address);
  const out = new Set<string>();
  if (normalized) out.add(normalized);
  if (normalized === "::1") out.add("127.0.0.1");
  if (normalized === "127.0.0.1") out.add("::1");
  return out;
}

function isAllowedRemoteAddress(address?: string): boolean {
  if (allowedRemoteAddresses.size === 0) return true;
  for (const candidate of remoteAddressCandidates(address)) {
    if (allowedRemoteAddresses.has(candidate)) return true;
  }
  return false;
}

function rejectUnauthorizedRemote(address: string | undefined, surface: string): boolean {
  if (isAllowedRemoteAddress(address)) return false;
  log.line("remote.rejected", { surface, remoteAddress: normalizeRemoteAddress(address) || address });
  return true;
}

function requestToken(req: http.IncomingMessage, url: URL): string | undefined {
  const auth = req.headers.authorization || "";
  const bearer = /^bearer\s+(.+)$/i.exec(Array.isArray(auth) ? auth[0] || "" : auth)?.[1]?.trim();
  const headerToken = req.headers["x-teleproxy-token"];
  const tokenFromHeader = Array.isArray(headerToken) ? headerToken[0] : headerToken;
  return bearer || tokenFromHeader?.trim() || url.searchParams.get("token")?.trim() || undefined;
}

function tokenEquals(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && crypto.timingSafeEqual(actualBytes, expectedBytes);
}

function rejectUnauthorizedControl(req: http.IncomingMessage, url: URL): boolean {
  if (!controlToken) return false;
  if (tokenEquals(requestToken(req, url), controlToken)) return false;
  log.line("control.rejected", {
    path: url.pathname,
    remoteAddress: normalizeRemoteAddress(req.socket.remoteAddress) || req.socket.remoteAddress,
  });
  return true;
}

function telegramRetryAfterSeconds(err: any): number | undefined {
  const message = String(err?.message || err);
  const explicit = /"retry_after"\s*:\s*(\d+)/.exec(message)?.[1] || /retry after\s+(\d+)/i.exec(message)?.[1];
  const seconds = explicit ? Number(explicit) : 0;
  return seconds > 0 ? seconds : undefined;
}

function topicCreateCooldownMs(err: any): number {
  const retryAfter = telegramRetryAfterSeconds(err);
  if (retryAfter !== undefined) return (retryAfter + 2) * 1000;
  const message = String(err?.message || err);
  if (/ETIMEDOUT|fetch failed|timeout/i.test(message)) return 60_000;
  return 15_000;
}

function maybeLogTopicCreateError(chatId: number, p: ProxyConn, threadKey: string, err: any): void {
  const now = Date.now();
  const noticeUntil = topicCreateNoticeUntil.get(threadKey) || 0;
  if (noticeUntil > now) return;
  topicCreateNoticeUntil.set(threadKey, now + 120_000);

  const retryAfter = telegramRetryAfterSeconds(err);
  log.line("telegram.topicCreateSuppressedNotice", {
    chatId,
    instanceId: p.state.instanceId,
    threadId: p.state.currentThreadId,
    retryAfter,
    message: err?.message || String(err),
  });
}

function forgetTopic(chatId: number, instanceId: string, messageThreadId?: number): void {
  const key = topicKey(chatId, instanceId);
  const topicId = messageThreadId ?? topicByChatAndInstance.get(key);
  topicByChatAndInstance.delete(key);
  if (topicId !== undefined) {
    const reverseKey = reverseTopicKey(chatId, topicId);
    instanceByChatAndTopic.delete(reverseKey);
    threadByChatAndTopic.delete(reverseKey);
    for (const [threadKey, mappedTopicId] of [...topicByChatAndThread]) {
      if (mappedTopicId === topicId && threadKey.startsWith(`${chatId}:`)) {
        topicByChatAndThread.delete(threadKey);
        topicNamesByChatAndThread.delete(threadKey);
        topicEditCooldownUntil.delete(threadKey);
      }
    }
    persistState();
  }
}

async function safeSendMessage(chatId: number, text: string, options?: SafeSendOptions): Promise<boolean> {
  try {
    const replyMarkup = options?.rich === false ? options?.replyMarkup : withLocalFileButtons(options?.replyMarkup, text);
    await bot.sendMessage(chatId, options?.rich === false ? text : markdownToTelegramHtml(text), {
      replyMarkup,
      messageThreadId: options?.messageThreadId,
      parseMode: options?.rich === false ? undefined : "HTML",
    });
    return true;
  } catch (err: any) {
    log.line("telegram.sendMessageError", {
      chatId,
      messageThreadId: options?.messageThreadId,
      instanceId: options?.instanceId,
      message: err?.message || String(err),
    });
    if (options?.instanceId && options.messageThreadId !== undefined && options.recreateOnMissingThread !== false && isMissingThreadError(err)) {
      forgetTopic(chatId, options.instanceId, options.messageThreadId);
      const p = proxies.get(options.instanceId);
      if (p?.state.currentThreadId && currentThreadTitle(p)) {
        try {
          const recreatedTopicId = await refreshTopicForLoadedThread(chatId, p, true);
          if (recreatedTopicId !== undefined) {
            return safeSendMessage(chatId, text, {
              ...options,
              messageThreadId: recreatedTopicId,
              recreateOnMissingThread: false,
            });
          }
        } catch (refreshErr: any) {
          log.line("telegram.topicRecreateError", {
            chatId,
            instanceId: options.instanceId,
            message: refreshErr?.message || String(refreshErr),
          });
        }
      }
    }
    return false;
  }
}

async function sendPlainMessage(chatId: number, text: string, options?: Omit<SafeSendOptions, "rich">): Promise<boolean> {
  return safeSendMessage(chatId, text, { ...options, rich: false });
}

function withLocalFileButtons(replyMarkup: any, text: string): any {
  const rows = localFileButtonRows(text);
  if (rows.length === 0) return replyMarkup;
  const existing = Array.isArray(replyMarkup?.inline_keyboard) ? replyMarkup.inline_keyboard : [];
  return { inline_keyboard: [...existing, ...rows] };
}

function localFileButtonRows(text: string): any[] {
  const rows: any[] = [];
  for (const link of extractLocalFileLinks(text)) {
    const token = fileToken(link.filePath);
    if (!fileLinksByToken.has(token)) {
      fileLinksByToken.set(token, { token, label: link.label || path.basename(link.filePath), filePath: link.filePath });
      persistState();
    }
    rows.push([{ text: `Download ${path.basename(link.filePath)}`, callback_data: `file:${token}` }]);
    if (rows.length >= 8) break;
  }
  return rows;
}

function fileToken(filePath: string): string {
  return crypto.createHash("sha256").update(filePath.toLowerCase()).digest("hex").slice(0, 16);
}

async function handleFileDownload(chatId: number, callbackId: string, token: string, messageThreadId?: number): Promise<void> {
  const link = fileLinksByToken.get(token);
  if (!link) {
    await bot.answerCallbackQuery(callbackId, "File link is no longer known");
    return;
  }
  try {
    const stat = fs.statSync(link.filePath);
    if (!stat.isFile()) {
      await bot.answerCallbackQuery(callbackId, "File no longer exists");
      return;
    }
    if (stat.size > 50 * 1024 * 1024) {
      await bot.answerCallbackQuery(callbackId, "File is too large for Telegram");
      log.line("telegram.documentSkippedLarge", { chatId, filePath: link.filePath, size: stat.size });
      return;
    }
    await bot.answerCallbackQuery(callbackId, "Uploading file...");
    await bot.sendDocument(chatId, link.filePath, { messageThreadId });
  } catch (err: any) {
    await bot.answerCallbackQuery(callbackId, "Could not upload file");
    log.line("telegram.documentSendError", {
      chatId,
      messageThreadId,
      token,
      label: link.label,
      filePath: link.filePath,
      message: err?.message || String(err),
    });
  }
}

const bot: TelegramBot = new TelegramBot({ token, allowedUserIds: allowed, fixedChatId }, {
  async onText(chatId: number, _userId: number, text: string, messageThreadId?: number): Promise<void> {
    rememberChat(chatId);
    const trimmed = normalizeTelegramText(text);
    const topicInstanceId = instanceForTopic(chatId, messageThreadId);
    if (topicInstanceId && !trimmed.startsWith("/")) {
      await injectTextToInstance(chatId, topicInstanceId, trimmed, messageThreadId);
      return;
    }
    if (trimmed === "/start" || trimmed === "/menu") {
      await sendMainMenu(chatId, messageThreadId);
      return;
    }
    if (trimmed === "/help") {
      await sendPlainMessage(chatId, helpText(), { replyMarkup: mainMenuMarkup(), messageThreadId });
      return;
    }
    if (trimmed === "/status") {
      await sendPlainMessage(chatId, statusText(chatId), { replyMarkup: mainMenuMarkup(), messageThreadId });
      return;
    }
    if (trimmed === "/settings") {
      await sendSettingsMenu(chatId, messageThreadId);
      return;
    }
    if (trimmed === "/bind" || trimmed.startsWith("/bind ")) {
      await bindTopicToThread(chatId, trimmed.slice("/bind".length).trim(), messageThreadId);
      return;
    }
    if (trimmed === "/resync") {
      await resyncChat(chatId, false, messageThreadId);
      return;
    }
    if (trimmed.startsWith("/select ")) {
      const id = trimmed.slice("/select ".length).trim();
      if (!proxies.has(id)) await sendPlainMessage(chatId, `No proxy instance: ${id}`, { messageThreadId });
      else { selectedByChatId.set(chatId, id); await sendPlainMessage(chatId, `Selected ${id}`, { messageThreadId }); }
      return;
    }
    if (trimmed === "/interrupt") {
      const p = topicInstanceId ? proxies.get(topicInstanceId) : chooseProxy(chatId);
      if (!p) {
        await sendPlainMessage(chatId, "No Codex proxy connected.", { messageThreadId });
        return;
      }
      sendToProxy(p.state.instanceId, { type: "interrupt", instanceId: p.state.instanceId });
      await sendPlainMessage(chatId, "Sent interrupt.", { replyMarkup: mainMenuMarkup(), messageThreadId });
      return;
    }
    const p = topicInstanceId ? proxies.get(topicInstanceId) : chooseProxy(chatId);
    if (!p) {
      await sendPlainMessage(chatId, "No Codex proxy connected yet. Open VS Code/Codex through the proxy first.", { messageThreadId });
      return;
    }
    let mode: "auto" | "steer" | "start" = "auto";
    let body = trimmed;
    if (trimmed.startsWith("/steer ")) { mode = "steer"; body = trimmed.slice(7); }
    if (trimmed.startsWith("/startturn ")) { mode = "start"; body = trimmed.slice(11); }
    sendToProxy(p.state.instanceId, { type: "inject", instanceId: p.state.instanceId, mode, text: body });
    await sendPlainMessage(chatId, `Sent to Codex (${mode}) on ${shortId(p.state.instanceId)}.`, { replyMarkup: mainMenuMarkup(), messageThreadId });
  },
  async onCallback(chatId: number, _userId: number, callbackId: string, data: string, messageThreadId?: number): Promise<void> {
    rememberChat(chatId);
    const parts = data.split(":");
    if (parts[0] === "file") {
      await handleFileDownload(chatId, callbackId, parts[1], messageThreadId);
      return;
    }
    if (parts[0] === "cmd") {
      await handleCommandButton(chatId, callbackId, parts[1], messageThreadId);
      return;
    }
    if (parts[0] === "set") {
      await handleSettingsCallback(chatId, callbackId, parts, messageThreadId);
      return;
    }
    if (parts[0] === "sel") {
      const instanceId = parts[1];
      if (!proxies.has(instanceId)) {
        await bot.answerCallbackQuery(callbackId, "Instance is no longer connected");
        await sendInstancePicker(chatId);
        return;
      }
      selectedByChatId.set(chatId, instanceId);
      await bot.answerCallbackQuery(callbackId, `Selected ${shortId(instanceId)}`);
      const p = proxies.get(instanceId)!;
      const topicId = await refreshTopicForLoadedThread(chatId, p, true);
      const loadedThread = !!p.state.currentThreadId;
      await safeSendMessage(chatId,
        topicId !== undefined
          ? `Selected ${friendlyInstanceName(p)}. Open its topic for history.`
          : loadedThread
            ? `Selected ${friendlyInstanceName(p)}. Waiting for Codex to report the thread title before creating its topic.`
            : `Selected ${friendlyInstanceName(p)}. Waiting for VS Code to load a Codex thread before creating its topic.`,
        { replyMarkup: mainMenuMarkup() });
      return;
    }
    if (parts[0] !== "appr") {
      await bot.answerCallbackQuery(callbackId, "Unknown action");
      return;
    }
    const token = parts[1];
    const action = parts[2];
    const rec = approvalTokens.get(token);
    if (!rec) {
      await bot.answerCallbackQuery(callbackId, "Approval no longer pending");
      return;
    }
    const decision = approvalDecisionFor(action);
    if (rec.chatId !== chatId) {
      await bot.answerCallbackQuery(callbackId, "Approval belongs to another Telegram chat");
      return;
    }
    sendToProxy(rec.instanceId, { type: "approval-decision", instanceId: rec.instanceId, requestId: rec.requestId, decision });
    approvalTokens.delete(token);
    await bot.answerCallbackQuery(callbackId, `Sent ${action}`);
    await sendPlainMessage(chatId, `Approval ${action} sent for ${shortId(rec.instanceId)}.`, { messageThreadId });
  }
});

async function handleCommandButton(chatId: number, callbackId: string, command: string, messageThreadId?: number): Promise<void> {
  await bot.answerCallbackQuery(callbackId);
  if (command === "status") {
    await sendPlainMessage(chatId, statusText(chatId), { replyMarkup: mainMenuMarkup(), messageThreadId });
    return;
  }
  if (command === "select") {
    await sendInstancePicker(chatId, messageThreadId);
    return;
  }
  if (command === "settings") {
    await sendSettingsMenu(chatId, messageThreadId);
    return;
  }
  if (command === "resync") {
    await resyncChat(chatId, false, messageThreadId);
    return;
  }
  if (command === "interrupt") {
    const topicInstanceId = instanceForTopic(chatId, messageThreadId);
    const p = topicInstanceId ? proxies.get(topicInstanceId) : chooseProxy(chatId);
    if (!p) {
      await sendPlainMessage(chatId, "No Codex proxy connected.", { replyMarkup: mainMenuMarkup(), messageThreadId });
      return;
    }
    sendToProxy(p.state.instanceId, { type: "interrupt", instanceId: p.state.instanceId });
    await sendPlainMessage(chatId, `Sent interrupt to ${friendlyInstanceName(p)}.`, { replyMarkup: mainMenuMarkup(), messageThreadId });
    return;
  }
  if (command === "help") {
    await sendPlainMessage(chatId, helpText(), { replyMarkup: mainMenuMarkup(), messageThreadId });
    return;
  }
  await sendMainMenu(chatId, messageThreadId);
}

async function injectTextToInstance(chatId: number, instanceId: string, text: string, messageThreadId?: number): Promise<void> {
  const p = proxies.get(instanceId);
  if (!p) {
    await sendPlainMessage(chatId, "This Codex session is no longer connected.", { messageThreadId });
    return;
  }
  let mode: "auto" | "steer" | "start" = "auto";
  let body = text;
  if (text.startsWith("/steer ")) { mode = "steer"; body = text.slice(7); }
  if (text.startsWith("/startturn ")) { mode = "start"; body = text.slice(11); }
  if (messageThreadId !== undefined) rememberTelegramUserEcho(p, body);
  sendToProxy(instanceId, { type: "inject", instanceId, mode, text: body });
  if (messageThreadId === undefined) {
    await sendPlainMessage(chatId, `Sent to Codex (${mode}) on ${shortId(instanceId)}.`);
  }
}

async function sendMainMenu(chatId: number, messageThreadId?: number): Promise<void> {
  await sendPlainMessage(chatId, "Codex Teleproxy", { replyMarkup: mainMenuMarkup(), messageThreadId });
}

function mainMenuMarkup(): any {
  return { inline_keyboard: [[
    { text: "Status", callback_data: "cmd:status" },
    { text: "Select", callback_data: "cmd:select" },
    { text: "Resync", callback_data: "cmd:resync" },
    { text: "Interrupt", callback_data: "cmd:interrupt" },
  ], [
    { text: "Settings", callback_data: "cmd:settings" },
    { text: "Help", callback_data: "cmd:help" },
  ]] };
}

function masked(value: string | undefined, visible = 4): string {
  if (!value) return "unset";
  if (value.length <= visible * 2) return "set";
  return `${value.slice(0, visible)}...${value.slice(-visible)}`;
}

function onOff(value: boolean): string {
  return value ? "on" : "off";
}

function settingsText(): string {
  return [
    "Codex Teleproxy settings",
    "",
    "Runtime editable:",
    `TELEPROXY_CODEX_QUEUE_DELAY_MS=${proxyCommandQueueDelayMs}`,
    `TELEPROXY_MIRROR_COMMANDS=${mirrorCommandExecutions ? "1" : "0"}`,
    `TELEPROXY_RENAME_THREADS_TO_CWD=${renameThreadsToCwd ? "1" : "0"}`,
    "",
    "Read-only until restart:",
    `CODEX_REAL_CLI=${process.env.CODEX_REAL_CLI?.trim() || "codex"}`,
    `TELEPROXY_HOST=${host}`,
    `TELEPROXY_PORT=${port}`,
    `TELEPROXY_CONTROL_PORT=${controlPort}`,
    `TELEPROXY_STATE_FILE=${stateFile}`,
    `TELEPROXY_LOG_DIR=${process.env.TELEPROXY_LOG_DIR || path.join(os.homedir(), ".codex-teleproxy", "logs")}`,
    `TELEGRAM_CHAT_ID=${fixedChatId ?? "learned"}`,
    `TELEGRAM_ALLOWED_USER_IDS=${allowed.size} allowed`,
    `TELEGRAM_BOT_TOKEN=${masked(token)}`,
    "",
    "Note: queue delay changes apply immediately to daemon-originated calls. Existing VS Code proxy processes use their own delay until relaunched.",
  ].join("\n");
}

function settingsMarkup(): any {
  return { inline_keyboard: [
    [
      { text: "Queue 0ms", callback_data: "set:q:0" },
      { text: "Queue 250ms", callback_data: "set:q:250" },
    ],
    [
      { text: "Queue 500ms", callback_data: "set:q:500" },
      { text: "Queue 1000ms", callback_data: "set:q:1000" },
    ],
    [
      { text: "Queue 1500ms", callback_data: "set:q:1500" },
      { text: `Commands ${onOff(mirrorCommandExecutions)}`, callback_data: "set:mirror:toggle" },
    ],
    [
      { text: `Rename ${onOff(renameThreadsToCwd)}`, callback_data: "set:rename:toggle" },
      { text: "Refresh", callback_data: "set:show" },
    ],
    [
      { text: "Back", callback_data: "cmd:menu" },
    ],
  ] };
}

async function sendSettingsMenu(chatId: number, messageThreadId?: number): Promise<void> {
  await safeSendMessage(chatId, settingsText(), {
    messageThreadId,
    replyMarkup: settingsMarkup(),
    rich: false,
  });
}

async function handleSettingsCallback(chatId: number, callbackId: string, parts: string[], messageThreadId?: number): Promise<void> {
  const action = parts[1];
  if (action === "q") {
    const delay = Number(parts[2]);
    if (!Number.isFinite(delay) || delay < 0 || delay > 10_000) {
      await bot.answerCallbackQuery(callbackId, "Invalid queue delay");
      return;
    }
    proxyCommandQueueDelayMs = Math.round(delay);
    runtimeSettings.codexQueueDelayMs = proxyCommandQueueDelayMs;
    persistState();
    await bot.answerCallbackQuery(callbackId, `Queue delay set to ${proxyCommandQueueDelayMs}ms`);
    await sendSettingsMenu(chatId, messageThreadId);
    return;
  }
  if (action === "mirror" && parts[2] === "toggle") {
    mirrorCommandExecutions = !mirrorCommandExecutions;
    runtimeSettings.mirrorCommandExecutions = mirrorCommandExecutions;
    persistState();
    await bot.answerCallbackQuery(callbackId, `Command mirroring ${onOff(mirrorCommandExecutions)}`);
    await sendSettingsMenu(chatId, messageThreadId);
    return;
  }
  if (action === "rename" && parts[2] === "toggle") {
    renameThreadsToCwd = !renameThreadsToCwd;
    runtimeSettings.renameThreadsToCwd = renameThreadsToCwd;
    persistState();
    if (renameThreadsToCwd) {
      for (const p of proxies.values()) maybeRenameCurrentThreadToCwd(p, "settings-enabled");
    }
    await bot.answerCallbackQuery(callbackId, `Thread cwd rename ${onOff(renameThreadsToCwd)}`);
    await sendSettingsMenu(chatId, messageThreadId);
    return;
  }
  if (action === "show") {
    await bot.answerCallbackQuery(callbackId);
    await sendSettingsMenu(chatId, messageThreadId);
    return;
  }
  await bot.answerCallbackQuery(callbackId, "Unknown setting");
}

async function sendInstancePicker(chatId: number, messageThreadId?: number): Promise<void> {
  if (proxies.size === 0) {
    await sendPlainMessage(chatId, "No proxy instances connected.", { replyMarkup: mainMenuMarkup(), messageThreadId });
    return;
  }
  const rows = [...proxies.values()]
    .sort((a, b) => b.state.connectedAt - a.state.connectedAt)
    .map((p) => [{ text: instanceButtonText(chatId, p), callback_data: `sel:${p.state.instanceId}` }]);
  rows.push([{ text: "Back", callback_data: "cmd:menu" }]);
  await sendPlainMessage(chatId, "Select Codex session:", { replyMarkup: { inline_keyboard: rows }, messageThreadId });
}

function instanceButtonText(chatId: number, p: ProxyConn): string {
  const selected = selectedByChatId.get(chatId) === p.state.instanceId ? "* " : "";
  const active = p.state.waitingOnApproval ? " approval" : p.state.active ? " active" : " idle";
  return `${selected}${friendlyInstanceName(p)} (${active})`;
}

function findProxyByPrefix(idOrPrefix: string): ProxyConn | undefined {
  if (!idOrPrefix) return undefined;
  return [...proxies.values()].find((p) => p.state.instanceId === idOrPrefix || p.state.instanceId.startsWith(idOrPrefix));
}

async function bindTopicToThread(chatId: number, instanceIdOrPrefix: string, messageThreadId?: number): Promise<void> {
  if (messageThreadId === undefined) {
    await safeSendMessage(chatId, "Use /bind inside the Telegram topic you want to reuse.", { replyMarkup: mainMenuMarkup(), rich: false });
    return;
  }
  const p = instanceIdOrPrefix ? findProxyByPrefix(instanceIdOrPrefix) : chooseProxy(chatId);
  if (!p) {
    await safeSendMessage(chatId, "No matching Codex proxy is connected. Use /status, then /bind <instance-id-prefix> inside this topic.", {
      messageThreadId,
      replyMarkup: mainMenuMarkup(),
      rich: false,
    });
    return;
  }
  hydrateCurrentThreadName(p);
  const threadId = p.state.currentThreadId;
  if (!threadId || !currentThreadTitle(p)) {
    await safeSendMessage(chatId, `Selected proxy ${shortId(p.state.instanceId)} has not reported a loaded Codex thread/title yet.`, {
      messageThreadId,
      replyMarkup: mainMenuMarkup(),
      rich: false,
    });
    return;
  }

  topicByChatAndThread.set(threadTopicKey(chatId, threadId), messageThreadId);
  topicByChatAndInstance.set(topicKey(chatId, p.state.instanceId), messageThreadId);
  threadByChatAndTopic.set(reverseTopicKey(chatId, messageThreadId), threadId);
  instanceByChatAndTopic.set(reverseTopicKey(chatId, messageThreadId), p.state.instanceId);
  persistState();

  const name = topicNameForInstance(p);
  bot.editForumTopic(chatId, messageThreadId, name)
    .then(() => {
      topicNamesByChatAndThread.set(threadTopicKey(chatId, threadId), name);
      persistState();
    })
    .catch((err) => log.line("telegram.topicBindRenameError", {
      chatId,
      instanceId: p.state.instanceId,
      messageThreadId,
      message: err?.message || String(err),
    }));
  await safeSendMessage(chatId, `Bound this topic to ${currentThreadTitle(p)} (${shortId(threadId)}). Future resyncs will reuse it.`, {
    messageThreadId,
    replyMarkup: mainMenuMarkup(),
  });
}

function friendlyInstanceName(p: ProxyConn): string {
  const title = currentThreadTitle(p);
  const project = projectNameForInstance(p);
  const base = [project, title && title !== project ? title : undefined].filter(Boolean).join(" - ") || project || title || "unknown cwd";
  const thread = p.state.currentThreadId && !title ? ` thread ${shortId(p.state.currentThreadId)}` : "";
  return `${base} ${shortId(p.state.instanceId)}${thread}`;
}

function titleWord(text: string): string {
  if (!text) return text;
  if (/^\d/.test(text)) return text.toUpperCase();
  return `${text[0].toUpperCase()}${text.slice(1).toLowerCase()}`;
}

function displayModelName(model?: string): string | undefined {
  const clean = model?.trim();
  if (!clean) return undefined;
  const parts = clean.toLowerCase().split("-").filter(Boolean);
  if (parts[0] === "gpt" && parts[1]) {
    const suffix = parts.slice(2).map(titleWord).join(" ");
    return [`GPT-${parts[1].toUpperCase()}`, suffix].filter(Boolean).join(" ");
  }
  return clean.split(/[-_\s]+/).filter(Boolean).map(titleWord).join(" ");
}

function displayEffort(effort?: string): string | undefined {
  const clean = effort?.trim().toLowerCase();
  if (!clean) return undefined;
  if (clean === "xhigh") return "Extra High";
  return titleWord(clean);
}

function codexSpeakerLabel(p: ProxyConn): string {
  const model = displayModelName(p.state.currentModel);
  const effort = displayEffort(p.state.currentEffort);
  return ["Codex", [model, effort].filter(Boolean).join(" ")].filter(Boolean).join(" - ");
}

function speakerBanner(label: string): string {
  const clean = label.trim().toUpperCase();
  const side = "=".repeat(Math.max(8, Math.min(22, Math.floor((54 - clean.length) / 2))));
  return `**${side} ${clean} ${side}**`;
}

function codexSpeakerHeader(p: ProxyConn): string {
  return speakerBanner(codexSpeakerLabel(p));
}

function modelStateFromProtocolParams(params: any): Partial<ProxyState> {
  const settings = params?.collaborationMode?.settings || {};
  const model = params?.model ?? params?.turn?.model ?? settings.model;
  const effort = params?.effort ?? params?.reasoningEffort ?? params?.turn?.effort ?? params?.turn?.reasoningEffort ?? settings.reasoning_effort;
  const patch: Partial<ProxyState> = {};
  if (typeof model === "string" && model.trim()) patch.currentModel = model.trim();
  if (typeof effort === "string" && effort.trim()) patch.currentEffort = effort.trim();
  return patch;
}

function modelStateFromProtocolResult(result: any): Partial<ProxyState> {
  const root = result?.thread || result?.turn || result || {};
  const model = result?.model ?? root?.model;
  const effort = result?.reasoningEffort ?? result?.effort ?? root?.reasoningEffort ?? root?.effort;
  const patch: Partial<ProxyState> = {};
  if (typeof model === "string" && model.trim()) patch.currentModel = model.trim();
  if (typeof effort === "string" && effort.trim()) patch.currentEffort = effort.trim();
  return patch;
}

function threadStateFromProtocolResult(result: any, fallbackThreadId?: string): Partial<ProxyState> {
  const thread = result?.thread || result || {};
  const patch: Partial<ProxyState> = {};
  const id = typeof thread?.id === "string" && thread.id.trim()
    ? thread.id.trim()
    : typeof fallbackThreadId === "string" && fallbackThreadId.trim()
      ? fallbackThreadId.trim()
      : undefined;
  if (id) patch.currentThreadId = id;
  const name = typeof thread?.name === "string" && thread.name.trim()
    ? thread.name.trim()
    : typeof thread?.preview === "string" && thread.preview.trim()
      ? thread.preview.trim().split(/\r?\n/)[0].slice(0, 96)
      : undefined;
  if (name) patch.currentThreadName = name;
  return patch;
}

function applyModelState(p: ProxyConn, patch: Partial<ProxyState>): void {
  if (patch.currentModel !== undefined) p.state.currentModel = patch.currentModel;
  if (patch.currentEffort !== undefined) p.state.currentEffort = patch.currentEffort;
}

function workspaceStateFromProtocolParams(params: any): Partial<ProxyState> {
  const cwd = params?.workspaceCwd ?? params?.cwd ?? params?.workingDirectory ?? params?.item?.cwd;
  const patch: Partial<ProxyState> = {};
  if (typeof cwd === "string" && cwd.trim()) patch.workspaceCwd = cwd.trim();
  return patch;
}

function applyWorkspaceState(p: ProxyConn, patch: Partial<ProxyState>): boolean {
  if (patch.workspaceCwd === undefined || patch.workspaceCwd === p.state.workspaceCwd) return false;
  p.state.workspaceCwd = patch.workspaceCwd;
  return true;
}

async function ensureTopicForInstance(chatId: number, p: ProxyConn): Promise<number | undefined> {
  const threadId = p.state.currentThreadId;
  if (!threadId) return undefined;
  const threadKey = threadTopicKey(chatId, threadId);
  const instanceKey = topicKey(chatId, p.state.instanceId);
  const existing = topicByChatAndThread.get(threadKey);
  const name = topicNameForInstance(p);
  if (existing !== undefined) {
    markLoadedThread(p.state.instanceId, threadId);
    topicByChatAndThread.set(threadKey, existing);
    topicByChatAndInstance.set(instanceKey, existing);
    threadByChatAndTopic.set(reverseTopicKey(chatId, existing), threadId);
    instanceByChatAndTopic.set(reverseTopicKey(chatId, existing), p.state.instanceId);
    if (topicNamesByChatAndThread.get(threadKey) === name) return existing;
    const editCooldownUntil = topicEditCooldownUntil.get(threadKey) || 0;
    if (editCooldownUntil > Date.now()) return existing;
    try {
      await bot.editForumTopic(chatId, existing, name);
      topicNamesByChatAndThread.set(threadKey, name);
      topicEditCooldownUntil.delete(threadKey);
      persistState();
      return existing;
    } catch (err: any) {
      if (isTopicNotModifiedError(err)) {
        topicNamesByChatAndThread.set(threadKey, name);
        topicEditCooldownUntil.delete(threadKey);
        persistState();
        return existing;
      }
      log.line("telegram.topicEditError", { chatId, instanceId: p.state.instanceId, topicId: existing, name, message: err?.message || String(err) });
      if (isMissingThreadError(err)) forgetTopic(chatId, p.state.instanceId, existing);
      else {
        const retryAfter = telegramRetryAfterSeconds(err);
        if (retryAfter !== undefined) topicEditCooldownUntil.set(threadKey, Date.now() + (retryAfter + 2) * 1000);
        return existing;
      }
    }
  }
  if (!isLoadedThread(p.state.instanceId, threadId)) {
    log.line("telegram.topicCreateUnconfirmedThreadSkipped", {
      chatId,
      instanceId: p.state.instanceId,
      threadId,
      name,
    });
    return undefined;
  }

  const inflight = topicCreationsByThread.get(threadKey);
  if (inflight) return inflight;

  const cooldownUntil = topicCreateCooldownUntil.get(threadKey) || 0;
  if (cooldownUntil > Date.now()) {
    log.line("telegram.topicCreateCooldown", { chatId, instanceId: p.state.instanceId, threadId, retryInMs: cooldownUntil - Date.now() });
    return undefined;
  }

  const create = createTopicForInstance(chatId, p, threadId, threadKey, instanceKey, name);
  topicCreationsByThread.set(threadKey, create);
  try {
    return await create;
  } finally {
    if (topicCreationsByThread.get(threadKey) === create) topicCreationsByThread.delete(threadKey);
  }
}

async function createTopicForInstance(chatId: number, p: ProxyConn, threadId: string, threadKey: string, instanceKey: string, name: string): Promise<number | undefined> {
  try {
    const topic = await bot.createForumTopic(chatId, name);
    topicByChatAndThread.set(threadKey, topic.message_thread_id);
    topicNamesByChatAndThread.set(threadKey, name);
    topicByChatAndInstance.set(instanceKey, topic.message_thread_id);
    threadByChatAndTopic.set(reverseTopicKey(chatId, topic.message_thread_id), threadId);
    instanceByChatAndTopic.set(reverseTopicKey(chatId, topic.message_thread_id), p.state.instanceId);
    topicCreateCooldownUntil.delete(threadKey);
    topicCreateNoticeUntil.delete(threadKey);
    topicEditCooldownUntil.delete(threadKey);
    persistState();
    await safeSendMessage(chatId, `Topic ready for ${friendlyInstanceName(p)}. Messages in this topic route to this Codex session.`, {
      messageThreadId: topic.message_thread_id,
      replyMarkup: mainMenuMarkup(),
      instanceId: p.state.instanceId,
    });
    return topic.message_thread_id;
  } catch (err: any) {
    const cooldownMs = topicCreateCooldownMs(err);
    topicCreateCooldownUntil.set(threadKey, Date.now() + cooldownMs);
    log.line("telegram.topicCreateError", {
      chatId,
      instanceId: p.state.instanceId,
      threadId,
      name,
      cooldownMs,
      message: err?.message || String(err),
    });
    maybeLogTopicCreateError(chatId, p, threadKey, err);
    return undefined;
  }
}

function topicNameForInstance(p: ProxyConn): string {
  const project = projectNameForInstance(p);
  const title = currentThreadTitle(p);
  const name = [project, title && title !== project ? title : undefined].filter(Boolean).join(" - ")
    || title
    || basenameFromPath(p.state.cwd)
    || "codex";
  return sanitizeTopicName(name).slice(0, 128);
}

function currentThreadTitle(p: ProxyConn): string | undefined {
  const threadId = p.state.currentThreadId;
  return p.state.currentThreadName || (threadId ? p.threadNames.get(threadId) : undefined);
}

function projectNameForInstance(p: ProxyConn): string | undefined {
  return basenameFromPath(p.state.workspaceCwd);
}

function desiredThreadNameForInstance(p: ProxyConn): string | undefined {
  const project = projectNameForInstance(p);
  return project ? sanitizeThreadName(project) : undefined;
}

function sanitizeThreadName(name: string): string {
  return name.replace(/\s+/g, " ").trim().slice(0, 60);
}

function maybeRenameCurrentThreadToCwd(p: ProxyConn, reason: string): void {
  if (!renameThreadsToCwd) return;
  const threadId = p.state.currentThreadId;
  const name = desiredThreadNameForInstance(p);
  if (!threadId || !name) return;
  if (currentThreadTitle(p) === name) {
    p.threadRenameInflight.delete(threadId);
    return;
  }
  if (p.threadRenameInflight.get(threadId) === name) return;

  const requestId = nextRpcId("thread-name");
  p.threadRenameInflight.set(threadId, name);
  pendingThreadRenames.set(requestId, { instanceId: p.state.instanceId, threadId, name });
  sendToProxy(p.state.instanceId, {
    type: "rpc-request",
    instanceId: p.state.instanceId,
    requestId,
    method: "thread/name/set",
    params: { threadId, name },
  });
  log.line("thread.renameToCwd.sent", { instanceId: p.state.instanceId, threadId, name, reason });
}

function basenameFromPath(filePath?: string): string | undefined {
  const clean = filePath?.trim();
  if (!clean) return undefined;
  return clean.split(/[\\/]/).filter(Boolean).pop();
}

function isTopicNotModifiedError(err: any): boolean {
  return String(err?.message || err).includes("TOPIC_NOT_MODIFIED");
}

function hydrateCurrentThreadName(p: ProxyConn): boolean {
  const threadId = p.state.currentThreadId;
  if (!threadId) return false;
  if (p.state.currentThreadName?.trim()) return false;
  const name = p.threadNames.get(threadId);
  if (!name) return false;
  p.state.currentThreadName = name;
  return true;
}

function mergeProxyState(p: ProxyConn, patch: Partial<ProxyState> & { instanceId: string }): void {
  const previousThreadId = p.state.currentThreadId;
  p.state = { ...p.state, ...patch } as ProxyState;
  if (patch.currentThreadId && patch.currentThreadId !== previousThreadId && patch.currentThreadName === undefined) {
    p.state.currentThreadName = undefined;
  }
  hydrateCurrentThreadName(p);
}

async function refreshTopicForLoadedThread(chatId: number, p: ProxyConn, replay: boolean): Promise<number | undefined> {
  hydrateCurrentThreadName(p);
  if (!p.state.currentThreadId || (!currentThreadTitle(p) && !projectNameForInstance(p))) return undefined;
  const previousTopicId = topicByChatAndThread.get(threadTopicKey(chatId, p.state.currentThreadId));
  const topicId = await ensureTopicForInstance(chatId, p);
  if (topicId !== undefined && replay && topicId !== previousTopicId) await replayHistoryToTopic(chatId, p, topicId);
  return topicId;
}

function refreshTopicsForInstance(p: ProxyConn, replay: boolean): void {
  for (const chatId of knownChatIds) {
    refreshTopicForLoadedThread(chatId, p, replay).catch((err) => log.line("telegram.topicRefreshError", {
      chatId,
      instanceId: p.state.instanceId,
      message: err?.message || String(err),
    }));
  }
}

function requestThreadList(chatId: number, p: ProxyConn, replay: boolean): void {
  const requestId = nextRpcId("thread-list");
  pendingThreadLists.set(requestId, { chatId, instanceId: p.state.instanceId, replay });
  sendToProxy(p.state.instanceId, {
    type: "rpc-request",
    instanceId: p.state.instanceId,
    requestId,
    method: "thread/list",
    params: {},
  });
}

async function resyncChat(chatId: number, replay: boolean, messageThreadId?: number): Promise<void> {
  rememberChat(chatId);
  if (proxies.size === 0) {
    await safeSendMessage(chatId, "No proxy instances connected. If VS Code was opened before the reconnect patch, reload VS Code once so its proxy can attach to this daemon.", { replyMarkup: mainMenuMarkup(), messageThreadId });
    return;
  }

  const sessions = [...proxies.values()];
  await safeSendMessage(chatId, `Resync started for ${sessions.length} Codex session(s). Topic repair is running in the background.`, {
    replyMarkup: mainMenuMarkup(),
    messageThreadId,
  });

  runResyncJob(chatId, sessions, replay, messageThreadId).catch((err) => log.line("resync.jobError", {
    chatId,
    messageThreadId,
    message: err?.message || String(err),
  }));
}

async function runResyncJob(chatId: number, sessions: ProxyConn[], replay: boolean, messageThreadId?: number): Promise<void> {
  const results = await Promise.allSettled(sessions.map(async (p) => {
    requestThreadList(chatId, p, replay);
    const topicId = await refreshTopicForLoadedThread(chatId, p, replay);
    return { instanceId: p.state.instanceId, ready: topicId !== undefined };
  }));

  const ready = results.filter((result) => result.status === "fulfilled" && result.value.ready).length;
  const waiting = results.filter((result) => result.status === "fulfilled" && !result.value.ready).length;
  const failed = results.filter((result) => result.status === "rejected").length;
  for (const result of results) {
    if (result.status === "rejected") {
      log.line("resync.sessionError", { chatId, message: result.reason?.message || String(result.reason) });
    }
  }

  await safeSendMessage(chatId, `Resync finished for ${sessions.length} Codex session(s). ${ready} ready, ${waiting} waiting for thread title/state, ${failed} failed.`, {
    replyMarkup: mainMenuMarkup(),
    messageThreadId,
  });
}

function sanitizeTopicName(name: string): string {
  return name.replace(/\s+/g, " ").trim().slice(0, 96) || "Codex";
}

function textFromContent(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (typeof part?.text === "string") return part.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function historyEntryFromItem(item: any, threadId: string, turnId?: string): HistoryEntry | undefined {
  if (!item || typeof item !== "object") return undefined;
  if (item.type === "userMessage") {
    const text = textFromContent(item.content).trim();
    if (!text) return undefined;
    return { threadId, turnId, itemId: item.id, role: "user", text, at: Date.now() };
  }
  if (item.type === "agentMessage") {
    const text = String(item.text || "").trim();
    if (!text) return undefined;
    return { threadId, turnId, itemId: item.id, role: "assistant", text, phase: item.phase, at: Date.now() };
  }
  if (item.type === "commandExecution") {
    const command = String(item.command || "").trim();
    const output = String(item.aggregatedOutput || "").trim();
    if (!command && !output) return undefined;
    const text = [command ? `$ ${command}` : undefined, output].filter(Boolean).join("\n");
    return { threadId, turnId, itemId: item.id, role: "command", text: text.slice(0, 3000), at: Date.now() };
  }
  return undefined;
}

function recordHistoryEntry(p: ProxyConn, entry: HistoryEntry): void {
  if (entry.itemId && p.seenItemIds.has(entry.itemId)) return;
  if (entry.itemId) p.seenItemIds.add(entry.itemId);
  p.history.push(entry);
  if (p.history.length > 500) p.history.splice(0, p.history.length - 500);
}

function recordCompletedItem(p: ProxyConn, params: any): void {
  const threadId = params?.threadId;
  if (typeof threadId !== "string") return;
  const entry = historyEntryFromItem(params.item, threadId, params.turnId);
  if (entry?.role === "assistant") {
    entry.model = p.state.currentModel;
    entry.effort = p.state.currentEffort;
  }
  if (entry) recordHistoryEntry(p, entry);
}

function liveNotificationKey(evt: Extract<DaemonEvent, { type: "codex-notification" }>): string | undefined {
  const p = evt.message.params || {};
  if (evt.message.method === "item/completed" && typeof p.item?.id === "string") {
    return `item/completed:${p.threadId || ""}:${p.turnId || ""}:${p.item.id}`;
  }
  if (evt.message.method === "turn/completed" && typeof p.turn?.id === "string") {
    return `turn/completed:${p.threadId || ""}:${p.turn.id}:${p.turn?.status || ""}`;
  }
  return undefined;
}

function shouldSendLiveNotification(p: ProxyConn, evt: Extract<DaemonEvent, { type: "codex-notification" }>): boolean {
  const threadId = notificationThreadId(evt);
  if (threadId && p.state.currentThreadId && threadId !== p.state.currentThreadId) {
    log.line("telegram.liveBackgroundThreadSkipped", {
      instanceId: p.state.instanceId,
      threadId,
      currentThreadId: p.state.currentThreadId,
      method: evt.message.method,
    });
    return false;
  }
  const key = liveNotificationKey(evt);
  if (!key) return true;
  if (p.sentNotificationKeys.has(key)) {
    log.line("telegram.liveDuplicateSkipped", { instanceId: p.state.instanceId, key });
    return false;
  }
  p.sentNotificationKeys.add(key);
  if (p.sentNotificationKeys.size > 2000) {
    const first = p.sentNotificationKeys.values().next().value;
    if (first) p.sentNotificationKeys.delete(first);
  }
  return true;
}

function scheduleAssistantFlush(instanceId: string, delayMs = 1500): void {
  const p = proxies.get(instanceId);
  if (!p || p.flushTimer) return;
  p.flushTimer = setTimeout(() => {
    flushAssistantBuffer(instanceId).catch((err) => log.line("telegram.flushError", {
      instanceId,
      message: err?.message || String(err),
    }));
  }, delayMs);
}

function splitAssistantFlushText(text: string): { sendText: string; carryText: string } {
  if (!text.trim()) return { sendText: "", carryText: text };
  if (/[\s.!?,;:)\]\}"'`>]$/.test(text)) return { sendText: text, carryText: "" };

  const minBoundary = Math.max(0, text.length - 80);
  let boundary = -1;
  for (const pattern of [/\s/g, /[.!?,;:)\]\}"'`>]/g]) {
    for (const match of text.matchAll(pattern)) {
      if (match.index !== undefined && match.index >= minBoundary) boundary = Math.max(boundary, match.index);
    }
  }

  if (boundary > 0) {
    return {
      sendText: text.slice(0, boundary + 1),
      carryText: text.slice(boundary + 1),
    };
  }
  return { sendText: text, carryText: "" };
}

function completedUserMessageText(evt: Extract<DaemonEvent, { type: "codex-notification" }>): string | undefined {
  const item = evt.message.params?.item;
  if (evt.message.method !== "item/completed" || item?.type !== "userMessage") return undefined;
  const text = textFromContent(item.content).trim();
  return text || undefined;
}

function notificationThreadId(evt: Extract<DaemonEvent, { type: "codex-notification" }>): string | undefined {
  const threadId = evt.message.params?.threadId;
  return typeof threadId === "string" && threadId ? threadId : undefined;
}

async function sendLiveUserMessage(p: ProxyConn, threadId: string | undefined, text: string): Promise<void> {
  p.assistantHeaderSent = false;
  p.resetAssistantHeaderAfterFlush = false;
  if (consumeTelegramUserEcho(p, text)) return;
  const targets = threadId ? topicTargetsForThread(p.state.instanceId, threadId) : topicTargetsForInstance(p.state.instanceId);
  if (targets.length === 0) {
    log.line("telegram.userMessageNoTopic", {
      instanceId: p.state.instanceId,
      threadId,
      currentThreadId: p.state.currentThreadId,
    });
    return;
  }
  for (const target of targets) {
    await safeSendMessage(target.chatId, `${speakerBanner("User")}\n${text}`, {
      messageThreadId: target.messageThreadId,
      instanceId: p.state.instanceId,
    });
  }
}

function formatHistoryEntry(entry: HistoryEntry): string {
  const assistantLabel = ["Codex", [displayModelName(entry.model), displayEffort(entry.effort)].filter(Boolean).join(" ")].filter(Boolean).join(" - ");
  const label = entry.role === "user" ? "User" : entry.role === "assistant" ? assistantLabel : entry.role === "command" ? "Command" : "System";
  return `${speakerBanner(`${label}${entry.phase ? ` (${entry.phase})` : ""}`)}\n${entry.text}`;
}

function compactReplayEntries(entries: HistoryEntry[]): HistoryEntry[] {
  const selected: HistoryEntry[] = [];
  let users = 0;
  let assistants = 0;

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.role === "user") {
      if (users >= 5) continue;
      users++;
      selected.push(entry);
    } else if (entry.role === "assistant") {
      if (assistants >= 5) continue;
      assistants++;
      selected.push(entry);
    }
    if (users >= 5 && assistants >= 5) break;
  }

  return selected.reverse();
}

function markHistoryReplayed(chatId: number, messageThreadId: number, threadId: string, p?: ProxyConn): void {
  const replayKey = historyReplayKey(chatId, messageThreadId, threadId);
  replayedHistoryKeys.add(replayKey);
  p?.replayedTopicKeys.add(replayKey);
  persistState();
}

async function replayHistoryToTopic(chatId: number, p: ProxyConn, messageThreadId: number): Promise<void> {
  const threadId = p.state.currentThreadId;
  if (!threadId) {
    await safeSendMessage(chatId, "No Codex thread is loaded in this session yet.", {
      messageThreadId,
      instanceId: p.state.instanceId,
    });
    return;
  }

  const replayKey = historyReplayKey(chatId, messageThreadId, threadId);
  if (p.replayedTopicKeys.has(replayKey) || replayedHistoryKeys.has(replayKey)) return;
  markHistoryReplayed(chatId, messageThreadId, threadId, p);

  const title = currentThreadTitle(p) || threadId;
  const cached = compactReplayEntries(p.history.filter((entry) => entry.threadId === threadId));
  if (cached.length > 0) {
    await safeSendMessage(chatId, [`History: ${title}`, ...cached.map(formatHistoryEntry)].join("\n\n"), {
      messageThreadId,
      instanceId: p.state.instanceId,
    });
  } else {
    await safeSendMessage(chatId, `History: ${title}\nNo live transcript cached yet. Requesting full thread history...`, {
      messageThreadId,
      instanceId: p.state.instanceId,
    });
  }

  requestThreadHistory(chatId, p, threadId, messageThreadId);
}

function requestThreadHistory(chatId: number, p: ProxyConn, threadId: string, messageThreadId: number): void {
  const requestId = nextRpcId("history");
  pendingHistoryReads.set(requestId, { chatId, instanceId: p.state.instanceId, threadId, messageThreadId });
  sendToProxy(p.state.instanceId, {
    type: "rpc-request",
    instanceId: p.state.instanceId,
    requestId,
    method: "thread/read",
    params: { threadId, includeTurns: true },
  });
}

function extractHistoryFromThreadRead(result: any, fallbackThreadId: string): HistoryEntry[] {
  const root = result?.thread || result?.data || result;
  const turns = Array.isArray(root?.turns) ? root.turns : Array.isArray(result?.turns) ? result.turns : [];
  const entries: HistoryEntry[] = [];

  if (turns.length > 0) {
    for (const turn of turns) {
      const turnId = turn?.id || turn?.turn?.id;
      const threadId = turn?.threadId || fallbackThreadId;
      const items = Array.isArray(turn?.items) ? turn.items : Array.isArray(turn?.turn?.items) ? turn.turn.items : [];
      for (const item of items) {
        const entry = historyEntryFromItem(item, threadId, turnId);
        if (entry) entries.push(entry);
      }
    }
    return entries;
  }

  const items = Array.isArray(root?.items) ? root.items : Array.isArray(result?.items) ? result.items : [];
  for (const item of items) {
    const entry = historyEntryFromItem(item, fallbackThreadId, item?.turnId);
    if (entry) entries.push(entry);
  }
  return entries;
}

async function handleHistoryResult(requestId: JsonRpcId, result: any, error: any): Promise<void> {
  const pending = pendingHistoryReads.get(requestId);
  if (!pending) return;
  pendingHistoryReads.delete(requestId);

  const p = proxies.get(pending.instanceId);
  if (!p) return;
  if (error) {
    await safeSendMessage(pending.chatId, `Could not read thread history: ${JSON.stringify(error)}`, {
      messageThreadId: pending.messageThreadId,
      instanceId: pending.instanceId,
    });
    return;
  }

  const entries = extractHistoryFromThreadRead(result, pending.threadId);
  for (const entry of entries) recordHistoryEntry(p, entry);
  const replayEntries = compactReplayEntries(entries);
  if (replayEntries.length === 0) return;

  await safeSendMessage(pending.chatId, [`Recent thread history`, ...replayEntries.map(formatHistoryEntry)].join("\n\n"), {
    messageThreadId: pending.messageThreadId,
    instanceId: pending.instanceId,
  });
}

async function handleThreadListResult(requestId: JsonRpcId, result: any, error: any): Promise<void> {
  const pending = pendingThreadLists.get(requestId);
  if (!pending) return;
  pendingThreadLists.delete(requestId);

  const p = proxies.get(pending.instanceId);
  if (!p) return;
  if (error) {
    await safeSendMessage(pending.chatId, `Could not refresh thread list for ${shortId(pending.instanceId)}: ${JSON.stringify(error)}`, {
      instanceId: pending.instanceId,
    });
    return;
  }

  rememberThreadList(p, result);
  await refreshTopicForLoadedThread(pending.chatId, p, pending.replay);
  maybeRenameCurrentThreadToCwd(p, "thread-list");
}

function handleThreadRenameResult(requestId: JsonRpcId, result: any, error: any): void {
  const pending = pendingThreadRenames.get(requestId);
  if (!pending) return;
  pendingThreadRenames.delete(requestId);

  const p = proxies.get(pending.instanceId);
  if (!p) return;
  if (p.threadRenameInflight.get(pending.threadId) === pending.name) {
    p.threadRenameInflight.delete(pending.threadId);
  }
  if (error) {
    log.line("thread.renameToCwd.error", {
      instanceId: pending.instanceId,
      threadId: pending.threadId,
      name: pending.name,
      error: typeof error?.message === "string" ? error.message : JSON.stringify(error),
    });
    return;
  }

  p.threadNames.set(pending.threadId, pending.name);
  if (p.state.currentThreadId === pending.threadId) p.state.currentThreadName = pending.name;
  refreshTopicsForInstance(p, true);
  log.line("thread.renameToCwd.ok", {
    instanceId: pending.instanceId,
    threadId: pending.threadId,
    name: pending.name,
    result: result === undefined ? undefined : true,
  });
}

function rememberThreadList(p: ProxyConn, result: any): void {
  let changed = false;
  const threads = Array.isArray(result?.data) ? result.data : Array.isArray(result?.threads) ? result.threads : [];
  for (const thread of threads) {
    if (typeof thread?.id !== "string") continue;
    const name = typeof thread.name === "string" && thread.name.trim()
      ? thread.name.trim()
      : typeof thread.preview === "string" && thread.preview.trim()
        ? thread.preview.trim().split(/\r?\n/)[0].slice(0, 48)
        : undefined;
    if (name) {
      if (p.threadNames.get(thread.id) !== name) changed = true;
      p.threadNames.set(thread.id, name);
    }
    if (thread.id === p.state.currentThreadId && name && p.state.currentThreadName !== name) {
      p.state.currentThreadName = name;
      changed = true;
    }
  }
  if (changed) refreshTopicsForInstance(p, true);
}

function approvalDecisionFor(action: string): any {
  // IMPORTANT: this shape is provisional. The proxy should trace VS Code's real responses and update this mapper.
  if (action === "accept") return "accept";
  if (action === "acceptSession") return "acceptForSession";
  if (action === "decline") return "decline";
  return "cancel";
}

function normalizeTelegramText(text: string): string {
  return text.trim().replace(/^(\/[a-zA-Z0-9_]+)@[a-zA-Z0-9_]+(\s|$)/, "$1$2").trim();
}

function userEchoKey(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function rememberTelegramUserEcho(p: ProxyConn, text: string): void {
  const key = userEchoKey(text);
  if (!key) return;
  p.pendingTelegramUserEchoes.set(key, (p.pendingTelegramUserEchoes.get(key) || 0) + 1);
  if (p.pendingTelegramUserEchoes.size > 200) {
    const first = p.pendingTelegramUserEchoes.keys().next().value;
    if (first) p.pendingTelegramUserEchoes.delete(first);
  }
}

function consumeTelegramUserEcho(p: ProxyConn, text: string): boolean {
  const key = userEchoKey(text);
  const count = p.pendingTelegramUserEchoes.get(key) || 0;
  if (count <= 0) return false;
  if (count === 1) p.pendingTelegramUserEchoes.delete(key);
  else p.pendingTelegramUserEchoes.set(key, count - 1);
  return true;
}

function helpText(): string {
  return [
    "Codex Teleproxy commands:",
    "/status - connected VS Code/Codex proxy instances",
    "/settings - view and change runtime-safe daemon knobs",
    "/resync - refresh session titles, recreate missing topics, and replay history",
    "/bind <instanceId> - bind the current Telegram topic to a loaded Codex thread",
    "/select <instanceId> - select this Telegram chat's target instance",
    "/steer <text> - force turn/steer into active turn",
    "/startturn <text> - force new turn/start on current thread",
    "/interrupt - interrupt active turn",
    "Any other message: auto; steers if active, starts a new turn if idle."
  ].join("\n");
}

function statusText(chatId?: number): string {
  if (proxies.size === 0) return "No proxy instances connected.";
  return [...proxies.values()].map(p => {
    const s = p.state;
    const mark = chatId !== undefined && s.instanceId === selectedByChatId.get(chatId) ? "*" : " ";
    const model = [displayModelName(s.currentModel), displayEffort(s.currentEffort)].filter(Boolean).join(" ") || "?";
    const project = projectNameForInstance(p) || "?";
    const launcher = basenameFromPath(s.cwd) || "?";
    return `${mark} ${s.instanceId}\n  folder=${project}\n  launcher=${launcher}\n  thread=${s.currentThreadId || "?"}\n  model=${model}\n  turn=${s.activeTurnId || "-"}\n  active=${!!s.active} approval=${!!s.waitingOnApproval}`;
  }).join("\n\n");
}

function shortId(id: string): string { return id.slice(0, 8); }

function formatCodexResponseError(evt: Extract<DaemonEvent, { type: "codex-response" }>): string | undefined {
  const error = evt.message.error;
  if (!error) return undefined;
  const params = evt.requestParams || {};
  if (
    evt.requestMethod === "experimentalFeature/enablement/set" &&
    typeof error.message === "string" &&
    error.message.includes("unsupported feature enablement `workspace_dependencies`")
  ) {
    return undefined;
  }
  const details = [
    `Codex request failed on ${shortId(evt.instanceId)}`,
    evt.requestMethod ? `method: ${evt.requestMethod}` : undefined,
    typeof params.threadId === "string" ? `thread: ${shortId(params.threadId)}` : undefined,
    typeof error.message === "string" ? `error: ${error.message}` : `error: ${JSON.stringify(error)}`,
    error.code !== undefined ? `code: ${error.code}` : undefined,
  ].filter(Boolean);
  return details.join("\n");
}

async function reportCodexResponseError(evt: Extract<DaemonEvent, { type: "codex-response" }>): Promise<void> {
  const text = formatCodexResponseError(evt);
  if (!text) return;
  for (const target of topicTargetsForInstance(evt.instanceId)) {
    await safeSendMessage(target.chatId, text, {
      messageThreadId: target.messageThreadId,
      instanceId: evt.instanceId,
    });
  }
}

function handleProxyEvent(conn: ProxyConn, evt: DaemonEvent): void {
  log.line("proxy.event", evt);
  if (evt.type === "hello") {
    conn.state = evt.state;
    proxies.set(evt.state.instanceId, conn);
    if (evt.state.currentThreadId && hasPersistedTopicForThread(evt.state.currentThreadId)) {
      markLoadedThread(evt.state.instanceId, evt.state.currentThreadId);
    }
    for (const chatId of knownChatIds) {
      const selected = selectedByChatId.get(chatId);
      if (!selected || !proxies.has(selected)) selectedByChatId.set(chatId, evt.state.instanceId);
    }
    refreshTopicsForInstance(conn, true);
    maybeRenameCurrentThreadToCwd(conn, "hello");
    return;
  }
  if (evt.type === "state") {
    const p = proxies.get(evt.state.instanceId);
    if (p) {
      const patch = { ...evt.state };
      const nextThreadId = patch.currentThreadId;
      if (
        nextThreadId !== undefined &&
        nextThreadId !== p.state.currentThreadId &&
        !isLoadedThread(p.state.instanceId, nextThreadId)
      ) {
        log.line("proxy.stateThreadIgnored", {
          instanceId: p.state.instanceId,
          currentThreadId: p.state.currentThreadId,
          ignoredThreadId: nextThreadId,
        });
        delete patch.currentThreadId;
        delete patch.currentThreadName;
      }
      mergeProxyState(p, patch);
      if (patch.currentThreadId !== undefined || patch.currentThreadName !== undefined || patch.workspaceCwd !== undefined) {
        refreshTopicsForInstance(p, true);
        maybeRenameCurrentThreadToCwd(p, "state");
      }
    }
    return;
  }
  if (evt.type === "codex-response") {
    const p = proxies.get(evt.instanceId);
    if (p) {
      const workspaceChanged = applyWorkspaceState(p, workspaceStateFromProtocolParams(evt.requestParams || {}));
      if (evt.requestMethod === "thread/start" || evt.requestMethod === "thread/resume" || evt.requestMethod === "thread/fork" || evt.requestMethod === "thread/read") {
        const threadPatch = threadStateFromProtocolResult(evt.message.result, evt.requestParams?.threadId);
        markLoadedThread(evt.instanceId, threadPatch.currentThreadId);
        mergeProxyState(p, {
          instanceId: evt.instanceId,
          ...threadPatch,
        });
        refreshTopicsForInstance(p, true);
      } else if (workspaceChanged) {
        refreshTopicsForInstance(p, true);
      }
      applyModelState(p, modelStateFromProtocolParams(evt.requestParams || {}));
      applyModelState(p, modelStateFromProtocolResult(evt.message.result));
      maybeRenameCurrentThreadToCwd(p, "codex-response");
    }
    if (p && evt.requestMethod === "thread/list") rememberThreadList(p, evt.message.result);
    if (evt.message.error) {
      reportCodexResponseError(evt).catch((err) => log.line("codexResponse.reportError", {
        instanceId: evt.instanceId,
        requestId: evt.requestId,
        message: err?.message || String(err),
      }));
    }
    return;
  }
  if (evt.type === "proxy-result") {
    if (pendingHistoryReads.has(evt.requestId)) {
      handleHistoryResult(evt.requestId, evt.result, evt.error).catch((err) => log.line("history.resultError", {
        requestId: evt.requestId,
        message: err?.message || String(err),
      }));
    } else if (pendingThreadLists.has(evt.requestId)) {
      handleThreadListResult(evt.requestId, evt.result, evt.error).catch((err) => log.line("threadList.resultError", {
        requestId: evt.requestId,
        message: err?.message || String(err),
      }));
    } else if (pendingThreadRenames.has(evt.requestId)) {
      handleThreadRenameResult(evt.requestId, evt.result, evt.error);
    }
    return;
  }
  if (evt.type === "approval-request") {
    const conn = proxies.get(evt.instanceId);
    if (conn && applyWorkspaceState(conn, workspaceStateFromProtocolParams(evt.params || {}))) {
      refreshTopicsForInstance(conn, true);
      maybeRenameCurrentThreadToCwd(conn, "approval-request");
    }
    const targets = topicTargetsForInstance(evt.instanceId);
    if (targets.length === 0) return;
    const p = evt.params || {};
    const text = [
      `Codex approval request on ${shortId(evt.instanceId)}`,
      `method: ${evt.method}`,
      p.command ? `command: ${Array.isArray(p.command) ? p.command.join(" ") : p.command}` : undefined,
      p.cwd ? `cwd: ${p.cwd}` : undefined,
      p.reason ? `reason: ${p.reason}` : undefined,
      p.grantRoot ? `grantRoot: ${p.grantRoot}` : undefined,
    ].filter(Boolean).join("\n");
    for (const target of targets) {
      const token = String(++approvalSeq);
      approvalTokens.set(token, { chatId: target.chatId, instanceId: evt.instanceId, requestId: evt.requestId, method: evt.method });
      safeSendMessage(target.chatId, text, { messageThreadId: target.messageThreadId, instanceId: evt.instanceId, replyMarkup: { inline_keyboard: [[
          { text: "Accept", callback_data: `appr:${token}:accept` },
          { text: "Session", callback_data: `appr:${token}:acceptSession` },
          { text: "Decline", callback_data: `appr:${token}:decline` },
          { text: "Cancel", callback_data: `appr:${token}:cancel` },
        ]] } }).catch(() => undefined);
    }
    return;
  }
  if (evt.type === "codex-notification") {
    const p = proxies.get(evt.instanceId);
    if (p) {
      applyModelState(p, modelStateFromProtocolParams(evt.message.params || {}));
      if (applyWorkspaceState(p, workspaceStateFromProtocolParams(evt.message.params || {}))) {
        refreshTopicsForInstance(p, true);
      }
    }
    if (p && evt.message.method === "turn/started") {
      const threadId = notificationThreadId(evt);
      if (threadId) {
        markLoadedThread(evt.instanceId, threadId);
        mergeProxyState(p, { instanceId: evt.instanceId, currentThreadId: threadId });
        refreshTopicsForInstance(p, true);
      }
    }
    if (p && evt.message.method === "thread/name/updated") {
      const threadId = evt.message.params?.threadId;
      const name = evt.message.params?.threadName;
      if (typeof threadId === "string" && typeof name === "string" && name.trim()) {
        p.threadNames.set(threadId, name.trim());
        if (p.state.currentThreadId === threadId) p.state.currentThreadName = name.trim();
        refreshTopicsForInstance(p, true);
      }
    }
    if (p) maybeRenameCurrentThreadToCwd(p, "codex-notification");
    if (p && evt.message.method === "item/completed") recordCompletedItem(p, evt.message.params || {});

    if (evt.message.method === "item/completed" && evt.message.params?.item?.type === "commandExecution" && !mirrorCommandExecutions) {
      return;
    }
    if (!p) return;
    if (evt.message.method === "turn/started") {
      p.assistantHeaderSent = false;
      p.resetAssistantHeaderAfterFlush = false;
    }
    if (!shouldSendLiveNotification(p, evt)) return;
    const userText = completedUserMessageText(evt);
    if (userText) {
      sendLiveUserMessage(p, notificationThreadId(evt), userText).catch((err) => log.line("telegram.userMessageSendError", {
        instanceId: evt.instanceId,
        threadId: notificationThreadId(evt),
        message: err?.message || String(err),
      }));
      return;
    }
    const formatted = formatEventForTelegram(evt);
    if (!formatted) return;
    if (evt.message.method === "item/completed" && evt.message.params?.item?.type === "commandExecution") {
      const targets = topicTargetsForInstance(evt.instanceId);
      for (const target of targets) {
        safeSendMessage(target.chatId, `${codexSpeakerHeader(p)}\n${formatted.trimStart()}`, {
          messageThreadId: target.messageThreadId,
          instanceId: evt.instanceId,
        }).catch((err) => log.line("telegram.commandSendError", {
          instanceId: evt.instanceId,
          message: err?.message || String(err),
        }));
      }
      return;
    }
    const targets = topicTargetsForInstance(evt.instanceId);
    if (targets.length === 0) return;
    if (evt.message.method === "turn/completed") p.resetAssistantHeaderAfterFlush = true;
    p.assistantBuffer += formatted;
    scheduleAssistantFlush(evt.instanceId);
    return;
  }
  if (evt.type === "proxy-error") {
    for (const target of topicTargetsForInstance(evt.instanceId)) {
      safeSendMessage(target.chatId, `Proxy error on ${shortId(evt.instanceId)}: ${evt.message}`, {
        messageThreadId: target.messageThreadId,
        instanceId: evt.instanceId,
      }).catch(() => undefined);
    }
  }
}

async function flushAssistantBuffer(instanceId: string): Promise<void> {
  const p = proxies.get(instanceId);
  if (!p) return;
  if (p.flushTimer) clearTimeout(p.flushTimer);
  p.flushTimer = undefined;

  if (p.assistantFlushing) {
    scheduleAssistantFlush(instanceId, 500);
    return;
  }

  let nextDelayMs: number | undefined;
  p.assistantFlushing = true;
  try {
    const targets = topicTargetsForInstance(instanceId);
    if (targets.length === 0) {
      if (p.assistantBuffer.trim()) {
        refreshTopicsForInstance(p, true);
        nextDelayMs = 5000;
      }
      return;
    }

    const { sendText, carryText } = splitAssistantFlushText(p.assistantBuffer);
    p.assistantBuffer = carryText;
    if (sendText.trim()) {
      const body = p.assistantHeaderSent ? sendText.trimStart() : `${codexSpeakerHeader(p)}\n${sendText.trimStart()}`;
      let allOk = true;
      for (const target of targets) {
        const ok = await safeSendMessage(target.chatId, body, {
          messageThreadId: target.messageThreadId,
          instanceId,
        });
        allOk = allOk && ok;
      }
      if (!allOk) {
        p.assistantBuffer = sendText + p.assistantBuffer;
        nextDelayMs = 3000;
        return;
      }
      p.assistantHeaderSent = true;
    }
    if (p.resetAssistantHeaderAfterFlush && !p.assistantBuffer.trim()) {
      p.assistantHeaderSent = false;
      p.resetAssistantHeaderAfterFlush = false;
    }
  } finally {
    p.assistantFlushing = false;
    if (p.assistantBuffer.trim()) scheduleAssistantFlush(instanceId, nextDelayMs ?? 1500);
  }
}

const server = net.createServer((socket) => {
  if (rejectUnauthorizedRemote(socket.remoteAddress, "proxy-ipc")) {
    socket.destroy();
    return;
  }
  socket.setKeepAlive(true, 30_000);
  let conn: ProxyConn = {
    socket,
    state: { instanceId: "unknown", pid: -1, argv: [], cwd: "", connectedAt: Date.now() },
    assistantBuffer: "",
    assistantHeaderSent: false,
    resetAssistantHeaderAfterFlush: false,
    assistantFlushing: false,
    threadNames: new Map(),
    threadRenameInflight: new Map(),
    history: [],
    seenItemIds: new Set(),
    sentNotificationKeys: new Set(),
    replayedTopicKeys: new Set(),
    pendingTelegramUserEchoes: new Map(),
  };
  conn.heartbeatTimer = setInterval(() => {
    if (!socket.destroyed && socket.writable) writeJsonl(socket, { type: "ping" } satisfies DaemonCommand);
  }, 10_000);
  conn.heartbeatTimer.unref?.();
  const reader = new JsonlReader(socket, "proxy-ipc");
  reader.on("message", (evt: DaemonEvent) => handleProxyEvent(conn, evt));
  reader.on("error", (err) => log.line("proxy.readerError", { instanceId: conn.state.instanceId, message: err.message }));
  socket.on("error", (err) => log.line("proxy.socketError", { instanceId: conn.state.instanceId, message: err.message }));
  socket.on("close", () => {
    if (conn.heartbeatTimer) clearInterval(conn.heartbeatTimer);
    if (conn.state.instanceId !== "unknown") {
      proxies.delete(conn.state.instanceId);
      log.line("proxy.disconnected", conn.state.instanceId);
    }
  });
});

server.listen(port, host, () => {
  console.log(`[codex-teleproxy-daemon] listening on ${host}:${port}`);
});

function writeJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function chatIdFromControlUrl(url: URL): number | undefined {
  const explicit = Number(url.searchParams.get("chatId") || "");
  if (Number.isFinite(explicit) && explicit !== 0) return explicit;
  if (fixedChatId) return fixedChatId;
  if (knownChatIds.size === 1) return [...knownChatIds][0];
  return undefined;
}

const controlServer = http.createServer((req, res) => {
  if (rejectUnauthorizedRemote(req.socket.remoteAddress, "control")) {
    writeJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }
  const url = new URL(req.url || "/", `http://${host}:${controlPort}`);
  if (rejectUnauthorizedControl(req, url)) {
    writeJson(res, 401, { ok: false, error: "Unauthorized" });
    return;
  }
  if (req.method === "GET" && url.pathname === "/health") {
    writeJson(res, 200, { ok: true, proxies: proxies.size });
    return;
  }
  if ((req.method === "POST" || req.method === "GET") && url.pathname === "/resync") {
    const chatId = chatIdFromControlUrl(url);
    if (chatId === undefined) {
      writeJson(res, 409, { ok: false, error: "No Telegram chat is known yet. Use /start in Telegram first or pass ?chatId=..." });
      return;
    }
    resyncChat(chatId, false)
      .then(() => writeJson(res, 200, { ok: true, chatId, proxies: proxies.size }))
      .catch((err) => {
        log.line("control.resyncError", { chatId, message: err?.message || String(err) });
        writeJson(res, 500, { ok: false, error: err?.message || String(err) });
      });
    return;
  }
  writeJson(res, 404, { ok: false, error: "Not found" });
});

controlServer.listen(controlPort, host, () => {
  console.log(`[codex-teleproxy-daemon] control listening on http://${host}:${controlPort}`);
});

bot.startPolling().catch((err: unknown) => {
  console.error("telegram polling stopped", err);
  process.exit(1);
});
