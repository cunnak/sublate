/**
 * store.ts —— Keymap 的渲染层唯一状态源（useSyncExternalStore + 后端持久化）。
 * ---------------------------------------------------------------------------
 * 持久化只走 `app.desktop_prefs.get` / `put` 的 `keymap_preset` 与 `custom_keymaps`
 * （任务书 M4-3），绝不写 config.yaml、绝不写 localStorage 作为第二真源。
 * 后端不可用（浏览器直开 / 旧 sidecar 未注册）时保持在内存里生效，保证热键不至于
 * 因为后端没起就整个失灵——但下次启动会回到方案默认，这是有意的降级边界。
 */
import { useSyncExternalStore } from "react";

import { callRpc, hasDesktopBridge } from "../system/rpc";
import {
  applyRebind,
  buildKeymapRows,
  configFromPrefs,
  customKeymapsPayload,
  defaultKeymapConfig,
  detectConflicts,
  exportKeymapDocument,
  overridesFromBindings,
  parseKeymapDocument,
  resolveBindings,
  type ConflictReport,
  type KeymapConfig,
  type KeymapDocument,
  type KeymapOverrides,
  type KeymapRow,
} from "./engine";
import type { PresetBindings, PresetId } from "./presets";

export interface KeymapState {
  config: KeymapConfig;
  /** 最终生效映射（方案 + 覆盖）。 */
  bindings: PresetBindings;
  /** 同上下文冲突报告。 */
  conflicts: ConflictReport;
  /** 设置面板表格行。 */
  rows: KeymapRow[];
  /** 三套方案各自的覆盖（切方案不丢键位）。 */
  allOverrides: Partial<Record<PresetId, KeymapOverrides>>;
  /** 是否已从后端读到过真实偏好（false = 仍是默认值）。 */
  hydrated: boolean;
}

function derive(config: KeymapConfig, all: Partial<Record<PresetId, KeymapOverrides>>, hydrated: boolean): KeymapState {
  const bindings = resolveBindings(config);
  return {
    config,
    bindings,
    conflicts: detectConflicts(bindings),
    rows: buildKeymapRows(config),
    allOverrides: all,
    hydrated,
  };
}

let state: KeymapState = derive(defaultKeymapConfig(), {}, false);

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      /* 单个订阅失败不阻塞其余 UI */
    }
  }
}

function setState(next: KeymapState): void {
  state = next;
  emit();
}

export function getKeymapState(): KeymapState {
  return state;
}

