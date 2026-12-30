/**
 * useClipCandidateActions.ts —— 切片台候选 CRUD、长录播分析/去水/高光/精析/主题聚合与待审确认动作。
 */
import { useRef, type Dispatch, type SetStateAction } from "react";

import type { PendingClipReviewItem } from "../../../shared/ipc-contract";
import type { ClipCandidateState, ClipSliceSnapshot } from "../../history/clip-command";
import { recordClipSliceCommand } from "../../history/store";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc, callRpc } from "../../system/rpc";
import { cloneRanges, rangesEqual, type ClipRange } from "../../timeline/multi-range";
import { asRecord, pickNumber, pickString } from "../business-shared";
import { isCandidateLocked } from "./clip-logic";
import {
  commitRanges,
  restoreCompact,
  submitAnalyze,
  submitCompact,
  submitDeleteCandidate,
  submitHighlights,
  submitRefine,
  submitTopicCompile,
  type AnalyzeRequest,
  type CompactLevel,
} from "./clip-longform-actions";
import type { Candidate } from "./clip-page-helpers";

interface UseClipCandidateActionsInput {
  projectId: string;
  candidates: Candidate[];
  selected: Candidate | null;
  checkedIds: string[];
  setCheckedIds: Dispatch<SetStateAction<string[]>>;
  setSelectedId: Dispatch<SetStateAction<string>>;
  startMs: number;
  endMs: number;
  title: string;
  brief: string;
  briefDirty: boolean;
  locked: boolean;
  activeReview: PendingClipReviewItem | null;
  pendingReviews: PendingClipReviewItem[];
  setPendingReviews: Dispatch<SetStateAction<PendingClipReviewItem[]>>;
  reviewBusy: boolean;
  setReviewBusy: Dispatch<SetStateAction<boolean>>;
  setOnlyChecked: Dispatch<SetStateAction<boolean>>;
  setNextReviewPrompt: Dispatch<SetStateAction<PendingClipReviewItem | null>>;
  setActiveRangeIndex: Dispatch<SetStateAction<number>>;
  setDeleteOpen: Dispatch<SetStateAction<boolean>>;
  setDeleting: Dispatch<SetStateAction<boolean>>;
  watchJob: (id: string, type: string) => void;
  reload: () => void;
  pushMessage: (text: string, tone?: "info" | "success") => void;
  setError: (err: string) => void;
  run: (task: () => Promise<string>) => Promise<void>;
}

