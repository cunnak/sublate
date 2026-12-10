#!/usr/bin/env node
/**
 * parity-b5/css-audit.mjs —— 批次 5 CSS 审计（成员 C 单写者）
 * ---------------------------------------------------------------------------
 * b4 那支审的是"类名欠账 + 变量闭环 + 断点 + 硬编码色"的**全仓**面。批次 5 只加了
 * 一段（business-pages.css 末尾的 36 个 wb- 类），全仓重扫看不出这一段有没有守规矩，
 * 所以这支专门盯**新增段**，并把能静态量到的读数全部落成可复跑数字：
 *
 *   1) 合同里的 36 个类名，逐个在 src/styles/*.css 里真有定义（缺一个即红）；
 *   2) 新增段（标记行 "批次 5 · #12 总结台 / #13 发布台" 之后到文件尾）里用到的
 *      每一个 var(--x)，都能在 tokens.css 里找到定义 —— 只用 tokens 变量，不许
 *      引用没定义的自造变量（那会静默退化成浏览器默认值）；
 *   3) 新增段零硬编码颜色（#HEX / rgb() / rgba() / hsl()），与 scripts/check_colors.py 同口径：
 *      **先剥注释**，注释里写「不许出现 #RRGGBB」是解释不是违规；
 *   4) 新增段零 px 硬宽度（>= 360px 的 width/min-width 与 100vw），窄档 1100×720 不能横向滚；
 *   5) 全仓 .tsx 的 className token 在 CSS 里有定义（与 b4 同一条，防新组件欠账）。
 *
 * 为什么必须锚"新增段"而不是整份文件：
 *   business-pages.css 是批次 2/3/4 陆续长出来的，历史段里的写法不归批次 5 负责。
 *   整份文件当基线会把别人的存量算成本批事故，本批的新增反而看不出。锚点取文件里
 *   那句段首注释；锚点找不到直接判红（说明文件被改写过，审计对象已经不可信）。
 *
 * 用法：cd desktop && node e2e/parity-b5/css-audit.mjs
 * 环境变量：CSS_AUDIT_SRC 指向 src 的临时副本（负向证明用），此时证据落 .css-scratch-audit.json
 * 退出码：0 = 全绿；1 = 有违规；2 = 环境失败（读不到合同 / 找不到新增段锚点）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const SRC = process.env.CSS_AUDIT_SRC ? path.resolve(process.env.CSS_AUDIT_SRC) : path.join(desktop, "src");
const CONTRACT = process.env.CSS_AUDIT_CONTRACT
  ? path.resolve(process.env.CSS_AUDIT_CONTRACT)
  : path.join(here, "shared-contract.json");
const OUT = process.env.CSS_AUDIT_SRC
  ? path.join(here, ".css-scratch-audit.json")
  : path.join(here, "evidence", "css-audit.json");

/** 新增段的段首标记。文件里找不到它，说明审计对象已经不可信，直接判环境失败。 */
const NEW_SECTION_ANCHOR = "批次 5 · #12 总结台";

const CSS_DIR = path.join(SRC, "styles");
const BUSINESS_CSS = path.join(CSS_DIR, "business-pages.css");
const TOKENS_CSS = path.join(CSS_DIR, "tokens.css");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const relOf = (file) => path.relative(desktop, file).replace(/\\/g, "/");
const stripCssComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, " ");

const failures = [];
const report = { generated_by: "e2e/parity-b5/css-audit.mjs", source: relOf(SRC) };

/* ---------- 0) 读合同 ---------- */
let contract;
try {
  contract = JSON.parse(fs.readFileSync(CONTRACT, "utf8"));
} catch (err) {
  console.log("CSS_ENV_FAIL 读不到合同 " + CONTRACT + "：" + String(err && err.message ? err.message : err));
  process.exit(2);
}
const contractClasses = (contract.cssClasses || []).map((item) => (typeof item === "string" ? item : item.name));
report.contractClasses = contractClasses.length;
if (contractClasses.length !== (contract.counts && contract.counts.cssClasses)) {
  failures.push("合同自身漂移：cssClasses 展开 " + contractClasses.length
    + " 条，counts.cssClasses=" + (contract.counts && contract.counts.cssClasses));
}

