import type { LucideIcon } from "lucide-react";
import { Clapperboard, Monitor, Moon, Sun } from "lucide-react";

import type { I18nKey } from "../i18n";

export type SkinChoice = "studio" | "ark" | "exhibition" | "system";

export interface SkinOption {
  value: SkinChoice;
  labelKey: I18nKey;
  icon: LucideIcon;
}

export const SKIN_STORAGE_KEY = "wb.desktop.skin";

export const SKIN_OPTIONS: SkinOption[] = [
  { value: "studio", labelKey: "settings.skin.studio", icon: Clapperboard },
  { value: "ark", labelKey: "settings.skin.ark", icon: Moon },
  { value: "exhibition", labelKey: "settings.skin.exhibition", icon: Sun },
  { value: "system", labelKey: "settings.skin.system", icon: Monitor },
];

export function isSkinChoice(value: string | null | undefined): value is SkinChoice {
  return value === "studio" || value === "ark" || value === "exhibition" || value === "system";
}

export function readStoredSkin(): SkinChoice {
  try {
    const stored = window.localStorage.getItem(SKIN_STORAGE_KEY);
    if (isSkinChoice(stored)) return stored;
  } catch {
    /* 本地存储不可用时使用默认皮肤 */
  }
  return "studio";
}

type SkinListener = (skin: SkinChoice) => void;

const skinListeners = new Set<SkinListener>();

/** 皮肤应用后的同步订阅（标题栏主题等外壳层跟随刷新）。 */
export function subscribeSkin(listener: SkinListener): () => void {
  skinListeners.add(listener);
  return () => {
    skinListeners.delete(listener);
  };
}

export function applySkin(skin: SkinChoice): void {
  document.documentElement.dataset.skin = skin;
  try {
    window.localStorage.setItem(SKIN_STORAGE_KEY, skin);
  } catch {
    /* 本地存储不可用时仅应用当前会话 */
  }
  for (const listener of Array.from(skinListeners)) {
    try {
      listener(skin);
    } catch {
      /* 单个订阅失败不影响其它外壳刷新 */
    }
  }
}

export function bootstrapSkin(): void {
  applySkin(readStoredSkin());
}
