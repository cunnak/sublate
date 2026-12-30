/**
 * JobsPanel.tsx —— 任务中心（10 个分类 Tab + 父子流水线折叠抽屉 + 行内动作 + 删/清/重跑）。
 * ---------------------------------------------------------------------------
 * 事件驱动同步（job.created / updated / finished / deleted、task_mode.*），
 * 纯逻辑在 `jobs-logic.ts` 与 `jobs/*`，切换分类不改变面板外框尺寸。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import type { JobClearScope } from "../../shared/ipc-contract";
import { t, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { localizeJobError, localizeJobStage } from "../i18n/semantics";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { RefreshButton } from "../components/ui/RefreshButton";
import { callRawRpc, callRpc, hasDesktopBridge } from "../system/rpc";
import { copyTextToClipboard, hasOpenOutputFolderAction, openOutputFolder } from "../system/os-actions";
import { Ban, Check, CheckCircle2, ChevronDown, FlaskConical, FolderOpen, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { buildJobsMenu, type QueueItem } from "./queue-menu";
import { useMenuFeedback } from "./use-menu-feedback";
import { setPendingFocusMergeId } from "../pages/capture-logic";
import { callSilently, getPopoutBridge } from "../system/shell-bridge";
import { useOptionalActiveProject } from "../workspace/active-project";
import {
  countByTab,
  filterJobsByTab,
  isFailedOrCanceledJobStatus,
  isJobMoreTab,
  isSucceededJobStatus,
  isTerminalJobStatus,
  JOB_MORE_TAB_IDS,
  JOB_PRIMARY_TAB_IDS,
  jobKind,
  jobRowIconKind,
  jobStatusBadge,
  PIPELINE_JOB_TYPE,
  toJobRows,
  type JobRow,
  type JobTabId,
  type PipelineStepSlot,
} from "./jobs-logic";
import { PipelineCard } from "./jobs/PipelineCard";
import { JobsClearMenu } from "./jobs/JobsClearMenu";
import { applyChildToParent, applyPipelineProgress, eventPatch, mergeLoadedJobs, removeDeletedJobs, upsertJob } from "./jobs/job-events";
import { jobKindKey } from "./jobs/job-labels";
import {
  asRecord,
  buildStepRerunRequest,
  formatJobDuration,
  JOB_TABS,
  jobStatusKey,
  jobTypeKey,
  rowProgressPercent,
  summarizeTerminalFlags,
  toQueueItem,
} from "./jobs/jobs-helpers";

export { formatJobDuration, JOB_TABS, jobStatusKey, jobTypeKey, toQueueItem };

/** 事件可能丢（长任务收尾那一刻尤其容易），所以收尾类事件后再对账一次。 */
const RECONCILE_MS = 400;
const FOCUS_EVENT = "wb:capture-focus-pending";

export interface JobsPanelProps {
  /** 分类筛选用的 job kind；不传则只做前端 Tab 过滤。 */
  onRunCommand?: (commandId: string) => void;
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
  const [clearing, setClearing] = useState<boolean>(false);
  const [errorExpanded, setErrorExpanded] = useState<Record<string, boolean>>({});
  const jobsSeqRef = useRef(0);
  const deletedIdsRef = useRef<Set<string>>(new Set());

