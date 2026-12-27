/**
 * clip-page-helpers.ts —— 切片台共享常量、类型与纯作用域判定。
 */
import {
  DEFAULT_CLIP_HUD_SETTINGS,
  type ClipCandidate,
  type ClipExportRow,
  type ClipFocusState,
  type ClipHudSettings,
} from "./clip-logic";

export const EXPORT_MODES = [
  { value: "precise", labelKey: "clip.mode.precise" },
  { value: "fast", labelKey: "clip.mode.fast" },
] as const;

export const ASPECTS = [
  { value: "16x9", labelKey: "clip.aspect.16x9" },
  { value: "9x16", labelKey: "clip.aspect.9x16" },
] as const;

export const SUBTITLE_MODES = [
  { value: "none", labelKey: "clip.subtitle.none" },
  { value: "soft", labelKey: "clip.subtitle.soft" },
  { value: "hard", labelKey: "clip.subtitle.hard" },
] as const;

export type Candidate = ClipCandidate;

/** 硬字幕样式下拉的第一项：跟随默认，提交给后端时折成空串。 */
export const STYLE_DEFAULT = "__default__";

/** 切片台要接管轮询的任务类型（job.list / job.get / job.finished 三处共用一份）。 */
export const WATCHED_JOB_TYPES = [
  "clip.analyze",
  "clip.export",
  "clip.focus",
  "clip.copy",
  "clip.deliver",
  "clip.highlights",
  "clip.compact",
  "clip.topic.compile",
  "clip.refine",
];

export const EMPTY_FOCUS: ClipFocusState = {
  focus: [],
  detector: "",
  subject: "",
  subjects: [],
  cuts: 0,
  enhance: true,
  notes: [],
};

export interface ClipScopeResetState {
  selectedId: string;
  pendingSelectId: string;
  checkedIds: string[];
  startMs: number;
  endMs: number;
  title: string;
  brief: string;
  exportRows: ClipExportRow[];
  activeRangeIndex: number;
  collapsedChapterIds: string[];
  hudPosition: ClipHudSettings["position"];
}

export function buildClipScopeReset(): ClipScopeResetState {
  return {
    selectedId: "",
    pendingSelectId: "",
    checkedIds: [],
    startMs: 0,
    endMs: 0,
    title: "",
    brief: "",
    exportRows: [],
    activeRangeIndex: 0,
    collapsedChapterIds: [],
    hudPosition: DEFAULT_CLIP_HUD_SETTINGS.position,
  };
}

export function shouldApplyClipRangeEvent(
  eventProjectId: unknown,
  currentProjectId: string,
): boolean {
  if (eventProjectId === undefined) return true;
  return (
    typeof eventProjectId === "string" &&
    eventProjectId.length > 0 &&
    Boolean(currentProjectId) &&
    eventProjectId === currentProjectId
  );
}
