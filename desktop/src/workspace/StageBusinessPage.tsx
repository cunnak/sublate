/**
 * StageBusinessPage.tsx —— 阶段 → 业务页映射（M6-1）。
 * StageWorkspace 默认展示业务页；Dockview 布局作为高级自定义视图保留。
 */
import type { ReactNode } from "react";

import type { StageKey } from "../../shared/ipc-contract";
import { CapturePage } from "../pages/CapturePage";
import { LibraryPage } from "../pages/LibraryPage";
import { SubtitlePage } from "../pages/SubtitlePage";
import { SummaryPage } from "../pages/SummaryPage";
import { ClipPage } from "../pages/ClipPage";
import { MergePage } from "../pages/MergePage";
import { PublishPage } from "../pages/PublishPage";

export function StageBusinessPage({ stage }: { stage: StageKey }): ReactNode {
  switch (stage) {
    case "capture": return <CapturePage />;
    case "library": return <LibraryPage />;
    case "subtitle": return <SubtitlePage />;
    case "summary": return <SummaryPage />;
    case "clip": return <ClipPage />;
    case "merge": return <MergePage />;
    case "publish": return <PublishPage />;
    default: return null;
  }
}
