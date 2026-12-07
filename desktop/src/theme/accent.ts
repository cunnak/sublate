/**
 * accent.ts —— 用户自定义程序强调色（调色板）状态与样式注入。
 * ---------------------------------------------------------------------------
 * 遵守 check_colors.py 零硬编码色值约束：本文件不包含任何 #RRGGBB / rgb() 字面量。
 * 预设色值全部定义在 styles/tokens.css（--palette-*），运行时通过 getComputedStyle 读取；
 * 派生悬停态、选中底色与焦点环全部通过 CSS color-mix() 计算。
 */
import { useSyncExternalStore } from "react";

import type { I18nKey } from "../i18n";

export interface AccentPreset {
  id: string;
  cssVar: string;
  labelKey: I18nKey;
}

export const ACCENT_STORAGE_KEY = "wb.desktop.accent";

export const ACCENT_PRESETS: readonly AccentPreset[] = [
  { id: "studio", cssVar: "--palette-studio", labelKey: "theme.accent.preset.studio" },
  { id: "crimson", cssVar: "--palette-crimson", labelKey: "theme.accent.preset.crimson" },
  { id: "ark", cssVar: "--palette-ark", labelKey: "theme.accent.preset.ark" },
  { id: "ember", cssVar: "--palette-ember", labelKey: "theme.accent.preset.ember" },
  { id: "olive", cssVar: "--palette-olive", labelKey: "theme.accent.preset.olive" },
  { id: "indigo", cssVar: "--palette-indigo", labelKey: "theme.accent.preset.indigo" },
  { id: "teal", cssVar: "--palette-teal", labelKey: "theme.accent.preset.teal" },
  { id: "silver", cssVar: "--palette-silver", labelKey: "theme.accent.preset.silver" },
];

const HEX6_PATTERN = /^#[0-9a-fA-F]{6}$/;

type AccentListener = (accent: string | null) => void;

const accentListeners = new Set<AccentListener>();
let currentAccent: string | null = null;

export function normalizeAccentHex(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!HEX6_PATTERN.test(trimmed)) return null;
  return trimmed.toUpperCase();
}

export function parseCssColorToRgb(raw: string): [number, number, number] | null {
  const value = raw.trim();
  if (HEX6_PATTERN.test(value)) {
    const num = Number.parseInt(value.slice(1), 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  }
  const nums = value.match(/\d+/g);
  if (nums && nums.length >= 3) {
    return [
      Math.max(0, Math.min(255, Number.parseInt(nums[0], 10))),
      Math.max(0, Math.min(255, Number.parseInt(nums[1], 10))),
      Math.max(0, Math.min(255, Number.parseInt(nums[2], 10))),
    ];
  }
  return null;
}

export function rgbToHex(rgb: [number, number, number]): string {
  const [r, g, b] = rgb;
  const hex = [r, g, b].map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0")).join("");
  return `#${hex.toUpperCase()}`;
}

function isBrightRgb(rgb: [number, number, number]): boolean {
  const [r, g, b] = rgb.map((channel) => {
    const norm = channel / 255;
    return norm <= 0.03928 ? norm / 12.92 : Math.pow((norm + 0.055) / 1.055, 2.4);
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.42;
}

export function readCssVarColorHex(cssVar: string): string | null {
  if (typeof document === "undefined" || !document.documentElement) return null;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(cssVar).trim();
  const rgb = parseCssColorToRgb(raw);
  return rgb ? rgbToHex(rgb) : null;
}

export function readEffectiveAccentHex(): string {
  if (currentAccent) return currentAccent;
  return readCssVarColorHex("--accent") ?? "";
}

export function readStoredAccent(): string | null {
  try {
    return normalizeAccentHex(window.localStorage.getItem(ACCENT_STORAGE_KEY));
  } catch {
    return null;
  }
}

function applyAccentCss(hex: string | null): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  const root = document.documentElement;
  if (!hex) {
    root.style.removeProperty("--accent");
    root.style.removeProperty("--accent-hover");
    root.style.removeProperty("--on-accent");
    root.style.removeProperty("--active-wash");
    root.style.removeProperty("--focus-ring");
    delete root.dataset.customAccent;
    return;
  }
  const rgb = parseCssColorToRgb(hex);
  const bright = rgb ? isBrightRgb(rgb) : false;
  root.style.setProperty("--accent", hex);
  root.style.setProperty("--accent-hover", "color-mix(in srgb, var(--accent) 84%, var(--text))");
  root.style.setProperty("--on-accent", bright ? "var(--ink-dark)" : "var(--ink-light)");
  root.style.setProperty("--active-wash", "color-mix(in srgb, var(--accent) 16%, transparent)");
  root.style.setProperty("--focus-ring", "color-mix(in srgb, var(--accent) 72%, transparent)");
  root.dataset.customAccent = "on";
}

function emitAccent(): void {
  for (const listener of Array.from(accentListeners)) {
    try {
      listener(currentAccent);
    } catch {
      /* 单个订阅失败不影响其它外壳刷新 */
    }
  }
}

export function setAccentPreference(hex: string | null): void {
  const normalized = normalizeAccentHex(hex);
  currentAccent = normalized;
  applyAccentCss(normalized);
  try {
    if (normalized) {
      window.localStorage.setItem(ACCENT_STORAGE_KEY, normalized);
    } else {
      window.localStorage.removeItem(ACCENT_STORAGE_KEY);
    }
  } catch {
    /* 本地存储不可用时仅在当前会话生效 */
  }
  emitAccent();
}

export function getAccentPreference(): string | null {
  return currentAccent;
}

export function subscribeAccent(listener: AccentListener): () => void {
  accentListeners.add(listener);
  return () => {
    accentListeners.delete(listener);
  };
}

export function useAccentPreference(): string | null {
  return useSyncExternalStore(
    (onStoreChange) => subscribeAccent(() => onStoreChange()),
    getAccentPreference,
    getAccentPreference,
  );
}

export function bootstrapAccent(): void {
  currentAccent = readStoredAccent();
  applyAccentCss(currentAccent);
}
