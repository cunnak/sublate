/**
 * engine.ts —— Keymap 引擎：解析、冲突检测、JSON schema 校验与事件分发。
 * ---------------------------------------------------------------------------
 * 纯函数为主（不碰 DOM 全局），只有 `attachKeymapListener` 一处挂 window 事件。
 * 这样 e2e 的 unit-checks 可以直接 import 本模块做断言，不需要起 Electron。
 *
 * 权威依据：docs/plan-desktop-pro-redesign.md §3.6（schema）与 D7（焦点隔离 / 冲突标红）。
 */
import type { I18nKey } from "../i18n";
import {
  bindingFromEvent,
  bindingIdentity,
  bindingSortKey,
  isAllowedWhileTyping,
  isFocusIsolated,
  normalizeBinding,
  shouldPreventDefault,
  type KeyEventLike,
} from "./keys";
import {
  DEFAULT_PRESET_ID,
  KEYMAP_COMMANDS,
  KEYMAP_COMMAND_IDS,
  PRESET_IDS,
  findCommand,
  isPresetId,
  presetBindings,
  type KeymapCommand,
  type KeymapScope,
  type PresetBindings,
  type PresetId,
} from "./presets";

/* ========================================================================== *
 * 覆盖（overrides）与解析
 * ========================================================================== */

/** 用户覆盖：命令 ID → 组合键。空串表示"这条命令被用户解除绑定"。 */
export type KeymapOverrides = Record<string, string>;

export interface KeymapConfig {
  preset: PresetId;
  overrides: KeymapOverrides;
}

/** 出厂默认：premiere + 无覆盖。 */
export function defaultKeymapConfig(): KeymapConfig {
  return { preset: DEFAULT_PRESET_ID, overrides: {} };
}

/**
 * 把方案表与用户覆盖合并成最终映射。
 *
 * 三条规则：
 *   - 只认识 `KEYMAP_COMMAND_IDS` 里的命令；未知 ID 的覆盖被丢弃（旧版本 JSON
 *     导入时不能带进幽灵命令）；
 *   - 覆盖值先规范化，无法解析就沿用方案原值（坏数据不静默"解绑"功能）；
 *   - 显式 `""` 是合法覆盖，表示用户主动解绑，映射里写空串。
 */
export function resolveBindings(config: KeymapConfig): PresetBindings {
  const base = presetBindings(config.preset);
  const out: PresetBindings = {};
  for (const id of KEYMAP_COMMAND_IDS) out[id] = base[id] ?? "";
  for (const [id, raw] of Object.entries(config.overrides ?? {})) {
    if (!(id in out)) continue;
    const value = String(raw ?? "");
    if (!value.trim()) {
      out[id] = "";
      continue;
    }
    const normalized = normalizeBinding(value);
    if (normalized) out[id] = normalized;
  }
  return out;
}

/** 反查：某组合键当前绑给了哪条命令（同作用域内最多一条）。 */
export function commandForBinding(
  bindings: PresetBindings,
  binding: string,
  scope?: KeymapScope,
): string | null {
  const identity = bindingIdentity(binding);
  if (!identity) return null;
  for (const command of KEYMAP_COMMANDS) {
    if (scope && command.scope !== scope) continue;
    if (bindingIdentity(bindings[command.id] ?? "") === identity) return command.id;
  }
  return null;
}

/* ========================================================================== *
 * 冲突检测
 * ========================================================================== */

export interface KeymapConflict {
  /** 两个冲突命令 ID，按 displayOrder 排序，保证报告稳定。 */
  commandIds: [string, string];
  /** 冲突的组合键（规范形态）。 */
  binding: string;
  /** 冲突所在作用域（两条命令必然同域，否则不算冲突）。 */
  scope: KeymapScope;
  /** 便于 UI 直接渲染的两条动作名键。 */
  labelKeys: [I18nKey, I18nKey];
}

export interface ConflictReport {
  /** 全部冲突，按 (作用域, 组合键) 稳定排序。 */
  conflicts: KeymapConflict[];
  /** 命令 ID → 与之冲突的其它命令 ID 列表；UI 标红直接查这张表。 */
  byCommand: Map<string, string[]>;
}

/**
 * 同上下文冲突检测（D7：同一作用域内一个键只允许一条命令）。
 *
 * 返回冲突命令 ID 与索引表。跨作用域**不算冲突**：`S` 在 `timeline` 上是磁吸，
 * 将来字幕台上也可能绑 `S`，两者不会同时消费同一个事件（作用域由当前工作区决定）。
 */
