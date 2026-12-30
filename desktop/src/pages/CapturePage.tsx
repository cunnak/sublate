/**
 * CapturePage.tsx —— 新建采集（M6-1）。
 * 两条真实入口：链接解析 / 本地选目录或拖入，最终都落到 sidecar 的任务队列。
 */
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from "react";
import { Download, FolderOpen, Link2, ListPlus, RefreshCw, Trash2 } from "lucide-react";
import type {
  ClipExportPreset,
  DownloadBackendsResult,
  PendingMergeItem,
  StageKey,
  TaskModeListResult,
  TaskModeMode,
  TaskModeModule,
  TaskModeModuleGroup,
  TaskModeRole,
  TaskModeRunProjectsResult,
  TaskModeStep,
  WbJobSnapshot,
} from "../../shared/ipc-contract";
import { pathBasename, truncatePathMiddle } from "../../shared/path-utils";
import { DropZone, type DropHandled } from "../components/DropZone";
import { Icon } from "../components/ui/Icon";
import { Select } from "../components/ui/Select";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc, callRpc, hasDesktopBridge } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
import { asRecord, asRows, ErrorLine, formatBytes, formatMs, PageFrame, PageSection, PageToolbar, pickNumber, pickString, type Obj } from "./business-shared";
import {
  applyPastedText,
  consumePendingFocusMergeId,
  indexModules,
  looksLikeResolvableUrl,
  MERGE_MODULE,
  normalizeQuality,
  pickPendingMerge,
  QUALITY_VALUES,
  segmentLabel,
  toMergeSegments,
  type MergePreflightPayload,
  type MergeSegmentView,
} from "./capture-logic";
import { CaptureModeBar, CaptureOutDirBar } from "./capture/CaptureModeBar";
import { ModeConfigDialog } from "./capture/ModeConfigDialog";
import { PendingMergeSection } from "./capture/PendingMergeSection";
import { RecentDownloadsSection } from "./capture/RecentDownloadsSection";
import { RunModeDialog } from "./library/RunModeDialog";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";
import { localizeModuleLabel, localizeTaskModeName } from "../i18n/catalog-labels";
/** 画质下拉选项：顺序即 `capture-logic.QUALITY_VALUES`（从高到低，1080P 居中）。 */
const QUALITY_OPTIONS: readonly string[] = QUALITY_VALUES;
/** 跨页「去确认合并」的自定义事件名（任务中心派发，本页接收）。 */
const FOCUS_EVENT = "wb:capture-focus-pending";
/** 待合并区高亮时长：与旧版 `focusMergeCard` 的 1600ms 一致。 */
const FOCUS_FLASH_MS = 1600;
/** 预检防抖：与旧版 `refreshMergePreflight` 的 200ms 一致。 */
const PREFLIGHT_DEBOUNCE_MS = 200;
/** 任务心跳会连着推一串，合并成一次重读。 */
const RECENT_RELOAD_DEBOUNCE_MS = 400;
/** 键盘输入自动解析防抖：与 D2 决策的 500ms 一致。 */
const RESOLVE_DEBOUNCE_MS = 500;
const DOWNLOAD_BATCH_TYPE = "download.batch";
type CaptureTab = "link" | "local";
interface ResolvedVideo {
  key: string;
  bvid: string;
  externalId: string;
  platform: string;
  sourceUrl: string;
  subtitlesAutoOnly: boolean;
  title: string;
  partTitle: string;
  durationMs: number;
  page: number;
  /** 原始 resolve 条目：aid / cid / page_count / collection_index 必须原样带给 download.start。 */
  raw: Obj;
}
function toResolvedVideos(value: Obj): ResolvedVideo[] {
  return asRows(value.items).map((item, index) => {
    const bvid = pickString(item, ["bvid"]);
    const externalId = pickString(item, ["external_id"]);
    const platform = pickString(item, ["platform"]) || (externalId ? "youtube" : "bilibili");
    const page = pickNumber(item, ["page"]) ?? index + 1;
    return {
      key: (bvid || externalId || "video") + ":" + String(page) + ":" + index,
      bvid,
      externalId,
      platform,
      sourceUrl: pickString(item, ["source_url"]),
      subtitlesAutoOnly: item.subtitles_auto_only === true,
      title: pickString(item, ["title"]) || bvid || externalId,
      partTitle: pickString(item, ["part_title"]),
      durationMs: pickNumber(item, ["duration_ms"]) ?? 0,
      page,
      raw: item,
    };
  });
}
/** 步骤深拷贝：改参数与排序时不能就地改后端给的载荷。 */
function cloneSteps(rows: readonly TaskModeStep[] | null | undefined): TaskModeStep[] {
  return (rows ?? []).map((step) => ({
    module: String(step?.module ?? ""),
    params: { ...(step?.params ?? {}) },
  }));
}
/** `job.list` 里最近 4 条下载批次（与旧版 `loadRecent` 同一口径）。 */
function pickDownloadBatches(jobs: unknown): WbJobSnapshot[] {
  const rows = Array.isArray(jobs) ? jobs : [];
  return rows
    .filter(
      (job): job is WbJobSnapshot =>
        Boolean(job) &&
        typeof job === "object" &&
        String((job as { type?: unknown }).type ?? "") === DOWNLOAD_BATCH_TYPE,
    )
    .slice(0, 4);
}

/** 待确认队列 upsert：事件通道来的那一条不能把其它记录挤掉。 */
function upsertPending(rows: PendingMergeItem[], item: PendingMergeItem): PendingMergeItem[] {
  const id = String(item?.id ?? "");
  if (!id) return rows;
  const at = rows.findIndex((row) => String(row?.id ?? "") === id);
  if (at < 0) return [item, ...rows];
  const next = rows.slice();
  next[at] = { ...rows[at], ...item };
  return next;
}

