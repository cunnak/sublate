/**
 * PublishPage.tsx —— 发布（M6-1 / D17.1 并入总结台）。
 * ---------------------------------------------------------------------------
 * 原独立发布台已并入总结台：这里把完整发布能力（稿件标题/正文编辑、发布前门禁、
 * 二次确认、保存草稿、草稿列表与历史发布记录）收敛为可嵌入的 `SummaryPublishPanel`，
 * 由 `SummaryPage` 的「总结草稿 / 发布到 B 站」二级切换直接消费。
 *
 * 批次 5（#13）落地：
 *   - 顶上那块读空字段的 tags / description / cover / parts 假概览撤掉，换成后端真实状态；
 *   - `extractPlainText` 保证老草稿的 Quill Delta JSON 绝不整串吐进编辑框；
 *   - 补齐 resolve_video / regenerate / delete / withdraw 四个后端操作与复制纯文本。
 *
 * `PublishPage` 仅作为旧路由/旧调用的薄壳保留；顶栏已不再提供独立发布 Tab。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Ellipsis, RefreshCw, Save } from "lucide-react";

import { Icon } from "../components/ui/Icon";
import { Popover } from "../components/ui/Popover";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { copyTextToClipboard } from "../system/os-actions";
import { callRawRpc } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { asRecord, asRows, ErrorLine, PageFrame, PageSection, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";
import { PublishConfirmDialog } from "./publish/confirm-dialog";
import { computePublishBlockerGuidance, toPublishGates } from "./publish/gate-logic";
import { PublishCount, PublishStatusBar } from "./publish/overview";
import { countBodyChars, countCodePoints, extractPlainText } from "./publish/plain-text";
import { PublishGateSection } from "./publish/PublishGateSection";
import { PublishRecordsSection } from "./publish/PublishRecordsSection";
import { BODY_MAX_CHARS, TITLE_MAX_FALLBACK, type PublishGates } from "./publish/types";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";

const ATTENTION_HIGHLIGHT_MS = 1200;

function recordStatusLabel(status: string): string {
  if (status === "published") return t("publish.status.published");
  if (status === "withdrawn") return t("publish.status.withdrawn");
  if (status === "failed") return t("publish.status.failed");
  if (status === "draft") return t("publish.status.draft");
  return status || "-";
}

/**
 * 已撤回 / 草稿 / 未知状态都不是「出错」，走 muted：橙色是全屏最贵的那颗子弹，
 * 只留给 gate 未通过与真正的失败。
 */
function recordTone(status: string): "ok" | "warn" | "danger" | "muted" {
  if (status === "published") return "ok";
  if (status === "failed") return "danger";
  return "muted";
}

function draftTone(status: string): "ok" | "warn" | "danger" | "muted" {
  if (status === "published") return "ok";
  if (status === "failed") return "danger";
  return "muted";
}

/**
 * 后端 publish.note 的 content 字段是 Quill Delta JSON（旧网页富文本编辑器的产物）。
 * 桌面版正文是纯 textarea；直接把纯文本交给后端，plain_text() 会解析失败并报「正文不能为空」。
 * 这里只在提交前包一层最小 Delta（一个 insert op），保留换行。
 */
/** 后端存的正文是 Quill Delta JSON 字符串；拿不到就当没有。 */
function readDelta(source: Obj): string {
  return typeof source.content === "string" ? source.content : "";
}

function textToDelta(text: string): string {
  const value = text.replace(/\r\n/g, "\n");
  if (!value.trim()) return "";
  return JSON.stringify([{ insert: value.endsWith("\n") ? value : value + "\n" }]);
}

export interface SummaryPublishPanelProps {
  /** 当前激活项目；空串显示「先选项目」空态。 */
  projectId?: string;
  /** 正在查看的总结版本 id；随 publish.preview / publish.note 传给后端。 */
  summaryId?: string;
  /** 未选项目时的空态提示（默认回落 page.noProject）。 */
  emptyMessage?: string;
}

/**
 * 可嵌入的发布面板：不含页面骨架（PageFrame），可在总结台内直接渲染。
 * 所有既有 data-testid（publish-title/content/gates/confirm/submit/save/drafts/records）
 * 保持不变，便于既有 QA 与自动化继续定位。
 */
