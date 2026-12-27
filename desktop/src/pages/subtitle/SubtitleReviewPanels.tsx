/**
 * SubtitleReviewPanels.tsx —— 查找替换条与断句 / 优化 / 翻译复核面板组。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { serializeSegment } from "../subtitle-logic";
import { FindReplaceBar } from "./FindReplaceBar";
import { OptimizeReviewPanel } from "./OptimizeReviewPanel";
import { SplitReviewPanel, type SplitOutcome } from "./SplitReviewPanel";
import type { EditableRow } from "./subtitle-page-helpers";
import { TranslateReviewPanel } from "./TranslateReviewPanel";
import type { OptimizeOutcomeState, TranslateOutcomeState } from "./useSubtitleJobs";

interface SubtitleReviewPanelsProps {
  projectId: string;
  hasSegments: boolean;
  findOpen: boolean;
  selected: Set<string>;
  segments: EditableRow[];
  flushDirtyNow: () => Promise<void>;
  busy: boolean;
  onReload: () => void;
  setMessage: (msg: string) => void;
  setError: (err: string) => void;
  splitOutcome: SplitOutcome | null;
  onApplySplit: (acceptedIds: string[]) => void;
  onRetrySplitEstimated: () => void;
  onDismissSplit: () => void;
  optimizeOutcome: OptimizeOutcomeState | null;
  onApplyOptimize: (acceptedIds: string[], skipStale: boolean) => void;
  onDismissOptimize: () => void;
  onRetryOptimizeFailed: (jobId: string) => void;
  translateOutcome: TranslateOutcomeState | null;
  onApplyTranslate: (acceptedIds: string[], overrides: Record<string, string>, layout: string) => void;
  onCollapseTranslate: () => void;
  onRollback: () => void;
}

export function SubtitleReviewPanels({
  projectId,
  hasSegments,
  findOpen,
  selected,
  segments,
  flushDirtyNow,
  busy,
  onReload,
  setMessage,
  setError,
  splitOutcome,
  onApplySplit,
  onRetrySplitEstimated,
  onDismissSplit,
  optimizeOutcome,
  onApplyOptimize,
  onDismissOptimize,
  onRetryOptimizeFailed,
  translateOutcome,
  onApplyTranslate,
  onCollapseTranslate,
  onRollback,
}: SubtitleReviewPanelsProps): ReactNode {
  return (
    <>
      {hasSegments && findOpen ? (
        <FindReplaceBar
          projectId={projectId}
          selectedIds={Array.from(selected)}
          beforeSegments={segments.map(serializeSegment)}
          beforeApply={flushDirtyNow}
          disabled={busy}
          onApplied={(hits) => {
            setMessage(t("subtitle.find.done", { count: hits }));
            onReload();
          }}
          onError={setError}
        />
      ) : null}

      {splitOutcome ? (
        <SplitReviewPanel
          key={`${projectId}:${splitOutcome.jobId}`}
          outcome={splitOutcome}
          busy={busy}
          onApply={onApplySplit}
          onRetryEstimated={onRetrySplitEstimated}
          onDismiss={onDismissSplit}
          onUndo={onRollback}
        />
      ) : null}

      {optimizeOutcome ? (
        <OptimizeReviewPanel
          key={`${projectId}:${optimizeOutcome.jobId}`}
          rows={optimizeOutcome.rows}
          jobId={optimizeOutcome.jobId}
          failed={optimizeOutcome.failed}
          warnings={optimizeOutcome.warnings}
          autoApplied={optimizeOutcome.autoApplied}
          mergedInto={optimizeOutcome.mergedInto}
          busy={busy}
          onApply={onApplyOptimize}
          onDismiss={onDismissOptimize}
          onRollback={onRollback}
          onRetryFailed={onRetryOptimizeFailed}
        />
      ) : null}

      {translateOutcome ? (
        <TranslateReviewPanel
          key={`${projectId}:${translateOutcome.target}`}
          rows={translateOutcome.rows}
          target={translateOutcome.target}
          layout={translateOutcome.layout}
          busy={busy}
          onApply={onApplyTranslate}
          onCollapse={onCollapseTranslate}
        />
      ) : null}
    </>
  );
}
