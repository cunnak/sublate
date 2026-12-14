/**
 * ScrubbyNumberInput.tsx —— 数值参数控件（M4-5 / D7 第 4 条 / D5 第 2 条）。
 * ---------------------------------------------------------------------------
 * 交互契约：
 *   - **标签** `cursor: var(--cursor-ew-resize)`，按住左右拖拽实时增减；
 *   - `Shift` 10× 粗调、`Alt` 0.1× 精调（倍数可叠加：Shift+Alt = 1×）；
 *   - 双击恢复默认值；
 *   - 点击数值进入键盘直输（受 Keymap 焦点隔离保护：直输期间 `Space/J/K/L` 不会
 *     触发播放动作，因为输入框本身命中了 `input` 选择器）。
 *
 * 步进计算收敛在纯函数 `scrubStep` 里，e2e 的 unit-checks 直接 import 断言，
 * 不需要起 Electron（任务书 M4-6 的单测面）。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { t } from "../../i18n";

/** 拖拽灵敏度：每像素移动对应的「基础步进」倍数。 */
export const SCRUB_PIXELS_PER_STEP = 4;

export interface ScrubStepInput {
  /** 基础步进（`step` 属性的值）。 */
  step: number;
  /** 横向位移像素（右为正）。 */
  deltaPixels: number;
  shiftKey?: boolean;
  altKey?: boolean;
}

/**
 * 把像素位移换成数值增量。
 *
 * 倍的取法按 D7：「Shift 10× 粗调、Alt 0.1× 精调」。两者同时按下相乘（= 1×），
 * 这样用户按住 Shift 再补 Alt 时不会突然变成 0 倍（那会让手感"卡死"）。
 */
export function scrubStep(input: ScrubStepInput): number {
  const step = Number.isFinite(input.step) && input.step > 0 ? input.step : 1;
  const delta = Number.isFinite(input.deltaPixels) ? input.deltaPixels : 0;
  if (!delta) return 0;
  const shiftMultiplier = input.shiftKey ? 10 : 1;
  const altMultiplier = input.altKey ? 0.1 : 1;
  return (delta / SCRUB_PIXELS_PER_STEP) * step * shiftMultiplier * altMultiplier;
}

/** 上下限夹紧；`min > max` 时按 min 收口（配置写反也不能让值溢出）。 */
export function clampValue(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (min > max) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * 把浮点增量落到 step 网格上，避免连续拖拽积累出 `0.30000000000000004`。
 * `precision` 由调用方给（小数位数），缺省按 step 自身推出。
 */
export function snapToStep(value: number, step: number, precision?: number): number {
  const base = Number.isFinite(step) && step > 0 ? step : 1;
  const digits =
    precision ??
    (() => {
      const text = String(base);
      const dot = text.indexOf(".");
      return dot >= 0 ? Math.min(6, text.length - dot - 1) : 0;
    })();
  const snapped = Math.round(value / base) * base;
  const factor = 10 ** digits;
  return Math.round(snapped * factor) / factor;
}

/** 键盘直输的文本 → 数值；空串/非法返回 null，调用方据此保留旧值。 */
export function parseTypedValue(text: string, min: number, max: number): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return clampValue(parsed, min, max);
}

export interface ScrubbyNumberInputProps {
  /** 左侧标签文案（调用方已 `t()`）。 */
  label: string;
  value: number;
  defaultValue: number;
  /** 归一化后的值（已夹紧 + 对齐网格）。 */
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  /** 小数位数；缺省按 step 推。 */
  precision?: number;
  /** 后缀单位（`x`、`dB`、`%`），空串不渲染。 */
  unit?: string;
  /** 只改显示文本、不改数值语义（如 0 表示“跟随源片”）。 */
  displayText?: string;
  disabled?: boolean;
  /** 无障碍标签的补充说明。 */
  ariaLabel?: string;
  /** e2e 定位。 */
  testId?: string;
  /**
   * 调用方已经在行首渲染了同名字段标题时传 `false`：这里不再重复画一遍标签，
   * 拖拽 / 双击复原 / 方向键微调整体挪到数值框上，行为不变。
   * 默认 `true`，既有调用点（时间线缩放、参数面板）一个字都不变。
   */
  showLabel?: boolean;
}

type Mode = "idle" | "dragging" | "typing";