export function detectConflicts(bindings: PresetBindings): ConflictReport {
  const buckets = new Map<string, string[]>();
  for (const command of KEYMAP_COMMANDS) {
    const identity = bindingIdentity(bindings[command.id] ?? "");
    if (!identity) continue;
    const bucketKey = command.scope + "\u0000" + identity;
    const list = buckets.get(bucketKey);
    if (list) list.push(command.id);
    else buckets.set(bucketKey, [command.id]);
  }

  const conflicts: KeymapConflict[] = [];
  const byCommand = new Map<string, string[]>();

  const ordered = Array.from(buckets.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [bucketKey, ids] of ordered) {
    if (ids.length < 2) continue;
    const [scopeText, identity] = bucketKey.split("\u0000");
    const scope = scopeText as KeymapScope;
    const binding = normalizeBinding(bindings[ids[0]]);
    const sortedIds = ids.slice().sort();
    for (let i = 0; i < sortedIds.length; i += 1) {
      for (let j = i + 1; j < sortedIds.length; j += 1) {
        const first = sortedIds[i];
        const second = sortedIds[j];
        const firstCommand = findCommand(first);
        const secondCommand = findCommand(second);
        if (!firstCommand || !secondCommand) continue;
        conflicts.push({
          commandIds: [first, second],
          binding: binding || identity,
          scope,
          labelKeys: [firstCommand.labelKey, secondCommand.labelKey],
        });
      }
    }
    for (const id of sortedIds) {
      const others = sortedIds.filter((other) => other !== id);
      const existing = byCommand.get(id) ?? [];
      byCommand.set(id, Array.from(new Set([...existing, ...others])).sort());
    }
  }

  conflicts.sort((a, b) => bindingSortKey(a.binding).localeCompare(bindingSortKey(b.binding)));
  return { conflicts, byCommand };
}

/** 重绑前的预检：把 `commandId` 改成 `binding` 后会与哪些命令撞车。 */
export function conflictsForBinding(
  bindings: PresetBindings,
  commandId: string,
  binding: string,
): string[] {
  const identity = bindingIdentity(binding);
  if (!identity) return [];
  const target = findCommand(commandId);
  if (!target) return [];
  const hits: string[] = [];
  for (const command of KEYMAP_COMMANDS) {
    if (command.id === commandId) continue;
    if (command.scope !== target.scope) continue;
    if (bindingIdentity(bindings[command.id] ?? "") === identity) hits.push(command.id);
  }
  return hits.sort();
}

/**
 * 执行一次重绑，返回新映射。
 *
 * `replaceConflicts=true` 时把冲突命令解绑（写空串覆盖），这正对应设置面板里
 * 用户点「确认覆盖」那一步——**覆盖是解绑对方，不是两条命令挂同一个键**，
 * 否则冲突会一直存在、每次按键行为都取决于遍历顺序。
 */
export function applyRebind(
  bindings: PresetBindings,
  commandId: string,
  binding: string,
  replaceConflicts: boolean,
): PresetBindings {
  const next: PresetBindings = { ...bindings };
  const normalized = normalizeBinding(binding);
  next[commandId] = normalized;
  if (!normalized || !replaceConflicts) return next;
  for (const other of conflictsForBinding(bindings, commandId, normalized)) {
    next[other] = "";
  }
  return next;
}

/**
 * 把最终映射折回"相对某套方案的覆盖集"，用于持久化到 `custom_keymaps`。
 *
 * 只存与方案原值不同的条目：这样换方案时用户的真实意图（"我把分割改成了 X"）
 * 会跟着走，而没动过的键永远跟随方案更新。
 */
export function overridesFromBindings(preset: PresetId, bindings: PresetBindings): KeymapOverrides {
  const base = presetBindings(preset);
  const out: KeymapOverrides = {};
  for (const id of KEYMAP_COMMAND_IDS) {
    const current = normalizeBinding(bindings[id] ?? "");
    const original = normalizeBinding(base[id] ?? "");
    if (current !== original) out[id] = current;
  }
  return out;
}

/* ========================================================================== *
 * JSON 导入 / 导出（schema `wb-keymap-v1`）
 * ========================================================================== */

export const KEYMAP_SCHEMA = "wb-keymap-v1" as const;

export interface KeymapDocument {
  schema: typeof KEYMAP_SCHEMA;
  basePreset: PresetId;
  overrides: KeymapOverrides;
}

