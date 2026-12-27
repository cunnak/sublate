/**
 * pages/capture/ClipExportField.tsx —— clip.export 18 项规格的单个参数行控件。
 */
import { useState, type ReactNode } from "react";

import type {
  JsonPrimitive,
  TaskModeModuleParam,
  TaskModeRole,
} from "../../../shared/ipc-contract";
import { pathBasename } from "../../../shared/path-utils";
import { Select } from "../../components/ui/Select";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { resolvePickedPaths } from "../../system/pick-result";
import { callRawRpc } from "../../system/rpc";
import {
  resolveParamOptions,
  type ClipExportPresetKey,
  type ParamCatalog,
} from "../capture-logic";
import { localizeParamText, optionLabel } from "./param-field";

const EXPORT_MODULE = "clip.export";

export interface ExportFieldProps {
  paramKey: ClipExportPresetKey;
  spec: TaskModeModuleParam | undefined;
  value: JsonPrimitive;
  roles: readonly TaskModeRole[];
  catalog?: ParamCatalog;
  hint?: string;
  disabled?: boolean;
  onChange: (value: JsonPrimitive) => void;
  onError: (message: string) => void;
}

/** 18 项里的单个字段：控件种类跟随后端 spec.kind，标题走 localizeParamText。 */
export function ExportField({
  paramKey,
  spec,
  value,
  roles,
  catalog,
  hint,
  disabled,
  onChange,
  onError,
}: ExportFieldProps): ReactNode {
  const [pickBusy, setPickBusy] = useState<boolean>(false);
  if (!spec) return null;
  const testId = "capture-step-param-" + EXPORT_MODULE + "-" + paramKey;
  const label = localizeParamText(spec.label || paramKey);
  const text = value === null || value === undefined ? "" : String(value);

  let control: ReactNode = null;
  if (spec.kind === "bool") {
    control = (
      <input
        type="checkbox"
        className="wb-capture-inspector__check"
        data-testid={testId}
        aria-label={label}
        checked={text === "true"}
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
        value={text}
        disabled={disabled}
        onChange={(event) => {
          const raw = event.target.value;
          if (!raw.trim()) {
            onChange("");
            return;
          }
          const parsed = Number(raw);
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
    const numeric = Number(text);
    const fallback = Number(spec.default ?? 0);
    const current = Number.isFinite(numeric) ? numeric : Number.isFinite(fallback) ? fallback : 0;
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
          value={current}
          disabled={disabled}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <span className="wb-capture-inspector__range-value">
          {current + (spec.unit ? localizeParamText(spec.unit) : "")}
        </span>
      </div>
    );
  } else if (spec.kind === "file_audio") {
    const pick = async (): Promise<void> => {
      setPickBusy(true);
      try {
        const picked = await callRawRpc("fs.pick", { kind: "audio" });
        const [path] = resolvePickedPaths(picked);
        if (path) onChange(path);
      } catch (caught: unknown) {
        onError(resolveUnknownError(caught));
      } finally {
        setPickBusy(false);
      }
    };
    control = (
      <div className="wb-capture-inspector__file">
        <span className="wb-capture-inspector__file-name" data-testid={testId + "-name"}>
          {text ? pathBasename(text) : t("capture.exportPreset.bgmNone")}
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
          {text ? t("capture.exportPreset.bgmReplace") : t("capture.exportPreset.bgmPick")}
        </button>
        {text ? (
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid={testId + "-clear"}
            disabled={disabled || pickBusy}
            onClick={() => onChange("")}
          >
            {t("capture.exportPreset.bgmClear")}
          </button>
        ) : null}
      </div>
    );
  } else {
    const options = resolveParamOptions(EXPORT_MODULE, paramKey, spec, roles, catalog);
    if (!options.length) return null;
    control = (
      <Select
        value={text}
        onValueChange={(next) => onChange(next)}
        options={options.map((option) => ({ value: option.value, label: optionLabel(option) }))}
        ariaLabel={label}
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
