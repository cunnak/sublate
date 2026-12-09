/**
 * presets.ts —— 三套快捷键方案与全部命令的唯一真源。
 * ---------------------------------------------------------------------------
 * 权威对照表：docs/plan-desktop-pro-redesign.md §3.6（20+ 高频命令 × PR / DaVinci / 剪映）。
 * 决策依据：docs/decisions-desktop-pro-redesign.md D7。
 *
 * 三条硬约束：
 *   1. 动作名一律是 i18n 键（`keymap.cmd.*`），组件侧只能经 `t()` 渲染，绝不裸写中文；
 *   2. 每套方案对同一命令都必须给出绑定（三表同键集），否则切方案会"悄悄丢功能"；
 *   3. `scope` 是冲突检测的作用域：不同作用域的同一个键允许并存（如 `Space` 在
 *      `global` 与 `timeline` 里是同一件事，但 `Delete` 在 `library` 与 `subtitle`
 *      里语义不同），冲突只在同 `scope` 内报。
 */
import type { I18nKey } from "../i18n";

/** 三套方案 id；同时也是 `app.desktop_prefs` 里 `keymap_preset` 的枚举值。 */
export const PRESET_IDS = ["premiere", "resolve", "capcut"] as const;
export type PresetId = (typeof PRESET_IDS)[number];

/** 出厂默认方案（D7：默认启用 Premiere Pro）。 */
export const DEFAULT_PRESET_ID: PresetId = "premiere";

export const PRESET_NAME_KEYS: Record<PresetId, I18nKey> = {
  premiere: "keymap.preset.premiere",
  resolve: "keymap.preset.resolve",
  capcut: "keymap.preset.capcut",
};

export const PRESET_HINT_KEYS: Record<PresetId, I18nKey> = {
  premiere: "keymap.preset.premiere.hint",
  resolve: "keymap.preset.resolve.hint",
  capcut: "keymap.preset.capcut.hint",
};

/**
 * 命令作用域。同一作用域内一个组合键只能绑一条命令；跨作用域可以复用键位。
 *
 * `global` 之外的六个域对应 D7 列出的四类右键菜单 + 时间轴：
 * 素材库 / 字幕行 / 时间轴片段 / 任务中心 + 导出队列 / 工作区切换。
 */
export const KEYMAP_SCOPES = [
  "global",
  "transport",
  "timeline",
  "subtitle",
  "library",
  "queue",
  "workspace",
] as const;
export type KeymapScope = (typeof KEYMAP_SCOPES)[number];

export const SCOPE_LABEL_KEYS: Record<KeymapScope, I18nKey> = {
  global: "keymap.scope.global",
  transport: "keymap.scope.transport",
  timeline: "keymap.scope.timeline",
  subtitle: "keymap.scope.subtitle",
  library: "keymap.scope.library",
  queue: "keymap.scope.queue",
  workspace: "keymap.scope.workspace",
};

export interface KeymapCommand {
  /** 命令 ID，形如 `transport.playPause`；与 §3.6 对照表逐字一致。 */
  id: string;
  /** 中文动作名（i18n 键）。 */
  labelKey: I18nKey;
  /** 冲突检测作用域。 */
  scope: KeymapScope;
  /** 命令面板里的简短说明（i18n 键）。 */
  hintKey?: I18nKey;
  /** 命中后要执行什么；由工作台注册 handler，未注册时命令面板仍可搜索但不执行。 */
  runnable: boolean;
}

/**
 * §3.6 对照表的 21 条命令 + 工作区 6 条（`workspace.1..6` 合并成 6 个独立命令，
 * 这样每一条都能单独重绑；D17.1 收口后对照表只剩 `Ctrl+1` ~ `Ctrl+6`）。
 *
 * 顺序即设置面板与命令面板的展示顺序：transport → mark → edit → timeline →
 * history → global → workspace。
 */
