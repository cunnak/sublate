/**
 * tests/unit/unit-checks.mjs —— Sublate Phase 1 前端改动的无头单测。
 * ---------------------------------------------------------------------------
 * 仓库没有 vitest / jest / jsdom（node_modules 里都没有），所以这里用 Vite 的 SSR
 * 加载器把 `src/**` 的 .ts / .tsx 当模块拉进来，React 与 react-dom/server 由 runner
 * 直接 import（走 node 解析，和 ssrLoadModule 拿到的是同一份实例，hooks 才不会炸）。
 *
 * 覆盖：
 *   A. refresh-spin 纯逻辑核（500ms 下限 / Promise 未 settle 持续转 / 减少动态效果 /
 *      dispose / 同步抛错收尾重抛 / remainingSpinMs / prefersReducedMotion）
 *   B. zh-CN 与 en-US 键集完全相等
 *   C. clipSpecSummaryKeys 三段映射与未知回落
 *   D. thinkingProtocolLabelKey 五个取值 + unknown 回落，标签里不漏裸枚举
 *   E. jobRowIconKind 四分类
 *   F. SSR 渲染 RecentDownloadsSection：空 target_title 回落「下载批次」，job_xxx 不进可见文案
 *   G. 静态契约：ClipPage / timeline.css / business-pages.css 的必需与禁用标记
 *   H. 红线：src/styles 除 tokens.css 外零硬编码颜色；src 下零原生 <select>
 *
 * 输出沿用仓库 e2e 各批次 unit-checks.mjs 的 `ok=N red=M` 风格。
 */
import fs from "node:fs";
import path from "node:path";

import { createServer } from "vite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const CWD = process.cwd();
let ok = 0;
let red = 0;
const fails = [];

