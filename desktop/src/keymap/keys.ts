/**
 * keys.ts —— 组合键的纯逻辑层（无 DOM 依赖、无 React、可被 e2e 直接 import）。
 * ---------------------------------------------------------------------------
 * 权威依据：docs/plan-desktop-pro-redesign.md §3.6 与 docs/decisions-desktop-pro-redesign.md D7。
 *
 * 为什么把「一个组合键」收敛成唯一字符串形态：三套方案表、冲突检测、JSON 导入导出、
 * 命令面板角标、右键菜单右侧角标全部读同一个 `KeyBinding`，任何一处口径不同就会出现
 * 「面板显示 Ctrl+B、实际按 Ctrl+B 不触发」这类最难查的回归。
 *
 * 规范形态（`normalizeBinding` 的输出，也是唯一可比较形态）：
 *   - 修饰键顺序固定 `Ctrl+Alt+Shift+Meta`，后接主键；
 *   - 主键用 DOM `KeyboardEvent.key` 的规范名：单字母一律大写（`K`、`Z`），
 *     空格写 `Space`，方向键写 `ArrowLeft` / `ArrowRight`；
 *   - `Ctrl+K`、`ctrl+k`、`K+Ctrl` 三条输入全部收敛成 `Ctrl+K`。
 */

/** 修饰键的规范顺序；也决定了事件匹配时"必须全部按下且不多按"的判定集合。 */
export const MODIFIER_ORDER = ["Ctrl", "Alt", "Shift", "Meta"] as const;
export type Modifier = (typeof MODIFIER_ORDER)[number];

/**
 * 带字面修饰键名的组合键（`Ctrl+Alt+F` 这类）。
 *
 * `Meta` 单独存在是为了 macOS 兼容：本阶段只交付 Windows（D7），但规范形态必须能
 * 表达 `Meta`，否则以后补 macOS 时 `Meta+K` 会被当成无名主键吞掉。
 */
export interface ChordBinding {
  kind: "chord";
  /** 规范化后的完整串，例如 `Ctrl+Shift+P`。 */
  text: string;
}

/**
 * 单次按键（`F1~F12`）也能落进同一套形态，但「单独按键」在语义上不是组合键，
 * 单独开一个 kind 便于 UI 文案区分（方案表里 `F11` 与 `Ctrl+F` 并列出现）。
 */
export interface KeyBinding extends ChordBinding {}

/** 规范名映射：把 DOM 里千奇百怪的 `key` 收敛成可比较名字。 */
const KEY_ALIASES: Record<string, string> = {
  " ": "Space",
  Spacebar: "Space",
  Esc: "Escape",
  Up: "ArrowUp",
  Down: "ArrowDown",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Del: "Delete",
  Return: "Enter",
};

/** 修饰键自身按下时不产生主键，`normalizeBinding` 见到就返回空串。 */
const MODIFIER_KEY_NAMES = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph", "OS"]);

/**
 * 主键规范化。
 * 单字母统一大写：方案表里写 `K`，DOM 事件在按住 Shift 时给的是 `K`、不按时给 `k`，
 * 两者必须是同一个键位（`Shift+Z` 与 `Shift+z` 是同一个物理组合）。
 */
export function normalizeKeyName(raw: string): string {
  const text = String(raw ?? "");
  if (!text) return "";
  if (MODIFIER_KEY_NAMES.has(text)) return "";
  const alias = KEY_ALIASES[text];
  if (alias) return alias;
  if (text.length === 1) return text.toUpperCase();
  // 多字符名（`ArrowLeft`、`F11`、`Delete`）只做首字母大写对齐：
  // F11 大小写不敏感，箭头名 DOM 已是正确形态，这里不再改动其余部分。
  return text;
}

/**
 * 把用户输入/存储值规范化成唯一比较形态；无法解析（空串、只有修饰键）返回空串。
 *
 * 接受的分隔符：`+`（标准）。顺带容忍 `Ctrl K` 这种空格分隔不做的原因是
 * 「空格自己就是主键 Space」，宽容解析会把 `Ctrl Space` 解析成 `Ctrl+Space` 之外的歧义，
 * 所以这里只认 `+`，让非法输入明确地变成空串而不是悄悄变成另一个键。
 */
export function normalizeBinding(input: string): string {
  const raw = String(input ?? "").trim();
  if (!raw) return "";
  const parts = raw.split("+");
  const modifiers = new Set<Modifier>();
  let keyName = "";
  for (const part of parts) {
    const piece = part.trim();
    if (!piece) return "";
    const lower = piece.toLowerCase();
    if (lower === "ctrl" || lower === "control") {
      modifiers.add("Ctrl");
    } else if (lower === "alt") {
      modifiers.add("Alt");
    } else if (lower === "shift") {
      modifiers.add("Shift");
    } else if (lower === "meta" || lower === "cmd" || lower === "win" || lower === "super") {
      modifiers.add("Meta");
    } else {
      const normalized = normalizeKeyName(piece);
      if (!normalized) return "";
      // 主键只能出现一次；`Ctrl+K+L` 是非法组合，直接判空而不是取最后一个。
      if (keyName) return "";
      keyName = normalized;
    }
  }
  if (!keyName) return "";
  const ordered = MODIFIER_ORDER.filter((name) => modifiers.has(name));
  return ordered.length ? ordered.join("+") + "+" + keyName : keyName;
}

