/**
 * StageBusinessPage.tsx —— 阶段 → 业务页映射（M6-1 / D17.1 6 阶段收口）。
 * StageWorkspace 默认展示业务页；Dockview 布局作为高级自定义视图保留。
 * 历史 `publish` 阶段（旧布局/持久化状态）统一归一到 summary：发布能力已并入总结台。
 */
import type { ReactNode } from "react";

import type { StageKey } from "../../shared/ipc-contract";
import { CapturePage } from "../pages/CapturePage";
import { LibraryPage } from "../pages/LibraryPage";
import { SubtitlePage } from "../pages/SubtitlePage";
import { SummaryPage } from "../pages/SummaryPage";
import { ClipPage } from "../pages/ClipPage";
import { MergePage } from "../pages/MergePage";
import { normalizeStageKey } from "./stages";

export function StageBusinessPage({ stage }: { stage: StageKey }): ReactNode {
  switch (normalizeStageKey(stage)) {
    case "capture": return <CapturePage />;
    case "library": return <LibraryPage />;
    case "subtitle": return <SubtitlePage />;
    case "summary": return <SummaryPage />;
    case "clip": return <ClipPage />;
    case "merge": return <MergePage />;
    default: return null;
  }
}
