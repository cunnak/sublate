/**
 * 标题栏主题同步：颜色唯一来源是 tokens.css 应用在 :root 上的 computed style。
 * 每次皮肤切换、系统深浅变化、Mica 开关变化后推送主进程 setTitleBarOverlay。
 */
import type { SkinName } from "../../shared/ipc-contract";
import { getDesktopShell } from "../system/shell-bridge";
import { subscribeSkin } from "./skin";

export const TITLEBAR_HEIGHT = 38;

export interface TitleBarThemeProof {
  color: string;
  symbolColor: string;
  windowBackground: string;
}

export function readTitleBarTheme(): TitleBarThemeProof {
  const styles = getComputedStyle(document.documentElement);
  const micaOn = document.documentElement.dataset.mica === "on";
  return {
    color: (micaOn ? styles.getPropertyValue("--shell-bg-mica") : styles.getPropertyValue("--bg")).trim(),
    symbolColor: styles.getPropertyValue("--text").trim(),
    windowBackground: (micaOn ? styles.getPropertyValue("--window-bg-mica") : styles.getPropertyValue("--bg")).trim(),
  };
}

export function syncTitleBarTheme(): void {
  const { color, symbolColor, windowBackground } = readTitleBarTheme();
  if (!color || !symbolColor || !windowBackground) return;
  const shell = getDesktopShell();
  if (!shell?.setTitleBarTheme) return;
  const backgroundMaterial = document.documentElement.dataset.mica === "on" ? "mica" : "none";
  const rawSkin = document.documentElement.dataset.skin;
  const skin: SkinName | undefined =
    rawSkin === "studio" || rawSkin === "ark" || rawSkin === "exhibition" || rawSkin === "system"
      ? rawSkin
      : undefined;
  try {
    const result = shell.setTitleBarTheme({
      color,
      symbolColor,
      height: TITLEBAR_HEIGHT,
      backgroundMaterial,
      windowBackground,
      ...(skin ? { skin } : {}),
    });
    void result.catch(() => undefined);
  } catch {
    /* 旧 preload 缺少 setTitleBarTheme 时保持页面内标题栏 */
  }
}

/**
 * 启动监听：皮肤变化、系统深浅变化、主进程 nativeTheme 通知都会重推主题。
 * 返回清理函数，供测试或热更新使用。
 */
export function initTitleBarTheme(): () => void {
  const cleanups: Array<() => void> = [];

  cleanups.push(subscribeSkin(() => syncTitleBarTheme()));

  if (typeof window.matchMedia === "function") {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (): void => syncTitleBarTheme();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      cleanups.push(() => media.removeEventListener("change", onChange));
    }
  }

  const shell = getDesktopShell();
  if (shell?.onNativeThemeUpdated) {
    try {
      const off = shell.onNativeThemeUpdated(() => syncTitleBarTheme());
      if (typeof off === "function") cleanups.push(off);
    } catch {
      /* 旧 preload 没有该订阅 */
    }
  }

  syncTitleBarTheme();

  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        /* 清理失败不影响再次初始化 */
      }
    }
  };
}
