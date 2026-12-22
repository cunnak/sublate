/**
 * ModeConfigDialog.tsx —— 处理模式配置器（Sublate Parity 批次 1 · #2）。
 * ---------------------------------------------------------------------------
 * 真源是 `video_workbench/web/js/pages/newtask.js` 的 `paintModeEditor`：
 * 步骤列表自上而下执行、参数按 `module.params` 动态渲染、上移/下移只挡一步相邻
 * 交换（依赖关系由 `capture-logic.canMoveStep` 判）、加模块顺手补前置、删模块级联
 * 删下游。**模块目录与角色名单全部来自 `task_mode.list` 的载荷**，这里不抄第二份
 * MODULE_SPECS —— 后端加一个模块，界面自动长出来。
 *
 * 状态归属：步骤列表归 `CapturePage`（`download.start` / `import.local` /
 * `task_mode.confirm_merge` 都要用同一份），本组件只负责改与渲染。
 *
 * 本文件不写界面文案：标签、提示、按钮字全部走 `t()`。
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
import { ArrowDown, ArrowUp, GripVertical, Plus, RotateCcw, Save, SlidersHorizontal, Trash2, X } from "lucide-react";

import type {
  TaskModeMode,
  TaskModeModule,
  TaskModeModuleGroup,
  TaskModeRole,
  TaskModeStep,
} from "../../../shared/ipc-contract";
import { Select } from "../../components/ui/Select";
import { Icon } from "../../components/ui/Icon";
import { t, type I18nKey } from "../../i18n";
import {
  addStep,
  canMoveStep,
  countOverriddenAdvancedParams,
  ensureFocusBeforeExport,
  groupModules,
  indexModules,
  moveStep,
  needsFocusHint,
  partitionModuleParams,
  removeStep,
  reorderStepToSlot,
  resolveParamOptions,
  stepParamValue,
  validateStepOrder,
  type ParamOption,
} from "../capture-logic";

/**
 * Radix Select 的 `<Select.Item value="">` 会直接抛错，而「跟随设置」在后端的
 * 语义就是空串。空值在界面层换成一个哨兵，存回 params 时再换回空串——
 * 语义只在 `fromSelectValue` / `toSelectValue` 这一处换算，别处不许再出现。
 */
const EMPTY_OPTION_VALUE = "__wb_empty__";

function toSelectValue(value: string): string {
  return value === "" ? EMPTY_OPTION_VALUE : value;
}

function fromSelectValue(value: string): string {
  return value === EMPTY_OPTION_VALUE ? "" : value;
}

/** 步骤卡片的说明文案（旧版 `STEP_HINTS`，只抄这四档，其余模块没有说明）。 */
const STEP_HINT_KEYS: Readonly<Record<string, I18nKey>> = {
  "merge.run": "capture.stepHint.merge.run",
  "subtitle.split": "capture.stepHint.subtitle.split",
  "subtitle.optimize": "capture.stepHint.subtitle.optimize",
  "clip.analyze": "capture.stepHint.clip.analyze",
};

