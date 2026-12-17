/**
 * subtitle-menu.ts —— 字幕行右键菜单构建（M4-4 第 2 类上下文）。
 * ---------------------------------------------------------------------------
 * D7 第 2 条第 2 项逐条对应：在此行分割、与下一行合并、上/下插入字幕、
 * 设为主播/重点标记、AI 单句优化、删除；支持 `Ctrl+点击` 多选与 `Shift+点击`
 * 连选后的批量右键（批量时菜单顶部显示「已选 N 行」，且按当前选中集合决定可用性）。
 *
 * 后端对接（真实存在的 RPC）：
 *   - 分割：`subtitle.split`（按时间码）；单行内分割由 M5 时间轴提供精确时间，
 *     本轮"在此分割"按该行的中点切，语义明确且不需要用户再输入；
 *   - AI 优化：`subtitle.optimize`（句级），批量时逐条调用；
 *   - 重点标记 / 上下插入 / 合并 / 删除：都属于带历史的编辑动作，M5 的
 *     `subtitle.op` + Command Pattern 历史栈落地后才有可撤销语义。本轮这些项
 *     **如实禁用**并给出原因，而不是"点了没反应"。
 */
import { Bot, Bold, CornerDownLeft, CornerRightUp, Minus, Send, Split, Trash2 } from "lucide-react";

import { t } from "../i18n";
import type { ContextMenuEntry, ContextMenuGroup } from "../components/ui/ContextMenu";

export interface SubtitleMenuRow {
  id: string;
  /** 行序号（1 起，仅用于"与下一行合并"的可用性判断）。 */
  index: number;
  start: number;
  end: number;
  text: string;
  /** 是否已是重点标记（决定菜单文案是"设为重点"还是"取消重点"）。 */
  keyMarked?: boolean;
  /** 段级 / 词级 qa_flags 含 unaligned_words（词级时间戳是插值补出来的）。只读标记。 */
  unaligned?: boolean;
}

export interface SubtitleMenuDeps {
  /** 当前选中行（按行序）；单选时长度 1。 */
  selected: string[];
  /** 完整行序，供"合并到下一行"判断。 */
  rows: SubtitleMenuRow[];
  /** 该行内分割（按中点）。 */
  onSplit: (rowId: string) => void;
  /** AI 单句优化（可批量）。 */
  onOptimize: (rowIds: string[]) => void;
  /** 重点标记切换（M5 起可用；null 表示本轮不具备）。 */
  onToggleKey: ((rowIds: string[], next: boolean) => void) | null;
  onMergeNext: ((rowIds: string[]) => void) | null;
  onInsert: ((rowId: string, where: "above" | "below") => void) | null;
  onDelete: ((rowIds: string[]) => void) | null;
}

/** 当前是否为批量（>1 行）。 */
export function isBulkSelection(selected: string[]): boolean {
  return selected.length > 1;
}

/**
 * 批量时哪些动作仍然成立：
 *   - 分割：只能单行（"在 3 行里各切一刀"是三个动作，不是一次右键该干的事）；
 *   - AI 优化：可以批量（逐条发送）；
 *   - 重点标记：可以批量；
 *   - 合并下一行：必须连续区间且末尾不是最后一行；
 *   - 上/下插入：批量时语义模糊，只在单选时提供；
 *   - 删除：可以批量。
 */
export interface SubtitleMenuAvailability {
  split: boolean;
  optimize: boolean;
  toggleKey: boolean;
  mergeNext: boolean;
  insert: boolean;
  remove: boolean;
}

export function subtitleMenuAvailability(deps: SubtitleMenuDeps): SubtitleMenuAvailability {
  const selected = deps.selected;
  const single = selected.length === 1;
  const lastIndex = deps.rows.length - 1;
  const selectedIndexes = selected
    .map((id) => deps.rows.findIndex((row) => row.id === id))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b);
  const contiguous =
    selectedIndexes.length === selected.length &&
    selectedIndexes.every((value, position) => position === 0 || value === selectedIndexes[position - 1] + 1);
  const canMerge = selectedIndexes.length > 0 && contiguous && selectedIndexes[selectedIndexes.length - 1] < lastIndex;

  return {
    split: single && Boolean(selected[0]),
    optimize: selected.length > 0,
    toggleKey: selected.length > 0 && deps.onToggleKey !== null,
    mergeNext: canMerge && deps.onMergeNext !== null,
    insert: single && deps.onInsert !== null,
    remove: selected.length > 0 && deps.onDelete !== null,
  };
}