export function subscribeKeymap(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useKeymap(): KeymapState {
  return useSyncExternalStore(subscribeKeymap, getKeymapState, getKeymapState);
}

/* --------------------------------------------------------------- 持久化 */

async function persist(config: KeymapConfig, all: Partial<Record<PresetId, KeymapOverrides>>): Promise<void> {
  if (!hasDesktopBridge()) return;
  try {
    await callRpc("app.desktop_prefs.put", {
      keymap_preset: config.preset,
      // 后端存 { presetId: overrides }；当前方案的覆盖永远在内，另外两套原样带回。
      custom_keymaps: customKeymapsPayload({ ...all, [config.preset]: config.overrides }),
    });
  } catch {
    /* 后端不可用：内存态继续生效，不阻断用户当前操作 */
  }
}

/** 启动时从后端读真实偏好；失败时保留默认值并把 hydrated 留成 false。 */
export async function hydrateKeymap(): Promise<void> {
  if (!hasDesktopBridge()) return;
  try {
    const prefs = await callRpc("app.desktop_prefs.get");
    const config = configFromPrefs(prefs.keymap_preset, prefs.custom_keymaps);
    const raw = prefs.custom_keymaps as Record<string, unknown> | undefined;
    const all: Partial<Record<PresetId, KeymapOverrides>> = {};
    if (raw && typeof raw === "object") {
      for (const preset of ["premiere", "resolve", "capcut"] as PresetId[]) {
        const slice = (raw as Record<string, unknown>)[preset];
        if (slice && typeof slice === "object" && !Array.isArray(slice)) {
          all[preset] = configFromPrefs(preset, { [preset]: slice }).overrides;
        }
      }
    }
    all[config.preset] = config.overrides;
    setState(derive(config, all, true));
  } catch {
    /* 旧 sidecar 未注册 app.desktop_prefs.get：沿用默认方案 */
  }
}

/* ------------------------------------------------------------- 变更入口 */

/** 一键切方案：保留各方案自己的覆盖，只换 basePreset。 */
export function setKeymapPreset(preset: PresetId): void {
  const all = { ...state.allOverrides, [state.config.preset]: state.config.overrides };
  const overrides = all[preset] ?? {};
  const config: KeymapConfig = { preset, overrides };
  setState(derive(config, { ...all, [preset]: overrides }, state.hydrated));
  void persist(config, all);
}

/**
 * 重绑单条命令；`replaceConflicts` 对应设置面板里的「确认覆盖」。
 *
 * 「覆盖 = 把对方解绑」这条语义**只有一个实现**：`engine.applyRebind`。
 * 早先这里是手写的两段逻辑（先写目标键、再按 `state.conflicts.byCommand` 找对手解绑），
 * 而 `byCommand` 描述的是**换绑前**的现状——目标命令此刻还挂在旧键上、压根不在任何
 * 冲突里 ⇒ 永远解绑不到真对手 ⇒「确认覆盖」之后两条命令一起挂在同一个键上，
 * 按键行为取决于遍历顺序。现在直接委托给 `applyRebind(..., replaceConflicts)`，
 * 它内部用 `conflictsForBinding` 做**候选映射**预检，语义与 UI 判冲突同源。
 */
export function rebindCommand(commandId: string, binding: string, replaceConflicts: boolean): void {
  const current = resolveBindings(state.config);
  const nextBindings = applyRebind(current, commandId, binding, replaceConflicts);
  const overrides = overridesFromBindings(state.config.preset, nextBindings);
  const config: KeymapConfig = { preset: state.config.preset, overrides };
  const all = { ...state.allOverrides, [state.config.preset]: overrides };
  setState(derive(config, all, state.hydrated));
  void persist(config, all);
}

/** 解除单条命令的绑定（等价于重绑到空串）。 */
export function unbindCommand(commandId: string): void {
  rebindCommand(commandId, "", false);
}

/** 一键还原当前方案的出厂默认（只清当前方案的覆盖）。 */
export function resetKeymapPreset(): void {
  const config: KeymapConfig = { preset: state.config.preset, overrides: {} };
  const all = { ...state.allOverrides };
  delete all[config.preset];
  setState(derive(config, all, state.hydrated));
  void persist(config, all);
}

/** 三套方案全部还原（设置面板的「还原全部默认」）。 */
export function resetAllKeymaps(): void {
  const config = defaultKeymapConfig();
  setState(derive(config, {}, state.hydrated));
  void persist(config, {});
}

/** 导出当前配置的 JSON 文本。 */
export function exportKeymapJson(): string {
  return exportKeymapDocument(state.config);
}

export type ImportResult =
  | { ok: true; warnings: string[]; document: KeymapDocument }
  | { ok: false; messageKey: string; detail: string };

/** 导入 JSON 文本；schema/冲突不合法时拒绝并原样带回原因给弹窗展示。 */
export function importKeymapJson(text: string): ImportResult {
  const parsed = parseKeymapDocument(text);
  if (!parsed.ok) {
    return { ok: false, messageKey: parsed.reasonKey, detail: parsed.detail };
  }
  const config: KeymapConfig = { preset: parsed.document.basePreset, overrides: parsed.document.overrides };
  const all = { ...state.allOverrides, [config.preset]: config.overrides };
  setState(derive(config, all, state.hydrated));
  void persist(config, all);
  return { ok: true, warnings: parsed.warnings, document: parsed.document };
}

/* ------------------------------------------------- 命令总线（执行侧） */

export type CommandRunner = (commandId: string) => void;

const runners = new Set<CommandRunner>();

/** 工作台注册命令执行器；返回卸载函数。命令面板与热键都经这里分发。 */
export function registerCommandRunner(runner: CommandRunner): () => void {
  runners.add(runner);
  return () => {
    runners.delete(runner);
  };
}

/** 执行一条命令。没人认领时静默返回 false（M4 只接通已有能力，不造空实现）。 */
export function runCommand(commandId: string): boolean {
  let handled = false;
  for (const runner of Array.from(runners)) {
    try {
      runner(commandId);
      handled = true;
    } catch {
      /* 单个执行器失败不阻塞其余 */
    }
  }
  return handled;
}

/** 取当前某条命令的组合键（命令面板 / 右键菜单角标用）。 */
export function currentBinding(commandId: string): string {
  return state.bindings[commandId] ?? "";
}

/** 仅供测试：把 store 复位成默认值（e2e 之间隔离状态）。 */
export function __resetKeymapForTests(): void {
  setState(derive(defaultKeymapConfig(), {}, false));
}
