/**
 * ClipEditorTab.tsx —— 切片台检查器「剪辑」Tab（标题 / 副标题 / 视觉精析 / 起终点帧微调 / 子段 / 锁定 / 删除）。
 */
import type { ReactNode } from "react";
import { Check } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { ScrubbyNumberInput } from "../../components/ui/ScrubbyNumberInput";
import { t } from "../../i18n";
import type { ClipRange, DroppedRange } from "../../timeline/multi-range";
import { formatTime, PageSection } from "../business-shared";
import {
  BILIBILI_CHAPTER_TITLE_MAX,
  shouldEnforceBiliChapterTitleLimit,
  type ClipCandidate,
  type ClipPayload,
} from "./clip-logic";
import { SubRangesPanel } from "./SubRangesPanel";

interface ClipEditorTabProps {
  selected: ClipCandidate | null;
  title: string;
  onTitleChange: (value: string) => void;
  brief: string;
  onBriefChange: (value: string) => void;
  onSaveBrief: () => void;
  startMs: number;
  endMs: number;
  onStartMsChange: (value: number) => void;
  onEndMsChange: (value: number) => void;
  durationMs: number;
  locked: boolean;
  payload: ClipPayload;
  onNudge: (edge: "start" | "end", direction: number) => void;
  ranges: ClipRange[];
  droppedRanges: DroppedRange[];
  activeRangeIndex: number;
  onSelectRange: (index: number, startMs: number) => void;
  onRemoveRange: (index: number) => void;
  onRestoreDropped: (droppedIndex: number) => void;
  onRestoreAll: () => void;
  preroll: boolean;
  onPrerollChange: (value: boolean) => void;
  onSeekToStart: () => void;
  timesDirty: boolean;
  briefDirty: boolean;
  onSaveTimes: () => void;
  onToggleLock: () => void;
  onOpenDelete: () => void;
}

