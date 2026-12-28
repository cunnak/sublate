/**
 * pages/publish/PublishRecordsSection.tsx —— 发布历史记录表格卡片。
 * ---------------------------------------------------------------------------
 * 仅对可用操作渲染按钮（无视频链接不显示「打开视频」，未发布/失败行不显示「撤回」），
 * 避免失败行出现不可用幽灵操作造成误判；状态列采用平铺色点 + 文本，减少表内嵌套描边。
 */
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { PageSection, pickNumber, pickString, type Obj } from "../business-shared";

export interface PublishRecordsSectionProps {
  records: Obj[];
  counts: Obj;
  recordStatusLabel: (status: string) => string;
  recordTone: (status: string) => "ok" | "warn" | "danger" | "muted";
  onOpenVideo: (url: string) => void;
  onSelectDraft: (id: string) => void;
  onRequestWithdraw: (id: string) => void;
}

export function PublishRecordsSection({
  records,
  counts,
  recordStatusLabel,
  recordTone,
  onOpenVideo,
  onSelectDraft,
  onRequestWithdraw,
}: PublishRecordsSectionProps): ReactNode {
  return (
    <PageSection
      title={t("publish.records.title")}
      hint={t("publish.records.hint", {
        published: pickNumber(counts, ["published"]) ?? 0,
        failed: pickNumber(counts, ["failed"]) ?? 0,
      })}
      className="wb-publish-records-section"
      testId="publish-records-section"
    >
      <table className="wb-table wb-publish-records-table" data-testid="publish-records">
        <colgroup>
          <col className="wb-publish-records__col-title" />
          <col className="wb-publish-records__col-id" />
          <col className="wb-publish-records__col-status" />
          <col className="wb-publish-records__col-time" />
          <col className="wb-publish-records__col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th>{t("publish.col.title")}</th>
            <th>{t("publish.col.note")}</th>
            <th>{t("publish.col.status")}</th>
            <th>{t("publish.col.time")}</th>
            <th className="wb-publish-records__actions-col">{t("publish.col.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {records.map((record, index) => {
            const id = pickString(record, ["id"]);
            const status = pickString(record, ["status"]);
            const rowNoteId = pickString(record, ["note_id"]);
            const url = pickString(record, ["url"]);
            const failure = pickString(record, ["error"]);
            const rawStamp =
              pickString(record, ["withdrawn_at"]) ||
              pickString(record, ["published_at"]) ||
              pickString(record, ["created_at"]);
            const stamp = rawStamp.replace(/^\d{4}-/, "");
            return (
              <tr key={id || String(index)}>
                <td className="wb-publish-records__title-cell">
                  <span className="wb-publish-records__title-text" title={pickString(record, ["title"]) || "-"}>
                    {pickString(record, ["title"]) || "-"}
                  </span>
                  {failure ? <div className="wb-page__meta">{failure}</div> : null}
                </td>
                <td className="wb-mono wb-publish-records__id-cell">{rowNoteId || "-"}</td>
                <td className="wb-publish-records__status-cell">
                  <span className="wb-publish-status-inline" data-tone={recordTone(status)}>
                    <span className="wb-publish-status-dot" aria-hidden="true" />
                    <span>{recordStatusLabel(status)}</span>
                  </span>
                </td>
                <td className="wb-mono wb-publish-records__time-cell" title={rawStamp || undefined}>
                  {stamp || "-"}
                </td>
                <td className="wb-publish-records__actions-cell">
                  <div className="wb-publish-records__actions">
                    {url ? (
                      <button
                        type="button"
                        className="wb-button wb-button--ghost wb-publish-records__btn"
                        onClick={() => onOpenVideo(url)}
                      >
                        {t("publish.records.openVideo")}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="wb-button wb-button--ghost wb-publish-records__btn"
                      onClick={() => onSelectDraft(id)}
                      disabled={!id}
                    >
                      {t("publish.records.detail")}
                    </button>
                    {status === "published" && rowNoteId ? (
                      <button
                        type="button"
                        className="wb-button wb-button--ghost wb-publish-records__btn wb-publish-records__btn--danger"
                        data-testid="publish-withdraw-row"
                        onClick={() => onRequestWithdraw(id)}
                      >
                        {t("publish.withdraw")}
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>
            );
          })}
          {records.length === 0 ? (
            <tr>
              <td colSpan={5} className="wb-page__empty-inline">
                {t("publish.records.empty")}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
      <p className="wb-publish-records__hint">{t("publish.records.withdrawHint")}</p>
    </PageSection>
  );
}
