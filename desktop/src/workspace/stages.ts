/**
 * stages.ts —— 7 阶段工作区定义（D3.1）。
 * 唯一真源：阶段顺序、标题 i18n 键、图标与每个阶段的默认面板。
 * 新增阶段只改这里；顶栏、Dockview、布局预设都从本表派生。
 */
import {
  Captions,
  Clapperboard,
  GitMerge,
  Library,
  NotebookPen,
  Scissors,
  Send,
  type LucideIcon,
} from "lucide-react";

import type { StageKey } from "../../shared/ipc-contract";
import type { I18nKey } from "../i18n";

export interface StagePanelDef {
  /** Dockview 面板 id（同一阶段内唯一）。 */
  id: string;
  titleKey: I18nKey;
  /** 面板内容种类；M3 只区分空态与 NLE 交付。 */
  kind: "placeholder" | "nle";
}

export interface StageDef {
  key: StageKey;
  titleKey: I18nKey;
  icon: LucideIcon;
  panels: StagePanelDef[];
}

export const STAGES: StageDef[] = [
  {
    key: "capture",
    titleKey: "stage.capture.title",
    icon: Clapperboard,
    panels: [
      { id: "capture.sources", titleKey: "workspace.panel.capture.sources", kind: "placeholder" },
      { id: "capture.queue", titleKey: "workspace.panel.capture.queue", kind: "placeholder" },
    ],
  },
  {
    key: "library",
    titleKey: "stage.library.title",
    icon: Library,
    panels: [
      { id: "library.list", titleKey: "workspace.panel.library.list", kind: "placeholder" },
      { id: "library.detail", titleKey: "workspace.panel.library.detail", kind: "placeholder" },
    ],
  },
  {
    key: "subtitle",
    titleKey: "stage.subtitle.title",
    icon: Captions,
    panels: [
      { id: "subtitle.table", titleKey: "workspace.panel.subtitle.table", kind: "placeholder" },
      { id: "subtitle.preview", titleKey: "workspace.panel.subtitle.preview", kind: "placeholder" },
    ],
  },
  {
    key: "summary",
    titleKey: "stage.summary.title",
    icon: NotebookPen,
    panels: [
      { id: "summary.editor", titleKey: "workspace.panel.summary.editor", kind: "placeholder" },
      { id: "summary.outline", titleKey: "workspace.panel.summary.outline", kind: "placeholder" },
    ],
  },
  {
    key: "clip",
    titleKey: "stage.clip.title",
    icon: Scissors,
    panels: [
      { id: "clip.candidates", titleKey: "workspace.panel.clip.candidates", kind: "placeholder" },
      { id: "clip.player", titleKey: "workspace.panel.clip.player", kind: "placeholder" },
    ],
  },
  {
    key: "merge",
    titleKey: "stage.merge.title",
    icon: GitMerge,
    panels: [
      { id: "merge.sequence", titleKey: "workspace.panel.merge.sequence", kind: "placeholder" },
      { id: "merge.delivery", titleKey: "workspace.panel.merge.delivery", kind: "nle" },
    ],
  },
  {
    key: "publish",
    titleKey: "stage.publish.title",
    icon: Send,
    panels: [
      { id: "publish.checklist", titleKey: "workspace.panel.publish.checklist", kind: "placeholder" },
      { id: "publish.status", titleKey: "workspace.panel.publish.status", kind: "placeholder" },
    ],
  },
];

export const STAGE_KEYS: StageKey[] = STAGES.map((stage) => stage.key);

export function findStage(key: StageKey): StageDef {
  return STAGES.find((stage) => stage.key === key) ?? STAGES[0];
}

export function findStagePanel(stageKey: StageKey, panelId: string): StagePanelDef | undefined {
  return findStage(stageKey).panels.find((panel) => panel.id === panelId);
}
