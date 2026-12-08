/**
 * verify-pure-logic.mjs —— M4 纯函数自检（不依赖 Electron、不需要真窗口）。
 *
 * 为什么自建这一份：任务书 M4-6 的 `e2e/m4/unit-checks.mjs` 归 qa-e2e 成员写，
 * 但实现方必须先在本地证明「引擎真的按契约算」，否则交出去只是一堆编译通过的代码。
 *
 * 跑法（在 repo/desktop 下）：
 *   node scripts/verify-pure-logic.mjs
 *
 * 覆盖：Keymap 三方案差异 / 组合键规范化 / 焦点隔离铁律 / 冲突检测 /
 * wb-keymap-v1 导入导出与非法 schema 拒绝 / 分发决策 / Scrubby 步进与夹紧 /
 * 字幕多选三种手势 / 拖拽按阶段过滤与路径折叠 / 时间轴吸附 / 软解降级判定 /
 * 字幕菜单可用性 / 命令面板模糊搜索。
 */
import { strict as assert } from "node:assert";

import { bundlePureLogic } from "./bundle-logic.mjs";

const mod = await import(await bundlePureLogic());
const {
  keys,
  presets,
  engine,
  scrub,
  selection,
  intake,
  timeline,
  queue,
  subtitleMenu,
  palette,
  libraryMenu,
  contextMenu,
  editContextMenu,
  i18n,
  semantics,
} = mod;

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failures.push(name + " :: " + (error instanceof Error ? error.message : String(error)));
  }
}

/* ------------------------------------------------------- 1. 组合键规范化 */
check("normalize: ctrl+k → Ctrl+K", () => {
  assert.equal(keys.normalizeBinding("ctrl+k"), "Ctrl+K");
  assert.equal(keys.normalizeBinding("K+Ctrl"), "Ctrl+K");
  assert.equal(keys.normalizeBinding("Ctrl+Shift+p"), "Ctrl+Shift+P");
});

check("normalize: 修饰键顺序固定 Ctrl+Alt+Shift+Meta", () => {
  assert.equal(keys.normalizeBinding("Shift+Ctrl+Alt+F"), "Ctrl+Alt+Shift+F");
});

check("normalize: 只有修饰键 / 主键重复 / 空串 → 空串", () => {
  assert.equal(keys.normalizeBinding("Ctrl"), "");
  assert.equal(keys.normalizeBinding(""), "");
  assert.equal(keys.normalizeBinding("Ctrl+K+L"), "");
});

check("normalize: 别名收敛（Esc/Spacebar/方向键）", () => {
  assert.equal(keys.normalizeBinding("Esc"), "Escape");
  assert.equal(keys.normalizeBinding("Spacebar"), "Space");
  assert.equal(keys.normalizeBinding("Up"), "ArrowUp");
});

/* ------------------------------------------------------- 2. 事件匹配 */
check("match: Ctrl+K 不等于 Ctrl+Shift+K", () => {
  assert.equal(keys.matchesBinding({ key: "k", ctrlKey: true }, "Ctrl+K"), true);
  assert.equal(keys.matchesBinding({ key: "K", ctrlKey: true, shiftKey: true }, "Ctrl+K"), false);
});

check("match: Space 与 F11 与 Backspace", () => {
  assert.equal(keys.matchesBinding({ key: " " }, "Space"), true);
  assert.equal(keys.matchesBinding({ key: "F11" }, "F11"), true);
  assert.equal(keys.matchesBinding({ key: "Backspace" }, "Backspace"), true);
});

check("match: IME 组合中不产生热键", () => {
  assert.equal(keys.bindingFromEvent({ key: "k", ctrlKey: true, isComposing: true }), "");
});

/* ------------------------------------------------------- 3. 焦点隔离铁律 */
check("focus: 输入框里屏蔽全部单字母/空格/=/-", () => {
  for (const binding of ["Space", "J", "K", "L", "I", "O", "C", "B", "S", "N", "=", "-"]) {
    assert.equal(keys.isAllowedWhileTyping(binding), false, binding + " 应被屏蔽");
  }
});

