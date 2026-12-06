/**
 * CommandPalette.tsx —— 全局命令面板（M4-5 / D7 第 4 条 / R-03）。
 * ---------------------------------------------------------------------------
 * `Ctrl+Shift+P` 呼出（这条键位本身来自 Keymap 方案表，所以三套方案都是同一个键）、
 * `Esc` 退出（含输入框内）；模糊搜索四类条目，键盘上下 + 回车执行：
 *
 *   1. **命令**：`KEYMAP_COMMANDS` 全量，右侧角标是当前方案的组合键；
 *   2. **6 阶段工作区**：跳转阶段（等价点顶栏 Tab；另保留「前往发布（总结台）」直达总结台发布视图）；
 *   3. **已入库项目**：取 `useActiveProject()` 的真实 `library.list` 结果；
 *   4. **布局预设**：应用预设（出厂三套 + 自定义）。
 *
 * 另加一条「打开快捷键设置」——它是 M4-3 的唯一入口之一（另一个是顶栏按钮）。
 *
 * 搜索用自己写的子序列模糊匹配（不引第三方）：命令 ID 与中文动作名同时参与匹配，
 * 中文按连续子串命中、英文按子序列命中，两边命中都算，命中位置越靠前排名越前。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Command, LayoutTemplate, Search, Settings2, CornerDownLeft, X } from "lucide-react";

import type { StageKey, WorkspaceLayoutPreset } from "../../shared/ipc-contract";
import { hasI18nKey, t, useLocale, type I18nKey } from "../i18n";
import { Icon } from "./ui/Icon";
import { bindingFor } from "../keymap/engine";
import { KEYMAP_COMMANDS, SCOPE_LABEL_KEYS } from "../keymap/presets";
import { useKeymap } from "../keymap/store";
import { resolveLayoutName } from "../layout/presets";
import { useActiveProject } from "../workspace/active-project";
import { STAGES } from "../workspace/stages";

export type PaletteGroup = "commands" | "stages" | "projects" | "layouts" | "settings";

export interface PaletteEntry {
  /** 全局唯一 id，用于 React key 与测试定位。 */
  id: string;
  group: PaletteGroup;
  /** 主标题（已翻译）。 */
  title: string;
  /** 副标题/分组说明（已翻译）。 */
  subtitle: string;
  /** 右侧角标（当前方案的组合键；无则为空串）。 */
  shortcut: string;
  /** 搜索用的额外关键词（命令 ID、阶段 key 等，保持 ASCII 便于英文输入）。 */
  keywords: string;
  onRun: () => void;
}

/**
 * 子序列模糊匹配：`pattern` 的字符按顺序出现在 `text` 里即命中。
 * 连续命中给更高分；不区分大小写。
 */
export function fuzzyScore(text: string, pattern: string): number {
  if (!pattern) return 1;
  const haystack = text.toLowerCase();
  const needle = pattern.toLowerCase();
  // 中文/短词直接子串命中优先（"字幕" 在 "字幕台" 里是连续的，子序列会给同样分但更慢）
  const direct = haystack.indexOf(needle);
  if (direct >= 0) return 1000 - direct;

  let score = 0;
  let cursor = 0;
  let streak = 0;
  for (const char of needle) {
    const found = haystack.indexOf(char, cursor);
    if (found < 0) return 0;
    streak = found === cursor ? streak + 1 : 0;
    score += 10 + streak * 6 - Math.min(found, 20);
    cursor = found + 1;
  }
  return Math.max(1, score);
}

/** 在一条条目上跑模糊匹配；标题、副标题、关键词任一中招都算。 */
export function scorePaletteEntry(entry: PaletteEntry, query: string): number {
  const needle = query.trim();
  if (!needle) return 1;
  return Math.max(
    fuzzyScore(entry.title, needle),
    fuzzyScore(entry.keywords, needle) * 0.8,
    fuzzyScore(entry.subtitle, needle) * 0.5,
  );
}

/** 过滤 + 排序：按分数降序，同分保持原始顺序（稳定，键盘导航可预测）。 */
export function filterPaletteEntries(entries: PaletteEntry[], query: string): PaletteEntry[] {
  const needle = query.trim();
  if (!needle) return entries;
  const scored = entries
    .map((entry, index) => ({ entry, index, score: scorePaletteEntry(entry, needle) }))
    .filter((item) => item.score > 0);
  scored.sort((a, b) => (b.score === a.score ? a.index - b.index : b.score - a.score));
  return scored.map((item) => item.entry);
}

const GROUP_LABEL_KEYS: Record<PaletteGroup, I18nKey> = {
  commands: "palette.group.commands",
  stages: "palette.group.stages",
  projects: "palette.group.projects",
  layouts: "palette.group.layouts",
  settings: "palette.group.settings",
};