/* ---------- 1) 36 个类名逐个有定义 ---------- */
if (!fs.existsSync(BUSINESS_CSS)) {
  console.log("CSS_ENV_FAIL 读不到 business-pages.css");
  process.exit(2);
}
const businessRaw = fs.readFileSync(BUSINESS_CSS, "utf8");
const businessCode = stripCssComments(businessRaw);
const definedEverywhere = new Set();
for (const file of walk(SRC).filter((f) => f.endsWith(".css"))) {
  for (const m of stripCssComments(fs.readFileSync(file, "utf8")).matchAll(/\.([A-Za-z_][-\w]*)/g)) {
    definedEverywhere.add(m[1]);
  }
}
const classMissing = contractClasses.filter((name) => !definedEverywhere.has(name));
const classMissingInBusiness = contractClasses.filter(
  (name) => !new RegExp("\\." + name.replace(/[-]/g, "\\-") + "(?![\\w-])").test(businessCode)
);
report.classes = {
  missingAnywhere: classMissing,
  missingInBusinessPages: classMissingInBusiness,
};
if (classMissing.length) failures.push("合同类名无定义：" + classMissing.join(","));

/* ---------- 2) 新增段：只用 tokens.css 里定义过的变量 ---------- */
const anchorAt = businessRaw.indexOf(NEW_SECTION_ANCHOR);
if (anchorAt < 0) {
  console.log("CSS_ENV_FAIL business-pages.css 里找不到新增段锚点「" + NEW_SECTION_ANCHOR + "」");
  process.exit(2);
}
/** 锚点字符串落在段首**块注释内部**（"* 批次 5 · #12 总结台 / #13 发布台…" 那一行）。
 *  直接从锚点切会把块注释切成没有开头的残句，后面的剥注释就匹配不上，注释里的
 *  "不许出现 rgb()" 会被当成硬编码色判红 —— 本支第一版正是这样自伤。所以先回退到
 *  锚点所在块的 /* 处再切，保证切出来的片段是**完整**的注释与代码。 */
const commentStart = businessRaw.lastIndexOf("/*", anchorAt);
const sectionStart = commentStart >= 0 ? commentStart : anchorAt;
const newSectionRaw = businessRaw.slice(sectionStart);
const newSection = stripCssComments(newSectionRaw);
report.newSection = {
  anchorLine: businessRaw.slice(0, sectionStart).split("\n").length,
  lines: newSectionRaw.split("\n").length,
  bytes: Buffer.byteLength(newSectionRaw, "utf8"),
};

