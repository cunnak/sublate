/**
 * JobsPanel.tsx —— 任务中心（9 个分类 Tab + 父子流水线折叠抽屉 + 行内动作）。
 * ---------------------------------------------------------------------------
 * 早期只有分类 Tab 与一句空态说明；M4 补上真实任务列表与条目右键菜单；
 * Sublate Parity 批次 1 · #17 把它换成**事件驱动**：
 *
 *   - 同步：首次挂载读一次 `job.list`，之后只认事件（job.created / updated /
 *     finished、task_mode.progress / waiting_merge / pending_merges），窗口重新
 *     获得焦点或标签页重新可见时对账一次。**不再有 2.5s 无条件轮询**——面板不该
 *     在没人看的时候一直打后端。
 *   - 折叠：「全部」隐藏已归属流水线的子任务与单集 `download.batch`；单项 Tab 按
 *     `jobBucket` 平铺真实子任务，`pipeline.run` 不落任何单项 Tab。
 *   - 父卡：`pipeline.run` 走 `jobs/PipelineCard`，步骤快照在抽屉里就地刷新，
 *     父卡不重建、抽屉不折起。
 *
 * 纯逻辑一律调 `jobs-logic.ts`（折叠去重 / Tab 过滤 / 徽章 / 步骤动作），
 * 事件合并在 `jobs/job-events.ts`，类型词条在 `jobs/job-labels.ts`。
 * 切换分类不得改变面板外框尺寸（M3 门禁，M4 不放松）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import { t, type I18nKey } from "../i18n";
import { resolveRpcError, resolveUnknownError } from "../i18n/error-message";
import { localizeJobStage, type JsonPrimitive } from "../i18n/semantics";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { RefreshButton } from "../components/ui/RefreshButton";
import { callRawRpc, callRpc, hasDesktopBridge } from "../system/rpc";
import { copyTextToClipboard, hasOpenOutputFolderAction, openOutputFolder } from "../system/os-actions";
import { Ban, Check, CheckCircle2, ChevronDown, FlaskConical, FolderOpen, RefreshCw, RotateCcw } from "lucide-react";
import { buildJobsMenu, type QueueItem } from "./queue-menu";
import { useMenuFeedback } from "./use-menu-feedback";
import { setPendingFocusMergeId } from "../pages/capture-logic";
import { callSilently, getPopoutBridge } from "../system/shell-bridge";
import { useOptionalActiveProject } from "../workspace/active-project";
import {
  countByTab,
  filterJobsByTab,
  isJobMoreTab,
  JOB_MORE_TAB_IDS,
  JOB_PRIMARY_TAB_IDS,
  jobKind,
  jobRowIconKind,
  jobStatusBadge,
  PIPELINE_JOB_TYPE,
  toJobRows,
  type JobRow,
  type JobTabId,
} from "./jobs-logic";
import { PipelineCard } from "./jobs/PipelineCard";
import { applyChildToParent, applyPipelineProgress, eventPatch, upsertJob } from "./jobs/job-events";
import { jobKindKey } from "./jobs/job-labels";
import { localizeJobError } from "../i18n/semantics";

/** 事件可能丢（长任务收尾那一刻尤其容易），所以收尾类事件后再对账一次。 */
const RECONCILE_MS = 400;
const FOCUS_EVENT = "wb:capture-focus-pending";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

interface JobTab {
  id: string;
  key: I18nKey;
}

export const JOB_TABS: JobTab[] = [
  { id: "all", key: "jobs.tab.all" },
  { id: "download", key: "jobs.tab.download" },
  { id: "transcribe", key: "jobs.tab.transcribe" },
  { id: "subtitle", key: "jobs.tab.subtitle" },
  { id: "summary", key: "jobs.tab.summary" },
  { id: "clip", key: "jobs.tab.clip" },
  { id: "merge", key: "jobs.tab.merge" },
  { id: "export", key: "jobs.tab.export" },
  { id: "system", key: "jobs.tab.system" },
];

