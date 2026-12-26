/**
 * MergePage.tsx —— 合并导出（Sublate Parity 批次 3 / #1 #7 #14）。
 * ---------------------------------------------------------------------------
 * 三条硬约定（改这个文件时别破坏）：
 *  1. 所有事件只走 `window.wbDesktop?.onEvent`，禁止 window.addEventListener。
 *  2. 输出目录/文件名默认值只做**展示**（placeholder），只有用户真的挑了目录
 *     或改了名才传给 merge.start —— 传后端默认值会撞
 *     `_resolve_manual_out_dir` 的 VALIDATION。
 *  3. 打开成片目录只认 `merge.reveal_output({ merge_id })`：后端用它自己存的
 *     output_path 授权；降级重编码后磁盘名带 `_precise`，显示与打开是两条路。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { FolderOpen, Merge, Plus, RefreshCw } from "lucide-react";

import { DropZone, type DropHandled } from "../components/DropZone";
import { ScrubbyNumberInput } from "../components/ui/ScrubbyNumberInput";
import { Select } from "../components/ui/Select";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
import {
  asRecord,
  asRows,
  ErrorLine,
  formatBytes,
  formatMs,
  PageFrame,
  PageSection,
  PageToolbar,
  pickString,
  useAsyncData,
  type Obj,
} from "./business-shared";
import {
  clearList,
  decideMode,
  formatMergeStamp,
  localizeMergeNotice,
  jobProgressText,
  moveItem,
  removeItem,
  reverseList,
  stalePreflightKeys,
  summarizeMergeHistory,
  summarizePreflight,
  type MergeJobLike,
} from "./merge-logic";
import { MergeHistory, MergeOutput, MergeProgress } from "./merge/MergeHistory";
import { PreflightPanel } from "./merge/PreflightPanel";
import { SequenceList, SequenceTools } from "./merge/SequenceList";
import { FPS_OPTIONS, MODE_OPTIONS, SIZE_OPTIONS, tKey, toPreflightItem, toSource } from "./merge/types";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";

/** 合并任务的 type 串（后端 `jobs.register("merge.run", ...)`）。 */
const MERGE_JOB_TYPE = "merge.run";

interface OutputReceipt {
  path: string;
  mergeId: string;
  fallbackUsed: boolean;
  exists: boolean;
}

