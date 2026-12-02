/**
 * MergePage.tsx —— 合并导出（M6-1）。
 * 片段排序增删走本地清单；预检/合并且及导出队列都走真实 RPC，入队前做 1.5× 空间预检。
 */
import { useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, FolderOpen, Merge, Plus, RefreshCw, Trash2, Upload } from "lucide-react";

import { isWindowsPath, truncatePathMiddle } from "../../shared/path-utils";
import { DropZone, type DropHandled } from "../components/DropZone";
import { Select } from "../components/ui/Select";
import { ScrubbyNumberInput } from "../components/ui/ScrubbyNumberInput";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
import { asRecord, asRows, ErrorLine, formatBytes, formatMs, PageFrame, PageSection, PageToolbar, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";

const SIZE_OPTIONS = [
  { value: "source", labelKey: "merge.size.source" },
  { value: "1920x1080", labelKey: "merge.size.1080p" },
  { value: "1280x720", labelKey: "merge.size.720p" },
  { value: "1080x1920", labelKey: "merge.size.vertical" },
  { value: "custom", labelKey: "merge.size.custom" },
] as const;
const FPS_OPTIONS = ["0", "24", "25", "30", "50", "60"];
const MODE_OPTIONS = [
  { value: "auto", labelKey: "merge.mode.auto" },
  { value: "quick", labelKey: "merge.mode.quick" },
  { value: "precise", labelKey: "merge.mode.precise" },
] as const;
const SUBTITLE_OPTIONS = [
  { value: "none", labelKey: "merge.subtitle.none" },
  { value: "soft", labelKey: "merge.subtitle.soft" },
  { value: "hard", labelKey: "merge.subtitle.hard" },
] as const;

interface SourceRow {
  path: string;
  name: string;
  projectId: string;
  projectTitle: string;
  bytes: number | null;
  durationMs: number | null;
  origin: string;
}

function toSource(raw: Obj): SourceRow {
  return {
    path: pickString(raw, ["path"]),
    name: pickString(raw, ["name"]),
    projectId: pickString(raw, ["project_id"]),
    projectTitle: pickString(raw, ["project_title"]),
    bytes: pickNumber(raw, ["bytes"]),
    durationMs: pickNumber(raw, ["duration_ms"]),
    origin: pickString(raw, ["origin"]),
  };
}

export function MergePage(): ReactNode {
  const [query, setQuery] = useState<string>("");
  const [paths, setPaths] = useState<string[]>([]);
  const [size, setSize] = useState<string>("source");
  const [customWidth, setCustomWidth] = useState<number>(1920);
  const [customHeight, setCustomHeight] = useState<number>(1080);
  const [fps, setFps] = useState<string>("0");
  const [mode, setMode] = useState<string>("auto");
  const [subtitleMode, setSubtitleMode] = useState<string>("none");
  const [codec, setCodec] = useState<string>("auto");
  const [outDir, setOutDir] = useState<string>("");
  const [outName, setOutName] = useState<string>("");
  const [preflight, setPreflight] = useState<Obj | null>(null);
  const [mergeJob, setMergeJob] = useState<string>("");
  const [mergeOutput, setMergeOutput] = useState<string>("");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const sourcesState = useAsyncData(async () => {
    const raw = asRecord(await callRawRpc("merge.sources", { project_id: "", query }));
    return { clips: asRows(raw.clips).map(toSource), library: asRows(raw.library).map(toSource) };
  }, [query]);

  const clips = sourcesState.data?.clips ?? [];
  const library = sourcesState.data?.library ?? [];
  const allSources = useMemo(() => [...clips, ...library], [clips, library]);

  const resolution = size === "source"
    ? { width: 0, height: 0 }
    : size === "custom"
      ? { width: customWidth, height: customHeight }
      : (() => {
          const [w, h] = size.split("x").map(Number);
          return { width: w, height: h };
        })();

  const run = async (task: () => Promise<string>): Promise<void> => {
    setError("");
    setMessage("");
    try {
      setMessage(await task());
      sourcesState.reload();
    } catch (caught) {
      setError(resolveUnknownError(caught));
    }
  };

  const add = (path: string): void => {
    if (!path) return;
    setPaths((current) => (current.includes(path) ? current : [...current, path]));
    setPreflight(null);
    setMergeJob("");
  };

  const acceptDroppedMedia = (handled: DropHandled): void => {
    const added = handled.filtered.accepted.map((file) => file.path).filter(Boolean);
    if (!added.length) return;
    setPaths((current) => Array.from(new Set([...current, ...added])));
    setPreflight(null);
    setMessage(t("merge.drop.added", { count: added.length }));
  };

  const pickFile = (): void => {
    void run(async () => {
      // D17.3：一次多选多个合并源视频；路径拆解走共用逻辑（paths 优先、path 按 | 兜底）。
      const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "files" }));
      if (!picked.length) return t("merge.pick.canceled");
      setPaths((current) => Array.from(new Set([...current, ...picked])));
      setPreflight(null);
      setMergeJob("");
      return t("merge.drop.added", { count: picked.length });
    });
  };

  const pickOutDir = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("fs.pick", { kind: "dir" }));
      const path = pickString(raw, ["path"]);
      if (path) setOutDir(path);
      return path || t("merge.pick.canceled");
    });
  };

  const move = (index: number, delta: number): void => {
    setPaths((current) => {
      const next = [...current];
      const target = index + delta;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setPreflight(null);
  };

  const preflightNow = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("merge.preflight", { paths, width: resolution.width, height: resolution.height, fps: Number(fps) }));
      setPreflight(raw);
      const output = asRecord(raw.output);
      if (!outDir) setOutDir(pickString(output, ["dir"]));
      if (!outName) setOutName(pickString(output, ["name"]));
      return t("merge.preflight.done", { count: asRows(raw.items).length });
    });
  };

  const start = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("merge.start", {
        paths,
        mode,
        out_dir: outDir,
        out_name: outName,
        width: resolution.width,
        height: resolution.height,
        fps: Number(fps),
      }));
      const job = asRecord(asRecord(raw).job);
      const id = pickString(job, ["id"]);
      setMergeJob(id);
      setMergeOutput(pickString(asRecord(raw), ["output"]));
      return t("merge.start.done", { id });
    });
  };

  const enqueueExport = (): void => {
    void run(async () => {
      const estimate = asRecord(asRecord(preflight).estimate);
      const precise = asRecord(estimate.precise);
      const estimatedBytes = pickNumber(precise, ["size_bytes"]) ?? pickNumber(precise, ["bytes"]) ?? 0;
      const hardware = asRecord(await callRawRpc("system.hardware.summary"));
      const free = pickNumber(hardware, ["disk_free_bytes"]);
      if (free !== null && estimatedBytes > 0 && free < estimatedBytes * 1.5) {
        throw new Error(t("merge.queue.spaceShort", { need: formatBytes(estimatedBytes * 1.5), free: formatBytes(free) }));
      }
      const targetPath = mergeOutput || (outDir && outName ? outDir.replace(/[\\/]+$/, "") + (isWindowsPath(outDir) ? "\\" : "/") + outName : outName);
      const durationSec = (pickNumber(preflight ?? {}, ["total_ms"]) ?? 0) / 1000;
      const first = allSources.find((row) => row.path === paths[0]);
      await callRawRpc("export.queue.enqueue", {
        items: [{
          project_id: first?.projectId || "merge",
          title: outName || t("merge.queue.title"),
          output_path: targetPath,
          duration_sec: durationSec,
          params: { subtitle_mode: subtitleMode, source_paths: paths },
        }],
      });
      return t("merge.queue.done");
    });
  };

  const estimateRows = asRows(asRecord(preflight).items);
  const estimate = asRecord(asRecord(preflight).estimate);
  const quick = asRecord(estimate.quick);

  return (
    <DropZone stage="merge" testId="merge-dropzone" onFiles={acceptDroppedMedia}>
      <PageFrame testId="merge-page" className="wb-page--merge">
      <PageToolbar>
        <input className="wb-input wb-input--search" value={query} placeholder={t("merge.search.placeholder")} onChange={(event) => setQuery(event.target.value)} />
        <span className="wb-page__spacer" />
        <Toolbar
          label={t("merge.toolbar.label")}
          primary={{ id: "start", label: t("merge.start"), icon: Merge, onSelect: start, disabled: paths.length < 2, testId: "merge-start" }}
          secondary={[
            { id: "preflight", label: t("merge.preflight"), icon: RefreshCw, onSelect: preflightNow, disabled: paths.length === 0, testId: "merge-preflight" },
            { id: "pick", label: t("merge.pick.file"), icon: Plus, onSelect: pickFile, testId: "merge-pick-file" },
            { id: "enqueue", label: t("merge.queue"), icon: Upload, onSelect: enqueueExport, disabled: !preflight || !outName, testId: "merge-enqueue" },
          ]}
        />
      </PageToolbar>

      {message ? <div className="wb-page__notice" data-testid="merge-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}
      {sourcesState.error ? <ErrorLine message={sourcesState.error} /> : null}

      <div className="wb-merge-grid">
        <PageSection title={t("merge.sequence.title")} hint={t("merge.sequence.hint", { count: paths.length })} testId="merge-sequence-section">
          <ul className="wb-merge-list" data-testid="merge-list">
            {paths.map((path, index) => (
              <li key={path} className="wb-merge-list__item">
                <span className="wb-mono wb-merge-list__index">{index + 1}</span>
                <span className="wb-merge-list__path" title={path}>{truncatePathMiddle(path, 72)}</span>
                <button type="button" className="wb-icon-btn" aria-label={t("merge.up")} onClick={() => move(index, -1)}><ArrowUp size={13} /></button>
                <button type="button" className="wb-icon-btn" aria-label={t("merge.down")} onClick={() => move(index, 1)}><ArrowDown size={13} /></button>
                <button type="button" className="wb-icon-btn" aria-label={t("merge.remove")} onClick={() => { setPaths((current) => current.filter((item) => item !== path)); setPreflight(null); }}><Trash2 size={13} /></button>
              </li>
            ))}
            {paths.length === 0 ? <li className="wb-page__empty-inline">{t("merge.sequence.empty")}</li> : null}
          </ul>

          <div className="wb-merge-options">
            <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("merge.field.size")}</span><Select value={size} onValueChange={setSize} options={SIZE_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("merge.field.size")} triggerTestId="merge-size" /></label>
            <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("merge.field.fps")}</span><Select value={fps} onValueChange={setFps} options={FPS_OPTIONS.map((value) => ({ value, label: value === "0" ? t("merge.fps.source") : value + " fps" }))} ariaLabel={t("merge.field.fps")} triggerTestId="merge-fps" /></label>
            <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("merge.field.mode")}</span><Select value={mode} onValueChange={setMode} options={MODE_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("merge.field.mode")} triggerTestId="merge-mode" /></label>
            <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("merge.field.subtitle")}</span><Select value={subtitleMode} onValueChange={setSubtitleMode} options={SUBTITLE_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("merge.field.subtitle")} triggerTestId="merge-subtitle" /></label>
            <label className="wb-field wb-field--inline" title={t("merge.codec.hint")}><span className="wb-field__label">{t("merge.field.codec")}</span><Select value={codec} onValueChange={setCodec} options={[{ value: "auto", label: t("merge.codec.auto") }]} ariaLabel={t("merge.field.codec")} triggerTestId="merge-codec" /></label>
            <div className="wb-merge-size-pair" data-testid="merge-size-pair">
              <ScrubbyNumberInput label={t("merge.field.width")} value={resolution.width || 1920} defaultValue={1920} min={320} max={7680} step={2} displayText={size === "source" ? t("merge.size.source") : undefined} onChange={(value) => { setSize("custom"); setCustomWidth(value); }} testId="merge-width" />
              <ScrubbyNumberInput label={t("merge.field.height")} value={resolution.height || 1080} defaultValue={1080} min={240} max={4320} step={2} displayText={size === "source" ? t("merge.size.source") : undefined} onChange={(value) => { setSize("custom"); setCustomHeight(value); }} testId="merge-height" />
            </div>
          </div>

          <div className="wb-merge-output">
            <label className="wb-field"><span className="wb-field__label">{t("merge.field.outDir")}</span><div className="wb-inline"><input className="wb-input" value={outDir} onChange={(event) => setOutDir(event.target.value)} /><button type="button" className="wb-button wb-button--secondary" onClick={pickOutDir}><FolderOpen size={14} /> {t("merge.browse")}</button></div></label>
            <label className="wb-field"><span className="wb-field__label">{t("merge.field.outName")}</span><input className="wb-input" value={outName} onChange={(event) => setOutName(event.target.value)} /></label>
          </div>
          {mergeJob ? <div className="wb-page__meta">{t("merge.job", { id: mergeJob })}</div> : null}
        </PageSection>

        <PageSection title={t("merge.sources.title")} hint={t("merge.sources.hint", { clips: clips.length, library: library.length })} testId="merge-sources-section">
          <div className="wb-source-group">
            <h4 className="wb-source-group__title">{t("merge.sources.clips")}</h4>
            <ul className="wb-source-list">
              {clips.map((row) => (
                <li key={row.path} className="wb-source-list__item">
                  <span className="wb-source-list__name" title={row.path}>{row.name}</span>
                  <span className="wb-mono">{formatMs(row.durationMs)}</span>
                  <span className="wb-mono">{formatBytes(row.bytes)}</span>
                  <button type="button" className="wb-button wb-button--secondary" onClick={() => add(row.path)}>{t("merge.add")}</button>
                </li>
              ))}
              {clips.length === 0 ? <li className="wb-page__empty-inline">{t("merge.sources.empty")}</li> : null}
            </ul>
          </div>
          <div className="wb-source-group">
            <h4 className="wb-source-group__title">{t("merge.sources.library")}</h4>
            <ul className="wb-source-list">
              {library.map((row) => (
                <li key={row.path} className="wb-source-list__item">
                  <span className="wb-source-list__name" title={row.path}>{row.name}</span>
                  <span className="wb-mono">{formatMs(row.durationMs)}</span>
                  <span className="wb-mono">{formatBytes(row.bytes)}</span>
                  <button type="button" className="wb-button wb-button--secondary" onClick={() => add(row.path)}>{t("merge.add")}</button>
                </li>
              ))}
              {library.length === 0 ? <li className="wb-page__empty-inline">{t("merge.sources.empty")}</li> : null}
            </ul>
          </div>
        </PageSection>
      </div>

      {preflight ? (
        <PageSection title={t("merge.preflight.title")} hint={t("merge.preflight.hint")} testId="merge-preflight-section">
          <table className="wb-table">
            <thead><tr><th>{t("merge.col.file")}</th><th>{t("merge.col.ok")}</th><th>{t("merge.col.note")}</th></tr></thead>
            <tbody>
              {estimateRows.map((row, index) => (
                <tr key={pickString(row, ["path"]) || String(index)}>
                  <td title={pickString(row, ["path"])}>{pickString(row, ["name"]) || pickString(row, ["path"])}</td>
                  <td>{row.ok ? t("merge.ok") : t("merge.bad")}</td>
                  <td>{pickString(row, ["reason", "error"]) || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="wb-page__meta">{t("merge.preflight.estimate", { size: formatBytes(pickNumber(quick, ["size_bytes"]) ?? 0), seconds: pickNumber(quick, ["seconds"]) ?? 0 })}</div>
        </PageSection>
      ) : null}
      </PageFrame>
    </DropZone>
  );
}
