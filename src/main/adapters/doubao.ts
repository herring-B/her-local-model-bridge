import {
  BrowserWindow,
  session as electronSession,
  type WebContents,
} from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { ClaimSpec, LocalModel } from "../../shared/protocol";
import { RESULT_MAX_BYTES } from "../config";
import { Logger } from "../logger";
import { loadDoubaoConfig, type DoubaoConfig } from "./doubao-config";
import type { GenerateContext, GenerateResult, LocalAdapter } from "./types";
import { safeFileToken } from "./types";

const PARTITION = "persist:doubao";
const MODEL_CODE = "local:doubao:video-web";

interface CaptureItem {
  url: string;
  contentType?: string;
  at: number;
}

/**
 * 豆包网页自动化 adapter（实验）。
 *
 * 设计取舍：
 * - **可见窗口**：登录、滑块、风控都由用户在弹出的豆包窗口里完成；本工具不做验证码绕过。
 * - **自动发送失败可接管**：输入框/发送按钮选择器失效时，提示用户手动发送；只要视频响应
 *   出现，仍会拦截地址、下载并回传。DOM 改版时这个 adapter 至少还能半自动用。
 * - **视频地址来源**：session.webRequest 拦截 content-type: video 或 URL 形如 mp4/webm/mov
 *   的响应；同时轮询页面 <video>/<source>（含 blob:）。blob 用页面内 fetch 读回。
 * - **串行**：执行器保证一次只跑一个任务；豆包网页本身也不适合并发操作。
 */
export class DoubaoAdapter implements LocalAdapter {
  readonly id = "doubao";
  readonly version = "0.1.0";

  private readonly config: DoubaoConfig;
  private readonly logger: Logger;
  private window: BrowserWindow | null = null;
  private capture: CaptureItem[] = [];
  private captureBound = false;

  constructor(userData: string, logger: Logger) {
    this.logger = logger;
    this.config = loadDoubaoConfig(userData, logger);
  }

  listModels(): LocalModel[] {
    return [
      {
        code: MODEL_CODE,
        name: "豆包视频（网页版·实验）",
        mode: "video",
        // 网页版没有可控的时长/比例/参考素材；不声明参数，用户只提交提示词
        params: [],
        capabilities: {
          image_refs: false,
          video_refs: false,
          audio_refs: false,
          first_last_frame: false,
          aspect_ratios: [],
        },
        adapter: { id: this.id, version: this.version },
      },
    ];
  }

  /** 本地桥 UI / 前端可主动打开登录窗口。 */
  openLoginWindow(): void {
    const win = this.ensureWindow(true);
    win.show();
    win.focus();
  }

  async generate(
    spec: ClaimSpec,
    ctx: GenerateContext,
  ): Promise<GenerateResult> {
    const win = this.ensureWindow(this.config.showWindow);
    if (this.config.showWindow) {
      win.show();
      win.focus();
    }
    await ctx.onProgress({
      stage: "generating",
      progress: 5,
      detail: "等待豆包页面就绪",
    });
    await this.ensureChatPage(win, ctx.signal);
    // 豆包的视频生成是独立技能；必须先切到「描述你想要的视频」模式，否则只会走文本对话
    await this.enterVideoMode(win, ctx.signal);

    const inputReady = await this.waitForInput(
      win,
      this.config.inputWaitMs,
      ctx.signal,
    );
    if (!inputReady) {
      throw new Error(
        "未找到豆包输入框：请先在打开的窗口完成登录，或调整 doubao.config.json 的 inputSelectors",
      );
    }

    this.capture = [];
    const startedAt = Date.now();
    await ctx.onProgress({
      stage: "generating",
      progress: 10,
      detail: "正在填写提示词",
    });
    const filled = await this.setText(win, spec.prompt || "");
    if (!filled) {
      throw new Error("未能写入豆包输入框（页面结构可能变化，请手动发送）");
    }

    const sent = await this.send(win, ctx.signal);
    this.logger.info(
      `豆包发送${sent ? "成功" : "未确认（等待手动发送）"} job=${spec.job_id} prompt_len=${(spec.prompt || "").length}`,
    );
    if (sent) {
      await ctx.onProgress({
        stage: "generating",
        progress: 15,
        detail: "已发送提示词，等待豆包生成",
      });
    } else {
      await ctx.onProgress({
        stage: "generating",
        progress: 15,
        detail: "未能自动发送，请在弹出的豆包窗口中手动点击发送",
      });
    }

    const deadline = Math.min(
      Date.now() + this.config.generationTimeoutMs,
      spec.limits.deadline_at
        ? Date.parse(spec.limits.deadline_at)
        : Number.POSITIVE_INFINITY,
    );
    const videoUrl = await this.waitForVideo(
      win,
      startedAt,
      deadline,
      ctx,
      sent,
    );

    await ctx.onProgress({
      stage: "downloading",
      progress: 90,
      detail: "下载豆包生成的视频",
    });
    const result = await this.download(win, videoUrl, spec.job_id, ctx.signal);
    this.logger.info(
      `豆包视频下载完成 job=${spec.job_id} host=${safeHost(videoUrl)} size=${fs.statSync(result.filePath).size}`,
    );
    return result;
  }

