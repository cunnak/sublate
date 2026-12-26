/**
 * merge/PreflightPanel.tsx —— 预检摘要、规格差异表、警告与双档估算。
 * ---------------------------------------------------------------------------
 * 数字全部来自 `summarizePreflight`（T1 纯逻辑），本组件只排版：
 *  - 摘要条：段数 / 缺失 / 坏文件 / 总量 / 统一规格 / 可否快速拼接 / 预检时间
 *  - 差异表：`differences` 的 label + 各文件对比值，零差异时给一句"全部一致"
 *  - 警告：后端中文字面量，原样渲染（那是数据，不是可翻译文案）
 *  - 估算：quick / precise 两档并排，走 `formatEstimate`
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { formatEstimate, formatMergeTimestamp, localizeMergeNotice, type MergeMode, type PreflightSummary } from "../merge-logic";
import { tKey, type PreflightItem } from "./types";

export interface PreflightPanelProps {
  summary: PreflightSummary | null;
  items: PreflightItem[];
  /** 后端 preflight.estimate：{ quick, precise } 或单份。 */
  estimate: unknown;
  /** 当前裁决出的模式，用于高亮对应那一档估算。 */
  mode: MergeMode;
}

function SummaryItem({ tone, children }: { tone?: string; children: ReactNode }): ReactNode {
  return (
    <span className="wb-preflight-summary__item" data-tone={tone}>
      {children}
    </span>
  );
}

export function PreflightPanel({ summary, items, estimate, mode }: PreflightPanelProps): ReactNode {
  if (!summary) {
    return (
      <div className="wb-page__empty-inline" data-testid="merge-preflight-summary">
        {t("merge.preflight.hint")}
      </div>
    );
  }
  const quick = formatEstimate("quick", estimate);
  const precise = formatEstimate("precise", estimate);

  return (
    <div data-testid="merge-preflight-summary">
      <div className="wb-preflight-summary">
        <SummaryItem>{t("merge.preflight.count", { count: summary.count })}</SummaryItem>
        {summary.missing > 0 ? (
          <SummaryItem tone="danger">
            {t(summary.missing === 1 ? "merge.preflight.missing.one" : "merge.preflight.missing", { count: summary.missing })}
          </SummaryItem>
        ) : null}
        {summary.broken > 0 ? (
          <SummaryItem tone="danger">
            {t(summary.broken === 1 ? "merge.preflight.broken.one" : "merge.preflight.broken", { count: summary.broken })}
          </SummaryItem>
        ) : null}
        {summary.totalText ? (
          <SummaryItem>{t("merge.preflight.total", { size: summary.totalText })}</SummaryItem>
        ) : null}
        <SummaryItem tone={summary.targetText ? undefined : "warn"}>
          {summary.targetText
            ? t("merge.preflight.target", { target: summary.targetText })
            : t("merge.preflight.targetUnknown")}
        </SummaryItem>
        {summary.count >= 2 ? (
          <SummaryItem tone={summary.canQuick ? undefined : "warn"}>
            {summary.canQuick ? t("merge.preflight.canQuick") : t("merge.preflight.mustPrecise")}
          </SummaryItem>
        ) : null}
        {summary.checkedAt ? (
          <SummaryItem>{t("merge.preflight.checkedAt", { time: formatMergeTimestamp(summary.checkedAt) || summary.checkedAt })}</SummaryItem>
        ) : null}
      </div>

      <div className="wb-estimate-pair" data-testid="merge-estimate-pair">
        <div className="wb-estimate" data-active={mode === "quick" ? "true" : "false"}>
          <span className="wb-estimate__title">{t("merge.mode.quick")}</span>
          <span className="wb-estimate__value" data-testid="merge-estimate-quick">
            {tKey(quick.text, quick.params)}
          </span>
        </div>
        <div className="wb-estimate" data-active={mode === "precise" ? "true" : "false"}>
          <span className="wb-estimate__title">{t("merge.mode.precise")}</span>
          <span className="wb-estimate__value" data-testid="merge-estimate-precise">
            {tKey(precise.text, precise.params)}
          </span>
        </div>
      </div>

      {summary.warnings.length > 0 ? (
        <ul className="wb-warning-list" data-testid="merge-warning-list">
          {summary.warnings.map((warning, index) => (
            <li className="wb-warning-list__item" key={warning + "#" + index}>
              {localizeMergeNotice(warning)}
            </li>
          ))}
        </ul>
      ) : null}

      <div data-testid="merge-diff">
        <div className="wb-page__section-hint">{t("merge.diff.title")}</div>
        {summary.count < 2 ? null : summary.differences.length === 0 ? (
          <div className="wb-page__empty-inline">{t("merge.diff.empty")}</div>
        ) : (
          <table className="wb-table wb-diff-table">
            <thead>
              <tr>
                <th>{t("merge.diff.col.field")}</th>
                <th>{t("merge.diff.col.values")}</th>
              </tr>
            </thead>
            <tbody>
              {summary.differences.map((row, index) => (
                <tr key={row.label + "#" + index} data-testid="merge-diff-row">
                  <td title={row.label}>{row.label}</td>
                  <td title={row.values.join(" · ")}>{row.values.join(" · ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {items.length > 0 ? (
        <table className="wb-table" data-testid="merge-preflight-table">
          <thead>
            <tr>
              <th>{t("merge.col.file")}</th>
              <th>{t("merge.col.ok")}</th>
              <th>{t("merge.col.note")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => (
              <tr
                key={item.path + "#" + index}
                data-ok={item.ok ? "true" : "false"}
                data-missing={!item.exists ? "true" : "false"}
              >
                <td title={item.path}>
                  {item.name || item.path}
                  {!item.exists ? <span className="wb-merge-missing-badge">{t("merge.sources.missing")}</span> : null}
                </td>
                <td>{item.ok ? t("merge.ok") : t("merge.bad")}</td>
                <td className="wb-merge-list__reason" title={item.reason}>
                  {localizeMergeNotice(item.reason)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
