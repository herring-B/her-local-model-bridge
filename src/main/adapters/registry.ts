import type { LocalModel } from "../../shared/protocol";
import type { LocalAdapter } from "./types";

export class AdapterRegistry {
  private readonly adapters = new Map<string, LocalAdapter>();

  register(adapter: LocalAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  all(): LocalAdapter[] {
    return [...this.adapters.values()];
  }

  models(): LocalModel[] {
    return this.all().flatMap((adapter) => adapter.listModels());
  }

  /**
   * 从模型 code 找到 adapter：``local:<adapter>:<model>``。
   * 不认识的前缀返回 null（执行器会明确失败，而不是偷偷换模型）。
   */
  find(model: string): LocalAdapter | null {
    const parts = (model || "").split(":");
    if (parts.length < 3 || parts[0] !== "local") return null;
    return this.adapters.get(parts[1]) ?? null;
  }
}
