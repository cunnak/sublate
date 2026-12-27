/**
 * useClipScopeEffects.ts —— 切片台项目作用域重置、待选大章守卫、时间轴范围广播与 Ctrl+Y 重做。
 */
import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import type { PendingClipReviewItem } from "../../../shared/ipc-contract";
import { redoHistory } from "../../history/store";
import type { ClipCandidate, ClipExportRow, ClipHudSettings } from "./clip-logic";
import { buildClipScopeReset, shouldApplyClipRangeEvent } from "./clip-page-helpers";

interface UseClipScopeEffectsInput {
  projectId: string;
  projectIdRef: MutableRefObject<string>;
  candidates: ClipCandidate[];
  selected: ClipCandidate | null;
  selectedId: string;
  setSelectedId: Dispatch<SetStateAction<string>>;
  pendingSelectId: string;
  setPendingSelectId: Dispatch<SetStateAction<string>>;
  pendingSawLoadingRef: MutableRefObject<boolean>;
  state: { loading: boolean; error: string | null };
  setCheckedIds: Dispatch<SetStateAction<string[]>>;
  startMs: number;
  endMs: number;
  setStartMs: Dispatch<SetStateAction<number>>;
  setEndMs: Dispatch<SetStateAction<number>>;
  setTitle: Dispatch<SetStateAction<string>>;
  setBrief: Dispatch<SetStateAction<string>>;
  setExportRows: Dispatch<SetStateAction<ClipExportRow[]>>;
  setActiveRangeIndex: Dispatch<SetStateAction<number>>;
  setCollapsedChapterIds: Dispatch<SetStateAction<string[]>>;
  setHud: Dispatch<SetStateAction<ClipHudSettings>>;
  hudPositionTouchedRef: MutableRefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
  setOutputName: Dispatch<SetStateAction<string>>;
  setOutDir: Dispatch<SetStateAction<string>>;
  activeReview: PendingClipReviewItem | null;
  pendingReviews: PendingClipReviewItem[];
  setOnlyChecked: Dispatch<SetStateAction<boolean>>;
  nextReviewPrompt: PendingClipReviewItem | null;
  setNextReviewPrompt: Dispatch<SetStateAction<PendingClipReviewItem | null>>;
}

export function useClipScopeEffects(input: UseClipScopeEffectsInput): void {
  const {
    projectId,
    projectIdRef,
    candidates,
    selected,
    selectedId,
    setSelectedId,
    pendingSelectId,
    setPendingSelectId,
    pendingSawLoadingRef,
    state,
    setCheckedIds,
    startMs,
    endMs,
    setStartMs,
    setEndMs,
    setTitle,
    setBrief,
    setExportRows,
    setActiveRangeIndex,
    setCollapsedChapterIds,
    setHud,
    hudPositionTouchedRef,
    setError,
    setOutputName,
    setOutDir,
    activeReview,
    pendingReviews,
    setOnlyChecked,
    nextReviewPrompt,
    setNextReviewPrompt,
  } = input;

  const rangeBroadcastOwnerRef = useRef<string>(projectId);

  useEffect(() => {
    const reset = buildClipScopeReset();
    pendingSawLoadingRef.current = false;
    hudPositionTouchedRef.current = false;
    rangeBroadcastOwnerRef.current = "";
    setSelectedId(reset.selectedId);
    setPendingSelectId(reset.pendingSelectId);
    setCheckedIds(reset.checkedIds);
    setStartMs(reset.startMs);
    setEndMs(reset.endMs);
    setTitle(reset.title);
    setBrief(reset.brief);
    setExportRows(reset.exportRows);
    setActiveRangeIndex(reset.activeRangeIndex);
    setCollapsedChapterIds(reset.collapsedChapterIds);
    setHud((prev) => (prev.position === reset.hudPosition ? prev : { ...prev, position: reset.hudPosition }));
    setError("");
    setOutputName("");
    setOutDir("");
    window.dispatchEvent(
      new CustomEvent("wb:clip-range", { detail: { projectId, startMs: null, endMs: null } }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    if (!pendingSelectId) {
      pendingSawLoadingRef.current = false;
      return;
    }
    if (candidates.some((candidate) => candidate.id === pendingSelectId)) {
      pendingSawLoadingRef.current = false;
      setPendingSelectId("");
      return;
    }
    if (state.loading) {
      pendingSawLoadingRef.current = true;
      return;
    }
    if (pendingSawLoadingRef.current || Boolean(state.error)) {
      pendingSawLoadingRef.current = false;
      setPendingSelectId("");
    }
  }, [pendingSelectId, candidates, state.loading, state.error, pendingSawLoadingRef, setPendingSelectId]);

  useEffect(() => {
    if (state.loading) return;
    const validIds = new Set(candidates.map((candidate) => candidate.id));
    setCheckedIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [candidates, state.loading, setCheckedIds]);

  useEffect(() => {
    if (!selected) return;
    rangeBroadcastOwnerRef.current = projectId;
    setSelectedId(selected.id);
    setStartMs(selected.startMs);
    setEndMs(selected.endMs);
    setTitle(selected.title);
    setBrief(selected.subtitle);
  }, [projectId, selected?.id, selected?.startMs, selected?.endMs, selected?.title, selected?.subtitle, setSelectedId, setStartMs, setEndMs, setTitle, setBrief]);

  useEffect(() => {
    if (!selectedId) return;
    window.dispatchEvent(new CustomEvent("wb:clip-select", { detail: { candidateId: selectedId } }));
  }, [selectedId]);

  useEffect(() => {
    if (!projectId || !selectedId || endMs <= startMs) return;
    if (rangeBroadcastOwnerRef.current !== projectId) return;
    window.dispatchEvent(new CustomEvent("wb:clip-range", { detail: { projectId, startMs, endMs } }));
  }, [projectId, selectedId, startMs, endMs]);

  useEffect(() => {
    const onTimelineRange = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string; startMs?: number; endMs?: number }>).detail;
      if (!detail || !shouldApplyClipRangeEvent(detail.projectId, projectIdRef.current)) return;
      if (!Number.isFinite(detail.startMs) || !Number.isFinite(detail.endMs)) return;
      rangeBroadcastOwnerRef.current = projectIdRef.current;
      setStartMs(Math.max(0, Number(detail.startMs)));
      setEndMs(Math.max(0, Number(detail.endMs)));
    };
    window.addEventListener("wb:timeline-range", onTimelineRange);
    return () => window.removeEventListener("wb:timeline-range", onTimelineRange);
  }, [projectIdRef, setStartMs, setEndMs]);

  useEffect(() => { setActiveRangeIndex(0); }, [selected?.id, setActiveRangeIndex]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "y") return;
      event.preventDefault();
      void redoHistory();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => { if (!activeReview) setOnlyChecked(false); }, [activeReview, projectId, setOnlyChecked]);
  useEffect(() => { setNextReviewPrompt(null); }, [projectId, setNextReviewPrompt]);
  useEffect(() => {
    if (!nextReviewPrompt) return;
    if (!pendingReviews.some((item) => item.review_id === nextReviewPrompt.review_id)) {
      setNextReviewPrompt(null);
    }
  }, [pendingReviews, nextReviewPrompt, setNextReviewPrompt]);
}
