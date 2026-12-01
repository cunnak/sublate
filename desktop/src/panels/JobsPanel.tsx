/**
 * JobsPanel.tsx —— 任务中心（9 个分类 Tab）。
 * 分类与后端真实 job type 对齐：download / transcribe / subtitle / summary /
 * clip / merge / export / system。M3 只验证面板形态与尺寸稳定性，明细在 M5 接入。
 * 注意：每个 Tab 的正文结构完全相同，切换分类不得改变面板外框尺寸。
 */
import { useState, type ReactNode } from "react";

import { t, type I18nKey } from "../i18n";

interface JobTab {
  id: string;
  key: I18nKey;
}

export const JOB_TABS: JobTab[] = [
  { id: "all", key: "jobs.tab.all" },
  { id: "download", key: "jobs.tab.download" },
  { id: "transcribe", key: "jobs.tab.transcribe" },
  { id: "subtitle", key: "jobs.tab.subtitle" },
  { id: "summary", key: "jobs.tab.summary" },
  { id: "clip", key: "jobs.tab.clip" },
  { id: "merge", key: "jobs.tab.merge" },
  { id: "export", key: "jobs.tab.export" },
  { id: "system", key: "jobs.tab.system" },
];

export function JobsPanel(): ReactNode {
  const [tab, setTab] = useState<string>("all");
  return (
    <div className="wb-panel" data-panel="jobs">
      <div className="wb-tabs" role="tablist" aria-label={t("panel.jobs.title")} data-testid="jobs-tabs">
        {JOB_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            data-tab={item.id}
            className="wb-tabs__item"
            onClick={() => setTab(item.id)}
          >
            {t(item.key)}
          </button>
        ))}
      </div>
      <div className="wb-panel__body">
        <div className="wb-empty" data-testid="jobs-empty">
          <span className="wb-empty__title">{t("panel.empty.title")}</span>
          <span className="wb-empty__hint">{t("jobs.placeholder")}</span>
        </div>
      </div>
    </div>
  );
}
