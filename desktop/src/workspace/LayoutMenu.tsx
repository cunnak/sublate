/**
 * LayoutMenu.tsx —— 布局预设选择与自定义布局 CRUD（D3.3）。
 * 出厂预设只读：覆盖/重命名/删除按钮对其禁用，守卫另在 layout/store.ts。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, LayoutGrid, Pencil, Save, Trash2 } from "lucide-react";

import type { WorkspaceLayoutPreset } from "../../shared/ipc-contract";
import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { isFactoryLayoutId, resolveLayoutName } from "../layout/presets";

export interface LayoutMenuProps {
  presets: WorkspaceLayoutPreset[];
  activeId: string;
  message: string | null;
  /** 当前是否处于「自由分屏布局」态（Batch C · C2，唯一 owner 在 WorkbenchShell）。 */
  customView?: boolean;
  onToggleCustomView?: () => void;
  onApply: (id: string) => void;
  onSaveAs: (name: string) => void;
  onOverwrite: () => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onReset: () => void;
}

export function LayoutMenu({
  presets,
  activeId,
  message,
  customView = false,
  onToggleCustomView,
  onApply,
  onSaveAs,
  onOverwrite,
  onRename,
  onDelete,
  onReset,
}: LayoutMenuProps): ReactNode {
  const [open, setOpen] = useState<boolean>(false);
  const [draft, setDraft] = useState<string>("");
  const [editing, setEditing] = useState<string | null>(null);
  const root = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent): void => {
      if (root.current && !root.current.contains(event.target as Node)) {
        setOpen(false);
        setEditing(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const active = presets.find((item) => item.id === activeId);
  const activeWritable = Boolean(active) && !isFactoryLayoutId(activeId) && !active?.readonly;

  return (
    <div className="wb-project" ref={root}>
      <button
        type="button"
        className="wb-project__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="layout-menu-trigger"
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={LayoutGrid} size={14} />
        <span className="wb-project__title" data-testid="layout-active-name">
          {active ? resolveLayoutName(active) : t("layout.preset.label")}
        </span>
        <Icon icon={ChevronDown} size={13} />
      </button>
      {open ? (
        <div className="wb-project__list" role="menu" data-testid="layout-menu-content">
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={customView}
            data-testid="layout-toggle-custom-view"
            className="wb-project__item wb-layout-view-toggle"
            onClick={() => {
              onToggleCustomView?.();
              // 切视图后菜单必须让位：这一项在 root 内，外部 mousedown 收不掉它，
              // 不关就会盖住刚切出来的自由分屏布局。
              setOpen(false);
            }}
          >
            <span className="wb-project__title">{t("layout.view.custom")}</span>
            {customView ? <Icon icon={Check} size={13} /> : null}
          </button>
          <div className="wb-project__note">{t("layout.preset.label")}</div>
          {presets.map((preset) => {
            const factory = isFactoryLayoutId(preset.id) || preset.readonly === true;
            return (
              <div key={preset.id} className="wb-project__item" data-layout-row={preset.id}>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={preset.id === activeId}
                  data-layout-id={preset.id}
                  data-layout-readonly={factory ? "true" : "false"}
                  className="wb-project__item"
                  onClick={() => {
                    onApply(preset.id);
                    // 选完预设菜单必须让位：这一项在 root 内，外部 mousedown 收不掉它。
                    setOpen(false);
                  }}
                >
                  <span className="wb-project__title">{resolveLayoutName(preset)}</span>
                  {factory ? <span className="wb-project__badge">{t("layout.preset.readonly")}</span> : null}
                </button>
                {factory ? null : (
                  <>
                    <button
                      type="button"
                      className="wb-icon-btn"
                      aria-label={t("layout.action.rename")}
                      title={t("layout.action.rename")}
                      data-layout-rename={preset.id}
                      onClick={() => {
                        setEditing(preset.id);
                        setDraft(resolveLayoutName(preset));
                      }}
                    >
                      <Icon icon={Pencil} size={12} />
                    </button>
                    <button
                      type="button"
                      className="wb-icon-btn"
                      aria-label={t("layout.action.delete")}
                      title={t("layout.action.delete")}
                      data-layout-delete={preset.id}
                      onClick={() => onDelete(preset.id)}
                    >
                      <Icon icon={Trash2} size={12} />
                    </button>
                  </>
                )}
              </div>
            );
          })}
          {editing ? (
            <div className="wb-project__note">
              <input
                className="input"
                data-testid="layout-rename-input"
                aria-label={t("layout.action.rename")}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
              />
              <button
                type="button"
                className="wb-panel-dock__recall-btn"
                data-testid="layout-rename-confirm"
                onClick={() => {
                  onRename(editing, draft);
                  setEditing(null);
                }}
              >
                {t("layout.action.rename")}
              </button>
            </div>
          ) : null}
          <div className="wb-project__note">
            <input
              className="input"
              data-testid="layout-save-input"
              aria-label={t("layout.save.prompt")}
              placeholder={t("layout.save.placeholder")}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <button
              type="button"
              className="wb-panel-dock__recall-btn"
              data-testid="layout-save"
              onClick={() => {
                onSaveAs(draft);
                setDraft("");
              }}
            >
              <Icon icon={Save} size={11} /> {t("layout.action.save")}
            </button>
            <button
              type="button"
              className="wb-panel-dock__recall-btn"
              data-testid="layout-overwrite"
              disabled={!activeWritable}
              onClick={onOverwrite}
            >
              {t("layout.action.overwrite")}
            </button>
            <button
              type="button"
              className="wb-panel-dock__recall-btn"
              data-testid="layout-reset"
              onClick={onReset}
            >
              {t("layout.action.reset")}
            </button>
          </div>
          {message ? (
            <div className="wb-project__note" data-testid="layout-message">
              {message}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
