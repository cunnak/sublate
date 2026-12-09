/**
 * LibraryListPanel.tsx —— 素材库列表（M4-4 第 1 类上下文的真实挂载点）。
 * ---------------------------------------------------------------------------
 * M3 阶段这一格是 placeholder；M4 把它换成一个**真有内容的列表**：数据来自既有的
 * `library.list`（`useActiveProject`，已经在活动项目上下文里跑过），每一行挂
 * `ContextMenu`（素材库条目菜单）。这样右键菜单不是挂在空壳上，而是可点可用。
 *
 * 列表只做「列出来 + 右键」，完整业务页见阶段工作区——这是任务书
 * M4 的边界，越界会把 M6 的工作提前吞掉。
 */
import { useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, FolderOpen, Library } from "lucide-react";

import { t } from "../i18n";
import { truncatePathMiddle } from "../../shared/path-utils";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { useKeymap } from "../keymap/store";
import { useActiveProject } from "../workspace/active-project";
import { DropZone } from "../components/DropZone";
import { buildLibraryMenu, type LibraryMenuTarget } from "./library-menu";
import { useMenuFeedback } from "./use-menu-feedback";
import { TranscribeDialog, type TranscribeTarget } from "../pages/subtitle/TranscribeDialog";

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
  const { projects, project, loading, offline, error } = useActiveProject();
  const keymap = useKeymap();
  const feedback = useMenuFeedback();
  const [activeId, setActiveId] = useState<string>("");
  /**
   * 转录弹窗（#3 第二个入口的挂载点）。
   *
   * 弹窗由本面板自己持有：Dockview 的面板拿不到 React props，把弹窗状态提到外壳
   * 就得经模块级注册表来回传，而它要的只是一份项目 id 清单。面板内部自足更稳。
   */
  const [transcribeTargets, setTranscribeTargets] = useState<TranscribeTarget[]>([]);
  const [transcribeOpen, setTranscribeOpen] = useState<boolean>(false);

  const rows = useMemo<LibraryMenuTarget[]>(
    () =>
      projects.map((item) => ({
        id: item.id,
        title: item.title,
        // 素材库条目的落盘根就是项目 root（active-project 已按 root_dir 投影）。
        rootPath: item.path,
        sourcePath: item.path,
        archived: false,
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
          setTranscribeTargets([{ id: hit.id, title: hit.title, hasTranscript: false }]);
          setTranscribeOpen(true);
        },
        onProxyCreate: (projectId) => onProxy(projectId, "create"),
        onProxyClear: (projectId) => onProxy(projectId, "clear"),
        onResult: feedback.report,
        bindings: keymap.bindings,
      },
      keymap.rows,
    );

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
      <div className="wb-panel" data-panel="library.list">
        <div className="wb-panel__body">
          <div className="wb-empty" data-testid="library-empty">
            <span className="wb-empty__title">{t("topbar.project.empty")}</span>
            <span className="wb-empty__hint">{t("drop.stageHint.library")}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="wb-panel" data-panel="library.list">
      <DropZone stage="library" className="wb-panel__body wb-library">
        <ul className="wb-library__list" data-testid="library-list">
          {rows.map((row) => {
            const active = row.id === project?.id;
            return (
              <li key={row.id}>
                <ContextMenu items={menuFor(row)} contentTestId="library-context-menu" maxWidth={320}>
                  <div
                    className="wb-library__row"
                    data-library-id={row.id}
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
    </div>
  );
}