  private ensureWindow(show: boolean): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) {
      if (show) this.window.show();
      return this.window;
    }
    const win = new BrowserWindow({
      width: this.config.window.width,
      height: this.config.window.height,
      show,
      title: "豆包（本地模型桥）",
      autoHideMenuBar: true,
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      // 登录/扫码可能弹新窗口；只允许 https，其余一律拒绝
      return url.startsWith("https://")
        ? { action: "allow" }
        : { action: "deny" };
    });
    win.webContents.on("did-fail-load", (_event, code, description, url) => {
      this.logger.warn(`豆包页面加载失败 ${code} ${description} ${url}`);
    });
    win.on("closed", () => {
      if (this.window === win) this.window = null;
    });
    this.window = win;
    this.bindCapture();
    void win.loadURL(this.config.loginUrl).catch((error) => {
      this.logger.warn(`打开豆包页面失败：${error}`);
    });
    return win;
  }

  private bindCapture(): void {
    if (this.captureBound) return;
    this.captureBound = true;
    const ses = electronSession.fromPartition(PARTITION);
    ses.webRequest.onCompleted({ urls: ["*://*/*"] }, (details) => {
      if (details.statusCode < 200 || details.statusCode >= 300) return;
      const contentType = headerValue(details.responseHeaders, "content-type");
      if (!this.isVideoUrl(details.url, contentType)) return;
      if (this.capture.some((item) => item.url === details.url)) return;
      this.capture.push({
        url: details.url,
        contentType,
        at: Date.now(),
      });
      if (this.capture.length > 100) this.capture.shift();
      this.logger.debug(
        `捕获豆包视频响应 host=${safeHost(details.url)} type=${contentType || "?"}`,
      );
    });
  }

  private isVideoUrl(url: string, contentType?: string): boolean {
    if (contentType && contentType.toLowerCase().startsWith("video/")) return true;
    return this.config.videoUrlPatterns.some((pattern) => {
      try {
        return new RegExp(pattern, "i").test(url);
      } catch {
        return false;
      }
    });
  }

  private async ensureChatPage(
    win: BrowserWindow,
    signal: AbortSignal,
  ): Promise<void> {
    // 每次任务都从首页开始，避免复用上一条视频会话把新旧提示词混在一起。
    const current = win.webContents.getURL().replace(/\/$/, "");
    const home = this.config.chatUrl.replace(/\/$/, "");
    if (current === home) return;
    await win.loadURL(this.config.chatUrl).catch(() => {
      /* 登录重定向/网络失败交给后续 enterVideoMode / waitForInput 报错 */
    });
    if (win.webContents.isLoadingMainFrame()) {
      await waitForLoad(win.webContents, 30_000, signal).catch(() => undefined);
    }
    // 首页技能栏是异步渲染的，给一点时间（enterVideoMode 内部还会轮询按钮）
    await sleep(500, signal);
  }

  /**
   * 切到豆包的「视频生成」技能。
   *
   * 豆包默认是文本对话；不点视频技能只会得到文字回复。流程：
   * 1. 「视频生成」入口已展开 → 直接点；
   * 2. 否则点「更多技能」展开面板，再点「视频生成」；
   * 3. 等到输入框 placeholder 变成「描述你想要的视频」才算成功。
   */
  private async enterVideoMode(
    win: BrowserWindow,
    signal: AbortSignal,
  ): Promise<void> {
    if (await this.isVideoMode(win)) return;

    const videoSelectors = [
      "button",
      '[role="button"]',
      '[data-skill-panel-action="item"]',
    ];
    // 面板可能已经展开（上一轮/用户手动点过），先直接找视频入口
    if (
      await this.tryClickByText(
        win,
        videoSelectors,
        this.config.videoModeText,
        300,
        signal,
      )
    ) {
      if (await this.waitForVideoMode(win, 15_000, signal)) return;
    }

    if (
      !(await this.tryClickByText(
        win,
        [this.config.moreSkillsSelector],
        "更多技能",
        15_000,
        signal,
      ))
    ) {
      throw new Error(
        "未找到豆包「更多技能」按钮：请确认已登录，且页面停留在聊天首页",
      );
    }
    if (
      !(await this.tryClickByText(
        win,
        videoSelectors,
        this.config.videoModeText,
        10_000,
        signal,
      ))
    ) {
      throw new Error("未找到豆包「视频生成」入口，无法切换到视频模式");
    }
    if (!(await this.waitForVideoMode(win, 15_000, signal))) {
      throw new Error("已点击「视频生成」，但未进入视频模式（未出现「描述你想要的视频」）");
    }
  }

  private async waitForVideoMode(
    win: BrowserWindow,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      if (await this.isVideoMode(win)) return true;
      await sleep(300, signal);
    }
    return false;
  }

  private async isVideoMode(win: BrowserWindow): Promise<boolean> {
    const expr = `(() => {
      const editor = document.querySelector('[data-testid="chat_input_input"] [contenteditable="true"]') || document.querySelector('.ProseMirror');
      if (!editor) return false;
      const p = editor.querySelector('p');
      const ph = (p && p.getAttribute('data-placeholder')) || '';
      return ph.includes(${JSON.stringify(this.config.videoModePlaceholder)});
    })()`;
    return this.exec<boolean>(win, expr).catch(() => false);
  }

  /** 在匹配 selectors 的可见元素里，按文字找并发送一次真实鼠标点击。 */
  private async tryClickByText(
    win: BrowserWindow,
    selectors: string[],
    text: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      throwIfAborted(signal);
      const center = await this.centerOfText(win, selectors, text);
      if (center) {
        win.webContents.sendInputEvent({
          type: "mouseMove",
          x: center.x,
          y: center.y,
        });
        win.webContents.sendInputEvent({
          type: "mouseDown",
          x: center.x,
          y: center.y,
          button: "left",
          clickCount: 1,
        });
        win.webContents.sendInputEvent({
          type: "mouseUp",
          x: center.x,
          y: center.y,
          button: "left",
          clickCount: 1,
        });
        return true;
      }
      if (Date.now() >= deadline) return false;
      await sleep(250, signal);
    }
  }

  private async centerOfText(
    win: BrowserWindow,
    selectors: string[],
    text: string,
  ): Promise<{ x: number; y: number } | null> {
    const expr = `(() => {
      const sels = ${JSON.stringify(selectors)};
      const needle = ${JSON.stringify(text)};
      for (const s of sels) {
        try {
          for (const el of document.querySelectorAll(s)) {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            const t = (el.innerText || '').trim();
            if (!t) continue;
            if (t === needle || t.startsWith(needle)) {
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }
          }
        } catch {}
      }
      return null;
    })()`;
    return this.exec<{ x: number; y: number } | null>(win, expr).catch(
      () => null,
    );
  }

  private async waitForInput(
    win: BrowserWindow,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const expr = `(() => {
      const sels = ${JSON.stringify(this.config.inputSelectors)};
      for (const s of sels) {
        try { if (document.querySelector(s)) return true; } catch {}
      }
      return false;
    })()`;
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      try {
        if (await this.exec<boolean>(win, expr)) return true;
      } catch {
        /* 页面导航中，稍后重试 */
      }
      await sleep(1000, signal);
    }
    return false;
  }

  private async setText(win: BrowserWindow, text: string): Promise<boolean> {
    const expr = `(() => {
      const sels = ${JSON.stringify(this.config.inputSelectors)};
      const text = ${JSON.stringify(text)};
      let el = null;
      for (const s of sels) {
        try { const hit = document.querySelector(s); if (hit) { el = hit; break; } } catch {}
      }
      if (!el) return false;
      // 外层容器不是编辑器：向下找真正的 contenteditable（TipTap/ProseMirror）
      if (!el.isContentEditable) {
        el = el.querySelector('[contenteditable="true"]') || el;
      }
      el.focus();
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (!setter) return false;
        setter.call(el, text);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      if (!sel) return false;
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("insertText", false, text);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
      return true;
    })()`;
    return this.exec<boolean>(win, expr);
  }

  private async send(win: BrowserWindow, signal: AbortSignal): Promise<boolean> {
    const clickExpr = `(() => {
      const sels = ${JSON.stringify(this.config.sendButtonSelectors)};
      for (const s of sels) {
        try {
          const btn = document.querySelector(s);
          if (btn && btn.disabled !== true && btn.getAttribute("aria-disabled") !== "true") {
            btn.click();
            return true;
          }
        } catch {}
      }
      return false;
    })()`;
    // 发送键在编辑器有内容后才渲染：最多等 4s 出现，不要刚写完就查一次
    let clicked = false;
    for (let i = 0; i < 16; i += 1) {
      throwIfAborted(signal);
      if (await this.exec<boolean>(win, clickExpr).catch(() => false)) {
        clicked = true;
        break;
      }
      await sleep(250, signal);
    }
    if (clicked) {
      // 只点一次：豆包接受消息后过几秒才清空编辑器，期间绝不能再点/按 Enter，
      // 否则会发出两条相同消息。10s 内清空即认为已发送。
      const cleared = await this.waitEditorCleared(win, 10_000, signal);
      if (!cleared) {
        this.logger.warn("豆包发送键已点击，但编辑器 10s 内未清空；等待用户手动确认");
      }
      return cleared;
    }
    if (!this.config.autoSend) return false;
    const enterExpr = `(() => {
      const sels = ${JSON.stringify(this.config.inputSelectors)};
      let el = null;
      for (const s of sels) {
        try { const hit = document.querySelector(s); if (hit) { el = hit; break; } } catch {}
      }
      if (!el) return false;
      if (!el.isContentEditable) el = el.querySelector('[contenteditable="true"]') || el;
      el.focus();
      for (const type of ["keydown", "keypress", "keyup"]) {
        el.dispatchEvent(new KeyboardEvent(type, {
          key: "Enter", code: "Enter", keyCode: 13, which: 13,
          bubbles: true, cancelable: true,
        }));
      }
      return true;
    })()`;
    if (!(await this.exec<boolean>(win, enterExpr).catch(() => false))) return false;
    return this.waitEditorCleared(win, 10_000, signal);
  }

  /** 发送后编辑器是否被清空（空 = 页面接受了这条消息）。 */
  private async waitEditorCleared(
    win: BrowserWindow,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const expr = `(() => {
      const editor = document.querySelector('[data-testid="chat_input_input"] [contenteditable="true"]') || document.querySelector('.ProseMirror');
      if (!editor) return true;
      return (editor.innerText || '').replace(/\\n/g, '').trim() === '';
    })()`;
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      try {
        if (await this.exec<boolean>(win, expr)) return true;
      } catch {
        /* 页面可能正在切换会话，稍后重试 */
      }
      await sleep(200, signal);
    }
    return false;
  }

  private async waitForVideo(
    win: BrowserWindow,
    startedAt: number,
    deadline: number,
    ctx: GenerateContext,
    sent: boolean,
  ): Promise<string> {
    let confirmed = false;
    while (Date.now() < deadline) {
      throwIfAborted(ctx.signal);
      // 豆包视频生成前会回一条「参数确认」，要求用户再发一句确认才开始
      if (!confirmed && (await this.needsConfirmation(win))) {
        await ctx.onProgress({
          stage: "generating",
          progress: Math.min(40, 15 + Math.floor((Date.now() - startedAt) / 6000)),
          detail: "豆包要求确认生成，正在自动发送确认",
        });
        if (!(await this.confirmGeneration(win, ctx.signal))) {
          throw new Error(
            "豆包要求确认生成，但自动发送确认失败；请在豆包窗口手动发送「确认」",
          );
        }
        confirmed = true;
        this.logger.info("豆包已自动发送生成确认");
        continue;
      }
      const captured = this.capture.filter((item) => item.at >= startedAt);
      if (captured.length > 0) {
        return captured[captured.length - 1].url;
      }
      const domUrls = await this.readDomVideoUrls(win).catch(() => []);
      if (domUrls.length > 0) return domUrls[domUrls.length - 1];
      const progress = Math.min(
        85,
        15 + Math.floor((Date.now() - startedAt) / 6000),
      );
      await ctx.onProgress({
        stage: "generating",
        progress,
        detail: sent ? "豆包生成中…" : "等待你手动发送并生成…",
      });
      await sleep(this.config.pollIntervalMs, ctx.signal);
    }
    throw new Error(
      "等待豆包生成视频超时：未捕获到视频地址（可能未登录、页面结构变化、生成失败或视频为 HLS/MediaSource）",
    );
  }

  private async needsConfirmation(win: BrowserWindow): Promise<boolean> {
    const expr = `(() => {
      const text = document.body.innerText || '';
      const markers = ${JSON.stringify(this.config.confirmationMarkers)};
      return markers.some((m) => m && text.includes(m));
    })()`;
    return this.exec<boolean>(win, expr).catch(() => false);
  }

  private async confirmGeneration(
    win: BrowserWindow,
    signal: AbortSignal,
  ): Promise<boolean> {
    // 编辑器应已清空；若还有草稿，不覆盖，交给用户手动处理
    if (!(await this.waitEditorCleared(win, 2000, signal))) {
      this.logger.warn("豆包要求确认时编辑器非空，跳过自动确认");
      return false;
    }
    if (!(await this.setText(win, this.config.confirmationReply))) {
      return false;
    }
    return this.send(win, signal);
  }

  private async readDomVideoUrls(win: BrowserWindow): Promise<string[]> {
    const expr = `(() => {
      const sels = ${JSON.stringify(this.config.videoSelectors)};
      const out = [];
      for (const s of sels) {
        try {
          for (const el of document.querySelectorAll(s)) {
            const src = el.currentSrc || el.src || el.getAttribute("src") || "";
            if (src) out.push(src);
          }
        } catch {}
      }
      return out;
    })()`;
    const urls = await this.exec<string[]>(win, expr);
    return (urls || []).filter(
      (url) =>
        url.startsWith("http://") ||
        url.startsWith("https://") ||
        url.startsWith("blob:"),
    );
  }

  private async download(
    win: BrowserWindow,
    url: string,
    jobId: string,
    signal: AbortSignal,
  ): Promise<GenerateResult> {
    throwIfAborted(signal);
    const dir = path.join(os.tmpdir(), "local-model-bridge", "doubao");
    fs.mkdirSync(dir, { recursive: true });
    const token = safeFileToken(jobId);
    if (url.startsWith("blob:")) {
      const base64 = await this.readBlob(win, url, signal);
      const filePath = path.join(
        dir,
        `doubao_${token}_${crypto.randomUUID()}.mp4`,
      );
      fs.writeFileSync(filePath, Buffer.from(base64, "base64"));
      return {
        filePath,
        contentType: "video/mp4",
        originalName: `doubao_${token}.mp4`,
      };
    }
    // 不能用 Electron 的 session.fetch：豆包 CDN 会被 Chromium 客户端策略拦成
    // net::ERR_BLOCKED_BY_CLIENT。主进程的 Node fetch（undici）走 Node 网络栈，
    // 不受该拦截；签名 URL 本身可直接取（实测 206 video/mp4）。
    assertDownloadableUrl(url);
    const response = await fetch(url, {
      headers: {
        "User-Agent": win.webContents.getUserAgent(),
        Referer: win.webContents.getURL() || this.config.chatUrl,
        Accept: "*/*",
      },
      redirect: "follow",
    });
    if (!response.ok || !response.body) {
      throw new Error(`下载豆包视频失败 ${response.status}`);
    }
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > RESULT_MAX_BYTES) {
      throw new Error(
        `成品 ${declared} 字节超过上限 ${RESULT_MAX_BYTES} 字节`,
      );
    }
    const contentType = (response.headers.get("content-type") || "video/mp4")
      .split(";")[0]
      .trim();
    const ext = contentType.includes("webm") ? ".webm" : ".mp4";
    const filePath = path.join(
      dir,
      `doubao_${token}_${crypto.randomUUID()}${ext}`,
    );
    try {
      await pipeline(
        // DOM ReadableStream 与 node:stream/web 类型定义有差异，运行时是同一个对象
        Readable.fromWeb(response.body as any),
        fs.createWriteStream(filePath),
      );
    } catch (error) {
      fs.rmSync(filePath, { force: true });
      throw error;
    }
    return {
      filePath,
      contentType: contentType || "video/mp4",
      originalName: `doubao_${token}${ext}`,
    };
  }

  private async readBlob(
    win: BrowserWindow,
    url: string,
    signal: AbortSignal,
  ): Promise<string> {
    throwIfAborted(signal);
    const expr = `(async () => {
      const res = await fetch(${JSON.stringify(url)});
      if (!res.ok) throw new Error("blob fetch failed " + res.status);
      const buf = await res.arrayBuffer();
      if (buf.byteLength > 512 * 1024 * 1024) throw new Error("blob too large");
      const bytes = new Uint8Array(buf);
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      return btoa(binary);
    })()`;
    return this.exec<string>(win, expr);
  }

  private exec<T>(win: BrowserWindow, code: string): Promise<T> {
    return win.webContents.executeJavaScript(code, true) as Promise<T>;
  }
}

