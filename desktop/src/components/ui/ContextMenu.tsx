/**
 * ContextMenu.tsx —— 全站右键菜单唯一封装（M4-4 / D7 第 2 条）。
 * ---------------------------------------------------------------------------
 * 基于 `@radix-ui/react-context-menu`（MIT）。三条设计要求全部落在这里，
 * 业务侧只描述「有哪些菜单项」，不再各自实现：
 *
 *   1. **0ms 即时弹出**：Radix 的默认 `data-state` 进场动画会被 motion.css 接管，
 *      本组件给内容节点加 `data-instant="true"`，样式层据此跳过位移动画
 *      （D5 第 4 条：右键菜单展开保持 0ms 即时响应）。
 *   2. **Win11 样式**：11px 圆角、1px 描边、`--panel` 底 + `--shadow-pop`、
 *      行高 30px、左侧 1px 强调条、分组用 1px 分隔线。全部走 tokens.css 语义变量，
 *      组件里零色值字面量（check_colors.py 守着）。
 *   3. **右侧快捷键角标**：`shortcut` 由调用方从 keymap store 现取当前方案的组合键，
 *      本组件只负责排版与 `formatBindingForDisplay` 的「空格」本地化。
 *
 * 降级口径（D14 §14.2）：OS 能力（定位 / 默认播放器 / 复制）由调用方判断
 * `getDesktopShell()` 是否给出方法，拿不到就传 `disabled` 或整项不传——
 * 本组件不猜平台、不静默吞错误。
 */
import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { formatBindingForDisplay } from "../../keymap/keys";
import { Icon } from "./Icon";

export interface ContextMenuItemSpec {
  /** 稳定 id，用于 e2e 定位与 React key。 */
  id: string;
  /** 已翻译的菜单项文案（调用方负责 `t(...)`）。 */
  label: string;
  icon?: LucideIcon;
  /** 当前方案下的组合键（规范形态，如 `Ctrl+K`）；空串表示无角标。 */
  shortcut?: string;
  disabled?: boolean;
  /** 危险动作：文字用 `--danger`，与按钮的 Danger 轮廓同一语义。 */
  danger?: boolean;
  /** 勾选态（归档、吸附这类开关型命令）。 */
  checked?: boolean;
  onSelect?: () => void;
}

/** 分隔线；用字符串标记便于调用方在数组里直接写 `"-"`。 */
export type ContextMenuEntry = ContextMenuItemSpec | "separator";

export interface ContextMenuGroup {
  id: string;
  /** 可选分组标题（只用于列表型菜单，如「已选 3 行」）。 */
  label?: string;
  items: ContextMenuEntry[];
}

/** 把扁平的 items 归一成组；`"-"` 变成分组边界，便于统一渲染分隔线。 */
export function normalizeMenuGroups(
  items: ContextMenuEntry[] | ContextMenuGroup[],
): ContextMenuGroup[] {
  if (!items.length) return [];
  const first = items[0];
  if (typeof first === "object" && first !== null && "items" in first) {
    return items as ContextMenuGroup[];
  }
  return [{ id: "default", items: items as ContextMenuEntry[] }];
}

/** 把组合键渲染成角标文本：`Space` → 「空格」，其余保持 `Ctrl+Shift+P`。 */
export function shortcutText(binding?: string): string {
  if (!binding) return "";
  return formatBindingForDisplay(binding, t("keymap.space"));
}

function MenuRow({ item }: { item: ContextMenuItemSpec }): ReactNode {
  return (
    <ContextMenuPrimitive.Item
      className="wb-menu__item"
      data-menu-item={item.id}
      data-danger={item.danger ? "true" : undefined}
      data-checked={item.checked ? "true" : undefined}
      disabled={item.disabled}
      onSelect={item.onSelect}
    >
      <span className="wb-menu__icon" aria-hidden="true">
        {item.icon ? <Icon icon={item.icon} size={14} /> : null}
      </span>
      <span className="wb-menu__label">{item.label}</span>
      {item.checked ? <span className="wb-menu__check" aria-hidden="true">✓</span> : null}
      {item.shortcut ? (
        <span className="wb-menu__shortcut tnum" aria-hidden="true">
          {shortcutText(item.shortcut)}
        </span>
      ) : null}
    </ContextMenuPrimitive.Item>
  );
}

