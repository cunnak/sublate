/**
 * DraftInput.tsx —— 设置页里「先编辑、再提交」的两个受控输入。
 * ---------------------------------------------------------------------------
 * 为什么必须有这一层：设置页原来的文本框与数字框都在 onChange 里直接调
 * `app.settings.put`。两个真实故障：
 *
 * 1. 文本：往 proxy 里敲第一个字符 `h` 就提交一次，后端按 URL 校验直接
 *    VALIDATION 拒收，界面 reload 把输入框清空 —— 用户永远打不出第二个字符。
 * 2. 数字：`max_tokens` 的 min 是 1024，清空后 `Number("")` = 0 被夹到 1024
 *    立刻提交，输入框跳回 1024，多位数根本敲不进去。
 *
 * 所以：本地草稿态 + dirty 标记，`onBlur` 与显式「保存」按钮才提交。
 * 回车也算提交（键盘用户的自然预期），Esc 丢弃草稿回到服务端现值。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";

/** 提交前把草稿收敛成合法数字；空串/非数一律回落到 fallback（当前生效值）。 */
function coerceNumber(raw: string, min: number, max: number, fallback: number): number {
  const text = String(raw).trim();
  if (!text) return fallback;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

export interface DraftNumberInputProps {
  testId: string;
  value: number;
  min: number;
  max: number;
  /** 提交回调。只在值与服务端现值不同时触发。 */
  onCommit: (next: number) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * 数字输入：草稿态 + 失焦/回车提交。
 *
 * 注意它**不**在 onChange 里 clamp —— 那正是「清空被立刻打断」的成因。
 */
export function DraftNumberInput({ testId, value, min, max, onCommit, disabled, className }: DraftNumberInputProps): ReactNode {
  const [draft, setDraft] = useState<string>(String(value));
  const focused = useRef<boolean>(false);

  // 服务端值变了（保存成功 / 别处改过）就同步回来，但正在输入时不打断用户。
  useEffect(() => {
    if (!focused.current) setDraft(String(value));
  }, [value]);

  const commit = (): void => {
    const next = coerceNumber(draft, min, max, value);
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };

  return (
    <input
      className={className ?? "wb-input wb-input--num"}
      type="number"
      min={min}
      max={max}
      step={1}
      data-testid={testId}
      disabled={disabled}
      value={draft}
      onFocus={() => {
        focused.current = true;
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false;
        commit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
          (event.target as HTMLInputElement).blur();
        } else if (event.key === "Escape") {
          event.preventDefault();
          setDraft(String(value));
          (event.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

export interface DraftTextInputProps {
  testId: string;
  value: string;
  /** 提交回调。只在文本与服务端现值不同时触发。 */
  onCommit: (next: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  /** 多行（如请求头）。 */
  multiline?: boolean;
  rows?: number;
}

/**
 * 文本输入：草稿态 + 失焦/回车提交。
 *
 * 关键点：**onChange 绝不提交**。proxy 这类字段后端会做 URL 校验，
 * 逐字符提交必然在第一个字符上就失败并把输入框清空。
 */
export function DraftTextInput({ testId, value, onCommit, placeholder, disabled, className, multiline, rows }: DraftTextInputProps): ReactNode {
  const [draft, setDraft] = useState<string>(value);
  const focused = useRef<boolean>(false);

  useEffect(() => {
    if (!focused.current) setDraft(value);
  }, [value]);

  const commit = (): void => {
    if (draft !== value) onCommit(draft);
  };

  if (multiline) {
    return (
      <textarea
        className={className ?? "wb-textarea"}
        rows={rows ?? 4}
        spellCheck={false}
        data-testid={testId}
        disabled={disabled}
        placeholder={placeholder}
        value={draft}
        onFocus={() => {
          focused.current = true;
        }}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          focused.current = false;
          commit();
        }}
      />
    );
  }

  return (
    <input
      className={className ?? "wb-input"}
      data-testid={testId}
      disabled={disabled}
      placeholder={placeholder}
      value={draft}
      onFocus={() => {
        focused.current = true;
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false;
        commit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
          (event.target as HTMLInputElement).blur();
        } else if (event.key === "Escape") {
          event.preventDefault();
          setDraft(value);
          (event.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}
