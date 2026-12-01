/**
 * HistoryPanel.tsx —— 历史记录栈（实体在 M5 落地，M3 只给容器）。
 */
import type { ReactNode } from "react";

import { t } from "../i18n";

export function HistoryPanel(): ReactNode {
  return (
    <div className="wb-panel" data-panel="history">
      <div className="wb-panel__body">
        <div className="wb-empty" data-testid="history-empty">
          <span className="wb-empty__title">{t("history.empty")}</span>
          <span className="wb-empty__hint">{t("history.placeholder")}</span>
        </div>
      </div>
    </div>
  );
}
