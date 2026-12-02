import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  DEFAULT_PORT,
  MAX_JSON_BODY_BYTES,
  PORT_ATTEMPTS,
} from "./config";
import type { AdapterRegistry } from "./adapters/registry";
import type { DeviceCredentials, DeviceStoreLike } from "./device-store";
import type { JobRunner } from "./job-runner";
import type { Logger } from "./logger";
import type { PairingManager } from "./pairing";
import { PROTOCOL_NAME, PROTOCOL_VERSION } from "../shared/protocol";

export interface LocalHttpServerDeps {
  store: DeviceStoreLike;
  pairing: PairingManager;
  registry: AdapterRegistry;
  runner: JobRunner;
  logger: Logger;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * 本地桥 HTTP 服务：只绑 127.0.0.1，面向平台前端（浏览器）与本机诊断。
 *
 * 安全边界：
 * - 校验 Host 是 127.0.0.1/localhost（防 DNS rebinding）；
 * - 配对后只接受配对时登记的 Origin；仅 /v1/pair 允许新 Origin（带一次性配对码）；
 * - 生成接口必须已配对；密钥只在主进程内存/系统凭据库，不通过 HTTP 返回。
 */
export class LocalHttpServer {
  private server: http.Server | null = null;
  private port = 0;

  constructor(private readonly deps: LocalHttpServerDeps) {}

  get actualPort(): number {
    return this.port;
  }

