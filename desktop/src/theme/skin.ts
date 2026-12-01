import type { LucideIcon } from "lucide-react";
import { Clapperboard, Monitor, Moon, Sun } from "lucide-react";

export type SkinChoice = "studio" | "ark" | "exhibition" | "system";

export interface SkinOption {
  value: SkinChoice;
  label: string;
  icon: LucideIcon;
}

export const SKIN_STORAGE_KEY = "wb.desktop.skin";

export const SKIN_OPTIONS: SkinOption[] = [
  { value: "studio", label: "Studio 演播室", icon: Clapperboard },
  { value: "ark", label: "Ark 暗影", icon: Moon },
  { value: "exhibition", label: "Exhibition 展陈", icon: Sun },
  { value: "system", label: "跟随系统", icon: Monitor },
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

export function applySkin(skin: SkinChoice): void {
  document.documentElement.dataset.skin = skin;
  try {
    window.localStorage.setItem(SKIN_STORAGE_KEY, skin);
  } catch {
    /* 本地存储不可用时仅应用当前会话 */
  }
}

export function bootstrapSkin(): void {
  applySkin(readStoredSkin());
}
