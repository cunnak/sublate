/**
 * pages/summary/jobbar.tsx —— 运行中任务的阶段条。
 * ---------------------------------------------------------------------------
 * 页面重开 / 切项目时靠它把还在跑的任务重新接回来；点「重新连接」会重跑
 * job.list，把界面上那份过期快照换成后端当前状态。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";

export function SummaryJobBar({
  stage,
  onReconnect,
}: {
  stage: string;
  onReconnect: () => void;
}): ReactNode {
  return (
    <div className="wb-summary-jobbar" data-testid="summary-jobbar">
      <span className="wb-summary-jobbar__stage" data-testid="summary-job-stage">
        {t("summary.job.stage", { stage: stage.trim() || t("summary.job.stageQueued") })}
      </span>
      <span className="wb-summary-jobbar__actions">
        <button type="button" className="wb-button wb-button--ghost" data-testid="summary-job-reconnect" onClick={onReconnect}>
          {t("summary.job.reconnect")}
        </button>
      </span>
    </div>
  );
}
