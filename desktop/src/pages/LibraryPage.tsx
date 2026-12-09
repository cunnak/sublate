/**
 * LibraryPage.tsx —— 素材库（M6-1）。
 * 列表、详情、批量归档/删除、代理预览都走真实 library.* / media.proxy.* RPC。
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Archive, ArchiveRestore, FolderOpen, Mic, RefreshCw, Trash2, Wand2 } from "lucide-react";

import { truncatePathMiddle } from "../../shared/path-utils";

import { DropZone, type DropHandled } from "../components/DropZone";
import { Select } from "../components/ui/Select";
import { ContextMenu } from "../components/ui/ContextMenu";
import { Icon } from "../components/ui/Icon";
import { Toolbar } from "../components/ui/Toolbar";
import { useKeymap } from "../keymap/store";
import { ParamsPanel } from "../panels/ParamsPanel";
import { buildLibraryMenu } from "../panels/library-menu";
import { useMenuFeedback } from "../panels/use-menu-feedback";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { localizeAssetKind } from "../i18n/semantics";
import { callRawRpc } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { asRecord, asRows, ErrorLine, formatBytes, formatSeconds, PageFrame, PageSection, PageToolbar, pickNumber, pickString, useAsyncData, type Obj } from "./business-shared";
import { TranscribeDialog, type TranscribeTarget } from "./subtitle/TranscribeDialog";

/** job.finished 的终态集合；非终态（queued/running）不触发刷新。 */
const TERMINAL_JOB_STATUSES = new Set(["done", "succeeded", "success", "failed", "error", "cancelled", "canceled", "stopped"]);

const STAGE_OPTIONS = [
  { value: "all", labelKey: "library.stage.all" },
  { value: "downloaded", labelKey: "library.stage.downloaded" },
  { value: "transcribed", labelKey: "library.stage.transcribed" },
  { value: "summarized", labelKey: "library.stage.summarized" },
  { value: "clipped", labelKey: "library.stage.clipped" },
  { value: "merged", labelKey: "library.stage.merged" },
  { value: "published", labelKey: "library.stage.published" },
] as const;

const SORT_OPTIONS = [
  { value: "created_desc", labelKey: "library.sort.createdDesc" },
  { value: "created_asc", labelKey: "library.sort.createdAsc" },
  { value: "title_asc", labelKey: "library.sort.titleAsc" },
  { value: "duration_desc", labelKey: "library.sort.durationDesc" },
] as const;

interface LibraryRow {
  id: string;
  title: string;
  upName: string;
  stage: string;
  durationSec: number | null;
  bytes: number | null;
  rootDir: string;
  sourcePath: string;
  archived: boolean;
  hasTranscript: boolean;
  createdAt: string;
}

function stageLabel(stage: string): string {
  const item = STAGE_OPTIONS.find((option) => option.value === stage);
  return item ? t(item.labelKey) : stage || "—";
}

/**
 * 素材文件类型 → 中文。未知/空值统一回落「未知」，详情页不再透出裸英文 kind。
 * 纯函数导出，供 e2e unit-checks 直接断言。
 */
export function assetKindLabel(kind: string | null | undefined): string {
  return localizeAssetKind(String(kind ?? ""));
}

function formatCreatedAt(value: string): string {
  if (!value) return "—";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleDateString("zh-CN") : value;
}

function toRow(raw: Obj): LibraryRow {
  return {
    id: pickString(raw, ["id", "project_id"]),
    title: pickString(raw, ["title", "name"]),
    upName: pickString(raw, ["up_name"]),
    stage: pickString(raw, ["stage"]),
    durationSec: pickNumber(raw, ["duration_sec", "duration"]),
    bytes: pickNumber(raw, ["bytes"]),
    rootDir: pickString(raw, ["root_dir", "path"]),
    sourcePath: pickString(raw, ["source_path"]),
    archived: Boolean(raw.archived),
    hasTranscript: Boolean(raw.has_transcript),
    createdAt: pickString(raw, ["created_at"]),
  };
}

