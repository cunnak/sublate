/**
 * SubtitleTablePanel.tsx —— 字幕逐行表（M4-4 第 2 类上下文的真实挂载点）。
 * ---------------------------------------------------------------------------
 * M5-3 在 M4 的读/选/右键菜单基础上补齐：
 *   - 真实 subtitle.get 参数与 segments 形状（project_id + start_ms/end_ms）；
 *   - subtitle.op 的编辑动作（split/merge/insert/delete/toggle key）；
 *   - 每个编辑动作成功且内容确实变化后，记录一条可撤销的 Command Pattern 快照；
 *   - 历史栈 undo/redo 通过 subtitle.save 整份恢复后，由 wb:subtitle:changed 事件重新拉取。
 */
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Captions, Check } from "lucide-react";

import { t, useLocale, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { DropZone } from "../components/DropZone";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { buildSubtitleMenu, insertSpanFor, splitPointOf, type SubtitleMenuRow } from "./subtitle-menu";
import {
  applySelection,
  emptySelection,
  gestureFromModifiers,
  selectionForContextMenu,
  type SelectionState,
} from "./subtitle-selection";
import { useMenuFeedback } from "./use-menu-feedback";
import { recordSubtitleSnapshotCommand } from "../history/store";
import { publishSubtitleDraft } from "../recovery/draft-registry";
import { asRecord, pickString } from "../pages/business-shared";
import { hasUnalignedWordsFlag } from "../pages/subtitle-logic";
import { useVirtualWindow } from "./useVirtualWindow";

const SUBTITLE_PANEL_ROW_HEIGHT = 30;

/** 后端字幕段的一个可渲染形状（subtitle.get 的 segments）。 */
interface RawSegment {
  id?: unknown;
  start?: unknown;
  end?: unknown;
  start_ms?: unknown;
  end_ms?: unknown;
  text?: unknown;
  key?: unknown;
}

type RawSubtitleRow = Record<string, unknown>;

function toNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function rawItems(raw: unknown): RawSegment[] {
  if (Array.isArray(raw)) return raw as RawSegment[];
  const record = raw as { segments?: unknown; items?: unknown } | null;
  if (Array.isArray(record?.segments)) return record.segments as RawSegment[];
  if (Array.isArray(record?.items)) return record.items as RawSegment[];
  return [];
}

/** 原始段数组保留 start_ms/end_ms/words/key 等全部字段，供撤销快照整份回放。 */
export function extractSubtitleSegments(raw: unknown): RawSubtitleRow[] {
  return rawItems(raw)
    .filter((item): item is RawSubtitleRow => Boolean(item) && typeof item === "object")
    .map((item) => ({ ...item }));
}

function segmentStart(item: RawSegment): number {
  if (item.start_ms !== undefined && item.start_ms !== null) return toNumber(item.start_ms) / 1000;
  return toNumber(item.start);
}

function segmentEnd(item: RawSegment): number {
  if (item.end_ms !== undefined && item.end_ms !== null) return toNumber(item.end_ms) / 1000;
  return toNumber(item.end);
}

/** subtitle.get 的 segments（M5）与旧版 items 两种形状都认。 */
export function normalizeSegments(raw: unknown): SubtitleMenuRow[] {
  return rawItems(raw).map((item, index) => ({
    id: String(item.id ?? "seg-" + index),
    index,
    start: segmentStart(item),
    end: segmentEnd(item),
    text: typeof item.text === "string" ? item.text : "",
    keyMarked: Boolean(item.key),
    unaligned: hasUnalignedWordsFlag(item),
  }));
}

/** 毫秒 → MM:SS.mmm（表格里显示时间码，不引第三方）。 */
export function formatTimecode(seconds: number): string {
  const total = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  const secs = Math.floor(rest);
  const millis = Math.round((rest - secs) * 1000);
  const pad = (value: number, width: number): string => String(value).padStart(width, "0");
  return pad(minutes, 2) + ":" + pad(secs, 2) + "." + pad(millis, 3);
}

function rowsEqual(before: readonly SubtitleMenuRow[], after: readonly SubtitleMenuRow[]): boolean {
  if (before.length !== after.length) return false;
  return before.every((row, index) => {
    const next = after[index];
    return (
      next !== undefined &&
      row.id === next.id &&
      row.start === next.start &&
      row.end === next.end &&
      row.text === next.text &&
      Boolean(row.keyMarked) === Boolean(next.keyMarked)
    );
  });
}

interface SubtitleTableRowActions {
  onSplit: (rowId: string) => void;
  onOptimize: (ids: string[]) => void;
  onToggleKey: (ids: string[], next: boolean) => void;
  onMergeNext: (ids: string[]) => void;
  onInsert: (rowId: string, where: "above" | "below") => void;
  onDelete: (ids: string[]) => void;
  prepareContext: (rowId: string) => void;
  handleRowClick: (event: React.MouseEvent<HTMLDivElement>, rowId: string) => void;
  toggleRowKey: (rowId: string) => void;
  onRowFocus: (rowId: string) => void;
  onRowBlur: (rowId: string) => void;
}

interface SubtitleTableRowProps {
  row: SubtitleMenuRow;
  rows: SubtitleMenuRow[];
  selected: boolean;
  bulkSelected: readonly string[] | null;
  actions: SubtitleTableRowActions;
}

const SubtitleTableRow = memo(function SubtitleTableRow({
  row,
  rows,
  selected,
  bulkSelected,
  actions,
}: SubtitleTableRowProps): ReactNode {
  const locale = useLocale();
  const items = useMemo(
    () =>
      buildSubtitleMenu({
        selected: bulkSelected ? [...bulkSelected] : [row.id],
        rows,
        onSplit: actions.onSplit,
        onOptimize: actions.onOptimize,
        onToggleKey: actions.onToggleKey,
        onMergeNext: actions.onMergeNext,
        onInsert: actions.onInsert,
        onDelete: actions.onDelete,
      }),
    [actions, bulkSelected, locale, row.id, rows],
  );

  return (
    <ContextMenu
      items={items}
      contentTestId="subtitle-context-menu"
      maxWidth={300}
      triggerTestId={"subtitle-row-" + row.id}
    >
      <div
        className="wb-subtitle__row"
        data-seg-id={row.id}
        data-selected={selected ? "true" : undefined}
        role="option"
        aria-selected={selected}
        tabIndex={0}
        onFocus={() => actions.onRowFocus(row.id)}
        onBlur={() => actions.onRowBlur(row.id)}
        onMouseDown={(event) => {
          if (event.button === 2) {
            actions.prepareContext(row.id);
            return;
          }
          if (event.button === 0) actions.handleRowClick(event, row.id);
        }}
        onContextMenu={() => actions.prepareContext(row.id)}
        onKeyDown={(event) => {
          if (event.key === " " || event.key === "Enter") {
            event.preventDefault();
            actions.toggleRowKey(row.id);
          }
        }}
      >
        <span className="wb-subtitle__tc tnum">{formatTimecode(row.start)}</span>
        <span className="wb-subtitle__text">{row.text}</span>
        {row.keyMarked ? (
          <span className="wb-subtitle__key" aria-hidden="true">
            <Icon icon={Check} size={11} />
          </span>
        ) : null}
        {/* 词级时间戳为估算值：行内黄标，只读、克制，不占一整条状态药丸。 */}
        {row.unaligned ? (
          <span
            className="wb-subtitle__qa"
            title={t("subtitle.qc.rowFlag")}
            aria-label={t("subtitle.qc.rowFlag")}
            data-testid={"subtitle-row-qa-" + row.id}
          >
            <Icon icon={AlertTriangle} size={11} />
          </span>
        ) : null}
      </div>
    </ContextMenu>
  );
});

export function SubtitleTablePanel(): ReactNode {
  const { project, offline, error: projectError } = useActiveProject();
  const feedback = useMenuFeedback();
  const [rows, setRows] = useState<SubtitleMenuRow[]>([]);
  const [selection, setSelection] = useState<SelectionState>(emptySelection);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [focusedRowId, setFocusedRowId] = useState<string>("");
  const rawRef = useRef<RawSubtitleRow[]>([]);
  const loadFailedRef = useRef<boolean>(false);

  const projectId = project?.id ?? "";
  const loadSeqRef = useRef<number>(0);
  const projectIdRef = useRef<string>(projectId);
  const rawOwnerProjectIdRef = useRef<string>("");
  projectIdRef.current = projectId;

  const load = useCallback(async (): Promise<SubtitleMenuRow[]> => {
    loadFailedRef.current = false;
    const seq = ++loadSeqRef.current;
    const reqProjectId = projectId;
    if (!projectId || !hasDesktopBridge()) {
      setRows([]);
      rawRef.current = [];
      rawOwnerProjectIdRef.current = "";
      return [];
    }
    setLoading(true);
    try {
      const result = await callRawRpc("subtitle.get", { project_id: reqProjectId });
      if (seq !== loadSeqRef.current || reqProjectId !== projectIdRef.current) return [];
      const raw = extractSubtitleSegments(result);
      const next = normalizeSegments(raw);
      rawRef.current = raw;
      rawOwnerProjectIdRef.current = reqProjectId;
      setRows(next);
      publishSubtitleDraft(reqProjectId, next.length);
      setError(null);
      return next;
    } catch (caught) {
      if (seq !== loadSeqRef.current || reqProjectId !== projectIdRef.current) return [];
      loadFailedRef.current = true;
      setRows([]);
      rawRef.current = [];
      rawOwnerProjectIdRef.current = "";
      setError(resolveUnknownError(caught));
      return [];
    } finally {
      if (seq === loadSeqRef.current && reqProjectId === projectIdRef.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    loadSeqRef.current += 1;
    rawRef.current = [];
    rawOwnerProjectIdRef.current = "";
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    setSelection(emptySelection());
  }, [projectId]);

  useEffect(() => {
    const onSubtitleChanged = (): void => {
      void load();
    };
    window.addEventListener("wb:subtitle:changed", onSubtitleChanged);
    return () => window.removeEventListener("wb:subtitle:changed", onSubtitleChanged);
  }, [load]);

  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);

  const handleRowClick = (event: React.MouseEvent<HTMLDivElement>, rowId: string): void => {
    const gesture = gestureFromModifiers({
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
    });
    setSelection((current) => applySelection(current, rowIds, rowId, gesture));
  };

  const prepareContext = (rowId: string): void => {
    const next = selectionForContextMenu(selection, rowId);
    if (next.selection !== selection) setSelection(next.selection);
  };

  const executeOp = async (
    payload: Record<string, unknown>,
    labelKey: I18nKey,
    summaryKey?: I18nKey,
  ): Promise<void> => {
    if (!projectId) return;
    const ownerProjectId = projectIdRef.current;
    if (rawOwnerProjectIdRef.current !== ownerProjectId) return;
    const beforeRows = rows;
    const beforeRaw = rawRef.current.map((row) => ({ ...row }));
    try {
      await callRawRpc("subtitle.op", { project_id: ownerProjectId, ...payload });
      if (projectIdRef.current !== ownerProjectId) return;
      const afterRows = await load();
      if (projectIdRef.current !== ownerProjectId) return;
      if (loadFailedRef.current || rowsEqual(beforeRows, afterRows)) return;
      const afterRaw = rawRef.current.map((row) => ({ ...row }));
      const summary = summaryKey
        ? t(summaryKey, { before: beforeRaw.length, after: afterRaw.length })
        : undefined;
      recordSubtitleSnapshotCommand({
        projectId,
        label: t(labelKey),
        summary,
        before: beforeRaw,
        after: afterRaw,
      });
    } catch (caught: unknown) {
      if (projectIdRef.current !== ownerProjectId) return;
      feedback.reportText(resolveUnknownError(caught), "danger");
    }
  };

  const onSplit = (rowId: string): void => {
    const row = rows.find((item) => item.id === rowId);
    if (!row) return;
    void executeOp(
      { op: "split", segment_id: rowId, at_ms: Math.max(0, Math.round(splitPointOf(row) * 1000)) },
      "subtitle.history.split",
      "subtitle.history.summary",
    );
  };

  /**
   * 优化 = 一个任务，不是一个段一个任务。
   *
   * 旧写法按段并发打 subtitle.optimize，参数名还是 seg_id —— 后端只认
   * segment_ids（数组），于是每个请求都被当成「优化全部」，N 个段就起 N 个全量任务。
   * 现在一次提交：segment_ids 数组，auto_apply=false（复核在字幕台做，
   * 这个面板不替用户拍板）。
   */
  const onOptimize = (ids: string[]): void => {
    if (!projectId || !ids.length) return;
    if (rawOwnerProjectIdRef.current !== projectIdRef.current) return;
    const ownerProjectId = projectIdRef.current;
    void callRawRpc("subtitle.optimize", {
      project_id: ownerProjectId,
      segment_ids: ids,
      batch_size: 0,
      auto_apply: false,
    })
      .then((raw) => {
        if (projectIdRef.current !== ownerProjectId) return;
        const jobId = pickString(asRecord(raw), ["job_id"]) || pickString(asRecord(asRecord(raw).job), ["id"]);
        feedback.reportText(
          jobId
            ? t("subtitle.optimize.started", { id: jobId })
            : t("subtitle.optimize.submitted", { count: ids.length }),
          "ok",
        );
      })
      .catch((caught: unknown) => {
        if (projectIdRef.current !== ownerProjectId) return;
        feedback.reportText(resolveUnknownError(caught), "danger");
      });
  };

  const onToggleKey = (ids: string[], next: boolean): void => {
    if (!projectId || !ids.length) return;
    if (rawOwnerProjectIdRef.current !== projectIdRef.current) return;
    const ownerProjectId = projectIdRef.current;
    const beforeRows = rows;
    const beforeRaw = rawRef.current.map((row) => ({ ...row }));
    const afterRaw = beforeRaw.map((row) =>
      ids.includes(String(row.id ?? "")) ? { ...row, key: next } : row,
    );
    void callRawRpc("subtitle.save", { project_id: ownerProjectId, segments: afterRaw })
      .then(async () => {
        if (projectIdRef.current !== ownerProjectId) return;
        const afterRows = await load();
        if (projectIdRef.current !== ownerProjectId) return;
        if (loadFailedRef.current || rowsEqual(beforeRows, afterRows)) return;
        recordSubtitleSnapshotCommand({
          projectId,
          label: t("subtitle.history.toggleKey"),
          summary: t("subtitle.history.summary", { before: beforeRaw.length, after: afterRows.length }),
          before: beforeRaw,
          after: afterRaw,
        });
      })
      .catch((caught: unknown) => {
        if (projectIdRef.current !== ownerProjectId) return;
        feedback.reportText(resolveUnknownError(caught), "danger");
      });
  };

  const onMergeNext = (ids: string[]): void => {
    void executeOp(
      { op: "merge", segment_ids: ids },
      "subtitle.history.merge",
      "subtitle.history.summary",
    );
  };

  const onInsert = (rowId: string, where: "above" | "below"): void => {
    const row = rows.find((item) => item.id === rowId);
    if (!row) return;
    const span = insertSpanFor(row, where);
    void executeOp(
      {
        op: "insert",
        segment: {
          start_ms: Math.max(0, Math.round(span.start * 1000)),
          end_ms: Math.max(1, Math.round(span.end * 1000)),
          text: t("subtitle.newText"),
        },
      },
      "subtitle.history.insert",
      "subtitle.history.summary",
    );
  };

  const onDelete = (ids: string[]): void => {
    void executeOp(
      { op: "delete", segment_ids: ids },
      "subtitle.history.delete",
      "subtitle.history.summary",
    );
  };

  const selectedSet = useMemo(() => new Set(selection.selected), [selection.selected]);
  const bulkSelected = selection.selected.length > 1 ? selection.selected : null;

  const pinnedIndices = useMemo(() => {
    const pins: number[] = [];
    if (focusedRowId) {
      const idx = rows.findIndex((item) => item.id === focusedRowId);
      if (idx >= 0) pins.push(idx);
    }
    if (selection.anchor) {
      const idx = rows.findIndex((item) => item.id === selection.anchor);
      if (idx >= 0) pins.push(idx);
    }
    return pins;
  }, [focusedRowId, rows, selection.anchor]);

  const virtualWindow = useVirtualWindow<HTMLDivElement>({
    count: rows.length,
    rowHeight: SUBTITLE_PANEL_ROW_HEIGHT,
    pinnedIndices,
  });

  const latestHandlersRef = useRef<SubtitleTableRowActions | null>(null);
  latestHandlersRef.current = {
    onSplit,
    onOptimize,
    onToggleKey,
    onMergeNext,
    onInsert,
    onDelete,
    prepareContext,
    handleRowClick,
    toggleRowKey: (rowId: string) => {
      setSelection((current) => applySelection(current, rowIds, rowId, "toggle"));
    },
    onRowFocus: (rowId: string) => setFocusedRowId(rowId),
    onRowBlur: (rowId: string) => setFocusedRowId((prev) => (prev === rowId ? "" : prev)),
  };

  const rowActions = useMemo<SubtitleTableRowActions>(
    () => ({
      onSplit: (id) => latestHandlersRef.current?.onSplit(id),
      onOptimize: (ids) => latestHandlersRef.current?.onOptimize(ids),
      onToggleKey: (ids, next) => latestHandlersRef.current?.onToggleKey(ids, next),
      onMergeNext: (ids) => latestHandlersRef.current?.onMergeNext(ids),
      onInsert: (id, where) => latestHandlersRef.current?.onInsert(id, where),
      onDelete: (ids) => latestHandlersRef.current?.onDelete(ids),
      prepareContext: (id) => latestHandlersRef.current?.prepareContext(id),
      handleRowClick: (event, id) => latestHandlersRef.current?.handleRowClick(event, id),
      toggleRowKey: (id) => latestHandlersRef.current?.toggleRowKey(id),
      onRowFocus: (id) => latestHandlersRef.current?.onRowFocus(id),
      onRowBlur: (id) => latestHandlersRef.current?.onRowBlur(id),
    }),
    [],
  );

  if (offline || projectError) {
    return (
      <div className="wb-panel" data-panel="subtitle.table">
        <div className="wb-panel__body">
          <div className="wb-empty" data-testid="subtitle-offline">
            <span className="wb-empty__title">
              <Icon icon={AlertTriangle} size={13} /> {t(offline ? "app.offline" : "topbar.project.error")}
            </span>
            {projectError ? <span className="wb-empty__hint">{projectError}</span> : null}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="wb-panel" data-panel="subtitle.table">
      <DropZone stage="subtitle" className="wb-panel__body wb-subtitle">
        {selection.selected.length > 1 ? (
          <div className="wb-subtitle__bulk" data-testid="subtitle-bulk-bar">
            {t("menu.subtitle.selected", { count: selection.selected.length })}
          </div>
        ) : null}
        {loading && !rows.length ? (
          <p className="wb-muted">{t("topbar.project.loading")}</p>
        ) : null}
        {!loading && !rows.length ? (
          <div className="wb-empty" data-testid="subtitle-empty">
            <span className="wb-empty__title">
              <Icon icon={Captions} size={13} /> {t("drop.stageHint.subtitle")}
            </span>
          </div>
        ) : null}
        {rows.length ? (
          <div
            ref={virtualWindow.containerRef}
            onScroll={virtualWindow.onScroll}
            className="wb-subtitle__list"
            role="listbox"
            aria-multiselectable="true"
            data-testid="subtitle-rows"
          >
            {virtualWindow.runs.map((run) => (
              <Fragment key={"table-run-" + run.start}>
                {virtualWindow.virtualized && run.spacerBefore > 0 ? (
                  <div aria-hidden="true" style={{ flex: "0 0 auto", height: run.spacerBefore + "px" }} />
                ) : null}
                {virtualWindow.indices.filter((i) => i >= run.start && i < run.end).map((index) => {
                  const row = rows[index];
                  if (!row) return null;
                  const isSelected = selectedSet.has(row.id);
                  return (
                    <SubtitleTableRow
                      key={row.id}
                      row={row}
                      rows={rows}
                      selected={isSelected}
                      bulkSelected={isSelected ? bulkSelected : null}
                      actions={rowActions}
                    />
                  );
                })}
              </Fragment>
            ))}
            {virtualWindow.virtualized && virtualWindow.bottomPad > 0 ? (
              <div aria-hidden="true" style={{ flex: "0 0 auto", height: virtualWindow.bottomPad + "px" }} />
            ) : null}
          </div>
        ) : null}
        {error ? <p className="wb-muted">{error}</p> : null}
        {feedback.node}
      </DropZone>
    </div>
  );
}