/** `job.list` 的一行 → 菜单/列表所需的最小形状（字段名多键兜底）。 */
function pickString(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

export function toQueueItem(raw: unknown): QueueItem | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = pickString(record, ["id", "job_id"]);
  if (!id) return null;
  const type = pickString(record, ["type", "kind"]);
  const startedAt = parseTime(record.started_at ?? record.created_at);
  const finishedAt = parseTime(record.finished_at);
  const durationMs = startedAt !== null && finishedAt !== null ? Math.max(0, finishedAt - startedAt) : null;
  const resultRaw = record.result_json ?? record.result;
  let result: unknown = resultRaw;
  if (typeof resultRaw === "string") {
    try {
      result = JSON.parse(resultRaw);
    } catch {
      result = null;
    }
  }
  const resultPath = pickResultPath(result);
  const rawStageParams = record.stage_params;
  return {
    id,
    title: pickString(record, ["title", "name"]) || type || id,
    status: pickString(record, ["status", "state"]) || "queued",
    type: type || undefined,
    stage: pickString(record, ["stage", "step"]) || undefined,
    stageCode: pickString(record, ["stage_code"]) || undefined,
    stageParams:
      rawStageParams && typeof rawStageParams === "object"
        ? (rawStageParams as Record<string, JsonPrimitive>)
        : null,
    errorCode: pickString(record, ["error_code", "code"]) || undefined,
    errorMessage: pickString(record, ["error_message", "message"]) || undefined,
    outputPath: pickString(record, ["output_path", "output", "path"]) || resultPath || undefined,
    durationMs,
  };
}

export interface JobsPanelProps {
  /** 分类筛选用的 job kind；不传则只做前端 Tab 过滤。 */
  onRunCommand?: (commandId: string) => void;
}

/** 分类级任务类型 → 词条（后端 type 是英文枚举，界面不得直接显示）。行内徽章用 `jobKindKey` 的细粒度映射，这里是粗粒度兜底。 */
export function jobTypeKey(type: string): I18nKey {
  const known = new Set(["download", "transcribe", "subtitle", "summary", "clip", "merge", "export", "system", "proxy", "render", "publish"]);
  return known.has(type) ? (`jobs.type.${type}` as I18nKey) : "jobs.type.unknown";
}

/** 毫秒 → "1 分 23 秒"；未知返回空串。 */
/**
 * 普通任务行的进度百分比（0–100）。
 *
 * 后端 `progress` 有 0–1 与 0–100 两种历史形状（`job.list` 的旧行给 0–1，
 * 事件心跳里也可能直接是百分数），这里按「≤1 视为比例」归一。
 * 缺失/非数字一律当 0——进度条宁可停在 0，也不要 NaN 宽度把布局撑坏。
 */
function rowProgressPercent(row: JobRow): number {
  const raw = Number(row.progress);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw <= 1 ? raw * 100 : raw;
}

export function formatJobDuration(ms: number): string {  if (!Number.isFinite(ms) || ms <= 0) return "";
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes <= 0) return t("jobs.duration.seconds", { seconds });
  return t("jobs.duration.minutes", { minutes, seconds });
}

function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pickResultPath(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const record = result as Record<string, unknown>;
  for (const key of ["output_path", "path", "out_dir", "dir", "file"]) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  if (Array.isArray(record.files) && typeof record.files[0] === "string") return record.files[0];
  return "";
}

