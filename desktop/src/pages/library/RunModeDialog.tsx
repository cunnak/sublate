/**
 * RunModeDialog.tsx —— 素材库「运行处理模式」弹窗（Batch 3B）。
 * ---------------------------------------------------------------------------
 * 允许用户对素材库中选中的 1..N 个项目直接复用全部内置与自定义处理模式：
 *  - 打开时拉取 `task_mode.list`，默认选中 `active_id`（回落首项）；
 *  - 内嵌 `ModeConfigDialog` 支持实时微调步骤（未保存也能以临时 steps 运行）或保存/另存/删除；
 *  - 支持可选输出目录与强制重跑开关（默认自动跳过已有产物）。
 */
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ChevronRight, FolderOpen, Play, Plus, SlidersHorizontal, X } from "lucide-react";

import type {
  ClipExportPreset,
  TaskModeListResult,
  TaskModeMode,
  TaskModeModule,
  TaskModeModuleGroup,
  TaskModeRole,
  TaskModeRunProjectsResult,
  TaskModeStep,
} from "../../../shared/ipc-contract";
import { Icon } from "../../components/ui/Icon";
import { Select } from "../../components/ui/Select";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { resolvePickedPaths } from "../../system/pick-result";
import { callRawRpc, callRpc } from "../../system/rpc";
import { ErrorLine } from "../business-shared";
import { indexModules } from "../capture-logic";
import { ModeConfigDialog } from "../capture/ModeConfigDialog";
import { localizeModuleLabel, localizeTaskModeName } from "../../i18n/catalog-labels";

function cloneSteps(steps: readonly TaskModeStep[]): TaskModeStep[] {
  return (steps ?? []).map((step) => ({
    module: String(step?.module ?? ""),
    params: { ...(step?.params ?? {}) },
  }));
}

export interface RunModeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectIds: string[];
  onStarted: (result: TaskModeRunProjectsResult) => void;
}

