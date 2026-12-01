import { Select, type SelectProps } from "./Select";

export type ComboboxProps = SelectProps;

/**
 * M1 的 Combobox 复用 Radix Select 的 typeahead（输入首字母跳转）与键盘导航；
 * 后续需要输入过滤时可在同一 API 上替换为 Popover + Command 组合。
 */
export function Combobox(props: ComboboxProps) {
  return <Select {...props} />;
}