export function JobsPanel(_props: JobsPanelProps): ReactNode {
  const activeProject = useOptionalActiveProject();
  const [tab, setTab] = useState<JobTabId>("all");
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [devTools, setDevTools] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const feedback = useMenuFeedback();
  const reconcileTimer = useRef<number | null>(null);
  const [moreOpen, setMoreOpen] = useState<boolean>(false);
  const [errorExpanded, setErrorExpanded] = useState<Record<string, boolean>>({});

  const load = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      setLoading(false);
      return;
    }
    try {
      // `job_list()` 在 service.py 里**不接受任何参数**（上限 100 是后端常量）。
      // 早先传了 `{ limit: 100 }`，后端按参数签名校验直接抛
      // 「got an unexpected keyword argument 'limit'」——被 catch 住没崩，
      // 但每次进面板都会在控制台刷一条 error。这里按真实签名调。
      const result = await callRpc("job.list");
      setJobs(toJobRows(result));
      setError(null);
    } catch (caught) {
      setError(resolveUnknownError(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadRef = useRef(load);
  loadRef.current = load;

  /** 事件驱动同步（A）：实时合并事件包，收尾类事件再对账一次。 */
  const scheduleReconcile = useCallback((): void => {
    if (reconcileTimer.current !== null) window.clearTimeout(reconcileTimer.current);
    reconcileTimer.current = window.setTimeout(() => {
      reconcileTimer.current = null;
      void loadRef.current();
    }, RECONCILE_MS);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      const name = String(event.name);
      if (name === "job.created" || name === "job.updated" || name === "job.finished") {
        const patch = eventPatch(name, asRecord(event.payload));
        // 合并进度包走 mergeJobEventPatch（MERGE_KEEP 八键不被扁平心跳抹掉），
        // 子任务的事件还要写进父卡那一步——父卡不重建、抽屉不折起。
        if (patch) setJobs((rows) => applyChildToParent(upsertJob(rows, patch), patch));
        if (name === "job.finished") scheduleReconcile();
        return;
      }
      if (name === "task_mode.progress") {
        const payload = asRecord(event.payload);
        setJobs((rows) =>
          applyPipelineProgress(rows, {
            project_id: String(payload.project_id ?? ""),
            mode_id: String(payload.mode_id ?? ""),
            module: String(payload.module ?? ""),
            label: String(payload.label ?? ""),
            index: Number(payload.index ?? 0),
            total: Number(payload.total ?? 0),
            status: String(payload.status ?? ""),
            message: String(payload.message ?? ""),
          }),
        );
        return;
      }
      if (
        name === "task_mode.waiting_merge" ||
        name === "task_mode.pending_merges" ||
        name === "task_mode.waiting_review" ||
        name === "task_mode.pending_reviews"
      ) {
        scheduleReconcile();
      }
    });
    return () => {
      if (typeof off === "function") off();
    };
  }, [scheduleReconcile]);

  // 对账：窗口重新获得焦点 / 标签页重新可见时拉一次真状态（事件可能丢）。
  useEffect(() => {
    const onFocus = (): void => {
      void loadRef.current();
    };
    const onVisibility = (): void => {
      if (!document.hidden) void loadRef.current();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(
    () => () => {
      if (reconcileTimer.current !== null) window.clearTimeout(reconcileTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (!hasDesktopBridge()) return;
    void callRawRpc("app.desktop_prefs.get")
      .then((raw) => {
        const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        setDevTools(record.dev_tools_visible === true);
      })
      .catch(() => setDevTools(false));
  }, []);

  const cancelJob = (id: string): void => {
    void callRpc("job.cancel", { id })
      .then(() => loadRef.current())
      .catch((caught: unknown) =>
        feedback.reportText(resolveUnknownError(caught) || t("jobs.cancelFailed"), "danger"),
      );
  };

  const retryJob = (id: string): void => {
    void callRpc("job.retry", { id })
      .then(() => {
        feedback.reportText(t("jobs.retried"), "ok");
        return loadRef.current();
      })
      .catch((caught: unknown) =>
        feedback.reportText(resolveUnknownError(caught) || t("jobs.retryFailed"), "danger"),
      );
  };

  /**
   * 单步重试：**只重跑这一步**，不自动续跑下游。
   *
   * 必须明确告诉用户这一点：点了「重试单步」却什么都没发生时，用户会以为按钮坏了；
   * 而若他以为整条流水线在续跑，就会一直等一个永远不会开始的下游。
   */
  const retrySingleStep = (id: string): void => {
    void callRpc("job.retry", { id })
      .then(() => {
        feedback.reportText(t("jobs.retriedStep"), "ok");
        return loadRef.current();
      })
      .catch((caught: unknown) =>
        feedback.reportText(resolveUnknownError(caught) || t("jobs.retryFailed"), "danger"),
      );
  };

  /**
   * 「去确认合并」双通道（用户 2026-12-09 拍板，缺一不可）：
   * ① 先写模块级 slot；② 再派 window 事件；③ 最后切到 capture 阶段。
   * 采集页可能还没挂载（当前不在 capture），纯事件会漏接，slot 让它挂载时补消费一次。
   */
  const focusPendingMerge = (pendingId: string): void => {
    const route = window.location.hash.replace(/^#\/?/, "").split("?")[0];
    if (route === "popout") {
      callSilently(() =>
        getPopoutBridge()?.dispatchAction?.({ kind: "focus-pending-merge", pendingId }),
      );
      return;
    }
    setPendingFocusMergeId(pendingId);
    window.dispatchEvent(new CustomEvent(FOCUS_EVENT, { detail: { pendingId } }));
    // 独立副窗里写 hash 会把这扇窗自己改路由，所以只在主窗里切阶段。
    if (window.location.hash !== "#/capture") window.location.hash = "#/capture";
  };

  const focusPendingReview = (projectId: string): void => {
    const id = String(projectId ?? "").trim();
    const route = window.location.hash.replace(/^#\/?/, "").split("?")[0];
    if (route === "popout") {
      if (id) {
        callSilently(() =>
          getPopoutBridge()?.dispatchAction?.({ kind: "focus-pending-review", projectId: id }),
        );
      }
      return;
    }
    if (id) activeProject?.select(id);
    if (window.location.hash !== "#/clip") window.location.hash = "#/clip";
  };

  const submitDemo = (): void => {
    void callRpc("job.demo.submit", { seconds: 6 })
      .then(() => {
        feedback.reportText(t("jobs.demoSubmitted"), "ok");
        return loadRef.current();
      })
      .catch((caught: unknown) =>
        feedback.reportText(resolveUnknownError(caught) || t("jobs.demoFailed"), "danger"),
      );
  };

  const counts = useMemo(() => countByTab(jobs), [jobs]);
  const filtered = useMemo(() => filterJobsByTab(jobs, tab), [jobs, tab]);
  const primaryTabs = useMemo(() => JOB_TABS.filter((item) => JOB_PRIMARY_TAB_IDS.includes(item.id as JobTabId)), []);
  const moreTabs = useMemo(() => JOB_TABS.filter((item) => JOB_MORE_TAB_IDS.includes(item.id as JobTabId)), []);
  const moreTabActive = isJobMoreTab(tab);
  const activeMoreItem = moreTabActive ? moreTabs.find((item) => item.id === tab) ?? null : null;

  const menuFor = (item: QueueItem) =>
    buildJobsMenu(
      item,
      {
        onRetry: (id) => {
          void callRawRpc("job.retry", { id })
            .then(() => load())
            .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
        },
        onRetrySoftware: (id) => {
          // 任务中心的"软解重试"直接落 export.queue.retry_software（D9 的唯一入口）。
          void callRawRpc("export.queue.retry_software", { id })
            .then(() => load())
            .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
        },
        onPause: () => undefined,
        onResume: () => undefined,
        onCancel: (id) => {
          void callRawRpc("job.cancel", { id })
            .then(() => load())
            .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
        },
        onResult: feedback.report,
      },
      // 暂停/继续需要 M5 的队列控制，`job.*` 没有对应方法 → 整项不渲染。
      { pauseSupported: false, retrySoftwareSupported: true },
    );

  const renderRow = (row: JobRow): ReactNode => {
    const item = toQueueItem(row);
    if (!item) return null;
    const kind = jobKind(row);
    const badge = jobStatusBadge(row);
    const special =
      badge.state === "waiting_merge" || badge.state === "waiting_review" || badge.state === "partial_ok";
    const running = item.status === "running" || item.status === "queued";
    /** 已完成给对勾而不是静止的刷新箭头：一行跑完的任务看上去不该还像在转。 */
    const rowIconKind = jobRowIconKind(item.status);
    const title = String(row.target_title ?? "").trim() || t(jobKindKey(kind)) || item.id;
    const errorText =
      item.errorMessage || item.errorCode
        ? localizeJobError({ code: item.errorCode, message: item.errorMessage })
        : "";
    const durationText = item.durationMs ? formatJobDuration(item.durationMs) : t("jobs.durationUnknown");
    const summaryText = item.outputPath
      ? t("jobs.summary", {
          duration: durationText,
          artifact: item.outputPath,
        })
      : t("jobs.summaryNoArtifact", { duration: durationText });
    const summaryTitle = item.outputPath
      ? t("jobs.summary", { duration: durationText, artifact: item.outputPath })
      : summaryText;
    return (
      <li key={item.id}>
        <ContextMenu items={menuFor(item)} contentTestId="jobs-context-menu" maxWidth={320}>
          <div className="wb-queue__row" data-job-id={item.id} data-status={item.status} tabIndex={0}>
            <span className="wb-queue__icon" aria-hidden="true">
              <Icon
                icon={
                  rowIconKind === "failed"
                    ? Ban
                    : rowIconKind === "running"
                      ? RotateCcw
                      : rowIconKind === "done"
                        ? CheckCircle2
                        : RefreshCw
                }
                size={13}
              />
            </span>
            <span className="wb-queue__text">
              <span className="wb-queue__title" title={title}>{title}</span>
              {item.stage || item.stageCode ? (
                <span className="wb-queue__stage wb-muted" data-testid="jobs-stage">
                  {localizeJobStage(item.stage, item.stageCode, item.stageParams)}
                </span>
              ) : null}
              {errorText ? (
                <span className="wb-queue__error-row">
                  <span
                    className={
                      "wb-queue__error" +
                      (errorExpanded[item.id] ? " wb-queue__error--expanded" : "")
                    }
                    title={errorText}
                  >
                    {errorText}
                  </span>
                  {errorText.length > 48 || errorText.includes("\n") ? (
                    <button
                      type="button"
                      className="wb-button wb-button--ghost wb-queue__error-btn"
                      onClick={() => setErrorExpanded((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                    >
                      {t(errorExpanded[item.id] ? "jobs.error.collapse" : "jobs.error.expand")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="wb-button wb-button--ghost wb-queue__error-btn"
                    onClick={() => {
                      void copyTextToClipboard(errorText).then((res) => feedback.report(res));
                    }}
                  >
                    {t("jobs.error.copy")}
                  </button>
                </span>
              ) : item.outputPath ? (
                <span className="wb-queue__path tnum" title={item.outputPath}>{item.outputPath}</span>
              ) : null}
              {/* 活跃普通任务也要看得见进度：事件推进度时只有文字徽章变化太钝，
                  用户盯着一行「运行中」十几分钟分不清是在动还是卡住。 */}
              {running ? (
                <span className="wb-queue__progress" data-testid="jobs-row-progress">
                  <span className="wb-queue__progress-track">
                    <span
                      className="wb-queue__progress-fill"
                      style={{ width: Math.max(0, Math.min(100, Math.round(rowProgressPercent(row)))) + "%" }}
                    />
                  </span>
                  <span className="wb-queue__progress-text tnum">
                    {Math.max(0, Math.min(100, Math.round(rowProgressPercent(row))))}%
                  </span>
                </span>
              ) : null}
              {["done", "completed", "success", "succeeded", "failed", "canceled"].includes(item.status) ? (
                <span className="wb-job-summary" data-testid="jobs-terminal-summary" title={summaryTitle}>
                  {summaryText}
                </span>
              ) : null}
            </span>
            <span className="wb-jobs__actions">
              {running ? (
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid={"jobs-cancel-" + item.id}
                  onClick={() => cancelJob(item.id)}
                >
                  <Icon icon={Ban} size={13} />
                  <span>{t("menu.jobs.cancel")}</span>
                </button>
              ) : null}
              {!running && (item.status === "failed" || item.status === "canceled") ? (
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid={"jobs-retry-" + item.id}
                  onClick={() => retryJob(item.id)}
                >
                  <Icon icon={RotateCcw} size={13} />
                  <span>{t("menu.jobs.retry")}</span>
                </button>
              ) : null}
              {item.outputPath && hasOpenOutputFolderAction() ? (
                <button
                  type="button"
                  className="wb-button wb-button--ghost wb-button--icon"
                  aria-label={t("menu.jobs.openOutput")}
                  title={t("menu.jobs.openOutput")}
                  data-testid={"jobs-open-" + item.id}
                  onClick={() => {
                    void openOutputFolder(item.outputPath ?? "").then((result) => feedback.report(result));
                  }}
                >
                  <Icon icon={FolderOpen} size={13} />
                </button>
              ) : null}
            </span>
            <span
              className="wb-status-pill wb-queue__status"
              data-tone={badge.tone}
              data-status={badge.state}
            >
              {special ? t(badge.key as I18nKey) : t(jobStatusKey(item.status))}
            </span>
          </div>
        </ContextMenu>
      </li>
    );
  };

  const renderJob = (row: JobRow): ReactNode => {
    if (jobKind(row) !== PIPELINE_JOB_TYPE) return renderRow(row);
    const item = toQueueItem(row);
    return (
      <PipelineCard
        key={row.id}
        job={row}
        expanded={expanded[row.id] === true}
        onToggle={() => setExpanded((current) => ({ ...current, [row.id]: !current[row.id] }))}
        onCancel={() => cancelJob(row.id)}
        onResume={() => retryJob(row.id)}
        onStepCancel={cancelJob}
        onStepRetry={retrySingleStep}
        onFocusPending={focusPendingMerge}
        onFocusReview={focusPendingReview}
        menu={item ? menuFor(item) : []}
      />
    );
  };

  return (
    <div className="wb-panel" data-panel="jobs">
      <div className="wb-tabs" role="tablist" aria-label={t("panel.jobs.title")} data-testid="jobs-tabs">
        {primaryTabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            data-tab={item.id}
            className="wb-tabs__item"
            onClick={() => setTab(item.id as JobTabId)}
          >
            <span>{t(item.key)}</span>
            <span className="wb-tabs__count tnum" data-testid={"jobs-count-" + item.id}>
              {counts[item.id as JobTabId] ?? 0}
            </span>
          </button>
        ))}
        <PopoverPrimitive.Root open={moreOpen} onOpenChange={setMoreOpen}>
          <PopoverPrimitive.Trigger asChild data-testid="jobs-more">
            <button
              type="button"
              role="tab"
              aria-selected={moreTabActive}
              data-more-active={moreTabActive ? "true" : "false"}
              className="wb-tabs__item wb-jobs-more"
              title={activeMoreItem ? t(activeMoreItem.key) : t("jobs.moreTabs")}
            >
              <span className="wb-jobs-more__label">{activeMoreItem ? t(activeMoreItem.key) : t("jobs.moreTabs")}</span>
              {activeMoreItem ? (
                <span className="wb-tabs__count tnum">{counts[tab] ?? 0}</span>
              ) : null}
              <ChevronDown size={12} aria-hidden="true" />
            </button>
          </PopoverPrimitive.Trigger>
          <PopoverPrimitive.Portal>
            <PopoverPrimitive.Content className="wb-popover__content wb-jobs-more__menu" align="start" sideOffset={4}>
              {moreTabs.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-tab={item.id}
                  data-selected={tab === item.id ? "true" : "false"}
                  className="wb-popover__item"
                  onClick={() => {
                    setTab(item.id as JobTabId);
                    setMoreOpen(false);
                  }}
                >
                  <span className="wb-popover__item-label">{t(item.key)}</span>
                  <span className="wb-tabs__count tnum" data-testid={"jobs-count-" + item.id}>
                    {counts[item.id as JobTabId] ?? 0}
                  </span>
                  {tab === item.id ? <Icon icon={Check} size={13} /> : null}
                </button>
              ))}
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
        {devTools ? (
          <button
            type="button"
            className="wb-tabs__item wb-jobs-icon-tab"
            data-testid="jobs-demo"
            aria-label={t("jobs.demo")}
            title={t("jobs.demo")}
            onClick={submitDemo}
          >
            <FlaskConical size={12} />
          </button>
        ) : null}
        <RefreshButton
          className="wb-tabs__item wb-jobs-icon-tab wb-jobs-refresh"
          onRefresh={load}
          iconSize={12}
          aria-label={t("jobs.refresh")}
          title={t("jobs.refresh")}
          data-testid="jobs-refresh"
        />
      </div>
      <div className="wb-panel__body">
        {error ? <p className="wb-muted" data-testid="jobs-error">{error}</p> : null}
        {loading && !filtered.length ? (
          <div className="wb-empty" data-testid="jobs-loading">
            <span className="wb-empty__title">{t("page.loading")}</span>
          </div>
        ) : !filtered.length ? (
          <div className="wb-empty" data-testid="jobs-empty">
            <span className="wb-empty__title">{t(tab === "all" ? "jobs.empty.all" : "panel.empty.title")}</span>
            <span className="wb-empty__hint">{t(tab === "all" ? "jobs.empty.hint" : "jobs.placeholder")}</span>
            {/* D5 §3：演示任务按钮**只在 dev_tools_visible === true 时出现**。
                空态这个入口以前无条件渲染，等于绕过门控开了第二个开发入口。 */}
            {devTools ? (
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="jobs-demo-empty"
                onClick={submitDemo}
              >
                <FlaskConical size={12} /> {t("jobs.demo")}
              </button>
            ) : null}
          </div>
        ) : (
          <ul className="wb-queue__list" data-testid="jobs-list">
            {filtered.map((row) => renderJob(row))}
          </ul>
        )}
        {feedback.node}
      </div>
    </div>
  );
}

/** 后端状态枚举 → i18n 键（D5 第 3 条要求全站零英文原始枚举）。 */
export function jobStatusKey(status: string): I18nKey {
  if (status === "running") return "jobs.status.running";
  if (status === "queued") return "jobs.status.queued";
  if (status === "failed") return "jobs.status.failed";
  if (status === "canceled") return "jobs.status.canceled";
  if (status === "paused") return "jobs.status.paused";
  if (status === "done" || status === "completed" || status === "success" || status === "succeeded") return "jobs.status.done";
  return "jobs.status.unknown";
}
