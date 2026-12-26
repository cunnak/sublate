/**
 * CaptureQueuePanel.tsx —— 工作台「解析队列」真实面板（Sublate Parity 批次 6 · #20）。
 * ---------------------------------------------------------------------------
 * 两块真数据，都接事件自动刷新：
 *   - 最近 download.batch 批次（job.list），失败批次给「重试失败项」（download.retry_failed）；
 *   - 待确认合并队列（task_mode.pending_merges），给「确认合并」/「取消」。
 *
 * 失败项口径与 CapturePage 的 RecentDownloadsSection 同源：走 capture-logic.failedItemsOf，
 * 也就是后端 failed_items() 那把尺（status !== "succeeded" 即失败）。
 * result 可能是老任务留下的 JSON 串，不解析的话失败项恒为 0。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, RefreshCw, RotateCcw, X } from "lucide-react";

import { Icon } from "../components/ui/Icon";
import { t, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { asRecord, asRows, pickNumber, pickString, type Obj } from "../pages/business-shared";
import { failedItemsOf } from "../pages/capture-logic";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";
import "../styles/dock-panels.css";

const DOWNLOAD_BATCH_TYPE = "download.batch";
/** 任务心跳会连着推一串，合并成一次重读（与 CapturePage 的 RECENT_RELOAD_DEBOUNCE_MS 同值）。 */
const RELOAD_DEBOUNCE_MS = 400;
const MAX_BATCH_ROWS = 8;

/** 批次状态 → 徽章词条与色调（后端枚举是英文，界面不许直接显示）。 */
const STATUS_MAP: Readonly<Record<string, { key: I18nKey; tone: "ok" | "warn" | "danger" | "muted" }>> = {
  queued: { key: "capture.recent.status.queued", tone: "muted" },
  running: { key: "capture.recent.status.running", tone: "warn" },
  succeeded: { key: "capture.recent.status.succeeded", tone: "ok" },
  failed: { key: "capture.recent.status.failed", tone: "danger" },
  canceled: { key: "capture.recent.status.canceled", tone: "muted" },
};

