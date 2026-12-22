/**
 * ModeConfigDialog.tsx —— 处理模式配置器（方案 A 左右分栏）。
 * ---------------------------------------------------------------------------
 * 左栏是流程轨（定高步骤卡 + 拖拽排序 + 「+ 添加步骤」分类菜单），右栏是选中步骤的
 * 检查器，两栏各自独立纵向滚动。模块目录与角色名单全部来自 `task_mode.list` 的载荷，
 * 这里不抄第二份 MODULE_SPECS。
 *
 * 状态归属：步骤列表归 `CapturePage`（`download.start` / `import.local` /
 * `task_mode.confirm_merge` 都要用同一份），本组件只负责改与渲染。
 *
 * 本文件不写界面文案：标签、提示、按钮字全部走 `t()` 或后端给的字面标签。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ArrowDown, ArrowUp, GripVertical, Plus, RotateCcw, Trash2, X } from "lucide-react";

import type {
  ClipExportPreset,
  JsonPrimitive,
  TaskModeMode,
  TaskModeModule,
  TaskModeModuleGroup,
  TaskModeRole,
  TaskModeStep,
} from "../../../shared/ipc-contract";
import { Icon } from "../../components/ui/Icon";
import { t } from "../../i18n";
import {
  addStep,
  canMoveStep,
  ensureFocusBeforeExport,
  findClipExportPreset,
  indexModules,
  isClipExportPreciseLocked,
  moveStep,
  needsFocusHintWithConfig,
  partitionModuleParams,
  removeStep,
  reorderStepToSlot,
  resolveEffectiveClipExportConfig,
  resolveParamOptions,
  stepParamValue,
  validateStepOrder,
  type ParamCatalog,
} from "../capture-logic";
import { AddStepPopover } from "./AddStepPopover";
import { optionLabel } from "./param-field";
import { StepInspector } from "./StepInspector";

export interface ModeConfigDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 当前编辑中的步骤（父组件持有）。 */
  steps: TaskModeStep[];
  /** `task_mode.list` 的模块目录与角色名单。 */
  modules: TaskModeModule[];
  roles: TaskModeRole[];
  groups?: TaskModeModuleGroup[];
  styles?: Array<{ id: string; name: string }>;
  models?: Array<{ id: string; label: string }>;
  engines?: Array<{ id: string; label: string }>;
  /** 共享导出规格预设（内置 + 自定义），与切片台同源。 */
  exportPresets: ClipExportPreset[];
  onExportPresetsChange: (presets: ClipExportPreset[]) => void;
  /** 当前选中的模式；内置模式不可覆盖、不可删除。 */
  currentMode: TaskModeMode | null;
  dirty: boolean;
  busy: boolean;
  onStepsChange: (steps: TaskModeStep[], dirty: boolean) => void;
  /** 覆盖当前自定义模式（`id` 为空 = 新建）。 */
  onSave: (id: string, name: string) => void;
  onSaveAs: (name: string) => void;
  onDelete: () => void;
  onReset: () => void;
  /** 顺手补前置 / 级联删下游这类「改了但没提交」的提示。 */
  onNotice: (text: string) => void;
  /** 保存 / 另存为 / 删除的结果反馈，**由弹窗自己显示**（弹窗是模态的）。 */
  feedback?: { tone: "ok" | "danger"; text: string } | null;
  onFeedbackClear?: () => void;
  /** 弹窗意图：默认编辑当前模式；`"create"` 时使用弹窗内部独立草稿，绝不污染外部当前模式。 */
  intent?: "edit" | "create";
  /** 新建态提交回调（仅 `intent="create"` 时触发）。 */
  onCreate?: (name: string, steps: TaskModeStep[]) => void;
}

const DRAG_THRESHOLD_PX = 4;
const AUTO_SCROLL_EDGE_PX = 48;
const AUTO_SCROLL_MAX_STEP_PX = 14;
const DRAG_IGNORE_SELECTOR =
  '.wb-capture-mode-step__actions, .wb-capture-mode-step__handle, button, input, select, label, a, [role="combobox"]';