export function MergePage(): ReactNode {
  const [query, setQuery] = useState<string>("");
  /** 全站共享的刷新旋转：预检要打后端，转满一圈才算给过反馈。 */
  const refreshSpin = useRefreshSpin();
  const [paths, setPaths] = useState<string[]>([]);
  const [size, setSize] = useState<string>("source");
  const [customWidth, setCustomWidth] = useState<number>(1920);
  const [customHeight, setCustomHeight] = useState<number>(1080);
  const [fps, setFps] = useState<string>("0");
  const [pickedMode, setPickedMode] = useState<string>("auto");
  const [outDir, setOutDir] = useState<string>("");
  const [outName, setOutName] = useState<string>("");
  const [outDirManual, setOutDirManual] = useState<boolean>(false);
  const [outNameManual, setOutNameManual] = useState<boolean>(false);
  /** 上一次预检给出的默认输出位置：只当 placeholder 用。 */
  const [outputHint, setOutputHint] = useState<{ dir: string; name: string }>({ dir: "", name: "" });
  const [preflight, setPreflight] = useState<Obj | null>(null);
  const [jobId, setJobId] = useState<string>("");
  const [jobSnapshot, setJobSnapshot] = useState<MergeJobLike | null>(null);
  const [receipt, setReceipt] = useState<OutputReceipt | null>(null);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const sourcesState = useAsyncData(async () => {
    const raw = asRecord(await callRawRpc("merge.sources", { project_id: "", query }));
    return { clips: asRows(raw.clips).map(toSource), library: asRows(raw.library).map(toSource) };
  }, [query]);

  const historyState = useAsyncData(async () => summarizeMergeHistory(await callRawRpc("merge.list")), []);
  const historyRows = historyState.data?.rows ?? [];

  const clips = sourcesState.data?.clips ?? [];
  const library = sourcesState.data?.library ?? [];

  const resolution = useMemo(() => {
    if (size === "source") return { width: 0, height: 0 };
    if (size === "custom") return { width: customWidth, height: customHeight };
    const [width, height] = size.split("x").map(Number);
    return { width: width || 0, height: height || 0 };
  }, [size, customWidth, customHeight]);

  const summary = useMemo(() => (preflight ? summarizePreflight(preflight) : null), [preflight]);
  const items = useMemo(() => (preflight ? asRows(asRecord(preflight).items).map(toPreflightItem) : []), [preflight]);
  const specs = useMemo(() => {
    const table = new Map<string, ReturnType<typeof toPreflightItem>>();
    for (const item of items) if (item.path) table.set(item.path, item);
    return table;
  }, [items]);

  /** 模式裁决：用户手选压过自动判断；auto 时按 can_quick / 差异条数落 quick 或 precise。 */
  const decision = useMemo(
    () =>
      decideMode({
        canQuick: summary ? summary.canQuick : undefined,
        differencesCount: summary ? summary.differencesCount : 0,
        count: summary ? summary.count : undefined,
        userPicked: pickedMode === "auto" ? "" : pickedMode,
      }),
    [summary, pickedMode],
  );

  const reloadOutputs = useCallback((): void => {
    historyState.reload();
    sourcesState.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyState.reload, sourcesState.reload]);

  /**
   * 预检失效：路径/规格/输出位置任一变化都必须清掉旧结论，
   * 否则界面会拿着旧 can_quick 说"可快速拼接"。依赖键表由 merge-logic 提供，
   * 保证"改了哪些字段"只有一处定义。
   */
  const autoNamePlaceholder =
    outputHint.name ||
    t("merge.outputNameAuto", { count: paths.length || (summary ? summary.count : 0), stamp: formatMergeStamp() });
  const staleValues: Record<string, unknown> = { paths, size, customWidth, customHeight, fps, outDir, outName };
  useEffect(() => {
    setPreflight(null);
    setReceipt(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, stalePreflightKeys.map((key) => staleValues[key]));

  /** 挂载时对账一次：别的窗口/上次会话留下的 merge.run 任务要接着显示进度。 */
  useEffect(() => {
    let alive = true;
    void callRawRpc("job.list")
      .then((raw) => {
        if (!alive) return;
        const rows = (Array.isArray(raw) ? raw : []).map((item) => asRecord(item));
        const running = rows.find(
          (row) =>
            pickString(row, ["type"]) === MERGE_JOB_TYPE &&
            (pickString(row, ["status"]) === "queued" || pickString(row, ["status"]) === "running"),
        );
        if (!running) return;
        setJobId(pickString(running, ["id"]));
        setJobSnapshot(running as MergeJobLike);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  /** 合并任务事件：只认 merge.run，终态时刷新历史与素材。 */
  useEffect(() => {
    if (!hasDesktopBridge() || typeof window.wbDesktop.onEvent !== "function") return;
    return window.wbDesktop.onEvent((event) => {
      if (event.name !== "job.created" && event.name !== "job.updated" && event.name !== "job.finished") return;
      const payload = asRecord(event.payload as unknown);
      const wrapped = asRecord(payload.job);
      const snapshot = Object.keys(wrapped).length > 0 ? wrapped : payload;
      if (pickString(snapshot, ["type"]) !== MERGE_JOB_TYPE) return;
      const id = pickString(snapshot, ["id"]);
      if (id) setJobId(id);
      setJobSnapshot(snapshot as MergeJobLike);
      const status = pickString(snapshot, ["status"]);
      if (status === "succeeded" || status === "failed" || status === "canceled") reloadOutputs();
    });
  }, [reloadOutputs]);

  const run = async (task: () => Promise<string>): Promise<void> => {
    setError("");
    setMessage("");
    try {
      setMessage(await task());
    } catch (caught) {
      setError(localizeMergeNotice(resolveUnknownError(caught)));
    }
  };

  const add = (path: string): void => {
    if (!path) return;
    const known = [...clips, ...library].find((row) => row.path === path);
    if (known && !known.exists) {
      setError(t("merge.sources.missing"));
      return;
    }
    setPaths((current) => (current.includes(path) ? current : [...current, path]));
  };

  const acceptDroppedMedia = (handled: DropHandled): void => {
    const added = handled.filtered.accepted.map((file) => file.path).filter(Boolean);
    if (!added.length) return;
    setPaths((current) => Array.from(new Set([...current, ...added])));
    setMessage(t("merge.drop.added", { count: added.length }));
  };

  const pickFile = (): void => {
    void run(async () => {
      const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "files" }));
      if (!picked.length) return t("merge.pick.canceled");
      setPaths((current) => Array.from(new Set([...current, ...picked])));
      return t("merge.drop.added", { count: picked.length });
    });
  };

  const pickOutDir = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("fs.pick", { kind: "dir" }));
      const path = pickString(raw, ["path"]);
      if (!path) return t("merge.pick.canceled");
      setOutDir(path);
      setOutDirManual(true);
      return path;
    });
  };

  const preflightNow = (): void => {
    void run(async () => {
      const raw = asRecord(
        await callRawRpc("merge.preflight", {
          paths,
          width: resolution.width,
          height: resolution.height,
          fps: Number(fps),
        }),
      );
      setPreflight(raw);
      const output = asRecord(raw.output);
      setOutputHint({ dir: pickString(output, ["dir"]), name: pickString(output, ["name"]) });
      return t("merge.preflight.done", { count: asRows(raw.items).length });
    });
  };

  const start = (): void => {
    void run(async () => {
      const raw = asRecord(
        await callRawRpc("merge.start", {
          paths,
          mode: decision.mode,
          out_dir: outDirManual ? outDir : "",
          out_name: outNameManual ? outName : "",
          width: resolution.width,
          height: resolution.height,
          fps: Number(fps),
        }),
      );
      const job = asRecord(raw.job);
      const id = pickString(job, ["id"]);
      setJobId(id);
      setJobSnapshot((job as MergeJobLike) ?? null);
      setReceipt({
        path: pickString(raw, ["output", "output_path", "path"]),
        mergeId: pickString(raw, ["merge_id", "id"]),
        fallbackUsed: raw.fallback_used === true,
        exists: true,
      });
      historyState.reload();
      return t("merge.start.done", { id });
    });
  };

  /** 打开成片目录：只传 merge_id，绝不把表里的 output_path 塞给 fs.reveal。 */
  const revealMerge = (mergeId: string): void => {
    if (!mergeId) return;
    void run(async () => {
      const raw = asRecord(await callRawRpc("merge.reveal_output", { merge_id: mergeId }));
      return pickString(raw, ["path"]) || t("merge.history.openDir");
    });
  };

  const progress = jobSnapshot ? jobProgressText(jobSnapshot) : null;
  /**
   * 回执条优先吃 merge.list 里的那一行：outputPath / fallbackUsed / exists 都是
   * 后端落盘后现读的事实，会随 job.finished 之后的刷新而更新。只有历史里还查不到
   * 这一行时才回落到提交时那份 receipt —— 那份的 exists 是提交瞬间的快照。
   */
  const receiptRow: OutputReceipt | null = (() => {
    const latest = historyRows.find((row) => row.id && row.id === receipt?.mergeId);
    if (latest) {
      return { path: latest.outputPath, mergeId: latest.id, fallbackUsed: latest.fallbackUsed, exists: latest.exists };
    }
    if (receipt && receipt.path) return receipt;
    return null;
  })();

  return (
    <DropZone stage="merge" testId="merge-dropzone" onFiles={acceptDroppedMedia}>
      <PageFrame testId="merge-page" className="wb-page--merge">
        <PageToolbar>
          <input
            className="wb-input wb-input--search"
            value={query}
            placeholder={t("merge.search.placeholder")}
            onChange={(event) => setQuery(event.target.value)}
          />
          <span className="wb-page__spacer" />
          <Toolbar
            label={t("merge.toolbar.label")}
            primary={{
              id: "start",
              label: t("merge.start"),
              icon: Merge,
              onSelect: start,
              disabled: paths.length < 2,
              testId: "merge-start",
            }}
            secondary={[
              {
                id: "preflight",
                label: t("merge.preflight"),
                icon: RefreshCw,
                iconClassName: refreshSpin.spinClassName,
                onSelect: () => refreshSpin.trigger(preflightNow),
                disabled: paths.length === 0,
                testId: "merge-preflight",
              },
              { id: "pick", label: t("merge.pick.file"), icon: Plus, onSelect: pickFile, testId: "merge-pick-file" },
              {
                id: "reveal",
                label: t("merge.output.open"),
                icon: FolderOpen,
                onSelect: () => revealMerge(receiptRow?.mergeId || historyRows[0]?.id || ""),
                disabled: !(receiptRow?.mergeId || historyRows[0]?.id),
                testId: "merge-open-output",
              },
            ]}
          />
        </PageToolbar>

        {message ? (
          <div className="wb-page__notice" data-testid="merge-message">
            {message}
          </div>
        ) : null}
        {error ? <ErrorLine message={localizeMergeNotice(error)} /> : null}
        {sourcesState.error ? <ErrorLine message={localizeMergeNotice(sourcesState.error)} /> : null}

        <div className="wb-merge-grid">
          <PageSection title={t("merge.sequence.title")} testId="merge-sequence-section">
            <SequenceTools
              count={paths.length}
              onReverse={() => setPaths((current) => reverseList(current))}
              onClear={() => setPaths(clearList<string>())}
            />
            <SequenceList
              paths={paths}
              specs={specs}
              onMove={(index, delta) => setPaths((current) => moveItem(current, index, delta))}
              onReorder={setPaths}
              onRemove={(index) => setPaths((current) => removeItem(current, index))}
            />

            <div className="wb-merge-options">
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("merge.field.size")}</span>
                <Select
                  value={size}
                  onValueChange={setSize}
                  options={SIZE_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
                  ariaLabel={t("merge.field.size")}
                  triggerTestId="merge-size"
                />
              </label>
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("merge.field.fps")}</span>
                <Select
                  value={fps}
                  onValueChange={setFps}
                  options={FPS_OPTIONS.map((value) => ({
                    value,
                    label: value === "0" ? t("merge.fps.source") : value + " fps",
                  }))}
                  ariaLabel={t("merge.field.fps")}
                  triggerTestId="merge-fps"
                />
              </label>
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("merge.field.mode")}</span>
                <Select
                  value={pickedMode}
                  onValueChange={setPickedMode}
                  options={MODE_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
                  ariaLabel={t("merge.field.mode")}
                  triggerTestId="merge-mode"
                />
              </label>
              <div className="wb-merge-size-pair" data-testid="merge-size-pair">
                <ScrubbyNumberInput
                  label={t("merge.field.width")}
                  value={resolution.width || 1920}
                  defaultValue={1920}
                  min={320}
                  max={7680}
                  step={2}
                  displayText={size === "source" ? t("merge.size.source") : undefined}
                  onChange={(value) => {
                    setSize("custom");
                    setCustomWidth(value);
                  }}
                  testId="merge-width"
                />
                <ScrubbyNumberInput
                  label={t("merge.field.height")}
                  value={resolution.height || 1080}
                  defaultValue={1080}
                  min={240}
                  max={4320}
                  step={2}
                  displayText={size === "source" ? t("merge.size.source") : undefined}
                  onChange={(value) => {
                    setSize("custom");
                    setCustomHeight(value);
                  }}
                  testId="merge-height"
                />
              </div>
            </div>

            <div className="wb-merge-output">
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("merge.field.outDir")}</span>
                <div className="wb-inline">
                  <input
                    className="wb-input"
                    value={outDir}
                    placeholder={outputHint.dir}
                    onChange={(event) => {
                      setOutDir(event.target.value);
                      setOutDirManual(true);
                    }}
                  />
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    data-testid="merge-pick-outdir"
                    onClick={pickOutDir}
                  >
                    <FolderOpen size={14} /> {t("merge.browse")}
                  </button>
                </div>
              </label>
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("merge.field.outName")}</span>
                <input
                  className="wb-input"
                  value={outName}
                  placeholder={autoNamePlaceholder}
                  onChange={(event) => {
                    setOutName(event.target.value);
                    setOutNameManual(true);
                  }}
                />
              </label>
            </div>

            <div className="wb-mode-reason" data-testid="merge-mode-reason">
              {tKey(decision.reason, decision.params)}
            </div>
          </PageSection>

          <PageSection
            title={t("merge.sources.title")}
            hint={t("merge.sources.hint", { clips: clips.length, library: library.length })}
            testId="merge-sources-section"
          >
            <div className="wb-source-group">
              <h4 className="wb-source-group__title">{t("merge.sources.clips")}</h4>
              <ul className="wb-source-list">
                {clips.map((row) => (
                  <li key={row.path} className="wb-source-list__item">
                    <span className="wb-source-list__name" title={row.path}>
                      {row.projectTitle ? row.projectTitle + " · " + row.name : row.name}
                      {!row.exists ? <span className="wb-merge-missing-badge">{t("merge.sources.missing")}</span> : null}
                    </span>
                    <span className="wb-mono">{formatMs(row.durationMs)}</span>
                    <span className="wb-mono">{formatBytes(row.bytes)}</span>
                    <button
                      type="button"
                      className="wb-button wb-button--secondary"
                      disabled={!row.exists}
                      onClick={() => add(row.path)}
                    >
                      {t("merge.add")}
                    </button>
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
                    <span className="wb-source-list__name" title={row.path}>
                      {row.projectTitle ? row.projectTitle + " · " + row.name : row.name}
                      {!row.exists ? <span className="wb-merge-missing-badge">{t("merge.sources.missing")}</span> : null}
                    </span>
                    <span className="wb-mono">{formatMs(row.durationMs)}</span>
                    <span className="wb-mono">{formatBytes(row.bytes)}</span>
                    <button
                      type="button"
                      className="wb-button wb-button--secondary"
                      disabled={!row.exists}
                      onClick={() => add(row.path)}
                    >
                      {t("merge.add")}
                    </button>
                  </li>
                ))}
                {library.length === 0 ? <li className="wb-page__empty-inline">{t("merge.sources.empty")}</li> : null}
              </ul>
            </div>
          </PageSection>
        </div>

        <PageSection
          title={t("merge.preflight.title")}
          info={t("merge.preflight.hint")}
          testId="merge-preflight-section"
        >
          <PreflightPanel
            summary={summary}
            items={items}
            estimate={preflight ? asRecord(preflight).estimate : null}
            mode={decision.mode}
          />
        </PageSection>

        {progress && jobId ? <MergeProgress progress={progress} jobId={jobId} /> : null}
        {receiptRow ? (
          <MergeOutput
            outputPath={receiptRow.path}
            mergeId={receiptRow.mergeId}
            fallbackUsed={receiptRow.fallbackUsed}
            exists={receiptRow.exists}
            onReveal={revealMerge}
          />
        ) : null}

        <PageSection title={t("merge.history.title")} testId="merge-history-section">
          {historyState.error ? <ErrorLine message={historyState.error} /> : null}
          <MergeHistory rows={historyRows} onReveal={revealMerge} />
        </PageSection>
      </PageFrame>
    </DropZone>
  );
}
