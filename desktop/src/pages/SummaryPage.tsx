/**
 * SummaryPage.tsx —— 总结台（M6-1）。
 * 项目总结走 summary.start/refine/get；轻量总结走 summary.light.probe/prepare。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Play, RefreshCw, Sparkles } from "lucide-react";

import { DropZone, type DropHandled } from "../components/DropZone";
import { Select } from "../components/ui/Select";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { localizeConfiguredRoleHint, localizeSummaryRole, type JsonPrimitive } from "../i18n/semantics";
import { callRawRpc } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
import { useActiveProject } from "../workspace/active-project";
import { useSummaryMode } from "../workspace/summary-mode";
import { asRecord, asRows, ErrorLine, formatMs, PageFrame, PageSection, PageToolbar, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";
import { SummaryMarkdown } from "./SummaryMarkdown";
import { SummaryPublishPanel } from "./PublishPage";
import { SummaryUsageCard } from "./SummaryUsageCard";
import {
  applyIfLatest,
  beginLightRequest,
  buildLightPrepareParams,
  isLatestLightRequest,
  isPendingSummaryDropConsumed,
  localSubtitleTakeover,
  nextPendingSummaryDrop,
  type LightRequest,
  type PendingSummaryDrop,
} from "./summary-drop";

type SummaryOptions = {
  roles: Obj[];
  defaultRole: string;
  models: Obj[];
  defaultModel: string;
  configured: boolean;
  /** 配置里的角色被退役 / 写错时的回落提示（S2 语义码 + 参数 + 后端原文）。 */
  configuredHint: string;
  configuredHintCode: string;
  configuredHintParams: Record<string, JsonPrimitive> | null;
};

type JobRef = {
  id: string;
  projectId: string;
};

const TERMINAL_JOB_STATUSES = new Set(["succeeded", "failed", "canceled", "cancelled", "interrupted", "skipped"]);

/** 清掉 yt-dlp 偶尔把语言码粘在显示名后的尾巴（Englishen → English）。 */
function cleanTrackLabel(label: string, lan: string): string {
  const code = lan.trim().toLowerCase().replace(/_/g, "-").split("-")[0];
  let text = label.trim();
  if (code && text.toLowerCase().endsWith(code) && text.length > code.length) {
    const cut = text.slice(0, -code.length).replace(/[\s_/()\-]+$/g, "");
    if (cut && !cut.toLowerCase().endsWith(code)) text = cut;
  }
  return text || label || lan;
}

function exportNoteText(raw: Obj): string {
  const code = pickString(raw, ["note_code"]);
  if (code === "summary.export.note.cache") return t("summary.export.note.cache");
  if (code === "summary.export.note.partialFrames") return t("summary.export.note.partialFrames");
  if (code === "summary.export.note.noSource") return t("summary.export.note.noSource");
  if (code === "summary.export.note.noFrames") return t("summary.export.note.noFrames");
  if (code === "summary.export.note.noTimeline") return t("summary.export.note.noTimeline");
  const notes = Array.isArray(raw.notes) ? raw.notes : [];
  const first = notes.find((item) => typeof item === "string" && item.trim());
  return typeof first === "string" ? first.trim() : "";
}

async function loadSummaryOptions(): Promise<SummaryOptions> {
  const [rolesRaw, modelsRaw] = await Promise.all([
    callRawRpc("summary.roles"),
    callRawRpc("summary.models"),
  ]);
  const roles = asRecord(rolesRaw);
  const models = asRecord(modelsRaw);
  const hintParams = roles.configured_hint_params;
  return {
    roles: asRows(roles.roles),
    defaultRole: pickString(roles, ["default"]),
    models: asRows(models.items),
    defaultModel: pickString(models, ["default"]),
    configured: Boolean(models.configured),
    configuredHint: pickString(roles, ["configured_hint"]),
    configuredHintCode: pickString(roles, ["configured_hint_code"]),
    configuredHintParams:
      hintParams && typeof hintParams === "object" ? (hintParams as Record<string, JsonPrimitive>) : null,
  };
}

/** 角色下拉选项：显示名优先走 summary.role.<key>.name，没有词条才用后端原文。 */
function roleOptions(roles: Obj[]): { value: string; label: string }[] {
  return roles.map((item) => {
    const key = pickString(item, ["key"]);
    const label = localizeSummaryRole({ key, name: pickString(item, ["name"]) }).name;
    return { value: key, label: label || key };
  });
}

/** 当前选中角色的标语 / 备注，加上「配置里的角色被退役或写错」的回落提示。 */
function roleMetaFor(
  options: SummaryOptions | null,
  roleKey: string,
): { tagline: string; note: string; hint: string } {
  if (!options) return { tagline: "", note: "", hint: "" };
  const row = options.roles.find((item) => pickString(item, ["key"]) === roleKey) ?? null;
  const text = localizeSummaryRole({
    key: roleKey,
    name: row ? pickString(row, ["name"]) : "",
    tagline: row ? pickString(row, ["tagline"]) : "",
    note: row ? pickString(row, ["note"]) : "",
  });
  return {
    tagline: text.tagline,
    note: text.note,
    hint: localizeConfiguredRoleHint(options.configuredHintCode, options.configuredHintParams, options.configuredHint),
  };
}