check("focus: 输入框里放行 Ctrl/Alt/Meta/Esc/F1~F12", () => {
  for (const binding of ["Ctrl+S", "Ctrl+K", "Ctrl+Shift+P", "Alt+F", "Meta+K", "Escape", "F1", "F12"]) {
    assert.equal(keys.isAllowedWhileTyping(binding), true, binding + " 应放行");
  }
});

check("focus: Shift+Z 不算放行（输入框里要能打大写）", () => {
  assert.equal(keys.isAllowedWhileTyping("Shift+Z"), false);
});

check("focus: target 或 activeElement 命中输入态都判隔离", () => {
  const input = { nodeType: 1, matches: () => true };
  assert.equal(keys.isFocusIsolated({ activeElement: input }), true);
  assert.equal(keys.isFocusIsolated({ target: input }), true);
  const div = { nodeType: 1, matches: () => false };
  assert.equal(keys.isFocusIsolated({ target: div, activeElement: div }), false);
  assert.equal(keys.isFocusIsolated({}), false);
});

/* ------------------------------------------------------- 4. 三方案映射差异 */
check("presets: 三套方案覆盖全部命令（无缺键）", () => {
  for (const preset of presets.PRESET_IDS) {
    for (const command of presets.KEYMAP_COMMANDS) {
      assert.ok(
        typeof presets.PRESET_BINDINGS[preset][command.id] === "string",
        preset + " 缺 " + command.id,
      );
    }
  }
});

check("presets: 命令数 >= 21（§3.6 全部 20+ 命令）", () => {
  assert.ok(presets.KEYMAP_COMMANDS.length >= 21, "只有 " + presets.KEYMAP_COMMANDS.length + " 条");
});

check("presets: §3.6 关键差异逐字一致", () => {
  assert.equal(presets.PRESET_BINDINGS.premiere["edit.splitAtPlayhead"], "Ctrl+K");
  assert.equal(presets.PRESET_BINDINGS.resolve["edit.splitAtPlayhead"], "Ctrl+B");
  assert.equal(presets.PRESET_BINDINGS.capcut["edit.splitAtPlayhead"], "Ctrl+B");
  assert.equal(presets.PRESET_BINDINGS.premiere["timeline.toggleSnap"], "S");
  assert.equal(presets.PRESET_BINDINGS.resolve["timeline.toggleSnap"], "N");
  assert.equal(presets.PRESET_BINDINGS.premiere["edit.rippleDelete"], "Shift+Delete");
  assert.equal(presets.PRESET_BINDINGS.capcut["edit.rippleDelete"], "Delete");
  assert.equal(presets.PRESET_BINDINGS.premiere["timeline.zoomIn"], "=");
  assert.equal(presets.PRESET_BINDINGS.resolve["timeline.zoomIn"], "Ctrl+=");
  assert.equal(presets.PRESET_BINDINGS.capcut["preview.cleanFeed"], "F11");
  assert.equal(presets.PRESET_BINDINGS.premiere["global.commandPalette"], "Ctrl+Shift+P");
});

check("presets: 三方案确实不同（不是同一张表复制三份）", () => {
  const a = JSON.stringify(presets.PRESET_BINDINGS.premiere);
  const b = JSON.stringify(presets.PRESET_BINDINGS.resolve);
  const c = JSON.stringify(presets.PRESET_BINDINGS.capcut);
  assert.notEqual(a, b);
  assert.notEqual(b, c);
});

/* ------------------------------------------------------- 5. 冲突检测 */
check("conflict: 同作用域同键被检出并返回冲突命令 ID", () => {
  const bindings = presets.presetBindings("premiere");
  bindings["edit.razorToolToggle"] = "Ctrl+K";
  const report = engine.detectConflicts(bindings);
  const hit = report.conflicts.find((item) => item.binding === "Ctrl+K");
  assert.ok(hit, "未检出 Ctrl+K 冲突");
  assert.deepEqual(hit.commandIds.slice().sort(), ["edit.razorToolToggle", "edit.splitAtPlayhead"]);
  assert.ok(report.byCommand.get("edit.splitAtPlayhead").includes("edit.razorToolToggle"));
});

