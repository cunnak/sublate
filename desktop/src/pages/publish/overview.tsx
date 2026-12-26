/**
 * pages/publish/overview.tsx —— 稿件概览条与字数统计。
 * ---------------------------------------------------------------------------
 * 旧版顶上一块 tags / description / cover / parts 读的是后端**从来不返回**的字段，
 * 恒为空却占着一整条；换成这里的后端真实状态：草稿状态、绑定视频、来源总结版本、
 * 标题与正文字数（含上限）。
 */
import type { ReactNode } from "react";

import { hasI18nKey, t } from "../../i18n";
import { StatusPill } from "../business-shared";

export function PublishStatusBar({
  statusText,
  tone,
  dirty,
  actions,
  children,
}: {
  statusText: string;
  tone: "ok" | "warn" | "danger" | "muted";
  dirty: boolean;
  /** 右侧动作区（可选）。 */
  actions?: ReactNode;
  /** Batch C · C4：概览字段与瞬时提示并进同一条状态条，不再各占一行。 */
  children?: ReactNode;
}): ReactNode {
  return (
    <div className="wb-publish-statusbar" data-testid="publish-statusbar">
      <StatusPill tone={tone}>{t("publish.draft.statusBar", { status: statusText })}</StatusPill>
      {dirty ? (
        <span className="wb-publish-statusbar__dirty" data-testid="publish-statusbar-dirty">
          {t("publish.draft.dirty")}
        </span>
      ) : null}
      {children}
      {actions ? <span className="wb-publish-statusbar__actions">{actions}</span> : null}
    </div>
  );
}

export function PublishOverview({
  bvid,
  aid,
  summaryVersion,
}: {
  bvid: string;
  aid: string;
  summaryVersion: number;
}): ReactNode {
  const videoText = bvid || aid ? (bvid || "-") + (aid ? " / av" + aid : "") : "-";
  // preview 还没回来 / 后端没给版本号时不许编一个 v1 出来。
  const versionText = summaryVersion > 0 ? "v" + summaryVersion : "—";
  return (
    <dl className="wb-publish-overview" data-testid="publish-overview">
      <div className="wb-publish-overview__row">
        <dt className="wb-publish-overview__label">{t("publish.draft.video")}</dt>
        <dd className="wb-publish-overview__value">{videoText}</dd>
      </div>
      <div className="wb-publish-overview__row">
        <dt className="wb-publish-overview__label">{t("publish.draft.summarySource")}</dt>
        <dd className="wb-publish-overview__value">{versionText}</dd>
      </div>
    </dl>
  );
}

export function PublishCount({
  label,
  over,
  testId,
}: {
  label: string;
  over: boolean;
  testId: string;
}): ReactNode {
  return (
    <span className={over ? "wb-publish-count wb-publish-count--over" : "wb-publish-count"} data-testid={testId}>
      {label}
    </span>
  );
}

/** 门禁 ID -> 本地化门禁名（未知 / 自定义门禁原样透传后端 label）。 */
export function publishGateLabel(gate: { id: string; label?: string }): string {
  const key = "publish.gate.label." + gate.id;
  return hasI18nKey(key) ? t(key) : String(gate.label || gate.id);
}

/** 把秒数压成两档以内的紧凑时长：≥1 天给「天 + 小时」，≥1 小时给「小时 + 分钟」，<60 秒保留秒。 */
export function formatPublishSeconds(seconds: number): string {
  const sec = Math.max(0, Math.round(seconds));
  if (sec < 60) return t("publish.duration.seconds", { value: sec });
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return hours > 0 ? t("publish.duration.daysHours", { days, hours }) : t("publish.duration.days", { days });
  if (hours > 0) return mins > 0 ? t("publish.duration.hoursMinutes", { hours, minutes: mins }) : t("publish.duration.hours", { hours });
  return t("publish.duration.minutes", { minutes: Math.max(1, mins) });
}

/** 门禁 reason / item.text 中的「N 秒」换成易读时长（如 466353 秒 -> 5 天 9 小时 / 5d 9h）。 */
export function formatPublishDurationText(text: string): string {
  return String(text ?? "").replace(/(\d+)\s*\u79d2/g, (_match, raw) => formatPublishSeconds(Number(raw)));
}