export function SummaryPage(): ReactNode {
  const { mode, setMode } = useSummaryMode();
  const [activeJob, setActiveJob] = useState<JobRef | null>(null);
  const [pendingDrop, setPendingDrop] = useState<PendingSummaryDrop | null>(null);
  const dropSeq = useRef<number>(0);

  /**
   * 整窗拖放的接收点必须挂在**父组件**上：`GlobalDropLayer` 只把 `wb:global-drop`
   * 广播给已挂载的 `<DropZone onFiles>`，而轻量总结在 `mode === "project"` 时根本
   * 不渲染（历史缺陷：项目总结视图里拖入字幕静默丢弃）。这里常驻**唯一一个**
   * `stage="summary"` 的接收区，两种模式下都在。
   */
  const onSummaryDrop = (handled: DropHandled): void => {
    const next = nextPendingSummaryDrop(handled, dropSeq.current + 1);
    // 没有可用的本地字幕：不改模式、不改子视图
    if (!next) return;
    dropSeq.current = next.seq;
    setPendingDrop(next);
    setMode("light");
  };

  return (
    <DropZone stage="summary" onFiles={onSummaryDrop} testId="summary-light-drop">
      {mode === "light"
        ? (
          <LightSummary
            pendingDrop={pendingDrop}
            onConsumePendingDrop={(seq) => setPendingDrop((current) => (current && current.seq === seq ? null : current))}
            onJobStarted={setActiveJob}
          />
        )
        : mode === "collection"
          ? <CollectionSummary />
          : <ProjectSummary activeJob={activeJob} onJobStarted={setActiveJob} onJobDone={() => setActiveJob(null)} />}
    </DropZone>
  );
}

