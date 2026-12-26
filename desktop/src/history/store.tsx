/**
 * history/store.tsx —— 历史栈的 React 状态、命令注入与快捷键桥。
 * ---------------------------------------------------------------------------
 * 这一层只做三件事：
 *   1. 把 HistoryStack 包成 useSyncExternalStore 可订阅的稳定快照；
 *   2. 提供真正的业务命令工厂（当前落地字幕快照与时间轴入出点命令）；
 *   3. 把 keymap 的 history.undo / history.redo 接到栈上。
 *
 * 字幕命令的 undo/redo 走 subtitle.save 整份快照，而不是 replay 单条 subtitle.op：
 * 用户撤销时要恢复的是“当时那一份完整字幕”，不是再猜一次语义操作。
 */
import { useSyncExternalStore } from "react";

import { callRawRpc } from "../system/rpc";
import { publishSubtitleDraft } from "../recovery/draft-registry";
import { registerCommandRunner } from "../keymap/store";
import { HistoryStack, type HistoryScope, type UndoableCommand } from "./stack";
import { createTimelineRangeCommand, type TimelineRangeCommandOptions } from "./range-command";
import { createClipSliceCommand, type ClipSliceCommandOptions } from "./clip-command";

export interface HistoryStoreState {
  entries: readonly UndoableCommand[];
  index: number;
  canUndo: boolean;
  canRedo: boolean;
}

const ACTIVE_STORAGE_KEY = "wb.workspace.activeProject";
const ACTIVE_CHANGED_EVENT = "wb:active-project-changed";
const stacksByProject = new Map<string, HistoryStack>();
let activeProjectKey = readActiveProjectIdFromStorage();
let stack = stackForProject(activeProjectKey);
const listeners = new Set<() => void>();
let state: HistoryStoreState = readState();
let busy = false;
let commandSeq = 0;
let windowSyncInstalled = false;