interface ActiveStepDrag {
  fromIndex: number;
  moduleId: string;
  label: string;
  insertSlot: number;
  valid: boolean;
  x: number;
  y: number;
  width: number;
}

interface PendingStepDrag {
  pointerId: number;
  fromIndex: number;
  moduleId: string;
  label: string;
  startX: number;
  startY: number;
  cardLeft: number;
  offsetY: number;
  width: number;
  active: boolean;
  lastClientX: number;
  lastClientY: number;
  insertSlot: number;
}

export function ModeConfigDialog({
  open,
  onOpenChange,
  steps,
  modules,
  roles,
  groups,
  styles,
  models,
  exportPresets,
  onExportPresetsChange,
  currentMode,
  dirty,
  busy,
  onStepsChange,
  onSave,
  onSaveAs,
  onDelete,
  onReset,
  onNotice,
  feedback,
  onFeedbackClear,
  intent = "edit",
  onCreate,
}: ModeConfigDialogProps): ReactNode {
  const isCreate = intent === "create";
  const [name, setName] = useState<string>("");
  const [draftSteps, setDraftSteps] = useState<TaskModeStep[]>([]);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  /** 删除要二次确认：第一次点只亮出确认条，不直接删。 */
  const [deleteArmed, setDeleteArmed] = useState<boolean>(false);
  const [selectedModule, setSelectedModule] = useState<string>("");
  const [dragFeedback, setDragFeedback] = useState<string | null>(null);
  const [dragState, setDragState] = useState<ActiveStepDrag | null>(null);

  const activeSteps = isCreate ? draftSteps : steps;

  const railRef = useRef<HTMLDivElement | null>(null);
  const stepRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const handleRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingDragRef = useRef<PendingStepDrag | null>(null);
  const activeCleanupRef = useRef<(() => void) | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const isCreateRef = useRef<boolean>(isCreate);
  const stepsRef = useRef<TaskModeStep[]>(activeSteps);
  const modulesRef = useRef<TaskModeModule[]>(modules);
  const onStepsChangeRef = useRef(onStepsChange);

  isCreateRef.current = isCreate;
  stepsRef.current = activeSteps;
  modulesRef.current = modules;
  onStepsChangeRef.current = onStepsChange;

  const applySteps = useCallback((next: TaskModeStep[], nextDirty: boolean): void => {
    if (isCreateRef.current) {
      setDraftSteps(next);
      return;
    }
    onStepsChangeRef.current(next, nextDirty);
  }, []);

  const emitNotice = (text: string): void => {
    if (isCreate) {
      onFeedbackClear?.();
      setLocalNotice(text);
      return;
    }
    onNotice(text);
  };

  const stopAutoScroll = useCallback((): void => {
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  }, []);

  const clearBodyDragAttr = useCallback((): void => {
    if (typeof document !== "undefined") {
      delete document.body.dataset.wbStepDrag;
    }
  }, []);

  const resetTargetMode = isCreate ? null : currentMode;
  useEffect(() => {
    if (!open) {
      activeCleanupRef.current?.();
      pendingDragRef.current = null;
      stopAutoScroll();
      clearBodyDragAttr();
      setDragState(null);
      setDragFeedback(null);
      setLocalNotice(null);
      return;
    }
    if (isCreate) {
      setName("");
      setDraftSteps([]);
    } else {
      setName(resetTargetMode ? String(resetTargetMode.name ?? "") : "");
    }
    setDeleteArmed(false);
    setDragFeedback(null);
    setLocalNotice(null);
    setSelectedModule("");
  }, [open, isCreate, resetTargetMode, stopAutoScroll, clearBodyDragAttr]);

  useEffect(() => {
    return () => {
      activeCleanupRef.current?.();
      pendingDragRef.current = null;
      stopAutoScroll();
      clearBodyDragAttr();
    };
  }, [stopAutoScroll, clearBodyDragAttr]);

  const moduleIndex = useMemo(() => indexModules(modules), [modules]);
  const paramCatalog = useMemo<ParamCatalog>(() => ({ styles, models }), [styles, models]);
  const moduleLabel = useCallback((id: string): string => moduleIndex[id]?.label || id, [moduleIndex]);

  const presentModules = useMemo(
    () => activeSteps.map((step) => String(step.module ?? "")),
    [activeSteps],
  );

  /** 选中步骤必须真的在流程里；被删掉就退回第一步。 */
  const selectedIndex = useMemo(() => {
    const at = activeSteps.findIndex((step) => String(step?.module ?? "") === selectedModule);
    return at >= 0 ? at : 0;
  }, [activeSteps, selectedModule]);
  const selectedStep = activeSteps[selectedIndex] ?? null;
  const selectedModuleId = String(selectedStep?.module ?? "");

  const selectedConfig = useMemo(
    () =>
      selectedModuleId === "clip.export" && selectedStep
        ? resolveEffectiveClipExportConfig(selectedStep.params ?? {}, exportPresets)
        : null,
    [selectedModuleId, selectedStep, exportPresets],
  );
  const showFocusGuard = useMemo(
    () => (selectedConfig ? needsFocusHintWithConfig(activeSteps, selectedConfig) : false),
    [activeSteps, selectedConfig],
  );

  const computeInsertSlot = useCallback((clientY: number): number => {
    const list = stepsRef.current;
    for (let i = 0; i < list.length; i += 1) {
      const id = String(list[i]?.module ?? "");
      const el = stepRefs.current.get(id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        return i;
      }
    }
    return list.length;
  }, []);

  const canStepMove = (index: number, dir: -1 | 1): boolean => {
    if (!canMoveStep(activeSteps, index, dir, modules)) return false;
    const next = moveStep(activeSteps, index, dir, modules);
    return validateStepOrder(next, modules).ok;
  };

  const handleMove = (index: number, dir: -1 | 1): boolean => {
    if (!canStepMove(index, dir)) return false;
    setDragFeedback(null);
    applySteps(moveStep(activeSteps, index, dir, modules), true);
    return true;
  };

  const handleStepHandleKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
    moduleId: string,
  ): void => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const dir: -1 | 1 = event.key === "ArrowUp" ? -1 : 1;
    if (!handleMove(index, dir)) return;
    window.requestAnimationFrame(() => {
      handleRefs.current.get(moduleId)?.focus();
    });
  };

  const handleStepPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    index: number,
    moduleId: string,
  ): void => {
    if (event.button !== 0 || activeSteps.length <= 1) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target) {
      const isHandle = Boolean(target.closest(".wb-capture-mode-step__handle"));
      if (!isHandle && target.closest(DRAG_IGNORE_SELECTOR)) return;
    }
    activeCleanupRef.current?.();
    const cardEl = stepRefs.current.get(moduleId);
    const rect = cardEl?.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const pending: PendingStepDrag = {
      pointerId: event.pointerId,
      fromIndex: index,
      moduleId,
      label: moduleLabel(moduleId),
      startX,
      startY,
      cardLeft: rect ? rect.left : startX - 16,
      offsetY: rect ? startY - rect.top : 16,
      width: rect ? rect.width : 360,
      active: false,
      lastClientX: startX,
      lastClientY: startY,
      insertSlot: index,
    };
    pendingDragRef.current = pending;

    const updateDragPosition = (clientX: number, clientY: number): void => {
      const current = pendingDragRef.current;
      if (!current || !current.active) return;
      current.lastClientX = clientX;
      current.lastClientY = clientY;
      const slot = computeInsertSlot(clientY);
      current.insertSlot = slot;
      const evalResult = reorderStepToSlot(stepsRef.current, current.fromIndex, slot, modulesRef.current);
      if (typeof document !== "undefined") {
        document.body.dataset.wbStepDrag = evalResult.ok ? "valid" : "invalid";
      }
      setDragState({
        fromIndex: current.fromIndex,
        moduleId: current.moduleId,
        label: current.label,
        insertSlot: slot,
        valid: evalResult.ok,
        x: current.cardLeft,
        y: clientY - current.offsetY,
        width: current.width,
      });
    };

    const tickAutoScroll = (): void => {
      const current = pendingDragRef.current;
      if (!current || !current.active) {
        autoScrollRafRef.current = null;
        return;
      }
      const container = railRef.current;
      if (container) {
        const rect2 = container.getBoundingClientRect();
        let delta = 0;
        if (current.lastClientY < rect2.top + AUTO_SCROLL_EDGE_PX) {
          const ratio = Math.max(0, Math.min(1, (rect2.top + AUTO_SCROLL_EDGE_PX - current.lastClientY) / AUTO_SCROLL_EDGE_PX));
          delta = -Math.ceil(ratio * AUTO_SCROLL_MAX_STEP_PX);
        } else if (current.lastClientY > rect2.bottom - AUTO_SCROLL_EDGE_PX) {
          const ratio = Math.max(0, Math.min(1, (current.lastClientY - (rect2.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX));
          delta = Math.ceil(ratio * AUTO_SCROLL_MAX_STEP_PX);
        }
        if (delta !== 0) {
          const before = container.scrollTop;
          container.scrollTop += delta;
          if (container.scrollTop !== before) {
            updateDragPosition(current.lastClientX, current.lastClientY);
          }
        }
      }
      autoScrollRafRef.current = window.requestAnimationFrame(tickAutoScroll);
    };

    const cleanup = (): void => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("keydown", onKeyDown, true);
      if (activeCleanupRef.current === cleanup) {
        activeCleanupRef.current = null;
      }
      stopAutoScroll();
      clearBodyDragAttr();
      pendingDragRef.current = null;
      setDragState(null);
    };

    const onPointerMove = (moveEvent: PointerEvent): void => {
      const current = pendingDragRef.current;
      if (!current || moveEvent.pointerId !== current.pointerId) return;
      if (!current.active) {
        const dist = Math.hypot(moveEvent.clientX - current.startX, moveEvent.clientY - current.startY);
        if (dist < DRAG_THRESHOLD_PX) return;
        current.active = true;
        autoScrollRafRef.current = window.requestAnimationFrame(tickAutoScroll);
      }
      moveEvent.preventDefault();
      updateDragPosition(moveEvent.clientX, moveEvent.clientY);
    };

    const onPointerUp = (upEvent: PointerEvent): void => {
      const current = pendingDragRef.current;
      if (!current || upEvent.pointerId !== current.pointerId) return;
      const wasActive = current.active;
      const fromIndex = current.fromIndex;
      const finalSlot = wasActive ? computeInsertSlot(upEvent.clientY) : current.insertSlot;
      cleanup();
      if (!wasActive) return;
      const result = reorderStepToSlot(stepsRef.current, fromIndex, finalSlot, modulesRef.current);
      if (result.ok) {
        if (result.changed) {
          setDragFeedback(null);
          applySteps(result.steps, true);
        }
        return;
      }
      if (result.reason === "mergeMustBeFirst") {
        setDragFeedback(t("capture.modeDialog.dragBlockedMerge"));
      } else if (result.reason === "missingDependency") {
        setDragFeedback(
          t("capture.modeDialog.dragBlockedDep", {
            module: moduleLabel(result.module ?? ""),
            requires: moduleLabel(result.requires ?? ""),
          }),
        );
      }
    };

    const onPointerCancel = (cancelEvent: PointerEvent): void => {
      const current = pendingDragRef.current;
      if (!current || cancelEvent.pointerId !== current.pointerId) return;
      cleanup();
    };

    const onKeyDown = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key !== "Escape") return;
      const current = pendingDragRef.current;
      if (!current || !current.active) return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      cleanup();
    };

    activeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("keydown", onKeyDown, true);
  };

  const handleAdd = (moduleId: string): void => {
    if (!moduleId || activeSteps.some((step) => String(step.module ?? "") === moduleId)) return;
    const result = addStep(activeSteps, moduleId, modules);
    setDragFeedback(null);
    applySteps(result.steps, true);
    setSelectedModule(moduleId);
    if (result.auto_added.length) {
      emitNotice(
        t("capture.mode.autoAdded", {
          modules: result.auto_added.map(moduleLabel).join(t("common.enumSep")),
        }),
      );
    }
  };

  const handleEnsureFocus = (): void => {
    const result = ensureFocusBeforeExport(activeSteps, modules);
    setDragFeedback(null);
    applySteps(result.steps, true);
    if (result.auto_added.length) {
      emitNotice(
        t("capture.mode.autoAdded", {
          modules: result.auto_added.map(moduleLabel).join(t("common.enumSep")),
        }),
      );
    }
  };

  const handleRemove = (index: number): void => {
    const result = removeStep(activeSteps, index, modules);
    setDragFeedback(null);
    applySteps(result.steps, true);
    if (result.removed.length > 1) {
      emitNotice(
        t("capture.mode.cascadeRemoved", {
          modules: result.removed.slice(1).map(moduleLabel).join(t("common.enumSep")),
        }),
      );
    }
  };

  const handleParamsChange = (index: number, params: Record<string, JsonPrimitive>): void => {
    const next = activeSteps.map((step, at) => (at === index ? { ...step, params } : step));
    setDragFeedback(null);
    applySteps(next, true);
  };

  /** 一行实时规格摘要：只露关键几项，其余进右栏细调。 */
  const summarizeStep = (step: TaskModeStep, meta: TaskModeModule | undefined): string => {
    const moduleId = String(step.module ?? "");
    const params = step.params ?? {};
    if (moduleId === "clip.export") {
      const config = resolveEffectiveClipExportConfig(params, exportPresets);
      const effectiveMode = isClipExportPreciseLocked(config) ? "precise" : config.mode;
      const preset = findClipExportPreset(exportPresets, String(params.export_preset_id ?? ""));
      if (preset) return preset.name;
      const parts: string[] = [];
      for (const key of ["aspect", "mode", "subtitle_mode"] as const) {
        const spec = meta?.params?.[key];
        if (!spec) continue;
        const options = resolveParamOptions(moduleId, key, spec, roles, paramCatalog);
        const shown = key === "mode" ? effectiveMode : config[key];
        const hit = options.find((option) => option.value === String(shown ?? ""));
        const text = hit ? optionLabel(hit) : String(shown ?? "");
        if (text) parts.push(text);
      }
      return parts.join(" · ");
    }
    const split = partitionModuleParams(meta?.params);
    const rows = [...split.primary, ...split.advanced].slice(0, 3);
    const parts: string[] = [];
    for (const [key, spec] of rows) {
      if (spec.kind === "export_preset") continue;
      const value = stepParamValue(step, key, spec);
      if (!value) continue;
      const options = resolveParamOptions(moduleId, key, spec, roles, paramCatalog);
      const hit = options.find((option) => option.value === value);
      parts.push((spec.label || key) + " " + (hit ? optionLabel(hit) : value));
    }
    return parts.join(" · ");
  };

  const builtin = !isCreate && currentMode?.builtin === true;
  const canSaveAs = activeSteps.length > 0 && !busy;
  const visibleFeedback = feedback ?? (isCreate && localNotice ? { tone: "ok" as const, text: localNotice } : null);

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content
          className="wb-dialog__content wb-dialog__content--mode-config"
          data-testid="capture-mode-dialog"
        >
          <div className="wb-dialog__header">
            <div className="wb-capture-mode-header-row">
              <DialogPrimitive.Title className="wb-dialog__title">
                {isCreate ? t("capture.modeDialog.createTitle") : t("capture.modeDialog.title")}
              </DialogPrimitive.Title>
              {!isCreate && dirty ? (
                <div className="wb-capture-mode-editor__status" data-testid="capture-mode-dirty">
                  {t("capture.mode.dirty")}
                </div>
              ) : null}
            </div>
            {/* 教学副文案只留给屏幕阅读器：页面上不再占纵高。 */}
            <DialogPrimitive.Description className="wb-visually-hidden">
              {t("capture.modeDialog.description")}
            </DialogPrimitive.Description>
          </div>

          <div className="wb-capture-mode-layout">
            <div className="wb-capture-mode-rail">
              <div className="wb-capture-mode-rail__head">
                <strong className="wb-capture-mode-rail__title" data-testid="capture-mode-steps">
                  {t("capture.modeDialog.stepsCount", { count: activeSteps.length })}
                </strong>
                <AddStepPopover
                  modules={modules}
                  groups={groups}
                  presentModules={presentModules}
                  onAdd={handleAdd}
                />
              </div>
              <div ref={railRef} className="wb-capture-mode-rail__list">
                {activeSteps.length === 0 ? (
                  <div className="wb-page__empty-inline">
                    {isCreate ? t("capture.modeDialog.createStepsEmpty") : t("capture.modeDialog.stepsEmpty")}
                  </div>
                ) : null}
                {activeSteps.map((step, index) => {
                  const moduleId = String(step.module ?? "");
                  const meta = moduleIndex[moduleId];
                  const isSelected = moduleId === selectedModuleId;
                  const isDragging = dragState?.moduleId === moduleId;
                  const summary = summarizeStep(step, meta);
                  return (
                    <div key={moduleId} className="wb-capture-mode-step-slot">
                      {dragState && dragState.insertSlot === index ? (
                        <div
                          className="wb-capture-mode-drop-line"
                          data-testid="capture-mode-drop-line"
                          data-slot={index}
                          data-valid={dragState.valid ? "true" : "false"}
                        />
                      ) : null}
                      <div
                        ref={(el) => {
                          if (el) stepRefs.current.set(moduleId, el);
                          else stepRefs.current.delete(moduleId);
                        }}
                        className="wb-capture-mode-step"
                        data-step-module={moduleId}
                        data-manual={meta?.manual === true ? "true" : undefined}
                        data-dragging={isDragging ? "true" : undefined}
                        data-selected={isSelected ? "true" : "false"}
                        data-testid={"capture-mode-step-" + moduleId}
                        onClick={() => setSelectedModule(moduleId)}
                      >
                        <div
                          className="wb-capture-mode-step__main"
                          onPointerDown={(event) => handleStepPointerDown(event, index, moduleId)}
                        >
                          <button
                            type="button"
                            ref={(el) => {
                              if (el) handleRefs.current.set(moduleId, el);
                              else handleRefs.current.delete(moduleId);
                            }}
                            className="wb-capture-mode-step__handle"
                            data-testid={"capture-step-handle-" + moduleId}
                            data-locked={!canStepMove(index, -1) && !canStepMove(index, 1) ? "true" : undefined}
                            aria-label={t("capture.modeDialog.dragHandle", { label: moduleLabel(moduleId) })}
                            title={t("capture.modeDialog.dragHandleHint")}
                            onKeyDown={(event) => handleStepHandleKeyDown(event, index, moduleId)}
                          >
                            <Icon icon={GripVertical} size={14} />
                          </button>
                          <div className="wb-capture-mode-step__text">
                            <span className="wb-capture-mode-step__title">
                              {index + 1 + ". " + moduleLabel(moduleId)}
                            </span>
                            {meta?.manual === true ? (
                              <span className="wb-capture-mode-step__manual">
                                {t("capture.modeDialog.manualTag")}
                              </span>
                            ) : null}
                            {/* 空摘要不渲染节点：无摘要的步骤卡标题才能真正垂直居中。 */}
                            {summary ? (
                              <span className="wb-capture-mode-step__summary">{summary}</span>
                            ) : null}
                          </div>
                          <div
                            className="wb-capture-mode-step__actions"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <button
                              type="button"
                              className="wb-button wb-button--ghost wb-capture-mode-step__icon-btn"
                              data-testid={"capture-step-up-" + moduleId}
                              aria-label={t("capture.modeDialog.up")}
                              title={t("capture.modeDialog.up")}
                              disabled={!canStepMove(index, -1)}
                              onClick={() => handleMove(index, -1)}
                            >
                              <Icon icon={ArrowUp} size={14} />
                            </button>
                            <button
                              type="button"
                              className="wb-button wb-button--ghost wb-capture-mode-step__icon-btn"
                              data-testid={"capture-step-down-" + moduleId}
                              aria-label={t("capture.modeDialog.down")}
                              title={t("capture.modeDialog.down")}
                              disabled={!canStepMove(index, 1)}
                              onClick={() => handleMove(index, 1)}
                            >
                              <Icon icon={ArrowDown} size={14} />
                            </button>
                            <button
                              type="button"
                              className="wb-button wb-button--ghost wb-capture-mode-step__icon-btn wb-button--ghost-danger"
                              data-testid={"capture-step-remove-" + moduleId}
                              aria-label={t("capture.modeDialog.remove")}
                              title={t("capture.modeDialog.remove")}
                              onClick={() => handleRemove(index)}
                            >
                              <Icon icon={Trash2} size={14} />
                            </button>
                          </div>
                        </div>
                      </div>
                      {index === activeSteps.length - 1 && dragState && dragState.insertSlot === activeSteps.length ? (
                        <div
                          className="wb-capture-mode-drop-line wb-capture-mode-drop-line--end"
                          data-testid="capture-mode-drop-line"
                          data-slot={activeSteps.length}
                          data-valid={dragState.valid ? "true" : "false"}
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="wb-capture-mode-inspector">
              {selectedStep ? (
                <>
                  <div className="wb-capture-mode-inspector__head">
                    <span className="wb-capture-mode-inspector__title">
                      {selectedIndex + 1 + ". " + moduleLabel(selectedModuleId)}
                    </span>
                  </div>
                  <div className="wb-capture-mode-inspector__body">
                    <StepInspector
                      step={selectedStep}
                      moduleMeta={moduleIndex[selectedModuleId]}
                      roles={roles}
                      catalog={paramCatalog}
                      presets={exportPresets}
                      showFocusGuard={showFocusGuard}
                      onEnsureFocus={handleEnsureFocus}
                      onParamsChange={(params) => handleParamsChange(selectedIndex, params)}
                      onPresetsChange={onExportPresetsChange}
                      onError={(message) => emitNotice(message)}
                    />
                  </div>
                </>
              ) : (
                <div className="wb-capture-mode-inspector__empty" data-testid="capture-inspector-empty">
                  {t("capture.modeDialog.inspectorEmpty")}
                </div>
              )}
            </div>
          </div>

          {!isCreate && builtin ? (
            <div className="wb-page__notice" data-testid="capture-mode-builtin-note">
              {t("capture.modeDialog.builtinReadonly")}
            </div>
          ) : null}
          {visibleFeedback ? (
            <div
              className="wb-page__notice"
              data-testid="capture-mode-feedback"
              data-tone={visibleFeedback.tone}
              role={visibleFeedback.tone === "danger" ? "alert" : "status"}
              onClick={() => {
                setLocalNotice(null);
                onFeedbackClear?.();
              }}
            >
              {visibleFeedback.text}
            </div>
          ) : null}
          {dragFeedback ? (
            <div
              className="wb-page__notice wb-capture-mode-editor__drag-alert"
              data-testid="capture-mode-drag-feedback"
              data-tone="danger"
              role="alert"
              onClick={() => setDragFeedback(null)}
            >
              {dragFeedback}
            </div>
          ) : null}

          <div className="wb-dialog__footer wb-capture-mode-editor__foot">
            <label className="wb-field wb-field--inline wb-capture-mode-editor__name">
              <span className="wb-field__label">{t("capture.modeDialog.nameLabel")}</span>
              <input
                className="wb-input"
                data-testid="capture-mode-name"
                value={name}
                placeholder={t("capture.modeDialog.namePlaceholder")}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            {isCreate ? (
              <>
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid="capture-mode-create-cancel"
                  disabled={busy}
                  onClick={() => onOpenChange(false)}
                >
                  <span>{t("capture.modeDialog.createCancel")}</span>
                </button>
                <button
                  type="button"
                  className="wb-button wb-button--primary"
                  data-testid="capture-mode-create-submit"
                  disabled={busy || activeSteps.length === 0}
                  onClick={() => {
                    setLocalNotice(null);
                    onCreate?.(name, activeSteps);
                  }}
                >
                  <Icon icon={Plus} size={15} />
                  <span>{t("capture.modeDialog.createSubmit")}</span>
                </button>
              </>
            ) : (
              <>

                {!builtin ? (
                  deleteArmed ? (
                    <div className="wb-capture-mode-editor__confirm" data-testid="capture-mode-delete-confirm">
                      <span className="wb-field__hint">
                        {t("capture.mode.deleteConfirm", { name: String(currentMode?.name ?? "") })}
                      </span>
                      <button
                        type="button"
                        className="wb-button wb-button--danger"
                        data-testid="capture-mode-delete-yes"
                        disabled={busy}
                        onClick={() => {
                          setDeleteArmed(false);
                          onDelete();
                        }}
                      >
                        <span>{t("capture.modeDialog.deleteConfirmYes")}</span>
                      </button>
                      <button
                        type="button"
                        className="wb-button wb-button--ghost"
                        data-testid="capture-mode-delete-no"
                        onClick={() => setDeleteArmed(false)}
                      >
                        <span>{t("capture.modeDialog.deleteConfirmNo")}</span>
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="wb-button wb-button--ghost wb-button--ghost-danger"
                      data-testid="capture-mode-delete"
                      disabled={busy || !currentMode}
                      onClick={() => setDeleteArmed(true)}
                    >
                      <Icon icon={Trash2} size={15} />
                      <span>{t("capture.modeDialog.delete")}</span>
                    </button>
                  )
                ) : null}
                {!builtin ? <span className="wb-capture-mode-editor__divider" aria-hidden="true" /> : null}
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid="capture-mode-reset"
                  disabled={busy || !currentMode || !dirty}
                  onClick={onReset}
                >
                  <Icon icon={RotateCcw} size={15} />
                  <span>{builtin ? t("capture.modeDialog.reset") : t("capture.modeDialog.revert")}</span>
                </button>
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  data-testid="capture-mode-saveas-inline"
                  disabled={!canSaveAs}
                  onClick={() => onSaveAs(name)}
                >
                  <span>{t("capture.modeDialog.saveAsNew")}</span>
                </button>
                {!builtin ? (
                  <button
                    type="button"
                    className="wb-button wb-button--primary"
                    data-testid="capture-mode-save"
                    disabled={busy || activeSteps.length === 0}
                    onClick={() => onSave(currentMode ? String(currentMode.id ?? "") : "", name)}
                  >
                    <span>{t("capture.modeDialog.save")}</span>
                  </button>
                ) : null}
              </>
            )}
          </div>

          <DialogPrimitive.Close asChild>
            <button
              type="button"
              className="wb-icon-button wb-dialog__close"
              aria-label={t("dialog.close.label")}
              title={t("dialog.close.label")}
            >
              <Icon icon={X} size={16} />
            </button>
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
      {dragState && typeof document !== "undefined"
        ? createPortal(
            <div
              className="wb-capture-mode-drag-ghost"
              data-valid={dragState.valid ? "true" : "false"}
              aria-hidden="true"
              style={{
                left: dragState.x + "px",
                top: dragState.y + "px",
                width: dragState.width + "px",
              }}
            >
              <Icon icon={GripVertical} size={14} />
              <span className="wb-capture-mode-step__title">
                {dragState.fromIndex + 1 + ". " + dragState.label}
              </span>
            </div>,
            document.body,
          )
        : null}
    </DialogPrimitive.Root>
  );
}