if (!fs.existsSync(TOKENS_CSS)) {
  console.log("CSS_ENV_FAIL 读不到 tokens.css");
  process.exit(2);
}
const tokensCode = stripCssComments(fs.readFileSync(TOKENS_CSS, "utf8"));
const tokensDefined = new Set([...tokensCode.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
/** Radix 运行时写入的变量，静态查不到定义是正常的（与 b4 同名单）。 */
const RADIX_VARS = new Set([
  "--radix-context-menu-content-transform-origin",
  "--radix-popover-content-transform-origin",
  "--radix-select-content-available-height",
  "--radix-select-content-transform-origin",
  "--radix-select-trigger-width",
]);
const varsUsed = [...new Set([...newSection.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map((m) => m[1]))].sort();
const varsUndefined = varsUsed.filter((v) => !tokensDefined.has(v) && !RADIX_VARS.has(v));
report.vars = { usedInNewSection: varsUsed.length, tokensDefined: tokensDefined.size, undefined: varsUndefined };
if (varsUndefined.length) failures.push("新增段引用了未定义变量：" + varsUndefined.join(","));

/* ---------- 3) 新增段零硬编码颜色（先剥注释，与 check_colors.py 同口径） ---------- */
const HEX = /(?<![0-9A-Za-z_-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/;
const FUNC = /\b(?:rgba?|hsla?)\s*\(/;
const hardColors = [];
const anchorLine = report.newSection.anchorLine;
/** 剥注释必须**跨行**剥（块注释占多行），且把非换行字符换成空格以保住行号。
 *  逐行剥只能剥掉同一行内闭合的注释，段首那段多行注释会被当代码判成事故 —— 这正是本支第一版
 *  把自己写的"不许出现 #RGB"说明判成硬编码色的原因。scripts/check_colors.py 的口径也是剥注释后再判。 */
const newSectionStripped = newSectionRaw.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
newSectionStripped.split("\n").forEach((code, i) => {
  if (HEX.test(code) || FUNC.test(code)) {
    hardColors.push({
      file: relOf(BUSINESS_CSS),
      line: anchorLine + i,
      text: newSectionRaw.split("\n")[i].trim().slice(0, 120),
    });
  }
});
report.hardColors = hardColors;
if (hardColors.length) failures.push("新增段硬编码颜色：" + hardColors.length);

/* ---------- 4) 新增段零 px 硬宽度 ---------- */
const wideFixed = [];
let selector = "";
newSectionRaw.split("\n").forEach((line, i) => {
  if (/\{\s*$/.test(line)) selector = line.trim();
  if (/@media/.test(line)) return;
  for (const m of line.matchAll(/^\s*(width|min-width)\s*:\s*(\d{3,})px/g)) {
    if (Number(m[2]) >= 360) wideFixed.push({ line: anchorLine + i, selector: selector.slice(0, 60), decl: line.trim() });
  }
  if (/\b100vw\b/.test(line)) wideFixed.push({ line: anchorLine + i, selector: selector.slice(0, 60), decl: line.trim() });
});
report.wideFixed = wideFixed;
if (wideFixed.length) failures.push("新增段 px 硬宽度：" + wideFixed.length);

/* ---------- 5) 全仓 className token 闭环 ---------- */
const DQ = String.fromCharCode(34);
const SQ = "'";
const BT = String.fromCharCode(96);
const LIT = new RegExp(DQ + "([^" + DQ + "]*)" + DQ + "|'([^']*)'|" + BT + "([^" + BT + "]*)" + BT, "g");
const CMP = new RegExp("[=!]==?\\s*(" + DQ + "[^" + DQ + "]*" + DQ + "|'[^']*'|" + BT + "[^" + BT + "]*" + BT + ")", "g");
const TEMPLATE_HOLE = "$" + "{";

function classNameTokens(expression) {
  const out = new Set();
  const cleaned = expression.replace(CMP, " ");
  for (const m of cleaned.matchAll(LIT)) {
    const value = m[1] ?? m[2] ?? m[3];
    if (value === undefined || value.includes(TEMPLATE_HOLE)) continue;
    for (const token of value.split(/\s+/)) if (token) out.add(token);
  }
  return out;
}

const allTokens = new Set();
for (const file of walk(SRC).filter((f) => f.endsWith(".tsx"))) {
  const text = fs.readFileSync(file, "utf8");
  for (const m of text.matchAll(/className\s*=\s*/g)) {
    const start = m.index + m[0].length;
    const ch = text[start];
    let expr = "";
    if (ch === DQ || ch === SQ) {
      let i = start + 1;
      while (i < text.length && text[i] !== ch) { if (text[i] === "\\") i += 1; i += 1; }
      expr = text.slice(start, i + 1);
    } else if (ch === "{") {
      let depth = 0;
      let i = start;
      for (; i < text.length; i += 1) {
        if (text[i] === "{") depth += 1;
        else if (text[i] === "}") { depth -= 1; if (depth === 0) break; }
      }
      expr = text.slice(start + 1, i);
    } else continue;
    for (const token of classNameTokens(expr)) allTokens.add(token);
  }
}
/** 批次 5 之前就存在、且归 b4 基线管的历史欠账，本支不重复判红（b4 那支点名）。 */
const CSS_MISSING_BASELINE = ["facts", "facts--backend", "input", "wb-queue__stage", "wb-timeline__clear-range"];
const tokenMissing = [...allTokens].filter((t) => !definedEverywhere.has(t)).sort();
const tokenMissingOutsideBaseline = tokenMissing.filter((t) => !CSS_MISSING_BASELINE.includes(t));
report.classNameTokens = {
  total: allTokens.size,
  missing: tokenMissing.length,
  baseline: CSS_MISSING_BASELINE.length,
  outsideBaseline: tokenMissingOutsideBaseline,
};
if (tokenMissingOutsideBaseline.length) {
  failures.push("基线外类名欠账：" + tokenMissingOutsideBaseline.join(","));
}

/* ---------- 输出 ---------- */
report.verdict = failures.length === 0 ? "PASS" : "FAIL";
report.failures = failures;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n", "utf8");

console.log("CSS_CONTRACT_CLASSES=" + contractClasses.length
  + " MISSING=" + classMissing.length + " MISSING_IN_BUSINESS=" + classMissingInBusiness.length);
console.log("CSS_NEW_SECTION anchor_line=" + report.newSection.anchorLine
  + " lines=" + report.newSection.lines + " bytes=" + report.newSection.bytes);
console.log("CSS_VARS new_section_used=" + varsUsed.length + " tokens_defined=" + tokensDefined.size
  + " undefined=" + varsUndefined.length);
console.log("CSS_HARD_COLORS=" + hardColors.length + " CSS_WIDE_FIXED=" + wideFixed.length);
console.log("CSS_TOKENS=" + allTokens.size + " MISSING=" + tokenMissing.length
  + " (baseline " + CSS_MISSING_BASELINE.length + ") OUTSIDE_BASELINE=" + tokenMissingOutsideBaseline.length);

if (failures.length === 0) {
  console.log("CSS_VERDICT PASS");
  console.log("EVIDENCE=" + path.relative(desktop, OUT).replace(/\\/g, "/"));
  process.exit(0);
}
console.log("CSS_VERDICT FAIL");
for (const failure of failures) console.log("  - " + failure);
for (const hit of hardColors.slice(0, 10)) console.log("  - 硬编码颜色 " + hit.file + ":" + hit.line + "  " + hit.text);
process.exit(1);
