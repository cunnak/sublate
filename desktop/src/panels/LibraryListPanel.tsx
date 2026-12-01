/**
 * LibraryListPanel.tsx —— 素材库列表（M4-4 第 1 类上下文的真实挂载点）。
 * ---------------------------------------------------------------------------
 * M3 阶段这一格是 placeholder；M4 把它换成一个**真有内容的列表**：数据来自既有的
 * `library.list`（`useActiveProject`，已经在活动项目上下文里跑过），每一行挂
 * `ContextMenu`（素材库条目菜单）。这样右键菜单不是"挂在空占位上"，而是可点可用。
 *
 * 列表只做「列出来 + 右键」，不做完整业务页（业务页在 M6 迁移）——这是任务书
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

export interface LibraryListPanelProps {
  /** 打开某阶段（右键菜单的第一组动作）。 */
  onOpenStage: (stage: "subtitle" | "summary" | "clip", projectId: string) => void;
  onArchive: (projectId: string, archived: boolean) => void;
  onDelete: (projectId: string) => void;
  onProxy: (projectId: string, action: "create" | "clear") => void;
}

export function LibraryListPanel({
  onOpenStage,
  onArchive,
  onDelete,
  onProxy,
}: LibraryListPanelProps): ReactNode {
  const { projects, project, loading, offline, error } = useActiveProject();
  const keymap = useKeymap();
  const feedback = useMenuFeedback();
  const [activeId, setActiveId] = useState<string>("");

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
    </div>
  );
}
