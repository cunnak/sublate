import type { I18nKey } from "./zh-CN";
import { enUSShell } from "./en-US-shell";
import { enUSPages } from "./en-US-pages";
import { enUSPhase3 } from "./en-US-phase3";

export const enUS: Record<I18nKey, string> = {
  ...enUSShell,
  ...enUSPages,
  ...enUSPhase3,
};
