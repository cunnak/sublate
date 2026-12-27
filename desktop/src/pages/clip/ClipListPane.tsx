/**
 * ClipListPane.tsx —— 切片台候选列表面板（待审条 / 下一条引导 / 多选条 / 空态引导 / 章节树）。
 */
import type { ReactNode } from "react";
import { ChevronsDownUp, ChevronsUpDown, X } from "lucide-react";

import type { PendingClipReviewItem } from "../../../shared/ipc-contract";
import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import { PageSection } from "../business-shared";
import { ChapterTreeList, collectCollapsibleIds } from "./ChapterTreeList";
import { buildChapterTree, type ClipCandidate } from "./clip-logic";
import type { CompactLevel } from "./clip-longform-actions";
import { PendingReviewBanner } from "./PendingReviewBanner";

interface ClipListPaneProps {
  loading: boolean;
  candidates: ClipCandidate[];
  chapterTree: ReturnType<typeof buildChapterTree>;
  visibleChapterTree: ReturnType<typeof buildChapterTree>;
  selectedId: string;
  checkedIds: string[];
  collapsedChapterIds: string[];
  onCollapsedChange: (ids: string[]) => void;
  activeReview: PendingClipReviewItem | null;
  selectedBreakdown: { segmentCount: number; highlightCount: number };
  onlyChecked: boolean;
  onToggleOnlyChecked: () => void;
  reviewQueueIndex: number;
  queueTotal: number;
  otherPendingReviews: PendingClipReviewItem[];
  onSelectProject: (projectId: string) => void;
  reviewBusy: boolean;
  onConfirmReview: () => void;
  onCancelReview: () => void;
  nextReviewPrompt: PendingClipReviewItem | null;
  onDismissNextPrompt: () => void;
  onOpenNextPrompt: (projectId: string) => void;
  onSelectAll: () => void;
  onClearChecked: () => void;
  orderMode: "timeline" | "selection";
  onOrderModeChange: (mode: "timeline" | "selection") => void;
  onSelectCandidate: (candidate: ClipCandidate) => void;
  onToggleChecked: (candidateId: string) => void;
  onCompact: (candidateId: string, level: CompactLevel) => void;
  onRestore: (candidateId: string) => void;
  onHighlights: (candidateId: string) => void;
  onRefine: (candidateId: string) => void;
  onMerge: (sectionIds: string[], mergeTitle: string) => void;
  hideEmptyHint: boolean;
}

