/**
 * StyleFieldRows.tsx —— 字幕样式编辑器（#10）的通用行控件。
 * ---------------------------------------------------------------------------
 * 为什么抽出来：主字幕、副字幕、圆角条三份表单在字段上高度重合
 * （数值 / 颜色 / 开关三种形状），但各有各的字段表。把"行长什么样"收成一份、
 * "有哪些行"留给调用方的字段表，避免三份 90% 相同的 JSX 各自漂移。
 *
 * 三条规矩：
 * 1. 下拉一律用 `components/ui/Select`，本文件与全仓都不出现原生下拉标签；
 * 2. 数值一律用 `ScrubbyNumberInput`：它有拖动、双击复原（回 `defaultValue`）、
 *    直输夹紧三件套，自己写一个 <input type="number"> 就等于把这三件丢掉；
 * 3. 颜色只走 `<input type="color">`：原生取色器产出的永远是合法 `#RRGGBB`，
 *    手敲 hex 的非法值问题从输入端就不存在（后端 `_HEX_RE` 仍是最后一道）。
 */
import { useState, type ReactNode } from "react";

import { ScrubbyNumberInput } from "../../../components/ui/ScrubbyNumberInput";
import { Select } from "../../../components/ui/Select";

import type { NumberFieldSpec } from "./style-logic";

/** 本地 i18n 兜底：键没落字典就原样露出，便于抓漏翻（同 `business-shared.tKey`）。 */
export interface RowText {
  tr: (key: string, vars?: Record<string, string | number>) => string;
}

/* ------------------------------------------------------------------ 容器 */

export function EditorGroup({ title, hint, children, testId }: { title: string; hint?: string; children: ReactNode; testId?: string }): ReactNode {
  return (
    <section className="sub-style__group" data-testid={testId}>
      <h4 className="sub-style__group-title">{title}</h4>
      {hint ? <p className="sub-style__group-hint">{hint}</p> : null}
      <div className="sub-style__group-body">{children}</div>
    </section>
  );
}

export function EditorSubGroup({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <div className="sub-style__subgroup">
      <h5 className="sub-style__subgroup-title">{title}</h5>
      <div className="sub-style__subgroup-body">{children}</div>
    </div>
  );
}

