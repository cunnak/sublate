/**
 * e2e/m4/unit-checks.mjs —— M4 键鼠生态的纯函数单测（不依赖 Electron、不起窗口）。
 * ---------------------------------------------------------------------------
 * 唯一写者：qa-e2e-parity-implementer。只落 e2e/m4/**、tests/evidence/M4/**、
 * docs/screenshots/desktop-pro-m4/**，绝不改产品源码。
 *
 * 为什么要先打包：源码按 bundler 语义写 `from "./keys"`（无扩展名），node 直接
 * import 会解析失败。复用 `scripts/bundle-logic.mjs`（vite/rolldown 一次打包，
 * 外部化 react/radix）把 M4 纯逻辑模块打成一个 ESM，再在这里断言。
 *
 * 覆盖（任务书 M4-6 + 第 4 节红线）：
 *   1. Keymap 三方案映射差异（premiere / resolve / capcut）
 *   2. 焦点屏蔽：input / textarea / contenteditable / select 下单键屏蔽，Ctrl+/Esc/F1~F12 放行
 *   3. 冲突检测返回冲突命令 ID
 *   4. wb-keymap-v1 JSON 导入导出与非法 schema 拒绝
 *   5. Scrubby 步进（1× / Shift 10× / Alt 0.1× / 上下限夹紧 / 双击复原）
 *   6. 右键多选（单选 / Ctrl 切换 / Shift 连选范围）
 *   7. 拖拽结果按目标阶段过滤（视频音频 vs 字幕阶段）
 *
 * 退出码：0 = 全绿；1 = 有红；2 = 模块加载/环境失败（`rc ∉ (0,1)` 一律按"没跑起来"报）。
 */
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

// 必须用 fileURLToPath：仓库路径里有全角括号（videoworkbench（dsh）），
// 手工解码 import.meta.url 的 pathname 会把 %EF%BC%88 留在字符串里 ⇒ 路径不存在。
const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");

const checks = [];
const uncovered = [];

