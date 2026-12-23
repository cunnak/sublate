/**
 * 桌面外壳偏好（皮肤 / Mica / 提示音三档）的渲染层唯一状态源。
 * 持久化走 app.desktop_prefs.get / put；旧 sidecar 未注册时降级到 localStorage。
 */
import { useSyncExternalStore } from "react";

import type { DesktopPrefs } from "../../shared/ipc-contract";
import { normalizeLocale, setLocale, type LocaleCode } from "../i18n";
import { applySkin, isSkinChoice, readStoredSkin, type SkinChoice } from "../theme/skin";
import { syncTitleBarTheme } from "../theme/titlebar-theme";
import { callSilently } from "./shell-bridge";

export type SoundMode = "all" | "background" | "muted";
export type SoundStyle = "chime" | "marimba" | "tap";
export type MotionPreset = "crisp" | "balanced" | "bouncy";

export const MOTION_PRESETS: readonly MotionPreset[] = ["crisp", "balanced", "bouncy"];

export function isMotionPreset(value: unknown): value is MotionPreset {
  return value === "crisp" || value === "balanced" || value === "bouncy";
}

export interface DesktopShellPrefs {
  skin: SkinChoice;
  micaEnabled: boolean;
  soundMode: SoundMode;
  soundStyle: SoundStyle;
  /** 界面语言：初值取本地存储，首帧就按它渲染；后端水合只在用户没手动改过时才覆盖。 */
  language: LocaleCode;
  /** Batch 4B：启动后自动检查更新（默认开启；与关于页更新卡、设置页通知页签共用）。 */
  autoCheckUpdates: boolean;
  /** Batch 1 动效手感预设：仅本地持久化，不发往后端 app.desktop_prefs.put（strict=True）。 */
  motionPreset: MotionPreset;
  /** 减弱动效开关：仅本地持久化，同步写 data-motion 与 data-reduce-motion。 */
  reducedMotion: boolean;
}

const MICA_STORAGE_KEY = "wb.desktop.mica";
const SOUND_STORAGE_KEY = "wb.desktop.sound";
const SOUND_STYLE_STORAGE_KEY = "wb.desktop.soundStyle";
const LANGUAGE_STORAGE_KEY = "wb.desktop.language";
const AUTO_CHECK_STORAGE_KEY = "wb.desktop.autoCheckUpdates";
const MOTION_PRESET_STORAGE_KEY = "wb.desktop.motionPreset";
const REDUCED_MOTION_STORAGE_KEY = "wb.desktop.reduced-motion";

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

function readStoredSoundStyle(): SoundStyle {
  try {
    const stored = window.localStorage.getItem(SOUND_STYLE_STORAGE_KEY);
    if (stored === "chime" || stored === "marimba" || stored === "tap") return stored;
  } catch {
    /* 本地存储不可用时使用默认音色 */
  }
  return "chime";
}

/** 自动检查开关只存 on / off；读不到或读脏一律按默认开启。 */
function readStoredAutoCheckUpdates(): boolean {
  try {
    return window.localStorage.getItem(AUTO_CHECK_STORAGE_KEY) !== "off";
  } catch {
    /* 本地存储不可用时使用默认档 */
  }
  return true;
}

function readStoredLanguage(): LocaleCode {
  try {
    const normalized = normalizeLocale(window.localStorage.getItem(LANGUAGE_STORAGE_KEY));
    if (normalized) return normalized;
  } catch {
    /* 本地存储不可用时使用默认语言 */
  }
  return "zh-CN";
}

function readStoredMotionPreset(): MotionPreset {
  try {
    const stored = window.localStorage.getItem(MOTION_PRESET_STORAGE_KEY);
    if (isMotionPreset(stored)) return stored;
  } catch {
    /* 本地存储不可用时使用默认预设 */
  }
  return "balanced";
}

function readStoredReducedMotion(): boolean {
  try {
    return window.localStorage.getItem(REDUCED_MOTION_STORAGE_KEY) === "on";
  } catch {
    /* 本地存储不可用时使用默认关闭 */
  }
  return false;
}

let state: DesktopShellPrefs = {
  skin: readStoredSkin(),
  micaEnabled: readStoredMica(),
  soundMode: readStoredSound(),
  soundStyle: readStoredSoundStyle(),
  language: readStoredLanguage(),
  autoCheckUpdates: readStoredAutoCheckUpdates(),
  motionPreset: readStoredMotionPreset(),
  reducedMotion: readStoredReducedMotion(),
};

let skinTouched = false;
let languageTouched = false;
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
  if (typeof document === "undefined" || !document.documentElement) return;
  document.documentElement.dataset.mica = enabled ? "on" : "off";
}

export function applyMotionAttributes(preset: MotionPreset, reduced: boolean): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  document.documentElement.dataset.motionPreset = preset;
  document.documentElement.dataset.motion = reduced ? "reduced" : "full";
  document.documentElement.dataset.reduceMotion = reduced ? "true" : "false";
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

/** 首帧前应用 data-mica、动效预设 / 减弱动效与界面语言，避免闪烁与首帧跳变。 */
export function bootstrapDesktopShell(): void {
  applyMicaAttribute(state.micaEnabled);
  applyMotionAttributes(state.motionPreset, state.reducedMotion);
  setLocale(state.language);
}

