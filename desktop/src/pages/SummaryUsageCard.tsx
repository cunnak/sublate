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

type MetricRow = { label: string; value: string; emphasized?: boolean; hasValue: boolean };

function metricRows(summary: Obj, totalMode: boolean): MetricRow[] {
  const input = usageNumber(summary, "prompt_tokens");
  const output = usageNumber(summary, "completion_tokens");
  const total = usageTotal(summary);
  const calls = usageNumber(summary, "calls");
  const seconds = usageNumber(summary, "seconds");
  const chunks = usageNumber(summary, "chunks");
  if (totalMode) {
    const versions = usageNumber(summary, "versions");
    return [
      { label: t("summary.usage.versions"), value: formatInt(versions), hasValue: versions !== null },
      { label: t("summary.usage.calls"), value: formatInt(calls), hasValue: calls !== null },
      { label: t("summary.usage.input"), value: formatInt(input), hasValue: input !== null },
      { label: t("summary.usage.output"), value: formatInt(output), hasValue: output !== null },
      { label: t("summary.usage.grandTotal"), value: formatInt(total), emphasized: true, hasValue: total !== null },
      { label: t("summary.usage.cumulativeSeconds"), value: formatDuration(seconds), hasValue: seconds !== null },
    ];
  }
  const model = pickString(summary, ["model"]);
  return [
    { label: t("summary.usage.model"), value: model || "—", hasValue: Boolean(model) },
    { label: t("summary.usage.input"), value: formatInt(input), hasValue: input !== null },
    { label: t("summary.usage.output"), value: formatInt(output), hasValue: output !== null },
    { label: t("summary.usage.totalTokens"), value: formatInt(total), hasValue: total !== null },
    { label: t("summary.usage.calls"), value: formatInt(calls), hasValue: calls !== null },
    { label: t("summary.usage.seconds"), value: formatDuration(seconds), hasValue: seconds !== null },
    { label: t("summary.usage.chunks"), value: formatInt(chunks), hasValue: chunks !== null },
  ];
}

/** 一行没采集到就整行不渲染：一排破折号不携带任何信息，只会把面板撑高。 */
function realRows(summary: Obj, totalMode: boolean): MetricRow[] {
  return metricRows(summary, totalMode).filter((row) => row.hasValue);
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

/** 是否真正采集到了用量数字（全为 0 或空时只显示「用量未采集」，避免铺满 6 行 0）。 */
function hasRecordedMetrics(summary: Obj): boolean {
  const keys = ["prompt_tokens", "completion_tokens", "total_tokens", "calls", "seconds", "chunks"];
  return keys.some((key) => {
    const val = usageNumber(summary, key);
    return val !== null && val > 0;
  });
}

export function SummaryUsageCard({ summary, totals, version }: { summary: Obj; totals: Obj; version: number | null }): ReactNode {
  const recordedCurrent = hasRecordedMetrics(summary);
  const recordedTotal = hasRecordedMetrics(totals);
  const current = recordedCurrent ? realRows(summary, false) : [];
  const total = recordedTotal ? realRows(totals, true) : [];
  // 一张只写着「用量未采集」的空框卡片不携带任何信息，只会把侧栏撑高：整块不渲染。
  if (current.length === 0 && total.length === 0) return null;
  return (
    <PageSection title={t("summary.usage.title")} testId="summary-usage-card">
      <div className="wb-usage">
        {current.length > 0 ? <MetricGroup title={t("summary.usage.current", { version: version ?? "—" })} rows={current} testId="summary-usage-current" /> : null}
        {total.length > 0 ? <MetricGroup title={t("summary.usage.total")} rows={total} testId="summary-usage-total" emphasis /> : null}
      </div>
    </PageSection>
  );
}