export function LibraryPage(): ReactNode {
  const { project, select } = useActiveProject();
  const [query, setQuery] = useState<string>("");
  const [stage, setStage] = useState<string>("all");
  const [sort, setSort] = useState<string>("created_desc");
  const [includeArchived, setIncludeArchived] = useState<boolean>(false);
  const [selectedId, setSelectedId] = useState<string>(project?.id ?? "");
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [demoImporting, setDemoImporting] = useState<boolean>(false);
  /**
   * 转录弹窗的目标集合。批量按钮把勾选的行折进来，单条入口（详情页 / 右键菜单）
   * 只放一行 —— 弹窗自己不再判断「该转谁」，它只认这一份清单。
   */
  const [transcribeTargets, setTranscribeTargets] = useState<TranscribeTarget[]>([]);
  const [transcribeOpen, setTranscribeOpen] = useState<boolean>(false);
  const keymap = useKeymap();
  const feedback = useMenuFeedback();

  const listState = useAsyncData(async () => {
    const raw = asRecord(await callRawRpc("library.list", { query, limit: 100, offset: 0, stage: stage === "all" ? "" : stage, sort, include_archived: includeArchived }));
    const rows = asRows(raw.items).map(toRow).filter((row) => row.id);
    return { rows, total: pickNumber(raw, ["total"]) ?? rows.length, archived: pickNumber(raw, ["archived_total"]) ?? 0 };
  }, [query, stage, sort, includeArchived]);

  const detailState = useAsyncData(async () => {
    if (!selectedId) return null;
    const raw = asRecord(await callRawRpc("library.get", { id: selectedId }));
    return asRecord(raw.project);
  }, [selectedId]);

  const proxyState = useAsyncData(async () => {
    if (!selectedId) return null;
    return asRecord(await callRawRpc("media.proxy.status", { project_id: selectedId }));
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId && project?.id) setSelectedId(project.id);
  }, [project?.id, selectedId]);

  /**
   * 转写完成后自动刷新列表（#3 双入口转写闭环）。
   * ---------------------------------------------------------------
   * job.finished 不是 DOM CustomEvent，而是 sidecar bridge 事件，走
   * window.wbDesktop.onEvent；在 window 上 addEventListener("job.finished")
   * 永远收不到（SubtitlePage 早先就是这么写的，转写跑完页面一动不动）。
   * 载荷有两种形状：扁平 { id, status, ... } 与嵌套 { job: { id, type, ... } }，
   * 关闭竞态下 job 还可能是 {}，所以两个都读、缺键就跳过。
   */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      if (String(event?.name ?? "") !== "job.finished") return;
      const payload = asRecord(asRecord(event).payload);
      const job = asRecord(payload.job);
      const status = (pickString(job, ["status"]) || pickString(payload, ["status"])).toLowerCase();
      if (status && !TERMINAL_JOB_STATUSES.has(status)) return;
      const type = pickString(job, ["type"]) || pickString(payload, ["type"]);
      if (type !== "transcribe") return;
      listState.reload();
      detailState.reload();
      proxyState.reload();
    });
    return () => {
      if (typeof off === "function") off();
    };
    // 只按挂载订阅一次：reload 句柄每次渲染都是新函数，挂进依赖会反复解绑重绑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rows = listState.data?.rows ?? [];
  const detail = detailState.data;

  const run = async (task: () => Promise<string>): Promise<void> => {
    setError("");
    setMessage("");
    try {
      setMessage(await task());
      listState.reload();
      detailState.reload();
      proxyState.reload();
    } catch (caught) {
      setError(resolveUnknownError(caught));
    }
  };

  /**
   * 空态里的「导入示例素材」：把内置短片导入素材库。
   * 后端在素材缺失或导入失败时**不抛**，而是回一个非空 `skipped_reason`——
   * 那不是成功，必须落到错误行上，不能静默当成「导入了 0 个」。
   */
  const importDemo = (): void => {
    if (demoImporting) return;
    setDemoImporting(true);
    setError("");
    setMessage("");
    void (async () => {
      try {
        const result = asRecord(await callRawRpc("app.demo.import", {}));
        const skipped = pickString(result, ["skipped_reason"]);
        if (skipped) {
          setError(skipped);
          return;
        }
        const projectId = pickString(result, ["project_id"]);
        if (projectId) setSelectedId(projectId);
        setMessage(t("library.drop.imported", { count: pickNumber(result, ["imported"]) ?? 0 }));
        listState.reload();
        detailState.reload();
        proxyState.reload();
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        setDemoImporting(false);
      }
    })();
  };

  /** 空态里「导入示例素材」只在库真的空着时出现，被搜索/筛选筛空时不该出现。 */
  const libraryIsBlank = !query && stage === "all" && !includeArchived;

  const ids = useMemo(() => (checked.size ? Array.from(checked) : selectedId ? [selectedId] : []), [checked, selectedId]);

  const archive = (archived: boolean): void => {
    if (!ids.length) return;
    void run(async () => {
      await callRawRpc("library.archive", { ids, archived });
      return t(archived ? "library.archive.done" : "library.unarchive.done", { count: ids.length });
    });
  };

  const remove = (): void => {
    if (!ids.length) return;
    void run(async () => {
      const preview = asRecord(await callRawRpc("library.delete_preview", { ids }));
      const total = pickNumber(preview, ["total"]) ?? ids.length;
      if (!window.confirm(t("library.delete.confirm", { count: total }))) return t("library.delete.canceled");
      await callRawRpc("library.delete_many", { ids, expect_total: total });
      setChecked(new Set());
      setSelectedId("");
      return t("library.delete.done", { count: total });
    });
  };

  const proxyFor = (action: "ensure" | "clear", projectId: string): void => {
    if (!projectId) return;
    void run(async () => {
      if (action === "ensure") await callRawRpc("media.proxy.ensure", { project_id: projectId, force: false });
      else await callRawRpc("media.proxy.clear", { project_id: projectId });
      return t(action === "ensure" ? "library.proxy.done" : "library.proxy.cleared");
    });
  };

  const proxy = (action: "ensure" | "clear"): void => proxyFor(action, selectedId);

  /** 打开转录弹窗前先算好目标：勾选优先，否则当前详情那一条。 */
  const openTranscribe = (projectIds?: string[]): void => {
    const wanted = projectIds && projectIds.length ? projectIds : ids;
    const targets = wanted
      .map((id) => rows.find((row) => row.id === id))
      .filter((row): row is LibraryRow => Boolean(row))
      .map((row) => ({ id: row.id, title: row.title, hasTranscript: row.hasTranscript }));
    if (!targets.length) return;
    setTranscribeTargets(targets);
    setTranscribeOpen(true);
  };

  const openStage = (target: "subtitle" | "summary" | "clip"): void => {
    if (!selectedId) return;
    select(selectedId);
    window.location.hash = "#/" + target;
  };

  const openStageFor = (target: string, projectId: string): void => {
    if (target !== "subtitle" && target !== "summary" && target !== "clip") return;
    select(projectId);
    window.location.hash = "#/" + target;
  };

  const acceptDroppedMedia = (handled: DropHandled): void => {
    const paths = handled.filtered.accepted.map((file) => file.path).filter(Boolean);
    if (!paths.length) return;
    void run(async () => {
      const raw = asRecord(await callRawRpc("import.local", { paths, recursive: true }));
      return t("library.drop.imported", { count: asRows(raw.imported).length });
    });
  };

  const menuFor = (row: LibraryRow) =>
    buildLibraryMenu(
      {
        id: row.id,
        title: row.title,
        rootPath: row.rootDir,
        sourcePath: row.sourcePath,
        archived: row.archived,
      },
      {
        onOpenStage: openStageFor,
        onArchive: (projectId, archived) => {
          void run(async () => {
            await callRawRpc("library.archive", { ids: [projectId], archived });
            return t(archived ? "library.archive.done" : "library.unarchive.done", { count: 1 });
          });
        },
        onDelete: (projectId) => {
          void run(async () => {
            const preview = asRecord(await callRawRpc("library.delete_preview", { ids: [projectId] }));
            const total = pickNumber(preview, ["total"]) ?? 1;
            if (!window.confirm(t("library.delete.confirm", { count: total }))) return t("library.delete.canceled");
            await callRawRpc("library.delete_many", { ids: [projectId], expect_total: total });
            setSelectedId("");
            return t("library.delete.done", { count: total });
          });
        },
        onTranscribe: (projectId) => openTranscribe([projectId]),
        onProxyCreate: (projectId) => proxyFor("ensure", projectId),
        onProxyClear: (projectId) => proxyFor("clear", projectId),
        onResult: feedback.report,
        bindings: keymap.bindings,
      },
      keymap.rows,
    );

  return (
    <DropZone stage="library" onFiles={acceptDroppedMedia} testId="library-dropzone">
      <PageFrame testId="library-page" className="wb-page--library">
      <PageToolbar>
        <input
          className="wb-input wb-input--search"
          data-testid="library-search"
          value={query}
          placeholder={t("library.search.placeholder")}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Select
          value={stage}
          onValueChange={setStage}
          options={STAGE_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
          ariaLabel={t("library.stage.label")}
          triggerTestId="library-stage"
        />
        <Select
          value={sort}
          onValueChange={setSort}
          options={SORT_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
          ariaLabel={t("library.sort.label")}
          triggerTestId="library-sort"
        />
        <label className="wb-check">
          <input type="checkbox" checked={includeArchived} onChange={(event) => setIncludeArchived(event.target.checked)} data-testid="library-include-archived" />
          <span>{t("library.includeArchived")}</span>
        </label>
        <span className="wb-page__spacer" />
        <Toolbar
          label={t("library.toolbar.label")}
          primary={{ id: "refresh", label: t("library.refresh"), icon: RefreshCw, onSelect: listState.reload, testId: "library-refresh" }}
          secondary={[
            { id: "transcribe", label: t("library.transcribe"), icon: Mic, onSelect: () => openTranscribe(), disabled: !ids.length, testId: "library-transcribe" },
            { id: "archive", label: t("library.archive"), icon: Archive, onSelect: () => archive(true), disabled: !ids.length, testId: "library-archive" },
            { id: "unarchive", label: t("library.unarchive"), icon: ArchiveRestore, onSelect: () => archive(false), disabled: !ids.length, testId: "library-unarchive" },
            { id: "proxy", label: t("library.proxy"), icon: Wand2, onSelect: () => proxy("ensure"), disabled: !selectedId, testId: "library-proxy" },
            { id: "proxy-clear", label: t("library.proxy.clear"), icon: Wand2, onSelect: () => proxy("clear"), disabled: !selectedId, testId: "library-proxy-clear" },
            { id: "delete", label: t("library.delete"), icon: Trash2, onSelect: remove, disabled: !ids.length, danger: true, testId: "library-delete" },
          ]}
        />
      </PageToolbar>

      {message ? <div className="wb-page__notice" data-testid="library-message">{message}</div> : null}
      {error ? <ErrorLine message={error} /> : null}
      {listState.error ? <ErrorLine message={listState.error} /> : null}

      <div className="wb-library">
        <PageSection title={t("library.list.title")} hint={t("library.list.hint", { total: listState.data?.total ?? 0, count: rows.length, archived: listState.data?.archived ?? 0 })} testId="library-list-section">
          {listState.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
          {!listState.loading && rows.length === 0 ? (
            <div className="wb-page__empty-inline" data-testid="library-empty">
              {t("library.list.empty")}
              {/* 只有「库真的是空的」才提示例素材：被筛选筛成 0 条时提这个属于答非所问。 */}
              {libraryIsBlank ? (
                <>
                  {" "}{t("library.empty.hint")}{" "}
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    onClick={importDemo}
                    disabled={demoImporting}
                    data-testid="library-import-demo"
                  >
                    {demoImporting ? t("library.empty.importing") : t("library.empty.importDemo")}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
          {rows.length > 0 ? (
            <table className="wb-table wb-table--clickable" data-testid="library-table">
              <thead>
                <tr>
                  <th className="wb-table__check">
                    <input
                      type="checkbox"
                      aria-label={t("library.selectAll")}
                      checked={checked.size > 0 && checked.size === rows.length}
                      onChange={(event) => setChecked(event.target.checked ? new Set(rows.map((row) => row.id)) : new Set())}
                    />
                  </th>
                  <th>{t("library.col.title")}</th>
                  <th>{t("library.col.stage")}</th>
                  <th>{t("library.col.duration")}</th>
                  <th>{t("library.col.size")}</th>
                  <th>{t("library.col.created")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <ContextMenu key={row.id} items={menuFor(row)} asChild contentTestId="library-context-menu" maxWidth={320}>
                    <tr data-selected={selectedId === row.id ? "true" : undefined} onClick={() => setSelectedId(row.id)}>
                    <td className="wb-table__check" onClick={(event) => event.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={row.title}
                        checked={checked.has(row.id)}
                        onChange={(event) => {
                          setChecked((current) => {
                            const next = new Set(current);
                            if (event.target.checked) next.add(row.id);
                            else next.delete(row.id);
                            return next;
                          });
                        }}
                      />
                    </td>
                    <td title={row.title}>{row.title}<span className="wb-table__sub">{row.upName ? " · " + row.upName : ""}</span></td>
                    <td><span className="wb-status-pill" data-tone={row.stage === "published" ? "ok" : "muted"}>{stageLabel(row.stage)}</span></td>
                    <td className="wb-mono">{formatSeconds(row.durationSec)}</td>
                    <td className="wb-mono">{formatBytes(row.bytes)}</td>
                    <td className="wb-mono">{formatCreatedAt(row.createdAt)}</td>
                    </tr>
                  </ContextMenu>
                ))}
              </tbody>
            </table>
          ) : null}
          {feedback.node}
        </PageSection>

        <PageSection title={t("library.detail.title")} hint={selectedId ? undefined : t("library.detail.empty")} testId="library-detail-section">
          {!selectedId ? <div className="wb-page__empty-inline">{t("library.detail.pick")}</div> : null}
          {detailState.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
          {detail ? <LibraryDetail detail={detail} proxy={proxyState.data} onOpenStage={openStage} onTranscribe={() => openTranscribe([selectedId])} onSetActive={() => { if (selectedId) { select(selectedId); setMessage(t("library.setActive.done")); } }} /> : null}
          <div className="wb-detail__params"><ParamsPanel /></div>
        </PageSection>
      </div>

      <TranscribeDialog
        open={transcribeOpen}
        onOpenChange={setTranscribeOpen}
        targets={transcribeTargets}
        onStarted={(count, skipped) => {
          setMessage(
            skipped > 0
              ? t("transcribe.startedSkipped", { count, skipped })
              : t("transcribe.started", { count }),
          );
          listState.reload();
        }}
      />
      </PageFrame>
    </DropZone>
  );
}

function LibraryDetail({ detail, proxy, onOpenStage, onTranscribe, onSetActive }: { detail: Obj; proxy: Obj | null; onOpenStage: (stage: "subtitle" | "summary" | "clip") => void; onTranscribe: () => void; onSetActive: () => void }): ReactNode {
  const assets = asRows(detail.assets);
  const transcript = asRecord(detail.transcript);
  const proxyData: Obj = proxy ?? {};
  const proxyStatus = pickString(proxyData, ["status"]) || "none";
  return (
    <div className="wb-detail" data-testid="library-detail">
      <div className="wb-detail__title">{pickString(detail, ["title"]) || "—"}</div>
      <dl className="wb-detail__grid">
        <dt>{t("library.detail.id")}</dt><dd className="wb-mono">{pickString(detail, ["id"])}</dd>
        <dt>{t("library.detail.up")}</dt><dd>{pickString(detail, ["up_name"]) || "—"}</dd>
        <dt>{t("library.detail.stage")}</dt><dd>{stageLabel(pickString(detail, ["stage"]))}</dd>
        <dt>{t("library.detail.duration")}</dt><dd className="wb-mono">{formatSeconds(pickNumber(detail, ["duration_sec"]))}</dd>
        <dt>{t("library.detail.path")}</dt><dd className="wb-mono" title={pickString(detail, ["root_dir", "path"])}>{pickString(detail, ["root_dir", "path"]) ? truncatePathMiddle(pickString(detail, ["root_dir", "path"]), 72) : "—"}</dd>
        <dt>{t("library.detail.transcript")}</dt><dd>{transcript && Object.keys(transcript).length > 0 ? t("library.detail.transcriptSegments", { count: pickNumber(transcript, ["segments"]) ?? 0, language: pickString(transcript, ["language"]) || "—" }) : t("library.detail.noTranscript")}</dd>
        <dt>{t("library.proxy.statusLabel")}</dt><dd data-testid="library-proxy-status">{t("library.proxy.state." + proxyStatus as "library.proxy.state.none")}{pickNumber(proxyData, ["progress"]) ? " · " + String(pickNumber(proxyData, ["progress"])) + "%" : ""}</dd>
      </dl>
      <div className="wb-detail__actions">
        <button type="button" className="wb-button wb-button--secondary" onClick={onSetActive} data-testid="library-set-active">{t("library.setActive")}</button>
        <button type="button" className="wb-button wb-button--primary" onClick={onTranscribe} data-testid="library-transcribe-detail">
          <Icon icon={Mic} size={15} />
          <span>{t("library.transcribe")}</span>
        </button>
        <button type="button" className="wb-button wb-button--secondary" onClick={() => onOpenStage("subtitle")}>{t("library.open.subtitle")}</button>
        <button type="button" className="wb-button wb-button--secondary" onClick={() => onOpenStage("summary")}>{t("library.open.summary")}</button>
        <button type="button" className="wb-button wb-button--secondary" onClick={() => onOpenStage("clip")}>{t("library.open.clip")}</button>
      </div>
      <div className="wb-detail__subtitle">{t("library.detail.assets", { count: assets.length })}</div>
      <ul className="wb-asset-list">
        {assets.map((asset, index) => (
          <li key={pickString(asset, ["id"]) || String(index)} className="wb-asset-list__item wb-asset-list__item--kind">
            <span className="wb-status-pill wb-asset-kind-pill" data-tone="muted" data-testid="library-asset-kind">{assetKindLabel(pickString(asset, ["kind"]))}</span>
            <span className="wb-mono" title={pickString(asset, ["path"])}>{pickString(asset, ["path"]) ? truncatePathMiddle(pickString(asset, ["path"]), 64) : "—"}</span>
            <span className="wb-mono">{formatBytes(pickNumber(asset, ["bytes"]))}</span>
          </li>
        ))}
        {assets.length === 0 ? <li className="wb-page__empty-inline">{t("library.detail.noAssets")}</li> : null}
      </ul>
    </div>
  );
}
