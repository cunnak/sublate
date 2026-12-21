/**
 * pages/clip/ExportQueueSection.tsx —— 切片导出历史（#15）。
 * ---------------------------------------------------------------------------
 * 数据源是 clip.exports（任务状态 + 产出文件是否还在），按 batch_id 分组。
 * 失败/取消行给「重试」（job.retry），成功且文件还在的行给「在文件夹中显示」（fs.reveal）。
 * 重试是写操作：整批按顺序发，busy 期间按钮全禁用。
 */
import { useCallback, useMemo, useState, type ReactNode } from "react";

import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { ErrorLine, formatBytes, formatMs, PageSection } from "../business-shared";
import {
  exportStatusKey,
  exportStatusTone,
  groupExportRows,
  isExportFailed,
  type ClipExportRow,
} from "./clip-logic";

const MODE_LABELS: Record<string, I18nKey> = {
  precise: "clip.spec.precise",
  fast: "clip.spec.fast",
};

const SUBTITLE_LABELS: Record<string, I18nKey> = {
  none: "clip.subtitle.none",
  soft: "clip.subtitle.soft",
  hard: "clip.subtitle.hard",
};

const VERTICAL_LABELS: Record<string, I18nKey> = {
  center: "clip.vertical.mode.center",
  blur: "clip.vertical.mode.blur",
  follow: "clip.vertical.mode.follow",
};

export interface ClipExportQueueProps {
  rows: ClipExportRow[];
  loading: boolean;
  onChanged: () => void;
}

function specTags(row: ClipExportRow): string[] {
  const out: string[] = [];
  if (row.aspect) out.push(t("clip.spec.aspect") + " " + row.aspect);
  if (row.verticalMode) {
    const key = VERTICAL_LABELS[row.verticalMode];
    out.push(t("clip.spec.vertical") + " " + (key ? t(key) : row.verticalMode));
  }
  if (row.mode) {
    const key = MODE_LABELS[row.mode];
    out.push(t("clip.spec.mode") + " " + (key ? t(key) : row.mode));
  }
  if (row.subtitleMode) {
    const key = SUBTITLE_LABELS[row.subtitleMode];
    out.push(t("clip.spec.subtitle") + " " + (key ? t(key) : row.subtitleMode));
  }
  out.push(t("clip.spec.duration") + " " + formatMs(row.durationMs));
  out.push(t("clip.spec.size") + " " + formatBytes(row.bytes));
  return out;
}

export function ClipExportQueue({ rows, loading, onChanged }: ClipExportQueueProps): ReactNode {
  const [busy, setBusy] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const batches = useMemo(() => groupExportRows(rows), [rows]);

  const retryJobs = useCallback(async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return;
    setBusy(true);
    setError("");
    try {
      for (const id of ids) {
        await callRawRpc("job.retry", { id });
      }
      setMessage(t("clip.exports.retryDone", { id: ids.join(", ") }));
      onChanged();
    } catch (caught: unknown) {
      setError(resolveUnknownError(caught));
    } finally {
      setBusy(false);
    }
  }, [onChanged]);

  const reveal = useCallback(async (path: string): Promise<void> => {
    if (!path) return;
    setError("");
    try {
      // 走 subtitle.reveal_export（放行工作区 + 已登记 export 资产 + fs.pick 外部目录），
      // 避免自定义输出目录在工作区外时被 fs.reveal 白名单拒绝。
      await callRawRpc("subtitle.reveal_export", { path });
    } catch (caught: unknown) {
      setError(resolveUnknownError(caught));
    }
  }, []);

  return (
    <PageSection title={t("clip.exports.title")} testId="clip-exports-section">
      {loading ? <div className="wb-page__empty-inline">{t("clip.exports.loading")}</div> : null}
      {!loading && rows.length === 0 ? (
        <div className="wb-page__empty-inline" data-testid="clip-exports-empty">{t("clip.exports.empty")}</div>
      ) : null}
      {message ? <div className="wb-page__notice" data-testid="clip-exports-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}
      <div className="wb-clip-exports" data-testid="clip-exports-list">
        {batches.map((batch) => (
          <div key={batch.batchId} className="wb-clip-exports__group">
            <div className="wb-clip-exports__head">
              <span className="wb-clip-exports__name" title={batch.batchId}>
                {t("clip.exports.batch", { count: batch.rows.length })}
              </span>
              <span className="wb-clip-exports__spec">
                {t("clip.exports.batchStats", { ok: batch.ok, failed: batch.failed, running: batch.running })}
              </span>
              {batch.failed > 0 ? (
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid="clip-exports-retry-batch"
                  disabled={busy}
                  onClick={() => {
                    void retryJobs(batch.rows.filter((row) => isExportFailed(row.status)).map((row) => row.jobId));
                  }}
                >
                  {t("clip.exports.retryBatch")}
                </button>
              ) : null}
            </div>
            <ul className="wb-clip-exports__list">
              {batch.rows.map((row) => (
                <li key={row.jobId} className="wb-clip-exports__row" data-job-id={row.jobId}>
                  <div className="wb-clip-exports__main">
                    <span className="wb-clip-exports__name">{row.name || row.path || row.jobId}</span>
                    <span className="wb-clip-exports__specs">
                      <span className="wb-clip-badge" data-tone={exportStatusTone(row)}>
                        {t(exportStatusKey(row))}
                      </span>
                      {specTags(row).map((spec) => (
                        <span key={spec} className="wb-clip-exports__spec">{spec}</span>
                      ))}
                    </span>
                    {row.note ? <p className="wb-clip-exports__note">{row.note}</p> : null}
                    {row.error ? (
                      <p className="wb-clip-exports__note" data-tone="danger" data-testid="clip-exports-error">
                        {row.error}
                      </p>
                    ) : null}
                  </div>
                  <div className="wb-clip-exports__actions">
                    {row.status === "succeeded" && row.exists ? (
                      <button
                        type="button"
                        className="wb-button wb-button--ghost"
                        data-testid="clip-exports-reveal"
                        onClick={() => { void reveal(row.path); }}
                      >
                        {t("clip.exports.reveal")}
                      </button>
                    ) : null}
                    {isExportFailed(row.status) ? (
                      <button
                        type="button"
                        className="wb-button wb-button--secondary"
                        data-testid="clip-exports-retry"
                        disabled={busy}
                        onClick={() => { void retryJobs([row.jobId]); }}
                      >
                        {t("clip.exports.retry")}
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </PageSection>
  );
}