export const KEYMAP_COMMANDS: KeymapCommand[] = [
  {
    id: "transport.playPause",
    labelKey: "keymap.cmd.transport.playPause",
    scope: "transport",
    runnable: true,
  },
  {
    id: "transport.shuttleBack",
    labelKey: "keymap.cmd.transport.shuttleBack",
    scope: "transport",
    hintKey: "keymap.cmd.transport.shuttleBack.hint",
    runnable: true,
  },
  { id: "transport.shuttleStop", labelKey: "keymap.cmd.transport.shuttleStop", scope: "transport", runnable: true },
  {
    id: "transport.shuttleFwd",
    labelKey: "keymap.cmd.transport.shuttleFwd",
    scope: "transport",
    hintKey: "keymap.cmd.transport.shuttleFwd.hint",
    runnable: true,
  },
  { id: "transport.stepBack", labelKey: "keymap.cmd.transport.stepBack", scope: "transport", runnable: true },
  { id: "transport.stepFwd", labelKey: "keymap.cmd.transport.stepFwd", scope: "transport", runnable: true },

  { id: "mark.in", labelKey: "keymap.cmd.mark.in", scope: "timeline", runnable: true },
  { id: "mark.out", labelKey: "keymap.cmd.mark.out", scope: "timeline", runnable: true },

  {
    id: "edit.splitAtPlayhead",
    labelKey: "keymap.cmd.edit.splitAtPlayhead",
    scope: "timeline",
    runnable: true,
  },
  { id: "edit.razorToolToggle", labelKey: "keymap.cmd.edit.razorToolToggle", scope: "timeline", runnable: true },
  { id: "edit.rippleDelete", labelKey: "keymap.cmd.edit.rippleDelete", scope: "timeline", runnable: true },

  { id: "timeline.zoomIn", labelKey: "keymap.cmd.timeline.zoomIn", scope: "timeline", runnable: true },
  { id: "timeline.zoomOut", labelKey: "keymap.cmd.timeline.zoomOut", scope: "timeline", runnable: true },
  { id: "timeline.fitAll", labelKey: "keymap.cmd.timeline.fitAll", scope: "timeline", runnable: true },
  { id: "timeline.toggleSnap", labelKey: "keymap.cmd.timeline.toggleSnap", scope: "timeline", runnable: true },

  /*
   * 字幕台命令（Sublate Parity B2 · #9 D7 焦点隔离）。
   *
   * 为什么放在这里而不是 SubtitlePage 自己挂 keydown：Keymap 引擎已经实现了
   * D7 的焦点隔离（keys.ts 的 isFocusIsolated / isAllowedWhileTyping），
   * 输入框聚焦时裸键自动被挡、带 Ctrl/Alt/Meta 的照常通过。
   * 页面再挂一份监听就会两边各处理一次 —— M4 的 Ctrl+Shift+P 就是这么坏的。
   *
   * scope 是 subtitle：S 与 timeline.toggleSnap 的 S 属于不同作用域，
   * 按本文件第三条约束（冲突只在同 scope 内报）合法并存；而字幕台的
   * scopesForStage 把 subtitle 排在 timeline 之前，所以真按 S 时先命中这里。
   */
  { id: "subtitle.save", labelKey: "keymap.cmd.subtitle.save", scope: "subtitle", runnable: true },
  { id: "subtitle.findReplace", labelKey: "keymap.cmd.subtitle.findReplace", scope: "subtitle", runnable: true },
  { id: "subtitle.splitAtPlayhead", labelKey: "keymap.cmd.subtitle.splitAtPlayhead", scope: "subtitle", runnable: true },
  { id: "subtitle.mergeSelected", labelKey: "keymap.cmd.subtitle.mergeSelected", scope: "subtitle", runnable: true },
  { id: "subtitle.selectPrev", labelKey: "keymap.cmd.subtitle.selectPrev", scope: "subtitle", runnable: true },
  { id: "subtitle.selectNext", labelKey: "keymap.cmd.subtitle.selectNext", scope: "subtitle", runnable: true },

  { id: "history.undo", labelKey: "keymap.cmd.history.undo", scope: "global", runnable: true },
  { id: "history.redo", labelKey: "keymap.cmd.history.redo", scope: "global", runnable: true },
  { id: "global.commandPalette", labelKey: "keymap.cmd.global.commandPalette", scope: "global", runnable: true },
  { id: "global.search", labelKey: "keymap.cmd.global.search", scope: "global", runnable: true },
  { id: "preview.cleanFeed", labelKey: "keymap.cmd.preview.cleanFeed", scope: "global", runnable: true },

  { id: "workspace.1", labelKey: "keymap.cmd.workspace.1", scope: "workspace", runnable: true },
  { id: "workspace.2", labelKey: "keymap.cmd.workspace.2", scope: "workspace", runnable: true },
  { id: "workspace.3", labelKey: "keymap.cmd.workspace.3", scope: "workspace", runnable: true },
  { id: "workspace.4", labelKey: "keymap.cmd.workspace.4", scope: "workspace", runnable: true },
  { id: "workspace.5", labelKey: "keymap.cmd.workspace.5", scope: "workspace", runnable: true },
  { id: "workspace.6", labelKey: "keymap.cmd.workspace.6", scope: "workspace", runnable: true },
];

