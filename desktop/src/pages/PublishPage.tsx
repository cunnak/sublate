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
import { AlertCircle, Check, ChevronDown, ChevronRight, Ellipsis, RefreshCw, Save, Send, X, type LucideIcon } from "lucide-react";

import { Icon } from "../components/ui/Icon";
import { Popover } from "../components/ui/Popover";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { copyTextToClipboard } from "../system/os-actions";
import { callRawRpc } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { asRecord, asRows, ErrorLine, PageFrame, PageSection, PageToolbar, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";
import { PublishConfirmDialog } from "./publish/confirm-dialog";
import { formatPublishDurationText, PublishCount, publishGateLabel, PublishOverview, PublishStatusBar } from "./publish/overview";
import { countBodyChars, countCodePoints, extractPlainText } from "./publish/plain-text";
import { BODY_MAX_CHARS, TITLE_MAX_FALLBACK } from "./publish/types";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";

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
  return status || "-";
}

/** 状态不只靠颜色：每种状态配一颗不同的 12px 图标，色盲用户也能分辨。 */
function gateStatusIcon(status: string): LucideIcon {
  if (status === "ok") return Check;
  if (status === "blocked") return X;
  return AlertCircle;
}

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
  const [binding, setBinding] = useState<boolean>(false);
  const [dirty, setDirty] = useState<boolean>(false);
  const [sanitized, setSanitized] = useState<boolean>(false);
  const [draftStatus, setDraftStatus] = useState<string>("draft");
  const [noteId, setNoteId] = useState<string>("");
  const [gatesView, setGatesView] = useState<{ ready: boolean; gates: Gate[] } | null>(null);
  const [videoViewState, setVideoViewState] = useState<Obj | null>(null);
  const [resolved, setResolved] = useState<Obj | null>(null);
  const [resolveError, setResolveError] = useState<string>("");
  const [publishing, setPublishing] = useState<boolean>(false);
  const [publishOpen, setPublishOpen] = useState<boolean>(false);
  const [deleteOpen, setDeleteOpen] = useState<boolean>(false);
  const [withdrawOpen, setWithdrawOpen] = useState<boolean>(false);
  const [withdrawTarget, setWithdrawTarget] = useState<string>("");
  /** Batch C · C4：门禁「已通过」项默认折叠；异常项永远直接展开。 */
  const [passedOpen, setPassedOpen] = useState<boolean>(false);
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
        setGatesView(toGates(asRecord(raw.gates)));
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
    setError("");
    setMessage("");
    try {
      setMessage(await task());
      previewState.reload();
      draftsState.reload();
      recordsState.reload();
      setDraftNonce((value) => value + 1);
    } catch (caught) {
      setError(resolveUnknownError(caught));
    }
  };

  const saveDraft = (): void => {
    void run(async () => {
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
      const note = asRecord(raw.note);
      const id = pickString(note, ["id"]);
      if (id) setDraftId(id);
      rawDeltaRef.current = { plain: content, delta: readDelta(note) || contentPayload };
      setBindValue("");
      setResolved(null);
      setDirty(false);
      return t("publish.binding.done");
    }).finally(() => setBinding(false));
  };

  /** 只读核验：不写库、不覆盖草稿标题，用户看清解析结果再决定要不要真绑。 */
  const resolveVideo = (): void => {
    const video = bindValue.trim();
    if (!video) return;
    setResolveError("");
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("publish.resolve_video", { video }));
        setResolved(raw);
        setMessage(t("publish.resolveVideo.done", { bvid: pickString(raw, ["bvid"]) || "-" }));
      } catch (caught) {
        setResolved(null);
        setResolveError(resolveUnknownError(caught));
      }
    })();
  };

  const copyBody = (): void => {
    void (async () => {
      const result = await copyTextToClipboard(content);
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
      const raw = asRecord(await callRawRpc("publish.regenerate", { id: draftId, part }));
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
      await callRawRpc("publish.delete", { id: draftId });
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
      await callRawRpc("publish.withdraw", { id: withdrawTarget });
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
      await callRawRpc("publish.publish", { id: draftId, confirmed: true });
      setPublishOpen(false);
      return t("publish.publish.done");
    }).finally(() => setPublishing(false));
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
    void (async () => {
      try {
        await callRawRpc("app.open_url", { url });
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  };

  if (!projectId) {
    return (
      <div className="wb-publish-panel" data-testid="summary-publish-panel">
        <div className="wb-page__empty-inline" data-testid="publish-empty">{emptyMessage || t("page.noProject")}</div>
      </div>
    );
  }

  const gates = gatesView ?? toGates(asRecord(preview?.gates));
  const videoView = videoViewState ?? asRecord(preview?.video);
  const isYoutubeSource = pickString(videoView, ["platform"]) === "youtube";
  const boundBvid = pickString(videoView, ["bvid"]);
  const boundAid = pickString(videoView, ["aid"]);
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
  /** 异常优先：未通过 / 待检查的项直接展开，已通过的收进一条可点开的摘要。 */
  const failedGates = gates.gates.filter((gate) => gate.status !== "ok");
  const passedGates = gates.gates.filter((gate) => gate.status === "ok");
  /** Primary 禁用时挂在它旁边的说明：把右侧「发布门禁」里所有未通过项一并点名（含失败明细如「登录状态：未登录」），不再只报第一条门禁名。 */
  const gateBlockerParts = failedGates.map((gate) => {
    const name = publishGateLabel(gate);
    const badItems = gate.items
      .filter((row) => row.ok === false)
      .map((row) => formatPublishDurationText(pickString(row, ["text"])))
      .filter(Boolean);
    if (badItems.length > 0) return name + " (" + badItems.join(t("common.enumSep")) + ")";
    return gate.reason ? name + " (" + formatPublishDurationText(gate.reason) + ")" : name;
  });
  const blockerReasons: string[] = [];
  if (!draftId) blockerReasons.push(t("publish.publish.blocked.noDraft"));
  if (dirty) blockerReasons.push(t("publish.publish.blocked.dirty"));
  blockerReasons.push(...gateBlockerParts);
  if (!confirmed && draftId) blockerReasons.push(t("publish.publish.blocked.unconfirmed"));
  const publishBlockNote = publishing || canPublish
    ? ""
    : t("publish.publish.blocked", { reason: blockerReasons.join(t("common.enumSep")) || t("publish.publish.blocked.unconfirmed") });
  const renderGate = (gate: Gate): ReactNode => (
    <li key={gate.id} className="wb-gate" data-status={gate.status}>
      <div className="wb-gate__head">
        <span className="wb-gate__label">{publishGateLabel(gate)}</span>
        <span className="wb-gate__status" data-tone={gate.status === "ok" ? "ok" : gate.status === "blocked" ? "danger" : "warn"}>
          <Icon icon={gateStatusIcon(gate.status)} size={12} />
          {gateStatusLabel(gate.status)}
        </span>
      </div>
      {/* 逐条 items 已经在说「具体差在哪」，再印一遍 gate.reason 只是把同一件事讲两遍；
          只有后端一条明细都没给时才退回去显示这句总结。 */}
      {gate.reason &&
      (gate.items.length === 0 ||
        (gate.status !== "ok" && !gate.items.some((row) => row.ok === false))) ? (
        <div className="wb-gate__reason">{formatPublishDurationText(gate.reason)}</div>
      ) : null}
      <ul className="wb-gate__items">
        {gate.items.map((item, index) => (
          <li key={String(index)} data-ok={item.ok ? "true" : "false"}>
            <span className="wb-gate__mark" aria-hidden="true">
              <Icon icon={item.ok ? Check : X} size={12} />
            </span>
            {formatPublishDurationText(pickString(item, ["text"]))}
          </li>
        ))}
      </ul>
    </li>
  );

  return (
    <div className="wb-publish-panel" data-testid="summary-publish-panel" data-project-id={projectId} data-summary-id={summaryId}>
      <PageToolbar>
        <span className="wb-page__meta" data-testid="publish-meta">
          <PublishCount label={t("publish.title.count", { count: titleCount, max: titleMax })} over={titleCount > titleMax} testId="publish-title-count" />
          <span aria-hidden="true">·</span>
          <PublishCount label={t("publish.content.count", { count: bodyCount }) + " / " + BODY_MAX_CHARS} over={bodyCount > BODY_MAX_CHARS} testId="publish-content-count" />
        </span>
        <span className="wb-page__spacer" />
        <Toolbar
          label={t("publish.toolbar.label")}
          primary={{
            id: "publish",
            label: t("publish.publish"),
            icon: Send,
            onSelect: requestPublish,
            disabled: !canPublish,
            title: dirty ? t("publish.draft.dirtyBlock") : undefined,
            testId: "publish-submit",
          }}
          primaryNote={publishBlockNote}
          secondary={[
            { id: "save", label: t("publish.save"), icon: Save, onSelect: saveDraft, testId: "publish-save" },
            {
              id: "refresh",
              label: t("publish.refresh"),
              icon: RefreshCw,
              iconClassName: refreshSpin.spinClassName,
              onSelect: () => refreshSpin.trigger(previewState.reload),
              testId: "publish-refresh",
            },
          ]}
        />
      </PageToolbar>

      {/* Batch C · C4：原来各占一行的 4 层状态/提示条并成一条，窄窗靠 flex-wrap 换行而不是截断。 */}
      <PublishStatusBar statusText={recordStatusLabel(draftStatus)} tone={draftTone(draftStatus)} dirty={dirty}>
        <PublishOverview bvid={boundBvid} aid={boundAid} summaryVersion={summaryVersion} />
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

      <div className="wb-publish-grid">
        <PageSection title={t("publish.editor.title")} testId="publish-editor-section">
          <label className="wb-field">
            <span className="wb-field__label">{t("publish.field.title")}</span>
            <input className="wb-input" data-testid="publish-title" value={title} onChange={(event) => { setTitle(event.target.value); setDirty(true); }} />
          </label>
          <label className="wb-field">
            <span className="wb-field__label">{t("publish.binding.label")}</span>
            <div className="wb-inline">
              <input
                className="wb-input"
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
              <button type="button" className="wb-button wb-button--secondary" data-testid="publish-resolve-video" onClick={resolveVideo} disabled={!bindValue.trim()}>{t("publish.resolveVideo")}</button>
              <button type="button" className="wb-button wb-button--secondary" data-testid="publish-bind" onClick={bindVideo} disabled={!bindValue.trim() || binding}>{t("publish.binding.action")}</button>
            </div>
            {boundBvid ? <span className="wb-page__meta" data-testid="publish-bound">{t("publish.binding.current", { bvid: boundBvid })}</span> : null}
            {resolved ? (
              <span className="wb-page__meta">
                {pickString(resolved, ["bvid"])} / av{pickString(resolved, ["aid"])} / {pickString(resolved, ["title"])} / {pickString(resolved, ["up_name"])}
              </span>
            ) : null}
            {resolveError ? <ErrorLine message={resolveError} /> : null}
          </label>
          <label className="wb-field">
            <span className="wb-field__label">{t("publish.field.content")}</span>
            <textarea className="wb-textarea" data-testid="publish-content" rows={8} value={content} onChange={(event) => { setContent(event.target.value); setDirty(true); }} />
          </label>
          {sanitized ? <div className="wb-page__notice" data-testid="publish-note-sanitized">{t("publish.note.sanitized")}</div> : null}
          <div className="wb-publish-actions">
            <button type="button" className="wb-button wb-button--secondary wb-publish-copy" data-testid="publish-copy" onClick={copyBody} disabled={!content.trim()}>{t("publish.copy")}</button>
            <button type="button" className="wb-button wb-button--secondary" data-testid="publish-regenerate" onClick={() => regenerate("all")} disabled={!draftId}>{t("publish.regenerate")}</button>
            {/* 低频动作收进 ···：正文下方原来并排 5 颗同样厚描边的按钮，主次完全读不出来。 */}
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
              </div>
            </Popover>
            <span className="wb-page__spacer" />
            {/* 删除草稿留在按钮栏最右、保持可直接点击（parity-b5 真窗直接点这个 testid）；
                视觉上用幽灵键 + 危险红字和左边两颗次级按钮彻底分开。 */}
            <button type="button" className="wb-button wb-button--ghost wb-button--ghost-danger" data-testid="publish-delete" onClick={() => setDeleteOpen(true)} disabled={!canDelete}>{t("publish.delete")}</button>
          </div>
        </PageSection>

        <PageSection title={t("publish.checklist.title")} testId="publish-checklist-section">
          <ul className="wb-gate-list" data-testid="publish-gates">
            {failedGates.map(renderGate)}
            {gates.gates.length === 0 ? <li className="wb-page__empty-inline">{t("publish.checklist.empty")}</li> : null}
          </ul>
          {passedGates.length > 0 ? (
            <div className="wb-gate-passed" data-open={passedOpen ? "true" : "false"}>
              <button
                type="button"
                className="wb-gate-passed__summary"
                aria-expanded={passedOpen}
                data-testid="publish-gates-passed-toggle"
                onClick={() => setPassedOpen((open) => !open)}
              >
                <span>
                  {failedGates.length === 0
                    ? t("publish.gates.allPassed", { count: passedGates.length })
                    : t("publish.gates.passed", { count: passedGates.length })}
                </span>
                {passedOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              </button>
              {passedOpen ? (
                <ul className="wb-gate-list" data-testid="publish-gates-passed">
                  {passedGates.map(renderGate)}
                </ul>
              ) : null}
            </div>
          ) : null}
          {/* 裸复选框：外面那圈描边让它看起来像一个可点的按钮，但它不是。 */}
          <label className="wb-check">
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
            <thead>
              <tr>
                <th>{t("publish.col.title")}</th>
                <th>{t("publish.col.note")}</th>
                <th>{t("publish.col.status")}</th>
                <th>{t("publish.col.time")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {records.map((record, index) => {
                const id = pickString(record, ["id"]);
                const status = pickString(record, ["status"]);
                const rowNoteId = pickString(record, ["note_id"]);
                const url = pickString(record, ["url"]);
                const failure = pickString(record, ["error"]);
                const stamp = pickString(record, ["withdrawn_at"]) || pickString(record, ["published_at"]) || pickString(record, ["created_at"]);
                return (
                  <tr key={id || String(index)}>
                    <td>
                      {pickString(record, ["title"]) || "-"}
                      {failure ? <div className="wb-page__meta">{failure}</div> : null}
                    </td>
                    <td className="wb-mono">{rowNoteId || "-"}</td>
                    <td><span className="wb-status-pill" data-tone={recordTone(status)}>{recordStatusLabel(status)}</span></td>
                    <td className="wb-mono">{stamp || "-"}</td>
                    <td>
                      <div className="wb-publish-actions">
                        <button type="button" className="wb-button wb-button--ghost" onClick={() => openVideo(url)} disabled={!url}>{t("publish.records.openVideo")}</button>
                        <button type="button" className="wb-button wb-button--ghost" onClick={() => selectDraft(id)} disabled={!id}>{t("publish.records.detail")}</button>
                        <button type="button" className="wb-button wb-button--ghost" data-testid="publish-withdraw-row" onClick={() => requestWithdraw(id)} disabled={status !== "published" || !rowNoteId}>{t("publish.withdraw")}</button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {records.length === 0 ? <tr><td colSpan={5} className="wb-page__empty-inline">{t("publish.records.empty")}</td></tr> : null}
            </tbody>
          </table>
          <div className="wb-page__meta">{t("publish.records.withdrawHint")}</div>
        </PageSection>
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
