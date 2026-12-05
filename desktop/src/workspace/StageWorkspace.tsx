/**
 * StageWorkspace.tsx —— 单阶段工作区：阶段头 + Dockview 容器。
 * 总结台在此承载「项目总结 / 轻量总结」双模式切换。
 */
import { useState, type ReactNode } from "react";

import type { StageKey } from "../../shared/ipc-contract";
import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { WorkspaceDock } from "./WorkspaceDock";
import { findStage } from "./stages";
import { SummaryModeProvider, type SummaryMode, type SummaryProjectView } from "./summary-mode";
import { StageBusinessPage } from "./StageBusinessPage";

export type { SummaryMode, SummaryProjectView } from "./summary-mode";

export interface StageWorkspaceProps {
  stage: StageKey;
  summaryMode: SummaryMode;
  onSummaryMode: (mode: SummaryMode) => void;
  summaryProjectView: SummaryProjectView;
  onSummaryProjectView: (view: SummaryProjectView) => void;
  dockLayout: Record<string, unknown> | null;
  applyToken: number;
  onDockLayout: (stage: StageKey, json: Record<string, unknown>) => void;
}

export function StageWorkspace({
  stage,
  summaryMode,
  onSummaryMode,
  summaryProjectView,
  onSummaryProjectView,
  dockLayout,
  applyToken,
  onDockLayout,
}: StageWorkspaceProps): ReactNode {
  const def = findStage(stage);
  const [view, setView] = useState<"page" | "layout">("page");
  return (
    <div className="wb-stage-wrap" data-testid="wb-stage" data-stage={stage}>
      <div className="wb-stage-head">
        <Icon icon={def.icon} size={14} />
        <span className="wb-stage-head__title" data-testid="wb-stage-title">
          {t(def.titleKey)}
        </span>
        <span className="wb-stage-head__hint">{t("workspace.dock.hint")}</span>
        <span className="wb-stage-head__spacer" />
        <div className="wb-segmented" role="group" aria-label={t("workspace.view.label")} data-testid="workspace-view">
          <button type="button" aria-pressed={view === "page"} className="wb-segmented__item" data-testid="workspace-view-page" onClick={() => setView("page")}>{t("workspace.view.page")}</button>
          <button type="button" aria-pressed={view === "layout"} className="wb-segmented__item" data-testid="workspace-view-layout" onClick={() => setView("layout")}>{t("workspace.view.layout")}</button>
        </div>
        {stage === "summary" ? (
          <div className="wb-segmented" role="group" aria-label={t("stage.summary.mode.label")} data-testid="summary-mode">
            {(["project", "light", "collection"] as SummaryMode[]).map((mode) => {
              const labelKey = mode === "project"
                ? "stage.summary.mode.project"
                : mode === "light"
                  ? "stage.summary.mode.light"
                  : "stage.summary.mode.collection";
              const hintKey = mode === "project"
                ? "stage.summary.mode.project.hint"
                : mode === "light"
                  ? "stage.summary.mode.light.hint"
                  : "stage.summary.mode.collection.hint";
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={summaryMode === mode}
                  data-mode={mode}
                  className="wb-segmented__item"
                  title={t(hintKey)}
                  onClick={() => onSummaryMode(mode)}
                >
                  {t(labelKey)}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
      {view === "page" ? (
        <div className="wb-workspace__page" data-testid="wb-stage-page">
          <SummaryModeProvider
            value={{
              mode: summaryMode,
              setMode: onSummaryMode,
              projectView: summaryProjectView,
              setProjectView: onSummaryProjectView,
            }}
          >
            <StageBusinessPage stage={stage} />
          </SummaryModeProvider>
        </div>
      ) : (
        <div className="wb-workspace__dock">
          <WorkspaceDock
            key={stage}
            stage={stage}
            initialLayout={dockLayout}
            applyToken={applyToken}
            onLayout={onDockLayout}
          />
        </div>
      )}
    </div>
  );
}
