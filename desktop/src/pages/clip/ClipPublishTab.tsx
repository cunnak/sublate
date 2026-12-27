/**
 * ClipPublishTab.tsx —— 切片台检查器「封面与文案」Tab。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";
import type { ClipCandidate } from "./clip-logic";
import { ClipChapterTextCard } from "./ClipChapterTextCard";
import { ClipCopySection, ClipCoverSection } from "./CoverCopySection";

interface ClipPublishTabProps {
  projectId: string;
  selected: ClipCandidate | null;
  checkedIds: string[];
  mediaReady: boolean;
  onCheckedIdsUpdate: (updater: (prev: string[]) => string[]) => void;
  onSelectedIdUpdate: (updater: (prev: string) => string) => void;
  onReloadCandidates: () => void;
  onCopyJobSubmitted: (jobId: string) => void;
  pushMessage: (text: string, tone?: "info" | "success") => void;
  setError: (err: string) => void;
}

export function ClipPublishTab({
  projectId,
  selected,
  checkedIds,
  mediaReady,
  onCheckedIdsUpdate,
  onSelectedIdUpdate,
  onReloadCandidates,
  onCopyJobSubmitted,
  pushMessage,
  setError,
}: ClipPublishTabProps): ReactNode {
  return (
    <div className="wb-inspector__panel" data-testid="clip-publish-section">
      <ClipChapterTextCard
        projectId={projectId}
        candidateId={selected?.id ?? ""}
        checkedIds={checkedIds}
        onError={setError}
        onCompacted={({ scope: compactScope, deletedIds, survivorCandidateId, survivorCandidateIds }) => {
          if (compactScope === "merged" && survivorCandidateIds.length > 0) {
            onCheckedIdsUpdate((prev) => {
              const nextSurvivors = prev
                .map((id) => (deletedIds.includes(id) ? survivorCandidateIds : [id]))
                .flat();
              return Array.from(new Set(nextSurvivors));
            });
          } else if (deletedIds.length > 0) {
            onCheckedIdsUpdate((prev) => prev.filter((id) => !deletedIds.includes(id)));
          }
          if (survivorCandidateId) {
            onSelectedIdUpdate((prev) => (deletedIds.includes(prev) ? survivorCandidateId : prev));
          }
        }}
      />
      {selected ? (
        <div className="wb-clip-advanced">
          <ClipCoverSection
            candidateId={selected.id}
            coverPath={selected.copy.coverPath}
            mediaReady={mediaReady}
            onChanged={onReloadCandidates}
            onMessage={pushMessage}
            onError={setError}
          />
          <ClipCopySection
            candidateId={selected.id}
            copy={selected.copy}
            onJobSubmitted={onCopyJobSubmitted}
            onChanged={onReloadCandidates}
            onMessage={pushMessage}
            onError={setError}
          />
        </div>
      ) : (
        <div className="wb-page__empty-inline" data-testid="clip-publish-empty">{t("clip.editor.empty")}</div>
      )}
    </div>
  );
}