export function ClipEditorTab({
  selected,
  title,
  onTitleChange,
  brief,
  onBriefChange,
  onSaveBrief,
  startMs,
  endMs,
  onStartMsChange,
  onEndMsChange,
  durationMs,
  locked,
  payload,
  onNudge,
  ranges,
  droppedRanges,
  activeRangeIndex,
  onSelectRange,
  onRemoveRange,
  onRestoreDropped,
  onRestoreAll,
  preroll,
  onPrerollChange,
  onSeekToStart,
  timesDirty,
  briefDirty,
  onSaveTimes,
  onToggleLock,
  onOpenDelete,
}: ClipEditorTabProps): ReactNode {
  return (
    <PageSection title={t("clip.editor.title")} testId="clip-editor-section">
      {!selected ? <div className="wb-page__empty-inline">{t("clip.editor.empty")}</div> : (
        <div className="wb-clip-editor">
          <label className="wb-field">
            <span className="wb-clip-field-head">
              <span className="wb-field__label">{t("clip.field.title")}</span>
              {shouldEnforceBiliChapterTitleLimit(selected) ? (
                <span
                  className="wb-clip-title-counter tnum"
                  data-testid="clip-title-counter"
                  data-over={title.trim().length > BILIBILI_CHAPTER_TITLE_MAX ? "true" : "false"}
                >
                  {t(
                    title.trim().length > BILIBILI_CHAPTER_TITLE_MAX ? "clip.field.titleOverLimit" : "clip.field.titleCount",
                    { count: title.trim().length, max: BILIBILI_CHAPTER_TITLE_MAX },
                  )}
                </span>
              ) : null}
            </span>
            <input className="wb-input" data-testid="clip-title" value={title} onChange={(event) => onTitleChange(event.target.value)} />
          </label>
          <label className="wb-field">
            <span className="wb-field__label">{t("clip.field.brief")}</span>
            <input
              className="wb-input"
              data-testid="clip-brief"
              placeholder={t("clip.field.briefPlaceholder")}
              value={brief}
              onChange={(event) => onBriefChange(event.target.value)}
              onBlur={onSaveBrief}
            />
          </label>
          {selected && (selected.refineStatus || selected.refined || selected.visualSummary || selected.visualTerms.length > 0) ? (
            <div className="wb-field" data-testid="clip-refine-info">
              <span className="wb-field__label" data-testid="clip-refine-status">
                {selected.refineStatus === "skipped_static"
                  ? t("clip.refineInfo.statusStatic")
                  : selected.refineStatus === "vision" || selected.refined
                    ? t("clip.refineInfo.statusVision")
                    : t("clip.refineInfo.statusNone")}
              </span>
              {selected.bestCoverMs !== null ? (
                <p className="wb-clip-hint" data-testid="clip-refine-cover">
                  {t("clip.refineInfo.bestCover", { time: formatTime(selected.bestCoverMs) })}
                </p>
              ) : null}
              {selected.visualTerms.length > 0 ? (
                <p className="wb-clip-hint" data-testid="clip-refine-terms">
                  {t("clip.refineInfo.terms", { terms: selected.visualTerms.join(t("common.enumSep")) })}
                </p>
              ) : null}
              {selected.visualSummary ? (
                <p className="wb-clip-hint" data-testid="clip-refine-summary">
                  {t("clip.refineInfo.summary", { summary: selected.visualSummary })}
                </p>
              ) : null}
              {selected.reason ? (
                <p className="wb-clip-hint" data-testid="clip-refine-reason">{selected.reason}</p>
              ) : null}
            </div>
          ) : null}
          <div className="wb-clip-boundaries">
            <span className="wb-field__label">{t("clip.field.start")}</span>
            <ScrubbyNumberInput label={t("clip.field.start")} showLabel={false} value={startMs} defaultValue={0} min={0} max={Math.max(0, durationMs)} step={10} unit="ms" onChange={onStartMsChange} disabled={locked} testId="clip-start" />
            <button type="button" className="wb-button wb-button--secondary wb-button--instant" data-testid="clip-frame-start-prev" disabled={locked || payload.fps <= 0} onClick={() => onNudge("start", -1)}>{t("clip.frame.prev")}</button>
            <button type="button" className="wb-button wb-button--secondary wb-button--instant" data-testid="clip-frame-start-next" disabled={locked || payload.fps <= 0} onClick={() => onNudge("start", 1)}>{t("clip.frame.next")}</button>
            <span className="wb-field__label">{t("clip.field.end")}</span>
            <ScrubbyNumberInput label={t("clip.field.end")} showLabel={false} value={endMs} defaultValue={0} min={0} max={Math.max(0, durationMs)} step={10} unit="ms" onChange={onEndMsChange} disabled={locked} testId="clip-end" />
            <button type="button" className="wb-button wb-button--secondary wb-button--instant" data-testid="clip-frame-end-prev" disabled={locked || payload.fps <= 0} onClick={() => onNudge("end", -1)}>{t("clip.frame.prev")}</button>
            <button type="button" className="wb-button wb-button--secondary wb-button--instant" data-testid="clip-frame-end-next" disabled={locked || payload.fps <= 0} onClick={() => onNudge("end", 1)}>{t("clip.frame.next")}</button>
          </div>
          <p className="wb-clip-hint">
            {t("clip.frame.hint")}
            {payload.fps > 0 ? <span className="wb-clip-hint__meta">{payload.fps} fps</span> : null}
          </p>
          {ranges.length > 1 || droppedRanges.length > 0 || Boolean(selected?.compacted) ? (
            <SubRangesPanel
              ranges={ranges}
              droppedRanges={droppedRanges}
              activeRangeIndex={activeRangeIndex}
              durationMs={durationMs}
              locked={locked}
              canRestoreAll={Boolean(selected?.compacted)}
              onSelectRange={onSelectRange}
              onRemoveRange={onRemoveRange}
              onRestoreDropped={onRestoreDropped}
              onRestoreAll={onRestoreAll}
            />
          ) : null}
          <div className="wb-clip-actions">
            <button type="button" className="wb-button wb-button--secondary" data-testid="clip-seek-start" onClick={onSeekToStart}>{t("clip.seek.start")}</button>
            <label className="wb-clip-row">
              <input type="checkbox" data-testid="clip-preroll" checked={preroll} onChange={(event) => onPrerollChange(event.target.checked)} />
              <span>{t("clip.preroll")}</span>
            </label>
          </div>
          {locked ? <p className="wb-clip-hint" data-testid="clip-locked-hint">{t("clip.locked.hint")}</p> : null}
          <div className="wb-clip-actions">
            <button type="button" className={timesDirty || briefDirty ? "wb-button wb-button--secondary wb-button--dirty" : "wb-button wb-button--secondary"} data-testid="clip-save" disabled={!selected || locked} onClick={onSaveTimes}>
              <Icon icon={Check} size={15} />
              <span>{t("clip.update")}</span>
            </button>
            <button type="button" className="wb-button wb-button--ghost" data-testid="clip-lock" onClick={onToggleLock}>
              {locked ? t("clip.unlock") : t("clip.lock")}
            </button>
            <button type="button" className="wb-button wb-button--ghost wb-button--ghost-danger" data-testid="clip-delete" onClick={onOpenDelete}>
              {t("clip.delete")}
            </button>
          </div>
        </div>
      )}
    </PageSection>
  );
}
