/**
 * LibraryListPanel.tsx —— 素材库列表（M4-4 第 1 类上下文的真实挂载点）。
 * ---------------------------------------------------------------------------
 * 这一格不是只读列表：它自己就是一个投放目标（DropZone 带 onFiles →
 * import.local），行上有真实归档态与源视频路径，右键菜单走 library-menu.ts。
 *
 * 契约：
 *  - 事件只走 window.wbDesktop?.onEvent（活动项目上下文已订阅 library.changed）；
 *  - archived 只认 archived_at（rowFlags），不读后端从不给的老 archived 键；
 *  - sourcePath 必须是真正的源视频路径，不是 root_dir —— 菜单的
 *    「用默认播放器打开」会把它交给系统，给目录就是打开资源管理器。
 */
import { useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, FolderOpen, Library } from "lucide-react";

import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { truncatePathMiddle } from "../../shared/path-utils";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { useKeymap } from "../keymap/store";
import { useActiveProject } from "../workspace/active-project";
import { DropZone, type DropHandled } from "../components/DropZone";
import { callRawRpc } from "../system/rpc";
import { summarizeImportResult } from "../pages/library-logic";
import { tKey } from "../pages/business-shared";
import { buildLibraryMenu, type LibraryMenuTarget } from "./library-menu";
import { useMenuFeedback } from "./use-menu-feedback";
import { TranscribeDialog, type TranscribeTarget } from "../pages/subtitle/TranscribeDialog";
import { RunModeDialog } from "../pages/library/RunModeDialog";

export interface LibraryListPanelProps {
  /** 打开某阶段（右键菜单的第一组动作）。 */
  onOpenStage: (stage: "subtitle" | "summary" | "clip", projectId: string) => void;
  onArchive: (projectId: string, archived: boolean) => void;
  onDelete: (projectId: string) => void;
  onProxy: (projectId: string, action: "create" | "clear") => void;
  /** 转录入口（#3）：工作台级前置动作，弹窗由本面板自己持有。 */
  onTranscribe?: (projectId: string) => void;
}