export function buildSubtitleMenu(deps: SubtitleMenuDeps): ContextMenuGroup[] {
  const available = subtitleMenuAvailability(deps);
  const selected = deps.selected;
  const single = selected.length === 1;
  const anchorRow = single ? deps.rows.find((row) => row.id === selected[0]) : undefined;
  const keyMarked = Boolean(anchorRow?.keyMarked);

  const actions: ContextMenuEntry[] = [
    {
      id: "subtitle.split",
      label: t("menu.subtitle.split"),
      icon: Split,
      disabled: !available.split,
      onSelect: () => {
        if (selected[0]) deps.onSplit(selected[0]);
      },
    },
    {
      id: "subtitle.mergeNext",
      label: t("menu.subtitle.mergeNext"),
      icon: CornerDownLeft,
      disabled: !available.mergeNext,
      onSelect: () => deps.onMergeNext?.(selected),
    },
    "separator",
    {
      id: "subtitle.insertAbove",
      label: t("menu.subtitle.insertAbove"),
      icon: CornerRightUp,
      disabled: !available.insert,
      onSelect: () => {
        if (selected[0]) deps.onInsert?.(selected[0], "above");
      },
    },
    {
      id: "subtitle.insertBelow",
      label: t("menu.subtitle.insertBelow"),
      icon: CornerDownLeft,
      disabled: !available.insert,
      onSelect: () => {
        if (selected[0]) deps.onInsert?.(selected[0], "below");
      },
    },
    "separator",
    {
      id: "subtitle.toggleKey",
      label: keyMarked ? t("menu.subtitle.unmarkKey") : t("menu.subtitle.markKey"),
      icon: Bold,
      checked: keyMarked,
      disabled: !available.toggleKey,
      onSelect: () => deps.onToggleKey?.(selected, !keyMarked),
    },
    {
      id: "subtitle.aiOptimize",
      label: t("menu.subtitle.aiOptimize"),
      icon: Bot,
      disabled: !available.optimize,
      onSelect: () => deps.onOptimize(selected),
    },
    "separator",
    {
      id: "subtitle.delete",
      label: t("menu.subtitle.delete"),
      icon: Trash2,
      danger: true,
      disabled: !available.remove,
      onSelect: () => deps.onDelete?.(selected),
    },
  ];

  // 批量时把「已选 N 行」作为分组标题顶在菜单最上面：用户右键前就能看清作用范围。
  if (isBulkSelection(selected)) {
    return [
      {
        id: "subtitle.bulk",
        label: t("menu.subtitle.selected", { count: selected.length }),
        items: actions,
      },
    ];
  }
  return [{ id: "subtitle.single", items: actions }];
}

/** 分割点：行中点（毫秒）。后端 `subtitle.split` 按时间码切，给中点最不容易产生空段。 */
export function splitPointOf(row: SubtitleMenuRow): number {
  const mid = (row.start + row.end) / 2;
  return Math.max(0, Math.round(mid * 1000) / 1000);
}

/** 插入新行时给的时间区间：单行时按 500ms 起步，避免零长度行。 */
export function insertSpanFor(row: SubtitleMenuRow, where: "above" | "below"): { start: number; end: number } {
  const duration = Math.max(0.5, row.end - row.start);
  if (where === "above") return { start: Math.max(0, row.start - duration), end: row.start };
  return { start: row.end, end: row.end + duration };
}

/** 菜单项图标常量出口（面板渲染时复用，避免两处各 import 一份）。 */
export const SUBTITLE_MENU_ICONS = { Split, Send, Minus };
