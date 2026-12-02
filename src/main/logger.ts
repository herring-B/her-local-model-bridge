import fs from "node:fs";
import path from "node:path";

type Level = "debug" | "info" | "warn" | "error";

interface LogLine {
  at: string;
  level: Level;
  message: string;
}

/**
 * 极简日志：控制台 + 内存环形缓冲（给 UI 诊断）+ 可选文件落盘。
 * 不记录 device_secret、claim_token、提示词全文等敏感内容。
 */
export class Logger {
  private ring: LogLine[] = [];
  private file: string | null;

  constructor(file: string | null = null) {
    this.file = file;
    if (file) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
      } catch {
        this.file = null;
      }
    }
  }

  private write(level: Level, message: string): void {
    const line: LogLine = { at: new Date().toISOString(), level, message };
    this.ring.push(line);
    if (this.ring.length > 300) this.ring.shift();
    const text = `[${line.at}] ${level.toUpperCase()} ${message}`;
    if (level === "error") console.error(text);
    else if (level === "warn") console.warn(text);
    else console.log(text);
    if (this.file) {
      try {
        fs.appendFileSync(this.file, text + "\n");
      } catch {
        /* 落盘失败不影响主流程 */
      }
    }
  }

  debug(message: string): void {
    this.write("debug", message);
  }

  info(message: string): void {
    this.write("info", message);
  }

  warn(message: string): void {
    this.write("warn", message);
  }

  error(message: string, error?: unknown): void {
    const detail =
      error instanceof Error ? `: ${error.message}` : error ? `: ${String(error)}` : "";
    this.write("error", message + detail);
  }

  recent(limit = 100): LogLine[] {
    return this.ring.slice(-limit);
  }
}