export function RunModeDialog({
  open,
  onOpenChange,
  projectIds,
  onStarted,
}: RunModeDialogProps): ReactNode {
  const [modes, setModes] = useState<TaskModeMode[]>([]);
  const [modules, setModules] = useState<TaskModeModule[]>([]);
  const [roles, setRoles] = useState<TaskModeRole[]>([]);
  const [groups, setGroups] = useState<TaskModeModuleGroup[] | undefined>(undefined);
  const [styles, setStyles] = useState<Array<{ id: string; name: string }> | undefined>(undefined);
  const [models, setModels] = useState<Array<{ id: string; label: string }> | undefined>(undefined);
  const [engines, setEngines] = useState<Array<{ id: string; label: string }> | undefined>(undefined);

  const [exportPresets, setExportPresets] = useState<ClipExportPreset[]>([]);
  const [modeId, setModeId] = useState<string>("");
  const [steps, setSteps] = useState<TaskModeStep[]>([]);
  const [dirty, setDirty] = useState<boolean>(false);
  const [outDir, setOutDir] = useState<string>("");
  const [forceRerun, setForceRerun] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  const [configOpen, setConfigOpen] = useState<boolean>(false);
  const [configIntent, setConfigIntent] = useState<"edit" | "create">("edit");
  const [configBusy, setConfigBusy] = useState<boolean>(false);
  const [configFeedback, setConfigFeedback] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);

  const applyListResult = useCallback((res: TaskModeListResult, preferredId?: string): void => {
    const nextModes = Array.isArray(res.modes) ? res.modes : [];
    setModes(nextModes);
    setModules(Array.isArray(res.modules) ? res.modules : []);
    setRoles(Array.isArray(res.roles) ? res.roles : []);
    setGroups(res.groups);
    setStyles(res.styles);
    setModels(res.models);
    setEngines(res.engines);
    // save/delete 的返回里没有 export_presets，只有 list 才有；缺键时保留上一份，避免清空。
    if (Array.isArray(res.export_presets)) setExportPresets(res.export_presets);

    const wantedId = preferredId || res.active_id || "";
    const matched = nextModes.find((item) => item.id === wantedId) ?? nextModes[0] ?? null;
    setModeId(matched?.id ?? "");
    setSteps(cloneSteps(matched?.steps ?? []));
    setDirty(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setDirty(false);
    setForceRerun(false);
    setError("");
    setConfigOpen(false);
    setConfigIntent("edit");
    setConfigFeedback(null);
    setLoading(true);
    void callRpc("task_mode.list")
      .then((res) => {
        if (!alive) return;
        applyListResult(res);
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        setError(resolveUnknownError(caught));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, applyListResult]);

  const currentMode = useMemo(
    () => modes.find((item) => item.id === modeId) ?? null,
    [modes, modeId],
  );
  const moduleIndex = useMemo(() => indexModules(modules), [modules]);
  const modeOptions = useMemo(
    () => modes.map((item) => ({ value: item.id, label: localizeTaskModeName(item, item.name || item.id) })),
    [modes],
  );

  const handleSelectMode = (nextId: string): void => {
    setModeId(nextId);
    const nextMode = modes.find((item) => item.id === nextId) ?? null;
    setSteps(cloneSteps(nextMode?.steps ?? []));
    setDirty(false);
    setError("");
  };

  const handlePickOutDir = (): void => {
    void (async () => {
      try {
        const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "dir" }));
        if (picked.length > 0) setOutDir(picked[0]);
      } catch (caught: unknown) {
        setError(resolveUnknownError(caught));
      }
    })();
  };

  const runConfigTask = (task: () => Promise<string>): void => {
    setConfigBusy(true);
    setConfigFeedback(null);
    void task()
      .then((text) => {
        if (text) setConfigFeedback({ tone: "ok", text });
      })
      .catch((caught: unknown) => {
        setConfigFeedback({ tone: "danger", text: resolveUnknownError(caught) });
      })
      .finally(() => setConfigBusy(false));
  };

  const handleConfigSave = (id: string, name: string): void => {
    runConfigTask(async () => {
      const targetId = id || currentMode?.id || "";
      const res = await callRpc("task_mode.save", {
        id: targetId,
        name,
        steps: cloneSteps(steps),
      });
      applyListResult(res, res.mode?.id || targetId);
      return t("capture.mode.saved", { name: String(res.mode?.name ?? name ?? "") });
    });
  };

  const handleConfigSaveAs = (name: string): void => {
    if (steps.length === 0) return;
    runConfigTask(async () => {
      const res = await callRpc("task_mode.save", {
        id: "",
        name,
        steps: cloneSteps(steps),
      });
      applyListResult(res, res.mode?.id);
      return t("capture.mode.saved", { name: String(res.mode?.name ?? name ?? "") });
    });
  };

  const handleConfigCreate = (name: string, draftSteps: TaskModeStep[]): void => {
    if (draftSteps.length === 0) return;
    setConfigBusy(true);
    setConfigFeedback(null);
    void callRpc("task_mode.save", {
      id: "",
      name,
      steps: cloneSteps(draftSteps),
    })
      .then((res) => {
        applyListResult(res, res.mode?.id);
        setConfigOpen(false);
        setError("");
      })
      .catch((caught: unknown) => {
        setConfigFeedback({ tone: "danger", text: resolveUnknownError(caught) });
      })
      .finally(() => setConfigBusy(false));
  };

  const handleConfigDelete = (): void => {
    if (!currentMode || currentMode.builtin) return;
    const deleting = currentMode;
    runConfigTask(async () => {
      const res = await callRpc("task_mode.delete", { id: String(deleting.id ?? "") });
      applyListResult(res);
      setConfigOpen(false);
      return t("capture.mode.deleted", { name: String(deleting.name ?? deleting.id ?? "") });
    });
  };

  const handleConfigReset = (): void => {
    if (!currentMode) return;
    setSteps(cloneSteps(currentMode.steps ?? []));
    setDirty(false);
    setConfigFeedback({
      tone: "ok",
      text: t("capture.mode.resetDone", { name: String(currentMode.name ?? "") }),
    });
  };

  const handleSubmit = (): void => {
    if (loading || submitting || projectIds.length === 0 || steps.length === 0) return;
    setSubmitting(true);
    setError("");
    const params: {
      project_ids: string[];
      mode_id?: string;
      steps?: TaskModeStep[] | null;
      out_dir?: string;
      force_rerun?: boolean;
    } = {
      project_ids: projectIds,
      force_rerun: forceRerun,
    };
    if (modeId) params.mode_id = modeId;
    if (dirty) params.steps = cloneSteps(steps);
    if (outDir) params.out_dir = outDir;
    void callRpc("task_mode.run_projects", params)
      .then((result) => {
        onOpenChange(false);
        onStarted(result);
      })
      .catch((caught: unknown) => {
        setError(resolveUnknownError(caught));
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  const submitDisabled = loading || submitting || projectIds.length === 0 || steps.length === 0;

  return (
    <>
      <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="wb-dialog__overlay" />
          <DialogPrimitive.Content
            className="wb-dialog__content wb-dialog__content--wide"
            data-testid="library-run-mode-dialog"
          >
            <div className="wb-dialog__header">
              <DialogPrimitive.Title className="wb-dialog__title">
                {t("library.runMode.title")}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="wb-dialog__description">
                {t("library.runMode.targets", { count: projectIds.length })}
              </DialogPrimitive.Description>
            </div>

            <div className="wb-dialog__body wb-run-mode-dialog__body">
              <div className="wb-run-mode-dialog__field">
                <span className="wb-run-mode-dialog__label">{t("library.runMode.modeLabel")}</span>
                <div className="wb-run-mode-dialog__row">
                  <Select
                    value={modeId}
                    onValueChange={handleSelectMode}
                    options={modeOptions}
                    ariaLabel={t("library.runMode.modeLabel")}
                    triggerTestId="library-run-mode-select"
                    disabled={loading || submitting || modeOptions.length === 0}
                  />
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    data-testid="library-run-mode-config"
                    disabled={loading || submitting}
                    onClick={() => {
                      setConfigFeedback(null);
                      setConfigIntent("edit");
                      setConfigOpen(true);
                    }}
                  >
                    <Icon icon={SlidersHorizontal} size={14} />
                    <span>{t("library.runMode.config")}</span>
                  </button>
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    data-testid="library-run-mode-create"
                    disabled={loading || submitting}
                    onClick={() => {
                      setConfigFeedback(null);
                      setConfigIntent("create");
                      setConfigOpen(true);
                    }}
                  >
                    <Icon icon={Plus} size={14} />
                    <span>{t("library.runMode.create")}</span>
                  </button>
                </div>
              </div>

              <div className="wb-run-mode-dialog__field">
                <span className="wb-run-mode-dialog__label">{t("library.runMode.stepsLabel")}</span>
                <div className="wb-run-mode-dialog__steps" data-testid="library-run-mode-steps">
                  {loading ? (
                    <span className="wb-run-mode-dialog__hint">{t("page.loading")}</span>
                  ) : steps.length === 0 ? (
                    <span className="wb-run-mode-dialog__hint">{t("library.runMode.emptySteps")}</span>
                  ) : (
                    steps.map((step, index) => {
                      const id = String(step.module ?? "");
                      const label = localizeModuleLabel(id, moduleIndex[id]?.label || id);
                      const isManual = moduleIndex[id]?.manual === true;
                      return (
                        <Fragment key={id + ":" + index}>
                          {index > 0 ? (
                            <span className="wb-run-mode-dialog__sep" aria-hidden="true">
                              <Icon icon={ChevronRight} size={12} />
                            </span>
                          ) : null}
                          <span
                            className={"wb-run-mode-dialog__step" + (isManual ? " wb-run-mode-dialog__step--manual" : "")}
                            data-manual={isManual ? "true" : undefined}
                            title={isManual ? t("capture.modeDialog.manualNode") : undefined}
                          >
                            {label}
                          </span>
                        </Fragment>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="wb-run-mode-dialog__field">
                <span className="wb-run-mode-dialog__label">{t("library.runMode.outDirLabel")}</span>
                <div className="wb-run-mode-dialog__outdir">
                  <input
                    className="wb-input"
                    readOnly
                    value={outDir}
                    placeholder={t("library.runMode.outDirPlaceholder")}
                    aria-label={t("library.runMode.outDirLabel")}
                    data-testid="library-run-mode-outdir"
                  />
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    data-testid="library-run-mode-pick-dir"
                    disabled={submitting}
                    onClick={handlePickOutDir}
                  >
                    <Icon icon={FolderOpen} size={14} />
                    <span>{t("library.runMode.pickDir")}</span>
                  </button>
                  {outDir ? (
                    <button
                      type="button"
                      className="wb-button wb-button--ghost"
                      data-testid="library-run-mode-clear-dir"
                      disabled={submitting}
                      onClick={() => setOutDir("")}
                    >
                      {t("library.runMode.clearDir")}
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="wb-run-mode-dialog__field">
                <label className="wb-check">
                  <input
                    type="checkbox"
                    checked={forceRerun}
                    onChange={(event) => setForceRerun(event.target.checked)}
                    disabled={submitting}
                    data-testid="library-run-mode-force"
                  />
                  <span>{t("library.runMode.forceRerun")}</span>
                </label>
                <span className="wb-run-mode-dialog__hint">{t("library.runMode.forceRerunHint")}</span>
              </div>

              {error ? <ErrorLine message={error} /> : null}
            </div>

            <div className="wb-dialog__footer">
              <button
                type="button"
                className="wb-button wb-button--ghost"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                {t("library.runMode.cancel")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--primary"
                data-testid="library-run-mode-submit"
                disabled={submitDisabled}
                onClick={handleSubmit}
              >
                <Icon icon={Play} size={14} />
                <span>{submitting ? t("library.runMode.submitting") : t("library.runMode.submit")}</span>
              </button>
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
      </DialogPrimitive.Root>

      <ModeConfigDialog
        open={configOpen}
        onOpenChange={setConfigOpen}
        intent={configIntent}
        steps={steps}
        modules={modules}
        roles={roles}
        groups={groups}
        styles={styles}
        models={models}
        engines={engines}
        exportPresets={exportPresets}
        onExportPresetsChange={setExportPresets}
        currentMode={currentMode}
        dirty={dirty}
        busy={configBusy}
        onStepsChange={(nextSteps, nextDirty) => {
          setSteps(nextSteps);
          setDirty(nextDirty);
        }}
        onSave={handleConfigSave}
        onSaveAs={handleConfigSaveAs}
        onCreate={handleConfigCreate}
        onDelete={handleConfigDelete}
        onReset={handleConfigReset}
        onNotice={(text) => setConfigFeedback({ tone: "ok", text })}
        feedback={configFeedback}
        onFeedbackClear={() => setConfigFeedback(null)}
      />
    </>
  );
}
