/**
 * subtitle-selection.ts —— 字幕行多选的纯计算（M4-4 / D7 第 2 条第 2 项）。
 * ---------------------------------------------------------------------------
 * 三种点击语义，与 Windows 资源管理器一致（用户的肌肉记忆在这里）：
 *   - 普通点击：只选中这一行（清掉原有选择）；
 *   - `Ctrl+点击`：切换这一行的选中态（已选则取消，未选则加入）；
 *   - `Shift+点击`：以「上次点击的行」为锚点连选一段（锚点不变，可反复拉）。
 *
 * 右键语义：右键落在**已选行**上时保留整段多选（批量菜单）；落在**未选行**上时
 * 把选择收敛到该行（否则会对着 3 行之外的菜单去"删除"，是最典型的误删路径）。
 *
 * 全部纯函数：`e2e/m4/unit-checks.mjs` 直接 import 断言，不需要起 Electron。
 */

export interface SelectableRow {
  /** 行的稳定标识（后端字幕段的 id）。 */
  id: string;
}

export type SelectGesture = "plain" | "toggle" | "range";

export interface SelectionState {
  /** 已选中的行 id（保持点击顺序无关，但按行序渲染时会用它判断）。 */
  selected: string[];
  /** Shift 连选的锚点（上一次「普通/切换」点击的行）。 */
  anchor: string | null;
}

export function emptySelection(): SelectionState {
  return { selected: [], anchor: null };
}

/** 根据一次点击的修饰键推出手势。`Ctrl` 优先于 `Shift`（两者同按时按"切换"处理）。 */
export function gestureFromModifiers(input: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }): SelectGesture {
  if (input.ctrlKey || input.metaKey) return "toggle";
  if (input.shiftKey) return "range";
  return "plain";
}

/**
 * 应用一次点击，返回新的选择状态。
 *
 * `rowIds` 是**当前完整行序**：连选要按行序取区间，而不是按选择历史取，
 * 否则用户先点 5 再 Shift 点 2 会得到 2,5 两个散点而不是 2..5。
 */
export function applySelection(
  current: SelectionState,
  rowIds: string[],
  targetId: string,
  gesture: SelectGesture,
): SelectionState {
  if (!rowIds.includes(targetId)) return current;

  if (gesture === "toggle") {
    const already = current.selected.includes(targetId);
    const next = already
      ? current.selected.filter((id) => id !== targetId)
      : [...current.selected, targetId];
    // 取消到空时锚点跟着清掉，否则 Shift 连选会从一个"已经不存在的锚点"开始。
    return { selected: next, anchor: next.length ? targetId : null };
  }

  if (gesture === "range") {
    const anchor = current.anchor && rowIds.includes(current.anchor) ? current.anchor : targetId;
    const startIndex = rowIds.indexOf(anchor);
    const endIndex = rowIds.indexOf(targetId);
    const [from, to] = startIndex <= endIndex ? [startIndex, endIndex] : [endIndex, startIndex];
    const range = rowIds.slice(from, to + 1);
    // Shift 连选是"替换区间"，不是"并上区间"：与资源管理器一致。
    return { selected: range, anchor };
  }

  return { selected: [targetId], anchor: targetId };
}

/**
 * 右键落在某一行时的选择收敛。
 * 已在选区内 → 保持原选区（批量菜单）；不在选区内 → 收敛到这一行。
 */
export function selectionForContextMenu(
  current: SelectionState,
  targetId: string,
): { selection: SelectionState; isBulk: boolean } {
  if (current.selected.includes(targetId)) {
    return { selection: current, isBulk: current.selected.length > 1 };
  }
  return { selection: { selected: [targetId], anchor: targetId }, isBulk: false };
}

/** 选中集合在行序上的最小连续区间（用于"与下一行合并"这类必须连续的动作）。 */
export function contiguousRange(rowIds: string[], selected: string[]): { start: number; end: number } | null {
  const indexes = selected
    .map((id) => rowIds.indexOf(id))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b);
  if (!indexes.length) return null;
  return { start: indexes[0], end: indexes[indexes.length - 1] };
}

/**
 * 「与下一行合并」在多选下是否可行：必须落在连续区间且区间末尾不是最后一行。
 * 后端一次只能合并相邻两条，多选时逐对合并——所以至少要能取到末尾的后一行。
 */
export function canMergeNext(rowIds: string[], selected: string[]): boolean {
  if (!selected.length) return false;
  const range = contiguousRange(rowIds, selected);
  if (!range) return false;
  return range.end < rowIds.length - 1;
}

/** 选中行的稳定排序（按行序），批量 RPC 的 ids 参数用这个顺序。 */
export function orderedSelection(rowIds: string[], selected: string[]): string[] {
  const set = new Set(selected);
  return rowIds.filter((id) => set.has(id));
}
