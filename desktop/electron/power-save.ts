import type { PowerSaveStatus } from "../shared/ipc-contract";

/**
 * M2-3：powerSaveBlocker 的唯一 owner。
 *
 * 可注入 blocker 假对象：QA 断言「开始一次、不重复 start、清空 stop、
 * 失败/取消也 stop、异常退出不泄漏 id」时不需要真的阻止系统休眠。
 */
export interface PowerSaveBlockerLike {
  start(type: "prevent-app-suspension" | "prevent-display-sleep"): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export class PowerSaveController {
  private id: number | null = null;
  private reason = "idle";

  constructor(
    private readonly blocker: PowerSaveBlockerLike,
    private readonly shouldPrevent: () => boolean,
  ) {}

  /** 每次 job 事件后调用；重复调用不会重复 start。 */
  refresh(reason = "jobs-changed"): PowerSaveStatus {
    const needed = this.shouldPrevent();
    if (needed && this.id === null) {
      this.id = this.blocker.start("prevent-app-suspension");
      this.reason = reason || "heavy-jobs-active";
    } else if (!needed && this.id !== null) {
      const current = this.id;
      this.id = null;
      this.reason = "idle";
      this.blocker.stop(current);
    } else if (!needed) {
      this.reason = "idle";
    }
    return this.getStatus();
  }

  getStatus(): PowerSaveStatus {
    return {
      active: this.id !== null && this.blocker.isStarted(this.id),
      id: this.id,
      reason: this.reason,
    };
  }

  /** 退出路径必须显式释放，避免异常退出把 blocker id 泄漏给下一次启动。 */
  dispose(): void {
    if (this.id !== null) {
      const current = this.id;
      this.id = null;
      this.reason = "disposed";
      this.blocker.stop(current);
    }
  }
}
