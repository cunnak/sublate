/**
 * store.ts —— 布局预设的读写与 CRUD 守卫（D3.3）。
 * 持久化只走 app.desktop_prefs.get / put 的 active_layout + saved_layouts，
 * 绝不写 config.yaml；后端不可用时降级到 localStorage。
 */
import type { WorkspaceLayoutPreset } from "../../shared/ipc-contract";
import { t, type I18nKey } from "../i18n";
import { callRpc, hasDesktopBridge } from "../system/rpc";
import {
  DEFAULT_LAYOUT_ID,
  factoryLayoutPresets,
  isFactoryLayoutId,
  resolveLayoutName,
} from "./presets";

const FALLBACK_KEY = "wb.layouts.fallback";

export class LayoutError extends Error {
  readonly key: I18nKey;

  constructor(key: I18nKey) {
    super(t(key));
    this.name = "LayoutError";
    this.key = key;
  }
}

export interface LayoutSnapshot {
  presets: WorkspaceLayoutPreset[];
  activeId: string;
  offline: boolean;
}

function readFallback(): LayoutSnapshot | null {
  try {
    const raw = window.localStorage.getItem(FALLBACK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { presets?: unknown; activeId?: unknown };
    if (!Array.isArray(parsed.presets)) return null;
    return {
      presets: mergeWithFactory(parsed.presets),
      activeId: typeof parsed.activeId === "string" ? parsed.activeId : DEFAULT_LAYOUT_ID,
      offline: true,
    };
  } catch {
    return null;
  }
}

function writeFallback(presets: WorkspaceLayoutPreset[], activeId: string): void {
  try {
    window.localStorage.setItem(FALLBACK_KEY, JSON.stringify({ presets, activeId }));
  } catch {
    /* 本地存储不可用时仅当前会话生效 */
  }
}

/**
 * 旧布局兼容：D17.1 之前保存的预设可能带 `workspaces.publish`。
 * 发布能力已并入总结台，读到旧键时把它回落到 `workspaces.summary`
 * （summary 已有布局则不覆盖），并移除已不存在的 publish 键。
 */
function normalizeLegacyWorkspaces(preset: WorkspaceLayoutPreset): WorkspaceLayoutPreset {
  const workspaces = preset && typeof preset.workspaces === "object" && preset.workspaces ? preset.workspaces : null;
  if (!workspaces) return preset;
  const record = workspaces as Record<string, unknown>;
  if (!("publish" in record)) return preset;
  const next: Record<string, unknown> = { ...record };
  const legacyPublish = next.publish;
  delete next.publish;
  if (!next.summary && legacyPublish && typeof legacyPublish === "object") next.summary = legacyPublish;
  return { ...preset, workspaces: next as WorkspaceLayoutPreset["workspaces"] };
}

/** 出厂预设永远在场且排在最前，自定义布局按保存顺序追加。 */
export function mergeWithFactory(saved: unknown): WorkspaceLayoutPreset[] {
  const factory = factoryLayoutPresets();
  const list = Array.isArray(saved) ? (saved as WorkspaceLayoutPreset[]) : [];
  const custom = list
    .filter((item) => item && typeof item.id === "string" && !isFactoryLayoutId(item.id))
    .map((item) => normalizeLegacyWorkspaces(item));
  return [...factory, ...custom];
}

export async function loadLayouts(): Promise<LayoutSnapshot> {
  if (!hasDesktopBridge()) {
    return readFallback() ?? { presets: factoryLayoutPresets(), activeId: DEFAULT_LAYOUT_ID, offline: true };
  }
  try {
    const prefs = await callRpc("app.desktop_prefs.get");
    const activeId =
      typeof prefs.active_layout === "string" && prefs.active_layout ? prefs.active_layout : DEFAULT_LAYOUT_ID;
    return { presets: mergeWithFactory(prefs.saved_layouts), activeId, offline: false };
  } catch {
    return readFallback() ?? { presets: factoryLayoutPresets(), activeId: DEFAULT_LAYOUT_ID, offline: true };
  }
}

export async function persistLayouts(presets: WorkspaceLayoutPreset[], activeId: string): Promise<void> {
  const custom = presets.filter((item) => !isFactoryLayoutId(item.id));
  writeFallback(presets, activeId);
  if (!hasDesktopBridge()) return;
  try {
    await callRpc("app.desktop_prefs.put", { active_layout: activeId, saved_layouts: custom });
  } catch {
    /* 后端不可用时保留 localStorage 副本，下次启动仍可用 */
  }
}

export function assertWritable(presets: WorkspaceLayoutPreset[], id: string): void {
  const target = presets.find((item) => item.id === id);
  if (!target) return;
  if (isFactoryLayoutId(id) || target.readonly) throw new LayoutError("layout.error.readonly");
}

export function assertUniqueName(
  presets: WorkspaceLayoutPreset[],
  name: string,
  exceptId?: string,
): void {
  const trimmed = name.trim();
  if (!trimmed) throw new LayoutError("layout.error.empty");
  const clash = presets.some((item) => item.id !== exceptId && resolveLayoutName(item) === trimmed);
  if (clash) throw new LayoutError("layout.error.duplicate");
}

export function upsertLayout(
  presets: WorkspaceLayoutPreset[],
  preset: WorkspaceLayoutPreset,
): WorkspaceLayoutPreset[] {
  const index = presets.findIndex((item) => item.id === preset.id);
  if (index < 0) return [...presets, preset];
  const next = presets.slice();
  next[index] = preset;
  return next;
}

export function deleteLayout(presets: WorkspaceLayoutPreset[], id: string): WorkspaceLayoutPreset[] {
  assertWritable(presets, id);
  return presets.filter((item) => item.id !== id);
}

export function renameLayout(
  presets: WorkspaceLayoutPreset[],
  id: string,
  name: string,
): WorkspaceLayoutPreset[] {
  assertWritable(presets, id);
  assertUniqueName(presets, name, id);
  return presets.map((item) => (item.id === id ? { ...item, name: name.trim() } : item));
}

export function nextCustomLayoutId(): string {
  return "custom-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 1e4).toString(36);
}
