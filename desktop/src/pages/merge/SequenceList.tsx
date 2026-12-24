/**
 * merge/SequenceList.tsx —— 合并序列（顺序、规格回显、增删倒序清空）。
 * ---------------------------------------------------------------------------
 * 列表就是唯一的拼接顺序来源：上移/下移走 moveItem，删除走 removeItem，
 * 倒序/清空走 reverseList/clearList —— 不在渲染层手写 splice。
 */
import { ArrowDown, ArrowUp, Eraser, GripVertical, Trash2 } from "lucide-react";
import { useMemo, type ReactNode } from "react";

import { pathBasename, pathDirname, truncatePathMiddle } from "../../../shared/path-utils";
import { useFlipReorder } from "../../components/ui/use-flip-reorder";
import { t } from "../../i18n";
import type { PreflightItem } from "./types";
import { specText } from "./types";

export interface SequenceListProps {
  paths: string[];
  /** 预检里同 path 的片段规格；没跑预检时为空表，行里就不显示规格。 */
  specs: Map<string, PreflightItem>;
  onMove: (index: number, delta: number) => void;
  onReorder?: (nextPaths: string[]) => void;
  onRemove: (index: number) => void;
}

export function SequenceList({ paths, specs, onMove, onReorder, onRemove }: SequenceListProps): ReactNode {
  const rowIds = useMemo(() => {
    const counts = new Map<string, number>();
    return paths.map((p) => {
      const seen = counts.get(p) ?? 0;
      counts.set(p, seen + 1);
      return seen === 0 ? p : `${p}#${seen}`;
    });
  }, [paths]);

  const { registerItem, onItemPointerDown, prepareFlip, drag } = useFlipReorder<string>({
    items: paths,
    getId: (_item, idx) => rowIds[idx] ?? String(idx),
    onReorder: (nextItems) => {
      onReorder?.(nextItems);
    },
    handleSelector: ".wb-merge-list__handle",
    ignoreSelector: ".wb-merge-list__actions, button, input, a",
    disabled: !onReorder || paths.length <= 1,
  });

  return (
    <ul className="wb-merge-list" data-testid="merge-list">
      {paths.map((path, index) => {
        const rowId = rowIds[index] ?? String(index);
        const spec = specs.get(path);
        const ok = spec ? spec.ok : true;
        return (
          <li
            key={rowId}
            ref={(el) => registerItem(rowId, el)}
            className="wb-merge-list__item"
            data-ok={ok ? "true" : "false"}
            data-flip-placeholder={drag?.id === rowId ? "true" : undefined}
            data-testid="merge-row"
            data-index={index}
            onPointerDown={(event) => onItemPointerDown(event, index, rowId)}
          >
            <span className="wb-merge-list__handle" aria-hidden="true">
              <GripVertical size={13} />
            </span>
            <span className="wb-mono wb-merge-list__index">{index + 1}</span>
            <span className="wb-merge-list__path" title={path}>
              <span className="wb-merge-list__name" data-testid="merge-row-name">
                {spec?.name || pathBasename(path) || path}
              </span>
              <span className="wb-merge-list__dir wb-mono">{truncatePathMiddle(pathDirname(path), 56)}</span>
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
                onClick={() => {
                  prepareFlip();
                  onMove(index, -1);
                }}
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
                onClick={() => {
                  prepareFlip();
                  onMove(index, 1);
                }}
              >
                <ArrowDown size={13} />
              </button>
              <button
                type="button"
                className="wb-icon-btn"
                aria-label={t("merge.remove")}
                title={t("merge.remove")}
                data-testid="merge-remove"
                onClick={() => {
                  prepareFlip();
                  onRemove(index);
                }}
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
