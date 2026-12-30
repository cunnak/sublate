/**
 * RecentDownloadsSection.tsx —— 最近下载批次与失败项重试（Sublate Parity 批次 1 · #19）。
 * ---------------------------------------------------------------------------
 * 真源是 `video_workbench/web/js/pages/newtask.js` 的 `recentCard` / `paintRecent`：
 * 取 `job.list` 里 `type === "download.batch"` 的最近 4 条，统计每批的失败项，
 * 给「重试失败项（N）」与（装了 BBDown 时的）「用 BBDown 重试」两个出口。
 *
 * 失败项口径走 `capture-logic.failedItemsOf`（`status !== "succeeded"` 即失败，
 * 与后端 `failed_items()` 同一把尺）；BBDown 是否可用走 `backendReady`。
 * **换后端是用户手动点的兜底，页面不会因为 yt-dlp 失败就自动切。**
 */
import { type ReactNode } from "react";
import { RefreshCw, RotateCcw, Workflow, Wrench } from "lucide-react";

import type { DownloadBackendsResult, WbJobSnapshot } from "../../../shared/ipc-contract";
import { Icon } from "../../components/ui/Icon";
import { useRefreshSpin } from "../../components/ui/useRefreshSpin";
import { LoadingLine, PageSection } from "../business-shared";
import { t, type I18nKey } from "../../i18n";
import {
  backendReady,
  failedItemsOf,
  pipelineForBatch,
  pipelineSummaryOf,
  succeededProjectIdsOf,
  type PipelineSummary,
} from "../capture-logic";
import { localizeModuleLabelText, localizeTaskModeNameText } from "../../i18n/catalog-labels";
import { downloadQualityNoticeOf } from "./download-quality";

/** 批次状态 → 徽章词条与色调（后端枚举是英文，界面不许直接显示）。 */
const STATUS_MAP: Readonly<Record<string, { key: I18nKey; tone: "ok" | "warn" | "danger" | "muted" }>> = {
  queued: { key: "capture.recent.status.queued", tone: "muted" },
  running: { key: "capture.recent.status.running", tone: "warn" },
  succeeded: { key: "capture.recent.status.succeeded", tone: "ok" },
  failed: { key: "capture.recent.status.failed", tone: "danger" },
  canceled: { key: "capture.recent.status.canceled", tone: "muted" },
};

/**
 * `result` 可能是对象，也可能是老任务留下的 JSON 串——不解析的话失败项恒为 0，
 * 用户会看到「批次完整结束」而实际上有一批失败。
 */
