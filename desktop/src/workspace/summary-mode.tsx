/**
 * summary-mode.tsx —— 总结台双模式与项目总结二级视图的状态提升。
 * 切换控件在阶段头部/总结台内（顶部），业务页只消费；这样两个入口不会各存一份状态。
 */
import { createContext, useContext } from "react";

import { t } from "../i18n";

export type SummaryMode = "project" | "light" | "collection";

/** 项目总结内的二级视图：总结草稿 / 发布到 B 站（原独立发布台并入这里）。 */
export type SummaryProjectView = "draft" | "publish";

export interface SummaryModeState {
  mode: SummaryMode;
  setMode: (mode: SummaryMode) => void;
  projectView: SummaryProjectView;
  setProjectView: (view: SummaryProjectView) => void;
}

const SummaryModeContext = createContext<SummaryModeState | null>(null);

export const SummaryModeProvider = SummaryModeContext.Provider;

export function useSummaryMode(): SummaryModeState {
  const value = useContext(SummaryModeContext);
  if (!value) throw new Error(t("summary.mode.providerMissing"));
  return value;
}
