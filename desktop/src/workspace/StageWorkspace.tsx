/**
 * StageWorkspace.tsx —— 单阶段工作区：阶段头 + Dockview 容器。
 * 总结台在此承载「项目总结 / 轻量总结」双模式切换。
 * ---------------------------------------------------------------------------
 * Batch C · C2（决策 #12）：阶段头的 `业务页 | 自定义布局` 双按钮分段器已移除，
 * 视图状态提升到 WorkbenchShell，由顶栏布局菜单的「自由分屏布局」开关与
 * 「返回业务页」逃生按钮统一控制。阶段头那行教学灰字（workspace.dock.hint）同步删除。
 * 总结台的「项目总结 / 轻量总结 / 合集总结」是业务模式切换，不是布局切换，原样保留。
 */
import type { ReactNode } from "react";

import type { StageKey } from "../../shared/ipc-contract";
import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { WorkspaceDock } from "./WorkspaceDock";
import { findStage } from "./stages";
import { SummaryModeProvider, type SummaryMode, type SummaryProjectView } from "./summary-mode";
import { StageBusinessPage } from "./StageBusinessPage";

export type { SummaryMode, SummaryProjectView } from "./summary-mode";

/** 工作区视图：业务页（默认）/ 自由分屏布局。唯一 owner 在 WorkbenchShell。 */
export type WorkspaceView = "page" | "layout";

export interface StageWorkspaceProps {
  stage: StageKey;
  view: WorkspaceView;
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
  view,
  summaryMode,
  onSummaryMode,
  summaryProjectView,
  onSummaryProjectView,
  dockLayout,
  applyToken,
  onDockLayout,
}: StageWorkspaceProps): ReactNode {
  const def = findStage(stage);
  return (
    <div className="wb-stage-wrap" data-testid="wb-stage" data-stage={stage} data-view={view}>
      {/*
        只有总结台需要这一行：它承载「项目总结 / 轻量总结 / 合集综述」的业务模式切换。
        其余阶段顶栏导航已经把当前阶段高亮出来了，再单独印一遍「字幕台 / 切片台 /
        素材库 / 新建采集」是纯重复，白占 34px 纵向空间。
      */}
      {stage === "summary" && summaryProjectView !== "publish" ? (
        <div className="wb-stage-head">
          <Icon icon={def.icon} size={14} />
          <span className="wb-stage-head__title" data-testid="wb-stage-title">
            {t(def.titleKey)}
          </span>
          <span className="wb-stage-head__spacer" />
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
        </div>
      ) : null}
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