export interface KeymapParseOk {
  ok: true;
  document: KeymapDocument;
  /** 非致命的提示（例如未知命令 ID 被忽略的条数），UI 可展示为警告。 */
  warnings: string[];
}

export interface KeymapParseFailure {
  ok: false;
  /** 面向用户的错误说明（调用方用 t() 包一层键名）。 */
  reasonKey: I18nKey;
  /** 具体细节（命令 ID、字段名），拼进错误提示里便于用户自己修 JSON。 */
  detail: string;
}

export type KeymapParseResult = KeymapParseOk | KeymapParseFailure;

/** 导出成可直接写盘的 JSON 文本（2 空格缩进，便于用户手改）。 */
export function exportKeymapDocument(config: KeymapConfig): string {
  const document: KeymapDocument = {
    schema: KEYMAP_SCHEMA,
    basePreset: config.preset,
    overrides: { ...config.overrides },
  };
  return JSON.stringify(document, null, 2);
}

function fail(reasonKey: I18nKey, detail: string): KeymapParseFailure {
  return { ok: false, reasonKey, detail };
}

/**
 * 解析并校验导入的 JSON。
 *
 * 校验面（任务书 §3.6 + D7）：
 *   - 顶层必须是对象，`schema` 必须逐字等于 `wb-keymap-v1`（其它版本一律拒绝，
 *     不做"猜版本、尽量认"的兼容——认错了会把用户的旧键位悄悄改掉）；
 *   - `basePreset` 必须是三套方案之一；
 *   - `overrides` 必须是「字符串 → 字符串」的对象；
 *   - 每个键必须是已知命令 ID、每个值必须能规范化成合法组合键；
 *   - 解析后必须**无同上下文冲突**，否则拒绝并指出冲突的命令（导入一份自相矛盾的
 *     键位等于把用户推进"按了没反应"的黑箱，不如直接让他先改好）。
 */
export function parseKeymapDocument(input: string): KeymapParseResult {
  const text = String(input ?? "").trim();
  if (!text) return fail("keymap.error.json.empty", "");

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return fail("keymap.error.json.syntax", error instanceof Error ? error.message : String(error));
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fail("keymap.error.json.shape", "root");
  }
  const record = raw as Record<string, unknown>;

  if (record.schema !== KEYMAP_SCHEMA) {
    return fail("keymap.error.json.schema", String(record.schema ?? "<missing>"));
  }
  if (!isPresetId(record.basePreset)) {
    return fail("keymap.error.json.preset", String(record.basePreset ?? "<missing>"));
  }
  const rawOverrides = record.overrides;
  if (!rawOverrides || typeof rawOverrides !== "object" || Array.isArray(rawOverrides)) {
    return fail("keymap.error.json.overrides", "overrides");
  }

  const warnings: string[] = [];
  const overrides: KeymapOverrides = {};
  for (const [key, value] of Object.entries(rawOverrides as Record<string, unknown>)) {
    if (!findCommand(key)) {
      warnings.push("unknown-command:" + key);
      continue;
    }
    if (typeof value !== "string") {
      return fail("keymap.error.json.binding", key);
    }
    const trimmed = value.trim();
    if (!trimmed) {
      overrides[key] = "";
      continue;
    }
    const normalized = normalizeBinding(trimmed);
    if (!normalized) return fail("keymap.error.json.binding", key + "=" + trimmed);
    overrides[key] = normalized;
  }

  const config: KeymapConfig = { preset: record.basePreset, overrides };
  const report = detectConflicts(resolveBindings(config));
  if (report.conflicts.length) {
    const detail = report.conflicts
      .map((conflict) => conflict.binding + " (" + conflict.commandIds.join(" ↔ ") + ")")
      .join("; ");
    return fail("keymap.error.json.conflict", detail);
  }

  return { ok: true, document: { schema: KEYMAP_SCHEMA, basePreset: config.preset, overrides }, warnings };
}

/**
 * 从 `app.desktop_prefs` 返回的 `keymap_preset` + `custom_keymaps` 还原配置。
 *
 * 后端把 `custom_keymaps` 存成 `JsonObject`，形状是 `{ [presetId]: overrides }`
 * （每套方案各留一份覆盖），所以这里按当前方案取自己那一份；老数据里直接是平铺
 * overrides 的形状也认——两种形状都读得出来，但写回只用后者那种规范形状。
 */