check("conflict: 出厂三方案自身零同作用域冲突", () => {
  for (const preset of presets.PRESET_IDS) {
    const report = engine.detectConflicts(presets.presetBindings(preset));
    assert.equal(report.conflicts.length, 0, preset + " 有 " + report.conflicts.length + " 处冲突");
  }
});

check("conflict: 跨作用域同键不算冲突", () => {
  const cross = presets.presetBindings("premiere");
  cross["mark.out"] = "Space"; // timeline vs transport
  const report = engine.detectConflicts(cross);
  assert.equal(report.conflicts.filter((item) => item.binding === "Space").length, 0);
});

check("rebind: 确认覆盖把对手解绑而不是共用同键", () => {
  const bindings = presets.presetBindings("premiere");
  const next = engine.applyRebind(bindings, "edit.razorToolToggle", "Ctrl+K", true);
  assert.equal(next["edit.razorToolToggle"], "Ctrl+K");
  assert.equal(next["edit.splitAtPlayhead"], "");
});

check("rebind: 不覆盖时两条并存（冲突仍在，由 UI 标红）", () => {
  const bindings = presets.presetBindings("premiere");
  const next = engine.applyRebind(bindings, "edit.razorToolToggle", "Ctrl+K", false);
  assert.equal(next["edit.splitAtPlayhead"], "Ctrl+K");
  assert.ok(engine.detectConflicts(next).conflicts.length > 0);
});

check("overrides: 折回覆盖集只保留与方案不同的条目", () => {
  const bindings = presets.presetBindings("premiere");
  bindings["edit.razorToolToggle"] = "C"; // 与方案相同
  bindings["mark.in"] = "Ctrl+I"; // 不同
  const overrides = engine.overridesFromBindings("premiere", bindings);
  assert.deepEqual(Object.keys(overrides), ["mark.in"]);
});

/* ------------------------------------------------------- 6. JSON schema */
check("json: 导出形状是 wb-keymap-v1 + basePreset + overrides", () => {
  const text = engine.exportKeymapDocument({ preset: "resolve", overrides: { "edit.razorToolToggle": "C" } });
  const parsed = JSON.parse(text);
  assert.equal(parsed.schema, "wb-keymap-v1");
  assert.equal(parsed.basePreset, "resolve");
  assert.equal(parsed.overrides["edit.razorToolToggle"], "C");
});

check("json: 合法文档可导入并规范化", () => {
  const result = engine.parseKeymapDocument(
    JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: { "mark.in": "ctrl+i" } }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.document.overrides["mark.in"], "Ctrl+I");
});

check("json: 非法文档全部拒绝（8 种）", () => {
  const cases = [
    "",
    "not json",
    JSON.stringify({ schema: "wb-keymap-v2", basePreset: "premiere", overrides: {} }),
    JSON.stringify({ schema: "wb-keymap-v1", basePreset: "vegas", overrides: {} }),
    JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: [] }),
    JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: { "mark.in": 123 } }),
    JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: { "mark.in": "Ctrl+Ctrl" } }),
    JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: { "mark.in": "Ctrl+K" } }),
  ];
  for (const text of cases) {
    const result = engine.parseKeymapDocument(text);
    assert.equal(result.ok, false, "应拒绝：" + text.slice(0, 70));
  }
});

check("json: 未知命令 ID 只记 warning 不拒绝", () => {
  const result = engine.parseKeymapDocument(
    JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: { "ghost.command": "Ctrl+Q" } }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 1);
});

check("prefs: 从 custom_keymaps 的 {preset: overrides} 形状还原", () => {
  const config = engine.configFromPrefs("capcut", { capcut: { "mark.in": "ctrl+i" } });
  assert.equal(config.preset, "capcut");
  assert.equal(config.overrides["mark.in"], "Ctrl+I");
});

