/**
 * LibraryPage.tsx —— 素材库（Sublate Parity 批次 3 / #4 #18）。
 * ---------------------------------------------------------------------------
 * 契约（改这个文件时别破坏）：
 *  1. 所有事件只走 `window.wbDesktop?.onEvent`（library.changed / job.finished /
 *     media.proxy.status）。window.addEventListener 收不到 sidecar 事件。
 *  2. 阶段/排序/分组/分页的取值全部来自 library-logic.ts 的真值表，
 *     页面里不许再出现 "all" / "title_asc" 这类后端不存在的值。
 *  3. library-table 列序是 e2e 判据的一部分：第 5 格=大小、第 6 格=创建时间。
 *  4. 缩略图需要主进程授权 media_root —— 挂载时先发一次 app.info，
 *     拿不到桥或图片加载失败一律回落图标，零破图。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Archive, ArchiveRestore, FolderOpen, Mic, RefreshCw, Trash2, Upload, Wand2, Workflow } from "lucide-react";

import type { TaskModeRunProjectsResult } from "../../shared/ipc-contract";

import { DropZone, type DropHandled } from "../components/DropZone";
import { Select } from "../components/ui/Select";
import { Toolbar } from "../components/ui/Toolbar";
import { useKeymap } from "../keymap/store";
import { buildLibraryMenu } from "../panels/library-menu";
import { useMenuFeedback } from "../panels/use-menu-feedback";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
import { useActiveProject } from "../workspace/active-project";
import {
  asRecord,
  asRows,
  ErrorLine,
  PageFrame,
  PageSection,
  PageToolbar,
  pickNumber,
  pickString,
  tKey,
  useAsyncData,
  type Obj,
} from "./business-shared";
import {
  DEFAULT_PAGE_LIMIT,
  DEFAULT_SORT,
  normalizeSort,
  normalizeSourceFilter,
  PAGE_LIMITS,
  PROXY_TOOLTIP,
  proxyLabel,
  SORT_OPTIONS,
  stageLabel,
  stageOptions,
  summarizeImportResult,
  type SourceGroup,
} from "./library-logic";
import { setPendingFocusMergeId } from "./capture-logic";
import { FacetsBar, GroupTree, Pager, type FacetChip } from "./library/FacetsBar";
import { DetailPanel } from "./library/DetailPanel";
import { ListTable } from "./library/ListTable";
import { RunModeDialog } from "./library/RunModeDialog";
import { toRow, type LibraryRow } from "./library/types";
import { TranscribeDialog, type TranscribeTarget } from "./subtitle/TranscribeDialog";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";

export { assetKindLabel } from "./library/asset-kind";

/** job.finished 的终态集合；非终态（queued/running）不触发刷新。 */
const TERMINAL_JOB_STATUSES = new Set([
  "done",
  "succeeded",
  "success",
  "failed",
  "error",
  "cancelled",
  "canceled",
  "stopped",
]);

/** 后端 facets → 计数胶囊。形状是 [{key,label,count}]，label 可能是 i18n key。 */
function toFacets(raw: unknown): FacetChip[] {
  return asRows(raw)
    .map((item) => ({
      key: pickString(item, ["key", "stage"]),
      label: pickString(item, ["label"]),
      count: pickNumber(item, ["count"]) ?? 0,
    }))
    .filter((chip) => chip.key.length > 0);
}