const GROUP_LABEL_KEYS: Readonly<Record<string, I18nKey>> = {
  intake: "capture.modeDialog.group.intake",
  subtitle: "capture.modeDialog.group.subtitle",
  summary: "capture.modeDialog.group.summary",
  clip: "capture.modeDialog.group.clip",
  other: "capture.modeDialog.group.other",
};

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
  /**
   * 保存 / 另存为 / 删除的结果反馈，**由弹窗自己显示**。
   *
   * 以前这三类操作的错误只写进主页面顶部的 `<ErrorLine>`，而弹窗是模态的、
   * 盖住了整页——用户点了保存、后端拒了，屏幕上一点动静都没有，只能关掉弹窗
   * 才发现背后有一行红字。所以结果必须在弹窗内部可见。
   */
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
  '.wb-capture-mode-step__actions, .wb-capture-mode-step__control, .wb-capture-mode-step__advanced, .wb-capture-mode-step__guard, button, input, select, label, a, [role="combobox"]';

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
  /** 删除要二次确认（旧版走 ui.confirm）：第一次点只亮出确认条，不直接删。 */
  const [deleteArmed, setDeleteArmed] = useState<boolean>(false);
  const [expandedAdvanced, setExpandedAdvanced] = useState<Record<string, boolean>>({});
  const [dragFeedback, setDragFeedback] = useState<string | null>(null);
  const [dragState, setDragState] = useState<ActiveStepDrag | null>(null);

  const activeSteps = isCreate ? draftSteps : steps;

  const editorRef = useRef<HTMLDivElement | null>(null);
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

  // 每次打开（或切到别的模式）都把名称栏复位；新建态只重置草稿，不因背景 currentMode 变更清空输入。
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
    setExpandedAdvanced({});
    setDragFeedback(null);
    setLocalNotice(null);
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
  const paramCatalog = useMemo(() => ({ styles, models }), [styles, models]);
  const availableModules = useMemo(
    () => (modules ?? []).filter((item) => !activeSteps.some((step) => String(step.module ?? "") === item.module)),
    [modules, activeSteps],
  );
  const groupedPool = useMemo(() => groupModules(availableModules, groups), [availableModules, groups]);
  const showFocusHint = useMemo(() => needsFocusHint(activeSteps), [activeSteps]);

  const moduleLabel = useCallback((id: string): string => moduleIndex[id]?.label || id, [moduleIndex]);
  const groupLabel = (key: string, label: string): string => {
    if (label && label !== key) return label;
    const i18nKey = GROUP_LABEL_KEYS[key];
    return i18nKey ? t(i18nKey) : key;
  };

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

  const setParam = (index: number, key: string, value: string | boolean): void => {
    const next = activeSteps.map((step, at) =>
      at === index ? { ...step, params: { ...(step.params ?? {}), [key]: value } } : step,
    );
    setDragFeedback(null);
    applySteps(next, true);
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
      const container = editorRef.current;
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

  const optionLabel = (option: ParamOption): string =>
    option.labelKey ? t(option.labelKey as I18nKey) : option.label;

  const builtin = !isCreate && currentMode?.builtin === true;
  const canSaveAs = activeSteps.length > 0 && !busy;
  const visibleFeedback = feedback ?? (isCreate && localNotice ? { tone: "ok" as const, text: localNotice } : null);

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content
          className="wb-dialog__content wb-dialog__content--wide wb-dialog__content--mode-config"
          data-testid="capture-mode-dialog"
        >
          <div className="wb-dialog__header">
            <DialogPrimitive.Title className="wb-dialog__title">
              {isCreate ? t("capture.modeDialog.createTitle") : t("capture.modeDialog.title")}
            </DialogPrimitive.Title>
            <DialogPrimitive.Description className="wb-dialog__description">
              {t("capture.modeDialog.description")}
            </DialogPrimitive.Description>
          </div>

          <div ref={editorRef} className="wb-dialog__body wb-capture-mode-editor">
            <div className="wb-capture-mode-editor__steps" data-testid="capture-mode-steps">
              <strong>{t("capture.modeDialog.stepsTitle")}</strong>
              <span className="wb-field__hint">{t("capture.modeDialog.stepsHint")}</span>
              {activeSteps.length === 0 ? (
                <div className="wb-page__empty-inline">
                  {isCreate ? t("capture.modeDialog.createStepsEmpty") : t("capture.modeDialog.stepsEmpty")}
                </div>
              ) : null}
              {activeSteps.map((step, index) => {
                const moduleId = String(step.module ?? "");
                const meta = moduleIndex[moduleId];
                const { primary, advanced } = partitionModuleParams(meta?.params);
                const overriddenCount = countOverriddenAdvancedParams(step, meta);
                const advOpen = expandedAdvanced[moduleId] === true;
                const hintKey = STEP_HINT_KEYS[moduleId];
                const isDragging = dragState?.moduleId === moduleId;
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
                      data-testid={"capture-mode-step-" + moduleId}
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
                          aria-label={t("capture.modeDialog.dragHandle", { label: moduleLabel(moduleId) })}
                          title={t("capture.modeDialog.dragHandleHint")}
                          onKeyDown={(event) => handleStepHandleKeyDown(event, index, moduleId)}
                        >
                          <Icon icon={GripVertical} size={14} />
                        </button>
                        <div className="wb-capture-mode-step__text">
                          <span
                            className="wb-capture-mode-step__title"
                            title={meta?.manual === true ? t("capture.modeDialog.manualNode") : undefined}
                          >
                            {index + 1 + ". " + moduleLabel(moduleId)}
                          </span>
                          {hintKey ? (
                            <span className="wb-capture-mode-step__hint">{t(hintKey)}</span>
                          ) : null}
                        </div>
                        <div className="wb-capture-mode-step__actions">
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
                            className="wb-button wb-button--ghost"
                            data-testid={"capture-step-remove-" + moduleId}
                            onClick={() => handleRemove(index)}
                          >
                            <Icon icon={Trash2} size={14} />
                            <span>{t("capture.modeDialog.remove")}</span>
                          </button>
                        </div>
                      </div>

                    {primary.length > 0 || advanced.length > 0 ? (
                      <div className="wb-capture-mode-step__control">
                        {primary.map(([key, spec]) => {
                          if (spec.kind === "bool") {
                            const checked = stepParamValue(step, key, spec) === "true";
                            return (
                              <label key={key} className="wb-check wb-capture-mode-step__check">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  data-testid={"capture-step-param-" + moduleId + "-" + key}
                                  onChange={(event) => setParam(index, key, event.target.checked)}
                                />
                                <span>{spec.label || key}</span>
                              </label>
                            );
                          }
                          const options = resolveParamOptions(moduleId, key, spec, roles, paramCatalog);
                          // 认不出的参数不渲染下拉：画一个空下拉等于骗用户说「有得选」。
                          if (!options.length) return null;
                          return (
                            <div key={key} className="wb-capture-mode-step__param">
                              <span className="wb-capture-mode-step__param-label">{spec.label || key}</span>
                              <Select
                                value={toSelectValue(stepParamValue(step, key, spec))}
                                onValueChange={(value) => setParam(index, key, fromSelectValue(value))}
                                options={options.map((option) => ({
                                  value: toSelectValue(option.value),
                                  label: optionLabel(option),
                                }))}
                                ariaLabel={spec?.label || key}
                                triggerTestId={"capture-step-param-" + moduleId + "-" + key}
                              />
                            </div>
                          );
                        })}
                        {advanced.length > 0 ? (
                          <button
                            type="button"
                            className="wb-button wb-button--ghost"
                            data-testid={"capture-step-advanced-toggle-" + moduleId}
                            aria-expanded={advOpen}
                            onClick={() =>
                              setExpandedAdvanced((prev) => ({ ...prev, [moduleId]: !prev[moduleId] }))
                            }
                          >
                            <Icon icon={SlidersHorizontal} size={13} />
                            <span>
                              {overriddenCount > 0
                                ? t("capture.modeDialog.advancedCount", { count: overriddenCount })
                                : t("capture.modeDialog.advanced")}
                            </span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {advanced.length > 0 && advOpen ? (
                      <div
                        className="wb-capture-mode-step__advanced"
                        data-testid={"capture-step-advanced-" + moduleId}
                      >
                        {advanced.map(([key, spec]) => {
                          if (spec.kind === "bool") {
                            const checked = stepParamValue(step, key, spec) === "true";
                            return (
                              <div key={key} className="wb-capture-mode-step__adv-field wb-capture-mode-step__adv-field--check">
                                <label className="wb-check">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    data-testid={"capture-step-param-" + moduleId + "-" + key}
                                    onChange={(event) => setParam(index, key, event.target.checked)}
                                  />
                                  <span>{spec.label || key}</span>
                                </label>
                              </div>
                            );
                          }
                          const options = resolveParamOptions(moduleId, key, spec, roles, paramCatalog);
                          if (!options.length) return null;
                          return (
                            <div key={key} className="wb-capture-mode-step__adv-field">
                              <span className="wb-capture-mode-step__adv-label">{spec.label || key}</span>
                              <Select
                                value={toSelectValue(stepParamValue(step, key, spec))}
                                onValueChange={(value) => setParam(index, key, fromSelectValue(value))}
                                options={options.map((option) => ({
                                  value: toSelectValue(option.value),
                                  label: optionLabel(option),
                                }))}
                                ariaLabel={spec?.label || key}
                                triggerTestId={"capture-step-param-" + moduleId + "-" + key}
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : null}

                    {moduleId === "clip.export" && showFocusHint ? (
                      <div className="wb-capture-mode-step__guard" data-testid="capture-focus-hint">
                        <span className="wb-capture-mode-step__guard-text">
                          {t("capture.modeDialog.focusHint")}
                        </span>
                        <button
                          type="button"
                          className="wb-button wb-button--secondary"
                          data-testid="capture-focus-hint-add"
                          onClick={handleEnsureFocus}
                        >
                          <Icon icon={Plus} size={13} />
                          <span>{t("capture.modeDialog.focusHintAdd")}</span>
                        </button>
                      </div>
                    ) : null}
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

            <div className="wb-capture-mode-editor__pool" data-testid="capture-mode-pool">
              <strong>{t("capture.modeDialog.poolTitle")}</strong>
              {groupedPool.map((group) => (
                <div key={group.key} className="wb-capture-mode-pool-group" data-group={group.key}>
                  <span className="wb-capture-mode-pool-group__title">
                    {groupLabel(group.key, group.label)}
                  </span>
                  <div className="wb-capture-mode-editor__pool-items">
                    {group.modules.map((item) => (
                      <button
                        key={item.module}
                        type="button"
                        className="wb-button wb-button--ghost wb-capture-mode-pool__btn"
                        data-add-module={item.module}
                        data-testid={"capture-mode-add-" + item.module}
                        onClick={() => handleAdd(item.module)}
                      >
                        <Icon icon={Plus} size={13} />
                        <span>{t("capture.modeDialog.add", { label: moduleLabel(item.module) })}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <label className="wb-field">
              <span className="wb-field__text">
                <span className="wb-field__label">{t("capture.modeDialog.nameLabel")}</span>
                <span className="wb-field__hint">
                  {isCreate ? t("capture.modeDialog.createNameHint") : t("capture.modeDialog.nameHint")}
                </span>
              </span>
              <span className="wb-field__control">
                <input
                  className="wb-input"
                  data-testid="capture-mode-name"
                  value={name}
                  placeholder={t("capture.modeDialog.namePlaceholder")}
                  onChange={(event) => setName(event.target.value)}
                />
              </span>
            </label>

            {!isCreate && builtin ? (
              <div className="wb-page__notice" data-testid="capture-mode-builtin-note">
                {t("capture.modeDialog.builtinReadonly")}
              </div>
            ) : null}
            {/* 保存/另存为/删除的结果就地显示：弹窗盖住整页，写到背后用户看不见。 */}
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
          </div>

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
                {dirty ? (
                  <div className="wb-capture-mode-editor__status" data-testid="capture-mode-dirty">
                    {t("capture.mode.dirty")}
                  </div>
                ) : null}
                {!builtin ? (
                  <button
                    type="button"
                    className="wb-button wb-button--primary"
                    data-testid="capture-mode-save"
                    disabled={busy || activeSteps.length === 0}
                    onClick={() => onSave(currentMode ? String(currentMode.id ?? "") : "", name)}
                  >
                    <Icon icon={Save} size={15} />
                    <span>{t("capture.modeDialog.save")}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  data-testid="capture-mode-saveas-inline"
                  disabled={!canSaveAs}
                  onClick={() => onSaveAs(name)}
                >
                  <span>{t("capture.modeDialog.saveAsNew")}</span>
                </button>
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid="capture-mode-reset"
                  disabled={busy || !currentMode}
                  onClick={onReset}
                >
                  <Icon icon={RotateCcw} size={15} />
                  <span>{t("capture.modeDialog.reset")}</span>
                </button>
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
                      className="wb-button wb-button--danger"
                      data-testid="capture-mode-delete"
                      disabled={busy || !currentMode}
                      onClick={() => setDeleteArmed(true)}
                    >
                      <Icon icon={Trash2} size={15} />
                      <span>{t("capture.modeDialog.delete")}</span>
                    </button>
                  )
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