export function useClipCandidateActions({
  projectId,
  candidates,
  selected,
  checkedIds,
  setCheckedIds,
  setSelectedId,
  startMs,
  endMs,
  title,
  brief,
  briefDirty,
  locked,
  activeReview,
  pendingReviews,
  setPendingReviews,
  reviewBusy,
  setReviewBusy,
  setOnlyChecked,
  setNextReviewPrompt,
  setActiveRangeIndex,
  setDeleteOpen,
  setDeleting,
  watchJob,
  reload,
  pushMessage,
  setError,
  run,
}: UseClipCandidateActionsInput) {
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const confirmPendingReview = (): void => {
    if (!activeReview || checkedIds.length === 0 || reviewBusy) return;
    const ownerProjectId = projectIdRef.current;
    const reviewId = activeReview.review_id;
    const pickedIds = checkedIds.slice();
    const remainingOther = pendingReviews.filter(
      (item) => item.review_id !== reviewId && item.project_id !== projectId,
    );
    setReviewBusy(true);
    setError("");
    void callRpc("task_mode.confirm_review", { review_id: reviewId, candidate_ids: pickedIds })
      .then(() => {
        if (projectIdRef.current !== ownerProjectId) return;
        setPendingReviews((prev) => prev.filter((item) => item.review_id !== reviewId));
        setOnlyChecked(false);
        setNextReviewPrompt(remainingOther[0] ?? null);
        pushMessage(t("clip.review.confirmed", { count: pickedIds.length }));
      })
      .catch((caught: unknown) => { setError(resolveUnknownError(caught)); })
      .finally(() => { setReviewBusy(false); });
  };

  const cancelPendingReview = (): void => {
    if (!activeReview || reviewBusy) return;
    const ownerProjectId = projectIdRef.current;
    const reviewId = activeReview.review_id;
    setReviewBusy(true);
    setError("");
    void callRpc("task_mode.cancel_review", { review_id: reviewId })
      .then((res) => {
        if (projectIdRef.current !== ownerProjectId) return;
        const nextItems = Array.isArray(res?.items)
          ? res.items
          : pendingReviews.filter((item) => item.review_id !== reviewId);
        setPendingReviews(nextItems);
        setOnlyChecked(false);
        setNextReviewPrompt(nextItems.filter((item) => item.project_id !== projectId)[0] ?? null);
        pushMessage(t("clip.review.canceled"), "info");
      })
      .catch((caught: unknown) => { setError(resolveUnknownError(caught)); })
      .finally(() => { setReviewBusy(false); });
  };

  const startAnalyze = (request: Omit<AnalyzeRequest, "projectId">): void => {
    const ownerProjectId = projectIdRef.current;
    void run(async () => {
      watchJob(await submitAnalyze({ ...request, projectId }), "clip.analyze");
      if (projectIdRef.current !== ownerProjectId) return "";
      return t("clip.analyze.started");
    });
  };
  const startCompact = (candidateId: string, level: CompactLevel): void => {
    const ownerProjectId = projectIdRef.current;
    void run(async () => {
      watchJob(await submitCompact(candidateId, level), "clip.compact");
      if (projectIdRef.current !== ownerProjectId) return "";
      return t("clip.compact.started");
    });
  };
  const startHighlights = (candidateId: string): void => {
    const ownerProjectId = projectIdRef.current;
    void run(async () => {
      watchJob(await submitHighlights(candidateId, 5), "clip.highlights");
      if (projectIdRef.current !== ownerProjectId) return "";
      return t("clip.highlights.started");
    });
  };
  const startRefine = (candidateId: string): void => {
    const ownerProjectId = projectIdRef.current;
    void run(async () => {
      watchJob(await submitRefine(candidateId), "clip.refine");
      if (projectIdRef.current !== ownerProjectId) return "";
      return t("clip.refine.started");
    });
  };
  const startTopicCompile = (topic: string, maxDurationSec: number, chapterIds: string[] | null): void => {
    const ownerProjectId = projectIdRef.current;
    void run(async () => {
      watchJob(await submitTopicCompile(projectId, topic, maxDurationSec, chapterIds), "clip.topic.compile");
      if (projectIdRef.current !== ownerProjectId) return "";
      return t("clip.topic.started");
    });
  };
  const restoreChapter = (candidateId: string): void => {
    void run(async () => {
      await restoreCompact(candidateId);
      return t("clip.compact.restore.done");
    });
  };

  const snapshotOf = (list: readonly Candidate[], selectedCandidateId: string | null): ClipSliceSnapshot => ({
    projectId,
    candidates: list.map((item): ClipCandidateState => ({
      id: item.id, startMs: item.startMs, endMs: item.endMs, title: item.title, kind: item.kind, status: item.status, ranges: cloneRanges(item.ranges),
    })),
    selectedCandidateId,
  });

  const commitCandidateRanges = (next: ClipRange[]): void => {
    if (!selected || locked) return;
    const before = cloneRanges(selected.ranges);
    if (rangesEqual(before, next)) return;
    const candidateId = selected.id;
    const beforeSnapshot = snapshotOf(candidates, selected.id);
    const afterSnapshot = snapshotOf(
      candidates.map((item) => (item.id === candidateId ? { ...item, ranges: cloneRanges(next) } : item)),
      selected.id,
    );
    void run(async () => {
      await commitRanges(candidateId, next);
      recordClipSliceCommand({
        before: beforeSnapshot,
        after: afterSnapshot,
        label: t("clip.subranges.done"),
        apply: () => { reload(); },
        undo: async () => { await commitRanges(candidateId, before); reload(); },
        redo: async () => { await commitRanges(candidateId, next); reload(); },
      });
      setActiveRangeIndex((value) => Math.max(0, Math.min(Math.max(0, next.length - 1), value)));
      return t("clip.subranges.done");
    });
  };

  const create = (): void => {
    const ownerProjectId = projectIdRef.current;
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.create", { project_id: projectId, kind: "highlight", start_ms: startMs, end_ms: endMs, title }));
      if (projectIdRef.current !== ownerProjectId) return "";
      const newId = pickString(asRecord(raw.candidate), ["id"]) || pickString(raw, ["id"]);
      if (newId) {
        setSelectedId(newId);
        if (activeReview) setCheckedIds((prev) => (prev.includes(newId) ? prev : [...prev, newId]));
      }
      return t("clip.create.done");
    });
  };

  const saveTimes = (): void => {
    if (!selected) return;
    void run(async () => {
      await callRawRpc("clip.update", { id: selected.id, start_ms: startMs, end_ms: endMs, title, subtitle: brief });
      return t("clip.update.done");
    });
  };

  const saveBrief = (): void => {
    if (!selected || !briefDirty) return;
    void run(async () => {
      await callRawRpc("clip.update", { id: selected.id, subtitle: brief });
      return t("clip.update.done");
    });
  };

  const toggleLock = (): void => {
    if (!selected) return;
    const wasLocked = isCandidateLocked(selected);
    void run(async () => {
      await callRawRpc("clip.update", { id: selected.id, status: wasLocked ? "draft" : "locked" });
      return wasLocked ? t("clip.unlock.done") : t("clip.lock.done");
    });
  };

  const deleteWithCascade = (cascade: boolean, clearSelected = false): void => {
    if (!selected) return;
    const ownerProjectId = projectIdRef.current;
    const id = selected.id;
    setDeleting(true);
    void run(async () => {
      try {
        const raw = asRecord(await submitDeleteCandidate(id, cascade));
        if (projectIdRef.current !== ownerProjectId) return "";
        const deletedCount = pickNumber(raw, ["deleted_count"]) ?? 1;
        const skippedCount = pickNumber(raw, ["skipped_count"]) ?? 0;
        setDeleteOpen(false);
        setCheckedIds((prev) => prev.filter((item) => item !== id));
        setSelectedId((prev) => (clearSelected || prev === id ? "" : prev));
        const base = t("clip.delete.doneCount", { count: deletedCount });
        return skippedCount > 0 ? base + " " + t("clip.delete.skipped", { count: skippedCount }) : base;
      } finally {
        setDeleting(false);
      }
    });
  };

  return {
    confirmPendingReview,
    cancelPendingReview,
    startAnalyze,
    startCompact,
    startHighlights,
    startRefine,
    startTopicCompile,
    restoreChapter,
    commitCandidateRanges,
    create,
    saveTimes,
    saveBrief,
    toggleLock,
    deleteWithCascade,
  };
}