export function LibraryPage(): ReactNode {
  const { project, select, refresh: refreshActiveProject } = useActiveProject();
  const [query, setQuery] = useState<string>("");
  /** 全站共享的刷新旋转：点一下至少转满一圈，listState.reload 没回来就继续转。 */
  const refreshSpin = useRefreshSpin();
  const [stage, setStage] = useState<string>("");
  const [sort, setSort] = useState<string>(DEFAULT_SORT);
  const [includeArchived, setIncludeArchived] = useState<boolean>(false);
  const [group, setGroup] = useState<"" | SourceGroup>("");
  const [collection, setCollection] = useState<string>("");
  const [missingOnly, setMissingOnly] = useState<boolean>(false);
  const [limit, setLimit] = useState<number>(DEFAULT_PAGE_LIMIT);
  const [offset, setOffset] = useState<number>(0);
  const [selectedId, setSelectedId] = useState<string>(project?.id ?? "");
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [demoImporting, setDemoImporting] = useState<boolean>(false);
  const [transcribeTargets, setTranscribeTargets] = useState<TranscribeTarget[]>([]);
  const [transcribeOpen, setTranscribeOpen] = useState<boolean>(false);
  const [runModeOpen, setRunModeOpen] = useState<boolean>(false);
  const [runModeIds, setRunModeIds] = useState<string[]>([]);
  /** app.info 已回、media_root 已进主进程白名单；false 时缩略图走图标占位。 */
  const [mediaReady, setMediaReady] = useState<boolean>(false);
  const keymap = useKeymap();
  const feedback = useMenuFeedback();

  /** 合集与来源分组互斥（后端两个都给会报错），规则只有一处定义。 */
  const sourceFilter = useMemo(() => normalizeSourceFilter({ collection, group }), [collection, group]);

  const listState = useAsyncData(async () => {
    const raw = asRecord(
      await callRawRpc("library.list", {
        query,
        limit,
        offset,
        stage,
        sort: normalizeSort(sort),
        include_archived: includeArchived,
        collection: sourceFilter.collection,
        group: sourceFilter.group,
      }),
    );
    const rows = asRows(raw.items).map(toRow).filter((row) => row.id);
    return {
      rows,
      total: pickNumber(raw, ["total"]) ?? rows.length,
      archived: pickNumber(raw, ["archived_total"]) ?? 0,
      facets: toFacets(raw.facets),
    };
  }, [query, stage, sort, includeArchived, limit, offset, sourceFilter.collection, sourceFilter.group]);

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
   * 缩略图授权：主进程只对白名单 RPC 的返回路径放行 media_root。
   * 挂载时先发一次 app.info，`wb-media://` 才认得素材根下的图。
   *
   * 这里必须 gate 渲染，不能只发不管：library.list 与 app.info 是并发的，前者先回时
   * `MediaProtocol.roots` 还没登记 media_root，此时挂 <img> 必吃 403（真窗实测唯一红项）。
   * 因此 mediaReady 只在 app.info 落定后置 true，失败则永远保持 false 走图标占位。
   */
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    let alive = true;
    void callRawRpc("app.info")
      .then(() => {
        if (alive) setMediaReady(true);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  /** 筛选/排序/分组/每页条数任一变化都必须回到第一页，否则会停在空页上。 */
  useEffect(() => {
    setOffset(0);
  }, [query, stage, sort, includeArchived, group, collection, missingOnly, limit]);

  /**
   * 三个事件源都走桥：
   *  - library.changed：素材库有增删改（含合并产出），刷新列表与详情；
   *  - job.finished：只认 transcribe，转写完刷新；
   *  - media.proxy.status：代理生成进度，只刷新代理状态。
   */
  useEffect(() => {
    if (!hasDesktopBridge() || typeof window.wbDesktop.onEvent !== "function") return;
    return window.wbDesktop.onEvent((event) => {
      const name = String(event?.name ?? "");
      const payload = asRecord((event as unknown as Obj).payload);
      if (name === "library.changed") {
        listState.reload();
        detailState.reload();
        return;
      }
      if (name === "media.proxy.status") {
        proxyState.reload();
        listState.reload();
        return;
      }
      if (name !== "job.finished") return;
      const job = asRecord(payload.job);
      const status = (pickString(job, ["status"]) || pickString(payload, ["status"])).toLowerCase();
      if (status && !TERMINAL_JOB_STATUSES.has(status)) return;
      const type = pickString(job, ["type"]) || pickString(payload, ["type"]);
      if (type !== "transcribe") return;
      listState.reload();
      detailState.reload();
      proxyState.reload();
    });
    // 只按挂载订阅一次：reload 句柄每次渲染都是新函数，挂进依赖会反复解绑重绑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rows = listState.data?.rows ?? [];
  const detail = detailState.data;
  const total = listState.data?.total ?? 0;

  /** 「仅看缺失文件」是纯前端过滤：后端没有这个参数，别假装有。 */
  const visibleRows = useMemo(
    () => (missingOnly ? rows.filter((row) => row.missing.length > 0) : rows),
    [rows, missingOnly],
  );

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
        if (projectId) {
          setSelectedId(projectId);
          select(projectId);
        } else {
          refreshActiveProject();
        }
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

  /** 「导入示例素材」只在库真的空着时出现，被搜索/筛选筛空时不该出现。 */
  const libraryIsBlank = !query && !stage && !includeArchived && !group && !collection && !missingOnly;

  const ids = useMemo(
    () => (checked.size ? Array.from(checked) : selectedId ? [selectedId] : []),
    [checked, selectedId],
  );

  /** 打开「运行处理模式」并锁定本次目标（右键入口只带被点的那个项目）。 */
  const openRunMode = (projectIds: string[]): void => {
    const next = Array.from(new Set((projectIds ?? []).map((id) => String(id)).filter(Boolean)));
    if (!next.length) return;
    setRunModeIds(next);
    setRunModeOpen(true);
  };

  /** 作用范围（勾选优先、否则单选）里在当前页能读到行的那些。 */
  const selectedRows = useMemo(
    () => ids.map((id) => rows.find((row) => row.id === id)).filter((row): row is LibraryRow => Boolean(row)),
    [ids, rows],
  );
  /** 全部已归档才显示「取消归档」；读不到行时按未归档处理，不猜。 */
  const allArchived = selectedRows.length > 0 && selectedRows.every((row) => row.archived);
  /** 全部未转录时把「转录」提为主引导 —— 那是这一步唯一有意义的下一步。 */
  const allUntranscribed = selectedRows.length > 0 && selectedRows.every((row) => !row.hasTranscript);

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
      const count = pickNumber(preview, ["total"]) ?? ids.length;
      if (!window.confirm(t("library.delete.confirm", { count }))) return t("library.delete.canceled");
      await callRawRpc("library.delete_many", { ids, expect_total: count });
      setChecked(new Set());
      setSelectedId("");
      return t("library.delete.done", { count });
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

  /**
   * 当前选中项有没有代理：决定按钮文案是「生成」还是「清理」。
   * 不能按「对象非空」判断 —— 后端 status_payload 永远回满 6 个键
   * （无代理时 status="none"、proxy_path=""），那样没代理的项目也会显示
   * 「清理预览代理」，点下去还会真的去调 media.proxy.clear。
   * 只认两个实据：status 已经 ready，或 proxy_path 有值。
   */
  const proxyStatus = pickString(proxyState.data ?? {}, ["status"]);
  const selectedHasProxy =
    proxyStatus === "ready" || pickString(proxyState.data ?? {}, ["proxy_path"]).length > 0;
  const proxyLabelKey = proxyLabel(selectedHasProxy);

  /** 导入本地素材：先 fs.pick 选文件，再 import.local；计数走 summarizeImportResult。 */
  const importLocal = (): void => {
    void run(async () => {
      const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "files" }));
      if (!picked.length) return t("library.pick.canceled");
      const summary = summarizeImportResult(await callRawRpc("import.local", { paths: picked, recursive: true }));
      return tKey(summary.text, summary.params);
    });
  };

  /** 打开媒体目录：fs.media 不收参数，返回的 path 才交给 fs.reveal。 */
  const openMediaDir = (): void => {
    void run(async () => {
      const raw = asRecord(await callRawRpc("fs.media"));
      const path = pickString(raw, ["path"]);
      if (!path) return t("library.pick.canceled");
      await callRawRpc("fs.reveal", { path });
      return path;
    });
  };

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
      const summary = summarizeImportResult(await callRawRpc("import.local", { paths, recursive: true }));
      return tKey(summary.text, summary.params);
    });
  };

  const menuFor = useCallback(
    (row: LibraryRow) =>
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
              const count = pickNumber(preview, ["total"]) ?? 1;
              if (!window.confirm(t("library.delete.confirm", { count }))) return t("library.delete.canceled");
              await callRawRpc("library.delete_many", { ids: [projectId], expect_total: count });
              setSelectedId("");
              return t("library.delete.done", { count });
            });
          },
          onTranscribe: (projectId) => openTranscribe([projectId]),
          onRunMode: (projectId) => openRunMode([projectId]),
          onProxyCreate: (projectId) => proxyFor("ensure", projectId),
          onProxyClear: (projectId) => proxyFor("clear", projectId),
          onResult: feedback.report,
          bindings: keymap.bindings,
        },
        keymap.rows,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [keymap.bindings, keymap.rows, rows, feedback.report],
  );

  /*
   * 顶栏动作：
   *  - 主按钮恒为「导入本地素材」——主按钮换来换去，用户每次回来都要重新找入口；
   *  - 转录 / 归档 / 刷新留在主栏（选中项相关的高频操作）；
   *  - 打开媒体目录 / 生成预览代理 / 删除收进「更多」：低频且删除需要 danger 语义。
   *  - 归档 / 取消归档合并成一颗状态感知按钮（testId 稳定为 library-archive）。
   */
  const refreshAction = {
    id: "refresh",
    label: t("library.refresh"),
    icon: RefreshCw,
    iconClassName: refreshSpin.spinClassName,
    onSelect: () => refreshSpin.trigger(listState.reload),
    variant: "ghost" as const,
    testId: "library-refresh",
  };
  const importAction = {
    id: "import",
    label: t("library.import.local"),
    icon: Upload,
    onSelect: importLocal,
    testId: "library-import-local",
  };
  const handleRunModeStarted = (result: TaskModeRunProjectsResult): void => {
    if (result.pending_merge?.id) {
      setPendingFocusMergeId(result.pending_merge.id);
      window.dispatchEvent(
        new CustomEvent("wb:capture-focus-pending", {
          detail: { pendingId: result.pending_merge.id },
        }),
      );
      window.location.hash = "#/capture";
      return;
    }
    setMessage(t("library.runMode.started", { count: result.count || runModeIds.length }));
    listState.reload();
    detailState.reload();
  };

  const transcribeAction = {
    id: "transcribe",
    label: t("library.transcribe"),
    icon: Mic,
    onSelect: () => openTranscribe(),
    disabled: !ids.length,
    testId: "library-transcribe",
  };
  const runModeAction = {
    id: "run-mode",
    label: t("library.runMode"),
    icon: Workflow,
    onSelect: () => openRunMode(ids),
    disabled: !ids.length,
    testId: "library-run-mode",
  };
  const mediaAction = {
    id: "media",
    label: t("library.open.media"),
    icon: FolderOpen,
    onSelect: openMediaDir,
    testId: "library-open-media",
  };
  const archiveAction = {
    id: "archive",
    label: t(allArchived ? "library.unarchive" : "library.archive"),
    icon: allArchived ? ArchiveRestore : Archive,
    onSelect: () => archive(!allArchived),
    disabled: !ids.length,
    variant: "ghost" as const,
    testId: "library-archive",
  };
  const proxyAction = {
    id: "proxy",
    label: tKey(proxyLabelKey),
    icon: Wand2,
    title: t(PROXY_TOOLTIP),
    onSelect: () => proxyFor(selectedHasProxy ? "clear" : "ensure", selectedId),
    disabled: !selectedId,
    testId: "library-proxy",
  };
  const deleteAction = {
    id: "delete",
    label: t("library.delete"),
    icon: Trash2,
    onSelect: remove,
    disabled: !ids.length,
    danger: true,
    testId: "library-delete",
  };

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
            options={[{ value: "", label: t("library.stage.all") }, ...stageOptions().map((item) => ({
              value: item.value,
              label: tKey(item.label),
            }))]}
            ariaLabel={t("library.stage.label")}
            triggerTestId="library-stage"
          />
          <Select
            value={sort}
            onValueChange={setSort}
            options={SORT_OPTIONS.map((item) => ({ value: item.value, label: tKey(item.label) }))}
            ariaLabel={t("library.sort.label")}
            triggerTestId="library-sort"
          />
          <label className="wb-check">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(event) => setIncludeArchived(event.target.checked)}
              data-testid="library-include-archived"
            />
            <span>{t("library.includeArchived")}</span>
          </label>
          <span className="wb-page__spacer" />
          <Toolbar
            label={t("library.toolbar.label")}
            primary={allUntranscribed ? transcribeAction : importAction}
            secondary={[
              ...(allUntranscribed ? [importAction] : [transcribeAction]),
              runModeAction,
              archiveAction,
              refreshAction,
            ]}
            more={[mediaAction, proxyAction, deleteAction]}
            moreTestId="library-more"
          />
        </PageToolbar>

        {message ? (
          <div className="wb-page__notice" data-testid="library-message">
            {message}
          </div>
        ) : null}
        {error ? <ErrorLine message={error} /> : null}
        {listState.error ? <ErrorLine message={listState.error} /> : null}

        <div className="wb-library">
          <PageSection
            title={t("library.list.title")}
            hint={visibleRows.length === total
              ? t("library.list.hintTotal", { total })
              : t("library.list.hint", { total, count: visibleRows.length })}
            testId="library-list-section"
          >
            <FacetsBar facets={listState.data?.facets ?? []} stage={stage} onStage={setStage} />
            <GroupTree
              rows={rows}
              group={group}
              /* 合集与来源分组互斥：normalizeSourceFilter 里合集优先，只清自己这一半的话
                 选了合集再点分组，collection 清不掉 ⇒ 两个节点同时高亮而列表不动，看着像卡死。 */
              onGroup={(next) => {
                setCollection("");
                setGroup(next);
              }}
              collection={collection}
              onCollection={(next) => {
                setGroup("");
                setCollection(next);
              }}
              missingOnly={missingOnly}
              onMissingOnly={setMissingOnly}
            />
            {listState.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
            {!listState.loading && visibleRows.length === 0 ? (
              <div className="wb-page__empty-inline" data-testid="library-empty">
                {t("library.list.empty")}
                {libraryIsBlank ? (
                  <>
                    {" "}
                    {t("library.empty.hint")}{" "}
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
            {visibleRows.length > 0 ? (
              <ListTable
                rows={visibleRows}
                selectedId={selectedId}
                checked={checked}
                mediaReady={mediaReady}
                onSelect={setSelectedId}
                onChecked={setChecked}
                menuFor={menuFor}
              />
            ) : null}
            <Pager
              total={total}
              limit={limit}
              offset={offset}
              onOffset={setOffset}
              onLimit={setLimit}
              limits={PAGE_LIMITS}
            />
            {feedback.node}
          </PageSection>

          <PageSection
            title={t("library.detail.title")}
            testId="library-detail-section"
          >
            {!selectedId ? <div className="wb-page__empty-inline">{t("library.detail.pick")}</div> : null}
            {detailState.loading ? <div className="wb-page__empty-inline">{t("page.loading")}</div> : null}
            {detail ? (
              <DetailPanel
                detail={detail}
                proxy={proxyState.data}
                onOpenStage={openStage}
                onTranscribe={() => openTranscribe([selectedId])}
                onRunMode={() => openRunMode([selectedId])}
                onSetActive={() => {
                  if (!selectedId) return;
                  select(selectedId);
                  setMessage(t("library.setActive.done"));
                }}
              />
            ) : null}
          </PageSection>
        </div>

        <TranscribeDialog
          open={transcribeOpen}
          onOpenChange={setTranscribeOpen}
          targets={transcribeTargets}
          onStarted={(count, skipped) => {
            setMessage(
              skipped > 0 ? t("transcribe.startedSkipped", { count, skipped }) : t("transcribe.started", { count }),
            );
            listState.reload();
          }}
        />
        <RunModeDialog
          open={runModeOpen}
          onOpenChange={setRunModeOpen}
          projectIds={runModeIds.length ? runModeIds : ids}
          onStarted={handleRunModeStarted}
        />
      </PageFrame>
    </DropZone>
  );
}
