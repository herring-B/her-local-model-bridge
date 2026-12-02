import type { ClaimSpec, LocalModel, ProgressUpdate } from "../../shared/protocol";

export interface GenerateContext {
  signal: AbortSignal;
  onProgress(update: ProgressUpdate): Promise<void>;
}

export interface GenerateResult {
  /** adapter 产出的本地文件；执行器负责上传并删除临时文件。 */
  filePath: string;
  contentType: string;
  originalName?: string;
}

/**
 * 本地模型 adapter：把某一种“本机生成能力”接到同一个协议上。
 *
 * 豆包网页自动化只是其中一个实现；未来 ComfyUI / 其他本地模型按同一接口扩展。
 * 执行器只依赖本接口，不感知 adapter 内部实现。
 */
export interface LocalAdapter {
  readonly id: string;
  readonly version: string;
  listModels(): LocalModel[];
  generate(spec: ClaimSpec, ctx: GenerateContext): Promise<GenerateResult>;
}

/**
 * 把平台回传的 job_id 变成可安全拼进临时文件名的片段。
 *
 * job_id 来自所配对的平台，按不可全信处理：去掉路径分隔符等字符，避免
 * ``../`` 之类的值把产物写到临时目录之外。
 */
export function safeFileToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "job";
}
