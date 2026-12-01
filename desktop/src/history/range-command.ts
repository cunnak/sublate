/**
 * history/range-command.ts —— 时间轴入出点的可逆命令工厂（M5-3b）。
 * ---------------------------------------------------------------------------
 * 这层只处理"一段入出点快照"的值变化，不碰 TimelinePanel 的 React 状态，
 * 也不碰字幕/片段业务；undo 写回旧快照，redo 写回新快照。
 */
import type { UndoableCommand } from "./stack";

/** 入出点的完整现场；null 表示该点未设置。 */
export interface TimelineRangeSnapshot {
  inPoint: number | null;
  outPoint: number | null;
}

export interface TimelineRangeCommandOptions {
  before: TimelineRangeSnapshot;
  after: TimelineRangeSnapshot;
  label: string;
  summary?: string;
  apply: (range: TimelineRangeSnapshot) => void;
}

let rangeSeq = 0;

function cloneRange(range: TimelineRangeSnapshot): TimelineRangeSnapshot {
  return { inPoint: range.inPoint, outPoint: range.outPoint };
}

/**
 * 创建一条入出点命令。调用方在创建前已经把 after 应用到 UI；undo/redo 只负责
 * 把同一份快照重新写回，避免在历史栈里重放键盘事件或猜测用户意图。
 */
export function createTimelineRangeCommand(options: TimelineRangeCommandOptions): UndoableCommand {
  rangeSeq += 1;
  const before = cloneRange(options.before);
  const after = cloneRange(options.after);
  return {
    id: "timeline-range-" + Date.now() + "-" + rangeSeq,
    scope: "clip",
    label: options.label,
    summary: options.summary,
    timestamp: Date.now(),
    undo: () => options.apply(cloneRange(before)),
    redo: () => options.apply(cloneRange(after)),
  };
}
