import fs from "node:fs";

import { JOB_POLL_INTERVAL_MS, RESULT_MAX_BYTES } from "./config";
import type { GenerateResult } from "./adapters/types";
import { AdapterRegistry } from "./adapters/registry";
import { BackendClient } from "./backend-client";
import { Logger } from "./logger";

interface QueueItem {
  jobId: string;
  claimToken: string;
}

/**
 * 本地任务执行器：串行领取 → adapter 生成 → 上传 → commit。
 *
 * 豆包网页一般只能单实例操作，v0 串行执行（队列），并用 active/queue 暴露给前端。
 * 取消通过定时查询平台 job 状态实现：平台 cancel 后 abort 本地 adapter，再上报 cancelled。
 */
export class JobRunner {
  private readonly active = new Map<string, AbortController>();
  private readonly queue: QueueItem[] = [];
  private draining = false;

  constructor(
    private readonly backend: BackendClient,
    private readonly registry: AdapterRegistry,
    private readonly logger: Logger,
  ) {}

  get busy(): number {
    return this.active.size;
  }

  get queued(): number {
    return this.queue.length;
  }

  enqueue(jobId: string, claimToken: string): { accepted: boolean; duplicate: boolean } {
    if (this.active.has(jobId) || this.queue.some((item) => item.jobId === jobId)) {
      return { accepted: true, duplicate: true };
    }
    this.queue.push({ jobId, claimToken });
    void this.drain();
    return { accepted: true, duplicate: false };
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        await this.run(next.jobId, next.claimToken);
      }
    } finally {
      this.draining = false;
    }
  }

  private async run(jobId: string, claimToken: string): Promise<void> {
    const controller = new AbortController();
    this.active.set(jobId, controller);
    let claimed = false;
    let poll: NodeJS.Timeout | null = null;
    try {
      this.logger.info(`领取本地任务 ${jobId}`);
      const spec = await this.backend.claim(jobId, claimToken);
      claimed = true;
      if (
        spec.limits.deadline_at &&
        Date.parse(spec.limits.deadline_at) <= Date.now()
      ) {
        throw new Error("任务已超过生成截止时间");
      }
      const adapter = this.registry.find(spec.model);
      if (!adapter) {
        throw new Error(`没有可处理模型 ${spec.model} 的 adapter`);
      }
      await this.backend
        .event(jobId, {
          stage: "claimed",
          progress: 1,
          detail: `${adapter.id} adapter ${adapter.version}`,
        })
        .catch((error) => this.logger.warn(`上报 claimed 失败：${error}`));

      poll = setInterval(() => {
        void this.pollCancel(jobId, controller);
      }, JOB_POLL_INTERVAL_MS);
      poll.unref?.();

      const result = await adapter.generate(spec, {
        signal: controller.signal,
        onProgress: async (update) => {
          try {
            await this.backend.event(jobId, update);
          } catch (error) {
            this.logger.warn(`上报进度失败 ${jobId}：${error}`);
          }
        },
      });
      if (controller.signal.aborted) throw abortError();
      await this.uploadAndCommit(jobId, result, controller.signal);
      this.logger.info(`本地任务完成 ${jobId}`);
    } catch (error) {
      const aborted =
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      if (aborted) {
        this.logger.info(`本地任务取消 ${jobId}`);
        if (claimed) {
          await this.backend
            .fail(jobId, "用户取消", "cancelled")
            .catch((err) => this.logger.warn(`上报 cancelled 失败：${err}`));
        }
      } else {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`本地任务失败 ${jobId}`, error);
        if (claimed) {
          await this.backend
            .fail(jobId, message)
            .catch((err) => this.logger.warn(`上报失败状态失败：${err}`));
        }
      }
    } finally {
      if (poll) clearInterval(poll);
      this.active.delete(jobId);
    }
  }

  private async pollCancel(
    jobId: string,
    controller: AbortController,
  ): Promise<void> {
    if (controller.signal.aborted) return;
    try {
      const state = await this.backend.state(jobId);
      if (
        state.cancel_requested ||
        !["pending", "running"].includes(state.status)
      ) {
        this.logger.info(
          `收到平台取消/终态 ${jobId} status=${state.status} cancel=${state.cancel_requested}`,
        );
        controller.abort();
      }
    } catch (error) {
      this.logger.warn(`轮询任务状态失败 ${jobId}：${error}`);
    }
  }

  private async uploadAndCommit(
    jobId: string,
    result: GenerateResult,
    signal: AbortSignal,
  ): Promise<void> {
    const stat = await fs.promises.stat(result.filePath);
    if (stat.size > RESULT_MAX_BYTES) {
      throw new Error(
        `成品 ${stat.size} 字节超过上限 ${RESULT_MAX_BYTES} 字节`,
      );
    }
    try {
      const ticket = await this.backend.resultTicket(jobId, {
        original_name: result.originalName,
        content_type: result.contentType,
        size_bytes: stat.size,
      });
      if (ticket.mode === "direct") {
        if (!ticket.ticket_id) throw new Error("平台未返回直传票据 id");
        await this.backend.uploadDirect(
          ticket,
          result.filePath,
          result.contentType,
          signal,
        );
        const sha256 = await this.backend.sha256File(result.filePath);
        await this.backend.resultCommit(jobId, {
          ticket_id: ticket.ticket_id,
          sha256,
        });
      } else {
        await this.backend.relayUpload(
          jobId,
          result.filePath,
          result.contentType,
        );
      }
    } finally {
      await fs.promises.unlink(result.filePath).catch(() => {
        /* 临时文件清理失败不影响任务结果 */
      });
    }
  }
}

function abortError(): Error {
  const error = new Error("任务已取消");
  error.name = "AbortError";
  return error;
}
