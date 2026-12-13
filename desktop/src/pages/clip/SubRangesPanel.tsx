/**
 * pages/clip/SubRangesPanel.tsx —— 子段清单（Batch 5）。
 * ---------------------------------------------------------------------------
 * 决策 #11：画布单激活段 + 子段清单双联动。这里按原片时间交错列出保留段与已剔除
 * 水段：点一行跳播；保留段可一键剔除，水段可一键恢复（恢复会自动并回相邻段）。
 *
 * 所有坐标运算都在 timeline/multi-range.ts 里，本文件只做渲染与事件转发。
 * 清单本身不写库——剔除 / 恢复 / 还原整章都由上层落 clip.update / clip.compact.restore。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { formatTime } from "../business-shared";
import { interleaveSubRanges, type ClipRange, type DroppedRange } from "../../timeline/multi-range";

export interface SubRangesPanelProps {
  ranges: readonly ClipRange[];
  droppedRanges: readonly DroppedRange[];
  activeRangeIndex: number;
  durationMs: number;
  /** 锁定候选后所有写操作置灰。 */
  locked: boolean;
  /** 是否显示「一键还原未去水」（只有真去过水才有东西可还原）。 */
  canRestoreAll: boolean;
  onSelectRange: (index: number, startMs: number) => void;
  onRemoveRange: (index: number) => void;
  onRestoreDropped: (droppedIndex: number) => void;
  onRestoreAll: () => void;
}

export function SubRangesPanel({
  ranges,
  droppedRanges,
  activeRangeIndex,
  durationMs,
  locked,
  canRestoreAll,
  onSelectRange,
  onRemoveRange,
  onRestoreDropped,
  onRestoreAll,
}: SubRangesPanelProps): ReactNode {
  const entries = interleaveSubRanges(ranges, droppedRanges, durationMs);
  const keepCount = entries.filter((entry) => entry.kind === "keep").length;
  const dropCount = entries.length - keepCount;
  const removable = keepCount > 1;

  return (
    <div className="wb-subranges" data-testid="clip-subranges">
      <div className="wb-subranges__head">
        <span className="wb-subranges__title">{t("clip.subranges.title")}</span>
        <span className="wb-subranges__summary" data-testid="clip-subranges-summary">
          {t("clip.subranges.summary", { keep: keepCount, drop: dropCount })}
        </span>
        {canRestoreAll ? (
          <button
            type="button"
            className="wb-button wb-button--ghost wb-subranges__action"
            data-testid="clip-subranges-restore-all"
            disabled={locked}
            onClick={onRestoreAll}
          >
            {t("clip.subranges.restoreAll")}
          </button>
        ) : null}
      </div>
      <p className="wb-clip-hint">{t("clip.subranges.hint")}</p>
      <ul className="wb-subranges__list">
        {entries.map((entry) => {
          const isKeep = entry.kind === "keep";
          const isActive = isKeep && entry.index === activeRangeIndex;
          return (
            <li
              key={entry.kind + "-" + entry.index}
              className="wb-subranges__row"
              data-kind={entry.kind}
              data-active={isActive ? "true" : "false"}
              data-testid={isKeep ? "clip-subrange-keep" : "clip-subrange-drop"}
            >
              <button
                type="button"
                className="wb-subranges__jump"
                data-testid="clip-subrange-jump"
                aria-label={t("clip.subranges.jump", { time: formatTime(entry.startMs) })}
                onClick={() => onSelectRange(isKeep ? entry.index : -1, entry.startMs)}
              >
                <span className="wb-clip-badge" data-tone={isKeep ? "ok" : "muted"}>
                  {isKeep ? t("clip.subranges.keep") : t("clip.subranges.drop")}
                </span>
                {isActive ? (
                  <span className="wb-clip-badge" data-tone="accent">{t("clip.subranges.active")}</span>
                ) : null}
                <span className="wb-subranges__time wb-mono">
                  {formatTime(entry.startMs)} → {formatTime(entry.endMs)}
                </span>
                {entry.label ? <span className="wb-subranges__label">{entry.label}</span> : null}
                {entry.category ? (
                  <span className="wb-subranges__reason">{t("clip.subranges.category", { category: entry.category })}</span>
                ) : null}
                {entry.reason ? (
                  <span className="wb-subranges__reason">{t("clip.subranges.reason", { reason: entry.reason })}</span>
                ) : null}
              </button>
              {isKeep ? (
                <button
                  type="button"
                  className="wb-button wb-button--ghost wb-subranges__action"
                  data-testid="clip-subrange-remove"
                  data-range-index={entry.index}
                  disabled={locked || !removable}
                  title={removable ? undefined : t("clip.subranges.deleteHint")}
                  onClick={() => onRemoveRange(entry.index)}
                >
                  {t("clip.subranges.remove")}
                </button>
              ) : (
                <button
                  type="button"
                  className="wb-button wb-button--ghost wb-subranges__action"
                  data-testid="clip-subrange-restore"
                  data-dropped-index={entry.index}
                  disabled={locked}
                  onClick={() => onRestoreDropped(entry.index)}
                >
                  {t("clip.subranges.restore")}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