/** 切换动效手感预设（仅本地持久化，避免向 strict=True 后端发送未知字段）。 */
export function setMotionPreset(preset: MotionPreset): void {
  if (!isMotionPreset(preset)) return;
  state = { ...state, motionPreset: preset };
  applyMotionAttributes(state.motionPreset, state.reducedMotion);
  try {
    window.localStorage.setItem(MOTION_PRESET_STORAGE_KEY, preset);
  } catch {
    /* 仅当前会话生效 */
  }
  emit();
}

/** 切换减弱动效开关（仅本地持久化，同步写 data-motion 与 data-reduce-motion）。 */
export function setReducedMotion(reduced: boolean): void {
  state = { ...state, reducedMotion: reduced };
  applyMotionAttributes(state.motionPreset, state.reducedMotion);
  try {
    window.localStorage.setItem(REDUCED_MOTION_STORAGE_KEY, reduced ? "on" : "off");
  } catch {
    /* 仅当前会话生效 */
  }
  emit();
}

/**
 * 切换界面语言：立即热切换（React 重绘 + <html lang> + 主进程），可选落盘。
 *
 * persist=true 时走 app.desktop_prefs.put；S2 后端会把它双向镜像到 app.language，
 * 所以这里不需要再写一次 app.settings.put。
 */
export function setLanguagePreference(lang: LocaleCode, persist = true): void {
  languageTouched = true;
  state = { ...state, language: lang };
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, lang);
  } catch {
    /* 仅当前会话生效 */
  }
  setLocale(lang);
  emit();
  if (persist) {
    callSilently(() => window.wbDesktop.rpc("app.desktop_prefs.put", { language: lang }));
  }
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

export function setSoundStyle(style: SoundStyle): void {
  state = { ...state, soundStyle: style };
  try {
    window.localStorage.setItem(SOUND_STYLE_STORAGE_KEY, style);
  } catch {
    /* 仅当前会话生效 */
  }
  emit();
}

/**
 * 切换「启动时自动检查更新」：先改本地状态与 localStorage，再同步后端偏好与主进程更新器。
 * persist=false 时只改当前会话（与其它偏好同一套语义）。
 */
export function setAutoCheckUpdates(enabled: boolean, persist = true): void {
  state = { ...state, autoCheckUpdates: enabled };
  try {
    window.localStorage.setItem(AUTO_CHECK_STORAGE_KEY, enabled ? "on" : "off");
  } catch {
    /* 仅当前会话生效 */
  }
  emit();
  if (persist) {
    callSilently(() => window.wbDesktop.rpc("app.desktop_prefs.put", { auto_check_updates: enabled }));
    callSilently(() => window.wbDesktop?.updater?.setAutoCheck?.(enabled));
  }
}

/** 启动时读取后端偏好；失败时保留 bootstrap 的本地值。 */
export async function hydrateDesktopShellPrefs(): Promise<void> {
  applyMicaAttribute(state.micaEnabled);
  applyMotionAttributes(state.motionPreset, state.reducedMotion);
  const bridge = window.wbDesktop;
  if (!bridge?.rpc) return;
  /** desktop_prefs 已经给过合法语言时就不必再问一次 app.info（那发是冗余 RPC）。 */
  let prefLanguage: LocaleCode | null = null;
  try {
    const prefs: DesktopPrefs = await bridge.rpc("app.desktop_prefs.get");
    const next: DesktopShellPrefs = { ...state };
    if (isSkinChoice(prefs.skin)) next.skin = prefs.skin;
    if (typeof prefs.mica_enabled === "boolean") next.micaEnabled = prefs.mica_enabled;
    if (isSoundMode(prefs.sound_mode)) next.soundMode = prefs.sound_mode;
    if (typeof prefs.auto_check_updates === "boolean") {
      next.autoCheckUpdates = prefs.auto_check_updates;
      try {
        window.localStorage.setItem(AUTO_CHECK_STORAGE_KEY, prefs.auto_check_updates ? "on" : "off");
      } catch {
        /* 仅当前会话生效 */
      }
    }
    prefLanguage = normalizeLocale(prefs.language);
    if (prefLanguage) next.language = prefLanguage;
    state = next;
    applyMicaAttribute(state.micaEnabled);
    if (!skinTouched && isSkinChoice(prefs.skin)) applySkin(state.skin);
    if (!languageTouched) setLocale(state.language);
    emit();
    syncTitleBarTheme();
  } catch {
    /* M2 sidecar 尚未注册 app.desktop_prefs.get 时使用本地回退 */
  }

  // 旧后端没有 desktop_prefs.language（或那次 RPC 直接失败）时才退到 app.info.language；
  // 读不到就保持本地值。
  if (languageTouched || prefLanguage) return;
  try {
    const info = (await bridge.rpc("app.info")) as { language?: unknown } | null;
    const infoLanguage = normalizeLocale(info?.language);
    if (!infoLanguage || infoLanguage === state.language) return;
    state = { ...state, language: infoLanguage };
    setLocale(state.language);
    emit();
  } catch {
    /* app.info 读不到时保持本地语言 */
  }
}
