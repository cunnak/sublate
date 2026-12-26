/**
 * ClipPage.tsx —— 切片台（M6-1）。
 * 候选生成、时间微调、单段导出与 NLE 交付都走真实 clip.* / nle.info RPC。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronsDownUp, ChevronsUpDown, Film, FolderOpen, HelpCircle, PanelRightClose, PanelRightOpen, RefreshCw, X } from "lucide-react";

import { DropZone, type DropHandled } from "../components/DropZone";
import { Icon } from "../components/ui/Icon";
import { Toast, ToastProvider, ToastViewport } from "../components/ui";
import { Select } from "../components/ui/Select";
import { Popover } from "../components/ui/Popover";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";
import { ScrubbyNumberInput } from "../components/ui/ScrubbyNumberInput";
import type { ClipExportPresetConfig, PendingClipReviewItem } from "../../shared/ipc-contract";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc, callRpc } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { NleDeliveryPanel } from "../panels/NleDeliveryPanel";
import "../styles/nle-multi-select.css";
import { VideoPlayer, type VideoSeekRequest } from "../components/VideoPlayer";
import { TimelinePanel } from "../panels/TimelinePanel";
import { asRecord, asRows, ErrorLine, formatTime, PageFrame, PageSection, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";
import {
  applyIfLatestDrop,
  beginDropRequest,
  buildClipImportParams,
  collectClipDropPaths,
  readClipImportOutcome,
  shouldReloadAfterClipDrop,
} from "./clip-drop";
import { DeleteClipDialog } from "./clip/DeleteClipDialog";
import { ClipExportQueue } from "./clip/ExportQueueSection";
import { ClipVerticalSection } from "./clip/VerticalFocusSection";
import { ClipBgmControls } from "./clip/BgmControls";
import { ClipCoverSection, ClipCopySection } from "./clip/CoverCopySection";
import {
  BILIBILI_CHAPTER_TITLE_MAX,
  buildChapterTree,
  clampHudDurationSec,
  clipSpecSummaryKeys,
  formatSourceDurationLabel,
  countMergedChapters,
  DEFAULT_CLIP_HUD_SETTINGS,
  hasChildCandidates,
  hudBlockedBySelection,
  hudLocksPrecise,
  isCandidateLocked,
  requiresPreciseExport,
  shouldEnforceBiliChapterTitleLimit,
  safeAreaRatios,
  toClipExportRows,
  toClipFocusState,
  toClipPayload,
  type ClipCandidate,
  type ClipExportRow,
  type ClipFocusState,
  type ClipHudSettings,
  type ClipPayload,
  toClipVisualLayout,
} from "./clip/clip-logic";
import { AnalyzePopover } from "./clip/AnalyzePopover";
import { TopicCompileDialog } from "./clip/TopicCompileDialog";
import { ChapterTreeList, collectCollapsibleIds } from "./clip/ChapterTreeList";
import { SubRangesPanel } from "./clip/SubRangesPanel";
import { ClipFold } from "./clip/ClipFold";
import { ClipHudSection } from "./clip/ClipHudSection";
import { ClipExportPresetBar } from "./clip/ClipExportPresetBar";
import { ClipChapterTextCard } from "./clip/ClipChapterTextCard";
import { PendingReviewBanner } from "./clip/PendingReviewBanner";
import {
  commitRanges,
  restoreCompact,
  submitAnalyze,
  submitChapterMerge,
  submitCompact,
  submitDeleteCandidate,
  submitHighlights,
  submitRefine,
  submitTopicCompile,
  type AnalyzeRequest,
  type ChapterGranularity,
  type CompactLevel,
} from "./clip/clip-longform-actions";
import {
  cloneRanges,
  rangesEqual,
  reconcileDropped,
  removeRangeAt,
  restoreDroppedAt,
  type ClipRange,
} from "../timeline/multi-range";
import { recordClipSliceCommand, redoHistory } from "../history/store";
import type { ClipCandidateState, ClipSliceSnapshot } from "../history/clip-command";
import "../styles/clip-longform.css";
import { localizeBuiltinStyleById } from "../i18n/catalog-labels";
import { localizeJobError } from "../i18n/semantics";

const EXPORT_MODES = [
  { value: "precise", labelKey: "clip.mode.precise" },
  { value: "fast", labelKey: "clip.mode.fast" },
] as const;
const ASPECTS = [
  { value: "16x9", labelKey: "clip.aspect.16x9" },
  { value: "9x16", labelKey: "clip.aspect.9x16" },
] as const;
const SUBTITLE_MODES = [
  { value: "none", labelKey: "clip.subtitle.none" },
  { value: "soft", labelKey: "clip.subtitle.soft" },
  { value: "hard", labelKey: "clip.subtitle.hard" },
] as const;

type Candidate = ClipCandidate;

/** 硬字幕样式下拉的第一项：跟随默认，提交给后端时折成空串。 */
const STYLE_DEFAULT = "__default__";

/** 切片台要接管轮询的任务类型（job.list / job.get / job.finished 三处共用一份）。 */
const WATCHED_JOB_TYPES = [
  "clip.analyze",
  "clip.export",
  "clip.focus",
  "clip.copy",
  "clip.deliver",
  // 长录播 B+C：单章去水 / 挑高光 / 主题聚合 / 视觉精析
  "clip.highlights",
  "clip.compact",
  "clip.topic.compile",
  "clip.refine",
];

