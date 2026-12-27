/**
 * SubtitlePendingBar.tsx —— 上次未走完的优化 / 断句复核摘要条。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { pickNumber, pickString, type Obj } from "../business-shared";

interface SubtitlePendingBarProps {
  pendingOptimize: Obj | null;
  pendingSplit: Obj | null;
  busy: boolean;
  onLoadOptimize: (jobId: string) => void;
  onApplyPendingOptimize: (jobId: string) => void;
  onLoadSplit: (jobId: string) => void;
  onApplyPendingSplit: (jobId: string) => void;
  onDiscardPending: (kind: "optimize" | "split", jobId: string) => void;
}

export function SubtitlePendingBar({
  pendingOptimize,
  pendingSplit,
  busy,
  onLoadOptimize,
  onApplyPendingOptimize,
  onLoadSplit,
  onApplyPendingSplit,
  onDiscardPending,
}: SubtitlePendingBarProps): ReactNode {
  if (!pendingOptimize && !pendingSplit) return null;
  return (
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
              if (jobId) onLoadOptimize(jobId);
            }}
            data-testid="subtitle-pending-optimize-load"
          >{t("subtitle.pending.load")}</button>
          <button
            type="button"
            className="wb-button wb-button--ghost"
            disabled={busy}
            onClick={() => {
              const jobId = pickString(pendingOptimize, ["job_id"]);
              if (jobId) onApplyPendingOptimize(jobId);
            }}
            data-testid="subtitle-pending-optimize-apply"
          >{t("subtitle.pending.applyAll")}</button>
          <button
            type="button"
            className="wb-button wb-button--ghost"
            disabled={busy}
            onClick={() => {
              const jobId = pickString(pendingOptimize, ["job_id"]);
              if (jobId) onDiscardPending("optimize", jobId);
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
              if (jobId) onLoadSplit(jobId);
            }}
            data-testid="subtitle-pending-split-load"
          >{t("subtitle.pending.load")}</button>
          <button
            type="button"
            className="wb-button wb-button--ghost"
            disabled={busy}
            onClick={() => {
              const jobId = pickString(pendingSplit, ["job_id"]);
              if (jobId) onApplyPendingSplit(jobId);
            }}
            data-testid="subtitle-pending-split-apply"
          >{t("subtitle.pending.applyAll")}</button>
          <button
            type="button"
            className="wb-button wb-button--ghost"
            disabled={busy}
            onClick={() => {
              const jobId = pickString(pendingSplit, ["job_id"]);
              if (jobId) onDiscardPending("split", jobId);
            }}
            data-testid="subtitle-pending-split-dismiss"
          >{t("subtitle.pending.dismiss")}</button>
        </div>
      ) : null}
    </div>
  );
}
