/**
 * pages/clip/ChapterTreeList.tsx —— 左侧三级章节大纲树（长录播 v2 · Batch B.2）。
 * ---------------------------------------------------------------------------
 * 决策 #3 / #5 / #6 / #9：大章（10–60+ 分钟）→ 小节（2–10 分钟）→ 高光（15–90 秒）
 * 递归渲染；短片扁平数据没有大章层时不造套娃。每行最多两枚徽章（层级 + 一个高信息量
 * 状态），评分只在外显真实分数时出现，理由摘要单行省略、悬浮看全。
 *
 * 本组件不发 RPC：选中 / 勾选 / 单章动作 / 合并都交给上层。
 */
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Icon } from "../../components/ui/Icon";
import { t, type I18nKey } from "../../i18n";
import { formatTime } from "../business-shared";
import {
  candidateOriginKey,
  candidateStatusKey,
  candidateStatusTone,
  canMergeSections,
  formatDurationSeconds,
  isCandidateLocked,
  mergeBlockKey,
  mergeableSectionIds,
  sortChapterChildrenByStart,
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
  /** 全量候选：合并校验与子节点判断都要读它（树节点本身只有当前子树）。 */
  candidates: readonly ClipCandidate[];
  selectedId: string;
  checkedIds: readonly string[];
  onSelect: (candidate: ClipCandidate) => void;
  onToggleChecked: (candidateId: string) => void;
  onCompact: (candidateId: string, level: CompactLevel) => void;
  onRestore: (candidateId: string) => void;
  onHighlights: (candidateId: string) => void;
  onRefine: (candidateId: string) => void;
  /** 合并为大章：sectionIds 已是过滤后的可合并小节清单；title 留空由后端自动命名。 */
  onMerge: (sectionIds: string[], title: string) => void;
  /** 上层已渲染空态引导卡时收掉这行灰字：同一句话不该在同一个空态里说两遍。 */
  hideEmptyHint?: boolean;
  /** 可选受控折叠清单：传入时由上层控制「全部折叠 / 全部展开」，不传则组件内部维护。 */
  collapsed?: readonly string[];
  onCollapsedChange?: (ids: string[]) => void;
}

interface ChapterNodeProps {
  node: ClipChapterNode;
  depth: number;
  /** 整棵树里只要有一条带子节点，就给叶子行留 22px 对位槽；纯扁平短片直接不留。 */
  showLeafSlot: boolean;
  collapsed: readonly string[];
  selectedId: string;
  checkedIds: readonly string[];
  onToggleCollapsed: (candidateId: string) => void;
  onSelect: (candidate: ClipCandidate) => void;
  onToggleChecked: (candidateId: string) => void;
  onCompact: (candidateId: string, level: CompactLevel) => void;
  onRestore: (candidateId: string) => void;
  onHighlights: (candidateId: string) => void;
  onRefine: (candidateId: string) => void;
}

/** 树里是否存在带子节点的条目（决定叶子行要不要留左侧对位槽）。 */
function treeHasChildren(nodes: readonly ClipChapterNode[]): boolean {
  return nodes.some((node) => node.children.length > 0 || treeHasChildren(node.children));
}

