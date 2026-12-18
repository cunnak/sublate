/**
 * ProjectCapsule.tsx —— 顶栏「当前激活项目」胶囊（R-01 / D3.1）。
 * 数据源是 ActiveProjectContext（真实 library.list）；空库、离线、报错都降级，
 * 路径显示统一走 shared/path-utils.ts。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, RefreshCw } from "lucide-react";

import { truncatePathMiddle } from "../../shared/path-utils";
import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";
import {
  formatDuration,
  formatResolution,
  useActiveProject,
  type ActiveProject,
} from "./active-project";

function Badge({ children }: { children: ReactNode }): ReactNode {
  return <span className="wb-project__badge">{children}</span>;
}

export function ProjectCapsule(): ReactNode {
  const { project, projects, loading, offline, error, select, refresh } = useActiveProject();
  const [open, setOpen] = useState<boolean>(false);
  /** 全站共享的刷新旋转：项目列表要打后端，转满一圈才算给过反馈。 */
  const refreshSpin = useRefreshSpin();
  const root = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent): void => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const resolution = project ? formatResolution(project.width, project.height) : "";
  const titleClass = project ? "wb-project__title" : "wb-project__title wb-project__title--empty";

  return (
    <div className="wb-project" ref={root} data-testid="wb-project-capsule">
      <button
        type="button"
        className="wb-project__trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid="wb-project-trigger"
        onClick={() => setOpen((value) => !value)}
      >
        <span className={titleClass} data-testid="wb-project-title">
          {project ? project.title : loading ? t("topbar.project.loading") : t("topbar.project.none")}
        </span>
        {project ? <Badge>{formatDuration(project.durationSec)}</Badge> : null}
        {resolution ? <Badge>{resolution}</Badge> : null}
        <Icon icon={ChevronDown} size={13} />
      </button>
      {open ? (
        <div className="wb-project__list" role="listbox" data-testid="wb-project-list">
          <div className="wb-project__note">
            {t("topbar.project.label")}
            <button
              type="button"
              className="wb-panel-dock__recall-btn"
              style={{ marginLeft: 8 }}
             data-testid="wb-project-refresh"
              onClick={() => refreshSpin.trigger(refresh)}
           >
              <Icon icon={RefreshCw} size={11} className={refreshSpin.spinClassName} /> {t("topbar.project.refresh")}
            </button>
          </div>
          {offline ? (
            <div className="wb-project__note wb-project__note--error" data-testid="wb-project-offline">
              {t("err.OFFLINE")}
            </div>
          ) : null}
          {error ? (
            <div className="wb-project__note wb-project__note--error" data-testid="wb-project-error">
              {t("topbar.project.error")}{t("common.colon")}{error}
            </div>
          ) : null}
          {!loading && !offline && !error && projects.length === 0 ? (
            <div className="wb-project__note" data-testid="wb-project-empty">
              {t("topbar.project.empty")}
            </div>
          ) : null}
          {projects.map((item: ActiveProject) => {
            const active = project?.id === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={active}
                aria-current={active}
                data-project-id={item.id}
                className="wb-project__item"
                onClick={() => {
                  select(item.id);
                  setOpen(false);
                }}
              >
                <Icon icon={Check} size={13} style={{ visibility: active ? "visible" : "hidden" }} />
                <span className="wb-project__title">{item.title}</span>
                <span className="wb-panel__spacer" />
                {item.path ? (
                  <span className="wb-project__item-path" title={item.path}>
                    {truncatePathMiddle(item.path, 34)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
