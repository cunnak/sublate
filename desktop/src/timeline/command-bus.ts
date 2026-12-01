/**
 * command-bus.ts —— 时间轴命令入口（M5-2）。
 * ---------------------------------------------------------------------------
 * 为什么需要这一层：`J/K/L`、`I/O`、`S`、`Shift+Z` 这些键**已经**由 Keymap 引擎
 * 在 window 的 capture 阶段分发成命令（`transport.shuttleFwd` 等）。时间轴如果
 * 自己再挂一份 keydown，同一次按键会被两边各处理一遍（M4 的 `Ctrl+Shift+P` 就
 * 踩过这个坑：两边都 toggle ⇒ 看起来"按了没反应"）。
 *
 * 所以只有一条路：Keymap → `WorkbenchShell` 的 `runCommand` → 这里 → 时间轴。
 * 注册表只允许一个挂载中的时间轴（同一时刻只有一块时间轴面板），后注册的覆盖前者，
 * 卸载时只在"自己仍是当前那一个"时才清空，避免把别人的注册误删。
 */

export type TimelineCommandHandler = (commandId: string) => boolean;

let handler: TimelineCommandHandler | null = null;

/** 挂载时间轴的命令处理函数；返回卸载函数。 */
export function registerTimelineCommandHandler(next: TimelineCommandHandler): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = null;
  };
}

/**
 * 交给时间轴处理；返回 `true` 表示已消费。
 *
 * 没有挂载的时间轴时返回 `false`，调用方继续走自己的兜底分支——不静默吞命令。
 */
export function runTimelineCommand(commandId: string): boolean {
  if (!handler) return false;
  try {
    return handler(commandId) === true;
  } catch {
    return false;
  }
}

/** 当前是否有挂载中的时间轴（命令面板/兜底分支据此决定提示语）。 */
export function hasTimelineCommandHandler(): boolean {
  return handler !== null;
}
