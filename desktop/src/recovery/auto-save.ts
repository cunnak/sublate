/**
 * recovery/auto-save.ts —— 无感自动保存与崩溃恢复快照。
 * ---------------------------------------------------------------------------
 * 触发策略（M5-3 / D15）：
 *   - 用户动作后 2s 防抖写一次；
 *   - 连续操作时最多 10s 必写一次，避免一直防抖导致长时间没有落盘；
 *   - 正常关闭时由 lifecycle 清掉 dirty（clear 保留文件，供排查）。
 *
 * 快照只存摘要：project_id / stage / playhead / in-out / 字幕与片段草稿摘要 /
 * layout / dirty / saved_at。完整字幕由 subtitle.save 负责，恢复文件不是第二份数据库。
 */
import type { JsonObject, RecoveryEnvelope } from "../../shared/ipc-contract";
import { callRpc } from "../system/rpc";
import { getHistoryState } from "../history/store";
import { parseTimecode } from "../timeline/viewport-math";
import { readClipDraft, readSubtitleDraft } from "./draft-registry";

export const AUTO_SAVE_DEBOUNCE_MS = 2000;
export const AUTO_SAVE_MAX_MS = 10000;

export interface RecoverySnapshotInput {
  projectId?: string;
  projectTitle?: string;
  stage?: string;
}

export interface TimelineRecoveryState {
  playheadSec: number | null;
  inPointSec: number | null;
  outPointSec: number | null;
}

/** 从恢复快照读取三个时间值；只接受有限数字或数字字符串，其余按 null。 */
export function readRecoveryTimelineState(snapshot: JsonObject | null | undefined): TimelineRecoveryState {
  const readSeconds = (key: string): number | null => {
    const raw = snapshot ? snapshot[key] : null;
    if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, raw);
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? Math.max(0, parsed) : null;
    }
    return null;
  };
  return {
    playheadSec: readSeconds("playhead_sec"),
    inPointSec: readSeconds("in_point_sec"),
    outPointSec: readSeconds("out_point_sec"),
  };
}

/**
 * 恢复事件可能发生在 TimelinePanel 重新挂载之前（hash 改变到 React 渲染之间），
 * 因此同时留一份一次性 pending：挂载时先消费，已挂载的面板再靠事件即时应用。
 */
export interface PendingRecoveryTimeline extends TimelineRecoveryState {
  projectId: string;
}

let pendingRecoveryTimeline: PendingRecoveryTimeline | null = null;

export function isRecoveryTimelineForProject(
  pendingProjectId: unknown,
  currentProjectId: unknown,
): boolean {
  if (typeof pendingProjectId !== "string" || typeof currentProjectId !== "string") return false;
  return pendingProjectId.length > 0 && pendingProjectId === currentProjectId;
}

export function consumeRecoveryTimelineState(
  expectedProjectId?: string,
): PendingRecoveryTimeline | null {
  const pending = pendingRecoveryTimeline;
  if (!pending) return null;
  if (expectedProjectId !== undefined) {
    const expected = expectedProjectId.trim();
    if (pending.projectId !== expected) return null;
  }
  pendingRecoveryTimeline = null;
  return pending;
}

/**
 * 解析界面上的时钟文本：MM:SS.mmm / HH:MM:SS.mmm / HH:MM:SS:FF；
 * -- 或空串视为 null。播放头显示的是 HH:MM:SS:FF，必须走同一套 timecode 解析。
 */
export function parseClockText(text: string | null | undefined): number | null {
  if (!text) return null;
  const cleaned = text.trim();
  if (!cleaned || cleaned.startsWith("--")) return null;
  return parseTimecode(cleaned);
}

export function readTimelineRecoveryState(): TimelineRecoveryState {
  if (typeof document === "undefined") {
    return { playheadSec: null, inPointSec: null, outPointSec: null };
  }
  const playheadNode = document.querySelector<HTMLElement>('[data-testid="timeline-playhead"]');
  const ioNode = document.querySelector<HTMLElement>('[data-testid="timeline-io"]');
  const ioText = ioNode?.textContent ?? "";
  const [inText, outText] = ioText.split("→");
  return {
    playheadSec: parseClockText(playheadNode?.textContent),
    inPointSec: parseClockText(inText),
    outPointSec: parseClockText(outText),
  };
}

