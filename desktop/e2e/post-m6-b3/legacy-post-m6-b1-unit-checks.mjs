#!/usr/bin/env node
/**
 * e2e/post-m6-b1/unit-checks.mjs —— 批次 1 纯函数单测 + 静态契约检查（不起 Electron）。
 * ---------------------------------------------------------------------------
 * 覆盖（PostM6-B1-ds-kickoff.md §2 第 2 条）：
 *   1. assetKindLabel 全类型中文化（source/thumb/audio/subtitle/transcript/summary/
 *      export/proxy/danmaku/unknown）与未知/空值兜底，且输出不含 ASCII 英文；
 *   2. ScrubbyNumberInput：parseTypedValue 边界 + displayText 直输态契约
 *      （进入输入态写 value.toFixed(digits)，绝不把「跟随源片」写进 input.value）
 *      + ArrowUp/Down 同步 draft + 88px 宽度；
 *   3. CommandPalette：关闭按钮 DOM/i18n 契约（data-testid/palette.close/热区 24px）；
 *   4. check_css_classes.mjs：真实仓库 0 断链 + %TEMP% 夹具负向证明（注入未定义类必红）。
 *
 * 打包沿用 M4/M5/M6 的做法：vite 把 TSX 里导出的纯函数打成 ESM，产物落本目录 .out，
 * 跑完清理。退出码：0 = 全绿；1 = 有红；2 = 模块加载/环境失败。
 *
 * 唯一写者：qa-e2e-verifier。只读产品源码，不修改任何产品文件。
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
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

function cssBlock(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(escaped + "\\s*\\{([^}]*)\\}"));
  if (!match) throw new Error("CSS block not found: " + selector);
  return match[1];
}

/* ===================================================================== *
 * 打包：LibraryPage / ScrubbyNumberInput / i18n 纯逻辑 -> ESM
 * ===================================================================== */
const ENTRY_SOURCE = [
  'export * as library from "../../src/pages/LibraryPage.tsx";',
  'export * as scrubby from "../../src/components/ui/ScrubbyNumberInput.tsx";',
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
          external: ["react", "react-dom", "react/jsx-runtime", "lucide-react", /^@radix-ui\//, /^dockview/],
        },
      },
    });
  } finally {
    fs.rmSync(entryPath, { force: true });
  }
  return pathToFileURL(path.join(outDir, "logic.mjs")).href;
}

/* ===================================================================== *
 * 1. 素材类型全中文化
 * ===================================================================== */
const EXPECTED_ASSET_LABELS = {
  source: "源文件",
  thumb: "封面",
  audio: "音频",
  subtitle: "字幕",
  transcript: "转录稿",
  summary: "总结",
  export: "导出",
  proxy: "代理视频",
  danmaku: "弹幕",
  unknown: "未知",
};

function runAssetKind(library, zh, i18n) {
  const actual = Object.fromEntries(Object.keys(EXPECTED_ASSET_LABELS).map((kind) => [kind, library.assetKindLabel(kind)]));
  eq(actual, EXPECTED_ASSET_LABELS, "assetKindLabel full table");
  eq(zh.ASSET_KIND_LABELS, EXPECTED_ASSET_LABELS, "ASSET_KIND_LABELS table");
  for (const [kind, label] of Object.entries(EXPECTED_ASSET_LABELS)) {
    ok(typeof label === "string" && label.length > 0, "empty label for " + kind);
    ok(!/[A-Za-z]/.test(label), "ASCII letters leaked in " + kind + " => " + label);
  }
  eq(library.assetKindLabel("summary"), "总结", "summary label");
  eq(library.assetKindLabel("source"), "源文件", "source label");
  eq(library.assetKindLabel("nope"), "未知", "unknown fallback");
  eq(library.assetKindLabel(""), "未知", "empty fallback");
  eq(library.assetKindLabel(null), "未知", "null fallback");
  eq(library.assetKindLabel(undefined), "未知", "undefined fallback");
  ok(i18n.hasI18nKey("palette.close"), "palette.close must be an i18n key");
  return { detail: { labels: actual, unknownFallback: library.assetKindLabel("nope") } };
}

