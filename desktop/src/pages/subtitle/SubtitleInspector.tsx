/**
 * SubtitleInspector.tsx —— 字幕台右侧可收起检查器（导出 / 质检 / 历史）。
 */
import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { t, type I18nKey } from "../../i18n";
import { HistoryPanel } from "../../panels/HistoryPanel";
import {
  isUnalignedWordsIssue,
  qcKindMeta,
  qcLevelTone,
  type parseSubtitleQc,
} from "../subtitle-logic";
import { SubtitleExportSection } from "./SubtitleExportSection";
import { QC_LEVEL_KEYS, type EditableRow } from "./subtitle-page-helpers";

type QcIssue = ReturnType<typeof parseSubtitleQc>[number];

interface SubtitleInspectorProps {
  projectId: string;
  busy: boolean;
  inspectorTab: "export" | "qc" | "history";
  onInspectorTabChange: (tab: "export" | "qc" | "history") => void;
  translationLangs: string[];
  currentMs: number;
  onNotice: (message: string) => void;
  issues: QcIssue[];
  qcKinds: string[];
  filteredIssues: QcIssue[];
  qcExpanded: boolean;
  onToggleQcExpanded: () => void;
  qcFilter: string;
  onQcFilterChange: (kind: string) => void;
  segments: EditableRow[];
  onJumpToSegment: (segment: { id?: string; startMs: number }) => void;
}

export function SubtitleInspector({
  projectId,
  busy,
  inspectorTab,
  onInspectorTabChange,
  translationLangs,
  currentMs,
  onNotice,
  issues,
  qcKinds,
  filteredIssues,
  qcExpanded,
  onToggleQcExpanded,
  qcFilter,
  onQcFilterChange,
  segments,
  onJumpToSegment,
}: SubtitleInspectorProps): ReactNode {
  return (
    <aside className="wb-inspector" data-testid="subtitle-inspector" aria-label={t("subtitle.inspector.title")}>
      <div className="wb-inspector__tabs" role="tablist">
        {(["export", "qc", "history"] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={inspectorTab === tab}
            className="wb-inspector__tab"
            data-testid={"subtitle-inspector-tab-" + tab}
            onClick={() => onInspectorTabChange(tab)}
          >
            <span>
              {t(tab === "export"
                ? "subtitle.inspector.tab.export"
                : tab === "qc"
                  ? "subtitle.inspector.tab.qc"
                  : "subtitle.inspector.tab.history")}
            </span>
            {tab === "qc" ? <span className="wb-inspector__count tnum">{issues.length}</span> : null}
          </button>
        ))}
      </div>
      <div className="wb-inspector__body">
        {inspectorTab === "export" ? (
          <div className="wb-inspector__panel" data-testid="subtitle-export-section">
            <SubtitleExportSection
              projectId={projectId}
              disabled={busy}
              onNotice={onNotice}
              translations={translationLangs}
              currentMs={currentMs}
            />
          </div>
        ) : null}
        {inspectorTab === "qc" ? (
          <div className="wb-inspector__panel" data-testid="subtitle-qc-section">
            <div className="wb-inspector__panel-head">
              <span className="wb-page__section-hint">{t("subtitle.qc.hint")}</span>
              <span className="wb-status-pill" data-tone={issues.length > 0 ? "warn" : "ok"} data-testid="subtitle-qc-badge">
                {t("subtitle.qc.count", { count: issues.length })}
              </span>
            </div>
            <div className="wb-subtitle-qc" data-testid="subtitle-qc" data-expanded="true">
              <button
                type="button"
                className="wb-subtitle-qc__toggle"
                data-testid="subtitle-qc-toggle"
                aria-expanded={qcExpanded}
                disabled={issues.length === 0}
                title={qcExpanded ? t("subtitle.qc.collapse") : t("subtitle.qc.expand")}
                onClick={onToggleQcExpanded}
              >
                {issues.length > 0 ? <Icon icon={qcExpanded ? ChevronDown : ChevronRight} size={14} /> : null}
                <span>{t("subtitle.qc.count", { count: issues.length })}</span>
                {issues.length === 0 ? <span className="wb-page__meta">{t("subtitle.qc.clean")}</span> : null}
              </button>
              {qcExpanded && issues.length > 0 ? (
                <>
                  <div
                    className="wb-subtitle-qc__filters"
                    role="group"
                    aria-label={t("subtitle.qc.filter")}
                    data-testid="subtitle-qc-filters"
                  >
                    <button
                      type="button"
                      className="wb-subtitle-qc__chip"
                      data-active={qcFilter === "" ? "true" : undefined}
                      onClick={() => onQcFilterChange("")}
                      data-testid="subtitle-qc-filter-all"
                    >
                      <span>{t("subtitle.qc.filter.all")}</span>
                      <span className="wb-subtitle-qc__chip-count tnum">{issues.length}</span>
                    </button>
                    {qcKinds.map((kind) => {
                      const meta = qcKindMeta(kind);
                      const count = issues.filter((issue) => issue.kind === kind).length;
                      return (
                        <button
                          key={kind}
                          type="button"
                          className="wb-subtitle-qc__chip"
                          data-active={qcFilter === kind ? "true" : undefined}
                          onClick={() => onQcFilterChange(qcFilter === kind ? "" : kind)}
                          data-testid={"subtitle-qc-filter-" + kind}
                        >
                          <span>{t(meta.labelKey as I18nKey)}</span>
                          <span className="wb-subtitle-qc__chip-count tnum">{count}</span>
                        </button>
                      );
                    })}
                  </div>
                  <ul className="wb-subtitle-qc__list">
                    {filteredIssues.map((issue, index) => {
                      const meta = qcKindMeta(issue.kind);
                      const tone = qcLevelTone(issue.level);
                      return (
                        <li
                          key={issue.kind + ":" + issue.segmentIds.join(",") + ":" + index}
                          className="wb-subtitle-qc__item"
                          data-level={issue.level}
                          data-kind={issue.kind}
                          data-tone={tone}
                          data-unaligned={isUnalignedWordsIssue(issue) ? "true" : undefined}
                        >
                          <span className="wb-subtitle-qc__head">
                            <span className="wb-status-pill" data-tone={tone}>
                              {t(QC_LEVEL_KEYS[issue.level])}
                            </span>
                            <span className="wb-subtitle-qc__kind">{t(meta.labelKey as I18nKey)}</span>
                            {issue.segmentIds.length ? (
                              <button
                                type="button"
                                className="wb-button wb-button--ghost wb-subtitle-qc__jump"
                                onClick={() => {
                                  const hit = segments.find((row) => row.id === issue.segmentIds[0]);
                                  if (hit) onJumpToSegment(hit);
                                }}
                                data-testid={"subtitle-qc-jump-" + issue.kind}
                              >
                                {t("subtitle.qc.jump")}
                              </button>
                            ) : null}
                          </span>
                          <span className="wb-subtitle-qc__hint">{t(meta.hintKey as I18nKey)}</span>
                          {issue.message && !isUnalignedWordsIssue(issue) ? (
                            <span className="wb-subtitle-qc__msg">{issue.message}</span>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </>
              ) : null}
            </div>
          </div>
        ) : null}
        {inspectorTab === "history" ? (
          <div className="wb-inspector__panel" data-testid="subtitle-history-section">
            <HistoryPanel />
          </div>
        ) : null}
      </div>
    </aside>
  );
}
