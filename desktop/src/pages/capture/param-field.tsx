/**
 * pages/capture/param-field.tsx —— 处理模式检查器的通用参数行与控件。
 * ---------------------------------------------------------------------------
 * 控件种类完全由后端 `modules_view()` 给的 `spec.kind` 决定，这里不抄第二份模块表。
 * 标题用后端 `spec.label`；其余文案（文件挑选、说明卡、分组名）一律走 `t()`。
 */
import { useState, type ReactNode } from "react";

import type {
  JsonPrimitive,
  TaskModeModuleParam,
  TaskModeRole,
  TaskModeStep,
} from "../../../shared/ipc-contract";
import { pathBasename } from "../../../shared/path-utils";
import { Select } from "../../components/ui/Select";
import { t, type I18nKey } from "../../i18n";
import { localizeClipOutputMode } from "../../i18n/catalog-labels";
import { localizeParamText } from "../../i18n/param-labels";
import { resolveUnknownError } from "../../i18n/error-message";
import { resolvePickedPaths } from "../../system/pick-result";
import { callRawRpc } from "../../system/rpc";
import {
  resolveParamOptions,
  stepParamValue,
  type ParamCatalog,
  type ParamOption,
} from "../capture-logic";

/** 分组键 → i18n 词条（后端给的 label 与 key 相同时用它兜底）。 */
export const GROUP_LABEL_KEYS: Readonly<Record<string, I18nKey>> = {
  intake: "capture.modeDialog.group.intake",
  subtitle: "capture.modeDialog.group.subtitle",
  summary: "capture.modeDialog.group.summary",
  clip: "capture.modeDialog.group.clip",
  other: "capture.modeDialog.group.other",
};

/** 下拉项的显示名：后端给了字面标签就用它，否则查 i18n。 */
export { localizeParamText };

export function optionLabel(option: ParamOption): string {
  return option.labelKey ? t(option.labelKey as I18nKey) : localizeParamText(option.label);
}

export function groupLabel(key: string, label: string): string {
  if (label && label !== key) return localizeParamText(label);
  const i18nKey = GROUP_LABEL_KEYS[key];
  return i18nKey ? t(i18nKey) : localizeParamText(key);
}

/** 检查器里的一个分组：标题 + 单层卡片容器。 */
export function InspectorSection({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <div className="wb-capture-inspector__group">
      <span className="wb-capture-inspector__group-title">{title}</span>
      <div className="wb-capture-inspector__box">{children}</div>
    </div>
  );
}

/** 数值参数的范围说明（只给单位与区间，不重复标题）。 */
function rangeHint(spec: TaskModeModuleParam): string {
  if (spec.kind !== "number" && spec.kind !== "range") return "";
  const parts: string[] = [];
  if (typeof spec.min === "number" && typeof spec.max === "number") {
    parts.push(String(spec.min) + " .. " + String(spec.max));
  }
  if (spec.unit) parts.push(localizeParamText(spec.unit));
  return parts.join(" · ");
}

export interface ParamFieldProps {
  moduleId: string;
  paramKey: string;
  spec: TaskModeModuleParam | undefined;
  step: TaskModeStep;
  roles: readonly TaskModeRole[];
  catalog?: ParamCatalog;
  afterReview?: boolean;
  disabled?: boolean;
  onChange: (value: JsonPrimitive) => void;
  onError?: (message: string) => void;
}

/**
 * 一行参数：左标题（+ 可选说明）右控件。
 *
 * 认不出的参数（后端没给选项的 select、`export_preset`）返回 `null`——
 * 画一个空下拉等于骗用户说「有得选」。
 */