function check(group, name, fn) {
  let pass = false;
  let detail;
  try {
    const result = fn();
    if (result === undefined || result === true) pass = true;
    else if (result && typeof result === "object") pass = result.ok === undefined ? true : Boolean(result.ok);
    else pass = Boolean(result);
    detail = result && typeof result === "object" ? result.detail : undefined;
  } catch (error) {
    pass = false;
    detail = "threw: " + String(error && error.stack ? error.stack.split("\n").slice(0, 4).join(" | ") : error);
  }
  checks.push({ group, name, pass, detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
  return pass;
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error((label || "value") + " expected " + b + " got " + a);
  return true;
}

function ok(condition, message) {
  if (!condition) throw new Error(message || "assertion failed");
  return true;
}

/**
 * 最小 DOM 替身：keys.ts 的 isFocusIsolated 只用到 `nodeType` 与 `matches`，
 * 所以这里造一个"选择器集"即 Element 的对象，不引 jsdom（node 里没有它）。
 * 选择器匹配语义按元素自己声明的标签名 + contenteditable / data-inline-editing。
 */
function fakeElement(tag, attributes = {}) {
  const attrs = { ...attributes };
  return {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    matches: (selectorText) => selectorMatches(tag, attrs, selectorText),
  };
}

function matchesSimple(tag, attrs, simple) {
  const text = simple.trim();
  if (!text) return false;
  if (text.startsWith("[")) {
    const name = text.slice(1, -1);
    const [key, rawValue] = name.split("=");
    if (rawValue === undefined) return key in attrs;
    const value = rawValue.replace(/^["']|["']$/g, "");
    return attrs[key] === value;
  }
  return tag.toLowerCase() === text.toLowerCase();
}

/** 简化版 `Element.matches`：只支持本仓库 TEXT_INPUT_SELECTOR 用到的形态。 */
function selectorMatches(tag, attrs, selectorText) {
  return String(selectorText)
    .split(",")
    .some((part) => matchesSimple(tag, attrs, part));
}

async function main() {
  if (typeof fetch !== "function") {
    // node >= 18 才有；只是给 vite 一个提示，不参与断言。
    console.log("[info] node " + process.version + " (fetch available: " + (typeof fetch === "function") + ")");
  }

  let logic;
  try {
    const { bundlePureLogic } = await import(pathToFileURL(path.join(desktop, "scripts", "bundle-logic.mjs")).href);
    const previous = process.cwd();
    process.chdir(desktop);
    let href;
    try {
      href = await bundlePureLogic();
    } finally {
      process.chdir(previous);
    }
    console.log("[bundle] " + href);
    logic = await import(href);
  } catch (error) {
    console.error("[fatal] 无法打包/加载 M4 纯逻辑模块：" + String(error && error.stack ? error.stack : error));
    process.exitCode = 2;
    return;
  }

  const { keys, presets, engine, scrub, selection, intake, palette, subtitleMenu } = logic;
  if (!keys || !presets || !engine || !scrub || !selection || !intake) {
    console.error("[fatal] 打包产物缺少必要命名空间: " + JSON.stringify(Object.keys(logic)));
    process.exitCode = 2;
    return;
  }

  /* ===================================================================== *
   * 1. Keymap 三方案映射差异
   * ===================================================================== */
  check("1-keymap-presets", "三套方案 id 齐全且默认是 premiere", () => {
    eq(presets.PRESET_IDS.slice().sort(), ["capcut", "premiere", "resolve"]);
    eq(presets.DEFAULT_PRESET_ID, "premiere");
    return true;
  });

  check("1-keymap-presets", "edit.splitAtPlayhead：PR=Ctrl+K，Resolve=Ctrl+B，剪映=Ctrl+B", () => {
    const p = presets.presetBindings("premiere");
    const r = presets.presetBindings("resolve");
    const c = presets.presetBindings("capcut");
    eq(p["edit.splitAtPlayhead"], "Ctrl+K", "premiere");
    eq(r["edit.splitAtPlayhead"], "Ctrl+B", "resolve");
    eq(c["edit.splitAtPlayhead"], "Ctrl+B", "capcut");
    ok(p["edit.splitAtPlayhead"] !== r["edit.splitAtPlayhead"], "PR 与 Resolve 的分割键必须不同（这正是换方案要重绑的地方）");
    return { detail: { premiere: p["edit.splitAtPlayhead"], resolve: r["edit.splitAtPlayhead"], capcut: c["edit.splitAtPlayhead"] } };
  });

  check("1-keymap-presets", "刀片工具/磁吸/波纹删除三处差异逐条对齐", () => {
    const p = presets.presetBindings("premiere");
    const r = presets.presetBindings("resolve");
    const c = presets.presetBindings("capcut");
    eq([p["edit.razorToolToggle"], r["edit.razorToolToggle"], c["edit.razorToolToggle"]], ["C", "B", "B"], "razor");
    eq([p["timeline.toggleSnap"], r["timeline.toggleSnap"], c["timeline.toggleSnap"]], ["S", "N", "N"], "snap");
    eq([p["edit.rippleDelete"], r["edit.rippleDelete"], c["edit.rippleDelete"]], ["Shift+Delete", "Backspace", "Delete"], "rippleDelete");
    eq([p["timeline.zoomIn"], r["timeline.zoomIn"], c["timeline.zoomIn"]], ["=", "Ctrl+=", "Ctrl+="], "zoomIn");
    return true;
  });

  check("1-keymap-presets", "三套方案键集完全一致（切方案不会悄悄丢命令）", () => {
    const ids = presets.KEYMAP_COMMAND_IDS.slice().sort();
    for (const preset of presets.PRESET_IDS) {
      const map = presets.presetBindings(preset);
      eq(Object.keys(map).sort(), ids, preset + " key set");
    }
    return { detail: { commands: ids.length } };
  });

  check("1-keymap-presets", "同一按键在三套方案里解析到同一条命令（Space=播放/暂停、J/K/L）」", () => {
    for (const preset of presets.PRESET_IDS) {
      const bindings = presets.presetBindings(preset);
      eq(engine.commandForBinding(bindings, "Space"), "transport.playPause", preset + " Space");
      eq(engine.commandForBinding(bindings, "J"), "transport.shuttleBack", preset + " J");
      eq(engine.commandForBinding(bindings, "K"), "transport.shuttleStop", preset + " K");
      eq(engine.commandForBinding(bindings, "L"), "transport.shuttleFwd", preset + " L");
    }
    return true;
  });

  check("1-keymap-presets", "Ctrl+K 只在 Premiere 触发分割；Resolve/剪映下 Ctrl+K 不是分割", () => {
    const stageScopes = engine.scopesForStage("clip");
    const run = (preset) =>
      engine.dispatchKey(presets.presetBindings(preset), {
        binding: "Ctrl+K",
        focusIsolated: false,
        activeScopes: stageScopes,
      }).commandId;
    eq(run("premiere"), "edit.splitAtPlayhead", "premiere Ctrl+K");
    eq(run("resolve"), null, "resolve Ctrl+K");
    eq(run("capcut"), null, "capcut Ctrl+K");
    return true;
  });

  check("1-keymap-presets", "覆盖叠在方案之上（resolve 的覆盖不动 premiere）", () => {
    const resolveFlat = engine.resolveBindings({ preset: "resolve", overrides: { "edit.splitAtPlayhead": "Ctrl+M" } });
    eq(resolveFlat["edit.splitAtPlayhead"], "Ctrl+M");
    const premiereFlat = engine.resolveBindings({ preset: "premiere", overrides: {} });
    eq(premiereFlat["edit.splitAtPlayhead"], "Ctrl+K");
    // shift+z 之类小写输入必须收敛成规范形态，否则冲突检测会漏。
    const lowered = engine.resolveBindings({ preset: "premiere", overrides: { "edit.splitAtPlayhead": "ctrl+k" } });
    eq(lowered["edit.splitAtPlayhead"], "Ctrl+K");
    // 用户主动解绑（空串）是合法覆盖，必须保留空串而不是回落到方案原值。
    const unbound = engine.resolveBindings({ preset: "premiere", overrides: { "edit.splitAtPlayhead": "" } });
    eq(unbound["edit.splitAtPlayhead"], "");
    return true;
  });

  /* ===================================================================== *
   * 2. 焦点屏蔽（D7 第 1 条第 3 项）
   * ===================================================================== */
  const isolatedCases = [
    { label: "input", element: fakeElement("input") },
    { label: "textarea", element: fakeElement("textarea") },
    { label: "select", element: fakeElement("select") },
    { label: "contenteditable=true", element: fakeElement("div", { contenteditable: "true" }) },
    { label: "contenteditable(空值)", element: fakeElement("div", { contenteditable: "" }) },
    { label: "data-inline-editing", element: fakeElement("span", { "data-inline-editing": "true" }) },
  ];

  const singleKeyBindings = ["Space", "J", "K", "L", "I", "O", "C", "B", "S", "N", "=", "-", "ArrowLeft", "ArrowRight", "Delete"];

  check("2-focus-isolation", "isFocusIsolated 对 6 类输入态一律返回 true、对普通 div/body 返回 false", () => {
    for (const entry of isolatedCases) {
      ok(keys.isFocusIsolated({ target: entry.element, activeElement: null }), entry.label + " 应判为输入态");
      ok(keys.isFocusIsolated({ target: null, activeElement: entry.element }), entry.label + "（activeElement 路径）应判为输入态");
    }
    ok(!keys.isFocusIsolated({ target: fakeElement("div"), activeElement: fakeElement("button") }), "普通元素不该被判为输入态");
    ok(!keys.isFocusIsolated({ target: null, activeElement: null }), "无焦点不该被判为输入态");
    return true;
  });

  check("2-focus-isolation", "输入态下 Space/J/K/L 等 15 个单键全部被 dispatchKey 拦下（blockedByFocus=true）", () => {
    const bindings = presets.presetBindings("premiere");
    const scopes = engine.scopesForStage("subtitle");
    const leaked = [];
    for (const binding of singleKeyBindings) {
      const result = engine.dispatchKey(bindings, { binding, focusIsolated: true, activeScopes: scopes });
      // Delete 在 premiere 里没绑命令，但即便绑了也必须 blockedByFocus；这里判"没有命令被执行"。
      if (result.commandId !== null) leaked.push({ binding, commandId: result.commandId });
      if (result.preventDefault) leaked.push({ binding, preventedDefault: true });
    }
    eq(leaked, [], "输入态下不该有单键命中原生命令");
    return { detail: { tested: singleKeyBindings } };
  });

  check("2-focus-isolation", "输入态放行 Ctrl+ / Alt+ / Meta+ / Esc / F1~F12；Shift+单字母仍屏蔽", () => {
    const bindings = presets.presetBindings("premiere");
    const scopes = engine.scopesForStage("subtitle");
    const run = (binding) => engine.dispatchKey(bindings, { binding, focusIsolated: true, activeScopes: scopes });
    // Ctrl+K 在 timeline 作用域：输入态下必须照常命中（用户在输入框里按 Ctrl+K 仍是"分割"）
    eq(run("Ctrl+K").commandId, "edit.splitAtPlayhead", "Ctrl+K");
    eq(run("Ctrl+Z").commandId, "history.undo", "Ctrl+Z");
    eq(run("Ctrl+Alt+F").commandId, "preview.cleanFeed", "Ctrl+Alt+F");
    eq(run("Ctrl+Shift+P").commandId, "global.commandPalette", "Ctrl+Shift+P");
    // Esc 与 F11 本身没绑命令，但必须"未被焦点隔离拦下"（blockedByFocus=false 才叫放行）
    eq(run("Escape").blockedByFocus, false, "Esc 必须放行");
    eq(run("F11").blockedByFocus, false, "F11 必须放行");
    // Shift+Z：Shift 不算放行修饰键（输入框里要能打大写 Z）
    eq(run("Shift+Z").commandId, null, "Shift+Z");
    eq(run("Shift+Z").blockedByFocus, true, "Shift+Z 必须被焦点隔离挡下");
    return true;
  });

  check("2-focus-isolation", "纯函数判定与 dispatchKey 口径一致（isAllowedWhileTyping 白名单）", () => {
    eq(keys.isAllowedWhileTyping("Space"), false);
    eq(keys.isAllowedWhileTyping("J"), false);
    eq(keys.isAllowedWhileTyping("Escape"), true);
    eq(keys.isAllowedWhileTyping("F12"), true);
    eq(keys.isAllowedWhileTyping("F13"), false);
    eq(keys.isAllowedWhileTyping("Alt+ArrowRight"), true);
    eq(keys.isAllowedWhileTyping("Shift+Delete"), false);
    return true;
  });

  check("2-focus-isolation", "attachKeymapListener 在注入 isIsolated 时按真实事件路径挡键（假 EventTarget）", () => {
    // 不引 jsdom：自己造一个最小的 EventTarget，只实现 addEventListener/removeEventListener/dispatch。
    const handlers = new Map();
    const target = {
      addEventListener: (type, fn) => {
        const list = handlers.get(type) ?? [];
        list.push(fn);
        handlers.set(type, list);
      },
      removeEventListener: (type, fn) => {
        const list = (handlers.get(type) ?? []).filter((item) => item !== fn);
        handlers.set(type, list);
      },
      emit: (type, event) => {
        for (const fn of handlers.get(type) ?? []) fn(event);
      },
    };
    const fired = [];
    const detach = engine.attachKeymapListener({
      getBindings: () => presets.presetBindings("premiere"),
      getActiveScopes: () => engine.scopesForStage("clip"),
      onCommand: (command) => fired.push(command.id),
      target,
      isIsolated: () => true,
    });
    const makeEvent = (overrides) => ({
      key: "k",
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      defaultPrevented: false,
      preventDefault() {},
      stopPropagation() {},
      ...overrides,
    });
    target.emit("keydown", makeEvent({ key: "K" }));
    target.emit("keydown", makeEvent({ key: " " }));
    eq(fired, [], "输入态下 K 与空格都不该触发命令");
    target.emit("keydown", makeEvent({ key: "k", ctrlKey: true }));
    eq(fired, ["edit.splitAtPlayhead"], "输入态下 Ctrl+K 必须放行");
    detach();
    target.emit("keydown", makeEvent({ key: "k", ctrlKey: true }));
    eq(fired, ["edit.splitAtPlayhead"], "卸载监听后不该再累加");
    return true;
  });

  /* ===================================================================== *
   * 3. 冲突检测
   * ===================================================================== */
  check("3-conflicts", "方案原生映射零冲突（三套都不许自带撞键）", () => {
    for (const preset of presets.PRESET_IDS) {
      const report = engine.detectConflicts(presets.presetBindings(preset));
      eq(report.conflicts.map((item) => item.commandIds), [], preset + " 原生冲突");
    }
    return true;
  });

  check("3-conflicts", "把编辑命令改到撞键后返回冲突命令 ID（byCommand 双向）", () => {
    const bindings = presets.presetBindings("premiere");
    bindings["edit.splitAtPlayhead"] = "S"; // S 是 timeline.toggleSnap（同 timeline 作用域）
    const report = engine.detectConflicts(bindings);
    eq(report.conflicts.length, 1, "冲突条数");
    const conflict = report.conflicts[0];
    eq(conflict.commandIds.slice().sort(), ["edit.splitAtPlayhead", "timeline.toggleSnap"]);
    eq(conflict.binding, "S");
    eq(conflict.scope, "timeline");
    eq((report.byCommand.get("edit.splitAtPlayhead") ?? []).slice().sort(), ["timeline.toggleSnap"]);
    eq((report.byCommand.get("timeline.toggleSnap") ?? []).slice().sort(), ["edit.splitAtPlayhead"]);
    return { detail: { commandIds: conflict.commandIds, binding: conflict.binding } };
  });

  check("3-conflicts", "跨作用域同键不算冲突（Delete 在 library 与 subtitle 各一条）", () => {
    // 手搓一份跨域同键映射：global 的 undo 与 timeline 的某命令同按 Ctrl+Z。
    const bindings = presets.presetBindings("premiere");
    bindings["edit.razorToolToggle"] = "Ctrl+Z"; // timeline 作用域，与 global 的 undo 同键
    const report = engine.detectConflicts(bindings);
    eq(report.conflicts.map((item) => item.commandIds), [], "跨作用域不该报冲突");
    return true;
  });

  check("3-conflicts", "conflictsForBinding 预检与 applyRebind 覆盖后冲突清零", () => {
    const bindings = presets.presetBindings("premiere");
    const rivals = engine.conflictsForBinding(bindings, "edit.splitAtPlayhead", "S");
    eq(rivals, ["timeline.toggleSnap"]);
    const next = engine.applyRebind(bindings, "edit.splitAtPlayhead", "S", true);
    eq(next["edit.splitAtPlayhead"], "S");
    eq(next["timeline.toggleSnap"], "", "覆盖必须解绑对方，而不是两条命令挂同一个键");
    eq(engine.detectConflicts(next).conflicts.length, 0, "覆盖后应无冲突");
    // replaceConflicts=false 时保留冲突（UI 里"取消覆盖"分支）
    const kept = engine.applyRebind(bindings, "edit.splitAtPlayhead", "S", false);
    eq(engine.detectConflicts(kept).conflicts.length, 1, "不覆盖时应仍冲突");
    return true;
  });

  check("3-conflicts", "Resolve 方案按 §3.6 原样保留的 Ctrl+F 双绑定当前不冲突（cleanFeed 取 F11）", () => {
    const report = engine.detectConflicts(presets.presetBindings("resolve"));
    const found = report.conflicts.filter((item) => item.binding === "Ctrl+F");
    eq(found.length, 0, "Resolve 的 Ctrl+F 冲突条数");
    eq(presets.presetBindings("resolve")["preview.cleanFeed"], "F11");
    return true;
  });

  /* ===================================================================== *
   * 4. wb-keymap-v1 JSON 导入 / 导出
   * ===================================================================== */
  check("4-keymap-json", "导出形态：schema=wb-keymap-v1 + basePreset + overrides，可被自身解析器读回", () => {
    const config = { preset: "resolve", overrides: { "edit.splitAtPlayhead": "Ctrl+M" } };
    const text = engine.exportKeymapDocument(config);
    const parsed = JSON.parse(text);
    eq(parsed.schema, "wb-keymap-v1");
    eq(parsed.basePreset, "resolve");
    const back = engine.parseKeymapDocument(text);
    eq(back.ok, true, "round-trip ok");
    eq(back.document.basePreset, "resolve");
    eq(back.document.overrides["edit.splitAtPlayhead"], "Ctrl+M", "导入后必须规范化成规范形态");
    return { detail: { exported: JSON.parse(text) } };
  });

  check("4-keymap-json", "非法 schema 全部拒绝并给出 reasonKey", () => {
    const cases = [
      { label: "空文本", input: "   ", reason: "keymap.error.json.empty" },
      { label: "语法错", input: "{not json", reason: "keymap.error.json.syntax" },
      { label: "顶层是数组", input: "[]", reason: "keymap.error.json.shape" },
      { label: "schema 缺失", input: JSON.stringify({ basePreset: "premiere", overrides: {} }), reason: "keymap.error.json.schema" },
      { label: "schema 版本不对", input: JSON.stringify({ schema: "wb-keymap-v2", basePreset: "premiere", overrides: {} }), reason: "keymap.error.json.schema" },
      { label: "basePreset 非法", input: JSON.stringify({ schema: "wb-keymap-v1", basePreset: "vegas", overrides: {} }), reason: "keymap.error.json.preset" },
      { label: "overrides 是数组", input: JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: [] }), reason: "keymap.error.json.overrides" },
      {
        label: "绑定值不是字符串",
        input: JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: { "edit.splitAtPlayhead": 7 } }),
        reason: "keymap.error.json.binding",
      },
      {
        label: "绑定值无法解析",
        input: JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: { "edit.splitAtPlayhead": "Ctrl+K+L" } }),
        reason: "keymap.error.json.binding",
      },
      {
        label: "导入后自相冲突",
        input: JSON.stringify({ schema: "wb-keymap-v1", basePreset: "premiere", overrides: { "edit.splitAtPlayhead": "S" } }),
        reason: "keymap.error.json.conflict",
      },
    ];
    const results = [];
    for (const item of cases) {
      const parsed = engine.parseKeymapDocument(item.input);
      eq(parsed.ok, false, item.label + " 必须被拒");
      if (parsed.ok) continue;
      eq(parsed.reasonKey, item.reason, item.label + " reasonKey");
      results.push({ label: item.label, reasonKey: parsed.reasonKey });
    }
    return { detail: { rejected: results.length } };
  });

  check("4-keymap-json", "未知命令 ID 只记 warning 不阻断；显式空串保留为解绑", () => {
    const parsed = engine.parseKeymapDocument(
      JSON.stringify({
        schema: "wb-keymap-v1",
        basePreset: "premiere",
        overrides: { "ghost.command": "Ctrl+Q", "edit.splitAtPlayhead": "" },
      }),
    );
    eq(parsed.ok, true);
    eq(parsed.warnings, ["unknown-command:ghost.command"]);
    eq(parsed.document.overrides["ghost.command"], undefined, "未知命令不得进覆盖集");
    eq(parsed.document.overrides["edit.splitAtPlayhead"], "");
    return true;
  });

  check("4-keymap-json", "overridesFromBindings 只留与方案原值不同的条目", () => {
    const bindings = presets.presetBindings("premiere");
    bindings["edit.splitAtPlayhead"] = "Ctrl+M";
    const overrides = engine.overridesFromBindings("premiere", bindings);
    eq(Object.keys(overrides), ["edit.splitAtPlayhead"]);
    eq(overrides["edit.splitAtPlayhead"], "Ctrl+M");
    eq(engine.overridesFromBindings("premiere", presets.presetBindings("premiere")), {});
    return true;
  });

  check("4-keymap-json", "customKeymapsPayload 按方案分桶（切方案键位不丢）", () => {
    const payload = engine.customKeymapsPayload({
      premiere: { "edit.splitAtPlayhead": "Ctrl+M" },
      resolve: {},
      capcut: { "timeline.toggleSnap": "G" },
    });
    eq(Object.keys(payload).sort(), ["capcut", "premiere"], "空覆盖的方案不该落库");
    // configFromPrefs 从分桶里取当前方案那一片，并兼容老数据（平铺 overrides）
    const nested = engine.configFromPrefs("premiere", payload);
    eq(nested.preset, "premiere");
    eq(nested.overrides["edit.splitAtPlayhead"], "Ctrl+M");
    const flat = engine.configFromPrefs("premiere", { "edit.splitAtPlayhead": "Ctrl+J" });
    eq(flat.overrides["edit.splitAtPlayhead"], "Ctrl+J", "平铺形状必须也认");
    const unknownPreset = engine.configFromPrefs("nope", null);
    eq(unknownPreset.preset, "premiere", "未知方案回落默认");
    return true;
  });

  /* ===================================================================== *
   * 5. Scrubby 步进
   * ===================================================================== */
  check("5-scrubby", "默认 1×：8px = 2 步（每 4px 一步）", () => {
    eq(scrub.SCRUB_PIXELS_PER_STEP, 4);
    eq(scrub.scrubStep({ step: 1, deltaPixels: 8 }), 2);
    eq(scrub.scrubStep({ step: 0.5, deltaPixels: 8 }), 1);
    eq(scrub.scrubStep({ step: 1, deltaPixels: 0 }), 0);
    // 非法输入不炸：step<=0 按 1，delta 非数按 0
    eq(scrub.scrubStep({ step: 0, deltaPixels: 4 }), 1);
    eq(scrub.scrubStep({ step: Number.NaN, deltaPixels: 4 }), 1);
    eq(scrub.scrubStep({ step: 1, deltaPixels: Number.NaN }), 0);
    return true;
  });

  check("5-scrubby", "Shift 10× / Alt 0.1× / 两者同按回 1×（不卡死在 0 倍）", () => {
    eq(scrub.scrubStep({ step: 1, deltaPixels: 40, shiftKey: true }), 100);
    eq(scrub.scrubStep({ step: 1, deltaPixels: 40, altKey: true }), 1);
    eq(scrub.scrubStep({ step: 1, deltaPixels: 40, shiftKey: true, altKey: true }), 10);
    // ParamsPanel 的真参数：speed step=0.05，拖 40px → 0.5；Shift → 5；Alt → 0.05
    eq(scrub.scrubStep({ step: 0.05, deltaPixels: 40 }), 0.5);
    eq(scrub.scrubStep({ step: 0.05, deltaPixels: 40, shiftKey: true }), 5);
    eq(Number(scrub.scrubStep({ step: 0.05, deltaPixels: 40, altKey: true }).toFixed(4)), 0.05);
    return true;
  });

  check("5-scrubby", "上下限夹紧 + NaN 兜底 + min>max 收口到 min", () => {
    eq(scrub.clampValue(999, 0, 100), 100);
    eq(scrub.clampValue(-5, 0, 100), 0);
    eq(scrub.clampValue(5, 0, 100), 5);
    eq(scrub.clampValue(Number.NaN, 7, 100), 7);
    eq(scrub.clampValue(5, 10, 0), 10, "min>max 按 min 收口");
    // 真实参数边界：speed 0.25..4，slices 1..60
    eq(scrub.clampValue(9.9, 0.25, 4), 4);
    eq(scrub.clampValue(0.1, 0.25, 4), 0.25);
    eq(scrub.clampValue(75, 1, 60), 60);
    return true;
  });

  check("5-scrubby", "拖拽增量 + 夹紧 + 网格对齐：不会拖出边界也不会留浮点尾巴", () => {
    // speed: 0.05 步进，precision=2；从 1 往左拖 200px（=-50 步）应夹在 0.25
    const delta = scrub.scrubStep({ step: 0.05, deltaPixels: -200 });
    eq(delta, -2.5);
    const clamped = scrub.clampValue(1 + delta, 0.25, 4);
    eq(clamped, 0.25, "下限夹紧");
    eq(scrub.snapToStep(0.30000000000000004, 0.05, 2), 0.3, "浮点尾巴必须对齐到网格");
    eq(scrub.snapToStep(13, 1, 0), 13);
    eq(scrub.snapToStep(1.2345, 0.05, 2), 1.25);
    return true;
  });

  check("5-scrubby", "双击复原=回到该参数 defaultValue（并夹紧）", () => {
    // 组件里 onLabelDoubleClick 直接 commit(defaultValue)，commit = snapToStep(clampValue(...))
    const specs = [
      { defaultValue: 0, min: -24, max: 12, step: 0.5, precision: 1 },
      { defaultValue: 1, min: 0.25, max: 4, step: 0.05, precision: 2 },
      { defaultValue: 6, min: 1, max: 60, step: 1, precision: 0 },
      { defaultValue: 0.35, min: 0.05, max: 2, step: 0.05, precision: 2 },
    ];
    for (const spec of specs) {
      const restored = scrub.snapToStep(scrub.clampValue(spec.defaultValue, spec.min, spec.max), spec.step, spec.precision);
      eq(restored, spec.defaultValue, "default " + spec.defaultValue);
    }
    return true;
  });

  check("5-scrubby", "键盘直输解析（Enter 提交 / 非法保留旧值）", () => {
    eq(scrub.parseTypedValue("12.5", 0, 100), 12.5);
    eq(scrub.parseTypedValue(" 3 ", 0, 100), 3);
    eq(scrub.parseTypedValue("abc", 0, 100), null);
    eq(scrub.parseTypedValue("", 0, 100), null);
    eq(scrub.parseTypedValue("999", 0, 100), 100);
    eq(scrub.parseTypedValue("-3", 0, 100), 0);
    eq(scrub.parseTypedValue(".5", 0, 100), 0.5);
    return true;
  });

  /* ===================================================================== *
   * 6. 右键多选
   * ===================================================================== */
  const ROWS = ["a", "b", "c", "d", "e"];

  check("6-multiselect", "单选：清空原选择并把锚点落到该行", () => {
    let state = selection.applySelection(selection.emptySelection(), ROWS, "b", "plain");
    eq(state.selected, ["b"]);
    eq(state.anchor, "b");
    state = selection.applySelection(state, ROWS, "d", "plain");
    eq(state.selected, ["d"], "普通点击必须替换而不是追加");
    eq(state.anchor, "d");
    return true;
  });

  check("6-multiselect", "Ctrl 切换：加入 → 再点取消；清空到 0 行时锚点归 null", () => {
    let state = selection.emptySelection();
    state = selection.applySelection(state, ROWS, "a", "toggle");
    eq(state.selected, ["a"]);
    state = selection.applySelection(state, ROWS, "c", "toggle");
    eq(state.selected, ["a", "c"]);
    state = selection.applySelection(state, ROWS, "a", "toggle");
    eq(state.selected, ["c"], "再点同一行应取消");
    state = selection.applySelection(state, ROWS, "c", "toggle");
    eq(state.selected, []);
    eq(state.anchor, null, "取消到空时锚点必须清掉");
    return true;
  });

  check("6-multiselect", "Shift 连选：正向区间、反向区间、以及锚点保持不变可反复拉", () => {
    let state = selection.applySelection(selection.emptySelection(), ROWS, "b", "plain");
    state = selection.applySelection(state, ROWS, "d", "range");
    eq(state.selected, ["b", "c", "d"], "正向连选");
    eq(state.anchor, "b", "锚点保持 b");
    const reversed = selection.applySelection(state, ROWS, "a", "range");
    eq(reversed.selected, ["a", "b"], "反向连选替换区间（与资源管理器一致）");
    eq(reversed.anchor, "b", "反向连选锚点不变");
    // 目标行不在行序里时原样返回（防幽灵 id）
    eq(selection.applySelection(reversed, ROWS, "zz", "range"), reversed);
    return true;
  });

  check("6-multiselect", "手势推导：Ctrl 优先于 Shift，Meta 等同 Ctrl", () => {
    eq(selection.gestureFromModifiers({ ctrlKey: true, shiftKey: true }), "toggle");
    eq(selection.gestureFromModifiers({ metaKey: true }), "toggle");
    eq(selection.gestureFromModifiers({ shiftKey: true }), "range");
    eq(selection.gestureFromModifiers({}), "plain");
    return true;
  });

  check("6-multiselect", "右键落在选区内保留批量、落在选区外收敛到单行", () => {
    let state = selection.applySelection(selection.emptySelection(), ROWS, "a", "plain");
    state = selection.applySelection(state, ROWS, "b", "toggle");
    const inside = selection.selectionForContextMenu(state, "a");
    eq(inside.isBulk, true);
    eq(inside.selection.selected.slice().sort(), ["a", "b"]);
    const outside = selection.selectionForContextMenu(state, "d");
    eq(outside.isBulk, false);
    eq(outside.selection.selected, ["d"], "右键选区外必须收敛，避免误删");
    // 单行选区右键不算批量
    const single = selection.selectionForContextMenu(selection.applySelection(selection.emptySelection(), ROWS, "c", "plain"), "c");
    eq(single.isBulk, false);
    return true;
  });

  check("6-multiselect", "批量右键菜单：分组标题带「已选 N 行」，且按当前选择决定可用性", () => {
    const rows = ROWS.map((id, index) => ({ id, index: index + 1, start: index * 1000, end: index * 1000 + 900, text: id }));
    const deps = {
      selected: ["b", "c", "d"],
      rows,
      onSplit: () => undefined,
      onOptimize: () => undefined,
      onToggleKey: null,
      onMergeNext: null,
      onInsert: null,
      onDelete: null,
    };
    const groups = subtitleMenu.buildSubtitleMenu(deps);
    eq(groups.length, 1);
    eq(groups[0].id, "subtitle.bulk");
    const ids = groups[0].items.filter((item) => item !== "separator").map((item) => item.id);
    ok(ids.includes("subtitle.split") && ids.includes("subtitle.aiOptimize") && ids.includes("subtitle.delete"), "批量菜单必须带分割/优化/删除");
    const available = subtitleMenu.subtitleMenuAvailability(deps);
    eq(available.split, false, "多选时不能分割（一次右键切多刀是三个动作）");
    eq(available.optimize, true, "多选时 AI 优化可批量");
    eq(available.insert, false, "多选时上下插入语义模糊，必须禁用");
    eq(available.remove, false, "onDelete=null 时如实禁用");
    // 单选且不在最后一行：分割/合并都可用
    const singleDeps = { ...deps, selected: ["b"], onMergeNext: () => undefined };
    eq(subtitleMenu.subtitleMenuAvailability(singleDeps), {
      split: true,
      optimize: true,
      toggleKey: false,
      mergeNext: true,
      insert: false,
      remove: false,
    });
    return true;
  });

  check("6-multiselect", "批量 RPC 的 ids 顺序按行序（orderedSelection）", () => {
    eq(selection.orderedSelection(ROWS, ["d", "a", "c"]), ["a", "c", "d"]);
    eq(selection.orderedSelection(ROWS, []), []);
    const range = selection.contiguousRange(ROWS, ["d", "b"]);
    eq(range, { start: 1, end: 3 });
    eq(selection.canMergeNext(ROWS, ["d", "e"]), false, "末行不能再与下一行合并");
    eq(selection.canMergeNext(ROWS, ["c", "d"]), true);
    eq(selection.canMergeNext(ROWS, ["b", "d"]), true, "非连续也按最小连续区间算能否合并");
    return true;
  });

  /* ===================================================================== *
   * 7. 拖拽结果按阶段过滤
   * ===================================================================== */
  const probe = {
    files: [
      { path: "C:\\m\\a.mp4", name: "a.mp4", kind: "video", size: 1024 },
      { path: "C:\\m\\b.mkv", name: "b.mkv", kind: "video", size: 2048 },
      { path: "C:\\m\\c.m4a", name: "c.m4a", kind: "audio", size: 512 },
      { path: "C:\\m\\d.srt", name: "d.srt", kind: "subtitle", size: 128 },
      { path: "C:\\m\\e.ass", name: "e.ass", kind: "subtitle", size: 256 },
      { path: "C:\\m\\f.png", name: "f.png", kind: "image", size: 64 },
    ],
    rejected: [{ path: "C:\\m\\gone.mp4", reason: "路径不存在" }],
  };

  check("7-drop-filter", "素材库/采集/切片/合并只收视频音频，字幕与图片进 skipped", () => {
    for (const stage of ["capture", "library", "clip", "merge"]) {
      const filtered = intake.filterDropForStage(probe, stage);
      eq(filtered.accepted.map((file) => file.kind), ["video", "video", "audio"], stage + " accepted");
      eq(filtered.skipped.map((file) => file.name), ["d.srt", "e.ass", "f.png"], stage + " skipped");
      eq(filtered.rejected.length, 1, stage + " rejected 原样透传");
    }
    return true;
  });

  check("7-drop-filter", "字幕台/总结台只收字幕（视频音频在这一阶段是 skipped 不是错误）", () => {
    for (const stage of ["subtitle", "summary"]) {
      const filtered = intake.filterDropForStage(probe, stage);
      eq(filtered.accepted.map((file) => file.name), ["d.srt", "e.ass"], stage + " accepted");
      eq(filtered.skipped.map((file) => file.kind), ["video", "video", "audio", "image"], stage + " skipped");
    }
    return true;
  });

  check("7-drop-filter", "发布台不接受任何拖入（stageAcceptsDrop=false）", () => {
    eq(intake.stageAcceptsDrop("publish"), false);
    const filtered = intake.filterDropForStage(probe, "publish");
    eq(filtered.accepted, []);
    eq(filtered.skipped.length, probe.files.length);
    for (const stage of ["capture", "library", "subtitle", "summary", "clip", "merge"]) {
      eq(intake.stageAcceptsDrop(stage), true, stage + " 必须接受拖入");
    }
    return true;
  });

  check("7-drop-filter", "摘要文案与 tone 跟随过滤结果（全跳过/全拒绝/有接受）", () => {
    // 素材库阶段：probe 里还有 1 条 rejected ⇒ 有接受也有拒绝时按 warn 报拒绝条数
    const library = intake.filterDropForStage(probe, "library");
    eq(library.accepted.length, 3);
    eq(intake.summarizeDrop(library), { key: "drop.result.rejected", vars: { count: 1 }, tone: "warn" });
    // 只有接受、没有拒绝 ⇒ ok
    eq(intake.summarizeDrop(intake.filterDropForStage({ files: probe.files, rejected: [] }, "library")), {
      key: "drop.result.ok",
      vars: { count: 3 },
      tone: "ok",
    });
    const subtitleOnly = intake.filterDropForStage({ files: [probe.files[3]], rejected: [] }, "library");
    eq(intake.summarizeDrop(subtitleOnly).key, "drop.result.empty", "全跳过 → empty");
    eq(intake.summarizeDrop(subtitleOnly).tone, "warn");
    const rejectedOnly = intake.filterDropForStage({ files: [], rejected: probe.rejected }, "library");
    eq(intake.summarizeDrop(rejectedOnly).key, "drop.result.rejected");
    eq(intake.summarizeDrop(rejectedOnly).tone, "error");
    return true;
  });

  check("7-drop-filter", "展示行路径经 path-utils 折叠（不自己切分隔符），文件名兜底", () => {
    const rows = intake.toDisplayRows(
      [{ path: "C:\\Users\\me\\very\\deep\\folder\\clip.mp4", name: "", kind: "video", size: 3 }],
      28,
    );
    eq(rows.length, 1);
    ok(rows[0].displayPath.length <= 30, "折叠后长度应受控: " + rows[0].displayPath);
    eq(rows[0].name, "clip.mp4", "name 为空时用 basename 兜底");
    ok(rows[0].displayPath.includes("…") || rows[0].displayPath.includes("clip.mp4"), "折叠后仍能认出文件名或省略号");
    eq(intake.formatBytes(0), "0 B");
    ok(intake.formatBytes(2048).startsWith("2"), "2048 应显示成 2 开头的单位: " + intake.formatBytes(2048));
    return { detail: { displayPath: rows[0].displayPath, formatted: intake.formatBytes(2048) } };
  });

  check("7-drop-filter", "路径桥缺失/抛错时收敛为空数组（不抛到 UI）", () => {
    eq(intake.resolveDroppedPaths([{ name: "x" }], undefined), []);
    eq(intake.resolveDroppedPaths([{ name: "x" }], () => { throw new Error("no bridge"); }), []);
    eq(intake.resolveDroppedPaths([{ name: "x" }], () => "  "), []);
    eq(intake.resolveDroppedPaths([{ name: "x" }, { name: "y" }], (file) => (file.name === "x" ? "C:\\x.mp4" : "")), ["C:\\x.mp4"]);
    return true;
  });

  /* ===================================================================== *
   * 8. 命令面板模糊搜索（E2E 场景 a 的纯逻辑底座）
   * ===================================================================== */
  check("8-palette", "子序列模糊匹配：连续命中得分高于分散命中，完全不含返回 0", () => {
    ok(palette.fuzzyScore("播放/暂停", "播放") > 0, "中文子串必须命中");
    ok(palette.fuzzyScore("命令面板", "mlmb".replace("mlmb", "mlmb")) === 0, "不存在的拉丁子序列必须 0");
    const contiguous = palette.fuzzyScore("keymap settings", "keymap");
    const scattered = palette.fuzzyScore("k-e-y-m-a-p", "keymap");
    ok(contiguous > scattered, "连续命中应高于分散命中: " + contiguous + " vs " + scattered);
    eq(palette.fuzzyScore("anything", ""), 1, "空查询恒命中");
    return true;
  });

  check("8-palette", "过滤保持稳定排序（同分按原顺序），关键词列也参与匹配", () => {
    const entries = [
      { id: "cmd:1", title: "播放/暂停", subtitle: "transport", shortcut: "Space", keywords: "transport.playPause" },
      { id: "cmd:2", title: "分割", subtitle: "timeline", shortcut: "Ctrl+K", keywords: "edit.splitAtPlayhead" },
      { id: "stage:subtitle", title: "字幕台", subtitle: "切换到字幕台", shortcut: "", keywords: "stage subtitle" },
    ];
    const byKeyword = palette.filterPaletteEntries(entries, "splitAtPlayhead");
    eq(byKeyword.map((entry) => entry.id), ["cmd:2"], "命令 ID 参与匹配");
    const byStage = palette.filterPaletteEntries(entries, "subtitle");
    // 标题命中必须排在前面；关键词列（command id）是独立一条腿，单独用 latin 词验。
    eq(byStage[0].id, "stage:subtitle", "标题命中应排第一: " + JSON.stringify(byStage.map((entry) => entry.id)));
    const byKeywordLatin = palette.filterPaletteEntries(entries, "playPause");
    eq(byKeywordLatin.map((entry) => entry.id), ["cmd:1"], "关键词（命令 ID）列参与匹配");
    // 关键词命中按 0.8 加权：同样的词在标题里出现时分数更高
    const titleHit = palette.scorePaletteEntry({ title: "playPause", subtitle: "", keywords: "" }, "playPause");
    const keywordHit = palette.scorePaletteEntry({ title: "别的", subtitle: "", keywords: "playPause" }, "playPause");
    ok(titleHit > keywordHit, "标题命中应高于等长关键词命中: " + titleHit + " vs " + keywordHit);
    eq(palette.filterPaletteEntries(entries, "").map((entry) => entry.id), entries.map((entry) => entry.id), "空查询原序返回");
    return true;
  });

  /* ===================================================================== *
   * 9. 命令 ID 覆盖面（三方案 × 21+ 命令，防止方案表悄悄少一条）
   * ===================================================================== */
  check("9-coverage", "§3.6 的 20 条命令 + 6 条工作区命令全部在册且键名唯一（D17.1 六阶段收口）", () => {
    const ids = presets.KEYMAP_COMMAND_IDS;
    const required = [
      "transport.playPause",
      "transport.shuttleBack",
      "transport.shuttleStop",
      "transport.shuttleFwd",
      "transport.stepBack",
      "transport.stepFwd",
      "mark.in",
      "mark.out",
      "edit.splitAtPlayhead",
      "edit.razorToolToggle",
      "edit.rippleDelete",
      "timeline.zoomIn",
      "timeline.zoomOut",
      "timeline.fitAll",
      "timeline.toggleSnap",
      "history.undo",
      "history.redo",
      "global.commandPalette",
      "global.search",
      "preview.cleanFeed",
    ];
    const missing = required.filter((id) => !ids.includes(id));
    eq(missing, [], "缺少的命令");
    eq(new Set(ids).size, ids.length, "命令 ID 必须唯一");
    for (let index = 1; index <= 6; index += 1) {
      eq(presets.findCommand("workspace." + index)?.scope, "workspace", "workspace." + index);
      eq(presets.presetBindings("premiere")["workspace." + index], "Ctrl+" + index, "workspace." + index + " 绑定");
    }
    // D17.1 六阶段收口：不复存在第 7 条工作区命令，旧键也不能被静默保留成"第 7 个阶段"。
    eq(presets.findCommand("workspace.7"), undefined, "workspace.7 必须已移除");
    eq(presets.presetBindings("premiere")["workspace.7"], undefined, "workspace.7 不得仍有键位");
    return { detail: { commands: ids.length } };
  });

  check("9-coverage", "阶段 → 作用域：字幕台先 subtitle 再 timeline，总结台/历史 publish 键均无 timeline", () => {
    const subtitle = engine.scopesForStage("subtitle");
    ok(subtitle.indexOf("subtitle") < subtitle.indexOf("timeline"), "字幕台必须先匹配 subtitle");
    eq(engine.scopesForStage("summary"), ["transport", "global", "workspace"], "总结台作用域");
    ok(engine.scopesForStage("summary").indexOf("timeline") < 0, "总结台不得落到 timeline");
    // 历史 publish 键已并入总结台：即使仍被旧布局直接喂进来，也绝不能命中 timeline。
    ok(engine.scopesForStage("publish").indexOf("timeline") < 0, "历史 publish 键不得落到 timeline");
    // 不存在的阶段回落默认序，不能返回 undefined
    ok(Array.isArray(engine.scopesForStage("nope")) && engine.scopesForStage("nope").length > 0);
    return true;
  });

  /* ===================================================================== *
   * 汇总
   * ===================================================================== */
  uncovered.push("ScrubbyNumberInput 的真实指针拖拽（pointerdown/pointermove/shift/alt/双击）：需要真 DOM + 事件流，由 e2e/m4/run.mjs 的 E 组覆盖。");
  uncovered.push("拖拽路径桥 getPathForFile（preload 内 webUtils）：需要真 Electron 渲染进程，由 run.mjs 的 C 组覆盖。");
  uncovered.push("命令面板的 Ctrl+Shift+P 全局热键与 Esc 退出：DOM 事件绑定，由 run.mjs 的 A 组覆盖。");
  uncovered.push("三皮肤 × 双视口视觉与 Dockview 标签栏颜色同步：需要 getComputedStyle，由 run.mjs 的 F 组覆盖。");

  const failed = checks.filter((entry) => !entry.pass);
  console.log("");
  console.log("未覆盖（纯函数层覆盖不到，需真窗 E2E）：");
  for (const line of uncovered) console.log("  - " + line);
  console.log("");
  console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  console.log("[m4-unit] VERDICT " + (failed.length === 0 ? "PASS" : "FAIL"));

  // 证据落点：tests/evidence/M4/unit-checks.json（唯一可写面）
  try {
    const evidenceDir = path.join(desktop, "tests", "evidence", "M4");
    fs.mkdirSync(evidenceDir, { recursive: true });
    const record = {
      generatedAt: new Date().toISOString(),
      node: process.version,
      verdict: failed.length === 0 ? "pass" : "fail",
      totals: { checks: checks.length, passed: checks.length - failed.length, failed: failed.length },
      checks,
      uncovered,
      desktop,
    };
    fs.writeFileSync(path.join(evidenceDir, "unit-checks.json"), JSON.stringify(record, null, 2) + "\n", "utf8");
    console.log("[unit-metrics] " + path.join(evidenceDir, "unit-checks.json"));
  } catch (error) {
    console.log("[warn] 证据落盘失败（不影响判定）：" + String(error && error.message ? error.message : error));
  }

  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
