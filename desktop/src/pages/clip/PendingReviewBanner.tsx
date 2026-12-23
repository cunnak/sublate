/**
 * PendingReviewBanner.tsx —— 切片台「人工挑片」工作条（Batch 2 · D2 / D5 / D6）。
 * ---------------------------------------------------------------------------
 * 当当前项目存在处于 `clip.review` 挂起态的流水线时，在候选列表上方渲染完整挑片工作条：
 *   - 实时已勾统计（X 章 + Y 高光）与多集待挑队列位置；
 *   - 后续步骤链 + 基于当前勾选类型的预计跳过提示；
 *   - 「仅看已勾」筛选开关、确认放行与取消后续按钮。
 */
import type { ReactNode } from "react";

import type { PendingClipReviewItem, PendingReviewStepDetail } from "../../../shared/ipc-contract";
import { t } from "../../i18n";

export interface ReviewStepPreviewItem {
  module: string;
  label: string;
  scope: string;
  willSkip: boolean;
  skipReason: "" | "segmentsOnly";
}

export interface ReviewPreviewSummary {
  steps: ReviewStepPreviewItem[];
  activeSteps: ReviewStepPreviewItem[];
  skippedSteps: ReviewStepPreviewItem[];
}

/**
 * 纯函数：结合 `remaining_step_details`（缺省时回落 `remaining_steps`/`remaining_labels`）
 * 与当前勾选的章节/高光数量，计算预计执行与预计跳过的下游步骤（D5-2a / D6-2）。
 */
export function evaluateReviewStepPreview(
  review:
    | Pick<PendingClipReviewItem, "remaining_steps" | "remaining_labels" | "remaining_step_details">
    | null
    | undefined,
  selection: { segmentCount: number; highlightCount: number },
): ReviewPreviewSummary {
  if (!review) {
    return { steps: [], activeSteps: [], skippedSteps: [] };
  }
  const details: PendingReviewStepDetail[] = Array.isArray(review.remaining_step_details)
    ? review.remaining_step_details
    : [];

  const steps: ReviewStepPreviewItem[] = [];
  if (details.length > 0) {
    let sawHighlightsStep = false;
    for (const detail of details) {
      const mod = String(detail?.module ?? "");
      const label = String(detail?.label ?? "") || mod;
      const scope = String(detail?.scope ?? "");
      const kinds = Array.isArray(detail?.eligible_kinds) ? detail.eligible_kinds : [];
      const isSegmentOnly = kinds.length > 0 && kinds.every((k) => k === "segment");
      const usesPicked =
        scope === "picked" || (scope === "picked_with_highlights" && !sawHighlightsStep);
      const willSkip =
        usesPicked
        && isSegmentOnly
        && selection.segmentCount === 0
        && selection.highlightCount > 0;
      steps.push({
        module: mod,
        label,
        scope,
        willSkip,
        skipReason: willSkip ? "segmentsOnly" : "",
      });
      if (mod === "clip.highlights" && !willSkip) {
        sawHighlightsStep = true;
      }
    }
  } else {
    const rawSteps = Array.isArray(review.remaining_steps) ? review.remaining_steps : [];
    const rawLabels = Array.isArray(review.remaining_labels) ? review.remaining_labels : [];
    const len = Math.max(rawSteps.length, rawLabels.length);
    for (let i = 0; i < len; i += 1) {
      const mod = String(rawSteps[i] ?? "");
      const label = String(rawLabels[i] ?? "") || mod;
      if (!label) continue;
      steps.push({
        module: mod,
        label,
        scope: "",
        willSkip: false,
        skipReason: "",
      });
    }
  }

  return {
    steps,
    activeSteps: steps.filter((item) => !item.willSkip),
    skippedSteps: steps.filter((item) => item.willSkip),
  };
}

export interface PendingReviewBannerProps {
  review: PendingClipReviewItem | null;
  selectedCount: number;
  segmentCount?: number;
  highlightCount?: number;
  onlyChecked?: boolean;
  onToggleOnlyChecked?: () => void;
  queueIndex?: number;
  queueTotal?: number;
  onSelectNextReview?: () => void;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function PendingReviewBanner({
  review,
  selectedCount,
  segmentCount = 0,
  highlightCount = 0,
  onlyChecked = false,
  onToggleOnlyChecked,
  queueIndex = 0,
  queueTotal = 1,
  onSelectNextReview,
  busy,
  onConfirm,
  onCancel,
}: PendingReviewBannerProps): ReactNode {
  if (!review) return null;

  const sep = t("common.enumSep");
  const preview = evaluateReviewStepPreview(review, { segmentCount, highlightCount });
  const activeText = preview.activeSteps.map((item) => item.label).join(sep);
  const skippedText = preview.skippedSteps.map((item) => item.label).join(sep);

  const breakdownText =
    selectedCount === 0
      ? t("clip.review.breakdownEmpty")
      : segmentCount > 0 && highlightCount > 0
        ? t("clip.review.breakdownBoth", { segments: segmentCount, highlights: highlightCount })
        : segmentCount > 0
          ? t("clip.review.breakdownSegments", { segments: segmentCount })
          : highlightCount > 0
            ? t("clip.review.breakdownHighlights", { highlights: highlightCount })
            : t("clip.review.selectedCount", { count: selectedCount });

  return (
    <div
      className="wb-clip-review-banner"
      data-testid="clip-review-banner"
      data-review-id={review.review_id}
    >
      <div className="wb-clip-review-banner__top">
        <div className="wb-clip-review-banner__info">
          <span className="wb-clip-review-banner__title">{t("clip.review.bannerTitle")}</span>
          {queueTotal > 1 ? (
            <span className="wb-clip-review-banner__queue" data-testid="clip-review-queue">
              {t("clip.review.queueCount", { current: queueIndex + 1, total: queueTotal })}
            </span>
          ) : null}
          <span className="wb-clip-review-banner__sep" aria-hidden="true">·</span>
          <span className="wb-clip-review-banner__breakdown" data-testid="clip-review-breakdown">
            {breakdownText}
          </span>
        </div>
        <div className="wb-clip-review-banner__actions">
          {onToggleOnlyChecked ? (
            <button
              type="button"
              className="wb-button wb-button--ghost wb-clip-review-banner__filter"
              data-testid="clip-review-only-checked"
              aria-pressed={onlyChecked}
              disabled={!onlyChecked && selectedCount === 0}
              onClick={onToggleOnlyChecked}
            >
              {t("clip.review.onlyChecked")}
            </button>
          ) : null}
          {queueTotal > 1 && onSelectNextReview ? (
            <button
              type="button"
              className="wb-button wb-button--ghost"
              data-testid="clip-review-switch-next"
              disabled={busy}
              onClick={onSelectNextReview}
            >
              {t("clip.review.switchNext")}
            </button>
          ) : null}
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
      {preview.steps.length > 0 ? (
        <div className="wb-clip-review-banner__preview" data-testid="clip-review-skip-preview">
          {activeText ? (
            <span className="wb-clip-review-banner__meta">
              {t("clip.review.remaining", { steps: activeText })}
            </span>
          ) : null}
          {skippedText ? (
            <span className="wb-clip-review-banner__skip" data-testid="clip-review-skip-warning">
              {t("clip.review.skipExpected", { steps: skippedText })}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
