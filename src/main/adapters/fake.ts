import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ClaimSpec, LocalModel } from "../../shared/protocol";
import { FAKE_SAMPLE_MP4_BASE64 } from "./fake-sample";
import type { GenerateContext, GenerateResult, LocalAdapter } from "./types";
import { safeFileToken } from "./types";

const MODEL_CODE = "local:fake:video";

/**
 * 联调用的假 adapter：不调用任何外部模型，返回内置的 1 秒样例 mp4。
 *
 * 它的价值是验证整条管道：配对、领取、事件、平台文件直传/中转、commit、0 元结算、
 * 前端播放。它不验证豆包本身。
 *
 * 调试钩子：prompt 含 ``__FAIL__`` 时主动失败，用来测失败/取消路径。
 */
export class FakeAdapter implements LocalAdapter {
  readonly id = "fake";
  readonly version = "0.1.0";

  listModels(): LocalModel[] {
    return [
      {
        code: MODEL_CODE,
        name: "Fake 本地视频（联调用）",
        mode: "video",
        params: [
          { key: "duration", type: "number", min: 1, max: 10 },
          {
            key: "aspect_ratio",
            type: "enum",
            options: ["16:9", "9:16", "1:1"],
          },
          { key: "image_urls", type: "array", max_count: 4 },
          { key: "audio_urls", type: "array", max_count: 3 },
        ],
        capabilities: {
          image_refs: true,
          video_refs: true,
          audio_refs: true,
          first_last_frame: false,
          max_duration_s: 10,
          max_audio_refs: 3,
          aspect_ratios: ["16:9", "9:16", "1:1"],
        },
        adapter: { id: this.id, version: this.version },
      },
    ];
  }

  async generate(
    spec: ClaimSpec,
    ctx: GenerateContext,
  ): Promise<GenerateResult> {
    if ((spec.prompt || "").includes("__FAIL__")) {
      await ctx.onProgress({ stage: "generating", progress: 5, detail: "准备失败" });
      await sleep(300, ctx.signal);
      throw new Error("Fake adapter 按 prompt 标记主动失败（__FAIL__）");
    }

    if ((spec.prompt || "").includes("__SLOW__")) {
      await ctx.onProgress({ stage: "generating", progress: 5, detail: "缓慢生成中" });
      await sleep(120_000, ctx.signal);
    }

    const dir = path.join(os.tmpdir(), "local-model-bridge");
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(
      dir,
      `fake_${safeFileToken(spec.job_id)}_${crypto.randomUUID()}.mp4`,
    );
    fs.writeFileSync(filePath, Buffer.from(FAKE_SAMPLE_MP4_BASE64, "base64"));

    await ctx.onProgress({ stage: "generating", progress: 10, detail: "Fake adapter 已启动" });
    await sleep(800, ctx.signal);
    await ctx.onProgress({ stage: "generating", progress: 60, detail: "生成中" });
    await sleep(800, ctx.signal);
    await ctx.onProgress({ stage: "generating", progress: 95, detail: "渲染完成" });

    return {
      filePath,
      contentType: "video/mp4",
      originalName: `fake_${safeFileToken(spec.job_id)}.mp4`,
    };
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
