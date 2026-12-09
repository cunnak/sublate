/**
 * SplitReviewPanel.tsx —— 智能断句复核（Sublate Parity B2 · #8）。
 * ---------------------------------------------------------------------------
 * 后端 subtitle.split 有两种结果：
 *   ① 正常：给出 segments（切点候选）+ before/after 计数 + samples；
 *   ② skipped=true 且 reason="no_word_timestamps"：没词级时间戳，切不准。
 * 第二种不是错误，是「有另一条路」——面板必须给出「改用字数估算重跑」这个
 * 明确动作（allow_no_words: "estimate"），并把 estimated_timestamps 标出来，
 * 让用户知道这条路的切点来自估算而不是真实词边界。
 *
 * 撤销走 subtitle.rollback，它的参数名是 id（不是 project_id）——
 * 这个不对称在契约里就是这么定的，调用点照抄，别「顺手统一」。
 */
import { useMemo, useState, type ReactNode } from "react";
import { Check, Scissors } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import { asRecord, asRows, pickString } from "../business-shared";
import { paginateReviewRows, toggleReviewChecked } from "../subtitle-logic";

export interface SplitRow {
  id: string;
  text: string;
  /** 估算切点标记：true 时这一段的边界来自字数估算，不是词级时间戳。 */
  estimated: boolean;
}

const PAGE_SIZE = 8;

export interface SplitOutcome {
  skipped: boolean;
  reason: string;
  rows: SplitRow[];
  beforeCount: number;
  afterCount: number;
  longBefore: number;
  longAfter: number;
  estimated: boolean;
  samples: string[];
  failed: number;
  warnings: string[];
  jobId: string;
}

/** 任务结果 → 面板状态。键名候选集中在这里，不散到 JSX 里。 */
export function readSplitOutcome(raw: unknown): SplitOutcome {
  const root = asRecord(raw);
  const rows = asRows(root.segments)
    .map((item) => {
      const row = asRecord(item);
      return {
        id: pickString(row, ["segment_id", "id"]),
        text: pickString(row, ["text", "after"]),
        estimated: row.estimated === true,
      };
    })
    .filter((row) => Boolean(row.id));
  /**
   * samples 的真形状是 Array<{before: string, after: string[]}>（subtitle_split.py
   * 逐条构造，after 最多 20 段）。早先这里读 ["text","sample"] —— 两个都不存在 ——
   * 于是每条样例都被 filter 掉，面板永远显示「没有样例」。
   */
  const samples = asRows(root.samples)
    .map((item) => {
      if (typeof item === "string") return item;
      const row = asRecord(item);
      const before = pickString(row, ["before"]);
      const after = asRows(row.after)
        .map((part) => (typeof part === "string" ? part : pickString(asRecord(part), ["text"])))
        .filter((part) => Boolean(part));
      if (!before && !after.length) return "";
      return after.length ? `${before} → ${after.join(" / ")}` : before;
    })
    .filter((item) => Boolean(item));
  const warnings = asRows(root.warnings)
    .map((item) => (typeof item === "string" ? item : pickString(asRecord(item), ["message"])))
    .filter((item) => Boolean(item));
  return {
    skipped: root.skipped === true,
    reason: pickString(root, ["reason"]),
    rows,
    beforeCount: Number(root.before_count ?? 0) || 0,
    afterCount: Number(root.after_count ?? 0) || 0,
    longBefore: Number(root.long_before ?? 0) || 0,
    longAfter: Number(root.long_after ?? 0) || 0,
    estimated: root.estimated_timestamps === true,
    samples,
    failed: Array.isArray(root.failed) ? root.failed.length : Number(root.failed ?? 0) || 0,
    warnings,
    jobId: pickString(root, ["job_id"]) || pickString(asRecord(root.job), ["id"]),
  };
}

export interface SplitReviewPanelProps {
  outcome: SplitOutcome;
  busy: boolean;
  onApply: (acceptedIds: string[]) => void;
  onRetryEstimated: () => void;
  onDismiss: () => void;
  onUndo: () => void;
}

