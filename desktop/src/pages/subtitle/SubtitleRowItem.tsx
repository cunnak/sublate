/**
 * SubtitleRowItem.tsx -- Memoized table row and windowing helpers for SubtitlePage.
 * ----------------------------------------------------------------------------------
 * Isolates per-row rendering from high-frequency playback `currentMs` updates
 * and single-row text edits so unchanged mounted rows skip reconciliation.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { AlertTriangle, ListTree, Scissors, Trash2 } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { t, useLocale } from "../../i18n";
import { useVirtualWindow } from "../../panels/useVirtualWindow";
import { formatTime } from "../business-shared";
import { hasUnalignedWordsFlag, type SubtitleSegmentEditable } from "../subtitle-logic";

const SUBTITLE_TABLE_ROW_HEIGHT = 34;
const SUBTITLE_TABLE_HEADER_HEIGHT = 34;

export interface VisibleSubtitleEntry {
  segment: SubtitleSegmentEditable;
  fullIndex: number;
}

export interface SubtitleRowItemProps {
  segment: SubtitleSegmentEditable;
  fullIndex: number;
  isLastSegment: boolean;
  isActive: boolean;
  isSelected: boolean;
  title: string;
  onToggleSelect: (segmentId: string, checked: boolean) => void;
  onSeek: (segment: SubtitleSegmentEditable) => void;
  onTextChange: (segmentId: string, value: string) => void;
  onSplit: (segment: SubtitleSegmentEditable) => void;
  onMergeAt: (fullIndex: number) => void;
  onDelete: (segmentId: string) => void;
  onEditFocus?: (segmentId: string) => void;
  onEditBlur?: (segmentId: string) => void;
}

export function SubtitleSpacerRow({ height }: { height: number }): ReactNode {
  if (height <= 0) return null;
  const px = height + "px";
  return (
    <tr aria-hidden="true" style={{ height: px }}>
      <td colSpan={5} style={{ height: px, padding: 0, border: 0 }} />
    </tr>
  );
}

export interface UseSubtitleTableWindowInput {
  visible: readonly VisibleSubtitleEntry[];
  activeSegmentId: string;
  selected: ReadonlySet<string>;
  tableRef: RefObject<HTMLTableElement | null>;
}

export function useSubtitleTableWindow(input: UseSubtitleTableWindowInput) {
  const { visible, activeSegmentId, selected, tableRef } = input;
  const [editingSegmentId, setEditingSegmentId] = useState<string>("");
  const activeVisibleIndex = useMemo(
    () => (activeSegmentId ? visible.findIndex((item) => item.segment.id === activeSegmentId) : -1),
    [visible, activeSegmentId],
  );
  const singleSelectedId = selected.size === 1 ? Array.from(selected)[0] : "";
  const pinnedIndices = useMemo(() => {
    const pins: number[] = [];
    if (activeVisibleIndex >= 0) pins.push(activeVisibleIndex);
    for (const id of [editingSegmentId, singleSelectedId]) {
      if (!id) continue;
      const idx = visible.findIndex((item) => item.segment.id === id);
      if (idx >= 0) pins.push(idx);
    }
    return pins;
  }, [activeVisibleIndex, editingSegmentId, singleSelectedId, visible]);

  const resolveContainer = useCallback(
    (): HTMLElement | null => tableRef.current?.parentElement ?? null,
    [tableRef],
  );
  const virtualWindow = useVirtualWindow({
    count: visible.length,
    rowHeight: SUBTITLE_TABLE_ROW_HEIGHT,
    headerOffset: SUBTITLE_TABLE_HEADER_HEIGHT,
    pinnedIndices,
    resolveContainer,
  });

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const scrollToIndexRef = useRef(virtualWindow.scrollToIndex);
  scrollToIndexRef.current = virtualWindow.scrollToIndex;

  useEffect(() => {
    if (activeVisibleIndex < 0 || editingSegmentId) return;
    scrollToIndexRef.current(activeVisibleIndex);
    // Only auto-scroll when the active cue ID advances so manual wheel scroll is respected.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSegmentId]);

  const scrollToSegmentId = useCallback((segmentId?: string): void => {
    if (!segmentId) return;
    const idx = visibleRef.current.findIndex((item) => item.segment.id === segmentId);
    if (idx >= 0) scrollToIndexRef.current(idx);
  }, []);

  const onEditFocus = useCallback((segmentId: string): void => setEditingSegmentId(segmentId), []);
  const onEditBlur = useCallback(
    (segmentId: string): void => setEditingSegmentId((prev) => (prev === segmentId ? "" : prev)),
    [],
  );
  const resetEditing = useCallback((): void => setEditingSegmentId(""), []);

  return { virtualWindow, scrollToSegmentId, onEditFocus, onEditBlur, resetEditing };
}

export interface SubtitleRowActionTargets {
  split: (segment: SubtitleSegmentEditable) => void;
  mergeAt: (fullIndex: number) => void;
  remove: (segmentId: string) => void;
  toggleSelect: (segmentId: string, checked: boolean) => void;
  textChange: (segmentId: string, value: string) => void;
}

export function useSubtitleRowCallbacks(targets: SubtitleRowActionTargets) {
  const ref = useRef(targets);
  ref.current = targets;
  return useMemo(
    () => ({
      onToggleSelect: (id: string, checked: boolean) => ref.current.toggleSelect(id, checked),
      onTextChange: (id: string, value: string) => ref.current.textChange(id, value),
      onSplit: (segment: SubtitleSegmentEditable) => ref.current.split(segment),
      onMergeAt: (fullIndex: number) => ref.current.mergeAt(fullIndex),
      onDelete: (id: string) => ref.current.remove(id),
    }),
    [],
  );
}

export const SubtitleRowItem = memo(function SubtitleRowItem({
  segment,
  fullIndex,
  isLastSegment,
  isActive,
  isSelected,
  title,
  onToggleSelect,
  onSeek,
  onTextChange,
  onSplit,
  onMergeAt,
  onDelete,
  onEditFocus,
  onEditBlur,
}: SubtitleRowItemProps): ReactNode {
  useLocale();

  return (
    <tr
      className="wb-subtitle-row"
      data-segment-id={segment.id}
      data-active={isActive ? "true" : undefined}
      onClick={(event) => {
        const node = event.target as HTMLElement;
        if (node.closest("button, a, select, textarea")) return;
        if (node instanceof HTMLInputElement && node.type === "checkbox") return;
        onSeek(segment);
      }}
    >
      <td className="wb-table__check">
        <input
          type="checkbox"
          aria-label={segment.id}
          checked={isSelected}
          onChange={(event) => onToggleSelect(segment.id, event.target.checked)}
        />
      </td>
      <td className="wb-mono">
        {fullIndex + 1}
        {hasUnalignedWordsFlag(segment.raw) ? (
          <span
            className="wb-subtitle-row__qa"
            title={t("subtitle.qc.rowFlag")}
            aria-label={t("subtitle.qc.rowFlag")}
            data-testid={"subtitle-row-qa-" + segment.id}
          >
            <Icon icon={AlertTriangle} size={11} />
          </span>
        ) : null}
      </td>
      <td className="wb-mono wb-nowrap">
        <button
          type="button"
          className="wb-subtitle-time"
          data-testid="subtitle-seek-row"
          data-segment-id={segment.id}
          aria-label={t("subtitle.seekRow", { time: formatTime(segment.startMs) })}
          title={formatTime(segment.startMs) + " \u2192 " + formatTime(segment.endMs)}
          onClick={() => onSeek(segment)}
        >
          {formatTime(segment.startMs)}
        </button>
      </td>
      <td>
        <input
          className="wb-input wb-input--block"
          title={title}
          value={segment.text}
          onFocus={() => onEditFocus?.(segment.id)}
          onBlur={() => onEditBlur?.(segment.id)}
          onChange={(event) => onTextChange(segment.id, event.target.value)}
        />
      </td>
      <td className="wb-nowrap">
        <button
          type="button"
          className="wb-icon-btn"
          aria-label={t("subtitle.split")}
          title={t("subtitle.split")}
          onClick={() => onSplit(segment)}
          data-testid={"subtitle-row-split-" + segment.id}
        >
          <Scissors size={13} />
        </button>
        <button
          type="button"
          className="wb-icon-btn"
          aria-label={t("subtitle.merge")}
          title={t("subtitle.merge")}
          disabled={isLastSegment}
          onClick={() => onMergeAt(fullIndex)}
          data-testid={"subtitle-row-merge-" + segment.id}
        >
          <ListTree size={13} />
        </button>
        <button
          type="button"
          className="wb-icon-btn"
          aria-label={t("subtitle.delete")}
          title={t("subtitle.delete")}
          onClick={() => onDelete(segment.id)}
          data-testid={"subtitle-row-delete-" + segment.id}
        >
          <Trash2 size={13} />
        </button>
      </td>
    </tr>
  );
});
