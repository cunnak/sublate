/**
 * PendingReviewBanner.tsx —— 切片台「人工挑片确认」顶部紧凑状态条（Batch 3B）。
 * ---------------------------------------------------------------------------
 * 当当前项目存在处于 `clip.review` 挂起态的流水线时，在候选列表上方渲染一条
 * 克制的单行状态条，供用户勾选候选后确认恢复或取消后续步骤；无待确认项时返回 `null`。
 */
import type { ReactNode } from "react";

import type { PendingClipReviewItem } from "../../../shared/ipc-contract";
import { t } from "../../i18n";

export interface PendingReviewBannerProps {
  review: PendingClipReviewItem | null;
  selectedCount: number;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function PendingReviewBanner({
  review,
  selectedCount,
  busy,
  onConfirm,
  onCancel,
}: PendingReviewBannerProps): ReactNode {
  if (!review) return null;

  const remainingList =
    Array.isArray(review.remaining_labels) && review.remaining_labels.length > 0
      ? review.remaining_labels
      : Array.isArray(review.remaining_steps)
        ? review.remaining_steps
        : [];
  const remainingText = remainingList.join(t("common.enumSep"));

  return (
    <div
      className="wb-clip-review-banner"
      data-testid="clip-review-banner"
      data-review-id={review.review_id}
    >
      <div className="wb-clip-review-banner__info">
        <span className="wb-clip-review-banner__title">{t("clip.review.bannerTitle")}</span>
        <span className="wb-clip-review-banner__sep" aria-hidden="true">·</span>
        <span className="wb-clip-review-banner__meta">
          {t("clip.review.selectedCount", { count: selectedCount })}
          {remainingText ? ` · ${t("clip.review.remaining", { steps: remainingText })}` : ""}
        </span>
      </div>
      <div className="wb-clip-review-banner__actions">
        <button
          type="button"
          className="wb-button wb-button--primary"
          data-testid="clip-review-confirm"
          disabled={busy || selectedCount === 0}
          title={selectedCount === 0 ? t("clip.review.needSelection") : undefined}
          onClick={onConfirm}
        >
          {t("clip.review.confirm")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--ghost"
          data-testid="clip-review-cancel"
          disabled={busy}
          onClick={onCancel}
        >
          {t("clip.review.cancel")}
        </button>
      </div>
    </div>
  );
}
