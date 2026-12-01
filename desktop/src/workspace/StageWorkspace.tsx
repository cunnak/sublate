/**
 * StageWorkspace.tsx —— 单阶段工作区：阶段头 + Dockview 容器。
 * 总结台在此承载「项目总结 / 轻量总结」双模式切换。
 */
import type { ReactNode } from "react";

import type { StageKey } from "../../shared/ipc-contract";
import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { WorkspaceDock } from "./WorkspaceDock";
import { findStage } from "./stages";

export type SummaryMode = "project" | "light";

export interface StageWorkspaceProps {
  stage: StageKey;
  summaryMode: SummaryMode;
  onSummaryMode: (mode: SummaryMode) => void;
  dockLayout: Record<string, unknown> | null;
  applyToken: number;
  onDockLayout: (stage: StageKey, json: Record<string, unknown>) => void;
}

export function StageWorkspace({
  stage,
  summaryMode,
  onSummaryMode,
  dockLayout,
  applyToken,
  onDockLayout,
}: StageWorkspaceProps): ReactNode {
  const def = findStage(stage);
  return (
    <div className="wb-stage-wrap" data-testid="wb-stage" data-stage={stage}>
      <div className="wb-stage-head">
        <Icon icon={def.icon} size={14} />
        <span className="wb-stage-head__title" data-testid="wb-stage-title">
          {t(def.titleKey)}
        </span>
        <span className="wb-stage-head__hint">{t("workspace.dock.hint")}</span>
        <span className="wb-stage-head__spacer" />
        {stage === "summary" ? (
          <div className="wb-segmented" role="group" aria-label={t("stage.summary.mode.label")} data-testid="summary-mode">
            {(["project", "light"] as SummaryMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={summaryMode === mode}
                data-mode={mode}
                className="wb-segmented__item"
                title={t(mode === "project" ? "stage.summary.mode.project.hint" : "stage.summary.mode.light.hint")}
                onClick={() => onSummaryMode(mode)}
              >
                {t(mode === "project" ? "stage.summary.mode.project" : "stage.summary.mode.light")}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <div className="wb-workspace__dock">
        <WorkspaceDock
          key={stage}
          stage={stage}
          initialLayout={dockLayout}
          applyToken={applyToken}
          onLayout={onDockLayout}
        />
      </div>
    </div>
  );
}