/* ===================================================================== *
 * 2. Scrubby：纯函数 + 源码契约 + CSS 宽度
 * ===================================================================== */
function runScrubby(scrubby) {
  const parse = scrubby.parseTypedValue;
  eq(parse("1280", 320, 7680), 1280, "plain int");
  eq(parse(" 1280 ", 320, 7680), 1280, "trimmed int");
  eq(parse("1920.5", 320, 7680), 1920.5, "decimal");
  eq(parse("", 0, 100), null, "empty");
  eq(parse("   ", 0, 100), null, "spaces");
  eq(parse("abc", 0, 100), null, "letters");
  eq(parse("12px", 0, 100), null, "unit suffix");
  eq(parse("1e3", 0, 100), null, "scientific notation rejected");
  eq(parse(".", 0, 100), null, "lone dot");
  eq(parse("-5", 0, 100), 0, "clamped to min");
  eq(parse("99999", 0, 100), 100, "clamped to max");
  eq(parse("+42", 0, 100), 42, "plus sign");

  const source = readSource("src/components/ui/ScrubbyNumberInput.tsx");
  ok(source.includes("const initial = value.toFixed(digits);"), "typing mode must initialize numeric text");
  ok(source.includes("setDraft(initial);"), "typing mode must setDraft(initial)");
  ok(source.includes("typingInitialRef.current = initial;"), "typing mode must remember initial text");
  ok(!source.includes("setDraft(display)"), "must never write displayText into draft");
  ok(source.includes("const next = normalize(base + direction * step * multiplier);"), "arrow branch computes next value");
  ok(source.includes("setDraft(next.toFixed(digits));"), "arrow branch must sync draft text");
  ok(source.includes("draft.trim() !== typingInitialRef.current.trim()"), "unchanged typing must not commit");
  ok(source.includes("parseTypedValue(draft, min, max) ?? value"), "arrow base falls back to current value");

  const css = readSource("src/styles/m4.css");
  const valueBlock = cssBlock(css, ".wb-scrubby__value");
  const inputBlock = cssBlock(css, ".wb-scrubby__input");
  ok(/min-width:\s*88px/.test(valueBlock) && /width:\s*88px/.test(valueBlock), "value width must be 88px");
  ok(/min-width:\s*88px/.test(inputBlock) && /width:\s*88px/.test(inputBlock), "input width must be 88px");

  return { detail: { parseCases: 12, valueRule: valueBlock.trim().replace(/\s+/g, " ").slice(0, 120) } };
}

/* ===================================================================== *
 * 3. CommandPalette 关闭按钮 + i18n
 * ===================================================================== */
function runPalette(zh, i18n) {
  const source = readSource("src/components/CommandPalette.tsx");
  const required = [
    'data-testid="palette-close"',
    'className="wb-palette__close"',
    'type="button"',
    'onClick={() => onOpenChange(false)}',
    'aria-label={t("palette.close")}',
    'title={t("palette.close")}',
    'icon={X}',
    'size={14}',
  ];
  const missing = required.filter((token) => !source.includes(token));
  if (missing.length) throw new Error("CommandPalette missing tokens: " + JSON.stringify(missing));
  eq(zh.zhCN["palette.close"], "关闭命令面板", "zh-CN palette.close");
  ok(i18n.hasI18nKey("palette.close"), "hasI18nKey(palette.close)");
  const css = readSource("src/styles/m4.css");
  const block = cssBlock(css, ".wb-palette__close");
  ok(/width:\s*24px/.test(block) && /height:\s*24px/.test(block), "close hit area must be 24x24");
  ok(/min-width:\s*24px/.test(block) && /min-height:\s*24px/.test(block), "close min hit area must be 24x24");
  ok(/cursor:\s*var\(--cursor-pointer\)/.test(block), "close cursor token");
  return { detail: { tokens: required.length, rule: block.trim().replace(/\s+/g, " ").slice(0, 150) } };
}