export function SummaryPublishPanel({ projectId = "", summaryId = "", emptyMessage }: SummaryPublishPanelProps): ReactNode {
  const [draftId, setDraftId] = useState<string>("");
  /** 全站共享的刷新旋转：预览要重新拉后端，转满一圈才算给过反馈。 */
  const refreshSpin = useRefreshSpin();
  const [title, setTitle] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [confirmed, setConfirmed] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [bindValue, setBindValue] = useState<string>("");
  const bindSyncedBvidRef = useRef<string>("");
  const [binding, setBinding] = useState<boolean>(false);
  const [dirty, setDirty] = useState<boolean>(false);
  const [sanitized, setSanitized] = useState<boolean>(false);
  const [draftStatus, setDraftStatus] = useState<string>("draft");
  const [noteId, setNoteId] = useState<string>("");
  const [gatesView, setGatesView] = useState<PublishGates | null>(null);
  const [videoViewState, setVideoViewState] = useState<Obj | null>(null);
  const [resolved, setResolved] = useState<Obj | null>(null);
  const [resolveError, setResolveError] = useState<string>("");
  const [publishing, setPublishing] = useState<boolean>(false);
  const [publishOpen, setPublishOpen] = useState<boolean>(false);
  const [deleteOpen, setDeleteOpen] = useState<boolean>(false);
  const [withdrawOpen, setWithdrawOpen] = useState<boolean>(false);
  const [withdrawTarget, setWithdrawTarget] = useState<string>("");
  const [attentionTarget, setAttentionTarget] = useState<"none" | "confirm" | "gates">("none");
  const panelRef = useRef<HTMLDivElement | null>(null);
  const bindInputRef = useRef<HTMLInputElement | null>(null);
  const confirmCardRef = useRef<HTMLLabelElement | null>(null);
  const confirmInputRef = useRef<HTMLInputElement | null>(null);
  const gatesListRef = useRef<HTMLUListElement | null>(null);
  const attentionTimerRef = useRef<number | null>(null);
  const initKey = useRef<string>("");
  /**
   * 正文有两副形态：后端存的是 Quill Delta JSON（带标题 / 粗体 / 列表），编辑框里是纯文本。
   * 用户没动正文时提交原始 Delta；一旦动过就退回纯文本包装——否则「只改个标题」会把
   * 富文本结构整份拍扁。
   */
  const rawDeltaRef = useRef<{ plain: string; delta: string }>({ plain: "", delta: "" });
  /** 保存 / 绑定 / 撤回之后 draftId 不变，用它逼一次 publish.get 重取门禁与视频视图。 */
  const [draftNonce, setDraftNonce] = useState<number>(0);
  const draftReqSeqRef = useRef(0);
  const projectIdRef = useRef(projectId); projectIdRef.current = projectId;
  const aliveRef = useRef(true);
  const loadedDraftContentIdRef = useRef("");

  const previewState = useAsyncData(async () => {
    if (!projectId) return null;
    return asRecord(await callRawRpc("publish.preview", { project_id: projectId, summary_id: summaryId || undefined, confirmed }));
  }, [projectId, summaryId, confirmed]);

  const draftsState = useAsyncData(async () => {
    if (!projectId) return { notes: [] as Obj[] };
    return asRecord(await callRawRpc("publish.list", { project_id: projectId }));
  }, [projectId]);

  const recordsState = useAsyncData(async () => {
    return asRecord(await callRawRpc("publish.records", { limit: 50 }));
  }, []);

  const preview = previewState.data;

  useEffect(() => {
    setDraftId("");
    setTitle("");
    setContent("");
    setConfirmed(false);
    setDirty(false);
    setSanitized(false);
    setDraftStatus("draft");
    setNoteId("");
    setGatesView(null);
    setVideoViewState(null);
    setBindValue("");
    bindSyncedBvidRef.current = "";
    setResolved(null);
    setResolveError("");
    initKey.current = "";
    rawDeltaRef.current = { plain: "", delta: "" };
    loadedDraftContentIdRef.current = "";
  }, [projectId, summaryId]);

  /**
   * 首次装载：preview 里已经带着落库的草稿（note）时，以**已保存那份**为准，
   * 不拿新鲜预览的 title / content_text 覆盖——否则用户上次手改的正文一打开就被冲掉。
   */
  useEffect(() => {
    if (!preview) return;
    const key = projectId + "|" + summaryId;
    if (initKey.current === key) return;
    initKey.current = key;
    const note = asRecord(preview.note);
    const id = pickString(note, ["id"]);
    if (id) {
      setDraftId(id);
      setTitle(pickString(note, ["title"]));
      const extracted = extractPlainText(note);
      setContent(extracted.text);
      setSanitized(extracted.sanitized);
      rawDeltaRef.current = { plain: extracted.text, delta: readDelta(note) };
      setDraftStatus(pickString(note, ["status"]) || "draft");
      setNoteId(pickString(note, ["note_id"]));
    } else {
      const extracted = extractPlainText(preview);
      setTitle(pickString(preview, ["title"]));
      setContent(extracted.text);
      rawDeltaRef.current = { plain: extracted.text, delta: readDelta(preview) };
      setSanitized(extracted.sanitized);
      setDraftStatus("draft");
      setNoteId("");
    }
    setConfirmed(false);
    setDirty(false);
  }, [preview, projectId, summaryId]);

  /** 选中某份草稿 / 勾选确认后，重取**这份草稿自己**的门禁与视频视图。 */
  useEffect(() => {
    if (!draftId) {
      setGatesView(null);
      setVideoViewState(null);
      return undefined;
    }
    let cancelled = false;
    const seq = ++draftReqSeqRef.current;
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("publish.get", { id: draftId, confirmed }));
        if (cancelled || seq !== draftReqSeqRef.current) return;
        setGatesView(toPublishGates(asRecord(raw.gates)));
        setVideoViewState(asRecord(raw.video));
        const note = asRecord(raw.note);
        setDraftStatus(pickString(note, ["status"]) || "draft");
        setNoteId(pickString(note, ["note_id"]));
        if (loadedDraftContentIdRef.current !== draftId) {
          const extracted = extractPlainText(note);
          setTitle(pickString(note, ["title"]));
          setContent(extracted.text);
          setSanitized(extracted.sanitized);
          rawDeltaRef.current = { plain: extracted.text, delta: readDelta(note) };
          setDirty(false);
          loadedDraftContentIdRef.current = draftId;
        }
      } catch {
        /* 门禁刷新失败时保留上一份，错误走 run() 通道 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [draftId, confirmed, draftNonce]);

  /** 后端自己改了稿件（发布 / 撤回 / 别的窗口保存）时自动刷新两份列表。 */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      if (String(event.name) !== "publish.updated") return;
      setMessage(t("publish.updated"));
      draftsState.reload();
      recordsState.reload();
    });
    return () => {
      if (typeof off === "function") off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftsState.reload, recordsState.reload]);

  const run = async (task: () => Promise<string>): Promise<void> => {
    const ownerProjectId = projectIdRef.current;
    setError("");
    setMessage("");
    try {
      const text = await task();
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return;
      setMessage(text);
      previewState.reload();
      draftsState.reload();
      recordsState.reload();
      setDraftNonce((value) => value + 1);
    } catch (caught) {
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return;
      setError(resolveUnknownError(caught));
    }
  };

  const saveDraft = (): void => {
    void run(async () => {
      const ownerProjectId = projectIdRef.current;
      const contentPayload = content === rawDeltaRef.current.plain && rawDeltaRef.current.delta
        ? rawDeltaRef.current.delta
        : textToDelta(content);
      const raw = asRecord(await callRawRpc("publish.note", {
        project_id: projectId,
        note_pk: draftId,
        summary_id: summaryId || undefined,
        title,
        content: contentPayload,
      }));
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
      const note = asRecord(raw.note);
      const id = pickString(note, ["id"]);
      if (id) setDraftId(id);
      rawDeltaRef.current = { plain: content, delta: readDelta(note) || contentPayload };
      setDirty(false);
      return t("publish.save.done");
    });
  };

  const bindVideo = (): void => {
    const video = bindValue.trim();
    if (!video || binding) return;
    setBinding(true);
    void run(async () => {
      const ownerProjectId = projectIdRef.current;
      const contentPayload = content === rawDeltaRef.current.plain && rawDeltaRef.current.delta
        ? rawDeltaRef.current.delta
        : textToDelta(content);
      const raw = asRecord(await callRawRpc("publish.note", {
        project_id: projectId,
        note_pk: draftId,
        summary_id: summaryId || undefined,
        title,
        content: contentPayload,
        video,
      }));
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
      const note = asRecord(raw.note);
      const id = pickString(note, ["id"]);
      if (id) setDraftId(id);
      rawDeltaRef.current = { plain: content, delta: readDelta(note) || contentPayload };
      setResolved(null);
      setDirty(false);
      return t("publish.binding.done");
    }).finally(() => { if (aliveRef.current) setBinding(false); });
  };

  /** 只读核验：不写库、不覆盖草稿标题，用户看清解析结果再决定要不要真绑。 */
  const resolveVideo = (): void => {
    const video = bindValue.trim();
    if (!video) return;
    const ownerProjectId = projectIdRef.current;
    setResolveError("");
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("publish.resolve_video", { video }));
        if (projectIdRef.current !== ownerProjectId) return;
        setResolved(raw);
        setMessage(t("publish.resolveVideo.done", { bvid: pickString(raw, ["bvid"]) || "-" }));
      } catch (caught) {
        if (projectIdRef.current !== ownerProjectId) return;
        setResolved(null);
        setResolveError(resolveUnknownError(caught));
      }
    })();
  };

  const copyBody = (): void => {
    const ownerProjectId = projectIdRef.current;
    void (async () => {
      const result = await copyTextToClipboard(content);
      if (projectIdRef.current !== ownerProjectId) return;
      if (result.status === "ok") {
        setError("");
        setMessage(t("publish.copy.done"));
        return;
      }
      setMessage("");
      setError(t("publish.copy.failed"));
    })();
  };

  const regenerate = (part: "all" | "title"): void => {
    if (!draftId) return;
    void run(async () => {
      const ownerProjectId = projectIdRef.current;
      const raw = asRecord(await callRawRpc("publish.regenerate", { id: draftId, part }));
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
      const draft = asRecord(raw.draft);
      setTitle(pickString(draft, ["title"]));
      if (part === "all") {
        const extracted = extractPlainText(draft);
        setContent(extracted.text);
        setSanitized(extracted.sanitized);
        rawDeltaRef.current = { plain: extracted.text, delta: readDelta(draft) };
      }
      setConfirmed(false);
      setDirty(true);
      return t("publish.regenerate.done");
    });
  };

  const removeDraft = (): void => {
    if (!draftId) return;
    void run(async () => {
      const ownerProjectId = projectIdRef.current;
      await callRawRpc("publish.delete", { id: draftId });
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
      setDeleteOpen(false);
      setDraftId("");
      setTitle("");
      setContent("");
      setConfirmed(false);
      setDirty(false);
      setSanitized(false);
      setNoteId("");
      initKey.current = "";
      rawDeltaRef.current = { plain: "", delta: "" };
      return t("publish.delete.done");
    });
  };

  const requestWithdraw = (id: string): void => {
    if (!id) return;
    setWithdrawTarget(id);
    setWithdrawOpen(true);
  };

  const confirmWithdraw = (): void => {
    if (!withdrawTarget) return;
    void run(async () => {
      const ownerProjectId = projectIdRef.current;
      await callRawRpc("publish.withdraw", { id: withdrawTarget });
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
      setWithdrawOpen(false);
      setWithdrawTarget("");
      return t("publish.withdraw.done");
    });
  };

  const requestPublish = (): void => {
    if (!draftId || dirty || publishing) return;
    setPublishOpen(true);
  };

  const confirmPublish = (): void => {
    if (!draftId || publishing) return;
    setPublishing(true);
    void run(async () => {
      const ownerProjectId = projectIdRef.current;
      await callRawRpc("publish.publish", { id: draftId, confirmed: true });
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
      setPublishOpen(false);
      return t("publish.publish.done");
    }).finally(() => { if (aliveRef.current) setPublishing(false); });
  };

  const selectDraft = (id: string): void => {
    if (!id) return;
    if (id === draftId) {
      setDraftNonce((n) => n + 1);
      return;
    }
    setDraftId(id);
    setConfirmed(false);
    setDirty(false);
    setBindValue("");
  };

  const openVideo = (url: string): void => {
    if (!url) return;
    const ownerProjectId = projectIdRef.current;
    void (async () => {
      try {
        await callRawRpc("app.open_url", { url });
      } catch (caught) {
        if (projectIdRef.current !== ownerProjectId) return;
        setError(resolveUnknownError(caught));
      }
    })();
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (attentionTimerRef.current !== null) window.clearTimeout(attentionTimerRef.current);
    };
  }, []);

  const triggerAttention = (kind: "confirm" | "gates"): void => {
    if (attentionTimerRef.current !== null) window.clearTimeout(attentionTimerRef.current);
    setAttentionTarget(kind);
    attentionTimerRef.current = window.setTimeout(() => {
      setAttentionTarget("none");
      attentionTimerRef.current = null;
    }, ATTENTION_HIGHLIGHT_MS);
  };

  const videoView = videoViewState ?? asRecord(preview?.video);
  const boundBvid = pickString(videoView, ["bvid"]);

  useEffect(() => {
    if (!boundBvid) return;
    if (bindSyncedBvidRef.current === boundBvid) return;
    bindSyncedBvidRef.current = boundBvid;
    setBindValue(boundBvid);
  }, [boundBvid]);

  if (!projectId) {
    return (
      <div className="wb-publish-panel" data-testid="summary-publish-panel">
        <div className="wb-page__empty-inline" data-testid="publish-empty">{emptyMessage || t("page.noProject")}</div>
      </div>
    );
  }

  const gates = gatesView ?? toPublishGates(asRecord(preview?.gates));
  const isYoutubeSource = pickString(videoView, ["platform"]) === "youtube";
  const trimmedBind = bindValue.trim();
  const bindUnchanged = Boolean(boundBvid) && trimmedBind === boundBvid;
  const limits = asRecord(preview?.limits);
  const titleMax = pickNumber(limits, ["title"]) ?? TITLE_MAX_FALLBACK;
  const titleCount = countCodePoints(title.trim());
  const bodyCount = countBodyChars(content);
  const summaryVersion = pickNumber(preview ?? {}, ["version"]) ?? 0;
  const drafts = asRows(draftsState.data?.notes);
  const records = asRows(recordsState.data?.records);
  const counts = asRecord(recordsState.data?.counts);
  const canPublish = Boolean(draftId) && confirmed && gates.ready && !dirty && !publishing;
  const canDelete = Boolean(draftId) && (draftStatus === "draft" || draftStatus === "failed");
  const canWithdraw = draftStatus === "published" && noteId.length > 0;
  const blockerGuidance = computePublishBlockerGuidance({ draftId, dirty, confirmed, publishing, gates });
  const hasBannerNotice = Boolean(message || error || previewState.error || dirty || isYoutubeSource);

  const handleBlockerAction = (): void => {
    if (blockerGuidance.target === "save") {
      const saveBtn = panelRef.current?.querySelector<HTMLButtonElement>('[data-testid="publish-save"]');
      saveBtn?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      saveBtn?.focus();
      return;
    }
    if (blockerGuidance.target === "bind") {
      bindInputRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      bindInputRef.current?.focus();
      return;
    }
    if (blockerGuidance.target === "confirm") {
      confirmCardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      confirmInputRef.current?.focus();
      triggerAttention("confirm");
      return;
    }
    if (blockerGuidance.target === "gates") {
      gatesListRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      gatesListRef.current?.focus({ preventScroll: true });
      triggerAttention("gates");
    }
  };

  return (
    <div ref={panelRef} className="wb-publish-panel" data-testid="summary-publish-panel" data-project-id={projectId} data-summary-id={summaryId}>
      <div className="wb-publish-topstrip" role="toolbar" aria-label={t("publish.toolbar.label")}>
        <div className="wb-publish-topmeta" data-testid="publish-meta">
          <span className="wb-publish-status-inline" data-tone={draftTone(draftStatus)}>
            <span className="wb-publish-status-dot" aria-hidden="true" />
            <span>{t("publish.draft.statusBar", { status: recordStatusLabel(draftStatus) })}</span>
          </span>
          {summaryVersion > 0 ? (
            <>
              <span aria-hidden="true" className="wb-publish-sep">·</span>
              <span className="wb-publish-count" data-testid="publish-summary-ver">
                {t("publish.draft.summarySource")} v{summaryVersion}
              </span>
            </>
          ) : null}
          <span aria-hidden="true" className="wb-publish-sep">·</span>
          <PublishCount label={t("publish.title.count", { count: titleCount, max: titleMax })} over={titleCount > titleMax} testId="publish-title-count" />
          <span aria-hidden="true" className="wb-publish-sep">·</span>
          <PublishCount label={t("publish.content.count", { count: bodyCount }) + " / " + BODY_MAX_CHARS} over={bodyCount > BODY_MAX_CHARS} testId="publish-content-count" />
        </div>
        <span className="wb-page__spacer" />
        {blockerGuidance.note && !blockerGuidance.onlyNeedsConfirm ? (
          <button
            type="button"
            className="wb-toolbar__note wb-toolbar__note--action"
            data-testid="publish-blocker-action"
            title={blockerGuidance.target !== "none" ? t("publish.blocker.jumpTitle") : undefined}
            onClick={blockerGuidance.target !== "none" ? handleBlockerAction : undefined}
          >
            <span>{blockerGuidance.note}</span>
          </button>
        ) : null}
        <button
          type="button"
          className="wb-button wb-button--ghost wb-publish-refresh-btn"
          data-testid="publish-refresh"
          onClick={() => refreshSpin.trigger(previewState.reload)}
        >
          <Icon icon={RefreshCw} size={13} className={refreshSpin.spinClassName} />
          <span>{t("publish.refresh")}</span>
        </button>
      </div>

      {hasBannerNotice ? (
        <PublishStatusBar statusText={recordStatusLabel(draftStatus)} tone={draftTone(draftStatus)} dirty={dirty}>
          {message ? <span className="wb-publish-statusbar__note" data-testid="publish-message">{message}</span> : null}
          {error ? <ErrorLine message={error} /> : null}
          {previewState.error ? <ErrorLine message={previewState.error} /> : null}
          {dirty ? <span className="wb-publish-statusbar__note">{t("publish.draft.dirtyBlock")}</span> : null}
          {isYoutubeSource ? (
            <span className="wb-publish-statusbar__note" data-testid="publish-youtube-boundary" data-tone="warn">
              <strong>{t("publish.youtube.title")}</strong> {t("publish.youtube.boundary")}
            </span>
          ) : null}
        </PublishStatusBar>
      ) : null}

      <div className="wb-publish-columns">
        <div className="wb-publish-col wb-publish-col--main">
          <PageSection title={t("publish.editor.title")} testId="publish-editor-section">
            <label className="wb-field">
              <span className="wb-field__label">{t("publish.field.title")}</span>
              <input className="wb-input" data-testid="publish-title" value={title} onChange={(event) => { setTitle(event.target.value); setDirty(true); }} />
            </label>
            <label className="wb-field">
              <span className="wb-field__label wb-publish-bind-head">
                <span>{t("publish.binding.label")}</span>
                {boundBvid ? (
                  <span className="wb-publish-bound-tag" data-testid="publish-bound">
                    <Icon icon={Check} size={12} />
                    <span>{t("publish.binding.boundTag")}</span>
                  </span>
                ) : null}
              </span>
              <div className="wb-inline">
                <input
                  ref={bindInputRef}
                  className="wb-input wb-mono wb-publish-bind-input"
                  data-testid="publish-bind-input"
                  value={bindValue}
                  placeholder={t("publish.binding.placeholder")}
                  onChange={(event) => setBindValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    resolveVideo();
                  }}
                />
                <button type="button" className="wb-button wb-button--secondary" data-testid="publish-resolve-video" onClick={resolveVideo} disabled={!trimmedBind}>{t("publish.resolveVideo")}</button>
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  data-testid="publish-bind"
                  onClick={bindVideo}
                  disabled={!trimmedBind || binding || bindUnchanged}
                >
                  {boundBvid ? t("publish.binding.update") : t("publish.binding.action")}
                </button>
              </div>
              {resolved ? (
                <span className="wb-page__meta">
                  {pickString(resolved, ["bvid"])} / av{pickString(resolved, ["aid"])} / {pickString(resolved, ["title"])} / {pickString(resolved, ["up_name"])}
                </span>
              ) : null}
              {resolveError ? <ErrorLine message={resolveError} /> : null}
            </label>
            <label className="wb-field">
              <span className="wb-field__label">{t("publish.field.content")}</span>
              <textarea className="wb-textarea wb-publish-textarea" data-testid="publish-content" rows={10} value={content} onChange={(event) => { setContent(event.target.value); setDirty(true); }} />
            </label>
            {sanitized ? <div className="wb-page__notice" data-testid="publish-note-sanitized">{t("publish.note.sanitized")}</div> : null}
            <div className="wb-publish-actions">
              <button
                type="button"
                className="wb-button wb-button--secondary wb-publish-save-btn"
                data-testid="publish-save"
                data-dirty={dirty ? "true" : undefined}
                onClick={saveDraft}
              >
                <Icon icon={Save} size={14} />
                <span>{t("publish.save")}</span>
              </button>
              <button type="button" className="wb-button wb-button--secondary wb-publish-copy" data-testid="publish-copy" onClick={copyBody} disabled={!content.trim()}>{t("publish.copy")}</button>
              <button type="button" className="wb-button wb-button--secondary" data-testid="publish-regenerate" onClick={() => regenerate("all")} disabled={!draftId}>{t("publish.regenerate")}</button>
              <Popover
                align="end"
                triggerTestId="publish-actions-more"
                contentTestId="publish-actions-more-popover"
                trigger={
                  <button
                    type="button"
                    className="wb-button wb-button--secondary wb-button--icon"
                    aria-label={t("toolbar.more")}
                    title={t("toolbar.more")}
                  >
                    <Icon icon={Ellipsis} size={16} />
                  </button>
                }
              >
                <div role="menu" aria-label={t("toolbar.more")}>
                  <button type="button" role="menuitem" className="wb-popover__item" data-testid="publish-regenerate-title" onClick={() => regenerate("title")} disabled={!draftId}>
                    <span className="wb-popover__item-label">{t("publish.regenerate.title")}</span>
                  </button>
                  <button type="button" role="menuitem" className="wb-popover__item" data-testid="publish-withdraw" onClick={() => requestWithdraw(draftId)} disabled={!canWithdraw}>
                    <span className="wb-popover__item-label">{t("publish.withdraw")}</span>
                  </button>
                  <button type="button" role="menuitem" className="wb-popover__item wb-popover__item--danger" data-testid="publish-delete" onClick={() => setDeleteOpen(true)} disabled={!canDelete}>
                    <span className="wb-popover__item-label">{t("publish.delete")}</span>
                  </button>
                </div>
              </Popover>
            </div>
          </PageSection>

          <PageSection title={t("publish.drafts.title")} hint={t("publish.drafts.hint", { count: drafts.length })} className="wb-publish-drafts-section" testId="publish-drafts-section">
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
        </div>

        <div className="wb-publish-col wb-publish-col--side">
          <PublishGateSection
            gates={gates}
            confirmed={confirmed}
            canPublish={canPublish}
            onlyNeedsConfirm={blockerGuidance.onlyNeedsConfirm}
            dirty={dirty}
            onPublish={requestPublish}
            confirmAttention={attentionTarget === "confirm"}
            gatesAttention={attentionTarget === "gates"}
            onConfirmedChange={setConfirmed}
            confirmCardRef={confirmCardRef}
            confirmInputRef={confirmInputRef}
            gatesListRef={gatesListRef}
          />

          <PublishRecordsSection
            records={records}
            counts={counts}
            recordStatusLabel={recordStatusLabel}
            recordTone={recordTone}
            onOpenVideo={openVideo}
            onSelectDraft={selectDraft}
            onRequestWithdraw={requestWithdraw}
          />
        </div>
      </div>

      <PublishConfirmDialog
        open={publishOpen}
        onOpenChange={setPublishOpen}
        title={t("publish.publish")}
        body={t("publish.confirm")}
        confirmLabel={t("publish.publish")}
        onConfirm={confirmPublish}
        busy={publishing}
        contentTestId="publish-publish-confirm"
      />
      <PublishConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t("publish.delete")}
        body={t("publish.delete.confirm")}
        confirmLabel={t("publish.delete")}
        onConfirm={removeDraft}
        contentTestId="publish-delete-confirm"
      />
      <PublishConfirmDialog
        open={withdrawOpen}
        onOpenChange={setWithdrawOpen}
        title={t("publish.withdraw")}
        body={t("publish.withdraw.confirm")}
        confirmLabel={t("publish.withdraw")}
        onConfirm={confirmWithdraw}
        contentTestId="publish-withdraw-confirm"
      />
    </div>
  );
}

/** 旧独立发布路由的薄壳：保留原有页面骨架与 testId，内部复用同一个发布面板。 */
export function PublishPage(): ReactNode {
  const { project } = useActiveProject();
  return (
    <PageFrame testId="publish-page" className="wb-page--publish">
      <SummaryPublishPanel projectId={project?.id ?? ""} />
    </PageFrame>
  );
}