function ProjectSummary({ activeJob, onJobStarted, onJobDone }: { activeJob: JobRef | null; onJobStarted: (job: JobRef) => void; onJobDone: () => void }): ReactNode {
  const { project, refresh } = useActiveProject();
  const { projectView, setProjectView } = useSummaryMode();
  const projectId = project?.id ?? "";
  const [role, setRole] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [selectedSummaryId, setSelectedSummaryId] = useState<string>("");
  const [danmakuOverride, setDanmakuOverride] = useState<boolean | null>(null);
  const [refine, setRefine] = useState<string>("");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<"folder" | "zip">("folder");
  const [exportIncludeFrames, setExportIncludeFrames] = useState(true);
  const [exportMaxFrames, setExportMaxFrames] = useState(16);
  const [exportDir, setExportDir] = useState("");
  const [exportBusy, setExportBusy] = useState(false);

  const optionsState = useAsyncData(loadSummaryOptions, []);

  const summaryState = useAsyncData(async () => {
    if (!projectId) return null;
    const params: Obj = { id: projectId };
    if (selectedSummaryId) params.summary_id = selectedSummaryId;
    return asRecord(await callRawRpc("summary.get", params));
  }, [projectId, selectedSummaryId]);

  useEffect(() => {
    setSelectedSummaryId("");
    setDanmakuOverride(null);
    setExportOpen(false);
  }, [projectId]);

  useEffect(() => {
    if (!activeJob || activeJob.projectId !== projectId) return undefined;
    let cancelled = false;
    let timer: number | null = null;
    const poll = async (): Promise<void> => {
      try {
        const raw = asRecord(await callRawRpc("job.get", { id: activeJob.id }));
        if (!pickString(raw, ["id"])) {
          if (!cancelled) {
            summaryState.reload();
            onJobDone();
          }
          return;
        }
        const status = pickString(raw, ["status"]).toLowerCase();
        if (TERMINAL_JOB_STATUSES.has(status)) {
          if (!cancelled) {
            if (status === "failed") {
              setError(pickString(raw, ["error_message"]) || t("summary.job.failed"));
            } else {
              setMessage(t("summary.job.done"));
            }
            summaryState.reload();
            onJobDone();
          }
          return;
        }
      } catch {
        // 事件通道是主通道；轮询只是兜底，单次失败不打断。
      }
      if (!cancelled) {
        timer = window.setTimeout(() => { void poll(); }, 1500);
      }
    };
    timer = window.setTimeout(() => { void poll(); }, 500);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeJob, projectId, summaryState.reload, onJobDone]);

  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      const name = String(event.name);
      if (name !== "job.finished") return;
      const payload = asRecord(event.payload);
      const job = asRecord(payload.job);
      if (pickString(job, ["type"]) !== "summary.run") return;
      summaryState.reload();
      onJobDone();
    });
    return () => {
      if (typeof off === "function") off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, summaryState.reload, onJobDone]);

  const effectiveRole = role || optionsState.data?.defaultRole || "";
  const effectiveModel = model || optionsState.data?.defaultModel || "";
  const summaryData = asRecord(summaryState.data);
  const viewSummary = asRecord(summaryData.summary);
  const content = pickString(viewSummary, ["content_md", "markdown"]) || pickString(asRecord(viewSummary.content), ["summary_md", "markdown"]);
  const versions = asRows(summaryData.versions);
  const totals = asRecord(summaryData.totals);
  const currentSummaryId = pickString(summaryData, ["current_id"]) || pickString(versions[0] ?? {}, ["id"]);
  const viewingSummaryId = selectedSummaryId || currentSummaryId;
  const currentVersionRow = versions.find((version) => pickString(version, ["id"]) === currentSummaryId);
  const currentVersionNumber = pickNumber(currentVersionRow ?? {}, ["version"]);
  const viewVersionNumber = pickNumber(viewSummary, ["version"]);
  const isHistorical = Boolean(selectedSummaryId) && selectedSummaryId !== currentSummaryId;

  const danmakuStatus = asRecord(summaryData.danmaku);
  const hasDanmakuEnabled = Object.prototype.hasOwnProperty.call(danmakuStatus, "enabled");
  const danmakuEnabled = danmakuOverride ?? (hasDanmakuEnabled ? Boolean(danmakuStatus.enabled) : true);
  const hasDanmakuStatus = Boolean(summaryData.danmaku) && typeof summaryData.danmaku === "object";
  const danmakuAvailable = hasDanmakuStatus ? Boolean(danmakuStatus.available) || Boolean(danmakuStatus.can_fetch) : true;
  const danmakuNote = pickString(danmakuStatus, ["note"]) || t("summary.danmaku.statusFallback");

  const roleName = (key: string): string => {
    const found = (optionsState.data?.roles ?? []).find((item) => pickString(item, ["key"]) === key);
    const label = localizeSummaryRole({ key, name: found ? pickString(found, ["name"]) : "" }).name;
    return label || key || "—";
  };
  const roleMeta = roleMetaFor(optionsState.data ?? null, effectiveRole);

  const run = async (task: () => Promise<string>): Promise<void> => {
    setError("");
    setMessage("");
    try {
      setMessage(await task());
      summaryState.reload();
    } catch (caught) {
      setError(resolveUnknownError(caught));
    }
  };

  const start = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("summary.start", {
        project_id: projectId,
        role: effectiveRole,
        model: effectiveModel,
        use_danmaku: danmakuEnabled,
      }));
      const job = asRecord(raw.job);
      const jobId = pickString(job, ["id"]);
      if (jobId) onJobStarted({ id: jobId, projectId });
      return t("summary.started", { id: jobId });
    });
  };

  const pickExportDir = (): void => {
    void (async () => {
      try {
        const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "dir" }));
        if (picked[0]) setExportDir(picked[0]);
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  };

  const exportNotes = (): void => {
    if (!content || exportBusy) return;
    void (async () => {
      setExportBusy(true);
      setError("");
      setMessage("");
      try {
        const params: Obj = {
          project_id: projectId,
          include_frames: exportIncludeFrames,
          max_frames: exportMaxFrames,
          format: exportFormat,
        };
        if (selectedSummaryId) params.summary_id = selectedSummaryId;
        if (exportDir.trim()) params.out_dir = exportDir.trim();
        const raw = asRecord(await callRawRpc("summary.export", params));
        const path = pickString(raw, ["path"]);
        const frames = pickNumber(raw, ["frames_count"]) ?? 0;
        const note = exportNoteText(raw) || (Boolean(raw.degraded) ? t("summary.export.note.noFrames") : "");
        setMessage(note
          ? t("summary.export.doneWithNote", { path, frames, note })
          : t("summary.export.done", { path, frames }));
        setExportOpen(false);
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        setExportBusy(false);
      }
    })();
  };

  const refineNow = (): void => {
    void run(async () => {
      const params: Obj = {
        project_id: projectId,
        requirement: refine,
        role: effectiveRole,
        model: effectiveModel,
      };
      if (selectedSummaryId) params.summary_id = selectedSummaryId;
      const raw = asRecord(await callRawRpc("summary.refine", params));
      const job = asRecord(raw.job);
      const jobId = pickString(job, ["id"]);
      if (jobId) onJobStarted({ id: jobId, projectId });
      return t("summary.refine.started", { id: jobId });
    });
  };

  const restoreVersion = (): void => {
    if (!selectedSummaryId) return;
    void run(async () => {
      const raw = asRecord(await callRawRpc("summary.restore", { project_id: projectId, summary_id: selectedSummaryId }));
      const restored = pickNumber(raw, ["restored_from"]);
      setSelectedSummaryId("");
      return t("summary.history.restored", { version: restored ?? "—" });
    });
  };

  const selectVersion = (id: string): void => {
    setMessage("");
    setSelectedSummaryId(id === currentSummaryId ? "" : id);
  };

  if (!projectId) {
    return <PageFrame testId="summary-page"><div className="wb-page__empty-inline" data-testid="summary-empty">{t("page.noProject")}</div></PageFrame>;
  }

  return (
    <PageFrame testId="summary-page" className="wb-page--summary">
      {projectView === "draft" ? (
        <PageToolbar>
          <Select
            value={effectiveRole}
            onValueChange={setRole}
            options={roleOptions(optionsState.data?.roles ?? [])}
            ariaLabel={t("summary.role")}
            triggerTestId="summary-role"
          />
          <Select
            value={effectiveModel}
            onValueChange={setModel}
            options={(optionsState.data?.models ?? []).map((item) => { const spec = pickString(item, ["spec"]); return { value: spec, label: spec || pickString(item, ["model"]) }; })}
            ariaLabel={t("summary.model")}
            triggerTestId="summary-model"
          />
          <span className="wb-page__spacer" />
          <Toolbar
            label={t("summary.toolbar.label")}
            primary={{ id: "generate", label: t("summary.generate"), icon: Sparkles, onSelect: start, testId: "summary-generate" }}
            secondary={[{ id: "refresh", label: t("summary.refresh"), icon: RefreshCw, onSelect: summaryState.reload, testId: "summary-refresh" }]}
          />
        </PageToolbar>
      ) : null}

      <div className="wb-summary-subviews">
        <div className="wb-segmented" role="group" aria-label={t("summary.projectView.label")} data-testid="summary-project-view">
          <button type="button" aria-pressed={projectView === "draft"} data-view="draft" className="wb-segmented__item" data-testid="summary-view-draft" onClick={() => setProjectView("draft")}>{t("summary.projectView.draft")}</button>
          <button type="button" aria-pressed={projectView === "publish"} data-view="publish" className="wb-segmented__item" data-testid="summary-view-publish" onClick={() => setProjectView("publish")}>{t("summary.projectView.publish")}</button>
        </div>
        {projectView === "publish" ? (
          <span className="wb-summary-subviews__hint" data-testid="summary-publish-hint">
            {viewVersionNumber !== null
              ? t("summary.projectView.publish.hintVersion", {
                version: viewVersionNumber,
                state: isHistorical ? t("summary.projectView.publish.historical") : t("summary.versions.current"),
              })
              : t("summary.projectView.publish.hint")}
          </span>
        ) : null}
      </div>

      {projectView === "publish" ? (
        <SummaryPublishPanel projectId={projectId} summaryId={viewingSummaryId} />
      ) : (
        <>
          {message ? <div className="wb-page__notice" data-testid="summary-message">{message}</div> : null}
          {error ? <ErrorLine message={error} /> : null}
          {optionsState.error ? <ErrorLine message={optionsState.error} /> : null}
          {!optionsState.loading && optionsState.data && !optionsState.data.configured ? <div className="wb-page__notice">{t("summary.noModel")}</div> : null}
          {roleMeta.hint ? <div className="wb-page__notice" data-testid="summary-role-hint">{roleMeta.hint}</div> : null}
          {roleMeta.tagline || roleMeta.note ? (
            <div className="wb-page__notice" data-testid="summary-role-meta">
              {roleMeta.tagline}
              {roleMeta.tagline && roleMeta.note ? t("common.listSep") : null}
              {roleMeta.note}
            </div>
          ) : null}

          <PageSection title={t("summary.danmaku.title")} testId="summary-danmaku-section">
            <div className="wb-danmaku-bar" data-testid="summary-danmaku-status" data-enabled={danmakuEnabled ? "true" : "false"} data-available={danmakuAvailable ? "true" : "false"}>
              <span className="wb-danmaku-bar__dot" aria-hidden="true" />
              <div className="wb-danmaku-bar__body">
                <span className="wb-danmaku-bar__note" data-testid="summary-danmaku-note">{danmakuNote}</span>
              </div>
              <label className="wb-switch">
                <input
                  type="checkbox"
                  data-testid="summary-danmaku-toggle"
                  checked={danmakuEnabled}
                  aria-label={t("summary.danmaku.toggle")}
                  onChange={(event) => setDanmakuOverride(event.target.checked)}
                />
                <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
              </label>
            </div>
          </PageSection>

          <div className="wb-summary-grid">
            <PageSection
              title={t("summary.editor.title")}
              hint={viewSummary && Object.keys(viewSummary).length ? t("summary.editor.meta", { version: viewVersionNumber ?? 1, chars: pickNumber(viewSummary, ["chars"]) ?? 0 }) : undefined}
              actions={content ? <button type="button" className="wb-button wb-button--secondary" onClick={() => setExportOpen((open) => !open)} aria-expanded={exportOpen} data-testid="summary-export">{t("summary.export")}</button> : undefined}
              testId="summary-editor-section"
            >
              {exportOpen ? (
                <div className="wb-note-export" data-testid="summary-export-panel">
                  <div className="wb-note-export__controls">
                    <label className="wb-note-export__field">
                      <span>{t("summary.export.format")}</span>
                      <Select
                        value={exportFormat}
                        onValueChange={(value) => setExportFormat(value === "zip" ? "zip" : "folder")}
                        options={[
                          { value: "folder", label: t("summary.export.format.folder") },
                          { value: "zip", label: t("summary.export.format.zip") },
                        ]}
                        ariaLabel={t("summary.export.format")}
                        triggerTestId="summary-export-format"
                      />
                    </label>
                    <label className="wb-check">
                      <input
                        type="checkbox"
                        checked={exportIncludeFrames}
                        onChange={(event) => setExportIncludeFrames(event.target.checked)}
                        data-testid="summary-export-include-frames"
                      />
                      {t("summary.export.includeFrames")}
                    </label>
                    <label className="wb-note-export__field">
                      <span>{t("summary.export.maxFrames")}</span>
                      <input
                        className="wb-input wb-note-export__number"
                        type="number"
                        min={1}
                        max={64}
                        value={exportMaxFrames}
                        disabled={!exportIncludeFrames}
                        onChange={(event) => setExportMaxFrames(Math.max(1, Math.min(64, Number(event.target.value) || 1)))}
                        data-testid="summary-export-max-frames"
                      />
                    </label>
                    <button type="button" className="wb-button wb-button--ghost" onClick={pickExportDir} data-testid="summary-export-pick-dir">{t("summary.export.pickDir")}</button>
                    <span className="wb-note-export__dir" title={exportDir || t("summary.export.outDirHint")} data-testid="summary-export-dir">{exportDir || t("summary.export.outDirHint")}</span>
                  </div>
                  <div className="wb-note-export__actions">
                    <button type="button" className="wb-button wb-button--ghost" onClick={() => setExportOpen(false)} data-testid="summary-export-cancel">{t("summary.export.cancel")}</button>
                    <button type="button" className="wb-button wb-button--primary" onClick={exportNotes} disabled={exportBusy} data-testid="summary-export-submit">{exportBusy ? t("summary.export.working") : t("summary.export.submit")}</button>
                  </div>
                </div>
              ) : null}
              {isHistorical ? (
                <div className="wb-summary-history" data-testid="summary-history-banner">
                  <span className="wb-summary-history__text">
                    {t("summary.history.banner", { version: viewVersionNumber ?? "—", current: currentVersionNumber ?? "—" })}
                  </span>
                  <span className="wb-summary-history__actions">
                    <button type="button" className="wb-button wb-button--secondary" onClick={restoreVersion} data-testid="summary-restore">{t("summary.history.restore")}</button>
                    <button type="button" className="wb-button wb-button--ghost" onClick={() => setSelectedSummaryId("")} data-testid="summary-history-back">{t("summary.history.back")}</button>
                  </span>
                </div>
              ) : null}
              {summaryState.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
              {!summaryState.loading && !content ? <div className="wb-page__empty-inline" data-testid="summary-no-content">{t("summary.editor.empty")}</div> : null}
              {content ? <SummaryMarkdown text={content} /> : null}
            </PageSection>

            <div className="wb-summary-side">
              <PageSection title={t("summary.versions.title")} hint={t("summary.versions.hint", { count: versions.length })} testId="summary-versions-section">
                <ul className="wb-version-list" data-testid="summary-versions">
                  {versions.map((version) => {
                    const id = pickString(version, ["id"]);
                    const versionNumber = pickNumber(version, ["version"]) ?? 1;
                    const isCurrent = id === currentSummaryId;
                    const isViewing = id === viewingSummaryId;
                    const oneLine = pickString(version, ["one_line"]);
                    return (
                      <li key={id}>
                        <button
                          type="button"
                          className="wb-version-list__item"
                          data-testid={"summary-version-" + versionNumber}
                          data-current={isCurrent ? "true" : "false"}
                          data-viewing={isViewing ? "true" : "false"}
                          aria-pressed={isViewing}
                          aria-label={t("summary.versions.open", { version: versionNumber })}
                          onClick={() => selectVersion(id)}
                        >
                          <span className="wb-version-list__main">
                            <span className="wb-version-list__title">v{versionNumber} · {roleName(pickString(version, ["role"]))}</span>
                            <span className="wb-version-list__meta">{pickNumber(version, ["chars"]) ?? 0} {t("summary.chars")}</span>
                          </span>
                          {isCurrent ? <span className="wb-version-list__badge">{t("summary.versions.current")}</span> : null}
                          {oneLine ? <span className="wb-version-list__sub">{oneLine}</span> : null}
                        </button>
                      </li>
                    );
                  })}
                  {versions.length === 0 ? <li className="wb-page__empty-inline">{t("summary.versions.empty")}</li> : null}
                </ul>
              </PageSection>
              <SummaryUsageCard summary={viewSummary} totals={totals} version={viewVersionNumber} />
            </div>
          </div>

          <PageSection title={t("summary.refine.title")} hint={t("summary.refine.hint")} testId="summary-refine-section">
            <div className="wb-summary-refine">
              <input className="wb-input" value={refine} placeholder={t("summary.refine.placeholder")} onChange={(event) => setRefine(event.target.value)} data-testid="summary-refine-input" />
              <button type="button" className="wb-button wb-button--secondary" onClick={refineNow} disabled={refine.trim().length < 4} data-testid="summary-refine-button">{t("summary.refine.button")}</button>
            </div>
          </PageSection>
        </>
      )}
    </PageFrame>
  );
}

