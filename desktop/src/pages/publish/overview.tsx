/**
 * pages/publish/overview.tsx —— 稿件概览条与字数统计。
 * ---------------------------------------------------------------------------
 * 旧版顶上一块 tags / description / cover / parts 读的是后端**从来不返回**的字段，
 * 恒为空却占着一整条；换成这里的后端真实状态：草稿状态、绑定视频、来源总结版本、
 * 标题与正文字数（含上限）。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { StatusPill } from "../business-shared";

export function PublishStatusBar({
  statusText,
  tone,
  dirty,
  children,
}: {
  statusText: string;
  tone: "ok" | "warn" | "danger" | "muted";
  dirty: boolean;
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
      <span className="wb-publish-statusbar__actions">{children}</span>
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
        <dt className="wb-publish-overview__label">{t("publish.draft.overview")}</dt>
      </div>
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