  async start(preferredPort = DEFAULT_PORT): Promise<number> {
    const candidates =
      preferredPort === 0
        ? [0]
        : Array.from({ length: PORT_ATTEMPTS }, (_, i) => preferredPort + i);
    let lastError: unknown = null;
    for (const port of candidates) {
      const server = http.createServer((req, res) => {
        void this.handle(req, res);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => {
            server.removeListener("listening", onListening);
            reject(error);
          };
          const onListening = (): void => {
            server.removeListener("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(port, "127.0.0.1");
        });
        const address = server.address();
        this.port = typeof address === "object" && address ? address.port : port;
        this.server = server;
        this.deps.logger.info(`本地桥 HTTP 服务监听 127.0.0.1:${this.port}`);
        return this.port;
      } catch (error) {
        lastError = error;
        try {
          server.close();
        } catch {
          /* 未成功 listen 的 server 可能无法 close，忽略 */
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EADDRINUSE") break;
      }
    }
    throw new Error(
      `无法监听本地端口 ${preferredPort}–${preferredPort + PORT_ATTEMPTS - 1}: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      if (!isLoopbackHost(req.headers.host)) {
        sendJson(res, 403, errorBody("host_denied", "只允许本机访问"));
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const paired = this.deps.store.get();
      const origin = headerValue(req.headers.origin);
      const originAllowed = isOriginAllowed(path, origin, paired);
      const corsOrigin = originAllowed ? origin ?? null : null;
      if (corsOrigin) setCors(res, corsOrigin);
      else setCors(res, null);

      if (req.method === "OPTIONS") {
        if (!originAllowed && origin && paired && path !== "/v1/pair") {
          sendJson(res, 403, errorBody("origin_denied", "来源未配对"));
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET" && path === "/v1/health") {
        if (!originAllowed) {
          sendJson(res, 403, errorBody("origin_denied", "来源未配对"));
          return;
        }
        sendJson(res, 200, {
          protocol: PROTOCOL_NAME,
          version: PROTOCOL_VERSION,
          device_id: paired?.device_id ?? null,
          paired: Boolean(paired),
          models_ready: this.deps.registry.models().length > 0,
          busy: this.deps.runner.busy,
          queue: this.deps.runner.queued,
        });
        return;
      }
      if (req.method === "GET" && path === "/v1/models") {
        if (!originAllowed) {
          sendJson(res, 403, errorBody("origin_denied", "来源未配对"));
          return;
        }
        sendJson(res, 200, { models: this.deps.registry.models() });
        return;
      }
      if (req.method === "POST" && path === "/v1/pair") {
        if (!originAllowed) {
          sendJson(res, 403, errorBody("origin_denied", "来源未配对"));
          return;
        }
        await this.handlePair(req, res, origin);
        return;
      }
      if (req.method === "POST" && path === "/v1/generations") {
        if (!originAllowed) {
          sendJson(res, 403, errorBody("origin_denied", "来源未配对"));
          return;
        }
        if (!paired) {
          sendJson(res, 409, errorBody("not_paired", "请先在平台中完成设备配对"));
          return;
        }
        await this.handleGeneration(req, res);
        return;
      }
      sendJson(res, 404, errorBody("not_found", "接口不存在"));
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, errorBody(error.code, error.message));
        return;
      }
      this.deps.logger.error("本地 HTTP 请求失败", error);
      sendJson(res, 500, errorBody("internal", "本地桥内部错误"));
    }
  }

  private async handlePair(
    req: IncomingMessage,
    res: ServerResponse,
    origin: string | undefined,
  ): Promise<void> {
    const body = await readJson(req);
    const deviceId = stringField(body, "device_id");
    const deviceSecret = stringField(body, "device_secret");
    const pairingCode = stringField(body, "pairing_code");
    const platformOrigin = stringField(body, "platform_origin");
    const apiBaseUrl = stringField(body, "api_base_url");
    const deviceName = optionalStringField(body, "device_name");
    if (!deviceId || !deviceSecret || !pairingCode || !platformOrigin || !apiBaseUrl) {
      throw new HttpError(400, "invalid_request", "配对参数不完整");
    }
    if (!origin) {
      throw new HttpError(400, "origin_missing", "缺少 Origin，无法登记平台来源");
    }
    // 先校验 URL，再消耗一次性配对码（避免参数错误白烧一个码）
    const credentials: DeviceCredentials = {
      device_id: deviceId,
      device_secret: deviceSecret,
      platform_origin: normalizeUrl(platformOrigin, "platform_origin"),
      api_base_url: normalizeUrl(apiBaseUrl, "api_base_url"),
      device_name: deviceName ?? undefined,
      paired_at: new Date().toISOString(),
    };
    // 浏览器 Origin 必须与它声明的 platform_origin 一致，避免“配对给 A、请求来自 B”
    if (origin !== new URL(credentials.platform_origin).origin) {
      throw new HttpError(
        400,
        "origin_mismatch",
        "浏览器来源与 platform_origin 不一致",
      );
    }
    if (!this.deps.pairing.verify(pairingCode)) {
      throw new HttpError(401, "invalid_pairing_code", "配对码无效或已过期");
    }
    this.deps.store.save(credentials);
    this.deps.logger.info(`设备已配对：${deviceId}`);
    sendJson(res, 200, { ok: true, device_id: deviceId });
  }

  private async handleGeneration(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readJson(req);
    const jobId = stringField(body, "job_id");
    const claimToken = stringField(body, "claim_token");
    if (!jobId || !claimToken) {
      throw new HttpError(400, "invalid_request", "缺少 job_id 或 claim_token");
    }
    const result = this.deps.runner.enqueue(jobId, claimToken);
    sendJson(res, 202, {
      accepted: result.accepted,
      duplicate: result.duplicate,
      job_id: jobId,
    });
  }
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const hostname = host.toLowerCase().split(":")[0];
  return hostname === "127.0.0.1" || hostname === "localhost";
}

function isOriginAllowed(
  path: string,
  origin: string | undefined,
  paired: DeviceCredentials | null,
): boolean {
  // 配对入口允许任意来源（带一次性配对码）；配对后登记该来源。
  if (path === "/v1/pair") return true;
  if (!paired) {
    // 未配对只允许探测/列模型，便于前端发现本机桥
    return path === "/v1/health" || path === "/v1/models" || !origin;
  }
  if (!origin) return false;
  return origin === paired.platform_origin;
}

function setCors(res: ServerResponse, origin: string | null): void {
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new HttpError(413, "body_too_large", "请求体过大");
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "invalid_json", "请求体不是合法 JSON 对象");
  }
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value.trim() : "";
}

function optionalStringField(
  body: Record<string, unknown>,
  key: string,
): string | null {
  const value = body[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeUrl(value: string, field: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("protocol");
    }
    // 设备密钥会随每个请求发往 api_base_url；公网明文 http 会被中间人窃取。
    // 只放行本机回环的 http，其余必须 https。
    if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
      throw new HttpError(
        400,
        "insecure_url",
        `${field} 必须使用 https（本机回环地址除外）`,
      );
    }
    return field === "platform_origin"
      ? url.origin
      : value.replace(/\/+$/, "");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid_url", `${field} 不是合法的 http(s) URL`);
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function errorBody(code: string, message: string): {
  error: { code: string; message: string };
} {
  return { error: { code, message } };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}
