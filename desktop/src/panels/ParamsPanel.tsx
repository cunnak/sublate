/**
 * ParamsPanel.tsx —— 工作台参数区（M4-5 Scrubby 数值控件的真实挂载点）。
 * ---------------------------------------------------------------------------
 * 任务书要求 ScrubbyNumberInput「接入工作台参数区可真窗交互验证」，所以这里不是
 * 组件陈列，而是**四个真参数**：音量增益（dB）、播放倍速、切片数量、句边界阈值。
 *
 * 值的真源留在本组件的本地状态里（M5 的 recovery/历史栈接管持久化前，不写盘、
 * 不假装已保存）。每个控件都把「当前值 + 默认值 + 上下限 + 步进」显式写出来，
 * 这样 e2e 的 doubling/精度断言能直接对着控件算。
 */
import { useState, type ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";

import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { ScrubbyNumberInput } from "../components/ui/ScrubbyNumberInput";

export interface ParamSpec {
  id: string;
  labelKey: "scrubby.param.gain" | "scrubby.param.speed" | "scrubby.param.slices" | "scrubby.param.threshold";
  defaultValue: number;
  min: number;
  max: number;
  step: number;
  precision: number;
  unit: string;
}

/**
 * 四个参数的权威定义。单测与 e2e 从这里取期望值，而不是各自硬编码一份，
 * 否则改步进就会有一半断言悄悄失配。
 */
export const PARAM_SPECS: ParamSpec[] = [
  { id: "gain", labelKey: "scrubby.param.gain", defaultValue: 0, min: -24, max: 12, step: 0.5, precision: 1, unit: "dB" },
  { id: "speed", labelKey: "scrubby.param.speed", defaultValue: 1, min: 0.25, max: 4, step: 0.05, precision: 2, unit: "×" },
  { id: "slices", labelKey: "scrubby.param.slices", defaultValue: 6, min: 1, max: 60, step: 1, precision: 0, unit: "" },
  { id: "threshold", labelKey: "scrubby.param.threshold", defaultValue: 0.35, min: 0.05, max: 2, step: 0.05, precision: 2, unit: "s" },
];

function initialValues(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const spec of PARAM_SPECS) out[spec.id] = spec.defaultValue;
  return out;
}

export function ParamsPanel(): ReactNode {
  const [values, setValues] = useState<Record<string, number>>(initialValues);

  return (
    <div className="wb-panel" data-panel="params">
      <div className="wb-panel__body wb-params" data-testid="params-panel">
        <div className="wb-params__head">
          <Icon icon={SlidersHorizontal} size={12} />
          <span className="wb-params__title">{t("workspace.params.title")}</span>
          <span className="wb-params__hint">{t("workspace.params.hint")}</span>
        </div>
        <div className="wb-params__grid">
          {PARAM_SPECS.map((spec) => (
            <ScrubbyNumberInput
              key={spec.id}
              label={t(spec.labelKey)}
              value={values[spec.id] ?? spec.defaultValue}
              defaultValue={spec.defaultValue}
              min={spec.min}
              max={spec.max}
              step={spec.step}
              precision={spec.precision}
              unit={spec.unit}
              ariaLabel={t(spec.labelKey)}
              testId={"scrubby-" + spec.id}
              onChange={(next) => setValues((current) => ({ ...current, [spec.id]: next }))}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
