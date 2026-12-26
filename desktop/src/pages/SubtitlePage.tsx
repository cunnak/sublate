/**
 * SubtitlePage.tsx —— 字幕台（M6-1 / Sublate Parity 批次 2 重做）。
 * ---------------------------------------------------------------------------
 * 三件事在这一版被拆开：
 *   ① 行表编辑不再压字段 —— 段对象带着 raw 原样进出（subtitle-logic 的
 *      toEditableSegment / serializeSegment），words / key 这些后端字段不会被
 *      前端表格「顺手」丢掉；
 *   ② 语义编辑（切 / 并 / 删 / 平移 / 替换）走 subtitle.op，断句改用播放头位置；
 *   ③ 优化 / 翻译 / 断句都是「起任务 → 复核 → 应用」，各自有自己的复核面板。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Languages,
  ListTree,
  Mic,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Replace,
  Save,
  Scissors,
  Sparkles,
  Trash2,
} from "lucide-react";

import { DropZone, type DropHandled } from "../components/DropZone";
import { Icon } from "../components/ui/Icon";
import { Select } from "../components/ui/Select";
import { Popover } from "../components/ui/Popover";
import { t, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { recordSubtitleSnapshotCommand } from "../history/store";
import { registerCommandRunner } from "../keymap/store";
import { HistoryPanel } from "../panels/HistoryPanel";
import { VideoPlayer, type VideoSeekRequest } from "../components/VideoPlayer";
import { findActiveSubtitle } from "../components/video-player-logic";
import { TimelinePanel } from "../panels/TimelinePanel";
import { useActiveProject } from "../workspace/active-project";
import { pathBasename } from "../../shared/path-utils";
import {
  asRecord,
  asRows,
  ErrorLine,
  formatTime,
  PageFrame,
  PageSection,
  PageToolbar,
  pickNumber,
  pickString,
  useAsyncData,
  type Obj,
} from "./business-shared";
import {
  collectQcKinds,
  filterQcIssues,
  hasUnalignedWordsFlag,
  isUnalignedWordsIssue,
  parseSubtitleQc,
  qcKindMeta,
  qcLevelTone,
  qcSegmentIdsForKind,
  resolveMergePair,
  resolveSplitAtMs,
  serializeSegment,
  toEditableSegment,
} from "./subtitle-logic";
import {
  applyIfLatestDrop,
  beginDropRequest,
  buildSubtitleLightParams,
  droppedSubtitlePaths,
  firstDroppedSubtitlePath,
  readSubtitlePrepared,
  shouldReloadAfterSubtitleDrop,
  subtitleDropTitle,
} from "./subtitle-drop";
import { TranscribeDialog } from "./subtitle/TranscribeDialog";
import { FindReplaceBar } from "./subtitle/FindReplaceBar";
import { SubtitleExportSection } from "./subtitle/SubtitleExportSection";
import {
  OPTIMIZE_AFTER_KEYS,
  OptimizeReviewPanel,
  readCount,
  readReviewRows,
  readWarnings,
} from "./subtitle/OptimizeReviewPanel";
import { TranslateReviewPanel, readTranslateRows } from "./subtitle/TranslateReviewPanel";
import { SplitReviewPanel, readSplitOutcome, type SplitOutcome } from "./subtitle/SplitReviewPanel";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";

type EditableRow = ReturnType<typeof toEditableSegment>;

/**
 * target 与 layout 都必须是**后端枚举的字面量**，前端不许自造词。
 *   target："" / "auto" 由源语言决定（service.subtitle_translate 的默认值就是 auto）；
 *   layout：video_workbench/config.py 的 BILINGUAL_MODES，只有这四个，
 *           早先这里写成 target_top / target_only 是自造词，后端一律按 VALIDATION 拒。
 */
const TARGETS = [
  { value: "auto", labelKey: "subtitle.target.auto" },
  { value: "zh", labelKey: "subtitle.target.zh" },
  { value: "en", labelKey: "subtitle.target.en" },
  { value: "ja", labelKey: "subtitle.target.ja" },
] as const;

const LAYOUTS = [
  { value: "original_top", labelKey: "subtitle.layout.originalTop" },
  { value: "translated_top", labelKey: "subtitle.layout.translatedTop" },
  { value: "original_only", labelKey: "subtitle.layout.originalOnly" },
  { value: "translated_only", labelKey: "subtitle.layout.translatedOnly" },
] as const;

/**
 * subtitle.translate 的 mode 只有两档（后端 subtitle_translate 的 mode 参数）：
 * standard 直译、reflect 先理解再翻。写死成字面量，别让界面自造第三档。
 */
const TRANSLATE_MODES = [
  { value: "standard", labelKey: "subtitle.translate.mode.standard" },
  { value: "reflect", labelKey: "subtitle.translate.mode.reflect" },
] as const;

/** 任务终态：到这里就停止轮询。名字与后端 job 状态逐字对齐。 */
const TERMINAL_JOB_STATUSES = new Set([
  "succeeded",
  "failed",
  "canceled",
  "cancelled",
  "interrupted",
  "skipped",
]);

const AUTOSAVE_DELAY_MS = 700;

/**
 * 行级操作 → 历史面板标题。键必须写死成字面量：t() 的入参是 I18nKey 联合类型，
 * 拼字符串会让 tsc 认为它是任意 string 而报错。
 */
const OP_HISTORY_LABELS: Record<string, I18nKey> = {
  update: "subtitle.history.insert",
  split: "subtitle.history.split",
  merge: "subtitle.history.merge",
  shift: "subtitle.history.shift",
  replace: "subtitle.history.replace",
  delete: "subtitle.history.delete",
  insert: "subtitle.history.insert",
};

const QC_LEVEL_KEYS = {
  error: "subtitle.qc.level.error",
  warn: "subtitle.qc.level.warn",
  info: "subtitle.qc.level.info",
} as const;

/** 行投影：id 缺失时补一个稳定占位，其余字段一律交给纯逻辑层保留。 */
function toRows(payload: unknown): EditableRow[] {
  return asRows(payload).map((row, index) => {
    const record = asRecord(row);
    const id = pickString(record, ["id"]);
    return toEditableSegment(id ? record : { ...record, id: "seg_" + String(index) });
  });
}

export function shouldFlushSubtitleScope(input: {
  closingProjectId: string;
  ownerProjectId: string;
  dirty: boolean;
}): boolean {
  return Boolean(input.closingProjectId) && input.dirty && input.ownerProjectId === input.closingProjectId;
}

export function shouldClearAutosaveDirty(input: {
  sentSeq: number;
  currentSeq: number;
  sentProjectId: string;
  currentProjectId: string;
}): boolean {
  return input.sentSeq === input.currentSeq && input.sentProjectId === input.currentProjectId;
}

export function isSameSubtitleProject(
  eventProjectId: unknown,
  currentProjectId: string,
): boolean {
  return (
    typeof eventProjectId === "string" &&
    eventProjectId.length > 0 &&
    Boolean(currentProjectId) &&
    eventProjectId === currentProjectId
  );
}

