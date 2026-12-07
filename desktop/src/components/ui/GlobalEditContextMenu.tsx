/**
 * GlobalEditContextMenu.tsx —— 全站输入框与文本选区右键编辑菜单（D17.4 / 方案 B）。
 * ---------------------------------------------------------------------------
 * Electron 未开启原生编辑右键菜单；本组件在顶层统一监听右键：
 *   1. 可编辑文本控件（input / textarea / contenteditable）在捕获阶段接管，
 *      防止外层列表 ContextMenu 吞掉输入框自身的剪切/复制/粘贴/全选；
 *   2. 非可编辑区若有选中文本且未被外层 Radix ContextMenu 拦截，提供「复制」。
 *
 * 视觉 100% 复用 context-menu.css 的 `.wb-menu__content` / `.wb-menu__item`
 * 与 tokens.css 语义变量；剪贴板读写优先走 preload `shell.copyText` /
 * `shell.readText`，在无壳环境下静默退回 `navigator.clipboard`。
 */
import { CheckSquare, ClipboardPaste, Copy, Scissors } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { t, type I18nKey } from "../../i18n";
import { getDesktopShell } from "../../system/shell-bridge";
import { Icon } from "./Icon";
import {
  buildEditMenuEntries,
  clampMenuPosition,
  isTextEditableInputType,
  type EditMenuCommandId,
  type EditMenuEntryDescriptor,
  type EditMenuItemDescriptor,
} from "./edit-context-menu";

type EditableElement = HTMLInputElement | HTMLTextAreaElement | HTMLElement;

interface EditableSnapshot {
  kind: "editable";
  target: EditableElement;
  isContentEditable: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  range: Range | null;
  selectedText: string;
  value: string;
  disabled: boolean;
  readOnly: boolean;
  isPassword: boolean;
}

interface SelectionSnapshot {
  kind: "selection";
  selectedText: string;
}

type TargetSnapshot = EditableSnapshot | SelectionSnapshot;

interface OpenMenuState {
  snapshot: TargetSnapshot;
  clientX: number;
  clientY: number;
  canPasteClipboard: boolean;
}

const MENU_LABEL_KEYS: Record<EditMenuCommandId, I18nKey> = {
  "edit.cut": "menu.edit.cut",
  "edit.copy": "menu.edit.copy",
  "edit.paste": "menu.edit.paste",
  "edit.selectAll": "menu.edit.selectAll",
};

const MENU_ICONS = {
  "edit.cut": Scissors,
  "edit.copy": Copy,
  "edit.paste": ClipboardPaste,
  "edit.selectAll": CheckSquare,
} as const;

function isInputOrTextarea(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
}

function findEditableTarget(rawTarget: EventTarget | null): EditableElement | null {
  if (!(rawTarget instanceof Element)) return null;
  const candidate = rawTarget.closest("input, textarea, [contenteditable]");
  if (!candidate) return null;
  if (candidate instanceof HTMLTextAreaElement) return candidate;
  if (candidate instanceof HTMLInputElement) {
    return isTextEditableInputType(candidate.type) ? candidate : null;
  }
  if (candidate instanceof HTMLElement && candidate.isContentEditable) {
    return candidate;
  }
  return null;
}

function readEditableSelection(target: EditableElement): {
  selectionStart: number | null;
  selectionEnd: number | null;
  range: Range | null;
  selectedText: string;
  value: string;
} {
  if (isInputOrTextarea(target)) {
    const value = target.value ?? "";
    let start: number | null = null;
    let end: number | null = null;
    try {
      start = target.selectionStart;
      end = target.selectionEnd;
    } catch {
      start = null;
      end = null;
    }
    let selectedText = "";
    if (start !== null && end !== null && end > start) {
      selectedText = value.slice(start, end);
    } else {
      selectedText = window.getSelection()?.toString() ?? "";
    }
    return { selectionStart: start, selectionEnd: end, range: null, selectedText, value };
  }

  const sel = window.getSelection();
  const selectedText = sel ? sel.toString() : "";
  const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
  const value = target.textContent ?? "";
  return { selectionStart: null, selectionEnd: null, range, selectedText, value };
}

