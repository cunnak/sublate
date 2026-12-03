/**
 * SubtitlePage.tsx —— 字幕台（M6-1）。
 * 行表编辑走 subtitle.save，语义编辑走 subtitle.op；优化/翻译/导出都落到真实任务。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Languages, ListTree, RefreshCw, Save, Scissors, Sparkles, Trash2, Upload } from "lucide-react";

import { DropZone, type DropHandled } from "../components/DropZone";
import { Select } from "../components/ui/Select";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { recordSubtitleSnapshotCommand } from "../history/store";
import { HistoryPanel } from "../panels/HistoryPanel";
import { VideoPlayer, type VideoSeekRequest } from "../components/VideoPlayer";
import { findActiveSubtitle } from "../components/video-player-logic";
import { TimelinePanel } from "../panels/TimelinePanel";
import { useActiveProject } from "../workspace/active-project";
import { pathBasename } from "../../shared/path-utils";
import { asRecord, asRows, ErrorLine, formatTime, PageFrame, PageSection, PageToolbar, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";
import {
  applyIfLatestDrop,
  beginDropRequest,
  buildSubtitleLightParams,
  droppedSubtitlePaths,
  firstDroppedSubtitlePath,
  readSubtitlePrepared,
  shouldReloadAfterSubtitleDrop,
  subtitleDropTitle,
} from "./subtitle-drop";

interface Segment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
}

function toSegment(raw: Obj, index: number): Segment {
  return {
    id: pickString(raw, ["id"]) || "seg_" + String(index),
    startMs: pickNumber(raw, ["start_ms"]) ?? 0,
    endMs: pickNumber(raw, ["end_ms"]) ?? 0,
    text: pickString(raw, ["text"]),
  };
}

const TARGETS = [
  { value: "zh", labelKey: "subtitle.target.zh" },
  { value: "en", labelKey: "subtitle.target.en" },
  { value: "ja", labelKey: "subtitle.target.ja" },
] as const;

const EXPORT_MODES = [
  { value: "none", labelKey: "subtitle.export.mode.none" },
  { value: "soft", labelKey: "subtitle.export.mode.soft" },
  { value: "hard", labelKey: "subtitle.export.mode.hard" },
] as const;

export function SubtitlePage(): ReactNode {
  const { project, select, refresh } = useActiveProject();
  const projectId = project?.id ?? "";
  const [segments, setSegments] = useState<Segment[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<string>("");
  const [target, setTarget] = useState<string>("zh");
  const [exportMode, setExportMode] = useState<string>("none");
  const [formats, setFormats] = useState<Set<string>>(new Set(["srt", "ass", "vtt"]));
  const [shiftMs, setShiftMs] = useState<number>(0);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [currentMs, setCurrentMs] = useState<number>(0);
  const [seekRequest, setSeekRequest] = useState<VideoSeekRequest | null>(null);
  const seekSeqRef = useRef(0);
  /**
   * 拖入字幕的请求代际号。连续拖两份时先发的慢请求可能后到，把新结果覆盖回旧值，
   * 所以每次拖放先领票，写回前再核票（见 `subtitle-drop.ts`）。
   */
  const dropSeqRef = useRef(0);
  /**
   * 拖放那一帧捕到的 `projectId` 会过期：RPC 在飞期间 `ActiveProjectProvider` 可能刚
   * 拉完 `library.list`（`""` → `"pj_1"`），或用户顶栏切了项目。闭包里比旧值会让
   * `shouldReloadAfterSubtitleDrop` 误判成「不是当前项目」而跳过 reload。
   * 所以判据一律现读 ref，不读闭包。
   */
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  /**
   * 卸载即作废在飞票号：切到别的阶段后 `import`/`prepare` 可能还在飞，返回时若票号
   * 仍是最新，`applyIfLatestDrop` 会放行 —— 那会在已卸载的页面里 `select(...)`，
   * 把用户当前正在看的全局激活项目劫持走。
   */
  useEffect(() => () => { dropSeqRef.current += 1; }, []);

  const state = useAsyncData(async () => {
    if (!projectId) return null;
    const raw = asRecord(await callRawRpc("subtitle.get", { project_id: projectId }));
    return raw;
  }, [projectId]);

  useEffect(() => {
    const raw = state.data;
    if (!raw) {
      setSegments([]);
      return;
    }
    setSegments(asRows(raw.segments).map(toSegment));
  }, [state.data]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return segments.filter((segment) => !needle || segment.text.toLowerCase().includes(needle));
  }, [segments, filter]);

  const stats = asRecord(state.data?.stats);
  const qc = asRecord(state.data?.qc);
  const sourcePath = pickString(asRecord(state.data), ["source_path"]);
  const durationMs =
    pickNumber(asRecord(state.data), ["duration_ms"]) ??
    Math.round((project?.durationSec ?? 0) * 1000);
  const activeSegment = useMemo(() => findActiveSubtitle(segments, currentMs), [segments, currentMs]);

  const seekToSegment = (segment: Segment): void => {
    seekSeqRef.current += 1;
    setSeekRequest({ ms: segment.startMs, seq: seekSeqRef.current });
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

  const save = (): void => {
    void run(async () => {
      const before = asRows(asRecord(state.data).segments).map((row) => ({ ...row }));
      const after = segments.map((segment) => ({ id: segment.id, start_ms: segment.startMs, end_ms: segment.endMs, text: segment.text }));
      const raw = asRecord(await callRawRpc("subtitle.save", {
        project_id: projectId,
        segments: after,
      }));
      recordSubtitleSnapshotCommand({
        projectId,
        label: t("subtitle.save"),
        summary: t("subtitle.history.summary", { before: before.length, after: after.length }),
        before,
        after,
      });
      return t("subtitle.save.done", { count: pickNumber(raw, ["count"]) ?? segments.length });
    });
  };

  const op = (name: string, extra: Obj): void => {
    void run(async () => {
      await callRawRpc("subtitle.op", { project_id: projectId, op: name, ...extra });
      return t("subtitle.op.done");
    });
  };

  const optimize = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("subtitle.optimize", {
        project_id: projectId,
        batch_size: 0,
        segment_ids: Array.from(selected),
        auto_apply: false,
      }));
      const job = asRecord(asRecord(raw).job);
      return t("subtitle.optimize.started", { id: pickString(job, ["id"]) });
    });
  };

  const translate = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("subtitle.translate", {
        project_id: projectId,
        target,
        layout: "original_top",
        batch_size: 0,
        segment_ids: Array.from(selected),
      }));
      const job = asRecord(asRecord(raw).job);
      return t("subtitle.translate.started", { id: pickString(job, ["id"]) });
    });
  };

  const exportSubtitle = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("subtitle.export", {
        project_id: projectId,
        formats: Array.from(formats),
        mode: exportMode,
        height: 0,
      }));
      const job = asRecord(asRecord(raw).job);
      return job && Object.keys(job).length ? t("subtitle.export.started", { id: pickString(job, ["id"]) }) : t("subtitle.export.done");
    });
  };

  /**
   * 整窗拖入的一份字幕文件（D17.3 热修补）。
   *
   * 路径全部来自 `fs.probe_drop`（前端不判扩展名），所以这里只认 `accepted` 里的
   * `path`。没有可用路径时**什么都不做**：不发 RPC、不切项目、不清当前字幕表——
   * 拖错一个文件不该把用户手上的字幕清空。
   *
   * 后端零改动：`summary.light.prepare({ path })` 的文件分支会读盘、切段、落项目。
   * 它的失败（`segments_from_srt` 不认这个格式、文件读不了）原样变成页面上一条
   * 可读错误，不把用户从当前项目弹走。
   */
  const onSubtitleDrop = (handled: DropHandled): void => {
    const dropped = droppedSubtitlePaths(handled);
    const path = firstDroppedSubtitlePath(handled);
    const params = buildSubtitleLightParams(path);
    if (!params) return;
    // 本页一次只 prepare 一份（后端语义是「一份字幕 → 一个项目」）。拖入多份时
    // 必须把「只处理了第一份」写进提示，否则整窗层那句「已导入 N 个文件」会让人
    // 以为另外几份也进了字幕台。
    const droppedTotal = dropped.length;
    // 后端 title 可能为空：那时用本次拖入首条文件自己的名字兜底（`pathBasename` 走
    // `shared/path-utils.ts`，不手切分隔符——预埋 3）。
    const droppedName =
      String(handled?.filtered?.accepted?.find((file) => String(file?.name ?? "").trim())?.name ?? "").trim() ||
      pathBasename(path);

    const request = beginDropRequest(dropSeqRef.current);
    dropSeqRef.current = request.seq;
    setMessage(t("subtitle.drop.loading"));
    setError("");

    void callRawRpc("summary.light.prepare", params)
      .then((raw) => {
        const prepared = readSubtitlePrepared(raw);
        if (!prepared) {
          applyIfLatestDrop(request, dropSeqRef.current, t("subtitle.drop.noProject"), (text) => {
            setMessage("");
            setError(text);
          });
          return;
        }
        applyIfLatestDrop(request, dropSeqRef.current, prepared, (value) => {
          select(value.projectId);
          refresh();
          // 现读 ref：闭包里的 projectId 是拖放那一帧的，可能在 RPC 在飞期间已经变了
          if (shouldReloadAfterSubtitleDrop(value.projectId, projectIdRef.current)) state.reload();
          setError("");
          // 标题兜底用拖入文件自己的名字（后端 title 为空时），不借用 `clip.untitled`
          const title = subtitleDropTitle(value, droppedName) || t("subtitle.drop.untitled");
          setMessage(
            droppedTotal > 1
              ? t("subtitle.drop.loadedMulti", { title, count: value.segments, total: droppedTotal })
              : t("subtitle.drop.loaded", { title, count: value.segments }),
          );
        });
      })
      .catch((caught: unknown) => {
        applyIfLatestDrop(request, dropSeqRef.current, resolveUnknownError(caught), (text) => {
          setMessage("");
          setError(t("subtitle.drop.failed", { message: text }));
        });
      });
  };

  if (!projectId) {
    return (
      <DropZone stage="subtitle" onFiles={onSubtitleDrop} testId="subtitle-dropzone">
        <PageFrame testId="subtitle-page">
          <div className="wb-page__empty-inline" data-testid="subtitle-empty">{t("page.noProject")}</div>
          {message ? <div className="wb-page__notice" data-testid="subtitle-message">{message}</div> : null}
          {error ? <ErrorLine message={error} /> : null}
        </PageFrame>
      </DropZone>
    );
  }

  return (
    <DropZone stage="subtitle" onFiles={onSubtitleDrop} testId="subtitle-dropzone">
    <PageFrame testId="subtitle-page" className="wb-page--subtitle">
      <PageToolbar>
        <input className="wb-input wb-input--search" data-testid="subtitle-search" value={filter} placeholder={t("subtitle.search.placeholder")} onChange={(event) => setFilter(event.target.value)} />
        <span className="wb-page__meta" data-testid="subtitle-stats">
          {t("subtitle.stats", { count: segments.length, chars: pickNumber(stats, ["chars"]) ?? 0 })}
        </span>
        <span className="wb-page__spacer" />
        <Toolbar
          label={t("subtitle.toolbar.label")}
          primary={{ id: "save", label: t("subtitle.save"), icon: Save, onSelect: save, testId: "subtitle-save" }}
          secondary={[
            { id: "optimize", label: t("subtitle.optimize"), icon: Sparkles, onSelect: optimize, testId: "subtitle-optimize" },
            { id: "translate", label: t("subtitle.translate"), icon: Languages, onSelect: translate, testId: "subtitle-translate" },
            { id: "export", label: t("subtitle.export"), icon: Upload, onSelect: exportSubtitle, testId: "subtitle-export" },
            { id: "refresh", label: t("subtitle.refresh"), icon: RefreshCw, onSelect: state.reload, testId: "subtitle-refresh" },
          ]}
        />
      </PageToolbar>

      {message ? <div className="wb-page__notice" data-testid="subtitle-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}
      {state.error ? <ErrorLine message={state.error} /> : null}

      <div className="wb-subtitle-options">
        <label className="wb-field wb-field--inline">
          <span className="wb-field__label">{t("subtitle.target")}</span>
          <Select value={target} onValueChange={setTarget} options={TARGETS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("subtitle.target")} triggerTestId="subtitle-target" />
        </label>
        <label className="wb-field wb-field--inline">
          <span className="wb-field__label">{t("subtitle.export.mode")}</span>
          <Select value={exportMode} onValueChange={setExportMode} options={EXPORT_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("subtitle.export.mode")} triggerTestId="subtitle-export-mode" />
        </label>
        <div className="wb-check-group">
          {["srt", "ass", "vtt"].map((format) => (
            <label key={format} className="wb-check">
              <input
                type="checkbox"
                checked={formats.has(format)}
                onChange={(event) => setFormats((current) => {
                  const next = new Set(current);
                  if (event.target.checked) next.add(format);
                  else next.delete(format);
                  return next;
                })}
              />
              <span>{format.toUpperCase()}</span>
            </label>
          ))}
        </div>
        <label className="wb-field">
          <span className="wb-field__label">{t("subtitle.shift")}</span>
          <div className="wb-inline">
            <input className="wb-input wb-input--num" type="number" value={shiftMs} step={100} onChange={(event) => setShiftMs(Number(event.target.value))} />
            <button type="button" className="wb-button wb-button--secondary" onClick={() => op("shift", { offset_ms: shiftMs, segment_ids: Array.from(selected) })}>{t("subtitle.shift.apply")}</button>
          </div>
        </label>
      </div>

      <div className="wb-subtitle-workspace">
        <PageSection title={t("subtitle.preview.title")} hint={t("subtitle.preview.hint")} testId="subtitle-preview-section">
          <VideoPlayer
            projectId={projectId}
            sourcePath={sourcePath}
            durationMs={durationMs}
            seekRequest={seekRequest}
            subtitleText={activeSegment?.text ?? ""}
            onTimeUpdate={setCurrentMs}
            testId="subtitle-video"
          />
        </PageSection>

        <PageSection title={t("subtitle.table.title")} hint={t("subtitle.table.hint", { count: visible.length })} testId="subtitle-table-section">
        {state.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
        {!state.loading && segments.length === 0 ? <div className="wb-page__empty-inline" data-testid="subtitle-no-transcript">{t("subtitle.table.empty")}</div> : null}
        {segments.length > 0 ? (
          <table className="wb-table wb-table--subtitle" data-testid="subtitle-table">
            <thead>
              <tr>
                <th className="wb-table__check"><input type="checkbox" aria-label={t("subtitle.selectAll")} checked={selected.size > 0 && selected.size === segments.length} onChange={(event) => setSelected(event.target.checked ? new Set(segments.map((segment) => segment.id)) : new Set())} /></th>
                <th>#</th>
                <th>{t("subtitle.col.time")}</th>
                <th>{t("subtitle.col.text")}</th>
                <th>{t("subtitle.col.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((segment, index) => (
                <tr
                  key={segment.id}
                  className="wb-subtitle-row"
                  data-segment-id={segment.id}
                  data-active={activeSegment?.id === segment.id ? "true" : undefined}
                  onClick={(event) => {
                    const target = event.target as HTMLElement;
                    if (target.closest("button, a, select, textarea")) return;
                    if (target instanceof HTMLInputElement && target.type === "checkbox") return;
                    seekToSegment(segment);
                  }}
                >
                  <td className="wb-table__check"><input type="checkbox" aria-label={segment.id} checked={selected.has(segment.id)} onChange={(event) => setSelected((current) => { const next = new Set(current); if (event.target.checked) next.add(segment.id); else next.delete(segment.id); return next; })} /></td>
                  <td className="wb-mono">{index + 1}</td>
                  <td className="wb-mono wb-nowrap">
                    <button
                      type="button"
                      className="wb-subtitle-time"
                      data-testid="subtitle-seek-row"
                      data-segment-id={segment.id}
                      aria-label={t("subtitle.seekRow", { time: formatTime(segment.startMs) })}
                      title={t("subtitle.seekRow", { time: formatTime(segment.startMs) })}
                      onClick={() => seekToSegment(segment)}
                    >
                      {formatTime(segment.startMs)} → {formatTime(segment.endMs)}
                    </button>
                  </td>
                  <td>
                    <input
                      className="wb-input wb-input--block"
                      value={segment.text}
                      onChange={(event) => setSegments((current) => current.map((item) => item.id === segment.id ? { ...item, text: event.target.value } : item))}
                    />
                  </td>
                  <td className="wb-nowrap">
                    <button type="button" className="wb-icon-btn" aria-label={t("subtitle.split")} title={t("subtitle.split")} onClick={() => op("split", { segment_id: segment.id, at_ms: Math.round((segment.startMs + segment.endMs) / 2) })}><Scissors size={13} /></button>
                    <button type="button" className="wb-icon-btn" aria-label={t("subtitle.merge")} title={t("subtitle.merge")} onClick={() => op("merge", { segment_ids: [segment.id, segments[Math.min(index + 1, segments.length - 1)]?.id] })}><ListTree size={13} /></button>
                    <button type="button" className="wb-icon-btn" aria-label={t("subtitle.delete")} title={t("subtitle.delete")} onClick={() => op("delete", { segment_ids: [segment.id] })}><Trash2 size={13} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        </PageSection>
      </div>

      <PageSection title={t("subtitle.timeline.title")} hint={t("subtitle.timeline.hint")} testId="subtitle-timeline-section">
        <TimelinePanel boundaries={segments.map((segment) => segment.startMs / 1000)} />
      </PageSection>

      <PageSection title={t("panel.history.title")} testId="subtitle-history-section">
        <HistoryPanel />
      </PageSection>

      <div className="wb-subtitle-qc" data-testid="subtitle-qc">
        <span>{t("subtitle.qc.title")}</span>
        <span className="wb-mono">{t("subtitle.qc.score", { score: pickNumber(qc, ["score", "total"]) ?? "—" })}</span>
      </div>
    </PageFrame>
    </DropZone>
  );
}