  const load = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      setLoading(false);
      return;
    }
    const seq = ++jobsSeqRef.current;
    try {
      // `job_list()` 在 service.py 里**不接受任何参数**（上限 100 是后端常量）。
      // 早先传了 `{ limit: 100 }`，后端按参数签名校验直接抛
      // 「got an unexpected keyword argument 'limit'」——被 catch 住没崩，
      // 但每次进面板都会在控制台刷一条 error。这里按真实签名调。
      const result = await callRpc("job.list");
      if (seq !== jobsSeqRef.current) return;
      const loaded = toJobRows(result).filter((row) => !deletedIdsRef.current.has(String(row.id)));
      setJobs((rows) => mergeLoadedJobs(rows, loaded));
      setError(null);
    } catch (caught) {
      if (seq !== jobsSeqRef.current) return;
      setError(resolveUnknownError(caught));
    } finally {
      if (seq === jobsSeqRef.current) setLoading(false);
    }
  }, []);

  const loadRef = useRef(load);
  loadRef.current = load;

  const rememberDeleted = useCallback((ids: readonly unknown[]): void => {
    for (const item of ids) {
      const id = String(item ?? "").trim();
      if (!id) continue;
      deletedIdsRef.current.add(id);
      while (deletedIdsRef.current.size > 500) {
        const oldest = deletedIdsRef.current.values().next().value;
        if (oldest === undefined) break;
        deletedIdsRef.current.delete(oldest);
      }
    }
  }, []);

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
        if (patch && deletedIdsRef.current.has(String(patch.id ?? ""))) return;
        // 合并进度包走 mergeJobEventPatch（MERGE_KEEP 八键不被扁平心跳抹掉），
        // 子任务的事件还要写进父卡那一步——父卡不重建、抽屉不折起。
        if (patch) setJobs((rows) => applyChildToParent(upsertJob(rows, patch), patch));
        if (name === "job.finished") scheduleReconcile();
        return;
      }
      if (name === "job.deleted") {
        const payload = asRecord(event.payload);
        const ids = Array.isArray(payload.ids) ? payload.ids : [];
        rememberDeleted(ids);
        jobsSeqRef.current += 1;
        setJobs((rows) => removeDeletedJobs(rows, ids));
        scheduleReconcile();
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
  }, [rememberDeleted, scheduleReconcile]);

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

  const runJobAction = (
    task: Promise<unknown>,
    okKey: I18nKey | null,
    failKey: I18nKey,
  ): void => {
    void task
      .then(() => {
        if (okKey) feedback.reportText(t(okKey), "ok");
        return loadRef.current();
      })
      .catch((caught: unknown) =>
        feedback.reportText(resolveUnknownError(caught) || t(failKey), "danger"),
      );
  };

  const cancelJob = (id: string): void => runJobAction(callRpc("job.cancel", { id }), null, "jobs.cancelFailed");
  const retryJob = (id: string): void => runJobAction(callRpc("job.retry", { id }), "jobs.retried", "jobs.retryFailed");
  const retrySingleStep = (id: string): void =>
    runJobAction(callRpc("job.retry", { id }), "jobs.retriedStep", "jobs.retryFailed");
  const rerunJob = (id: string): void => runJobAction(callRpc("job.retry", { id }), "jobs.reran", "jobs.rerunFailed");

  const rerunSingleStep = (pipelineId: string, step: PipelineStepSlot): void => {
    const req = buildStepRerunRequest(pipelineId, step);
    runJobAction(callRpc(req.method, req.params), "jobs.reranStep", "jobs.rerunFailed");
  };

  const deleteJob = (id: string): void => {
    void callRpc("job.delete", { id })
      .then((res) => {
        const ids = Array.isArray(res?.deleted) && res.deleted.length ? res.deleted : [id];
        rememberDeleted(ids);
        setJobs((rows) => removeDeletedJobs(rows, ids));
        feedback.reportText(t("jobs.deleted"), "ok");
        return loadRef.current();
      })
      .catch((caught: unknown) =>
        feedback.reportText(resolveUnknownError(caught) || t("jobs.deleteFailed"), "danger"),
      );
  };

  const clearJobs = (scope: JobClearScope): void => {
    setClearing(true);
    void callRpc("job.clear", { scope })
      .then((res) => {
        const ids = Array.isArray(res?.deleted) ? res.deleted : [];
        rememberDeleted(ids);
        if (ids.length) setJobs((rows) => removeDeletedJobs(rows, ids));
        const count = typeof res?.count === "number" ? res.count : ids.length;
        feedback.reportText(
          count > 0 ? t("jobs.cleared", { count }) : t("jobs.clearEmpty"),
          "ok",
        );
        return loadRef.current();
      })
      .catch((caught: unknown) =>
        feedback.reportText(resolveUnknownError(caught) || t("jobs.clearFailed"), "danger"),
      )
      .finally(() => setClearing(false));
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
  const { hasTerminal, hasFailedOrCanceled } = useMemo(() => summarizeTerminalFlags(jobs), [jobs]);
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
        onDelete: deleteJob,
        onResult: feedback.report,
      },
      // 暂停/继续需要 M5 的队列控制，`job.*` 没有对应方法 → 整项不渲染。
      // Q9 Option 1：软解重试只在 ExportQueuePanel 出现，任务中心右键不再提供。
      { pauseSupported: false, retrySoftwareSupported: false },
    );

  const renderRow = (row: JobRow): ReactNode => {
    const item = toQueueItem(row);
    if (!item) return null;
    const kind = jobKind(row);
    const badge = jobStatusBadge(row);
    const special =
      badge.state === "waiting_merge" || badge.state === "waiting_review" || badge.state === "partial_ok";
    const running = item.status === "running" || item.status === "queued";
    const succeeded = isSucceededJobStatus(item.status);
    const failedOrCanceled = isFailedOrCanceledJobStatus(item.status);
    const terminal = isTerminalJobStatus(item.status);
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
              {terminal ? (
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
              {!running && failedOrCanceled ? (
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
              {!running && succeeded ? (
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid={"jobs-rerun-" + item.id}
                  onClick={() => rerunJob(item.id)}
                >
                  <Icon icon={RotateCcw} size={13} />
                  <span>{t("jobs.action.rerun")}</span>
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
              {terminal ? (
                <button
                  type="button"
                  className="wb-button wb-button--ghost wb-button--icon wb-jobs__delete-btn"
                  aria-label={t("menu.jobs.delete")}
                  title={t("menu.jobs.delete")}
                  data-testid={"jobs-delete-" + item.id}
                  onClick={() => deleteJob(item.id)}
                >
                  <Icon icon={Trash2} size={13} />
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
        onDelete={() => deleteJob(row.id)}
        onStepCancel={cancelJob}
        onStepRetry={retrySingleStep}
        onStepRerun={(step) => rerunSingleStep(row.id, step)}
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
        <JobsClearMenu
          hasTerminal={hasTerminal}
          hasFailedOrCanceled={hasFailedOrCanceled}
          busy={clearing}
          onClear={clearJobs}
        />
      </div>
      {feedback.node}
      <div className="wb-panel__body">
        {error ? <p className="wb-muted" data-testid="jobs-error">{error}</p> : null}
        {loading && !filtered.length ? (
          <div className="wb-empty" data-testid="jobs-loading">
            <span className="wb-empty__title">{t("page.loading")}</span>
          </div>
        ) : !filtered.length ? (
          <div className="wb-empty" data-testid="jobs-empty">
            <span className="wb-empty__title">
              {t(tab === "all" ? "jobs.empty.all" : tab === "active" ? "jobs.empty.active" : "panel.empty.title")}
            </span>
            <span className="wb-empty__hint">
              {t(tab === "all" ? "jobs.empty.hint" : tab === "active" ? "jobs.empty.activeHint" : "jobs.placeholder")}
            </span>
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
      </div>
    </div>
  );
}
