/**
 * edit-context-menu.ts —— 输入框与选区右键编辑菜单的纯逻辑计算。
 * ---------------------------------------------------------------------------
 * 独立于 DOM/Electron，便于 Node 端直接单测：
 *   - 识别哪些 HTMLInputElement 类型支持文本编辑菜单；
 *   - 根据控件状态（只读/禁用/密码/选区/剪贴板）生成 Cut/Copy/Paste/SelectAll 条目；
 *   - 计算不超出视口边界的菜单弹出坐标。
 */

export type EditMenuCommandId = "edit.cut" | "edit.copy" | "edit.paste" | "edit.selectAll";

export interface EditMenuItemDescriptor {
  id: EditMenuCommandId;
  shortcut: string;
  disabled: boolean;
}

export type EditMenuEntryDescriptor = EditMenuItemDescriptor | "separator";

export interface EditMenuStateInput {
  kind: "editable" | "selection";
  disabled: boolean;
  readOnly: boolean;
  isPassword: boolean;
  hasSelection: boolean;
  hasValue: boolean;
  canPasteClipboard: boolean;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/** 判断 `<input type="...">` 是否属于可右键剪切/复制/粘贴的文本类输入。 */
export function isTextEditableInputType(type: string | null | undefined): boolean {
  const normalized = String(type ?? "text").trim().toLowerCase() || "text";
  return !NON_TEXT_INPUT_TYPES.has(normalized);
}

/** 构造编辑右键菜单条目（禁用态与分隔线由纯状态决定）。 */
export function buildEditMenuEntries(state: EditMenuStateInput): EditMenuEntryDescriptor[] {
  if (state.kind === "selection") {
    if (!state.hasSelection) return [];
    return [{ id: "edit.copy", shortcut: "Ctrl+C", disabled: false }];
  }

  const canCut = !state.disabled && !state.readOnly && !state.isPassword && state.hasSelection;
  const canCopy = !state.isPassword && state.hasSelection;
  const canPaste = !state.disabled && !state.readOnly && state.canPasteClipboard;
  const canSelectAll = state.hasValue;

  return [
    { id: "edit.cut", shortcut: "Ctrl+X", disabled: !canCut },
    { id: "edit.copy", shortcut: "Ctrl+C", disabled: !canCopy },
    { id: "edit.paste", shortcut: "Ctrl+V", disabled: !canPaste },
    "separator",
    { id: "edit.selectAll", shortcut: "Ctrl+A", disabled: !canSelectAll },
  ];
}

/** 将菜单左上角坐标钳制到视口安全范围内，贴近指针但不裁切出屏。 */
export function clampMenuPosition(
  clientX: number,
  clientY: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = 8,
): { left: number; top: number } {
  const safeW = Math.max(0, viewportWidth - padding * 2);
  const safeH = Math.max(0, viewportHeight - padding * 2);
  const effectiveW = Math.min(menuWidth, safeW);
  const effectiveH = Math.min(menuHeight, safeH);

  let left = clientX;
  let top = clientY;

  if (left + effectiveW > viewportWidth - padding) {
    left = Math.max(padding, clientX - effectiveW);
  }
  if (top + effectiveH > viewportHeight - padding) {
    top = Math.max(padding, clientY - effectiveH);
  }

  left = Math.max(padding, Math.min(left, viewportWidth - effectiveW - padding));
  top = Math.max(padding, Math.min(top, viewportHeight - effectiveH - padding));

  return { left: Math.round(left), top: Math.round(top) };
}
