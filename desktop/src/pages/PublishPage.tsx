/**
 * PublishPage.tsx —— 发布（M6-1）。
 * 草稿编辑、门禁清单、确认发布与发布记录都走真实 publish.* RPC。
 */
import { useEffect, useState, type ReactNode } from "react";
import { FileCheck2, RefreshCw, Save, Send, Undo2 } from "lucide-react";

import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { asRecord, asRows, ErrorLine, PageFrame, PageSection, PageToolbar, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";

interface Gate {
  id: string;
  label: string;
  status: string;
  reason: string;
  items: Obj[];
}

function toGates(raw: Obj): { ready: boolean; gates: Gate[] } {
  return {
    ready: Boolean(raw.ready),
    gates: asRows(raw.gates).map((gate, index) => ({
      id: pickString(gate, ["id"]) || String(index),
      label: pickString(gate, ["label"]),
      status: pickString(gate, ["status"]),
      reason: pickString(gate, ["reason"]),
      items: asRows(gate.items),
    })),
  };
}

function gateStatusLabel(status: string): string {
  if (status === "ok") return t("publish.gate.ok");
  if (status === "blocked") return t("publish.gate.blocked");
  if (status === "todo") return t("publish.gate.todo");
  return status || "—";
}

function recordStatusLabel(status: string): string {
  if (status === "published") return t("publish.status.published");
  if (status === "withdrawn") return t("publish.status.withdrawn");
  if (status === "failed") return t("publish.status.failed");
  if (status === "draft") return t("publish.status.draft");
  return status || "—";
}

export function PublishPage(): ReactNode {
  const { project } = useActiveProject();
  const projectId = project?.id ?? "";
  const [draftId, setDraftId] = useState<string>("");
  const [title, setTitle] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [confirmed, setConfirmed] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const previewState = useAsyncData(async () => {
    if (!projectId) return null;
    return asRecord(await callRawRpc("publish.preview", { project_id: projectId, confirmed }));
  }, [projectId, confirmed]);

  const draftsState = useAsyncData(async () => {
    if (!projectId) return { notes: [] as Obj[] };
    return asRecord(await callRawRpc("publish.list", { project_id: projectId }));
  }, [projectId]);

  const recordsState = useAsyncData(async () => {
    return asRecord(await callRawRpc("publish.records", { limit: 20 }));
  }, []);

  const preview = previewState.data;
  const gates = toGates(asRecord(preview?.gates));

  useEffect(() => {
    setDraftId("");
    setTitle("");
    setContent("");
    setConfirmed(false);
  }, [projectId]);

  useEffect(() => {
    if (!preview) return;
    if (!draftId) {
      setTitle(pickString(preview, ["title"]));
      setContent(pickString(preview, ["content_text"]));
      const noteId = pickString(asRecord(preview.note), ["id"]);
      if (noteId) setDraftId(noteId);
    }
  }, [preview, draftId]);

  const run = async (task: () => Promise<string>): Promise<void> => {
    setError("");
    setMessage("");
    try {
      setMessage(await task());
      previewState.reload();
      draftsState.reload();
      recordsState.reload();
    } catch (caught) {
      setError(resolveUnknownError(caught));
    }
  };

  const saveDraft = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("publish.note", {
        project_id: projectId,
        note_pk: draftId,
        title,
        content,
      }));
      const note = asRecord(raw.note);
      const id = pickString(note, ["id"]);
      if (id) setDraftId(id);
      return t("publish.save.done");
    });
  };

  const publish = (): void => {
    if (!draftId) return;
    void run(async () => {
      await callRawRpc("publish.publish", { id: draftId, confirmed: true });
      return t("publish.publish.done");
    });
  };

  const selectDraft = (id: string): void => {
    setDraftId(id);
    void run(async () => {
      const raw = asRecord(await callRawRpc("publish.get", { id, confirmed }));
      const note = asRecord(raw.note);
      setTitle(pickString(note, ["title"]));
      setContent(pickString(note, ["content_text", "content"]));
      return t("publish.load.done");
    });
  };

  if (!projectId) {
    return <PageFrame testId="publish-page"><div className="wb-page__empty-inline" data-testid="publish-empty">{t("page.noProject")}</div></PageFrame>;
  }

  const drafts = asRows(draftsState.data?.notes);
  const records = asRows(recordsState.data?.records);
  const counts = asRecord(recordsState.data?.counts);
  const limits = asRecord(preview?.limits);
  const titleMax = pickNumber(limits, ["title"]) ?? 80;
  const tags = Array.isArray(preview?.tags) ? (preview?.tags as unknown[]).map((tag) => String(tag)).filter(Boolean) : [];
  const parts = asRows(preview?.parts);
  const cover = asRecord(preview?.cover);
  const summaryMeta = {
    tags: tags.length ? tags.join(" / ") : "—",
    desc: pickString(preview ?? {}, ["summary", "description"]) || "—",
    cover: pickString(cover, ["path", "name"]) || pickString(preview ?? {}, ["cover"]) || "—",
    parts: parts.length || (pickNumber(asRecord(preview?.video), ["parts", "page_count"]) ?? 0) || 1,
  };

  return (
    <PageFrame testId="publish-page" className="wb-page--publish">
      <PageToolbar>
        <span className="wb-page__meta" data-testid="publish-meta">{t("publish.meta", { title: title.length, max: titleMax, chars: content.length })}</span>
        <span className="wb-page__spacer" />
        <Toolbar
          label={t("publish.toolbar.label")}
          primary={{ id: "publish", label: t("publish.publish"), icon: Send, onSelect: publish, disabled: !draftId || !confirmed || !gates.ready, testId: "publish-submit" }}
          secondary={[
            { id: "save", label: t("publish.save"), icon: Save, onSelect: saveDraft, testId: "publish-save" },
            { id: "refresh", label: t("publish.refresh"), icon: RefreshCw, onSelect: previewState.reload, testId: "publish-refresh" },
          ]}
        />
      </PageToolbar>

      {message ? <div className="wb-page__notice" data-testid="publish-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}
      {previewState.error ? <ErrorLine message={previewState.error} /> : null}

      <div className="wb-publish-grid">
        <PageSection title={t("publish.editor.title")} hint={t("publish.editor.hint")} testId="publish-editor-section">
          <div className="wb-publish-summary" data-testid="publish-summary">
            <span className="wb-field__label">{t("publish.summary.title")}</span>
            <dl className="wb-detail__grid">
              <dt>{t("publish.summary.tags")}</dt><dd>{summaryMeta.tags}</dd>
              <dt>{t("publish.summary.desc")}</dt><dd>{summaryMeta.desc}</dd>
              <dt>{t("publish.summary.cover")}</dt><dd className="wb-mono">{summaryMeta.cover}</dd>
              <dt>{t("publish.summary.parts")}</dt><dd>{t("publish.summary.partsValue", { count: summaryMeta.parts })}</dd>
            </dl>
          </div>
          <label className="wb-field"><span className="wb-field__label">{t("publish.field.title")}</span><input className="wb-input" data-testid="publish-title" value={title} maxLength={titleMax} onChange={(event) => setTitle(event.target.value)} /></label>
          <label className="wb-field"><span className="wb-field__label">{t("publish.field.content")}</span><textarea className="wb-textarea" data-testid="publish-content" rows={12} value={content} onChange={(event) => setContent(event.target.value)} /></label>
          <div className="wb-page__meta">{t("publish.editor.count", { chars: content.length })}</div>
        </PageSection>

        <PageSection title={t("publish.checklist.title")} hint={gates.ready ? t("publish.checklist.ready") : t("publish.checklist.todo")} testId="publish-checklist-section">
          <ul className="wb-gate-list" data-testid="publish-gates">
            {gates.gates.map((gate) => (
              <li key={gate.id} className="wb-gate" data-status={gate.status}>
                <div className="wb-gate__head">
                  <span className="wb-gate__label">{gate.label}</span>
                  <span className="wb-status-pill" data-tone={gate.status === "ok" ? "ok" : gate.status === "blocked" ? "danger" : "warn"}>{gateStatusLabel(gate.status)}</span>
                </div>
                {gate.reason ? <div className="wb-gate__reason">{gate.reason}</div> : null}
                <ul className="wb-gate__items">
                  {gate.items.map((item, index) => (
                    <li key={String(index)} data-ok={item.ok ? "true" : "false"}>
                      <span className="wb-gate__dot" aria-hidden="true" />
                      {pickString(item, ["text"])}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
            {gates.gates.length === 0 ? <li className="wb-page__empty-inline">{t("publish.checklist.empty")}</li> : null}
          </ul>
          <label className="wb-check wb-check--strong">
            <input type="checkbox" data-testid="publish-confirm" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>{t("publish.confirm")}</span>
          </label>
        </PageSection>
      </div>

      <div className="wb-publish-grid">
        <PageSection title={t("publish.drafts.title")} hint={t("publish.drafts.hint", { count: drafts.length })} testId="publish-drafts-section">
          <ul className="wb-draft-list" data-testid="publish-drafts">
            {drafts.map((draft) => (
              <li key={pickString(draft, ["id"])}>
                <button type="button" className="wb-draft" data-selected={draftId === pickString(draft, ["id"]) ? "true" : undefined} onClick={() => selectDraft(pickString(draft, ["id"]))}>
                  <span className="wb-draft__title">{pickString(draft, ["title"]) || t("publish.untitled")}</span>
                  <span className="wb-mono">{pickNumber(draft, ["chars"]) ?? 0} {t("publish.chars")}</span>
                </button>
              </li>
            ))}
            {drafts.length === 0 ? <li className="wb-page__empty-inline">{t("publish.drafts.empty")}</li> : null}
          </ul>
        </PageSection>

        <PageSection title={t("publish.records.title")} hint={t("publish.records.hint", { published: pickNumber(counts, ["published"]) ?? 0, failed: pickNumber(counts, ["failed"]) ?? 0 })} testId="publish-records-section">
          <table className="wb-table" data-testid="publish-records">
            <thead><tr><th>{t("publish.col.title")}</th><th>{t("publish.col.status")}</th><th>{t("publish.col.time")}</th></tr></thead>
            <tbody>
              {records.map((record, index) => (
                <tr key={pickString(record, ["id"]) || String(index)}>
                  <td>{pickString(record, ["title"]) || "—"}</td>
                  <td><span className="wb-status-pill" data-tone={pickString(record, ["status"]) === "published" ? "ok" : "danger"}>{recordStatusLabel(pickString(record, ["status"]))}</span></td>
                  <td className="wb-mono">{pickString(record, ["published_at", "created_at"]) || "—"}</td>
                </tr>
              ))}
              {records.length === 0 ? <tr><td colSpan={3} className="wb-page__empty-inline">{t("publish.records.empty")}</td></tr> : null}
            </tbody>
          </table>
          <div className="wb-page__meta"><Undo2 size={12} /> {t("publish.records.withdrawHint")}</div>
        </PageSection>
      </div>
    </PageFrame>
  );
}
