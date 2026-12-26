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
  type ReactNode,
} from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { AlertCircle, ArrowDown, ArrowUp, GripVertical, Plus, RotateCcw, Trash2, X } from "lucide-react";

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
import { useFlipReorder } from "../../components/ui/use-flip-reorder";
import { t } from "../../i18n";
import {
  addStep,
  canMoveStep,
  ensureFocusBeforeExport,
  findClipExportPreset,
  indexModules,
  isClipExportPreciseLocked,
  isPickedScope,
  isStepAfterReview,
  moveStep,
  needsFocusHintWithConfig,
  partitionModuleParams,
  removeStep,
  resolveEffectiveClipExportConfig,
  resolveParamOptions,
  stepParamValue,
  isModeNameDirty,
  shouldConfirmModeClose,
  syncPickedScopes,
  validateStepOrder,
  type ParamCatalog,
} from "../capture-logic";
import { AddStepPopover } from "./AddStepPopover";
import { optionLabel , localizeParamText} from "./param-field";
import { StepInspector } from "./StepInspector";
import { localizeModuleLabel } from "../../i18n/catalog-labels";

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

const DRAG_IGNORE_SELECTOR =
  '.wb-capture-mode-step__actions, .wb-capture-mode-step__handle, button, input, select, label, a, [role="combobox"]';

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
  const dirtyAtDragStartRef = useRef(false);
  const [draftSteps, setDraftSteps] = useState<TaskModeStep[]>([]);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  /** 删除要二次确认：第一次点只亮出确认条，不直接删。 */
  const [deleteArmed, setDeleteArmed] = useState<boolean>(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState<boolean>(false);
  const [selectedModule, setSelectedModule] = useState<string>("");
  const [dragFeedback, setDragFeedback] = useState<string | null>(null);

  const activeSteps = isCreate ? draftSteps : steps;

  const railRef = useRef<HTMLDivElement | null>(null);
  const handleRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  /** 当前弹窗会话中，用户在 clip.review 之后手动覆写过 scope 的模块集合。 */
  const manualScopeModulesRef = useRef<Set<string>>(new Set());
  const isCreateRef = useRef<boolean>(isCreate);
  const modulesRef = useRef<TaskModeModule[]>(modules);
  const onStepsChangeRef = useRef(onStepsChange);

  isCreateRef.current = isCreate;
  modulesRef.current = modules;
  onStepsChangeRef.current = onStepsChange;

  const applySteps = useCallback((next: TaskModeStep[], nextDirty: boolean): void => {
    if (isCreateRef.current) {
      setDraftSteps(next);
      return;
    }
    onStepsChangeRef.current(next, nextDirty);
  }, []);

  const emitNotice = useCallback((text: string): void => {
    onFeedbackClear?.();
    setLocalNotice(text);
  }, [onFeedbackClear]);

  const clearBodyDragAttr = useCallback((): void => {
    if (typeof document !== "undefined") {
      delete document.body.dataset.wbStepDrag;
    }
  }, []);

  const moduleIndex = useMemo(() => indexModules(modules), [modules]);
  const paramCatalog = useMemo<ParamCatalog>(() => ({ styles, models }), [styles, models]);
  const moduleLabel = useCallback((id: string): string => localizeModuleLabel(id, moduleIndex[id]?.label || id), [moduleIndex]);
  const moduleLabelRef = useRef(moduleLabel);
  moduleLabelRef.current = moduleLabel;
  const emitNoticeRef = useRef(emitNotice);
  emitNoticeRef.current = emitNotice;

  const applySyncedSteps = useCallback(
    (next: TaskModeStep[], nextDirty: boolean, extraNotices?: string[]): void => {
      const synced = syncPickedScopes(next, modulesRef.current, {
        manualScopeModules: manualScopeModulesRef.current,
      });
      for (const modId of synced.revertedModules) {
        manualScopeModulesRef.current.delete(modId);
      }
      applySteps(synced.steps, nextDirty);
      const notices = [...(extraNotices ?? [])];
      if (synced.revertedModules.length > 0) {
        notices.push(
          t("capture.mode.scopeReverted", {
            modules: synced.revertedModules.map((id) => moduleLabelRef.current(id)).join(t("common.enumSep")),
          }),
        );
      }
      if (synced.linkedModules.length > 0) {
        notices.push(
          t("capture.mode.scopeLinked", {
            modules: synced.linkedModules.map((id) => moduleLabelRef.current(id)).join(t("common.enumSep")),
          }),
        );
      }
      if (notices.length > 0) {
        emitNoticeRef.current(notices.join(" · "));
      }
    },
    [applySteps],
  );

  const {
    registerItem,
    onItemPointerDown,
    prepareFlip,
    drag,
    shakingId,
    cancelDrag,
  } = useFlipReorder<TaskModeStep>({
    items: activeSteps,
    getId: (step) => String(step.module ?? ""),
    scrollContainerRef: railRef,
    handleSelector: ".wb-capture-mode-step__handle",
    ignoreSelector: DRAG_IGNORE_SELECTOR,
    disabled: activeSteps.length <= 1,
    validateMove: (candidate) => {
      const check = validateStepOrder(candidate, modulesRef.current);
      if (check.ok) return { ok: true };
      const reason =
        check.reason === "mergeMustBeFirst"
          ? t("capture.modeDialog.dragBlockedMerge")
          : check.reason === "missingDependency"
            ? t("capture.modeDialog.dragBlockedDep", {
                module: moduleLabelRef.current(check.module ?? ""),
                requires: moduleLabelRef.current(check.requires ?? ""),
              })
            : undefined;
      return { ok: false, reason };
    },
    onReorder: (nextItems) => {
      setDragFeedback(null);
      applySyncedSteps(nextItems, true);
    },
    onRevert: (preItems) => {
      applySteps(preItems, dirtyAtDragStartRef.current);
    },
    onInvalidFeedback: (reason) => {
      setDragFeedback(reason);
    },
    onDragStart: () => {
      dirtyAtDragStartRef.current = dirty;
      setDragFeedback(null);
    },
  });

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (drag) {
      document.body.dataset.wbStepDrag = drag.invalid ? "invalid" : "valid";
    } else {
      delete document.body.dataset.wbStepDrag;
    }
  }, [drag]);

  const resetTargetMode = isCreate ? null : currentMode;
  useEffect(() => {
    if (!open) {
      cancelDrag();
      clearBodyDragAttr();
      manualScopeModulesRef.current.clear();
      setDragFeedback(null);
      setLocalNotice(null);
      return;
    }
    manualScopeModulesRef.current.clear();
    if (isCreate) {
      setName("");
      setDraftSteps([]);
    } else {
      setName(resetTargetMode ? String(resetTargetMode.name ?? "") : "");
    }
    setDeleteArmed(false);
    setCloseConfirmOpen(false);
    setDragFeedback(null);
    setLocalNotice(null);
    setSelectedModule("");
  }, [open, isCreate, resetTargetMode, cancelDrag, clearBodyDragAttr]);

  useEffect(() => {
    return () => {
      cancelDrag();
      clearBodyDragAttr();
    };
  }, [cancelDrag, clearBodyDragAttr]);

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

  const canStepMove = (index: number, dir: -1 | 1): boolean => {
    if (!canMoveStep(activeSteps, index, dir, modules)) return false;
    const next = moveStep(activeSteps, index, dir, modules);
    return validateStepOrder(next, modules).ok;
  };

  const handleMove = (index: number, dir: -1 | 1): boolean => {
    if (!canStepMove(index, dir)) return false;
    setDragFeedback(null);
    prepareFlip();
    applySyncedSteps(moveStep(activeSteps, index, dir, modules), true);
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

  const handleAdd = (moduleId: string): void => {
    if (!moduleId || activeSteps.some((step) => String(step.module ?? "") === moduleId)) return;
    const result = addStep(activeSteps, moduleId, modules);
    setDragFeedback(null);
    prepareFlip();
    const extraNotices = result.auto_added.length
      ? [
          t("capture.mode.autoAdded", {
            modules: result.auto_added.map(moduleLabel).join(t("common.enumSep")),
          }),
        ]
      : undefined;
    applySyncedSteps(result.steps, true, extraNotices);
    setSelectedModule(moduleId);
  };

  const handleEnsureFocus = (): void => {
    const result = ensureFocusBeforeExport(activeSteps, modules);
    setDragFeedback(null);
    prepareFlip();
    const extraNotices = result.auto_added.length
      ? [
          t("capture.mode.autoAdded", {
            modules: result.auto_added.map(moduleLabel).join(t("common.enumSep")),
          }),
        ]
      : undefined;
    applySyncedSteps(result.steps, true, extraNotices);
  };

  const handleRemove = (index: number): void => {
    const result = removeStep(activeSteps, index, modules);
    for (const removedId of result.removed) {
      manualScopeModulesRef.current.delete(removedId);
    }
    setDragFeedback(null);
    prepareFlip();
    const extraNotices =
      result.removed.length > 1
        ? [
            t("capture.mode.cascadeRemoved", {
              modules: result.removed.slice(1).map(moduleLabel).join(t("common.enumSep")),
            }),
          ]
        : undefined;
    applySyncedSteps(result.steps, true, extraNotices);
  };

  const handleParamsChange = (index: number, params: Record<string, JsonPrimitive>): void => {
    const target = activeSteps[index];
    if (target) {
      const modId = String(target.module ?? "");
      const prevScope = target.params?.scope;
      const nextScope = params.scope;
      if (isStepAfterReview(activeSteps, index) && prevScope !== nextScope) {
        if (isPickedScope(nextScope)) {
          manualScopeModulesRef.current.delete(modId);
        } else if (nextScope !== undefined) {
          manualScopeModulesRef.current.add(modId);
        }
      }
    }
    const next = activeSteps.map((step, at) => (at === index ? { ...step, params } : step));
    setDragFeedback(null);
    applySteps(next, true);
  };

  /** 一行实时规格摘要：只露关键几项，其余进右栏细调。 */
  const summarizeStep = (step: TaskModeStep, meta: TaskModeModule | undefined, afterReview: boolean): string => {
    const moduleId = String(step.module ?? "");
    const params = step.params ?? {};
    if (moduleId === "clip.export") {
      const config = resolveEffectiveClipExportConfig(params, exportPresets);
      const effectiveMode = isClipExportPreciseLocked(config) ? "precise" : config.mode;
      const preset = findClipExportPreset(exportPresets, String(params.export_preset_id ?? ""));
      const parts: string[] = [];
      const scopeSpec = meta?.params?.scope;
      if (scopeSpec) {
        const scopeVal = stepParamValue(step, "scope", scopeSpec);
        if (isPickedScope(scopeVal)) {
          const scopeOpts = resolveParamOptions(moduleId, "scope", scopeSpec, roles, paramCatalog, { afterReview });
          const hit = scopeOpts.find((option) => option.value === scopeVal);
          if (hit) parts.push(localizeParamText(scopeSpec.label || "scope") + " " + optionLabel(hit));
        }
      }
      if (preset) {
        parts.push(preset.name);
        return parts.join(" · ");
      }
      for (const key of ["aspect", "mode", "subtitle_mode"] as const) {
        const spec = meta?.params?.[key];
        if (!spec) continue;
        const options = resolveParamOptions(moduleId, key, spec, roles, paramCatalog, { afterReview });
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
      const options = resolveParamOptions(moduleId, key, spec, roles, paramCatalog, { afterReview });
      const hit = options.find((option) => option.value === value);
      parts.push(localizeParamText(spec.label || key) + " " + (hit ? optionLabel(hit) : localizeParamText(value)));
    }
    return parts.join(" · ");
  };

  const builtin = !isCreate && currentMode?.builtin === true;
  const canSaveAs = activeSteps.length > 0 && !busy;
  const visibleFeedback = feedback ?? (localNotice ? { tone: "ok" as const, text: localNotice } : null);

  const initialName = currentMode ? String(currentMode.name ?? "") : "";
  const nameDirty = isModeNameDirty(isCreate, name, initialName);
  const effectiveDirty = !isCreate && (dirty || nameDirty);

  const requestClose = useCallback((): void => {
    if (closeConfirmOpen) return;
    if (shouldConfirmModeClose(isCreate, dirty, draftSteps.length, nameDirty)) {
      setCloseConfirmOpen(true);
      return;
    }
    onOpenChange(false);
  }, [closeConfirmOpen, isCreate, dirty, draftSteps.length, nameDirty, onOpenChange]);

  const handleCloseDiscard = (): void => {
    setCloseConfirmOpen(false);
    manualScopeModulesRef.current.clear();
    if (isCreate) {
      setDraftSteps([]);
      setName("");
    } else {
      onReset();
      setName(initialName);
    }
    onOpenChange(false);
  };

  const handleCloseKeep = (): void => {
    // 仅编辑态提供：草稿已同步在 CapturePage.steps 中（保留 modeDirty=true），直接关窗即保留为本次临时流程。
    setCloseConfirmOpen(false);
    onOpenChange(false);
  };

  const handleCloseCancel = (): void => {
    setCloseConfirmOpen(false);
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(nextOpen) => { if (nextOpen) onOpenChange(true); else requestClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content
          className="wb-dialog__content wb-dialog__content--mode-config"
          data-testid="capture-mode-dialog"
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            if (closeConfirmOpen) {
              setCloseConfirmOpen(false);
              return;
            }
            requestClose();
          } }
          onPointerDownOutside={(event) => {
            if (closeConfirmOpen) event.preventDefault();
          }}
        >
          <div className="wb-dialog__header">
            <div className="wb-capture-mode-header-row">
              <DialogPrimitive.Title className="wb-dialog__title">
                {isCreate ? t("capture.modeDialog.createTitle") : t("capture.modeDialog.title")}
              </DialogPrimitive.Title>
              {effectiveDirty ? (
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
              <div
                ref={railRef}
                className="wb-capture-mode-rail__list"
                data-drag-left={drag ? Math.round(drag.cardLeft) : undefined}
              >
                {activeSteps.length === 0 ? (
                  <div className="wb-page__empty-inline">
                    {isCreate ? t("capture.modeDialog.createStepsEmpty") : t("capture.modeDialog.stepsEmpty")}
                  </div>
                ) : null}
                {activeSteps.map((step, index) => {
                  const moduleId = String(step.module ?? "");
                  const meta = moduleIndex[moduleId];
                  const isSelected = moduleId === selectedModuleId;
                  const isDragging = drag?.id === moduleId;
                  const isShaking = shakingId === moduleId;
                  const stepAfterReview = isStepAfterReview(activeSteps, index);
                  const stepScope = meta?.params?.scope ? stepParamValue(step, "scope", meta.params.scope) : "";
                  const summary = summarizeStep(step, meta, stepAfterReview);
                  return (
                    <div key={moduleId} className="wb-capture-mode-step-slot">
                      {drag && drag.invalid && drag.invalidSlot === index ? (
                        <div
                          className="wb-capture-mode-drop-line"
                          data-testid="capture-mode-drop-line"
                          data-slot={index}
                          data-valid="false"
                        />
                      ) : null}
                      <div
                        ref={(el) => registerItem(moduleId, el)}
                        className={[
                          "wb-capture-mode-step",
                          isShaking ? "wb-reject-shake" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        data-step-module={moduleId}
                        data-manual={meta?.manual === true ? "true" : undefined}
                        data-flip-placeholder={isDragging ? "true" : undefined}
                        data-dragging={isDragging ? "true" : undefined}
                        data-selected={isSelected ? "true" : "false"}
                        data-testid={"capture-mode-step-" + moduleId}
                        onClick={() => setSelectedModule(moduleId)}
                      >
                        <div
                          className="wb-capture-mode-step__main"
                          onPointerDown={(event) => onItemPointerDown(event, index, moduleId)}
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
                            {isPickedScope(stepScope) ? (
                              <span
                                className="wb-capture-mode-step__scope-tag"
                                data-testid={"capture-step-scope-tag-" + moduleId}
                              >
                                {t(
                                  stepScope === "picked_with_highlights"
                                    ? "capture.modeDialog.scopePickedWithHighlightsTag"
                                    : "capture.modeDialog.scopePickedTag",
                                )}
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
                      {index === activeSteps.length - 1 && drag && drag.invalid && drag.invalidSlot === activeSteps.length ? (
                        <div
                          className="wb-capture-mode-drop-line wb-capture-mode-drop-line--end"
                          data-testid="capture-mode-drop-line"
                          data-slot={activeSteps.length}
                          data-valid="false"
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
              {dragFeedback ? (
                <div
                  className="wb-page__notice wb-capture-mode-editor__drag-alert"
                  data-testid="capture-mode-drag-feedback"
                  data-tone="danger"
                  role="alert"
                  onClick={() => setDragFeedback(null)}
                >
                  <Icon icon={AlertCircle} size={14} />
                  <span>{dragFeedback}</span>
                </div>
              ) : null}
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
                    <div key={selectedModuleId} className="wb-inspector-enter">
                      <StepInspector
                        step={selectedStep}
                        moduleMeta={moduleIndex[selectedModuleId]}
                        roles={roles}
                        catalog={paramCatalog}
                        presets={exportPresets}
                        allSteps={activeSteps}
                        moduleIndex={moduleIndex}
                        afterReview={isStepAfterReview(activeSteps, selectedIndex)}
                        showFocusGuard={showFocusGuard}
                        onEnsureFocus={handleEnsureFocus}
                        onParamsChange={(params) => handleParamsChange(selectedIndex, params)}
                        onPresetsChange={onExportPresetsChange}
                        onError={(message) => emitNotice(message)}
                      />
                    </div>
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
                  onClick={requestClose}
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
                  onClick={() => {
                    manualScopeModulesRef.current.clear();
                    onReset();
                    setName(initialName);
                  }}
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

          <button
            type="button"
            className="wb-icon-button wb-dialog__close"
            aria-label={t("dialog.close.label")}
            title={t("dialog.close.label")}
            data-testid="capture-mode-close"
            onClick={requestClose}
          >
            <Icon icon={X} size={16} />
          </button>
          {closeConfirmOpen ? (
            <div
              className="wb-capture-mode-close-confirm"
              data-testid="capture-mode-close-confirm"
              role="alertdialog"
              aria-modal="true"
              aria-label={t("capture.mode.closeConfirmTitle")}
              onClick={(event) => { if (event.target === event.currentTarget) setCloseConfirmOpen(false); }}
            >
              <div className="wb-capture-mode-close-confirm__card">
                <div className="wb-capture-mode-close-confirm__title">{t("capture.mode.closeConfirmTitle")}</div>
                <p className="wb-capture-mode-close-confirm__desc" data-testid="capture-mode-close-confirm-desc">
                  {isCreate ? t("capture.mode.closeConfirmDescCreate") : t("capture.mode.closeConfirmDesc")}
                </p>
                <div className="wb-capture-mode-close-confirm__actions">
                  <button type="button" className="wb-button wb-button--ghost" data-testid="capture-mode-close-cancel" onClick={handleCloseCancel}>
                    {t("capture.mode.closeCancel")}
                  </button>
                  {!isCreate ? (
                    <button type="button" className="wb-button wb-button--secondary" data-testid="capture-mode-close-keep" onClick={handleCloseKeep}>
                      {t("capture.mode.closeKeep")}
                    </button>
                  ) : null}
                  <button type="button" className="wb-button wb-button--danger" data-testid="capture-mode-close-discard" onClick={handleCloseDiscard}>
                    {t("capture.mode.closeDiscard")}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}