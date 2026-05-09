import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DaemonEvent } from "./common/types.js";

if (typeof net.setDefaultAutoSelectFamily === "function") {
  // Telegram publishes IPv6 records, but this Docker host has no usable IPv6 route.
  net.setDefaultAutoSelectFamily(false);
}

export interface TelegramConfig {
  token: string;
  allowedUserIds: Set<number>;
  fixedChatId?: number;
}

export interface TelegramHandlers {
  onText(chatId: number, userId: number, text: string, messageThreadId?: number): Promise<void>;
  onCallback(chatId: number, userId: number, callbackId: string, data: string, messageThreadId?: number): Promise<void>;
}

export interface SendMessageOptions {
  replyMarkup?: any;
  messageThreadId?: number;
  parseMode?: "HTML";
}

export interface LocalFileLink {
  label: string;
  filePath: string;
}

export interface ForumTopic {
  message_thread_id: number;
  name: string;
  icon_color?: number;
  icon_custom_emoji_id?: string;
}

export class TelegramBot {
  private offset = 0;
  private learnedChatId?: number;

  constructor(private cfg: TelegramConfig, private handlers: TelegramHandlers) {}

  get chatId(): number | undefined {
    return this.cfg.fixedChatId ?? this.learnedChatId;
  }

  async startPolling(): Promise<void> {
    for (;;) {
      try {
        const updates = await this.api("getUpdates", {
          offset: this.offset,
          timeout: 30,
          allowed_updates: ["message", "callback_query"],
        }, { timeoutMs: 35_000 });
        for (const u of updates.result || []) {
          this.offset = Math.max(this.offset, u.update_id + 1);
          await this.handleUpdate(u);
        }
      } catch (err: any) {
        console.error("[telegram] polling error", err?.message || err);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  private async handleUpdate(u: any): Promise<void> {
    const message = u.message || u.edited_message;
    if (message?.text) {
      const userId = Number(message.from?.id);
      const chatId = Number(message.chat?.id);
      const messageThreadId = typeof message.message_thread_id === "number" ? message.message_thread_id : undefined;
      console.error(`[telegram] message chat=${chatId} thread=${messageThreadId ?? "-"} user=${userId} text=${JSON.stringify(message.text)}`);
      if (!this.cfg.allowedUserIds.has(userId)) {
        console.error(`[telegram] rejected unauthorized user=${userId}`);
        await this.sendMessage(chatId, "Not authorised.");
        return;
      }
      if (!this.cfg.fixedChatId) this.learnedChatId = chatId;
      await this.handlers.onText(chatId, userId, message.text, messageThreadId);
      return;
    }

    const cb = u.callback_query;
    if (cb?.data) {
      const userId = Number(cb.from?.id);
      const chatId = Number(cb.message?.chat?.id);
      const messageThreadId = typeof cb.message?.message_thread_id === "number" ? cb.message.message_thread_id : undefined;
      console.error(`[telegram] callback chat=${chatId} thread=${messageThreadId ?? "-"} user=${userId} data=${JSON.stringify(cb.data)}`);
      if (!this.cfg.allowedUserIds.has(userId)) {
        console.error(`[telegram] rejected unauthorized callback user=${userId}`);
        await this.answerCallbackQuery(cb.id, "Not authorised.");
        return;
      }
      if (!this.cfg.fixedChatId) this.learnedChatId = chatId;
      await this.handlers.onCallback(chatId, userId, cb.id, cb.data, messageThreadId);
    }
  }

  async sendMessage(chatId: number, text: string, optionsOrReplyMarkup?: SendMessageOptions | any): Promise<void> {
    const options = normalizeSendMessageOptions(optionsOrReplyMarkup);
    let replyMarkup = options.replyMarkup;
    for (const chunk of chunkText(text, 3900)) {
      const body = {
        chat_id: chatId,
        message_thread_id: options.messageThreadId,
        text: chunk,
        parse_mode: options.parseMode,
        reply_markup: replyMarkup,
        disable_web_page_preview: true,
      };
      try {
        await this.api("sendMessage", body);
      } catch (err: any) {
        if (!options.parseMode) throw err;
        await this.api("sendMessage", {
          ...body,
          text: stripHtml(chunk),
          parse_mode: undefined,
        });
      }
      replyMarkup = undefined; // only attach buttons to first chunk
    }
  }

  async sendDocument(chatId: number, filePath: string, optionsOrReplyMarkup?: SendMessageOptions | any): Promise<void> {
    const options = normalizeSendMessageOptions(optionsOrReplyMarkup);
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error(`Not a file: ${filePath}`);
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (options.messageThreadId !== undefined) form.set("message_thread_id", String(options.messageThreadId));
    const bytes = await fs.promises.readFile(filePath);
    form.set("document", new Blob([new Uint8Array(bytes)]), path.basename(filePath));
    await this.apiMultipart("sendDocument", form);
  }

  async answerCallbackQuery(callback_query_id: string, text?: string): Promise<void> {
    await this.api("answerCallbackQuery", { callback_query_id, text });
  }

  async createForumTopic(chatId: number, name: string, iconColor?: number): Promise<ForumTopic> {
    const json = await this.api("createForumTopic", {
      chat_id: chatId,
      name,
      icon_color: iconColor,
    }, { maxAttempts: 1, retry429: false });
    return json.result as ForumTopic;
  }

  async editForumTopic(chatId: number, messageThreadId: number, name: string): Promise<void> {
    await this.api("editForumTopic", {
      chat_id: chatId,
      message_thread_id: messageThreadId,
      name,
    });
  }

  private async api(method: string, body: any, options?: { maxAttempts?: number; retry429?: boolean; timeoutMs?: number }): Promise<any> {
    const maxAttempts = options?.maxAttempts ?? Number(process.env.TELEGRAM_API_MAX_ATTEMPTS || 2);
    const retry429 = options?.retry429 ?? true;
    const timeoutMs = options?.timeoutMs ?? Number(process.env.TELEGRAM_API_TIMEOUT_MS || 8_000);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`https://api.telegram.org/bot${this.cfg.token}/${method}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const json = await res.json();
        if (json.ok) return json;

        const retryAfter = Number(json?.parameters?.retry_after || 0);
        if (retry429 && json.error_code === 429 && retryAfter > 0 && attempt < maxAttempts) {
          await sleep((retryAfter + 1) * 1000);
          continue;
        }
        throw new Error(`${method}: ${JSON.stringify(json)}`);
      } catch (err: any) {
        if (attempt >= maxAttempts) {
          const cause = err?.cause?.code || err?.cause?.message;
          throw new Error(cause ? `${method}: ${err?.message || String(err)} (${cause})` : `${method}: ${err?.message || String(err)}`);
        }
        await sleep(1000 * attempt);
      } finally {
        clearTimeout(timeout);
      }
    }
    throw new Error(`${method}: failed after ${maxAttempts} attempts`);
  }

  private async apiMultipart(method: string, body: FormData): Promise<any> {
    const maxAttempts = Number(process.env.TELEGRAM_API_MAX_ATTEMPTS || 2);
    const timeoutMs = Number(process.env.TELEGRAM_API_TIMEOUT_MS || 8_000);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`https://api.telegram.org/bot${this.cfg.token}/${method}`, {
          method: "POST",
          body,
          signal: controller.signal,
        });
        const json = await res.json();
        if (json.ok) return json;

        const retryAfter = Number(json?.parameters?.retry_after || 0);
        if (json.error_code === 429 && retryAfter > 0 && attempt < maxAttempts) {
          await sleep((retryAfter + 1) * 1000);
          continue;
        }
        throw new Error(`${method}: ${JSON.stringify(json)}`);
      } catch (err: any) {
        if (attempt >= maxAttempts) {
          const cause = err?.cause?.code || err?.cause?.message;
          throw new Error(cause ? `${method}: ${err?.message || String(err)} (${cause})` : `${method}: ${err?.message || String(err)}`);
        }
        await sleep(1000 * attempt);
      } finally {
        clearTimeout(timeout);
      }
    }
    throw new Error(`${method}: failed after ${maxAttempts} attempts`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeSendMessageOptions(optionsOrReplyMarkup?: SendMessageOptions | any): SendMessageOptions {
  if (!optionsOrReplyMarkup) return {};
  if ("replyMarkup" in optionsOrReplyMarkup || "messageThreadId" in optionsOrReplyMarkup || "parseMode" in optionsOrReplyMarkup) return optionsOrReplyMarkup;
  return { replyMarkup: optionsOrReplyMarkup };
}

export function markdownToTelegramHtml(text: string): string {
  const placeholders: string[] = [];
  let out = text.replace(/```(\w+)?\n?([\s\S]*?)```/g, (_m, lang, code) => {
    const label = lang ? `${escapeHtml(String(lang))}\n` : "";
    const html = `<pre>${label}${escapeHtml(String(code).replace(/\s+$/, ""))}</pre>`;
    placeholders.push(html);
    return `\u0000${placeholders.length - 1}\u0000`;
  });

  out = escapeHtml(out);
  out = out.replace(/`([^`\n]+)`/g, (_m, code) => `<code>${code}</code>`);
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, href) => `<a href="${escapeHtml(href)}">${label}</a>`);
  out = out.replace(/\[([^\]\n]+)\]\(((?:[A-Za-z]:[\\/]|file:\/\/|\/)[^)]+)\)/g, (_m, label, href) => `<code>${label}</code>`);
  out = out.replace(/\*\*([^*\n][\s\S]*?[^*\n])\*\*/g, "<b>$1</b>");
  out = out.replace(/(^|[^\*])\*([^*\n]+)\*/g, "$1<i>$2</i>");
  out = out.replace(/__([^_\n][\s\S]*?[^_\n])__/g, "<b>$1</b>");

  return out.replace(/\u0000(\d+)\u0000/g, (_m, idx) => placeholders[Number(idx)] || "");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripHtml(text: string): string {
  return text.replace(/<[^>]*>/g, "");
}

export function chunkText(text: string, max = 3900): string[] {
  const out: string[] = [];
  const lines = (text || "").split(/(\n)/);
  let current = "";

  for (let i = 0; i < lines.length; i += 2) {
    const line = `${lines[i] || ""}${lines[i + 1] || ""}`;
    if (!line) continue;

    if (current && current.length + line.length > max) {
      out.push(current.replace(/\n$/, ""));
      current = "";
    }

    if (line.length <= max) {
      current += line;
      continue;
    }

    for (const part of splitLongLine(line, max)) {
      if (current && current.length + part.length > max) {
        out.push(current.replace(/\n$/, ""));
        current = "";
      }
      if (part.length > max) {
        out.push(part.slice(0, max));
      } else {
        current += part;
      }
    }
  }

  if (current) out.push(current.replace(/\n$/, ""));
  return out;
}

function splitLongLine(line: string, max: number): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest.length > max) {
    let cut = Math.max(rest.lastIndexOf(" ", max), rest.lastIndexOf("/", max), rest.lastIndexOf("\\", max), rest.lastIndexOf(")", max));
    if (cut < max * 0.6) cut = max;
    out.push(rest.slice(0, cut + 1));
    rest = rest.slice(cut + 1);
  }
  if (rest) out.push(rest);
  return out;
}

export function extractLocalFileLinks(text: string): LocalFileLink[] {
  const links: LocalFileLink[] = [];
  const seen = new Set<string>();
  const re = /\[([^\]\n]+)\]\(((?:[A-Za-z]:[\\/]|file:\/\/|\/)[^)]+)\)/g;
  for (const match of text.matchAll(re)) {
    const label = match[1].trim();
    const filePath = normalizeLocalFilePath(match[2]);
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    links.push({ label, filePath });
  }
  return links;
}

function normalizeLocalFilePath(raw: string): string | undefined {
  try {
    const unescaped = decodeURI(raw.trim()).replace(/^file:\/\//i, "");
    if (/^[A-Za-z]:[\\/]/.test(unescaped)) return unescaped.replace(/\//g, "\\");
    if (unescaped.startsWith("/")) return unescaped;
    return undefined;
  } catch {
    return undefined;
  }
}

export function formatEventForTelegram(evt: DaemonEvent): string | null {
  if (evt.type !== "codex-notification") return null;
  const m = evt.message;
  const p = m.params || {};
  if (m.method === "item/completed" && p.item?.type === "userMessage") {
    return null;
  }
  if (m.method === "item/completed" && p.item?.type === "commandExecution") {
    const command = p.item.command ? `$ ${p.item.command}` : "";
    const output = p.item.aggregatedOutput ? stripAnsi(String(p.item.aggregatedOutput)) : "";
    const body = truncateCommandBlock([command, output].filter(Boolean).join("\n"));
    return body ? `\n---\nCommand\n\`\`\`powershell\n${body}\n\`\`\`` : null;
  }
  if (m.method === "item/agentMessage/delta") return p.delta || p.text || null;
  if (m.method === "turn/completed") return `\n✅ Codex turn completed: ${p.turn?.status || "unknown"}`;
  if (m.method === "error") return `\n❌ Codex error: ${p.error?.message || JSON.stringify(p)}`;
  if (m.method === "thread/status/changed") return null;
  return null;
}

function truncateCommandBlock(text: string): string {
  const max = 1800;
  if (text.length <= max) return text;
  const omitted = text.length - max;
  return `${text.slice(0, max).trimEnd()}\n\n# ... truncated ${omitted} chars; open the Codex session/log for the full command output`;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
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