export function ClipListPane({
  loading,
  candidates,
  chapterTree,
  visibleChapterTree,
  selectedId,
  checkedIds,
  collapsedChapterIds,
  onCollapsedChange,
  activeReview,
  selectedBreakdown,
  onlyChecked,
  onToggleOnlyChecked,
  reviewQueueIndex,
  queueTotal,
  otherPendingReviews,
  onSelectProject,
  reviewBusy,
  onConfirmReview,
  onCancelReview,
  nextReviewPrompt,
  onDismissNextPrompt,
  onOpenNextPrompt,
  onSelectAll,
  onClearChecked,
  orderMode,
  onOrderModeChange,
  onSelectCandidate,
  onToggleChecked,
  onCompact,
  onRestore,
  onHighlights,
  onRefine,
  onMerge,
  hideEmptyHint,
}: ClipListPaneProps): ReactNode {
  return (
    <PageSection
      className="wb-vb__pane"
      title={t("clip.list.title")}
      actions={(() => {
        const collapsibleIds = collectCollapsibleIds(chapterTree);
        if (collapsibleIds.length === 0) return undefined;
        const allCollapsed = collapsibleIds.every((id) => collapsedChapterIds.includes(id));
        return (
          <button
            type="button"
            className="wb-button wb-button--ghost wb-clip-collapse-all"
            data-testid="clip-toggle-collapse-all"
            aria-pressed={allCollapsed}
            onClick={() => onCollapsedChange(allCollapsed ? [] : collapsibleIds)}
          >
            <Icon icon={allCollapsed ? ChevronsUpDown : ChevronsDownUp} size={13} />
            <span>{t(allCollapsed ? "clip.list.expandAll" : "clip.list.collapseAll")}</span>
          </button>
        );
      })()}
      testId="clip-list-section"
    >
      {loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
      <PendingReviewBanner
        review={activeReview}
        selectedCount={checkedIds.length}
        segmentCount={selectedBreakdown.segmentCount}
        highlightCount={selectedBreakdown.highlightCount}
        onlyChecked={onlyChecked}
        onToggleOnlyChecked={onToggleOnlyChecked}
        queueIndex={reviewQueueIndex >= 0 ? reviewQueueIndex : 0}
        queueTotal={queueTotal}
        onSelectNextReview={
          otherPendingReviews.length > 0
            ? () => {
                const nextItem = otherPendingReviews[0];
                if (nextItem) onSelectProject(nextItem.project_id);
              }
            : undefined
        }
        busy={reviewBusy}
        onConfirm={onConfirmReview}
        onCancel={onCancelReview}
      />
      {!activeReview && nextReviewPrompt ? (
        <div className="wb-clip-review-next" data-testid="clip-review-next-bar" role="status">
          <span className="wb-clip-review-next__text">
            {t("clip.review.nextPendingTitle", {
              count: Math.max(1, otherPendingReviews.length),
              title: nextReviewPrompt.project_title || nextReviewPrompt.project_id,
            })}
          </span>
          <div className="wb-clip-review-next__actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="clip-review-next-btn"
              onClick={() => onOpenNextPrompt(nextReviewPrompt.project_id)}
            >
              {t("clip.review.nextPendingAction")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--ghost wb-button--icon"
              aria-label={t("clip.review.nextPendingDismiss")}
              title={t("clip.review.nextPendingDismiss")}
              onClick={onDismissNextPrompt}
            >
              <Icon icon={X} size={14} />
            </button>
          </div>
        </div>
      ) : null}
      <div className="wb-clip-select" data-testid="clip-multi-select-bar">
        {!activeReview ? (
          <span className="wb-clip-select__count" data-testid="clip-multi-select-count">
            {t("clip.multi.count", { count: checkedIds.length })}
          </span>
        ) : null}
        <button
          type="button"
          className="wb-button wb-button--ghost wb-clip-select__button"
          data-testid="clip-select-all"
          onClick={onSelectAll}
          disabled={candidates.length === 0 || checkedIds.length === candidates.length}
        >
          {t("clip.multi.selectAll")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--ghost wb-clip-select__button"
          data-testid="clip-clear-selection"
          onClick={onClearChecked}
          disabled={checkedIds.length === 0}
        >
          {t("clip.multi.clear")}
        </button>
        <div className="wb-clip-select__order" role="radiogroup" aria-label={t("clip.multi.order")}>
          <span className="wb-clip-select__label" title={t("clip.multi.orderHint")}>{t("clip.multi.order")}</span>
          <button
            type="button"
            className="wb-button wb-button--ghost wb-clip-select__mode"
            data-testid="clip-order-mode-timeline"
            aria-pressed={orderMode === "timeline"}
            onClick={() => onOrderModeChange("timeline")}
          >
            {t("nle.order.timeline")}
          </button>
          <button
            type="button"
            className="wb-button wb-button--ghost wb-clip-select__mode"
            data-testid="clip-order-mode-selection"
            aria-pressed={orderMode === "selection"}
            onClick={() => onOrderModeChange("selection")}
          >
            {t("nle.order.selection")}
          </button>
        </div>
      </div>
      {!loading && candidates.length === 0 ? (
        <div className="wb-clip-guide" data-testid="clip-guide">
          <p className="wb-clip-guide__title">{t("clip.guide.title")}</p>
          <ol className="wb-clip-guide__steps">
            <li>{t("clip.help.step1")}</li>
            <li>{t("clip.help.step2")}</li>
            <li>{t("clip.help.step3")}</li>
          </ol>
        </div>
      ) : null}
      <ChapterTreeList
        nodes={visibleChapterTree}
        candidates={candidates}
        selectedId={selectedId}
        checkedIds={checkedIds}
        collapsed={collapsedChapterIds}
        onCollapsedChange={onCollapsedChange}
        onSelect={onSelectCandidate}
        onToggleChecked={onToggleChecked}
        onCompact={onCompact}
        onRestore={onRestore}
        onHighlights={onHighlights}
        onRefine={onRefine}
        onMerge={onMerge}
        hideEmptyHint={hideEmptyHint}
      />
    </PageSection>
  );
}
