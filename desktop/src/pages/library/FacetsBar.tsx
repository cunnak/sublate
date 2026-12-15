/**
 * library/FacetsBar.tsx —— 阶段计数胶囊 + 来源分组树 + 分页条。
 * ---------------------------------------------------------------------------
 * 三个控件的读数全部来自后端：facets 是 `library.list` 回的真计数，
 * 分组树走 `groupTree`，分页走 `pageInfo`。页面只负责把选中值写回 state。
 * 「全部」走空串（Select/后端都认空串），不发明 "all" 这种假值。
 */
import type { ReactNode } from "react";

import { Select } from "../../components/ui/Select";
import { t } from "../../i18n";
import { localizeStageLabel } from "../../i18n/semantics";
import {
  collectionNodes,
  groupTree,
  pageInfo,
  SOURCE_GROUPS,
  stageLabel,
  type SourceGroup,
} from "../library-logic";
import { tKey } from "../business-shared";
import type { LibraryRow } from "./types";

export interface FacetChip {
  key: string;
  label: string;
  count: number;
}

export interface FacetsBarProps {
  facets: FacetChip[];
  stage: string;
  onStage: (stage: string) => void;
}

/**
 * 阶段计数条：点一下就把 stage 筛选切过去，并把 offset 归零（由页面负责）。
 *
 * Batch C · C4：只渲染 `count > 0` 的阶段胶囊 —— 空阶段占位等于让用户去点一个
 * 注定空白的筛选。「全部」与分组树里的「仅看缺失文件」永远保留，退出筛选不依赖
 * 那些会消失的胶囊。
 */
export function FacetsBar({ facets, stage, onStage }: FacetsBarProps): ReactNode {
  const total = facets.reduce((sum, chip) => sum + chip.count, 0);
  const visible = facets.filter((chip) => chip.count > 0);
  return (
    <div className="wb-facet-bar" data-testid="library-facets">
      <button
        type="button"
        className="wb-facet"
        data-active={stage === "" ? "true" : "false"}
        data-testid="library-facet-all"
        onClick={() => onStage("")}
      >
        {t("library.facet.all")}
        <span className="wb-facet__count tnum">{total}</span>
      </button>
      {visible.map((chip) => (
        <button
          key={chip.key}
          type="button"
          className="wb-facet"
          data-active={stage === chip.key ? "true" : "false"}
          data-testid={"library-facet-" + chip.key}
          title={tKey(stageLabel(chip.key))}
          onClick={() => onStage(chip.key)}
        >
          {localizeStageLabel(chip.key, chip.label)}
          <span className="wb-facet__count tnum">{chip.count}</span>
        </button>
      ))}
    </div>
  );
}

export interface GroupTreeProps {
  rows: LibraryRow[];
  group: string;
  onGroup: (group: "" | SourceGroup) => void;
  collection: string;
  onCollection: (collection: string) => void;
  missingOnly: boolean;
  onMissingOnly: (next: boolean) => void;
}

/**
 * 未归集区来源树：合集节点 + 本地文件 / 未归集收藏 / 其它来源，外加「仅看缺失文件」。
 * 合集与来源分组互斥（后端两个都给会报错）：点合集就清分组，点分组就清合集，
 * 互斥规则本身在 `normalizeSourceFilter` 里，这里只负责把两个值都交给页面。
 * 没有合集时整段不渲染 —— 空树不留空白带。
 */
export function GroupTree({
  rows,
  group,
  onGroup,
  collection,
  onCollection,
  missingOnly,
  onMissingOnly,
}: GroupTreeProps): ReactNode {
  const tree = groupTree(rows);
  const collections = collectionNodes(rows);
  /**
   * 计数为 0 的来源分组不渲染 —— 一个注定空白的筛选点进去只会得到空列表。
   * 已选中的那一个永远保留，否则用户没有出口把筛选取消掉。
   */
  const sourceOptions = SOURCE_GROUPS.filter(
    (option) => (tree.counts[option.value] ?? 0) > 0 || group === option.value,
  );
  return (
    <div className="wb-group-tree" data-testid="library-group-tree">
      {collections.length > 0 ? (
        <div className="wb-group-tree__section" data-testid="library-collection-tree">
          <span className="wb-group-tree__title">{t("library.collection.label")}</span>
          {collections.map((node) => (
            <button
              key={node.name}
              type="button"
              className="wb-group-tree__node"
              data-active={collection === node.name ? "true" : "false"}
              data-testid={"library-collection-" + node.name}
              onClick={() => onCollection(collection === node.name ? "" : node.name)}
            >
              <span>{node.name}</span>
              <span className="wb-facet__count tnum">{node.count}</span>
            </button>
          ))}
        </div>
      ) : null}
      {sourceOptions.length > 0 ? (
        <div className="wb-group-tree__section">
          <span className="wb-group-tree__title">{t("library.group.label")}</span>
          {sourceOptions.map((option) => (
            <button
              key={option.value}
              type="button"
              className="wb-group-tree__node"
              data-active={group === option.value ? "true" : "false"}
              data-testid={"library-group-" + option.value}
              onClick={() => onGroup(group === option.value ? "" : option.value)}
            >
              <span>{tKey(option.label)}</span>
              <span className="wb-facet__count tnum">{tree.counts[option.value] ?? 0}</span>
            </button>
          ))}
        </div>
      ) : null}
      {/* 裸复选框：外面那圈描边让它看起来像一个可点的按钮，但它不是。 */}
      <label className="wb-check">
        <input
          type="checkbox"
          checked={missingOnly}
          data-testid="library-missing-only"
          onChange={(event) => onMissingOnly(event.target.checked)}
        />
        <span>{t("library.missing.only")}</span>
      </label>
    </div>
  );
}

export interface PagerProps {
  total: number;
  limit: number;
  offset: number;
  onOffset: (offset: number) => void;
  onLimit: (limit: number) => void;
  limits: readonly number[];
}

/** 分页条：上一页 / 第几页 / 下一页 + 每页条数。offset 由 pageInfo 反算，不自己猜。 */
export function Pager({ total, limit, offset, onOffset, onLimit, limits }: PagerProps): ReactNode {
  /** 只有一页时整条不渲染：上一页/下一页都灰着、页码恒为「第 1 / 1 页」，是纯占位。 */
  if (total <= limit) return null;
  const info = pageInfo({ total, limit, offset });
  return (
    <div className="wb-pager" data-testid="library-pager">
      <button
        type="button"
        className="wb-button wb-button--secondary"
        data-testid="library-page-prev"
        disabled={!info.hasPrev}
        onClick={() => onOffset(Math.max(0, info.offset - info.limit))}
      >
        {t("library.paging.prev")}
      </button>
      <span className="wb-page__meta tnum" data-testid="library-page-info">
        {t("library.paging.info", { page: info.page, pages: info.pages, total: info.total })}
      </span>
      <button
        type="button"
        className="wb-button wb-button--secondary"
        data-testid="library-page-next"
        disabled={!info.hasNext}
        onClick={() => onOffset(info.offset + info.limit)}
      >
        {t("library.paging.next")}
      </button>
      <label className="wb-field wb-field--inline">
        <span className="wb-field__label">{t("library.paging.limit")}</span>
        <Select
          className="wb-input"
          triggerTestId="library-page-limit"
          ariaLabel={t("library.paging.limit")}
          value={String(limit)}
          onValueChange={(next) => onLimit(Number(next))}
          options={limits.map((value) => ({ value: String(value), label: String(value) }))}
        />
      </label>
    </div>
  );
}
