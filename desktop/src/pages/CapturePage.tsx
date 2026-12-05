/**
 * CapturePage.tsx —— 新建采集（M6-1）。
 * 两条真实入口：链接解析 / 本地选目录或拖入，最终都落到 sidecar 的任务队列。
 */
import { useMemo, useState, type ReactNode } from "react";
import { Download, FolderOpen, Link2, ListPlus, RefreshCw, Trash2 } from "lucide-react";

import type { StageKey } from "../../shared/ipc-contract";
import { truncatePathMiddle } from "../../shared/path-utils";
import { DropZone, type DropHandled } from "../components/DropZone";
import { Select } from "../components/ui/Select";
import { Toolbar } from "../components/ui/Toolbar";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
import { asRecord, asRows, ErrorLine, formatBytes, formatMs, PageFrame, PageSection, PageToolbar, pickNumber, pickString, type Obj } from "./business-shared";

const QUALITY_OPTIONS = ["4K", "1080P+", "1080P", "720P", "480P"];

type CaptureTab = "link" | "local";

interface ResolvedVideo {
  key: string;
  bvid: string;
  externalId: string;
  platform: string;
  sourceUrl: string;
  subtitlesAutoOnly: boolean;
  title: string;
  partTitle: string;
  durationMs: number;
  page: number;
  /** 原始 resolve 条目：aid / cid / page_count / collection_index 必须原样带给 download.start。 */
  raw: Obj;
}

function toResolvedVideos(value: Obj): ResolvedVideo[] {
  return asRows(value.items).map((item, index) => {
    const bvid = pickString(item, ["bvid"]);
    const externalId = pickString(item, ["external_id"]);
    const platform = pickString(item, ["platform"]) || (externalId ? "youtube" : "bilibili");
    const page = pickNumber(item, ["page"]) ?? index + 1;
    return {
      key: (bvid || externalId || "video") + ":" + String(page) + ":" + index,
      bvid,
      externalId,
      platform,
      sourceUrl: pickString(item, ["source_url"]),
      subtitlesAutoOnly: item.subtitles_auto_only === true,
      title: pickString(item, ["title"]) || bvid || externalId,
      partTitle: pickString(item, ["part_title"]),
      durationMs: pickNumber(item, ["duration_ms"]) ?? 0,
      page,
      raw: item,
    };
  });
}