function resultOf(row: Obj): unknown {
  const raw = row.result;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

export interface CaptureQueuePanelProps {
  panelId: string;
}

export function CaptureQueuePanel({ panelId }: CaptureQueuePanelProps): ReactNode {
  const [batches, setBatches] = useState<Obj[]>([]);
  /** 全站共享的刷新旋转：点一下至少转满一圈，load 没回来就继续转。 */
  const refreshSpin = useRefreshSpin();
  const [pending, setPending] = useState<Obj[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyId, setBusyId] = useState<string>("");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const timerRef = useRef<number | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [jobRaw, mergeRaw] = await Promise.all([
        callRawRpc("job.list", {}),
        callRawRpc("task_mode.pending_merges", {}),
      ]);
      const jobRows = Array.isArray(jobRaw) ? asRows(jobRaw) : asRows(asRecord(jobRaw).jobs);
      setBatches(jobRows.filter((row) => pickString(row, ["type"]) === DOWNLOAD_BATCH_TYPE).slice(0, MAX_BATCH_ROWS));
      const mergeRecord = asRecord(mergeRaw);
      const items = asRows(mergeRecord.items);
      setPending(items.length > 0 ? items : asRows(mergeRecord.pending));
      setError("");
    } catch (caught: unknown) {
      setError(resolveUnknownError(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /* job.created / job.updated / job.finished 会连着推一串，debounce 成一次重读。 */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge || typeof bridge.onEvent !== "function") return;
    const schedule = (): void => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void load();
      }, RELOAD_DEBOUNCE_MS);
    };
    const off = bridge.onEvent((event) => {
      if (
        event.name === "job.created"
        || event.name === "job.updated"
        || event.name === "job.finished"
        || event.name === "task_mode.pending_merges"
        || event.name === "task_mode.waiting_merge"
      ) {
        schedule();
      }
    });
    return () => {
      if (typeof off === "function") off();
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [load]);

  const guard = useCallback(async (id: string, task: () => Promise<string>): Promise<void> => {
    setBusyId(id);
    setError("");
    setMessage("");
    try {
      setMessage(await task());
      await load();
    } catch (caught: unknown) {
      setError(resolveUnknownError(caught));
    } finally {
      setBusyId("");
    }
  }, [load]);

  const retry = (jobId: string): void => {
    void guard(jobId, async () => {
      const raw = asRecord(await callRawRpc("download.retry_failed", { id: jobId }));
      return t("dock.queue.retried", {
        count: pickNumber(raw, ["count"]) ?? 0,
        id: pickString(asRecord(raw.job), ["id"]),
      });
    });
  };

  const confirmMerge = (pendingId: string): void => {
    void guard(pendingId, async () => {
      const raw = asRecord(await callRawRpc("task_mode.confirm_merge", { pending_id: pendingId }));
      return t("dock.queue.confirmed", { id: pickString(asRecord(raw.job), ["id"]) });
    });
  };

  const cancelMerge = (pendingId: string): void => {
    void guard(pendingId, async () => {
      await callRawRpc("task_mode.cancel_merge", { pending_id: pendingId });
      return t("dock.queue.canceled");
    });
  };

  return (
    <div className="wb-panel" data-dock-panel={panelId}>
      <div className="wb-panel__body wb-dock-panel" data-testid="panel-capture-queue">
        <div className="wb-dock-panel__row">
          <span className="wb-dock-panel__group-title">{t("dock.queue.title")}</span>
          <button type="button" className="wb-button wb-button--ghost" data-testid="panel-queue-refresh" onClick={() => { refreshSpin.trigger(load); }}>
            <Icon icon={RefreshCw} size={14} className={refreshSpin.spinClassName} />
           <span>{t("dock.queue.refresh")}</span>
          </button>
        </div>

        {loading ? <p className="wb-dock-panel__note" data-testid="panel-queue-loading">{t("dock.queue.loading")}</p> : null}
        {!loading && batches.length === 0 ? (
          <p className="wb-dock-panel__note" data-testid="panel-queue-empty">{t("dock.queue.empty")}</p>
        ) : null}

        <ul className="wb-dock-panel__list" data-testid="panel-queue-batches">
          {batches.map((job) => {
            const jobId = pickString(job, ["id"]);
            const status = pickString(job, ["status"]);
            const badge = STATUS_MAP[status] ?? { key: "capture.recent.status.unknown" as I18nKey, tone: "muted" as const };
            const failed = failedItemsOf(resultOf(job));
            const title = pickString(job, ["target_title"]) || jobId;
            return (
              <li key={jobId} className="wb-dock-panel__item" data-testid={"panel-queue-batch-" + jobId}>
                <div className="wb-dock-panel__item-main">
                  <span className="wb-dock-panel__item-title" title={title}>{title}</span>
                  <span className="wb-dock-panel__item-detail">
                    {failed.length > 0
                      ? t("capture.recent.failed", {
                        count: failed.length,
                        titles: failed.slice(0, 2).map((row) => row.title || row.bvid).join(t("common.enumSep")),
                      })
                      : status === "failed" ? t("capture.recent.failedBatch") : status === "succeeded" ? t("capture.recent.complete") : ""}
                  </span>
                </div>
                <span className="wb-status-pill" data-tone={badge.tone}>{t(badge.key)}</span>
                {failed.length > 0 ? (
                  <div className="wb-dock-panel__actions">
                    <button
                      type="button"
                      className="wb-button wb-button--ghost"
                      data-testid={"panel-queue-retry-" + jobId}
                      disabled={busyId === jobId}
                      onClick={() => retry(jobId)}
                    >
                      <Icon icon={RotateCcw} size={14} />
                      <span>{t("dock.queue.retry", { count: failed.length })}</span>
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>

        <div className="wb-dock-panel__group">
          <span className="wb-dock-panel__group-title">{t("dock.queue.mergeTitle")}</span>
          {!loading && pending.length === 0 ? (
            <p className="wb-dock-panel__note" data-testid="panel-queue-merge-empty">{t("dock.queue.mergeEmpty")}</p>
          ) : null}
          <ul className="wb-dock-panel__list" data-testid="panel-queue-merges">
            {pending.map((item) => {
              const pendingId = pickString(item, ["id"]);
              const segments = asRows(item.segments);
              return (
                <li key={pendingId} className="wb-dock-panel__item" data-testid={"panel-queue-merge-" + pendingId}>
                  <div className="wb-dock-panel__item-main">
                    <span className="wb-dock-panel__item-title">{pickString(item, ["title"]) || pendingId}</span>
                    <span className="wb-dock-panel__item-detail">
                      {t(segments.length === 1 ? "dock.queue.segments.one" : "dock.queue.segments", { count: segments.length })}
                      {pickString(item, ["mode"]) ? " · " + pickString(item, ["mode"]) : ""}
                    </span>
                  </div>
                  <div className="wb-dock-panel__actions">
                    <button
                      type="button"
                      className="wb-button wb-button--primary"
                      data-testid={"panel-queue-merge-confirm-" + pendingId}
                      disabled={busyId === pendingId}
                      onClick={() => confirmMerge(pendingId)}
                    >
                      <Icon icon={Check} size={14} />
                      <span>{t("dock.queue.confirm")}</span>
                    </button>
                    <button
                      type="button"
                      className="wb-button wb-button--ghost"
                      data-testid={"panel-queue-merge-cancel-" + pendingId}
                      disabled={busyId === pendingId}
                      onClick={() => cancelMerge(pendingId)}
                    >
                      <Icon icon={X} size={14} />
                      <span>{t("dock.queue.cancel")}</span>
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        {message ? <p className="wb-dock-panel__note" data-testid="panel-queue-message">{message}</p> : null}
        {error ? <p className="wb-dock-panel__error" data-testid="panel-queue-error">{error}</p> : null}
      </div>
    </div>
  );
}