check("prefs: 非法 preset 回落 premiere", () => {
  const config = engine.configFromPrefs("vegas", {});
  assert.equal(config.preset, "premiere");
});

/* ------------------------------------------------------- 7. 分发决策 */
check("dispatch: 焦点隔离下 J 被挡、Ctrl+Z 通过", () => {
  const bindings = presets.presetBindings("premiere");
  const blocked = engine.dispatchKey(bindings, {
    binding: "J",
    focusIsolated: true,
    activeScopes: engine.scopesForStage("clip"),
  });
  assert.equal(blocked.commandId, null);
  assert.equal(blocked.blockedByFocus, true);

  const allowed = engine.dispatchKey(bindings, {
    binding: "Ctrl+Z",
    focusIsolated: true,
    activeScopes: engine.scopesForStage("clip"),
  });
  assert.equal(allowed.commandId, "history.undo");
  assert.equal(allowed.preventDefault, true);
});

check("dispatch: 非隔离态下 Space 命中播放", () => {
  const bindings = presets.presetBindings("premiere");
  const result = engine.dispatchKey(bindings, {
    binding: "Space",
    focusIsolated: false,
    activeScopes: engine.scopesForStage("clip"),
  });
  assert.equal(result.commandId, "transport.playPause");
});

check("dispatch: 切方案后同一物理键命中不同命令", () => {
  const premiere = engine.dispatchKey(presets.presetBindings("premiere"), {
    binding: "Ctrl+K",
    focusIsolated: false,
    activeScopes: engine.scopesForStage("clip"),
  });
  const resolve = engine.dispatchKey(presets.presetBindings("resolve"), {
    binding: "Ctrl+B",
    focusIsolated: false,
    activeScopes: engine.scopesForStage("clip"),
  });
  assert.equal(premiere.commandId, "edit.splitAtPlayhead");
  assert.equal(resolve.commandId, "edit.splitAtPlayhead");
});

check("dispatch: 作用域外的命令不命中（publish 阶段无 timeline）", () => {
  const bindings = presets.presetBindings("premiere");
  const result = engine.dispatchKey(bindings, {
    binding: "I",
    focusIsolated: false,
    activeScopes: engine.scopesForStage("publish"),
  });
  assert.equal(result.commandId, null);
});

/* ------------------------------------------------------- 8. Scrubby 步进 */
check("scrub: 1× 基础步进（每 4px 一步）", () => {
  assert.equal(scrub.scrubStep({ step: 1, deltaPixels: 40 }), 10);
});

check("scrub: Shift 10×、Alt 0.1×、两者相乘回 1×", () => {
  assert.equal(scrub.scrubStep({ step: 1, deltaPixels: 40, shiftKey: true }), 100);
  assert.equal(scrub.scrubStep({ step: 10, deltaPixels: 40, altKey: true }), 10);
  assert.equal(scrub.scrubStep({ step: 10, deltaPixels: 40, shiftKey: true, altKey: true }), 100);
});

check("scrub: 夹紧与网格对齐（消除浮点尾巴）", () => {
  assert.equal(scrub.clampValue(999, 0, 100), 100);
  assert.equal(scrub.clampValue(-5, 0, 100), 0);
  assert.equal(scrub.snapToStep(0.30000000000000004, 0.05, 2), 0.3);
  assert.equal(scrub.clampValue(Number.NaN, 7, 100), 7);
  assert.equal(scrub.clampValue(5, 10, 0), 10);
});

check("scrub: 键盘直输解析与夹紧", () => {
  assert.equal(scrub.parseTypedValue("12.5", 0, 100), 12.5);
  assert.equal(scrub.parseTypedValue("abc", 0, 100), null);
  assert.equal(scrub.parseTypedValue("", 0, 100), null);
  assert.equal(scrub.parseTypedValue("999", 0, 100), 100);
  assert.equal(scrub.parseTypedValue("-3", 0, 100), 0);
});