function headerValue(
  headers: Record<string, string[]> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  for (const [key, values] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return values?.[0];
  }
  return undefined;
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
}

/**
 * 视频地址来自页面/DOM，按不可全信处理：只允许公网 https，避免被诱导去请求
 * 本机回环或内网服务（SSRF）。
 */
function assertDownloadableUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("视频地址不是合法 URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("只允许下载 https 视频地址");
  }
  if (isPrivateHost(url.hostname)) {
    throw new Error("拒绝对本机或内网地址发起下载");
  }
}

/** 粗略识别本机/内网字面量地址（域名解析到内网的情况不在本检查内）。 */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "[::1]" || host === "::1") return true;
  if (host.startsWith("[fc") || host.startsWith("[fd")) return true;
  if (/^\[fe[89ab]/.test(host)) return true;
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    const error = new Error("任务已取消");
    error.name = "AbortError";
    throw error;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(): Error {
  const error = new Error("任务已取消");
  error.name = "AbortError";
  return error;
}

function waitForLoad(
  contents: WebContents,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("等待页面加载超时"));
    }, timeoutMs);
    const onEvent = (): void => {
      cleanup();
      resolve();
    };
    const onAbort = (): void => {
      cleanup();
      reject(abortError());
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      contents.removeListener("did-finish-load", onEvent);
    };
    contents.once("did-finish-load", onEvent);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
