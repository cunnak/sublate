#!/usr/bin/env node
/**
 * verify-i18n.mjs —— 批次 4 · t6 i18n 对称性验证（成员 C 单写者）
 * ---------------------------------------------------------------------------
 * 直接读 src/i18n/*.ts 源码做键集 / 占位符 / 语种字符 / 空串四项对账，
 * 不依赖 tsc。第五条（穷尽类型）由 `npm run typecheck` 守，见 run 说明。
 *
 * 用法：cd desktop && node e2e/parity-b4/verify-i18n.mjs
 * 退出码：0 = 全部通过；1 = 有不一致。
 */
import fs from "node:fs";
import path from "node:path";

// 允许指向临时副本，双向证明时不必改产品字典
const I18N = process.env.I18N_DIR ? path.resolve(process.env.I18N_DIR) : path.resolve("src/i18n");
const ZH = ["zh-CN.ts"];
const EN = ["en-US-shell.ts", "en-US-pages.ts", "en-US-phase3.ts"];

/** 取 "key": "value" / "key": `value` 形式的条目；只认行首缩进后的键，注释里的不算。 */
function entries(file) {
  const text = fs.readFileSync(path.join(I18N, file), "utf8");
  const out = new Map();
  const re = /^\s*"([^"]+)"\s*:\s*("(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)/gm;
  for (const m of text.matchAll(re)) {
    if (out.has(m[1])) throw new Error(file + " 里键重复：" + m[1]);
    out.set(m[1], m[2].slice(1, -1));
  }
  return out;
}

function collect(files) {
  const map = new Map();
  const dup = [];
  for (const f of files) {
    for (const [k, v] of entries(f)) {
      if (map.has(k)) dup.push(k);
      map.set(k, v);
    }
  }
  return { map, dup };
}

const placeholders = (s) =>
  [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort().join(",");

const zh = collect(ZH);
const en = collect(EN);

const failures = [];
const report = {};

// 1) 键集完全相同
const onlyZh = [...zh.map.keys()].filter((k) => !en.map.has(k));
const onlyEn = [...en.map.keys()].filter((k) => !zh.map.has(k));
report.keyCount = { zh: zh.map.size, en: en.map.size };
report.dup = { zh: zh.dup, en: en.dup };
report.onlyZh = onlyZh;
report.onlyEn = onlyEn;
if (zh.dup.length || en.dup.length) failures.push("键重复：zh=" + zh.dup.length + " en=" + en.dup.length);
if (onlyZh.length) failures.push("只在 zh 的键：" + onlyZh.length);
if (onlyEn.length) failures.push("只在 en 的键：" + onlyEn.length);

// 2) 同一 key 的 {var} 集合两侧相同
const mismatch = [];
for (const [k, zv] of zh.map) {
  const ev = en.map.get(k);
  if (ev === undefined) continue;
  if (placeholders(zv) !== placeholders(ev)) mismatch.push({ key: k, zh: placeholders(zv), en: placeholders(ev) });
}
report.placeholderMismatch = mismatch;
if (mismatch.length) failures.push("占位符不一致：" + mismatch.length);

// 3) en 侧不含中日韩字符（豁免：语言名本身 settings.language.zhCN）
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const CJK_EXEMPT = new Set(["settings.language.zhCN"]);
const cjkHits = [...en.map].filter(([, v]) => CJK.test(v)).map(([k, v]) => ({ key: k, value: v }));
report.cjk = { hits: cjkHits, unlisted: cjkHits.filter((h) => !CJK_EXEMPT.has(h.key)) };
if (report.cjk.unlisted.length) failures.push("en 侧豁免外 CJK：" + report.cjk.unlisted.length);

// 4) en 侧无空串（豁免：scrubby.unit —— zh 侧同为空的量纲占位）
const EMPTY_EXEMPT = new Set(["scrubby.unit"]);
const emptyHits = [...en.map].filter(([, v]) => v.trim() === "").map(([k]) => k);
report.empty = { hits: emptyHits, unlisted: emptyHits.filter((k) => !EMPTY_EXEMPT.has(k)) };
if (report.empty.unlisted.length) failures.push("en 侧豁免外空串：" + report.empty.unlisted.length);

// 批次 4 契约要求的 5 条设置页键必须两侧都在
const B4_KEYS = [
  "settings.tab.styles",
  "settings.tab.subtitle",
  "settings.subtitle.gotoStyles.title",
  "settings.subtitle.gotoStyles.hint",
  "settings.subtitle.gotoStyles.action",
];
report.b4Keys = B4_KEYS.map((k) => ({ key: k, zh: zh.map.has(k), en: en.map.has(k) }));
if (report.b4Keys.some((x) => !x.zh || !x.en)) failures.push("批次 4 设置页键缺失");

// 字幕样式键总数（t2 交付 155 条）
report.subtitleStyleKeys = [...zh.map.keys()].filter((k) => k.startsWith("subtitle.style.")).length;

console.log("I18N_KEYS zh=" + zh.map.size + " en=" + en.map.size);
console.log("I18N_DUP zh=" + zh.dup.length + " en=" + en.dup.length);
console.log("I18N_ONLY_ZH=" + onlyZh.length + " I18N_ONLY_EN=" + onlyEn.length);
console.log("I18N_PLACEHOLDER_MISMATCH=" + mismatch.length);
console.log("I18N_EN_CJK=" + cjkHits.length + " (unlisted " + report.cjk.unlisted.length + ")");
console.log("I18N_EN_EMPTY=" + emptyHits.length + " (unlisted " + report.empty.unlisted.length + ")");
console.log("I18N_B4_KEYS=" + report.b4Keys.filter((x) => x.zh && x.en).length + "/" + B4_KEYS.length);
console.log("I18N_SUBTITLE_STYLE_KEYS=" + report.subtitleStyleKeys);

if (failures.length) {
  console.log("I18N_VERDICT FAIL");
  for (const f of failures) console.log("  - " + f);
  process.exit(1);
}
console.log("I18N_VERDICT PASS");
process.exit(0);
