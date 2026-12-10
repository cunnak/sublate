#!/usr/bin/env node
/**
 * css-audit.mjs —— 批次 4 · t7 CSS 类名欠账审计（成员 C 单写者）
 * ---------------------------------------------------------------------------
 * 为什么单独一支：t7 的验收里有两条在真窗里量（1440×900 / 1100×720 零横向滚动），
 * 而真窗在本机被沙箱挡住（mojo 命名管道 0x5）。这里把**能静态量到的**部分
 * 全部落成可复跑读数：类名欠账、CSS 变量闭环、断点覆盖、固定宽度风险。
 * 真窗那两条由 e2e/parity-b4/run.mjs 的 R 组负责，本脚本不冒充截图证据。
 *
 * 用法：cd desktop && node e2e/parity-b4/css-audit.mjs
 * 退出码：0 = 零新增欠账；1 = 有基线外欠账。
 */
import fs from "node:fs";
import path from "node:path";

// 允许指向临时副本，双向证明时不必改产品文件
const SRC = process.env.CSS_AUDIT_SRC ? path.resolve(process.env.CSS_AUDIT_SRC) : path.resolve("src");
const OUT = process.env.CSS_AUDIT_SRC
  ? path.resolve("e2e/parity-b4/.css-scratch-audit.json")
  : path.resolve("e2e/parity-b4/evidence/css-audit.json");

/** 批次 4 之前就存在的 5 个历史欠账，与 unit-checks.mjs 的 CSS_MISSING_BASELINE 同源。 */
const BASELINE = ["facts", "facts--backend", "input", "wb-queue__stage", "wb-timeline__clear-range"];