export function SplitReviewPanel({
  outcome,
  busy,
  onApply,
  onRetryEstimated,
  onDismiss,
  onUndo,
}: SplitReviewPanelProps): ReactNode {
  const [checked, setChecked] = useState<string[]>(() => outcome.rows.map((row) => row.id));
  const [page, setPage] = useState<number>(1);

  const view = useMemo(
    () => paginateReviewRows(outcome.rows, page, PAGE_SIZE),
    [outcome.rows, page],
  );
  const allChecked = checked.length === outcome.rows.length && outcome.rows.length > 0;

  const noWords = outcome.skipped && outcome.reason === "no_word_timestamps";

  return (
    <div className="wb-review" data-testid="subtitle-split-review">
      <div className="wb-review__head">
        <span className="wb-review__title">{t("subtitle.split.review.title")}</span>
        <span className="wb-status-pill" data-tone="muted">
          {t("subtitle.split.review.count", {
            before: outcome.beforeCount,
            after: outcome.afterCount,
          })}
        </span>
        {outcome.estimated ? (
          <span className="wb-status-pill" data-tone="warn">
            {t("subtitle.split.review.estimated")}
          </span>
        ) : null}
        <span className="wb-page__spacer" />
        {!noWords ? (
          <label className="wb-check">
            <input
              type="checkbox"
              checked={allChecked}
              onChange={() => setChecked(allChecked ? [] : outcome.rows.map((row) => row.id))}
              data-testid="subtitle-split-all"
            />
            <span>{t("subtitle.review.selectAll")}</span>
          </label>
        ) : null}
      </div>

      {noWords ? (
        <div className="wb-review__notice" data-testid="subtitle-split-no-words">
          <span>{t("subtitle.split.review.noWords")}</span>
          <button
            type="button"
            className="wb-button wb-button--secondary"
            disabled={busy}
            onClick={onRetryEstimated}
            data-testid="subtitle-split-retry-estimate"
          >
            <Icon icon={Scissors} size={15} />
            <span>{t("subtitle.split.review.retryEstimated")}</span>
          </button>
        </div>
      ) : null}

      {outcome.samples.length ? (
        <ul className="wb-review__samples" data-testid="subtitle-split-samples">
          {outcome.samples.map((item) => (
            <li key={item} className="wb-mono">
              {item}
            </li>
          ))}
        </ul>
      ) : null}

      {outcome.warnings.length ? (
        <ul className="wb-review__warnings" data-testid="subtitle-split-warnings">
          {outcome.warnings.map((item) => (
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
                onChange={() => setChecked((current) => [...toggleReviewChecked(new Set(current), row.id)])}
                data-testid={"subtitle-split-row-" + row.id}
              />
              <span className="wb-review__id wb-mono">{row.id}</span>
            </label>
            <div className="wb-review__text">
              <span className="wb-review__after">{row.text}</span>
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
          data-testid="subtitle-split-prev"
        >
          {t("subtitle.review.prev")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={view.page >= view.pageCount}
          onClick={() => setPage(view.page + 1)}
          data-testid="subtitle-split-next"
        >
          {t("subtitle.review.next")}
        </button>
        <span className="wb-page__spacer" />
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={busy}
          onClick={onUndo}
          data-testid="subtitle-split-undo"
        >
          {t("subtitle.rollback")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={busy}
          onClick={onDismiss}
          data-testid="subtitle-split-dismiss"
        >
          {t("subtitle.review.dismiss")}
        </button>
        <button
          type="button"
          className="wb-button wb-button--primary"
          disabled={busy || noWords || !checked.length || !outcome.jobId}
          onClick={() => onApply(checked)}
          data-testid="subtitle-split-apply"
        >
          <Icon icon={Check} size={15} />
          <span>{t("subtitle.split.review.apply", { count: checked.length })}</span>
        </button>
      </div>
    </div>
  );
}
