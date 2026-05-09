import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type LogLevel = "off" | "error" | "info" | "debug";

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_RETENTION_BYTES = 256 * 1024 * 1024;
const NOISY_PROTOCOL_EVENTS = new Set([
  "client.to.server",
  "server.to.client",
  "proxy.event",
]);

function defaultLogDir(): string {
  return path.join(os.homedir(), ".codex-teleproxy", "logs");
}

export class Logger {
  private file: string;
  private bytesWritten = 0;
  private readonly dir: string;
  private readonly maxFileBytes: number;
  private readonly retentionBytes: number;
  private readonly level: LogLevel;
  private readonly logProtocol: boolean;

  constructor(name: string) {
    this.dir = process.env.TELEPROXY_LOG_DIR || defaultLogDir();
    this.maxFileBytes = envNumber("TELEPROXY_LOG_MAX_BYTES", DEFAULT_MAX_FILE_BYTES);
    this.retentionBytes = envNumber("TELEPROXY_LOG_RETENTION_BYTES", DEFAULT_RETENTION_BYTES);
    this.level = logLevel();
    this.logProtocol = envFlag("TELEPROXY_LOG_PROTOCOL") || envFlag("TELEPROXY_TRACE");
    fs.mkdirSync(this.dir, { recursive: true });
    pruneLogDir(this.dir, this.retentionBytes);
    this.file = this.nextFile(name);
  }

  line(event: string, data?: unknown): void {
    if (!this.shouldLog(event)) return;
    const record = { ts: new Date().toISOString(), event, data: redact(data) };
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    if (this.bytesWritten > 0 && this.bytesWritten + bytes > this.maxFileBytes) {
      this.file = this.nextFile(path.basename(this.file).split("-20", 1)[0] || "teleproxy");
      this.bytesWritten = 0;
      pruneLogDir(this.dir, this.retentionBytes);
    }
    fs.appendFileSync(this.file, line);
    this.bytesWritten += bytes;
  }

  private shouldLog(event: string): boolean {
    if (this.level === "off") return false;
    if (NOISY_PROTOCOL_EVENTS.has(event) && !this.logProtocol) return false;
    if (this.level === "error") return isErrorEvent(event);
    return true;
  }

  private nextFile(name: string): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return path.join(this.dir, `${name}-${stamp}-${process.pid}.log`);
  }
}

function envFlag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function logLevel(): LogLevel {
  const value = process.env.TELEPROXY_LOG_LEVEL?.trim().toLowerCase();
  if (value === "off" || value === "error" || value === "debug") return value;
  return "info";
}

function isErrorEvent(event: string): boolean {
  return /error|failed|failure|rejected|timeout|closed|exit/i.test(event);
}

function pruneLogDir(dir: string, retentionBytes: number): void {
  if (retentionBytes <= 0) return;
  try {
    const files = fs.readdirSync(dir)
      .filter((file) => file.endsWith(".log"))
      .map((file) => {
        const fullPath = path.join(dir, file);
        const stat = fs.statSync(fullPath);
        return { fullPath, size: stat.size, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    let total = 0;
    for (const file of files) {
      total += file.size;
      if (total <= retentionBytes) continue;
      try {
        fs.unlinkSync(file.fullPath);
      } catch {
        // Active log files can be locked on Windows; leave them for the next process start.
      }
    }
  } catch {
    // Logging must never prevent the proxy from starting.
  }
}

function redact(value: unknown, depth = 0): unknown {
  if (depth > 20) return "[MaxDepth]";
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (!value || typeof value !== "object") return value;

  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSensitiveKey(key) ? "<redacted>" : redact(child, depth + 1);
  }
  return out;
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (lower === "includetoken") return false;
  return lower === "token"
    || lower === "authtoken"
    || lower === "authorization"
    || lower.endsWith("_token")
    || lower.endsWith("token")
    || lower.includes("secret")
    || lower.includes("password")
    || lower.endsWith("_key")
    || lower.endsWith("apikey");
}
