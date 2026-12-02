import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, ChevronUp } from "lucide-react";

import { t } from "../../i18n";
import { Icon } from "./Icon";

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
 */
export function Select({
  value,
  defaultValue,
  onValueChange,
  options,
  placeholder = t("common.selectPlaceholder"),
  disabled = false,
  id,
  name,
  ariaLabel,
  triggerTestId,
  contentTestId,
  className,
  contentClassName,
}: SelectProps) {
  return (
    <SelectPrimitive.Root
      value={value}
      defaultValue={defaultValue}
      onValueChange={onValueChange}
      disabled={disabled}
      name={name}
    >
      <SelectPrimitive.Trigger
        id={id}
        className={["wb-select__trigger", className].filter(Boolean).join(" ")}
        aria-label={ariaLabel}
        data-testid={triggerTestId}
      >
        <SelectPrimitive.Value placeholder={placeholder} className="wb-select__value" />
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
                key={option.value}
                value={option.value}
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
