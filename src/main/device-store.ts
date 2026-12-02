import { safeStorage } from "electron";
import fs from "node:fs";
import path from "node:path";

import { Logger } from "./logger";

export interface DeviceCredentials {
  device_id: string;
  device_secret: string;
  platform_origin: string;
  api_base_url: string;
  device_name?: string;
  paired_at: string;
}

/** 协议服务只依赖这个最小接口，便于单测注入内存实现。 */
export interface DeviceStoreLike {
  get(): DeviceCredentials | null;
  isPaired(): boolean;
  save(credentials: DeviceCredentials): void;
  clear(): void;
}

interface StoredEnvelope {
  v: 1;
  enc?: string;
  plain?: DeviceCredentials;
}

/**
 * 设备凭证持久化：device_secret 用 Electron safeStorage（Windows DPAPI / macOS Keychain /
 * Linux secret service）加密后落 userData；不可用时降级明文（仅本机、0600），并明确告警。
 *
 * 不写日志、不通过 IPC 把 secret 回给渲染进程。
 */
export class DeviceStore implements DeviceStoreLike {
  private file: string;
  private cache: DeviceCredentials | null = null;

  constructor(
    dir: string,
    private readonly logger: Logger,
  ) {
    this.file = path.join(dir, "device.json");
    this.cache = this.load();
  }

  get(): DeviceCredentials | null {
    return this.cache;
  }

  isPaired(): boolean {
    return this.cache !== null;
  }

  save(credentials: DeviceCredentials): void {
    const normalized: DeviceCredentials = {
      ...credentials,
      platform_origin: normalizeOrigin(credentials.platform_origin),
      api_base_url: normalizeBaseUrl(credentials.api_base_url),
    };
    this.cache = normalized;
    const envelope: StoredEnvelope = { v: 1 };
    const json = JSON.stringify(normalized);
    if (hasSecureStorage()) {
      envelope.enc = safeStorage.encryptString(json).toString("base64");
    } else {
      this.logger.warn(
        "系统凭据加密不可用或强度不足（如 Linux basic_text），设备密钥将以明文保存在本机 userData",
      );
      envelope.plain = normalized;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(envelope), { mode: 0o600 });
  }

  clear(): void {
    this.cache = null;
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      /* 删除失败不影响内存态 */
    }
  }

  private load(): DeviceCredentials | null {
    if (!fs.existsSync(this.file)) return null;
    try {
      const envelope = JSON.parse(
        fs.readFileSync(this.file, "utf8"),
      ) as StoredEnvelope;
      let parsed: unknown = envelope.plain;
      if (envelope.enc) {
        if (!safeStorage.isEncryptionAvailable()) {
          this.logger.warn("设备凭证已加密，但当前系统无法解密；请重新配对");
          return null;
        }
        parsed = JSON.parse(
          safeStorage.decryptString(Buffer.from(envelope.enc, "base64")),
        );
      }
      return validateCredentials(parsed);
    } catch (error) {
      this.logger.error("读取设备凭证失败，将视为未配对", error);
      return null;
    }
  }
}

/** Linux 无可用 keyring 时 Electron 会退回 basic_text（固定密钥，等同明文），视为不安全。 */
function hasSecureStorage(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (process.platform !== "linux") return true;
  try {
    return safeStorage.getSelectedStorageBackend() !== "basic_text";
  } catch {
    return false;
  }
}

function normalizeOrigin(value: string): string {
  return parseSecureUrl(value, "platform_origin").origin;
}
function normalizeBaseUrl(value: string): string {
  parseSecureUrl(value, "api_base_url");
  return value.replace(/\/+$/, "");
}

/** 设备密钥会随请求发往 api_base_url；只允许 https，本机回环可 http。 */
function parseSecureUrl(value: string, field: string): URL {
  const url = new URL(value);
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) return url;
  throw new Error(`${field} 必须使用 https（本机回环除外）`);
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

function validateCredentials(value: unknown): DeviceCredentials | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const deviceId = typeof v.device_id === "string" ? v.device_id : "";
  const secret = typeof v.device_secret === "string" ? v.device_secret : "";
  const origin = typeof v.platform_origin === "string" ? v.platform_origin : "";
  const base = typeof v.api_base_url === "string" ? v.api_base_url : "";
  if (!deviceId || !secret || !origin || !base) return null;
  try {
    return {
      device_id: deviceId,
      device_secret: secret,
      platform_origin: normalizeOrigin(origin),
      api_base_url: normalizeBaseUrl(base),
      device_name: typeof v.device_name === "string" ? v.device_name : undefined,
      paired_at:
        typeof v.paired_at === "string" ? v.paired_at : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
