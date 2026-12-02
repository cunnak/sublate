/**
 * ClipPage.tsx —— 切片台（M6-1）。
 * 候选生成、时间微调、单段导出与 NLE 交付都走真实 clip.* / nle.info RPC。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Film, RefreshCw, Sparkles, Wand2 } from "lucide-react";

import { Select } from "../components/ui/Select";
import { ScrubbyNumberInput } from "../components/ui/ScrubbyNumberInput";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { NleDeliveryPanel } from "../panels/NleDeliveryPanel";
import { VideoPlayer, type VideoSeekRequest } from "../components/VideoPlayer";
import { TimelinePanel } from "../panels/TimelinePanel";
import { asRecord, asRows, ErrorLine, formatTime, PageFrame, PageSection, PageToolbar, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";

const EXPORT_MODES = [
  { value: "precise", labelKey: "clip.mode.precise" },
  { value: "fast", labelKey: "clip.mode.fast" },
] as const;
const ASPECTS = [
  { value: "16x9", labelKey: "clip.aspect.16x9" },
  { value: "9x16", labelKey: "clip.aspect.9x16" },
  { value: "1x1", labelKey: "clip.aspect.1x1" },
] as const;
const SUBTITLE_MODES = [
  { value: "none", labelKey: "clip.subtitle.none" },
  { value: "soft", labelKey: "clip.subtitle.soft" },
  { value: "hard", labelKey: "clip.subtitle.hard" },
] as const;

interface Candidate {
  id: string;
  title: string;
  startMs: number;
  endMs: number;
  score: number | null;
  status: string;
  kind: string;
}

function toCandidate(raw: Obj, index: number): Candidate {
  return {
    id: pickString(raw, ["id"]) || "cand_" + String(index),
    title: pickString(raw, ["title"]) || t("clip.untitled"),
    startMs: pickNumber(raw, ["start_ms"]) ?? 0,
    endMs: pickNumber(raw, ["end_ms"]) ?? 0,
    score: pickNumber(raw, ["score"]),
    status: pickString(raw, ["status"]) || "draft",
    kind: pickString(raw, ["kind"]),
  };
}

export function ClipPage(): ReactNode {
  const { project } = useActiveProject();
  const projectId = project?.id ?? "";
  const [selectedId, setSelectedId] = useState<string>("");
  const [startMs, setStartMs] = useState<number>(0);
  const [endMs, setEndMs] = useState<number>(0);
  const [title, setTitle] = useState<string>("");
  const [mode, setMode] = useState<string>("precise");
  const [aspect, setAspect] = useState<string>("16x9");
  const [subtitleMode, setSubtitleMode] = useState<string>("none");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [seekRequest, setSeekRequest] = useState<VideoSeekRequest | null>(null);
  const seekSeqRef = useRef(0);

  const state = useAsyncData(async () => {
    if (!projectId) return null;
    return asRecord(await callRawRpc("clip.candidates", { id: projectId }));
  }, [projectId]);

  const candidates = useMemo(() => asRows(state.data?.candidates).map(toCandidate), [state.data]);
  const selected = candidates.find((candidate) => candidate.id === selectedId) ?? candidates[0] ?? null;

  useEffect(() => {
    if (!selected) return;
    setSelectedId(selected.id);
    setStartMs(selected.startMs);
    setEndMs(selected.endMs);
    setTitle(selected.title);
  }, [selected?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!selectedId) return;
    window.dispatchEvent(new CustomEvent("wb:clip-select", { detail: { candidateId: selectedId } }));
  }, [selectedId]);

  useEffect(() => {
    if (endMs <= startMs) return;
    window.dispatchEvent(new CustomEvent("wb:clip-range", { detail: { startMs, endMs } }));
  }, [startMs, endMs]);

  useEffect(() => {
    const onTimelineRange = (event: Event): void => {
      const detail = (event as CustomEvent<{ startMs?: number; endMs?: number }>).detail;
      if (!detail || !Number.isFinite(detail.startMs) || !Number.isFinite(detail.endMs)) return;
      setStartMs(Math.max(0, Number(detail.startMs)));
      setEndMs(Math.max(0, Number(detail.endMs)));
    };
    window.addEventListener("wb:timeline-range", onTimelineRange);
    return () => window.removeEventListener("wb:timeline-range", onTimelineRange);
  }, []);

  const durationMs = pickNumber(asRecord(state.data), ["duration_ms"]) ?? 0;
  const sourcePath = pickString(asRecord(state.data), ["source_path"]);
  const boundaries = useMemo(() => candidates.map((candidate) => candidate.startMs / 1000), [candidates]);

  const selectCandidate = (candidate: Candidate): void => {
    setSelectedId(candidate.id);
    seekSeqRef.current += 1;
    setSeekRequest({ ms: candidate.startMs, seq: seekSeqRef.current });
  };

  const run = async (task: () => Promise<string>): Promise<void> => {
    setError("");
    setMessage("");
    try {
      setMessage(await task());
      state.reload();
    } catch (caught) {
      setError(resolveUnknownError(caught));
    }
  };

  const analyze = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.analyze", { project_id: projectId, kinds: ["highlight", "segment"], count: 8 }));
      const job = asRecord(asRecord(raw).job);
      return t("clip.analyze.started", { id: pickString(job, ["id"]) });
    });
  };

  const create = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.create", { project_id: projectId, kind: "highlight", start_ms: startMs, end_ms: endMs, title }));
      return t("clip.create.done", { id: pickString(asRecord(raw.candidate), ["id"]) || "—" });
    });
  };

  const saveTimes = (): void => {
    if (!selected) return;
    void run(async () => {
      await callRawRpc("clip.update", { id: selected.id, start_ms: startMs, end_ms: endMs, title });
      return t("clip.update.done");
    });
  };

  const exportClip = (): void => {
    if (!selected) return;
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.export", {
        project_id: projectId,
        candidate_id: selected.id,
        mode,
        subtitle_mode: subtitleMode,
        aspect,
      }));
      const job = asRecord(asRecord(raw).job);
      return t("clip.export.started", { id: pickString(job, ["id"]) });
    });
  };

  if (!projectId) {
    return <PageFrame testId="clip-page"><div className="wb-page__empty-inline" data-testid="clip-empty">{t("page.noProject")}</div></PageFrame>;
  }

  return (
    <PageFrame testId="clip-page" className="wb-page--clip">
      <PageToolbar>
        <span className="wb-page__meta" data-testid="clip-meta">{t("clip.meta", { count: candidates.length, duration: formatTime(durationMs) })}</span>
        <span className="wb-page__spacer" />
        <Toolbar
          label={t("clip.toolbar.label")}
          primary={{ id: "analyze", label: t("clip.analyze"), icon: Sparkles, onSelect: analyze, testId: "clip-analyze" }}
          secondary={[
            { id: "create", label: t("clip.create"), icon: Film, onSelect: create, testId: "clip-create" },
            { id: "save", label: t("clip.update"), icon: Wand2, onSelect: saveTimes, disabled: !selected, testId: "clip-save" },
            { id: "export", label: t("clip.export"), icon: Film, onSelect: exportClip, disabled: !selected, testId: "clip-export" },
            { id: "refresh", label: t("clip.refresh"), icon: RefreshCw, onSelect: state.reload, testId: "clip-refresh" },
          ]}
        />
      </PageToolbar>

      {message ? <div className="wb-page__notice" data-testid="clip-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}
      {state.error ? <ErrorLine message={state.error} /> : null}

      <div className="wb-clip-top">
        <PageSection title={t("workspace.panel.clip.player")} hint={t("clip.preview.hint")} testId="clip-preview-section">
          <VideoPlayer
            projectId={projectId}
            sourcePath={sourcePath}
            durationMs={durationMs}
            seekRequest={seekRequest}
            segmentRange={endMs > startMs ? { startMs, endMs, label: title || selected?.title || "" } : null}
            testId="clip-video"
          />
        </PageSection>
        <div className="wb-clip-side">
        <PageSection title={t("clip.list.title")} hint={t("clip.list.hint")} testId="clip-list-section">
          {state.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
          {!state.loading && candidates.length === 0 ? <div className="wb-page__empty-inline" data-testid="clip-no-candidates">{t("clip.list.empty")}</div> : null}
          <ul className="wb-candidate-list" data-testid="clip-candidates">
            {candidates.map((candidate) => (
              <li key={candidate.id}>
                <button type="button" className="wb-candidate" data-selected={selected?.id === candidate.id ? "true" : undefined} onClick={() => selectCandidate(candidate)}>
                  <span className="wb-candidate__title">{candidate.title}</span>
                  <span className="wb-candidate__meta wb-mono">{formatTime(candidate.startMs)} → {formatTime(candidate.endMs)}</span>
                  <span className="wb-candidate__score wb-mono">{candidate.score === null ? "—" : String(candidate.score)}</span>
                </button>
              </li>
            ))}
          </ul>
        </PageSection>

        <PageSection title={t("clip.editor.title")} hint={selected ? selected.id : t("clip.editor.empty")} testId="clip-editor-section">
          {!selected ? <div className="wb-page__empty-inline">{t("clip.editor.empty")}</div> : (
            <div className="wb-clip-editor">
              <label className="wb-field">
                <span className="wb-field__label">{t("clip.field.title")}</span>
                <input className="wb-input" value={title} onChange={(event) => setTitle(event.target.value)} />
              </label>
              <div className="wb-clip-times">
                <ScrubbyNumberInput label={t("clip.field.start")} value={startMs} defaultValue={0} min={0} max={Math.max(0, durationMs)} step={10} unit="ms" onChange={setStartMs} testId="clip-start" />
                <ScrubbyNumberInput label={t("clip.field.end")} value={endMs} defaultValue={0} min={0} max={Math.max(0, durationMs)} step={10} unit="ms" onChange={setEndMs} testId="clip-end" />
              </div>
              <div className="wb-clip-options">
                <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("clip.field.mode")}</span><Select value={mode} onValueChange={setMode} options={EXPORT_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("clip.field.mode")} triggerTestId="clip-mode" /></label>
                <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("clip.field.aspect")}</span><Select value={aspect} onValueChange={setAspect} options={ASPECTS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("clip.field.aspect")} triggerTestId="clip-aspect" /></label>
                <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("clip.field.subtitle")}</span><Select value={subtitleMode} onValueChange={setSubtitleMode} options={SUBTITLE_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("clip.field.subtitle")} triggerTestId="clip-subtitle" /></label>
              </div>
            </div>
          )}
        </PageSection>
        </div>
      </div>

      <PageSection className="wb-clip-timeline" title={t("clip.timeline.title")} hint={t("clip.timeline.hint")} testId="clip-timeline-section">
        <TimelinePanel boundaries={boundaries} />
      </PageSection>

      <PageSection title={t("clip.nle.title")} hint={t("clip.nle.hint")} testId="clip-nle-section">
        <NleDeliveryPanel projectId={projectId} candidateId={selected?.id ?? ""} />
      </PageSection>
    </PageFrame>
  );
}
