/**
 * 桌面外壳偏好（皮肤 / Mica / 提示音三档）的渲染层唯一状态源。
 * 持久化走 app.desktop_prefs.get / put；旧 sidecar 未注册时降级到 localStorage。
 */
import { useSyncExternalStore } from "react";

import type { DesktopPrefs } from "../../shared/ipc-contract";
import { applySkin, isSkinChoice, readStoredSkin, type SkinChoice } from "../theme/skin";
import { syncTitleBarTheme } from "../theme/titlebar-theme";
import { callSilently } from "./shell-bridge";

export type SoundMode = "all" | "background" | "muted";

export interface DesktopShellPrefs {
  skin: SkinChoice;
  micaEnabled: boolean;
  soundMode: SoundMode;
}

const MICA_STORAGE_KEY = "wb.desktop.mica";
const SOUND_STORAGE_KEY = "wb.desktop.sound";

function readStoredMica(): boolean {
  try {
    return window.localStorage.getItem(MICA_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

function readStoredSound(): SoundMode {
  try {
    const stored = window.localStorage.getItem(SOUND_STORAGE_KEY);
    if (stored === "all" || stored === "background" || stored === "muted") return stored;
  } catch {
    /* 本地存储不可用时使用默认档 */
  }
  return "all";
}

function isSoundMode(value: unknown): value is SoundMode {
  return value === "all" || value === "background" || value === "muted";
}

let state: DesktopShellPrefs = {
  skin: readStoredSkin(),
  micaEnabled: readStoredMica(),
  soundMode: readStoredSound(),
};

let skinTouched = false;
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

function applyMicaAttribute(enabled: boolean): void {
  document.documentElement.dataset.mica = enabled ? "on" : "off";
}

export function getDesktopShellPrefs(): DesktopShellPrefs {
  return state;
}

export function subscribeDesktopShellPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDesktopShellPrefs(): DesktopShellPrefs {
  return useSyncExternalStore(subscribeDesktopShellPrefs, getDesktopShellPrefs, getDesktopShellPrefs);
}

/** 首帧前应用 data-mica，避免浅色闪烁；皮肤由 bootstrapSkin 处理。 */
export function bootstrapDesktopShell(): void {
  applyMicaAttribute(state.micaEnabled);
}

export function setSkinPreference(skin: SkinChoice, persist = true): void {
  skinTouched = true;
  state = { ...state, skin };
  applySkin(skin);
  emit();
  if (persist) {
    callSilently(() => window.wbDesktop.rpc("app.desktop_prefs.put", { skin }));
  }
}

export function setMicaEnabled(enabled: boolean, persist = true): void {
  state = { ...state, micaEnabled: enabled };
  applyMicaAttribute(enabled);
  try {
    window.localStorage.setItem(MICA_STORAGE_KEY, enabled ? "on" : "off");
  } catch {
    /* 仅当前会话生效 */
  }
  emit();
  syncTitleBarTheme();
  if (persist) {
    callSilently(() => window.wbDesktop.rpc("app.desktop_prefs.put", { mica_enabled: enabled }));
  }
}

export function setSoundMode(mode: SoundMode, persist = true): void {
  state = { ...state, soundMode: mode };
  try {
    window.localStorage.setItem(SOUND_STORAGE_KEY, mode);
  } catch {
    /* 仅当前会话生效 */
  }
  emit();
  if (persist) {
    callSilently(() => window.wbDesktop.rpc("app.desktop_prefs.put", { sound_mode: mode }));
  }
}

/** 启动时读取后端偏好；失败时保留 bootstrap 的本地值。 */
export async function hydrateDesktopShellPrefs(): Promise<void> {
  applyMicaAttribute(state.micaEnabled);
  const bridge = window.wbDesktop;
  if (!bridge?.rpc) return;
  try {
    const prefs: DesktopPrefs = await bridge.rpc("app.desktop_prefs.get");
    const next: DesktopShellPrefs = { ...state };
    if (isSkinChoice(prefs.skin)) next.skin = prefs.skin;
    if (typeof prefs.mica_enabled === "boolean") next.micaEnabled = prefs.mica_enabled;
    if (isSoundMode(prefs.sound_mode)) next.soundMode = prefs.sound_mode;
    state = next;
    applyMicaAttribute(state.micaEnabled);
    if (!skinTouched && isSkinChoice(prefs.skin)) applySkin(state.skin);
    emit();
    syncTitleBarTheme();
  } catch {
    /* M2 sidecar 尚未注册 app.desktop_prefs.get 时使用本地回退 */
  }
}