const GROUP_ORDER: PaletteGroup[] = ["commands", "stages", "projects", "layouts", "settings"];

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 切阶段。 */
  onStage: (stage: StageKey) => void;
  /** 前往发布（总结台）：发布能力已并入总结台，不再有独立阶段。 */
  onSummaryPublish: () => void;
  /** 应用布局预设。 */
  onLayout: (presetId: string) => void;
  /** 布局预设清单（来自 WorkbenchShell 的 store）。 */
  layouts: WorkspaceLayoutPreset[];
  /** 执行一条 Keymap 命令（交给工作台的命令总线）。 */
  onCommand: (commandId: string) => void;
  /** 打开快捷键设置。 */
  onOpenKeymap: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  onStage,
  onSummaryPublish,
  onLayout,
  layouts,
  onCommand,
  onOpenKeymap,
}: CommandPaletteProps): ReactNode {
  const keymap = useKeymap();
  const activeProject = useActiveProject();
  const [query, setQuery] = useState<string>("");
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // 条目文案全部来自 t()：语言切换后必须重建，否则面板停在旧语言。
  const locale = useLocale();
  const entries = useMemo<PaletteEntry[]>(() => {
    const list: PaletteEntry[] = [];

    for (const command of KEYMAP_COMMANDS) {
      // 动作名走 t()；hintKey 有就作为副标题，没有就用作用域名。
      const title = t(command.labelKey);
      const subtitle = command.hintKey ? t(command.hintKey) : t(SCOPE_LABEL_KEYS[command.scope]);
      list.push({
        id: "cmd:" + command.id,
        group: "commands",
        title,
        subtitle,
        shortcut: bindingFor(keymap.bindings, command.id),
        keywords: command.id,
        onRun: () => onCommand(command.id),
      });
    }

    for (const stage of STAGES) {
      const title = t(stage.titleKey);
      list.push({
        id: "stage:" + stage.key,
        group: "stages",
        title,
        subtitle: t("palette.action.switchStage", { stage: title }),
        shortcut: "",
        keywords: "stage " + stage.key,
        onRun: () => onStage(stage.key),
      });
    }

    // D17.1：独立发布 Tab 已并入总结台，但「前往发布」的入口仍保留在命令面板。
    // 条目不来自 STAGES（它不是一级阶段），执行后会切到总结台并打开「发布到 B 站」视图。
    list.push({
      id: "summary:publish",
      group: "stages",
      title: t("palette.action.openPublish"),
      subtitle: t("palette.action.openPublish.hint"),
      shortcut: "",
      keywords: t("palette.keywords.publish"),
      onRun: () => onSummaryPublish(),
    });

    for (const project of activeProject.projects) {
      list.push({
        id: "project:" + project.id,
        group: "projects",
        title: project.title,
        subtitle: t("palette.action.switchProject", { project: project.title }),
        shortcut: "",
        keywords: "project " + project.id,
        onRun: () => activeProject.select(project.id),
      });
    }

    for (const layout of layouts) {
      const title = resolveLayoutName(layout);
      list.push({
        id: "layout:" + layout.id,
        group: "layouts",
        title,
        subtitle: t("palette.action.applyLayout", { layout: title }),
        shortcut: "",
        keywords: "layout " + layout.id,
        onRun: () => onLayout(layout.id),
      });
    }

    list.push({
      id: "settings:keymap",
      group: "settings",
      title: t("palette.action.openKeymap"),
      subtitle: t("keymap.modal.description"),
      shortcut: "",
      // 关键词只放 ASCII：中文动作名本身已由 title 参与匹配，这里补的是
      // 「用户用英文/拼音式缩写找不到中文命令」的那条腿。
      keywords: "keymap shortcut settings hotkey rebind",
      onRun: () => onOpenKeymap(),
    });

    return list;
  }, [activeProject, keymap.bindings, layouts, locale, onCommand, onLayout, onOpenKeymap, onStage, onSummaryPublish]);

  const filtered = useMemo(() => filterPaletteEntries(entries, query), [entries, query]);

  // 分组渲染顺序固定（命令 → 工作区 → 项目 → 布局 → 设置），组内保持过滤后的顺序。
  const grouped = useMemo(() => {
    const map = new Map<PaletteGroup, PaletteEntry[]>();
    for (const group of GROUP_ORDER) map.set(group, []);
    for (const entry of filtered) {
      const bucket = map.get(entry.group);
      if (bucket) bucket.push(entry);
    }
    // 「有搜索词时」按分数全局排序更有用，但分组会让键盘导航跳来跳去；
    // 这里保持分组，只在组内保序——用户上下翻始终是「同类的相邻项」。
    return GROUP_ORDER.map((group) => ({ group, items: map.get(group) ?? [] })).filter(
      (bucket) => bucket.items.length > 0,
    );
  }, [filtered]);

  /** 键盘导航按「屏幕从上到下」的顺序走，所以要把分组压平。 */
  const flat = useMemo(() => grouped.flatMap((bucket) => bucket.items), [grouped]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  useEffect(() => {
    if (open) return;
    setQuery("");
    setActiveIndex(0);
  }, [open]);

  // 打开后自动聚焦输入框；Esc 在窗口层处理（即使焦点已经跑到列表里也能退出）。
  useEffect(() => {
    if (!open) return;
    const handle = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(handle);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onOpenChange(false);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((current) => (flat.length ? (current + 1) % flat.length : 0));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((current) => (flat.length ? (current - 1 + flat.length) % flat.length : 0));
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const target = flat[activeIndex];
        if (!target) return;
        onOpenChange(false);
        target.onRun();
      }
    };
    // 捕获阶段：输入框里的 ↑↓ 也要走这里，不让光标乱跳。
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [activeIndex, flat, onOpenChange, open]);

  // 选中项滚进可视区（长列表里按 ↓ 到头不会"卡住不动"）。
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const node = container.querySelector<HTMLElement>('[data-active="true"]');
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, flat.length]);

  const runEntry = useCallback(
    (entry: PaletteEntry): void => {
      onOpenChange(false);
      entry.onRun();
    },
    [onOpenChange],
  );

  if (!open) return null;

  let runningIndex = -1;

  return (
    <div className="wb-palette__scrim" data-testid="command-palette-scrim" onMouseDown={() => onOpenChange(false)}>
      <div
        className="wb-palette"
        data-testid="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label={t("palette.trigger")}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="wb-palette__search">
          <Icon icon={Search} size={15} className="wb-palette__search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="wb-palette__input"
            data-testid="palette-input"
            placeholder={t("palette.placeholder")}
            aria-label={t("palette.placeholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          <span className="wb-palette__hint">{t("palette.hint")}</span>
          <button
            type="button"
            className="wb-palette__close"
            data-testid="palette-close"
            aria-label={t("palette.close")}
            title={t("palette.close")}
            onClick={() => onOpenChange(false)}
          >
            <Icon icon={X} size={14} />
          </button>
        </div>

        <div className="wb-palette__list" data-testid="palette-list" ref={listRef}>
          {flat.length === 0 ? (
            <div className="wb-palette__empty" data-testid="palette-empty">
              {t("palette.empty")}
            </div>
          ) : (
            grouped.map((bucket) => (
              <div className="wb-palette__group" key={bucket.group} data-palette-group={bucket.group}>
                <div className="wb-palette__group-label">{t(GROUP_LABEL_KEYS[bucket.group])}</div>
                {bucket.items.map((entry) => {
                  runningIndex += 1;
                  const index = runningIndex;
                  const active = index === activeIndex;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      className="wb-palette__item"
                      data-palette-item={entry.id}
                      data-active={active ? "true" : undefined}
                      aria-selected={active}
                      role="option"
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => runEntry(entry)}
                    >
                      <span className="wb-palette__item-icon" aria-hidden="true">
                        <Icon icon={groupIcon(bucket.group)} size={13} />
                      </span>
                      <span className="wb-palette__item-text">
                        <span className="wb-palette__item-title">{entry.title}</span>
                        <span className="wb-palette__item-subtitle">{entry.subtitle}</span>
                      </span>
                      {entry.shortcut ? (
                        <span className="wb-palette__item-shortcut tnum">{entry.shortcut}</span>
                      ) : null}
                      {active ? (
                        <span className="wb-palette__item-enter" aria-hidden="true">
                          <Icon icon={CornerDownLeft} size={12} />
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function groupIcon(group: PaletteGroup) {
  if (group === "commands") return Command;
  if (group === "settings") return Settings2;
  return LayoutTemplate;
}

/**
 * 全局热键绑定（`Ctrl+Shift+P` 呼出）。
 *
 * 为什么要在这里也挂一份而不是只靠 Keymap 引擎：引擎把「按了什么」翻译成命令 ID，
 * 而「面板自己在不在」是面板自己的状态。两条路都能呼出（引擎那条走
 * `global.commandPalette` 命令 → `onCommand`），这里这条保证即使有人把那条命令
 * 重绑掉了，`Ctrl+Shift+P` 这个「行业共识键」依然能开面板——D7 把命令面板列为
 * 固定入口，不是可解绑的普通命令。
 */
export function useCommandPaletteHotkey(enabled: boolean, toggle: () => void): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      const chord = (event.ctrlKey || event.metaKey) && event.shiftKey && (event.key === "P" || event.key === "p");
      if (!chord) return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [enabled, toggle]);
}

/** 阶段标题的 i18n 键（命令面板展示用；未知阶段回落 `app.name`）。 */
export function stageTitleKey(stage: StageKey): I18nKey {
  const found = STAGES.find((item) => item.key === stage);
  if (found) return found.titleKey;
  return hasI18nKey("stage." + stage + ".title") ? (("stage." + stage + ".title") as I18nKey) : "app.name";
}