export interface ContextMenuProps {
  /** 右键触发的区域。 */
  children: ReactNode;
  /** 扁平条目或分组；空数组时渲染空态而不是空菜单。 */
  items: ContextMenuEntry[] | ContextMenuGroup[];
  /** 内容节点额外 class。 */
  className?: string;
  /** e2e 定位用；缺省 `wb-context-menu`。 */
  contentTestId?: string;
  /** 触区域额外属性（如 data-library-id）。 */
  triggerTestId?: string;
  /** 菜单最大宽度（长路径折叠后仍可能超长）。 */
  maxWidth?: number;
  /** 直接以 children 作为触发器（表格行等不能多包一层 div 的场景）。 */
  asChild?: boolean;
}

/**
 * 统一右键菜单。
 *
 * 用 `onContextMenu` 的 `preventDefault` 由 Radix Trigger 自己完成（它是默认行为），
 * 所以业务侧不需要再写一遍；这也是「0ms 即时弹出」的前提——多一层状态管理就会
 * 多一帧。
 */
export function ContextMenu({
  children,
  items,
  className,
  contentTestId = "wb-context-menu",
  triggerTestId,
  maxWidth,
  asChild = false,
}: ContextMenuProps): ReactNode {
  const groups = normalizeMenuGroups(items);
  const isEmpty = groups.every((group) => group.items.filter((entry) => entry !== "separator").length === 0);

  return (
    <ContextMenuPrimitive.Root>
      <ContextMenuPrimitive.Trigger asChild data-testid={triggerTestId}>
        {asChild ? children : <div className={["wb-menu__trigger", className].filter(Boolean).join(" ")}>{children}</div>}
      </ContextMenuPrimitive.Trigger>
      <ContextMenuPrimitive.Portal>
        <ContextMenuPrimitive.Content
          className="wb-menu__content"
          data-instant="true"
          data-testid={contentTestId}
          style={maxWidth ? { maxWidth: maxWidth + "px" } : undefined}
          // Win11 从指针位置弹出，不做锚点位移；这里只保留极短的透明度过渡（0ms 位移）。
          sideOffset={2}
          collisionPadding={8}
        >
          {isEmpty ? (
            <div className="wb-menu__empty">{t("menu.empty.title")}</div>
          ) : (
            groups.map((group, groupIndex) => {
              const entries = group.items;
              return (
                <div className="wb-menu__group" key={group.id} data-menu-group={group.id}>
                  {groupIndex > 0 ? <div className="wb-menu__sep" role="separator" /> : null}
                  {group.label ? <div className="wb-menu__group-label">{group.label}</div> : null}
                  {entries.map((entry, index) => {
                    if (entry === "separator") {
                      return <div className="wb-menu__sep" role="separator" key={group.id + "-sep-" + index} />;
                    }
                    return <MenuRow item={entry} key={entry.id} />;
                  })}
                </div>
              );
            })
          )}
        </ContextMenuPrimitive.Content>
      </ContextMenuPrimitive.Portal>
    </ContextMenuPrimitive.Root>
  );
}

/**
 * 需要自己包一层触发器的场景（例如表格行已经用了 `ContextMenu` 又会嵌套在
 * 其它 Radix 原语里）——直接导出原语，避免再造第二套封装。
 */
export const ContextMenuPrimitiveExports = {
  Root: ContextMenuPrimitive.Root,
  Trigger: ContextMenuPrimitive.Trigger,
  Content: ContextMenuPrimitive.Content,
  Item: ContextMenuPrimitive.Item,
  Separator: ContextMenuPrimitive.Separator,
};
