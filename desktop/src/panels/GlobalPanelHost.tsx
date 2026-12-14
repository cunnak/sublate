/**
 * GlobalPanelHost.tsx —— 三大全局工具面板三态宿主（U-01 / D3.2 / Batch C · C1）。
 * ---------------------------------------------------------------------------
 * 决策 #2：默认单屏态下三联面板不再常驻摊开占走约 25% 主画布宽度，而是收成右侧
 * 一条 40px 边缘图标轨（data-testid="wb-panel-rail"）。**纯角标不抢屏**：
 *   - 运行中 → 任务图标亮进度环；失败 → 亮红点（var(--ember)）；导出排队/运行 → 角标。
 *   - 绝不自动弹开挤动主画布；只有用户点图标才展开抽屉（单开一个）。
 * 浮动（floating）与独立窗（popout）能力完整保留：抽屉头仍可一键切出，切出后
 * 图标轨仍可一键召回。
 *
 * 同一时刻只允许一个面板处于 popout（主进程侧同样只保留一个副窗）。
 */
import type { ReactNode } from "react";
import { Activity, Download, ExternalLink, History, Maximize2, X, type LucideIcon } from "lucide-react";

import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { FloatingPanel, type FloatRect } from "./FloatingPanel";
import { PanelBody } from "./PanelBody";
import { PANEL_IDS, PANEL_MODE_KEYS, PANEL_TITLE_KEYS, type PanelId, type PanelMode } from "./types";
import type { PanelActivity } from "./use-panel-activity";

const RAIL_ICONS: Record<PanelId, LucideIcon> = {
  jobs: Activity,
  history: History,
  exportQueue: Download,
};

export interface GlobalPanelHostProps {
  modes: Record<PanelId, PanelMode>;
  bounds: Record<PanelId, FloatRect>;
  popoutAvailable: boolean;
  /** 当前展开的抽屉；null = 全部收起回 40px 轨。 */
  openPanel: PanelId | null;
  activity: PanelActivity;
  onTogglePanel: (panel: PanelId) => void;
  onCloseDrawer: () => void;
  onMode: (panel: PanelId, mode: PanelMode) => void;
  onBounds: (panel: PanelId, bounds: FloatRect) => void;
}

/** 角标只读活动计数，不自己订阅事件 —— 订阅统一在 use-panel-activity 里。 */
function railBadge(panel: PanelId, activity: PanelActivity): ReactNode {
  if (panel === "jobs") {
    if (activity.jobsFailed > 0) {
      return <span className="wb-panel-rail__dot wb-panel-rail__dot--danger" data-tone="failed" aria-hidden="true" />;
    }
    if (activity.jobsRunning > 0) {
      return <span className="wb-panel-rail__ring" data-tone="running" aria-hidden="true" />;
    }
    return null;
  }
  if (panel === "exportQueue" && activity.exportActive > 0) {
    return (
      <span className="wb-panel-rail__count tnum" data-tone="active">
        {activity.exportActive > 99 ? "99+" : activity.exportActive}
      </span>
    );
  }
  return null;
}

function railTitle(panel: PanelId, mode: PanelMode, open: boolean, activity: PanelActivity): string {
  const title = t(PANEL_TITLE_KEYS[panel]);
  const base = mode !== "docked"
    ? t("panel.rail.recall", { title })
    : open
      ? t("panel.rail.close", { title })
      : t("panel.rail.open", { title });
  const parts = [base, t(PANEL_MODE_KEYS[mode])];
  if (panel === "jobs") {
    if (activity.jobsRunning > 0) parts.push(t("panel.rail.badge.running", { count: activity.jobsRunning }));
    if (activity.jobsFailed > 0) parts.push(t("panel.rail.badge.failed", { count: activity.jobsFailed }));
  }
  if (panel === "exportQueue" && activity.exportActive > 0) {
    parts.push(t("panel.rail.badge.queue", { count: activity.exportActive }));
  }
  return parts.join(" · ");
}

