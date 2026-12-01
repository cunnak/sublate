/**
 * PanelBody.tsx —— 按面板 id 分发正文。主窗停靠、主窗浮动、Popout 副窗共用。
 */
import type { ReactNode } from "react";

import { ExportQueuePanel } from "./ExportQueuePanel";
import { HistoryPanel } from "./HistoryPanel";
import { JobsPanel } from "./JobsPanel";
import type { PanelId } from "./types";

export function PanelBody({ panel }: { panel: PanelId }): ReactNode {
  if (panel === "jobs") return <JobsPanel />;
  if (panel === "history") return <HistoryPanel />;
  return <ExportQueuePanel />;
}