export function configFromPrefs(
  presetValue: unknown,
  customKeymaps: unknown,
): KeymapConfig {
  const preset: PresetId = isPresetId(presetValue) ? presetValue : DEFAULT_PRESET_ID;
  const source = customKeymaps && typeof customKeymaps === "object" && !Array.isArray(customKeymaps)
    ? (customKeymaps as Record<string, unknown>)
    : {};
  const nested = source[preset];
  const candidate = nested && typeof nested === "object" && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : source;
  const overrides: KeymapOverrides = {};
  for (const [id, value] of Object.entries(candidate)) {
    if (!findCommand(id)) continue;
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) {
      overrides[id] = "";
      continue;
    }
    const normalized = normalizeBinding(trimmed);
    if (normalized) overrides[id] = normalized;
  }
  return { preset, overrides };
}

/** 写回 `custom_keymaps` 的形状：三套方案各保留自己的覆盖，切回去键位不丢。 */
export function customKeymapsPayload(
  all: Partial<Record<PresetId, KeymapOverrides>>,
): Record<string, KeymapOverrides> {
  const out: Record<string, KeymapOverrides> = {};
  for (const preset of PRESET_IDS) {
    const overrides = all[preset];
    if (overrides && Object.keys(overrides).length) out[preset] = { ...overrides };
  }
  return out;
}

/* ========================================================================== *
 * 事件分发
 * ========================================================================== */

export interface KeymapDispatchInput {
  /** 规范化后的事件组合键。 */
  binding: string;
  /** 当前焦点是否位于文本输入态（由 keys.isFocusIsolated 给出）。 */
  focusIsolated: boolean;
  /** 当前工作区作用域；`global` 之外的作用域只在对应阶段生效。 */
  activeScopes: KeymapScope[];
}

export interface KeymapDispatchResult {
  /** 命中的命令 ID；没命中为 null。 */
  commandId: string | null;
  /** 是否被焦点隔离挡下（UI 可用它做"为什么不响应"的提示）。 */
  blockedByFocus: boolean;
  /** 是否应当 preventDefault。 */
  preventDefault: boolean;
}

/**
 * 单次按键的分发决策（纯函数，便于单测）。
 *
 * 作用域优先级：`global` 永远在，其余按 `activeScopes` 顺序匹配。
 * 命中即停——同一组合键在两个不同作用域各有一条命令时，取先命中的那个作用域，
 * 顺序由调用方按"离焦点越近越优先"给出（例如字幕台先 subtitle 再 global）。
 */
export function dispatchKey(
  bindings: PresetBindings,
  input: KeymapDispatchInput,
): KeymapDispatchResult {
  const identity = bindingIdentity(input.binding);
  if (!identity) return { commandId: null, blockedByFocus: false, preventDefault: false };

  if (input.focusIsolated && !isAllowedWhileTyping(input.binding)) {
    return { commandId: null, blockedByFocus: true, preventDefault: false };
  }

  const scopes = input.activeScopes.length ? input.activeScopes : (["global"] as KeymapScope[]);
  for (const scope of scopes) {
    const hit = commandForBinding(bindings, input.binding, scope);
    if (hit) {
      return {
        commandId: hit,
        blockedByFocus: false,
        preventDefault: shouldPreventDefault(input.binding),
      };
    }
  }
  return { commandId: null, blockedByFocus: false, preventDefault: false };
}

export type KeymapHandler = (command: KeymapCommand, binding: string) => void;

export interface AttachKeymapOptions {
  /** 取当前生效的映射（每次按键现取，避免闭包拿到旧映射）。 */
  getBindings: () => PresetBindings;
  /** 当前工作区作用域（跨阶段切换时由外壳现算）。 */
  getActiveScopes: () => KeymapScope[];
  /** 命中回调。 */
  onCommand: KeymapHandler;
  /**
   * 事件源；默认 window。
   * 挂在 window 的 **capture** 阶段：焦点在 Dockview 面板里时事件不会冒到 document，
   * 但捕获阶段一定能先拿到，且我们能在组件自己处理之前拦掉 `Ctrl+S` 之类。
   */
  target?: EventTarget | null;
  /** 焦点隔离判定注入（e2e 可替换成假实现）。 */
  isIsolated?: (event: KeyboardEvent) => boolean;
}

/**
 * 挂载全局键盘监听，返回卸载函数。
 *
 * 两个细节：
 *   - 用 **capture** 阶段且 `passive: false`，才能可靠 `preventDefault`；
 *   - `document.activeElement` 在 Portal 场景下比 `event.target` 更可信，
 *     两者任一命中文本输入态就屏蔽（见 keys.isFocusIsolated）。
 */