/** 批次 4 由成员 A / B 交付的 tsx 文件（欠账只算这些）。 */
const BATCH4_TSX = (process.env.CSS_AUDIT_SRC ? [] : [
  "src/pages/settings/styles/StyleFieldRows.tsx",
  "src/pages/settings/styles/StylePreviewCanvas.tsx",
  "src/pages/settings/styles/StylesEditor.tsx",
  "src/pages/settings/styles/SubtitleStyleSection.tsx",
  "src/pages/settings/SubtitleSettingsSection.tsx",
  "src/pages/settings/AsrSettingsSection.tsx",
  "src/pages/settings/LlmAdvancedSection.tsx",
  "src/pages/settings/DownloadAdvancedSection.tsx",
  "src/pages/settings/StorageRetentionSection.tsx",
  "src/pages/settings/DiagnosticsLogsSection.tsx",
  "src/components/LlmProviderToolkit.tsx",
  "src/components/AsrModelManager.tsx",
  "src/pages/settings/SettingsPage.tsx",
  "src/pages/subtitle/SubtitleExportSection.tsx",
]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const relOf = (p) => path.relative(process.cwd(), p).replace(/\\/g, "/");
const files = walk(SRC);

/* ---------- 1) 类名欠账 ---------- */
const defined = new Set();
for (const f of files.filter((f) => f.endsWith(".css"))) {
  const css = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ");
  for (const m of css.matchAll(/\.([A-Za-z_][-\w]*)/g)) defined.add(m[1]);
}

const DQ = '"', SQ = "'", BT = "`";
const LIT = new RegExp(DQ + "([^" + DQ + "]*)" + DQ + "|'([^']*)'|" + BT + "([^" + BT + "]*)" + BT, "g");
const CMP = new RegExp("[=!]==?\\s*(" + DQ + "[^" + DQ + "]*" + DQ + "|'[^']*'|" + BT + "[^" + BT + "]*" + BT + ")", "g");

function tokensOf(text) {
  const out = new Set();
  for (const m of text.matchAll(/className\s*=\s*/g)) {
    const s = m.index + m[0].length;
    const ch = text[s];
    let expr = "";
    if (ch === DQ || ch === SQ) {
      let i = s + 1;
      while (i < text.length && text[i] !== ch) { if (text[i] === "\\") i += 1; i += 1; }
      expr = text.slice(s, i + 1);
    } else if (ch === "{") {
      let d = 0, i = s;
      for (; i < text.length; i += 1) {
        if (text[i] === "{") d += 1;
        else if (text[i] === "}") { d -= 1; if (d === 0) break; }
      }
      expr = text.slice(s + 1, i);
    } else continue;
    const cleaned = expr.replace(CMP, " ");
    for (const mm of cleaned.matchAll(LIT)) {
      const v = mm[1] ?? mm[2] ?? mm[3];
      if (v === undefined || v.includes("$")) continue;
      for (const t of v.split(/\s+/)) if (t) out.add(t);
    }
  }
  return out;
}

const allTokens = new Map();
for (const f of files.filter((f) => f.endsWith(".tsx"))) {
  for (const t of tokensOf(fs.readFileSync(f, "utf8"))) {
    if (!allTokens.has(t)) allTokens.set(t, new Set());
    allTokens.get(t).add(relOf(f));
  }
}
const missing = [...allTokens.keys()].filter((t) => !defined.has(t)).sort();
const missingOutsideBaseline = missing.filter((t) => !BASELINE.includes(t));

const batch4Tokens = new Set();
for (const rel of BATCH4_TSX) {
  const p = path.join(process.cwd(), rel);
  if (!fs.existsSync(p)) continue;
  for (const t of tokensOf(fs.readFileSync(p, "utf8"))) batch4Tokens.add(t);
}
const batch4Missing = [...batch4Tokens].filter((t) => !defined.has(t)).sort();

/* ---------- 2) CSS 变量闭环 ---------- */
const varsDefined = new Set();
for (const f of files.filter((f) => f.endsWith(".css"))) {
  const css = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ");
  for (const m of css.matchAll(/(--[a-z0-9-]+)\s*:/g)) varsDefined.add(m[1]);
}
/** Radix 在运行时往元素上写这五个变量，静态查不到定义是正常的。 */
const RADIX_VARS = new Set([
  "--radix-context-menu-content-transform-origin",
  "--radix-popover-content-transform-origin",
  "--radix-select-content-available-height",
  "--radix-select-content-transform-origin",
  "--radix-select-trigger-width",
]);
const varsUsed = new Set();
for (const f of files.filter((f) => f.endsWith(".css"))) {
  const css = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ");
  for (const m of css.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) varsUsed.add(m[1]);
}
const varsUndefined = [...varsUsed].filter((v) => !varsDefined.has(v) && !RADIX_VARS.has(v)).sort();

/* ---------- 3) 断点覆盖与固定宽度风险 ---------- */
const BREAKPOINT_CSS = [
  "src/pages/settings/styles/sub-style.css",
  "src/styles/business-pages.css",
];
const breakpoints = {};
const wideFixed = [];
for (const rel of BREAKPOINT_CSS) {
  const p = path.join(SRC, rel.replace(/^src\//, ""));
  if (!fs.existsSync(p)) continue;
  const lines = fs.readFileSync(p, "utf8").split("\n");
  breakpoints[rel] = [...new Set([...fs.readFileSync(p, "utf8").matchAll(/@media\s*\(max-width:\s*(\d+)px\)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
  let sel = "";
  lines.forEach((line, i) => {
    if (/\{\s*$/.test(line)) sel = line.trim();
    if (/@media/.test(line)) return;
    for (const m of line.matchAll(/^\s*(width|min-width)\s*:\s*(\d{3,})px/g)) {
      if (Number(m[2]) >= 360) wideFixed.push({ file: rel, line: i + 1, selector: sel.slice(0, 60), decl: line.trim() });
    }
    if (/\b100vw\b/.test(line)) wideFixed.push({ file: rel, line: i + 1, selector: sel.slice(0, 60), decl: line.trim() });
  });
}

/* ---------- 4) 颜色零硬编码（与 scripts/check_colors.py 同口径的粗筛） ---------- */
const HEX = /(?<![0-9A-Za-z_-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/;
const FUNC = /\b(?:rgba?|hsla?)\s*\(/;
/** 剥注释：整块注释（含跨行）与行尾 // 都算注释。注释里写「不许出现 #RRGGBB」是解释，
 *  不是违规 —— 这正是 scripts/check_colors.py 的口径，粗筛必须同口径，否则会把护栏判成事故。 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ").replace(/([^:])\/\/.*$/gm, "$1");
}
const hardColors = [];
for (const f of files.filter((f) => /\.(css|ts|tsx)$/.test(f))) {
  const rel = relOf(f);
  if (rel.endsWith("styles/tokens.css")) continue;
  const raw = fs.readFileSync(f, "utf8");
  // 保留行号：剥注释时把块注释替换成等量换行
  const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  stripped.split("\n").forEach((line, i) => {
    const noLineComment = line.replace(/\/\/.*$/, "");
    if (HEX.test(noLineComment) || FUNC.test(noLineComment)) {
      hardColors.push({ file: rel, line: i + 1, text: raw.split("\n")[i].trim().slice(0, 100) });
    }
  });
}

/* ---------- 输出 ---------- */
const report = {
  generated_by: "e2e/parity-b4/css-audit.mjs",
  classNameTokens: allTokens.size,
  classesDefined: defined.size,
  missing,
  missingBaseline: BASELINE,
  missingOutsideBaseline,
  batch4: { files: BATCH4_TSX.length, tokens: batch4Tokens.size, missing: batch4Missing },
  cssVars: { defined: varsDefined.size, used: varsUsed.size, undefined: varsUndefined, radixRuntimeExempt: [...RADIX_VARS] },
  breakpoints,
  wideFixedDeclarations: wideFixed,
  hardColors,
  verdict: missingOutsideBaseline.length === 0 && batch4Missing.length === 0 && hardColors.length === 0 ? "PASS" : "FAIL",
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n", "utf8");

console.log("CSS_TOKENS=" + allTokens.size + " CSS_DEFINED=" + defined.size);
console.log("CSS_MISSING=" + missing.length + " (baseline " + BASELINE.length + ") OUTSIDE_BASELINE=" + missingOutsideBaseline.length);
console.log("CSS_BATCH4_TOKENS=" + batch4Tokens.size + " BATCH4_MISSING=" + batch4Missing.length);
console.log("CSS_VARS defined=" + varsDefined.size + " used=" + varsUsed.size + " undefined=" + varsUndefined.length);
console.log("CSS_BREAKPOINTS=" + JSON.stringify(breakpoints));
console.log("CSS_WIDE_FIXED=" + wideFixed.length + " CSS_HARD_COLORS=" + hardColors.length);
if (report.verdict === "PASS") {
  console.log("CSS_VERDICT PASS");
  console.log("EVIDENCE=" + path.relative(process.cwd(), OUT).replace(/\\/g, "/"));
  process.exit(0);
}
console.log("CSS_VERDICT FAIL");
for (const t of missingOutsideBaseline) console.log("  - 基线外欠账 " + t);
for (const t of batch4Missing) console.log("  - 批次 4 欠账 " + t);
for (const h of hardColors.slice(0, 10)) console.log("  - 硬编码颜色 " + h.file + ":" + h.line);
process.exit(1);
