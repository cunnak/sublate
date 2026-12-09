/**
 * TranslateReviewPanel.tsx —— 翻译全量复核（Sublate Parity B2 · #6 下半）。
 * ---------------------------------------------------------------------------
 * 翻译结果先落到 subtitle.translation（可读、可反复取），人工复核后再
 * subtitle.translation.apply 落库。面板本身没有 dismiss 通道：
 * 后端没有这个 RPC，关掉面板只是前端折叠，不能假装「丢弃」已经写进
 * translation 缓存的结果。
 *
 * overrides 只提交被改过的行 —— 没改的行交给后端按 accepted_ids 处理，
 * 这样「接受了但没编辑」和「编辑了」在语义上仍然可区分。
 */
import { useMemo, useState, type ReactNode } from "react";
import { Check } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import { asRecord, pickString } from "../business-shared";
import { paginateReviewRows, toggleReviewChecked } from "../subtitle-logic";

export interface TranslateRow {
  id: string;
  source: string;
  target: string;
}

const PAGE_SIZE = 8;

/**
 * subtitle.translation 的载荷可能带 layout / target，行数组在 segments 或 rows。
 *
 * 译文字段是 **translated_text**（后端 _translate_job 逐段写这个键，
 * subtitle_translation_apply 也按它算 translated 计数）。早先这里读的是
 * target / translated / text_target —— 三个都不是真字段 —— 于是复核面板
 * 每一行的译文列都是空的，用户以为翻译没跑。
 */
export function readTranslateRows(raw: unknown): TranslateRow[] {
  const root = asRecord(raw);
  const list = Array.isArray(root.segments)
    ? root.segments
    : Array.isArray(root.rows)
      ? root.rows
      : Array.isArray(raw)
        ? raw
        : [];
  return list
    .map((item) => {
      const row = asRecord(item);
      return {
        id: pickString(row, ["segment_id", "id"]),
        source: pickString(row, ["source", "text", "original"]),
        target: pickString(row, ["translated_text", "target", "translated", "text_target"]),
      };
    })
    .filter((row) => Boolean(row.id));
}

export interface TranslateReviewPanelProps {
  rows: TranslateRow[];
  target: string;
  layout: string;
  busy: boolean;
  onApply: (acceptedIds: string[], overrides: Record<string, string>, layout: string) => void;
  onCollapse: () => void;
}

export function TranslateReviewPanel({
  rows,
  target,
  layout,
  busy,
  onApply,
  onCollapse,
}: TranslateReviewPanelProps): ReactNode {
  const [checked, setChecked] = useState<string[]>(() => rows.map((row) => row.id));
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [page, setPage] = useState<number>(1);

  const view = useMemo(() => paginateReviewRows(rows, page, PAGE_SIZE), [rows, page]);
  const allChecked = checked.length === rows.length && rows.length > 0;

  const toggle = (id: string): void => {
    setChecked((current) => [...toggleReviewChecked(new Set(current), id)]);
  };

  const apply = (): void => {
    // overrides 只带「确实被编辑过」的段：值等于原文的改动等于没改，不塞进去。
    const overrides: Record<string, string> = {};
    for (const row of rows) {
      const edited = edits[row.id];
      if (typeof edited === "string" && edited !== row.target) overrides[row.id] = edited;
    }
    onApply(checked, overrides, layout);
  };

  return (
    <div className="wb-review" data-testid="subtitle-translate-review">
      <div className="wb-review__head">
        <span className="wb-review__title">{t("subtitle.translate.review.title")}</span>
        <span className="wb-status-pill" data-tone="muted">
          {t("subtitle.translate.review.count", { count: rows.length })}
        </span>
        {target ? (
          <span className="wb-status-pill" data-tone="muted">
            {t("subtitle.translate.review.target", { target })}
          </span>
        ) : null}
        <span className="wb-page__spacer" />
        <label className="wb-check">
          <input
            type="checkbox"
            checked={allChecked}
            onChange={() => setChecked(allChecked ? [] : rows.map((row) => row.id))}
            data-testid="subtitle-translate-all"
          />
          <span>{t("subtitle.review.selectAll")}</span>
        </label>
      </div>

      <ul className="wb-review__rows">
        {view.rows.map((row) => (
          <li className="wb-review__row" key={row.id}>
            <label className="wb-check wb-check--strong">
              <input
                type="checkbox"
                checked={checked.includes(row.id)}
                onChange={() => toggle(row.id)}
                data-testid={"subtitle-translate-row-" + row.id}
              />
              <span className="wb-review__id wb-mono">{row.id}</span>
            </label>
            <div className="wb-review__text">
              <span className="wb-review__before">{row.source}</span>
              <input
                className="wb-input wb-input--block"
                value={edits[row.id] ?? row.target}
                onChange={(event) =>
                  setEdits((current) => ({ ...current, [row.id]: event.target.value }))
                }
                data-testid={"subtitle-translate-edit-" + row.id}
              />
            </div>
          </li>
        ))}
      </ul>

      <div className="wb-review__foot">
        <span className="wb-page__meta">
          {t("subtitle.review.page", { page: view.page, total: view.pageCount })}
        </span>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={view.page <= 1}
          onClick={() => setPage(view.page - 1)}
          data-testid="subtitle-translate-prev"
        >
          {t("subtitle.review.prev")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={view.page >= view.pageCount}
          onClick={() => setPage(view.page + 1)}
          data-testid="subtitle-translate-next"
        >
          {t("subtitle.review.next")}
        </button>
        <span className="wb-page__spacer" />
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={busy}
          onClick={onCollapse}
          data-testid="subtitle-translate-collapse"
        >
          {t("subtitle.translate.review.collapse")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--primary"
          disabled={busy || !checked.length}
          onClick={apply}
          data-testid="subtitle-translate-apply"
        >
          <Icon icon={Check} size={15} />
          <span>{t("subtitle.translate.review.apply", { count: checked.length })}</span>
        </button>
      </div>
    </div>
  );
}