function CollectionSummary(): ReactNode {
  const [selectedTitle, setSelectedTitle] = useState<string>("");
  const [format, setFormat] = useState<"folder" | "zip">("folder");
  const [outDir, setOutDir] = useState<string>("");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<{ id: string } | null>(null);

  const listState = useAsyncData(async () => {
    const raw = asRecord(await callRawRpc("collection.list"));
    return asRows(raw.collections);
  }, []);

  useEffect(() => {
    const rows = listState.data ?? [];
    if (!rows.length) {
      if (selectedTitle) setSelectedTitle("");
      return;
    }
    const exists = rows.some((row) => pickString(row, ["title"]) === selectedTitle);
    if (!selectedTitle || !exists) setSelectedTitle(pickString(rows[0], ["title"]));
  }, [listState.data, selectedTitle]);

  const detailState = useAsyncData(async () => {
    if (!selectedTitle) return null;
    return asRecord(await callRawRpc("summary.collection.get", { id: selectedTitle }));
  }, [selectedTitle]);

  useEffect(() => {
    if (!job) return undefined;
    let cancelled = false;
    let timer: number | null = null;
    const poll = async (): Promise<void> => {
      try {
        const raw = asRecord(await callRawRpc("job.get", { id: job.id }));
        if (!pickString(raw, ["id"])) {
          if (!cancelled) {
            detailState.reload();
            listState.reload();
            setJob(null);
          }
          return;
        }
        const status = pickString(raw, ["status"]).toLowerCase();
        if (TERMINAL_JOB_STATUSES.has(status)) {
          if (!cancelled) {
            if (status === "failed") setError(pickString(raw, ["error_message"]) || t("summary.collection.failed"));
            else setMessage(t("summary.collection.done"));
            detailState.reload();
            listState.reload();
            setJob(null);
          }
          return;
        }
      } catch {
        // 事件通道是主通道；轮询只是兜底。
      }
      if (!cancelled) timer = window.setTimeout(() => { void poll(); }, 1500);
    };
    timer = window.setTimeout(() => { void poll(); }, 500);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job, detailState.reload, listState.reload]);

  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      if (String(event.name) !== "job.finished") return;
      const payload = asRecord(event.payload);
      const job = asRecord(payload.job);
      if (pickString(job, ["type"]) !== "summary.collection") return;
      detailState.reload();
      listState.reload();
      if (pickString(job, ["status"]).toLowerCase() === "failed") {
        setMessage("");
        setError(pickString(job, ["error_message"]) || t("summary.collection.failed"));
      } else {
        setError("");
        setMessage(t("summary.collection.done"));
      }
      setJob(null);
    });
    return () => {
      if (typeof off === "function") off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailState.reload, listState.reload]);

  const rows = listState.data ?? [];
  const current = rows.find((row) => pickString(row, ["title"]) === selectedTitle);
  const detail = asRecord(detailState.data);
  const collection = asRecord(detail.collection);
  const overview = asRecord(detail.overview);
  const overviewContent = pickString(overview, ["content_md", "markdown"]) || pickString(asRecord(overview.content), ["summary_md", "markdown"]);
  const children = asRows(detail.children);
  const summarized = children.filter((child) => Boolean(child.has_summary)).length;

  const generate = (): void => {
    if (!selectedTitle) return;
    setError("");
    setMessage("");
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("summary.collection.overview", { collection: selectedTitle }));
        const jobId = pickString(asRecord(raw.job), ["id"]);
        if (jobId) setJob({ id: jobId });
        setMessage(t("summary.collection.started", { id: jobId }));
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  };

  const pickOutDir = (): void => {
    void (async () => {
      try {
        const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "dir" }));
        if (picked[0]) setOutDir(picked[0]);
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  };

  const exportCollection = (): void => {
    if (!selectedTitle || busy) return;
    void (async () => {
      setBusy(true);
      setError("");
      setMessage("");
      try {
        const params: Obj = {
          collection_id: pickString(collection, ["id"]) || selectedTitle,
          format,
        };
        if (outDir.trim()) params.out_dir = outDir.trim();
        const raw = asRecord(await callRawRpc("summary.export", params));
        setMessage(t("summary.collection.export.done", { path: pickString(raw, ["path"]) }));
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        setBusy(false);
      }
    })();
  };

  if (listState.loading) {
    return <PageFrame testId="summary-collection-page"><div className="wb-page__empty-inline">{t("page.loading")}</div></PageFrame>;
  }
  if (!rows.length) {
    return <PageFrame testId="summary-collection-page"><div className="wb-page__empty-inline" data-testid="summary-collection-empty">{t("summary.collection.empty")}</div></PageFrame>;
  }

  return (
    <PageFrame testId="summary-collection-page" className="wb-page--summary">
      <PageToolbar>
        <Select
          value={selectedTitle}
          onValueChange={setSelectedTitle}
          options={rows.map((row) => ({
            value: pickString(row, ["title"]),
            label: t("summary.collection.option", {
              title: pickString(row, ["title"]),
              items: pickNumber(row, ["items"]) ?? 0,
            }),
          }))}
          ariaLabel={t("summary.collection.select")}
          triggerTestId="summary-collection-select"
        />
        <span className="wb-page__hint" data-testid="summary-collection-status">
          {t("summary.collection.progress", { summarized, total: children.length || (pickNumber(current ?? {}, ["items"]) ?? 0) })}
        </span>
        <span className="wb-page__spacer" />
        <button type="button" className="wb-button wb-button--primary" onClick={generate} disabled={Boolean(job)} data-testid="summary-collection-generate">{t("summary.collection.generate")}</button>
        <button type="button" className="wb-button wb-button--secondary" onClick={() => { detailState.reload(); listState.reload(); }} data-testid="summary-collection-refresh">{t("summary.refresh")}</button>
      </PageToolbar>

      {message ? <div className="wb-page__notice" data-testid="summary-collection-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}
      {listState.error ? <ErrorLine message={listState.error} /> : null}
      {detailState.error ? <ErrorLine message={detailState.error} /> : null}

      <div className="wb-note-export" data-testid="summary-collection-export">
        <div className="wb-note-export__controls">
          <label className="wb-note-export__field">
            <span>{t("summary.export.format")}</span>
            <Select
              value={format}
              onValueChange={(value) => setFormat(value === "zip" ? "zip" : "folder")}
              options={[
                { value: "folder", label: t("summary.export.format.folder") },
                { value: "zip", label: t("summary.export.format.zip") },
              ]}
              ariaLabel={t("summary.export.format")}
              triggerTestId="summary-collection-export-format"
            />
          </label>
          <button type="button" className="wb-button wb-button--ghost" onClick={pickOutDir} data-testid="summary-collection-pick-dir">{t("summary.export.pickDir")}</button>
          <span className="wb-note-export__dir" title={outDir || t("summary.export.outDirHint")}>{outDir || t("summary.export.outDirHint")}</span>
          <span className="wb-page__spacer" />
          <button type="button" className="wb-button wb-button--primary" onClick={exportCollection} disabled={busy || !overviewContent} data-testid="summary-collection-export-submit">{busy ? t("summary.export.working") : t("summary.collection.export")}</button>
        </div>
      </div>

      <PageSection title={t("summary.collection.children.title")} hint={t("summary.collection.children.hint", { count: children.length })} testId="summary-collection-children">
        <ul className="wb-version-list">
          {children.map((child) => {
            const ready = Boolean(child.has_summary);
            return (
              <li key={pickString(child, ["id"])}>
                <div className="wb-version-list__item" data-testid={"summary-collection-child-" + pickString(child, ["id"])} data-ready={ready ? "true" : "false"}>
                  <span className="wb-version-list__main">
                    <span className="wb-version-list__title">{pickString(child, ["title"]) || t("clip.untitled")}</span>
                    <span className="wb-version-list__meta">{ready ? t("summary.collection.child.ready") : t("summary.collection.child.missing")}</span>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      </PageSection>

      <PageSection
        title={t("summary.collection.overview.title")}
        hint={pickNumber(overview, ["version"]) !== null ? t("summary.collection.overview.version", { version: pickNumber(overview, ["version"]) ?? 1 }) : undefined}
        testId="summary-collection-overview"
      >
        {detailState.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
        {!detailState.loading && !overviewContent ? <div className="wb-page__empty-inline" data-testid="summary-collection-no-overview">{t("summary.collection.overview.empty")}</div> : null}
        {overviewContent ? <SummaryMarkdown text={overviewContent} /> : null}
      </PageSection>
    </PageFrame>
  );
}

function LightSummary({ pendingDrop, onConsumePendingDrop, onJobStarted }: {
  pendingDrop: PendingSummaryDrop | null;
  onConsumePendingDrop: (seq: number) => void;
  onJobStarted: (job: JobRef) => void;
}): ReactNode {
  const { setMode } = useSummaryMode();
  const { project, select } = useActiveProject();
  const [lightView, setLightView] = useState<"draft" | "publish">("draft");
  const [url, setUrl] = useState<string>("");
  const [track, setTrack] = useState<string>("");
  const [useAutoSubtitle, setUseAutoSubtitle] = useState<boolean>(false);
  const [role, setRole] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [probe, setProbe] = useState<Obj | null>(null);
  const [prepared, setPrepared] = useState<Obj | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const optionsState = useAsyncData(loadSummaryOptions, []);

  /**
   * 请求代际号：连续拖入 a.srt 与 b.srt 时，先发的慢请求可能后到。
   * 每个请求领一张票，只有票仍是最新时才允许写回 prepared/probe/message/error 与 busy。
   */
  const requestSeq = useRef<number>(0);

  /** 本地字幕接管：清掉上一个 B 站链接留下的解析卡片与字幕轨，避免上下两张卡片互相矛盾。 */
  const takeLocalSubtitle = (request: LightRequest): void => {
    if (!isLatestLightRequest(request, requestSeq.current)) return;
    const takeover = localSubtitleTakeover();
    setProbe(takeover.probe);
    setTrack(takeover.track);
    setPrepared(null);
  };

  const run = async (task: (request: LightRequest) => Promise<string>): Promise<void> => {
    const request = beginLightRequest(requestSeq.current);
    requestSeq.current = request.seq;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const next = await task(request);
      applyIfLatest(request, requestSeq.current, next, setMessage);
    } catch (caught) {
      applyIfLatest(request, requestSeq.current, resolveUnknownError(caught), setError);
    } finally {
      applyIfLatest(request, requestSeq.current, false, setBusy);
    }
  };

  const parse = (): void => {
    void run(async (request) => {
      setPrepared(null);
      const probed = asRecord(await callRawRpc("summary.light.probe", { url: url.trim() }));
      applyIfLatest(request, requestSeq.current, probed, setProbe);
      return t("summary.light.parse.done");
    });
  };

  const probeRecord = asRecord(probe);
  const platform = pickString(probeRecord, ["platform"]) || "bilibili";
  const isYoutube = platform === "youtube";
  const tracks = asRows(probeRecord.subtitles);
  const items = asRows(probeRecord.items);
  // 同一语言可能同时有人工轨和自动轨（yt-dlp 会同时给出 en 的两种）。
  // Select 的 value 只能是语言码，重复值会让 Radix 把两条标签拼在一起（Englishen · AI）。
  const trackOptions: Obj[] = [];
  const seenTrackLanguages = new Set<string>();
  for (const item of tracks) {
    const lan = pickString(item, ["lan"]) || pickString(item, ["language"]);
    if (!lan || seenTrackLanguages.has(lan)) continue;
    seenTrackLanguages.add(lan);
    trackOptions.push(item);
  }
  const trackValue = track || pickString(trackOptions[0] ?? {}, ["lan"]) || pickString(trackOptions[0] ?? {}, ["language"]);
  const effectiveRole = role || optionsState.data?.defaultRole || "";
  const effectiveModel = model || optionsState.data?.defaultModel || "";
  const lightRoleMeta = roleMetaFor(optionsState.data ?? null, effectiveRole);
  const canStart = !busy && (Boolean(prepared) || Boolean(url.trim()));

  const preparePayload = async (path?: string): Promise<Obj> => {
    // 本地字幕只发 path：残留的 url 会让后端先 probe 那个链接、用它的标题顶替本地文件名，
    // lang 只在 URL 分支被消费，对文件无效（见 summary-drop.ts 的说明）。
    const params = buildLightPrepareParams({ url: url.trim(), lang: trackValue, path, use_auto_subtitle: useAutoSubtitle });
    return asRecord(await callRawRpc("summary.light.prepare", params));
  };

  const pickSubtitle = (): void => {
    void run(async (request) => {
      // D17.3：轻量总结选的是字幕文件，交给 Electron 的 subtitle 过滤器（srt/ass/ssa/vtt）。
      const [path] = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "subtitle" }));
      // 取消选文件：什么都没接管，旧状态一律不动
      if (!path) return t("summary.light.pick.canceled");
      takeLocalSubtitle(request);
      const payload = await preparePayload(path);
      applyIfLatest(request, requestSeq.current, payload, setPrepared);
      return t("summary.light.prepared", { title: pickString(payload, ["title"]) || path, segments: pickNumber(payload, ["segments"]) ?? 0 });
    });
  };

  const prepare = (): void => {
    void run(async (request) => {
      const payload = await preparePayload();
      applyIfLatest(request, requestSeq.current, payload, setPrepared);
      return t("summary.light.prepared", { title: pickString(payload, ["title"]), segments: pickNumber(payload, ["segments"]) ?? 0 });
    });
  };

  /**
   * 消费父组件记下的拖放请求：先切回抽取视图，再准备这条本地字幕。
   * 用 seq 判重 —— StrictMode 双挂载或任意重渲染都不会把 `summary.light.prepare`
   * 再发一次；消费后立刻回调清空，避免同一条请求被重复执行。
   */
  const consumedDropSeq = useRef<number>(0);
  useEffect(() => {
    if (!pendingDrop) return;
    if (isPendingSummaryDropConsumed(pendingDrop, consumedDropSeq.current)) return;
    const dropped = pendingDrop;
    consumedDropSeq.current = dropped.seq;
    setLightView("draft");
    onConsumePendingDrop(dropped.seq);
    void run(async (request) => {
      takeLocalSubtitle(request);
      const payload = await preparePayload(dropped.path);
      applyIfLatest(request, requestSeq.current, payload, setPrepared);
      return t("summary.light.prepared", { title: pickString(payload, ["title"]) || dropped.name, segments: pickNumber(payload, ["segments"]) ?? 0 });
    });
  }, [pendingDrop]);

  const extractAndStart = (): void => {
    void run(async (request) => {
      let payload = prepared;
      if (!payload) {
        if (!url.trim()) throw new Error(t("summary.light.needUrl"));
        payload = await preparePayload();
        applyIfLatest(request, requestSeq.current, payload, setPrepared);
      }
      const targetId = pickString(payload, ["project_id"]);
      if (!targetId) throw new Error(t("summary.light.prepareFailed"));
      const raw = asRecord(await callRawRpc("summary.start", {
        project_id: targetId,
        role: effectiveRole,
        model: effectiveModel,
      }));
      const job = asRecord(raw.job);
      const jobId = pickString(job, ["id"]);
      if (jobId) onJobStarted({ id: jobId, projectId: targetId });
      select(targetId);
      setMode("project");
      return t("summary.light.started", { id: jobId });
    });
  };

  const publishProjectId = pickString(prepared ?? {}, ["project_id"]) || project?.id || "";

  return (
    <PageFrame testId="summary-page" className={lightView === "publish" ? "wb-page--summary" : "wb-page--summary-light"}>
      <div className="wb-summary-subviews">
        <div className="wb-segmented" role="group" aria-label={t("summary.light.view.label")} data-testid="summary-light-view">
          <button type="button" aria-pressed={lightView === "draft"} data-view="draft" className="wb-segmented__item" data-testid="summary-light-view-draft" onClick={() => setLightView("draft")}>{t("summary.light.view.extract")}</button>
          <button type="button" aria-pressed={lightView === "publish"} data-view="publish" className="wb-segmented__item" data-testid="summary-light-view-publish" onClick={() => setLightView("publish")}>{t("summary.projectView.publish")}</button>
        </div>
        {lightView === "publish" ? <span className="wb-summary-subviews__hint">{t("summary.light.publish.hint")}</span> : null}
      </div>

      {lightView === "publish" ? (
        <SummaryPublishPanel projectId={publishProjectId} emptyMessage={t("summary.light.publish.empty")} />
      ) : (
        <>
          <PageSection title={t("summary.light.title")} hint={t("summary.light.hint")} testId="summary-light-section">
            <div className="wb-light-row">
              <label className="wb-light-row__field">
                <span className="wb-field__label">{t("summary.light.label")}</span>
                <input
                  className="wb-input wb-light-row__input"
                  data-testid="summary-light-url"
                  value={url}
                  placeholder={t("summary.light.placeholder")}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setPrepared(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && url.trim() && !busy) parse();
                  }}
                />
              </label>
              <button type="button" className="wb-button wb-button--secondary wb-light-row__button" onClick={parse} disabled={!url.trim() || busy} data-testid="summary-light-parse">{t("summary.light.parse")}</button>
              <button type="button" className="wb-button wb-button--secondary wb-light-row__button" onClick={pickSubtitle} disabled={busy} data-testid="summary-light-pick">{t("summary.light.pick")}</button>
            </div>

            <div className="wb-light-params">
              <label className="wb-light-param">
                <span className="wb-field__label">{t("summary.light.role")}</span>
                <Select
                  value={effectiveRole}
                  onValueChange={setRole}
                  options={roleOptions(optionsState.data?.roles ?? [])}
                  ariaLabel={t("summary.light.role")}
                  triggerTestId="summary-light-role"
                />
              </label>
              <label className="wb-light-param">
                <span className="wb-field__label">{t("summary.light.model")}</span>
                <Select
                  value={effectiveModel}
                  onValueChange={setModel}
                  options={(optionsState.data?.models ?? []).map((item) => { const spec = pickString(item, ["spec"]); return { value: spec, label: spec || pickString(item, ["model"]) }; })}
                  ariaLabel={t("summary.light.model")}
                  triggerTestId="summary-light-model"
                />
              </label>
              {tracks.length > 0 ? (
                <label className="wb-light-param">
                  <span className="wb-field__label">{t("summary.light.trackLabel")}</span>
                  <Select
                    value={trackValue}
                    onValueChange={setTrack}
                    options={trackOptions.map((item) => {
                      const lan = pickString(item, ["lan"]) || pickString(item, ["language"]);
                      const rawLabel = pickString(item, ["lan_doc"]) || pickString(item, ["label"]) || lan;
                      const label = cleanTrackLabel(rawLabel, lan);
                      const isAi = item.is_ai === true || item.auto === true;
                      return { value: lan, label: isAi ? label + " · " + t("summary.light.track.ai") : label };
                    })}
                    ariaLabel={t("summary.light.trackLabel")}
                    triggerTestId="summary-light-track"
                  />
                </label>
              ) : null}
              {probeRecord.subtitles_auto_only === true ? (
                <label className="wb-check" data-testid="summary-light-use-auto">
                  <input type="checkbox" checked={useAutoSubtitle} onChange={(event) => setUseAutoSubtitle(event.target.checked)} />
                  <span>{t("summary.light.youtube.useAuto")}</span>
                </label>
              ) : null}
              <span className="wb-light-params__spacer" />
              <button type="button" className="wb-button wb-button--primary" onClick={extractAndStart} disabled={!canStart} data-testid="summary-light-start"><Play size={14} /> {t("summary.light.extractStart")}</button>
            </div>
          </PageSection>

          {message ? <div className="wb-page__notice" data-testid="summary-light-message">{message}</div> : null}
          {error ? <ErrorLine message={error} /> : null}
          {lightRoleMeta.hint ? <div className="wb-page__notice" data-testid="summary-light-role-hint">{lightRoleMeta.hint}</div> : null}
          {lightRoleMeta.tagline || lightRoleMeta.note ? (
            <div className="wb-page__notice" data-testid="summary-light-role-meta">
              {lightRoleMeta.tagline}
              {lightRoleMeta.tagline && lightRoleMeta.note ? t("common.listSep") : null}
              {lightRoleMeta.note}
            </div>
          ) : null}

          {probe ? (
            <PageSection title={t("summary.light.probe.title")} hint={pickString(probe, ["title"])} testId="summary-light-probe">
              <dl className="wb-detail__grid">
                <dt>{t("summary.light.probe.platform")}</dt><dd>{isYoutube ? "YouTube" : "Bilibili"}</dd>
                <dt>{t("summary.light.probe.up")}</dt><dd>{pickString(probe, ["up_name"]) || "—"}</dd>
                <dt>{t("summary.light.probe.count")}</dt><dd className="wb-mono">{items.length}</dd>
                <dt>{t("summary.light.probe.duration")}</dt><dd className="wb-mono">{formatMs(pickNumber(probe, ["duration_ms"]))}</dd>
                {isYoutube ? null : <><dt>{t("summary.light.probe.login")}</dt><dd>{probe.logged_in ? t("summary.light.probe.loggedIn") : t("summary.light.probe.loggedOut")}</dd></>}
              </dl>
              {tracks.length === 0 ? <div className="wb-page__empty-inline">{probeRecord.subtitles_auto_only === true ? t("summary.light.youtube.autoOnly") : pickString(probe, ["note"]) || t("summary.light.noTrack")}</div> : null}
              <div className="wb-page__actions">
                <button type="button" className="wb-button wb-button--secondary" onClick={prepare} disabled={!url.trim() || busy} data-testid="summary-light-prepare">{t("summary.light.prepare")}</button>
              </div>
            </PageSection>
          ) : null}

          {prepared ? (
            <PageSection title={t("summary.light.prepared.title")} testId="summary-light-prepared">
              <dl className="wb-detail__grid">
                <dt>{t("summary.light.prepared.project")}</dt><dd>{pickString(prepared, ["title"])}</dd>
                <dt>{t("summary.light.prepared.segments")}</dt><dd className="wb-mono">{pickNumber(prepared, ["segments"]) ?? 0}</dd>
                <dt>{t("summary.light.prepared.origin")}</dt><dd>{pickString(prepared, ["origin"]) || "—"}</dd>
                <dt>{t("summary.light.prepared.duration")}</dt><dd className="wb-mono">{formatMs((pickNumber(prepared, ["duration_sec"]) ?? 0) * 1000)}</dd>
              </dl>
            </PageSection>
          ) : null}
        </>
      )}
    </PageFrame>
  );
}
