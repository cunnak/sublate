/**
 * ExportQueuePanel.tsx —— 导出渲染队列（实体在 M5 落地，M3 只给容器）。
 */
import type { ReactNode } from "react";

import { t } from "../i18n";

export function ExportQueuePanel(): ReactNode {
  return (
    <div className="wb-panel" data-panel="exportQueue">
      <div className="wb-panel__body">
        <div className="wb-empty" data-testid="export-queue-empty">
          <span className="wb-empty__title">{t("exportQueue.empty")}</span>
          <span className="wb-empty__hint">{t("exportQueue.placeholder")}</span>
        </div>
      </div>
    </div>
  );
}
