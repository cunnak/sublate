/**
 * OptimizeReviewPanel.tsx —— AI 优化全量复核（Sublate Parity B2 · #6 上半）。
 * ---------------------------------------------------------------------------
 * 优化不是「点一下就改」：后端 subtitle.optimize 起任务，结果里的 changes 是
 * 候选清单，必须人工逐条勾选后再 subtitle.optimize.apply。这个面板就是那道闸。
 *
 * 三个必须如实呈现的东西：
 *   ① failed / warnings —— 部分失败不能被「优化完成」盖过去；
 *   ② auto_applied / merged_into —— 已经自动落地的和并进别条的要单独说，
 *      否则用户以为勾选范围就是全部改动；
 *   ③ skip_stale —— 提交时允许跳过已被别人改过的段，默认开，避免覆盖新编辑。
 *
 * 勾选状态与分页走纯逻辑层（toggleReviewChecked / paginateReviewRows），
 * 面板自己不写第二套分页算法。
 */
import { useMemo, useState, type ReactNode } from "react";
import { Check, Sparkles } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import { asRecord, asRows, pickNumber, pickString } from "../business-shared";
import { paginateReviewRows, toggleReviewChecked } from "../subtitle-logic";

/** 复核行：字段名做多候选，后端换键名也不会整表空白。 */
export interface ReviewRow {
  id: string;
  before: string;
  after: string;
}

const PAGE_SIZE = 8;

export function readReviewRows(raw: unknown, keys: string[]): ReviewRow[] {
  return asRows(raw)
    .map((item) => {
      const row = asRecord(item);
      const id = pickString(row, ["segment_id", "id"]);
      const before = pickString(row, ["before", "old", "text_before", "original"]);
      const after = pickString(row, keys);
      return { id, before, after };
    })
    .filter((row) => Boolean(row.id));
}

export interface OptimizeReviewPanelProps {
  rows: ReviewRow[];
  jobId: string;
  failed: number;
  warnings: string[];
  autoApplied: number;
  mergedInto: number;
  busy: boolean;
  onApply: (acceptedIds: string[], skipStale: boolean) => void;
  onDismiss: () => void;
  /** 回滚上一次已应用的快照。后端只认 projectId，这里不传 jobId。 */
  onRollback: () => void;
  /**
   * 只重跑失败的批（后端 subtitle.optimize 的 retry_job_id）。
   * 全量重跑会把已成功的批再烧一遍 token，失败批通常只有几条。
   */
  onRetryFailed: (jobId: string) => void;
}