export function LibraryListPanel({
  onOpenStage,
  onArchive,
  onDelete,
  onProxy,
  onTranscribe,
}: LibraryListPanelProps): ReactNode {
  const { projects, project, loading, offline, error, refresh } = useActiveProject();
  const keymap = useKeymap();
  const feedback = useMenuFeedback();
  const [activeId, setActiveId] = useState<string>("");
  const [importing, setImporting] = useState<boolean>(false);
  /**
   * 转录弹窗（#3 第二个入口的挂载点）。
   *
   * 弹窗由本面板自己持有：Dockview 的面板拿不到 React props，把弹窗状态提到外壳
   * 就得经模块级注册表来回传，而它要的只是一份项目 id 清单。面板内部自足更稳。
   */
  const [transcribeTargets, setTranscribeTargets] = useState<TranscribeTarget[]>([]);
  const [transcribeOpen, setTranscribeOpen] = useState<boolean>(false);
  /** 运行处理模式（D3）：右键只带被点的那个项目。 */
  const [runModeIds, setRunModeIds] = useState<string[]>([]);
  const [runModeOpen, setRunModeOpen] = useState<boolean>(false);

  const rows = useMemo<LibraryMenuTarget[]>(
    () =>
      projects.map((item) => ({
        id: item.id,
        title: item.title,
        // 素材库条目的落盘根就是项目 root（active-project 已按 root_dir 投影）。
        rootPath: item.path,
        // 源视频是另一条路径：只有它存在时菜单才给「用默认播放器打开」。
        sourcePath: item.sourcePath,
        archived: item.archived,
      })),
    [projects],
  );

  const menuFor = (target: LibraryMenuTarget) =>
    buildLibraryMenu(
      target,
      {
        onOpenStage: (stage, projectId) => onOpenStage(stage as "subtitle" | "summary" | "clip", projectId),
        onArchive,
        onDelete,
        onTranscribe: (projectId) => {
          const hit = rows.find((row) => row.id === projectId);
          if (!hit) return;
          onTranscribe?.(projectId);
          const source = projects.find((item) => item.id === projectId);
          setTranscribeTargets([
            { id: hit.id, title: hit.title, hasTranscript: Boolean(source?.hasTranscript) },
          ]);
          setTranscribeOpen(true);
        },
        onRunMode: (projectId) => {
          setRunModeIds([projectId]);
          setRunModeOpen(true);
        },
        onProxyCreate: (projectId) => onProxy(projectId, "create"),
        onProxyClear: (projectId) => onProxy(projectId, "clear"),
        onResult: feedback.report,
        bindings: keymap.bindings,
      },
      keymap.rows,
    );

  /** 面板内投放：直接 import.local，计数走 summarizeImportResult（三类分开报）。 */
  const acceptDroppedMedia = (handled: DropHandled): void => {
    const paths = handled.filtered.accepted.map((file) => file.path).filter(Boolean);
    if (!paths.length) return;
    if (importing) return;
    setImporting(true);
    void callRawRpc("import.local", { paths, recursive: true })
      .then((raw) => {
        const summary = summarizeImportResult(raw);
        feedback.reportText(tKey(summary.text, summary.params), summary.failed > 0 ? "danger" : "ok");
        refresh();
      })
      .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"))
      .finally(() => setImporting(false));
  };

  if (loading) {
    return (
      <div className="wb-panel" data-panel="library.list">
        <div className="wb-panel__body">
          <p className="wb-muted">{t("topbar.project.loading")}</p>
        </div>
      </div>
    );
  }

  if (offline || error) {
    return (
      <div className="wb-panel" data-panel="library.list">
        <div className="wb-panel__body">
          <div className="wb-empty" data-testid="library-offline">
            <span className="wb-empty__title">
              <Icon icon={AlertTriangle} size={13} /> {t(offline ? "app.offline" : "topbar.project.error")}
            </span>
            {error ? <span className="wb-empty__hint">{error}</span> : null}
          </div>
        </div>
      </div>
    );
  }

  if (!rows.length) {
    return (
      <DropZone stage="library" className="wb-panel__body wb-library" onFiles={acceptDroppedMedia}>
        <div className="wb-empty" data-testid="library-empty">
          <span className="wb-empty__title">{t("topbar.project.empty")}</span>
          <span className="wb-empty__hint">{t("drop.stageHint.library")}</span>
        </div>
        {feedback.node}
      </DropZone>
    );
  }

  return (
    <div className="wb-panel" data-panel="library.list">
      <DropZone stage="library" className="wb-panel__body wb-library" onFiles={acceptDroppedMedia}>
        <ul className="wb-library__list" data-testid="library-list">
          {rows.map((row) => {
            const active = row.id === project?.id;
            return (
              <li key={row.id}>
                <ContextMenu items={menuFor(row)} contentTestId="library-context-menu" maxWidth={320}>
                  <div
                    className="wb-library__row"
                    data-library-id={row.id}
                    data-testid={"library-row-" + row.id}
                    data-archived={row.archived ? "true" : undefined}
                    data-active={active ? "true" : undefined}
                    onDoubleClick={() => onOpenStage("subtitle", row.id)}
                    role="button"
                    tabIndex={0}
                    aria-pressed={active}
                    onFocus={() => setActiveId(row.id)}
                    onClick={() => setActiveId(row.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") onOpenStage("subtitle", row.id);
                    }}
                  >
                    <span className="wb-library__icon" aria-hidden="true">
                      <Icon icon={activeId === row.id ? FolderOpen : Library} size={14} />
                    </span>
                    <span className="wb-library__text">
                      <span className="wb-library__title">{row.title}</span>
                      <span className="wb-library__path tnum">{truncatePathMiddle(row.rootPath, 56)}</span>
                    </span>
                    {row.archived ? (
                      <span className="wb-status-pill" data-tone="muted">
                        {t("library.archive")}
                      </span>
                    ) : null}
                  </div>
                </ContextMenu>
              </li>
            );
          })}
        </ul>
        {feedback.node}
      </DropZone>
      <TranscribeDialog
        open={transcribeOpen}
        onOpenChange={setTranscribeOpen}
        targets={transcribeTargets}
        onStarted={(count, skipped) => {
          feedback.reportText(
            skipped > 0
              ? t("transcribe.startedSkipped", { count, skipped })
              : t("transcribe.started", { count }),
            "ok",
          );
        }}
      />
      <RunModeDialog
        open={runModeOpen}
        onOpenChange={setRunModeOpen}
        projectIds={runModeIds}
        onStarted={(result) => {
          feedback.reportText(t("library.runMode.started", { count: result.count ?? runModeIds.length }), "ok");
        }}
      />
    </div>
  );
}