function DrawerHead({
  panel,
  popoutAvailable,
  onMode,
  onClose,
}: {
  panel: PanelId;
  popoutAvailable: boolean;
  onMode: (mode: PanelMode) => void;
  onClose: () => void;
}): ReactNode {
  return (
    <div className="wb-panel__head">
      <span className="wb-panel__title">{t(PANEL_TITLE_KEYS[panel])}</span>
      <span className="wb-panel__spacer" />
      <button
        type="button"
        className="wb-icon-btn"
        aria-label={t("panel.action.float")}
        title={t("panel.action.float")}
        data-action="float"
        data-panel={panel}
        onClick={() => onMode("floating")}
      >
        <Icon icon={Maximize2} size={13} />
      </button>
      <button
        type="button"
        className="wb-icon-btn"
        aria-label={t("panel.action.popout")}
        title={popoutAvailable ? t("panel.action.popout") : t("panel.mode.popout.unavailable")}
        data-action="popout"
        data-panel={panel}
        disabled={!popoutAvailable}
        onClick={() => onMode("popout")}
      >
        <Icon icon={ExternalLink} size={13} />
      </button>
      <button
        type="button"
        className="wb-icon-btn"
        aria-label={t("panel.drawer.close")}
        title={t("panel.drawer.close")}
        data-action="close"
        data-panel={panel}
        onClick={onClose}
      >
        <Icon icon={X} size={13} />
      </button>
    </div>
  );
}

export function GlobalPanelHost({
  modes,
  bounds,
  popoutAvailable,
  openPanel,
  activity,
  onTogglePanel,
  onCloseDrawer,
  onMode,
  onBounds,
}: GlobalPanelHostProps): ReactNode {
  const floating = PANEL_IDS.filter((panel) => modes[panel] === "floating");
  const drawerPanel = openPanel && modes[openPanel] === "docked" ? openPanel : null;
  return (
    <>
      <div className="wb-panel-host" data-testid="wb-panel-dock">
        <aside className="wb-panel-rail" data-testid="wb-panel-rail" aria-label={t("panel.rail.label")}>
          {PANEL_IDS.map((panel) => {
            const mode = modes[panel];
            const open = drawerPanel === panel;
            const label = railTitle(panel, mode, open, activity);
            return (
              <button
                key={panel}
                type="button"
                className="wb-panel-rail__item"
                data-testid={"wb-rail-" + panel}
                data-panel={panel}
                data-panel-mode={mode}
                data-action={mode !== "docked" ? "recall" : open ? "close" : "open"}
                data-recall-panel={mode !== "docked" ? panel : undefined}
                aria-pressed={open}
                aria-label={label}
                title={label}
                onClick={() => onTogglePanel(panel)}
              >
                <Icon icon={RAIL_ICONS[panel]} size={16} />
                {railBadge(panel, activity)}
              </button>
            );
          })}
        </aside>
        {drawerPanel ? (
          <section className="wb-panel-drawer" data-testid="wb-panel-drawer" data-docked-panel={drawerPanel}>
            <DrawerHead
              panel={drawerPanel}
              popoutAvailable={popoutAvailable}
              onMode={(next) => onMode(drawerPanel, next)}
              onClose={onCloseDrawer}
            />
            <div className="wb-panel__body wb-panel__body--flush">
              <PanelBody panel={drawerPanel} />
            </div>
          </section>
        ) : null}
      </div>
      <div className="wb-float-layer" data-testid="wb-float-layer">
        {floating.map((panel) => (
          <FloatingPanel
            key={panel}
            panel={panel}
            bounds={bounds[panel]}
            popoutAvailable={popoutAvailable}
            onBounds={(next) => onBounds(panel, next)}
            onMode={(next) => onMode(panel, next)}
          />
        ))}
      </div>
    </>
  );
}