export function readStageFromLocation(): string {
  if (typeof window === "undefined") return "capture";
  const path = window.location.hash.replace(/^#\/?/, "").split("?")[0];
  return path || "capture";
}

function readLayoutSummary(): JsonObject {
  if (typeof window === "undefined") return { active_id: "default" };
  try {
    const raw = window.localStorage.getItem("wb.layouts.fallback");
    if (!raw) return { active_id: "default" };
    const parsed = JSON.parse(raw) as { activeId?: unknown };
    return { active_id: typeof parsed.activeId === "string" ? parsed.activeId : "default" };
  } catch {
    return { active_id: "default" };
  }
}

export function buildRecoverySnapshot(input: RecoverySnapshotInput): JsonObject {
  const history = getHistoryState();
  const projectId = input.projectId ?? "";
  const rawSubtitle = readSubtitleDraft();
  const rawClip = readClipDraft();
  // 只接受当前项目的草稿摘要，避免切项目后把上一个项目的计数写进恢复卡。
  const subtitle = rawSubtitle && (!projectId || rawSubtitle.projectId === projectId) ? rawSubtitle : null;
  const clip = rawClip && (!projectId || rawClip.projectId === projectId) ? rawClip : null;
  const timeline = readTimelineRecoveryState();
  return {
    schema_version: 1,
    project_id: input.projectId ?? subtitle?.projectId ?? clip?.projectId ?? "",
    project_title: input.projectTitle ?? "",
    stage: input.stage ?? readStageFromLocation(),
    playhead_sec: timeline.playheadSec,
    in_point_sec: timeline.inPointSec,
    out_point_sec: timeline.outPointSec,
    subtitle_draft: {
      count: subtitle?.count ?? 0,
      updated_at: subtitle?.updatedAt ?? 0,
    },
    clip_draft: {
      // 段数只认 TimelinePanel 通过 publishClipDraft 登记的真实候选段数；
      // 历史栈里 scope=clip 的条数包含 range-command，拿它冒充段数会显示错。
      count: clip?.count ?? 0,
      updated_at: clip?.updatedAt ?? 0,
    },
    history: {
      count: history.entries.length,
      index: history.index,
      labels: history.entries.map((entry) => entry.label),
    },
    layout: readLayoutSummary(),
    dirty: true,
    saved_at: new Date().toISOString(),
  };
}

export interface AutoSaveControllerOptions {
  collect: () => JsonObject | null;
  save: (snapshot: JsonObject) => Promise<void>;
  debounceMs?: number;
  maxMs?: number;
  onError?: (error: unknown) => void;
}

/**
 * 纯计时控制器；不直接碰 React 或 RPC，便于用假定时器做单测。
 * noteChange 可以连续调用：防抖窗会重置，最长定时不会。
 */
export class AutoSaveController {
  private readonly collect: () => JsonObject | null;
  private readonly saveSnapshot: (snapshot: JsonObject) => Promise<void>;
  private readonly debounceMs: number;
  private readonly maxMs: number;
  private readonly onError?: (error: unknown) => void;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private saving = false;

  constructor(options: AutoSaveControllerOptions) {
    this.collect = options.collect;
    this.saveSnapshot = options.save;
    this.debounceMs = options.debounceMs ?? AUTO_SAVE_DEBOUNCE_MS;
    this.maxMs = options.maxMs ?? AUTO_SAVE_MAX_MS;
    this.onError = options.onError;
  }

  noteChange(): void {
    this.dirty = true;
    this.armTimers();
  }

  private armTimers(): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flush();
    }, this.debounceMs);
    if (this.maxTimer === null) {
      this.maxTimer = setTimeout(() => {
        this.maxTimer = null;
        void this.flush();
      }, this.maxMs);
    }
  }

  async flush(): Promise<boolean> {
    if (this.saving || !this.dirty) return false;
    const snapshot = this.collect();
    if (!snapshot) {
      if (this.debounceTimer === null && this.maxTimer === null) this.armTimers();
      return false;
    }
    this.dirty = false;
    this.clearTimers();
    this.saving = true;
    try {
      await this.saveSnapshot(snapshot);
      return true;
    } catch (error) {
      this.dirty = true;
      this.onError?.(error);
      return false;
    } finally {
      this.saving = false;
      // 保存期间又有新动作，或一次保存失败后，必须重新挂上防抖/最长计时，
      // 否则 dirty 会永远停在 true 而没有下一次落盘。
      if (this.dirty && this.debounceTimer === null && this.maxTimer === null) this.armTimers();
    }
  }

  flushNow(): Promise<boolean> {
    return this.flush();
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  dispose(): void {
    this.clearTimers();
    this.dirty = false;
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxTimer !== null) {
      clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
  }
}

export async function loadRecoveryEnvelope(): Promise<RecoveryEnvelope> {
  return callRpc("workspace.recovery.get");
}

export async function saveRecoveryEnvelope(snapshot: JsonObject): Promise<void> {
  await callRpc("workspace.recovery.save", { dirty: true, snapshot });
}

export async function clearRecoveryEnvelope(): Promise<void> {
  await callRpc("workspace.recovery.clear");
}

/** 正常关闭：先清 dirty；恢复文件保留，后端按 D15 语义不删除。 */
export function bindRecoveryLifecycle(controller: AutoSaveController): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onBeforeUnload = (): void => {
    controller.dispose();
    void clearRecoveryEnvelope().catch(() => undefined);
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  return () => window.removeEventListener("beforeunload", onBeforeUnload);
}

/** 一键恢复时先回放阶段导航与时间轴现场；字幕内容已由 subtitle.save 持久化。 */
export function restoreRecoveryNavigation(
  snapshot: JsonObject,
  projectIdOverride?: string,
): string {
  const stage = typeof snapshot.stage === "string" && snapshot.stage ? snapshot.stage : "capture";
  const timeline = readRecoveryTimelineState(snapshot);
  const rawPid =
    projectIdOverride !== undefined
      ? projectIdOverride
      : typeof snapshot.project_id === "string"
        ? snapshot.project_id
        : "";
  const projectId = rawPid.trim();
  pendingRecoveryTimeline = { ...timeline, projectId };
  if (typeof window !== "undefined") {
    window.location.hash = "#/" + stage;
    window.dispatchEvent(
      new CustomEvent("wb:recovery:restored", {
        detail: { snapshot, timeline, projectId },
      }),
    );
  }
  return stage;
}
