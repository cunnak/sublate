/**
 * types.ts —— 三大全局工具面板的身份与标题键。
 */
import type { FloatingPanelId, FloatingPanelMode } from "../../shared/ipc-contract";
import type { I18nKey } from "../i18n";

export type PanelId = FloatingPanelId;
export type PanelMode = FloatingPanelMode;

export const PANEL_IDS: PanelId[] = ["jobs", "history", "exportQueue"];

export const PANEL_TITLE_KEYS: Record<PanelId, I18nKey> = {
  jobs: "panel.jobs.title",
  history: "panel.history.title",
  exportQueue: "panel.exportQueue.title",
};

export const PANEL_MODE_KEYS: Record<PanelMode, I18nKey> = {
  docked: "panel.mode.docked",
  floating: "panel.mode.floating",
  popout: "panel.mode.popout",
};
