/**
 * SummaryPage.tsx —— 总结台（M6-1）。
 * 项目总结走 summary.start/refine/get；轻量总结走 summary.light.probe/prepare。
 */
import { useMemo, useState, type ReactNode } from "react";
import { FileText, Link2, Play, RefreshCw, Sparkles, Upload } from "lucide-react";

import { DropZone, type DropHandled } from "../components/DropZone";
import { Select } from "../components/ui/Select";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { useSummaryMode } from "../workspace/summary-mode";
import { asRecord, asRows, ErrorLine, formatMs, PageFrame, PageSection, PageToolbar, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";

export function SummaryPage(): ReactNode {
  const { mode } = useSummaryMode();
  return mode === "light" ? <LightSummary /> : <ProjectSummary />;
}

function ProjectSummary(): ReactNode {
  const { project, refresh } = useActiveProject();
  const projectId = project?.id ?? "";
  const [role, setRole] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [danmaku, setDanmaku] = useState<string>("");
  const [refine, setRefine] = useState<string>("");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const optionsState = useAsyncData(async () => {
    const [rolesRaw, modelsRaw] = await Promise.all([
      callRawRpc("summary.roles"),
      callRawRpc("summary.models"),
    ]);
    const roles = asRecord(rolesRaw);
    const models = asRecord(modelsRaw);
    return {
      roles: asRows(roles.roles),
      defaultRole: pickString(roles, ["default"]),
      models: asRows(models.items),
      defaultModel: pickString(models, ["default"]),
      configured: Boolean(models.configured),
    };
  }, []);

  const summaryState = useAsyncData(async () => {
    if (!projectId) return null;
    return asRecord(await callRawRpc("summary.get", { id: projectId }));
  }, [projectId]);

  const effectiveRole = role || optionsState.data?.defaultRole || "";
  const effectiveModel = model || optionsState.data?.defaultModel || "";
  const latest = asRecord(summaryState.data?.summary);
  const content = pickString(latest, ["content_md"]);
  const versions = asRows(summaryState.data?.versions);
  const totals = asRecord(summaryState.data?.totals);
  const roleName = (key: string): string => {
    const found = (optionsState.data?.roles ?? []).find((item) => pickString(item, ["key"]) === key);
    return found ? pickString(found, ["name"]) || key : key || "—";
  };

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
        danmaku: danmaku.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
        model: effectiveModel,
      }));
      const job = asRecord(raw.job);
      return t("summary.started", { id: pickString(job, ["id"]) });
    });
  };

  const exportMarkdown = (): void => {
    if (!content) return;
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = (projectId || "summary") + ".md";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 0);
    setMessage(t("summary.export.done"));
  };

  const refineNow = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("summary.refine", {
        project_id: projectId,
        requirement: refine,
        role: effectiveRole,
        model: effectiveModel,
      }));
      const job = asRecord(raw.job);
      return t("summary.refine.started", { id: pickString(job, ["id"]) });
    });
  };

  if (!projectId) {
    return <PageFrame testId="summary-page"><div className="wb-page__empty-inline" data-testid="summary-empty">{t("page.noProject")}</div></PageFrame>;
  }

  return (
    <PageFrame testId="summary-page" className="wb-page--summary">
      <PageToolbar>
        <Select
          value={effectiveRole}
          onValueChange={setRole}
          options={(optionsState.data?.roles ?? []).map((item) => ({ value: pickString(item, ["key"]), label: pickString(item, ["name"]) || pickString(item, ["key"]) }))}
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

      {message ? <div className="wb-page__notice" data-testid="summary-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}
      {optionsState.error ? <ErrorLine message={optionsState.error} /> : null}
      {!optionsState.loading && optionsState.data && !optionsState.data.configured ? <div className="wb-page__notice">{t("summary.noModel")}</div> : null}

      <PageSection title={t("summary.danmaku.title")} hint={t("summary.danmaku.hint")} testId="summary-danmaku-section">
        <textarea className="wb-textarea" rows={3} value={danmaku} placeholder={t("summary.danmaku.placeholder")} onChange={(event) => setDanmaku(event.target.value)} />
      </PageSection>

      <div className="wb-summary-grid">
        <PageSection title={t("summary.editor.title")} hint={latest && Object.keys(latest).length ? t("summary.editor.meta", { version: pickNumber(latest, ["version"]) ?? 1, chars: pickNumber(latest, ["chars"]) ?? 0 }) : undefined} actions={content ? <button type="button" className="wb-button wb-button--secondary" onClick={exportMarkdown} data-testid="summary-export">{t("summary.export")}</button> : undefined} testId="summary-editor-section">
          {summaryState.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
          {!summaryState.loading && !content ? <div className="wb-page__empty-inline" data-testid="summary-no-content">{t("summary.editor.empty")}</div> : null}
          {content ? <pre className="wb-summary-content" data-testid="summary-content">{content}</pre> : null}
        </PageSection>

        <PageSection title={t("summary.versions.title")} hint={t("summary.versions.hint", { count: versions.length })} testId="summary-versions-section">
          <ul className="wb-version-list" data-testid="summary-versions">
            {versions.map((version) => (
              <li key={pickString(version, ["id"])} className="wb-version-list__item">
                <span className="wb-mono">v{pickNumber(version, ["version"]) ?? 1}</span>
                <span>{roleName(pickString(version, ["role"]))}</span>
                <span className="wb-mono">{pickNumber(version, ["chars"]) ?? 0} {t("summary.chars")}</span>
              </li>
            ))}
            {versions.length === 0 ? <li className="wb-page__empty-inline">{t("summary.versions.empty")}</li> : null}
          </ul>
          <div className="wb-page__meta" data-testid="summary-totals">{t("summary.totals", { calls: pickNumber(totals, ["calls"]) ?? 0, tokens: pickNumber(totals, ["total_tokens"]) ?? 0 })}</div>
        </PageSection>
      </div>

      <PageSection title={t("summary.refine.title")} hint={t("summary.refine.hint")} testId="summary-refine-section">
        <div className="wb-summary-refine">
          <input className="wb-input" value={refine} placeholder={t("summary.refine.placeholder")} onChange={(event) => setRefine(event.target.value)} data-testid="summary-refine-input" />
          <button type="button" className="wb-button wb-button--secondary" onClick={refineNow} disabled={refine.trim().length < 4} data-testid="summary-refine-button">{t("summary.refine.button")}</button>
        </div>
      </PageSection>
    </PageFrame>
  );
}

function LightSummary(): ReactNode {
  const { setMode } = useSummaryMode();
  const { select } = useActiveProject();
  const [url, setUrl] = useState<string>("");
  const [probe, setProbe] = useState<Obj | null>(null);
  const [prepared, setPrepared] = useState<Obj | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const run = async (task: () => Promise<string>): Promise<void> => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      setMessage(await task());
    } catch (caught) {
      setError(resolveUnknownError(caught));
    } finally {
      setBusy(false);
    }
  };

  const parse = (): void => {
    void run(async () => {
      setProbe(asRecord(await callRawRpc("summary.light.probe", { url: url.trim() })));
      return t("summary.light.parse.done");
    });
  };

  const pickSubtitle = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("fs.pick", { kind: "file" }));
      const path = pickString(raw, ["path"]);
      if (!path) return t("summary.light.pick.canceled");
      const payload = asRecord(await callRawRpc("summary.light.prepare", { url: url.trim(), path }));
      setPrepared(payload);
      return t("summary.light.prepared", { title: pickString(payload, ["title"]) || path, segments: pickNumber(payload, ["segments"]) ?? 0 });
    });
  };

  const prepare = (): void => {
    void run(async () => {
      const payload = asRecord(await callRawRpc("summary.light.prepare", { url: url.trim() }));
      setPrepared(payload);
      return t("summary.light.prepared", { title: pickString(payload, ["title"]), segments: pickNumber(payload, ["segments"]) ?? 0 });
    });
  };

  const acceptDroppedSubtitle = (handled: DropHandled): void => {
    const file = handled.filtered.accepted[0];
    if (!file) return;
    void run(async () => {
      const payload = asRecord(await callRawRpc("summary.light.prepare", { url: url.trim(), path: file.path }));
      setPrepared(payload);
      return t("summary.light.prepared", { title: pickString(payload, ["title"]) || file.name, segments: pickNumber(payload, ["segments"]) ?? 0 });
    });
  };

  const startSummary = (): void => {
    if (!prepared) return;
    const projectId = pickString(prepared, ["project_id"]);
    if (!projectId) return;
    select(projectId);
    setMode("project");
  };

  const tracks = asRows(asRecord(probe).subtitles);
  const items = asRows(asRecord(probe).items);

  return (
    <DropZone stage="summary" onFiles={acceptDroppedSubtitle} testId="summary-light-drop">
      <PageFrame testId="summary-page" className="wb-page--summary-light">
      <PageSection title={t("summary.light.title")} hint={t("summary.light.hint")} testId="summary-light-section">
        <div className="wb-light-row">
          <label className="wb-light-row__field">
            <span className="wb-field__label">{t("summary.light.label")}</span>
            <input
              className="wb-input wb-light-row__input"
              data-testid="summary-light-url"
              value={url}
              placeholder={t("summary.light.placeholder")}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && url.trim() && !busy) parse();
              }}
            />
          </label>
          <button type="button" className="wb-button wb-button--secondary wb-light-row__button" onClick={parse} disabled={!url.trim() || busy} data-testid="summary-light-parse">{t("summary.light.parse")}</button>
          <button type="button" className="wb-button wb-button--secondary wb-light-row__button" onClick={pickSubtitle} disabled={busy} data-testid="summary-light-pick">{t("summary.light.pick")}</button>
        </div>
      </PageSection>

      {message ? <div className="wb-page__notice" data-testid="summary-light-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}

      {probe ? (
        <PageSection title={t("summary.light.probe.title")} hint={pickString(probe, ["title"])} testId="summary-light-probe">
          <dl className="wb-detail__grid">
            <dt>{t("summary.light.probe.up")}</dt><dd>{pickString(probe, ["up_name"]) || "—"}</dd>
            <dt>{t("summary.light.probe.count")}</dt><dd className="wb-mono">{items.length}</dd>
            <dt>{t("summary.light.probe.duration")}</dt><dd className="wb-mono">{formatMs(pickNumber(probe, ["duration_ms"]))}</dd>
            <dt>{t("summary.light.probe.login")}</dt><dd>{probe.logged_in ? t("summary.light.probe.loggedIn") : t("summary.light.probe.loggedOut")}</dd>
          </dl>
          <ul className="wb-track-list">
            {tracks.map((track, index) => (
              <li key={String(index)} className="wb-track-list__item">
                <span>{pickString(track, ["label", "lang", "language"]) || t("summary.light.track")}</span>
                <span className="wb-mono">{pickString(track, ["lang", "language"])}</span>
              </li>
            ))}
            {tracks.length === 0 ? <li className="wb-page__empty-inline">{pickString(probe, ["note"]) || t("summary.light.noTrack")}</li> : null}
          </ul>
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
          <div className="wb-page__actions">
            <button type="button" className="wb-button wb-button--primary" onClick={startSummary} data-testid="summary-light-start"><Play size={14} /> {t("summary.light.start")}</button>
          </div>
        </PageSection>
      ) : null}
      </PageFrame>
    </DropZone>
  );
}
