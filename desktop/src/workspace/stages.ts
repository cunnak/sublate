/**
 * stages.ts —— 6 阶段工作区定义（D17.1：7 → 6 收口）。
 * 唯一真源：阶段顺序、标题 i18n 键、图标与每个阶段的默认面板。
 * 新增阶段只改这里；顶栏、Dockview、布局预设都从本表派生。
 *
 * 原独立「发布」阶段已并入总结台：顶栏不再出现 publish Tab，但
 * `#/publish` 路由与旧布局/持久化数据里的 `publish` 仍会安全归一为
 * `summary`，并由总结台打开「发布到 B 站」视图（见 readStageRoute）。
 */
import {
  Captions,
  Clapperboard,
  GitMerge,
  Library,
  NotebookPen,
  Scissors,
  type LucideIcon,
} from "lucide-react";

import { ACTIVE_STAGE_KEYS, normalizeStageKey, type ActiveStageKey, type StageKey } from "../../shared/ipc-contract";
import type { I18nKey } from "../i18n";
import type { SummaryProjectView } from "./summary-mode";

export interface StagePanelDef {
  /** Dockview 面板 id（同一阶段内唯一）。 */
  id: string;
  titleKey: I18nKey;
  /**
   * 面板内容种类：
   *   - `placeholder`：M3 式空态（类型保留给旧代码与持久化布局，STAGES 里已清零）；
   *   - `nle`：NLE 交付通道；
   *   - `library`：素材库列表（M4 右键菜单 → `LibraryListPanel`）；
   *   - `subtitle`：字幕逐行（M4 多选 + 右键菜单 → `SubtitleTablePanel`）；
   *   - `timeline`：时间轴播放头（M4 右键菜单 → `TimelinePanel`）；
   *   - `params`：参数区（M4 Scrubby 数值控件 → `ParamsPanel`）；
   *   - `capture-sources`：采集源（#20 → `CaptureSourcesPanel`）；
   *   - `capture-queue`：解析队列（#20 → `CaptureQueuePanel`）；
   *   - `summary-outline`：结构大纲（#20 → `SummaryOutlinePanel`）。
   */
  kind:
    | "placeholder"
    | "nle"
    | "library"
    | "subtitle"
    | "timeline"
    | "params"
    | "capture-sources"
    | "capture-queue"
    | "summary-outline";
}

export interface StageDef {
  key: ActiveStageKey;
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
      { id: "capture.sources", titleKey: "workspace.panel.capture.sources", kind: "capture-sources" },
      { id: "capture.queue", titleKey: "workspace.panel.capture.queue", kind: "capture-queue" },
    ],
  },
  {
    key: "library",
    titleKey: "stage.library.title",
    icon: Library,
    panels: [
      { id: "library.list", titleKey: "workspace.panel.library.list", kind: "library" },
      { id: "library.detail", titleKey: "workspace.panel.library.detail", kind: "params" },
    ],
  },
  {
    key: "subtitle",
    titleKey: "stage.subtitle.title",
    icon: Captions,
    panels: [
      { id: "subtitle.table", titleKey: "workspace.panel.subtitle.table", kind: "subtitle" },
      { id: "subtitle.preview", titleKey: "workspace.panel.subtitle.preview", kind: "timeline" },
    ],
  },
  {
    key: "summary",
    titleKey: "stage.summary.title",
    icon: NotebookPen,
    panels: [
      { id: "summary.editor", titleKey: "workspace.panel.summary.editor", kind: "params" },
      { id: "summary.outline", titleKey: "workspace.panel.summary.outline", kind: "summary-outline" },
    ],
  },
  {
    key: "clip",
    titleKey: "stage.clip.title",
    icon: Scissors,
    panels: [
      { id: "clip.candidates", titleKey: "workspace.panel.clip.candidates", kind: "timeline" },
      { id: "clip.player", titleKey: "workspace.panel.clip.player", kind: "params" },
    ],
  },
  {
    key: "merge",
    titleKey: "stage.merge.title",
    icon: GitMerge,
    panels: [
      { id: "merge.sequence", titleKey: "workspace.panel.merge.sequence", kind: "timeline" },
      { id: "merge.delivery", titleKey: "workspace.panel.merge.delivery", kind: "nle" },
    ],
  },
];

export const STAGE_KEYS: ActiveStageKey[] = STAGES.map((stage) => stage.key);

// 单一真源：历史键归一化由 ipc-contract 的 normalizeStageKey() 负责（publish → summary，未知 → capture）。
export { ACTIVE_STAGE_KEYS, normalizeStageKey };

export interface StageRoute {
  stage: ActiveStageKey;
  /** `#/publish` 需要打开总结台的发布视图；普通阶段地址为 null（保留当前视图）。 */
  summaryView: SummaryProjectView | null;
}

/** Hash → 阶段路由。`#/publish` 永远落在 summary，并打开发布视图。 */
export function readStageRoute(hash: string): StageRoute {
  const path = hash.replace(/^#\/?/, "").split("?")[0];
  if (path === "publish") return { stage: "summary", summaryView: "publish" };
  if ((STAGE_KEYS as string[]).includes(path)) {
    return { stage: path as ActiveStageKey, summaryView: null };
  }
  return { stage: "capture", summaryView: null };
}

export function readStageFromHash(hash: string): ActiveStageKey {
  return readStageRoute(hash).stage;
}

export function findStage(key: StageKey | string): StageDef {
  const normalized = normalizeStageKey(String(key));
  return STAGES.find((stage) => stage.key === normalized) ?? STAGES[0];
}

export function findStagePanel(stageKey: StageKey | string, panelId: string): StagePanelDef | undefined {
  return findStage(stageKey).panels.find((panel) => panel.id === panelId);
}