export function CapturePage(): ReactNode {
  const [tab, setTab] = useState<CaptureTab>("link");
  const [url, setUrl] = useState<string>("");
  const [quality, setQuality] = useState<string>("1080P");
  const [useAutoSubtitle, setUseAutoSubtitle] = useState<boolean>(false);
  const [resolving, setResolving] = useState<boolean>(false);
  const [resolved, setResolved] = useState<Obj | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const [paths, setPaths] = useState<string[]>([]);
  const [probe, setProbe] = useState<Obj | null>(null);
  const [recursive, setRecursive] = useState<boolean>(true);

  const videos = useMemo(() => (resolved ? toResolvedVideos(resolved) : []), [resolved]);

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
      setResolving(true);
      try {
        const raw = await callRawRpc("download.resolve", { url: url.trim() });
        const payload = asRecord(raw);
        setResolved(payload);
        const items = toResolvedVideos(payload);
        setSelected(new Set(items.map((item) => item.key)));
        return t("capture.parse.done", { count: items.length });
      } finally {
        setResolving(false);
      }
    });
  };

  const enqueueDownload = (): void => {
    void run(async () => {
      const items = videos
        .filter((item) => selected.has(item.key))
        .map((item) => ({ ...item.raw, bvid: item.bvid, title: item.title, part_title: item.partTitle, duration_ms: item.durationMs, page: item.page }));
      const payload = asRecord(resolved);
      const raw = await callRawRpc("download.start", {
        url: url.trim(),
        quality,
        items,
        up_name: pickString(payload, ["up_name"]),
        collection_title: pickString(payload, ["collection_title"]),
        use_auto_subtitle: useAutoSubtitle,
      });
      const job = asRecord(asRecord(raw).job);
      return t("capture.enqueue.done", { id: pickString(job, ["id"]) });
    });
  };

  const pickPaths = (kind: "dir" | "files"): void => {
    void run(async () => {
      const raw = await callRawRpc("fs.pick", { kind });
      const picked = resolvePickedPaths(raw);
      if (!picked.length) return t("capture.pick.canceled");
      setPaths((current) => Array.from(new Set([...current, ...picked])));
      return picked.length > 1 ? t("capture.pick.multi", { count: picked.length }) : picked[0];
    });
  };

  const probePaths = (): void => {
    void run(async () => {
      const raw = await callRawRpc("fs.probe_drop", { paths });
      setProbe(asRecord(raw));
      return t("capture.probe.done", { count: asRows(asRecord(raw).files).length });
    });
  };

  const importLocal = (): void => {
    void run(async () => {
      const raw = await callRawRpc("import.local", { paths, recursive });
      const job = asRecord(asRecord(raw).job);
      return t("capture.enqueue.done", { id: pickString(job, ["id"]) });
    });
  };

  const onDrop = (handled: DropHandled): void => {
    const added = handled.filtered.accepted.map((file) => file.path).filter(Boolean);
    if (!added.length) return;
    setPaths((current) => Array.from(new Set([...current, ...added])));
    setTab("local");
    setError("");
    setMessage(added.length > 1 ? t("capture.pick.multi", { count: added.length }) : added[0]);
  };

  const probeRows = asRows(asRecord(probe).files);
  const stage: StageKey = "capture";

  return (
    <DropZone stage={stage} onFiles={onDrop}>
      <PageFrame testId="capture-page" className="wb-page--capture">
        <PageToolbar>
          <div className="wb-segmented" role="tablist" aria-label={t("capture.tabs.label")}>
            <button type="button" role="tab" aria-selected={tab === "link"} className="wb-segmented__item" onClick={() => setTab("link")}>
              {t("capture.tab.link")}
            </button>
            <button type="button" role="tab" aria-selected={tab === "local"} className="wb-segmented__item" onClick={() => setTab("local")}>
              {t("capture.tab.local")}
            </button>
          </div>
          <span className="wb-page__spacer" />
          <Toolbar
            label={t("capture.toolbar.label")}
            primary={
              tab === "link"
                ? { id: "parse", label: resolving ? t("capture.parsing") : t("capture.parse"), icon: Link2, onSelect: parse, disabled: !url.trim() || busy, testId: "capture-parse" }
                : { id: "import", label: t("capture.import.start"), icon: Download, onSelect: importLocal, disabled: paths.length === 0 || busy, testId: "capture-import" }
            }
            secondary={
              tab === "link"
                ? [{ id: "enqueue", label: t("capture.enqueue"), icon: ListPlus, onSelect: enqueueDownload, disabled: selected.size === 0 || busy, testId: "capture-enqueue" }]
                : [
                    { id: "pick-dir", label: t("capture.pick.dir"), icon: FolderOpen, onSelect: () => pickPaths("dir"), disabled: busy, testId: "capture-pick-dir" },
                    { id: "pick-file", label: t("capture.pick.file"), icon: FolderOpen, onSelect: () => pickPaths("files"), disabled: busy, testId: "capture-pick-file" },
                    { id: "probe", label: t("capture.probe"), icon: RefreshCw, onSelect: probePaths, disabled: paths.length === 0 || busy, testId: "capture-probe" },
                  ]
            }
          />
        </PageToolbar>

        {message ? <div className="wb-page__notice" data-testid="capture-message">{message}</div> : null}
        {error ? <ErrorLine message={error} /> : null}

        {tab === "link" ? (
          <>
            <PageSection title={t("capture.link.title")} hint={t("capture.link.hint")} testId="capture-link-section">
              <div className="wb-capture-link">
                <label className="wb-capture-link__field">
                  <span className="wb-field__label">{t("capture.link.label")}</span>
                  <input
                    className="wb-input"
                    data-testid="capture-url"
                    value={url}
                    placeholder={t("capture.link.placeholder")}
                    onChange={(event) => setUrl(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && url.trim() && !busy) parse();
                    }}
                  />
                </label>
                <label className="wb-capture-link__quality">
                  <span className="wb-field__label">{t("capture.quality")}</span>
                  <Select value={quality} onValueChange={setQuality} options={QUALITY_OPTIONS.map((value) => ({ value, label: value }))} ariaLabel={t("capture.quality")} />
                </label>
              </div>
            </PageSection>

            <PageSection title={t("capture.result.title")} hint={resolved ? t("capture.result.hint", { count: videos.length }) : undefined} testId="capture-result-section">
              {videos.some((item) => item.subtitlesAutoOnly) ? (
                <div className="wb-page__notice" data-testid="capture-youtube-auto-hint">
                  <span>{t("capture.youtube.autoOnly")}</span>
                  <label className="wb-check">
                    <input type="checkbox" checked={useAutoSubtitle} onChange={(event) => setUseAutoSubtitle(event.target.checked)} data-testid="capture-youtube-use-auto" />
                    <span>{t("capture.youtube.useAuto")}</span>
                  </label>
                </div>
              ) : null}
              {!resolved ? <div className="wb-page__empty-inline">{t("capture.result.empty")}</div> : (
                <table className="wb-table wb-table--capture" data-testid="capture-result-table">
                  <thead>
                    <tr>
                      <th className="wb-table__check">
                        <input
                          type="checkbox"
                          aria-label={t("capture.result.selectAll")}
                          checked={videos.length > 0 && selected.size === videos.length}
                          onChange={(event) => setSelected(event.target.checked ? new Set(videos.map((item) => item.key)) : new Set())}
                        />
                      </th>
                      <th>{t("capture.col.title")}</th>
                      <th>{t("capture.col.bvid")}</th>
                      <th>{t("capture.col.duration")}</th>
                      <th>{t("capture.col.status")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {videos.map((item) => (
                      <tr key={item.key}>
                        <td className="wb-table__check">
                          <input
                            type="checkbox"
                            aria-label={item.title}
                            checked={selected.has(item.key)}
                            onChange={(event) => {
                              setSelected((current) => {
                                const next = new Set(current);
                                if (event.target.checked) next.add(item.key);
                                else next.delete(item.key);
                                return next;
                              });
                            }}
                          />
                        </td>
                        <td title={item.title + (item.partTitle ? " · " + item.partTitle : "")}>{item.title}{item.partTitle ? <span className="wb-table__sub"> · {item.partTitle}</span> : null}</td>
                        <td className="wb-mono" title={item.sourceUrl || undefined}>{item.bvid || item.externalId || "—"}</td>
                        <td className="wb-mono">{formatMs(item.durationMs)}</td>
                        <td><span className="wb-status-pill" data-tone="ok">{t("capture.status.ready")}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </PageSection>
          </>
        ) : (
          <>
            <PageSection title={t("capture.local.title")} hint={t("capture.local.hint")} testId="capture-local-section">
              <div className="wb-capture-paths">
                <ul className="wb-path-list" data-testid="capture-path-list">
                  {paths.map((path) => (
                    <li key={path} className="wb-path-list__item">
                      <span className="wb-mono" title={path}>{truncatePathMiddle(path, 72)}</span>
                      <button type="button" className="wb-icon-btn" aria-label={t("capture.remove")} onClick={() => setPaths((current) => current.filter((item) => item !== path))}>
                        <Trash2 size={13} />
                      </button>
                    </li>
                  ))}
                  {paths.length === 0 ? <li className="wb-page__empty-inline">{t("capture.local.empty")}</li> : null}
                </ul>
                <label className="wb-check">
                  <input type="checkbox" checked={recursive} onChange={(event) => setRecursive(event.target.checked)} />
                  <span>{t("capture.local.recursive")}</span>
                </label>
              </div>
            </PageSection>

            <PageSection title={t("capture.probe.title")} hint={probe ? t("capture.probe.hint", { count: probeRows.length }) : undefined} testId="capture-probe-section">
              {probeRows.length === 0 ? <div className="wb-page__empty-inline">{t("capture.probe.empty")}</div> : (
                <table className="wb-table">
                  <thead><tr><th>{t("capture.col.name")}</th><th>{t("capture.col.kind")}</th><th>{t("capture.col.size")}</th></tr></thead>
                  <tbody>
                    {probeRows.map((row, index) => (
                      <tr key={pickString(row, ["path"]) || String(index)}>
                        <td title={pickString(row, ["path"])}>{pickString(row, ["name"]) || truncatePathMiddle(pickString(row, ["path"]), 72)}</td>
                        <td>{pickString(row, ["kind"]) || "—"}</td>
                        <td className="wb-mono">{formatBytes(pickNumber(row, ["size"]))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </PageSection>
          </>
        )}
      </PageFrame>
    </DropZone>
  );
}