export function OptimizeReviewPanel({
  rows,
  jobId,
  failed,
  warnings,
  autoApplied,
  mergedInto,
  busy,
  onApply,
  onDismiss,
  onRollback,
  onRetryFailed,
}: OptimizeReviewPanelProps): ReactNode {
  const [checked, setChecked] = useState<string[]>(() => rows.map((row) => row.id));
  const [page, setPage] = useState<number>(1);
  const [skipStale, setSkipStale] = useState<boolean>(true);

  const view = useMemo(() => paginateReviewRows(rows, page, PAGE_SIZE), [rows, page]);
  const allChecked = checked.length === rows.length && rows.length > 0;

  const toggle = (id: string): void => {
    setChecked((current) => [...toggleReviewChecked(new Set(current), id)]);
  };

  const toggleAll = (): void => {
    setChecked(allChecked ? [] : rows.map((row) => row.id));
  };

  return (
    <div className="wb-review" data-testid="subtitle-optimize-review">
      <div className="wb-review__head">
        <span className="wb-review__title">{t("subtitle.optimize.review.title")}</span>
        <span className="wb-status-pill" data-tone="muted">
          {t("subtitle.optimize.review.count", { count: rows.length })}
        </span>
        {failed > 0 ? (
          <span className="wb-status-pill" data-tone="danger">
            {t("subtitle.optimize.review.failed", { count: failed })}
          </span>
        ) : null}
        {autoApplied > 0 ? (
          <span className="wb-status-pill" data-tone="warn">
            {t("subtitle.optimize.review.auto", { count: autoApplied })}
          </span>
        ) : null}
        {mergedInto > 0 ? (
          <span className="wb-status-pill" data-tone="muted">
            {t("subtitle.optimize.review.merged", { count: mergedInto })}
          </span>
        ) : null}
        {failed > 0 && jobId ? (
          <button
            type="button"
            className="wb-button wb-button--secondary"
            disabled={busy}
            onClick={() => onRetryFailed(jobId)}
            data-testid="subtitle-optimize-retry-failed"
          >
            {t("subtitle.optimize.retryFailed", { count: failed })}
          </button>
        ) : null}
        <span className="wb-page__spacer" />
        <label className="wb-check">
          <input
            type="checkbox"
            checked={allChecked}
            onChange={toggleAll}
            data-testid="subtitle-optimize-all"
          />
          <span>{t("subtitle.review.selectAll")}</span>
        </label>
      </div>

      {warnings.length ? (
        <ul className="wb-review__warnings" data-testid="subtitle-optimize-warnings">
          {warnings.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : null}

      <ul className="wb-review__rows">
        {view.rows.map((row) => (
          <li className="wb-review__row" key={row.id}>
            <label className="wb-check wb-check--strong">
              <input
                type="checkbox"
                checked={checked.includes(row.id)}
                onChange={() => toggle(row.id)}
                data-testid={"subtitle-optimize-row-" + row.id}
              />
              <span className="wb-review__id wb-mono">{row.id}</span>
            </label>
            <div className="wb-review__text">
              <span className="wb-review__before">{row.before}</span>
              <span className="wb-review__after">{row.after}</span>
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
          data-testid="subtitle-optimize-prev"
        >
          {t("subtitle.review.prev")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={view.page >= view.pageCount}
          onClick={() => setPage(view.page + 1)}
          data-testid="subtitle-optimize-next"
        >
          {t("subtitle.review.next")}
        </button>
        <span className="wb-page__spacer" />
        <label className="wb-check">
          <input
            type="checkbox"
            checked={skipStale}
            onChange={(event) => setSkipStale(event.target.checked)}
            data-testid="subtitle-optimize-skip-stale"
          />
          <span>{t("subtitle.optimize.skipStale")}</span>
        </label>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={busy}
          onClick={onRollback}
          data-testid="subtitle-optimize-rollback"
        >
          {t("subtitle.rollback")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={busy}
          onClick={onDismiss}
          data-testid="subtitle-optimize-dismiss"
        >
          {t("subtitle.review.dismiss")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--primary"
          disabled={busy || !checked.length || !jobId}
          onClick={() => onApply(checked, skipStale)}
          data-testid="subtitle-optimize-apply"
        >
          <Icon icon={Check} size={15} />
          <span>{t("subtitle.optimize.review.apply", { count: checked.length })}</span>
        </button>
      </div>
    </div>
  );
}

/** 任务结果里的 changes 只有一列新文本，键名候选集中在这里，别散到调用点。 */
export const OPTIMIZE_AFTER_KEYS = ["after", "optimized", "text", "new"];

/** failed 的两种形状都认：数字或数组（数组按长度算）。 */
export function readCount(raw: Record<string, unknown>, keys: string[]): number {
  const direct = pickNumber(raw, keys);
  if (typeof direct === "number") return direct;
  for (const key of keys) {
    const value = raw[key];
    if (Array.isArray(value)) return value.length;
  }
  return 0;
}

export function readWarnings(raw: Record<string, unknown>): string[] {
  const list = raw.warnings;
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => (typeof item === "string" ? item : pickString(asRecord(item), ["message", "text"])))
    .filter((item) => Boolean(item));
}

export const OptimizeIcon = Sparkles;
