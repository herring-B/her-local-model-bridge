import crypto from "node:crypto";
import fs from "node:fs";

import type {
  ClaimSpec,
  LocalJobState,
  ProgressUpdate,
  ResultTicket,
} from "../shared/protocol";
import type { DeviceCredentials } from "./device-store";
import { DeviceStore } from "./device-store";

export class BackendError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = "BackendError";
  }
}

interface RequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * 平台 API 客户端（设备身份）。
 *
 * 认证头是配对得到的 `Bearer <device_id>.<device_secret>`；本工具从不持有平台用户
 * token 或应用密钥。
 */
export class BackendClient {
  constructor(private readonly store: DeviceStore) {}

  private credentials(): DeviceCredentials {
    const creds = this.store.get();
    if (!creds) throw new BackendError("设备尚未配对");
    return creds;
  }

  private authHeaders(): Record<string, string> {
    const creds = this.credentials();
    return {
      Authorization: `Bearer ${creds.device_id}.${creds.device_secret}`,
    };
  }

  private async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const creds = this.credentials();
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (opts.signal) signals.push(opts.signal);
    const headers: Record<string, string> = this.authHeaders();
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    let response: Response;
    try {
      response = await fetch(`${creds.api_base_url}${path}`, {
        method: opts.method ?? "GET",
        headers,
        body,
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      throw new BackendError(
        `连接平台失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const text = await response.text();
    if (!response.ok) {
      throw new BackendError(
        extractErrorMessage(text) || `平台返回 ${response.status}`,
        response.status,
        text,
      );
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new BackendError("平台返回了无法解析的 JSON", response.status, text);
    }
  }

  async claim(jobId: string, claimToken: string): Promise<ClaimSpec> {
    return this.request<ClaimSpec>(
      `/api/v1/local-bridges/jobs/${encodeURIComponent(jobId)}/claim`,
      {
        method: "POST",
        body: { claim_token: claimToken },
        // claim 会同步做参考素材归一化（下载/转封装/重传），给足时间
        timeoutMs: 180_000,
      },
    );
  }

  async event(jobId: string, update: ProgressUpdate): Promise<void> {
    await this.request(
      `/api/v1/local-bridges/jobs/${encodeURIComponent(jobId)}/events`,
      { method: "POST", body: update, timeoutMs: 20_000 },
    );
  }

  async resultTicket(
    jobId: string,
    body: { original_name?: string; content_type: string; size_bytes?: number },
  ): Promise<ResultTicket> {
    return this.request<ResultTicket>(
      `/api/v1/local-bridges/jobs/${encodeURIComponent(jobId)}/result-ticket`,
      { method: "POST", body, timeoutMs: 30_000 },
    );
  }

  async resultCommit(
    jobId: string,
    body: { ticket_id: string; sha256?: string },
  ): Promise<void> {
    await this.request(
      `/api/v1/local-bridges/jobs/${encodeURIComponent(jobId)}/result-commit`,
      { method: "POST", body, timeoutMs: 120_000 },
    );
  }

  async fail(jobId: string, error: string, code?: string): Promise<void> {
    await this.request(
      `/api/v1/local-bridges/jobs/${encodeURIComponent(jobId)}/fail`,
      {
        method: "POST",
        body: { error: error.slice(0, 2000), code },
        timeoutMs: 20_000,
      },
    );
  }

  async state(jobId: string): Promise<LocalJobState> {
    return this.request<LocalJobState>(
      `/api/v1/local-bridges/jobs/${encodeURIComponent(jobId)}`,
      { timeoutMs: 20_000 },
    );
  }

  /** 凭平台文件服务的预签名 URL 直传成品（不经过平台 API 服务器）。 */
  async uploadDirect(
    ticket: ResultTicket,
    filePath: string,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const blob = await fs.openAsBlob(filePath, { type: contentType });
    const headers = { ...(ticket.headers ?? {}) };
    if (!headers["Content-Type"]) headers["Content-Type"] = contentType;
    const signals = [AbortSignal.timeout(600_000)];
    if (signal) signals.push(signal);
    const response = await fetch(ticket.upload_url, {
      method: ticket.method || "PUT",
      headers,
      body: blob,
      signal: AbortSignal.any(signals),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new BackendError(
        `成品直传失败 ${response.status}：${text.slice(0, 200)}`,
        response.status,
        text,
      );
    }
  }

  /** 平台直传不可用时，走平台中转上传（multipart）。 */
  async relayUpload(
    jobId: string,
    filePath: string,
    contentType: string,
  ): Promise<void> {
    const creds = this.credentials();
    const blob = await fs.openAsBlob(filePath, { type: contentType });
    const form = new FormData();
    form.append("file", blob, "result.mp4");
    let response: Response;
    try {
      response = await fetch(
        `${creds.api_base_url}/api/v1/local-bridges/jobs/${encodeURIComponent(jobId)}/result`,
        {
          method: "POST",
          headers: this.authHeaders(),
          body: form,
          signal: AbortSignal.timeout(600_000),
        },
      );
    } catch (error) {
      throw new BackendError(
        `中转上传失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      const text = await response.text();
      throw new BackendError(
        extractErrorMessage(text) || `中转上传失败 ${response.status}`,
        response.status,
        text,
      );
    }
  }

  /** 流式计算文件 SHA-256（不整文件读入内存）。 */
  async sha256File(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const stream = fs.createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  }
}

function extractErrorMessage(text: string): string {
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as {
      detail?: unknown;
      error?: { message?: unknown };
    };
    if (typeof parsed.detail === "string") return parsed.detail;
    if (typeof parsed.error?.message === "string") return parsed.error.message;
  } catch {
    /* 非 JSON，按原文截断 */
  }
  return text.slice(0, 300);
}