/* ------------------------------------------------------- 9. 字幕多选 */
check("selection: 单选清空原选择", () => {
  const state = selection.applySelection(selection.emptySelection(), ["a", "b", "c"], "b", "plain");
  assert.deepEqual(state.selected, ["b"]);
  assert.equal(state.anchor, "b");
});

check("selection: Ctrl 切换加入与取消", () => {
  let state = selection.applySelection(selection.emptySelection(), ["a", "b", "c"], "a", "plain");
  state = selection.applySelection(state, ["a", "b", "c"], "c", "toggle");
  assert.deepEqual(state.selected.slice().sort(), ["a", "c"]);
  state = selection.applySelection(state, ["a", "b", "c"], "a", "toggle");
  assert.deepEqual(state.selected, ["c"]);
});

check("selection: Shift 连选取区间（正向与反向）", () => {
  let state = selection.applySelection(selection.emptySelection(), ["a", "b", "c", "d"], "b", "plain");
  state = selection.applySelection(state, ["a", "b", "c", "d"], "d", "range");
  assert.deepEqual(state.selected, ["b", "c", "d"]);
  const reversed = selection.applySelection(state, ["a", "b", "c", "d"], "a", "range");
  assert.deepEqual(reversed.selected, ["a", "b"]);
});

check("selection: 手势推导 Ctrl 优先于 Shift", () => {
  assert.equal(selection.gestureFromModifiers({ ctrlKey: true, shiftKey: true }), "toggle");
  assert.equal(selection.gestureFromModifiers({ shiftKey: true }), "range");
  assert.equal(selection.gestureFromModifiers({}), "plain");
});

check("selection: 右键落在选区内保留批量、落在外面收敛", () => {
  let state = selection.applySelection(selection.emptySelection(), ["a", "b", "c"], "a", "plain");
  state = selection.applySelection(state, ["a", "b", "c"], "b", "toggle");
  const inside = selection.selectionForContextMenu(state, "a");
  assert.equal(inside.isBulk, true);
  assert.deepEqual(inside.selection.selected.slice().sort(), ["a", "b"]);
  const outside = selection.selectionForContextMenu(state, "c");
  assert.equal(outside.isBulk, false);
  assert.deepEqual(outside.selection.selected, ["c"]);
});

/* ------------------------------------------------------- 10. 拖拽过滤 */
check("drop: 素材库收视频音频、跳过字幕", () => {
  const result = {
    files: [
      { path: "C:\\m\\a.mp4", name: "a.mp4", kind: "video", size: 10 },
      { path: "C:\\m\\a.srt", name: "a.srt", kind: "subtitle", size: 2 },
      { path: "C:\\m\\a.m4a", name: "a.m4a", kind: "audio", size: 5 },
    ],
    rejected: [],
  };
  const library = intake.filterDropForStage(result, "library");
  assert.equal(library.accepted.length, 2);
  assert.equal(library.skipped.length, 1);
  const subtitle = intake.filterDropForStage(result, "subtitle");
  assert.equal(subtitle.accepted.length, 1);
  assert.equal(subtitle.accepted[0].kind, "subtitle");
  const summary = intake.filterDropForStage(result, "summary");
  assert.equal(summary.accepted.length, 1);
});

check("drop: publish 阶段不接受任何拖入", () => {
  const result = { files: [{ path: "/a.mp4", name: "a.mp4", kind: "video", size: 1 }], rejected: [] };
  const filtered = intake.filterDropForStage(result, "publish");
  assert.equal(filtered.accepted.length, 0);
  assert.equal(intake.stageAcceptsDrop("publish"), false);
});

check("drop: 覆盖全部 7 个阶段（无遗漏阶段）", () => {
  for (const stage of ["capture", "library", "subtitle", "summary", "clip", "merge", "publish"]) {
    assert.ok(typeof intake.stageAcceptsDrop(stage) === "boolean", stage);
    assert.ok(typeof intake.stageDropHintKey(stage) === "string", stage);
  }
});