function captureEditableSnapshot(target: EditableElement): EditableSnapshot {
  const { selectionStart, selectionEnd, range, selectedText, value } = readEditableSelection(target);
  const disabled = isInputOrTextarea(target) ? target.disabled : false;
  const readOnly = isInputOrTextarea(target) ? target.readOnly : false;
  const isPassword = target instanceof HTMLInputElement && target.type.toLowerCase() === "password";
  return {
    kind: "editable",
    target,
    isContentEditable: !isInputOrTextarea(target),
    selectionStart,
    selectionEnd,
    range,
    selectedText,
    value,
    disabled,
    readOnly,
    isPassword,
  };
}

function restoreEditableFocusAndSelection(snapshot: EditableSnapshot): void {
  const { target, isContentEditable, selectionStart, selectionEnd, range } = snapshot;
  if (!target.isConnected) return;
  try {
    target.focus({ preventScroll: true });
  } catch {
    /* ignore */
  }
  if (!isContentEditable && isInputOrTextarea(target)) {
    if (selectionStart !== null && selectionEnd !== null) {
      try {
        target.setSelectionRange(selectionStart, selectionEnd);
      } catch {
        /* number/email 等类型不支持 setSelectionRange */
      }
    }
    return;
  }
  if (range) {
    const sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
}

function setNativeInputValueAndDispatch(
  target: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
): void {
  const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) {
    setter.call(target, nextValue);
  } else {
    target.value = nextValue;
  }
  target.dispatchEvent(new Event("input", { bubbles: true }));
}

function replaceEditableSelection(snapshot: EditableSnapshot, replacement: string): void {
  const { target, isContentEditable, selectionStart, selectionEnd } = snapshot;
  if (!target.isConnected) return;
  restoreEditableFocusAndSelection(snapshot);

  const beforeValue = isInputOrTextarea(target) ? target.value : (target.textContent ?? "");
  let insertedByExecCommand = false;
  try {
    insertedByExecCommand = document.execCommand("insertText", false, replacement);
  } catch {
    insertedByExecCommand = false;
  }

  if (isContentEditable) {
    if (!insertedByExecCommand) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const textNode = document.createTextNode(replacement);
        range.insertNode(textNode);
        range.setStartAfter(textNode);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        target.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    return;
  }

  if (!isInputOrTextarea(target)) return;

  // 若 execCommand 已正确修改值，保留原生撤销栈与 React onChange。
  if (insertedByExecCommand && (target.value !== beforeValue || replacement === "")) {
    return;
  }

  const start = selectionStart ?? beforeValue.length;
  const end = selectionEnd ?? beforeValue.length;
  const nextValue = beforeValue.slice(0, start) + replacement + beforeValue.slice(end);
  setNativeInputValueAndDispatch(target, nextValue);
  const caret = start + replacement.length;
  try {
    target.setSelectionRange(caret, caret);
  } catch {
    /* ignore */
  }
}

