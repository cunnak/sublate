#!/usr/bin/env node
/**
 * e2e/post-m6-b2/unit-checks.mjs —— 批次 2 纯函数单测 + 静态契约检查（不起 Electron）。
 * ---------------------------------------------------------------------------
 * 覆盖 PostM6-B2-ds-kickoff.md §2.2 的前端部分：
 *   1. 安全 Markdown 渲染器：HTML 注入只当文本，不产生 img/script/iframe；
 *   2. 双段 Token 统计格式化：单版与全版本累计的千分位/时长/缺省破折号；
 *   3. 六阶段定义与 #/publish 兼容跳转：STAGES/ACTIVE_STAGE_KEYS 各 6 项、
 *      publish 归一化为 summary、旧路由落总结台发布视图；
 *   4. 自动弹幕状态投影：页面无手动 textarea、有状态条/开关、summary.start 带 use_danmaku；
 *   5. 只读版本切换/恢复、发布面板内嵌、轻量 Radix 选择器、自动刷新监听等静态契约。
 *
 * 打包沿用 M4/M5/M6/B1 的做法：vite 把 TS/TSX 导出的纯函数打成 ESM，产物落本目录 .out，跑完清理。
 * 退出码：0 = 全绿；1 = 有红；2 = 模块加载/环境失败。
 *
 * 唯一写者：qa-e2e-verifier。只读产品源码，不修改任何产品文件。
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const evidenceDir = path.join(desktop, "tests", "evidence", "PostM6-B3", "legacy");
fs.mkdirSync(evidenceDir, { recursive: true });

const checks = [];

async function check(group, name, fn) {
  let pass = false;
  let detail;
  try {
    const result = await fn();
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

function readSource(relative) {
  return fs.readFileSync(path.join(desktop, relative), "utf8");
}

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s\/\/.*$/gm, "");
}

function countMatches(text, pattern) {
  return (text.match(pattern) || []).length;
}

/* ===================================================================== *
 * 打包：六阶段 / #publish 兼容 / Markdown / Token 卡 / i18n
 * ===================================================================== */
const ENTRY_SOURCE = [
  'export * as stages from "../../src/workspace/stages.ts";',
  'export * as ipc from "../../shared/ipc-contract.ts";',
  'export * as drop from "../../src/components/drop-intake.ts";',
  'export * as engine from "../../src/keymap/engine.ts";',
  'export * as presets from "../../src/keymap/presets.ts";',
  'export * as markdown from "../../src/pages/SummaryMarkdown.tsx";',
  'export * as usage from "../../src/pages/SummaryUsageCard.tsx";',
  'export * as i18n from "../../src/i18n/index.ts";',
  'export * as zh from "../../src/i18n/zh-CN.ts";',
].join("\n");

async function bundleLogic() {
  const { build } = await import("vite");
  const outDir = path.join(here, ".out");
  const entryPath = path.join(here, ".entry.ts");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.writeFileSync(entryPath, ENTRY_SOURCE, "utf8");
  try {
    await build({
      configFile: false,
      logLevel: "silent",
      root: desktop,
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        target: "es2022",
        lib: { entry: entryPath, formats: ["es"], fileName: () => "logic.mjs" },
        rollupOptions: {
          external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime", "lucide-react", /^@radix-ui\//, /^dockview/],
        },
      },
    });
  } finally {
    fs.rmSync(entryPath, { force: true });
  }
  return pathToFileURL(path.join(outDir, "logic.mjs")).href;
}

const EXPECTED_STAGES = ["capture", "library", "subtitle", "summary", "clip", "merge"];