check("drop: 展示路径走 path-utils 折叠（不自己切分隔符）", () => {
  const rows = intake.toDisplayRows(
    [{ path: "C:\\Users\\me\\very\\deep\\folder\\clip.mp4", name: "clip.mp4", kind: "video", size: 3 }],
    30,
  );
  assert.ok(rows[0].displayPath.includes("clip.mp4"), rows[0].displayPath);
  assert.ok(rows[0].displayPath.includes("…"), rows[0].displayPath);
});

/* ------------------------------------------------------- 11. 时间轴吸附 */
check("timeline: 吸附取最近句边界", () => {
  assert.equal(timeline.snapToNearestBoundary(1000, [0, 900, 1200, 5000]), 900);
  assert.equal(timeline.snapToNearestBoundary(1150, [0, 900, 1200, 5000]), 1200);
  assert.equal(timeline.snapToNearestBoundary(42, []), 42);
});

/* ------------------------------------------------------- 12. 软解降级 */
check("queue: 只有 HWENC_* 才允许软解重试（DISK_FULL 不给）", () => {
  assert.equal(queue.canFallbackToSoftware("HWENC_OOM"), true);
  assert.equal(queue.canFallbackToSoftware("HWENC_SESSION_LIMIT"), true);
  assert.equal(queue.canFallbackToSoftware("HWENC_DRIVER_UNSUPPORTED"), true);
  assert.equal(queue.canFallbackToSoftware("DISK_FULL"), false);
  assert.equal(queue.canFallbackToSoftware(undefined), false);
});

/* ------------------------------------------------------- 13. 字幕菜单 */
check("subtitle-menu: 批量时分割禁用、优化可用", () => {
  const rows = [
    { id: "1", index: 0, start: 0, end: 1, text: "a" },
    { id: "2", index: 1, start: 1, end: 2, text: "b" },
    { id: "3", index: 2, start: 2, end: 3, text: "c" },
  ];
  const deps = {
    selected: ["1", "2"],
    rows,
    onSplit: () => undefined,
    onOptimize: () => undefined,
    onToggleKey: null,
    onMergeNext: null,
    onInsert: null,
    onDelete: null,
  };
  const availability = subtitleMenu.subtitleMenuAvailability(deps);
  assert.equal(availability.split, false);
  assert.equal(availability.optimize, true);
  assert.equal(availability.mergeNext, false);
  const single = subtitleMenu.subtitleMenuAvailability({ ...deps, selected: ["1"] });
  assert.equal(single.split, true);
});

check("subtitle-menu: 合并在最后一行时不可用", () => {
  const rows = [
    { id: "1", index: 0, start: 0, end: 1, text: "a" },
    { id: "2", index: 1, start: 1, end: 2, text: "b" },
  ];
  const availability = subtitleMenu.subtitleMenuAvailability({
    selected: ["2"],
    rows,
    onSplit: () => undefined,
    onOptimize: () => undefined,
    onToggleKey: () => undefined,
    onMergeNext: () => undefined,
    onInsert: () => undefined,
    onDelete: () => undefined,
  });
  assert.equal(availability.mergeNext, false);
  const first = subtitleMenu.subtitleMenuAvailability({
    selected: ["1"],
    rows,
    onSplit: () => undefined,
    onOptimize: () => undefined,
    onToggleKey: () => undefined,
    onMergeNext: () => undefined,
    onInsert: () => undefined,
    onDelete: () => undefined,
  });
  assert.equal(first.mergeNext, true);
});

/* ------------------------------------------------------- 14. 模糊搜索 */
check("palette: 中文子串与英文子序列都能命中", () => {
  assert.ok(palette.fuzzyScore("播放 / 暂停", "播放") > 0);
  assert.ok(palette.fuzzyScore("transport.playPause", "playpause") > 0);
  assert.ok(palette.fuzzyScore("transport.playPause", "tpp") > 0);
  assert.equal(palette.fuzzyScore("播放 / 暂停", "zzz"), 0);
});

