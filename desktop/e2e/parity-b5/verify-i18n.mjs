#!/usr/bin/env node
/**
 * parity-b5/verify-i18n.mjs —— 批次 5 i18n 对称性验证（成员 C 单写者）
 * ---------------------------------------------------------------------------
 * 批次 4 那支只管"两侧键集相等 / 占位符相等 / en 无 CJK / en 无空串"四条通用不变量。
 * 批次 5 多两件事必须落到读数字上，所以单独成一支而不是改 b4：
 *   1) 批次 5 冻结的 48 条新 key（summary 27 + publish 21）两侧都在；
 *   2) 两条**必保留中文字面量**（核心结论 / 推荐观看顺序）在 zh-CN 侧逐字一致，
 *      不是"存在即可"——后端 overview.py / note_export.py 固定输出这两个小节标题，
 *      tests/wb/test_summary_export.py 与 e2e/phase1/s2-summary-ui-checks.mjs 按字面量对账，
 *      改一个字就是产品回归。
 *
 * 键名真源是 e2e/parity-b5/shared-contract.json（t2 冻结），本脚本不硬编码第二份清单：
 * 读合同 -> 展开 key -> 对字典。合同与字典谁漂了都红。
 *
 * 用法：cd desktop && node e2e/parity-b5/verify-i18n.mjs
 * 环境变量：I18N_DIR 指向字典目录（默认 src/i18n），双向证明时指向临时副本。
 * 退出码：0 = 全部通过；1 = 有不一致；2 = 环境失败（读不到合同或字典）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");

// 允许指向临时副本，双向证明时不必改产品字典
const I18N = process.env.I18N_DIR ? path.resolve(process.env.I18N_DIR) : path.join(desktop, "src", "i18n");
const CONTRACT = process.env.I18N_CONTRACT
  ? path.resolve(process.env.I18N_CONTRACT)
  : path.join(here, "shared-contract.json");

console.log("I18N_DIR=" + I18N + " CONTRACT=" + CONTRACT);

const ZH = ["zh-CN.ts"];
const EN = ["en-US-shell.ts", "en-US-pages.ts", "en-US-phase3.ts"];

/** 取 "key": "value" / "key": `value` 形式的条目；只认行首缩进后的键，注释里的不算。 */
function entries(file) {
  const full = path.join(I18N, file);
  if (!fs.existsSync(full)) throw new Error("字典缺失：" + file);
  const text = fs.readFileSync(full, "utf8");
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

/** 合同里 48 条新 key 的展开（保留分组，读数按组点名）。 */
function contractKeys() {
  const doc = JSON.parse(fs.readFileSync(CONTRACT, "utf8"));
  const groups = {};
  for (const side of ["summary", "publish"]) {
    const block = doc.i18nKeys && doc.i18nKeys[side];
    if (!block || !Array.isArray(block.newKeys)) throw new Error("合同缺 i18nKeys." + side + ".newKeys");
    groups[side] = block.newKeys.map((item) => (typeof item === "string" ? item : item.key));
  }
  const reuse = {};
  for (const side of ["summary", "publish"]) {
    const block = doc.i18nKeys && doc.i18nKeys[side];
    reuse[side] = Array.isArray(block && block.reuseKeys)
      ? block.reuseKeys.map((item) => (typeof item === "string" ? item : item.key))
      : [];
  }
  const literals = (doc.i18nKeys && doc.i18nKeys.requiredLiterals) || [];
  return { doc, groups, reuse, literals };
}

let zh;
let en;
let contract;
try {
  zh = collect(ZH);
  en = collect(EN);
  contract = contractKeys();
} catch (err) {
  // 读不到字典或合同 = 环境失败，必须与"内容不一致"（exit 1）分开，否则假红会被当成真红
  console.log("I18N_ENV_FAIL " + String(err && err.message ? err.message : err));
  process.exit(2);
}
const { doc, groups, reuse, literals } = contract;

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

// 5) 批次 5 冻结的 48 条新 key：两侧都在
const newKeys = [...groups.summary, ...groups.publish];
const newMissingZh = newKeys.filter((k) => !zh.map.has(k));
const newMissingEn = newKeys.filter((k) => !en.map.has(k));
report.newKeys = {
  total: newKeys.length,
  summary: groups.summary.length,
  publish: groups.publish.length,
  missingZh: newMissingZh,
  missingEn: newMissingEn,
};
if (newKeys.length !== (doc.counts && doc.counts.i18nNewTotal)) {
  failures.push("合同自身漂移：newKeys 展开 " + newKeys.length + " 条，counts.i18nNewTotal="
    + (doc.counts && doc.counts.i18nNewTotal));
}
if (newMissingZh.length) failures.push("批次 5 新 key 缺 zh：" + newMissingZh.join(","));
if (newMissingEn.length) failures.push("批次 5 新 key 缺 en：" + newMissingEn.join(","));

// 6) 复用清单：两侧都必须在（缺失说明合同里挂了一条根本不存在的 key）
const reuseAll = [...reuse.summary, ...reuse.publish];
const reuseMissing = reuseAll.filter((k) => !zh.map.has(k) || !en.map.has(k));
report.reuseKeys = { total: reuseAll.length, missing: reuseMissing };
if (reuseMissing.length) failures.push("复用 key 缺失：" + reuseMissing.join(","));

// 7) 必保留中文字面量：zh-CN 侧逐字一致（不是"存在即可"）
const literalRows = literals.map((item) => {
  const value = zh.map.get(item.key);
  return {
    key: item.key,
    expected: item.zhCN,
    actual: value === undefined ? "<缺失>" : value,
    ok: value === item.zhCN,
  };
});
report.literals = literalRows;
const literalBad = literalRows.filter((r) => !r.ok);
if (literalBad.length) {
  failures.push("必保留中文字面量被改动：" + literalBad.map((r) => r.key).join(","));
}

console.log("I18N_KEYS zh=" + zh.map.size + " en=" + en.map.size);
console.log("I18N_DUP zh=" + zh.dup.length + " en=" + en.dup.length);
console.log("I18N_ONLY_ZH=" + onlyZh.length + " I18N_ONLY_EN=" + onlyEn.length);
console.log("I18N_PLACEHOLDER_MISMATCH=" + mismatch.length);
console.log("I18N_EN_CJK=" + cjkHits.length + " (unlisted " + report.cjk.unlisted.length + ")");
console.log("I18N_EN_EMPTY=" + emptyHits.length + " (unlisted " + report.empty.unlisted.length + ")");
console.log("I18N_B5_NEW=" + newKeys.length + " (summary " + groups.summary.length + " / publish "
  + groups.publish.length + ") MISS_ZH=" + newMissingZh.length + " MISS_EN=" + newMissingEn.length);
console.log("I18N_B5_REUSE=" + reuseAll.length + " MISSING=" + reuseMissing.length);
console.log("I18N_LITERALS=" + literalRows.filter((r) => r.ok).length + "/" + literalRows.length);
for (const row of literalRows) {
  console.log("  LITERAL " + row.key + " expected=" + JSON.stringify(row.expected)
    + " actual=" + JSON.stringify(row.actual) + " ok=" + row.ok);
}

if (failures.length) {
  console.log("I18N_VERDICT FAIL");
  for (const f of failures) console.log("  - " + f);
  process.exit(1);
}
console.log("I18N_VERDICT PASS");
process.exit(0);