/** 收集整棵树中所有拥有子节点的父级候选 ID，供「全部折叠 / 全部展开」使用。 */
export function collectCollapsibleIds(nodes: readonly ClipChapterNode[]): string[] {
  const ids: string[] = [];
  const walk = (list: readonly ClipChapterNode[]): void => {
    for (const node of list) {
      if (node.children.length > 0) {
        ids.push(node.candidate.id);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return ids;
}

function ChapterNode({
  node,
  depth,
  showLeafSlot,
  collapsed,
  selectedId,
  checkedIds,
  onToggleCollapsed,
  onSelect,
  onToggleChecked,
  onCompact,
  onRestore,
  onHighlights,
  onRefine,
}: ChapterNodeProps): ReactNode {
  const candidate = node.candidate;
  const isSegment = candidate.kind === "segment";
  const checked = checkedIds.includes(candidate.id);
  const isCollapsed = collapsed.includes(candidate.id);
  const origin = candidateOriginKey(candidate);
  // 只有真省下时长才叫「已省」：未去水的多段（专题聚合片、手工切开）originalMs == effectiveMs，
  // 摆「已省 0%」是假信息，还会让「还原整章」露出来点了个必报错的 RPC。
  const showSaved = candidate.compacted && candidate.originalMs > candidate.effectiveMs;
  const summary = candidate.notes.thesis || candidate.reason;
  const scored = candidate.score !== null && candidate.score > 0;
  const isSelected = selectedId === candidate.id;
  const [compactOpen, setCompactOpen] = useState(false);
  // 层级不再用药丸标：大章靠字重、小节靠缩进与左线，读起来是一棵树而不是一列标签。
  // 徽章只留给「高信息量」的状态：非草稿 > 多段 > 非 AI 来源。
  const badges: ReactNode[] = [];
  if (candidate.status !== "draft") {
    badges.push(
      <span key="status" className="wb-clip-badge" data-tone={candidateStatusTone(candidate.status)}>
        {t(candidateStatusKey(candidate.status))}
      </span>,
    );
  } else if (candidate.ranges.length > 1) {
    badges.push(
      <span key="ranges" className="wb-clip-badge" data-tone="accent" data-testid="clip-chapter-ranges">
        {t("clip.chapter.multiRange", { count: candidate.ranges.length })}
      </span>,
    );
  } else if (origin !== "ai") {
    badges.push(
      <span key="origin" className="wb-clip-badge" data-tone="muted">
        {t(ORIGIN_KEYS[origin])}
      </span>,
    );
  }
  if (candidate.refineStatus === "vision" || candidate.refineStatus === "skipped_static") {
    badges.push(
      <span
        key="refine"
        className="wb-clip-badge"
        data-tone={candidate.refineStatus === "vision" ? "accent" : "muted"}
        data-testid="clip-chapter-refine-badge"
      >
        {t(
          candidate.refineStatus === "skipped_static"
            ? "clip.refine.statusStaticShort"
            : "clip.refine.statusVisionShort",
        )}
      </span>,
    );
  }
  return (
    <li
      className="wb-chapter"
      data-kind={candidate.kind}
      data-tier={node.tier}
      data-depth={depth}
      data-selected={selectedId === candidate.id ? "true" : "false"}
      data-checked={checked ? "true" : "false"}
    >
      <div className="wb-chapter__head">
        {node.children.length > 0 ? (
          <button
            type="button"
            className="wb-chapter__toggle"
            data-testid="clip-chapter-toggle"
            data-candidate-id={candidate.id}
            aria-expanded={!isCollapsed}
            aria-label={t("clip.chapter.toggle")}
            title={t(node.children.length === 1 ? "clip.chapter.childCount.one" : "clip.chapter.childCount", { count: node.children.length })}
            onClick={() => onToggleCollapsed(candidate.id)}
          >
            <Icon icon={isCollapsed ? ChevronRight : ChevronDown} size={14} />
          </button>
        ) : showLeafSlot ? (
          <span className="wb-chapter__toggle wb-chapter__toggle--leaf" aria-hidden="true" />
        ) : null}
        <input
          type="checkbox"
          className="wb-candidate-checkbox"
          data-testid="clip-candidate-checkbox"
          data-candidate-id={candidate.id}
          aria-label={t("clip.candidate.select", { title: candidate.title })}
          checked={checked}
          onChange={() => onToggleChecked(candidate.id)}
        />
        <button
          type="button"
          className="wb-chapter__title wb-candidate"
          data-testid="clip-candidate"
          data-candidate-id={candidate.id}
          data-selected={selectedId === candidate.id ? "true" : "false"}
          title={candidate.title}
          onClick={() => onSelect(candidate)}
        >
          {candidate.title}
        </button>
      </div>
      <div className="wb-chapter__meta tnum" data-testid="clip-chapter-duration">
        {badges.length > 0 ? <span className="wb-clip-badges wb-clip-badges--inline">{badges.slice(0, 2)}</span> : null}
        {showSaved
          ? t("clip.chapter.saved", {
              effective: formatTime(candidate.effectiveMs),
              original: formatTime(candidate.originalMs),
              percent: Math.round(candidate.savedRatio * 100),
            })
          : t("clip.row.duration", { seconds: formatDurationSeconds(candidate.effectiveMs) })}
        <span data-testid="clip-chapter-score">
          {" · " + (scored ? t("clip.chapter.score", { score: candidate.score ?? 0 }) : t("clip.chapter.unscored"))}
        </span>
        {node.children.length > 0 ? (
          <span data-testid="clip-chapter-childcount">
            {" · " + t(node.children.length === 1 ? "clip.chapter.childCount.one" : "clip.chapter.childCount", { count: node.children.length })}
          </span>
        ) : null}
      </div>
      {summary ? (
        <p className="wb-chapter__summary" data-testid="clip-chapter-summary" title={summary}>
          {summary}
        </p>
      ) : null}
      {/* 动作区只在选中行出现：未选中的行是一份大纲，不是一排按钮。 */}
      {isSegment && isSelected ? (
        <div className="wb-chapter__actions" data-testid="clip-chapter-actions">
          <PopoverPrimitive.Root open={compactOpen} onOpenChange={setCompactOpen}>
            <PopoverPrimitive.Trigger asChild>
              <button
                type="button"
                className="wb-button wb-button--ghost wb-chapter__action"
                data-testid="clip-chapter-compact"
                data-candidate-id={candidate.id}
                disabled={isCandidateLocked(candidate)}
              >
                {t("clip.chapter.compact.menu")}
                <Icon icon={ChevronDown} size={13} />
              </button>
            </PopoverPrimitive.Trigger>
            <PopoverPrimitive.Portal>
              <PopoverPrimitive.Content
                className="wb-popover__content wb-clip-popover"
                align="start"
                sideOffset={6}
                data-testid="clip-chapter-compact-popover"
              >
                {COMPACT_LEVELS.map((level) => (
                  <button
                    key={level}
                    type="button"
                    className="wb-popover__item"
                    data-testid={"clip-chapter-compact-" + level}
                    data-candidate-id={candidate.id}
                    disabled={isCandidateLocked(candidate)}
                    onClick={() => {
                      setCompactOpen(false);
                      onCompact(candidate.id, level);
                    }}
                  >
                    <span className="wb-popover__item-label">{t(COMPACT_BUTTON_KEYS[level])}</span>
                  </button>
                ))}
              </PopoverPrimitive.Content>
            </PopoverPrimitive.Portal>
          </PopoverPrimitive.Root>
          {candidate.compacted ? (
            <button
              type="button"
              className="wb-button wb-button--ghost wb-chapter__action"
              data-testid="clip-chapter-restore"
              data-candidate-id={candidate.id}
              disabled={isCandidateLocked(candidate)}
              onClick={() => onRestore(candidate.id)}
            >
              {t("clip.chapter.restore")}
            </button>
          ) : null}
          <button
            type="button"
            className="wb-button wb-button--ghost wb-chapter__action"
            data-testid="clip-chapter-highlights"
            data-candidate-id={candidate.id}
            onClick={() => onHighlights(candidate.id)}
          >
            {t("clip.chapter.highlights")}
          </button>
          <button
            type="button"
            className="wb-button wb-button--ghost wb-chapter__action"
            data-testid="clip-chapter-refine"
            data-candidate-id={candidate.id}
            onClick={() => onRefine(candidate.id)}
          >
            {t("clip.chapter.refine")}
          </button>
        </div>
      ) : null}
      {!isSegment && isSelected ? (
        <div className="wb-chapter__actions" data-testid="clip-chapter-actions">
          <button
            type="button"
            className="wb-button wb-button--ghost wb-chapter__action"
            data-testid="clip-chapter-refine"
            data-candidate-id={candidate.id}
            onClick={() => onRefine(candidate.id)}
          >
            {t("clip.chapter.refine")}
          </button>
        </div>
      ) : null}
      {node.children.length > 0 && !isCollapsed ? (
        <ul className="wb-chapter__children" data-testid="clip-chapter-children">
          {node.children.map((child, index) => (
            <ChapterNode
              key={child.candidate.id + "#" + index}
              node={child}
              depth={depth + 1}
              showLeafSlot={showLeafSlot}
              collapsed={collapsed}
              selectedId={selectedId}
              checkedIds={checkedIds}
              onToggleCollapsed={onToggleCollapsed}
              onSelect={onSelect}
              onToggleChecked={onToggleChecked}
              onCompact={onCompact}
              onRestore={onRestore}
              onHighlights={onHighlights}
              onRefine={onRefine}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function ChapterTreeList({
  nodes,
  candidates,
  selectedId,
  checkedIds,
  onSelect,
  onToggleChecked,
  onCompact,
  onRestore,
  onHighlights,
  onRefine,
  onMerge,
  hideEmptyHint = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
}: ChapterTreeListProps): ReactNode {
  const [innerCollapsed, setInnerCollapsed] = useState<string[]>([]);
  const [mergeOpen, setMergeOpen] = useState<boolean>(false);
  const [mergeTitle, setMergeTitle] = useState<string>("");

  const collapsed = controlledCollapsed ?? innerCollapsed;

  const toggleCollapsed = (id: string): void => {
    const next = collapsed.includes(id) ? collapsed.filter((item) => item !== id) : [...collapsed, id];
    if (onCollapsedChange) {
      onCollapsedChange(next);
    } else {
      setInnerCollapsed(next);
    }
  };

  if (nodes.length === 0) {
    if (hideEmptyHint) return null;
    return (
      <div className="wb-page__empty-inline" data-testid="clip-no-candidates">
        {t("clip.chapter.empty")}
      </div>
    );
  }

  const blockKey = mergeBlockKey(checkedIds, candidates);
  const mergeIds = mergeableSectionIds(checkedIds, candidates);
  const showMerge = checkedIds.length >= 2;
  const canMerge = canMergeSections(checkedIds, candidates);
  const showLeafSlot = treeHasChildren(nodes);

  const submitMerge = (): void => {
    if (!canMerge) return;
    setMergeOpen(false);
    onMerge(mergeIds, mergeTitle.trim());
    setMergeTitle("");
  };

  return (
    <div className="wb-chapter-tree">
      {showMerge ? (
        <div className="wb-chapter-merge" data-testid="clip-chapter-merge-bar">
          <PopoverPrimitive.Root open={mergeOpen} onOpenChange={setMergeOpen}>
            <PopoverPrimitive.Trigger asChild>
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="clip-chapter-merge"
                disabled={!canMerge}
                title={blockKey ? t(blockKey) : undefined}
              >
                {t("clip.chapter.merge")}
              </button>
            </PopoverPrimitive.Trigger>
            <PopoverPrimitive.Portal>
              <PopoverPrimitive.Content
                className="wb-popover__content wb-clip-popover"
                align="start"
                sideOffset={6}
                data-testid="clip-chapter-merge-popover"
              >
                <p className="wb-clip-popover__hint">
                  {t("clip.chapter.merge.desc", { count: mergeIds.length })}
                </p>
                <label className="wb-clip-popover__row">
                  <span className="wb-clip-popover__label">{t("clip.chapter.merge.field")}</span>
                  <input
                    className="wb-input"
                    data-testid="clip-chapter-merge-title"
                    value={mergeTitle}
                    placeholder={t("clip.chapter.merge.placeholder")}
                    onChange={(event) => setMergeTitle(event.target.value)}
                  />
                </label>
                <div className="wb-clip-popover__actions">
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    data-testid="clip-chapter-merge-cancel"
                    onClick={() => setMergeOpen(false)}
                  >
                    {t("clip.chapter.merge.cancel")}
                  </button>
                  <button
                    type="button"
                    className="wb-button wb-button--primary"
                    data-testid="clip-chapter-merge-confirm"
                    onClick={submitMerge}
                  >
                    {t("clip.chapter.merge.confirm")}
                  </button>
                </div>
              </PopoverPrimitive.Content>
            </PopoverPrimitive.Portal>
          </PopoverPrimitive.Root>
          {blockKey ? (
            <span className="wb-chapter-merge__hint" data-testid="clip-chapter-merge-hint">
              {t(blockKey)}
            </span>
          ) : null}
        </div>
      ) : null}
      <ul className="wb-chapter-list" data-testid="clip-candidates">
        {sortChapterChildrenByStart(nodes).map((node, index) => (
          <ChapterNode
            key={node.candidate.id + "#" + index}
            node={node}
            depth={0}
            showLeafSlot={showLeafSlot}
            collapsed={collapsed}
            selectedId={selectedId}
            checkedIds={checkedIds}
            onToggleCollapsed={toggleCollapsed}
            onSelect={onSelect}
            onToggleChecked={onToggleChecked}
            onCompact={onCompact}
            onRestore={onRestore}
            onHighlights={onHighlights}
            onRefine={onRefine}
          />
        ))}
      </ul>
    </div>
  );
}
