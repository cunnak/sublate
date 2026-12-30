/**
 * ClipPage.tsx —— 切片台编排入口。
 * 领域状态/动作/作用域与检查器/列表/顶栏视图已拆入 ./clip/*，本文件只保留页面级编排。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { DropZone } from "../components/DropZone";
import { Toast, ToastProvider, ToastViewport } from "../components/ui";
import { VideoPlayer, type VideoSeekRequest } from "../components/VideoPlayer";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { TimelinePanel } from "../panels/TimelinePanel";
import { callRawRpc } from "../system/rpc";
import {
  reconcileDropped,
  removeRangeAt,
  restoreDroppedAt,
  type ClipRange,
} from "../timeline/multi-range";
import type { PendingClipReviewItem } from "../../shared/ipc-contract";
import { useActiveProject } from "../workspace/active-project";
import "../styles/clip-longform.css";
import "../styles/nle-multi-select.css";
import { asRecord, ErrorLine, PageFrame, PageSection, pickNumber, pickString, useAsyncData } from "./business-shared";
import {
  buildChapterTree,
  clipSpecSummaryKeys,
  hasChildCandidates,
  hudBlockedBySelection,
  isCandidateLocked,
  safeAreaRatios,
  toClipPayload,
  type ClipPayload,
} from "./clip/clip-logic";
import { submitChapterMerge } from "./clip/clip-longform-actions";
import {
  buildClipScopeReset,
  shouldApplyClipRangeEvent,
  type Candidate,
  type ClipScopeResetState,
} from "./clip/clip-page-helpers";
import { ClipEditorTab } from "./clip/ClipEditorTab";
import { ClipExportTab } from "./clip/ClipExportTab";
import { ClipInspector } from "./clip/ClipInspector";
import { ClipListPane } from "./clip/ClipListPane";
import { ClipPublishTab } from "./clip/ClipPublishTab";
import { ClipToolbar } from "./clip/ClipToolbar";
import { DeleteClipDialog } from "./clip/DeleteClipDialog";
import { useClipCandidateActions } from "./clip/useClipCandidateActions";
import { useClipDrop } from "./clip/useClipDrop";
import { useClipExportActions } from "./clip/useClipExportActions";
import { useClipJobsAndEvents } from "./clip/useClipJobsAndEvents";
import { useClipScopeEffects } from "./clip/useClipScopeEffects";

export { buildClipScopeReset, shouldApplyClipRangeEvent, type ClipScopeResetState };

export function ClipPage(): ReactNode {
  const { project, select, refresh } = useActiveProject();
  const projectId = project?.id ?? "";
  const [selectedId, setSelectedId] = useState<string>("");
  const [pendingSelectId, setPendingSelectId] = useState<string>("");
  const pendingSawLoadingRef = useRef<boolean>(false);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [orderMode, setOrderMode] = useState<"timeline" | "selection">("timeline");
  const [startMs, setStartMs] = useState<number>(0);
  const [endMs, setEndMs] = useState<number>(0);
  const [title, setTitle] = useState<string>("");
  const [brief, setBrief] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [seekRequest, setSeekRequest] = useState<VideoSeekRequest | null>(null);
  const seekSeqRef = useRef(0);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const [preroll, setPreroll] = useState<boolean>(true);
  const [currentMs, setCurrentMs] = useState<number>(0);
  const [deleteOpen, setDeleteOpen] = useState<boolean>(false);
  const [deleting, setDeleting] = useState<boolean>(false);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(
    () => (typeof window === "undefined" ? true : window.innerWidth >= 1220),
  );
  const [inspectorTab, setInspectorTab] = useState<"edit" | "export" | "publish">("edit");
  const inspectorBodyRef = useRef<HTMLDivElement | null>(null);
  const [toast, setToast] = useState<{ open: boolean; title: string; description: string; tone: "info" | "success" | "danger" }>({
    open: false,
    title: "",
    description: "",
    tone: "info",
  });
  const [activeRangeIndex, setActiveRangeIndex] = useState<number>(0);
  const [playbackMode, setPlaybackMode] = useState<"compacted" | "original">("compacted");
  const [collapsedChapterIds, setCollapsedChapterIds] = useState<string[]>([]);
  const [reviewBusy, setReviewBusy] = useState<boolean>(false);
  const [onlyChecked, setOnlyChecked] = useState<boolean>(false);
  const [nextReviewPrompt, setNextReviewPrompt] = useState<PendingClipReviewItem | null>(null);

  useEffect(() => {
    if (inspectorBodyRef.current) inspectorBodyRef.current.scrollTop = 0;
  }, [inspectorTab]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 1160px)");
    const collapse = (event: MediaQueryListEvent): void => {
      if (event.matches) setInspectorOpen(false);
    };
    if (query.matches) setInspectorOpen(false);
    query.addEventListener("change", collapse);
    return () => query.removeEventListener("change", collapse);
  }, []);

  const state = useAsyncData(async () => {
    if (!projectId) return null;
    return asRecord(await callRawRpc("clip.candidates", { id: projectId }));
  }, [projectId]);

  const payload: ClipPayload = useMemo(() => toClipPayload(asRecord(state.data)), [state.data]);
  const candidates = payload.candidates;
  const recommendedHudPosition = payload.visualLayout?.recommendedHudPosition ?? "";
  const selected =
    candidates.find((candidate) => candidate.id === selectedId) ??
    (pendingSelectId ? null : candidates[0] ?? null);

  const durationMs = payload.durationMs;
  const sourcePath = payload.sourcePath;
  const boundaries = payload.boundaries;

  const showToast = useCallback((toastTitle: string, description = "", tone: "info" | "success" | "danger" = "info"): void => {
    setToast({ open: true, title: toastTitle, description, tone });
  }, []);
  const pushMessage = useCallback((text: string, tone: "info" | "success" = "success"): void => {
    if (!text) return;
    showToast(text, "", tone);
  }, [showToast]);

  const reloadCandidates = useCallback((): void => { state.reload(); }, [state.reload]);
  const jobs = useClipJobsAndEvents({ projectId, projectIdRef, reloadCandidates, setError });
  const hasSegments = useMemo(() => candidates.some((item) => item.kind === "segment"), [candidates]);

  const run = useCallback(async (task: () => Promise<string>): Promise<void> => {
    const ownerProjectId = projectIdRef.current;
    setError("");
    try {
      const text = await task();
      if (projectIdRef.current !== ownerProjectId) return;
      pushMessage(text);
      state.reload();
    } catch (caught) {
      if (projectIdRef.current !== ownerProjectId) return;
      setError(resolveUnknownError(caught));
    }
  }, [pushMessage, state.reload]);

  const exp = useClipExportActions({
    projectId,
    projectIdRef,
    candidates,
    selected,
    checkedIds,
    hasSegments,
    recommendedHudPosition,
    reloadCandidates,
    reloadExports: jobs.reloadExports,
    watchJob: jobs.watchJob,
    pushMessage,
    setError,
    run,
  });

  const activeReview = useMemo(
    () => jobs.pendingReviews.find((item) => item.project_id === projectId) ?? null,
    [jobs.pendingReviews, projectId],
  );
  const reviewQueueIndex = useMemo(
    () => (activeReview ? jobs.pendingReviews.findIndex((item) => item.review_id === activeReview.review_id) : -1),
    [jobs.pendingReviews, activeReview],
  );
  const otherPendingReviews = useMemo(
    () => jobs.pendingReviews.filter((item) => item.project_id !== projectId),
    [jobs.pendingReviews, projectId],
  );

  useClipScopeEffects({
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
    setExportRows: jobs.setExportRows,
    setActiveRangeIndex,
    setCollapsedChapterIds,
    setHud: exp.setHud,
    hudPositionTouchedRef: exp.hudPositionTouchedRef,
    setError,
    setOutputName: exp.setOutputName,
    setOutDir: exp.setOutDir,
    activeReview,
    pendingReviews: jobs.pendingReviews,
    setOnlyChecked,
    nextReviewPrompt,
    setNextReviewPrompt,
  });

  const analyzing = jobs.watchedJobs.some((job) => job.type === "clip.analyze");
  const focusAnalyzing = jobs.watchedJobs.some((job) => job.type === "clip.focus");
  const locked = isCandidateLocked(selected);
  const timesDirty = Boolean(selected) && (title !== selected?.title || startMs !== selected?.startMs || endMs !== selected?.endMs);
  const briefDirty = Boolean(selected) && brief !== selected?.subtitle;
  const selectedChildCount = useMemo(
    () => (selected ? candidates.filter((item) => item.id !== selected.id && item.parentId === selected.id).length : 0),
    [selected, candidates],
  );
  const selectedHasChildren = useMemo(
    () => (selected ? hasChildCandidates(selected.id, candidates) : false),
    [selected, candidates],
  );

  const chapterTree = useMemo(() => buildChapterTree(candidates), [candidates]);
  const visibleCandidates = useMemo(() => {
    if (!activeReview || !onlyChecked) return candidates;
    const checkedSet = new Set(checkedIds);
    return candidates.filter((item) => checkedSet.has(item.id));
  }, [activeReview, onlyChecked, candidates, checkedIds]);
  const visibleChapterTree = useMemo(() => buildChapterTree(visibleCandidates), [visibleCandidates]);
  const selectedBreakdown = useMemo(() => {
    const checkedSet = new Set(checkedIds);
    let segmentCount = 0;
    let highlightCount = 0;
    for (const item of candidates) {
      if (!checkedSet.has(item.id)) continue;
      if (item.kind === "segment") segmentCount += 1;
      else highlightCount += 1;
    }
    return { segmentCount, highlightCount };
  }, [candidates, checkedIds]);
  const chapterOptions = useMemo(() => candidates.filter((item) => item.kind === "segment"), [candidates]);
  const ranges = useMemo<ClipRange[]>(() => (selected ? selected.ranges : []), [selected]);
  const droppedRanges = useMemo(
    () => reconcileDropped(ranges, selected?.notes.droppedRanges ?? [], durationMs),
    [ranges, selected, durationMs],
  );
  const hudBlocked = useMemo(
    () => hudBlockedBySelection(
      selected ? selected.kind : null,
      candidates.filter((item) => checkedIds.includes(item.id)).map((item) => item.kind),
    ),
    [selected, candidates, checkedIds],
  );
  const safeAreaProp = exp.aspect === "9x16" && exp.safeAreaOn ? safeAreaRatios(payload.safeArea) : null;
  const specSummary = clipSpecSummaryKeys(exp.aspect, exp.exportMode, exp.subtitleMode).map((key) => t(key)).join(" · ");
  const deliverCandidateIds = checkedIds.length > 0 ? checkedIds : selected ? [selected.id] : [];

  const selectCandidate = (candidate: Candidate): void => {
    pendingSawLoadingRef.current = false;
    setPendingSelectId("");
    setSelectedId(candidate.id);
    seekSeqRef.current += 1;
    setSeekRequest({ ms: preroll ? Math.max(0, candidate.startMs - 3000) : candidate.startMs, seq: seekSeqRef.current });
  };

  const selectRange = (index: number, ms: number): void => {
    if (index >= 0) setActiveRangeIndex(index);
    seekSeqRef.current += 1;
    setSeekRequest({ ms: Math.max(0, ms), seq: seekSeqRef.current });
  };

  const actions = useClipCandidateActions({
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
    pendingReviews: jobs.pendingReviews,
    setPendingReviews: jobs.setPendingReviews,
    reviewBusy,
    setReviewBusy,
    setOnlyChecked,
    setNextReviewPrompt,
    setActiveRangeIndex,
    setDeleteOpen,
    setDeleting,
    watchJob: jobs.watchJob,
    reload: state.reload,
    pushMessage,
    setError,
    run,
  });

  const mergeChapters = (sectionIds: string[], mergeTitle: string): void => {
    if (sectionIds.length < 2) return;
    const ownerProjectId = projectIdRef.current;
    void run(async () => {
      try {
        const raw = asRecord(await submitChapterMerge(projectId, sectionIds, mergeTitle));
        if (projectIdRef.current !== ownerProjectId) return "";
        const newId = pickString(asRecord(raw.chapter), ["id"]) || pickString(asRecord(raw.candidate), ["id"]);
        const merged = pickNumber(raw, ["merged"]) ?? sectionIds.length;
        setCheckedIds([]);
        if (newId) {
          pendingSawLoadingRef.current = false;
          setPendingSelectId(newId);
          setSelectedId(newId);
          await state.reload();
        }
        return t("clip.chapter.merge.done", { count: merged });
      } catch (caught) {
        pendingSawLoadingRef.current = false;
        setPendingSelectId("");
        throw caught;
      }
    });
  };

  const nudge = (edge: "start" | "end", direction: number): void => {
    if (!selected || isCandidateLocked(selected) || payload.fps <= 0) return;
    const ownerProjectId = projectIdRef.current;
    const step = payload.frameMs * direction;
    const nextStart = edge === "start" ? Math.max(0, startMs + step) : startMs;
    const nextEnd = edge === "end" ? Math.max(0, endMs + step) : endMs;
    if (edge === "start") setStartMs(nextStart);
    else setEndMs(nextEnd);
    void run(async () => {
      await callRawRpc("clip.update", { id: selected.id, start_ms: nextStart, end_ms: nextEnd, align: "frame" });
      if (projectIdRef.current !== ownerProjectId) return "";
      seekSeqRef.current += 1;
      setSeekRequest({ ms: edge === "start" ? nextStart : nextEnd, seq: seekSeqRef.current });
      return t("clip.update.done");
    });
  };

  const onClipDrop = useClipDrop({ projectIdRef, select, refresh, reload: state.reload, pushMessage, setError });

  if (!projectId) {
    return (
      <DropZone stage="clip" onFiles={onClipDrop} testId="clip-dropzone">
        <PageFrame testId="clip-page">
          <div className="wb-page__empty-inline" data-testid="clip-empty">{t("page.noProject")}</div>
          {error ? <ErrorLine message={error} /> : null}
        </PageFrame>
      </DropZone>
    );
  }

  return (
    <ToastProvider>
      <DropZone stage="clip" onFiles={onClipDrop} testId="clip-dropzone">
        <PageFrame testId="clip-page" className="wb-page--clip wb-page--fixed">
          <ClipToolbar
            projectId={projectId}
            candidatesCount={candidates.length}
            durationMs={durationMs}
            analyzing={analyzing}
            defaultGranularity={jobs.defaultGranularity}
            onStartAnalyze={actions.startAnalyze}
            chapterOptions={chapterOptions}
            onStartTopicCompile={actions.startTopicCompile}
            onCreate={actions.create}
            onReload={state.reload}
            inspectorOpen={inspectorOpen}
            onToggleInspector={() => setInspectorOpen((current) => !current)}
            specSummary={specSummary}
            activeReviewPresent={Boolean(activeReview)}
            hasSelected={Boolean(selected)}
            onExportClip={exp.exportClip}
          />

          {error ? <ErrorLine message={error} /> : null}
          {state.error ? <ErrorLine message={state.error} /> : null}
          {jobs.watchedJobs.length > 0 ? (
            <div className="wb-page__notice" data-testid="clip-jobs">
              {t("clip.job.running", { count: jobs.watchedJobs.length })}
            </div>
          ) : null}

          <div className="wb-vb" data-testid="clip-workspace">
            <div className="wb-vb__main">
              <div className="wb-vb__upper">
                <PageSection className="wb-vb__pane wb-vb__pane--preview" title={t("workspace.panel.clip.player")} testId="clip-preview-section">
                  <VideoPlayer
                    projectId={projectId}
                    sourcePath={sourcePath}
                    durationMs={durationMs}
                    seekRequest={seekRequest}
                    segmentRange={endMs > startMs ? { startMs, endMs, label: title || selected?.title || "" } : null}
                    segmentRanges={ranges.length > 1 ? ranges : null}
                    activeRangeIndex={activeRangeIndex}
                    onActiveRangeChange={setActiveRangeIndex}
                    playbackMode={playbackMode}
                    onPlaybackModeChange={setPlaybackMode}
                    onTimeUpdate={setCurrentMs}
                    safeArea={safeAreaProp}
                    testId="clip-video"
                  />
                </PageSection>
                <ClipListPane
                  loading={state.loading}
                  candidates={candidates}
                  chapterTree={chapterTree}
                  visibleChapterTree={visibleChapterTree}
                  selectedId={selected?.id ?? ""}
                  checkedIds={checkedIds}
                  collapsedChapterIds={collapsedChapterIds}
                  onCollapsedChange={setCollapsedChapterIds}
                  activeReview={activeReview}
                  selectedBreakdown={selectedBreakdown}
                  onlyChecked={onlyChecked}
                  onToggleOnlyChecked={() => setOnlyChecked((prev) => !prev)}
                  reviewQueueIndex={reviewQueueIndex}
                  queueTotal={jobs.pendingReviews.length}
                  otherPendingReviews={otherPendingReviews}
                  onSelectProject={select}
                  reviewBusy={reviewBusy}
                  onConfirmReview={actions.confirmPendingReview}
                  onCancelReview={actions.cancelPendingReview}
                  nextReviewPrompt={nextReviewPrompt}
                  onDismissNextPrompt={() => setNextReviewPrompt(null)}
                  onOpenNextPrompt={(targetId) => { setNextReviewPrompt(null); select(targetId); }}
                  onSelectAll={() => setCheckedIds(candidates.map((candidate) => candidate.id))}
                  onClearChecked={() => setCheckedIds([])}
                  orderMode={orderMode}
                  onOrderModeChange={setOrderMode}
                  onSelectCandidate={selectCandidate}
                  onToggleChecked={(id) => setCheckedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))}
                  onCompact={actions.startCompact}
                  onRestore={actions.restoreChapter}
                  onHighlights={actions.startHighlights}
                  onRefine={actions.startRefine}
                  onMerge={mergeChapters}
                  hideEmptyHint={!state.loading && candidates.length === 0}
                />
              </div>

              <div className="wb-vb__lower">
                <div className="wb-vb__pane wb-vb__pane--timeline wb-timeline-dock" data-testid="clip-timeline-section">
                  <TimelinePanel
                    boundaries={boundaries}
                    ranges={ranges}
                    droppedRanges={droppedRanges}
                    activeRangeIndex={activeRangeIndex}
                    onSelectRange={selectRange}
                    onRangesChange={locked ? undefined : actions.commitCandidateRanges}
                  />
                </div>
              </div>
            </div>

            {inspectorOpen ? (
              <ClipInspector
                inspectorTab={inspectorTab}
                onInspectorTabChange={setInspectorTab}
                inspectorBodyRef={inspectorBodyRef}
                editTab={
                  <ClipEditorTab
                    selected={selected} title={title} onTitleChange={setTitle}
                    brief={brief} onBriefChange={setBrief} onSaveBrief={actions.saveBrief}
                    startMs={startMs} endMs={endMs} onStartMsChange={setStartMs} onEndMsChange={setEndMs}
                    durationMs={durationMs} locked={locked} payload={payload} onNudge={nudge}
                    ranges={ranges} droppedRanges={droppedRanges} activeRangeIndex={activeRangeIndex}
                    onSelectRange={selectRange}
                    onRemoveRange={(index) => {
                      const next = removeRangeAt(ranges, index);
                      if (!next) { setError(t("clip.subranges.deleteHint")); return; }
                      actions.commitCandidateRanges(next);
                    }}
                    onRestoreDropped={(droppedIndex) => {
                      const next = restoreDroppedAt(ranges, droppedRanges, droppedIndex, durationMs);
                      if (next) actions.commitCandidateRanges(next);
                    }}
                    onRestoreAll={() => { if (selected) actions.restoreChapter(selected.id); }}
                    preroll={preroll} onPrerollChange={setPreroll}
                    onSeekToStart={() => {
                      const base = Math.max(0, startMs);
                      seekSeqRef.current += 1;
                      setSeekRequest({ ms: preroll ? Math.max(0, base - 3000) : base, seq: seekSeqRef.current });
                    }}
                    timesDirty={timesDirty} briefDirty={briefDirty}
                    onSaveTimes={actions.saveTimes} onToggleLock={actions.toggleLock}
                    onOpenDelete={() => setDeleteOpen(true)}
                  />
                }
                exportTab={
                  <ClipExportTab
                    projectId={projectId} selectedId={selected?.id ?? ""} title={title} brief={brief}
                    mediaReady={jobs.mediaReady} payload={payload} checkedIds={checkedIds}
                    hasSegments={hasSegments} deliverCandidateIds={deliverCandidateIds} orderMode={orderMode}
                    currentExportConfig={exp.currentExportConfig} onApplyExportPreset={exp.applyExportPreset}
                    aspect={exp.aspect} onAspectChange={exp.setAspect}
                    subtitleMode={exp.subtitleMode} onSubtitleModeChange={exp.setSubtitleMode}
                    mode={exp.mode} onModeChange={exp.setMode}
                    preciseLocked={exp.preciseLocked} multiRangeLocked={exp.multiRangeLocked}
                    hudLocked={exp.hudLocked} hudBlocked={hudBlocked}
                    styleId={exp.styleId} onStyleIdChange={exp.setStyleId} styleOptions={exp.styleOptions}
                    stripPunctuation={exp.stripPunctuation} onStripPunctuationChange={exp.setStripPunctuation}
                    outDir={exp.outDir} onPickOutDir={exp.pickOutDir} onClearOutDir={() => exp.setOutDir("")}
                    outputName={exp.outputName} onOutputNameChange={exp.setOutputName}
                    hud={exp.hud}
                    onHudChange={(next) => {
                      if (next.position !== exp.hud.position) exp.hudPositionTouchedRef.current = true;
                      exp.setHud(next);
                    }}
                    onDetectLayout={() => { void exp.handleDetectLayout(); }} layoutBusy={exp.layoutBusy}
                    verticalMode={exp.verticalMode} onVerticalModeChange={exp.setVerticalMode}
                    cropX={exp.cropX} onCropXChange={exp.setCropX}
                    safeAreaOn={exp.safeAreaOn} onSafeAreaChange={exp.setSafeAreaOn}
                    currentMs={currentMs} focusState={jobs.focusState} focusAnalyzing={focusAnalyzing}
                    onFocusJobSubmitted={(jobId) => jobs.watchJob(jobId, "clip.focus")}
                    onFocusChanged={() => { void jobs.reloadFocus(); }}
                    bgm={exp.bgm} onBgmChange={exp.setBgm}
                    bgmVolume={exp.bgmVolume} onBgmVolumeChange={exp.setBgmVolume}
                    bgmDuck={exp.bgmDuck} onBgmDuckChange={exp.setBgmDuck}
                    fadeMs={exp.fadeMs} onFadeChange={exp.setFadeMs}
                    skipExported={exp.skipExported} onSkipExportedChange={exp.setSkipExported}
                    onBatchExport={exp.batchExport} onMergedExport={exp.mergedExport}
                    exportRows={jobs.exportRows} exportsLoading={jobs.exportsLoading}
                    onReloadExports={jobs.reloadExports} pushMessage={pushMessage} setError={setError}
                  />
                }
                publishTab={
                  <ClipPublishTab
                    projectId={projectId} selected={selected} checkedIds={checkedIds}
                    mediaReady={jobs.mediaReady} onCheckedIdsUpdate={setCheckedIds}
                    onSelectedIdUpdate={setSelectedId} onReloadCandidates={reloadCandidates}
                    onCopyJobSubmitted={(jobId) => jobs.watchJob(jobId, "clip.copy")}
                    pushMessage={pushMessage} setError={setError}
                  />
                }
              />
            ) : null}
          </div>

          <DeleteClipDialog
            open={deleteOpen}
            onOpenChange={(open) => { if (!open && deleting) return; setDeleteOpen(open); }}
            title={selected?.title ?? ""}
            onConfirm={() => actions.deleteWithCascade(false, false)}
            childCount={selectedHasChildren ? selectedChildCount : 0}
            onDeleteKeepChildren={() => actions.deleteWithCascade(false, true)}
            onDeleteCascade={() => actions.deleteWithCascade(true, true)}
            busy={deleting}
          />
        </PageFrame>
      </DropZone>
      <Toast
        open={toast.open}
        onOpenChange={(open) => setToast((prev) => ({ ...prev, open }))}
        title={toast.title}
        description={toast.description || undefined}
        tone={toast.tone}
        contentTestId="clip-toast"
      />
      <ToastViewport />
    </ToastProvider>
  );
}