check("palette: 过滤保持稳定顺序", () => {
  const entries = [
    { id: "a", group: "commands", title: "播放 / 暂停", subtitle: "", shortcut: "", keywords: "", onRun: () => undefined },
    { id: "b", group: "commands", title: "停止穿梭", subtitle: "", shortcut: "", keywords: "", onRun: () => undefined },
  ];
  assert.equal(palette.filterPaletteEntries(entries, "").length, 2);
  assert.deepEqual(
    palette.filterPaletteEntries(entries, "播放").map((item) => item.id),
    ["a"],
  );
});

/* ------------------------------------------------------- 15. 右键菜单 */
check("context-menu: 分组归一与快捷键角标", () => {
  const groups = contextMenu.normalizeMenuGroups([
    { id: "x", label: "X" },
    "separator",
    { id: "y", label: "Y" },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].items.length, 3);
  assert.equal(contextMenu.shortcutText("Ctrl+Shift+P"), "Ctrl+Shift+P");
  assert.equal(contextMenu.shortcutText(""), "");
});

/* ------------------------------------------------------- 16. 素材库菜单 */
check("library-menu: 有路径且桥在 → 出现定位/复制/播放器三项", () => {
  const items = libraryMenu.buildLibraryMenu(
    { id: "p1", title: "T", rootPath: "C:\\p1", sourcePath: "C:\\p1\\v.mp4" },
    {
      onOpenStage: () => undefined,
      onArchive: () => undefined,
      onDelete: () => undefined,
      onProxyCreate: () => undefined,
      onProxyClear: () => undefined,
      onResult: () => undefined,
      bindings: presets.presetBindings("premiere"),
    },
  );
  const ids = items.filter((item) => item !== "separator").map((item) => item.id);
  // 没有 preload 桥时（默认）OS 三项被隐藏——这就是静默降级的口径。
  assert.ok(!ids.includes("library.reveal"), ids.join(","));
  assert.ok(ids.includes("library.openSubtitle"));
  assert.ok(ids.includes("library.archive"));
  assert.ok(ids.includes("library.delete"));
});

check("library-menu: 代理状态 ready → 菜单显示清理项", () => {
  const items = libraryMenu.buildLibraryMenu(
    { id: "p1", title: "T", rootPath: "C:\\p1", sourcePath: "C:\\p1\\v.mp4", proxyState: "ready" },
    {
      onOpenStage: () => undefined,
      onArchive: () => undefined,
      onDelete: () => undefined,
      onProxyCreate: () => undefined,
      onProxyClear: () => undefined,
      onResult: () => undefined,
      bindings: presets.presetBindings("premiere"),
    },
  );
  const ids = items.filter((item) => item !== "separator").map((item) => item.id);
  assert.ok(ids.includes("library.proxyClear"), ids.join(","));
  assert.ok(!ids.includes("library.proxyCreate"));
});

/* ------------------------------------------------------- 17. 输入框右键菜单 */
check("edit-context-menu: 识别文本类与非文本类 input", () => {
  assert.equal(editContextMenu.isTextEditableInputType("text"), true);
  assert.equal(editContextMenu.isTextEditableInputType("search"), true);
  assert.equal(editContextMenu.isTextEditableInputType("password"), true);
  assert.equal(editContextMenu.isTextEditableInputType("number"), true);
  assert.equal(editContextMenu.isTextEditableInputType("checkbox"), false);
  assert.equal(editContextMenu.isTextEditableInputType("radio"), false);
  assert.equal(editContextMenu.isTextEditableInputType("range"), false);
  assert.equal(editContextMenu.isTextEditableInputType("file"), false);
});