export function ParamField({
  moduleId,
  paramKey,
  spec,
  step,
  roles,
  catalog,
  afterReview = false,
  disabled = false,
  onChange,
  onError,
}: ParamFieldProps): ReactNode {
  const [pickBusy, setPickBusy] = useState<boolean>(false);
  if (!spec) return null;

  const testId = "capture-step-param-" + moduleId + "-" + paramKey;
  const raw = stepParamValue(step, paramKey, spec);
  const label = localizeParamText(spec.label || paramKey);
  const hint = rangeHint(spec);

  let control: ReactNode = null;

  if (spec.kind === "bool") {
    control = (
      <input
        type="checkbox"
        className="wb-capture-inspector__check"
        data-testid={testId}
        aria-label={label}
        checked={raw === "true"}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    );
  } else if (spec.kind === "number") {
    const numberInput = (
      <input
        type="number"
        className="wb-input wb-capture-inspector__num"
        data-testid={testId}
        aria-label={label}
        min={spec.min}
        max={spec.max}
        step={spec.step}
        value={raw}
        disabled={disabled}
        onChange={(event) => {
          const text = event.target.value;
          if (!text.trim()) {
            onChange("");
            return;
          }
          const parsed = Number(text);
          if (Number.isFinite(parsed)) onChange(parsed);
        }}
      />
    );
    /* 数字框收敛到 96px，单位跟在右侧，不再拉满整列留白。 */
    control = spec.unit ? (
      <div className="wb-capture-inspector__num-wrap">
        {numberInput}
        <span className="wb-capture-inspector__unit">{localizeParamText(spec.unit)}</span>
      </div>
    ) : (
      numberInput
    );
  } else if (spec.kind === "range") {
    const numeric = Number(raw);
    const fallback = Number(spec.default ?? 0);
    const value = Number.isFinite(numeric) ? numeric : Number.isFinite(fallback) ? fallback : 0;
    control = (
      <div className="wb-capture-inspector__range">
        <input
          type="range"
          className="wb-clip-slider"
          data-testid={testId}
          aria-label={label}
          min={spec.min ?? 0}
          max={spec.max ?? 100}
          step={spec.step ?? 1}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <span className="wb-capture-inspector__range-value">{value + (spec.unit ? localizeParamText(spec.unit) : "")}</span>
      </div>
    );
  } else if (spec.kind === "text") {
    control = (
      <input
        className="wb-input"
        data-testid={testId}
        aria-label={label}
        placeholder={spec.placeholder}
        value={raw}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  } else if (spec.kind === "file_audio") {
    const pick = async (): Promise<void> => {
      setPickBusy(true);
      try {
        const picked = await callRawRpc("fs.pick", { kind: "audio" });
        const [path] = resolvePickedPaths(picked);
        if (path) onChange(path);
      } catch (caught: unknown) {
        onError?.(resolveUnknownError(caught));
      } finally {
        setPickBusy(false);
      }
    };
    control = (
      <div className="wb-capture-inspector__file">
        <span className="wb-capture-inspector__file-name" data-testid={testId + "-name"}>
          {raw ? pathBasename(raw) : t("capture.inspector.fileNone")}
        </span>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          data-testid={testId + "-pick"}
          disabled={disabled || pickBusy}
          onClick={() => {
            void pick();
          }}
        >
          {raw ? t("capture.inspector.fileReplace") : t("capture.inspector.filePick")}
        </button>
        {raw ? (
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid={testId + "-clear"}
            disabled={disabled || pickBusy}
            onClick={() => onChange("")}
          >
            {t("capture.inspector.fileClear")}
          </button>
        ) : null}
      </div>
    );
  } else if (spec.kind === "export_preset") {
    return null;
  } else {
    const options = resolveParamOptions(moduleId, paramKey, spec, roles, catalog, { afterReview });
    if (!options.length) return null;
    const selectOptions = options.map((option) => ({
      value: option.value,
      label:
        moduleId === "clip.export" && paramKey === "output_mode"
          ? localizeClipOutputMode(option.value, optionLabel(option))
          : optionLabel(option),
    }));
    const currentLabel = selectOptions.find((option) => option.value === raw)?.label;
    control = (
      <Select
        value={raw}
        onValueChange={(value) => onChange(value)}
        options={selectOptions}
        ariaLabel={label}
        title={currentLabel}
        triggerTestId={testId}
        disabled={disabled}
      />
    );
  }

  return (
    <div className="wb-capture-inspector__row" data-param={paramKey}>
      <div className="wb-capture-inspector__row-text">
        <span className="wb-capture-inspector__row-title">{label}</span>
        {hint ? <span className="wb-capture-inspector__row-hint">{hint}</span> : null}
      </div>
      <div className="wb-capture-inspector__row-control">{control}</div>
    </div>
  );
}
