/**
 * SubtitlePage.tsx —— 字幕台编排入口。
 * 行编辑、语义操作、自动保存与窗口级工作区保留在此；异步复核任务、事件订阅、
 * 快捷键、整窗拖入与工具条/检查器/工作区视图已拆入 ./subtitle/*。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DropZone } from "../components/DropZone";
import type { VideoSeekRequest } from "../components/VideoPlayer";
import { findActiveSubtitle } from "../components/video-player-logic";
import { recordSubtitleSnapshotCommand, type SubtitleSnapshotRow } from "../history/store";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import {
  asRecord,
  asRows,
  ErrorLine,
  PageFrame,
  pickNumber,
  pickString,
  useAsyncData,
  type Obj,
} from "./business-shared";
import {
  collectQcKinds,
  filterQcIssues,
  parseSubtitleQc,
  qcSegmentIdsForKind,
  resolveMergePair,
  resolveSplitAtMs,
  serializeSegment,
} from "./subtitle-logic";
import { SubtitleEmptyState } from "./subtitle/SubtitleEmptyState";
import { SubtitleInspector } from "./subtitle/SubtitleInspector";
import { SubtitlePendingBar } from "./subtitle/SubtitlePendingBar";
import {
  AUTOSAVE_DELAY_MS,
  isSameSubtitleProject,
  OP_HISTORY_LABELS,
  shouldClearAutosaveDirty,
  shouldFlushSubtitleScope,
  toRows,
  type EditableRow,
} from "./subtitle/subtitle-page-helpers";
import { SubtitleReviewPanels } from "./subtitle/SubtitleReviewPanels";
import { useSubtitleRowCallbacks, useSubtitleTableWindow } from "./subtitle/SubtitleRowItem";
import { SubtitleToolbar } from "./subtitle/SubtitleToolbar";
import { SubtitleWorkspace } from "./subtitle/SubtitleWorkspace";
import { TranscribeDialog } from "./subtitle/TranscribeDialog";
import { useSubtitleDrop } from "./subtitle/useSubtitleDrop";
import { useSubtitleEvents } from "./subtitle/useSubtitleEvents";
import { useSubtitleJobs } from "./subtitle/useSubtitleJobs";
import { useSubtitleKeymap } from "./subtitle/useSubtitleKeymap";
export { isSameSubtitleProject, shouldClearAutosaveDirty, shouldFlushSubtitleScope };
export function SubtitlePage(): ReactNode {
  const { project, select, refresh } = useActiveProject();
  const projectId = project?.id ?? "";
  const [segments, setSegments] = useState<EditableRow[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<string>("");
  const [target, setTarget] = useState<string>("zh");
  const [layout, setLayout] = useState<string>("original_top");
  const [shiftMs, setShiftMs] = useState<number>(0);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [currentMs, setCurrentMs] = useState<number>(0);
  const [seekRequest, setSeekRequest] = useState<VideoSeekRequest | null>(null);
  const [dirty, setDirty] = useState<boolean>(false);
  const [qcExpanded, setQcExpanded] = useState<boolean>(false);
  const [qcFilter, setQcFilter] = useState<string>("");
  const [transcribeOpen, setTranscribeOpen] = useState<boolean>(false);
  const [findOpen, setFindOpen] = useState<boolean>(false);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(
    () => (typeof window === "undefined" ? true : window.innerWidth >= 1220),
  );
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
  const [inspectorTab, setInspectorTab] = useState<"export" | "qc" | "history">("export");
  const tableRef = useRef<HTMLTableElement | null>(null);
  const seekSeqRef = useRef(0);
  const aliveRef = useRef(true);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const segmentsRef = useRef<EditableRow[]>(segments);
  segmentsRef.current = segments;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const segmentsOwnerProjectIdRef = useRef<string>("");
  const editSeqRef = useRef(0); const lastSavedSegmentsRef = useRef<SubtitleSnapshotRow[]>([]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const state = useAsyncData(async () => {
    if (!projectId) return null;
    return asRecord(await callRawRpc("subtitle.get", { project_id: projectId }));
  }, [projectId]);

  const run = async (
    task: () => Promise<string>,
    options?: { reload?: boolean },
  ): Promise<void> => {
    const ownerProjectId = projectIdRef.current;
    setError("");
    setMessage("");
    try {
      const text = await task();
      if (aliveRef.current && projectIdRef.current === ownerProjectId) {
        setMessage(text);
        if (options?.reload !== false) state.reload();
      }
    } catch (caught) {
      if (aliveRef.current && projectIdRef.current === ownerProjectId) {
        setError(resolveUnknownError(caught));
      }
    }
  };

  const jobs = useSubtitleJobs({
    projectId,
    projectIdRef,
    aliveRef,
    selected,
    target,
    layout,
    run,
  });

  useEffect(() => {
    segmentsOwnerProjectIdRef.current = "";
    editSeqRef.current += 1;
    dirtyRef.current = false;
    setDirty(false);
    segmentsRef.current = [];
    lastSavedSegmentsRef.current = [];
    setSegments([]);
    jobs.resetOutcomes();
    setFilter("");
    setShiftMs(0);
    setMessage("");
    setError("");
    setSelected(new Set());
    setFindOpen(false);
    setQcFilter("");
    return () => {
      const closingProjectId = projectId;
      const ownerProjectId = segmentsOwnerProjectIdRef.current;
      const rowsSnapshot = segmentsRef.current.map(serializeSegment);
      const wasDirty = dirtyRef.current;
      editSeqRef.current += 1;
      dirtyRef.current = false;
      if (shouldFlushSubtitleScope({ closingProjectId, ownerProjectId, dirty: wasDirty })) {
        void callRawRpc("subtitle.save", {
          project_id: closingProjectId,
          segments: rowsSnapshot,
        }).catch(() => undefined);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const translationLangs = useMemo(() => {
    const raw = asRows(asRecord(state.data).translations);
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of raw) {
      const code = pickString(asRecord(item), ["language", "lang"]).trim();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      list.push(code);
    }
    return list;
  }, [state.data]);

  useEffect(() => {
    const raw = state.data;
    if (!raw) {
      segmentsOwnerProjectIdRef.current = "";
      segmentsRef.current = [];
      setSegments([]);
      jobs.setPendingOptimize(null);
      jobs.setPendingSplit(null);
      return;
    }
    if (!(dirtyRef.current && segmentsOwnerProjectIdRef.current === projectId)) {
      const nextRows = toRows(raw.segments);
      segmentsRef.current = nextRows;
      segmentsOwnerProjectIdRef.current = projectId;
      lastSavedSegmentsRef.current = nextRows.map(serializeSegment);
      dirtyRef.current = false;
      setSegments(nextRows);
      setDirty(false);
    }
    const pendingOpt = asRecord(raw.pending_optimize);
    jobs.setPendingOptimize(Object.keys(pendingOpt).length ? pendingOpt : null);
    const pendingSp = asRecord(raw.pending_split);
    jobs.setPendingSplit(Object.keys(pendingSp).length ? pendingSp : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.data, projectId]);

  useSubtitleEvents({
    projectId,
    projectIdRef,
    dirtyRef,
    reload: state.reload,
    refreshLibrary: refresh,
  });

  const issues = useMemo(() => parseSubtitleQc(state.data?.qc), [state.data]);
  const qcKinds = useMemo(() => collectQcKinds(issues), [issues]);
  const filteredIssues = useMemo(() => filterQcIssues(issues, qcFilter), [issues, qcFilter]);
  const qcFilterIds = useMemo(() => {
    if (!qcFilter) return null;
    return new Set(qcSegmentIdsForKind(issues, qcFilter));
  }, [issues, qcFilter]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return segments
      .map((segment, fullIndex) => ({ segment, fullIndex }))
      .filter((item) => !needle || item.segment.text.toLowerCase().includes(needle))
      .filter((item) => !qcFilterIds || qcFilterIds.has(item.segment.id));
  }, [segments, filter, qcFilterIds]);

  const stats = asRecord(state.data?.stats);
  const sourcePath = pickString(asRecord(state.data), ["source_path"]);
  const durationMs =
    pickNumber(asRecord(state.data), ["duration_ms"]) ??
    Math.round((project?.durationSec ?? 0) * 1000);
  const activeSegment = useMemo(() => findActiveSubtitle(segments, currentMs), [segments, currentMs]);
  const timelineBoundaries = useMemo(() => segments.map((s) => s.startMs / 1000), [segments]);
  const activeSegmentId = activeSegment?.id ?? "";
  const { virtualWindow, scrollToSegmentId, onEditFocus, onEditBlur, resetEditing } =
    useSubtitleTableWindow({ visible, activeSegmentId, selected, tableRef });

  useEffect(() => { resetEditing(); }, [projectId, resetEditing]);

  const seekToSegment = useCallback((segment: { id?: string; startMs: number }): void => {
    seekSeqRef.current += 1;
    setSeekRequest({ ms: segment.startMs, seq: seekSeqRef.current });
    scrollToSegmentId(segment.id);
  }, [scrollToSegmentId]);

  const flushDirtyNow = useCallback(async (): Promise<void> => {
    const ownerProjectId = projectIdRef.current;
    if (!ownerProjectId || !dirtyRef.current || segmentsOwnerProjectIdRef.current !== ownerProjectId) {
      return;
    }
    const sentSeq = editSeqRef.current;
    const rows = segmentsRef.current.map(serializeSegment);
    try {
      await callRawRpc("subtitle.save", { project_id: ownerProjectId, segments: rows });
      if (aliveRef.current && projectIdRef.current === ownerProjectId) lastSavedSegmentsRef.current = rows;
    } catch (caught) {
      if (aliveRef.current && projectIdRef.current === ownerProjectId) {
        setError(resolveUnknownError(caught));
      }
      throw caught;
    }
    if (
      aliveRef.current &&
      shouldClearAutosaveDirty({
        sentSeq,
        currentSeq: editSeqRef.current,
        sentProjectId: ownerProjectId,
        currentProjectId: projectIdRef.current,
      })
    ) {
      dirtyRef.current = false;
      setDirty(false);
    }
  }, []);

  const save = (): void => {
    void run(async () => {
      const ownerProjectId = projectId;
      const sentSeq = editSeqRef.current;
      const before = lastSavedSegmentsRef.current.map((row) => ({ ...row }));
      const after = segmentsRef.current.map(serializeSegment);
      const raw = asRecord(
        await callRawRpc("subtitle.save", { project_id: ownerProjectId, segments: after }),
      );
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
      lastSavedSegmentsRef.current = after;
      recordSubtitleSnapshotCommand({
        projectId: ownerProjectId,
        label: t("subtitle.save"),
        summary: t("subtitle.history.summary", { before: before.length, after: after.length }),
        before,
        after,
      });
      if (
        aliveRef.current &&
        shouldClearAutosaveDirty({
          sentSeq,
          currentSeq: editSeqRef.current,
          sentProjectId: ownerProjectId,
          currentProjectId: projectIdRef.current,
        })
      ) {
        dirtyRef.current = false;
        setDirty(false);
      }
      const savedCount = pickNumber(raw, ["count"]) ?? after.length;
      return t(savedCount === 1 ? "subtitle.save.done.one" : "subtitle.save.done", { count: savedCount });
    }, { reload: false });
  };

  useEffect(() => {
    if (!dirty || !projectId || segmentsOwnerProjectIdRef.current !== projectId) return undefined;
    const timer = setTimeout(() => {
      const sentProjectId = projectId;
      const sentSeq = editSeqRef.current;
      const payload = segmentsRef.current.map(serializeSegment);
      void callRawRpc("subtitle.save", { project_id: sentProjectId, segments: payload })
        .then(() => {
          if (!aliveRef.current || projectIdRef.current !== sentProjectId) return;
          lastSavedSegmentsRef.current = payload;
          if (
            aliveRef.current &&
            shouldClearAutosaveDirty({
              sentSeq,
              currentSeq: editSeqRef.current,
              sentProjectId,
              currentProjectId: projectIdRef.current,
            })
          ) {
            dirtyRef.current = false;
            setDirty(false);
          }
        })
        .catch((caught: unknown) => {
          if (aliveRef.current && projectIdRef.current === sentProjectId) setError(resolveUnknownError(caught));
        });
    }, AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [dirty, segments, projectId]);

  const op = (name: string, extra: Obj): void => {
    void run(async () => {
      await flushDirtyNow();
      const ownerProjectId = projectIdRef.current;
      if (!ownerProjectId) return "";
      const before = lastSavedSegmentsRef.current.map((row) => ({ ...row }));
      const raw = asRecord(
        await callRawRpc("subtitle.op", { project_id: ownerProjectId, op: name, ...extra }),
      );
      const afterRaw = asRows(raw.segments);
      const after = afterRaw.length ? afterRaw.map((row) => ({ ...row })) : null;
      if (after) {
        recordSubtitleSnapshotCommand({
          projectId: ownerProjectId,
          label: t(OP_HISTORY_LABELS[name] ?? "subtitle.op.done"),
          summary: t("subtitle.history.summary", { before: before.length, after: after.length }),
          before,
          after,
        });
      }
      return t("subtitle.op.done");
    });
  };

  const mergeAt = (fullIndex: number): void => {
    const pair = resolveMergePair(segments, fullIndex);
    if (!pair.ok) {
      setError(t("subtitle.merge.outOfRange"));
      return;
    }
    op("merge", { segment_ids: [pair.first.id, pair.second.id] });
  };

  const splitAtPlayhead = (segment: EditableRow): void => {
    const at = resolveSplitAtMs(segment.startMs, segment.endMs, currentMs, 80);
    op("split", { segment_id: segment.id, at_ms: at });
  };

  const rowCallbacks = useSubtitleRowCallbacks({
    split: splitAtPlayhead,
    mergeAt,
    remove: (id) => op("delete", { segment_ids: [id] }),
    toggleSelect: (id, checked) => setSelected((cur) => {
      const next = new Set(cur);
      if (checked) next.add(id); else next.delete(id);
      return next;
    }),
    textChange: (id, value) => {
      const next = segmentsRef.current.map((row) => (row.id === id ? { ...row, text: value } : row));
      segmentsRef.current = next;
      segmentsOwnerProjectIdRef.current = projectIdRef.current;
      editSeqRef.current += 1;
      dirtyRef.current = true;
      setSegments(next);
      setDirty(true);
    },
  });

  useSubtitleKeymap({
    segments,
    visibleSegments: visible.map((item) => item.segment),
    selected,
    activeSegment,
    save,
    setFindOpen,
    splitAtPlayhead,
    mergeAt,
    op,
    setSelected,
    seekToSegment,
  });

  const onSubtitleDrop = useSubtitleDrop({
    projectIdRef,
    select,
    refresh,
    reload: state.reload,
    setMessage,
    setError,
  });

  if (!projectId) {
    return (
      <DropZone stage="subtitle" onFiles={onSubtitleDrop} testId="subtitle-dropzone">
        <PageFrame testId="subtitle-page">
          <div className="wb-page__empty-inline" data-testid="subtitle-empty">{t("page.noProject")}</div>
          {message ? <div className="wb-page__notice" data-testid="subtitle-message">{message}</div> : null}
          {error ? <ErrorLine message={error} /> : null}
          <div className="wb-subtitle-hint">{t("subtitle.empty.hint")}</div>
        </PageFrame>
      </DropZone>
    );
  }

  const allChecked = selected.size > 0 && selected.size === segments.length;
  const hasSegments = segments.length > 0;
  const transcribeTargets = [
    { id: projectId, title: project?.title ?? "", hasTranscript: segments.length > 0 },
  ];

  return (
    <DropZone stage="subtitle" onFiles={onSubtitleDrop} testId="subtitle-dropzone">
      <PageFrame testId="subtitle-page" className="wb-page--subtitle wb-page--fixed">
        {hasSegments ? (
          <SubtitleToolbar
            segments={segments}
            stats={stats}
            filter={filter}
            onFilterChange={setFilter}
            busy={jobs.busy}
            dirty={dirty}
            findOpen={findOpen}
            onToggleFind={() => setFindOpen((current) => !current)}
            inspectorOpen={inspectorOpen}
            onToggleInspector={() => setInspectorOpen((current) => !current)}
            optimizeContext={jobs.optimizeContext}
            onOptimizeContextChange={jobs.setOptimizeContext}
            optimizeAutoApply={jobs.optimizeAutoApply}
            onOptimizeAutoApplyChange={jobs.setOptimizeAutoApply}
            onStartOptimize={() => jobs.startOptimize()}
            target={target}
            onTargetChange={setTarget}
            layout={layout}
            onLayoutChange={setLayout}
            translateMode={jobs.translateMode}
            onTranslateModeChange={jobs.setTranslateMode}
            translateContext={jobs.translateContext}
            onTranslateContextChange={jobs.setTranslateContext}
            onLoadTranslationDraft={jobs.loadTranslationDraft}
            onStartTranslate={jobs.startTranslate}
            shiftMs={shiftMs}
            onShiftMsChange={setShiftMs}
            onApplyShift={() => op("shift", { offset_ms: shiftMs, segment_ids: Array.from(selected) })}
            onStartSplit={() => jobs.startSplit()}
            onOpenTranscribe={() => setTranscribeOpen(true)}
            onRollback={jobs.rollback}
            state={state}
            onSave={save}
          />
        ) : null}

        {message ? <div className="wb-page__notice" data-testid="subtitle-message">{message}</div> : null}
        {error ? <ErrorLine message={error} /> : null}
        {state.error ? <ErrorLine message={state.error} /> : null}

        <SubtitlePendingBar
          pendingOptimize={jobs.pendingOptimize}
          pendingSplit={jobs.pendingSplit}
          busy={jobs.busy}
          onLoadOptimize={jobs.loadOptimizeJob}
          onApplyPendingOptimize={jobs.applyPendingOptimize}
          onLoadSplit={jobs.loadSplitJob}
          onApplyPendingSplit={jobs.applyPendingSplit}
          onDiscardPending={jobs.discardPending}
        />

        <SubtitleReviewPanels
          projectId={projectId}
          hasSegments={hasSegments}
          findOpen={findOpen}
          selected={selected}
          segments={segments}
          flushDirtyNow={flushDirtyNow}
          busy={jobs.busy}
          onReload={state.reload}
          setMessage={setMessage}
          setError={setError}
          splitOutcome={jobs.splitOutcome}
          onApplySplit={jobs.applySplit}
          onRetrySplitEstimated={() => jobs.startSplit("estimate")}
          onDismissSplit={jobs.dismissSplit}
          optimizeOutcome={jobs.optimizeOutcome}
          onApplyOptimize={jobs.applyOptimize}
          onDismissOptimize={jobs.dismissOptimize}
          onRetryOptimizeFailed={(jobId) => jobs.startOptimize(jobId)}
          translateOutcome={jobs.translateOutcome}
          onApplyTranslate={jobs.applyTranslate}
          onCollapseTranslate={() => jobs.setTranslateOutcome(null)}
          onRollback={jobs.rollback}
        />

        {!hasSegments ? (
          <SubtitleEmptyState
            loading={state.loading}
            busy={jobs.busy}
            onOpenTranscribe={() => setTranscribeOpen(true)}
            state={state}
          />
        ) : (
          <SubtitleWorkspace
            projectId={projectId}
            sourcePath={sourcePath}
            durationMs={durationMs}
            seekRequest={seekRequest}
            activeSegmentText={activeSegment?.text ?? ""}
            onTimeUpdate={setCurrentMs}
            tableRef={tableRef}
            allChecked={allChecked}
            onToggleAll={(checked) => setSelected(checked ? new Set(segments.map((segment) => segment.id)) : new Set())}
            virtualWindow={virtualWindow}
            visible={visible}
            segmentsCount={segments.length}
            activeSegmentId={activeSegmentId}
            selected={selected}
            onSeek={seekToSegment}
            onEditFocus={onEditFocus}
            onEditBlur={onEditBlur}
            rowCallbacks={rowCallbacks}
            timelineBoundaries={timelineBoundaries}
            inspector={inspectorOpen ? (
              <SubtitleInspector
                projectId={projectId}
                busy={jobs.busy}
                inspectorTab={inspectorTab}
                onInspectorTabChange={setInspectorTab}
                translationLangs={translationLangs}
                currentMs={currentMs}
                onNotice={setMessage}
                issues={issues}
                qcKinds={qcKinds}
                filteredIssues={filteredIssues}
                qcExpanded={qcExpanded}
                onToggleQcExpanded={() => setQcExpanded((current) => !current)}
                qcFilter={qcFilter}
                onQcFilterChange={setQcFilter}
                segments={segments}
                onJumpToSegment={seekToSegment}
              />
            ) : null}
          />
        )}

        <TranscribeDialog
          open={transcribeOpen}
          onOpenChange={setTranscribeOpen}
          targets={transcribeTargets}
          defaultForce={hasSegments}
          onStarted={(count, skipped) => {
            setMessage(
              skipped > 0
                ? t("transcribe.startedSkipped", { count, skipped })
                : t("transcribe.started", { count }),
            );
          }}
        />
      </PageFrame>
    </DropZone>
  );
}
