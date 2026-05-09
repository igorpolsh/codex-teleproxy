import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";

export class JsonlReader extends EventEmitter {
  private buffer = "";

  constructor(stream: Readable, private label: string) {
    super();
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => this.onData(chunk));
    stream.on("error", (err) => this.emit("error", err));
    stream.on("end", () => this.emit("end"));
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        this.emit("message", JSON.parse(line), line);
      } catch (err) {
        this.emit("raw", line);
        this.emit("parse-error", { label: this.label, line, err });
      }
    }
  }
}

export function writeJsonl(stream: Writable, value: unknown): boolean {
  return stream.write(`${JSON.stringify(value)}\n`);
}
