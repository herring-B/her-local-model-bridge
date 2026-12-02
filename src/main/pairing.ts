import crypto from "node:crypto";

import { PAIRING_CODE_LENGTH, PAIRING_CODE_TTL_MS, PAIRING_MAX_ATTEMPTS } from "./config";

// 去掉容易混淆的 0/O/1/I，便于用户抄写。
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface PairingCodeInfo {
  code: string;
  expires_at: number;
  used: boolean;
}

/**
 * 配对码：由本工具生成、在本工具校验，平台不保存。
 *
 * 用户把界面上显示的码填进平台；平台用登录用户身份建设备并把 device_secret 通过
 * 本机回环交给本工具。码只用于把「浏览器里的用户」与「这台机器」绑定。
 */
export class PairingManager {
  private code = "";
  private expiresAt = 0;
  private used = false;
  private failures = 0;

  constructor() {
    this.rotate();
  }

  rotate(): PairingCodeInfo {
    let code = "";
    for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
      code += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
    }
    this.code = code;
    this.expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
    this.used = false;
    this.failures = 0;
    return this.info();
  }

  info(): PairingCodeInfo {
    return { code: this.code, expires_at: this.expiresAt, used: this.used };
  }

  /** 校验并消耗（一次性）。过期、已用、长度不符一律 false。 */
  verify(input: string): boolean {
    if (!this.code || this.used || Date.now() > this.expiresAt) return false;
    const candidate = Buffer.from((input || "").trim().toUpperCase(), "utf8");
    const expected = Buffer.from(this.code, "utf8");
    if (candidate.length !== expected.length) {
      this.registerFailure();
      return false;
    }
    if (!crypto.timingSafeEqual(candidate, expected)) {
      this.registerFailure();
      return false;
    }
    this.used = true;
    this.failures = 0;
    return true;
  }

  /** 连续失败达到阈值就换码：即使配对入口对本机网页开放，也无法慢慢枚举。 */
  private registerFailure(): void {
    this.failures += 1;
    if (this.failures >= PAIRING_MAX_ATTEMPTS) this.rotate();
  }
}
