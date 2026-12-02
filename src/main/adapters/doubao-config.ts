import fs from "node:fs";
import path from "node:path";

import { Logger } from "../logger";

/**
 * 豆包网页自动化 adapter 的配置。
 *
 * 豆包网页 DOM 会变，选择器不能硬编码死。默认值只是一组保守猜测：
 * - 首次使用请先启动本工具，点「打开豆包登录窗口」登录；
 * - 若自动发送失败，工具会把窗口留在前台，用户可手动发送；adapter 仍会拦截视频地址并回传；
 * - 需要精确调整时，在 userData 下放 doubao.config.json（字段同本接口），重启生效。
 */
export interface DoubaoConfig {
  /** 首次打开的页面（登录后会重定向到聊天页） */
  loginUrl: string;
  /** 生成时确保停留的聊天页 */
  chatUrl: string;
  /** 输入框候选选择器（按顺序尝试） */
  inputSelectors: string[];
  /** 发送按钮候选选择器 */
  sendButtonSelectors: string[];
  /** 页面内 <video>/<source> 候选选择器（捕获落盘地址） */
  videoSelectors: string[];
  /** 打开「更多技能」面板的触发器 */
  moreSkillsSelector: string;
  /** 「更多技能」里的视频生成入口文字 */
  videoModeText: string;
  /** 视频模式下输入框的 placeholder（用于确认切换成功） */
  videoModePlaceholder: string;
  /** 豆包要求「确认后开始生成」时，回复里出现的标记文字 */
  confirmationMarkers: string[];
  /** 看到确认请求时自动发送的回复 */
  confirmationReply: string;
  /** 网络响应里视为视频地址的正则（字符串） */
  videoUrlPatterns: string[];
  /** 等待输入框出现（含用户登录）的时长 */
  inputWaitMs: number;
  /** 从发送到出现视频地址的总时长 */
  generationTimeoutMs: number;
  /** 轮询 DOM/网络捕获的间隔 */
  pollIntervalMs: number;
  /** 生成时是否显示窗口（首次登录/风控必须可见；登录稳定后可关） */
  showWindow: boolean;
  /** 输入框找不到发送按钮时，是否尝试按 Enter 自动发送 */
  autoSend: boolean;
  window: { width: number; height: number };
}

export const DEFAULT_DOUBAO_CONFIG: DoubaoConfig = {
  loginUrl: "https://www.doubao.com/chat/",
  chatUrl: "https://www.doubao.com/chat/",
  inputSelectors: [
    // 豆包输入区外层是 [data-testid=chat_input_input]，真正的编辑器是里面的 TipTap/ProseMirror
    '[data-testid="chat_input_input"] [contenteditable="true"]',
    '[data-testid="chat_input_input"] .ProseMirror',
    "div.ProseMirror[contenteditable=\"true\"]",
    'div[contenteditable="true"][role="textbox"]',
    '[data-testid="chat_input_input"]',
  ],
  sendButtonSelectors: [
    // 发送键只在编辑器有内容时渲染；id/aria/testid 三个都指向它
    'button[data-testid="chat_input_send_button"]',
    'button[id="flow-end-msg-send"]',
    'button[aria-label="发送"]',
    'button[aria-label*="发送"]',
    'button[aria-label*="Send"]',
  ],
  videoSelectors: ["video[src]", "video source[src]"],
  moreSkillsSelector: '[data-testid="skill_bar_button_more"]',
  videoModeText: "视频生成",
  videoModePlaceholder: "描述你想要的视频",
  // 豆包会先回一条「视频生成参数确认」，要求用户再发一句确认才开始生成
  confirmationMarkers: ["视频生成参数确认", "确认后我再开始生成视频"],
  confirmationReply: "确认",
  videoUrlPatterns: ["\\.mp4(\\?|$)", "\\.webm(\\?|$)", "\\.mov(\\?|$)"],
  inputWaitMs: 120_000,
  // 视频生成（含确认/排队/渲染）可能 10 分钟以上；平台侧 job deadline 默认 60 分钟
  generationTimeoutMs: 1_800_000,
  pollIntervalMs: 1500,
  showWindow: true,
  autoSend: true,
  window: { width: 1120, height: 820 },
};

export function loadDoubaoConfig(userData: string, logger: Logger): DoubaoConfig {
  const file = path.join(userData, "doubao.config.json");
  if (!fs.existsSync(file)) return DEFAULT_DOUBAO_CONFIG;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<DoubaoConfig>;
    return {
      ...DEFAULT_DOUBAO_CONFIG,
      ...raw,
      window: { ...DEFAULT_DOUBAO_CONFIG.window, ...(raw.window || {}) },
    };
  } catch (error) {
    logger.warn(
      `读取 ${file} 失败，使用默认豆包配置：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return DEFAULT_DOUBAO_CONFIG;
  }
}