/* ===================================================================== *
 * 4. CSS 静态断链门禁：真实仓库 + 负向夹具
 * ===================================================================== */
function runCssGate() {
  const script = path.join(here, "check_css_classes.mjs");
  const real = spawnSync(process.execPath, [script], { cwd: desktop, encoding: "utf8", timeout: 120000 });
  const realOut = String(real.stdout || "") + String(real.stderr || "");
  ok(real.status === 0, "real repo gate must exit 0, got " + real.status + " :: " + realOut.slice(0, 400));
  ok(/missing=0/.test(realOut), "real repo gate must print missing=0");

  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "b1-css-teeth-"));
  const pages = path.join(fixtureRoot, "src", "pages");
  const styles = path.join(fixtureRoot, "src", "styles");
  fs.mkdirSync(pages, { recursive: true });
  fs.mkdirSync(styles, { recursive: true });
  fs.writeFileSync(path.join(styles, "base.css"), ".wb-page { color: red; }\n", "utf8");
  fs.writeFileSync(path.join(pages, "Probe.tsx"), '<div className="wb-page ghost-class" />\n', "utf8");
  const red = spawnSync(process.execPath, [script, "--root", fixtureRoot], { cwd: desktop, encoding: "utf8", timeout: 120000 });
  const redOut = String(red.stdout || "") + String(red.stderr || "");
  ok(red.status === 1, "injected undefined class must exit 1, got " + red.status);
  ok(/MISSING \.ghost-class/.test(redOut), "injected undefined class must be named");

  fs.writeFileSync(path.join(styles, "base.css"), ".wb-page { color: red; }\n.ghost-class { color: blue; }\n", "utf8");
  const green = spawnSync(process.execPath, [script, "--root", fixtureRoot], { cwd: desktop, encoding: "utf8", timeout: 120000 });
  ok(green.status === 0, "control fixture must exit 0 after defining the class, got " + green.status);
  fs.rmSync(fixtureRoot, { recursive: true, force: true });

  return { detail: { real: realOut.split("\n").filter(Boolean).slice(-3).join(" | "), teeth: "ghost-class -> EXIT 1; defined -> EXIT 0" } };
}

/* ===================================================================== *
 * main
 * ===================================================================== */
async function main() {
  const startedAt = new Date().toISOString();
  let exitCode = 0;
  try {
    const href = await bundleLogic();
    const logic = await import(href);
    await check("1-asset-kind", "assetKindLabel 全类型中文化 + 未知兜底", () => runAssetKind(logic.library, logic.zh, logic.i18n));
    await check("2-scrubby", "parseTypedValue 边界 + displayText 直输/上下键契约 + 88px", () => runScrubby(logic.scrubby));
    await check("3-command-palette", "palette-close 存在性 + palette.close i18n + 24px 热区", () => runPalette(logic.zh, logic.i18n));
    await check("4-css-gate", "check_css_classes 真实仓库 0 断链 + 注入未定义类必红", () => runCssGate());
  } catch (error) {
    console.error("[fatal] " + String(error && error.stack ? error.stack : error));
    exitCode = 2;
  }

  const failed = checks.filter((entry) => !entry.pass);
  if (failed.length > 0 && exitCode === 0) exitCode = 1;
  const verdict = exitCode === 0 ? "PASS" : exitCode === 2 ? "BLOCKED" : "FAIL";
  const result = { generated_at: startedAt, verdict, exit_code: exitCode, checks, ok: checks.length - failed.length, red: failed.length };
  fs.writeFileSync(path.join(evidenceDir, "unit-checks-b1.json"), JSON.stringify(result, null, 2), "utf8");
  console.log("");
  console.log("ok=" + result.ok + " red=" + result.red + " total=" + checks.length);
  for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  console.log("[post-m6-b1-unit] VERDICT " + verdict);
  fs.rmSync(path.join(here, ".out"), { recursive: true, force: true });
  process.exit(exitCode);
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exit(2);
});
