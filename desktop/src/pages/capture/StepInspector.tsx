/**
 * pages/capture/StepInspector.tsx —— 右栏：选中步骤的参数检查器（方案 A）。
 * ---------------------------------------------------------------------------
 * 参数清单来自后端 `modules_view()`；这里只决定「哪些放主区、哪些收进默认折叠的
 * 底层微调」，不抄第二份模块表。无参模块与人工确认节点只给一张说明卡。
 */
import { useState, type ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";

import type {
  ClipExportPreset,
  JsonPrimitive,
  TaskModeModule,
  TaskModeRole,
  TaskModeStep,
} from "../../../shared/ipc-contract";
import { Icon } from "../../components/ui/Icon";
import { t, type I18nKey } from "../../i18n";
import {
  CLIP_REVIEW_MODULE,
  isPickedScope,
  partitionModuleParams,
  resolveParamOptions,
  stepParamValue,
  type ParamCatalog,
} from "../capture-logic";
import { ClipExportStepForm } from "./ClipExportStepForm";
import { InspectorSection, optionLabel, ParamField } from "./param-field";

interface InspectorLayout {
  main: readonly string[];
  advanced: readonly string[];
  advancedTitle?: I18nKey;
}

/** 明确分过主次的几步；其余模块按后端 tier 分。 */
const LAYOUTS: Readonly<Record<string, InspectorLayout>> = {
  "clip.focus": {
    main: ["enhance"],
    advanced: ["subject"],
    advancedTitle: "capture.inspector.group.advanced",
  },
  "clip.analyze": {
    main: ["stage", "chapter_granularity", "kinds"],
    advanced: ["mode", "count", "refine"],
    advancedTitle: "capture.inspector.group.advanced",
  },
  "clip.compact": {
    main: ["compact_level", "scope"],
    advanced: ["min_keep_sec", "min_cut_gap_sec"],
    advancedTitle: "capture.inspector.group.compactGuard",
  },
  "clip.highlights": { main: ["count", "scope", "refine"], advanced: [] },
  "clip.refine": { main: ["scope"], advanced: [] },
  "clip.copy": { main: ["scope", "regenerate"], advanced: [] },
  "clip.cover": { main: ["count", "scope"], advanced: [] },
  "clip.chapters.text": { main: ["scope"], advanced: [] },
  "clip.deliver": { main: ["channel", "place_in_app", "scope"], advanced: [] },
};

export interface StepInspectorProps {
  step: TaskModeStep;
  moduleMeta: TaskModeModule | undefined;
  roles: readonly TaskModeRole[];
  catalog?: ParamCatalog;
  presets: readonly ClipExportPreset[];
  allSteps?: readonly TaskModeStep[];
  moduleIndex?: Record<string, TaskModeModule>;
  afterReview?: boolean;
  /** 9:16 + 主体跟随时前置缺 clip.focus（只对 clip.export 有意义）。 */
  showFocusGuard: boolean;
  onEnsureFocus: () => void;
  onParamsChange: (params: Record<string, JsonPrimitive>) => void;
  onPresetsChange: (presets: ClipExportPreset[]) => void;
  onError: (message: string) => void;
}

export function StepInspector({
  step,
  moduleMeta,
  roles,
  catalog,
  presets,
  allSteps = [],
  moduleIndex = {},
  afterReview = false,
  showFocusGuard,
  onEnsureFocus,
  onParamsChange,
  onPresetsChange,
  onError,
}: StepInspectorProps): ReactNode {
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(false);
  const moduleId = String(step.module ?? "");
  const params = step.params ?? {};
  const specOf = (key: string) => moduleMeta?.params?.[key];

  const field = (key: string): ReactNode => {
    const spec = specOf(key);
    if (!spec) return null;
    return (
      <ParamField
        key={key}
        moduleId={moduleId}
        paramKey={key}
        spec={spec}
        step={step}
        roles={roles}
        catalog={catalog}
        afterReview={afterReview}
        onChange={(value) => onParamsChange({ ...params, [key]: value })}
        onError={onError}
      />
    );
  };

  if (moduleId === "clip.export") {
    return (
      <ClipExportStepForm
        step={step}
        moduleMeta={moduleMeta}
        roles={roles}
        catalog={catalog}
        presets={presets}
        afterReview={afterReview}
        showFocusGuard={showFocusGuard}
        onEnsureFocus={onEnsureFocus}
        onParamsChange={onParamsChange}
        onPresetsChange={onPresetsChange}
        onError={onError}
      />
    );
  }

  if (moduleId === CLIP_REVIEW_MODULE) {
    const reviewIdx = allSteps.findIndex((item) => String(item?.module ?? "") === CLIP_REVIEW_MODULE);
    const downstream = reviewIdx >= 0 ? allSteps.slice(reviewIdx + 1) : [];
    const following: Array<{ moduleId: string; label: string; scope: string }> = [];
    const independent: Array<{ moduleId: string; label: string; scopeLabel: string }> = [];
    for (const item of downstream) {
      const id = String(item?.module ?? "");
      const meta = moduleIndex[id];
      const scopeSpec = meta?.params?.scope;
      if (!scopeSpec) continue;
      const scopeVal = stepParamValue(item, "scope", scopeSpec);
      const label = meta?.label || id;
      if (isPickedScope(scopeVal)) {
        following.push({ moduleId: id, label, scope: scopeVal });
      } else {
        const opts = resolveParamOptions(id, "scope", scopeSpec, roles, catalog, { afterReview: true });
        const hit = opts.find((opt) => opt.value === scopeVal);
        independent.push({
          moduleId: id,
          label,
          scopeLabel: hit ? optionLabel(hit) : scopeVal,
        });
      }
    }
    return (
      <div className="wb-capture-inspector wb-capture-inspector--review" data-testid="capture-inspector-review">
        <div
          className="wb-capture-inspector__note wb-capture-inspector__note--manual"
          data-testid="capture-inspector-note"
        >
          {t("capture.inspector.review.summary")}
        </div>
        <InspectorSection title={t("capture.inspector.review.followingTitle", { count: following.length })}>
          {following.length === 0 ? (
            <div className="wb-capture-inspector__review-empty">
              {t("capture.inspector.review.followingEmpty")}
            </div>
          ) : (
            <ul className="wb-capture-inspector__review-list" data-testid="capture-review-following-list">
              {following.map((item) => (
                <li key={item.moduleId} className="wb-capture-inspector__review-item">
                  <span className="wb-capture-inspector__review-name">{item.label}</span>
                  <span className="wb-capture-mode-step__scope-tag">
                    {t(
                      item.scope === "picked_with_highlights"
                        ? "capture.inspector.review.scopePickedWithHighlights"
                        : "capture.inspector.review.scopePicked",
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </InspectorSection>
        {independent.length > 0 ? (
          <InspectorSection title={t("capture.inspector.review.independentTitle", { count: independent.length })}>
            <ul className="wb-capture-inspector__review-list" data-testid="capture-review-independent-list">
              {independent.map((item) => (
                <li key={item.moduleId} className="wb-capture-inspector__review-item">
                  <span className="wb-capture-inspector__review-name">{item.label}</span>
                  <span className="wb-capture-inspector__review-scope">{item.scopeLabel}</span>
                </li>
              ))}
            </ul>
          </InspectorSection>
        ) : null}
      </div>
    );
  }

  if (!Object.keys(moduleMeta?.params ?? {}).length) {
    return (
      <div
        className={
          moduleMeta?.manual
            ? "wb-capture-inspector__note wb-capture-inspector__note--manual"
            : "wb-capture-inspector__note"
        }
        data-testid="capture-inspector-note"
      >
        {t(moduleMeta?.manual ? "capture.inspector.manualNote" : "capture.inspector.noParamsNote")}
      </div>
    );
  }

  const layout = LAYOUTS[moduleId];
  let mainKeys: string[];
  let advancedKeys: string[];
  if (layout) {
    mainKeys = layout.main.filter((key) => Boolean(specOf(key)));
    advancedKeys = layout.advanced.filter((key) => Boolean(specOf(key)));
  } else {
    const split = partitionModuleParams(moduleMeta?.params);
    mainKeys = split.primary.map(([key]) => key);
    advancedKeys = split.advanced.map(([key]) => key);
  }
  if (moduleId === "clip.deliver" && String(params.channel ?? "jianying") !== "jianying") {
    mainKeys = mainKeys.filter((key) => key !== "place_in_app");
    advancedKeys = advancedKeys.filter((key) => key !== "place_in_app");
  }

  return (
    <div className="wb-capture-inspector" data-testid="capture-inspector">
      {moduleId === "clip.refine" ? (
        <p className="wb-capture-inspector__module-hint" data-testid="capture-inspector-desc-clip.refine">
          {t("capture.module.clip.refine.desc")}
        </p>
      ) : null}
      {mainKeys.length ? (
        <InspectorSection title={t(layout ? "capture.inspector.group.main" : "capture.inspector.group.all")}>
          {mainKeys.map(field)}
        </InspectorSection>
      ) : null}
      {advancedKeys.length ? (
        <div className="wb-capture-inspector__advanced">
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid={"capture-step-advanced-toggle-" + moduleId}
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((prev) => !prev)}
          >
            <Icon icon={SlidersHorizontal} size={13} />
            <span>{t(layout?.advancedTitle ?? "capture.inspector.group.advanced")}</span>
          </button>
          <div className="wb-accordion" data-open={advancedOpen ? "true" : "false"} aria-hidden={!advancedOpen}>
            <div className="wb-accordion__inner">
              <div
                className="wb-capture-inspector__box"
                data-testid={advancedOpen ? "capture-step-advanced-" + moduleId : undefined}
              >
                {advancedKeys.map(field)}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}