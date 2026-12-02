/**
 * summary-mode.tsx —— 总结台双模式的状态提升。
 * 切换控件在阶段头部（顶部），业务页只消费；这样两个入口不会各存一份状态。
 */
import { createContext, useContext } from "react";

import { t } from "../i18n";

export type SummaryMode = "project" | "light";

interface SummaryModeState {
  mode: SummaryMode;
  setMode: (mode: SummaryMode) => void;
}

const SummaryModeContext = createContext<SummaryModeState | null>(null);

export const SummaryModeProvider = SummaryModeContext.Provider;

export function useSummaryMode(): SummaryModeState {
  const value = useContext(SummaryModeContext);
  if (!value) throw new Error(t("summary.mode.providerMissing"));
  return value;
}
