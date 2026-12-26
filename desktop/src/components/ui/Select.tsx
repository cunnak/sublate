import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, ChevronUp } from "lucide-react";

import { t } from "../../i18n";
import { Icon } from "./Icon";

const EMPTY_SENTINEL = "__wb_select_empty__";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  /** 触发器的原生提示：长选项被省略号截断时靠它兜住完整文本。 */
  title?: string;
  id?: string;
  name?: string;
  ariaLabel?: string;
  triggerTestId?: string;
  contentTestId?: string;
  className?: string;
  contentClassName?: string;
}

/**
 * Radix Select 封装：替代原生下拉控件，支持键盘导航与类型筛选。
 * 选项悬停/高亮使用 --panel-3 表面，并强制语义 cursor:pointer（见 controls.css）。
 *
 * 空串哨兵：Radix 明令禁止 <Select.Item value="">，但业务上「跟随全局 / 自动检测 /
 * 原文 / 默认样式」都必须用空串当值。所以空串只在本组件边界内换成私有哨兵，
 * 对外（value / defaultValue / onValueChange）永远是业务空串。
 */
export function Select({
  value,
  defaultValue,
  onValueChange,
  options,
  placeholder = t("common.selectPlaceholder"),
  disabled = false,
  title,
  id,
  name,
  ariaLabel,
  triggerTestId,
  contentTestId,
  className,
  contentClassName,
}: SelectProps) {
  const hasEmptyOption = options.some((option) => option.value === "");
  /** 根节点只在「确有空串选项」时编码，避免给无空串选项的下拉塞进幽灵哨兵。 */
  const encodeRoot = (raw: string | undefined): string | undefined =>
    raw === "" && hasEmptyOption ? EMPTY_SENTINEL : raw;
  const encodeItem = (raw: string): string => (raw === "" ? EMPTY_SENTINEL : raw);

  return (
    <SelectPrimitive.Root
      value={encodeRoot(value)}
      defaultValue={encodeRoot(defaultValue)}
      onValueChange={
        onValueChange
          ? (next: string) => onValueChange(next === EMPTY_SENTINEL ? "" : next)
          : undefined
      }
      disabled={disabled}
      name={name}
    >
      <SelectPrimitive.Trigger
        id={id}
        className={["wb-select__trigger", className].filter(Boolean).join(" ")}
        aria-label={ariaLabel}
        title={title ?? (options.find((item) => item.value === value)?.label || undefined)}
        data-testid={triggerTestId}
      >
        <span className="wb-select__value">
          <SelectPrimitive.Value placeholder={placeholder} />
        </span>
        <SelectPrimitive.Icon asChild>
          <Icon icon={ChevronDown} size={14} className="wb-select__icon" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>

      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          className={["wb-select__content", contentClassName].filter(Boolean).join(" ")}
          position="popper"
          sideOffset={6}
          data-testid={contentTestId}
        >
          <SelectPrimitive.ScrollUpButton className="wb-select__scroll">
            <Icon icon={ChevronUp} size={14} />
          </SelectPrimitive.ScrollUpButton>
          <SelectPrimitive.Viewport className="wb-select__viewport">
            {options.map((option) => (
              <SelectPrimitive.Item
                key={encodeItem(option.value)}
                value={encodeItem(option.value)}
                disabled={option.disabled}
                className="wb-select__item"
              >
                <SelectPrimitive.ItemIndicator className="wb-select__item-indicator">
                  <Icon icon={Check} size={12} />
                </SelectPrimitive.ItemIndicator>
                <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
              </SelectPrimitive.Item>
            ))}
          </SelectPrimitive.Viewport>
          <SelectPrimitive.ScrollDownButton className="wb-select__scroll">
            <Icon icon={ChevronDown} size={14} />
          </SelectPrimitive.ScrollDownButton>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}