export function ScrubbyNumberInput({
  label,
  value,
  defaultValue,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  precision,
  unit = "",
  displayText,
  disabled = false,
  ariaLabel,
  testId = "wb-scrubby",
  showLabel = true,
}: ScrubbyNumberInputProps): ReactNode {
  const [mode, setMode] = useState<Mode>("idle");
  const [draft, setDraft] = useState<string>("");
  /** 拖拽起点：按下时的指针 X 与当时的数值；用原始值算增量避免逐帧误差累积。 */
  const originRef = useRef<{ x: number; value: number } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** 松开后紧跟的 click 不应再进入直输模式（拖拽结束不是"点了一下"）。 */
  const suppressClickRef = useRef<boolean>(false);
  /** 直输态打开时的数值文本：没改过就失焦时不提交，避免「点一下」误把跟随源片切成自定义。 */
  const typingInitialRef = useRef<string>("");

  const digits = useMemo(() => {
    if (typeof precision === "number") return precision;
    const text = String(step);
    const dot = text.indexOf(".");
    return dot >= 0 ? Math.min(6, text.length - dot - 1) : 0;
  }, [precision, step]);

  const display = useMemo(() => displayText ?? value.toFixed(digits), [displayText, value, digits]);

  /** 归一化：夹紧 + 对齐步进网格；commit 与直输态上下键共用同一把尺。 */
  const normalize = useCallback(
    (raw: number): number => snapToStep(clampValue(raw, min, max), step, digits),
    [digits, max, min, step],
  );

  const commit = useCallback(
    (raw: number): void => {
      onChange(normalize(raw));
    },
    [normalize, onChange],
  );

  const endDrag = useCallback((): void => {
    originRef.current = null;
    setMode((current) => (current === "dragging" ? "idle" : current));
  }, []);

  const onLabelPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
    if (disabled) return;
    // 只接左键；右键留给上下文菜单，中键留给自动滚动。
    if (event.button !== 0) return;
    event.preventDefault();
    originRef.current = { x: event.clientX, value };
    suppressClickRef.current = false;
    setMode("dragging");
  };

  // 拖拽期间在 window 上跟，指针移出元素也不丢事件；指针松开即结算。
  useEffect(() => {
    if (mode !== "dragging") return undefined;
    const onMove = (event: PointerEvent): void => {
      const origin = originRef.current;
      if (!origin) return;
      const delta = scrubStep({
        step,
        deltaPixels: event.clientX - origin.x,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
      });
      if (!delta) return;
      suppressClickRef.current = true;
      commit(origin.value + delta);
    };
    const onUp = (): void => {
      endDrag();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [commit, endDrag, mode, step]);

  const onLabelDoubleClick = (): void => {
    if (disabled) return;
    commit(defaultValue);
  };

  const onValueClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    if (disabled) return;
    // 拖拽刚结束的那一次 click 是 pointerup 的副产品，不该进入编辑态。
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    // 标签隐藏时数值框兼任拖拽手柄：双击是「复原默认值」，不能先进直输态。
    if (!showLabel && event.detail > 1) return;
    // 直输态只放可编辑的数值文本：displayText（如「跟随源片」）只做 idle 显示，
    // 绝不能写进 input.value，否则 parseTypedValue 会拿到中文并留下文字残留。
    const initial = value.toFixed(digits);
    typingInitialRef.current = initial;
    setDraft(initial);
    setMode("typing");
  };

  // 进入直输后立刻选中全文，用户直接打数字即可覆盖。
  useEffect(() => {
    if (mode !== "typing") return;
    const node = inputRef.current;
    if (!node) return;
    node.focus();
    node.select();
  }, [mode]);

  const finishTyping = (accept: boolean): void => {
    // 没实际改过文本就不提交：点击进入直输再失焦不应把「跟随源片」误切成自定义。
    if (accept && draft.trim() !== typingInitialRef.current.trim()) {
      const parsed = parseTypedValue(draft, min, max);
      if (parsed !== null) commit(parsed);
    }
    setMode("idle");
    setDraft("");
    typingInitialRef.current = "";
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      finishTyping(true);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      // Esc 只退出编辑，不把值改回去；这也是焦点隔离下唯一放行的控制键。
      finishTyping(false);
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const direction = event.key === "ArrowUp" ? 1 : -1;
      const multiplier = event.shiftKey ? 10 : event.altKey ? 0.1 : 1;
      // 以当前草稿为基准（用户可能刚键入一半），并同步回写 draft：
      // 旧实现只 commit 不改 draft，输入框里的数字纹丝不动。
      const base = parseTypedValue(draft, min, max) ?? value;
      const next = normalize(base + direction * step * multiplier);
      setDraft(next.toFixed(digits));
      commit(next);
    }
  };

  /** 滑块键盘路径：方向键微调，Home 复原默认值。标签与（标签隐藏时的）数值框共用。 */
  const onSliderKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (disabled) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      commit(value - step);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      commit(value + step);
    } else if (event.key === "Home") {
      event.preventDefault();
      commit(defaultValue);
    }
  };

  const rootClass = ["wb-scrubby", mode === "dragging" ? "wb-scrubby--dragging" : ""].filter(Boolean).join(" ");

  return (
    <div className={rootClass} data-testid={testId} data-mode={mode} data-disabled={disabled ? "true" : undefined}>
      {showLabel ? (
      <span
        className="wb-scrubby__label"
        data-testid={testId + "-label"}
        role="slider"
        aria-label={ariaLabel ?? label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={display + unit}
        aria-disabled={disabled}
        tabIndex={disabled ? -1 : 0}
        title={t("scrubby.drag")}
        onPointerDown={onLabelPointerDown}
        onDoubleClick={onLabelDoubleClick}
        onKeyDown={onSliderKeyDown}
      >
        {label}
      </span>
      ) : null}
      {mode === "typing" ? (
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          className="wb-scrubby__input tnum"
          data-testid={testId + "-input"}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onInputKeyDown}
          onBlur={() => finishTyping(true)}
          // 内联编辑态标记：焦点隔离判据里 [data-inline-editing="true"] 也认这一条。
          data-inline-editing="true"
          aria-label={ariaLabel ?? label}
        />
      ) : (
        <button
          type="button"
          className="wb-scrubby__value tnum"
          data-testid={testId + "-value"}
          disabled={disabled}
          title={
            showLabel
              ? t("scrubby.reset", { value: defaultValue.toFixed(digits) + unit })
              : t("scrubby.drag") + " · " + t("scrubby.reset", { value: defaultValue.toFixed(digits) + unit })
          }
          aria-label={showLabel ? undefined : ariaLabel ?? label}
          onClick={onValueClick}
          onPointerDown={showLabel ? undefined : onLabelPointerDown}
          onDoubleClick={showLabel ? undefined : onLabelDoubleClick}
          onKeyDown={showLabel ? undefined : onSliderKeyDown}
        >
          {display}
          {unit ? <span className="wb-scrubby__unit">{unit}</span> : null}
        </button>
      )}
    </div>
  );
}
