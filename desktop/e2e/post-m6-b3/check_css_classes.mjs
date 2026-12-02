#!/usr/bin/env node
/**
 * e2e/post-m6-b1/check_css_classes.mjs —— 静态 CSS 断链常驻门禁（批次 1 / B1-1）。
 * ---------------------------------------------------------------------------
 * 扫描 desktop/src/pages 下全部 .tsx 里所有**静态** className 引用（字符串字面量、
 * 三元/数组表达式内的字面量、模板字符串的静态片段），断言每个 class token 都在
 * desktop/src/styles 下全部 .css 中以 .class 选择器出现过。断链数必须为 0。
 *
 * 用法：
 *   node e2e/post-m6-b1/check_css_classes.mjs [--root <desktopRoot>] [--json]
 *
 * 退出码：0 = 0 断链；1 = 有断链；2 = 环境错误（pages/styles 目录缺失）。
 *
 * 唯一写者：qa-e2e-verifier。只读扫描，不写任何文件。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DESKTOP = path.resolve(here, "..", "..");

function parseArgs(argv) {
  const args = { root: "", json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === "--root") args.root = argv[++i] || "";
    else if (item === "--json") args.json = true;
    else if (item === "--help" || item === "-h") {
      console.log("usage: node check_css_classes.mjs [--root <desktopRoot>] [--json]");
      process.exit(0);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const desktopRoot = args.root ? path.resolve(args.root) : DEFAULT_DESKTOP;
const srcRoot = path.join(desktopRoot, "src");
const pagesRoot = path.join(srcRoot, "pages");
const stylesRoot = path.join(srcRoot, "styles");

if (!fs.existsSync(pagesRoot) || !fs.existsSync(stylesRoot)) {
  console.error("[css-classes] ENV: missing " + pagesRoot + " or " + stylesRoot);
  process.exit(2);
}

function walk(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, exts, out);
    else if (exts.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

/** 只剥整行注释与块注释，避免误伤字符串里的 http://。 */
function stripComments(text) {
  const withoutBlock = text.replace(/\/\*[\s\S]*?\*\//g, (m) => "\n".repeat((m.match(/\n/g) || []).length));
  return withoutBlock.replace(/^[ \t]*\/\/[^\n]*$/gm, "");
}

const CLASS_TOKEN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const NON_CLASS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity"]);

function isClassToken(token) {
  return CLASS_TOKEN.test(token) && !NON_CLASS.has(token) && token.includes("-");
}

/** 从一段 JSX 表达式源码里提取「看起来是 class」的字符串字面量 token。 */
function tokensFromExpression(expr) {
  const tokens = [];
  const patterns = [
    /"(?:\\.|[^"\\])*"/g, // double quoted
    /'(?:\\.|[^'\\])*'/g, // single quoted
    /`(?:\\.|[^`\\])*`/g, // template literal
  ];
  const pushValue = (raw) => {
    const text = String(raw).replace(/\$\{[\s\S]*?\}/g, " ");
    for (const token of text.split(/\s+/)) {
      if (isClassToken(token)) tokens.push(token);
    }
  };
  for (const pattern of patterns) {
    for (const match of expr.matchAll(pattern)) {
      pushValue(match[0].slice(1, -1));
    }
  }
  return tokens;
}

/** 找到 className={ ... } 的完整表达式（花括号配平）。 */
function readBracedExpression(text, start) {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { expr: text.slice(start + 1, index), end: index + 1 };
    }
    index += 1;
  }
  return { expr: text.slice(start + 1), end: text.length };
}

function collectFromFile(file) {
  const raw = fs.readFileSync(file, "utf8");
  const text = stripComments(raw);
  const tokens = [];
  let index = 0;
  while ((index = text.indexOf("className", index)) >= 0) {
    let cursor = index + "className".length;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    if (text[cursor] !== "=") {
      index = cursor;
      continue;
    }
    cursor += 1;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    const quote = text[cursor];
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, cursor + 1);
      if (close < 0) break;
      for (const token of text.slice(cursor + 1, close).split(/\s+/)) {
        if (CLASS_TOKEN.test(token) && !NON_CLASS.has(token)) tokens.push(token);
      }
      index = close + 1;
      continue;
    }
    if (quote === "{") {
      const { expr, end } = readBracedExpression(text, cursor);
      tokens.push(...tokensFromExpression(expr));
      index = end;
      continue;
    }
    index = cursor + 1;
  }
  return tokens;
}

function collectDefinedClasses() {
  const defined = new Set();
  const cssFiles = walk(stylesRoot, new Set([".css"]));
  for (const file of cssFiles) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)/g)) {
      defined.add(match[1]);
    }
  }
  return { defined, cssFiles };
}

const pageFiles = walk(pagesRoot, new Set([".tsx"]));
const { defined, cssFiles } = collectDefinedClasses();
const usage = new Map();
for (const file of pageFiles) {
  const rel = path.relative(desktopRoot, file).split(path.sep).join("/");
  for (const token of collectFromFile(file)) {
    if (!usage.has(token)) usage.set(token, new Set());
    usage.get(token).add(rel);
  }
}

const missing = [...usage.entries()]
  .filter(([token]) => !defined.has(token))
  .sort((a, b) => a[0].localeCompare(b[0]))
  .map(([token, files]) => ({ class: token, files: [...files].sort() }));

const result = {
  desktop: desktopRoot,
  pageFiles: pageFiles.length,
  cssFiles: cssFiles.length,
  definedClasses: defined.size,
  staticClassTokens: usage.size,
  missingCount: missing.length,
  missing,
  verdict: missing.length === 0 ? "PASS" : "FAIL",
};

if (args.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log("[css-classes] desktop=" + desktopRoot);
  console.log("[css-classes] page_files=" + result.pageFiles + " css_files=" + result.cssFiles + " defined_classes=" + result.definedClasses);
  console.log("[css-classes] static_class_tokens=" + result.staticClassTokens);
  for (const item of missing) console.log("[css-classes] MISSING ." + item.class + " <- " + item.files.join(","));
  console.log("[css-classes] missing=" + result.missingCount);
  console.log("CSS_CLASS_VERDICT " + result.verdict);
}
process.exit(missing.length === 0 ? 0 : 1);