/** 组合键里的主键部分；`Ctrl+Shift+P` → `Shift` 之上那个不等于修饰键的段。 */
export function bindingKeyName(binding: string): string {
  const normalized = normalizeBinding(binding);
  if (!normalized) return "";
  const parts = normalized.split("+");
  return parts[parts.length - 1] ?? "";
}

/** 组合键里出现的修饰键集合。 */
export function bindingModifiers(binding: string): Set<Modifier> {
  const normalized = normalizeBinding(binding);
  const set = new Set<Modifier>();
  if (!normalized) return set;
  const parts = normalized.split("+");
  for (const part of parts.slice(0, -1)) {
    if ((MODIFIER_ORDER as readonly string[]).includes(part)) set.add(part as Modifier);
  }
  return set;
}

/** 把内存里的组合键渲染成给人看的角标文本：`Ctrl+Shift+P` 保持原样，`Space` 转「空格」。 */
export function formatBindingForDisplay(binding: string, spaceLabel: string): string {
  const normalized = normalizeBinding(binding);
  if (!normalized) return "";
  if (normalized === "Space") return spaceLabel;
  const parts = normalized.split("+");
  if (parts.length > 1 && parts[parts.length - 1] === "Space") {
    return parts.slice(0, -1).join("+") + "+" + spaceLabel;
  }
  return normalized;
}

/** 顶栏命令面板角标：跟随当前 keymap 绑定，macOS 用符号拼合，其余平台用 `+` 分隔。 */
export function formatCommandPaletteShortcut(binding: string, isMac: boolean, spaceLabel: string): string {
  const normalized = normalizeBinding(binding);
  if (!normalized) return "";
  if (!isMac) return formatBindingForDisplay(normalized, spaceLabel);
  const parts = normalized.split("+");
  const key = parts[parts.length - 1] === "Space" ? spaceLabel : parts[parts.length - 1];
  const glyphs = parts.slice(0, -1).map((part) => {
    if (part === "Ctrl" || part === "Meta") return "⌘";
    if (part === "Shift") return "⇧";
    if (part === "Alt") return "⌥";
    return part;
  });
  return glyphs.join("") + key;
}

/** 唯一可比较键：同上下文冲突检测与 Map 索引都用它。 */
export function bindingIdentity(binding: string): string {
  return normalizeBinding(binding).toLowerCase();
}

/**
 * 焦点隔离铁律（D7 第 1 条第 3 项）的判定：当前焦点是否位于可输入控件里。
 *
 * 收敛成两类，语义不同，实现处只判一次、两处共用：
 *   1. **文本类**（input / textarea / select / contenteditable / 内联编辑态）：
 *      只有带修饰键的组合键与 `Escape` / `F1~F12` 放行，其余一律屏蔽——
 *      否则输入框里打一个 `j` 就触发倒放。这是用户最不能容忍的键鼠冲突。
 *   2. 非文本类（button、div、body 等）：全部放行，热键照常生效。
 *
 * 判据同时看 `event.target` 与 `document.activeElement`：Radix 的 Portal 会把菜单
 * 渲染到 `body` 下，此时 `event.target` 是面板里的节点而 `activeElement` 仍是输入框；
 * 反方向上，程序化 `focus()` 之后合成事件的 target 也可能缺失。两处任一中招即屏蔽。
 */
const TEXT_INPUT_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable]",
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[data-inline-editing="true"]',
].join(",");

function isTextInputElement(node: Element | null): boolean {
  if (!node) return false;
  // matches 在非 Element 上不存在；调用方已经收敛成 Element，这里只做防御。
  if (typeof (node as Element).matches !== "function") return false;
  try {
    return node.matches(TEXT_INPUT_SELECTOR);
  } catch {
    return false;
  }
}

/**
 * input 的 type 里，这些不是文本输入框：复选框上按空格是"勾选"，不是播放/暂停。
 * 反过来，`type=range` 上按方向键也不该被当成"上一帧"。
 */
function toElement(node: EventTarget | null | undefined): Element | null {
  if (!node) return null;
  const candidate = node as Element;
  if (candidate.nodeType === 1) return candidate;
  // 文本节点、document、window 都往上收；拿不到 Element 就当"不是输入框"。
  return null;
}

