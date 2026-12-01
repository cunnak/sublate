/**
 * presets.ts —— 3 套只读出厂布局预设 + 自定义布局工具（D3.3 / 3.5）。
 * 出厂预设的 name 存的是 i18n 键，渲染时经 resolveLayoutName 走 t()；
 * 自定义布局的 name 是用户输入的原文。
 */
import type {
  FloatingPanelId,
  FloatingPanelMode,
  StageKey,
  WorkspaceLayoutPreset,
} from "../../shared/ipc-contract";
import { hasI18nKey, t, type I18nKey } from "../i18n";

export const FACTORY_LAYOUT_IDS = ["default", "dual", "review"] as const;
export type FactoryLayoutId = (typeof FACTORY_LAYOUT_IDS)[number];

export const DEFAULT_LAYOUT_ID: FactoryLayoutId = "default";

export const FLOATING_PANEL_IDS: FloatingPanelId[] = ["jobs", "history", "exportQueue"];

export const LAYOUT_NAME_KEYS: Record<FactoryLayoutId, I18nKey> = {
  default: "layout.preset.default",
  dual: "layout.preset.dual",
  review: "layout.preset.review",
};

/** 浮动面板默认几何：高于最小 560×440，级联错开避免完全重叠。 */
export const DEFAULT_FLOAT_BOUNDS: Record<FloatingPanelId, { x: number; y: number; width: number; height: number }> = {
  jobs: { x: 120, y: 96, width: 720, height: 520 },
  history: { x: 160, y: 128, width: 680, height: 500 },
  exportQueue: { x: 200, y: 160, width: 720, height: 520 },
};

export function isFactoryLayoutId(id: string): id is FactoryLayoutId {
  return (FACTORY_LAYOUT_IDS as readonly string[]).includes(id);
}

function panelModes(
  jobs: FloatingPanelMode,
  history: FloatingPanelMode,
  exportQueue: FloatingPanelMode,
): WorkspaceLayoutPreset["floatingPanels"] {
  return {
    jobs: { mode: jobs, bounds: DEFAULT_FLOAT_BOUNDS.jobs },
    history: { mode: history, bounds: DEFAULT_FLOAT_BOUNDS.history },
    exportQueue: { mode: exportQueue, bounds: DEFAULT_FLOAT_BOUNDS.exportQueue },
  };
}

/** 3 套出厂预设：全部 readonly，不可覆盖、不可删除。 */
export function factoryLayoutPresets(): WorkspaceLayoutPreset[] {
  return [
    {
      id: "default",
      name: LAYOUT_NAME_KEYS.default,
      readonly: true,
      workspaces: {},
      floatingPanels: panelModes("docked", "docked", "docked"),
    },
    {
      id: "dual",
      name: LAYOUT_NAME_KEYS.dual,
      readonly: true,
      workspaces: {},
      floatingPanels: panelModes("floating", "docked", "popout"),
    },
    {
      id: "review",
      name: LAYOUT_NAME_KEYS.review,
      readonly: true,
      workspaces: {},
      floatingPanels: panelModes("popout", "floating", "docked"),
    },
  ];
}

/** 出厂预设名走 t()，自定义布局名原样返回。 */
export function resolveLayoutName(preset: { id: string; name: string }): string {
  if (isFactoryLayoutId(preset.id)) return t(LAYOUT_NAME_KEYS[preset.id]);
  if (hasI18nKey(preset.name)) return t(preset.name);
  return preset.name;
}

export function createCustomLayout(id: string, name: string): WorkspaceLayoutPreset {
  return {
    id,
    name,
    readonly: false,
    workspaces: {},
    floatingPanels: panelModes("docked", "docked", "docked"),
  };
}

export function stageWorkspaceJson(
  preset: WorkspaceLayoutPreset | undefined,
  stage: StageKey,
): Record<string, unknown> | null {
  const value = preset?.workspaces?.[stage];
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}
