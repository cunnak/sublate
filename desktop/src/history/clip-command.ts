/**
 * history/clip-command.ts —— 切片调整的 UndoableCommand 工厂。
 * ---------------------------------------------------------------------------
 * 与 range-command 同构：调用方先把 after 应用到 UI，undo/redo 只负责把完整
 * 切片快照写回，不在历史栈里重放鼠标/键盘事件。scope 固定为 "clip"。
 *
 * 快照只保存后端 clip.* 候选的显示字段（id / 时间 / 标题 / 类型 / 状态），
 * 不保存候选的完整数据库行；真正的写回仍由 TimelinePanel 的 undo/redo
 * 回调调用 clip.update / clip.create / clip.delete。
 */
import type { ClipRange } from "../timeline/multi-range";
import type { UndoableCommand } from "./stack";

export interface ClipCandidateState {
  id: string;
  startMs: number;
  endMs: number;
  title: string;
  kind: string;
  status: string;
  /**
   * 多段子段（长录播 Batch 5）。单段候选就是一段；旧调用方不传时保持 undefined，
   * 这样 TimelinePanel 那条既有链路的快照形状不受影响。
   */
  ranges?: ClipRange[];
}

export interface ClipSliceSnapshot {
  projectId: string;
  candidates: ClipCandidateState[];
  selectedCandidateId: string | null;
}

export interface ClipSliceCommandOptions {
  before: ClipSliceSnapshot;
  after: ClipSliceSnapshot;
  label: string;
  summary?: string;
  /** 纯 UI 快照回放；没有 undo/redo 回调时使用（单测与纯快照命令）。 */
  apply: (snapshot: ClipSliceSnapshot) => void | Promise<void>;
  /** 真实后端回滚（可选）；返回值不参与历史栈游标。 */
  undo?: () => void | Promise<void>;
  /** 真实后端重做（可选）；返回值不参与历史栈游标。 */
  redo?: () => void | Promise<void>;
}

let clipSliceSeq = 0;

function cloneCandidate(candidate: ClipCandidateState): ClipCandidateState {
  // ranges 必须深拷贝：撤销栈里存的是「当时那一份」，共享引用会被后续拖拽改写。
  return {
    ...candidate,
    ranges: candidate.ranges ? candidate.ranges.map((row) => ({ ...row })) : undefined,
  };
}

function cloneSnapshot(snapshot: ClipSliceSnapshot): ClipSliceSnapshot {
  return {
    projectId: snapshot.projectId,
    candidates: snapshot.candidates.map(cloneCandidate),
    selectedCandidateId: snapshot.selectedCandidateId,
  };
}

export function createClipSliceCommand(options: ClipSliceCommandOptions): UndoableCommand {
  clipSliceSeq += 1;
  const before = cloneSnapshot(options.before);
  const after = cloneSnapshot(options.after);
  return {
    id: "timeline-clip-" + Date.now() + "-" + clipSliceSeq,
    scope: "clip",
    label: options.label,
    summary: options.summary,
    timestamp: Date.now(),
    undo: () => (options.undo ? options.undo() : options.apply(cloneSnapshot(before))),
    redo: () => (options.redo ? options.redo() : options.apply(cloneSnapshot(after))),
  };
}