const EMPTY_FOCUS: ClipFocusState = {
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

export function ClipPage(): ReactNode {
  const { project, select, refresh } = useActiveProject();
  const projectId = project?.id ?? "";
  const [selectedId, setSelectedId] = useState<string>("");
  /** 合并后待选中的新大章 id：列表未包含该 id 且仍在加载期间，禁止回退到 candidates[0] 覆写选中态。 */
  const [pendingSelectId, setPendingSelectId] = useState<string>("");
  const pendingSawLoadingRef = useRef<boolean>(false);
  /** 多选勾选清单（唯一 owner 在页面）；勾选不改变 selectedId，预览与单段编辑不受影响。 */
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [orderMode, setOrderMode] = useState<"timeline" | "selection">("timeline");
  const [startMs, setStartMs] = useState<number>(0);
  const [endMs, setEndMs] = useState<number>(0);
  const [title, setTitle] = useState<string>("");
  /** 画面副标题（Q8）：失焦或按保存时落 clip.update，留空即清空。 */
  const [brief, setBrief] = useState<string>("");
  /** 章节 HUD / 响度均衡 / MP4 章节那一组开关；唯一 owner 在页面。 */
  const [hud, setHud] = useState<ClipHudSettings>(DEFAULT_CLIP_HUD_SETTINGS);
  /** 用户手动改过 HUD 位置后，版式推荐永远不再覆写。 */
  const hudPositionTouchedRef = useRef(false);
  const [layoutBusy, setLayoutBusy] = useState<boolean>(false);
  const detectLayoutSeqRef = useRef(0);
  useEffect(() => {
    detectLayoutSeqRef.current += 1;
    setLayoutBusy(false);
    return () => { detectLayoutSeqRef.current += 1; };
  }, [projectId]);
  const [mode, setMode] = useState<string>("precise");
  const [aspect, setAspect] = useState<string>("16x9");
  const [subtitleMode, setSubtitleMode] = useState<string>("none");
  const [stripPunctuation, setStripPunctuation] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [seekRequest, setSeekRequest] = useState<VideoSeekRequest | null>(null);
  const seekSeqRef = useRef(0);
  /**
   * 拖入素材的请求代际号。连续拖两批时先发的慢请求可能后到，把新结果覆盖回旧值，
   * 所以每次拖放先领票，写回前再核票（见 `clip-drop.ts`）。
   */
  const dropSeqRef = useRef(0);
  /**
   * 拖放那一帧捕到的 `projectId` 会过期：`import.local` 要跑 ffprobe 并抽缩略图，在飞期间
   * `ActiveProjectProvider` 可能刚拉完 `library.list`（`""` → `"pj_1"`），或用户顶栏切了
   * 项目。闭包里比旧值会让 `shouldReloadAfterClipDrop` 误判成「不是当前项目」而跳过 reload。
   * 所以判据一律现读 ref，不读闭包。
   */
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  /**
   * 卸载即作废在飞票号：切到别的阶段后 `import.local` 可能还在飞（ffprobe + 抽缩略图很慢），
   * 返回时若票号仍是最新，`applyIfLatestDrop` 会放行 —— 那会在已卸载的页面里 `select(...)`，
   * 把用户当前正在看的全局激活项目劫持走。
   */
  useEffect(() => () => { dropSeqRef.current += 1; }, []);

  const state = useAsyncData(async () => {
    if (!projectId) return null;
    return asRecord(await callRawRpc("clip.candidates", { id: projectId }));
  }, [projectId]);

  const payload: ClipPayload = useMemo(() => toClipPayload(asRecord(state.data)), [state.data]);
  const candidates = payload.candidates;
  const recommendedHudPosition = payload.visualLayout?.recommendedHudPosition ?? "";
  useEffect(() => {
    if (hudPositionTouchedRef.current) return;
    if (recommendedHudPosition !== "top_left" && recommendedHudPosition !== "top_right") return;
    setHud((prev) => (prev.position === recommendedHudPosition ? prev : { ...prev, position: recommendedHudPosition }));
  }, [projectId, recommendedHudPosition]);
  const handleDetectLayout = async (): Promise<void> => {
    if (!projectId || layoutBusy) return;
    const seq = ++detectLayoutSeqRef.current;
    const pid = projectId;
    setLayoutBusy(true);
    try {
      const res = asRecord(await callRawRpc("clip.visual.layout", { project_id: pid, force: true }));
      if (seq !== detectLayoutSeqRef.current || projectIdRef.current !== pid) return;
      const detected = toClipVisualLayout(res.visual_layout);
      if (detected) {
        const pos = detected.recommendedHudPosition;
        if (pos === "top_left" || pos === "top_right") {
          setHud((prev) => ({ ...prev, position: pos }));
          hudPositionTouchedRef.current = false;
        }
        pushMessage(
          detected.summary
            ? t("clip.hud.detectDone", { summary: detected.summary })
            : t("clip.hud.detectDonePlain"),
        );
      } else {
        pushMessage(t("clip.hud.detectDonePlain"));
      }
      state.reload();
    } catch (caught) {
      if (seq !== detectLayoutSeqRef.current || projectIdRef.current !== pid) return;
      setError(resolveUnknownError(caught));
    } finally {
      if (seq === detectLayoutSeqRef.current && projectIdRef.current === pid) setLayoutBusy(false);
    }
  };
  const selected =
    candidates.find((candidate) => candidate.id === selectedId) ??
    (pendingSelectId ? null : candidates[0] ?? null);

  /**
   * 切项目即清场：上一条项目留下的「已保存 / 已导出」提示与报错都属于那个项目，
   * 留在新项目顶上会与下面的空态自相矛盾。
  */
  const rangeBroadcastOwnerRef = useRef<string>(projectId);
  useEffect(() => {
    const reset = buildClipScopeReset();
    pendingSawLoadingRef.current = false;
    hudPositionTouchedRef.current = false;
    rangeBroadcastOwnerRef.current = "";
    setSelectedId(reset.selectedId);
    setPendingSelectId(reset.pendingSelectId);
    setCheckedIds(reset.checkedIds);
    setStartMs(reset.startMs);
    setEndMs(reset.endMs);
    setTitle(reset.title);
    setBrief(reset.brief);
    setExportRows(reset.exportRows);
    setActiveRangeIndex(reset.activeRangeIndex);
    setCollapsedChapterIds(reset.collapsedChapterIds);
    setHud((prev) =>
      prev.position === reset.hudPosition ? prev : { ...prev, position: reset.hudPosition },
    );
    setError("");
    setOutputName("");
    setOutDir("");
    window.dispatchEvent(
      new CustomEvent("wb:clip-range", {
        detail: { projectId, startMs: null, endMs: null },
      }),
    );
  }, [projectId]);

  useEffect(() => {
    if (!pendingSelectId) {
      pendingSawLoadingRef.current = false;
      return;
    }
    if (candidates.some((candidate) => candidate.id === pendingSelectId)) {
      pendingSawLoadingRef.current = false;
      setPendingSelectId("");
      return;
    }
    if (state.loading) {
      pendingSawLoadingRef.current = true;
      return;
    }
    if (pendingSawLoadingRef.current || Boolean(state.error)) {
      pendingSawLoadingRef.current = false;
      setPendingSelectId("");
    }
  }, [pendingSelectId, candidates, state.loading, state.error]);

  useEffect(() => {
    if (state.loading) return;
    const validIds = new Set(candidates.map((candidate) => candidate.id));
    setCheckedIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [candidates, state.loading]);

  useEffect(() => {
    setOutputName("");
  }, [selected?.id]);

  useEffect(() => {
    if (!selected) return;
    rangeBroadcastOwnerRef.current = projectId;
    setSelectedId(selected.id);
    setStartMs(selected.startMs);
    setEndMs(selected.endMs);
    setTitle(selected.title);
    setBrief(selected.subtitle);
  }, [projectId, selected?.id, selected?.startMs, selected?.endMs, selected?.title, selected?.subtitle]);

  useEffect(() => {
    if (!selectedId) return;
    window.dispatchEvent(new CustomEvent("wb:clip-select", { detail: { candidateId: selectedId } }));
  }, [selectedId]);

  useEffect(() => {
    if (!projectId || !selectedId || endMs <= startMs) return;
    if (rangeBroadcastOwnerRef.current !== projectId) return;
    window.dispatchEvent(new CustomEvent("wb:clip-range", { detail: { projectId, startMs, endMs } }));
  }, [projectId, selectedId, startMs, endMs]);

  useEffect(() => {
    const onTimelineRange = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string; startMs?: number; endMs?: number }>).detail;
      if (!detail) return;
      if (!shouldApplyClipRangeEvent(detail.projectId, projectIdRef.current)) return;
      if (!Number.isFinite(detail.startMs) || !Number.isFinite(detail.endMs)) return;
      rangeBroadcastOwnerRef.current = projectIdRef.current;
      setStartMs(Math.max(0, Number(detail.startMs)));
      setEndMs(Math.max(0, Number(detail.endMs)));
    };
    window.addEventListener("wb:timeline-range", onTimelineRange);
    return () => window.removeEventListener("wb:timeline-range", onTimelineRange);
  }, []);

  const durationMs = payload.durationMs;
  const sourcePath = payload.sourcePath;
  const boundaries = payload.boundaries;

  /* ---------------------------------------------------------- 批次 6 新增状态 */
  const [verticalMode, setVerticalMode] = useState<string>("center");
  const [cropX, setCropX] = useState<number>(0.5);
  const [safeAreaOn, setSafeAreaOn] = useState<boolean>(false);
  const [preroll, setPreroll] = useState<boolean>(true);
  const [styleId, setStyleId] = useState<string>(STYLE_DEFAULT);
  const [styleOptions, setStyleOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [skipExported, setSkipExported] = useState<boolean>(false);
  /** 可选自定义导出文件名（留空走后端规范自动命名，仅作用于单条与合并导出）。 */
  const [outputName, setOutputName] = useState<string>("");
  /** 可选自定义输出文件夹（经系统目录框 fs.pick 选取，留空写项目 export/；切候选不清空）。 */
  const [outDir, setOutDir] = useState<string>("");
  const [bgm, setBgm] = useState<string>("");
  const [bgmVolume, setBgmVolume] = useState<number>(25);
  const [bgmDuck, setBgmDuck] = useState<boolean>(true);
  const [fadeMs, setFadeMs] = useState<number>(200);
  const [currentMs, setCurrentMs] = useState<number>(0);
  const [deleteOpen, setDeleteOpen] = useState<boolean>(false);
  /* Batch C · C3：右侧可收起 Inspector（编辑 / 导出·NLE / 成片套件）。 */
  /* 窄窗（< 1220）默认收起检查器：它在窄窗是覆盖浮层，默认开着会挡住主区。 */
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(
    () => (typeof window === "undefined" ? true : window.innerWidth >= 1220),
  );
  /* 三个 Tab 按职责归位：剪辑（内容）/ 导出与交付（输出）/ 封面与文案（发布物料）。 */
  const [inspectorTab, setInspectorTab] = useState<"edit" | "export" | "publish">("edit");
  const inspectorBodyRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (inspectorBodyRef.current) inspectorBodyRef.current.scrollTop = 0;
  }, [inspectorTab]);
  /**
   * 窗口缩到 ≤1160px 时自动收起检查器：这一档 CSS 已经把它变成右侧覆盖浮层，
   * 开着会压住时间轴标尺、右上控件组与候选卡片右边框（DESIGN.md §3「窄窗自动收起」）。
   * 只在跨过断点的那一刻收一次；用户随后手动点顶栏按钮展开，不会被立刻按回去。
   */
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 1160px)");
    const collapse = (event: MediaQueryListEvent): void => {
      if (event.matches) setInspectorOpen(false);
    };
    if (query.matches) setInspectorOpen(false);
    query.addEventListener("change", collapse);
    return () => query.removeEventListener("change", collapse);
  }, []);
  const [deleting, setDeleting] = useState<boolean>(false);
  /** 结果 Toast（合并 / 删除的落点回报）；ClipPage 自己带一个 Provider，不依赖外层。 */
  const [toast, setToast] = useState<{ open: boolean; title: string; description: string; tone: "info" | "success" | "danger" }>({
    open: false,
    title: "",
    description: "",
    tone: "info",
  });
  /** 期望大章粒度的默认值：读 app.settings.get 的 clip.chapter_granularity，读不到回落 natural。 */
  const [defaultGranularity, setDefaultGranularity] = useState<ChapterGranularity>("natural");
  const [mediaReady, setMediaReady] = useState<boolean>(false);
  const [exportsTick, setExportsTick] = useState<number>(0);
  const [exportRows, setExportRows] = useState<ClipExportRow[]>([]);
  const [exportsLoading, setExportsLoading] = useState<boolean>(false);
  const [watchedJobs, setWatchedJobs] = useState<Array<{ id: string; type: string }>>([]);
  const [focusState, setFocusState] = useState<ClipFocusState>(EMPTY_FOCUS);
  /** 多段编辑：当前激活子段下标与试看模式（去水版 / 原章）。 */
  const [activeRangeIndex, setActiveRangeIndex] = useState<number>(0);
  const [playbackMode, setPlaybackMode] = useState<"compacted" | "original">("compacted");
  /** 候选切片章节树折叠状态（提升到此层，供「候选切片」标题栏一键折叠 / 展开按钮联动）。 */
  const [collapsedChapterIds, setCollapsedChapterIds] = useState<string[]>([]);
  /** 流水线 `clip.review` 待人工挑片确认项。 */
  const [pendingReviews, setPendingReviews] = useState<PendingClipReviewItem[]>([]);
  const [reviewBusy, setReviewBusy] = useState<boolean>(false);
  /** 挑片核对模式：仅看已勾候选（离开挑片或切项目自动复位）。 */
  const [onlyChecked, setOnlyChecked] = useState<boolean>(false);
  /** 多集连挑引导：确认/取消当前条后若还有其他项目待挑，弹出非侵入式跳转条。 */
  const [nextReviewPrompt, setNextReviewPrompt] = useState<PendingClipReviewItem | null>(null);

  const reloadPendingReviews = useCallback(async (): Promise<void> => {
    try {
      const res = await callRpc("task_mode.pending_reviews");
      if (Array.isArray(res?.items)) setPendingReviews(res.items);
    } catch {
      // 异常静默保留旧值，避免老后端或未连桥时报错。
    }
  }, []);

  useEffect(() => {
    void reloadPendingReviews();
  }, [projectId, reloadPendingReviews]);

  const activeReview = useMemo(
    () => pendingReviews.find((item) => item.project_id === projectId) ?? null,
    [pendingReviews, projectId],
  );
  const reviewQueueIndex = useMemo(
    () => (activeReview ? pendingReviews.findIndex((item) => item.review_id === activeReview.review_id) : -1),
    [pendingReviews, activeReview],
  );
  const otherPendingReviews = useMemo(
    () => pendingReviews.filter((item) => item.project_id !== projectId),
    [pendingReviews, projectId],
  );

  useEffect(() => {
    if (!activeReview) setOnlyChecked(false);
  }, [activeReview, projectId]);

  useEffect(() => {
    setNextReviewPrompt(null);
  }, [projectId]);

  useEffect(() => {
    if (!nextReviewPrompt) return;
    const stillExists = pendingReviews.some((item) => item.review_id === nextReviewPrompt.review_id);
    if (!stillExists) setNextReviewPrompt(null);
  }, [pendingReviews, nextReviewPrompt]);

  const reloadCandidates = useCallback((): void => { state.reload(); }, [state.reload]);
  const reloadExports = useCallback((): void => { setExportsTick((value) => value + 1); }, []);
  const watchJob = useCallback((id: string, type: string): void => {
    if (!id) return;
    setWatchedJobs((prev) => (prev.some((job) => job.id === id) ? prev : [...prev, { id, type }]));
  }, []);

  const reloadFocus = useCallback(async (): Promise<void> => {
    if (!projectIdRef.current) return;
    try {
      const raw = asRecord(await callRawRpc("clip.focus", { project_id: projectIdRef.current }));
      setFocusState(toClipFocusState(raw));
    } catch {
      // 轨迹读不到就保持上一份：一次读取失败不该把界面上的轨迹清空。
    }
  }, []);

  const analyzing = watchedJobs.some((job) => job.type === "clip.analyze");
  const focusAnalyzing = watchedJobs.some((job) => job.type === "clip.focus");
  const locked = isCandidateLocked(selected);
  /**
   * 「保存时间」只在真有改动时亮实心蓝。检查器编辑区默认是次级按钮，
   * 免得它和顶栏的「AI 分析」在同一屏各占一颗实心蓝主按钮。
   */
  const timesDirty = Boolean(selected) && (title !== selected?.title || startMs !== selected?.startMs || endMs !== selected?.endMs);
  const briefDirty = Boolean(selected) && brief !== selected?.subtitle;
  const selectedChildCount = useMemo(
    () => (selected ? candidates.filter((item) => item.id !== selected.id && item.parentId === selected.id).length : 0),
    [selected, candidates],
  );
  const selectedHasChildren = useMemo(
    () => (selected ? hasChildCandidates(selected.id, candidates) : false),
    [selected, candidates],
  );

  const showToast = useCallback((title: string, description = "", tone: "info" | "success" | "danger" = "info"): void => {
    setToast({ open: true, title, description, tone });
  }, []);
  /**
   * 操作反馈统一走页面已挂载的 Toast：不再在工作区顶部插 38px 整行 `.wb-page__notice`
   * 横幅下推三栏。文案里不带 job_xxx / 候选 id 这类内部标识。
   */
  const pushMessage = useCallback((text: string, tone: "info" | "success" = "success"): void => {
    if (!text) return;
    showToast(text, "", tone);
  }, [showToast]);

  const styleIdsRef = useRef<Set<string> | null>(null);
  const styleIdRef = useRef<string>(styleId);
  styleIdRef.current = styleId;

  const refreshStyles = useCallback(async (): Promise<void> => {
    try {
      const raw = await callRawRpc("style.list", {});
      const record = asRecord(raw);
      const rows = Array.isArray(raw)
        ? asRows(raw)
        : asRows(record.items).length > 0 ? asRows(record.items) : asRows(record.styles);
      const options = [
        { value: STYLE_DEFAULT, label: t("clip.style.default") },
        ...rows
          .map((row) => ({
            value: pickString(row, ["id"]),
            label: localizeBuiltinStyleById(pickString(row, ["id"]), pickString(row, ["name"]) || pickString(row, ["id"])),
          }))
          .filter((item) => Boolean(item.value)),
      ];
      const ids = new Set(options.map((item) => item.value).filter((value) => value !== STYLE_DEFAULT));
      styleIdsRef.current = ids;
      setStyleOptions(options);
      const current = styleIdRef.current;
      if (current !== STYLE_DEFAULT && !ids.has(current)) {
        styleIdRef.current = STYLE_DEFAULT;
        setStyleId(STYLE_DEFAULT);
        pushMessage(t("clip.style.deletedFallback"), "info");
      }
    } catch {
      /* Keep the last known options when style.list is temporarily unavailable. */
    }
  }, [pushMessage]);

  /** 从一份 settings 载荷里取 clip.chapter_granularity；取不到就保持现值。 */
  const applyGranularity = useCallback((settings: Obj): void => {
    const value = pickString(asRecord(settings.clip), ["chapter_granularity"]);
    if (value === "compact" || value === "long" || value === "natural") setDefaultGranularity(value);
  }, []);

  /** 重新读一遍设置：挂载时跑一次，config.changed 事件也走它（设置页改完切回来即刻生效）。 */
  const syncGranularity = useCallback(async (): Promise<void> => {
    try {
      applyGranularity(asRecord(await callRawRpc("app.settings.get")));
    } catch {
      // 读不到设置就保持现值：分析弹层自己有默认值，不会把用户卡住。
    }
  }, [applyGranularity]);

  useEffect(() => {
    void syncGranularity();
  }, [syncGranularity]);

  /** 勾选清单不许残留已不存在的候选 id（级联删除会连带删掉小节 / 高光）。 */
  useEffect(() => {
    const alive = new Set(candidates.map((candidate) => candidate.id));
    setCheckedIds((prev) => {
      const next = prev.filter((id) => alive.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [candidates]);

  /* ------------------------------------------------ 长录播 B+C 派生数据（Batch 5） */

  const chapterTree = useMemo(() => buildChapterTree(candidates), [candidates]);
  const visibleCandidates = useMemo(() => {
    if (!activeReview || !onlyChecked) return candidates;
    const checkedSet = new Set(checkedIds);
    return candidates.filter((item) => checkedSet.has(item.id));
  }, [activeReview, onlyChecked, candidates, checkedIds]);
  const visibleChapterTree = useMemo(() => buildChapterTree(visibleCandidates), [visibleCandidates]);
  const selectedBreakdown = useMemo(() => {
    const checkedSet = new Set(checkedIds);
    let segmentCount = 0;
    let highlightCount = 0;
    for (const item of candidates) {
      if (!checkedSet.has(item.id)) continue;
      if (item.kind === "segment") segmentCount += 1;
      else highlightCount += 1;
    }
    return { segmentCount, highlightCount };
  }, [candidates, checkedIds]);
  /** 主题聚合可点名的章节（后端只认 segment）。 */
  const chapterOptions = useMemo(
    () => candidates.filter((item) => item.kind === "segment"),
    [candidates],
  );
  const ranges = useMemo<ClipRange[]>(() => (selected ? selected.ranges : []), [selected]);
  /** 水段必须对当前 ranges 对账：手动改过 ranges 之后后端那份 dropped_ranges 会变旧。 */
  const droppedRanges = useMemo(
    () => reconcileDropped(ranges, selected?.notes.droppedRanges ?? [], durationMs),
    [ranges, selected, durationMs],
  );
  /** 多段候选（单选或批量勾选里任一条）强制走精确重编码。 */
  const multiRangeLocked = useMemo(
    () =>
      (selected ? requiresPreciseExport(selected) : false)
      || candidates.some((item) => checkedIds.includes(item.id) && requiresPreciseExport(item)),
    [selected, candidates, checkedIds],
  );
  /** HUD / 响度 / MP4 章节三样都做不了 `-c copy`：后端会静默升级，前端必须跟着锁。 */
  const hudLocked = hudLocksPrecise(hud);
  const preciseLocked = multiRangeLocked || hudLocked;
  /** 章节卡只能挂在章节上：选择里有非章节条目时把开关禁用并说明原因。 */
  const hudBlocked = useMemo(
    () => hudBlockedBySelection(
      selected ? selected.kind : null,
      candidates.filter((item) => checkedIds.includes(item.id)).map((item) => item.kind),
    ),
    [selected, candidates, checkedIds],
  );
  /** 「整片带章导出」的前提：项目里真有章节（segment）。 */
  const hasSegments = useMemo(() => candidates.some((item) => item.kind === "segment"), [candidates]);

  useEffect(() => {
    setActiveRangeIndex(0);
  }, [selected?.id]);

  /**
   * keymap 默认只绑了 Ctrl+Z / Ctrl+Shift+Z；多段编辑之后用户会按 Ctrl+Y 重做，
   * 这里补一条监听，落到同一个 redoHistory()。
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // 输入框里的 Ctrl+Y 是「粘贴/重做」之外的用户动作，不能被全局重做劫持。
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "y") return;
      event.preventDefault();
      void redoHistory();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  const safeAreaProp = aspect === "9x16" && safeAreaOn ? safeAreaRatios(payload.safeArea) : null;

  /**
   * 任务终态统一处理。failed / canceled 的 error_message 必须摆到界面上——
   * 之前只 reload，用户看到的是「列表没变」，失败原因被静默吞掉。
   */
  const onJobSettled = useCallback((jobId: string, jobType: string, status: string, errorInfo: { message: string; code?: string; msgCode?: string }): void => {
    const localized = localizeJobError({ code: errorInfo.code, message: errorInfo.message, msgCode: errorInfo.msgCode });
    if (status === "failed") setError(t("clip.job.failed", { message: localized || errorInfo.message || "—" }));
    else if (status === "canceled") setError(t("clip.job.canceled", { id: jobId }));
    reloadCandidates();
    reloadExports();
    if (jobType === "clip.focus") void reloadFocus();
  }, [reloadCandidates, reloadExports, reloadFocus]);

  /**
   * app.info 只调一次。media_root 在载荷里是嵌在 storage 下的，主进程只要 app.info
   * 返回就已经放行媒体根目录，所以这里「调用成功」即可拼 wb-media 地址画封面——
   * 与 LibraryPage / SubtitleExportSection 同一口径，不去猜顶层键名。
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await callRawRpc("app.info", {});
        if (!cancelled) setMediaReady(true);
      } catch {
        if (!cancelled) setMediaReady(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    void refreshStyles();
    const onRefreshStyles = (): void => {
      void refreshStyles();
    };
    window.addEventListener("focus", onRefreshStyles);
    window.addEventListener("wb:style:changed", onRefreshStyles);
    return () => {
      window.removeEventListener("focus", onRefreshStyles);
      window.removeEventListener("wb:style:changed", onRefreshStyles);
    };
  }, [projectId, refreshStyles]);

  /**
   * 挂载 / 切项目都要把已落盘的 focus.json 读回来：之前只有事件与保存后才会重拉，
   * 已有轨迹在首次进入时一片空白。变量名故意不叫 projectId，避免撞上「空态早退」判据。
   */
  useEffect(() => {
    const hasProject = Boolean(projectId);
    if (!hasProject) { setFocusState(EMPTY_FOCUS); return; }
    void reloadFocus();
  }, [projectId, reloadFocus]);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    setExportsLoading(true);
    void callRawRpc("clip.exports", { project_id: projectId })
      .then((raw) => { if (!cancelled) setExportRows(toClipExportRows(asRecord(raw).exports)); })
      .catch(() => { if (!cancelled) setExportRows([]); })
      .finally(() => { if (!cancelled) setExportsLoading(false); });
    return () => { cancelled = true; };
  }, [projectId, exportsTick]);

  /* 挂载 / 切项目：接管这个项目里还在飞的切片任务。 */
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    void (async () => {
      try {
        const raw = await callRawRpc("job.list", {});
        const rows = Array.isArray(raw) ? asRows(raw) : asRows(asRecord(raw).jobs);
        const active = rows
          .map((row) => ({
            id: pickString(row, ["id"]),
            type: pickString(row, ["type"]),
            status: pickString(row, ["status"]),
            project: pickString(row, ["project_id"]),
          }))
          .filter((row) => (
            Boolean(row.id)
            && WATCHED_JOB_TYPES.indexOf(row.type) >= 0
            && (row.status === "queued" || row.status === "running")
            && (!row.project || row.project === projectId)
          ));
        if (!cancelled) setWatchedJobs(active.map((row) => ({ id: row.id, type: row.type })));
      } catch {
        // 列表拉不到就靠 job.finished 事件兜底，不弹错。
      }
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  /* 轮询兜底：job.finished 丢包时也能收口。 */
  useEffect(() => {
    if (watchedJobs.length === 0) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void (async () => {
        for (const job of watchedJobs) {
          if (cancelled) return;
          try {
            const raw = asRecord(await callRawRpc("job.get", { id: job.id }));
            const status = pickString(raw, ["status"]);
            if (status !== "succeeded" && status !== "failed" && status !== "canceled") continue;
            setWatchedJobs((prev) => prev.filter((item) => item.id !== job.id));
            onJobSettled(job.id, job.type, status, { message: pickString(raw, ["error_message"]), code: pickString(raw, ["error_code"]), msgCode: pickString(raw, ["msg_code"]) });
          } catch {
            // 单次轮询失败不弹错：下一拍再试，job.finished 事件也会兜底。
          }
        }
      })();
    }, 1500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [watchedJobs, onJobSettled]);

  /* 事件驱动同步：clip.updated / job.finished 都直接刷新，不等用户手动点。 */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge || typeof bridge.onEvent !== "function") return;
    const off = bridge.onEvent((event) => {
      if (event.name === "app.settings") {
        applyGranularity(asRecord(asRecord(event.payload).settings));
        return;
      }
      if (event.name === "config.changed") {
        void syncGranularity();
        return;
      }
      if (event.name === "task_mode.pending_reviews") {
        const data = asRecord(event.payload);
        if (Array.isArray(data.items)) {
          setPendingReviews(data.items as unknown as PendingClipReviewItem[]);
        } else {
          void reloadPendingReviews();
        }
        return;
      }
      if (event.name === "task_mode.waiting_review") {
        const data = asRecord(event.payload);
        const pending = data.pending as PendingClipReviewItem | undefined;
        if (pending && typeof pending.review_id === "string" && pending.review_id) {
          setPendingReviews((prev) => {
            const filtered = prev.filter((item) => item.review_id !== pending.review_id);
            return [pending, ...filtered];
          });
          if (pending.project_id === projectIdRef.current) {
            reloadCandidates();
          }
        } else {
          void reloadPendingReviews();
        }
        return;
      }
      if (event.name === "clip.updated") {
        const updated = asRecord(event.payload);
        const updatedProject = pickString(updated, ["project_id"]);
        if (updatedProject && updatedProject !== projectIdRef.current) return;
        reloadCandidates();
        reloadExports();
        void reloadFocus();
        return;
      }
      if (event.name !== "job.finished") return;
      const finished = asRecord(event.payload);
      const jobRow = asRecord(finished.job);
      const jobType = pickString(jobRow, ["type"]);
      const jobProject = pickString(jobRow, ["project_id"]);
      const jobId = pickString(finished, ["id"]) || pickString(jobRow, ["id"]);
      if (jobProject && jobProject !== projectIdRef.current) return;
      if (WATCHED_JOB_TYPES.indexOf(jobType) < 0) return;
      setWatchedJobs((prev) => prev.filter((item) => item.id !== jobId));
      onJobSettled(jobId, jobType, pickString(finished, ["status"]), { message: pickString(finished, ["error_message"]), code: pickString(finished, ["error_code"]), msgCode: pickString(finished, ["msg_code"]) });
    });
    return () => { off(); };
  }, [reloadCandidates, reloadExports, reloadFocus, onJobSettled, applyGranularity, syncGranularity, reloadPendingReviews]);

  const selectCandidate = (candidate: Candidate): void => {
    pendingSawLoadingRef.current = false;
    setPendingSelectId("");
    setSelectedId(candidate.id);
    seekSeqRef.current += 1;
    setSeekRequest({
      ms: preroll ? Math.max(0, candidate.startMs - 3000) : candidate.startMs,
      seq: seekSeqRef.current,
    });
  };

  const toggleChecked = (candidateId: string): void => {
    setCheckedIds((prev) => (
      prev.includes(candidateId) ? prev.filter((id) => id !== candidateId) : [...prev, candidateId]
    ));
  };

  const selectAllCandidates = (): void => setCheckedIds(candidates.map((candidate) => candidate.id));

  const clearChecked = (): void => setCheckedIds([]);

  const confirmPendingReview = (): void => {
    if (!activeReview || checkedIds.length === 0 || reviewBusy) return;
    const reviewId = activeReview.review_id;
    const pickedIds = checkedIds.slice();
    const remainingOther = pendingReviews.filter(
      (item) => item.review_id !== reviewId && item.project_id !== projectId,
    );
    setReviewBusy(true);
    setError("");
    void callRpc("task_mode.confirm_review", {
      review_id: reviewId,
      candidate_ids: pickedIds,
    })
      .then(() => {
        setPendingReviews((prev) => prev.filter((item) => item.review_id !== reviewId));
        setOnlyChecked(false);
        setNextReviewPrompt(remainingOther[0] ?? null);
        pushMessage(t("clip.review.confirmed", { count: pickedIds.length }));
      })
      .catch((caught: unknown) => {
        setError(resolveUnknownError(caught));
      })
      .finally(() => {
        setReviewBusy(false);
      });
  };

  const cancelPendingReview = (): void => {
    if (!activeReview || reviewBusy) return;
    const reviewId = activeReview.review_id;
    setReviewBusy(true);
    setError("");
    void callRpc("task_mode.cancel_review", { review_id: reviewId })
      .then((res) => {
        const nextItems = Array.isArray(res?.items)
          ? res.items
          : pendingReviews.filter((item) => item.review_id !== reviewId);
        setPendingReviews(nextItems);
        setOnlyChecked(false);
        const remainingOther = nextItems.filter((item) => item.project_id !== projectId);
        setNextReviewPrompt(remainingOther[0] ?? null);
        pushMessage(t("clip.review.canceled"), "info");
      })
      .catch((caught: unknown) => {
        setError(resolveUnknownError(caught));
      })
      .finally(() => {
        setReviewBusy(false);
      });
  };

  /** 未勾选任何候选时回落当前单选；勾选后按勾选顺序作为多选清单。 */
  const deliverCandidateIds = checkedIds.length > 0 ? checkedIds : selected ? [selected.id] : [];

  const run = async (task: () => Promise<string>): Promise<void> => {
    setError("");
    try {
      pushMessage(await task());
      state.reload();
    } catch (caught) {
      setError(resolveUnknownError(caught));
    }
  };

  /* ---------------------------------------- 长录播 B+C 动作（Batch 5） */

  const startAnalyze = (request: Omit<AnalyzeRequest, "projectId">): void => {
    void run(async () => {
      const jobId = await submitAnalyze({ ...request, projectId });
      watchJob(jobId, "clip.analyze");
      return t("clip.analyze.started");
    });
  };

  const startCompact = (candidateId: string, level: CompactLevel): void => {
    void run(async () => {
      const jobId = await submitCompact(candidateId, level);
      watchJob(jobId, "clip.compact");
      return t("clip.compact.started");
    });
  };

  const startHighlights = (candidateId: string): void => {
    void run(async () => {
      const jobId = await submitHighlights(candidateId, 5);
      watchJob(jobId, "clip.highlights");
      return t("clip.highlights.started");
    });
  };

  const startRefine = (candidateId: string): void => {
    void run(async () => {
      const jobId = await submitRefine(candidateId);
      watchJob(jobId, "clip.refine");
      return t("clip.refine.started");
    });
  };

  const startTopicCompile = (topic: string, maxDurationSec: number, chapterIds: string[] | null): void => {
    void run(async () => {
      const jobId = await submitTopicCompile(projectId, topic, maxDurationSec, chapterIds);
      watchJob(jobId, "clip.topic.compile");
      return t("clip.topic.started");
    });
  };

  const restoreChapter = (candidateId: string): void => {
    void run(async () => {
      await restoreCompact(candidateId);
      return t("clip.compact.restore.done");
    });
  };

  const snapshotOf = (
    list: readonly Candidate[],
    selectedCandidateId: string | null,
  ): ClipSliceSnapshot => ({
    projectId,
    candidates: list.map((item): ClipCandidateState => ({
      id: item.id,
      startMs: item.startMs,
      endMs: item.endMs,
      title: item.title,
      kind: item.kind,
      status: item.status,
      ranges: cloneRanges(item.ranges),
    })),
    selectedCandidateId,
  });

  /**
   * 多段子段写回：真的落 clip.update（不是只改界面），并进 clip-command 撤销栈。
   * undo / redo 各自重新发一次 clip.update，保证「撤销」后库里也是当时那一份。
   */
  const commitCandidateRanges = (next: ClipRange[]): void => {
    // 锁定态候选一律不许改子段：后端 clip.update 会照写，界面不能当后门。
    if (!selected || locked) return;
    const before = cloneRanges(selected.ranges);
    if (rangesEqual(before, next)) return;
    const candidateId = selected.id;
    const beforeSnapshot = snapshotOf(candidates, selected.id);
    const afterSnapshot = snapshotOf(
      candidates.map((item) => (item.id === candidateId ? { ...item, ranges: cloneRanges(next) } : item)),
      selected.id,
    );
    void run(async () => {
      await commitRanges(candidateId, next);
      recordClipSliceCommand({
        before: beforeSnapshot,
        after: afterSnapshot,
        label: t("clip.subranges.done"),
        apply: () => { state.reload(); },
        undo: async () => {
          await commitRanges(candidateId, before);
          state.reload();
        },
        redo: async () => {
          await commitRanges(candidateId, next);
          state.reload();
        },
      });
      setActiveRangeIndex((value) => Math.max(0, Math.min(Math.max(0, next.length - 1), value)));
      return t("clip.subranges.done");
    });
  };

  const selectRange = (index: number, startMs: number): void => {
    if (index >= 0) setActiveRangeIndex(index);
    seekSeqRef.current += 1;
    setSeekRequest({ ms: Math.max(0, startMs), seq: seekSeqRef.current });
  };

  const removeRange = (index: number): void => {
    const next = removeRangeAt(ranges, index);
    if (!next) {
      setError(t("clip.subranges.deleteHint"));
      return;
    }
    commitCandidateRanges(next);
  };

  const restoreDropped = (droppedIndex: number): void => {
    const next = restoreDroppedAt(ranges, droppedRanges, droppedIndex, durationMs);
    if (!next) return;
    commitCandidateRanges(next);
  };

  const create = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.create", { project_id: projectId, kind: "highlight", start_ms: startMs, end_ms: endMs, title }));
      const newId = pickString(asRecord(raw.candidate), ["id"]) || pickString(raw, ["id"]);
      if (newId) {
        setSelectedId(newId);
        if (activeReview) {
          setCheckedIds((prev) => (prev.includes(newId) ? prev : [...prev, newId]));
        }
      }
      return t("clip.create.done");
    });
  };

  const saveTimes = (): void => {
    if (!selected) return;
    void run(async () => {
      await callRawRpc("clip.update", { id: selected.id, start_ms: startMs, end_ms: endMs, title, subtitle: brief });
      return t("clip.update.done");
    });
  };

  /**
   * 简介失焦即存：只在真改过时才发 RPC。空串是「明确清空」而不是「不改」——
   * 后端 clip.update 的 subtitle 用 None / "" 区分这两种语义。
   */
  const saveBrief = (): void => {
    if (!selected || !briefDirty) return;
    void run(async () => {
      await callRawRpc("clip.update", { id: selected.id, subtitle: brief });
      return t("clip.update.done");
    });
  };

  /** 多段候选只走精确重编码：即便状态还没被 effect 同步过来，这里也再兜一次。 */
  const exportMode = preciseLocked ? "precise" : mode;

  /** 切片台当前导出参数的 18 项快照（给共享预设条用）。 */
  const currentExportConfig = useMemo<ClipExportPresetConfig>(() => ({
    aspect: aspect === "9x16" ? "9x16" : "16x9",
    vertical_mode: (verticalMode || "center") as ClipExportPresetConfig["vertical_mode"],
    crop_x: Math.round(Math.max(0, Math.min(1, cropX)) * 100),
    mode: mode as ClipExportPresetConfig["mode"],
    subtitle_mode: subtitleMode as ClipExportPresetConfig["subtitle_mode"],
    style_id: styleId === STYLE_DEFAULT ? "" : styleId,
    strip_punctuation: stripPunctuation,
    hud_enabled: hud.enabled,
    hud_mode: hud.mode,
    hud_style: hud.style,
    hud_position: hud.position,
    hud_duration_sec: clampHudDurationSec(hud.durationSec),
    loudnorm: hud.loudnorm,
    write_chapters: hud.writeChapters,
    bgm,
    bgm_volume: bgmVolume,
    bgm_duck: bgmDuck,
    fade_ms: fadeMs,
  }), [aspect, verticalMode, cropX, mode, subtitleMode, styleId, stripPunctuation, hud, bgm, bgmVolume, bgmDuck, fadeMs]);

  /** 选预设：把 18 项同步填进切片台状态（crop_x 百分比 → 0..1，style_id 空 → STYLE_DEFAULT）。 */
  const applyExportPreset = useCallback((config: ClipExportPresetConfig): void => {
    setAspect(config.aspect);
    setVerticalMode(config.vertical_mode || "center");
    setCropX(Math.max(0, Math.min(1, config.crop_x / 100)));
    setMode(config.mode);
    setSubtitleMode(config.subtitle_mode);
    const requestedStyleId = config.style_id || STYLE_DEFAULT;
    if (
      requestedStyleId !== STYLE_DEFAULT &&
      styleIdsRef.current &&
      !styleIdsRef.current.has(requestedStyleId)
    ) {
      setStyleId(STYLE_DEFAULT);
      pushMessage(t("clip.style.deletedFallback"), "info");
    } else {
      setStyleId(requestedStyleId);
    }
    setStripPunctuation(config.strip_punctuation);
    setHud({
      enabled: config.hud_enabled,
      mode: config.hud_mode,
      style: config.hud_style,
      position: config.hud_position,
      durationSec: clampHudDurationSec(config.hud_duration_sec),
      loudnorm: config.loudnorm,
      writeChapters: config.write_chapters,
    });
    setBgm(config.bgm);
    setBgmVolume(config.bgm_volume);
    setBgmDuck(config.bgm_duck);
    setFadeMs(config.fade_ms);
  }, [pushMessage]);

  /**
   * 三个导出入口共用的 Phase 2 参数面。后端三项任一为真都会把模式静默升级到 precise，
   * 所以这里的 mode 一律走已经锁过的 `exportMode`。
   */
  const hudExportParams = {
    hud_enabled: hud.enabled,
    hud_mode: hud.mode,
    hud_style: hud.style,
    hud_position: hud.position,
    hud_duration_sec: clampHudDurationSec(hud.durationSec),
    loudnorm: hud.loudnorm,
    write_chapters: hud.writeChapters,
  };

  /**
   * 顶栏「导出当前」旁的只读规格摘要：跟着画幅 / 生效模式 / 字幕模式实时联动，
   * 让用户点下去之前就知道会按什么规格导出。
   */
  const specSummary = clipSpecSummaryKeys(aspect, exportMode, subtitleMode).map((key) => t(key)).join(" · ");
  /** 全站共享的刷新旋转：点一下至少转满一圈，reload 没回来就继续转。 */
  const refreshSpin = useRefreshSpin();

  const pickOutDir = (): void => {
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("fs.pick", { kind: "dir" }));
        const picked = pickString(raw, ["path"]);
        if (picked) setOutDir(picked);
      } catch (caught: unknown) {
        setError(resolveUnknownError(caught));
      }
    })();
  };

  const exportClip = (): void => {
    if (!selected) return;
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.export", {
        project_id: projectId,
        candidate_id: selected.id,
        mode: exportMode,
        subtitle_mode: subtitleMode,
        aspect,
        vertical_mode: verticalMode,
        crop_x: cropX,
        style_id: styleId === STYLE_DEFAULT ? "" : styleId,
        strip_punctuation: subtitleMode !== "none" && stripPunctuation,
        bgm,
        bgm_volume: bgmVolume / 100,
        bgm_duck: bgmDuck,
        fade_ms: fadeMs,
        ...(outputName.trim() ? { output_name: outputName.trim() } : {}),
        ...(outDir.trim() ? { out_dir: outDir.trim() } : {}),
        ...hudExportParams,
      }));
      const job = asRecord(asRecord(raw).job);
      const jobId = pickString(job, ["id"]);
      watchJob(jobId, "clip.export");
      reloadExports();
      return t("clip.export.started");
    });
  };

  /** 批量导出：勾选清单就是提交清单；skip_exported 让后端自己跳同规格的旧成片。 */
  const batchExport = (): void => {
    if (checkedIds.length === 0) {
      setError(t("clip.batch.empty"));
      return;
    }
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.export.batch", {
        project_id: projectId,
        candidate_ids: checkedIds,
        mode: exportMode,
        subtitle_mode: subtitleMode,
        aspect,
        vertical_mode: verticalMode,
        crop_x: cropX,
        style_id: styleId === STYLE_DEFAULT ? "" : styleId,
        strip_punctuation: subtitleMode !== "none" && stripPunctuation,
        skip_exported: skipExported,
        bgm,
        bgm_volume: bgmVolume / 100,
        bgm_duck: bgmDuck,
        fade_ms: fadeMs,
        ...(outDir.trim() ? { out_dir: outDir.trim() } : {}),
        ...hudExportParams,
      }));
      const jobs = asRows(raw.jobs);
      for (const job of jobs) {
        watchJob(pickString(job, ["job_id"]), "clip.export");
      }
      const submitted = pickNumber(raw, ["submitted"]) ?? jobs.length;
      const skipped = asRows(raw.skipped).length;
      reloadExports();
      const base = t("clip.batch.submitted", { count: submitted });
      return skipped > 0 ? base + " " + t("clip.batch.skipped", { count: skipped }) : base;
    });
  };

  /**
   * 合并为一条带章节导出（Q8）：勾选清单就是拼接顺序；没勾选就传 null，
   * 后端按全片所有 segment 章节按时间排序合并。与批量导出的区别是「N 条 → 1 个文件」。
   * 后端提交的任务类型仍是 `clip.export`，所以照样进导出队列与终态回调。
   */
  const mergedExport = (): void => {
    if (!hasSegments) return;
    const ids = checkedIds.length > 0 ? checkedIds : null;
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.export.merged", {
        project_id: projectId,
        candidate_ids: ids,
        mode: exportMode,
        subtitle_mode: subtitleMode,
        aspect,
        vertical_mode: verticalMode,
        crop_x: cropX,
        style_id: styleId === STYLE_DEFAULT ? "" : styleId,
        strip_punctuation: subtitleMode !== "none" && stripPunctuation,
        bgm,
        bgm_volume: bgmVolume / 100,
        bgm_duck: bgmDuck,
        fade_ms: fadeMs,
        ...(outputName.trim() ? { output_name: outputName.trim() } : {}),
        ...(outDir.trim() ? { out_dir: outDir.trim() } : {}),
        ...hudExportParams,
      }));
      const jobId = pickString(asRecord(raw.job), ["id"]);
      /** 后端回显这次实际合了哪些候选：没勾选时走「全片所有 segment」，前端自己算不出来。 */
      const mergedCount = countMergedChapters(raw.merged_from);
      watchJob(jobId, "clip.export");
      reloadExports();
      return t("clip.merged.started", { count: mergedCount });
    });
  };

  /** 锁定 / 解锁：锁住之后时间与帧微调都停掉，避免误拖。 */
  const toggleLock = (): void => {
    if (!selected) return;
    const wasLocked = isCandidateLocked(selected);
    void run(async () => {
      await callRawRpc("clip.update", { id: selected.id, status: wasLocked ? "draft" : "locked" });
      return wasLocked ? t("clip.unlock.done") : t("clip.lock.done");
    });
  };

  const confirmDelete = (): void => {
    if (!selected) return;
    const id = selected.id;
    setDeleting(true);
    void run(async () => {
      try {
        const raw = asRecord(await submitDeleteCandidate(id, false));
        const deletedCount = pickNumber(raw, ["deleted_count"]) ?? 1;
        const skippedCount = pickNumber(raw, ["skipped_count"]) ?? 0;
        setDeleteOpen(false);
        setCheckedIds((prev) => prev.filter((item) => item !== id));
        setSelectedId((prev) => (prev === id ? "" : prev));
        const base = t("clip.delete.doneCount", { count: deletedCount });
        const detail = skippedCount > 0 ? t("clip.delete.skipped", { count: skippedCount }) : "";
        return detail ? base + " " + detail : base;
      } finally {
        setDeleting(false);
      }
    });
  };

  /** 有子节点时的二选一删除：cascade=false 子节点上浮，cascade=true 级联删未锁定后代。 */
  const deleteWithCascade = (cascade: boolean): void => {
    if (!selected) return;
    const id = selected.id;
    setDeleting(true);
    void run(async () => {
      try {
        const raw = asRecord(await submitDeleteCandidate(id, cascade));
        const deletedCount = pickNumber(raw, ["deleted_count"]) ?? 1;
        const skippedCount = pickNumber(raw, ["skipped_count"]) ?? 0;
        setDeleteOpen(false);
        setCheckedIds((prev) => prev.filter((item) => item !== id));
        setSelectedId("");
        const base = t("clip.delete.doneCount", { count: deletedCount });
        const detail = skippedCount > 0 ? t("clip.delete.skipped", { count: skippedCount }) : "";
        return detail ? base + " " + detail : base;
      } finally {
        setDeleting(false);
      }
    });
  };

  /** 手工合大章：合并成功后刷新候选、选中新大章、清空勾选并弹结果 Toast。 */
  const mergeChapters = (sectionIds: string[], mergeTitle: string): void => {
    if (sectionIds.length < 2) return;
    void run(async () => {
      try {
        const raw = asRecord(await submitChapterMerge(projectId, sectionIds, mergeTitle));
        const newId = pickString(asRecord(raw.chapter), ["id"]) || pickString(asRecord(raw.candidate), ["id"]);
        const merged = pickNumber(raw, ["merged"]) ?? sectionIds.length;
        setCheckedIds([]);
        if (newId) {
          pendingSawLoadingRef.current = false;
          setPendingSelectId(newId);
          setSelectedId(newId);
          await state.reload();
        }
        const text = t("clip.chapter.merge.done", { count: merged });
        return text;
      } catch (caught) {
        pendingSawLoadingRef.current = false;
        setPendingSelectId("");
        throw caught;
      }
    });
  };

  /** 按帧微调：步长用后端给的 frame_ms（探不到就 40ms），切点由后端再对齐一次。 */
  const nudge = (edge: "start" | "end", direction: number): void => {
    if (!selected || isCandidateLocked(selected) || payload.fps <= 0) return;
    const step = payload.frameMs * direction;
    const nextStart = edge === "start" ? Math.max(0, startMs + step) : startMs;
    const nextEnd = edge === "end" ? Math.max(0, endMs + step) : endMs;
    if (edge === "start") setStartMs(nextStart);
    else setEndMs(nextEnd);
    void run(async () => {
      await callRawRpc("clip.update", {
        id: selected.id,
        start_ms: nextStart,
        end_ms: nextEnd,
        align: "frame",
      });
      seekSeqRef.current += 1;
      setSeekRequest({ ms: edge === "start" ? nextStart : nextEnd, seq: seekSeqRef.current });
      return t("clip.update.done");
    });
  };

  /** 定位起点：预卷只影响预览落点，绝不改候选的 start_ms。 */
  const seekToStart = (): void => {
    const base = Math.max(0, startMs);
    seekSeqRef.current += 1;
    setSeekRequest({ ms: preroll ? Math.max(0, base - 3000) : base, seq: seekSeqRef.current });
  };

  /**
   * 整窗拖入的一批视频/音频（D17.3 热修补）。
   *
   * 路径全部来自 `fs.probe_drop`（前端不判扩展名）。没有可用路径时**什么都不做**：
   * 不发 RPC、不切项目。后端零改动：复用 `import.local({ paths, recursive: true })`，
   * 它返回 `{ imported, skipped, failed, total }`。
   *
   * 三种落点各说各的：
   *   - 有新素材 → 切到新项目，说「已导入 N 个」；
   *   - 全部已在库里 → 切到那个既有项目，说「已经在素材库里」；
   *   - 一条 project_id 都没拿到 → 不切项目，页面报可读错误。
   */
  const onClipDrop = (handled: DropHandled): void => {
    const params = buildClipImportParams(collectClipDropPaths(handled));
    if (!params) return;

    const request = beginDropRequest(dropSeqRef.current);
    dropSeqRef.current = request.seq;
    pushMessage(t("clip.drop.importing"), "info");
    setError("");

    void callRawRpc("import.local", params)
      .then((raw) => {
        const outcome = readClipImportOutcome(raw);
        applyIfLatestDrop(request, dropSeqRef.current, outcome, (value) => {
         if (value.status === "noProject") {
           setError(t("clip.drop.noProject"));
           return;
         }
          select(value.targetId);
          refresh();
          // 现读 ref：闭包里的 projectId 是拖放那一帧的，可能在 RPC 在飞期间已经变了
          if (shouldReloadAfterClipDrop(value.targetId, projectIdRef.current)) state.reload();
          setError("");
          if (value.status === "reused") {
            // reused 也可能夹着失败（2 个文件里 1 个已在库、1 个损坏 → imported=0、failed=1），
            // 早退只报「已在素材库里」会把那条失败整个吞掉。
            pushMessage(
             value.failed > 0
               ? t("clip.drop.reusedPartial", { failed: value.failed })
               : t("clip.drop.reused"),
           );
           return;
         }
          pushMessage(
           value.failed > 0
             ? t("clip.drop.partial", { count: value.imported, failed: value.failed })
             : t("clip.drop.imported", { count: value.imported }),
         );
       });
     })
     .catch((caught: unknown) => {
       applyIfLatestDrop(request, dropSeqRef.current, resolveUnknownError(caught), (text) => {
         setError(t("clip.drop.failed", { message: text }));
       });
     });
 };

  if (!projectId) {
    return (
      <DropZone stage="clip" onFiles={onClipDrop} testId="clip-dropzone">
        <PageFrame testId="clip-page">
         <div className="wb-page__empty-inline" data-testid="clip-empty">{t("page.noProject")}</div>
         {error ? <ErrorLine message={error} /> : null}
        </PageFrame>
      </DropZone>
    );
  }

  return (
    <ToastProvider>
    <DropZone stage="clip" onFiles={onClipDrop} testId="clip-dropzone">
    <PageFrame testId="clip-page" className="wb-page--clip wb-page--fixed">
      {/* Batch C · C3：顶栏压回单层主操作条；编辑 / 导出参数 / 成片套件全部收进右侧 Inspector。 */}
      <div className="wb-page__toolbar wb-page__toolbar--dense" role="toolbar" aria-label={t("clip.toolbar.label")} data-testid="clip-toolbar">
       <span className="wb-page__stat" data-testid="clip-meta">{t("clip.meta", { count: candidates.length, duration: formatSourceDurationLabel(durationMs) })}</span>
       <span className="wb-page__spacer" />
        {/* 唯一实心主按钮按阶段让位：无候选时给「AI 分析」，切出候选后给「导出当前」。 */}
        <AnalyzePopover
          disabled={analyzing}
          defaultGranularity={defaultGranularity}
          variant={candidates.length === 0 ? "primary" : "secondary"}
          onSubmit={startAnalyze}
        />
        <TopicCompileDialog chapters={chapterOptions} onSubmit={startTopicCompile} projectId={projectId} />
        <button type="button" className="wb-button wb-button--secondary" data-testid="clip-create" onClick={create}>
          <Icon icon={Film} size={15} />
          <span>{t("clip.create")}</span>
        </button>
        <button type="button" className="wb-button wb-button--secondary wb-button--icon" data-testid="clip-refresh" aria-label={t("clip.refresh")} title={t("clip.refresh")} onClick={() => refreshSpin.trigger(state.reload)}>
          <Icon icon={RefreshCw} size={15} className={refreshSpin.spinClassName} />
        </button>
       <button
         type="button"
          className={"wb-button wb-button--secondary" + (inspectorOpen ? " wb-button--icon" : "")}
         aria-pressed={inspectorOpen}
         aria-label={inspectorOpen ? t("clip.inspector.hide") : t("clip.inspector.show")}
         title={inspectorOpen ? t("clip.inspector.hide") : t("clip.inspector.show")}
         data-testid="clip-inspector-toggle"
         onClick={() => setInspectorOpen((current) => !current)}
       >
         <Icon icon={inspectorOpen ? PanelRightClose : PanelRightOpen} size={15} />
          {/* 收起态补短文字标签：窄窗下只有一个图标时找不到「导出 / 封面」入口。 */}
          {inspectorOpen ? null : <span>{t("clip.inspector.toggle")}</span>}
       </button>
        <span className="wb-toolbar__divider" aria-hidden="true" />
        {/* 只读规格摘要：不做成按钮，点「导出当前」之前一眼看到会用什么规格导出。 */}
       <span className="wb-clip-spec" data-testid="clip-spec-summary" title={t("clip.specSummary.label")}>{specSummary}</span>
        <button
          type="button"
          className={"wb-button " + (candidates.length > 0 && !activeReview ? "wb-button--primary" : "wb-button--secondary")}
          data-testid="clip-export"
          disabled={!selected}
          onClick={exportClip}
        >
         <Icon icon={Film} size={15} />
         <span>{t("clip.export")}</span>
       </button>
        <Popover
          align="end"
          contentTestId="clip-help-popover"
          trigger={
            <button
              type="button"
              className="wb-button wb-button--ghost wb-button--icon"
              data-testid="clip-help"
              aria-label={t("clip.help.label")}
              title={t("clip.help.label")}
            >
              <Icon icon={HelpCircle} size={15} />
            </button>
          }
        >
          <div className="wb-clip-help">
            <p className="wb-clip-help__title">{t("clip.help.title")}</p>
            <ol className="wb-clip-help__steps">
              <li>{t("clip.help.step1")}</li>
              <li>{t("clip.help.step2")}</li>
              <li>{t("clip.help.step3")}</li>
            </ol>
          </div>
        </Popover>
      </div>

     {error ? <ErrorLine message={error} /> : null}
      {state.error ? <ErrorLine message={state.error} /> : null}
      {watchedJobs.length > 0 ? (
        <div className="wb-page__notice" data-testid="clip-jobs">
          {t("clip.job.running", { count: watchedJobs.length })}
        </div>
      ) : null}

      <div className="wb-vb" data-testid="clip-workspace">
        <div className="wb-vb__main">
          <div className="wb-vb__upper">
            <PageSection className="wb-vb__pane wb-vb__pane--preview" title={t("workspace.panel.clip.player")} testId="clip-preview-section">
          <VideoPlayer
            projectId={projectId}
            sourcePath={sourcePath}
            durationMs={durationMs}
            seekRequest={seekRequest}
            segmentRange={endMs > startMs ? { startMs, endMs, label: title || selected?.title || "" } : null}
            segmentRanges={ranges.length > 1 ? ranges : null}
            activeRangeIndex={activeRangeIndex}
            onActiveRangeChange={setActiveRangeIndex}
            playbackMode={playbackMode}
            onPlaybackModeChange={setPlaybackMode}
            onTimeUpdate={setCurrentMs}
            safeArea={safeAreaProp}
            testId="clip-video"
          />
            </PageSection>
            <PageSection
              className="wb-vb__pane"
              title={t("clip.list.title")}
              actions={(() => {
                const collapsibleIds = collectCollapsibleIds(chapterTree);
                if (collapsibleIds.length === 0) return undefined;
                const allCollapsed = collapsibleIds.every((id) => collapsedChapterIds.includes(id));
                return (
                  <button
                    type="button"
                    className="wb-button wb-button--ghost wb-clip-collapse-all"
                    data-testid="clip-toggle-collapse-all"
                    aria-pressed={allCollapsed}
                    onClick={() => setCollapsedChapterIds(allCollapsed ? [] : collapsibleIds)}
                  >
                    <Icon icon={allCollapsed ? ChevronsUpDown : ChevronsDownUp} size={13} />
                    <span>{t(allCollapsed ? "clip.list.expandAll" : "clip.list.collapseAll")}</span>
                  </button>
                );
              })()}
              testId="clip-list-section"
            >
          {state.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
          <PendingReviewBanner
            review={activeReview}
            selectedCount={checkedIds.length}
            segmentCount={selectedBreakdown.segmentCount}
            highlightCount={selectedBreakdown.highlightCount}
            onlyChecked={onlyChecked}
            onToggleOnlyChecked={() => setOnlyChecked((prev) => !prev)}
            queueIndex={reviewQueueIndex >= 0 ? reviewQueueIndex : 0}
            queueTotal={pendingReviews.length}
            onSelectNextReview={
              otherPendingReviews.length > 0
                ? () => {
                    const nextItem = otherPendingReviews[0];
                    if (nextItem) select(nextItem.project_id);
                  }
                : undefined
            }
            busy={reviewBusy}
            onConfirm={confirmPendingReview}
            onCancel={cancelPendingReview}
          />
          {!activeReview && nextReviewPrompt ? (
            <div className="wb-clip-review-next" data-testid="clip-review-next-bar" role="status">
              <span className="wb-clip-review-next__text">
                {t("clip.review.nextPendingTitle", {
                  count: Math.max(1, otherPendingReviews.length),
                  title: nextReviewPrompt.project_title || nextReviewPrompt.project_id,
                })}
              </span>
              <div className="wb-clip-review-next__actions">
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  data-testid="clip-review-next-btn"
                  onClick={() => {
                    const targetProjectId = nextReviewPrompt.project_id;
                    setNextReviewPrompt(null);
                    select(targetProjectId);
                  }}
                >
                  {t("clip.review.nextPendingAction")}
                </button>
                <button
                  type="button"
                  className="wb-button wb-button--ghost wb-button--icon"
                  aria-label={t("clip.review.nextPendingDismiss")}
                  title={t("clip.review.nextPendingDismiss")}
                  onClick={() => setNextReviewPrompt(null)}
                >
                  <Icon icon={X} size={14} />
                </button>
              </div>
            </div>
          ) : null}
          <div className="wb-clip-select" data-testid="clip-multi-select-bar">
            {!activeReview ? (
              <span className="wb-clip-select__count" data-testid="clip-multi-select-count">
                {t("clip.multi.count", { count: checkedIds.length })}
              </span>
            ) : null}
            <button
              type="button"
              className="wb-button wb-button--ghost wb-clip-select__button"
              data-testid="clip-select-all"
              onClick={selectAllCandidates}
              disabled={candidates.length === 0 || checkedIds.length === candidates.length}
            >
              {t("clip.multi.selectAll")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--ghost wb-clip-select__button"
              data-testid="clip-clear-selection"
              onClick={clearChecked}
              disabled={checkedIds.length === 0}
            >
              {t("clip.multi.clear")}
            </button>
            <div className="wb-clip-select__order" role="radiogroup" aria-label={t("clip.multi.order")}>
              <span className="wb-clip-select__label" title={t("clip.multi.orderHint")}>{t("clip.multi.order")}</span>
              <button
                type="button"
                className="wb-button wb-button--ghost wb-clip-select__mode"
                data-testid="clip-order-mode-timeline"
                aria-pressed={orderMode === "timeline"}
                onClick={() => setOrderMode("timeline")}
              >
                {t("nle.order.timeline")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--ghost wb-clip-select__mode"
                data-testid="clip-order-mode-selection"
                aria-pressed={orderMode === "selection"}
                onClick={() => setOrderMode("selection")}
              >
                {t("nle.order.selection")}
              </button>
            </div>
          </div>
          {/* 空候选态的三步引导：有候选后自动消失，不留常驻教学灰字。 */}
          {!state.loading && candidates.length === 0 ? (
            <div className="wb-clip-guide" data-testid="clip-guide">
              <p className="wb-clip-guide__title">{t("clip.guide.title")}</p>
              <ol className="wb-clip-guide__steps">
                <li>{t("clip.help.step1")}</li>
                <li>{t("clip.help.step2")}</li>
                <li>{t("clip.help.step3")}</li>
              </ol>
            </div>
          ) : null}
          <ChapterTreeList
            nodes={visibleChapterTree}
            candidates={candidates}
            selectedId={selected?.id ?? ""}
            checkedIds={checkedIds}
            collapsed={collapsedChapterIds}
            onCollapsedChange={setCollapsedChapterIds}
            onSelect={selectCandidate}
            onToggleChecked={toggleChecked}
            onCompact={startCompact}
            onRestore={restoreChapter}
            onHighlights={startHighlights}
            onRefine={startRefine}
            onMerge={mergeChapters}
            hideEmptyHint={!state.loading && candidates.length === 0}
          />
            </PageSection>
          </div>

          {/* 下区固定高度：多段切片时间轴定锚，不再被长列表顶飞。 */}
          <div className="wb-vb__lower">
            <div className="wb-vb__pane wb-vb__pane--timeline wb-timeline-dock" data-testid="clip-timeline-section">
              <TimelinePanel
                boundaries={boundaries}
                ranges={ranges}
                droppedRanges={droppedRanges}
                activeRangeIndex={activeRangeIndex}
                onSelectRange={selectRange}
                onRangesChange={locked ? undefined : commitCandidateRanges}
              />
            </div>
          </div>
        </div>

        {inspectorOpen ? (
          <aside className="wb-inspector" data-testid="clip-inspector" aria-label={t("clip.inspector.title")}>
            <div className="wb-inspector__tabs" role="tablist">
              {(["edit", "export", "publish"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === tab}
                  className="wb-inspector__tab"
                  data-testid={"clip-inspector-tab-" + tab}
                  onClick={() => setInspectorTab(tab)}
                >
                  <span>
                    {t(tab === "edit"
                      ? "clip.inspector.tab.edit"
                      : tab === "export"
                        ? "clip.inspector.tab.export"
                        : "clip.inspector.tab.publish")}
                  </span>
                </button>
              ))}
            </div>
            <div className="wb-inspector__body" ref={inspectorBodyRef}>
              {inspectorTab === "edit" ? (
        <PageSection title={t("clip.editor.title")} testId="clip-editor-section">
          {!selected ? <div className="wb-page__empty-inline">{t("clip.editor.empty")}</div> : (
            <div className="wb-clip-editor">
              <label className="wb-field">
                <span className="wb-clip-field-head">
                  <span className="wb-field__label">{t("clip.field.title")}</span>
                  {shouldEnforceBiliChapterTitleLimit(selected) ? (
                    <span
                      className="wb-clip-title-counter tnum"
                      data-testid="clip-title-counter"
                      data-over={title.trim().length > BILIBILI_CHAPTER_TITLE_MAX ? "true" : "false"}
                    >
                      {t(
                        title.trim().length > BILIBILI_CHAPTER_TITLE_MAX ? "clip.field.titleOverLimit" : "clip.field.titleCount",
                        { count: title.trim().length, max: BILIBILI_CHAPTER_TITLE_MAX },
                      )}
                    </span>
                  ) : null}
                </span>
                <input className="wb-input" data-testid="clip-title" value={title} onChange={(event) => setTitle(event.target.value)} />
              </label>
              {/* 简介 / 副标题（Q8）：章节卡上的第二行，也是 B 站空降简介里 `｜` 后面那半句。 */}
              <label className="wb-field">
                <span className="wb-field__label">{t("clip.field.brief")}</span>
                <input
                  className="wb-input"
                  data-testid="clip-brief"
                  placeholder={t("clip.field.briefPlaceholder")}
                  value={brief}
                  onChange={(event) => setBrief(event.target.value)}
                  onBlur={saveBrief}
                />
              </label>
              {selected && (selected.refineStatus || selected.refined || selected.visualSummary || selected.visualTerms.length > 0) ? (
                <div className="wb-field" data-testid="clip-refine-info">
                  <span className="wb-field__label" data-testid="clip-refine-status">
                    {selected.refineStatus === "skipped_static"
                      ? t("clip.refineInfo.statusStatic")
                      : selected.refineStatus === "vision" || selected.refined
                        ? t("clip.refineInfo.statusVision")
                        : t("clip.refineInfo.statusNone")}
                  </span>
                  {selected.bestCoverMs !== null ? (
                    <p className="wb-clip-hint" data-testid="clip-refine-cover">
                      {t("clip.refineInfo.bestCover", { time: formatTime(selected.bestCoverMs) })}
                    </p>
                  ) : null}
                  {selected.visualTerms.length > 0 ? (
                    <p className="wb-clip-hint" data-testid="clip-refine-terms">
                      {t("clip.refineInfo.terms", { terms: selected.visualTerms.join(t("common.enumSep")) })}
                    </p>
                  ) : null}
                  {selected.visualSummary ? (
                    <p className="wb-clip-hint" data-testid="clip-refine-summary">
                      {t("clip.refineInfo.summary", { summary: selected.visualSummary })}
                    </p>
                  ) : null}
                  {selected.reason ? (
                    <p className="wb-clip-hint" data-testid="clip-refine-reason">{selected.reason}</p>
                  ) : null}
                </div>
              ) : null}
              {/* 起终点各自与同名的帧微调并排成一行；数值框兼任拖拽 / 双击复原手柄（showLabel=false）。 */}
              <div className="wb-clip-boundaries">
                <span className="wb-field__label">{t("clip.field.start")}</span>
                <ScrubbyNumberInput label={t("clip.field.start")} showLabel={false} value={startMs} defaultValue={0} min={0} max={Math.max(0, durationMs)} step={10} unit="ms" onChange={setStartMs} disabled={locked} testId="clip-start" />
                <button type="button" className="wb-button wb-button--secondary wb-button--instant" data-testid="clip-frame-start-prev" disabled={locked || payload.fps <= 0} onClick={() => nudge("start", -1)}>{t("clip.frame.prev")}</button>
                <button type="button" className="wb-button wb-button--secondary wb-button--instant" data-testid="clip-frame-start-next" disabled={locked || payload.fps <= 0} onClick={() => nudge("start", 1)}>{t("clip.frame.next")}</button>
                <span className="wb-field__label">{t("clip.field.end")}</span>
                <ScrubbyNumberInput label={t("clip.field.end")} showLabel={false} value={endMs} defaultValue={0} min={0} max={Math.max(0, durationMs)} step={10} unit="ms" onChange={setEndMs} disabled={locked} testId="clip-end" />
                <button type="button" className="wb-button wb-button--secondary wb-button--instant" data-testid="clip-frame-end-prev" disabled={locked || payload.fps <= 0} onClick={() => nudge("end", -1)}>{t("clip.frame.prev")}</button>
                <button type="button" className="wb-button wb-button--secondary wb-button--instant" data-testid="clip-frame-end-next" disabled={locked || payload.fps <= 0} onClick={() => nudge("end", 1)}>{t("clip.frame.next")}</button>
              </div>
             {/* 只留标题 + 帧率后缀：「1 帧约 40 毫秒」是算得出来的废话，占一行还让人以为有讲究。 */}
             <p className="wb-clip-hint">
               {t("clip.frame.hint")}
               {payload.fps > 0 ? <span className="wb-clip-hint__meta">{payload.fps} fps</span> : null}
             </p>
              {ranges.length > 1 || droppedRanges.length > 0 || Boolean(selected?.compacted) ? (
                <SubRangesPanel
                  ranges={ranges}
                  droppedRanges={droppedRanges}
                  activeRangeIndex={activeRangeIndex}
                  durationMs={durationMs}
                  locked={locked}
                  canRestoreAll={Boolean(selected?.compacted)}
                  onSelectRange={selectRange}
                  onRemoveRange={removeRange}
                  onRestoreDropped={restoreDropped}
                  onRestoreAll={() => { if (selected) restoreChapter(selected.id); }}
                />
              ) : null}
              <div className="wb-clip-actions">
                <button type="button" className="wb-button wb-button--secondary" data-testid="clip-seek-start" onClick={seekToStart}>{t("clip.seek.start")}</button>
                <label className="wb-clip-row">
                  <input type="checkbox" data-testid="clip-preroll" checked={preroll} onChange={(event) => setPreroll(event.target.checked)} />
                  <span>{t("clip.preroll")}</span>
                </label>
              </div>
              {locked ? <p className="wb-clip-hint" data-testid="clip-locked-hint">{t("clip.locked.hint")}</p> : null}
              <div className="wb-clip-actions">
                {/* 脏态只提亮描边：顶栏「AI 分析」已经占了那一枚实心 accent 主按钮。 */}
                <button type="button" className={timesDirty || briefDirty ? "wb-button wb-button--secondary wb-button--dirty" : "wb-button wb-button--secondary"} data-testid="clip-save" disabled={!selected || locked} onClick={saveTimes}>
                  {/* 「保存时间」是提交动作，不是 AI 生成：魔法棒图标会把它读成「一键智能处理」。 */}
                  <Icon icon={Check} size={15} />
                  <span>{t("clip.update")}</span>
                </button>
                {/* 锁定是可逆切换：幽灵键；删除是破坏性动作：红字幽灵键，不占一颗实心红按钮。 */}
                <button type="button" className="wb-button wb-button--ghost" data-testid="clip-lock" onClick={toggleLock}>
                  {locked ? t("clip.unlock") : t("clip.lock")}
                </button>
                <button type="button" className="wb-button wb-button--ghost wb-button--ghost-danger" data-testid="clip-delete" onClick={() => setDeleteOpen(true)}>
                  {t("clip.delete")}
                </button>
              </div>
            </div>
          )}
        </PageSection>
              ) : null}
              {inspectorTab === "export" ? (
                <div className="wb-inspector__panel" data-testid="clip-export-section">
                  <ClipExportPresetBar
                    value={currentExportConfig}
                    onApply={applyExportPreset}
                    onMessage={(text) => pushMessage(text)}
                    onError={setError}
                  />
                  <div className="wb-clip-options">
                    <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("clip.field.aspect")}</span><Select value={aspect} onValueChange={setAspect} options={ASPECTS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("clip.field.aspect")} triggerTestId="clip-aspect" /></label>
                    <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("clip.field.subtitle")}</span><Select value={subtitleMode} onValueChange={setSubtitleMode} options={SUBTITLE_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("clip.field.subtitle")} triggerTestId="clip-subtitle" /></label>
                    <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("clip.field.mode")}</span><Select value={mode} onValueChange={setMode} options={EXPORT_MODES.map((item) => ({ value: item.value, label: t(item.labelKey), disabled: preciseLocked && item.value === "fast" }))} ariaLabel={t("clip.field.mode")} triggerTestId="clip-mode" /></label>
                    {multiRangeLocked ? <p className="wb-clip-hint" data-testid="clip-mode-multi-hint">{t("clip.export.multiRangeLocked")}</p> : null}
                    {hudLocked ? <p className="wb-clip-hint" data-testid="clip-mode-hud-hint">{t("clip.export.hudLocked")}</p> : null}
                    {subtitleMode === "hard" ? (
                      <label className="wb-field wb-field--inline">
                        <span className="wb-field__label">{t("clip.style.label")}</span>
                        <Select value={styleId} onValueChange={setStyleId} options={styleOptions} ariaLabel={t("clip.style.label")} triggerTestId="clip-style" />
                      </label>
                    ) : null}
                    {subtitleMode !== "none" ? (
                      <label className="wb-clip-select__label wb-clip-option-check">
                        <input
                          type="checkbox"
                          data-testid="clip-strip-punctuation"
                          checked={stripPunctuation}
                          onChange={(event) => setStripPunctuation(event.target.checked)}
                        />
                        {t("clip.export.stripPunctuation")}
                      </label>
                    ) : null}
                    {subtitleMode === "hard" && payload.subtitleHealth.longCount > 0 ? (
                      <div className="wb-clip-warn-bar" data-testid="clip-long-sub-warn" role="status">
                        <span className="wb-clip-warn-bar__text">
                          {t("clip.export.longSubWarn", { count: payload.subtitleHealth.longCount })}
                        </span>
                        <button
                          type="button"
                          className="wb-clip-warn-bar__action"
                          data-testid="clip-long-sub-goto"
                          onClick={() => { window.location.hash = "#/subtitle"; }}
                        >
                          {t("clip.export.goSplitSubtitles")}
                        </button>
                      </div>
                    ) : null}
                    <div className="wb-field wb-field--inline" title={outDir || t("clip.field.outDirHint")}>
                      <span className="wb-field__label">{t("clip.field.outDir")}</span>
                      <div className="wb-clip-outdir">
                        <input
                          className="wb-input"
                          data-testid="clip-out-dir"
                          aria-label={t("clip.field.outDir")}
                          placeholder={t("clip.field.outDirPlaceholder")}
                          value={outDir}
                          readOnly
                          onClick={pickOutDir}
                        />
                        <button
                          type="button"
                          className="wb-button wb-button--secondary wb-button--icon"
                          data-testid="clip-pick-outdir"
                          aria-label={t("clip.field.outDirPick")}
                          title={t("clip.field.outDirPick")}
                          onClick={pickOutDir}
                        >
                          <Icon icon={FolderOpen} size={14} />
                        </button>
                        {outDir ? (
                          <button
                            type="button"
                            className="wb-button wb-button--ghost wb-button--icon"
                            data-testid="clip-clear-outdir"
                            aria-label={t("clip.field.outDirReset")}
                            title={t("clip.field.outDirReset")}
                            onClick={() => setOutDir("")}
                          >
                            <Icon icon={X} size={14} />
                          </button>
                        ) : null}
                      </div>
                    </div>
                    <label className="wb-field wb-field--inline" title={t("clip.field.outputNameHint")}>
                      <span className="wb-field__label">{t("clip.field.outputName")}</span>
                      <input
                        className="wb-input"
                        data-testid="clip-output-name"
                        aria-label={t("clip.field.outputName")}
                        placeholder={t("clip.field.outputNamePlaceholder")}
                        value={outputName}
                        maxLength={120}
                        onChange={(event) => setOutputName(event.target.value)}
                      />
                    </label>
                  </div>
                  <ClipHudSection
                    projectId={projectId}
                    candidateId={selected?.id ?? ""}
                    candidateTitle={title}
                    candidateSubtitle={brief}
                    aspect={aspect}
                    mediaReady={mediaReady}
                    blocked={hudBlocked}
                    value={hud}
                    onChange={(next) => {
                      if (next.position !== hud.position) hudPositionTouchedRef.current = true;
                      setHud(next);
                    }}
                    visualLayoutSummary={payload.visualLayout?.summary ?? ""}
                    onDetectLayout={() => { void handleDetectLayout(); }}
                    layoutBusy={layoutBusy}
                  />
                  {/* 竖屏构图追踪与 BGM 只在导出时用得上：收进折叠块，别铺成一堵长墙。 */}
                  {aspect === "9x16" ? (
                  <ClipFold title={t("clip.vertical.title")} hint={t("clip.vertical.hint")} testId="clip-fold-vertical">
                      <ClipVerticalSection
                        projectId={projectId}
                        verticalMode={verticalMode}
                        onVerticalModeChange={setVerticalMode}
                        cropX={cropX}
                        onCropXChange={setCropX}
                        safeAreaOn={safeAreaOn}
                        onSafeAreaChange={setSafeAreaOn}
                        currentMs={currentMs}
                        focusState={focusState}
                        analyzing={focusAnalyzing}
                        onJobSubmitted={(jobId) => watchJob(jobId, "clip.focus")}
                        onFocusChanged={() => { void reloadFocus(); }}
                        onMessage={pushMessage}
                        onError={setError}
                        bare
                      />
                  </ClipFold>
                  ) : (
                    <div className="wb-clip-fold wb-clip-fold--compact" data-testid="clip-fold-vertical" data-open="false">
                      <div className="wb-clip-fold__compact-row">
                        <span className="wb-clip-fold__title">{t("clip.vertical.title")}</span>
                        <span className="wb-clip-hint" data-testid="clip-vertical-fold-empty">{t("clip.vertical.foldHint")}</span>
                      </div>
                    </div>
                  )}
                  <ClipFold title={t("clip.bgm.title")} hint={t("clip.bgm.hint")} testId="clip-fold-bgm">
                    <ClipBgmControls
                      bgm={bgm}
                      onBgmChange={setBgm}
                      volume={bgmVolume}
                      onVolumeChange={setBgmVolume}
                      duck={bgmDuck}
                      onDuckChange={setBgmDuck}
                      fadeMs={fadeMs}
                      onFadeChange={setFadeMs}
                      onError={setError}
                      bare
                    />
                  </ClipFold>
                  <div className="wb-clip-export-sticky">
                  <div className="wb-inspector__panel-head">
                    <span className="wb-clip-select__count" data-testid="clip-export-selected-count">
                      {t("clip.multi.count", { count: checkedIds.length })}
                    </span>
                    <label className="wb-clip-select__label">
                      <input
                        type="checkbox"
                        data-testid="clip-batch-skip"
                        checked={skipExported}
                        onChange={(event) => setSkipExported(event.target.checked)}
                      />
                      {t("clip.batch.skipExported")}
                    </label>
                  </div>
                 <div className="wb-clip-actions">
                   {checkedIds.length > 0 ? (
                      <button
                        type="button"
                        className="wb-button wb-button--secondary"
                        data-testid="clip-batch-export"
                        onClick={batchExport}
                      >
                        {t("clip.batch.export", { count: checkedIds.length })}
                      </button>
                    ) : null}
                    {hasSegments ? (
                      <button
                        type="button"
                        className="wb-button wb-button--secondary"
                        data-testid="clip-merged-export"
                        onClick={mergedExport}
                      >
                        {checkedIds.length > 0
                          ? t("clip.merged.export", { count: checkedIds.length })
                          : t("clip.merged.exportAll")}
                      </button>
                    ) : null}
                  </div>
                  </div>
                  <ClipExportQueue rows={exportRows} loading={exportsLoading} onChanged={reloadExports} />
                  <div data-testid="clip-nle-section">
                    <NleDeliveryPanel projectId={projectId} candidateId={selected?.id ?? ""} candidateIds={deliverCandidateIds} orderMode={orderMode} />
                  </div>
                </div>
              ) : null}
              {inspectorTab === "publish" ? (
                <div className="wb-inspector__panel" data-testid="clip-publish-section">
                  {/* 章节空降简介不依赖选中候选，且是发布最常复制的物料，置顶完整落在首屏。 */}
                  <ClipChapterTextCard
                    projectId={projectId}
                    candidateId={selected?.id ?? ""}
                    checkedIds={checkedIds}
                    onError={setError}
                    onCompacted={({ scope: compactScope, deletedIds, survivorCandidateId, survivorCandidateIds }) => {
                      if (compactScope === "merged" && survivorCandidateIds.length > 0) {
                        setCheckedIds((prev) => {
                          const nextSurvivors = prev
                            .map((id) => (deletedIds.includes(id) ? survivorCandidateIds : [id]))
                            .flat();
                          return Array.from(new Set(nextSurvivors));
                        });
                      } else if (deletedIds.length > 0) {
                        // project / candidate 范围绝不拿幸存者列表覆盖用户已勾选的 merged 清单，只剔除确实被删的。
                        setCheckedIds((prev) => prev.filter((id) => !deletedIds.includes(id)));
                      }
                      if (survivorCandidateId) {
                        setSelectedId((prev) => (
                          deletedIds.includes(prev) ? survivorCandidateId : prev
                        ));
                      }
                    }}
                  />
                  {selected ? (
                    <div className="wb-clip-advanced">
                      <ClipCoverSection
                        candidateId={selected.id}
                        coverPath={selected.copy.coverPath}
                        mediaReady={mediaReady}
                        onChanged={reloadCandidates}
                        onMessage={pushMessage}
                        onError={setError}
                      />
                      <ClipCopySection
                        candidateId={selected.id}
                        copy={selected.copy}
                        onJobSubmitted={(jobId) => watchJob(jobId, "clip.copy")}
                        onChanged={reloadCandidates}
                        onMessage={pushMessage}
                        onError={setError}
                      />
                    </div>
                  ) : (
                    <div className="wb-page__empty-inline" data-testid="clip-publish-empty">{t("clip.editor.empty")}</div>
                  )}
                </div>
              ) : null}
            </div>
          </aside>
        ) : null}
      </div>

      <DeleteClipDialog
        open={deleteOpen}
        onOpenChange={(open) => { if (!open && deleting) return; setDeleteOpen(open); }}
        title={selected?.title ?? ""}
        onConfirm={confirmDelete}
        childCount={selectedHasChildren ? selectedChildCount : 0}
        onDeleteKeepChildren={() => deleteWithCascade(false)}
        onDeleteCascade={() => deleteWithCascade(true)}
        busy={deleting}
      />
    </PageFrame>
    </DropZone>
    <Toast
      open={toast.open}
      onOpenChange={(open) => setToast((prev) => ({ ...prev, open }))}
      title={toast.title}
      description={toast.description || undefined}
      tone={toast.tone}
      contentTestId="clip-toast"
    />
    <ToastViewport />
    </ToastProvider>
  );
}
