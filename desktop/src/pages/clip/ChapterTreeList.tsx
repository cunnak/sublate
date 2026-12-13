/**
 * pages/clip/ChapterTreeList.tsx —— 左侧章节树分组视图（Batch 5）。
 * ---------------------------------------------------------------------------
 * 决策 #1 / #2：segment 原地升级为「观点章节」，highlight 通过 parent_id 挂靠在
 * 所属章节下。这里只负责把 buildChapterTree() 的结果画出来，并把四个单章动作
 * （去水三档 / 还原整章 / 挑高光 / 视觉精析）交给上层去发 RPC。
 *
 * 去水 / 挑高光后端只认 kind="segment"，所以动作区只在章节上出现；
 * 独立 highlight（没有父章节）照样展示，但不给去水与挑高光按钮。
 */
import { useState, type ReactNode } from "react";

import { t, type I18nKey } from "../../i18n";
import { formatTime } from "../business-shared";
import {
  candidateKindKey,
  candidateOriginKey,
  candidateStatusKey,
  candidateStatusTone,
  formatDurationSeconds,
  isCandidateLocked,
  type ClipCandidate,
  type ClipChapterNode,
} from "./clip-logic";
import type { CompactLevel } from "./clip-longform-actions";

const COMPACT_BUTTON_KEYS: Record<CompactLevel, I18nKey> = {
  light: "clip.chapter.compact.light",
  standard: "clip.chapter.compact.standard",
  aggressive: "clip.chapter.compact.aggressive",
};
const COMPACT_LEVELS: readonly CompactLevel[] = ["light", "standard", "aggressive"];

const ORIGIN_KEYS: Record<"ai" | "topic" | "rule", I18nKey> = {
  ai: "clip.chapter.origin.ai",
  topic: "clip.chapter.origin.topic",
  rule: "clip.chapter.origin.rule",
};

export interface ChapterTreeListProps {
  nodes: readonly ClipChapterNode[];
  selectedId: string;
  checkedIds: readonly string[];
  onSelect: (candidate: ClipCandidate) => void;
  onToggleChecked: (candidateId: string) => void;
  onCompact: (candidateId: string, level: CompactLevel) => void;
  onRestore: (candidateId: string) => void;
  onHighlights: (candidateId: string) => void;
  onRefine: (candidateId: string) => void;
}