function readActiveProjectIdFromStorage(): string {
  if (typeof window === "undefined") return "";
  try {
    return (window.localStorage.getItem(ACTIVE_STORAGE_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

function stackForProject(projectId: string): HistoryStack {
  const key = projectId.trim();
  let found = stacksByProject.get(key);
  if (!found) {
    found = new HistoryStack();
    stacksByProject.set(key, found);
  }
  return found;
}

function syncActiveStack(projectIdHint?: string): void {
  const nextKey = (
    projectIdHint !== undefined ? projectIdHint : readActiveProjectIdFromStorage()
  ).trim();
  if (nextKey === activeProjectKey) return;
  activeProjectKey = nextKey;
  stack = stackForProject(nextKey);
  refresh();
}

function ensureWindowSync(): void {
  if (windowSyncInstalled || typeof window === "undefined") return;
  windowSyncInstalled = true;
  window.addEventListener(ACTIVE_CHANGED_EVENT, (event) => {
    const detail = (event as CustomEvent<{ projectId?: unknown }>).detail;
    syncActiveStack(typeof detail?.projectId === "string" ? detail.projectId : undefined);
  });
  window.addEventListener("storage", (event) => {
    const storageEvent = event as StorageEvent;
    if (storageEvent.key === ACTIVE_STORAGE_KEY) syncActiveStack();
  });
}

function readState(): HistoryStoreState {
  const snapshot = stack.snapshot();
  return {
    entries: snapshot.entries,
    index: snapshot.index,
    canUndo: snapshot.canUndo,
    canRedo: snapshot.canRedo,
  };
}

function emit(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      /* 单个面板订阅失败不应影响历史状态 */
    }
  }
}

function refresh(): void {
  state = readState();
  emit();
}

export function getHistoryState(): HistoryStoreState {
  ensureWindowSync();
  syncActiveStack();
  return state;
}

export function subscribeHistory(listener: () => void): () => void {
  ensureWindowSync();
  syncActiveStack();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHistory(): HistoryStoreState {
  return useSyncExternalStore(subscribeHistory, getHistoryState, getHistoryState);
}

/** 让自动保存模块知道有新的用户动作（不把 history 与 recovery 做成循环依赖）。 */
export function notifyWorkspaceDirty(source: string = "history"): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("wb:workspace-dirty", { detail: { source } }));
}

export function pushHistoryCommand(command: UndoableCommand, projectId?: string): void {
  ensureWindowSync();
  syncActiveStack();
  const targetKey = (projectId ?? activeProjectKey).trim();
  stackForProject(targetKey).push(command);
  // Only expose commands belonging to the currently active project in the shared view.
  if (targetKey === activeProjectKey) {
    stack = stackForProject(targetKey);
    refresh();
  }
  notifyWorkspaceDirty(command.scope);
}

export async function undoHistory(): Promise<boolean> {
  ensureWindowSync();
  syncActiveStack();
  if (busy) return false;
  busy = true;
  try {
    const changed = await stack.undo();
    if (changed) {
      refresh();
      notifyWorkspaceDirty("history.undo");
    }
    return changed;
  } finally {
    busy = false;
  }
}

export async function redoHistory(): Promise<boolean> {
  ensureWindowSync();
  syncActiveStack();
  if (busy) return false;
  busy = true;
  try {
    const changed = await stack.redo();
    if (changed) {
      refresh();
      notifyWorkspaceDirty("history.redo");
    }
    return changed;
  } finally {
    busy = false;
  }
}

/** 点击历史面板任意一步：按方向逐步跳到该位置，非破坏性保留整条链。 */
export async function jumpHistoryTo(target: number): Promise<number> {
  ensureWindowSync();
  syncActiveStack();
  if (busy) return 0;
  busy = true;
  try {
    const moved = await stack.jumpTo(target);
    if (moved > 0) {
      refresh();
      notifyWorkspaceDirty("history.jump");
    }
    return moved;
  } finally {
    busy = false;
  }
}

export function clearHistory(): void {
  stack.clear();
  refresh();
}

export function resetHistoryForTests(): void {
  stacksByProject.clear();
  activeProjectKey = readActiveProjectIdFromStorage();
  stack = stackForProject(activeProjectKey);
  state = readState();
  busy = false;
  commandSeq = 0;
  emit();
}

/** 字幕快照：后端 subtitle.get 的原始段数组，字段保持透传。 */
export type SubtitleSnapshotRow = Record<string, unknown>;

export interface SubtitleSnapshotCommandOptions {
  projectId: string;
  label: string;
  summary?: string;
  before: readonly SubtitleSnapshotRow[];
  after: readonly SubtitleSnapshotRow[];
  scope?: Extract<HistoryScope, "subtitle" | "clip" | "merge">;
}

function cloneRows(rows: readonly SubtitleSnapshotRow[]): SubtitleSnapshotRow[] {
  return rows.map((row) => ({ ...row }));
}

function segmentIdsOf(raw: unknown): string[] {
  if (!raw || typeof raw !== "object") return [];
  const record = raw as { segments?: unknown; items?: unknown };
  const list = Array.isArray(record.segments) ? record.segments : Array.isArray(record.items) ? record.items : [];
  return list
    .map((item) => (item && typeof item === "object" ? String((item as { id?: unknown }).id ?? "") : ""))
    .filter((id) => id.length > 0);
}

/**
 * 恢复“初始状态”时 before/after 可能是空数组；后端 subtitle.save 明确拒绝
 * 空字幕（避免误清空），所以空快照走 subtitle.op delete 的清空路径。
 */
async function saveSubtitleSnapshot(projectId: string, rows: readonly SubtitleSnapshotRow[]): Promise<void> {
  const cloned = cloneRows(rows);
  if (cloned.length === 0) {
    const current = await callRawRpc("subtitle.get", { project_id: projectId });
    const ids = segmentIdsOf(current);
    if (ids.length > 0) {
      await callRawRpc("subtitle.op", { project_id: projectId, op: "delete", segment_ids: ids });
    }
  } else {
    await callRawRpc("subtitle.save", {
      project_id: projectId,
      segments: cloned,
    });
  }
  publishSubtitleDraft(projectId, cloned.length);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("wb:subtitle:changed", { detail: { projectId } }));
  }
}

export function createSubtitleSnapshotCommand(
  options: SubtitleSnapshotCommandOptions,
): UndoableCommand {
  commandSeq += 1;
  const before = cloneRows(options.before);
  const after = cloneRows(options.after);
  return {
    id: "subtitle-snapshot-" + Date.now() + "-" + commandSeq,
    scope: options.scope ?? "subtitle",
    label: options.label,
    summary: options.summary,
    timestamp: Date.now(),
    undo: () => saveSubtitleSnapshot(options.projectId, before),
    redo: () => saveSubtitleSnapshot(options.projectId, after),
  };
}

export function recordSubtitleSnapshotCommand(
  options: SubtitleSnapshotCommandOptions,
): UndoableCommand {
  const command = createSubtitleSnapshotCommand(options);
  pushHistoryCommand(command, options.projectId);
  return command;
}

/** 时间轴入出点命令入口：只写快照，不改动 stack 的既有上限/截断/jumpTo 语义。 */
export function recordTimelineRangeCommand(
  options: TimelineRangeCommandOptions & { projectId?: string },
): UndoableCommand {
  const command = createTimelineRangeCommand(options);
  pushHistoryCommand(command, options.projectId);
  return command;
}

/** 切片调整命令入口：分割/删除等片段快照命令统一从这里入栈。 */
export function recordClipSliceCommand(options: ClipSliceCommandOptions): UndoableCommand {
  const command = createClipSliceCommand(options);
  pushHistoryCommand(command, options.before.projectId);
  return command;
}

/** keymap 的 history.undo / history.redo 统一落到这里；返回卸载函数。 */
export function installHistoryKeymapBridge(): () => void {
  return registerCommandRunner((commandId: string): void => {
    if (commandId === "history.undo") {
      void undoHistory();
      return;
    }
    if (commandId === "history.redo") {
      void redoHistory();
    }
  });
}