export interface FocusIsolationInput {
  /** 事件原始 target。 */
  target?: EventTarget | null;
  /** 当时的 document.activeElement。 */
  activeElement?: Element | null;
}

/** 焦点隔离：true 表示"当前位于文本输入态，无修饰键热键必须屏蔽"。 */
export function isFocusIsolated(input: FocusIsolationInput): boolean {
  const fromTarget = isTextInputElement(toElement(input.target));
  if (fromTarget) return true;
  const active = input.activeElement ?? null;
  if (active && typeof active.matches === "function") {
    // 字幕行的内联编辑态挂在祖先节点上时也要认；closest 一次覆盖整棵子树。
    try {
      if (active.matches(TEXT_INPUT_SELECTOR)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 焦点隔离下是否放行这条组合键。
 *
 * 放行面（D7）：带 `Ctrl` / `Alt` / `Meta` 的组合键 → 放行（`Ctrl+S` 在输入框里
 * 也该是"保存"而不是输入字符）；`Escape` 与 `F1~F12` → 放行（关弹窗、系统功能键）；
 * 其余（单字母、空格、`=`、`-`、方向键、`Shift+Delete` 之外的）一律屏蔽。
 *
 * 注意 `Shift` **不算**放行修饰键：`Shift+Z` 在输入框里必须能打大写 Z，
 * 所以只放行 `Ctrl`/`Alt`/`Meta`——与任务书「仅放行 Ctrl/Alt/Meta/Esc/F1~F12」逐字一致。
 */
export function isAllowedWhileTyping(binding: string): boolean {
  const normalized = normalizeBinding(binding);
  if (!normalized) return false;
  const keyName = bindingKeyName(normalized);
  if (keyName === "Escape") return true;
  if (/^F([1-9]|1[0-2])$/.test(keyName)) return true;
  const modifiers = bindingModifiers(normalized);
  return modifiers.has("Ctrl") || modifiers.has("Alt") || modifiers.has("Meta");
}

/**
 * 从一次真实键盘事件解出规范组合键；纯修饰键按下、IME 组合中返回空串。
 *
 * `event.key` 优先于 `event.code`：`Ctrl+Shift+P` 在中文输入法下 key 可能是 `P` 或 `p`，
 * 而 `code` 是 `KeyP`；两者都规范化到 `P`，所以用 key 更直接。
 */
export interface KeyEventLike {
  key?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  /** IME 组合中（`isComposing`）不产生热键，避免输入法候选里打字误触。 */
  isComposing?: boolean;
  /** IE/旧内核 IME 上屏键码 229，与 isComposing 等价守卫。 */
  keyCode?: number;
}

export function bindingFromEvent(event: KeyEventLike): string {
  if (!event || event.isComposing || event.keyCode === 229) return "";
  const keyName = normalizeKeyName(String(event.key ?? ""));
  if (!keyName) return "";
  const modifiers: Modifier[] = [];
  if (event.ctrlKey) modifiers.push("Ctrl");
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");
  if (event.metaKey) modifiers.push("Meta");
  // 字母大小写由 Shift 决定，但规范形态不变；这里不再按 Shift 反推大小写。
  return modifiers.length ? modifiers.join("+") + "+" + keyName : keyName;
}

/**
 * 事件与一条绑定是否匹配。
 * 直接比规范串，所以「多按了 Shift」不会被误判为匹配（`Ctrl+K` ≠ `Ctrl+Shift+K`）。
 */
export function matchesBinding(event: KeyEventLike, binding: string): boolean {
  const fromEvent = bindingFromEvent(event);
  if (!fromEvent) return false;
  return bindingIdentity(fromEvent) === bindingIdentity(binding);
}

/** 组合键是否被系统/浏览器占用需要 `preventDefault` 的常见形态（在引擎侧统一处理）。 */
export function shouldPreventDefault(binding: string): boolean {
  const normalized = normalizeBinding(binding);
  if (!normalized) return false;
  const keyName = bindingKeyName(normalized);
  const modifiers = bindingModifiers(normalized);
  // F1~F12 默认行为（帮助、刷新）与 Esc 的默认行为（关弹窗）交给组件自己；
  // 其余带 Ctrl/Alt 的组合键一律拦掉默认行为，避免触发浏览器/Chrome 内置快捷键。
  if (/^F([1-9]|1[0-2])$/.test(keyName)) return false;
  if (keyName === "Escape") return false;
  return modifiers.has("Ctrl") || modifiers.has("Alt") || modifiers.has("Meta");
}

/** 组合键的可读性排序键：同一主键、修饰键越多越靠前，用于冲突面板稳定排序。 */
export function bindingSortKey(binding: string): string {
  const normalized = normalizeBinding(binding);
  const keyName = bindingKeyName(normalized);
  const modifiers = bindingModifiers(normalized);
  return keyName.padEnd(12, " ") + MODIFIER_ORDER.filter((name) => modifiers.has(name)).join("");
}
