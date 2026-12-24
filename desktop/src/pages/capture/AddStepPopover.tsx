/**
 * pages/capture/AddStepPopover.tsx —— 「+ 添加步骤」分类弹出菜单。
 * ---------------------------------------------------------------------------
 * 四个分组来自后端 `task_mode.list` 的 `groups`；已在流程里的模块保持可见但禁用，
 * 这样用户看得见「还有什么可加」，也不会以为分组是空的。
 * 点外部或按 Esc 关闭；选中后由父组件负责插入并选中新步骤。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";

import type { TaskModeModule, TaskModeModuleGroup } from "../../../shared/ipc-contract";
import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import { groupModules } from "../capture-logic";
import { groupLabel } from "./param-field";

export interface AddStepPopoverProps {
  modules: readonly TaskModeModule[];
  groups?: readonly TaskModeModuleGroup[];
  /** 已在流程里的模块 id。 */
  presentModules: readonly string[];
  onAdd: (moduleId: string) => void;
}

export function AddStepPopover({
  modules,
  groups,
  presentModules,
  onAdd,
}: AddStepPopoverProps): ReactNode {
  const [open, setOpen] = useState<boolean>(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const present = useMemo(
    () => new Set(presentModules.map((id) => String(id ?? ""))),
    [presentModules],
  );
  const buckets = useMemo(() => groupModules(modules, groups), [modules, groups]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent): void => {
      const root = rootRef.current;
      if (!root) return;
      if (event.target instanceof Node && root.contains(event.target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="wb-capture-add-step" ref={rootRef}>
      <button
        type="button"
        className="wb-button wb-button--secondary wb-capture-add-step__trigger"
        data-testid="capture-add-step-trigger"
        data-open={open ? "true" : undefined}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Icon icon={Plus} size={13} />
        <span>{t("capture.modeDialog.addStep")}</span>
      </button>
      {open ? (
        <div className="wb-capture-add-step__popover" data-testid="capture-add-step-popover" role="menu">
          {(() => {
            const leftBuckets = buckets.filter((b) => b.key !== "clip");
            const rightBuckets = buckets.filter((b) => b.key === "clip");
            const cols = rightBuckets.length > 0 && leftBuckets.length > 0
              ? [leftBuckets, rightBuckets]
              : [buckets];
            return cols.map((col, colIdx) => (
              <div key={colIdx} className="wb-capture-add-step__col">
                {col.map((bucket) => (
                  <div key={bucket.key} className="wb-capture-add-step__group" data-group={bucket.key}>
                    <span className="wb-capture-add-step__group-title">
                      {groupLabel(bucket.key, bucket.label)}
                    </span>
                    {bucket.modules.map((item) => {
                      const added = present.has(item.module);
                      return (
                        <button
                          key={item.module}
                          type="button"
                          role="menuitem"
                          className="wb-capture-add-step__item"
                          data-testid={"capture-add-step-item-" + item.module}
                          data-module={item.module}
                          disabled={added}
                          title={added ? t("capture.modeDialog.addStepPresent") : item.module === "clip.refine" ? t("capture.module.clip.refine.desc") : item.desc}
                          onClick={() => {
                            setOpen(false);
                            onAdd(item.module);
                          }}
                        >
                          <span className="wb-capture-add-step__item-label">{item.label}</span>
                          {added ? (
                            <span className="wb-capture-add-step__item-action">
                              {t("capture.modeDialog.addStepAdded")}
                            </span>
                          ) : item.manual ? (
                            <span className="wb-capture-add-step__item-action wb-capture-add-step__manual">
                              {t("capture.modeDialog.manualTag")}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            ));
          })()}
        </div>
      ) : null}
    </div>
  );
}