export function CapturePage(): ReactNode {
  const [tab, setTab] = useState<CaptureTab>("link");
  /** 全站共享的刷新旋转：探测要打后端，转满一圈才算给过反馈。 */
  const refreshSpin = useRefreshSpin();
  const [url, setUrl] = useState<string>("");
  const [quality, setQuality] = useState<string>("1080P");
  const [useAutoSubtitle, setUseAutoSubtitle] = useState<boolean>(false);
  const [resolving, setResolving] = useState<boolean>(false);
  const [resolved, setResolved] = useState<Obj | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const [paths, setPaths] = useState<string[]>([]);
  const [probe, setProbe] = useState<Obj | null>(null);
  const [recursive, setRecursive] = useState<boolean>(true);

  /* 处理模式：模块目录、角色、步骤全部来自 task_mode.list，这里不抄第二份模块表。 */
  const [modes, setModes] = useState<TaskModeMode[]>([]);
  const [modules, setModules] = useState<TaskModeModule[]>([]);
  const [roles, setRoles] = useState<TaskModeRole[]>([]);
  const [groups, setGroups] = useState<TaskModeModuleGroup[]>([]);
  const [styles, setStyles] = useState<Array<{ id: string; name: string }>>([]);
  const [models, setModels] = useState<Array<{ id: string; label: string }>>([]);
  const [engines, setEngines] = useState<Array<{ id: string; label: string }>>([]);
  /** 共享导出规格预设（内置 + 自定义）：与切片台同源，弹窗里增删改后实时回写。 */
  const [exportPresets, setExportPresets] = useState<ClipExportPreset[]>([]);
  const [modeId, setModeId] = useState<string>("");
  const [steps, setSteps] = useState<TaskModeStep[]>([]);
  const [modeDirty, setModeDirty] = useState<boolean>(false);
  const [modesLoading, setModesLoading] = useState<boolean>(true);
  const [modeError, setModeError] = useState<string>("");
  const [editorOpen, setEditorOpen] = useState<boolean>(false);
  const [editorIntent, setEditorIntent] = useState<"edit" | "create">("edit");
  /** 模式配置器弹窗内的操作结果（保存/另存为/删除）——必须显示在弹窗里，见 runInDialog。 */
  const [dialogFeedback, setDialogFeedback] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);

  /* 输出目录：只影响本次任务，非空才透传给后端。 */
  const [outDir, setOutDir] = useState<string>("");

  /* 待合并片段清单：只存 path + 展示名，真正的合并由后端做。 */
  const [pendingMerges, setPendingMerges] = useState<PendingMergeItem[]>([]);
  const [mergePendingId, setMergePendingId] = useState<string>("");
  const [mergeSegments, setMergeSegments] = useState<MergeSegmentView[]>([]);
  const [mergeTitle, setMergeTitle] = useState<string>("");
  const [mergeMode, setMergeMode] = useState<string>("auto");
  const [preflight, setPreflight] = useState<MergePreflightPayload | null>(null);
  const [preflightBusy, setPreflightBusy] = useState<boolean>(false);
  const [preflightError, setPreflightError] = useState<string>("");
  const preflightReqId = useRef<number>(0);

  /* 跨页「去确认合并」聚焦：id 来自事件通道或模块级 slot（两路都要）。 */
  const [focusPendingId, setFocusPendingId] = useState<string>("");
  /**
   * 聚焦请求序号：**每次**收到请求都自增，哪怕 pendingId 与上次相同。
   * 只按 id 判等时，「同一条待合并项点第二次」会被当成重复而静默跳过
   * （用户切页回来再点，界面毫无反应）。滚动/高亮一律由 id + seq 共同决定。
   */
  const [focusSeq, setFocusSeq] = useState<number>(0);
  const [mergeHighlighted, setMergeHighlighted] = useState<boolean>(false);
  const mergeSectionRef = useRef<HTMLDivElement | null>(null);
  const focusAdoptedRef = useRef<string>("");
  const focusScrolledRef = useRef<string>("");
  const highlightTimer = useRef<number | null>(null);
  const pendingMergesRef = useRef<PendingMergeItem[]>([]);
  pendingMergesRef.current = pendingMerges;

  /* 自动解析（Batch 2 D2）：代际号防乱序、已解析/在途 URL 去重、防抖与粘贴标记。 */
  const resolveReqIdRef = useRef<number>(0);
  const lastResolvedUrlRef = useRef<string>("");
  const lastAttemptedUrlRef = useRef<string>("");
  const resolvingUrlRef = useRef<string>("");
  const debounceTimerRef = useRef<number | null>(null);
  const pasteTriggeredUrlRef = useRef<string>("");

  /* 最近下载批次（#19）。 */
  const [recentRows, setRecentRows] = useState<WbJobSnapshot[]>([]);
  const [recentJobs, setRecentJobs] = useState<WbJobSnapshot[]>([]);
  const [backends, setBackends] = useState<DownloadBackendsResult | null>(null);
  const [recentLoading, setRecentLoading] = useState<boolean>(true);
  const [recentBusyId, setRecentBusyId] = useState<string>("");
  const recentTimer = useRef<number | null>(null);
  /* 最近下载 → 运行处理模式（Batch 1 D3）：只带该批成功的 project_id。 */
  const [runModeOpen, setRunModeOpen] = useState<boolean>(false);
  const [runModeIds, setRunModeIds] = useState<string[]>([]);

  const videos = useMemo(() => (resolved ? toResolvedVideos(resolved) : []), [resolved]);
  const moduleIndex = useMemo(() => indexModules(modules), [modules]);
  const moduleLabel = (id: string): string => localizeModuleLabel(id, moduleIndex[id]?.label || id);
  const currentMode = useMemo(
    () => modes.find((item) => String(item?.id ?? "") === modeId) ?? null,
    [modes, modeId],
  );
  const hasModeSteps = steps.length > 0;
  const activeModeName = currentMode ? localizeTaskModeName(currentMode, String(currentMode.name ?? "")) : "";
  const modeHasOwnSteps = (currentMode?.steps?.length ?? 0) > 0;
  const baseFeedbackModeName =
    modeHasOwnSteps && activeModeName.trim()
      ? activeModeName.trim()
      : t("capture.modeLabel.custom");
  const feedbackModeName = modeDirty
    ? t("capture.modeLabel.dirty", { mode: baseFeedbackModeName })
    : baseFeedbackModeName;
  const mergeFirst = steps.length > 0 && String(steps[0]?.module ?? "") === MERGE_MODULE;
  const mergeVisible = mergeFirst || pendingMerges.length > 0 || mergeSegments.length > 0;

  /**
   * 步骤改动的唯一入口：顺带把「合并片段」那一步的 `mode` 参数同步给待合并区——
   * 两处是同一个值，配置器里改了下拉，待合并区的预检必须跟着按新模式判。
   */
  const handleStepsChange = (next: TaskModeStep[], dirty: boolean): void => {
    setSteps(next);
    setModeDirty(dirty);
    const first = next[0];
    const raw = first && String(first.module ?? "") === MERGE_MODULE ? first.params?.mode : undefined;
    if (typeof raw === "string" && raw) setMergeMode(raw);
  };

  const run = async (task: () => Promise<string>): Promise<void> => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      setMessage(await task());
    } catch (caught) {
      setError(resolveUnknownError(caught));
    } finally {
      setBusy(false);
    }
  };

  /**
   * 链接解析唯一入口（Batch 2 D2）。
   *
   * 与提交动作的 `busy` 彻底解耦：解析只动 `resolving`，不锁输入框与处理模式；
   * `reqId` 递增用于丢弃乱序返回，`lastResolvedUrlRef`/`resolvingUrlRef` 用于
   * 避免粘贴触发的请求被 500ms 防抖重复发第二次。
   */
  const resolveUrl = async (targetUrl: string, options?: { force?: boolean }): Promise<void> => {
    const trimmed = targetUrl.trim();
    if (!trimmed) return;
    const force = options?.force === true;
    if (!force && (trimmed === lastResolvedUrlRef.current || trimmed === resolvingUrlRef.current)) {
      return;
    }
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const reqId = ++resolveReqIdRef.current;
    resolvingUrlRef.current = trimmed;
    lastAttemptedUrlRef.current = trimmed;
    setResolving(true);
    setError("");
    setMessage("");
    try {
      const raw = await callRawRpc("download.resolve", { url: trimmed });
      if (reqId !== resolveReqIdRef.current) return;
      resolvingUrlRef.current = "";
      lastResolvedUrlRef.current = trimmed;
      const payload = asRecord(raw);
      setResolved(payload);
      const items = toResolvedVideos(payload);
      setSelected(new Set(items.map((item) => item.key)));
      setMessage(t("capture.parse.done", { count: items.length }));
      setResolving(false);
    } catch (caught: unknown) {
      if (reqId !== resolveReqIdRef.current) return;
      resolvingUrlRef.current = "";
      lastResolvedUrlRef.current = "";
      setError(resolveUnknownError(caught));
      setResolving(false);
    }
  };

  const parse = (): void => {
    void resolveUrl(url, { force: true });
  };

  /** 输入变化：新文本与已解析/在途 URL 不一致时立即清掉旧结果，杜绝错配提交。 */
  const handleUrlChange = (next: string): void => {
    setUrl(next);
    const trimmed = next.trim();
    if (pasteTriggeredUrlRef.current && trimmed === pasteTriggeredUrlRef.current) {
      pasteTriggeredUrlRef.current = "";
      return;
    }
    // 未命中也要清掉粘贴标记：全选粘贴同一 URL 时浏览器可能不派发 onChange，不能残留到后续编辑。
    pasteTriggeredUrlRef.current = "";
    // 文本已变：清掉上次尝试记录，允许新值重新走防抖；在途/已解析仍由各自 ref 拦重。
    lastAttemptedUrlRef.current = "";
    if (trimmed && (trimmed === lastResolvedUrlRef.current || trimmed === resolvingUrlRef.current)) {
      return;
    }
    const hasState =
      Boolean(resolved) ||
      Boolean(error) ||
      Boolean(message) ||
      resolving ||
      lastResolvedUrlRef.current !== "" ||
      resolvingUrlRef.current !== "";
    if (!hasState) return;
    resolveReqIdRef.current += 1;
    resolvingUrlRef.current = "";
    lastResolvedUrlRef.current = "";
    setResolving(false);
    setResolved(null);
    setSelected(new Set());
    setError("");
    setMessage("");
  };

  /** 粘贴即解析：拼接出即将落入输入框的完整文本，命中有效链接特征时立即发请求。 */
  const handleUrlPaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    const pasted = event.clipboardData.getData("text");
    const nextText = applyPastedText(
      url,
      pasted,
      event.currentTarget.selectionStart,
      event.currentTarget.selectionEnd,
    );
    const trimmed = nextText.trim();
    if (!looksLikeResolvableUrl(trimmed)) return;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    resolveReqIdRef.current += 1;
    resolvingUrlRef.current = "";
    setResolving(false);
    setResolved(null);
    setSelected(new Set());
    setError("");
    setMessage("");
    lastResolvedUrlRef.current = "";
    lastAttemptedUrlRef.current = "";
    pasteTriggeredUrlRef.current = trimmed;
    void resolveUrl(trimmed);
  };

  const enqueueDownload = (): void => {
    void run(async () => {
      const items = videos
        .filter((item) => selected.has(item.key))
        .map((item) => ({ ...item.raw, bvid: item.bvid, title: item.title, part_title: item.partTitle, duration_ms: item.durationMs, page: item.page }));
      const payload = asRecord(resolved);
      const params: Record<string, unknown> = {
        url: url.trim(),
        quality,
        items,
        up_name: pickString(payload, ["up_name"]),
        collection_title: pickString(payload, ["collection_title"]),
        use_auto_subtitle: useAutoSubtitle,
      };
      // 只有用户真的排了后续模块才传 mode_id/steps：空 steps 还带 mode_id 会让后端
      // 回落到「当前模式默认步骤」，等于偷偷替用户勾了一整条流水线。
      if (steps.length) {
        params.mode_id = modeId;
        params.steps = cloneSteps(steps);
      }
      if (outDir) params.out_dir = outDir;
      const raw = await callRawRpc("download.start", params);
      setOutDir("");
      const job = asRecord(asRecord(raw).job);
      return hasModeSteps
        ? t("capture.enqueue.doneWithMode", { mode: feedbackModeName })
        : t("capture.enqueue.done", { id: pickString(job, ["id"]) });
    });
  };

  const pickPaths = (kind: "dir" | "files"): void => {
    void run(async () => {
      const raw = await callRawRpc("fs.pick", { kind });
      const picked = resolvePickedPaths(raw);
      if (!picked.length) return t("capture.pick.canceled");
      setPaths((current) => Array.from(new Set([...current, ...picked])));
      return picked.length > 1 ? t("capture.pick.multi", { count: picked.length }) : picked[0];
    });
  };

  const probePaths = (): void => {
    void run(async () => {
      const raw = await callRawRpc("fs.probe_drop", { paths });
      setProbe(asRecord(raw));
      return t("capture.probe.done", { count: asRows(asRecord(raw).files).length });
    });
  };

  const importLocal = (): void => {
    void run(async () => {
      if (!paths.length) return t("capture.pick.canceled");
      // 第一步是「合并片段」时，本地文件只是待合并素材：先进清单等用户确认顺序与
      // 标题，再一起交给 confirm_merge——直接 import.local 会绕过手动确认节点。
      if (mergeFirst) {
        const added = addMergePaths(paths);
        setPaths([]);
        return added ? t("capture.merge.importHeld", { count: added }) : t("capture.merge.empty");
      }
      const params: Record<string, unknown> = { paths, recursive };
      if (steps.length) {
        params.mode_id = modeId;
        params.steps = cloneSteps(steps);
      }
      if (outDir) params.out_dir = outDir;
      const raw = await callRawRpc("import.local", params);
      setOutDir("");
      // `import.local` 是**同步导入**（service.import_local → core.importer.import_paths），
      // 返回 { imported, skipped, failed, total, pipeline? }，**没有顶层 job 字段**。
      // 以前按 `raw.job.id` 取，恒为空串，用户只看到「已加入队列：」后面什么都没有。
      const result = asRecord(raw);
      const imported = asRows(result.imported).length;
      const skipped = asRows(result.skipped).length;
      const failed = asRows(result.failed).length;
      const pipeline = asRecord(result.pipeline);
      const pipelineId = pickString(pipeline, ["pipeline_id"]);
      const started = pipeline.started === true;
      setPaths([]);
      if (started && pipelineId) {
        return t("capture.import.doneWithPipeline", { imported, skipped, failed, id: pipelineId });
      }
      if (failed > 0) return t("capture.import.doneWithFailed", { imported, skipped, failed });
      return t("capture.import.done", { imported, skipped });
    });
  };

  const onDrop = (handled: DropHandled): void => {
    const added = handled.filtered.accepted.map((file) => file.path).filter(Boolean);
    if (!added.length) return;
    setPaths((current) => Array.from(new Set([...current, ...added])));
    setTab("local");
    setError("");
    setMessage(added.length > 1 ? t("capture.pick.multi", { count: added.length }) : added[0]);
  };

  /* ------------------------------------------------------------ 模式载荷 */

  const applyModePayload = (payload: TaskModeListResult | null | undefined, fallbackId = ""): void => {
    const data = payload ?? null;
    const nextModes = Array.isArray(data?.modes) ? data.modes : [];
    const nextModules = Array.isArray(data?.modules) ? data.modules : [];
    const nextRoles = Array.isArray(data?.roles) ? data.roles : [];
    const nextGroups = Array.isArray(data?.groups) ? data.groups : [];
    const nextStyles = Array.isArray(data?.styles) ? data.styles : [];
    const nextModels = Array.isArray(data?.models) ? data.models : [];
    const nextEngines = Array.isArray(data?.engines) ? data.engines : [];
    const wanted = String(data?.active_id || fallbackId || "");
    const mode = nextModes.find((item) => String(item?.id ?? "") === wanted) ?? nextModes[0] ?? null;
    setModes(nextModes);
    setModules(nextModules);
    setRoles(nextRoles);
    setGroups(nextGroups);
    setStyles(nextStyles);
    setModels(nextModels);
    setEngines(nextEngines);
    // save/delete 的返回里没有 export_presets，只有 list 才有；缺键时保留上一份，避免清空。
    if (Array.isArray(data?.export_presets)) setExportPresets(data.export_presets);
    setModeId(mode ? String(mode.id ?? "") : "");
    handleStepsChange(cloneSteps(mode?.steps ?? []), false);
    setModeError("");
    setModesLoading(false);
  };

  /* ------------------------------------------------------------ 待合并队列 */

  const adoptPending = (target: PendingMergeItem): void => {
    const id = String(target?.id ?? "");
    if (!id) return;
    setMergePendingId(id);
    setMergeSegments(toMergeSegments(target));
    setMergeMode(target.mode ? String(target.mode) : "auto");
    // 标题必须一起回填：后端待合并项自带 title，不回填等于让用户重打一遍，
    // 而且确认时会把空标题写回去，覆盖掉后端记着的那一个。
    setMergeTitle(target.title ? String(target.title) : "");
    if (target.out_dir) setOutDir((current) => current || String(target.out_dir ?? ""));
  };

  /** 队列整份刷新：优先认聚焦 id，没命中退到第一条（旧版 `applyPending` 的行为）。 */
  const applyPending = (items: PendingMergeItem[]): void => {
    const rows = Array.isArray(items) ? items : [];
    setPendingMerges(rows);
    if (!rows.length) return;
    const target = pickPendingMerge(rows, focusPendingId);
    if (!target) return;
    if (String(target.id ?? "") === mergePendingId) return;
    adoptPending(target);
  };
  const applyPendingRef = useRef(applyPending);
  applyPendingRef.current = applyPending;

  /* ---------------------------------------------------------- 最近下载批次 */

  const refreshRecent = async (probeBackends: boolean): Promise<void> => {
    if (!hasDesktopBridge()) {
      setRecentLoading(false);
      return;
    }
    try {
      const jobs = await callRpc("job.list");
      setRecentJobs(jobs);
      setRecentRows(pickDownloadBatches(jobs));
    } catch {
      /* 保留上一批读数：把「读取失败」画成「没有记录」是更坏的结果 */
    }
    if (probeBackends) {
      try {
        setBackends(await callRpc("download.backends"));
      } catch {
        /* 保持旧值：按钮是否出现只影响兜底入口，不该因此报错 */
      }
    }
    setRecentLoading(false);
  };
  const refreshRecentRef = useRef(refreshRecent);
  refreshRecentRef.current = refreshRecent;

  const scheduleRecentReload = (): void => {
    if (recentTimer.current !== null) window.clearTimeout(recentTimer.current);
    recentTimer.current = window.setTimeout(() => {
      recentTimer.current = null;
      void refreshRecentRef.current(false);
    }, RECENT_RELOAD_DEBOUNCE_MS);
  };

  const retryFailed = (jobId: string, backend: string): void => {
    setRecentBusyId(jobId);
    void callRpc("download.retry_failed", { id: jobId, backend })
      .then((raw) => {
        const started = asRecord(raw.job);
        const id = pickString(started, ["id"]);
        const key =
          backend === "bbdown"
            ? id
              ? "capture.recent.retryBbdownDoneWithId"
              : "capture.recent.retryBbdownDone"
            : id
              ? "capture.recent.retryDoneWithId"
              : "capture.recent.retryDone";
        setError("");
        setMessage(id ? t(key, { id }) : t(key));
        return refreshRecent(false);
      })
      .catch((caught: unknown) => setError(resolveUnknownError(caught)))
      .finally(() => setRecentBusyId(""));
  };

  const openRunMode = (projectIds: string[]): void => {
    const next = Array.from(new Set((projectIds ?? []).map((id) => String(id)).filter(Boolean)));
    if (!next.length) return;
    setRunModeIds(next);
    setRunModeOpen(true);
  };

  const handleRunModeStarted = (result: TaskModeRunProjectsResult): void => {
    setMessage(t("library.runMode.started", { count: result.count || runModeIds.length }));
    scheduleRecentReload();
  };

  /* ------------------------------------------------------ 挂载并发读取（A） */

  const loadAll = async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      setModesLoading(false);
      setRecentLoading(false);
      return;
    }
    setModesLoading(true);
    const [list, pending, settings, backendInfo, jobs] = await Promise.all([
      callRpc("task_mode.list").catch(() => null),
      callRpc("task_mode.pending_merges").catch(() => null),
      callRawRpc("app.settings.get").catch(() => null),
      callRpc("download.backends").catch(() => null),
      callRpc("job.list").catch(() => [] as WbJobSnapshot[]),
    ]);
    if (list) {
      applyModePayload(list);
    } else {
      setModes([]);
      setModules([]);
      setRoles([]);
      setGroups([]);
      setStyles([]);
      setModels([]);
      setEngines([]);
      setExportPresets([]);
      handleStepsChange([], false);
      setModeError(t("capture.mode.loadFailed"));
      setModesLoading(false);
    }
    applyPendingRef.current(pending ? pending.items ?? pending.pending ?? [] : []);
    // 默认画质（#19）：设置页可能给的是历史别名（best / 360p / 小写），一律归一。
    const settingsRecord = asRecord(settings);
    const download = asRecord(asRecord(settingsRecord.values).download ?? settingsRecord.download);
    const rawQuality = pickString(download, ["quality"]);
    if (rawQuality) setQuality(normalizeQuality(rawQuality));
    setBackends(backendInfo);
    setRecentJobs(jobs);
    setRecentRows(pickDownloadBatches(jobs));
    setRecentLoading(false);
  };

  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ------------------------------------------- 链接输入防抖自动解析（D2） */

  useEffect(() => {
    const trimmed = url.trim();
    if (!looksLikeResolvableUrl(trimmed)) return undefined;
    if (
      trimmed === lastResolvedUrlRef.current ||
      trimmed === resolvingUrlRef.current ||
      trimmed === lastAttemptedUrlRef.current
    ) {
      return undefined;
    }
    if (!hasDesktopBridge()) return undefined;
    const timer = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void resolveUrl(trimmed);
    }, RESOLVE_DEBOUNCE_MS);
    debounceTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (debounceTimerRef.current === timer) debounceTimerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  /* ------------------------------------------- 跨页「去确认合并」聚焦（G） */

  // 通道②：挂载时同步消费模块级 slot（读一次即清空）。
  // 从非 capture 阶段点「去确认合并」时本页还没挂载，纯事件会漏接。
  useEffect(() => {
    const id = consumePendingFocusMergeId();
    if (id) {
      setFocusPendingId(id);
      setFocusSeq((current) => current + 1);
    }
  }, []);

  // 通道①：任务中心在 drawer 已开、本页已挂载时直接派事件。
  useEffect(() => {
    const onFocus = (event: Event): void => {
      const detail = (event as CustomEvent<{ pendingId?: string }>).detail;
      const id = String(detail?.pendingId ?? "");
      if (!id) return;
      setFocusPendingId(id);
      setFocusSeq((current) => current + 1);
    };
    window.addEventListener(FOCUS_EVENT, onFocus as EventListener);
    return () => window.removeEventListener(FOCUS_EVENT, onFocus as EventListener);
  }, []);

  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      const name = String(event.name);
      if (name === "task_mode.pending_merges") {
        const payload = asRecord(event.payload);
        applyPendingRef.current((Array.isArray(payload.items) ? payload.items : []) as PendingMergeItem[]);
        return;
      }
      if (name === "task_mode.waiting_merge") {
        const payload = asRecord(event.payload);
        const pending = payload.pending as PendingMergeItem | undefined;
        if (!pending || typeof pending !== "object") return;
        // 事件里那条只剔掉了 post_steps，先就地 upsert 让界面立刻有反应，再整份重读。
        applyPendingRef.current(upsertPending(pendingMergesRef.current, pending));
        void callRpc("task_mode.pending_merges")
          .then((rows) => applyPendingRef.current(rows.items ?? rows.pending ?? []))
          .catch(() => undefined);
        return;
      }
      if (name === "job.created" || name === "job.updated" || name === "job.finished") {
        scheduleRecentReload();
      }
      if (name === "job.deleted") {
        const deleted = asRecord(event.payload).ids;
        const gone = new Set((Array.isArray(deleted) ? deleted : []).map((id) => String(id)));
        setRecentJobs((rows) => rows.filter((row) => !gone.has(String(row.id))));
        setRecentRows((rows) => rows.filter((row) => !gone.has(String(row.id))));
        return;
      }
      if (name === "download.backends.changed") { void callRpc("download.backends").then(setBackends).catch(() => undefined); }
    });
    return () => {
      if (typeof off === "function") off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 取到 pendingId 后：把那条记录认领进清单（命中不了就退到第一条）。
  useEffect(() => {
    if (!focusPendingId) return;
    if (focusAdoptedRef.current === focusPendingId) return;
    const target = pickPendingMerge(pendingMerges, focusPendingId);
    if (!target) return;
    focusAdoptedRef.current = focusPendingId;
    adoptPending(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusPendingId, pendingMerges]);

  // 停在本阶段 + 滚动到待合并区 + 短暂高亮。
  // 依赖 `focusSeq`（每次收到聚焦请求自增）而不是 `focusPendingId`：
  // 用户点完一次「去确认合并」→ 切去别页 → 再点**同一条** pendingId 时，id 没变，
  // 只靠 id 判等会让第二次完全没反应。序号变了就重跑一次滚动与高亮。
  useEffect(() => {
    if (!focusPendingId) return;
    if (window.location.hash && !window.location.hash.startsWith("#/capture")) {
      window.location.hash = "#/capture";
    }
    const node = mergeSectionRef.current;
    if (!node) return;
    const token = focusPendingId + "#" + String(focusSeq);
    if (focusScrolledRef.current === token) return;
    focusScrolledRef.current = token;
    try {
      node.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch {
      node.scrollIntoView();
    }
    try {
      node.focus({ preventScroll: true });
    } catch {
      /* 容器不可聚焦时只留高亮 */
    }
    setMergeHighlighted(true);
    if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => {
      highlightTimer.current = null;
      setMergeHighlighted(false);
    }, FOCUS_FLASH_MS);
  }, [focusPendingId, focusSeq, mergeVisible, pendingMerges]);

  useEffect(
    () => () => {
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
      if (recentTimer.current !== null) window.clearTimeout(recentTimer.current);
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      // 卸载后作废在途解析：旧回调即使返回也不能再写状态。
      resolveReqIdRef.current += 1;
    },
    [],
  );

  /* ------------------------------------------------ 合并预检（防抖 + 序号） */

  useEffect(() => {
    if (mergeSegments.length < 2) {
      // 片段不足两段：作废在途请求，结论由 evaluateMergePreflight 当场阻断。
      preflightReqId.current += 1;
      setPreflight(null);
      setPreflightBusy(false);
      setPreflightError("");
      return undefined;
    }
    if (!hasDesktopBridge()) return undefined;
    const reqId = ++preflightReqId.current;
    setPreflightBusy(true);
    setPreflightError("");
    const wanted = mergeSegments.map((segment) => segment.path);
    const timer = window.setTimeout(() => {
      void callRpc("merge.preflight", { paths: wanted })
        .then((raw) => {
          if (reqId !== preflightReqId.current) return;
          setPreflightBusy(false);
          setPreflightError("");
          setPreflight(asRecord(raw) as unknown as MergePreflightPayload);
        })
        .catch((caught: unknown) => {
          if (reqId !== preflightReqId.current) return;
          setPreflightBusy(false);
          setPreflight(null);
          setPreflightError(resolveUnknownError(caught) || t("capture.merge.preflight.failed"));
        });
    }, PREFLIGHT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [mergeSegments]);

  /* ------------------------------------------------------------ 待合并操作 */

  const addMergePaths = (candidates: readonly string[]): number => {
    const seen = new Set(mergeSegments.map((segment) => segment.path));
    const next = mergeSegments.slice();
    let added = 0;
    for (const raw of candidates) {
      const clean = String(raw ?? "").trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      // 片段名统一走 segmentLabel（三键兜底）；本地文件没有 name，用 basename 填。
      next.push({
        path: clean,
        label: segmentLabel({ path: clean, name: pathBasename(clean), project_id: "" }),
        projectId: "",
      });
      added += 1;
    }
    if (added) setMergeSegments(next);
    return added;
  };

  const moveMergeSegment = (index: number, dir: number): void => {
    const target = index + dir;
    if (target < 0 || target >= mergeSegments.length) return;
    const next = mergeSegments.slice();
    const tmp = next[index];
    next[index] = next[target];
    next[target] = tmp;
    setMergeSegments(next);
  };

  const removeMergeSegment = (index: number): void => {
    setMergeSegments(mergeSegments.filter((_, at) => at !== index));
  };

  const addLocalSegments = (): void => {
    void run(async () => {
      const raw = await callRpc("fs.pick", { kind: "files" });
      const picked = resolvePickedPaths(raw);
      if (!picked.length) return t("capture.pick.canceled");
      const added = addMergePaths(picked);
      return added ? t("capture.merge.added", { count: added }) : t("capture.merge.empty");
    });
  };

  const handleMergeModeChange = (value: string): void => {
    setMergeMode(value);
    if (!mergeFirst) return;
    const next = steps.map((step, at) =>
      at === 0 ? { ...step, params: { ...(step.params ?? {}), mode: value } } : step,
    );
    handleStepsChange(next, true);
  };

  const clearMergeState = (): void => {
    preflightReqId.current += 1;
    setMergeSegments([]);
    setMergeTitle("");
    setMergePendingId("");
    setPreflight(null);
    setPreflightBusy(false);
    setPreflightError("");
    setFocusPendingId("");
    focusAdoptedRef.current = "";
    focusScrolledRef.current = "";
    setMergeHighlighted(false);
  };

  const confirmMerge = (): void => {
    void run(async () => {
      if (mergeSegments.length < 2) return t("capture.merge.empty");
      const mergeIndex = steps.findIndex((step) => String(step?.module ?? "") === MERGE_MODULE);
      const post = mergeIndex >= 0 ? steps.slice(mergeIndex + 1) : [];
      const params: { pending_id: string; paths: string[]; mode: string; title: string; post_steps?: TaskModeStep[]; out_dir?: string } = {
        pending_id: mergePendingId || "",
        paths: mergeSegments.map((segment) => segment.path),
        mode: mergeMode || "auto",
        title: mergeTitle || "",
      };
      if (!mergePendingId || post.length) params.post_steps = cloneSteps(post);
      if (outDir) params.out_dir = outDir;
      const raw = await callRpc("task_mode.confirm_merge", params);
      const job = asRecord(raw.job);
      // 只清「本次确认的那一条」，不能整份清空：队列里可能还排着别的待确认项。
      // 清完立刻重拉一次对账，剩下那条由 applyPending 正常接续（认聚焦 id，否则取第一条）。
      const confirmedId = mergePendingId;
      clearMergeState();
      setOutDir("");
      setPendingMerges((current) => current.filter((item) => String(item.id ?? "") !== confirmedId));
      try {
        const next = await callRpc("task_mode.pending_merges");
        applyPendingRef.current(next?.items ?? next?.pending ?? []);
      } catch {
        /* 对账失败不影响本次确认已经成功这件事；下一次事件/聚焦会再拉 */
      }
      return t("capture.merge.confirmDone", { id: pickString(job, ["id"]) });
    });
  };

  const cancelMerge = (): void => {
    void run(async () => {
      const pendingId = mergePendingId;
      clearMergeState();
      if (!pendingId) return t("capture.merge.cancelDone");
      const raw = await callRpc("task_mode.cancel_merge", { pending_id: pendingId });
      applyPendingRef.current(raw.items ?? raw.pending ?? []);
      return t("capture.merge.cancelDone");
    });
  };

  /* -------------------------------------------------------------- 模式操作 */

  const selectMode = (id: string): void => {
    if (modeDirty && id !== modeId && !window.confirm(t("capture.mode.switchDirtyConfirm"))) return;
    void run(async () => {
      const payload = await callRpc("task_mode.select", { mode_id: id });
      applyModePayload(payload, id);
      return "";
    });
  };

  /**
   * 弹窗内操作（保存 / 另存为 / 删除）专用的执行器。
   *
   * 与 `run()` 的差别只有一处：结果**同时**写进弹窗自己的反馈条。
   * 弹窗是模态的、盖住整页，只写页面级 `error`/`message` 用户完全看不见
   * （点了保存、后端拒了，屏幕毫无动静，关掉弹窗才发现背后有红字）。
   */
  const runInDialog = (task: () => Promise<string>): void => {
    setBusy(true);
    setDialogFeedback(null);
    void task()
      .then((text) => {
        if (text) setDialogFeedback({ tone: "ok", text });
      })
      .catch((caught: unknown) => {
        const text = resolveUnknownError(caught);
        setDialogFeedback({ tone: "danger", text });
        setError(text);
      })
      .finally(() => setBusy(false));
  };

  const saveMode = (id: string, name: string): void => {
    runInDialog(async () => {
      const payload = await callRpc("task_mode.save", { id, name, steps: cloneSteps(steps) });
      applyModePayload(payload, payload.mode?.id || id);
      const savedText = t("capture.mode.saved", { name: String(payload.mode?.name ?? name ?? "") });
      setEditorOpen(false);
      setMessage(savedText);
      return "";
    });
  };

  const createMode = (name: string, draftSteps: TaskModeStep[]): void => {
    if (!draftSteps.length) return;
    setBusy(true);
    setDialogFeedback(null);
    void callRpc("task_mode.save", { id: "", name, steps: cloneSteps(draftSteps) })
      .then((payload) => {
        applyModePayload(payload, payload.mode?.id || "");
        setEditorOpen(false);
        setError("");
        setMessage(t("capture.mode.created", { name: String(payload.mode?.name ?? name ?? "") }));
      })
      .catch((caught: unknown) => {
        const text = resolveUnknownError(caught);
        setDialogFeedback({ tone: "danger", text });
        setError(text);
      })
      .finally(() => setBusy(false));
  };

  const saveAsMode = (name: string): void => {
    if (!steps.length) return;
    saveMode("", name);
  };

  const deleteMode = (): void => {
    const mode = currentMode;
    if (!mode || mode.builtin) return;
    runInDialog(async () => {
      const payload = await callRpc("task_mode.delete", { id: String(mode.id ?? "") });
      applyModePayload(payload);
      setEditorOpen(false);
      return t("capture.mode.deleted", { name: localizeTaskModeName(mode, String(mode.name ?? mode.id ?? "")) });
    });
  };

  const resetMode = (): void => {
    if (!currentMode) return;
    handleStepsChange(cloneSteps(currentMode.steps ?? []), false);
    setMessage(t("capture.mode.resetDone", { name: String(currentMode.name ?? "") }));
  };

  const modeSummary = (): string => {
    // 空模式不再印那句教学灰字（它已经收进「处理模式」旁的 ? 悬停说明）。
    if (!steps.length) return "";
    const parts = steps.map((step, index) => {
      const id = String(step.module ?? "");
      return index + 1 + ". " + moduleLabel(id) + (id === MERGE_MODULE ? t("capture.mode.manualTag") : "");
    });
    return t("capture.mode.summary.order", { steps: parts.join(" -> ") });
  };

  /* ------------------------------------------------------------ 输出目录 */

  const pickOutDir = (): void => {
    void run(async () => {
      const raw = await callRpc("fs.pick", { kind: "dir" });
      const picked = resolvePickedPaths(raw);
      if (!picked.length) return t("capture.pick.canceled");
      setOutDir(picked[0]);
      return t("capture.outDir.picked");
    });
  };

  const resetOutDir = (): void => {
    setOutDir("");
    setMessage(t("capture.outDir.cleared"));
  };

  const probeRows = asRows(asRecord(probe).files);
  const stage: StageKey = "capture";

  return (
    <DropZone stage={stage} onFiles={onDrop}>
      <PageFrame testId="capture-page" className="wb-page--capture">
        <PageToolbar>
          <div className="wb-segmented" role="tablist" aria-label={t("capture.tabs.label")}>
            <button type="button" role="tab" aria-selected={tab === "link"} className="wb-segmented__item" onClick={() => setTab("link")}>
              {t("capture.tab.link")}
            </button>
            <button type="button" role="tab" aria-selected={tab === "local"} className="wb-segmented__item" onClick={() => setTab("local")}>
              {t("capture.tab.local")}
            </button>
          </div>
          <span className="wb-page__spacer" />
          <Toolbar
            label={t("capture.toolbar.label")}
            /* 「开始下载」才是这一页的主动作（解析只是拿到列表）；「解析链接」降为次级。 */
            primary={
              tab === "link"
                ? { id: "enqueue", label: hasModeSteps ? t("capture.enqueueAndProcess") : t("capture.enqueue"), icon: ListPlus, onSelect: enqueueDownload, disabled: selected.size === 0 || busy || resolving, testId: "capture-enqueue" }
                : { id: "import", label: hasModeSteps ? t("capture.import.startAndProcess") : t("capture.import.start"), icon: Download, onSelect: importLocal, disabled: paths.length === 0 || busy, testId: "capture-import" }
            }
            secondary={
              tab === "link"
                ? [{ id: "parse", label: resolving ? t("capture.parsing") : t("capture.parse"), icon: Link2, onSelect: parse, disabled: !url.trim() || busy || resolving, testId: "capture-parse" }]
                : [
                    { id: "pick-dir", label: t("capture.pick.dir"), icon: FolderOpen, onSelect: () => pickPaths("dir"), disabled: busy, testId: "capture-pick-dir" },
                    { id: "pick-file", label: t("capture.pick.file"), icon: FolderOpen, onSelect: () => pickPaths("files"), disabled: busy, testId: "capture-pick-file" },
                    {
                      id: "probe",
                      label: t("capture.probe"),
                      icon: RefreshCw,
                      iconClassName: refreshSpin.spinClassName,
                      onSelect: () => refreshSpin.trigger(probePaths),
                      disabled: paths.length === 0 || busy,
                      testId: "capture-probe",
                    },
                  ]
            }
          />
        </PageToolbar>

        {message ? <div className="wb-page__notice" data-testid="capture-message">{message}</div> : null}
        {resolving ? (
          <div className="wb-page__notice" role="status" aria-live="polite" data-testid="capture-resolving">
            {t("capture.parsing")}
          </div>
        ) : null}
        {error ? <ErrorLine message={error} /> : null}

        {tab === "link" ? (
          <>
            <PageSection title={t("capture.link.title")} testId="capture-link-section">
              <div className="wb-capture-link">
                <label className="wb-capture-link__field">
                  <span className="wb-field__label">{t("capture.link.label")}</span>
                  <input
                    className="wb-input"
                    data-testid="capture-url"
                    value={url}
                    placeholder={t("capture.link.placeholder")}
                    onChange={(event) => handleUrlChange(event.target.value)}
                    onPaste={handleUrlPaste}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Enter" && url.trim() && !busy) parse();
                    }}
                  />
                </label>
                <label className="wb-capture-link__quality">
                  {/* 提示挪到悬停：原来这一行灰字让两个字段不等高，输入框底边对不齐。 */}
                  <span className="wb-field__label" title={t("capture.quality.hint")}>{t("capture.quality")}</span>
                  <Select value={quality} onValueChange={setQuality} options={QUALITY_OPTIONS.map((value) => ({ value, label: value }))} ariaLabel={t("capture.quality")} triggerTestId="capture-quality" />
                </label>
              </div>
            </PageSection>

            {/* 还没解析出结果时整块不渲染：一个空表头 + 一行「解析后显示」是纯占位。 */}
            {resolved ? (
            <PageSection title={t("capture.result.title")} testId="capture-result-section">
              {videos.some((item) => item.subtitlesAutoOnly) ? (
                <div className="wb-page__notice" data-testid="capture-youtube-auto-hint">
                  <span>{t("capture.youtube.autoOnly")}</span>
                  <label className="wb-check">
                    <input type="checkbox" checked={useAutoSubtitle} onChange={(event) => setUseAutoSubtitle(event.target.checked)} data-testid="capture-youtube-use-auto" />
                    <span>{t("capture.youtube.useAuto")}</span>
                  </label>
                </div>
              ) : null}
              <table className="wb-table wb-table--capture" data-testid="capture-result-table">
                  <thead>
                    <tr>
                      <th className="wb-table__check">
                        <input
                          type="checkbox"
                          aria-label={t("capture.result.selectAll")}
                          checked={videos.length > 0 && selected.size === videos.length}
                          onChange={(event) => setSelected(event.target.checked ? new Set(videos.map((item) => item.key)) : new Set())}
                        />
                      </th>
                      <th>{t("capture.col.title")}</th>
                      <th>{t("capture.col.bvid")}</th>
                      <th>{t("capture.col.duration")}</th>
                      <th>{t("capture.col.status")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {videos.map((item) => (
                      <tr key={item.key}>
                        <td className="wb-table__check">
                          <input
                            type="checkbox"
                            aria-label={item.title}
                            checked={selected.has(item.key)}
                            onChange={(event) => {
                              setSelected((current) => {
                                const next = new Set(current);
                                if (event.target.checked) next.add(item.key);
                                else next.delete(item.key);
                                return next;
                              });
                            }}
                          />
                        </td>
                        <td title={item.title + (item.partTitle ? " · " + item.partTitle : "")}>{item.title}{item.partTitle ? <span className="wb-table__sub"> · {item.partTitle}</span> : null}</td>
                        <td className="wb-mono" title={item.sourceUrl || undefined}>{item.bvid || item.externalId || "—"}</td>
                        <td className="wb-mono">{formatMs(item.durationMs)}</td>
                        <td><span className="wb-status-pill" data-tone="ok">{t("capture.status.ready")}</span></td>
                      </tr>
                    ))}
                  </tbody>
              </table>
            </PageSection>
            ) : null}
          </>
        ) : (
          <>
            <PageSection title={t("capture.local.title")} testId="capture-local-section">
              <div className="wb-capture-paths">
                <ul className="wb-path-list" data-testid="capture-path-list">
                  {paths.map((path) => (
                    <li key={path} className="wb-path-list__item">
                      <span className="wb-mono" title={path}>{truncatePathMiddle(path, 72)}</span>
                      <button type="button" className="wb-icon-btn" aria-label={t("capture.remove")} title={t("capture.remove")} onClick={() => setPaths((current) => current.filter((item) => item !== path))}>
                        <Trash2 size={13} />
                      </button>
                    </li>
                  ))}
                  {paths.length === 0 ? <li className="wb-page__empty-inline">{t("capture.local.empty")}</li> : null}
                </ul>
                <label className="wb-check">
                  <input type="checkbox" checked={recursive} onChange={(event) => setRecursive(event.target.checked)} />
                  <span>{t("capture.local.recursive")}</span>
                </label>
              </div>
            </PageSection>

            <PageSection title={t("capture.probe.title")} info={t("capture.probe.hint")} testId="capture-probe-section">
              {probeRows.length === 0 ? <div className="wb-page__empty-inline">{t("capture.probe.empty")}</div> : (
                <table className="wb-table">
                  <thead><tr><th>{t("capture.col.name")}</th><th>{t("capture.col.kind")}</th><th>{t("capture.col.size")}</th></tr></thead>
                  <tbody>
                    {probeRows.map((row, index) => (
                      <tr key={pickString(row, ["path"]) || String(index)}>
                        <td title={pickString(row, ["path"])}>{pickString(row, ["name"]) || truncatePathMiddle(pickString(row, ["path"]), 72)}</td>
                        <td>{pickString(row, ["kind"]) || "—"}</td>
                        <td className="wb-mono">{formatBytes(pickNumber(row, ["size"]))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </PageSection>
          </>
        )}

        {/* 采集设置排在链接 / 本地导入卡片之后：用户进采集页第一件事是贴链接或选文件，
            不是先读一遍处理模式与输出目录。 */}
        {/* 处理模式 / 输出目录 / 待合并区是两条入口共用的：切 Tab 不丢状态。 */}
        <CaptureModeBar
          modes={modes}
          modeId={modeId}
          modesLoading={modesLoading}
          modeError={modeError}
          modeDirty={modeDirty}
          summary={modeSummary()}
          onSelectMode={selectMode}
          onConfigure={() => {
            setDialogFeedback(null);
            setEditorIntent("edit");
            setEditorOpen(true);
          }}
          onCreateMode={() => {
            setDialogFeedback(null);
            setEditorIntent("create");
            setEditorOpen(true);
          }}
          onReload={() => void loadAll()}
        >
          <CaptureOutDirBar outDir={outDir} busy={busy} onPick={pickOutDir} onReset={resetOutDir} />
        </CaptureModeBar>

        <PendingMergeSection
          visible={mergeVisible}
          segments={mergeSegments}
          mode={mergeMode}
          title={mergeTitle}
          preflight={preflight}
          preflightBusy={preflightBusy}
          preflightError={preflightError}
          busy={busy}
          hasPendingId={Boolean(mergePendingId)}
          focusPendingId={focusPendingId}
          highlighted={mergeHighlighted}
          sectionRef={mergeSectionRef}
          onAddLocal={addLocalSegments}
          onMove={moveMergeSegment}
          onReorder={setMergeSegments}
          onRemove={removeMergeSegment}
          onModeChange={handleMergeModeChange}
          onTitleChange={setMergeTitle}
          onConfirm={confirmMerge}
          onCancel={cancelMerge}
        />

        <RecentDownloadsSection
          rows={recentRows}
          jobs={recentJobs}
          backends={backends}
          loading={recentLoading}
          busyId={recentBusyId}
          onRetry={retryFailed}
          onRefresh={() => void refreshRecent(true)}
          onRunMode={openRunMode}
        />

        <ModeConfigDialog
          open={editorOpen}
          onOpenChange={setEditorOpen}
          intent={editorIntent}
          steps={steps}
          modules={modules}
          roles={roles}
          groups={groups}
          styles={styles}
          models={models}
          engines={engines}
          exportPresets={exportPresets}
          onExportPresetsChange={setExportPresets}
          currentMode={currentMode}
          dirty={modeDirty}
          busy={busy}
          onStepsChange={handleStepsChange}
          onSave={saveMode}
          onSaveAs={saveAsMode}
          onCreate={createMode}
          onDelete={deleteMode}
          onReset={resetMode}
          feedback={dialogFeedback}
          onFeedbackClear={() => setDialogFeedback(null)}
          onNotice={(text) => setMessage(text)}
        />

        <RunModeDialog
          open={runModeOpen}
          onOpenChange={setRunModeOpen}
          projectIds={runModeIds}
          onStarted={handleRunModeStarted}
        />
      </PageFrame>
    </DropZone>
  );
}