async function writeClipboardText(text: string): Promise<boolean> {
  if (!text) return false;
  const shell = getDesktopShell();
  if (shell?.copyText) {
    try {
      const result = await shell.copyText(text);
      if (result?.ok) return true;
    } catch {
      /* fall through to navigator.clipboard */
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function readClipboardText(): Promise<string> {
  const shell = getDesktopShell();
  if (shell?.readText) {
    try {
      const result = await shell.readText();
      if (result?.ok) return String(result.text ?? "");
    } catch {
      /* fall through */
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    try {
      return (await navigator.clipboard.readText()) ?? "";
    } catch {
      return "";
    }
  }
  return "";
}

export function GlobalEditContextMenu(): ReactNode {
  const [menu, setMenu] = useState<OpenMenuState | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [highlightedId, setHighlightedId] = useState<EditMenuCommandId | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const openSeqRef = useRef(0);

  const closeMenu = useCallback(() => {
    setMenu(null);
    setHighlightedId(null);
  }, []);

  const entries: EditMenuEntryDescriptor[] = useMemo(() => {
    if (!menu) return [];
    if (menu.snapshot.kind === "selection") {
      return buildEditMenuEntries({
        kind: "selection",
        disabled: false,
        readOnly: true,
        isPassword: false,
        hasSelection: Boolean(menu.snapshot.selectedText),
        hasValue: false,
        canPasteClipboard: false,
      });
    }
    return buildEditMenuEntries({
      kind: "editable",
      disabled: menu.snapshot.disabled,
      readOnly: menu.snapshot.readOnly,
      isPassword: menu.snapshot.isPassword,
      hasSelection: Boolean(menu.snapshot.selectedText),
      hasValue: menu.snapshot.value.length > 0,
      canPasteClipboard: menu.canPasteClipboard,
    });
  }, [menu]);

  const enabledItems = useMemo(
    () =>
      entries.filter(
        (entry): entry is EditMenuItemDescriptor => entry !== "separator" && !entry.disabled,
      ),
    [entries],
  );

  const executeCommand = useCallback(
    async (commandId: EditMenuCommandId, snapshot: TargetSnapshot) => {
      closeMenu();
      if (snapshot.kind === "selection") {
        if (commandId === "edit.copy" && snapshot.selectedText) {
          await writeClipboardText(snapshot.selectedText);
        }
        return;
      }

      if (commandId === "edit.copy") {
        if (!snapshot.isPassword && snapshot.selectedText) {
          await writeClipboardText(snapshot.selectedText);
        }
        restoreEditableFocusAndSelection(snapshot);
        return;
      }

      if (commandId === "edit.cut") {
        if (!snapshot.disabled && !snapshot.readOnly && !snapshot.isPassword && snapshot.selectedText) {
          await writeClipboardText(snapshot.selectedText);
          replaceEditableSelection(snapshot, "");
        }
        return;
      }

      if (commandId === "edit.paste") {
        if (!snapshot.disabled && !snapshot.readOnly) {
          const text = await readClipboardText();
          if (text.length > 0) {
            replaceEditableSelection(snapshot, text);
          } else {
            restoreEditableFocusAndSelection(snapshot);
          }
        }
        return;
      }

      if (commandId === "edit.selectAll") {
        restoreEditableFocusAndSelection(snapshot);
        if (!snapshot.isContentEditable && isInputOrTextarea(snapshot.target)) {
          try {
            snapshot.target.select();
          } catch {
            /* ignore */
          }
        } else {
          try {
            document.execCommand("selectAll");
          } catch {
            /* ignore */
          }
        }
      }
    },
    [closeMenu],
  );

  // 监听全局右键事件：可编辑控件走捕获阶段，普通选区走冒泡阶段并尊重 defaultPrevented。
  useEffect(() => {
    const onEditableContextMenu = (event: MouseEvent): void => {
      const editable = findEditableTarget(event.target);
      if (!editable) return;

      event.preventDefault();
      event.stopPropagation();

      try {
        editable.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }

      const snapshot = captureEditableSnapshot(editable);
      const seq = ++openSeqRef.current;
      const canEdit = !snapshot.disabled && !snapshot.readOnly;
      setMenu({
        snapshot,
        clientX: event.clientX,
        clientY: event.clientY,
        canPasteClipboard: canEdit,
      });
      setHighlightedId(null);

      // 仅在 Electron 原生读剪贴板桥可用时探测空剪贴板以禁用「粘贴」，不触发浏览器权限弹窗。
      const readShellText = getDesktopShell()?.readText;
      if (canEdit && readShellText) {
        void readShellText()
          .then((res) => {
            if (openSeqRef.current !== seq) return;
            const hasText = Boolean(res?.ok && typeof res.text === "string" && res.text.length > 0);
            setMenu((current) =>
              current && current.snapshot === snapshot
                ? { ...current, canPasteClipboard: hasText }
                : current,
            );
          })
          .catch(() => undefined);
      }
    };

    const onSelectionContextMenu = (event: MouseEvent): void => {
      if (event.defaultPrevented) return;
      if (findEditableTarget(event.target)) return;
      const selectedText = window.getSelection()?.toString() ?? "";
      if (!selectedText) return;

      event.preventDefault();
      openSeqRef.current += 1;
      setMenu({
        snapshot: { kind: "selection", selectedText },
        clientX: event.clientX,
        clientY: event.clientY,
        canPasteClipboard: false,
      });
      setHighlightedId(null);
    };

    document.addEventListener("contextmenu", onEditableContextMenu, true);
    document.addEventListener("contextmenu", onSelectionContextMenu, false);
    return () => {
      document.removeEventListener("contextmenu", onEditableContextMenu, true);
      document.removeEventListener("contextmenu", onSelectionContextMenu, false);
    };
  }, []);

  // 打开后测量菜单尺寸并钳制到视口内。
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    setPosition(
      clampMenuPosition(
        menu.clientX,
        menu.clientY,
        rect.width || 208,
        rect.height || 140,
        window.innerWidth,
        window.innerHeight,
      ),
    );
  }, [menu, entries.length]);

  // 点击菜单外部 / Esc / 窗口失焦 / 滚动 / 缩放时关闭，并处理方向键导航。
  useEffect(() => {
    if (!menu) return undefined;

    const onPointerDownOutside = (event: PointerEvent): void => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) {
        return;
      }
      closeMenu();
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const snap = menu.snapshot;
        closeMenu();
        if (snap.kind === "editable") restoreEditableFocusAndSelection(snap);
        return;
      }
      if (!enabledItems.length) return;

      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const currentIndex = highlightedId
          ? enabledItems.findIndex((item) => item.id === highlightedId)
          : -1;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex =
          currentIndex < 0
            ? delta > 0
              ? 0
              : enabledItems.length - 1
            : (currentIndex + delta + enabledItems.length) % enabledItems.length;
        setHighlightedId(enabledItems[nextIndex].id);
        return;
      }

      if (event.key === "Enter" && highlightedId) {
        const hit = enabledItems.find((item) => item.id === highlightedId);
        if (hit) {
          event.preventDefault();
          event.stopPropagation();
          void executeCommand(hit.id, menu.snapshot);
        }
      }
    };

    const onDismiss = (): void => closeMenu();

    document.addEventListener("pointerdown", onPointerDownOutside, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("resize", onDismiss);
    window.addEventListener("scroll", onDismiss, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDownOutside, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("resize", onDismiss);
      window.removeEventListener("scroll", onDismiss, true);
    };
  }, [menu, enabledItems, highlightedId, closeMenu, executeCommand]);

  // 阻止菜单上的 pointerdown 冒泡到 Radix Dialog 的 DismissableLayer 导致意外关闭弹窗。
  useEffect(() => {
    const el = menuRef.current;
    if (!el || !menu) return undefined;
    const stopPointer = (event: PointerEvent): void => {
      event.stopPropagation();
    };
    el.addEventListener("pointerdown", stopPointer);
    return () => {
      el.removeEventListener("pointerdown", stopPointer);
    };
  }, [menu]);

  if (!menu || entries.length === 0 || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      className="wb-menu__content wb-edit-menu"
      data-testid="wb-edit-context-menu"
      data-instant="true"
      data-state="open"
      style={{ left: position.left + "px", top: position.top + "px" }}
      onMouseDown={(event) => {
        // 保持输入控件焦点与选区，避免点击菜单项时失焦。
        event.preventDefault();
        event.stopPropagation();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="wb-menu__group">
        {entries.map((entry, index) => {
          if (entry === "separator") {
            return <div className="wb-menu__sep" role="separator" key={"edit-sep-" + index} />;
          }
          const IconComponent = MENU_ICONS[entry.id];
          const isHighlighted = !entry.disabled && highlightedId === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              role="menuitem"
              className="wb-menu__item wb-edit-menu__item"
              data-menu-item={entry.id}
              data-disabled={entry.disabled ? "true" : undefined}
              data-highlighted={isHighlighted ? "true" : undefined}
              disabled={entry.disabled}
              onMouseEnter={() => {
                if (!entry.disabled) setHighlightedId(entry.id);
              }}
              onMouseLeave={() => {
                if (highlightedId === entry.id) setHighlightedId(null);
              }}
              onClick={(event) => {
                event.stopPropagation();
                if (entry.disabled) return;
                void executeCommand(entry.id, menu.snapshot);
              }}
            >
              <span className="wb-menu__icon" aria-hidden="true">
                <Icon icon={IconComponent} size={14} />
              </span>
              <span className="wb-menu__label">{t(MENU_LABEL_KEYS[entry.id])}</span>
              <span className="wb-menu__shortcut tnum" aria-hidden="true">
                {entry.shortcut}
              </span>
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
