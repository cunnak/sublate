/**
 * history/stack.ts —— Command Pattern 历史栈（纯逻辑，无 React / 无 RPC）。
 * ---------------------------------------------------------------------------
 * 设计边界（M5-3 / D9）：
 *   - 只存可逆命令；命令自带 undo/redo，栈本身不知道字幕、片段或合并的业务。
 *   - 上限 100 步；在非栈顶压入新命令时，后续 redo 分支必须被截断。
 *   - undo/redo/jumpTo 都按方向逐步执行，失败时停在该命令之前，绝不跳过。
 */

export const HISTORY_LIMIT = 100;

export type HistoryScope = "subtitle" | "clip" | "merge";

export interface UndoableCommand {
  id: string;
  scope: HistoryScope;
  /** 已翻译的动作名，供历史面板直接展示。 */
  label: string;
  /** 可选的一句话结果摘要（例如“12 段 → 13 段”）。 */
  summary?: string;
  timestamp: number;
  undo: () => void | Promise<void>;
  redo: () => void | Promise<void>;
}

export interface HistoryStackSnapshot {
  entries: readonly UndoableCommand[];
  /** 已执行到第几条；0 = 初始状态，entries.length = 全做完。 */
  index: number;
  canUndo: boolean;
  canRedo: boolean;
}

export class HistoryStack {
  private items: UndoableCommand[] = [];
  private cursor = 0;

  get entries(): readonly UndoableCommand[] {
    return this.items;
  }

  get index(): number {
    return this.cursor;
  }

  get canUndo(): boolean {
    return this.cursor > 0;
  }

  get canRedo(): boolean {
    return this.cursor < this.items.length;
  }

  snapshot(): HistoryStackSnapshot {
    return {
      entries: this.items.slice(),
      index: this.cursor,
      canUndo: this.canUndo,
      canRedo: this.canRedo,
    };
  }

  /** 压入一条已执行完成的新命令；非栈顶压入会截断后续 redo 分支。 */
  push(command: UndoableCommand): HistoryStackSnapshot {
    const next = this.items.slice(0, this.cursor);
    next.push(command);
    let trim = 0;
    if (next.length > HISTORY_LIMIT) {
      trim = next.length - HISTORY_LIMIT;
      next.splice(0, trim);
    }
    this.items = next;
    this.cursor = next.length;
    void trim;
    return this.snapshot();
  }

  /** 撤销一步；返回是否真的移动了游标。 */
  async undo(): Promise<boolean> {
    if (this.cursor <= 0) return false;
    const command = this.items[this.cursor - 1];
    await command.undo();
    this.cursor -= 1;
    return true;
  }

  /** 重做一步；返回是否真的移动了游标。 */
  async redo(): Promise<boolean> {
    if (this.cursor >= this.items.length) return false;
    const command = this.items[this.cursor];
    await command.redo();
    this.cursor += 1;
    return true;
  }

  /**
   * 跳到任意历史位置（0 = 初始状态）。按当前方向逐步执行，返回实际移动步数。
   * 中间某一步失败时，游标停在已成功执行的位置。
   */
  async jumpTo(target: number): Promise<number> {
    const clamped = Math.max(0, Math.min(this.items.length, Math.trunc(target)));
    let moved = 0;
    while (this.cursor > clamped) {
      await this.items[this.cursor - 1].undo();
      this.cursor -= 1;
      moved += 1;
    }
    while (this.cursor < clamped) {
      await this.items[this.cursor].redo();
      this.cursor += 1;
      moved += 1;
    }
    return moved;
  }

  clear(): void {
    this.items = [];
    this.cursor = 0;
  }
}