/** 折叠分组：默认收起，标题上的计数让人知道里面有几项。 */
export function EditorDetails({
  summary,
  count,
  open,
  onToggle,
  children,
  testId,
}: {
  summary: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  testId: string;
}): ReactNode {
  return (
    <div className="sub-style__details" data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="sub-style__details-summary"
        aria-expanded={open}
        onClick={onToggle}
        data-testid={testId + "-toggle"}
      >
        <span>{summary}</span>
        <span className="sub-style__details-count">{count}</span>
      </button>
      {open ? (
        <div className="sub-style__details-body" data-testid={testId + "-body"}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ 行 */

export interface NumberRowProps extends RowText {
  spec: NumberFieldSpec;
  value: number;
  disabled?: boolean;
  /** 问题列表里点名了这个字段时给行加红。 */
  invalid?: boolean;
  onChange: (next: number) => void;
  testId: string;
}

export function NumberRow({ spec, value, disabled, invalid, onChange, tr, testId }: NumberRowProps): ReactNode {
  const label = tr(spec.labelKey);
  const hint = spec.hintKey ? tr(spec.hintKey) : "";
  return (
    <div className="sub-style__row" data-invalid={invalid ? "true" : undefined} data-field={spec.key} data-testid={testId}>
      <span className="sub-style__row-text">
        <span className="sub-style__row-label">{label}</span>
        {hint ? <span className="sub-style__row-hint">{hint}</span> : null}
      </span>
      <span className="sub-style__row-control">
        <ScrubbyNumberInput
          label={label}
          showLabel={false}
          value={value}
          defaultValue={spec.defaultValue}
          min={spec.min}
          max={spec.max}
          step={spec.step}
          disabled={disabled}
          ariaLabel={label}
          testId={testId + "-num"}
          onChange={onChange}
        />
      </span>
    </div>
  );
}

export interface SelectRowProps extends RowText {
  /** i18n 键（不是文案）；由行内翻译，调用方的字段表只登记键名。 */
  labelKey: string;
  hintKey?: string;
  value: string;
  /** 选项的 value 与 labelKey 一一对应；label 由行内翻译。 */
  options: { value: string; labelKey: string }[];
  disabled?: boolean;
  onChange: (next: string) => void;
  testId: string;
}

export function SelectRow({ labelKey, hintKey, value, options, disabled, onChange, tr, testId }: SelectRowProps): ReactNode {
  const label = tr(labelKey);
  const hint = hintKey ? tr(hintKey) : "";
  return (
    <div className="sub-style__row" data-testid={testId}>
      <span className="sub-style__row-text">
        <span className="sub-style__row-label">{label}</span>
        {hint ? <span className="sub-style__row-hint">{hint}</span> : null}
      </span>
      <span className="sub-style__row-control">
        <Select
          value={value}
          onValueChange={onChange}
          options={options.map((item) => ({ value: item.value, label: tr(item.labelKey) }))}
          ariaLabel={label}
          disabled={disabled}
          triggerTestId={testId + "-select"}
        />
      </span>
    </div>
  );
}

export interface ColorRowProps extends RowText {
  labelKey: string;
  hintKey?: string;
  value: string;
  disabled?: boolean;
  invalid?: boolean;
  onChange: (next: string) => void;
  testId: string;
}

export function ColorRow({ labelKey, hintKey, value, disabled, invalid, onChange, tr, testId }: ColorRowProps): ReactNode {
  const label = tr(labelKey);
  const hint = hintKey ? tr(hintKey) : "";
  return (
    <div className="sub-style__row" data-invalid={invalid ? "true" : undefined} data-testid={testId}>
      <span className="sub-style__row-text">
        <span className="sub-style__row-label">{label}</span>
        {hint ? <span className="sub-style__row-hint">{hint}</span> : null}
      </span>
      <span className="sub-style__row-control">
        <input
          type="color"
          className="sub-style__color"
          value={value}
          disabled={disabled}
          aria-label={label}
          onChange={(event) => onChange(event.target.value)}
          data-testid={testId + "-color"}
        />
        <span className="wb-mono wb-sub-style__hex" data-testid={testId + "-text"}>
          {value}
        </span>
      </span>
    </div>
  );
}

export interface ToggleRowProps extends RowText {
  labelKey: string;
  hintKey?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  testId: string;
}

/**
 * 开关行。用 `label.wb-switch` 而不是 `.wb-check`：`.wb-check` 是导出区那种
 * 「多选一组格式」的形状，单个开关键在视觉上要能一眼看出是开关。
 */
export function ToggleRow({ labelKey, hintKey, checked, disabled, onChange, tr, testId }: ToggleRowProps): ReactNode {
  const label = tr(labelKey);
  const hint = hintKey ? tr(hintKey) : "";
  return (
    <div className="sub-style__row" data-testid={testId}>
      <span className="sub-style__row-text">
        <span className="sub-style__row-label">{label}</span>
        {hint ? <span className="sub-style__row-hint">{hint}</span> : null}
      </span>
      <span className="sub-style__row-control">
        <label className="wb-switch" aria-label={label}>
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={(event) => onChange(event.target.checked)}
            data-testid={testId + "-switch"}
          />
          <span className="wb-switch__track" aria-hidden="true">
            <span className="wb-switch__thumb" />
          </span>
        </label>
      </span>
    </div>
  );
}

/* -------------------------------------------------------------- 字体输入 */

export interface FontRowProps extends RowText {
  labelKey: string;
  value: string;
  /** 系统已装字体（`style.fonts`）；读不到时为空数组，此时只留手填。 */
  fonts: string[];
  /** 当前字体没装时的后备说明键（`actual_fonts.fallback` 已由后端给值）。 */
  missingHintKey?: string;
  missing: boolean;
  disabled?: boolean;
  onChange: (next: string) => void;
  testId: string;
}

/** 「自定义字体…」在下拉里的哨兵值：真实字体家族名不可能长这样。 */
const CUSTOM_FONT = "__custom_font__";

/**
 * 字体行：**已装字体下拉** 为主，**手填输入框** 只在需要时出现。
 *
 * 原来两个控件永远并排、写着同一个字段：下拉选中的值已经填进了输入框，
 * 输入框又会被下拉覆盖，用户看到的却是两个都"有值"的控件，宽度还白占一半。
 * 现在：字体命中预设时只有下拉；选了「自定义字体…」或当前值不在预设里
 * （例如后端读不到注册表、或者存了一份已卸载的字体）才露出输入框。
 */
export function FontRow({ labelKey, value, fonts, missingHintKey, missing, disabled, onChange, tr, testId }: FontRowProps): ReactNode {
  const label = tr(labelKey);
  const [customOpen, setCustomOpen] = useState(false);
  const inPresets = fonts.includes(value);
  const showInput = customOpen || !inPresets;
  const options = fonts.length
    ? [
      ...fonts.map((item) => ({ value: item, label: item })),
      { value: CUSTOM_FONT, label: tr("subtitle.style.field.font.custom") },
    ]
    : [];
  return (
    <div className="sub-style__row" data-testid={testId}>
      <span className="sub-style__row-text">
        <span className="sub-style__row-label">{label}</span>
        {missing && missingHintKey ? <span className="sub-style__row-hint">{tr(missingHintKey)}</span> : null}
      </span>
      <span className="sub-style__row-control">
        {options.length ? (
          <Select
            value={inPresets ? value : CUSTOM_FONT}
            onValueChange={(next) => {
              if (next === CUSTOM_FONT) {
                setCustomOpen(true);
                return;
              }
              setCustomOpen(false);
              onChange(next);
            }}
            options={options}
            ariaLabel={label}
            disabled={disabled}
            triggerTestId={testId + "-select"}
          />
        ) : null}
        {showInput ? (
          <input
            className="wb-input sub-style__text-input"
            value={value}
            disabled={disabled}
            placeholder={tr("subtitle.style.font.placeholder")}
            aria-label={label}
            onChange={(event) => onChange(event.target.value)}
            data-testid={testId + "-input"}
          />
        ) : null}
      </span>
    </div>
  );
}
