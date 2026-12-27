/**
 * PipelineCard.tsx —— 父子流水线折叠卡（Sublate Parity 批次 1 · #17）。
 * ---------------------------------------------------------------------------
 * 真源是 `video_workbench/web/js/app.js` 的 `jobRow` + `paintPipelineBadge` +
 * `paintPipelineAction` + `syncPipelineDrawer` + `paintStepAction`。
 *
 * 纯逻辑一律走 `jobs-logic.ts`：徽章 `jobStatusBadge` / `stepStatusBadge`、
 * 分组 `collectPipelineGroups`（单组省组头）、读数 `pipelineStats`、
 * 动作 `pipelineActionOf` / `stepActionOf`、待合并 id `pendingMergeIdOf`。
 * 这里只负责把语义键渲染成界面。
 */
import { type ReactNode } from "react";
import { Ban, ChevronRight, GitMerge, RotateCcw, Scissors, Trash2, Workflow } from "lucide-react";

import { ContextMenu, type ContextMenuEntry } from "../../components/ui/ContextMenu";
import { Icon } from "../../components/ui/Icon";
import { t, type I18nKey } from "../../i18n";
import {
  collectPipelineGroups,
  isActiveJobStatus,
  isMultiProjectPipeline,
  isTerminalJobStatus,
  jobKind,
  jobStatusBadge,
  pendingMergeIdOf,
  pipelineActionOf,
  pipelineParentTitle,
  pipelineProjectCount,
  pipelineStats,
  stepActionOf,
  stepStatusBadge,
  type JobRow,
  type PipelineStats,
  type PipelineStepSlot,
} from "../jobs-logic";
import { jobKindKey } from "./job-labels";
import { localizeModuleLabel } from "../../i18n/catalog-labels";
import { localizeJobStage } from "../../i18n/semantics";

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

/** 多视频流水线（合集下载）：摘要只报「已完成 n/N 步」，不报某一步的百分比。 */
function isMultiVideo(job: JobRow): boolean {
  if (Number(job.batch_total) > 1) return true;
  const payload = asRecord(job.payload);
  const projectIds = payload.project_ids;
  if (Array.isArray(projectIds) && projectIds.length > 1) return true;
  const result = asRecord(job.result);
  const groups = Array.isArray(result.groups) ? (result.groups as unknown[]) : [];
  let perProject = 0;
  for (const raw of groups) {
    if (String(asRecord(raw).group_key ?? "").startsWith("pj_")) perProject += 1;
  }
  return perProject > 1;
}