/** 模态弹窗选择器：弹窗打开期间拦截背景快捷键穿透（Escape 由弹窗自身监听处理）。 */
export const MODAL_DIALOG_SELECTOR =
  '[role="dialog"][aria-modal="true"], [data-radix-dialog-content], [role="alertdialog"]';

export function isModalDialogOpen(doc?: Document | null): boolean {
  const target = doc ?? (typeof document !== "undefined" ? document : null);
  if (!target || typeof target.querySelector !== "function") return false;
  try {
    return Boolean(target.querySelector(MODAL_DIALOG_SELECTOR));
  } catch {
    return false;
  }
}

export function attachKeymapListener(options: AttachKeymapOptions): () => void {
  const source: EventTarget | null = options.target ?? (typeof window !== "undefined" ? window : null);
  if (!source) return () => undefined;

  const listener = (raw: Event): void => {
    const event = raw as KeyboardEvent;
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (isModalDialogOpen()) return;
    const binding = bindingFromEvent(event as KeyEventLike);
    if (!binding) return;

    const focusIsolated = options.isIsolated
      ? options.isIsolated(event)
      : isFocusIsolated({
          target: event.target,
          activeElement: typeof document !== "undefined" ? document.activeElement : null,
        });

    const result = dispatchKey(options.getBindings(), {
      binding,
      focusIsolated,
      activeScopes: options.getActiveScopes(),
    });
    if (!result.commandId) return;
    // `global.commandPalette` 由 `useCommandPaletteHotkey` 那条固定入口**独占**：
    // 两边都注册在 window 的 capture 阶段，同一次按键会被各处理一遍，各自 toggle
    // 就成了"一开一关 = 按了没反应"。这里只放行事件，不再二次分发。
    const command = findCommand(result.commandId);
    if (!command) return;
    if (result.preventDefault) {
      event.preventDefault();
      event.stopPropagation();
    }
    options.onCommand(command, binding);
  };

  source.addEventListener("keydown", listener as EventListener, { capture: true });
  return () => {
    source.removeEventListener("keydown", listener as EventListener, { capture: true });
  };
}

/**
 * 阶段 → 生效作用域。离焦点越近的排前面（同键冲突时先命中的胜出）。
 *
 * 「字幕行作用域」在下面被排到 `global` 之前：字幕台上用户按 `Delete` 的意图是
 * 删字幕行，不是删时间轴片段。任务中心 / 导出队列没有独立热键，只保留 `global`。
 */
const STAGE_SCOPE_ORDER: Record<string, KeymapScope[]> = {
  capture: ["transport", "global", "workspace"],
  library: ["transport", "library", "global", "workspace"],
  subtitle: ["transport", "subtitle", "timeline", "global", "workspace"],
  summary: ["transport", "global", "workspace"],
  clip: ["transport", "timeline", "global", "workspace"],
  merge: ["transport", "timeline", "queue", "global", "workspace"],
  // 历史 `publish` 阶段已并入总结台（D17.1）：不再保留独立发布阶段的键位映射。
  // 旧 #/publish 会先归一为 summary，再按 summary 的作用域解析。
};

export function scopesForStage(stage: string): KeymapScope[] {
  return STAGE_SCOPE_ORDER[stage] ?? ["transport", "global", "workspace"];
}

/* ========================================================================== *
 * 给 UI 用的派生视图
 * ========================================================================== */

export interface KeymapRow {
  command: KeymapCommand;
  binding: string;
  /** 与它冲突的其它命令 ID。 */
  conflictsWith: string[];
  /** 是否有用户覆盖（与方案原值不同）。 */
  overridden: boolean;
}

/** 设置面板的表格行：按作用域分组，冲突与覆盖状态一并算好。 */
export function buildKeymapRows(config: KeymapConfig): KeymapRow[] {
  const bindings = resolveBindings(config);
  const report = detectConflicts(bindings);
  const base = presetBindings(config.preset);
  return KEYMAP_COMMANDS.map((command) => ({
    command,
    binding: bindings[command.id] ?? "",
    conflictsWith: report.byCommand.get(command.id) ?? [],
    overridden: normalizeBinding(bindings[command.id] ?? "") !== normalizeBinding(base[command.id] ?? ""),
  }));
}

/** 命令面板/右键角标用：某条命令当前生效的组合键（未绑定返回空串）。 */
export function bindingFor(bindings: PresetBindings, commandId: string): string {
  return normalizeBinding(bindings[commandId] ?? "");
}
