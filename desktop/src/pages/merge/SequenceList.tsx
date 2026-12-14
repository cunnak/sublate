/**
 * merge/SequenceList.tsx —— 合并序列（顺序、规格回显、增删倒序清空）。
 * ---------------------------------------------------------------------------
 * 列表就是唯一的拼接顺序来源：上移/下移走 moveItem，删除走 removeItem，
 * 倒序/清空走 reverseList/clearList —— 不在渲染层手写 splice。
 */
import { ArrowDown, ArrowUp, Eraser, Trash2 } from "lucide-react";
import type { ReactNode } from "react";

import { pathBasename, truncatePathMiddle } from "../../../shared/path-utils";
import { t } from "../../i18n";
import type { PreflightItem } from "./types";
import { specText } from "./types";

export interface SequenceListProps {
  paths: string[];
  /** 预检里同 path 的片段规格；没跑预检时为空表，行里就不显示规格。 */
  specs: Map<string, PreflightItem>;
  onMove: (index: number, delta: number) => void;
  onRemove: (index: number) => void;
}

export function SequenceList({ paths, specs, onMove, onRemove }: SequenceListProps): ReactNode {
  return (
    <ul className="wb-merge-list" data-testid="merge-list">
      {paths.map((path, index) => {
        const spec = specs.get(path);
        const ok = spec ? spec.ok : true;
        return (
          <li
            key={path + "#" + index}
            className="wb-merge-list__item"
            data-ok={ok ? "true" : "false"}
            data-testid="merge-row"
            data-index={index}
          >
            <span className="wb-mono wb-merge-list__index">{index + 1}</span>
            <span className="wb-merge-list__path" title={path}>
              <span className="wb-merge-list__name" data-testid="merge-row-name">
                {spec?.name || pathBasename(path) || path}
              </span>
              <span className="wb-merge-list__dir wb-mono">{truncatePathMiddle(path, 56)}</span>
            </span>
            <span className="wb-merge-list__meta">{specText(spec)}</span>
            {spec && !spec.ok && spec.reason ? (
              <span className="wb-merge-list__reason" title={spec.reason}>
                {spec.reason}
              </span>
            ) : null}
            <span className="wb-merge-list__actions">
              <button
                type="button"
                className="wb-icon-btn"
                aria-label={t("merge.up")}
                title={t("merge.up")}
                data-testid="merge-move-up"
                disabled={index === 0}
                onClick={() => onMove(index, -1)}
              >
                <ArrowUp size={13} />
              </button>
              <button
                type="button"
                className="wb-icon-btn"
                aria-label={t("merge.down")}
                title={t("merge.down")}
                data-testid="merge-move-down"
                disabled={index === paths.length - 1}
                onClick={() => onMove(index, 1)}
              >
                <ArrowDown size={13} />
              </button>
              <button
                type="button"
                className="wb-icon-btn"
                aria-label={t("merge.remove")}
                title={t("merge.remove")}
                data-testid="merge-remove"
                onClick={() => onRemove(index)}
              >
                <Trash2 size={13} />
              </button>
            </span>
          </li>
        );
      })}
      {paths.length === 0 ? (
        <li className="wb-page__empty-inline">{t("merge.sequence.empty")}</li>
      ) : null}
    </ul>
  );
}

export interface SequenceToolsProps {
  count: number;
  onReverse: () => void;
  onClear: () => void;
}

/** 序列头：段数 + 倒序 + 清空。段数不足两段时倒序禁用，零段时清空也禁用。 */
export function SequenceTools({ count, onReverse, onClear }: SequenceToolsProps): ReactNode {
  return (
    <div className="wb-merge-tools">
      <span className="wb-page__section-hint">{t("merge.sequence.hint", { count })}</span>
      <button
        type="button"
        className="wb-button wb-button--ghost"
        data-testid="merge-reverse"
        disabled={count < 2}
        onClick={onReverse}
      >
        <ArrowUp size={13} /> {t("merge.reverse")}
      </button>
      <button
        type="button"
        className="wb-button wb-button--ghost"
        data-testid="merge-clear"
        disabled={count === 0}
        onClick={onClear}
      >
        <Eraser size={13} /> {t("merge.clear")}
      </button>
    </div>
  );
}