async function main() {
  let logic;
  try {
    const href = await bundleLogic();
    logic = await import(href);
  } catch (error) {
    console.error("[fatal] bundle/import failed: " + String(error && error.stack ? error.stack : error));
    process.exitCode = 2;
    return;
  }

  /* 1. 六阶段定义 + #/publish 兼容 */
  await check("six-stage", "STAGES/ACTIVE_STAGE_KEYS 都是六项且无 publish，publish 归一化为 summary", () => {
    const keys = logic.stages.STAGES.map((item) => item.key);
    eq(keys, EXPECTED_STAGES, "STAGES keys");
    eq(logic.stages.STAGE_KEYS, EXPECTED_STAGES, "STAGE_KEYS");
    eq(logic.ipc.ACTIVE_STAGE_KEYS, EXPECTED_STAGES, "ipc ACTIVE_STAGE_KEYS");
    eq(logic.ipc.normalizeStageKey("publish"), "summary", "normalizeStageKey publish");
    eq(logic.ipc.normalizeStageKey("summary"), "summary", "normalizeStageKey summary");
    eq(logic.ipc.normalizeStageKey("bogus"), "capture", "normalizeStageKey fallback");
    ok(!logic.stages.STAGES.some((item) => item.key === "publish"), "STAGES 不得再含 publish");
    return { detail: { keys } };
  });

  await check("six-stage", "#/publish 旧链接落 summary 且打开 publish 视图；#/summary 保持草稿视图", () => {
    eq(logic.stages.readStageRoute("#/publish"), { stage: "summary", summaryView: "publish" }, "readStageRoute #/publish");
    eq(logic.stages.readStageFromHash("#/publish"), "summary", "readStageFromHash #/publish");
    const summaryRoute = logic.stages.readStageRoute("#/summary");
    eq(summaryRoute.stage, "summary", "readStageRoute #/summary stage");
    ok(!summaryRoute.summaryView, "普通 summary 路由不得强制 publish 视图");
    return { detail: { publish: logic.stages.readStageRoute("#/publish") } };
  });

  await check("six-stage", "拖拽接受表 / 快捷键作用域同步收口，历史 publish 不落 timeline", () => {
    for (const stage of EXPECTED_STAGES) ok(logic.drop.stageAcceptsDrop(stage), "active stage " + stage + " 必须接受拖拽");
    eq(logic.drop.stageAcceptsDrop("publish"), false, "publish 不再是独立投放阶段");
    eq(logic.presets.findCommand("workspace.7"), undefined, "workspace.7 必须移除");
    eq(logic.presets.findCommand("workspace.6")?.scope, "workspace", "workspace.6 必须保留");
    ok(logic.engine.scopesForStage("summary").indexOf("timeline") < 0, "总结台不得落 timeline");
    ok(logic.engine.scopesForStage("publish").indexOf("timeline") < 0, "历史 publish 键不得落 timeline");
    return true;
  });

  /* 2. 安全 Markdown */
  await check("markdown", "HTML 注入被转义成文本，不产生 img/script/iframe 节点", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const evil = [
      "# 标题",
      "",
      "<img src=x onerror=\"window.__b2Xss=1\">",
      "<script>window.__b2Xss=2</script>",
      "**加粗** 与 \`代码\`",
      "",
      "- 一",
      "- 二",
    ].join("\n");
    const html = renderToStaticMarkup(React.createElement(logic.markdown.SummaryMarkdown, { text: evil }));
    ok(!/<img[\s>]/i.test(html), "不得渲染出 img 标签");
    ok(!/<script[\s>]/i.test(html), "不得渲染出 script 标签");
    ok(!/<iframe[\s>]/i.test(html), "不得渲染出 iframe 标签");
    ok(html.includes("&lt;img"), "img 必须以文本形式转义");
    ok(html.includes("&lt;script"), "script 必须以文本形式转义");
    ok(html.includes("<h1>"), "Markdown 标题仍要渲染");
    ok(html.includes("<strong>加粗</strong>"), "Markdown 加粗仍要渲染");
    ok(html.includes("<ul>"), "Markdown 列表仍要渲染");
    return { detail: { escaped: true } };
  });

  await check("markdown", "实现层不使用 dangerouslySetInnerHTML，也不引入第三方 markdown 渲染器", () => {
    const source = stripComments(readSource("src/pages/SummaryMarkdown.tsx"));
    eq(countMatches(source, /dangerouslySetInnerHTML/g), 0, "dangerouslySetInnerHTML");
    ok(!/from\s+["'](?:marked|markdown-it|remark|rehype)/.test(source), "不得引第三方 markdown 渲染器");
    ok(source.includes("data-testid=\"summary-content\""), "必须保留 summary-content 测试锚点");
    return true;
  });

  /* 3. 双段 Token 格式化 */
  await check("usage", "单版与全版本累计各渲染一行指标，千分位/时长/缺省值正确", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const summary = {
      model: "stub-summary",
      usage: { calls: 2, prompt_tokens: 1234, completion_tokens: 567, total_tokens: 1801, seconds: 65, chunks: 3 },
    };
    const totals = { versions: 2, calls: 4, prompt_tokens: 2468, completion_tokens: 1134, total_tokens: 3602, seconds: 130 };
    const html = renderToStaticMarkup(React.createElement(logic.usage.SummaryUsageCard, { summary, totals, version: 2 }));
    ok(html.includes("1,234"), "单版输入必须千分位");
    ok(html.includes("567"), "单版输出");
    ok(html.includes("1,801"), "单版总 tokens 必须千分位");
    ok(html.includes("01:05"), "65 秒必须格式化为 01:05");
    ok(html.includes("3,602"), "累计总 tokens 必须千分位");
    ok(html.includes("02:10"), "累计 130 秒必须格式化为 02:10");
    ok(html.includes("2"), "累计版本数必须显示");
    ok(!html.includes("NaN"), "不得出现 NaN");
    return { detail: { groups: ["current", "total"] } };
  });

  await check("usage", "缺字段显示破折号而不是 0、也不显示 NaN", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const html = renderToStaticMarkup(React.createElement(logic.usage.SummaryUsageCard, { summary: { model: "" }, totals: {}, version: null }));
    ok(html.includes("—"), "缺省必须显示破折号");
    ok(!html.includes("NaN"), "缺省不得显示 NaN");
    ok(!html.includes("undefined"), "缺省不得显示 undefined");
    return true;
  });

  /* 4. 自动弹幕状态投影（静态契约 + i18n） */
  await check("danmaku", "总结页无手动弹幕 textarea，状态条/开关/提示齐备", () => {
    const source = stripComments(readSource("src/pages/SummaryPage.tsx"));
    eq(countMatches(source, /<textarea\b/g), 0, "SummaryPage 不得含 textarea");
    ok(!source.includes("summary-danmaku-input"), "不得留手动弹幕输入框锚点");
    ok(source.includes("summary-danmaku-status"), "必须有自动弹幕状态条");
    ok(source.includes("summary-danmaku-toggle"), "必须有自动弹幕开关");
    ok(source.includes("summary-danmaku-note"), "必须有状态说明");
    ok(source.includes("use_danmaku"), "summary.start 必须支持 use_danmaku");
    ok(/\.danmaku\b/.test(source), "必须读取 summary.get 的 danmaku 投影");
    return true;
  });

  await check("danmaku", "自动弹幕状态的计算口径：available/cached 决定可用，enabled 跟随开关", () => {
    const source = stripComments(readSource("src/pages/SummaryPage.tsx"));
    ok(/danmakuAvailable/.test(source) && /danmakuStatus\.available/.test(source), "必须读 available");
    ok(/summaryData\.danmaku/.test(source), "必须读 summary.get 的 danmaku 投影");
    ok(/danmakuStatus\.enabled/.test(source), "必须读 enabled");
    ok(/danmakuStatus\.note|danmakuNote/.test(source), "必须读 note");
    ok(!/danmakuStatus\.count|danmakuCount/.test(source), "F4 收口：不得重复读取/展示 count");
    return true;
  });

  /* 5. 版本只读切换 + 恢复 */
  await check("versions", "版本列表有 current/viewing 标记，历史态显示恢复按钮，且 summary.get 传 summary_id", () => {
    const source = stripComments(readSource("src/pages/SummaryPage.tsx"));
    ok(source.includes("data-current"), "版本项必须有 data-current");
    ok(source.includes("data-viewing"), "版本项必须有 data-viewing");
    ok(source.includes("summary-history-banner"), "历史态必须有 banner");
    ok(source.includes("summary-restore"), "历史态必须有恢复按钮");
    ok(source.includes("summary-history-back"), "历史态必须有返回当前版按钮");
    ok(/summary_id\s*:\s*viewSummaryId/.test(source) || /summary_id\s*:\s*selectedSummaryId/.test(source), "summary.get 必须传选中的 summary_id");
    return true;
  });

  await check("versions", "恢复调用 summary.restore 并只刷新数据，不写当前版之外的字段", () => {
    const source = stripComments(readSource("src/pages/SummaryPage.tsx"));
    ok(source.includes("summary.restore"), "必须调用 summary.restore");
    ok(/summary\.restore[\s\S]{0,120}?summary_id/.test(source), "恢复参数必须带 summary_id");
    return true;
  });

  /* 6. 发布面板内嵌 */
  await check("publish", "总结台内嵌完整发布面板（含项目总结与轻量总结），旧 #/publish 不再渲染独立页面壳", () => {
    const summary = stripComments(readSource("src/pages/SummaryPage.tsx"));
    ok(summary.includes("SummaryPublishPanel"), "总结页必须引用 SummaryPublishPanel");
    ok(summary.includes("summary-view-publish"), "项目总结必须有发布视图切换");
    ok(summary.includes("summary-light-view-publish"), "轻量总结必须有发布视图切换");
    ok(countMatches(summary, /<SummaryPublishPanel\b/g) >= 2, "项目总结与轻量总结都必须挂载 SummaryPublishPanel");
    const publish = stripComments(readSource("src/pages/PublishPage.tsx"));
    for (const testId of [
      "publish-title",
      "publish-content",
      "publish-gates",
      "publish-confirm",
      "publish-submit",
      "publish-save",
      "publish-drafts",
      "publish-records",
    ]) {
      ok(publish.includes(testId), "发布面板缺少 " + testId);
    }
    ok(!summary.includes("<PublishPage"), "总结页不得再嵌独立 PublishPage 壳");
    return true;
  });

  /* 7. 轻量总结 Radix 选择器 */
  await check("light", "轻量总结用 Radix Select 提供角色/模型/字幕轨，并保留一键提取按钮", () => {
    const source = stripComments(readSource("src/pages/SummaryPage.tsx"));
    ok(source.includes("summary-light-role"), "缺角色选择 trigger");
    ok(source.includes("summary-light-model"), "缺模型选择 trigger");
    ok(source.includes("summary-light-track"), "缺字幕轨选择 trigger");
    ok(/tracks\.length\s*>\s*0/.test(source), "字幕轨必须仅在多轨时显示");
    ok(source.includes("summary-light-start"), "缺一键提取并总结按钮");
    ok(source.includes("summary.light.prepare"), "一键流程必须先 prepare");
    ok(source.includes("summary.start"), "一键流程必须触发 summary.start");
    eq(countMatches(source, /<select\b/g), 0, "轻量总结不得用原生 select");
    return true;
  });

  await check("light", "输入行 32px 高度由 control token 驱动，参数行底边对齐", () => {
    const css = fs.readFileSync(path.join(desktop, "src", "styles", "business-pages.css"), "utf8");
    const tokens = fs.readFileSync(path.join(desktop, "src", "styles", "tokens.css"), "utf8");
    ok(/--control-h:\s*32px/.test(tokens), "control-h 必须是 32px");
    const row = /\.wb-light-row\s*\{([^}]*)\}/.exec(css);
    ok(row && /align-items:\s*flex-end/.test(row[1]), "输入行必须底边对齐");
    const input = /\.wb-light-row__input\s*\{([^}]*)\}/.exec(css);
    ok(input && /height:\s*var\(--control-h\)/.test(input[1]), "输入框必须用 control-h");
    const params = /\.wb-light-params\s*\{([^}]*)\}/.exec(css);
    ok(params && /align-items:\s*flex-end/.test(params[1]), "参数行必须底边对齐");
    return true;
  });

  /* 8. 自动刷新 */
  await check("refresh", "总结页监听 job.finished 并轮询当前 job，而不仅手动刷新", () => {
    const source = stripComments(readSource("src/pages/SummaryPage.tsx"));
    ok(/job\.finished/.test(source), "必须监听 job.finished");
    ok(/TERMINAL_JOB_STATUSES/.test(source) || /job\.get/.test(source), "必须有 job 终态轮询");
    ok(/summary\.run/.test(source), "必须识别 summary.run 任务");
    ok(/activeJob\??\.id/.test(source), "必须记录当前 job id");
    return true;
  });

  /* 9. i18n */
  await check("i18n", "新增文案全部有 zh-CN 键，不裸写中文", () => {
    const zh = logic.zh;
    for (const key of [
      "summary.danmaku.title",
      "summary.danmaku.toggle",
      "summary.danmaku.statusFallback",
      "summary.history.banner",
      "summary.history.restore",
      "summary.history.back",
      "summary.usage.title",
      "summary.usage.current",
      "summary.usage.total",
      "summary.light.role",
      "summary.light.model",
      "summary.light.trackLabel",
      "summary.light.extractStart",
    ]) {
      ok(logic.i18n.hasI18nKey(key), "缺少 i18n key: " + key);
    }
    for (const removed of ["summary.danmaku.auto", "summary.danmaku.count"]) {
      ok(!logic.i18n.hasI18nKey(removed), "F4 已删除文案不得回流: " + removed);
    }
    return true;
  });

  /* 10. 皮肤与视口 */
  await check("visual", "六阶段顶栏与总结台双栏在三种皮肤变量下都有定义", () => {
    const css = fs.readFileSync(path.join(desktop, "src", "styles", "business-pages.css"), "utf8");
    ok(/\.wb-summary-grid/.test(css), "缺总结双栏布局");
    ok(/\.wb-usage/.test(css), "缺双段用量卡布局");
    const themes = fs.readFileSync(path.join(desktop, "src", "styles", "tokens.css"), "utf8");
    for (const skin of ["studio", "ark", "exhibition"]) ok(themes.includes("data-skin=\"" + skin + "\""), "缺少皮肤 " + skin);
    return true;
  });

  const failed = checks.filter((item) => !item.pass);
  console.log("");
  console.log("[summary] " + (checks.length - failed.length) + " ok, " + failed.length + " red, " + checks.length + " total");
  for (const item of failed) console.log("  RED " + item.group + " :: " + item.name + (item.detail ? " :: " + item.detail : ""));

  fs.writeFileSync(path.join(evidenceDir, "unit-checks-b2.json"), JSON.stringify({
    batch: "PostM6-B2",
    generatedAt: new Date().toISOString(),
    node: process.version,
    verdict: failed.length === 0 ? "pass" : "fail",
    totals: { checks: checks.length, passed: checks.length - failed.length, failed: failed.length },
    checks,
  }, null, 2) + "\n", "utf8");

  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