function countOf(result: Record<string, unknown>, key: "succeeded" | "failed", fallback: number): number {
  const summary = asRecord(result.summary);
  const raw = summary[key];
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function firstFailedStep(job: JobRow): PipelineStepSlot | null {
  for (const group of collectPipelineGroups(job)) {
    for (const step of group.steps) {
      if (String(step.status ?? "") === "failed") return step;
    }
  }
  return null;
}

/** 父卡副行：与 `app.js:pipelineSummaryText` 逐支对齐。 */
function pipelineSummary(job: JobRow, stats: PipelineStats, expanded: boolean): string {
  const result = asRecord(job.result);
  const total = stats.total || Number(asRecord(result.summary).total ?? 0) || 0;
  const status = String(job.status ?? "");
  if (result.waiting_merge === true) return expanded ? "" : t("job.stage.waiting_merge");
  if (result.waiting_review === true) return expanded ? "" : t("job.stage.waiting_review");
  if (stats.running) {
    const percent = Math.round((Number(stats.running.progress) || 0) * 100);
    if (isMultiVideo(job)) return t("jobs.pipeline.runningMulti", { done: stats.done, total });
    const label = localizeModuleLabel(String(stats.running.module ?? ""), String(stats.running.label || "") || t(jobKindKey(stats.running.module)));
    const index = Number(stats.running.step_index) || 0;
    const stepTotal = Number(stats.running.step_total) || 0;
    if (index > 0 && stepTotal > 0) {
      return t("job.stage.step", { index, total: stepTotal, label, percent });
    }
    if (total === 1) return t("jobs.pipeline.runningSingle", { label, percent });
    return t("job.stage.step", { index: Math.min(stats.done + 1, total || 1), total: total || 1, label, percent });
  }
  if (status === "succeeded") return t("jobs.pipeline.succeeded", { total });
  if (status === "failed" && result.partial_ok === true) {
    return t("jobs.pipeline.partial", {
      done: countOf(result, "succeeded", stats.done),
      total,
      failed: Math.max(countOf(result, "failed", stats.failed), 1),
    });
  }
  if (status === "failed") {
    const failedStep = firstFailedStep(job);
    const reason =
      String(failedStep?.error_message || "") ||
      String(job.error_message || "") ||
      localizeJobStage(failedStep?.stage, failedStep?.stage_code, failedStep?.stage_params);
    if (reason) return reason;
  }
  if (status === "canceled") {
    return t("job.stage.canceled", { done: countOf(result, "succeeded", stats.done), total });
  }
  if (status === "queued") return t("jobs.pipeline.queued", { total });
  return localizeJobStage(job.stage) || t("jobs.pipeline.fallback");
}

interface StepRowProps {
  step: PipelineStepSlot;
  stepKey: string;
  pendingId: string;
  pipelineActive: boolean;
  onCancel: (jobId: string) => void;
  onRetry: (jobId: string) => void;
  onRerun: (step: PipelineStepSlot) => void;
  onFocusPending: (pendingId: string) => void;
  onFocusReview: (projectId: string) => void;
}

function PipelineStepRow({
  step,
  stepKey,
  pendingId,
  pipelineActive,
  onCancel,
  onRetry,
  onRerun,
  onFocusPending,
  onFocusReview,
}: StepRowProps): ReactNode {
  const status = String(step.status ?? "pending");
  const isSkipped = status === "skipped";
  const isPending = status === "pending";
  const isWaitingReview = status === "waiting_review";
  const showStepBar = !isSkipped && !isPending && !isWaitingReview;
  const badge = stepStatusBadge(step.status);
  const action = stepActionOf(step);
  const percent = Math.round((Number(step.progress) || 0) * 100);
  const label = localizeModuleLabel(
    String(step.module ?? ""),
    String(step.label || "") || t(jobKindKey(String(step.module ?? ""))) || String(step.module ?? "") || t("jobs.pipeline.stepFallback"),
  );
  const rawError = String(step.error_message || "");
  const errorNote = isSkipped ? localizeJobStage(rawError) : rawError;
  const stageNote = !errorNote && !isWaitingReview
    ? localizeJobStage(step.stage, step.stage_code, step.stage_params)
    : "";
  const note = isWaitingReview ? rawError : errorNote || stageNote;
  const showStatusPill = !(isSkipped && note) && !isWaitingReview;
  return (
    <div
      className="wb-jobs-pipe__step"
      data-step-key={stepKey}
      data-status={status}
      data-testid={"jobs-pipe-step-" + stepKey}
    >
      <div className="wb-jobs-pipe__step-row">
        <span className="wb-jobs-pipe__step-name" title={label}>
          {label}
        </span>
        {showStatusPill ? (
          <span className="wb-status-pill" data-tone={badge.tone} data-status={badge.state}>
            {t(badge.key as I18nKey)}
          </span>
        ) : null}
        {!isSkipped && !isWaitingReview ? (
          <span className="wb-jobs-pipe__step-pct tnum">{percent + "%"}</span>
        ) : null}
        {action === "merge" ? (
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid={"jobs-pipe-step-merge-" + stepKey}
            title={t("jobs.action.mergeHint")}
            onClick={() => onFocusPending(pendingId)}
          >
            <Icon icon={GitMerge} size={13} />
            <span>{t("jobs.action.merge")}</span>
          </button>
        ) : null}
        {action === "review" ? (
          <button
            type="button"
            className="wb-button wb-button--secondary wb-jobs-pipe__review-btn"
            data-testid={"jobs-pipe-step-review-" + stepKey}
            title={t("jobs.action.reviewHint")}
            onClick={() => onFocusReview(String(step.project_id ?? ""))}
          >
            <Icon icon={Scissors} size={13} />
            <span>{t("jobs.action.review")}</span>
          </button>
        ) : null}
        {action === "cancel" ? (
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid={"jobs-pipe-step-cancel-" + stepKey}
            title={t("jobs.action.stepCancelHint")}
            onClick={() => onCancel(String(step.job_id ?? ""))}
          >
            <Icon icon={Ban} size={13} />
            <span>{t("menu.jobs.cancel")}</span>
          </button>
        ) : null}
        {action === "retry-step" ? (
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid={"jobs-pipe-step-retry-" + stepKey}
            title={t(pipelineActive ? "jobs.action.rerunPipelineActive" : "jobs.action.retryStepHint")}
            disabled={pipelineActive}
            onClick={() => onRetry(String(step.job_id ?? ""))}
          >
            <Icon icon={RotateCcw} size={12} />
            <span>{t("menu.jobs.retry")}</span>
          </button>
        ) : null}
        {action === "rerun-step" ? (
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid={"jobs-pipe-step-rerun-" + stepKey}
            title={t(pipelineActive ? "jobs.action.rerunPipelineActive" : "jobs.action.rerunStepHint")}
            disabled={pipelineActive}
            onClick={() => onRerun(step)}
          >
            <Icon icon={RotateCcw} size={12} />
            <span>{t("jobs.action.rerunStep")}</span>
          </button>
        ) : null}
      </div>
      {showStepBar ? (
        <div className="wb-jobs-pipe__step-bar">
          <div className="wb-jobs-pipe__step-bar-fill" style={{ width: percent + "%" }} />
        </div>
      ) : null}
      {note ? (
        <span className="wb-jobs-pipe__step-note" title={note}>
          {note}
        </span>
      ) : null}
    </div>
  );
}

export interface PipelineCardProps {
  job: JobRow;
  expanded: boolean;
  onToggle: () => void;
  onCancel: () => void;
  /** 父任务 `job.retry` = 从失败处续跑（后端 `resume_pipeline`）。 */
  onResume: () => void;
  onDelete?: () => void;
  onStepCancel: (jobId: string) => void;
  onStepRetry: (jobId: string) => void;
  onStepRerun: (step: PipelineStepSlot) => void;
  onFocusPending: (pendingId: string) => void;
  onFocusReview: (projectId: string) => void;
  menu: ContextMenuEntry[];
}

export function PipelineCard({
  job,
  expanded,
  onToggle,
  onCancel,
  onResume,
  onDelete,
  onStepCancel,
  onStepRetry,
  onStepRerun,
  onFocusPending,
  onFocusReview,
  menu,
}: PipelineCardProps): ReactNode {
  const kind = jobKind(job);
  const badge = jobStatusBadge(job);
  const stats = pipelineStats(job);
  const groups = collectPipelineGroups(job);
  const action = pipelineActionOf(job);
  const pipelineActive =
    isActiveJobStatus(job.status) &&
    ((badge.state !== "waiting_review" && badge.state !== "waiting_merge") || stats.running !== null);
  const terminal = isTerminalJobStatus(job.status);
  const pendingId = pendingMergeIdOf(job);
  const percent = Math.round((Number(job.progress) || 0) * 100);
  const kindLabel = t(jobKindKey(kind));
  const rawTitle = String(job.target_title ?? "").trim() || kindLabel || String(job.id);
  const isMulti = isMultiProjectPipeline(job);
  const title = isMulti
    ? t("jobs.pipeline.multiTitle", { name: pipelineParentTitle(job, kindLabel), count: pipelineProjectCount(job) })
    : rawTitle || String(job.id);
  const showKindBadge = Boolean(kindLabel && kindLabel !== title);
  const summary = pipelineSummary(job, stats, expanded);

  return (
    <li className="wb-jobs-pipe" data-testid={"jobs-pipe-" + job.id}>
      <ContextMenu items={menu} contentTestId="jobs-context-menu" maxWidth={320}>
        <div
          className="wb-queue__row wb-jobs-pipe__row"
          data-job-id={job.id}
          data-status={String(job.status ?? "")}
          tabIndex={0}
        >
          <span className="wb-queue__icon" aria-hidden="true">
            <Icon icon={Workflow} size={13} />
          </span>
          <span className="wb-queue__text">
            <span className="wb-queue__title" title={title}>
              {title}
            </span>
            {summary ? (
              <span className="wb-queue__stage wb-muted" data-testid="jobs-stage" title={summary}>
                {summary}
              </span>
            ) : null}
          </span>
          {showKindBadge ? (
            <span className="wb-jobs__type" data-testid="jobs-pipe-type">
              {kindLabel}
            </span>
          ) : null}
          <span
            className="wb-status-pill wb-queue__status"
            data-tone={badge.tone}
            data-status={badge.state}
            data-testid="jobs-pipe-badge"
          >
            {t(badge.key as I18nKey)}
          </span>
          <span className="wb-queue__progress">
            <span className="wb-queue__progress-track">
              <span className="wb-queue__progress-fill" style={{ width: percent + "%" }} />
            </span>
            <span className="wb-queue__progress-text tnum">{percent}%</span>
          </span>
        </div>
        <div className="wb-jobs-pipe__controls">
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid={"jobs-pipe-toggle-" + job.id}
            aria-expanded={expanded}
            onClick={onToggle}
          >
            <span className="wb-jobs-pipe__chevron" data-open={expanded ? "true" : "false"} aria-hidden="true">
              <Icon icon={ChevronRight} size={14} />
            </span>
            <span>
              {t(expanded ? "jobs.collapseSteps" : "jobs.expandSteps", { done: stats.done, total: stats.total })}
            </span>
          </button>
          {action === "cancel" ? (
            <button
              type="button"
              className="wb-button wb-button--ghost"
              data-testid={"jobs-pipe-cancel-" + job.id}
              onClick={onCancel}
            >
              <Icon icon={Ban} size={13} />
              <span>{t("menu.jobs.cancel")}</span>
            </button>
          ) : null}
          {action === "retry" ? (
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid={"jobs-pipe-resume-" + job.id}
              onClick={onResume}
            >
              <Icon icon={RotateCcw} size={13} />
              <span>{t("jobs.action.resume")}</span>
            </button>
          ) : null}
          {terminal && onDelete ? (
            <button
              type="button"
              className="wb-button wb-button--ghost wb-button--icon wb-jobs__delete-btn"
              aria-label={t("menu.jobs.delete")}
              title={t("menu.jobs.delete")}
              data-testid={"jobs-pipe-delete-" + job.id}
              onClick={onDelete}
            >
              <Icon icon={Trash2} size={13} />
            </button>
          ) : null}
        </div>
      </ContextMenu>

      <div className="wb-accordion" data-open={expanded ? "true" : "false"} aria-hidden={!expanded}>
        <div className="wb-accordion__inner">
          <div
            className="wb-jobs-pipe__drawer"
            data-testid={expanded ? "jobs-pipe-drawer-" + job.id : undefined}
          >
            {groups.length === 0 ? (
              <span className="wb-muted">{t("jobs.pipeline.emptySteps")}</span>
            ) : (
              groups.map((group) => (
                <div key={group.key} className="wb-jobs-pipe__group" data-group-key={group.key}>
                  {group.showHead ? (
                    <div className="wb-jobs-pipe__group-head">
                      <span className="wb-jobs-pipe__group-title" title={group.title}>
                        {group.title}
                      </span>
                      <span className="wb-jobs-pipe__group-count tnum">
                        {group.doneCount + "/" + group.steps.length}
                      </span>
                    </div>
                  ) : null}
                  {group.steps.map((step, index) => {
                    const stepKey = String(step.step_key || "") || String(step.module || "step") + ":" + index;
                    return (
                      <PipelineStepRow
                        key={stepKey}
                        step={step}
                        stepKey={stepKey}
                        pendingId={pendingId}
                        pipelineActive={pipelineActive}
                        onCancel={onStepCancel}
                        onRetry={onStepRetry}
                        onRerun={onStepRerun}
                        onFocusPending={onFocusPending}
                        onFocusReview={onFocusReview}
                      />
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </li>
  );
}