export function ChapterTreeList({
  nodes,
  selectedId,
  checkedIds,
  onSelect,
  onToggleChecked,
  onCompact,
  onRestore,
  onHighlights,
  onRefine,
}: ChapterTreeListProps): ReactNode {
  const [collapsed, setCollapsed] = useState<string[]>([]);

  const toggleCollapsed = (id: string): void => {
    setCollapsed((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  if (nodes.length === 0) {
    return (
      <div className="wb-page__empty-inline" data-testid="clip-no-candidates">
        {t("clip.chapter.empty")}
      </div>
    );
  }

  return (
    <ul className="wb-chapter-list" data-testid="clip-candidates">
      {nodes.map((node) => {
        const chapter = node.chapter;
        const isChapter = chapter.kind === "segment";
        const checked = checkedIds.includes(chapter.id);
        const isCollapsed = collapsed.includes(chapter.id);
        const origin = candidateOriginKey(chapter);
        // 只有真省下时长才叫「已省」：未去水的多段（专题聚合片、手工切开）originalMs == effectiveMs，
        // 摆「已省 0%」是假信息，还会让「还原整章」露出来点了个必报错的 RPC。
        const showSaved = chapter.compacted && chapter.originalMs > chapter.effectiveMs;
        return (
          <li
            key={chapter.id}
            className="wb-chapter"
            data-kind={chapter.kind}
            data-selected={selectedId === chapter.id ? "true" : "false"}
            data-checked={checked ? "true" : "false"}
          >
            <div className="wb-chapter__head">
              <input
                type="checkbox"
                className="wb-candidate-checkbox"
                data-testid="clip-candidate-checkbox"
                data-candidate-id={chapter.id}
                aria-label={t("clip.candidate.select", { title: chapter.title })}
                checked={checked}
                onChange={() => onToggleChecked(chapter.id)}
              />
              <button
                type="button"
                className="wb-chapter__title wb-candidate"
                data-testid="clip-candidate"
                data-candidate-id={chapter.id}
                data-selected={selectedId === chapter.id ? "true" : "false"}
                onClick={() => onSelect(chapter)}
              >
                {chapter.title}
              </button>
            </div>
            <div className="wb-clip-badges">
              <span className="wb-clip-badge" data-tone={candidateStatusTone(chapter.status)}>
                {t(candidateStatusKey(chapter.status))}
              </span>
              <span className="wb-clip-badge" data-tone="muted">{t(candidateKindKey(chapter.kind))}</span>
              <span className="wb-clip-badge" data-tone="muted">{t(ORIGIN_KEYS[origin])}</span>
              {chapter.ranges.length > 1 ? (
                <span className="wb-clip-badge" data-tone="accent" data-testid="clip-chapter-ranges">
                  {t("clip.chapter.children", { count: chapter.ranges.length })}
                </span>
              ) : null}
            </div>
            <div className="wb-chapter__meta wb-mono" data-testid="clip-chapter-duration">
              {showSaved
                ? t("clip.chapter.saved", {
                    effective: formatTime(chapter.effectiveMs),
                    original: formatTime(chapter.originalMs),
                    percent: Math.round(chapter.savedRatio * 100),
                  })
                : t("clip.row.duration", { seconds: formatDurationSeconds(chapter.effectiveMs) })}
            </div>
            {isChapter ? (
              <div className="wb-chapter__actions" data-testid="clip-chapter-actions">
                {COMPACT_LEVELS.map((level) => (
                  <button
                    key={level}
                    type="button"
                    className="wb-button wb-button--ghost wb-chapter__action"
                    data-testid={"clip-chapter-compact-" + level}
                    data-candidate-id={chapter.id}
                    disabled={isCandidateLocked(chapter)}
                    onClick={() => onCompact(chapter.id, level)}
                  >
                    {t(COMPACT_BUTTON_KEYS[level])}
                  </button>
                ))}
                {chapter.compacted ? (
                  <button
                    type="button"
                    className="wb-button wb-button--ghost wb-chapter__action"
                    data-testid="clip-chapter-restore"
                    data-candidate-id={chapter.id}
                    disabled={isCandidateLocked(chapter)}
                    onClick={() => onRestore(chapter.id)}
                  >
                    {t("clip.chapter.restore")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="wb-button wb-button--ghost wb-chapter__action"
                  data-testid="clip-chapter-highlights"
                  data-candidate-id={chapter.id}
                  onClick={() => onHighlights(chapter.id)}
                >
                  {t("clip.chapter.highlights")}
                </button>
                <button
                  type="button"
                  className="wb-button wb-button--ghost wb-chapter__action"
                  data-testid="clip-chapter-refine"
                  data-candidate-id={chapter.id}
                  onClick={() => onRefine(chapter.id)}
                >
                  {t("clip.chapter.refine")}
                </button>
              </div>
            ) : null}
            {node.children.length > 0 ? (
              <>
                <button
                  type="button"
                  className="wb-chapter__toggle"
                  data-testid="clip-chapter-toggle"
                  data-candidate-id={chapter.id}
                  aria-expanded={!isCollapsed}
                  aria-label={t("clip.chapter.toggle")}
                  onClick={() => toggleCollapsed(chapter.id)}
                >
                  {t("clip.chapter.highlightCount", { count: node.children.length })}
                </button>
                {isCollapsed ? null : (
                  <ul className="wb-chapter__children" data-testid="clip-chapter-children">
                    {node.children.map((child) => (
                      <li
                        key={child.id}
                        className="wb-chapter__child"
                        data-selected={selectedId === child.id ? "true" : "false"}
                      >
                        <input
                          type="checkbox"
                          className="wb-candidate-checkbox"
                          data-testid="clip-candidate-checkbox"
                          data-candidate-id={child.id}
                          aria-label={t("clip.candidate.select", { title: child.title })}
                          checked={checkedIds.includes(child.id)}
                          onChange={() => onToggleChecked(child.id)}
                        />
                        <button
                          type="button"
                          className="wb-chapter__title wb-candidate"
                          data-testid="clip-candidate"
                          data-candidate-id={child.id}
                          data-selected={selectedId === child.id ? "true" : "false"}
                          onClick={() => onSelect(child)}
                        >
                          {child.title}
                        </button>
                        <span className="wb-chapter__meta wb-mono">
                          {formatTime(child.startMs)} → {formatTime(child.endMs)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