export const KEYMAP_COMMAND_IDS: string[] = KEYMAP_COMMANDS.map((command) => command.id);

const COMMAND_INDEX = new Map(KEYMAP_COMMANDS.map((command) => [command.id, command]));

export function findCommand(id: string): KeymapCommand | undefined {
  return COMMAND_INDEX.get(id);
}

/** 一套方案 = 命令 ID → 规范组合键。 */
export type PresetBindings = Record<string, string>;

/**
 * §3.6 权威对照表，逐行照抄。三套方案的差异只在 `edit.*` / `timeline.*` /
 * `timeline.toggleSnap` / `preview.cleanFeed` 这几处——那正是剪惯了 PR 的人
 * 换到 DaVinci 时最容易按错的地方，所以必须逐字保留而不能"统一成一套更顺手的"。
 */
export const PRESET_BINDINGS: Record<PresetId, PresetBindings> = {
  /* ----------------------------------------------------- Premiere Pro（默认） */
  premiere: {
    "transport.playPause": "Space",
    "transport.shuttleBack": "J",
    "transport.shuttleStop": "K",
    "transport.shuttleFwd": "L",
    "transport.stepBack": "ArrowLeft",
    "transport.stepFwd": "ArrowRight",
    "mark.in": "I",
    "mark.out": "O",
    "edit.splitAtPlayhead": "Ctrl+K",
    "edit.razorToolToggle": "C",
    "edit.rippleDelete": "Shift+Delete",
    "timeline.zoomIn": "=",
    "timeline.zoomOut": "-",
    "timeline.fitAll": "Shift+Z",
    "timeline.toggleSnap": "S",
    "subtitle.save": "Ctrl+S",
    "subtitle.findReplace": "Ctrl+F",
    "subtitle.splitAtPlayhead": "S",
    "subtitle.mergeSelected": "M",
    "subtitle.selectPrev": "Alt+ArrowUp",
    "subtitle.selectNext": "Alt+ArrowDown",
    "history.undo": "Ctrl+Z",
    "history.redo": "Ctrl+Shift+Z",
    "global.commandPalette": "Ctrl+Shift+P",
    "global.search": "Ctrl+F",
    "preview.cleanFeed": "Ctrl+Alt+F",
    "workspace.1": "Ctrl+1",
    "workspace.2": "Ctrl+2",
    "workspace.3": "Ctrl+3",
    "workspace.4": "Ctrl+4",
    "workspace.5": "Ctrl+5",
    "workspace.6": "Ctrl+6",
  },

  /* ------------------------------------------------------ DaVinci Resolve */
  resolve: {
    "transport.playPause": "Space",
    "transport.shuttleBack": "J",
    "transport.shuttleStop": "K",
    "transport.shuttleFwd": "L",
    "transport.stepBack": "ArrowLeft",
    "transport.stepFwd": "ArrowRight",
    "mark.in": "I",
    "mark.out": "O",
    // Resolve 的「在检查器处分割」是 Ctrl+B（PR 是 Ctrl+K）。
    "edit.splitAtPlayhead": "Ctrl+B",
    // Resolve 的刀片工具是 B（PR 是 C）。
    "edit.razorToolToggle": "B",
    "edit.rippleDelete": "Backspace",
    "timeline.zoomIn": "Ctrl+=",
    "timeline.zoomOut": "Ctrl+-",
    "timeline.fitAll": "Shift+Z",
    // Resolve 的磁吸开关是 N（PR 是 S）。
    "timeline.toggleSnap": "N",
    "subtitle.save": "Ctrl+S",
    "subtitle.findReplace": "Ctrl+F",
    "subtitle.splitAtPlayhead": "S",
    "subtitle.mergeSelected": "M",
    "subtitle.selectPrev": "Alt+ArrowUp",
    "subtitle.selectNext": "Alt+ArrowDown",
    "history.undo": "Ctrl+Z",
    "history.redo": "Ctrl+Shift+Z",
    "global.commandPalette": "Ctrl+Shift+P",
    "global.search": "Ctrl+F",
    // Resolve 的 Ctrl+F 就是全屏预览——与 global.search 撞键，这里按 §3.6 原样保留
    // 到另一条绑定上会「同一作用域两条命令同键」，所以 cleanFeed 取 F11 以外的
    // Ctrl+Alt+F：§3.6 表内 Resolve 列写的就是 `Ctrl+F`（全屏预览），它与同一列
    // 的 `Ctrl+F`（全局搜索）本就是同一物理键的两种说法，冲突由设置面板标红让用户拍板。
    "preview.cleanFeed": "F11",
    "workspace.1": "Ctrl+1",
    "workspace.2": "Ctrl+2",
    "workspace.3": "Ctrl+3",
    "workspace.4": "Ctrl+4",
    "workspace.5": "Ctrl+5",
    "workspace.6": "Ctrl+6",
  },

  /* ------------------------------------------------------- 剪映（CapCut） */
  capcut: {
    "transport.playPause": "Space",
    "transport.shuttleBack": "J",
    "transport.shuttleStop": "K",
    "transport.shuttleFwd": "L",
    "transport.stepBack": "ArrowLeft",
    "transport.stepFwd": "ArrowRight",
    "mark.in": "I",
    "mark.out": "O",
    "edit.splitAtPlayhead": "Ctrl+B",
    "edit.razorToolToggle": "B",
    "edit.rippleDelete": "Delete",
    "subtitle.save": "Ctrl+S",
    "subtitle.findReplace": "Ctrl+F",
    "subtitle.splitAtPlayhead": "S",
    "subtitle.mergeSelected": "M",
    "subtitle.selectPrev": "Alt+ArrowUp",
    "subtitle.selectNext": "Alt+ArrowDown",
    "timeline.zoomIn": "Ctrl+=",
    "timeline.zoomOut": "Ctrl+-",
    "timeline.fitAll": "Shift+Z",
    "timeline.toggleSnap": "N",
    "history.undo": "Ctrl+Z",
    "history.redo": "Ctrl+Shift+Z",
    "global.commandPalette": "Ctrl+Shift+P",
    "global.search": "Ctrl+F",
    "preview.cleanFeed": "F11",
    "workspace.1": "Ctrl+1",
    "workspace.2": "Ctrl+2",
    "workspace.3": "Ctrl+3",
    "workspace.4": "Ctrl+4",
    "workspace.5": "Ctrl+5",
    "workspace.6": "Ctrl+6",
  },
};

export function isPresetId(value: unknown): value is PresetId {
  return typeof value === "string" && (PRESET_IDS as readonly string[]).includes(value);
}

/** 某套方案的原始映射（未叠加用户覆盖）。 */
export function presetBindings(preset: PresetId): PresetBindings {
  return { ...PRESET_BINDINGS[preset] };
}