function check(group, name, cond, detail) {
  if (cond) {
    ok += 1;
    return;
  }
  red += 1;
  fails.push("[" + group + "] " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
}

const server = await createServer({
  root: CWD,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});
const load = (specifier) => server.ssrLoadModule(specifier);
const read = (relative) => fs.readFileSync(path.join(CWD, relative), "utf8");

try {
  // ------------------------------------------------------------------ A
  const spin = await load("/src/components/ui/refresh-spin.ts");

  check("A", "REFRESH_SPIN_MIN_MS 为 500", spin.REFRESH_SPIN_MIN_MS === 500, spin.REFRESH_SPIN_MIN_MS);
  check("A", "REFRESH_SPIN_CLASS 为 wb-refresh-spin", spin.REFRESH_SPIN_CLASS === "wb-refresh-spin", spin.REFRESH_SPIN_CLASS);
  check("A", "remainingSpinMs 未转满返回差值", spin.remainingSpinMs(0, 200, 500) === 300);
  check("A", "remainingSpinMs 超时返回 0", spin.remainingSpinMs(0, 900, 500) === 0);
  check("A", "remainingSpinMs 时钟回拨按未转处理", spin.remainingSpinMs(1000, 500, 500) === 500);

  {
    let now = 1000;
    const timers = [];
    let spinning = null;
    const s = spin.createRefreshSpinner({
      now: () => now,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
      clearTimer: () => {},
      setSpinning: (v) => { spinning = v; },
      isReducedMotion: () => false,
    });
    s.trigger(() => undefined);
    check("A", "点击即开始旋转", spinning === true);
    check("A", "同步动作也要排满 500ms 才停", timers.length === 1 && timers[0].ms === 500, timers.map((t) => t.ms));
    timers[0].fn();
    check("A", "定时器到点后停转", spinning === false);
  }

  {
    let now = 0;
    const timers = [];
    let spinning = null;
    let resolvePending;
    const pending = new Promise((resolve) => { resolvePending = resolve; });
    const s = spin.createRefreshSpinner({
      now: () => now,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
      clearTimer: () => {},
      setSpinning: (v) => { spinning = v; },
      isReducedMotion: () => false,
    });
    s.trigger(() => pending);
    check("A", "Promise 未 settle 时不排停转定时器（一直转）", timers.length === 0 && spinning === true, { timers: timers.length, spinning });
    now = 2000;
    resolvePending();
    await pending;
    await Promise.resolve();
    check("A", "settle 后按剩余时间排定时器（已超一圈则为 0ms）", timers.length === 1 && timers[0].ms === 0, timers.map((t) => t.ms));
    timers[0].fn();
    check("A", "settle 后最终停转", spinning === false);
  }

  {
    let calls = 0;
    let spinning = null;
    let timers = 0;
    const s = spin.createRefreshSpinner({
      setTimer: () => { timers += 1; return timers; },
      clearTimer: () => {},
      setSpinning: (v) => { spinning = v; },
      isReducedMotion: () => true,
    });
    s.trigger(() => { calls += 1; });
    check("A", "减少动态效果下动作照跑", calls === 1);
    check("A", "减少动态效果下不强制旋转", spinning === null && timers === 0, { spinning, timers });
  }

  {
    const timers = [];
    let cleared = 0;
    let spinning = null;
    let calls = 0;
    const s = spin.createRefreshSpinner({
      now: () => 0,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
      clearTimer: () => { cleared += 1; },
      setSpinning: (v) => { spinning = v; },
      isReducedMotion: () => false,
    });
    s.trigger(() => { calls += 1; });
    s.dispose();
    check("A", "dispose 清掉所有在飞 timer", cleared === 1, cleared);
    timers[0].fn();
    check("A", "dispose 后在飞 timer 触发也不再回调 setSpinning", spinning === true, spinning);
    s.trigger(() => { calls += 1; });
    check("A", "dispose 后 trigger 不再执行动作", calls === 1, calls);
  }

  {
    const timers = [];
    let spinning = null;
    let message = null;
    const s = spin.createRefreshSpinner({
      now: () => 0,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
      clearTimer: () => {},
      setSpinning: (v) => { spinning = v; },
      isReducedMotion: () => false,
    });
    try {
      s.trigger(() => { throw new Error("boom"); });
    } catch (caught) {
      message = caught instanceof Error ? caught.message : String(caught);
    }
    check("A", "同步抛错原样重抛", message === "boom", message);
    check("A", "同步抛错也先收尾（已排停转定时器）", timers.length === 1 && spinning === true, { timers: timers.length, spinning });
  }

  check("A", "prefersReducedMotion 认系统偏好", spin.prefersReducedMotion({ matches: (q) => q.includes("reduce"), rootDataset: {} }) === true);
  check("A", "prefersReducedMotion 认 data-motion=reduced", spin.prefersReducedMotion({ matches: () => false, rootDataset: { motion: "reduced" } }) === true);
  check("A", "prefersReducedMotion 忽略旧属性 data-reduce-motion / reduceMotion", spin.prefersReducedMotion({ matches: () => false, rootDataset: { reduceMotion: "true" } }) === false);
  check("A", "prefersReducedMotion 两条腿都没命中为 false", spin.prefersReducedMotion({ matches: () => false, rootDataset: {} }) === false);
  {
    const prevMatchMedia = globalThis.window?.matchMedia;
    const prevDataset = globalThis.document?.documentElement?.dataset;
    try {
      globalThis.document = { documentElement: { dataset: { motion: "reduced" } } };
      globalThis.window = { matchMedia: () => ({ matches: false }) };
      check("A", "data-motion=reduced 下 prefersReducedMotion 默认环境返回 true", spin.prefersReducedMotion() === true);
      let reducedCalls = 0;
      let reducedSpinning = null;
      const reducedSpinner = spin.createRefreshSpinner({
        isReducedMotion: () => spin.prefersReducedMotion(),
        setSpinning: (v) => { reducedSpinning = v; },
      });
      reducedSpinner.trigger(() => { reducedCalls += 1; });
      check("A", "data-motion=reduced 下 createRefreshSpinner 动作执行且不挂旋转", reducedCalls === 1 && reducedSpinning === null);
      reducedSpinner.dispose();
      globalThis.document.documentElement.dataset.motion = "full";
      check("A", "切回 data-motion=full 后恢复未减弱状态", spin.prefersReducedMotion() === false);
    } finally {
      if (prevDataset === undefined) { try { delete globalThis.document; } catch {} }
      else globalThis.document.documentElement.dataset = prevDataset;
      if (prevMatchMedia === undefined) { try { delete globalThis.window; } catch {} }
      else globalThis.window.matchMedia = prevMatchMedia;
    }
  }

  // ------------------------------------------------------------------ B
  const zh = (await load("/src/i18n/zh-CN.ts")).zhCN;
  const en = (await load("/src/i18n/en-US.ts")).enUS;
  const zhKeys = Object.keys(zh);
  const enKeys = Object.keys(en);
  const missingEn = zhKeys.filter((key) => !Object.prototype.hasOwnProperty.call(en, key));
  const extraEn = enKeys.filter((key) => !Object.prototype.hasOwnProperty.call(zh, key));
  check("B", "zh-CN 与 en-US 键集完全相等", missingEn.length === 0 && extraEn.length === 0, {
    missingEn: missingEn.slice(0, 10),
    extraEn: extraEn.slice(0, 10),
    zhCount: zhKeys.length,
    enCount: enKeys.length,
  });
  // `scrubby.unit` 是仓库里有意留空的哨兵键（两本字典都空），不算漏翻。
  const EMPTY_ALLOWED = new Set(["scrubby.unit"]);
  const emptyZh = zhKeys.filter((key) => !EMPTY_ALLOWED.has(key) && (typeof zh[key] !== "string" || zh[key].trim() === ""));
  const emptyEn = enKeys.filter((key) => !EMPTY_ALLOWED.has(key) && (typeof en[key] !== "string" || en[key].trim() === ""));
  check("B", "两本字典都没有漏翻的空值（哨兵键除外）", emptyZh.length === 0 && emptyEn.length === 0, { emptyZh: emptyZh.slice(0, 10), emptyEn: emptyEn.slice(0, 10) });

  // ------------------------------------------------------------------ C
  const clipLogic = await load("/src/pages/clip/clip-logic.ts");
  check(
    "C",
    "已知三元组映射到三段词条",
    JSON.stringify(clipLogic.clipSpecSummaryKeys("9x16", "fast", "hard"))
      === JSON.stringify(["clip.specSummary.aspect.9x16", "clip.spec.fast", "clip.specSummary.subtitle.hard"]),
    clipLogic.clipSpecSummaryKeys("9x16", "fast", "hard"),
  );
  check(
    "C",
    "未知值回落默认而不是裸显枚举",
    JSON.stringify(clipLogic.clipSpecSummaryKeys("bogus", "bogus", "bogus"))
      === JSON.stringify(["clip.specSummary.aspect.16x9", "clip.spec.precise", "clip.specSummary.subtitle.none"]),
    clipLogic.clipSpecSummaryKeys("bogus", "bogus", "bogus"),
  );
  check(
    "C",
    "历史 1x1 归一化为 16x9 摘要词条",
    clipLogic.normalizeClipAspect("1x1") === "16x9"
      && clipLogic.clipSpecSummaryKeys("1x1", "fast", "soft")[0] === "clip.specSummary.aspect.16x9",
    clipLogic.clipSpecSummaryKeys("1x1", "fast", "soft"),
  );
  {
    const parsed = clipLogic.toClipPayload({
      duration_ms: 60000,
      subtitle_health: { count: 42, long_count: 5, max_chars: 68, max_dur_ms: 15200 },
    });
    check(
      "C",
      "toClipPayload 解析 subtitle_health 四个字段",
      parsed.subtitleHealth.count === 42
        && parsed.subtitleHealth.longCount === 5
        && parsed.subtitleHealth.maxChars === 68
        && parsed.subtitleHealth.maxDurMs === 15200,
      parsed.subtitleHealth,
    );
    const fallbackEmpty = clipLogic.toClipPayload({});
    check(
      "C",
      "toClipPayload 缺省 subtitle_health 时回落全 0",
      fallbackEmpty.subtitleHealth.count === 0
        && fallbackEmpty.subtitleHealth.longCount === 0
        && fallbackEmpty.subtitleHealth.maxChars === 0
        && fallbackEmpty.subtitleHealth.maxDurMs === 0,
      fallbackEmpty.subtitleHealth,
    );
    const fallbackBad = clipLogic.toClipPayload({
      subtitle_health: { count: -3, long_count: "bad", max_chars: null, max_dur_ms: -100 },
    });
    check(
      "C",
      "toClipPayload 异常 subtitle_health 边界值回落全 0",
      fallbackBad.subtitleHealth.count === 0
        && fallbackBad.subtitleHealth.longCount === 0
        && fallbackBad.subtitleHealth.maxChars === 0
        && fallbackBad.subtitleHealth.maxDurMs === 0,
      fallbackBad.subtitleHealth,
    );
  }

  // ------------------------------------------------------------------ D
  const protocol = await load("/src/components/llm-thinking-protocol.ts");
  check(
    "D",
    "取值集合逐字对齐 config.THINKING_PROTOCOLS",
    JSON.stringify([...protocol.THINKING_PROTOCOL_VALUES])
      === JSON.stringify(["auto", "enable_thinking", "chat_template", "reasoning_effort", "reasoning_budget"]),
    protocol.THINKING_PROTOCOL_VALUES,
  );
  for (const value of protocol.THINKING_PROTOCOL_VALUES) {
    const key = protocol.thinkingProtocolLabelKey(value);
    const label = zh[key];
    check("D", "标签存在且不含裸枚举：" + value, typeof label === "string" && label.length > 0 && !label.includes(value), { value, key, label });
  }
  check("D", "未知取值回落到 unknown 词条", protocol.thinkingProtocolLabelKey("nope") === "llm.toolkit.thinkingProtocol.unknown");
  check("D", "未知取值的标签不含原值", !String(zh[protocol.thinkingProtocolLabelKey("nope")]).includes("nope"), zh[protocol.thinkingProtocolLabelKey("nope")]);
  check("D", "isKnownThinkingProtocol 白名单判定", protocol.isKnownThinkingProtocol("auto") === true && protocol.isKnownThinkingProtocol("nope") === false);

  // ------------------------------------------------------------------ E
  const jobsLogic = await load("/src/panels/jobs-logic.ts");
  check("E", "failed 归类", jobsLogic.jobRowIconKind("failed") === "failed");
  check("E", "running / queued 归类", jobsLogic.jobRowIconKind("running") === "running" && jobsLogic.jobRowIconKind("queued") === "running");
  check("E", "done 家族归类", ["done", "completed", "success", "succeeded"].every((s) => jobsLogic.jobRowIconKind(s) === "done"));
  check("E", "其它与空值归类", jobsLogic.jobRowIconKind("canceled") === "other" && jobsLogic.jobRowIconKind(null) === "other" && jobsLogic.jobRowIconKind(undefined) === "other");

  // ------------------------------------------------------------------ F
  const recent = await load("/src/pages/capture/RecentDownloadsSection.tsx");
  const html = renderToStaticMarkup(React.createElement(recent.RecentDownloadsSection, {
    rows: [{ id: "job_abc123", status: "succeeded", target_title: "", result: { items: [] } }],
    backends: null,
    loading: false,
    busyId: "",
    onRetry: () => {},
    onRefresh: () => {},
  }));
  const visible = html.replace(/\s(?:title|data-testid|aria-label|id|for)="[^"]*"/g, "");
  check("F", "空 target_title 回落「下载批次」", visible.includes("下载批次"), visible.slice(0, 400));
  check("F", "可见文案里不出现 job_xxx", !/job_/.test(visible), visible.slice(0, 400));
  check("F", "jobId 只留在 title 提示里", html.includes('title="job_abc123"'), html.slice(0, 400));

  // ------------------------------------------------------------------ G
  const clipPage = read("src/pages/ClipPage.tsx");
  // 各分区卡片是独立子组件，testid 落在子组件里；契约要跨这几个文件一起看。
  const clipSources = [
    "src/pages/ClipPage.tsx",
    "src/pages/clip/VerticalFocusSection.tsx",
    "src/pages/clip/BgmControls.tsx",
    "src/pages/clip/CoverCopySection.tsx",
    "src/pages/clip/ExportQueueSection.tsx",
  ].map(read).join("\n");
  for (const testId of [
    "clip-spec-summary",
    "clip-help",
    "clip-guide",
    "clip-batch-export",
    "clip-publish-section",
    "clip-fold-vertical",
    "clip-fold-bgm",
  ]) {
    check("G", "ClipPage 保留 " + testId, clipPage.includes(testId));
  }
  /* 吸底栏的「导出当前」与顶栏那一颗同动作同文案：同一屏不许有两颗。 */
  check("G", "ClipPage 不再有第二颗 clip-export-single", !clipPage.includes("clip-export-single"));
  check("G", "顶栏 clip-export 仍在", clipPage.includes("data-testid=\"clip-export\""));
  for (const testId of [
    "clip-vertical-section",
    "clip-bgm-section",
    "clip-cover-section",
    "clip-copy-section",
    "clip-exports-section",
    "clip-nle-section",
  ]) {
    check("G", "切片台保留分区 testid " + testId, clipSources.includes(testId));
  }
  check("G", "ClipPage 不再有 clip-kit-section", !clipPage.includes("clip-kit-section"));
  check("G", "ClipPage 不再引用 inspector.tab.kit", !clipPage.includes("inspector.tab.kit"));
  check("G", "zh-CN 字典不再有 inspector.tab.kit", !Object.prototype.hasOwnProperty.call(zh, "clip.inspector.tab.kit"));
  check("G", "zh-CN 有 inspector.tab.publish", Object.prototype.hasOwnProperty.call(zh, "clip.inspector.tab.publish"));

  const timeline = read("src/styles/timeline.css");
  const badgeStart = timeline.indexOf(".wb-player__badge {");
  const badgeEnd = timeline.indexOf(".wb-player__badge[data-tone");
  const badge = badgeStart >= 0 && badgeEnd > badgeStart ? timeline.slice(badgeStart, badgeEnd) : "";
  for (const prop of ["max-width: 100%", "min-width: 0", "overflow: hidden", "text-overflow: ellipsis", "white-space: nowrap"]) {
    check("G", ".wb-player__badge 含 " + prop, badge.includes(prop), badge);
  }

  const business = read("src/styles/business-pages.css");
  check("G", "business-pages 用后代选择器 .settings__stack .styles__cards", business.includes(".settings__stack .styles__cards,"));
  check("G", "business-pages 已移除直接子代 .settings__stack > .styles__cards", !business.includes(".settings__stack > .styles__cards"));
  check("G", "business-pages 统一 .settings__body 直接子卡片列到 820px", business.includes(".settings__body > .styles__cards,") && business.includes(".settings__body > .about {"));
  const motionCssG = read("src/styles/motion.css");
  check("G", "business-pages 定义 .wb-refresh-spin 并统一引用 wb-rotate-360", business.includes(".wb-refresh-spin") && business.includes("animation: wb-rotate-360 500ms linear infinite") && !business.includes("@keyframes wb-refresh-spin"));
  check("G", "全站只有 motion.css 一处旋转 360 度 keyframes", motionCssG.includes("@keyframes wb-rotate-360") && ["src/styles/business-pages.css", "src/styles/m4.css", "src/styles/workspace.css"].every((f) => !read(f).includes("@keyframes wb-")) && (read("src/styles/m4.css").includes("animation: wb-rotate-360 900ms linear infinite")) && (read("src/styles/workspace.css").includes("animation: wb-rotate-360 900ms linear infinite")));

  const videoPlayer = read("src/components/VideoPlayer.tsx");
  check("G", "代理提示胶囊带 title 兜底", videoPlayer.includes('data-testid="wb-player-proxy-hint"') && videoPlayer.includes('title={t("player.segment.proxyHint.title")}'));

  // ------------------------------------------------------------------ H
  const walk = (dir, out) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else out.push(full);
    }
    return out;
  };
  const srcFiles = walk(path.join(CWD, "src"), []);
  const colorOffenders = [];
  for (const file of srcFiles.filter((f) => f.endsWith(".css") && path.basename(f) !== "tokens.css")) {
    const css = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const hits = css.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g);
    if (hits) colorOffenders.push({ file: path.relative(CWD, file), hits: hits.slice(0, 5) });
  }
  check("H", "tokens.css 之外的 CSS 零硬编码颜色", colorOffenders.length === 0, colorOffenders.slice(0, 5));

  const selectOffenders = [];
  for (const file of srcFiles.filter((f) => f.endsWith(".tsx"))) {
    const source = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    if (/<select[\s>]/.test(source)) selectOffenders.push(path.relative(CWD, file));
  }
  check("H", "src 下零原生 <select>", selectOffenders.length === 0, selectOffenders.slice(0, 10));
  // ------------------------------------------------------------------ I
  // 盲审返修 7 项的常驻判据（AGY 实拍 + 空白上下文看图盲审打回项）
  for (const key of ["clip.help.step1", "clip.help.step2", "clip.help.step3"]) {
    check("I", key + " 不自带序号（由 <ol> 编号）", !/^\s*\d+[.、]/.test(zh[key]) && !/^\s*\d+[.、]/.test(en[key]), { zh: zh[key], en: en[key] });
  }
  check("I", "Inspector Tab 1 中文名为「剪辑」", zh["clip.inspector.tab.edit"] === "剪辑", zh["clip.inspector.tab.edit"]);
  check(
    "I",
    "三个 Inspector Tab 中文名对齐决策档 Q1",
    zh["clip.inspector.tab.edit"] === "剪辑"
      && zh["clip.inspector.tab.export"] === "导出与交付"
      && zh["clip.inspector.tab.publish"] === "封面与文案",
    [zh["clip.inspector.tab.edit"], zh["clip.inspector.tab.export"], zh["clip.inspector.tab.publish"]],
  );

  const treeList = read("src/pages/clip/ChapterTreeList.tsx");
  check("I", "ChapterTreeList 提供 hideEmptyHint 开关", treeList.includes("hideEmptyHint?: boolean") && treeList.includes("if (hideEmptyHint) return null;"));
  check("I", "ClipPage 空候选时收掉重复空态灰字", clipPage.includes("hideEmptyHint={!state.loading && candidates.length === 0}"));

  const optionsRule = business.slice(
    business.indexOf(".wb-clip-options {"),
    business.indexOf(".wb-clip-options > .wb-field--inline > .wb-select__trigger"),
  );
  check("I", "导出规格三行用两列 grid 对齐下拉框", optionsRule.includes("grid-template-columns: 72px minmax(0, 1fr)") && optionsRule.includes("width: 100%"), optionsRule.slice(0, 400));

  const chapterCss = read("src/styles/clip-longform.css");
  const selectedRule = chapterCss.slice(
    chapterCss.indexOf('.wb-chapter[data-selected="true"] {'),
    chapterCss.indexOf('.wb-chapter[data-checked="true"] {'),
  );
  // Phase 3 P1-1：选中态的边框从 --accent 退到 --border-strong，accent 只留给勾选态。
  check("I", "当前查看项改用不占布局的 1px 描边", selectedRule.includes("border-color: var(--border-strong)"), selectedRule);
  check("I", "当前查看项不再用 accent 外溢", !selectedRule.includes("var(--accent)"), selectedRule);
  check("I", "当前查看项不再画左侧 2px 竖条", !selectedRule.includes("box-shadow: inset 2px 0 0 var(--accent)"), selectedRule);
  const checkedRule = chapterCss.slice(
    chapterCss.indexOf('.wb-chapter[data-checked="true"] {'),
    chapterCss.indexOf(".wb-chapter__head {"),
  );
  check("I", "勾选态才强化选中框语义", checkedRule.includes("border-color: var(--accent)") && checkedRule.includes("background-color: var(--active-wash)"), checkedRule);

  const toolkit = read("src/components/LlmProviderToolkit.tsx");
  const localBlock = toolkit.slice(toolkit.indexOf('<div className="styles__cards">'), toolkit.indexOf('className="llm-toolkit__head"'));
  check("I", "本机模型卡不再用 --stack 竖排", !localBlock.includes("styles__card--stack"), localBlock.slice(0, 300));
  check("I", "空态提示并进本机模型卡、不另开无标题空卡", localBlock.includes('"llm-probe-none"') && toolkit.includes("const localNone ="));

  const timelinePanel = read("src/panels/TimelinePanel.tsx");
  check("I", "刻度字改用 --text-2", timelinePanel.includes('const rulerText = readToken(styles, "--text-2")') && timelinePanel.includes("context.fillStyle = rulerText"));
 check("I", "刻度字号走 --text-xs（≥12px）", timelinePanel.includes('readToken(styles, "--text-xs")') && !timelinePanel.includes('context.font = "10px '), timelinePanel.slice(timelinePanel.indexOf("context.font"), timelinePanel.indexOf("context.font") + 120));

  // ------------------------------------------------------------------ J
  // 第三轮盲审返修 4 项（1100×720 窄窗实拍打回）
  const localCard = toolkit.slice(
    toolkit.indexOf('t("llm.toolkit.local.title")'),
    toolkit.indexOf('data-testid="llm-probe"'),
  );
  const localHintCount = (localCard.match(/styles__card-hint/g) || []).length;
  check("J", "本机模型卡只保留 1 行说明", localHintCount === 1, { localHintCount, localCard });
  check(
    "J",
    "未检测到时用 none 文案顶替默认说明而不是叠加",
    localCard.includes('localNone ? t("llm.toolkit.local.none") : t("llm.toolkit.local.hint")'),
    localCard,
  );
  check("J", "llm.toolkit.local.none 双语都存在",
    Object.prototype.hasOwnProperty.call(zh, "llm.toolkit.local.none")
    && Object.prototype.hasOwnProperty.call(en, "llm.toolkit.local.none"),
    { zh: zh["llm.toolkit.local.none"], en: en["llm.toolkit.local.none"] },
  );

  const addBtnStart = toolkit.lastIndexOf("<button", toolkit.indexOf('data-testid="llm-add-toggle"'));
  const addBtn = toolkit.slice(addBtnStart, toolkit.indexOf('data-testid="llm-add-toggle"'));
  check("J", "「+ 添加服务商」用描边次级按钮（非 ghost）", addBtn.includes('className="wb-button wb-button--secondary"') && !addBtn.includes("wb-button--ghost"), addBtn);

  // 同一个断点下有好几条媒体查询（含 .wb-inspector__body 的矮窗那条），
  // 所以直接取文件里最后一条 `.wb-inspector {` 规则 —— 窄窗覆盖抽屉。
  const overlayAt = business.lastIndexOf(".wb-inspector {");
  const narrow = business.slice(overlayAt, overlayAt + 700);
  check("J", "窄窗 Inspector 覆盖抽屉无投影", narrow.includes("box-shadow: none") && !narrow.includes("box-shadow: var(--shadow-pop)"), narrow);
  check("J", "窄窗 Inspector 用 1px 实线分界", narrow.includes("border-left: 1px solid var(--line)"), narrow);

  const m5 = read("src/styles/m5.css");
  const statusBarSrc = read("src/components/StatusBar.tsx");
  const statusBar = await load("/src/components/StatusBar.tsx");
  /*
   * 底栏硬件区：纯文本一句话（视频编码与语音转录各报各的），
   * 不再并排 4 枚编码器徽章 + 1 枚 CUDA 徽章。
   */
  check("J", "底栏不再并排编码器徽章",
    !statusBarSrc.includes("status-encoder-") && !m5.includes(".wb-status__badge"),
    { hasEncoderTestId: statusBarSrc.includes("status-encoder-"), hasBadgeRule: m5.includes(".wb-status__badge") },
  );
  check("J", "硬件触发器 / 弹层 / CUDA / 磁盘 testid 仍在",
    statusBarSrc.includes('data-testid="status-hardware-trigger"')
    && statusBarSrc.includes('contentTestId="status-hardware-dialog"')
    && statusBarSrc.includes('data-testid="status-cuda"')
    && statusBarSrc.includes('data-testid="status-disk"'),
  );
  const summaryTpl = zh["statusbar.hardware.summary"];
  const compose = (encodeKey, name, transcribeKey) => summaryTpl
    .replace("{encode}", name ? zh[encodeKey].replace("{name}", name) : zh[encodeKey])
    .replace("{transcribe}", zh[transcribeKey]);
  check("J", "硬件读数未知时回落「未知」",
    statusBar.hardwareStatusText(null) === zh["statusbar.hardware.unknown"],
    statusBar.hardwareStatusText(null),
  );
  check("J", "硬件读数：硬编 NVENC + 转录 CUDA",
    statusBar.hardwareStatusText({ encoder_active: "nvenc", cuda_ready: true })
      === compose("statusbar.hardware.encode.hw", "NVENC", "statusbar.hardware.transcribe.gpu"),
    statusBar.hardwareStatusText({ encoder_active: "nvenc", cuda_ready: true }),
  );
  check("J", "硬件读数：软编 CPU + 转录 CPU",
    statusBar.hardwareStatusText({ encoder_active: "cpu", cuda_ready: false })
      === compose("statusbar.hardware.encode.sw", "", "statusbar.hardware.transcribe.cpu"),
    statusBar.hardwareStatusText({ encoder_active: "cpu", cuda_ready: false }),
  );
  const idleHtml = renderToStaticMarkup(React.createElement(statusBar.StatusBar, {
    stage: "clip",
    modes: { jobs: "docked", history: "docked", exportQueue: "docked" },
    activity: { jobsRunning: 0, jobsFailed: 0, historyCount: 0, exportActive: 0 },
    openPanel: null,
    onTogglePanel: () => {},
  }));
  check("J", "空闲态不画空进度条轨道与 -- 占位符",
    !idleHtml.includes("wb-status__progress-track") && !idleHtml.includes("wb-status-progress-meta"),
    idleHtml.slice(0, 600),
  );
  check("J", "空闲态硬件触发器是纯文本",
    idleHtml.includes('data-testid="status-hardware-text"') && !idleHtml.includes("status-encoder-"),
    idleHtml.slice(0, 600),
  );

  // ------------------------------------------------------------------ K
  // Phase 2 Step 2.1：章节 HUD / 响度均衡 / MP4 章节 / B 站空降简介 / 合并带章导出
  const DEFAULT_HUD = clipLogic.DEFAULT_CLIP_HUD_SETTINGS;

  const withSubtitle = clipLogic.toClipCandidate(
    { id: "c1", title: "第一章", subtitle: "开场白", kind: "segment", start_ms: 0, end_ms: 1000 },
    0,
  );
  check("K", "toClipCandidate 读顶层 subtitle", withSubtitle.subtitle === "开场白", withSubtitle.subtitle);
  const noSubtitle = clipLogic.toClipCandidate({ id: "c2" }, 1);
  check("K", "toClipCandidate 缺 subtitle 给空串而不是 undefined", noSubtitle.subtitle === "", noSubtitle.subtitle);

  check(
    "K",
    "HUD 停留时长边界常量 3 / 10 / 5",
    clipLogic.HUD_DURATION_MIN_SEC === 3 && clipLogic.HUD_DURATION_MAX_SEC === 10 && clipLogic.HUD_DURATION_DEFAULT_SEC === 5,
    [clipLogic.HUD_DURATION_MIN_SEC, clipLogic.HUD_DURATION_MAX_SEC, clipLogic.HUD_DURATION_DEFAULT_SEC],
  );
  check(
    "K",
    "clampHudDurationSec 夹到 [3, 10]",
    clipLogic.clampHudDurationSec(2) === 3 && clipLogic.clampHudDurationSec(11) === 10 && clipLogic.clampHudDurationSec(5) === 5,
    [clipLogic.clampHudDurationSec(2), clipLogic.clampHudDurationSec(11), clipLogic.clampHudDurationSec(5)],
  );
  check(
    "K",
    "clampHudDurationSec 非有限值回落 5（清空输入框不该提交 0）",
    clipLogic.clampHudDurationSec(Number.NaN) === 5 && clipLogic.clampHudDurationSec(Number.POSITIVE_INFINITY) === 5,
    [clipLogic.clampHudDurationSec(Number.NaN), clipLogic.clampHudDurationSec(Number.POSITIVE_INFINITY)],
  );
  check(
    "K",
    "默认 HUD 设置三项全关（不悄悄打开重编码）",
    DEFAULT_HUD.enabled === false && DEFAULT_HUD.loudnorm === false && DEFAULT_HUD.writeChapters === false,
    DEFAULT_HUD,
  );

  const lockOf = (patch) => clipLogic.hudLocksPrecise({ ...DEFAULT_HUD, ...patch });
  check("K", "三项全关不锁 precise", lockOf({}) === false);
  check("K", "章节 HUD 锁 precise", lockOf({ enabled: true }) === true);
  check("K", "响度均衡锁 precise", lockOf({ loudnorm: true }) === true);
  check("K", "写入 MP4 章节锁 precise", lockOf({ writeChapters: true }) === true);

  check(
    "K",
    "hudPreviewAspect 把 1x1 映射成 16x9（后端只认 16x9 / 9x16）",
    clipLogic.hudPreviewAspect("1x1") === "16x9" && clipLogic.hudPreviewAspect("16x9") === "16x9" && clipLogic.hudPreviewAspect("9x16") === "9x16",
    [clipLogic.hudPreviewAspect("1x1"), clipLogic.hudPreviewAspect("16x9"), clipLogic.hudPreviewAspect("9x16")],
  );
  check(
    "K",
    "isHudCapableKind 只认 segment",
    clipLogic.isHudCapableKind("segment") === true && clipLogic.isHudCapableKind("highlight") === false && clipLogic.isHudCapableKind("") === false,
  );
  const blocked = clipLogic.hudBlockedBySelection;
  check("K", "单选章节不阻塞", blocked("segment", []) === false);
  check("K", "单选高光阻塞", blocked("highlight", []) === true);
  check("K", "没选任何东西不阻塞", blocked(null, []) === false);
  check("K", "勾选清单优先于单选：勾选全是章节则放行", blocked("highlight", ["segment"]) === false);
  check("K", "勾选里有非章节则阻塞", blocked("segment", ["segment", "highlight"]) === true);

  const emptyChapters = clipLogic.toClipChaptersText({});
  check(
    "K",
    "toClipChaptersText 缺字段不抛且给安全默认值",
    emptyChapters.scope === "" && emptyChapters.totalMs === 0 && emptyChapters.rows.length === 0 && emptyChapters.text === "",
    emptyChapters,
  );
  const mergedChapters = clipLogic.toClipChaptersText({
    scope: "merged",
    total_ms: 12000,
    rows: [{ index: 1, start_ms: 0, end_ms: 6000, timecode: "00:00", title: "A", subtitle: "a" }],
    text: "00:00 A｜a",
  });
  check(
    "K",
    "toClipChaptersText 正常投影（camelCase + 保留 timecode / text）",
    mergedChapters.scope === "merged"
    && mergedChapters.totalMs === 12000
    && mergedChapters.rows.length === 1
    && mergedChapters.rows[0].startMs === 0
    && mergedChapters.rows[0].endMs === 6000
    && mergedChapters.rows[0].timecode === "00:00"
    && mergedChapters.rows[0].subtitle === "a"
    && mergedChapters.text === "00:00 A｜a",
    mergedChapters,
  );
  check("K", "toClipChaptersText 未知 scope 收敛成空串", clipLogic.toClipChaptersText({ scope: "weird" }).scope === "");
  check(
    "K",
    "toClipChaptersText 坏行按序号兜底",
    clipLogic.toClipChaptersText({ rows: [{}, {}] }).rows.map((row) => row.index).join(",") === "1,2",
    clipLogic.toClipChaptersText({ rows: [{}, {}] }).rows,
  );
  check(
    "K",
    "countMergedChapters 正确统计字符串 ID 数组并忽略空白与非数组",
    clipLogic.countMergedChapters(["cand_1", "cand_2", "  ", ""]) === 2
    && clipLogic.countMergedChapters(null) === 0
    && clipLogic.countMergedChapters([{ id: "not-string" }]) === 0,
    clipLogic.countMergedChapters(["cand_1", "cand_2", "  ", ""]),
  );

  const contract = read("shared/ipc-contract.ts");
  check(
    "K",
    "契约声明 clip.export.merged / clip.chapters.text / clip.hud.preview",
    contract.includes('"clip.export.merged"') && contract.includes('"clip.chapters.text"') && contract.includes('"clip.hud.preview"'),
  );

  const phase2Keys = [
    "clip.field.brief",
    "clip.field.briefPlaceholder",
    "clip.export.hudLocked",
    "clip.hud.toggle",
    "clip.hud.segmentOnly",
    "clip.hud.mode",
    "clip.hud.mode.chapter_card",
    "clip.hud.mode.card_and_badge",
    "clip.hud.position",
    "clip.hud.position.top_left",
    "clip.hud.position.top_right",
    "clip.hud.style",
    "clip.hud.style.dark",
    "clip.hud.style.light",
    "clip.hud.style.minimal",
    "clip.hud.duration",
    "clip.hud.durationUnit",
    "clip.hud.preview",
    "clip.hud.previewBadge",
    "clip.hud.previewLoading",
    "clip.hud.previewFailed",
    "clip.audio.loudnorm",
    "clip.chapters.write",
    "clip.merged.export",
    "clip.merged.exportAll",
    "clip.merged.started",
    "clip.chapters.title",
    "clip.chapters.hint",
    "clip.chapters.scope.project",
    "clip.chapters.scope.candidate",
    "clip.chapters.scope.merged",
    "clip.chapters.loading",
    "clip.chapters.empty",
    "clip.chapters.count",
    "clip.chapters.refresh",
    "clip.chapters.copy",
    "clip.chapters.copiedShort",
    "clip.chapters.copyFailed",
    "clip.chapters.failed",
    "err.CLIP_HUD_NO_CHAPTERS",
    "err.CLIP_HUD_KIND_UNSUPPORTED",
  ];
  const p2MissingZh = phase2Keys.filter((key) => !Object.prototype.hasOwnProperty.call(zh, key));
  const p2MissingEn = phase2Keys.filter((key) => !Object.prototype.hasOwnProperty.call(en, key));
  check("K", "Phase 2 词条 zh-CN 全部存在", p2MissingZh.length === 0, p2MissingZh);
  check("K", "Phase 2 词条 en-US 全部存在", p2MissingEn.length === 0, p2MissingEn);
  check(
    "K",
    "Phase 2 词条没有空文案",
    phase2Keys.every((key) => String(zh[key] ?? "").trim() && String(en[key] ?? "").trim()),
    phase2Keys.filter((key) => !String(zh[key] ?? "").trim() || !String(en[key] ?? "").trim()),
  );
  const zhPlaceholders = (key) => (String(zh[key]).match(/\{[a-zA-Z_]+\}/g) || []).sort().join(",");
  const enPlaceholders = (key) => (String(en[key]).match(/\{[a-zA-Z_]+\}/g) || []).sort().join(",");
  const mismatched = phase2Keys.filter((key) => zhPlaceholders(key) !== enPlaceholders(key));
  check("K", "Phase 2 词条插值变量双语同名", mismatched.length === 0, mismatched.map((key) => ({ key, zh: zhPlaceholders(key), en: enPlaceholders(key) })));

  // ------------------------------------------------------------------ L
  // Phase 3 切片台 / 状态栏存量 UI 债务清理：本轮新增与改写的词条必须双语齐全、
  // 插值变量同名，且反馈文案不再外露 job_xxx / 候选 id。
  const phase3Keys = [
    "statusbar.hardware.summary",
    "statusbar.hardware.encode.hw",
    "statusbar.hardware.encode.sw",
    "statusbar.hardware.transcribe.gpu",
    "statusbar.hardware.transcribe.cpu",
    "timeline.snap.label",
    "clip.inspector.toggle",
    "clip.analyze.started",
    "clip.create.done",
    "clip.export.started",
    "clip.compact.started",
    "clip.highlights.started",
    "clip.refine.started",
    "clip.topic.started",
    "clip.merged.started",
    "clip.chapter.compact.menu",
    "clip.help.step2",
  ];
  const p3MissingZh = phase3Keys.filter((key) => !Object.prototype.hasOwnProperty.call(zh, key));
  const p3MissingEn = phase3Keys.filter((key) => !Object.prototype.hasOwnProperty.call(en, key));
  check("L", "Phase 3 词条 zh-CN 全部存在", p3MissingZh.length === 0, p3MissingZh);
  check("L", "Phase 3 词条 en-US 全部存在", p3MissingEn.length === 0, p3MissingEn);
  check("L", "Phase 3 词条没有空文案",
    phase3Keys.every((key) => String(zh[key] ?? "").trim() && String(en[key] ?? "").trim()),
    phase3Keys.filter((key) => !String(zh[key] ?? "").trim() || !String(en[key] ?? "").trim()),
  );
  const p3Mismatched = phase3Keys.filter((key) => zhPlaceholders(key) !== enPlaceholders(key));
  check("L", "Phase 3 词条插值变量双语同名", p3Mismatched.length === 0, p3Mismatched.map((key) => ({ key, zh: zhPlaceholders(key), en: enPlaceholders(key) })));
  const feedbackKeys = [
    "clip.analyze.started",
    "clip.create.done",
    "clip.export.started",
    "clip.compact.started",
    "clip.highlights.started",
    "clip.refine.started",
    "clip.topic.started",
  ];
  const leaked = feedbackKeys.filter((key) => /\{id\}|job_|cand_/.test(String(zh[key]) + String(en[key])));
  check("L", "反馈文案不外露 job_xxx / 候选 id 占位符", leaked.length === 0, leaked.map((key) => ({ key, zh: zh[key], en: en[key] })));
  check("L", "「去水」动作文案改成「去水剪辑」", zh["clip.chapter.compact.menu"] === "去水剪辑" && en["clip.chapter.compact.menu"] === "Trim Filler", {
    zh: zh["clip.chapter.compact.menu"],
    en: en["clip.chapter.compact.menu"],
  });

  // ------------------------------------------------------------------ M
  // Phase 3 盲审返修 9 项（P1-1 … P1-9）的常驻判据。
  // 视口数学走真实模块断言行为，其余是 CSS / TSX / i18n 的静态契约。
  const vm = await load("/src/timeline/viewport-math.ts");
  {
    const wide = { duration: 600, width: 1200, fps: 30 };
    const narrow = { duration: 600, width: 900, fps: 30 };
    const wider = { duration: 600, width: 1500, fps: 30 };
    const fitted = vm.fitAll(600, 1200, 30);
    check("M", "fitAll 落在 full-fit", vm.isFullFit(fitted, wide), fitted);
    check("M", "手动放大后不再是 full-fit", !vm.isFullFit({ start: 0, secondsPerPixel: fitted.secondsPerPixel / 4 }, wide));

    // 根因：`max = duration / width`，画布变窄时 max 变大，旧 full-fit 的 secondsPerPixel
    // 落在新的 [min, max] 内部，`clampViewport` 原样放行 —— 时间轴被锁在「只看得到 119% 那一段」。
    const narrowed = vm.refitOnWidthChange(fitted, wide, narrow);
    check("M", "full-fit 遇画布变窄重新贴合全片", vm.isFullFit(narrowed, narrow) && narrowed.start === 0, narrowed);
    check("M", "重贴合后可视窗口覆盖全片", Math.abs(narrowed.secondsPerPixel * 900 - 600) < 0.5, narrowed.secondsPerPixel * 900);
    const widened = vm.refitOnWidthChange(fitted, wide, wider);
    check("M", "full-fit 遇画布变宽同样重新贴合", vm.isFullFit(widened, wider) && widened.start === 0, widened);

    // 用户自己放大 / 平移出来的视口：只夹取，不重置。
    const zoomed = { start: 120, secondsPerPixel: fitted.secondsPerPixel / 4 };
    const kept = vm.refitOnWidthChange(zoomed, wide, narrow);
    check("M", "手动放大的视口在变窄后不被重置", kept.secondsPerPixel === zoomed.secondsPerPixel && kept.start === zoomed.start, kept);
    const same = vm.refitOnWidthChange(zoomed, wide, wide);
    check("M", "画布宽度未变时不重贴合", same.secondsPerPixel === zoomed.secondsPerPixel && same.start === zoomed.start, same);
  }

  // P1-4a & P1-6 盲审返修新增/改写词条双语契约。
  check("M", "折叠入口文案双语齐全", zh["clip.inspector.toggle"] === "剪辑与导出" && en["clip.inspector.toggle"] === "Edit & Export", {
    zh: zh["clip.inspector.toggle"],
    en: en["clip.inspector.toggle"],
  });
  check("M", "HUD 预览标签双语齐全", zh["clip.hud.previewLabel"] === "视频叠加效果预览" && en["clip.hud.previewLabel"] === "Video overlay preview", {
    zh: zh["clip.hud.previewLabel"],
    en: en["clip.hud.previewLabel"],
  });
  check("M", "导出锁定提示双语齐全", zh["clip.export.hudLocked"] === "HUD / 响度 / 章节已锁定精确重编码" && en["clip.export.hudLocked"] === "Locked to Precise by HUD / Loudness / Chapters", {
    zh: zh["clip.export.hudLocked"],
    en: en["clip.export.hudLocked"],
  });

  // ------------------------------------------------------------------ N
  // 全站清理裸露 job_xxx / {id} 内部编号 + 总结台初始空阶段条回落。
  {
    const leakedIds = zhKeys.filter((key) => /\{id\}|job_|cand_/.test(String(zh[key]) + "\n" + String(en[key] ?? "")));
    check("N", "全站双语词条零 {id} / job_ / cand_ 泄露", leakedIds.length === 0, leakedIds.map((key) => ({ key, zh: zh[key], en: en[key] })));

    const allMismatchedPlaceholders = zhKeys.filter((key) => zhPlaceholders(key) !== enPlaceholders(key));
    check("N", "全站双语词条占位符集合一一对应", allMismatchedPlaceholders.length === 0, allMismatchedPlaceholders.slice(0, 10).map((key) => ({
      key,
      zh: zhPlaceholders(key),
      en: enPlaceholders(key),
    })));

    check("N", "summary.job.stageQueued 双语词条存在且匹配",
      zh["summary.job.stageQueued"] === "排队中…" && en["summary.job.stageQueued"] === "Queued...",
      { zh: zh["summary.job.stageQueued"], en: en["summary.job.stageQueued"] },
    );

    const { SummaryJobBar } = await load("/src/pages/summary/jobbar.tsx");
    const emptyStageHtml = renderToStaticMarkup(React.createElement(SummaryJobBar, { stage: "", onReconnect: () => {} }));
    check("N", "SummaryJobBar 空阶段回落到「排队中…」且不出现空阶段条",
      emptyStageHtml.includes("排队中…") && !emptyStageHtml.includes("阶段：</span>"),
      emptyStageHtml,
    );
    const activeStageHtml = renderToStaticMarkup(React.createElement(SummaryJobBar, { stage: "正在打磨", onReconnect: () => {} }));
    check("N", "SummaryJobBar 有阶段时渲染「阶段：正在打磨」",
      activeStageHtml.includes("阶段：正在打磨"),
      activeStageHtml,
    );

    const { MergeProgress } = await load("/src/pages/merge/MergeHistory.tsx");
    const mergeProgressHtml = renderToStaticMarkup(React.createElement(MergeProgress, {
      jobId: "job_demo999",
      progress: { active: true, failed: false, done: false, percent: 40, stageText: "merge.progress.reencode", params: { percent: 40 } },
    }));
    const mergeProgressVisibleText = mergeProgressHtml.replace(/<[^>]+>/g, " ");
    check("N", "MergeProgress 可见文本不外露 job_demo999 且保留 title 排查属性",
      !mergeProgressVisibleText.includes("job_demo999") && mergeProgressHtml.includes('title="job_demo999"'),
      mergeProgressHtml,
    );
  }

  // ------------------------------------------------------------------ O
  // 配置处理模式 Pointer 拖拽排序（方案 A+A+B）：跨位重排校验 + 静态契约 + 双语词条。
  {
    const captureLogic = await load("/src/pages/capture-logic.ts");
    const dragModules = [
      { module: "merge.run", label: "合并片段", requires: [] },
      { module: "proxy", label: "代理转码", requires: [] },
      { module: "transcribe", label: "语音转录", requires: [] },
      { module: "subtitle.optimize", label: "字幕优化", requires: ["transcribe"] },
      { module: "video.export", label: "成片导出", requires: ["transcribe"] },
      { module: "summary.run", label: "内容总结", requires: ["transcribe"] },
    ];

    // 1. 合法跨位拖拽：summary.run 越过 subtitle.optimize 与 video.export 拖到 transcribe 后第一位
    const steps1 = [
      { module: "transcribe", params: {} },
      { module: "subtitle.optimize", params: {} },
      { module: "video.export", params: {} },
      { module: "summary.run", params: {} },
    ];
    const snapshot1 = steps1.map((s) => s.module);
    const resValid = captureLogic.reorderStepToSlot(steps1, 3, 1, dragModules);
    check("O", "合法跨位拖拽返回 ok=true changed=true 且顺序正确",
      resValid.ok === true &&
        resValid.changed === true &&
        resValid.targetIndex === 1 &&
        JSON.stringify(resValid.steps.map((s) => s.module)) ===
          JSON.stringify(["transcribe", "summary.run", "subtitle.optimize", "video.export"]),
      resValid,
    );
    check("O", "合法跨位拖拽不修改原数组",
      JSON.stringify(steps1.map((s) => s.module)) === JSON.stringify(snapshot1),
      steps1.map((s) => s.module),
    );

    // 2. 非法依赖拖拽：summary.run 拖到 transcribe 之前
    const resDep = captureLogic.reorderStepToSlot(steps1, 3, 0, dragModules);
    check("O", "非法依赖拖拽被拦截且返回 missingDependency 与原数组引用",
      resDep.ok === false &&
        resDep.changed === false &&
        resDep.reason === "missingDependency" &&
        resDep.module === "summary.run" &&
        resDep.requires === "transcribe" &&
        resDep.steps === steps1,
      resDep,
    );

    // 3. merge.run 置顶约束
    const stepsMerge = [
      { module: "merge.run", params: {} },
      { module: "proxy", params: {} },
      { module: "transcribe", params: {} },
    ];
    const resBeforeMerge = captureLogic.reorderStepToSlot(stepsMerge, 1, 0, dragModules);
    check("O", "将其他步骤拖到 merge.run 前返回 mergeMustBeFirst",
      resBeforeMerge.ok === false &&
        resBeforeMerge.reason === "mergeMustBeFirst" &&
        resBeforeMerge.steps === stepsMerge,
      resBeforeMerge,
    );
    const resMoveMerge = captureLogic.reorderStepToSlot(stepsMerge, 0, 2, dragModules);
    check("O", "将 merge.run 拖到后面返回 mergeMustBeFirst",
      resMoveMerge.ok === false &&
        resMoveMerge.reason === "mergeMustBeFirst" &&
        resMoveMerge.steps === stepsMerge,
      resMoveMerge,
    );
    const checkOrderBad = captureLogic.validateStepOrder(
      [{ module: "proxy", params: {} }, { module: "merge.run", params: {} }],
      dragModules,
    );
    check("O", "validateStepOrder 识别 merge.run 不在首位",
      checkOrderBad.ok === false && checkOrderBad.reason === "mergeMustBeFirst",
      checkOrderBad,
    );

    // 4. 原地不动
    const resSameA = captureLogic.reorderStepToSlot(steps1, 2, 2, dragModules);
    const resSameB = captureLogic.reorderStepToSlot(steps1, 2, 3, dragModules);
    check("O", "原地不动（insertSlot === fromIndex 或 fromIndex + 1）返回 ok=true changed=false",
      resSameA.ok === true &&
        resSameA.changed === false &&
        resSameA.steps === steps1 &&
        resSameB.ok === true &&
        resSameB.changed === false &&
        resSameB.steps === steps1,
      { resSameA, resSameB },
    );

    // 5. 静态检查 ModeConfigDialog.tsx 与 business-pages.css
    const modeDialogSrc = read("src/pages/capture/ModeConfigDialog.tsx");
    for (const marker of [
      "capture-step-handle-",
      "capture-mode-drop-line",
      "wb-capture-mode-drop-line--end",
      "capture-mode-drag-feedback",
      "wb-capture-mode-editor__drag-alert",
      "cardLeft",
      "GripVertical",
    ]) {
      check("O", "ModeConfigDialog.tsx 包含必需拖拽标记：" + marker, modeDialogSrc.includes(marker), marker);
    }

    const businessCss = read("src/styles/business-pages.css");
    const colorRe = /(?<![0-9A-Za-z_-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?)\s*\(/;
    const cssWithoutComments = businessCss.replace(/\/\*[\s\S]*?\*\//g, "");
    check("O", "business-pages.css 零硬编码色值", !colorRe.test(cssWithoutComments));
    check("O", "business-pages.css 插入线绝对定位零占位且含末尾修饰类",
      businessCss.includes(".wb-capture-mode-drop-line--end") &&
        /\.wb-capture-mode-drop-line\s*\{[^}]*position:\s*absolute/.test(businessCss),
    );

    // 6. 新增 4 条双语词条
    const dragI18nKeys = [
      "capture.modeDialog.dragHandle",
      "capture.modeDialog.dragHandleHint",
      "capture.modeDialog.dragBlockedMerge",
      "capture.modeDialog.dragBlockedDep",
    ];
    for (const key of dragI18nKeys) {
      check("O", "双语词条存在、非空且占位符一致：" + key,
        Boolean(String(zh[key] ?? "").trim()) &&
          Boolean(String(en[key] ?? "").trim()) &&
          zhPlaceholders(key) === enPlaceholders(key),
        { zh: zh[key], en: en[key] },
      );
    }
  }

  // ---------------------------------------------------- P (Sublate v3 Batch 1)
  {
    const captureLogic = await load("/src/pages/capture-logic.ts");
    const okResult = {
      items: [
        { status: "succeeded", project_id: "p1" },
        { status: "failed", project_id: "p2" },
        { status: "succeeded", project_id: "p1" },
        { status: "succeeded" },
      ],
    };
    check("P", "succeededProjectIdsOf 只取成功且有 project_id 的条目并去重", JSON.stringify(captureLogic.succeededProjectIdsOf(okResult)) === JSON.stringify(["p1"]), captureLogic.succeededProjectIdsOf(okResult));

    const batch = { id: "b1", type: "download.batch", status: "succeeded", payload: {}, result: okResult };
    const pipe = {
      id: "pipe1",
      type: "pipeline.run",
      status: "running",
      payload: { download_job_id: "b1" },
      result: {
        mode_name: "切片",
        groups: [{ steps: [{ status: "running", step_index: 2, step_total: 10, label: "语音转录", progress: 0.45 }] }],
      },
    };
    check("P", "pipelineForBatch 按 download_job_id 找到关联流水线", captureLogic.pipelineForBatch([batch, pipe], "b1")?.id === "pipe1");
    check("P", "pipelineForBatch 也认 child_job_ids", captureLogic.pipelineForBatch([batch, { ...pipe, payload: {}, result: { ...pipe.result, child_job_ids: ["b1"] } }], "b1")?.id === "pipe1");
    const summary = captureLogic.pipelineSummaryOf(pipe);
    check(
      "P",
      "pipelineSummaryOf 取运行步的序号/步数/标签/百分比",
      summary?.state === "running" && summary.stepIndex === 2 && summary.stepTotal === 10 && summary.stepLabel === "语音转录" && summary.percent === 45,
      summary,
    );
    const waiting = captureLogic.pipelineSummaryOf({ ...pipe, status: "running", result: { ...pipe.result, waiting_review: true } });
    check("P", "pipelineSummaryOf 等待确认状态优先于 running", waiting?.state === "waiting_review", waiting);
    const pendingFallback = captureLogic.pipelineSummaryOf({
      ...pipe,
      status: "running",
      progress: 0.35,
      result: {
        mode_name: "切片",
        groups: [{ steps: [{ status: "pending", step_index: 1, step_total: 4, label: "语音转录", progress: 0 }] }],
      },
    });
    check(
      "P",
      "pipelineSummaryOf 兼容 pending 槽并回落读 job.progress",
      pendingFallback?.state === "running" && pendingFallback.stepIndex === 1 && pendingFallback.percent === 35,
      pendingFallback,
    );
    check("P", "pipelineSummaryOf 空任务返回 null", captureLogic.pipelineSummaryOf(null) === null);
    const recentSec = read("src/pages/capture/RecentDownloadsSection.tsx");
    check("P", "RecentDownloadsSection 仅在 status === succeeded 时显示全部完成", recentSec.includes('status === "succeeded"'));

    const clipPage = read("src/pages/ClipPage.tsx");
    check("P", "ClipPage 的 ASPECTS 已删 1x1 选项", !clipPage.includes('clip.aspect.1x1') && !clipPage.includes('value: "1x1"'));

    const menu = await load("/src/panels/library-menu.ts");
    const target = { id: "p1", title: "t", rootPath: "C:\\tmp", sourcePath: "" };
    const baseDeps = {
      onOpenStage() {},
      onArchive() {},
      onDelete() {},
      onProxyCreate() {},
      onProxyClear() {},
      onResult() {},
      bindings: {},
    };
    const plain = menu.buildLibraryMenu(target, baseDeps);
    check("P", "buildLibraryMenu 不传 onRunMode 就没有 library.runMode 项", !plain.some((item) => item.id === "library.runMode"));
    let called = [];
    const withRun = menu.buildLibraryMenu(target, { ...baseDeps, onRunMode: (id) => called.push(id) });
    const runItem = withRun.find((item) => item.id === "library.runMode");
    if (runItem?.onSelect) runItem.onSelect();
    check("P", "buildLibraryMenu 传 onRunMode 出菜单项并回调该项目 id", Boolean(runItem) && called.length === 1 && called[0] === "p1", { called });

    const capturePage = read("src/pages/CapturePage.tsx");
    const startAt = capturePage.indexOf('callRawRpc("download.start"');
    const importAt = capturePage.indexOf('callRawRpc("import.local"');
    check("P", "download.start 成功后清空 outDir（单次生效）", startAt > 0 && capturePage.slice(startAt, startAt + 300).includes('setOutDir("")'));
    check("P", "import.local 成功后清空 outDir（单次生效）", importAt > 0 && capturePage.slice(importAt, importAt + 300).includes('setOutDir("")'));

    const pipelineKeys = [
      "capture.recent.pipeline.running",
      "capture.recent.pipeline.waitingReview",
      "capture.recent.pipeline.succeeded",
      "capture.recent.pipeline.failed",
      "capture.recent.pipeline.queued",
      "capture.recent.runMode",
    ];
    for (const key of pipelineKeys) {
      check("P", "新双语词条存在且占位符一致：" + key,
        Boolean(String(zh[key] ?? "").trim()) && Boolean(String(en[key] ?? "").trim()) && zhPlaceholders(key) === enPlaceholders(key),
        { zh: zh[key], en: en[key] },
      );
    }
  }
  // ---------------------------------------------------- Q (Sublate v3 Batch 2 D2)
  {
    const captureLogic = await load("/src/pages/capture-logic.ts");
    const look = (v) => captureLogic.looksLikeResolvableUrl(v);
    const positives = [
      "BV1xx411c7mD",
      "bv1xx411c7mD",
      "av170001",
      "ep1001",
      "ss4321",
      "md2823",
      "b23.tv/abc123",
      "https://b23.tv/abc123",
      "https://www.bilibili.com/video/BV1xx411c7mD/?p=3",
      "youtube.com/watch?v=dQw4w9WgXcQ",
      "www.youtube.com/watch?v=dQw4w9WgXcQ",
      "m.youtube.com/shorts/dQw4w9WgXcQ",
      "music.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.youtube.com/live/dQw4w9WgXcQ",
      "https://www.youtube.com/embed/dQw4w9WgXcQ",
      "https://www.youtube.com/playlist?list=PL123456789",
      "youtube.com/playlist?list=PL123456789",
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
      "youtu.be/dQw4w9WgXcQ",
      "https://youtu.be/dQw4w9WgXcQ?t=42",
      "//www.youtube.com/watch?v=dQw4w9WgXcQ",
    ];
    const missed = positives.filter((v) => !look(v));
    check("Q", "looksLikeResolvableUrl 命中 B 站与 YouTube 有效链接", missed.length === 0, missed);

    const negatives = [
      "",
      "   ",
      "hello world",
      "https://www.bilibili.com/video/BV123",
      "b23.tv/",
      "b23.tv/abc",
      "youtube.com/watch?v=short",
      "youtube.com/watch",
      "https://example.com/watch?v=dQw4w9WgXcQ",
      "http://example.com",
      "ftp://youtube.com/watch?v=dQw4w9WgXcQ",
      "javascript:alert(1)",
      "https://youtube.com/watch?v=dQw4w9WgXcQ extra",
    ];
    const falseHits = negatives.filter((v) => look(v));
    check("Q", "looksLikeResolvableUrl 拦截半截输入、乱码与非 http(s) 协议", falseHits.length === 0, falseHits);

    const pasted = captureLogic.applyPastedText;
    check("Q", "applyPastedText 空串追加", pasted("", "BV1xx411c7mD", 0, 0) === "BV1xx411c7mD");
    check("Q", "applyPastedText 末尾追加", pasted("abc", "def", 3, 3) === "abcdef");
    check("Q", "applyPastedText 中间插入", pasted("https://", "youtu.be/x", 8, 8) === "https://youtu.be/x");
    check("Q", "applyPastedText 替换选区", pasted("old-url", "https://youtu.be/dQw4w9WgXcQ", 0, 7) === "https://youtu.be/dQw4w9WgXcQ");
    check("Q", "applyPastedText null 选区按末尾追加", pasted("abc", "def", null, null) === "abcdef");
    check("Q", "applyPastedText 越界选区收敛不抛错", pasted("abc", "X", 99, 120) === "abcX");
    check("Q", "applyPastedText 反向选区收敛不抛错", pasted("abcd", "X", 3, 1) === "abcXd");

    const capturePage = read("src/pages/CapturePage.tsx");
    const sourcesPanel = read("src/panels/CaptureSourcesPanel.tsx");
    check("Q", "CapturePage 粘贴/输入自动解析接线齐全",
      capturePage.includes("onPaste={handleUrlPaste}") &&
        capturePage.includes("looksLikeResolvableUrl") &&
        capturePage.includes("applyPastedText") &&
        capturePage.includes("RESOLVE_DEBOUNCE_MS = 500") &&
        capturePage.includes('data-testid="capture-resolving"'),
    );
    check("Q", "CapturePage 解析不占用 busy（resolving 与 busy 解耦）",
      capturePage.includes("const parse = (): void => {") &&
        !capturePage.slice(capturePage.indexOf("const parse = (): void => {"), capturePage.indexOf("};", capturePage.indexOf("const parse = (): void => {"))).includes("run(") &&
        capturePage.includes('callRawRpc("download.resolve"'),
    );
    check("Q", "CapturePage 解析按钮与开始下载在 resolving 时禁用",
      capturePage.includes("disabled: !url.trim() || busy || resolving") &&
        capturePage.includes("disabled: selected.size === 0 || busy || resolving"),
    );
    check("Q", "CaptureSourcesPanel 粘贴/防抖/加载反馈接线齐全",
      sourcesPanel.includes("onPaste={handleUrlPaste}") &&
        sourcesPanel.includes("looksLikeResolvableUrl") &&
        sourcesPanel.includes('data-testid="panel-capture-resolving"') &&
        sourcesPanel.includes("disabled={busy || resolving || !resolved}"),
    );
    check("Q", "capture.parsing 双语存在且不再与 capture.parse 同文案",
      Boolean(String(zh["capture.parsing"] ?? "").trim()) &&
        Boolean(String(en["capture.parsing"] ?? "").trim()) &&
        zh["capture.parsing"] !== zh["capture.parse"],
      { zh: zh["capture.parsing"], en: en["capture.parsing"], parseZh: zh["capture.parse"] },
    );
  }

  // ---------------------------------------------------- R (Sublate v3 Batch 3B)
  {
    const logic = await load("/src/pages/capture-logic.ts");
    const KEYS = logic.CLIP_EXPORT_PRESET_KEYS;
    const pick = (config) => KEYS.map((key) => config[key]);

    check("R", "CLIP_EXPORT_PRESET_KEYS 恰为 18 项且顺序与后端一致",
      KEYS.length === 18 &&
        JSON.stringify(KEYS) ===
          JSON.stringify([
            "aspect", "vertical_mode", "crop_x", "mode", "subtitle_mode", "style_id",
            "strip_punctuation", "hud_enabled", "hud_mode", "hud_style", "hud_position",
            "hud_duration_sec", "loudnorm", "write_chapters", "bgm", "bgm_volume",
            "bgm_duck", "fade_ms",
          ]),
      KEYS,
    );

    const DEFAULTS = logic.DEFAULT_CLIP_EXPORT_CONFIG;
    const presetA = {
      id: "p-vertical",
      name: "竖屏口播",
      desc: "",
      builtin: false,
      config: { ...DEFAULTS, aspect: "9x16", vertical_mode: "follow", mode: "fast", crop_x: 30, hud_enabled: true },
    };
    const presets = [presetA];

    // 1. 默认基线
    const baseCfg = logic.resolveEffectiveClipExportConfig({}, []);
    check("R", "无预设无覆写时 18 项全取默认基线",
      JSON.stringify(pick(baseCfg)) === JSON.stringify(pick(DEFAULTS)),
      pick(baseCfg),
    );
    check("R", "未知预设 id 回落默认基线（不抛）",
      JSON.stringify(pick(logic.resolveEffectiveClipExportConfig({ export_preset_id: "nope" }, presets))) ===
        JSON.stringify(pick(DEFAULTS)),
    );

    // 2. 预设 < 显式覆写
    const bound = logic.resolveEffectiveClipExportConfig({ export_preset_id: "p-vertical" }, presets);
    check("R", "命中预设时 18 项取预设值",
      bound.aspect === "9x16" &&
        bound.vertical_mode === "follow" &&
        bound.mode === "fast" &&
        bound.crop_x === 30 &&
        bound.hud_enabled === true &&
        bound.subtitle_mode === DEFAULTS.subtitle_mode,
      bound,
    );
    const overridden = logic.resolveEffectiveClipExportConfig(
      { export_preset_id: "p-vertical", aspect: "16x9", crop_x: 80 },
      presets,
    );
    check("R", "步骤显式覆写压过预设且其余项仍跟预设",
      overridden.aspect === "16x9" &&
        overridden.crop_x === 80 &&
        overridden.vertical_mode === "follow" &&
        overridden.hud_enabled === true,
      overridden,
    );
    const viaBag = logic.resolveEffectiveClipExportConfig(
      { export_preset_id: "p-vertical", preset_overrides: { bgm_volume: 60 } },
      presets,
    );
    check("R", "preset_overrides 袋子同样算显式覆写",
      viaBag.bgm_volume === 60 && viaBag.aspect === "9x16",
      viaBag,
    );

    // 3. 画幅安全归一化
    const aspectCases = [
      ["9x16", "9x16"], ["9:16", "9x16"], ["16x9", "16x9"],
      ["1x1", "16x9"], ["1:1", "16x9"], ["", "16x9"], [null, "16x9"], ["garbage", "16x9"],
    ];
    const aspectMissed = aspectCases.filter(
      ([raw, want]) => logic.normalizeClipExportAspect(raw) !== want,
    );
    check("R", "normalizeClipExportAspect 把 1x1 与未知值一律归到 16x9", aspectMissed.length === 0, aspectMissed);
    check("R", "预设里的 1x1 生效时被归一为 16x9",
      logic.resolveEffectiveClipExportConfig(
        { export_preset_id: "p-square" },
        [{ id: "p-square", name: "n", desc: "", builtin: false, config: { ...DEFAULTS, aspect: "1x1" } }],
      ).aspect === "16x9",
    );

    // 4. 单字段收敛：非法回落默认、越界夹回区间、永不抛
    const coerceCases = [
      ["aspect", "1x1", "16x9"],
      ["crop_x", 150, 100],
      ["crop_x", -20, 0],
      ["crop_x", "abc", DEFAULTS.crop_x],
      ["bgm_volume", "60", 60],
      ["hud_duration_sec", 99, 10],
      ["hud_duration_sec", 4.3, 4.5],
      ["fade_ms", 1234, 1250],
      ["mode", "bogus", DEFAULTS.mode],
      ["hud_enabled", "yes", true],
      ["bgm_duck", "off", false],
      ["style_id", null, ""],
    ];
    const coerceMissed = coerceCases.filter(
      ([key, raw, want]) => logic.coerceClipExportField(key, raw) !== want,
    );
    check("R", "coerceClipExportField 收敛非法值与越界值", coerceMissed.length === 0, coerceMissed);
    let coerceThrew = false;
    try {
      for (const key of KEYS) logic.coerceClipExportField(key, { weird: true });
    } catch {
      coerceThrew = true;
    }
    check("R", "coerceClipExportField 对怪输入永不抛", coerceThrew === false);

    // 5. precise 锁定
    check("R", "默认基线不锁 precise", logic.isClipExportPreciseLocked(DEFAULTS) === false);
    check("R", "null 配置不锁 precise", logic.isClipExportPreciseLocked(null) === false);
    const lockKeys = [
      ["hud_enabled", true], ["loudnorm", true], ["write_chapters", true],
      ["subtitle_mode", "hard"], ["aspect", "9x16"], ["bgm", "/tmp/a.mp3"],
    ];
    const lockMissed = lockKeys.filter(
      ([key, value]) => logic.isClipExportPreciseLocked({ ...DEFAULTS, [key]: value }) !== true,
    );
    check("R", "HUD/响度/章节/硬字幕/9:16/BGM 任一开启即锁 precise", lockMissed.length === 0, lockMissed);

    // 6. 局部覆写键
    check("R", "没绑预设时覆写键恒为空",
      logic.listPresetOverrideKeys({ aspect: "9x16" }, undefined).length === 0,
    );
    check("R", "绑预设且无显式覆写时覆写键为空",
      logic.listPresetOverrideKeys({ export_preset_id: "p-vertical" }, presetA).length === 0,
    );
    const overrideList = logic.listPresetOverrideKeys(
      { export_preset_id: "p-vertical", crop_x: 80, aspect: "9x16", mode: "precise" },
      presetA,
    );
    check("R", "覆写键按 18 项字段顺序且只算与预设不同的键",
      JSON.stringify(overrideList) === JSON.stringify(["crop_x", "mode"]),
      overrideList,
    );

    // 7. 往返：去覆写 / 回填
    const stripped = logic.withoutClipExportOverrides({
      export_preset_id: "p-vertical",
      output_mode: "batch",
      aspect: "9x16",
      crop_x: 80,
      preset_overrides: { bgm_volume: 60 },
    });
    check("R", "withoutClipExportOverrides 去掉 18 项与 preset_overrides、保留其余键",
      JSON.stringify(stripped) === JSON.stringify({ export_preset_id: "p-vertical", output_mode: "batch" }),
      stripped,
    );
    const free = logic.withClipExportConfig({ output_mode: "batch", aspect: "9x16" }, DEFAULTS, "");
    check("R", "withClipExportConfig 切回自由配置时回填 18 项并清空预设 id",
      free.export_preset_id === "" &&
        free.output_mode === "batch" &&
        JSON.stringify(pick(free)) === JSON.stringify(pick(DEFAULTS)),
      free,
    );
    const rebound = logic.withClipExportConfig({ output_mode: "batch", aspect: "9x16" }, DEFAULTS, "p-vertical");
    check("R", "withClipExportConfig 绑预设时只留预设 id（保持动态引用）",
      JSON.stringify(rebound) === JSON.stringify({ output_mode: "batch", export_preset_id: "p-vertical" }),
      rebound,
    );

    // 8. 护栏按生效配置判（绑预设时步骤参数里没有 aspect/vertical_mode 也能判）
    const exportOnly = [{ module: "clip.export", params: { export_preset_id: "p-vertical" } }];
    const withFocus = [
      { module: "clip.focus", params: {} },
      { module: "clip.export", params: { export_preset_id: "p-vertical" } },
    ];
    check("R", "9:16+主体跟随缺 clip.focus 时护栏亮",
      logic.needsFocusHintWithConfig(exportOnly, bound) === true,
    );
    check("R", "clip.focus 严格排在 clip.export 之前时护栏灭",
      logic.needsFocusHintWithConfig(withFocus, bound) === false,
    );
    check("R", "非 9:16 或非主体跟随时护栏灭",
      logic.needsFocusHintWithConfig(exportOnly, DEFAULTS) === false &&
        logic.needsFocusHintWithConfig(exportOnly, { ...DEFAULTS, aspect: "9x16" }) === false,
    );
    check("R", "null 配置或空步骤时护栏灭",
      logic.needsFocusHintWithConfig(exportOnly, null) === false &&
        logic.needsFocusHintWithConfig([], bound) === false,
    );

    // 9. 新增双语词条
    const newI18nKeys = [
      "capture.modeDialog.stepsCount",
      "capture.modeDialog.addStep",
      "capture.modeDialog.addStepPresent",
      "capture.modeDialog.addStepAdd",
      "capture.modeDialog.addStepAdded",
      "capture.modeDialog.manualTag",
      "capture.modeDialog.inspectorEmpty",
      "capture.inspector.group.all",
      "capture.inspector.group.main",
      "capture.inspector.group.advanced",
      "capture.inspector.group.compactGuard",
      "capture.inspector.noParamsNote",
      "capture.inspector.manualNote",
      "capture.inspector.fileNone",
      "capture.inspector.filePick",
      "capture.inspector.fileReplace",
      "capture.inspector.fileClear",
      "capture.exportPreset.title",
      "capture.exportPreset.label",
      "capture.exportPreset.hint",
      "capture.exportPreset.free",
      "capture.exportPreset.overridden",
      "capture.exportPreset.reset",
      "capture.exportPreset.nameLabel",
      "capture.exportPreset.namePlaceholder",
      "capture.exportPreset.saveNew",
      "capture.exportPreset.update",
      "capture.exportPreset.builtinReadonly",
      "capture.exportPreset.saved",
      "capture.exportPreset.saveFailed",
      "capture.exportPreset.group.basic",
      "capture.exportPreset.group.vertical",
      "capture.exportPreset.group.subtitle",
      "capture.exportPreset.group.hud",
      "capture.exportPreset.group.bgm",
      "capture.exportPreset.aspectHint",
      "capture.exportPreset.preciseLocked",
      "capture.exportPreset.cropHint",
      "capture.exportPreset.focusGuard",
      "capture.exportPreset.focusGuardAdd",
      "capture.exportPreset.hudExpandHint",
      "capture.exportPreset.hudPreviewTitle",
      "capture.exportPreset.hudPreviewSubtitle",
      "capture.exportPreset.hudPreviewCard",
      "capture.exportPreset.hudPreviewBadge",
      "capture.exportPreset.loudnormHint",
      "capture.exportPreset.writeChaptersHint",
      "capture.exportPreset.bgmNone",
      "capture.exportPreset.bgmPick",
      "capture.exportPreset.bgmReplace",
      "capture.exportPreset.bgmClear",
      "capture.exportPreset.duckHint",
      "clip.preset.label",
      "clip.preset.free",
      "clip.preset.tweaked",
      "clip.preset.saveNew",
      "clip.preset.nameLabel",
      "clip.preset.namePlaceholder",
      "clip.preset.confirmSave",
      "clip.preset.cancel",
      "clip.preset.update",
      "clip.preset.delete",
      "clip.preset.deleteConfirm",
      "clip.preset.deleteYes",
      "clip.preset.deleteNo",
      "clip.preset.saved",
      "clip.preset.deleted",
      "clip.preset.migrated",
      "clip.preset.builtinReadonly",
      "clip.preset.saveFailed",
      "clip.preset.deleteFailed",
    ];
    const badI18n = newI18nKeys.filter(
      (key) =>
        !Boolean(String(zh[key] ?? "").trim()) ||
        !Boolean(String(en[key] ?? "").trim()) ||
        zhPlaceholders(key) !== enPlaceholders(key),
    );
    check("R", "Batch 3B 新增词条双语非空且占位符同名", badI18n.length === 0, badI18n);

    // 10. 组件接线（静态）
    const dialogSrc = read("src/pages/capture/ModeConfigDialog.tsx");
    const addStepSrc = read("src/pages/capture/AddStepPopover.tsx");
    const inspectorSrc = read("src/pages/capture/StepInspector.tsx");
    const exportFormSrc = read("src/pages/capture/ClipExportStepForm.tsx");
    const paramFieldSrc = read("src/pages/capture/param-field.tsx");
    const presetBarSrc = read("src/pages/clip/ClipExportPresetBar.tsx");
    const clipPageSrc = read("src/pages/ClipPage.tsx");
    const capturePageSrc = read("src/pages/CapturePage.tsx");
    const runModeSrc = read("src/pages/library/RunModeDialog.tsx");
    const contractSrc = read("shared/ipc-contract.ts");

    check("R", "ModeConfigDialog 走左右分栏并接上三个新组件",
      dialogSrc.includes("wb-capture-mode-layout") &&
        dialogSrc.includes("wb-capture-mode-rail") &&
        dialogSrc.includes("wb-capture-mode-inspector") &&
        dialogSrc.includes("AddStepPopover") &&
        dialogSrc.includes("StepInspector") &&
        dialogSrc.includes("exportPresets") &&
        dialogSrc.includes("onExportPresetsChange"),
    );
    check("R", "AddStepPopover 三件套 testid 齐全且已在流程中的模块禁用",
      addStepSrc.includes("capture-add-step-trigger") &&
        addStepSrc.includes("capture-add-step-popover") &&
        addStepSrc.includes("capture-add-step-item-") &&
        addStepSrc.includes("disabled={added}"),
    );
    check("R", "StepInspector 把 clip.export 委托给导出表单",
      inspectorSrc.includes("ClipExportStepForm") &&
        inspectorSrc.includes("capture-inspector-note") &&
        inspectorSrc.includes("capture-step-advanced-toggle-"),
    );
    check("R", "ClipExportStepForm 预设条、护栏与真实 HUD 预览 RPC 接线齐全",
      exportFormSrc.includes("capture-export-preset-select") &&
        exportFormSrc.includes("capture-export-preset-override") &&
        exportFormSrc.includes("capture-export-preset-reset") &&
        exportFormSrc.includes("capture-export-preset-save") &&
        exportFormSrc.includes("capture-export-preset-update") &&
        exportFormSrc.includes("capture-focus-hint") &&
        exportFormSrc.includes("capture-export-hud-preview") &&
        exportFormSrc.includes("capture-export-hud-preview-card") &&
        exportFormSrc.includes("capture-export-hud-preview-badge") &&
        exportFormSrc.includes('callRpc("clip.hud.preview"') &&
        exportFormSrc.includes('callRpc("clip.export_preset.save"'),
    );
    const shellIpcSrc = read("electron/shell-ipc.ts");
    check("R", "shell-ipc 白名单放行 clip.hud.preview 返回的大卡与角标路径",
      shellIpcSrc.includes('method === "clip.hud.preview"') &&
        shellIpcSrc.includes("allowFileValue(media, payload.path)") &&
        shellIpcSrc.includes("allowFileValue(media, payload.badge_path)"),
    );
    check("R", "param-field 不画空下拉（export_preset 与无选项 select 返回 null）",
      paramFieldSrc.includes("export_preset") &&
        paramFieldSrc.includes("if (!options.length) return null;") &&
        paramFieldSrc.includes("capture-step-param-"),
    );
    check("R", "ClipExportPresetBar 三个 RPC 与删除二次确认齐全",
      presetBarSrc.includes('callRpc("clip.export_preset.list")') &&
        presetBarSrc.includes('callRpc("clip.export_preset.save"') &&
        presetBarSrc.includes('callRpc("clip.export_preset.delete"') &&
        presetBarSrc.includes("clip-export-preset-bar") &&
        presetBarSrc.includes("clip-export-preset-delete-confirm"),
    );
    check("R", "ClipPage 挂上预设条并回填 18 项",
      clipPageSrc.includes("ClipExportPresetBar") &&
        clipPageSrc.includes("applyExportPreset") &&
        clipPageSrc.includes("currentExportConfig"),
    );
    check("R", "CapturePage 与 RunModeDialog 都把预设喂给配置器",
      capturePageSrc.includes("exportPresets") &&
        capturePageSrc.includes("onExportPresetsChange") &&
        runModeSrc.includes("exportPresets") &&
        runModeSrc.includes("onExportPresetsChange"),
    );
    check("R", "契约登记三条 clip.export_preset RPC 且 task_mode.list 带 export_presets",
      contractSrc.includes("clip.export_preset.list") &&
        contractSrc.includes("clip.export_preset.save") &&
        contractSrc.includes("clip.export_preset.delete") &&
        contractSrc.includes("export_presets"),
    );

    // 11. withClipExportField：改偏 → 改回预设原值不留残留覆写键
    const fieldPreset = {
      id: "p-field",
      name: "n",
      desc: "",
      builtin: false,
      config: { ...DEFAULTS, aspect: "9x16", mode: "fast" },
    };
    const drifted = logic.withClipExportField({ export_preset_id: "p-field" }, "aspect", "16x9", fieldPreset);
    check("R", "withClipExportField 值与预设不同则写入该键",
      drifted.aspect === "16x9" && drifted.export_preset_id === "p-field",
      drifted,
    );
    const reverted = logic.withClipExportField(drifted, "aspect", "9x16", fieldPreset);
    check("R", "withClipExportField 改回预设原值则删除该键",
      !Object.prototype.hasOwnProperty.call(reverted, "aspect") &&
        reverted.export_preset_id === "p-field",
      reverted,
    );
    const bagged = logic.withClipExportField(
      { export_preset_id: "p-field", preset_overrides: { aspect: "16x9", bgm_volume: 60 } },
      "aspect",
      "9x16",
      fieldPreset,
    );
    check("R", "withClipExportField 同步清掉 preset_overrides 同名键并保留其余",
      Boolean(bagged.preset_overrides) &&
        !("aspect" in bagged.preset_overrides) &&
        bagged.preset_overrides.bgm_volume === 60,
      bagged,
    );
    const emptied = logic.withClipExportField(
      { export_preset_id: "p-field", preset_overrides: { aspect: "16x9" } },
      "aspect",
      "9x16",
      fieldPreset,
    );
    check("R", "withClipExportField 袋子清空后连 preset_overrides 一起去掉",
      !Object.prototype.hasOwnProperty.call(emptied, "preset_overrides"),
      emptied,
    );
    const unbound = logic.withClipExportField({ output_mode: "batch" }, "aspect", "9x16", undefined);
    check("R", "withClipExportField 未绑预设时一律写入",
      unbound.aspect === "9x16" && unbound.output_mode === "batch",
      unbound,
    );
    const bumped = { ...fieldPreset, config: { ...fieldPreset.config, aspect: "16x9", mode: "precise" } };
    const afterBump = logic.resolveEffectiveClipExportConfig(reverted, [bumped]);
    check("R", "清掉残留覆写键后预设后续改动能穿透到步骤",
      afterBump.aspect === "16x9" && afterBump.mode === "precise",
      afterBump,
    );
  }

  // ------------------------------------------------------------------ S
  // Sublate v3 Batch 4B：检查更新与自动更新的前端 UI。
  //   1. updater.ts 三个纯函数（顶栏提示 / 字节格式化 / 活跃任务计数）；
  //   2. 本轮新增双语词条齐全、插值变量双语同名；
  //   3. 顶栏微提示点 / 关于页更新卡 / 设置页开关 / 偏好落盘四处接线都在。
  {
    const updater = await load("/src/system/updater.ts");
    const idleState = { ...updater.INITIAL_UPDATER_STATE };

    check("S", "INITIAL_UPDATER_STATE 是 idle 且默认开自动检查",
      updater.INITIAL_UPDATER_STATE.status === "idle" &&
        updater.INITIAL_UPDATER_STATE.autoCheckUpdates === true,
      updater.INITIAL_UPDATER_STATE);

    check("S", "hasUpdateNotice 只在 available / ready 为真",
      updater.hasUpdateNotice({ ...idleState, status: "available" }) === true &&
        updater.hasUpdateNotice({ ...idleState, status: "ready" }) === true &&
        updater.hasUpdateNotice({ ...idleState, status: "idle" }) === false &&
        updater.hasUpdateNotice({ ...idleState, status: "checking" }) === false &&
        updater.hasUpdateNotice({ ...idleState, status: "downloading" }) === false &&
        updater.hasUpdateNotice({ ...idleState, status: "error" }) === false);

    const bytesProbe = [0, -1, Number.NaN, 512, 1024, 1536, 1048576];
    check("S", "formatUpdaterBytes 归零与分档",
      updater.formatUpdaterBytes(0) === "0 B" &&
        updater.formatUpdaterBytes(-1) === "0 B" &&
        updater.formatUpdaterBytes(Number.NaN) === "0 B" &&
        updater.formatUpdaterBytes(512) === "512 B" &&
        updater.formatUpdaterBytes(1024) === "1.0 KB" &&
        updater.formatUpdaterBytes(1536) === "1.5 KB" &&
        updater.formatUpdaterBytes(1048576) === "1.0 MB" &&
        updater.formatUpdaterBytes(Math.round(53.3 * 1048576)) === "53.3 MB" &&
        updater.formatUpdaterBytes(86 * 1048576) === "86.0 MB",
      bytesProbe.map((n) => updater.formatUpdaterBytes(n)));

    const parsedNotes = updater.parseReleaseNotes(
      "### Sublate v1.6.0 更新说明\n\n## 新增\n- 支持断点续传\n* 稳定性优化\n一段说明\n# v1.5.0\n",
      "1.6.0",
    );
    check("S", "parseReleaseNotes 剔除重复版本标题并解析 heading/item/text、过滤空行",
      JSON.stringify(parsedNotes) === JSON.stringify([
        { kind: "heading", text: "新增" },
        { kind: "item", text: "支持断点续传" },
        { kind: "item", text: "稳定性优化" },
        { kind: "text", text: "一段说明" },
        { kind: "heading", text: "v1.5.0" },
      ]) && updater.parseReleaseNotes("\n\n", "1.6.0").length === 0 &&
        updater.parseReleaseNotes("# v1.6.0\n- a", "v1.6.0")[0]?.text === "a",
      parsedNotes);

    check("S", "countActiveJobsFromList 只数 queued/pending/running/paused，脏输入归零",
      updater.countActiveJobsFromList([
        { status: "queued" }, { status: "pending" }, { status: "running" }, { status: "paused" },
        { status: "succeeded" }, { status: "failed" }, { status: "canceled" }, {}, null, "x",
      ]) === 4 &&
        updater.countActiveJobsFromList([]) === 0 &&
        updater.countActiveJobsFromList(null) === 0 &&
        updater.countActiveJobsFromList({ jobs: [] }) === 0);

    const updaterKeys = [
      "updater.topbarHint",
      "updater.card.title",
      "updater.status.idle",
      "updater.status.checking",
      "updater.status.up_to_date",
      "updater.status.available",
      "updater.status.downloading",
      "updater.status.ready",
      "updater.status.error",
      "updater.currentVersion",
      "updater.lastChecked",
      "updater.neverChecked",
      "updater.check",
      "updater.asset.portable",
      "updater.asset.nsis",
      "updater.download",
      "updater.openRelease",
      "updater.progress.percent",
      "updater.progress.bytes",
      "updater.cancelDownload",
      "updater.shaVerified",
      "updater.devBlocked",
      "updater.reveal",
      "updater.portableHint",
      "updater.install",
      "updater.error.openRelease",
      "updater.retry",
      "updater.recheck",
      "updater.autoCheck.title",
      "updater.autoCheck.hint",
      "updater.activeJobs.title",
      "updater.activeJobs.body",
      "updater.activeJobs.later",
      "updater.activeJobs.confirm",
      "settings.autoCheckUpdates.title",
      "settings.autoCheckUpdates.hint",
    ];
    const sMissingZh = updaterKeys.filter((key) => !Object.prototype.hasOwnProperty.call(zh, key));
    const sMissingEn = updaterKeys.filter((key) => !Object.prototype.hasOwnProperty.call(en, key));
    check("S", "Batch 4B 词条 zh-CN 全部存在", sMissingZh.length === 0, sMissingZh);
    check("S", "Batch 4B 词条 en-US 全部存在", sMissingEn.length === 0, sMissingEn);
    check("S", "Batch 4B 词条没有空文案",
      updaterKeys.every((key) => String(zh[key] ?? "").trim() && String(en[key] ?? "").trim()),
      updaterKeys.filter((key) => !String(zh[key] ?? "").trim() || !String(en[key] ?? "").trim()));
    const sPh = (dict, key) => (String(dict[key]).match(new RegExp("[{][a-zA-Z_]+[}]", "g")) || []).sort().join(",");
    const sMismatch = updaterKeys.filter((key) => sPh(zh, key) !== sPh(en, key));
    check("S", "Batch 4B 词条插值变量双语同名", sMismatch.length === 0,
      sMismatch.map((key) => ({ key, zh: sPh(zh, key), en: sPh(en, key) })));

    const shellSrc = read("src/workspace/WorkbenchShell.tsx");
    check("S", "顶栏 ⓘ 挂上更新微提示点并与更新器快照同源",
      shellSrc.includes("useUpdaterState") &&
        shellSrc.includes("hasUpdateNotice") &&
        shellSrc.includes("updater.topbarHint") &&
        shellSrc.includes("className=\"wb-topbar__update-dot\"") &&
        shellSrc.includes("data-testid=\"topbar-update-dot\""),
      shellSrc.slice(shellSrc.indexOf("topbar-about") - 200, shellSrc.indexOf("topbar-about") + 500));

    const aboutSrc = read("src/pages/settings/AboutSection.tsx");
    check("S", "关于页在 license 卡之前挂上 UpdateCard",
      aboutSrc.includes("import { UpdateCard } from \"./UpdateCard\";") &&
        aboutSrc.indexOf("<UpdateCard fallbackVersion={version} />") > -1 &&
        aboutSrc.indexOf("<UpdateCard fallbackVersion={version} />") < aboutSrc.indexOf("data-testid=\"about-license\""),
      aboutSrc.slice(0, 400));

    const cardSrc = read("src/pages/settings/UpdateCard.tsx");
    const cardTestIds = [
      "about-update-card",
      "updater-status-badge",
      "updater-checked-at",
      "updater-check-btn",
      "updater-release-notes",
      "updater-download-btn",
      "updater-open-release-btn",
      "updater-cancel-btn",
      "updater-sha-verified",
      "updater-dev-blocked",
      "updater-reveal-btn",
      "updater-install-btn",
      "updater-error",
      "updater-retry-btn",
      "updater-auto-check-toggle",
      "updater-active-jobs-dialog",
      "updater-confirm-later-btn",
      "updater-confirm-install-btn",
    ];
    const cardMissingIds = cardTestIds.filter((id) => !cardSrc.includes(id));
    check("S", "UpdateCard 的 testid 齐全", cardMissingIds.length === 0, cardMissingIds);
    check("S", "UpdateCard 安装前数活跃任务并走受控二次确认",
      cardSrc.includes("callRawRpc(\"job.list\")") &&
        cardSrc.includes("countActiveJobsFromList") &&
        cardSrc.includes("open={confirmOpen}") &&
        cardSrc.includes("onOpenChange={setConfirmOpen}") &&
        cardSrc.includes("installUpdateAndRestart"));

    const settingsSrc = read("src/pages/settings/SettingsPage.tsx");
    check("S", "设置页通知页签有自动检查开关且 hashchange 会切 Tab",
      settingsSrc.includes("data-testid=\"settings-auto-check-updates\"") &&
        settingsSrc.includes("setAutoCheckUpdates") &&
        settingsSrc.includes("prefs.autoCheckUpdates") &&
        settingsSrc.includes("window.addEventListener(\"hashchange\"") &&
        settingsSrc.includes("setTab(readInitialTab())"));

    const prefsSrc = read("src/system/desktop-prefs.ts");
    check("S", "desktop-prefs 落地自动检查开关（本地 + 后端 + 主进程三处）",
      prefsSrc.includes("autoCheckUpdates: boolean") &&
        prefsSrc.includes("\"wb.desktop.autoCheckUpdates\"") &&
        prefsSrc.includes("export function setAutoCheckUpdates") &&
        prefsSrc.includes("auto_check_updates") &&
        prefsSrc.includes("updater?.setAutoCheck?.(enabled)"));

    const dialogSrc = read("src/components/ui/Dialog.tsx");
    check("S", "Dialog 支持受控开合且 trigger 变可选",
      dialogSrc.includes("trigger?: ReactElement") &&
        dialogSrc.includes("open?: boolean") &&
        dialogSrc.includes("onOpenChange?: (open: boolean) => void"));

    const workspaceCss = read("src/styles/workspace.css");
    const dotAt = workspaceCss.indexOf(".wb-topbar__update-dot");
    const dotCss = dotAt < 0 ? "" : workspaceCss.slice(dotAt, dotAt + 400);
    check("S", "顶栏微提示点颜色走 token 且零动画",
      dotCss.includes("background-color: var(--accent)") &&
        dotCss.includes("border-radius: var(--radius-pill)") &&
        !new RegExp("animation|transition|gradient|backdrop-filter").test(dotCss),
      dotCss);

    const businessCss = read("src/styles/business-pages.css");
    const updateCss = businessCss.split("\n").filter((line) => line.includes("about-update")).join("\n");
    check("S", "更新卡样式零硬编码色、零渐变/毛玻璃/动画且全走 token",
      updateCss.length > 0 &&
        updateCss.includes("var(--") &&
        !new RegExp("#[0-9a-fA-F]{3,8}|rgba?[(]|hsla?[(]|gradient|backdrop-filter|animation").test(updateCss),
      updateCss.slice(0, 600));
  }

  // ------------------------------------------------------------------ T
  // Batch 1 核心动效体系：FLIP 重排纯函数 / 3 档弹簧预设 / desktop-prefs DOM 同步 /
  // SettingsPage 动效手感下拉 / 双语词条。
  {
    const flip = await load("/src/components/ui/use-flip-reorder.ts");
    const prefsMod = await load("/src/system/desktop-prefs.ts");

    // moveArrayItem 纯函数（不修改原数组 + 越界安全）
    const orig = ["a", "b", "c", "d"];
    const movedDown = flip.moveArrayItem(orig, 1, 3);
    const movedUp = flip.moveArrayItem(orig, 3, 0);
    const sameIdx = flip.moveArrayItem(orig, 2, 2);
    const outOfBounds = flip.moveArrayItem(orig, 0, 99);
    check("T", "moveArrayItem 下移不改原数组",
      JSON.stringify(movedDown) === JSON.stringify(["a", "c", "d", "b"])
      && JSON.stringify(orig) === JSON.stringify(["a", "b", "c", "d"]),
      movedDown);
    check("T", "moveArrayItem 上移与边界保护",
      JSON.stringify(movedUp) === JSON.stringify(["d", "a", "b", "c"])
      && JSON.stringify(sameIdx) === JSON.stringify(orig)
      && JSON.stringify(outOfBounds) === JSON.stringify(orig));

    // computeReorderTargetIndex 纯函数
    const rects = [
      { top: 0, height: 40 },   // mid 20
      { top: 50, height: 40 },  // mid 70
      { top: 100, height: 40 }, // mid 120
      { top: 150, height: 40 }, // mid 170
    ];
    check("T", "computeReorderTargetIndex 向下越过中线",
      flip.computeReorderTargetIndex(130, 1, rects) === 2
      && flip.computeReorderTargetIndex(180, 1, rects) === 3);
    check("T", "computeReorderTargetIndex 向上越过中线",
      flip.computeReorderTargetIndex(10, 2, rects) === 0
      && flip.computeReorderTargetIndex(60, 2, rects) === 1);
    check("T", "computeReorderTargetIndex 未越过保持原位",
      flip.computeReorderTargetIndex(72, 1, rects) === 1
      && flip.computeReorderTargetIndex(50, 0, []) === 0);

    // parseCssDurationMs 同时兼容 ms 与 Vite/LightningCSS 压缩后的 s 单位
    check("T", "parseCssDurationMs 正确解析 ms 与压缩后的 s 单位",
      flip.parseCssDurationMs("260ms", 200) === 260
      && flip.parseCssDurationMs(".26s", 200) === 260
      && flip.parseCssDurationMs("0.24s", 200) === 240
      && flip.parseCssDurationMs("bad", 200) === 200
      && flip.parseCssDurationMs("", 240) === 240);

    // isMotionPreset 与 MOTION_PRESETS
    check("T", "MOTION_PRESETS 含三档且 isMotionPreset 严格校验",
      JSON.stringify([...prefsMod.MOTION_PRESETS]) === JSON.stringify(["crisp", "balanced", "bouncy"])
      && prefsMod.isMotionPreset("crisp") === true
      && prefsMod.isMotionPreset("balanced") === true
      && prefsMod.isMotionPreset("bouncy") === true
      && prefsMod.isMotionPreset("fast") === false
      && prefsMod.isMotionPreset(null) === false);

    // tokens.css 三档预设与 --shadow-drag / --shadow-pill 全皮肤覆盖
    const tokensCss = read("src/styles/tokens.css");
    check("T", "tokens.css 保留既有动效 token 并定义三档预设",
      tokensCss.includes("--motion-fast: 120ms;")
      && tokensCss.includes("--motion-base: 160ms;")
      && tokensCss.includes("--motion-ease:")
      && tokensCss.includes(':root[data-motion-preset="crisp"]')
      && tokensCss.includes(':root[data-motion-preset="balanced"]')
      && tokensCss.includes(':root[data-motion-preset="bouncy"]')
      && tokensCss.includes("--motion-spring-dur: 210ms;")
      && tokensCss.includes("--motion-spring-dur: 260ms;")
      && tokensCss.includes("--motion-spring-dur: 330ms;"));
    const dragShadowCount = (tokensCss.match(/--shadow-drag:/g) || []).length;
    const pillShadowCount = (tokensCss.match(/--shadow-pill:/g) || []).length;
    check("T", "tokens.css 在所有 5 个皮肤块定义 --shadow-drag 与 --shadow-pill",
      dragShadowCount === 5 && pillShadowCount === 5,
      { dragShadowCount, pillShadowCount });

    // motion.css 核心类与三路减弱动效覆盖
    const motionCss = read("src/styles/motion.css");
    check("T", "motion.css 定义 FLIP 拖拽、折叠、检查器与三路减弱动效",
      motionCss.includes(".wb-flip-floating")
      && motionCss.includes('[data-flip-placeholder="true"]')
      && motionCss.includes("@keyframes wb-reject-shake")
      && motionCss.includes(".wb-reject-shake")
      && motionCss.includes(".wb-accordion")
      && motionCss.includes(".wb-accordion__inner")
      && motionCss.includes("@keyframes wb-inspector-in")
      && motionCss.includes(".wb-inspector-enter")
      && motionCss.includes('.wb-menu__content[data-state="open"]')
      && motionCss.includes('@media (prefers-reduced-motion: reduce)')
      && motionCss.includes(':root[data-motion="reduced"]')
      && !motionCss.includes("data-reduce-motion"));

    // desktop-prefs.ts 同步 dataset 且不向 strict=True 后端发未知字段
    const prefsSrc = read("src/system/desktop-prefs.ts");
    check("T", "desktop-prefs.ts 同步 motionPreset/reducedMotion 到 dataset 且不污染后端 RPC",
      prefsSrc.includes("\"wb.desktop.motionPreset\"")
      && prefsSrc.includes("\"wb.desktop.reduced-motion\"")
      && prefsSrc.includes("applyMotionAttributes")
      && prefsSrc.includes("dataset.motionPreset")
      && prefsSrc.includes("dataset.motion")
      && !prefsSrc.includes("dataset.reduceMotion")
      && !prefsSrc.includes("motion_preset")
      && !prefsSrc.includes("reduced_motion"));

    // SettingsPage.tsx 接入 prefs 与 settings-motion-preset Select
    const settingsSrc = read("src/pages/settings/SettingsPage.tsx");
    check("T", "SettingsPage 接入统一 prefs 并提供 settings-motion-preset 下拉",
      !settingsSrc.includes("REDUCED_MOTION_KEY")
      && settingsSrc.includes('triggerTestId="settings-motion-preset"')
      && settingsSrc.includes("setMotionPreset")
      && settingsSrc.includes("setReducedMotion")
      && settingsSrc.includes("prefs.reducedMotion")
      && settingsSrc.includes("prefs.motionPreset"));

    // 双语词条
    const motionKeys = [
      "settings.motionPreset.title",
      "settings.motionPreset.hint",
      "settings.motionPreset.crisp",
      "settings.motionPreset.balanced",
      "settings.motionPreset.bouncy",
    ];
    check("T", "motionPreset 双语词条齐全且非空",
      motionKeys.every((key) => String(zh[key] ?? "").trim() && String(en[key] ?? "").trim()),
      motionKeys.filter((key) => !String(zh[key] ?? "").trim() || !String(en[key] ?? "").trim()));
  }

  // ------------------------------------------------------------------ U
  // Batch 2：切片人工挑片闭环（配置器 picked 联动、scope 过滤、挑片条预计跳过、顶栏角标与多集引导）
  {
    const captureLogic = await load("/src/pages/capture-logic.ts");
    const reviewBanner = await load("/src/pages/clip/PendingReviewBanner.tsx");

    const sampleModules = [
      {
        module: "clip.analyze",
        label: "AI 候选分析",
        desc: "",
        requires: ["transcribe"],
        manual: false,
        params: {},
        default_params: {},
      },
      {
        module: "clip.review",
        label: "人工挑片",
        desc: "",
        requires: ["clip.analyze"],
        manual: true,
        params: {},
        default_params: {},
      },
      {
        module: "clip.compact",
        label: "章节自动去水",
        desc: "",
        requires: ["clip.analyze"],
        manual: false,
        params: {
          scope: {
            kind: "select",
            label: "作用范围",
            default: "all",
            options: [
              { value: "all", label: "全部章节" },
              { value: "picked", label: "跟随人工挑片（仅已选）" },
            ],
          },
        },
        default_params: { scope: "all" },
      },
      {
        module: "clip.export",
        label: "导出成片",
        desc: "",
        requires: ["clip.analyze"],
        manual: false,
        params: {
          scope: {
            kind: "select",
            label: "作用范围",
            default: "all",
            options: [
              { value: "all", label: "全部候选" },
              { value: "highlights", label: "仅高光" },
              { value: "picked", label: "跟随人工挑片（仅已选）" },
              { value: "picked_with_highlights", label: "跟随人工挑片（含派生高光）" },
            ],
          },
        },
        default_params: { scope: "all" },
      },
    ];

    // U1: clip.review 之后默认/未设 scope 自动联动为 picked
    {
      const synced = captureLogic.syncPickedScopes(
        [
          { module: "clip.analyze", params: {} },
          { module: "clip.review", params: {} },
          { module: "clip.compact", params: { scope: "all" } },
          { module: "clip.export", params: {} },
        ],
        sampleModules,
      );
      check("U", "syncPickedScopes 将 clip.review 后默认/未设 scope 的下游步骤设为 picked",
        synced.changed === true
        && synced.steps[2].params.scope === "picked"
        && synced.steps[3].params.scope === "picked"
        && synced.linkedModules.join(",") === "clip.compact,clip.export"
        && synced.revertedModules.length === 0,
        synced);
    }

    // U2: 手动覆写保护（非默认 scope 与 manualScopeModules 均不被覆盖）
    {
      const synced = captureLogic.syncPickedScopes(
        [
          { module: "clip.analyze", params: {} },
          { module: "clip.review", params: {} },
          { module: "clip.compact", params: { scope: "all" } },
          { module: "clip.export", params: { scope: "highlights" } },
        ],
        sampleModules,
        { manualScopeModules: new Set(["clip.compact"]) },
      );
      check("U", "syncPickedScopes 尊重手动覆写（manualScopeModules 与非默认 scope 均不被覆盖）",
        synced.changed === false
        && synced.steps[2].params.scope === "all"
        && synced.steps[3].params.scope === "highlights"
        && synced.linkedModules.length === 0,
        synced);
    }

    // U3: 步骤移到 clip.review 之前时自动回退默认 scope
    {
      const synced = captureLogic.syncPickedScopes(
        [
          { module: "clip.analyze", params: {} },
          { module: "clip.compact", params: { scope: "picked" } },
          { module: "clip.review", params: {} },
          { module: "clip.export", params: { scope: "picked_with_highlights" } },
        ],
        sampleModules,
      );
      check("U", "syncPickedScopes 将移到 clip.review 前方的 picked 回退为默认，后方保持不变",
        synced.changed === true
        && synced.steps[1].params.scope === "all"
        && synced.steps[3].params.scope === "picked_with_highlights"
        && synced.revertedModules.join(",") === "clip.compact",
        synced);
    }

    // U4: 删除 clip.review 后所有 picked / picked_with_highlights 全部回退默认
    {
      const synced = captureLogic.syncPickedScopes(
        [
          { module: "clip.analyze", params: {} },
          { module: "clip.compact", params: { scope: "picked" } },
          { module: "clip.export", params: { scope: "picked_with_highlights" } },
        ],
        sampleModules,
      );
      check("U", "syncPickedScopes 移除 clip.review 后将所有 picked/picked_with_highlights 回退默认",
        synced.changed === true
        && synced.steps[1].params.scope === "all"
        && synced.steps[2].params.scope === "all"
        && synced.revertedModules.join(",") === "clip.compact,clip.export",
        synced);
    }

    // U5: resolveParamOptions 按 afterReview 显示/置顶或隐藏 picked 选项
    {
      const exportScopeSpec = sampleModules[3].params.scope;
      const beforeOpts = captureLogic.resolveParamOptions("clip.export", "scope", exportScopeSpec, [], undefined, { afterReview: false });
      const defaultOpts = captureLogic.resolveParamOptions("clip.export", "scope", exportScopeSpec, []);
      const afterOpts = captureLogic.resolveParamOptions("clip.export", "scope", exportScopeSpec, [], undefined, { afterReview: true });
      check("U", "resolveParamOptions 未在 clip.review 后时隐藏 picked/picked_with_highlights",
        beforeOpts.every((o) => o.value !== "picked" && o.value !== "picked_with_highlights")
        && defaultOpts.every((o) => o.value !== "picked" && o.value !== "picked_with_highlights"),
        { beforeOpts, defaultOpts });
      check("U", "resolveParamOptions 在 clip.review 后时将 picked 与 picked_with_highlights 置顶",
        afterOpts[0]?.value === "picked"
        && afterOpts[1]?.value === "picked_with_highlights"
        && afterOpts.length === 4,
        afterOpts);
    }

    // U6: evaluateReviewStepPreview 预计跳过纯函数校验
    {
      const sampleReview = {
        remaining_steps: ["clip.compact", "clip.copy", "clip.export"],
        remaining_labels: ["章节自动去水", "生成文案", "导出成片"],
        remaining_step_details: [
          { module: "clip.compact", label: "章节自动去水", scope: "picked", eligible_kinds: ["segment"] },
          { module: "clip.copy", label: "生成文案", scope: "picked", eligible_kinds: ["segment", "highlight"] },
          { module: "clip.export", label: "导出成片", scope: "picked_with_highlights", eligible_kinds: ["segment", "highlight"] },
        ],
      };
      const hlOnly = reviewBanner.evaluateReviewStepPreview(sampleReview, { segmentCount: 0, highlightCount: 1 });
      check("U", "仅勾高光时 clip.compact 标预计跳过，clip.copy/clip.export 保持执行",
        hlOnly.skippedSteps.length === 1
        && hlOnly.skippedSteps[0].module === "clip.compact"
        && hlOnly.activeSteps.map((s) => s.module).join(",") === "clip.copy,clip.export",
        hlOnly);

      const hasSeg = reviewBanner.evaluateReviewStepPreview(sampleReview, { segmentCount: 1, highlightCount: 0 });
      check("U", "勾选至少 1 个章节时无步骤跳过",
        hasSeg.skippedSteps.length === 0 && hasSeg.activeSteps.length === 3,
        hasSeg);

      const allScopeReview = {
        remaining_steps: ["clip.compact"],
        remaining_labels: ["章节自动去水"],
        remaining_step_details: [
          { module: "clip.compact", label: "章节自动去水", scope: "all", eligible_kinds: ["segment"] },
        ],
      };
      const allScopeRes = reviewBanner.evaluateReviewStepPreview(allScopeReview, { segmentCount: 0, highlightCount: 2 });
      check("U", "scope=all 的步骤不受 0 章节影响，不标跳过",
        allScopeRes.skippedSteps.length === 0 && allScopeRes.activeSteps.length === 1,
        allScopeRes);

      const legacyReview = {
        remaining_steps: ["clip.export"],
        remaining_labels: ["导出成片"],
      };
      const legacyRes = reviewBanner.evaluateReviewStepPreview(legacyReview, { segmentCount: 0, highlightCount: 1 });
      check("U", "无 remaining_step_details 时安全回落 remaining_labels",
        legacyRes.skippedSteps.length === 0 && legacyRes.activeSteps[0]?.label === "导出成片",
        legacyRes);
    }

    // U7: 静态接线检查
    const shellSrc = read("src/workspace/WorkbenchShell.tsx");
    const bannerSrc = read("src/pages/clip/PendingReviewBanner.tsx");
    const clipPageSrc = read("src/pages/ClipPage.tsx");
    const modeDialogSrc = read("src/pages/capture/ModeConfigDialog.tsx");
    const inspectorSrc = read("src/pages/capture/StepInspector.tsx");
    check("U", "WorkbenchShell 接入顶栏待挑片角标与事件订阅",
      shellSrc.includes('data-testid="topbar-clip-review-badge"')
      && shellSrc.includes("task_mode.pending_reviews")
      && shellSrc.includes("task_mode.waiting_review"));
    check("U", "PendingReviewBanner 暴露 breakdown / skip-preview / only-checked 控件",
      bannerSrc.includes('data-testid="clip-review-breakdown"')
      && bannerSrc.includes('data-testid="clip-review-skip-preview"')
      && bannerSrc.includes('data-testid="clip-review-only-checked"'));
    check("U", "ClipPage 接入多集下一条引导条与跳转按钮",
      clipPageSrc.includes('data-testid="clip-review-next-bar"')
      && clipPageSrc.includes('data-testid="clip-review-next-btn"'));
    check("U", "ModeConfigDialog 与 StepInspector 接入 syncPickedScopes 与下游跟随链",
      modeDialogSrc.includes("syncPickedScopes")
      && modeDialogSrc.includes("wb-capture-mode-step__scope-tag")
      && inspectorSrc.includes('data-testid="capture-inspector-review"')
      && inspectorSrc.includes('data-testid="capture-review-following-list"'));

    // U8: Batch 2 新增双语词条齐全且非空
    const batch2Keys = [
      "topbar.clipReview.badgeHint",
      "capture.mode.scopeLinked",
      "capture.mode.scopeReverted",
      "capture.modeDialog.scopePickedTag",
      "capture.modeDialog.scopePickedWithHighlightsTag",
      "capture.inspector.review.summary",
      "capture.inspector.review.followingTitle",
      "capture.inspector.review.followingEmpty",
      "capture.inspector.review.independentTitle",
      "capture.inspector.review.scopePicked",
      "capture.inspector.review.scopePickedWithHighlights",
      "clip.review.queueCount",
      "clip.review.switchNext",
      "clip.review.breakdownEmpty",
      "clip.review.breakdownSegments",
      "clip.review.breakdownHighlights",
      "clip.review.breakdownBoth",
      "clip.review.skipExpected",
      "clip.review.onlyChecked",
      "clip.review.nextPendingTitle",
      "clip.review.nextPendingAction",
      "clip.review.nextPendingDismiss",
    ];
    check("U", "Batch 2 新增双语词条在 zh-CN 与 en-US 中齐全且非空",
      batch2Keys.every((key) => String(zh[key] ?? "").trim() && String(en[key] ?? "").trim()),
      batch2Keys.filter((key) => !String(zh[key] ?? "").trim() || !String(en[key] ?? "").trim()));
  }

  // ---------------------------------------------------------------- V Batch 1 (#1 + #3 + #4)
  {
    const controlsCss = read("src/styles/controls.css");
    const businessCss = read("src/styles/business-pages.css");
    const workspaceCss = read("src/styles/workspace.css");
    const paramFieldSrc = read("src/pages/capture/param-field.tsx");
    const selectSrc = read("src/components/ui/Select.tsx");
    check("V", "#1 Select 用 wb-select__value 显式包裹真实文案 span 且 CSS 命中子 span",
      selectSrc.includes('<span className="wb-select__value">') &&
      selectSrc.includes("<SelectPrimitive.Value placeholder={placeholder} />") &&
      controlsCss.includes(".wb-select__value > span"), selectSrc.slice(0, 0));
    const valueBlock = (controlsCss.match(/\.wb-select__value\s*\{[^}]*\}/) || [""])[0];
    check("V", "#1 .wb-select__value 单行左对齐省略号且可收缩",
      valueBlock.includes("white-space: nowrap") &&
      valueBlock.includes("overflow: hidden") &&
      valueBlock.includes("text-overflow: ellipsis") &&
      valueBlock.includes("text-align: left") &&
      valueBlock.includes("min-width: 0"), valueBlock);
    const inspectorSelectBlock = (businessCss.match(/\.wb-capture-inspector__row-control \.wb-select__trigger\s*\{[^}]*\}/) || [""])[0];
    check("V", "#1 检查器下拉宽度放宽至 208px",
      inspectorSelectBlock.includes("width: 208px") && inspectorSelectBlock.includes("min-width: 208px"), inspectorSelectBlock);
    check("V", "#1 param-field 向 Select 传入当前选中项 title",
      paramFieldSrc.includes("title={currentLabel}") && paramFieldSrc.includes("optionLabel(option)"));

    const rr = await load("/src/system/review-reminder.ts");
    const rawItems = { items: [
      { review_id: "r1", pipeline_id: "p1", project_id: "proj-a", project_title: "视频 A", candidate_count: 5 },
      { review_id: "r1b", pipeline_id: "p1", project_id: "proj-a", project_title: "视频 A", candidate_count: 2 },
      { review_id: "r2", pipeline_id: "p2", project_id: "proj-b", project_title: "视频 B", candidate_count: 0 },
    ] };
    let srcs = rr.reviewItemsFromPayload(rawItems);
    check("V", "#3 reviewItemsFromPayload 解析待挑片列表", srcs.length === 3 && srcs[0].projectTitle === "视频 A");
    let visible = rr.buildVisibleReviewCards(srcs, new Set(), "capture", "");
    check("V", "#3 同项目多张待挑片合并去重为一张卡片", visible.length === 2 && visible[0].candidateCount === 7, visible);
    const inClipVisible = rr.buildVisibleReviewCards(srcs, new Set(), "clip", "proj-a");
    check("V", "#3 进入该项目切片台时对应卡片消退", inClipVisible.length === 1 && inClipVisible[0].projectId === "proj-b");
    const sigA = visible[0].signature;
    check("V", "#3 手动关闭 dismiss 后卡片不再出现",
      rr.buildVisibleReviewCards(srcs, new Set([sigA]), "capture", "").length === 1);

    srcs = rr.reduceReviewEvent(srcs, "job.updated", { id: "p1", result: { waiting_review: false, pending_reviews: [] } });
    check("V", "#3 离开 waiting_review 后该流水线卡片清理", srcs.every((row) => row.pipelineId !== "p1") && srcs.length === 1);
    srcs = rr.reduceReviewEvent(srcs, "job.finished", { id: "p2", status: "canceled" });
    check("V", "#3 job.finished 后对应流水线卡片清理", srcs.length === 0);

    const soundMod = await load("/src/system/sound.ts");
    const profiles = soundMod.SOUND_STYLE_PROFILES;
    const actionOk = ["chime", "marimba", "tap"].every((style) => {
      const p = profiles[style];
      if (!p || !p.action || !Array.isArray(p.action.notes) || !p.action.notes.length) return false;
      return p.action.notes.join(",") !== p.success.notes.join(",") &&
        p.action.notes.join(",") !== p.error.notes.join(",");
    });
    check("V", "#3 三套音色均含区别于 success/error 的 action 音型", actionOk);
    const settingsSrc = read("src/pages/settings/SettingsPage.tsx");
    check("V", "#3 设置页通知分区提供 action 试听按钮", settingsSrc.includes('data-testid="settings-sound-preview-action"'));
    check("V", "常驻卡片避让右侧轨道与底栏且使用 --shadow-pop",
      workspaceCss.includes("box-shadow: var(--shadow-pop)") && workspaceCss.includes(':root[data-route="workbench"] .wb-review-reminders'));
    const reviewCardSrc = read("src/components/WaitingReviewCards.tsx");
    check("V", "紧凑 3 行卡片移除稍后按钮且保留 dismissLabel",
      !reviewCardSrc.includes("waiting-review-later") &&
      !Object.prototype.hasOwnProperty.call(zh, "reviewReminder.later") &&
      reviewCardSrc.includes("reviewReminder.dismissLabel") &&
      reviewCardSrc.includes("wb-review-reminder__footer") &&
      workspaceCss.includes(".wb-review-reminder__footer"));

    const visionKeys = [
      "err.VISION_DEFAULT_MODEL_NOT_MULTIMODAL",
      "err.VISION_TASK_MODEL_NOT_MULTIMODAL",
      "err.VISION_DEFAULT_MODEL_NOT_CONFIGURED",
      "err.VISION_TASK_MODEL_NOT_CONFIGURED",
      "capture.module.clip.refine.desc",
      "reviewReminder.hintGeneric",
      "reviewReminder.dismissLabel",
      "settings.sound.previewAction",
    ];
    check("V", "#4/#3 新增词条中英双语齐全且键集一致",
      visionKeys.every((k) => String(zh[k] ?? "").trim() && String(en[k] ?? "").trim()) &&
      Object.keys(zh).length === Object.keys(en).length &&
      Object.keys(zh).every((k) => Object.prototype.hasOwnProperty.call(en, k)));
  }

  // ---------------------------------------------------------------- B2 Batch 2（#7 + #5 B 站账号登录）
  {
    const cardSrc = read("src/components/BiliAccountCard.tsx");
    const settingsSrc = read("src/pages/settings/SettingsPage.tsx");
    const onboardSrc = read("src/pages/OnboardPage.tsx");
    const contractSrc2 = read("shared/ipc-contract.ts");
    check("B2", "Settings 下载与网络分区顶部挂载 BiliAccountCard 且保留 YouTube cookies.txt 选择器",
      settingsSrc.includes('import { BiliAccountCard } from "../../components/BiliAccountCard"') &&
      settingsSrc.indexOf('<BiliAccountCard mode="settings" />') < settingsSrc.indexOf('data-testid="settings-download-cookies-pick"') &&
      settingsSrc.includes('data-testid="settings-download-cookies-pick"') && settingsSrc.includes("youtube_cookies_file"));
    check("B2", "OnboardPage 在 llm 与 done 之间挂载扁平化 bili 步骤且无双跳过按钮",
      onboardSrc.includes('{ key: "bili", titleKey: "onboard.step.bili", stepId: "bili" }') &&
      onboardSrc.includes('<BiliAccountCard mode="onboard"') &&
      !onboardSrc.includes('data-testid="onboard-bili-skip"') &&
      onboardSrc.indexOf('key: "llm"') < onboardSrc.indexOf('key: "bili"') &&
      onboardSrc.indexOf('key: "bili"') < onboardSrc.indexOf('key: "done"'));
    const testIds = [
      "bili-auth-status", "bili-auth-uname", "bili-auth-logout",
      "bili-qr-image", "bili-cookie-toggle", "bili-cookie-submit",
      "bili-qr-generate", "bili-auth-refresh",
    ];
    check("B2", "BiliAccountCard 关键 data-testid 齐全",
      testIds.every((id) => cardSrc.includes('data-testid="' + id + '"')), testIds);
    check("B2", "扫码定时器按 2 秒轮询并在卸载/停轮询时 clearInterval 清理",
      cardSrc.includes("POLL_INTERVAL_MS = 2000") && cardSrc.includes("window.clearInterval(timer)") &&
      cardSrc.includes("mounted.current = false"));
    check("B2", "Bili 卡片单主按钮约束：二维码按钮恒为 secondary 且已展示时切刷新文案",
      cardSrc.includes('className="wb-button wb-button--secondary"') &&
      !cardSrc.includes("wb-button--primary") &&
      cardSrc.includes('qr ? t("bili.auth.refreshQr") : t("bili.auth.getQr")'));
    check("B2", "向导导语为五步、LLM 跳过只进下一步、bili 未登录显示中性可选",
      zh["onboard.wizard.hint"].includes("五步") && en["onboard.wizard.hint"].includes("Five steps") &&
      onboardSrc.includes("Math.min(STEPS.length - 1, llmPos + 1)") &&
      onboardSrc.includes('step.key === "bili" && rawStatus === "missing" ? "optional"') &&
      onboardSrc.includes('optional: "muted"'));
    check("B2", "SESSDATA 与 bili_jct 输入框均为 password 类型且后端 QR 走本地 data URL",
      cardSrc.includes('type="password"') && cardSrc.includes('src={qr.qrDataUrl}') &&
      cardSrc.includes("width={144}") && cardSrc.includes("height={144}"));
    const biliKeys = [
      "settings.bili.title", "settings.bili.subtitle",
      "bili.auth.loggedIn", "bili.auth.notLoggedIn", "bili.auth.uid",
      "bili.auth.refreshStatus", "bili.auth.logout",
      "bili.auth.getQr", "bili.auth.refreshQr", "bili.auth.qrAlt",
      "bili.auth.qr.waiting", "bili.auth.qr.scanned", "bili.auth.qr.expired",
      "bili.auth.cookie.toggle", "bili.auth.cookie.hint", "bili.auth.cookie.submit", "bili.auth.cookie.dedeuserid",
      "onboard.bili.hint", "onboard.step.bili", "onboard.status.optional",
    ];
    check("B2", "Batch 2 全部新词条中英双语齐备且键集完全相等",
      biliKeys.every((k) => String(zh[k] ?? "").trim() && String(en[k] ?? "").trim()) &&
      Object.keys(zh).length === Object.keys(en).length &&
      Object.keys(zh).every((k) => Object.prototype.hasOwnProperty.call(en, k)));
    check("B2", "A 轮精修：扁平内嵌态、禁用空表单、幽灵退出/刷新分层、退役键彻底移除",
      cardSrc.includes("wb-bili-card--inline") && cardSrc.includes('mode !== "onboard" && !status.logged_in') &&
      cardSrc.includes('disabled={busy !== "" || !sessdata.trim() || !biliJct.trim()}') &&
      cardSrc.includes('className="wb-button wb-button--ghost"') &&
      cardSrc.includes('<StatusPill tone="muted">{status.vip_label}</StatusPill>') &&
      cardSrc.includes("icon={qr ? RefreshCw : QrCode}") && cardSrc.includes("spin={Boolean(qr)}") &&
      !("bili.auth.qr.idle" in zh) && !("onboard.bili.skipStep" in zh) &&
      zh["bili.auth.cookie.toggle"] === "手动填写 Cookie" && en["bili.auth.cookie.toggle"] === "Sign in with cookies");
    check("B2", "ipc-contract 收录 5 条 bili.auth.* 方法类型",
      ["bili.auth.status", "bili.auth.qr.generate", "bili.auth.qr.poll", "bili.auth.cookies", "bili.auth.logout"]
        .every((m) => contractSrc2.includes('"' + m + '"')));
  }
  // ---------------------------------------------------------------- B3 Batch 3（画质防线 + B 站字幕复用开关）
  {
    const settingsSrc3 = read("src/pages/settings/SettingsPage.tsx");
    const b3Keys = [
      "settings.download.qualityPolicy", "settings.download.qualityPolicy.hint",
      "settings.download.qualityPolicy.block", "settings.download.qualityPolicy.warn",
      "settings.download.biliSubs", "settings.download.biliSubs.hint",
      "settings.download.biliSubs.humanThenAi", "settings.download.biliSubs.humanOnly",
      "settings.download.biliSubs.off",
    ];
    check("B3", "设置页下载分区挂载画质策略与 B 站字幕复用两个下拉并接 app.settings.put",
      settingsSrc3.includes('triggerTestId="settings-download-quality-policy"') &&
      settingsSrc3.includes('triggerTestId="settings-download-bili-subs"') &&
      settingsSrc3.includes("saveDownload({ quality_downgrade_policy: value })") &&
      settingsSrc3.includes("saveDownload({ bili_subtitle_mode: value })"));
    check("B3", "Batch 3 新词条中英齐备、键集相等",
      b3Keys.every((k) => String(zh[k] ?? "").trim() && String(en[k] ?? "").trim()) &&
      Object.keys(zh).length === Object.keys(en).length);
  }
  // ---------------------------------------------------------------- B4 Batch 4（BBDown 一键下载安装 + 盲审视觉返修）
  {
    const dlAdvSrc = read("src/pages/settings/DownloadAdvancedSection.tsx");
    const bizCssB4 = read("src/styles/business-pages.css");
    const contractB4 = read("shared/ipc-contract.ts");
    const b4Keys = [
      "settings.download.bbdown.install", "settings.download.bbdown.update",
      "settings.download.bbdown.installing", "settings.download.bbdown.managedHint",
      "settings.download.bbdown.versionLine", "settings.download.bbdown.progress",
      "settings.download.bbdown.success", "settings.download.bbdown.successFallback",
      "settings.download.bbdown.latestVersion", "settings.download.bbdown.failed",
      "settings.download.bbdown.canceled", "settings.download.backends.notInstalled",
      "settings.download.backends.manualPathHint", "jobs.kind.bbdown.install",
      "settings.download.backends.installing", "settings.download.bbdown.retry",
    ];
    const cardIdxStart = dlAdvSrc.indexOf('data-testid="settings-download-backends"');
    const cardIdxEnd = dlAdvSrc.indexOf('triggerTestId="settings-download-backend"');
    const backendCardSlice = cardIdxStart >= 0 && cardIdxEnd > cardIdxStart
      ? dlAdvSrc.slice(cardIdxStart, cardIdxEnd) : "";
    check("B4", "标题栏 + 两条结构化后端行，默认后端显示可读名而非 ytdlp 裸枚举",
      dlAdvSrc.includes("dl-backends__head") && dlAdvSrc.includes("dl-backends__rows") &&
      dlAdvSrc.includes("dl-backends__row") && dlAdvSrc.includes('<strong className="dl-backends__name">yt-dlp</strong>') &&
      dlAdvSrc.includes('<strong className="dl-backends__name">BBDown</strong>') &&
      dlAdvSrc.includes("backend: defaultBackendLabel") &&
      backendCardSlice.length > 0 && !backendCardSlice.includes("settings-actions"));
    check("B4", "BBDown 未装用中性 muted 徽标与 notInstalled，按钮 secondary 且无无主红框混排栏",
      dlAdvSrc.includes('data-tone={installing ? "warn" : bbdownFound ? "ok" : "muted"}') &&
      dlAdvSrc.includes("settings.download.backends.installing") &&
      dlAdvSrc.includes('data-tone={ytdlpFound ? "ok" : "danger"}') &&
      dlAdvSrc.includes("settings.download.backends.notInstalled") &&
      dlAdvSrc.includes('data-testid="settings-download-bbdown-install"') &&
      dlAdvSrc.includes('data-testid="settings-download-backends-refresh"') &&
      dlAdvSrc.includes("wb-button--secondary") && !dlAdvSrc.includes("wb-button--primary"));
    check("B4", "后端行分隔线与名称字号/字重纯 token 样式落盘",
      bizCssB4.includes(".dl-backends__row + .dl-backends__row") &&
      bizCssB4.includes("border-top: 1px solid var(--line)") &&
      bizCssB4.includes(".dl-backends__name { font-size: 13px; font-weight: 600; color: var(--text); }") &&
      bizCssB4.includes(".dl-backends__bar") && bizCssB4.includes(".dl-backends__bar-fill") &&
      bizCssB4.includes("height: 3px") && bizCssB4.includes("background-color: var(--accent)") &&
      bizCssB4.includes("background-color: var(--line)") &&
      bizCssB4.includes("font-variant-numeric: tabular-nums") && bizCssB4.includes(".wb-spin"));
    check("B4", "安装反馈收进卡片内独立提示条并与 settings.saved 槽位分离",
      dlAdvSrc.includes('className="dl-backends__feedback"') &&
      dlAdvSrc.includes("installFeedback.tone") &&
      dlAdvSrc.includes("setInstallFeedback") && !dlAdvSrc.includes("setInstallProgress(1)") &&
      dlAdvSrc.includes("settings-download-bbdown-error") &&
      dlAdvSrc.includes("settings-download-advanced-message") &&
      dlAdvSrc.includes("settings-download-save-message") &&
      bizCssB4.includes(".dl-backends__feedback") &&
      bizCssB4.includes("border-left: 3px solid var(--ok)") &&
      bizCssB4.includes('border-left-color: var(--danger)') &&
      bizCssB4.includes("color: var(--text)") && bizCssB4.includes("background-color: var(--panel)"));
    check("B4", "前端接入 download.bbdown.install、三态文案与受控进度/150ms 兜底",
      dlAdvSrc.includes("download.bbdown.install") &&
      dlAdvSrc.includes("settings.download.bbdown.update") &&
      dlAdvSrc.includes("settings.download.bbdown.installing") &&
      dlAdvSrc.includes('className="wb-spin"') &&
      dlAdvSrc.includes("settings.download.bbdown.retry") &&
      dlAdvSrc.includes("dl-backends__bar-fill") &&
      dlAdvSrc.includes("{installing ? (") && !dlAdvSrc.includes("installing || installProgress > 0") &&
      dlAdvSrc.includes("window.setTimeout(tick, 150)") && dlAdvSrc.includes("setInstallProgress(0)") &&
      contractB4.includes('"download.bbdown.install"'));
    check("B4", "BBDown 行下排不再回显自指文案，capture.recent.noBbdown 中英不含 tools/",
      !dlAdvSrc.includes("bbdownHint") &&
      !String(zh["settings.download.bbdown.managedHint"]).includes("设置 →") &&
      String(zh["capture.recent.noBbdown"] ?? "").length > 0 &&
      !String(zh["capture.recent.noBbdown"]).includes("tools/") &&
      !String(en["capture.recent.noBbdown"] ?? "").includes("tools/"));
    check("B4", "Batch 4 新词条中英全非空、成功/未安装/托管提示口径精确且 zh/en 键集严格相等",
      b4Keys.every((k) => String(zh[k] ?? "").trim() && String(en[k] ?? "").trim()) &&
      zh["settings.download.backends.notInstalled"] === "未安装" && en["settings.download.backends.notInstalled"] === "Not installed" &&
      zh["settings.download.bbdown.success"] === "BBDown v{version} 已安装，无需重启即可使用。" && en["settings.download.bbdown.success"] === "BBDown v{version} installed and ready to use without restarting." &&
      zh["settings.download.bbdown.install"] === "一键安装 BBDown" && en["settings.download.bbdown.install"] === "Install BBDown" &&
      zh["settings.download.bbdown.update"] === "更新 BBDown" && en["settings.download.bbdown.update"] === "Update BBDown" &&
      zh["settings.download.bbdown.installing"] === "正在安装…" && en["settings.download.bbdown.installing"] === "Installing…" &&
      zh["settings.download.backends.installing"] === "安装中" && en["settings.download.backends.installing"] === "Installing" &&
      zh["settings.download.bbdown.retry"] === "重试安装" && en["settings.download.bbdown.retry"] === "Retry install" &&
      zh["settings.download.bbdown.progress"] === "下载安装中 {percent}% · 可在任务中心取消" && en["settings.download.bbdown.progress"] === "Installing {percent}% · Cancel in Jobs" &&
      !String(zh["settings.download.bbdown.failed"]).includes("选择本地 BBDown 可执行文件") &&
      Object.keys(zh).length === Object.keys(en).length &&
      Object.keys(zh).every((k) => Object.prototype.hasOwnProperty.call(en, k)));
  }
  // ---------------------------------------------------------------- R1 Batch 1 防复发守卫
  {
    const uiIndex = read("src/components/ui/index.ts");
    const refreshBtnSrc = read("src/components/ui/RefreshButton.tsx");
    check("R1", "RefreshButton 已导出且内置 useRefreshSpin + trigger + Icon",
      uiIndex.includes("RefreshButton") && refreshBtnSrc.includes("useRefreshSpin(minMs)") && refreshBtnSrc.includes("<Icon icon={icon} size={iconSize} className={iconSpinClass} />"));
    check("R1", "RefreshButton 在 spin=false 时不启动 spinner 且暴露 data-spinning",
      refreshBtnSrc.includes("if (spin) {") && refreshBtnSrc.includes("void onRefresh?.();") && refreshBtnSrc.includes('data-spinning={iconSpinClass ? "true" : undefined}'));
    const bsSrc = read("src/pages/business-shared.tsx");
    check("R1", "useAsyncData reload 类型为 Promise<void> 且 settle/取消安全 resolve",
      bsSrc.includes("reload: () => Promise<void>;") && bsSrc.includes("const reload = useCallback((): Promise<void>") && bsSrc.includes("resolveVersionWaiters"));

    const REFRESH_ICON_WHITELIST = new Set([
      // 非按钮只读状态图标 / 安装态常驻 spinner（本文件内其余刷新按钮仍必须接 hook 或 RefreshButton）
      "src/panels/JobsPanel.tsx",
      "src/pages/settings/DownloadAdvancedSection.tsx",
    ]);
    function auditRefreshSource(rel, src) {
      const problems = [];
      const usesHook = /\buseRefreshSpin\s*\(/.test(src);
      const hasTrigger = /\.trigger\s*\(/.test(src);
      const usesRefreshButton = /<RefreshButton\b/.test(src);
      if (usesHook && !hasTrigger) problems.push(rel + ": 调用了 useRefreshSpin 但缺少 .trigger(");
      if (/(^|[^A-Za-z0-9_])RefreshCw([^A-Za-z0-9_]|$)/m.test(src) || /\bRefreshCw\b/.test(src)) {
        if (!usesRefreshButton && !(usesHook && hasTrigger) && !REFRESH_ICON_WHITELIST.has(rel)) {
          problems.push(rel + ": 使用 RefreshCw 但未通过 <RefreshButton> 或 useRefreshSpin + trigger 接入");
        }
      }
      return problems;
    }
    // 负向自检：空壳 hook 与裸 RefreshCw 必须被拦截
    check("R1", "静态守卫负向自检能拦截空壳 hook 与漏接 RefreshCw",
      auditRefreshSource("src/__bad1.tsx", "const r = useRefreshSpin();").length === 1 &&
      auditRefreshSource("src/__bad2.tsx", "<button><Icon icon={RefreshCw} /></button>").length === 1);
    const allTsx = walk(path.join(CWD, "src"), []).filter((f) => f.endsWith(".tsx"));
    const guardProblems = [];
    for (const abs of allTsx) {
      const rel = path.relative(CWD, abs).replace(/\\/g, "/");
      guardProblems.push(...auditRefreshSource(rel, fs.readFileSync(abs, "utf8")));
    }
    check("R1", "desktop/src 全部 .tsx 通过刷新动画防复发守卫", guardProblems.length === 0, guardProblems);
    for (const rel of ["src/components/BiliAccountCard.tsx", "src/pages/SubtitlePage.tsx", "src/pages/OnboardPage.tsx"]) {
      const txt = read(rel);
      check("R1", rel + " 单独通过刷新守卫", auditRefreshSource(rel, txt).length === 0);
    }
    const subtitleTxt = read("src/pages/SubtitlePage.tsx");
    check("R1", "SubtitlePage 两处 subtitle-refresh 都走 refreshSpin.trigger(state.reload)",
      (subtitleTxt.match(/onClick=\{\(\) => refreshSpin\.trigger\(state\.reload\)\}/g) || []).length === 2);
    const onboardTxt = read("src/pages/OnboardPage.tsx");
    check("R1", "OnboardPage onboard-retry 走 refreshSpin.trigger(load)", onboardTxt.includes("onClick={() => refreshSpin.trigger(load)}"));

    const srcAllFiles = walk(path.join(CWD, "src"), []);
    const legacyMotionHits = srcAllFiles.filter((f) => /data-reduce-motion|reduceMotion/.test(fs.readFileSync(f, "utf8")));
    check("R1", "desktop/src 不再残留 data-reduce-motion / reduceMotion", legacyMotionHits.length === 0, legacyMotionHits);
  }
  // ------------------------------------------------------------- UI2 (Route B Batch 2)
  {
    const jl = await load("/src/panels/jobs-logic.ts");
    const cl = await load("/src/pages/clip/clip-logic.ts");
    const capLogic = await load("/src/pages/capture-logic.ts");
    const bsMod = await load("/src/pages/business-shared.tsx");

    const primary = Array.from(jl.JOB_PRIMARY_TAB_IDS);
    const more = Array.from(jl.JOB_MORE_TAB_IDS);
    const union = Array.from(new Set([...primary, ...more])).sort();
    check("UI2", "D3 高频 4 Tab + 更多 5 Tab（transcribe 入 More）无交集且并集为全部 9 个分类",
      JSON.stringify(primary) === JSON.stringify(["all", "download", "clip", "export"]) &&
      JSON.stringify(more) === JSON.stringify(["transcribe", "subtitle", "summary", "merge", "system"]) &&
      primary.length + more.length === 9 &&
      JSON.stringify(union) === JSON.stringify(["all", "clip", "download", "export", "merge", "subtitle", "summary", "system", "transcribe"]));
    check("UI2", "isJobMoreTab 覆盖全部低频 Tab 且排除高频 Tab",
      more.every((id) => jl.isJobMoreTab(id) === true) && primary.every((id) => jl.isJobMoreTab(id) === false));

    const jpSrc = read("src/panels/JobsPanel.tsx");
    check("UI2", "JobsPanel More 触发器回显低频选中分类与计数并保留 data-tab/jobs-count 契约",
      jpSrc.includes("moreTabActive") && jpSrc.includes("activeMoreItem") &&
      jpSrc.includes("data-more-active") && jpSrc.includes('data-testid="jobs-more"') &&
      jpSrc.includes("data-tab={item.id}") && jpSrc.includes("jobs-count-") &&
      jpSrc.includes("<RefreshButton") && !jpSrc.includes("useRefreshSpin"));

    const multiJob = {
      id: "job_multi",
      type: "pipeline",
      target_title: "长录播分章进剪映 · 第01期 完整项目名",
      payload: { mode_name: "长录播分章进剪映", project_ids: ["p1", "p2"] },
      result: { groups: [
        { group_key: "pj_1", title: "第01期", project_id: "p1", steps: [] },
        { group_key: "pj_2", title: "第02期", project_id: "p2", steps: [] },
      ] },
    };
    const singleJob = {
      id: "job_single",
      type: "pipeline",
      target_title: "单期标题 · 完整保留",
      payload: { mode_name: "单期标题", project_ids: ["p1"] },
      result: { groups: [{ group_key: "pj_1", title: "第01期", project_id: "p1", steps: [] }] },
    };
    check("UI2", "多项目流水线父卡标题只回模式名且项目数正确",
      jl.isMultiProjectPipeline(multiJob) === true &&
      jl.pipelineProjectCount(multiJob) === 2 &&
      jl.pipelineParentTitle(multiJob) === "长录播分章进剪映");
    check("UI2", "无 mode_name 多项目回退到分隔符前段且不包含项目名",
      jl.pipelineParentTitle({ ...multiJob, payload: { project_ids: ["p1", "p2"] } }) === "长录播分章进剪映");
    check("UI2", "单项目流水线父卡标题保留完整 target_title",
      jl.isMultiProjectPipeline(singleJob) === false &&
      jl.pipelineParentTitle(singleJob) === "单期标题 · 完整保留");

    const pcSrc = read("src/panels/jobs/PipelineCard.tsx");
    const reviewIdx = pcSrc.indexOf("wb-jobs-pipe__review-btn");
    const reviewBlock = reviewIdx >= 0 ? pcSrc.slice(Math.max(0, reviewIdx - 140), reviewIdx + 60) : "";
    const bcss = read("src/styles/business-pages.css");
    check("UI2", "复核按钮降为次级样式且流水线区不换行样式落盘",
      reviewBlock.includes("wb-button--secondary") && !reviewBlock.includes("wb-button--primary") &&
      bcss.includes(".wb-jobs-pipe__review-btn") &&
      bcss.includes('.wb-panel[data-panel="jobs"] .wb-tabs') && bcss.includes("flex-wrap: nowrap"));

    check("UI2", "B 站 16 字上限只作用于 segment 不作用于 highlight",
      cl.shouldEnforceBiliChapterTitleLimit({ kind: "segment" }) === true &&
      cl.shouldEnforceBiliChapterTitleLimit({ kind: "highlight" }) === false &&
      cl.shouldEnforceBiliChapterTitleLimit(null) === false &&
      cl.shouldEnforceBiliChapterTitleLimit(undefined) === false);
    const clipSrc = read("src/pages/ClipPage.tsx");
    const multiCountIdx = clipSrc.indexOf('data-testid="clip-multi-select-count"');
    check("UI2", "ClipPage 计数器按类型门控且挑片工作条激活时不重复显示多选计数",
      clipSrc.includes("shouldEnforceBiliChapterTitleLimit(selected)") &&
      multiCountIdx > 0 && clipSrc.slice(Math.max(0, multiCountIdx - 120), multiCountIdx).includes("!activeReview"));

    check("UI2", "shouldConfirmModeClose 编辑态看 dirty、新建态看草稿非空",
      capLogic.shouldConfirmModeClose(false, true, 0) === true &&
      capLogic.shouldConfirmModeClose(false, false, 5) === false &&
      capLogic.shouldConfirmModeClose(true, false, 2) === true &&
      capLogic.shouldConfirmModeClose(true, false, 0) === false);
    const mcdSrc = read("src/pages/capture/ModeConfigDialog.tsx");
    const capSrc = read("src/pages/CapturePage.tsx");
    const saveIdx = capSrc.indexOf("const saveMode");
    const saveBlock = saveIdx >= 0 ? capSrc.slice(saveIdx, capSrc.indexOf("const createMode", saveIdx)) : "";
    check("UI2", "ModeConfigDialog 统一 requestClose 拦截并提供确认/回源/保留/取消四分支",
      mcdSrc.includes('data-testid="capture-mode-close-confirm"') &&
      mcdSrc.includes('data-testid="capture-mode-close-discard"') &&
      mcdSrc.includes('data-testid="capture-mode-close-keep"') &&
      mcdSrc.includes('data-testid="capture-mode-close-cancel"') &&
      mcdSrc.includes("onClick={requestClose}") && mcdSrc.includes("onEscapeKeyDown") &&
      mcdSrc.includes("onReset()") && mcdSrc.includes("shouldConfirmModeClose(isCreate, dirty, draftSteps.length, nameDirty)"));
    const keepBtnIdx = mcdSrc.indexOf('data-testid="capture-mode-close-keep"');
    const keepGuardBefore = keepBtnIdx >= 0 ? mcdSrc.slice(Math.max(0, keepBtnIdx - 200), keepBtnIdx) : "";
    check("UI2", "保留临时流程按钮仅编辑态渲染且新建态副说明独立",
      keepBtnIdx > 0 && keepGuardBefore.includes("{!isCreate ? (") &&
      mcdSrc.includes('data-testid="capture-mode-close-confirm-desc"') &&
      mcdSrc.includes("capture.mode.closeConfirmDescCreate"));
    check("UI2", "More 标签省略号与刷新按钮防挤出 CSS 落盘",
      bcss.includes(".wb-jobs-more__label") && bcss.includes("text-overflow: ellipsis") &&
      bcss.includes("flex: 0 1 auto") && bcss.includes("flex: 0 0 auto; margin-left: auto") &&
      bcss.includes("width: min(480px, calc(100% - 32px))") && bcss.includes("flex-wrap: nowrap"));
    check("UI2", "saveMode 与另存为成功后自动关闭弹窗且接线 resetMode",
      saveBlock.includes("applyModePayload(payload, payload.mode?.id || id);") &&
      saveBlock.includes("setEditorOpen(false);") && capSrc.includes("onReset={resetMode}"));

    const projA = { durationMs: 120000 };
    const entryA = { value: projA, deps: ["p1"] };
    check("UI2", "useAsyncData 纯函数按 deps 隔离旧项目载荷且同 deps reload 保留数据引用",
      bsMod.sameAsyncDeps(["p1", 1], ["p1", 1]) === true &&
      bsMod.sameAsyncDeps(["p1"], ["p2"]) === false &&
      bsMod.sameAsyncDeps([NaN], [NaN]) === true &&
      bsMod.selectAsyncDataForDeps(entryA, ["p1"]) === projA &&
      bsMod.selectAsyncDataForDeps(entryA, ["p2"]) === null &&
      bsMod.selectAsyncDataForDeps(null, ["p1"]) === null);
    const bsSrc = read("src/pages/business-shared.tsx");
    check("UI2", "useAsyncData 渲染期通过 selectAsyncDataForDeps 隔离 data 与 error",
      bsSrc.includes("selectAsyncDataForDeps(entry, deps)") && bsSrc.includes("setEntry({ value: result, deps: [...deps] })"));
  }
  // ------------------------------------------------------------- UI3 (Route B Batch 3)
  {
    const settingsSrc3 = read('src/pages/settings/SettingsPage.tsx');
    const bcss3 = read('src/styles/business-pages.css');
    const tokens3 = read('src/styles/tokens.css');
    const m5Css3 = read('src/styles/m5.css');
    const tcss3 = read('src/styles/timeline.css');
    const onboardCss3 = read('src/styles/onboard.css');
    const clipFoldCss3 = read('src/styles/clip-longform.css');
    check('UI3', '设置页同组容器 .styles__group 使用 1px var(--line) 分隔且外观/下载均挂载',
      bcss3.includes('.styles__group {') &&
      bcss3.includes('.styles__group > .styles__card + .styles__card { border-top: 1px solid var(--line); }') &&
      settingsSrc3.split('className="styles__group"').length - 1 >= 3 &&
      settingsSrc3.slice(settingsSrc3.indexOf('data-testid="settings-download"'), settingsSrc3.indexOf('data-testid="settings-download-save"')).includes('className="styles__group"'));
    check('UI3', '界面语言为单行标准卡且控件右对齐、不再 --stack 竖排',
      settingsSrc3.includes('<div className="styles__card" data-testid="settings-language">') &&
      settingsSrc3.slice(settingsSrc3.indexOf('data-testid="settings-language"'), settingsSrc3.indexOf('settings-skin')).includes('styles__card-control'));
    const skinIdx3 = bcss3.indexOf('.settings-skin[data-active="true"]');
    const skinActiveRule = bcss3.slice(skinIdx3, bcss3.indexOf('}', skinIdx3));
    check('UI3', '皮肤选中卡描边走 --accent + --active-wash 且不残留 --ember',
      skinActiveRule.includes('border-color: var(--accent);') && skinActiveRule.includes('background-color: var(--active-wash);') && !skinActiveRule.includes('var(--ember)'));
    check('UI3', '下载清理文案中英统一为「清除」/ Clear',
      zh['settings.download.clear'] === '清除' && zh['settings.download.ytdlp.clear'] === '清除' &&
      en['settings.download.clear'] === 'Clear' && en['settings.download.ytdlp.clear'] === 'Clear');
    check('UI3', 'Exhibition 与浅色 System 边框加深且输入控件填充 --panel',
      tokens3.includes('--line: rgba(0, 0, 0, 0.2);') && !tokens3.includes('--line: rgba(0, 0, 0, 0.12);') &&
      bcss3.includes(':root[data-skin="exhibition"] .wb-input'));
    const tp3 = read('src/panels/TimelinePanel.tsx');
    check('UI3', '时间轴末端刻度测量宽度并右对齐防裁切且保留 --text-2 字色',
      tp3.includes('context.measureText(label).width') && tp3.includes('context.textAlign = placement.alignRight ? "right" : "left";') &&
      tp3.includes('const rulerText = readToken(styles, "--text-2")') && tp3.includes('context.fillStyle = rulerText'));
    const snapIdx3 = m5Css3.indexOf('button.wb-timeline__snap[data-state="on"]');
    const snapRule3 = m5Css3.slice(snapIdx3, m5Css3.indexOf('}', snapIdx3));
    check('UI3', '吸附开启态弱化：accent 描边 + active-wash 浅底 + --text 字色',
      snapRule3.includes('border-color: var(--accent);') && snapRule3.includes('background-color: var(--active-wash);') && snapRule3.includes('color: var(--text);') && !/(?<!border-)color: var\(--accent\);/.test(snapRule3));
    check('UI3', '播放器空态去叠框且字幕正文输入框补 title 全文提示',
      read('src/components/VideoPlayer.tsx').includes('data-empty-source={!media.activePath ? "true" : "false"}') &&
      tcss3.includes('.wb-player__stage[data-empty-source="true"]') &&
      read('src/pages/SubtitlePage.tsx').includes('title={segment.text}') && bcss3.includes('.wb-table--subtitle th:nth-child(3) { width: 86px; }'));
    const obSrc3 = read('src/pages/OnboardPage.tsx');
    const obMainIdx3 = onboardCss3.indexOf('.onboard__body-main {');
    const obMainRule3 = onboardCss3.slice(obMainIdx3, onboardCss3.indexOf('}', obMainIdx3));
    check('UI3', '向导按内容收高且 FFmpeg 缺失时事实卡内直接给显式选目录次级按钮',
      obSrc3.includes('source === "missing"') && obSrc3.includes('data-testid="onboard-ffmpeg-quick-pick"') &&
      obMainRule3.includes('flex: 0 0 auto;') && !obMainRule3.includes('overflow-y: auto'));
    const rr3 = await load('/src/system/review-reminder.ts');
    const wrcSrc3 = read('src/components/WaitingReviewCards.tsx');
    const apSrc3 = read('src/workspace/active-project.tsx');
    const appSrc3 = read('src/App.tsx');
    const sampleReview = [{ projectId: 'p1', projectTitle: 'A', pipelineId: 'pl1', candidateCount: 2 }];
    check('UI3', '当前项目进入 #/clip 时待审卡片即时隐藏、他项目仍显示',
      rr3.buildVisibleReviewCards(sampleReview, new Set(), 'clip', 'p1').length === 0 &&
      rr3.buildVisibleReviewCards(sampleReview, new Set(), 'clip', 'p2').length === 1);
    check('UI3', 'WaitingReviewCards 渲染期合并最新 prop、App 订阅事件、Provider 兜底选中回写广播',
      wrcSrc3.includes('const currentProjectId = activeProjectId || eventProjectId;') && !wrcSrc3.includes('setCurrentProjectId') &&
      appSrc3.includes('ACTIVE_PROJECT_CHANGED_EVENT') && appSrc3.includes('activeProjectId={route === "workbench" ? activeProjectId : ""}') &&
      apSrc3.includes('storeId(project.id)'));
    const mcd3 = read('src/pages/capture/ModeConfigDialog.tsx');
    const discardIdx3 = mcd3.indexOf('data-testid="capture-mode-close-discard"');
    check('UI3', '关闭确认「放弃改动」为 wb-button--danger 危险态',
      discardIdx3 > 0 && mcd3.slice(discardIdx3 - 160, discardIdx3).includes('wb-button wb-button--danger'));
    const nleMod3 = await load('/src/panels/NleDeliveryPanel.tsx');
    const nleChannels3 = [{ key: 'fcpxml', tier: 'recommended' }, { key: 'otio', tier: 'recommended' }, { key: 'bundle', tier: 'recommended' }];
    const pk3 = nleMod3.primaryRecommendChannelKey(nleChannels3, 'fcpxml');
    check('UI3', 'NLE 多 recommended 通道只渲染 1 枚推荐徽标且落在默认主通道',
      pk3 === 'fcpxml' && nleChannels3.filter((c) => nleMod3.shouldRenderRecommendedTier(c, pk3) && c.tier === 'recommended').length === 1 &&
      nleMod3.primaryRecommendChannelKey(nleChannels3, 'otio') === 'otio' &&
      read('src/panels/NleDeliveryPanel.tsx').includes('shouldRenderRecommendedTier(channel, primaryRecommendKey)'));
    const cpSrc3 = read('src/pages/ClipPage.tsx');
    const cl3 = await load('/src/pages/clip/clip-logic.ts');
    check('UI3', '非 9:16 竖屏块为紧凑单行提示且保留 testid',
      cpSrc3.includes('wb-clip-fold--compact') && cpSrc3.includes('data-testid="clip-vertical-fold-empty"') &&
      clipFoldCss3.includes('.wb-clip-fold--compact'));
    const bgmSrc3 = read('src/pages/clip/BgmControls.tsx');
    const bgmClearIdx3 = bgmSrc3.indexOf('data-testid="clip-bgm-clear"');
    check('UI3', '输出文件名 placeholder 精简且清除 BGM 为 secondary 描边按钮',
      zh['clip.field.outputNamePlaceholder'] === '留空自动命名 .mp4' && en['clip.field.outputNamePlaceholder'] === 'Auto name (.mp4)' &&
      bgmClearIdx3 > 0 && bgmSrc3.slice(bgmClearIdx3 - 160, bgmClearIdx3).includes('wb-button wb-button--secondary'));
    check('UI3', 'fps=0 禁用帧微调并隐藏 0 fps 标签，源片总长为整秒 mm:ss / hh:mm:ss',
      cpSrc3.split('disabled={locked || payload.fps <= 0}').length - 1 === 4 &&
      cpSrc3.includes('{payload.fps > 0 ? <span className="wb-clip-hint__meta">') &&
      cl3.formatSourceDurationLabel(95000) === '01:35' && cl3.formatSourceDurationLabel(3661000) === '01:01:01' && cl3.formatSourceDurationLabel(0) === '00:00');
    const sbMod3 = await load('/src/system/shell-bridge.ts');
    const wsSrc3 = read('src/workspace/WorkbenchShell.tsx');
    const keysModUi3 = await load("/src/keymap/keys.ts");
    check('UI3', '顶栏快捷键随绑定动态渲染（Ctrl+Shift+P / ⌘⇧P），不写死 Ctrl K',
      sbMod3.isMacPlatform('win32') === false && sbMod3.isMacPlatform('linux') === false &&
      sbMod3.isMacPlatform('darwin') === true && sbMod3.isMacPlatform('MacIntel') === true &&
      !wsSrc3.includes('Ctrl K') && wsSrc3.includes('getDesktopShell()?.platform') &&
      keysModUi3.formatCommandPaletteShortcut("Ctrl+Shift+P", false, "Space") === "Ctrl+Shift+P");
    const pu3 = await load('/shared/path-utils.ts');
    const seqSrc3 = read('src/pages/merge/SequenceList.tsx');
    const sep3 = String.fromCharCode(92);
    const winP3 = 'D:' + sep3 + 'episodes' + sep3 + 'ep1.mp4';
    const winRootP3 = 'C:' + sep3 + 'ep1.mp4';
    check('UI3', '合并页副行只显父目录不重复文件名（Win / POSIX 根兼容）',
      pu3.pathDirname(winP3) === 'D:' + sep3 + 'episodes' &&
      pu3.pathDirname(winRootP3) === 'C:' + sep3 && pu3.pathDirname('/a/b/ep1.mp4') === '/a/b' &&
      seqSrc3.includes('truncatePathMiddle(pathDirname(path), 56)') && !seqSrc3.includes('truncatePathMiddle(path, 56)'));
    check('UI3', '素材库右栏按钮统一 secondary 且 2×3 网格无孤行',
      !read('src/pages/library/DetailPanel.tsx').includes('wb-button wb-button--ghost') &&
      bcss3.includes('.wb-detail__actions > .wb-button { grid-column: span 2; min-width: 0; }') &&
      !bcss3.includes('.wb-detail__actions > .wb-button:nth-child(-n + 2)'));
    const backlog3 = fs.readFileSync(path.join(CWD, "../docs/backlog-ui-polish-debt.md"), "utf8");
    check('UI3', '历史债清单 6 项全部标记销账并含 Batch 3 记录',
      backlog3.split('【已销账').length - 1 === 6 && backlog3.includes('Batch 3'));
  }
  {
    const wsFix = read('src/workspace/WorkbenchShell.tsx');
    const wcssFix = read('src/styles/workspace.css');
    const narrowMedia = wcssFix.slice(wcssFix.indexOf('@media (max-width: 1180px)'));
    check('UI3', '窄窗 ≤1180px 非 mac 命令面板保留 Search 图标不留空盒',
      wsFix.includes('icon={Search} size={13} className="wb-topbar__palette-icon"') &&
      wsFix.includes('wb-topbar__kbd') && !wsFix.includes('Ctrl K') && narrowMedia.includes('.wb-topbar__kbd'));
    const obCssFix = read('src/styles/onboard.css');
    const obBodyRule = obCssFix.slice(obCssFix.indexOf('.onboard__body {'), obCssFix.indexOf('}', obCssFix.indexOf('.onboard__body {')));
    const obLayoutRule = obCssFix.slice(obCssFix.indexOf('.onboard__layout {'), obCssFix.indexOf('}', obCssFix.indexOf('.onboard__layout {')));
    check('UI3', '向导右栏横向 flex: 1 1 auto 吃满剩余宽且纵向按内容收高',
      obBodyRule.includes('flex: 1 1 auto;') && obLayoutRule.includes('align-items: flex-start;') &&
      read('src/pages/OnboardPage.tsx').includes('source === "missing" || statusOf(step) !== "ok"'));
    const bcFix = read('src/styles/business-pages.css');
    check('UI3', '字幕台操作列 96px 且不截省略号',
      bcFix.includes('.wb-table--subtitle th:nth-child(5) { width: 96px; padding-inline: 4px; }') &&
      bcFix.includes('overflow: visible; text-overflow: clip;'));
    check('UI3', '播放器无视频源或出错时不渲染字幕叠层（杜绝叠字）',
      read('src/components/VideoPlayer.tsx').includes('{media.activePath && !mediaError && activeLine ? ('));
  }
  // ------------------------------------------------------------- BLINDFIX-1
  {
    const subSrc = read("src/pages/SubtitlePage.tsx");
    const subMod = await load("/src/pages/SubtitlePage.tsx");
    check("BF", "P0-1 flush scope requires closing pid == dirty owner pid",
      subMod.shouldFlushSubtitleScope({ closingProjectId: "A", ownerProjectId: "A", dirty: true }) === true &&
      subMod.shouldFlushSubtitleScope({ closingProjectId: "A", ownerProjectId: "B", dirty: true }) === false &&
      subMod.shouldFlushSubtitleScope({ closingProjectId: "", ownerProjectId: "", dirty: true }) === false &&
      subMod.shouldFlushSubtitleScope({ closingProjectId: "A", ownerProjectId: "A", dirty: false }) === false);
    check("BF", "P0-1 autosave only clears dirty for unchanged seq in the same project",
      subMod.shouldClearAutosaveDirty({ sentSeq: 4, currentSeq: 4, sentProjectId: "A", currentProjectId: "A" }) === true &&
      subMod.shouldClearAutosaveDirty({ sentSeq: 4, currentSeq: 5, sentProjectId: "A", currentProjectId: "A" }) === false &&
      subMod.shouldClearAutosaveDirty({ sentSeq: 4, currentSeq: 4, sentProjectId: "A", currentProjectId: "B" }) === false);
    check("BF", "P1-6 subtitle events match non-empty exact projectId only",
      subMod.isSameSubtitleProject("p1", "p1") === true &&
      subMod.isSameSubtitleProject("p1", "p2") === false &&
      subMod.isSameSubtitleProject("", "") === false &&
      subMod.isSameSubtitleProject(undefined, "p1") === false);
    const opSlice = subSrc.slice(subSrc.indexOf("const op ="), subSrc.indexOf("const mergeAt ="));
    const autoSaveSlice = subSrc.slice(subSrc.indexOf("if (!dirty || !projectId ||"), subSrc.indexOf("const op ="));
    const findBarSlice = subSrc.slice(subSrc.indexOf("<FindReplaceBar"), subSrc.indexOf("<SplitReviewPanel"));
    const findFrSrc = read("src/pages/subtitle/FindReplaceBar.tsx");
    const findApplySrc = findFrSrc.slice(findFrSrc.indexOf("const apply ="), findFrSrc.indexOf("return ("));
    check("BF", "P0-1 source wiring: cleanup closes over closingProjectId, never projectIdRef",
      subSrc.includes("const closingProjectId = projectId;") &&
      subSrc.includes("project_id: closingProjectId") &&
      subSrc.includes("shouldFlushSubtitleScope({ closingProjectId, ownerProjectId, dirty: wasDirty })"));
    check("BF", "P0-1 source wiring: autosave uses sentSeq and owner pid", 
      autoSaveSlice.includes("sentSeq") && autoSaveSlice.includes("sentProjectId") &&
      autoSaveSlice.includes("shouldClearAutosaveDirty"));
    check("BF", "P0-1 source wiring: op flushes dirty rows before subtitle.op",
      opSlice.includes("await flushDirtyNow()") &&
      opSlice.indexOf("await flushDirtyNow()") < opSlice.indexOf('callRawRpc("subtitle.op"'));
    check("BF", "P0-1 source wiring: FindReplace uses beforeApply contract before subtitle.op (no click capture)",
      findBarSlice.includes("beforeApply={flushDirtyNow}") &&
      !subSrc.includes("findBarWrapRef") && !subSrc.includes("onClickCapture=") &&
      findFrSrc.includes("beforeApply?: () => Promise<void>") &&
      findApplySrc.includes("if (beforeApply) await beforeApply();") &&
      findApplySrc.indexOf("await beforeApply()") < findApplySrc.indexOf('callRawRpc("subtitle.op"'));
    check("P1-6", "source wiring: review panels keyed by project and translate apply uses outcome.target",
      subSrc.includes("splitOutcome.jobId}") && subSrc.includes("optimizeOutcome.jobId}") &&
      subSrc.includes("translateOutcome.target}") &&
      subSrc.includes("target: outcome.target") && subSrc.includes("target: chosenTarget") &&
      subSrc.includes("const waitJob = useCallback(async (jobId: string, ownerProjectId") &&
      subSrc.includes("projectIdRef.current !== ownerProjectId"));

    const styleSrc = read("src/pages/settings/styles/StylesEditor.tsx");
    const styleMod = await load("/src/pages/settings/styles/StylesEditor.tsx");
    const draftA = { base_preset_id: "preset_1", layout: { fontSize: 60 } };
    const snapA = styleMod.captureStyleSaveSnapshot({
      closingProjectId: "proj_A", dirty: true, blocked: false, draft: draftA, revision: "rev-1",
    });
    draftA.layout.fontSize = 72;
    check("BF", "P0-2 style snapshot binds closing pid, draft config, base preset and revision",
      snapA !== null && snapA.pid === "proj_A" && snapA.basePresetId === "preset_1" &&
      snapA.revision === "rev-1" && snapA.config === draftA);
    check("BF", "P0-2 dirty/blocked/draft gates snapshot capture",
      styleMod.captureStyleSaveSnapshot({ closingProjectId: "A", dirty: false, blocked: false, draft: draftA, revision: "r" }) === null &&
      styleMod.captureStyleSaveSnapshot({ closingProjectId: "A", dirty: true, blocked: true, draft: draftA, revision: "r" }) === null &&
      styleMod.captureStyleSaveSnapshot({ closingProjectId: "A", dirty: true, blocked: false, draft: null, revision: "r" }) === null);
    check("BF", "P0-2 stale or cross-project load/save tickets rejected",
      styleMod.shouldApplyStyleLoad({ ticket: 2, latestTicket: 2, pid: "A", activeProjectId: "A" }) === true &&
      styleMod.shouldApplyStyleLoad({ ticket: 1, latestTicket: 2, pid: "A", activeProjectId: "A" }) === false &&
      styleMod.shouldApplyStyleLoad({ ticket: 2, latestTicket: 2, pid: "A", activeProjectId: "B" }) === false &&
      styleMod.shouldApplyStyleSave({ seq: 3, latestSeq: 4, pid: "A", activeProjectId: "A" }) === false &&
      styleMod.shouldApplyStyleSave({ seq: 4, latestSeq: 4, pid: "B", activeProjectId: "A" }) === false &&
      styleMod.shouldApplyStyleSave({ seq: 4, latestSeq: 4, pid: "A", activeProjectId: "A" }) === true);
    const styleProjectEffectSlice = styleSrc.slice(styleSrc.indexOf("projectRef.current = projectId;"), styleSrc.indexOf("const loadEffective ="));
    check("BF", "P0-2 switch clears draftRef/revisionRef before loadEffective resolves so mutate is blocked",
      styleProjectEffectSlice.includes("draftRef.current = null;") &&
      styleProjectEffectSlice.includes('revisionRef.current = "";') &&
      styleProjectEffectSlice.indexOf("draftRef.current = null;") < styleProjectEffectSlice.indexOf("loadEffectiveRef.current"));
    check("BF", "P0-2 source wiring: cleanup cancels timer, posts snapshot, loadEffective uses loadSeqRef",
      styleSrc.includes("clearTimeout(timerRef.current)") &&
      styleSrc.includes("postStyleSnapshot(snapshot)") &&
      styleSrc.includes("project_id: snapshot.pid") &&
      styleSrc.includes("const mine = ++loadSeqRef.current;") &&
      styleSrc.includes('"wb:style:changed"'));

    const clipMod = await load("/src/pages/ClipPage.tsx");
    const clipReset = clipMod.buildClipScopeReset();
    check("P1-5", "ClipPage scope reset clears selection, pending select, ranges, checked ids and HUD touch owner",
      clipReset.selectedId === "" && clipReset.pendingSelectId === "" &&
      clipReset.startMs === 0 && clipReset.endMs === 0 &&
      clipReset.checkedIds.length === 0 && clipReset.exportRows.length === 0 &&
      clipReset.collapsedChapterIds.length === 0 && clipReset.activeRangeIndex === 0 &&
      typeof clipReset.hudPosition === "string" && clipReset.hudPosition.length > 0);
    check("P1-7", "ClipPage range event requires matching non-empty projectId when present",
      clipMod.shouldApplyClipRangeEvent("A", "A") === true &&
      clipMod.shouldApplyClipRangeEvent("A", "B") === false &&
      clipMod.shouldApplyClipRangeEvent("", "B") === false &&
      clipMod.shouldApplyClipRangeEvent(undefined, "B") === true);
    const clipSrc = read("src/pages/ClipPage.tsx");
    const mergeSlice = clipSrc.slice(clipSrc.indexOf("const mergeChapters ="), clipSrc.indexOf("const nudge ="));
    const applyPresetSlice = clipSrc.slice(clipSrc.indexOf("const applyExportPreset ="), clipSrc.indexOf("const hudExportParams ="));
    check("P1-8", "mergeChapters awaits reload, restores pendingSawLoadingRef guard and cleans up on error",
      mergeSlice.includes("await state.reload()") &&
      !mergeSlice.includes('callRawRpc("clip.candidates"') &&
      mergeSlice.includes("catch (caught)") &&
      mergeSlice.includes('setPendingSelectId("")') &&
      clipSrc.includes("pendingSawLoadingRef.current || Boolean(state.error)"));
    check("P1-3", "ClipPage refreshes styles on focus/wb:style:changed and falls back for deleted style_id",
      clipSrc.includes('"wb:style:changed"') && clipSrc.includes('"focus"') &&
      applyPresetSlice.includes("styleIdsRef.current") &&
      clipSrc.split("clip.style.deletedFallback").length - 1 >= 2);
    check("P1-3", "clip.style.deletedFallback i18n bilingual entries non-empty",
      typeof zh["clip.style.deletedFallback"] === "string" && zh["clip.style.deletedFallback"].trim().length > 0 &&
      typeof en["clip.style.deletedFallback"] === "string" && en["clip.style.deletedFallback"].trim().length > 0);

    const capSrc = read("src/pages/CapturePage.tsx");
    const confirmSlice = capSrc.slice(capSrc.indexOf("const confirmMerge ="), capSrc.indexOf("const cancelMerge ="));
    check("P1-9", "confirmMerge clears outDir on success after task_mode.confirm_merge",
      confirmSlice.includes('task_mode.confirm_merge') &&
      confirmSlice.indexOf('setOutDir("");') > confirmSlice.indexOf('task_mode.confirm_merge'));

    // P1-7 behavior: per-project undo stacks and recovery projectId ownership.
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
    const prevWindow = globalThis.window;
    const hadCustomEvent = typeof globalThis.CustomEvent === "function";
    if (!hadCustomEvent) {
      globalThis.CustomEvent = class CustomEvent {
        constructor(type, init) { this.type = type; this.detail = init ? init.detail : undefined; }
      };
    }
    const fakeListeners = new Map();
    const fakeStorage = new Map();
    const fakeWindow = {
      location: { hash: "#/clip" },
      localStorage: {
        getItem: (k) => (fakeStorage.has(k) ? fakeStorage.get(k) : null),
        setItem: (k, v) => fakeStorage.set(k, String(v)),
        removeItem: (k) => fakeStorage.delete(k),
      },
      addEventListener: (type, fn) => {
        const arr = fakeListeners.get(type) || [];
        arr.push(fn);
        fakeListeners.set(type, arr);
      },
      removeEventListener: (type, fn) => {
        fakeListeners.set(type, (fakeListeners.get(type) || []).filter((item) => item !== fn));
      },
      dispatchEvent: (evt) => {
        for (const fn of (fakeListeners.get(evt.type) || []).slice()) fn(evt);
        return true;
      },
    };
    globalThis.window = fakeWindow;
    try {
      fakeWindow.localStorage.setItem("wb.workspace.activeProject", "proj_A");
      const storeMod = await load("/src/history/store.tsx");
      const autoSaveMod = await load("/src/recovery/auto-save.ts");
      storeMod.resetHistoryForTests();
      let undoneA = 0;
      let undoneLateA = 0;
      storeMod.pushHistoryCommand({
        id: "cmd_a1", scope: "subtitle", label: "A edit", timestamp: 1,
        undo: () => { undoneA += 1; }, redo: () => {},
      });
      check("P1-7", "command pushed in A is undoable while A active",
        storeMod.getHistoryState().canUndo === true && storeMod.getHistoryState().entries.length === 1);

      fakeWindow.localStorage.setItem("wb.workspace.activeProject", "proj_B");
      fakeWindow.dispatchEvent(new CustomEvent("wb:active-project-changed", { detail: { projectId: "proj_B" } }));
      const changedUnderB = await storeMod.undoHistory();
      storeMod.pushHistoryCommand({
        id: "cmd_a_late", scope: "subtitle", label: "late A", timestamp: 2,
        undo: () => { undoneLateA += 1; }, redo: () => {},
      }, "proj_A");
      check("P1-7", "switching to B isolates undo and ignores late A push in visible stack",
        changedUnderB === false && undoneA === 0 && undoneLateA === 0 &&
        storeMod.getHistoryState().canUndo === false &&
        storeMod.getHistoryState().entries.length === 0);

      fakeWindow.localStorage.setItem("wb.workspace.activeProject", "proj_A");
      fakeWindow.dispatchEvent(new CustomEvent("wb:active-project-changed", { detail: { projectId: "proj_A" } }));
      const aEntries = storeMod.getHistoryState().entries.map((item) => item.id);
      const changedBackA = await storeMod.undoHistory();
      check("P1-7", "switching back to A restores both earlier and late A commands",
        changedBackA === true && aEntries.includes("cmd_a1") && aEntries.includes("cmd_a_late") &&
        undoneLateA === 1 && undoneA === 0,
        { aEntries, undoneA, undoneLateA });

      autoSaveMod.restoreRecoveryNavigation({
        stage: "clip", project_id: "proj_B", playhead_sec: 14, in_point_sec: 3, out_point_sec: 9,
      });
      const wrongConsume = autoSaveMod.consumeRecoveryTimelineState("proj_A");
      const rightConsume = autoSaveMod.consumeRecoveryTimelineState("proj_B");
      const afterConsume = autoSaveMod.consumeRecoveryTimelineState("proj_B");
      check("P1-7", "recovery timeline is consumed only by its owning project and then cleared",
        wrongConsume === null &&
        rightConsume !== null && rightConsume.projectId === "proj_B" &&
        rightConsume.playheadSec === 14 && rightConsume.inPointSec === 3 &&
        afterConsume === null &&
        fakeWindow.location.hash === "#/clip");
      check("P1-7", "isRecoveryTimelineForProject matches exact non-empty ids",
        autoSaveMod.isRecoveryTimelineForProject("proj_B", "proj_B") === true &&
        autoSaveMod.isRecoveryTimelineForProject("proj_B", "proj_A") === false &&
        autoSaveMod.isRecoveryTimelineForProject("", "") === false);

      // P1-4 frontend updater: bridge mounted late still hydrates/subscribes, action failure sets error.
      let updaterEventHandler = null;
      fakeWindow.wbDesktop = {
        updater: {
          getState: async () => ({ status: "checking", currentVersion: "1.7.3" }),
          check: async () => { throw new Error("updater check offline"); },
          download: async () => { throw new Error("updater download disk full"); },
        },
        onEvent: (fn) => {
          updaterEventHandler = fn;
          return () => { updaterEventHandler = null; };
        },
      };
      const feUpdater = await load("/src/system/updater.ts");
      feUpdater.getUpdaterState();
      await new Promise((resolve) => setTimeout(resolve, 10));
      const hydratedStatus = feUpdater.getUpdaterState().status;
      updaterEventHandler && updaterEventHandler({ name: "updater.state", payload: { status: "available" } });
      const pushedStatus = feUpdater.getUpdaterState().status;
      await feUpdater.checkForUpdates(true);
      const checkFail = feUpdater.getUpdaterState();
      await feUpdater.downloadUpdate();
      const downloadFail = feUpdater.getUpdaterState();
      check("P1-4", "frontend updater subscribes once bridge mounts late and applies snapshots",
        hydratedStatus === "checking" && pushedStatus === "available" && typeof updaterEventHandler === "function",
        { hydratedStatus, pushedStatus, hasHandler: Boolean(updaterEventHandler) });
      check("P1-4", "frontend updater sets error status and message on rejected actions",
        checkFail.status === "error" && checkFail.errorMessage === "updater check offline" &&
        downloadFail.status === "error" && downloadFail.errorMessage === "updater download disk full",
        { checkFail, downloadFail });
    } finally {
      if (hadWindow) globalThis.window = prevWindow;
      else delete globalThis.window;
      if (!hadCustomEvent) delete globalThis.CustomEvent;
    }

    const histPanelSrc = read("src/panels/HistoryPanel.tsx");
    const timelineSrc = read("src/panels/TimelinePanel.tsx");
    check("P1-7", "HistoryPanel restore switches project via storeActiveProjectId + select unconditionally",
      histPanelSrc.includes("storeActiveProjectId(projectId)") &&
      histPanelSrc.includes("select(projectId)") &&
      !histPanelSrc.includes("projects.some((item) => item.id === projectId)") &&
      timelineSrc.indexOf("setInPoint(null)") < timelineSrc.indexOf("consumeRecoveryTimelineState(expectedPid)") &&
      timelineSrc.indexOf("consumeRecoveryTimelineState(expectedPid)") < timelineSrc.lastIndexOf("const applyTimelineRange =") &&
      timelineSrc.includes("consumeRecoveryTimelineState(expectedPid)") &&
      timelineSrc.includes("detail.projectId !== projectId") &&
      timelineSrc.includes("projectId,"));
    check("P1-7", "history store source uses per-project HistoryStack map and projectId-aware push",
      read("src/history/store.tsx").includes("stacksByProject") &&
      read("src/history/store.tsx").includes("pushHistoryCommand(command, options.projectId)") &&
      read("src/history/store.tsx").includes("pushHistoryCommand(command, options.before.projectId)"));

    // P1-10 popout cross-window action forwarding.
    const popoutMod = await load("/shared/ipc-contract.ts");
    const normMerge = popoutMod.normalizePopoutAction({ kind: "focus-pending-merge", pendingId: " pm_9 " });
    const normReview = popoutMod.normalizePopoutAction({ kind: "focus-pending-review", projectId: " pj_1 " });
    check("P1-10", "normalizePopoutAction accepts two action kinds and rejects malformed payloads",
      normMerge && normMerge.kind === "focus-pending-merge" && normMerge.pendingId === "pm_9" &&
      normReview && normReview.kind === "focus-pending-review" && normReview.projectId === "pj_1" &&
      popoutMod.normalizePopoutAction({ kind: "focus-pending-merge", pendingId: "" }) === null &&
      popoutMod.normalizePopoutAction({ kind: "focus-pending-merge", projectId: "x" }) === null &&
      popoutMod.normalizePopoutAction({ kind: "evil", pendingId: "x" }) === null &&
      popoutMod.normalizePopoutAction(null) === null);
    const popoutElectronSrc = read("electron/popout-windows.ts");
    const preloadSrc = read("electron/preload.ts");
    const jobsSrc = read("src/panels/JobsPanel.tsx");
    const shellSrc2 = read("src/workspace/WorkbenchShell.tsx");
    check("P1-10", "main popout manager focuses main window and sends action to its webContents",
      popoutElectronSrc.includes("main.focus()") &&
      popoutElectronSrc.includes("main.webContents.send(POPOUT_ACTION_CHANNEL, action)") &&
      popoutElectronSrc.includes('POPOUT_ACTION_CHANNEL = "wb:popout:action"') &&
      preloadSrc.includes('ipcRenderer.invoke("wb:popout:action", action)') &&
      preloadSrc.includes('listen<PopoutAction>("wb:popout:action", listener)'));
    check("P1-10", "JobsPanel popout branch forwards both action types and Shell handles both",
      jobsSrc.includes('route === "popout"') &&
      jobsSrc.includes('kind: "focus-pending-merge", pendingId') &&
      jobsSrc.includes('kind: "focus-pending-review", projectId: id') &&
      shellSrc2.includes("bridge.onAction((action)") &&
      shellSrc2.includes("setPendingFocusMergeId(action.pendingId)") &&
      shellSrc2.includes("openClipReview(action.projectId)"));
  }

  // ------------------------------------------------- Batch 2 (UI/UX/I18n 13 items)
  {
    const keysMod = await load("/src/keymap/keys.ts");
    const engineMod = await load("/src/keymap/engine.ts");
    const wsShell = read("src/workspace/WorkbenchShell.tsx");
    const cpSrc = read("src/components/CommandPalette.tsx");
    const engSrc = read("src/keymap/engine.ts");
    check("B2-11", "顶栏快捷键随真实绑定动态渲染且不含硬编码 Ctrl K（Win Ctrl+Shift+P / Mac ⌘⇧P）",
      !wsShell.includes("Ctrl K") &&
      wsShell.includes("formatCommandPaletteShortcut(") &&
      keysMod.formatCommandPaletteShortcut("Ctrl+Shift+P", false, "Space") === "Ctrl+Shift+P" &&
      keysMod.formatCommandPaletteShortcut("Ctrl+Shift+P", true, "Space") === "⌘⇧P");
    check("B2-11", "bindingFromEvent 过滤输入法 composing 与 keyCode 229",
      keysMod.bindingFromEvent({ key: "p", ctrlKey: true, isComposing: true }) === "" &&
      keysMod.bindingFromEvent({ key: "Process", keyCode: 229 }) === "" &&
      keysMod.bindingFromEvent({ key: "p", ctrlKey: true }) === "Ctrl+P");
    check("B2-11", "命令面板单一所有者：WorkbenchShell 不再挂 useCommandPaletteHotkey，引擎含模态守卫",
      !wsShell.includes("useCommandPaletteHotkey(") &&
      !cpSrc.includes("export function useCommandPaletteHotkey") &&
      engSrc.includes("isModalDialogOpen()") && engSrc.includes("event.isComposing || event.keyCode === 229") &&
      cpSrc.includes("event.isComposing || event.keyCode === 229") &&
      typeof engineMod.isModalDialogOpen === "function");

    const libMenuSrc = read("src/panels/library-menu.ts");
    const revStart = libMenuSrc.indexOf('id: "library.reveal"');
    const revBlock = libMenuSrc.slice(revStart, libMenuSrc.indexOf("});", revStart));
    check("B2-12", "library.reveal 菜单项不再误绑 global.search 快捷键",
      revStart > 0 && !revBlock.includes("shortcut") && !revBlock.includes("global.search"));

    const tokCss = read("src/styles/tokens.css");
    const exStart = tokCss.indexOf(':root[data-skin="exhibition"] {');
    const exBlock = tokCss.slice(exStart, tokCss.indexOf("\n}\n", exStart));
    const tokenVal = (name) => {
      const m = exBlock.match(new RegExp(name + ":\\s*([^;]+);"));
      return m ? m[1].trim() : "";
    };
    const parseCol = (str) => {
      if (str.startsWith("#")) {
        const n = parseInt(str.slice(1), 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
      }
      const nums = str.slice(str.indexOf("(") + 1, str.lastIndexOf(")")).split(",").map((x) => Number(x.trim()));
      return [nums[0], nums[1], nums[2], nums.length > 3 ? nums[3] : 1];
    };
    const composite = (fg, bg) => {
      const a = fg[3];
      return [fg[0]*a + bg[0]*(1-a), fg[1]*a + bg[1]*(1-a), fg[2]*a + bg[2]*(1-a)];
    };
    const relLum = (rgb) => {
      const f = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
      return 0.2126*f(rgb[0]) + 0.7152*f(rgb[1]) + 0.0722*f(rgb[2]);
    };
    const contrast = (a, b) => {
      const l1 = relLum(a), l2 = relLum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const toLab = (rgb) => {
      const lin = (v) => { const c = v/255; return c <= 0.04045 ? c/12.92 : Math.pow((c+0.055)/1.055, 2.4); };
      const [r,g,b] = rgb.map(lin);
      const X = (0.4124*r + 0.3576*g + 0.1805*b)/0.95047;
      const Y = 0.2126*r + 0.7152*g + 0.0722*b;
      const Z = (0.0193*r + 0.1192*g + 0.9505*b)/1.08883;
      const f = (t) => t > 0.008856 ? Math.cbrt(t) : 7.787*t + 16/116;
      const fx = f(X), fy = f(Y), fz = f(Z);
      return [116*fy - 16, 500*(fx - fy), 200*(fy - fz)];
    };
    const ciede2000 = (lab1, lab2) => {
      const [L1,a1,b1] = lab1, [L2,a2,b2] = lab2;
      const rad = (d) => d * Math.PI / 180;
      const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2);
      const Cb = (C1 + C2) / 2;
      const Cb7 = Math.pow(Cb, 7);
      const G = 0.5 * (1 - Math.sqrt(Cb7 / (Cb7 + Math.pow(25, 7))));
      const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
      const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
      const h1p = (C1p === 0 ? 0 : ((Math.atan2(b1, a1p) * 180 / Math.PI) % 360 + 360) % 360);
      const h2p = (C2p === 0 ? 0 : ((Math.atan2(b2, a2p) * 180 / Math.PI) % 360 + 360) % 360);
      const dLp = L2 - L1, dCp = C2p - C1p;
      let dhp = 0; if (C1p * C2p !== 0) { dhp = h2p - h1p; if (dhp > 180) dhp -= 360; else if (dhp < -180) dhp += 360; }
      const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(rad(dhp / 2));
      const Lbp = (L1 + L2) / 2, Cbp = (C1p + C2p) / 2;
      let hbp = h1p + h2p; if (C1p * C2p !== 0) { if (Math.abs(h1p - h2p) <= 180) hbp = (h1p + h2p) / 2; else hbp = (h1p + h2p + (h1p + h2p < 360 ? 360 : -360)) / 2; }
      const T = 1 - 0.17*Math.cos(rad(hbp - 30)) + 0.24*Math.cos(rad(2*hbp)) + 0.32*Math.cos(rad(3*hbp + 6)) - 0.2*Math.cos(rad(4*hbp - 63));
      const Sl = 1 + (0.015*Math.pow(Lbp - 50, 2)) / Math.sqrt(20 + Math.pow(Lbp - 50, 2));
      const Sc = 1 + 0.045*Cbp;
      const Sh = 1 + 0.015*Cbp*T;
      const Rt = -2 * Math.sqrt(Math.pow(Cbp, 7) / (Math.pow(Cbp, 7) + Math.pow(25, 7))) * Math.sin(rad(60 * Math.exp(-Math.pow((hbp - 275)/25, 2))));
      const dL = dLp/Sl, dC = dCp/Sc, dH = dHp/Sh;
      return Math.sqrt(dL*dL + dC*dC + dH*dH + Rt*dC*dH);
    };
    const bgRgb = parseCol(tokenVal("--bg")).slice(0, 3);
    const panel2Rgb = parseCol(tokenVal("--panel-2")).slice(0, 3);
    const panel3Rgb = parseCol(tokenVal("--panel-3")).slice(0, 3);
    const accentRgb = parseCol(tokenVal("--accent")).slice(0, 3);
    const okRgb = parseCol(tokenVal("--ok")).slice(0, 3);
    const hoverRgb = parseCol(tokenVal("--accent-hover")).slice(0, 3);
    const focusComp = composite(parseCol(tokenVal("--focus-ring")), bgRgb);
    const borderComp = composite(parseCol(tokenVal("--border-strong")), bgRgb);
    const okAccentDe = ciede2000(toLab(okRgb), toLab(accentRgb));
    check("B2-19", "exhibition focus-ring 合成对比 ≥3.0 且 border-strong ≥3.0",
      contrast(focusComp, bgRgb) >= 3.0 && contrast(borderComp, bgRgb) >= 3.0 && contrast(borderComp, panel3Rgb) >= 3.0,
      { focus: contrast(focusComp, bgRgb), border: contrast(borderComp, bgRgb), borderP3: contrast(borderComp, panel3Rgb) });
    check("B2-19", "exhibition --ok 在 panel-2/panel-3 对比 ≥4.5 且与 --accent 的 CIEDE2000 ΔE00 ≥35",
      contrast(okRgb, panel2Rgb) >= 4.5 && contrast(okRgb, panel3Rgb) >= 4.5 && okAccentDe >= 35,
      { okP2: contrast(okRgb, panel2Rgb), okP3: contrast(okRgb, panel3Rgb), de00: okAccentDe });
    check("B2-19", "exhibition --accent-hover 对比度高于 --accent 且 active-wash 加深",
      contrast(hoverRgb, bgRgb) > contrast(accentRgb, bgRgb) && tokenVal("--active-wash").includes("0.18"),
      { hover: contrast(hoverRgb, bgRgb), accent: contrast(accentRgb, bgRgb) });
    const controlsCss = read("src/styles/controls.css");
    const dirtyStart = controlsCss.indexOf(".wb-button--secondary.wb-button--dirty {");
    const dirtyBlock = controlsCss.slice(dirtyStart, controlsCss.indexOf("}", dirtyStart));
    check("B2-19", "secondary dirty 态文字同为 accent 色", dirtyBlock.includes("color: var(--accent);"));

    const subCss = read("src/styles/sub-style.css");
    const wCss = read("src/styles/workspace.css");
    const tCss = read("src/styles/timeline.css");
    const bpCss = read("src/styles/business-pages.css");
    const m4Css = read("src/styles/m4.css");
    const nmsCss = read("src/styles/nle-multi-select.css");
    check("B2-15", "子样式 1100px 不再提前塌单栏，960px 才单栏",
      !subCss.includes("@media (max-width: 1100px)") && subCss.includes("@media (max-width: 960px)"));
    const ruleBody = (css, sel) => { const i = css.indexOf(sel); return i < 0 ? "" : css.slice(i, css.indexOf("}", i)); };
    check("B2-17", "页头标题 nowrap 不折行；字幕叠层 width:max-content 居中",
      ruleBody(wCss, ".wb-stage-head__title {").includes("white-space: nowrap") &&
      ruleBody(tCss, ".wb-player__subtitle {").includes("width: max-content") &&
      ruleBody(tCss, ".wb-player__subtitle {").includes("max-width: 84%"));
    check("B2-16", "工作台 toast 视口避开图标轨与状态栏 (right:56px bottom:36px)",
      ruleBody(controlsCss, ':root[data-route="workbench"] .wb-toast__viewport {').includes("right: 56px") &&
      ruleBody(controlsCss, ':root[data-route="workbench"] .wb-toast__viewport {').includes("bottom: 36px"));
    check("B2-17", "字幕 # 列 46px、库 Stage/Duration 加宽、Merge 数字框 ≥108px、预览按钮不挤时间码、UP 名 160px",
      bpCss.includes(".wb-table--subtitle th:nth-child(2) { width: 46px;") &&
      bpCss.includes(".wb-table--library th:nth-child(3) { width: 126px; }") &&
      bpCss.includes(".wb-table--library th:nth-child(4) { width: 76px; }") &&
      bpCss.includes("max-width: 160px") &&
      ruleBody(m4Css, ".wb-merge-size-pair .wb-scrubby__value {").includes("min-width: 108px") &&
      ruleBody(tCss, ".wb-player__head-actions {").includes("flex-wrap: nowrap") &&
      read("src/panels/JobsPanel.tsx").includes('aria-label={t("menu.jobs.openOutput")}') &&
      !read("src/panels/JobsPanel.tsx").includes("truncatePathMiddle"));
    check("B2-18", "排序选中态为 accent 描边 + active-wash + 粗体 text（三皮肤均达 WCAG AA/AAA）并配 radiogroup",
      ruleBody(nmsCss, '.wb-clip-select__mode[aria-pressed="true"],').includes("border-color: var(--accent)") &&
      ruleBody(nmsCss, '.wb-clip-select__mode[aria-pressed="true"],').includes("background-color: var(--active-wash)") &&
      ruleBody(nmsCss, '.wb-clip-select__mode[aria-pressed="true"],').includes("color: var(--text)") &&
      ruleBody(nmsCss, '.wb-clip-select__mode[aria-pressed="true"],').includes("font-weight: var(--weight-semibold)") &&
      read("src/pages/ClipPage.tsx").includes('role="radiogroup"'));

    const subPage = read("src/pages/SubtitlePage.tsx");
    check("B2-16", "字幕台窄窗 (≤1160px) matchMedia 自动收起检查器",
      subPage.includes('window.matchMedia("(max-width: 1160px)")') && subPage.includes("setInspectorOpen(false)"));

    const colBtn = await load("/src/pages/summary-collection-buttons.ts");
    check("B2-20", "合集总览生成/导出主按钮互斥：无总览主生成、有总览主导出",
      colBtn.summaryCollectionButtonVariant(false, "generate") === "wb-button--primary" &&
      colBtn.summaryCollectionButtonVariant(false, "export") === "wb-button--secondary" &&
      colBtn.summaryCollectionButtonVariant(true, "generate") === "wb-button--secondary" &&
      colBtn.summaryCollectionButtonVariant(true, "export") === "wb-button--primary");
    check("B2-20", "LLM 配置面板不再一屏多枚固定 primary 按钮，文案为「生成总览」",
      !read("src/components/LlmProviderToolkit.tsx").includes('className="wb-button wb-button--primary"') &&
      (await load("/src/i18n/zh-CN.ts")).zhCN["summary.collection.generate"] === "生成总览");

    const ovPub = await load("/src/pages/publish/overview.tsx");
    const pubPageSrc = read("src/pages/PublishPage.tsx");
    const catLabels = await load("/src/i18n/catalog-labels.ts");
    const semMod = await load("/src/i18n/semantics.ts");
    const i18nMod = await load("/src/i18n/index.ts");
    const enDict = (await load("/src/i18n/en-US.ts")).enUS;
    const prevLocale = i18nMod.getLocale();
    try {
      i18nMod.setLocale("en-US");
      check("B2-13", "英文门禁秒数人类化：466353 -> 5d 9h，<60s 保持秒",
        ovPub.formatPublishSeconds(466353) === "5d 9h" &&
        ovPub.formatPublishDurationText("wait 466353 秒") === "wait 5d 9h" &&
        ovPub.formatPublishSeconds(45) === "45s");
      check("B2-13", "英文内置门禁标签本地化", ovPub.publishGateLabel({ id: "account", label: "x" }) === "Account & video");
      const enMode = catLabels.localizeTaskModeName({ id: "download_only", name: "custom backend text", builtin: true });
      const customMode = catLabels.localizeTaskModeName({ id: "tm_user1", name: "My custom mode", builtin: false });
      const enStyle = catLabels.localizeBuiltinStyleById("clip-clean-16x9", "backend zh");
      const customStyle = catLabels.localizeBuiltinStyleName({ id: "u-style", name: "My style", builtin: false });
      const enMod = catLabels.localizeModuleLabel("transcribe", "backend zh");
      const stageDone = semMod.localizeJobStage("已完成", "");
      const stageStep = semMod.localizeJobStage("step", "job.stage.step", { index: 2, total: 5, label: "语音转录", percent: 55 });
      const errCanceled = semMod.localizeJobError({ code: "CANCELED", message: "任务已取消" });
      check("B2-21", "en-US 下内置模式/内置样式/内置模块显示英文，自定义原样透传",
        enMode === "Download / import only" && customMode === "My custom mode" &&
        enStyle === "Clean talk (16:9)" && customStyle === "My style" && enMod === "Speech transcription",
        { enMode, customMode, enStyle, customStyle, enMod });
      check("B2-21", "en-US 下任务阶段（含 step label）与错误原因不泄漏中文",
        stageDone === enDict["jobs.status.done"] && !/[\u4e00-\u9fff]/.test(stageDone) &&
        stageStep.includes("Speech transcription") && !/[\u4e00-\u9fff]/.test(stageStep) &&
        errCanceled === enDict["err.CANCELED"] && !/[\u4e00-\u9fff]/.test(errCanceled),
        { stageDone, stageStep, errCanceled });
      i18nMod.setLocale("zh-CN");
      check("B2-13", "中文门禁秒数人类化：466353 -> 5 天 9 小时", ovPub.formatPublishSeconds(466353) === "5 天 9 小时");
    } finally {
      i18nMod.setLocale(prevLocale);
    }
    check("B2-13", "发布顶栏汇总所有未通过门禁与失败明细项（含未登录项），折叠区默认收起",
      pubPageSrc.includes("gateBlockerParts") && pubPageSrc.includes("badItems") &&
      pubPageSrc.includes("publishGateLabel(gate)") && pubPageSrc.includes("useState<boolean>(false)") &&
      pubPageSrc.includes("{passedOpen ? (") &&
      read("src/panels/CaptureQueuePanel.tsx").includes('status === "failed" ? t("capture.recent.failedBatch")') &&
      read("src/pages/capture/RecentDownloadsSection.tsx").includes('t("capture.recent.failedBatch")'));

    const clipCardSrc = read("src/pages/clip/ClipChapterTextCard.tsx");
    check("B2-14", "章节文本卡 load 带票号防竞态、严格 project_id 过滤、onCompacted 携带 scope 防跨范围误清空",
      clipCardSrc.includes("++loadSeqRef.current") &&
      clipCardSrc.includes("if (pid && pid === projectId)") &&
      clipCardSrc.includes("scopeRef.current === scope") &&
      read("src/pages/ClipPage.tsx").includes('compactScope === "merged"'));
  }
  // ---------------------------------------------- B3 additional batch 3 checks
  {
    const ruler = await load("/src/panels/timeline-ruler.ts");
    check("B3-ruler", "formatRulerLabel 按 step 输出十分位与常规秒",
      ruler.formatRulerLabel(65.2, 0.5) === "01:05.2" && ruler.formatRulerLabel(65.4, 1) === "01:05" && ruler.formatRulerLabel(3661, 1) === "01:01:01");
    const endPlace = ruler.placeRulerLabel(995, 40, 1000, 100);
    const overlap = ruler.placeRulerLabel(60, 40, 1000, 72);
    check("B3-ruler", "末端刻度右对齐且与前一标签重叠时跳过绘制",
      endPlace.draw === true && endPlace.alignRight === true && endPlace.leftX <= 998 && endPlace.leftX - 40 >= 0 && overlap.draw === false && ruler.shouldDrawRulerLabel(20, 40, 30, 8) === false);

    const mergeLogic = await load("/src/pages/merge-logic.ts");
    const oneMode = mergeLogic.decideMode({ count: 1, canQuick: true });
    const est = mergeLogic.formatEstimate("quick", { quick: { size_text: "12 MB", seconds: 18, seconds_text: "18" } });
    check("B3-merge", "片段少于 2 个强制 precise 且秒数展示为纯数字",
      oneMode.mode === "precise" && oneMode.reason === "merge.mode.reason.tooFew" && est.params.seconds === "18" && est.params.seconds === String(est.seconds));
    check("B3-merge", "时间戳格式化兼容 epoch 秒/毫秒/ISO 且拒绝空串",
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(mergeLogic.formatMergeTimestamp(1700000000)) &&
      mergeLogic.formatMergeTimestamp(1700000000000) === mergeLogic.formatMergeTimestamp(1700000000) && mergeLogic.formatMergeTimestamp("") === "");

    const i18nIdx = await load("/src/i18n/index.ts");
    const prevLoc = i18nIdx.getLocale();
    const mergeNoticeMod = await load("/src/i18n/merge-notices.ts");
    const paramLabels = await load("/src/i18n/param-labels.ts");
    try {
      i18nIdx.setLocale("en-US");
      const notice = mergeNoticeMod.localizeMergeNotice("2 个文件不在了");
      check("B3-merge-i18n", "en-US 下合并通知翻译为英文且无中文残留",
        !/[\u4e00-\u9fff]/.test(notice) && notice.includes("2"), notice);
      check("B3-merge-i18n", "en-US 参数 label/unit 中文真值映射为英文",
        paramLabels.localizeParamText("分析方式") === "Analysis method",
        paramLabels.localizeParamText("分析方式"));
    } finally {
      i18nIdx.setLocale(prevLoc);
    }

    const clipLogic = await load("/src/pages/clip/clip-logic.ts");
    const node = (id, startMs, children = []) => ({ candidate: { id, startMs }, chapter: { id, startMs }, tier: "section", children });
    const tree = [node("p1", 9000, [node("c2", 5000), node("c1", 1000)]), node("p0", 100)];
    const sortedTree = clipLogic.sortChapterChildrenByStart(tree);
    check("B3-clip-tree", "sortChapterChildrenByStart 仅排序子节点不改顶层顺序",
      sortedTree[0].candidate.id === "p1" && sortedTree[0].children[0].candidate.id === "c1" && sortedTree[0].children[1].candidate.id === "c2" && tree[0].children[0].candidate.id === "c2");

    const capLogic = await load("/src/pages/capture-logic.ts");
    check("B3-capture-dirty", "isModeNameDirty 与新建名草稿脏判定生效",
      capLogic.isModeNameDirty(false, "A", "A") === false && capLogic.isModeNameDirty(false, "B", "A") === true && capLogic.isModeNameDirty(true, "My", "X") === true && capLogic.isModeNameDirty(true, "", "X") === false && capLogic.shouldConfirmModeClose(true, false, 0, true) === true);

    const mp = await load("/electron/media-paths.ts");
    const driveRootOk = mp.isInside("D:\\videos\\a.mp4", "D:\\") && !mp.isInside("D:\\other\\a.mp4", "D:\\videos") && mp.isInside("/srv/media/a.mp4", "/") && !mp.isInside("../escape.mp4", process.cwd());
    check("B3-media-paths", "isInside 盘符根与文件系统根边界正确", driveRootOk);
    const mpProtoSrc = read("electron/media-protocol.ts");
    check("B3-media-paths", "isAllowed 传经 realpathSync 归一化的 normalized 给 isInside 而非原始 filePath",
      mpProtoSrc.includes("isInside(normalized, root)") && !mpProtoSrc.includes("isInside(filePath, root)"));

    const zhKeys = Object.keys((await load("/src/i18n/zh-CN.ts")).zhCN);
    const enKeys = Object.keys((await load("/src/i18n/en-US.ts")).enUS);
    check("B3-i18n-keys", "新增复数/合并/弹窗 key 中英文齐全且集合相等",
      zhKeys.length === enKeys.length && ["merge.mode.reason.tooFew", "library.missing.badge.one", "subtitle.stats.one", "jobs.error.copy"].every((k) => zhKeys.includes(k) && enKeys.includes(k)));

    const ipc = await load("/shared/ipc-contract.ts");
    const act = ipc.normalizePopoutAction({ kind: "restore-recovery", projectId: "pj1", stage: "clip", snapshot: { a: 1 } });
    const badAct = ipc.normalizePopoutAction({ kind: "restore-recovery", projectId: "" });
    check("B3-popout-action", "normalizePopoutAction 保留合法 restore-recovery 并拒绝空 projectId",
      act && act.kind === "restore-recovery" && act.projectId === "pj1" && act.stage === "clip" && badAct === null, act);

    const motionCss = read("src/styles/motion.css");
    const ctlCss = read("src/styles/controls.css");
    check("B3-css-motion", "reduced-motion 带 delay 归零、instant 类存在且无未用 wb-motion-* 类",
      motionCss.includes("animation-delay: 0.01ms !important") && motionCss.includes("transition-delay: 0.01ms !important") && ctlCss.includes(".wb-button--instant") && !motionCss.includes(".wb-motion-fade"));
    const shellIpcSrc = read("electron/shell-ipc.ts");
    const jobPs1 = read("electron/job-object.ps1");
    check("B3-electron-static", "job-object UTF-8 编码设置与 shell-ipc 单一 app.sound 广播落盘",
      jobPs1.includes("[Console]::OutputEncoding") && jobPs1.charCodeAt(0) === 0xFEFF && !shellIpcSrc.includes('broadcast("wb:sound"') && shellIpcSrc.includes('method === "clip.cover.frames"'));

    const jobsPanelSrc = read("src/panels/JobsPanel.tsx");
    const ctxMenuCss = read("src/styles/context-menu.css");
    check("Jobs-feedback-pinned", "JobsPanel 反馈条固定在滚动区 .wb-panel__body 之外，避免被长列表顶出视口",
      jobsPanelSrc.indexOf("{feedback.node}") > 0 &&
      jobsPanelSrc.indexOf("{feedback.node}") < jobsPanelSrc.indexOf('<div className="wb-panel__body">') &&
      ctxMenuCss.includes(".wb-panel > .wb-menu-feedback"));
  }
} finally {
  await server.close();
}

console.log("ok=" + ok + " red=" + red);
if (fails.length) {
  console.log(fails.join("\n"));
  process.exitCode = 1;
}