function resultOf(job: WbJobSnapshot): unknown {
  const raw = (job as { result?: unknown }).result;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

export interface RecentDownloadsSectionProps {
  rows: WbJobSnapshot[];
  backends: DownloadBackendsResult | null;
  loading: boolean;
  /** 正在重试的批次 id（按钮置灰用）。 */
  busyId: string;
  onRetry: (jobId: string, backend: string) => void;
  onRefresh: () => void;
  /** 完整 job.list：用来找每条下载批次关联的 pipeline.run 快照（旧调用不传就没有摘要）。 */
  jobs?: WbJobSnapshot[];
  /** 有成功下载项目时的「运行处理模式」入口；不传就不出按钮。 */
  onRunMode?: (projectIds: string[]) => void;
}

function pipelineSummaryText(summary: PipelineSummary): string {
  const mode = summary.modeName ? localizeTaskModeNameText(summary.modeName) : t("capture.recent.pipeline.fallbackMode");
  if (summary.state === "waiting_review") return t("capture.recent.pipeline.waitingReview", { mode });
  if (summary.state === "waiting_merge") return t("capture.recent.pipeline.waitingMerge", { mode });
  if (summary.state === "succeeded") return t("capture.recent.pipeline.succeeded", { mode });
  if (summary.state === "failed") return t("capture.recent.pipeline.failed", { mode });
  if (summary.state === "canceled") return t("capture.recent.pipeline.canceled", { mode });
  if (summary.state === "queued") return t("capture.recent.pipeline.queued", { mode });
  if (summary.state === "running") {
    if (summary.stepIndex > 0 && summary.stepTotal > 0 && summary.stepLabel) {
      return t("capture.recent.pipeline.running", {
        mode,
        index: summary.stepIndex,
        total: summary.stepTotal,
        label: localizeModuleLabelText(summary.stepLabel),
        percent: summary.percent,
      });
    }
    return t("capture.recent.pipeline.runningNoStep", { mode, percent: summary.percent });
  }
  return t("capture.recent.pipeline.unknown", { mode });
}

export function RecentDownloadsSection({
  rows,
  backends,
  loading,
  busyId,
  onRetry,
  onRefresh,
  jobs = [],
  onRunMode,
}: RecentDownloadsSectionProps): ReactNode {
  /** 全站共享的刷新旋转：点一下至少转满一圈，onRefresh 没回来就继续转。 */
  const refreshSpin = useRefreshSpin();
  const bbdownReady = backendReady(backends, "bbdown");
  const anyFailed = rows.some((job) => failedItemsOf(resultOf(job)).length > 0);
  /** 没有任何批次时整块不渲染：一张只有标题和「暂无」的卡不携带信息。 */
  if (!loading && rows.length === 0) return null;

  return (
    <PageSection
      title={t("capture.recent.title")}
      info={t("capture.recent.hint")}
      testId="capture-recent-section"
      actions={
        <button
          type="button"
          className="wb-button wb-button--ghost"
          data-testid="capture-recent-refresh"
          onClick={() => refreshSpin.trigger(onRefresh)}
        >
          <Icon icon={RefreshCw} size={14} className={refreshSpin.spinClassName} />
          <span>{t("capture.recent.refresh")}</span>
        </button>
      }
    >
      {loading && rows.length === 0 ? <LoadingLine label={t("capture.recent.loading")} /> : null}
      {!loading && rows.length === 0 ? (
        <div className="wb-page__empty-inline" data-testid="capture-recent-empty">
          {t("capture.recent.empty")}
        </div>
      ) : null}

      {rows.map((job) => {
        const failed = failedItemsOf(resultOf(job));
        const status = String(job.status ?? "");
        const badge = STATUS_MAP[status] ?? { key: "capture.recent.status.unknown" as I18nKey, tone: "muted" as const };
        const jobId = String(job.id ?? "");
        const succeededIds = succeededProjectIdsOf(resultOf(job));
        const qualityNotice = downloadQualityNoticeOf(resultOf(job));
        const summary = pipelineSummaryOf(pipelineForBatch(jobs, jobId));
        /** 后端没给 target_title 时回落到中文「下载批次」——绝不把 job_xxx 裸显给用户。 */
        const batchTitle = String(job.target_title ?? "").trim() || t("capture.recent.batchFallback");
        const busy = busyId === jobId;
        const titles = failed
          .slice(0, 2)
          .map((row) => row.title || row.bvid)
          .join(t("common.enumSep"));
        return (
          <div key={job.id} className="wb-capture-recent__row" data-testid={"capture-recent-row-" + job.id}>
            <div className="wb-capture-recent__text">
              {/* job.id 只留在 tooltip 里，排查用；可见文案一律走 i18n。 */}
              <span className="wb-capture-recent__id" title={jobId}>
                {batchTitle}
              </span>
              <span className="wb-status-pill" data-tone={badge.tone}>
                {t(badge.key)}
              </span>
              {failed.length ? (
                <span className="wb-capture-recent__note wb-muted">
                  {t("capture.recent.failed", { count: failed.length, titles })}
                </span>
              ) : status === "failed" ? (
                <span className="wb-capture-recent__note wb-muted">{t("capture.recent.failedBatch")}</span>
              ) : status === "succeeded" ? (
                <span className="wb-capture-recent__note wb-muted">{t("capture.recent.complete")}</span>
              ) : null}
              {qualityNotice ? (
                <span
                  className="wb-status-pill"
                  data-tone={qualityNotice.kind === "downgraded" ? "warn" : "muted"}
                  data-testid={"capture-recent-quality-" + job.id}
                  title={qualityNotice.message || undefined}
                >
                  {qualityNotice.kind === "downgraded"
                    ? t("capture.recent.quality.downgraded", {
                        count: qualityNotice.count, requested: qualityNotice.requested, actual: qualityNotice.actual,
                      })
                    : t("capture.recent.quality.sourceCapped", {
                        count: qualityNotice.count, requested: qualityNotice.requested, actual: qualityNotice.actual,
                      })}
                </span>
              ) : null}
              {summary ? (
                <span
                  className="wb-capture-recent__pipeline wb-muted"
                  data-testid={"capture-recent-pipeline-" + job.id}
                  data-state={summary.state}
                >
                  {pipelineSummaryText(summary)}
                </span>
              ) : null}
            </div>
            <div className="wb-capture-recent__actions">
              {failed.length ? (
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid={"capture-recent-retry-" + job.id}
                  disabled={busy}
                  onClick={() => onRetry(job.id, "")}
                >
                  <Icon icon={RotateCcw} size={14} />
                  <span>{t("capture.recent.retry", { count: failed.length })}</span>
                </button>
              ) : null}
              {failed.length && bbdownReady ? (
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  data-testid={"capture-recent-bbdown-" + job.id}
                  disabled={busy}
                  onClick={() => onRetry(job.id, "bbdown")}
                >
                  <Icon icon={Wrench} size={14} />
                  <span>{t("capture.recent.retryBbdown")}</span>
                </button>
              ) : null}
              {succeededIds.length && onRunMode ? (
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  data-testid={"capture-recent-runmode-" + job.id}
                  title={t("capture.recent.runModeHint")}
                  onClick={() => onRunMode(succeededIds)}
                >
                  <Icon icon={Workflow} size={14} />
                  <span>{t("capture.recent.runMode")}</span>
                </button>
              ) : null}
            </div>
          </div>
        );
      })}

      {anyFailed && !bbdownReady ? (
        <div className="wb-page__notice" data-testid="capture-recent-no-bbdown">
          {t("capture.recent.noBbdown")}
        </div>
      ) : null}
    </PageSection>
  );
}
