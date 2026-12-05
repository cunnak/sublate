/**
 * ClipPage.tsx —— 切片台（M6-1）。
 * 候选生成、时间微调、单段导出与 NLE 交付都走真实 clip.* / nle.info RPC。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Film, RefreshCw, Sparkles, Wand2 } from "lucide-react";

import { DropZone, type DropHandled } from "../components/DropZone";
import { Select } from "../components/ui/Select";
import { ScrubbyNumberInput } from "../components/ui/ScrubbyNumberInput";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { NleDeliveryPanel } from "../panels/NleDeliveryPanel";
import "../styles/nle-multi-select.css";
import { VideoPlayer, type VideoSeekRequest } from "../components/VideoPlayer";
import { TimelinePanel } from "../panels/TimelinePanel";
import { asRecord, asRows, ErrorLine, formatTime, PageFrame, PageSection, PageToolbar, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";
import {
  applyIfLatestDrop,
  beginDropRequest,
  buildClipImportParams,
  collectClipDropPaths,
  readClipImportOutcome,
  shouldReloadAfterClipDrop,
} from "./clip-drop";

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
  const { project, select, refresh } = useActiveProject();
  const projectId = project?.id ?? "";
  const [selectedId, setSelectedId] = useState<string>("");
  /** 多选勾选清单（唯一 owner 在页面）；勾选不改变 selectedId，预览与单段编辑不受影响。 */
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [orderMode, setOrderMode] = useState<"timeline" | "selection">("timeline");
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
  /**
   * 拖入素材的请求代际号。连续拖两批时先发的慢请求可能后到，把新结果覆盖回旧值，
   * 所以每次拖放先领票，写回前再核票（见 `clip-drop.ts`）。
   */
  const dropSeqRef = useRef(0);
  /**
   * 拖放那一帧捕到的 `projectId` 会过期：`import.local` 要跑 ffprobe 并抽缩略图，在飞期间
   * `ActiveProjectProvider` 可能刚拉完 `library.list`（`""` → `"pj_1"`），或用户顶栏切了
   * 项目。闭包里比旧值会让 `shouldReloadAfterClipDrop` 误判成「不是当前项目」而跳过 reload。
   * 所以判据一律现读 ref，不读闭包。
   */
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  /**
   * 卸载即作废在飞票号：切到别的阶段后 `import.local` 可能还在飞（ffprobe + 抽缩略图很慢），
   * 返回时若票号仍是最新，`applyIfLatestDrop` 会放行 —— 那会在已卸载的页面里 `select(...)`，
   * 把用户当前正在看的全局激活项目劫持走。
   */
  useEffect(() => () => { dropSeqRef.current += 1; }, []);

  const state = useAsyncData(async () => {
    if (!projectId) return null;
    return asRecord(await callRawRpc("clip.candidates", { id: projectId }));
  }, [projectId]);

  const candidates = useMemo(() => asRows(state.data?.candidates).map(toCandidate), [state.data]);
  const selected = candidates.find((candidate) => candidate.id === selectedId) ?? candidates[0] ?? null;

  /** 候选列表刷新后，已消失的 id 不留在勾选清单里。 */
  useEffect(() => {
    setCheckedIds((prev) => {
      const next = prev.filter((id) => candidates.some((candidate) => candidate.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, [candidates]);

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

  const toggleChecked = (candidateId: string): void => {
    setCheckedIds((prev) => (
      prev.includes(candidateId) ? prev.filter((id) => id !== candidateId) : [...prev, candidateId]
    ));
  };

  const selectAllCandidates = (): void => setCheckedIds(candidates.map((candidate) => candidate.id));

  const clearChecked = (): void => setCheckedIds([]);

  /** 未勾选任何候选时回落当前单选；勾选后按勾选顺序作为多选清单。 */
  const deliverCandidateIds = checkedIds.length > 0 ? checkedIds : selected ? [selected.id] : [];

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

  /**
   * 整窗拖入的一批视频/音频（D17.3 热修补）。
   *
   * 路径全部来自 `fs.probe_drop`（前端不判扩展名）。没有可用路径时**什么都不做**：
   * 不发 RPC、不切项目。后端零改动：复用 `import.local({ paths, recursive: true })`，
   * 它返回 `{ imported, skipped, failed, total }`。
   *
   * 三种落点各说各的：
   *   - 有新素材 → 切到新项目，说「已导入 N 个」；
   *   - 全部已在库里 → 切到那个既有项目，说「已经在素材库里」；
   *   - 一条 project_id 都没拿到 → 不切项目，页面报可读错误。
   */
  const onClipDrop = (handled: DropHandled): void => {
    const params = buildClipImportParams(collectClipDropPaths(handled));
    if (!params) return;

    const request = beginDropRequest(dropSeqRef.current);
    dropSeqRef.current = request.seq;
    setMessage(t("clip.drop.importing"));
    setError("");

    void callRawRpc("import.local", params)
      .then((raw) => {
        const outcome = readClipImportOutcome(raw);
        applyIfLatestDrop(request, dropSeqRef.current, outcome, (value) => {
          if (value.status === "noProject") {
            setMessage("");
            setError(t("clip.drop.noProject"));
            return;
          }
          select(value.targetId);
          refresh();
          // 现读 ref：闭包里的 projectId 是拖放那一帧的，可能在 RPC 在飞期间已经变了
          if (shouldReloadAfterClipDrop(value.targetId, projectIdRef.current)) state.reload();
          setError("");
          if (value.status === "reused") {
            // reused 也可能夹着失败（2 个文件里 1 个已在库、1 个损坏 → imported=0、failed=1），
            // 早退只报「已在素材库里」会把那条失败整个吞掉。
            setMessage(
              value.failed > 0
                ? t("clip.drop.reusedPartial", { failed: value.failed })
                : t("clip.drop.reused"),
            );
            return;
          }
          setMessage(
            value.failed > 0
              ? t("clip.drop.partial", { count: value.imported, failed: value.failed })
              : t("clip.drop.imported", { count: value.imported }),
          );
        });
      })
      .catch((caught: unknown) => {
        applyIfLatestDrop(request, dropSeqRef.current, resolveUnknownError(caught), (text) => {
          setMessage("");
          setError(t("clip.drop.failed", { message: text }));
        });
      });
  };

  if (!projectId) {
    return (
      <DropZone stage="clip" onFiles={onClipDrop} testId="clip-dropzone">
        <PageFrame testId="clip-page">
          <div className="wb-page__empty-inline" data-testid="clip-empty">{t("page.noProject")}</div>
          {message ? <div className="wb-page__notice" data-testid="clip-message">{message}</div> : null}
          {error ? <ErrorLine message={error} /> : null}
        </PageFrame>
      </DropZone>
    );
  }

  return (
    <DropZone stage="clip" onFiles={onClipDrop} testId="clip-dropzone">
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
          <div className="wb-clip-select" data-testid="clip-multi-select-bar">
            <span className="wb-clip-select__count" data-testid="clip-multi-select-count">
              {t("clip.multi.count", { count: checkedIds.length })}
            </span>
            <button
              type="button"
              className="wb-button wb-button--ghost wb-clip-select__button"
              data-testid="clip-select-all"
              onClick={selectAllCandidates}
              disabled={candidates.length === 0 || checkedIds.length === candidates.length}
            >
              {t("clip.multi.selectAll")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--ghost wb-clip-select__button"
              data-testid="clip-clear-selection"
              onClick={clearChecked}
              disabled={checkedIds.length === 0}
            >
              {t("clip.multi.clear")}
            </button>
            <div className="wb-clip-select__order">
              <span className="wb-clip-select__label" title={t("clip.multi.orderHint")}>{t("clip.multi.order")}</span>
              <button
                type="button"
                className="wb-button wb-button--ghost wb-clip-select__mode"
                data-testid="clip-order-mode-timeline"
                aria-pressed={orderMode === "timeline"}
                onClick={() => setOrderMode("timeline")}
              >
                {t("nle.order.timeline")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--ghost wb-clip-select__mode"
                data-testid="clip-order-mode-selection"
                aria-pressed={orderMode === "selection"}
                onClick={() => setOrderMode("selection")}
              >
                {t("nle.order.selection")}
              </button>
            </div>
          </div>
          <ul className="wb-candidate-list" data-testid="clip-candidates">
            {candidates.map((candidate) => {
              const checked = checkedIds.includes(candidate.id);
              return (
                <li key={candidate.id} className="wb-candidate-row" data-checked={checked ? "true" : "false"}>
                  <input
                    type="checkbox"
                    className="wb-candidate-checkbox"
                    data-testid="clip-candidate-checkbox"
                    data-candidate-id={candidate.id}
                    aria-label={t("clip.candidate.select", { title: candidate.title })}
                    checked={checked}
                    onChange={() => toggleChecked(candidate.id)}
                  />
                  <button type="button" className="wb-candidate" data-selected={selected?.id === candidate.id ? "true" : undefined} onClick={() => selectCandidate(candidate)}>
                    <span className="wb-candidate__title">{candidate.title}</span>
                    <span className="wb-candidate__meta wb-mono">{formatTime(candidate.startMs)} → {formatTime(candidate.endMs)}</span>
                    <span className="wb-candidate__score wb-mono">{candidate.score === null ? "—" : String(candidate.score)}</span>
                  </button>
                </li>
              );
            })}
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
        <NleDeliveryPanel projectId={projectId} candidateId={selected?.id ?? ""} candidateIds={deliverCandidateIds} orderMode={orderMode} />
      </PageSection>
    </PageFrame>
    </DropZone>
  );
}