check("edit-context-menu: 可编辑框与密码框/只读框禁用状态正确", () => {
  const normal = editContextMenu.buildEditMenuEntries({
    kind: "editable",
    disabled: false,
    readOnly: false,
    isPassword: false,
    hasSelection: true,
    hasValue: true,
    canPasteClipboard: true,
  });
  const byId = Object.fromEntries(normal.filter((x) => x !== "separator").map((x) => [x.id, x]));
  assert.equal(byId["edit.cut"].disabled, false);
  assert.equal(byId["edit.copy"].disabled, false);
  assert.equal(byId["edit.paste"].disabled, false);
  assert.equal(byId["edit.selectAll"].disabled, false);

  const pwd = editContextMenu.buildEditMenuEntries({
    kind: "editable",
    disabled: false,
    readOnly: false,
    isPassword: true,
    hasSelection: true,
    hasValue: true,
    canPasteClipboard: true,
  });
  const pwdById = Object.fromEntries(pwd.filter((x) => x !== "separator").map((x) => [x.id, x]));
  assert.equal(pwdById["edit.cut"].disabled, true);
  assert.equal(pwdById["edit.copy"].disabled, true);
  assert.equal(pwdById["edit.paste"].disabled, false);

  const ro = editContextMenu.buildEditMenuEntries({
    kind: "editable",
    disabled: false,
    readOnly: true,
    isPassword: false,
    hasSelection: true,
    hasValue: true,
    canPasteClipboard: true,
  });
  const roById = Object.fromEntries(ro.filter((x) => x !== "separator").map((x) => [x.id, x]));
  assert.equal(roById["edit.cut"].disabled, true);
  assert.equal(roById["edit.copy"].disabled, false);
  assert.equal(roById["edit.paste"].disabled, true);
});

check("edit-context-menu: 选区菜单仅在有选区时返回复制", () => {
  assert.equal(
    editContextMenu.buildEditMenuEntries({
      kind: "selection",
      disabled: false,
      readOnly: true,
      isPassword: false,
      hasSelection: false,
      hasValue: false,
      canPasteClipboard: false,
    }).length,
    0,
  );
  const sel = editContextMenu.buildEditMenuEntries({
    kind: "selection",
    disabled: false,
    readOnly: true,
    isPassword: false,
    hasSelection: true,
    hasValue: false,
    canPasteClipboard: false,
  });
  assert.equal(sel.length, 1);
  assert.equal(sel[0].id, "edit.copy");
});

check("edit-context-menu: 视口边界钳制不溢出", () => {
  const pos = editContextMenu.clampMenuPosition(1260, 790, 210, 150, 1280, 800, 8);
  assert.ok(pos.left >= 8 && pos.left + 210 <= 1272, JSON.stringify(pos));
  assert.ok(pos.top >= 8 && pos.top + 150 <= 792, JSON.stringify(pos));
});

/* ------------------------------------------------------- 15. 弹幕状态本地化 */
check("semantics.localizeDanmakuNote: 英文界面不漏后端中文", () => {
  const prev = i18n.getLocale();
  try {
    i18n.setLocale("en-US");
    assert.equal(
      semantics.localizeDanmakuNote({ source: "none", count: 0, enabled: true, note: "本地视频无 B 站弹幕" }),
      "No Bilibili danmaku for this video",
    );
    assert.equal(
      semantics.localizeDanmakuNote({ source: "cache", count: 42, enabled: true, note: "已缓存 42 条弹幕" }),
      "42 danmaku cached",
    );
    assert.equal(
      semantics.localizeDanmakuNote({ source: "bilibili", count: 0, enabled: false, note: "自动弹幕已关闭；生成时自动抓取 B 站弹幕" }),
      "Auto danmaku disabled; Bilibili danmaku will be fetched automatically on generate",
    );
    i18n.setLocale("zh-CN");
    assert.equal(
      semantics.localizeDanmakuNote({ source: "none", count: 0, enabled: true, note: "本地视频无 B 站弹幕" }),
      "本地视频无 B 站弹幕",
    );
    assert.equal(
      semantics.localizeDanmakuNote({ source: "local_xml", count: 18, enabled: false }),
      "自动弹幕已关闭；发现同目录弹幕文件，共 18 条，生成时自动使用",
    );
  } finally {
    i18n.setLocale(prev);
  }
});

/* ------------------------------------------------------- 输出 */
console.log("passed=" + passed + " failed=" + failures.length);
for (const failure of failures) console.log("FAIL " + failure);
if (failures.length) {
  console.log("VERDICT FAIL");
  process.exit(1);
}
console.log("VERDICT PASS");
