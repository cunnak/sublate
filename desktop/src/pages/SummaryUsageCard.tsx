/**
 * SummaryUsageCard.tsx —— 总结台右侧的独立用量卡片。
 * 同时展示「当前查看版本」与「全部版本累计」两段数据；缺字段统一显示破折号。
 */
import type { ReactNode } from "react";

import { t } from "../i18n";
import { asRecord, PageSection, pickNumber, pickString, type Obj } from "./business-shared";

function formatInt(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

function formatDuration(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const total = Math.max(0, Math.round(value));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (part: number): string => String(part).padStart(2, "0");
  return hours > 0 ? pad(hours) + ":" + pad(minutes) + ":" + pad(seconds) : pad(minutes) + ":" + pad(seconds);
}

function usageNumber(summary: Obj, key: string): number | null {
  const nested = pickNumber(asRecord(summary.usage), [key]);
  if (nested !== null) return nested;
  return pickNumber(summary, [key]);
}

function usageTotal(summary: Obj): number | null {
  const direct = usageNumber(summary, "total_tokens");
  if (direct !== null) return direct;
  const input = usageNumber(summary, "prompt_tokens");
  const output = usageNumber(summary, "completion_tokens");
  if (input === null && output === null) return null;
  return (input ?? 0) + (output ?? 0);
}

type MetricRow = { label: string; value: string; emphasized?: boolean };

function metricRows(summary: Obj, totalMode: boolean): MetricRow[] {
  const input = usageNumber(summary, "prompt_tokens");
  const output = usageNumber(summary, "completion_tokens");
  const total = usageTotal(summary);
  const calls = usageNumber(summary, "calls");
  const seconds = usageNumber(summary, "seconds");
  const chunks = usageNumber(summary, "chunks");
  if (totalMode) {
    return [
      { label: t("summary.usage.versions"), value: formatInt(usageNumber(summary, "versions")) },
      { label: t("summary.usage.calls"), value: formatInt(calls) },
      { label: t("summary.usage.input"), value: formatInt(input) },
      { label: t("summary.usage.output"), value: formatInt(output) },
      { label: t("summary.usage.grandTotal"), value: formatInt(total), emphasized: true },
      { label: t("summary.usage.cumulativeSeconds"), value: formatDuration(seconds) },
    ];
  }
  return [
    { label: t("summary.usage.model"), value: pickString(summary, ["model"]) || "—" },
    { label: t("summary.usage.input"), value: formatInt(input) },
    { label: t("summary.usage.output"), value: formatInt(output) },
    { label: t("summary.usage.totalTokens"), value: formatInt(total) },
    { label: t("summary.usage.calls"), value: formatInt(calls) },
    { label: t("summary.usage.seconds"), value: formatDuration(seconds) },
    { label: t("summary.usage.chunks"), value: formatInt(chunks) },
  ];
}

function MetricGroup({ title, rows, testId, emphasis = false }: { title: string; rows: MetricRow[]; testId: string; emphasis?: boolean }): ReactNode {
  return (
    <div className={emphasis ? "wb-usage__group wb-usage__group--total" : "wb-usage__group"} data-testid={testId}>
      <div className="wb-usage__group-title">{title}</div>
      <dl className="wb-usage__rows">
        {rows.map((row) => (
          <div key={row.label} className={row.emphasized ? "wb-usage__row wb-usage__row--total" : "wb-usage__row"}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function SummaryUsageCard({ summary, totals, version }: { summary: Obj; totals: Obj; version: number | null }): ReactNode {
  return (
    <PageSection title={t("summary.usage.title")} hint={t("summary.usage.hint")} testId="summary-usage-card">
      <div className="wb-usage">
        <MetricGroup title={t("summary.usage.current", { version: version ?? "—" })} rows={metricRows(summary, false)} testId="summary-usage-current" />
        <MetricGroup title={t("summary.usage.total")} rows={metricRows(totals, true)} testId="summary-usage-total" emphasis />
      </div>
    </PageSection>
  );
}