export function SubtitlePage(): ReactNode {
  const { project, select, refresh } = useActiveProject();
  const projectId = project?.id ?? "";
  const [segments, setSegments] = useState<EditableRow[]>([]);
  /** 全站共享的刷新旋转：两个 subtitle-refresh 入口（更多菜单 / 工具栏）共用一个状态。 */
  const refreshSpin = useRefreshSpin();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<string>("");
  const [target, setTarget] = useState<string>("zh");
  const [layout, setLayout] = useState<string>("original_top");
  const [shiftMs, setShiftMs] = useState<number>(0);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [currentMs, setCurrentMs] = useState<number>(0);
  const [seekRequest, setSeekRequest] = useState<VideoSeekRequest | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [dirty, setDirty] = useState<boolean>(false);
  const [qcExpanded, setQcExpanded] = useState<boolean>(false);
  /** 按 QC kind 筛选面板与行表；空串 = 全部。 */
  const [qcFilter, setQcFilter] = useState<string>("");
  const [transcribeOpen, setTranscribeOpen] = useState<boolean>(false);
  /* Batch C · C3：单层主操作条 + 可收起 Inspector 的三块 UI 开关。 */
  const [findOpen, setFindOpen] = useState<boolean>(false);
  /* 窄窗（< 1220）默认收起检查器：它在窄窗是覆盖浮层，默认开着会挡住主区。 */
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(
    () => (typeof window === "undefined" ? true : window.innerWidth >= 1220),
  );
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
  const [inspectorTab, setInspectorTab] = useState<"export" | "qc" | "history">("export");
  const [optimizeOutcome, setOptimizeOutcome] = useState<{
    jobId: string;
    rows: ReturnType<typeof readReviewRows>;
    failed: number;
    warnings: string[];
    autoApplied: number;
    mergedInto: number;
  } | null>(null);
  const [translateOutcome, setTranslateOutcome] = useState<{
    rows: ReturnType<typeof readTranslateRows>;
    target: string;
    layout: string;
  } | null>(null);
  const [splitOutcome, setSplitOutcome] = useState<SplitOutcome | null>(null);
  const [optimizeAutoApply, setOptimizeAutoApply] = useState<boolean>(false);
  const [optimizeContext, setOptimizeContext] = useState<string>("");
  const [translateMode, setTranslateMode] = useState<string>("standard");
  const [translateContext, setTranslateContext] = useState<string>("");
  /**
   * subtitle.get 回的两个「上次没走完的复核」摘要。它们只是摘要条 ——
   * 明细要点「载入明细」现去 job.get 取，别在首屏就拉两个大 job。
   */
  const [pendingOptimize, setPendingOptimize] = useState<Obj | null>(null);
  const [pendingSplit, setPendingSplit] = useState<Obj | null>(null);
  const seekSeqRef = useRef(0);
  const aliveRef = useRef(true);
  /**
   * 拖入字幕的请求代际号。连续拖两份时先发的慢请求可能后到，把新结果覆盖回旧值，
   * 所以每次拖放先领票，写回前再核票（见 subtitle-drop.ts）。
   */
  const dropSeqRef = useRef(0);
  /**
   * 拖放那一帧捕到的 projectId 会过期：RPC 在飞期间 ActiveProjectProvider 可能刚
   * 拉完 library.list（空串 → pj_1），或用户顶栏切了项目。闭包里比旧值会让
   * shouldReloadAfterSubtitleDrop 误判成「不是当前项目」而跳过 reload。
   * 所以判据一律现读 ref，不读闭包。
   */
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const segmentsRef = useRef<EditableRow[]>(segments);
  segmentsRef.current = segments;
  /**
   * dirty 的 ref 副本。卸载 flush 的 effect 若把 dirty 放进依赖数组，
   * save() 里 setDirty(false) 会让它「真 → 假」再触发一次，等于多存一遍。
   * 判据现读 ref，依赖只留 projectId。
   */
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const segmentsOwnerProjectIdRef = useRef<string>("");
  const editSeqRef = useRef(0);

  /**
   * 卸载即作废在飞票号：切到别的阶段后 import/prepare 可能还在飞，返回时若票号
   * 仍是最新，applyIfLatestDrop 会放行 —— 那会在已卸载的页面里 select(...)，
   * 把用户当前正在看的全局激活项目劫持走。
   */
  useEffect(() => () => { dropSeqRef.current += 1; }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  /**
   * 切项目即清场：上一条项目留下的「已保存 N 段字幕」提示、报错、勾选与查找条
   * 都属于那个项目，留在新项目上会与下面的「这个项目还没有字幕」自相矛盾。
   */
  useEffect(() => {
    segmentsOwnerProjectIdRef.current = "";
    editSeqRef.current += 1;
    dirtyRef.current = false;
    setDirty(false);
    segmentsRef.current = [];
    setSegments([]);
    setOptimizeOutcome(null);
    setTranslateOutcome(null);
    setSplitOutcome(null);
    setPendingOptimize(null);
    setPendingSplit(null);
    setFilter("");
    setShiftMs(0);
    setMessage("");
    setError("");
    setSelected(new Set());
    setFindOpen(false);
    setQcFilter("");
    return () => {
      const closingProjectId = projectId;
      const ownerProjectId = segmentsOwnerProjectIdRef.current;
      const rowsSnapshot = segmentsRef.current.map(serializeSegment);
      const wasDirty = dirtyRef.current;
      editSeqRef.current += 1;
      dirtyRef.current = false;
      if (shouldFlushSubtitleScope({ closingProjectId, ownerProjectId, dirty: wasDirty })) {
        void callRawRpc("subtitle.save", {
          project_id: closingProjectId,
          segments: rowsSnapshot,
        }).catch(() => undefined);
      }
    };
  }, [projectId]);

  const state = useAsyncData(async () => {
    if (!projectId) return null;
    const raw = asRecord(await callRawRpc("subtitle.get", { project_id: projectId }));
    return raw;
  }, [projectId]);

  /**
   * 导出区的语言标记只能选「原文 + 已有翻译轨道」。轨道来自 subtitle.get 的
   * translations: [{language, status}]，这里只取语言码，状态与导出无关。
   * 必须声明在 state 之后：useMemo 的回调在本次 render 里就跑，早声明会撞 TDZ。
   */
  const translationLangs = useMemo(() => {
    const raw = asRows(asRecord(state.data).translations);
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of raw) {
      const code = pickString(asRecord(item), ["language", "lang"]).trim();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      list.push(code);
    }
    return list;
  }, [state.data]);

  useEffect(() => {
    const raw = state.data;
    if (!raw) {
      segmentsOwnerProjectIdRef.current = "";
      segmentsRef.current = [];
      setSegments([]);
      setPendingOptimize(null);
      setPendingSplit(null);
      return;
    }
    if (!(dirtyRef.current && segmentsOwnerProjectIdRef.current === projectId)) {
      const nextRows = toRows(raw.segments);
      segmentsRef.current = nextRows;
      segmentsOwnerProjectIdRef.current = projectId;
      dirtyRef.current = false;
      setSegments(nextRows);
      setDirty(false);
    }
    /**
     * 上次没走完的复核要能捡回来：subtitle.get 会回 pending_optimize /
     * pending_split 两份摘要，只在首屏还原成摘要条（点「载入明细」才去
     * job.get 拉全量）。否则用户关了页面回来，模型已经白烧过一轮，
     * 结果却只剩库里那几条没应用的改动。
     */
    const pendingOpt = asRecord(raw.pending_optimize);
    setPendingOptimize(Object.keys(pendingOpt).length ? pendingOpt : null);
    const pendingSp = asRecord(raw.pending_split);
    setPendingSplit(Object.keys(pendingSp).length ? pendingSp : null);
  }, [state.data, projectId]);

  /** 断句 / 优化 / 平移之后，撤销栈与行表要一起更新 —— 只认后端派发的那一个事件。 */
  useEffect(() => {
    const onChanged = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: unknown; project_id?: unknown }>).detail;
      const eventProjectId = detail?.projectId ?? detail?.project_id;
      if (eventProjectId !== undefined && !isSameSubtitleProject(eventProjectId, projectIdRef.current)) {
        return;
      }
      if (dirtyRef.current) return;
      state.reload();
    };
    window.addEventListener("wb:subtitle:changed", onChanged as EventListener);
    return () => window.removeEventListener("wb:subtitle:changed", onChanged as EventListener);
  }, [state]);

  /**
   * 转录任务结束后自动刷新字幕表。
   * ---------------------------------------------------------------
   * job.finished 是**桥事件**（main → preload 的 wb:event → onEvent），
   * 不是 DOM CustomEvent：早先这里挂 window.addEventListener("job.finished")
   * 永远收不到，转录跑完页面停在空表上。
   * 判据按 bridge 的既有消费口径来（见 SummaryPage / JobsPanel）：
   *   ① payload.job 存在就用它，否则退回扁平 payload（关停竞态时 job 可能是 {}）；
   *   ② 只认 type === "transcribe"；
   *   ③ 终态才刷新，running/queued 不刷。
   */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      if (String(event.name) !== "job.finished") return;
      const payload = asRecord(event.payload);
      const nested = asRecord(payload.job);
      const job = Object.keys(nested).length ? nested : payload;
      if (pickString(job, ["type"]) !== "transcribe") return;
      const status = pickString(job, ["status"]).toLowerCase();
      if (status && !TERMINAL_JOB_STATUSES.has(status)) return;
      const jobProject = pickString(job, ["project_id", "projectId"]) || pickString(payload, ["project_id", "projectId"]);
      if (!isSameSubtitleProject(jobProject, projectIdRef.current)) return;
      if (!dirtyRef.current) state.reload();
      refresh();
    });
    return () => {
      if (typeof off === "function") off();
    };
    // state.reload / refresh 每次渲染都是新引用，放进依赖会把订阅反复拆装。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  /**
   * library.changed 同理走桥事件；后端在 rollback / 优化应用等路径上只发它。
   * 只认自己这个 project，别人的库变化不该刷新本页。
   */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      if (String(event.name) !== "library.changed") return;
      const payload = asRecord(event.payload);
      const changed = pickString(payload, ["project_id", "projectId"]);
      if (!isSameSubtitleProject(changed, projectIdRef.current)) return;
      if (!dirtyRef.current) state.reload();
    });
    return () => {
      if (typeof off === "function") off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const issues = useMemo(() => parseSubtitleQc(state.data?.qc), [state.data]);
  const qcKinds = useMemo(() => collectQcKinds(issues), [issues]);
  const filteredIssues = useMemo(() => filterQcIssues(issues, qcFilter), [issues, qcFilter]);
  /** 选中某个 QC kind 时行表只留命中的段；「全部」时返回 null（不过滤）。 */
  const qcFilterIds = useMemo(() => {
    if (!qcFilter) return null;
    return new Set(qcSegmentIdsForKind(issues, qcFilter));
  }, [issues, qcFilter]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return segments
      .map((segment, fullIndex) => ({ segment, fullIndex }))
      .filter((item) => !needle || item.segment.text.toLowerCase().includes(needle))
      .filter((item) => !qcFilterIds || qcFilterIds.has(item.segment.id));
  }, [segments, filter, qcFilterIds]);

  const stats = asRecord(state.data?.stats);
  const sourcePath = pickString(asRecord(state.data), ["source_path"]);
  const durationMs =
    pickNumber(asRecord(state.data), ["duration_ms"]) ??
    Math.round((project?.durationSec ?? 0) * 1000);
  const activeSegment = useMemo(
    () => findActiveSubtitle(segments, currentMs),
    [segments, currentMs],
  );

  const seekToSegment = (segment: { startMs: number }): void => {
    seekSeqRef.current += 1;
    setSeekRequest({ ms: segment.startMs, seq: seekSeqRef.current });
  };

  const run = async (
    task: () => Promise<string>,
    options?: { reload?: boolean },
  ): Promise<void> => {
    const ownerProjectId = projectIdRef.current;
    setError("");
    setMessage("");
    try {
      const text = await task();
      if (aliveRef.current && projectIdRef.current === ownerProjectId) {
        setMessage(text);
        if (options?.reload !== false) state.reload();
      }
    } catch (caught) {
      if (aliveRef.current && projectIdRef.current === ownerProjectId) {
        setError(resolveUnknownError(caught));
      }
    }
  };

  /** 轮询到终态；超时不算成功，返回空对象由调用方按「没有结果」处理。 */
  const waitJob = useCallback(async (jobId: string, ownerProjectId = projectIdRef.current): Promise<Obj> => {
    if (!jobId) return {};
    for (let attempt = 0; attempt < 240; attempt += 1) {
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return {};
      const raw = asRecord(await callRawRpc("job.get", { id: jobId }));
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return {};
      const status = pickString(raw, ["status"]).toLowerCase();
      if (TERMINAL_JOB_STATUSES.has(status)) {
        const result = asRecord(raw.result);
        return Object.keys(result).length ? result : raw;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return {};
  }, []);

  const flushDirtyNow = useCallback(async (): Promise<void> => {
    const ownerProjectId = projectIdRef.current;
    if (
      !ownerProjectId ||
      !dirtyRef.current ||
      segmentsOwnerProjectIdRef.current !== ownerProjectId
    ) {
      return;
    }
    const sentSeq = editSeqRef.current;
    const rows = segmentsRef.current.map(serializeSegment);
    try {
      await callRawRpc("subtitle.save", { project_id: ownerProjectId, segments: rows });
    } catch (caught) {
      if (aliveRef.current && projectIdRef.current === ownerProjectId) {
        setError(resolveUnknownError(caught));
      }
      throw caught;
    }
    if (
      aliveRef.current &&
      shouldClearAutosaveDirty({
        sentSeq,
        currentSeq: editSeqRef.current,
        sentProjectId: ownerProjectId,
        currentProjectId: projectIdRef.current,
      })
    ) {
      dirtyRef.current = false;
      setDirty(false);
    }
  }, []);

  const save = (): void => {
    void run(async () => {
      const ownerProjectId = projectId;
      const sentSeq = editSeqRef.current;
      const before = asRows(asRecord(state.data).segments).map((row) => ({ ...row }));
      const after = segmentsRef.current.map(serializeSegment);
      const raw = asRecord(
        await callRawRpc("subtitle.save", { project_id: ownerProjectId, segments: after }),
      );
      recordSubtitleSnapshotCommand({
        projectId: ownerProjectId,
        label: t("subtitle.save"),
        summary: t("subtitle.history.summary", { before: before.length, after: after.length }),
        before,
        after,
      });
      if (
        aliveRef.current &&
        shouldClearAutosaveDirty({
          sentSeq,
          currentSeq: editSeqRef.current,
          sentProjectId: ownerProjectId,
          currentProjectId: projectIdRef.current,
        })
      ) {
        dirtyRef.current = false;
        setDirty(false);
      }
      const savedCount = pickNumber(raw, ["count"]) ?? after.length;
      return t(savedCount === 1 ? "subtitle.save.done.one" : "subtitle.save.done", { count: savedCount });
    }, { reload: false });
  };

  /**
   * 自动保存：只在有未落盘编辑时跑，且不写历史命令 —— 每敲一个字一条撤销记录
   * 会把历史面板灌满，用户真正想撤销的那次编辑反而找不到。
   */
  useEffect(() => {
    if (!dirty || !projectId || segmentsOwnerProjectIdRef.current !== projectId) return undefined;
    const timer = setTimeout(() => {
      const sentProjectId = projectId;
      const sentSeq = editSeqRef.current;
      const payload = segmentsRef.current.map(serializeSegment);
      void callRawRpc("subtitle.save", { project_id: sentProjectId, segments: payload })
        .then(() => {
          if (
            aliveRef.current &&
            shouldClearAutosaveDirty({
              sentSeq,
              currentSeq: editSeqRef.current,
              sentProjectId,
              currentProjectId: projectIdRef.current,
            })
          ) {
            dirtyRef.current = false;
            setDirty(false);
          }
        })
        .catch(() => undefined);
    }, AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [dirty, segments, projectId]);

  /**
   * 行级操作（split / merge / delete / shift / update / insert / replace）统一入口。
   * ---------------------------------------------------------------
   * 后端 subtitle.op 回的是**操作后的完整段表**，不是增量，所以撤销快照只能由
   * 调用方自己拍：before 取操作前的原始段，after 取返回值里的 segments。
   * 早先这里既没拍 before 也没记历史，切/并/删在 HistoryPanel 里一条都不出现，
   * 用户按 Ctrl+Z 只能撤到「上一次手动保存」，看起来像撤销坏了。
   */
  const op = (name: string, extra: Obj): void => {
    void run(async () => {
      await flushDirtyNow();
      const ownerProjectId = projectIdRef.current;
      if (!ownerProjectId) return "";
      const before = segmentsRef.current.map(serializeSegment);
      const raw = asRecord(
        await callRawRpc("subtitle.op", { project_id: ownerProjectId, op: name, ...extra }),
      );
      const afterRaw = asRows(raw.segments);
      const after = afterRaw.length ? afterRaw.map((row) => ({ ...row })) : null;
      if (after) {
        recordSubtitleSnapshotCommand({
          projectId: ownerProjectId,
          label: t(OP_HISTORY_LABELS[name] ?? "subtitle.op.done"),
          summary: t("subtitle.history.summary", { before: before.length, after: after.length }),
          before,
          after,
        });
      }
      return t("subtitle.op.done");
    });
  };

  const mergeAt = (fullIndex: number): void => {
    // 合并必须按「整表下标」算相邻：可见列表过滤过，用可见下标会并错行。
    const pair = resolveMergePair(segments, fullIndex);
    if (!pair.ok) {
      setError(t("subtitle.merge.outOfRange"));
      return;
    }
    op("merge", { segment_ids: [pair.first.id, pair.second.id] });
  };

  const splitAtPlayhead = (segment: EditableRow): void => {
    // 切点取播放头（夹在段内），不取段中点 —— 用户是按着耳朵找气口的。
    const at = resolveSplitAtMs(segment.startMs, segment.endMs, currentMs, 80);
    op("split", { segment_id: segment.id, at_ms: at });
  };

  /**
   * #9 字幕台快捷键（D7 焦点隔离）。
   * -----------------------------------------------------------------
   * 不在本页挂 keydown：Keymap 引擎已经在 window 的 capture 阶段分发过一次，
   * 页面再挂一份就会同一次按键处理两遍（M4 的 Ctrl+Shift+P 就是这么坏的）。
   * 这里只做「命令 ID → 动作」的映射，焦点隔离由引擎的 isFocusIsolated 负责：
   * 输入框聚焦时裸键 Space/S/M 被挡，带 Ctrl 的 Ctrl+S / Ctrl+F 照常通过。
   *
   * 用 ref 保存最新实现，避免把 segments/selected 挂进 keymap store 的模块级
   * 注册表（那会让注册表持有整页状态）。
   */
  const subtitleCommandRef = useRef<(commandId: string) => boolean>(() => false);
  subtitleCommandRef.current = (commandId: string): boolean => {
    const indexOf = (id: string): number => segments.findIndex((item) => item.id === id);
    /** 当前要操作的段：单选优先，否则用播放头所在段。 */
    const focused = (): EditableRow | null => {
      if (selected.size === 1) {
        const only = Array.from(selected)[0];
        return segments.find((item) => item.id === only) ?? null;
      }
      return activeSegment ?? null;
    };
    if (commandId === "subtitle.save") {
      save();
      return true;
    }
    if (commandId === "subtitle.findReplace") {
      // 查找栏受 findOpen 门控：先展开，再等它挂载后聚焦并全选。
      setFindOpen(true);
      const focus = (attempt: number): void => {
        const node = document.querySelector<HTMLInputElement>('[data-testid="subtitle-find-pattern"]');
        if (node) {
          node.focus();
          node.select();
          return;
        }
        // 挂载可能晚于下一拍：最多再等 20 次（每次 16ms），不无限轮询。
        // 用 setTimeout 而不是 rAF——窗口失焦时 rAF 会被节流到不触发。
        if (attempt < 20) window.setTimeout(() => focus(attempt + 1), 16);
      };
      window.setTimeout(() => focus(0), 0);
      return true;
    }
    if (commandId === "subtitle.splitAtPlayhead") {
      const target = focused();
      if (!target) return true;
      splitAtPlayhead(target);
      return true;
    }
    if (commandId === "subtitle.mergeSelected") {
      if (selected.size >= 2) {
        op("merge", { segment_ids: Array.from(selected) });
        return true;
      }
      const target = focused();
      const at = target ? indexOf(target.id) : -1;
      if (at >= 0) mergeAt(at);
      return true;
    }
    if (commandId === "subtitle.selectPrev" || commandId === "subtitle.selectNext") {
      const step = commandId === "subtitle.selectPrev" ? -1 : 1;
      const target = focused();
      const at = target ? indexOf(target.id) : -1;
      // 没有当前段时：下一句从第一段起，上一句从最后一段起。
      const next =
        at < 0
          ? step > 0
            ? segments[0]
            : segments[segments.length - 1]
          : segments[Math.min(segments.length - 1, Math.max(0, at + step))];
      if (!next) return true;
      setSelected(new Set([next.id]));
      seekToSegment(next);
      return true;
    }
    return false;
  };

  useEffect(() => registerCommandRunner((commandId) => {
    subtitleCommandRef.current(commandId);
  }), []);

  const startOptimize = (retryJobId?: string): void => {
    const ownerProjectId = projectId;
    const selectedIds = Array.from(selected);
    void run(async () => {
      setBusy(true);
      try {
        const payload: Obj = {
          project_id: ownerProjectId,
          batch_size: 0,
          segment_ids: selectedIds,
          auto_apply: optimizeAutoApply,
        };
        if (optimizeContext.trim()) payload.extra_context = optimizeContext.trim();
        // retry_job_id 是后端认的「只重跑失败批」入口：带上它就不再按 segment_ids 全量重跑。
        // 必须显式判字符串：这个函数也挂在 Toolbar.onSelect 上，那里传进来的是事件对象，
        // 直接用真值判断会把事件对象当 retry_job_id 发给后端。
        if (typeof retryJobId === "string" && retryJobId.trim()) payload.retry_job_id = retryJobId.trim();
        const raw = asRecord(await callRawRpc("subtitle.optimize", payload));
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        const jobId = pickString(asRecord(raw.job), ["id"]);
        const result = await waitJob(jobId, ownerProjectId);
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        setOptimizeOutcome({
          jobId,
          rows: readReviewRows(result.changes, OPTIMIZE_AFTER_KEYS),
          failed: readCount(result, ["failed"]),
          warnings: readWarnings(result),
          autoApplied: readCount(result, ["auto_applied"]),
          mergedInto: readCount(result, ["merged_into"]),
        });
        return t("subtitle.optimize.started", { id: jobId });
      } finally {
        if (aliveRef.current && projectIdRef.current === ownerProjectId) setBusy(false);
      }
    });
  };

  const applyOptimize = (acceptedIds: string[], skipStale: boolean): void => {
    if (!optimizeOutcome) return;
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.optimize.apply", {
            project_id: projectId,
            job_id: optimizeOutcome.jobId,
            accepted_ids: acceptedIds,
            skip_stale: skipStale,
          }),
        );
        setOptimizeOutcome(null);
        // 后端返回的计数键是 applied（subtitle_optimize_apply 逐字返回），不是 count。
        return t("subtitle.optimize.applied", {
          count: pickNumber(raw, ["applied", "count"]) ?? acceptedIds.length,
        });
      } finally {
        setBusy(false);
      }
    });
  };

  const dismissOptimize = (): void => {
    if (!optimizeOutcome) return;
    void run(async () => {
      await callRawRpc("subtitle.optimize.dismiss", {
        project_id: projectId,
        job_id: optimizeOutcome.jobId,
      });
      setOptimizeOutcome(null);
      return t("subtitle.review.dismissed");
    });
  };

  /**
   * 打开翻译复核。先探草稿，别一上来就烧一遍模型：
   * subtitle.translation 回 { found, segments }，有草稿就直接进复核面板
   * （面板自己带「重新翻译」按钮）。这是 P0-2 的另一半 —— 早先只能从头跑。
   */
  const loadTranslationDraft = (chosenTarget: string): void => {
    const ownerProjectId = projectId;
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.translation", { project_id: ownerProjectId, target: chosenTarget }),
        );
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        const rows = readTranslateRows(raw);
        if (rows.length) {
          setTranslateOutcome({ rows, target: chosenTarget, layout });
          return t("subtitle.translate.draft", { count: rows.length });
        }
        return t("subtitle.translate.noDraft");
      } finally {
        setBusy(false);
      }
    });
  };

  const startTranslate = (): void => {
    const ownerProjectId = projectId;
    const chosenTarget = target;
    const chosenLayout = layout;
    void run(async () => {
      setBusy(true);
      try {
        const payload: Obj = {
          project_id: ownerProjectId,
          target: chosenTarget,
          layout: chosenLayout,
          batch_size: 0,
          segment_ids: Array.from(selected),
          mode: translateMode,
        };
        if (translateContext.trim()) payload.extra_context = translateContext.trim();
        const raw = asRecord(await callRawRpc("subtitle.translate", payload));
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        const jobId = pickString(asRecord(raw.job), ["id"]);
        await waitJob(jobId, ownerProjectId);
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        // 任务结果本身不带逐行译文，权威副本在 subtitle.translation 里。
        const rows = readTranslateRows(
          await callRawRpc("subtitle.translation", {
            project_id: ownerProjectId,
            target: chosenTarget,
          }),
        );
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        setTranslateOutcome({ rows, target: chosenTarget, layout: chosenLayout });
        return t("subtitle.translate.started", { id: jobId });
      } finally {
        if (aliveRef.current && projectIdRef.current === ownerProjectId) setBusy(false);
      }
    });
  };

  const applyTranslate = (
    acceptedIds: string[],
    overrides: Record<string, string>,
    chosenLayout: string,
  ): void => {
    const outcome = translateOutcome;
    if (!outcome) return;
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.translation.apply", {
            project_id: projectId,
            target: outcome.target,
            layout: chosenLayout,
            accepted_ids: acceptedIds,
            overrides,
          }),
        );
        setTranslateOutcome(null);
        // subtitle_translation_apply 返回的计数键是 translated。
        return t("subtitle.translate.applied", {
          count: pickNumber(raw, ["translated", "count"]) ?? acceptedIds.length,
        });
      } finally {
        setBusy(false);
      }
    });
  };

  const startSplit = (allowNoWords?: string): void => {
    const ownerProjectId = projectId;
    void run(async () => {
      setBusy(true);
      try {
        const payload: Obj = {
          project_id: ownerProjectId,
          segment_ids: Array.from(selected),
        };
        if (allowNoWords) payload.allow_no_words = allowNoWords;
        const raw = asRecord(await callRawRpc("subtitle.split", payload));
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        const jobId = pickString(asRecord(raw.job), ["id"]);
        const result = await waitJob(jobId, ownerProjectId);
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        setSplitOutcome(readSplitOutcome({ ...result, job_id: jobId || pickString(result, ["job_id"]) }));
        return t("subtitle.split.started", { id: jobId });
      } finally {
        if (aliveRef.current && projectIdRef.current === ownerProjectId) setBusy(false);
      }
    });
  };

  const applySplit = (acceptedIds: string[]): void => {
    if (!splitOutcome) return;
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          // 后端 subtitle_split_apply 只要 segments 非空就用它，**不读 job_id 里的时间码**。
          // 早先这里发的是 {segment_id, text} —— 没有 start_ms / end_ms —— 时间轴被整体清零。
          // 有 job_id 就必须让后端自己从任务结果里取完整段（含时间码与 words）。
          await callRawRpc("subtitle.split.apply", {
            project_id: projectId,
            job_id: splitOutcome.jobId,
            accepted_ids: acceptedIds,
          }),
        );
        setSplitOutcome(null);
        setPendingSplit(null);
        return t("subtitle.split.applied", {
          count: pickNumber(raw, ["applied", "count"]) ?? acceptedIds.length,
        });
      } finally {
        setBusy(false);
      }
    });
  };

  const dismissSplit = (): void => {
    if (!splitOutcome) return;
    void run(async () => {
      await callRawRpc("subtitle.split.dismiss", {
        project_id: projectId,
        job_id: splitOutcome.jobId,
      });
      setSplitOutcome(null);
      setPendingSplit(null);
      return t("subtitle.review.dismissed");
    });
  };

  /**
   * 「载入明细」：首屏只拿摘要条，这里才去 job.get 拉全量结果。
   * 明细的键名与 startOptimize 里的一致（changes / failed / auto_applied / merged_into），
   * 因为两者读的是同一份 _pending_optimize_summary 背后的 job.result。
   */
  const loadOptimizeJob = (jobId: string): void => {
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(await callRawRpc("job.get", { id: jobId }));
        const result = asRecord(raw.result);
        const payload = Object.keys(result).length ? result : raw;
        setOptimizeOutcome({
          jobId,
          rows: readReviewRows(payload.changes, OPTIMIZE_AFTER_KEYS),
          failed: readCount(payload, ["failed"]),
          warnings: readWarnings(payload),
          autoApplied: readCount(payload, ["auto_applied"]),
          mergedInto: readCount(payload, ["merged_into"]),
        });
        return t("subtitle.pending.loaded");
      } finally {
        setBusy(false);
      }
    });
  };

  /** 摘要条上的「全部应用」= 空 accepted_ids（后端语义就是全收）。 */
  const applyPendingOptimize = (jobId: string): void => {
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.optimize.apply", {
            project_id: projectId,
            job_id: jobId,
            accepted_ids: [],
            skip_stale: true,
          }),
        );
        setPendingOptimize(null);
        setOptimizeOutcome((current) => (current?.jobId === jobId ? null : current));
        return t("subtitle.optimize.applied", { count: pickNumber(raw, ["applied", "count"]) ?? 0 });
      } finally {
        setBusy(false);
      }
    });
  };

  /** 断句摘要条上的「全部应用」：只传 project_id + job_id，由后端直接落库全量候选段并留快照。 */
  const applyPendingSplit = (jobId: string): void => {
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.split.apply", {
            project_id: projectId,
            job_id: jobId,
          }),
        );
        setPendingSplit(null);
        setSplitOutcome((current) => (current?.jobId === jobId ? null : current));
        return t("subtitle.split.applied", { count: pickNumber(raw, ["applied", "count"]) ?? 0 });
      } finally {
        setBusy(false);
      }
    });
  };

  const loadSplitJob = (jobId: string): void => {
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(await callRawRpc("job.get", { id: jobId }));
        const result = asRecord(raw.result);
        const payload = Object.keys(result).length ? result : raw;
        setSplitOutcome(readSplitOutcome({ ...payload, job_id: jobId }));
        return t("subtitle.pending.loaded");
      } finally {
        setBusy(false);
      }
    });
  };

  /** 丢弃一份没走完的复核：两个 dismiss RPC 的参数形状一致，按 kind 分派。 */
  const discardPending = (kind: "optimize" | "split", jobId: string): void => {
    void run(async () => {
      await callRawRpc(kind === "optimize" ? "subtitle.optimize.dismiss" : "subtitle.split.dismiss", {
        project_id: projectId,
        job_id: jobId,
      });
      if (kind === "optimize") {
        setPendingOptimize(null);
        setOptimizeOutcome((current) => (current?.jobId === jobId ? null : current));
      } else {
        setPendingSplit(null);
        setSplitOutcome((current) => (current?.jobId === jobId ? null : current));
      }
      return t("subtitle.review.dismissed");
    });
  };

  /**
   * 回滚上一次应用的快照。
   * ---------------------------------------------------------------
   * subtitle.rollback 的唯一参数叫 id，但它要的是 **projectId**，不是 jobId、
   * 也不是什么 opId（后端 subtitle_rollback(id) 拿 id 去 project 表里找项目，
   * 传 jobId 必然 NOT_FOUND「没有找到可回滚的版本」）。参数名与语义不一致，
   * 所以这里显式把 projectId 塞进去，注释留档免得下一个人再踩。
   */
  const rollback = (): void => {
    if (!projectId) return;
    void run(async () => {
      await callRawRpc("subtitle.rollback", { id: projectId });
      return t("subtitle.rollback.done");
    });
  };

  /**
   * 整窗拖入的一份字幕文件（D17.3 热修补）。
   *
   * 路径全部来自 fs.probe_drop（前端不判扩展名），所以这里只认 accepted 里的
   * path。没有可用路径时什么都不做：不发 RPC、不切项目、不清当前字幕表 ——
   * 拖错一个文件不该把用户手上的字幕清空。
   */
  const onSubtitleDrop = (handled: DropHandled): void => {
    const dropped = droppedSubtitlePaths(handled);
    const path = firstDroppedSubtitlePath(handled);
    const params = buildSubtitleLightParams(path);
    if (!params) return;
    // 本页一次只 prepare 一份（后端语义是「一份字幕 → 一个项目」）。拖入多份时
    // 必须把「只处理了第一份」写进提示，否则整窗层那句「已导入 N 个文件」会让人
    // 以为另外几份也进了字幕台。
    const droppedTotal = dropped.length;
    // 后端 title 可能为空：那时用本次拖入首条文件自己的名字兜底（pathBasename 走
    // shared/path-utils.ts，不手切分隔符 —— 预埋 3）。
    const droppedName =
      String(handled?.filtered?.accepted?.find((file) => String(file?.name ?? "").trim())?.name ?? "").trim() ||
      pathBasename(path);

    const request = beginDropRequest(dropSeqRef.current);
    dropSeqRef.current = request.seq;
    setMessage(t("subtitle.drop.loading"));
    setError("");

    void callRawRpc("summary.light.prepare", params)
      .then((raw) => {
        const prepared = readSubtitlePrepared(raw);
        if (!prepared) {
          applyIfLatestDrop(request, dropSeqRef.current, t("subtitle.drop.noProject"), (text) => {
            setMessage("");
            setError(text);
          });
          return;
        }
        applyIfLatestDrop(request, dropSeqRef.current, prepared, (value) => {
          select(value.projectId);
          refresh();
          // 现读 ref：闭包里的 projectId 是拖放那一帧的，可能在 RPC 在飞期间已经变了
          if (shouldReloadAfterSubtitleDrop(value.projectId, projectIdRef.current)) state.reload();
          setError("");
          // 标题兜底用拖入文件自己的名字（后端 title 为空时），不借用 clip.untitled
          const title = subtitleDropTitle(value, droppedName) || t("subtitle.drop.untitled");
          setMessage(
            droppedTotal > 1
              ? t("subtitle.drop.loadedMulti", { title, count: value.segments, total: droppedTotal })
              : t("subtitle.drop.loaded", { title, count: value.segments }),
          );
        });
      })
      .catch((caught: unknown) => {
        applyIfLatestDrop(request, dropSeqRef.current, resolveUnknownError(caught), (text) => {
          setMessage("");
          setError(t("subtitle.drop.failed", { message: text }));
        });
      });
  };

  if (!projectId) {
    return (
      <DropZone stage="subtitle" onFiles={onSubtitleDrop} testId="subtitle-dropzone">
        <PageFrame testId="subtitle-page">
          <div className="wb-page__empty-inline" data-testid="subtitle-empty">{t("page.noProject")}</div>
          {message ? <div className="wb-page__notice" data-testid="subtitle-message">{message}</div> : null}
          {error ? <ErrorLine message={error} /> : null}
          <div className="wb-subtitle-hint">{t("subtitle.empty.hint")}</div>
        </PageFrame>
      </DropZone>
    );
  }

  const allChecked = selected.size > 0 && selected.size === segments.length;
  /** Batch C · C3 空字幕态减法的唯一判据：没有段就只剩「立即转录」这一件事。 */
  const hasSegments = segments.length > 0;
  const transcribeTargets = [
    {
      id: projectId,
      title: project?.title ?? "",
      hasTranscript: segments.length > 0,
    },
  ];

  return (
    <DropZone stage="subtitle" onFiles={onSubtitleDrop} testId="subtitle-dropzone">
    <PageFrame testId="subtitle-page" className="wb-page--subtitle wb-page--fixed">
      {/* Batch C · C3：单层主操作条。左侧搜索 + 统计摘要，右侧全部收口。 */}
      {hasSegments ? (
        <div className="wb-page__toolbar wb-page__toolbar--dense" role="toolbar" aria-label={t("subtitle.toolbar.label")} data-testid="subtitle-toolbar">
          <input className="wb-input wb-input--search" data-testid="subtitle-search" value={filter} placeholder={t("subtitle.search.placeholder")} onChange={(event) => setFilter(event.target.value)} />
          {/* 统计是中性事实：12px 灰字纯文本，不再占一颗带底色带描边的胶囊。 */}
          <span className="wb-page__stat" data-testid="subtitle-stats">
            {t(segments.length === 1 ? "subtitle.stats.one" : "subtitle.stats", {
              count: segments.length,
              // 后端没给 chars、或本地改过文本后它过期时，回退实时字数，不显示 0 字。
              chars:
                pickNumber(stats, ["chars"]) ||
                segments.reduce((total, segment) => total + segment.text.length, 0),
            })}
          </span>
          <span className="wb-page__spacer" />
          <button
            type="button"
            className="wb-button wb-button--ghost"
            aria-pressed={findOpen}
            disabled={busy}
            data-testid="subtitle-find-toggle"
            onClick={() => setFindOpen((current) => !current)}
          >
            <Icon icon={Replace} size={15} />
            <span>{t("subtitle.findReplace.toggle")}</span>
          </button>
          <Popover
            align="end"
            triggerTestId="subtitle-optimize-trigger"
            contentTestId="subtitle-optimize-popover"
            contentClassName="wb-sub-popover"
            trigger={
              <button type="button" className="wb-button wb-button--ghost" disabled={busy}>
                <Icon icon={Sparkles} size={15} />
                <span>{t("subtitle.optimize")}</span>
                <Icon icon={ChevronDown} size={13} />
              </button>
            }
          >
            <div className="wb-sub-popover__title">{t("subtitle.popover.optimize")}</div>
            <label className="wb-field wb-field--inline wb-field--grow">
              <span className="wb-field__label">{t("subtitle.optimize.extraContext")}</span>
              <input
                className="wb-input"
                value={optimizeContext}
                placeholder={t("subtitle.optimize.extraContext.placeholder")}
                onChange={(event) => setOptimizeContext(event.target.value)}
                data-testid="subtitle-optimize-context"
              />
            </label>
            <label className="wb-check wb-check--inline">
              <input
                type="checkbox"
                checked={optimizeAutoApply}
                onChange={(event) => setOptimizeAutoApply(event.target.checked)}
                data-testid="subtitle-optimize-auto"
              />
              <span>{t("subtitle.optimize.autoApply")}</span>
            </label>
            <div className="wb-page__actions">
              <button
                type="button"
                className="wb-button wb-button--primary"
                disabled={busy}
                onClick={() => startOptimize()}
                data-testid="subtitle-optimize"
              >{t("subtitle.popover.run")}</button>
            </div>
          </Popover>
          <Popover
            align="end"
            triggerTestId="subtitle-translate-trigger"
            contentTestId="subtitle-translate-popover"
            contentClassName="wb-sub-popover"
            trigger={
              <button type="button" className="wb-button wb-button--ghost" disabled={busy}>
                <Icon icon={Languages} size={15} />
                <span>{t("subtitle.translate")}</span>
                <Icon icon={ChevronDown} size={13} />
              </button>
            }
          >
            <div className="wb-sub-popover__title">{t("subtitle.popover.translate")}</div>
            <label className="wb-field wb-field--inline">
              <span className="wb-field__label">{t("subtitle.target")}</span>
              <Select value={target} onValueChange={setTarget} options={TARGETS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("subtitle.target")} triggerTestId="subtitle-target" />
            </label>
            <label className="wb-field wb-field--inline">
              <span className="wb-field__label">{t("subtitle.layout")}</span>
              <Select value={layout} onValueChange={setLayout} options={LAYOUTS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("subtitle.layout")} triggerTestId="subtitle-layout" />
            </label>
            <label className="wb-field wb-field--inline">
              <span className="wb-field__label">{t("subtitle.translate.mode")}</span>
              <Select
                value={translateMode}
                onValueChange={setTranslateMode}
                options={TRANSLATE_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
                ariaLabel={t("subtitle.translate.mode")}
                triggerTestId="subtitle-translate-mode"
              />
            </label>
            <label className="wb-field wb-field--inline wb-field--grow">
              <span className="wb-field__label">{t("subtitle.translate.extraContext")}</span>
              <input
                className="wb-input"
                value={translateContext}
                placeholder={t("subtitle.translate.extraContext.placeholder")}
                onChange={(event) => setTranslateContext(event.target.value)}
                data-testid="subtitle-translate-context"
              />
            </label>
            <div className="wb-page__actions">
              <button
                type="button"
                className="wb-button wb-button--ghost"
                disabled={busy}
                onClick={() => loadTranslationDraft(target)}
                data-testid="subtitle-translate-draft"
              >{t("subtitle.translate.loadDraft")}</button>
              <button
                type="button"
                className="wb-button wb-button--primary"
                disabled={busy}
                onClick={startTranslate}
                data-testid="subtitle-translate"
              >{t("subtitle.popover.run")}</button>
            </div>
          </Popover>
          <Popover
            align="end"
            triggerTestId="subtitle-more-trigger"
            contentTestId="subtitle-more-popover"
            contentClassName="wb-sub-popover"
            trigger={
              <button type="button" className="wb-button wb-button--secondary wb-button--icon" aria-label={t("subtitle.popover.more")} title={t("subtitle.popover.more")} disabled={busy}>
                <Icon icon={Ellipsis} size={16} />
              </button>
            }
          >
            <div className="wb-sub-popover__title">{t("subtitle.popover.more")}</div>
            <label className="wb-field wb-field--inline">
              <span className="wb-field__label">{t("subtitle.shift")}</span>
              <div className="wb-inline">
                <input className="wb-input wb-input--num" type="number" value={shiftMs} step={100} onChange={(event) => setShiftMs(Number(event.target.value))} data-testid="subtitle-shift-input" />
                <button type="button" className="wb-button wb-button--secondary" onClick={() => op("shift", { offset_ms: shiftMs, segment_ids: Array.from(selected) })} data-testid="subtitle-shift-apply">{t("subtitle.shift.apply")}</button>
              </div>
            </label>
            <div className="wb-sub-popover__list">
              <button type="button" className="wb-popover__item" disabled={busy} onClick={() => startSplit()} data-testid="subtitle-split-smart">
                <Icon icon={Scissors} size={14} className="wb-popover__item-icon" />
                <span className="wb-popover__item-label">{t("subtitle.split.smart")}</span>
              </button>
              <button type="button" className="wb-popover__item" disabled={busy} onClick={() => setTranscribeOpen(true)} data-testid="subtitle-transcribe">
                <Icon icon={Mic} size={14} className="wb-popover__item-icon" />
                <span className="wb-popover__item-label">{t("subtitle.action.retranscribe")}</span>
              </button>
              <button type="button" className="wb-popover__item" disabled={busy} onClick={rollback} data-testid="subtitle-rollback">
                <span className="wb-popover__item-label">{t("subtitle.rollback")}</span>
              </button>
             <button type="button" className="wb-popover__item" disabled={busy} onClick={() => refreshSpin.trigger(state.reload)} data-testid="subtitle-refresh">
                <Icon
                  icon={RefreshCw}
                  size={14}
                  className={refreshSpin.spinClassName ? "wb-popover__item-icon " + refreshSpin.spinClassName : "wb-popover__item-icon"}
                />
               <span className="wb-popover__item-label">{t("subtitle.refresh")}</span>
             </button>
            </div>
          </Popover>
          <button
            type="button"
            className="wb-button wb-button--secondary wb-button--icon"
            aria-pressed={inspectorOpen}
            aria-label={inspectorOpen ? t("subtitle.inspector.hide") : t("subtitle.inspector.show")}
            title={inspectorOpen ? t("subtitle.inspector.hide") : t("subtitle.inspector.show")}
            data-testid="subtitle-inspector-toggle"
            onClick={() => setInspectorOpen((current) => !current)}
          >
            <Icon icon={inspectorOpen ? PanelRightClose : PanelRightOpen} size={15} />
          </button>
          <button
            type="button"
            className={dirty ? "wb-button wb-button--primary" : "wb-button wb-button--secondary"}
            data-testid="subtitle-save"
            data-dirty={dirty ? "true" : "false"}
            disabled={busy}
            onClick={save}
          >
            <Icon icon={Save} size={15} />
            <span>{t("subtitle.save")}</span>
          </button>
        </div>
      ) : null}

      {message ? <div className="wb-page__notice" data-testid="subtitle-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}
      {state.error ? <ErrorLine message={state.error} /> : null}


      {pendingOptimize || pendingSplit ? (
        <div className="wb-pending" data-testid="subtitle-pending">
          {pendingOptimize ? (
            <div className="wb-pending__row" data-testid="subtitle-pending-optimize">
              <span className="wb-pending__label">
                {t("subtitle.pending.optimize", {
                  count: pickNumber(pendingOptimize, ["changed", "applicable"]) ?? 0,
                  failed: pickNumber(pendingOptimize, ["failed", "failed_count"]) ?? 0,
                })}
              </span>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                disabled={busy}
                onClick={() => {
                  const jobId = pickString(pendingOptimize, ["job_id"]);
                  if (jobId) loadOptimizeJob(jobId);
                }}
                data-testid="subtitle-pending-optimize-load"
              >{t("subtitle.pending.load")}</button>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                disabled={busy}
                onClick={() => {
                  const jobId = pickString(pendingOptimize, ["job_id"]);
                  if (jobId) applyPendingOptimize(jobId);
                }}
                data-testid="subtitle-pending-optimize-apply"
              >{t("subtitle.pending.applyAll")}</button>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                disabled={busy}
                onClick={() => {
                  const jobId = pickString(pendingOptimize, ["job_id"]);
                  if (jobId) discardPending("optimize", jobId);
                }}
                data-testid="subtitle-pending-optimize-dismiss"
              >{t("subtitle.pending.dismiss")}</button>
            </div>
          ) : null}
          {pendingSplit ? (
            <div className="wb-pending__row" data-testid="subtitle-pending-split">
              <span className="wb-pending__label">
                {t("subtitle.pending.split", {
                  before: pickNumber(pendingSplit, ["before_count"]) ?? 0,
                  after: pickNumber(pendingSplit, ["after_count"]) ?? 0,
                })}
              </span>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                disabled={busy}
                onClick={() => {
                  const jobId = pickString(pendingSplit, ["job_id"]);
                  if (jobId) loadSplitJob(jobId);
                }}
                data-testid="subtitle-pending-split-load"
              >{t("subtitle.pending.load")}</button>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                disabled={busy}
                onClick={() => {
                  const jobId = pickString(pendingSplit, ["job_id"]);
                  if (jobId) applyPendingSplit(jobId);
                }}
                data-testid="subtitle-pending-split-apply"
              >{t("subtitle.pending.applyAll")}</button>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                disabled={busy}
                onClick={() => {
                  const jobId = pickString(pendingSplit, ["job_id"]);
                  if (jobId) discardPending("split", jobId);
                }}
                data-testid="subtitle-pending-split-dismiss"
              >{t("subtitle.pending.dismiss")}</button>
            </div>
          ) : null}
        </div>
      ) : null}

      {hasSegments && findOpen ? (
        <FindReplaceBar
          projectId={projectId}
          selectedIds={Array.from(selected)}
          beforeSegments={segments.map(serializeSegment)}
          beforeApply={flushDirtyNow}
          disabled={busy}
          onApplied={(hits) => {
            setMessage(t("subtitle.find.done", { count: hits }));
            state.reload();
          }}
          onError={setError}
        />
      ) : null}

      {splitOutcome ? (
        <SplitReviewPanel
          key={`${projectId}:${splitOutcome.jobId}`}
          outcome={splitOutcome}
          busy={busy}
          onApply={applySplit}
          onRetryEstimated={() => startSplit("estimate")}
          onDismiss={dismissSplit}
          onUndo={rollback}
        />
      ) : null}

      {optimizeOutcome ? (
        <OptimizeReviewPanel
          key={`${projectId}:${optimizeOutcome.jobId}`}
          rows={optimizeOutcome.rows}
          jobId={optimizeOutcome.jobId}
          failed={optimizeOutcome.failed}
          warnings={optimizeOutcome.warnings}
          autoApplied={optimizeOutcome.autoApplied}
          mergedInto={optimizeOutcome.mergedInto}
          busy={busy}
          onApply={applyOptimize}
          onDismiss={dismissOptimize}
          onRollback={rollback}
          onRetryFailed={(jobId) => startOptimize(jobId)}
        />
      ) : null}

      {translateOutcome ? (
        <TranslateReviewPanel
          key={`${projectId}:${translateOutcome.target}`}
          rows={translateOutcome.rows}
          target={translateOutcome.target}
          layout={translateOutcome.layout}
          busy={busy}
          onApply={applyTranslate}
          onCollapse={() => setTranslateOutcome(null)}
        />
      ) : null}

      {/* Batch C · C3 空字幕态减法：没有段时只剩一件事 —— 居中聚焦的「立即转录」。 */}
      {!hasSegments ? (
        <div className="wb-empty-focus" data-testid="subtitle-no-transcript">
          <div className="wb-empty-focus__card">
            {state.loading ? (
              <span className="wb-empty-focus__hint">{t("page.loading")}</span>
            ) : (
              <>
                <span className="wb-empty-focus__title">{t("subtitle.empty.title")}</span>
                <span className="wb-empty-focus__hint">{t("subtitle.empty.hint")}</span>
              </>
            )}
            <div className="wb-empty-focus__actions">
              <button
                type="button"
                className="wb-button wb-button--primary"
                onClick={() => setTranscribeOpen(true)}
                data-testid="subtitle-transcribe-empty"
              >
                <Icon icon={Mic} size={15} />
                <span>{t("subtitle.transcribe")}</span>
              </button>
              <button
                type="button"
                className="wb-button wb-button--secondary"
                disabled={busy}
               onClick={() => refreshSpin.trigger(state.reload)}
               data-testid="subtitle-refresh"
             >
                <Icon icon={RefreshCw} size={15} className={refreshSpin.spinClassName} />
               <span>{t("subtitle.refresh")}</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
      <div className="wb-vb" data-testid="subtitle-workspace">
        <div className="wb-vb__main">
          <div className="wb-vb__upper">
            <PageSection className="wb-vb__pane wb-vb__pane--preview" title={t("subtitle.preview.title")} testId="subtitle-preview-section">
          <VideoPlayer
            projectId={projectId}
            sourcePath={sourcePath}
            durationMs={durationMs}
            seekRequest={seekRequest}
            subtitleText={activeSegment?.text ?? ""}
            onTimeUpdate={setCurrentMs}
            testId="subtitle-video"
          />
            </PageSection>

            <PageSection className="wb-vb__pane" title={t("subtitle.table.title")} testId="subtitle-table-section">
            <table className="wb-table wb-table--subtitle" data-testid="subtitle-table">
            <thead>
              <tr>
                <th className="wb-table__check"><input type="checkbox" aria-label={t("subtitle.selectAll")} checked={allChecked} onChange={(event) => setSelected(event.target.checked ? new Set(segments.map((segment) => segment.id)) : new Set())} /></th>
                <th>#</th>
                <th>{t("subtitle.col.time")}</th>
                <th>{t("subtitle.col.text")}</th>
                <th>{t("subtitle.col.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((item) => {
                const segment = item.segment;
                return (
                <tr
                  key={segment.id}
                  className="wb-subtitle-row"
                  data-segment-id={segment.id}
                  data-active={activeSegment?.id === segment.id ? "true" : undefined}
                  onClick={(event) => {
                    const node = event.target as HTMLElement;
                    if (node.closest("button, a, select, textarea")) return;
                    if (node instanceof HTMLInputElement && node.type === "checkbox") return;
                    seekToSegment(segment);
                  }}
                >
                  <td className="wb-table__check"><input type="checkbox" aria-label={segment.id} checked={selected.has(segment.id)} onChange={(event) => setSelected((current) => { const next = new Set(current); if (event.target.checked) next.add(segment.id); else next.delete(segment.id); return next; })} /></td>
                  <td className="wb-mono">
                    {item.fullIndex + 1}
                    {/* 段级 / 词级 qa_flags 含 unaligned_words：行内黄标，只读、不假装可点。 */}
                    {hasUnalignedWordsFlag(segment.raw) ? (
                      <span
                        className="wb-subtitle-row__qa"
                        title={t("subtitle.qc.rowFlag")}
                        aria-label={t("subtitle.qc.rowFlag")}
                        data-testid={"subtitle-row-qa-" + segment.id}
                      >
                        <Icon icon={AlertTriangle} size={11} />
                      </span>
                    ) : null}
                  </td>
                  <td className="wb-mono wb-nowrap">
                    <button
                      type="button"
                      className="wb-subtitle-time"
                      data-testid="subtitle-seek-row"
                      data-segment-id={segment.id}
                      aria-label={t("subtitle.seekRow", { time: formatTime(segment.startMs) })}
                      title={formatTime(segment.startMs) + " → " + formatTime(segment.endMs)}
                      onClick={() => seekToSegment(segment)}
                    >
                      {formatTime(segment.startMs)}
                    </button>
                  </td>
                  <td>
                    <input
                      className="wb-input wb-input--block"
                      title={segment.text}
                      value={segment.text}
                      onChange={(event) => {
                        const value = event.target.value;
                        const next = segmentsRef.current.map((row) =>
                          row.id === segment.id ? { ...row, text: value } : row,
                        );
                        segmentsRef.current = next;
                        segmentsOwnerProjectIdRef.current = projectId;
                        editSeqRef.current += 1;
                        dirtyRef.current = true;
                        setSegments(next);
                        setDirty(true);
                      }}
                    />
                  </td>
                  <td className="wb-nowrap">
                    <button type="button" className="wb-icon-btn" aria-label={t("subtitle.split")} title={t("subtitle.split")} onClick={() => splitAtPlayhead(segment)} data-testid={"subtitle-row-split-" + segment.id}><Scissors size={13} /></button>
                    <button type="button" className="wb-icon-btn" aria-label={t("subtitle.merge")} title={t("subtitle.merge")} disabled={item.fullIndex >= segments.length - 1} onClick={() => mergeAt(item.fullIndex)} data-testid={"subtitle-row-merge-" + segment.id}><ListTree size={13} /></button>
                    <button type="button" className="wb-icon-btn" aria-label={t("subtitle.delete")} title={t("subtitle.delete")} onClick={() => op("delete", { segment_ids: [segment.id] })} data-testid={"subtitle-row-delete-" + segment.id}><Trash2 size={13} /></button>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
            </PageSection>
          </div>

          {/* 下区固定高度：波形时间轴定锚，不再被长列表顶飞。 */}
          <div className="wb-vb__lower">
            <div className="wb-vb__pane wb-vb__pane--timeline wb-timeline-dock" data-testid="subtitle-timeline-section">
              <TimelinePanel boundaries={segments.map((segment) => segment.startMs / 1000)} />
            </div>
          </div>
        </div>

        {inspectorOpen ? (
          <aside className="wb-inspector" data-testid="subtitle-inspector" aria-label={t("subtitle.inspector.title")}>
            <div className="wb-inspector__tabs" role="tablist">
              {(["export", "qc", "history"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === tab}
                  className="wb-inspector__tab"
                  data-testid={"subtitle-inspector-tab-" + tab}
                  onClick={() => setInspectorTab(tab)}
                >
                  <span>
                    {t(tab === "export"
                      ? "subtitle.inspector.tab.export"
                      : tab === "qc"
                        ? "subtitle.inspector.tab.qc"
                        : "subtitle.inspector.tab.history")}
                  </span>
                  {tab === "qc" ? <span className="wb-inspector__count tnum">{issues.length}</span> : null}
                </button>
              ))}
            </div>
            <div className="wb-inspector__body">
              {inspectorTab === "export" ? (
                <div className="wb-inspector__panel" data-testid="subtitle-export-section">
                  <SubtitleExportSection
                    projectId={projectId}
                    disabled={busy}
                    onNotice={setMessage}
                    translations={translationLangs}
                    currentMs={currentMs}
                  />
                </div>
              ) : null}
              {inspectorTab === "qc" ? (
                <div className="wb-inspector__panel" data-testid="subtitle-qc-section">
                  <div className="wb-inspector__panel-head">
                    <span className="wb-page__section-hint">{t("subtitle.qc.hint")}</span>
                    <span className="wb-status-pill" data-tone={issues.length > 0 ? "warn" : "ok"} data-testid="subtitle-qc-badge">
                      {t("subtitle.qc.count", { count: issues.length })}
                    </span>
                  </div>
                  <div className="wb-subtitle-qc" data-testid="subtitle-qc" data-expanded="true">
                    <button
                      type="button"
                      className="wb-subtitle-qc__toggle"
                      data-testid="subtitle-qc-toggle"
                      aria-expanded={qcExpanded}
                      disabled={issues.length === 0}
                      title={qcExpanded ? t("subtitle.qc.collapse") : t("subtitle.qc.expand")}
                      onClick={() => setQcExpanded((current) => !current)}
                    >
                      {issues.length > 0 ? <Icon icon={qcExpanded ? ChevronDown : ChevronRight} size={14} /> : null}
                      <span>{t("subtitle.qc.count", { count: issues.length })}</span>
                      {issues.length === 0 ? <span className="wb-page__meta">{t("subtitle.qc.clean")}</span> : null}
                    </button>
                    {qcExpanded && issues.length > 0 ? (
                      <>
                        {/*
                          按 kind 筛选：点一下既收窄这张清单，也把行表收窄到命中的段。
                          计数是「这个 kind 现在有几条」，不是全量条数。
                        */}
                        <div
                          className="wb-subtitle-qc__filters"
                          role="group"
                          aria-label={t("subtitle.qc.filter")}
                          data-testid="subtitle-qc-filters"
                        >
                          <button
                            type="button"
                            className="wb-subtitle-qc__chip"
                            data-active={qcFilter === "" ? "true" : undefined}
                            onClick={() => setQcFilter("")}
                            data-testid="subtitle-qc-filter-all"
                          >
                            <span>{t("subtitle.qc.filter.all")}</span>
                            <span className="wb-subtitle-qc__chip-count tnum">{issues.length}</span>
                          </button>
                          {qcKinds.map((kind) => {
                            const meta = qcKindMeta(kind);
                            const count = issues.filter((issue) => issue.kind === kind).length;
                            return (
                              <button
                                key={kind}
                                type="button"
                                className="wb-subtitle-qc__chip"
                                data-active={qcFilter === kind ? "true" : undefined}
                                onClick={() => setQcFilter((current) => (current === kind ? "" : kind))}
                                data-testid={"subtitle-qc-filter-" + kind}
                              >
                                <span>{t(meta.labelKey as I18nKey)}</span>
                                <span className="wb-subtitle-qc__chip-count tnum">{count}</span>
                              </button>
                            );
                          })}
                        </div>
                        <ul className="wb-subtitle-qc__list">
                          {filteredIssues.map((issue, index) => {
                            const meta = qcKindMeta(issue.kind);
                            const tone = qcLevelTone(issue.level);
                            return (
                              <li
                                key={issue.kind + ":" + issue.segmentIds.join(",") + ":" + index}
                                className="wb-subtitle-qc__item"
                                data-level={issue.level}
                                data-kind={issue.kind}
                                data-tone={tone}
                                data-unaligned={isUnalignedWordsIssue(issue) ? "true" : undefined}
                              >
                                {/* 头行：级别 + kind 名在左，定位按钮靠右；说明与明细落在这行下面。 */}
                                <span className="wb-subtitle-qc__head">
                                  <span className="wb-status-pill" data-tone={tone}>
                                    {t(QC_LEVEL_KEYS[issue.level])}
                                  </span>
                                  <span className="wb-subtitle-qc__kind">{t(meta.labelKey as I18nKey)}</span>
                                  {issue.segmentIds.length ? (
                                    <button
                                      type="button"
                                      className="wb-button wb-button--ghost wb-subtitle-qc__jump"
                                      onClick={() => {
                                        const hit = segments.find((row) => row.id === issue.segmentIds[0]);
                                        if (hit) seekToSegment(hit);
                                      }}
                                      data-testid={"subtitle-qc-jump-" + issue.kind}
                                    >
                                      {t("subtitle.qc.jump")}
                                    </button>
                                  ) : null}
                                </span>
                                <span className="wb-subtitle-qc__hint">{t(meta.hintKey as I18nKey)}</span>
                                {/*
                                  unaligned_words 的后端 message 是不带数字参数的固定中文句，
                                  与上面的 label + hint 讲的是同一件事：留着就是 zh-CN 两份正文、
                                  en-US 直接漏中文。所以这一条不渲染原始 message。
                                */}
                                {issue.message && !isUnalignedWordsIssue(issue) ? (
                                  <span className="wb-subtitle-qc__msg">{issue.message}</span>
                                ) : null}
                              </li>
                            );
                          })}
                        </ul>
                      </>
                    ) : null}
                  </div>
                </div>
              ) : null}
              {inspectorTab === "history" ? (
                <div className="wb-inspector__panel" data-testid="subtitle-history-section">
                  <HistoryPanel />
                </div>
              ) : null}
            </div>
          </aside>
        ) : null}
      </div>
      )}

      <TranscribeDialog
        open={transcribeOpen}
        onOpenChange={setTranscribeOpen}
        targets={transcribeTargets}
        defaultForce={hasSegments}
        onStarted={(count, skipped) => {
          setMessage(
            skipped > 0
              ? t("transcribe.startedSkipped", { count, skipped })
              : t("transcribe.started", { count }),
          );
        }}
      />
    </PageFrame>
    </DropZone>
  );
}
