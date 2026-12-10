#!/usr/bin/env node
/**
 * parity-b5/unit-checks.mjs —— 批次 5（#12 总结台全量对齐 + #13 发布台全量对齐，方案 1A + 2A）
 * 的纯静态判据。零 Python 后端改动、零新增 RPC 之外的类型面改动、零改 electron/**、零改 index.html。
 *
 * 运行：cd desktop && node e2e/parity-b5/unit-checks.mjs
 * 环境变量：B5_SRC 指向 src 的临时副本（负向证明用）；B5_CONTRACT 指向合同副本。
 *
 * 八组：
 *   A  合同自洽：shared-contract.json 可解析；counts 与三份清单逐项相等；
 *      preserved 去重后条数 === counts.testIdsPreserved，原始条数 <= counts.testIdsPreservedRaw；
 *      testIds.new 与 preserved 交集为空。
 *   B  双语字典：合同 48 条新 key 与 62 条复用 key 在 zh-CN 与 en-US 三份字典里都在；
 *      两侧键数相等；同一 key 的 {var} 集合相同；en 侧豁免外零 CJK、零空串；
 *      两条必保留中文字面量（核心结论 / 推荐观看顺序）在 zh-CN 侧逐字一致。
 *   C  CSS 类名：合同 36 个 wb- 类在 styles/*.css 里逐个有定义，且落在 business-pages.css
 *      里（不是别的文件蹭到的）；新增段只引用 tokens.css 变量。
 *   D  硬闸门：desktop/src 的 .ts/.tsx 非注释代码行零「大小写混合字符类」正则
 *      （scan_preburial.py 的 P3 会整批判红）；business-pages.css 新增段零硬编码颜色、
 *      零 px 硬宽度；index.html 的 CSP 三条不变量在场。
 *   E  既有锚点保活：preserved 39 条 testid 在 desktop/src 里逐个出现（改名/删除即红）。
 *   F  新增锚点落地：合同 29 条新 testid 在 desktop/src 里逐个出现。
 *      **本组在 A/B 施工完成前是红的**，这是刻意的：t7 复跑必须转绿。
 *   G  RPC 消费锁：批次 5 契约面新增的三处（publish.withdraw / app.open_url /
 *      summary.start.extra_prompt）在 desktop/src 非注释代码行都有调用点。
 *   H  新 key 消费锁：合同 48 条新 key 在 desktop/src 非注释代码行都被消费
 *      （零死键：字典里有、界面上没人用，等于白写）。
 *
 * 判据为什么这么写：
 *   - B/D/E/G/H 一律**先剥注释再扫**：解释「为什么这里没有旧写法」的中文会被判成违规。
 *   - F/H 在施工中段是红的，不跳过、不降级成 reading：整组跳过会把「还没接」和
 *     「接错了」混成一片红，逐条点名才看得出进度。
 *   - A 必须核对 counts 而不是只数清单：t2 出过一次 counts 与去重后条数差 1 的漂移
 *     （preserved 去重 39 但 counts 写 40），只数清单发现不了。
 *
 * 退出码：0 = 全绿、1 = 有红、2 = 环境失败（读不到源码 / 合同 / 字典）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const evidenceDir = path.join(here, "evidence");
const SRC = process.env.B5_SRC ? path.resolve(process.env.B5_SRC) : path.join(desktop, "src");
const CONTRACT = process.env.B5_CONTRACT
  ? path.resolve(process.env.B5_CONTRACT)
  : path.join(here, "shared-contract.json");

const BS = String.fromCharCode(92);
const NLCH = String.fromCharCode(10);
const BT = String.fromCharCode(96);
const DQ = String.fromCharCode(34);
const SQ = String.fromCharCode(39);

const checks = [];

function check(group, name, fn) {
  const entry = { group, name, pass: false, detail: "" };
  try {
    const result = fn();
    if (result === undefined || result === true) entry.pass = true;
    else if (result && typeof result === "object") {
      entry.pass = result.ok === true;
      entry.detail = typeof result.detail === "string" ? result.detail : "";
    } else entry.detail = "unexpected return value";
  } catch (err) {
    entry.pass = false;
    entry.detail = String(err && err.message ? err.message : err);
  }
  checks.push(entry);
}

function ok(condition, message) {
  if (!condition) throw new Error(message);
}

/* ===================================================================== *
 * 剥注释：返回与原始行号对齐的代码行数组（第 0 项 = 第 1 行）
 * ===================================================================== */
function stripCommentsToCodeLines(source) {
  // 单双引号字符串按行作用域处理：JS 正则字面量里常带撇号，若让单引号跨行持有状态，
  // 扫描器会从那一行起整份文件都读成「字符串」，真正的注释被当成代码判红。
  const out = [];
  let current = "";
  let i = 0;
  let state = "code";
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === "block") {
      if (ch === "*" && next === "/") { current += "  "; i += 2; state = "code"; continue; }
      if (ch === NLCH) { out.push(current); current = ""; i += 1; continue; }
      current += " ";
      i += 1;
      continue;
    }
    if (state === "sq" || state === "dq") {
      const quote = state === "sq" ? SQ : DQ;
      if (ch === BS) { current += ch + (next === undefined ? "" : next); i += 2; continue; }
      if (ch === NLCH) { out.push(current); current = ""; state = "code"; i += 1; continue; }
      if (ch === quote) state = "code";
      current += ch;
      i += 1;
      continue;
    }
    if (state === "tpl") {
      if (ch === BS) { current += ch + (next === undefined ? "" : next); i += 2; continue; }
      if (ch === NLCH) { out.push(current); current = ""; i += 1; continue; }
      if (ch === BT) state = "code";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === NLCH) { out.push(current); current = ""; i += 1; continue; }
    if (ch === "/" && next === "/") { while (i < source.length && source[i] !== NLCH) i += 1; continue; }
    if (ch === "/" && next === "*") { state = "block"; current += "  "; i += 2; continue; }
    if (ch === SQ) { state = "sq"; current += ch; i += 1; continue; }
    if (ch === DQ) { state = "dq"; current += ch; i += 1; continue; }
    if (ch === BT) { state = "tpl"; current += ch; i += 1; continue; }
    current += ch;
    i += 1;
  }
  out.push(current);
  return out;
}

function listFiles(root, extensions) {
  const out = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (extensions.some((ext) => full.endsWith(ext))) out.push(full);
    }
  };
  walk(root);
  return out;
}

const relOf = (file) => path.relative(desktop, file).replace(/\\/g, "/");

/** 代码行语料：已剥注释。skipI18n 时跳过 src/i18n（字典里出现方法名不算消费）。 */
function codeCorpus(extensions, skipI18n) {
  const rows = [];
  for (const file of listFiles(SRC, extensions)) {
    const rel = relOf(file);
    if (skipI18n && rel.includes("/i18n/")) continue;
    const lines = stripCommentsToCodeLines(fs.readFileSync(file, "utf8"));
    lines.forEach((line, index) => rows.push({ file: rel, line: index + 1, text: line }));
  }
  return rows;
}

/**
 * 字典读取：逐行认 key，值可能写在冒号下一行（长句换行排版），也可能跨行。
 * 早期版本只认「key 与值同一行」，en-US-pages.ts 里 77 条换行写法的值被整条漏掉，
 * 于是「键数相等」这条判据自己先红了 —— 假红比漏检更贵，这里必须吃下换行。
 */
function readDictionary(dir, files) {
  const map = new Map();
  const dup = [];
  for (const name of files) {
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) throw new Error("字典缺失：" + name);
    const lines = fs.readFileSync(full, "utf8").split(NLCH);
    for (let index = 0; index < lines.length; index += 1) {
      const trimmed = lines[index].trim();
      if (trimmed[0] !== DQ) continue;
      const keyEnd = trimmed.indexOf(DQ, 1);
      if (keyEnd < 0) continue;
      const key = trimmed.slice(1, keyEnd);
      let rest = trimmed.slice(keyEnd + 1).trim();
      if (rest[0] !== ":") continue;
      rest = rest.slice(1).trim();
      let cursor = index;
      let buffer = rest;
      if (buffer.length === 0) {
        cursor += 1;
        if (cursor >= lines.length) continue;
        buffer = lines[cursor].trim();
      }
      const quote = buffer[0];
      if (quote !== DQ && quote !== BT && quote !== SQ) continue;
      let value = "";
      let i = 1;
      let closed = false;
      while (cursor < lines.length) {
        while (i < buffer.length) {
          const ch = buffer[i];
          if (ch === BS) { value += ch + (buffer[i + 1] === undefined ? "" : buffer[i + 1]); i += 2; continue; }
          if (ch === quote) { closed = true; break; }
          value += ch;
          i += 1;
        }
        if (closed) break;
        cursor += 1;
        if (cursor >= lines.length) break;
        value += NLCH;
        buffer = lines[cursor];
        i = 0;
      }
      if (!closed) continue;
      if (map.has(key)) dup.push(key);
      map.set(key, value);
      index = cursor;
    }
  }
  return { map, dup };
}

const placeholderSet = (value) =>
  [...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort().join(",");

/* ===================================================================== *
 * 载入合同与字典（失败一律 exit 2，不与「内容不一致」混成一片红）
 * ===================================================================== */
let contract;
let zhDict;
let enDict;
try {
  contract = JSON.parse(fs.readFileSync(CONTRACT, "utf8"));
  const i18nDir = path.join(SRC, "i18n");
  zhDict = readDictionary(i18nDir, ["zh-CN.ts"]);
  enDict = readDictionary(i18nDir, ["en-US-shell.ts", "en-US-pages.ts", "en-US-phase3.ts"]);
} catch (err) {
  console.error("环境失败：" + String(err && err.stack ? err.stack : err));
  process.exit(2);
}

const newSummaryKeys = contract.i18nKeys.summary.newKeys.map((x) => (typeof x === "string" ? x : x.key));
const newPublishKeys = contract.i18nKeys.publish.newKeys.map((x) => (typeof x === "string" ? x : x.key));
const newKeys = [...newSummaryKeys, ...newPublishKeys];
const reuseKeys = [...contract.i18nKeys.summary.reuseKeys, ...contract.i18nKeys.publish.reuseKeys]
  .map((x) => (typeof x === "string" ? x : x.key));
const contractClasses = contract.cssClasses.map((x) => (typeof x === "string" ? x : x.name));
const newTestIds = contract.testIds.new.map((x) => (typeof x === "string" ? x : x.id || x.testId));
const preservedTestIds = contract.testIds.preserved
  .map((x) => (typeof x === "string" ? x : x.id || x.testId));
const requiredLiterals = contract.i18nKeys.requiredLiterals || [];
const counts = contract.counts || {};

/* ===================================================================== *
 * A 合同自洽
 * ===================================================================== */
function runContractChecks() {
  check("A", "合同可解析且 contractVersion 为 parity-b5.x", () => {
    ok(typeof contract.contractVersion === "string", "contractVersion 不是字符串");
    ok(contract.contractVersion.startsWith("parity-b5."), "contractVersion=" + contract.contractVersion);
    return { ok: true, detail: contract.contractVersion };
  });
  check("A", "counts 与三份新 key 清单逐项相等", () => {
    ok(counts.i18nNewSummary === newSummaryKeys.length,
      "summary: counts=" + counts.i18nNewSummary + " 实际=" + newSummaryKeys.length);
    ok(counts.i18nNewPublish === newPublishKeys.length,
      "publish: counts=" + counts.i18nNewPublish + " 实际=" + newPublishKeys.length);
    ok(counts.i18nNewTotal === newKeys.length,
      "total: counts=" + counts.i18nNewTotal + " 实际=" + newKeys.length);
  });
  check("A", "counts 与两份复用 key 清单相等", () => {
    ok(counts.i18nReuseSummary === contract.i18nKeys.summary.reuseKeys.length,
      "summary reuse: counts=" + counts.i18nReuseSummary
      + " 实际=" + contract.i18nKeys.summary.reuseKeys.length);
    ok(counts.i18nReusePublish === contract.i18nKeys.publish.reuseKeys.length,
      "publish reuse: counts=" + counts.i18nReusePublish
      + " 实际=" + contract.i18nKeys.publish.reuseKeys.length);
  });
  check("A", "counts.cssClasses 与 cssClasses 条数相等", () => {
    ok(counts.cssClasses === contractClasses.length,
      "counts=" + counts.cssClasses + " 实际=" + contractClasses.length);
  });
  check("A", "preserved 去重后条数 === counts.testIdsPreserved", () => {
    const unique = new Set(preservedTestIds).size;
    ok(counts.testIdsPreserved === unique,
      "counts.testIdsPreserved=" + counts.testIdsPreserved + " 去重后=" + unique);
    return { ok: true, detail: "unique=" + unique };
  });
  check("A", "counts.testIdsPreservedRaw >= 去重后条数，且 preserved 清单本身无重复项", () => {
    ok(typeof counts.testIdsPreservedRaw === "number", "counts.testIdsPreservedRaw 缺失");
    ok(counts.testIdsPreservedRaw >= preservedTestIds.length,
      "raw=" + counts.testIdsPreservedRaw + " < 去重后=" + preservedTestIds.length);
    const dup = preservedTestIds.filter((id, i) => preservedTestIds.indexOf(id) !== i);
    ok(dup.length === 0, "preserved 里有重复项：" + dup.join(","));
  });
  check("A", "counts.testIdsNew 与 testIds.new 条数相等", () => {
    ok(counts.testIdsNew === newTestIds.length,
      "counts=" + counts.testIdsNew + " 实际=" + newTestIds.length);
  });
  check("A", "testIds.new 与 preserved 交集为空", () => {
    const clash = newTestIds.filter((id) => preservedTestIds.includes(id));
    ok(clash.length === 0, "交集非空：" + clash.join(","));
  });
  check("A", "三份清单内部无重复项", () => {
    const dupOf = (list, label) => {
      const d = list.filter((x, i) => list.indexOf(x) !== i);
      ok(d.length === 0, label + " 有重复：" + d.join(","));
    };
    dupOf(newKeys, "i18n newKeys");
    dupOf(contractClasses, "cssClasses");
    dupOf(newTestIds, "testIds.new");
  });
  check("A", "hardGuards 五条在场且非空", () => {
    ok(Array.isArray(contract.hardGuards), "hardGuards 不是数组");
    ok(contract.hardGuards.length === 5, "hardGuards 条数=" + contract.hardGuards.length);
    ok(contract.hardGuards.every((g) => typeof g === "string" && g.trim().length > 10), "有空白条目");
  });
}

/* ===================================================================== *
 * B 双语字典
 * ===================================================================== */
function runI18nChecks() {
  check("B", "zh 与 en 键数相等", () => {
    ok(zhDict.map.size === enDict.map.size, "zh=" + zhDict.map.size + " en=" + enDict.map.size);
    return { ok: true, detail: "keys=" + zhDict.map.size };
  });
  check("B", "两侧字典内部无重复键", () => {
    ok(zhDict.dup.length === 0, "zh 重复：" + zhDict.dup.join(","));
    ok(enDict.dup.length === 0, "en 重复：" + enDict.dup.join(","));
  });
  check("B", "zh 与 en 键集完全相同（双向差集为空）", () => {
    const onlyZh = [...zhDict.map.keys()].filter((k) => !enDict.map.has(k));
    const onlyEn = [...enDict.map.keys()].filter((k) => !zhDict.map.has(k));
    ok(onlyZh.length === 0, "只在 zh：" + onlyZh.slice(0, 10).join(","));
    ok(onlyEn.length === 0, "只在 en：" + onlyEn.slice(0, 10).join(","));
  });
  check("B", "48 条新 key 在 zh 侧全部在场", () => {
    const missing = newKeys.filter((k) => !zhDict.map.has(k));
    ok(missing.length === 0, "缺 " + missing.length + " 条：" + missing.join(","));
    return { ok: true, detail: newKeys.length + " 条" };
  });
  check("B", "48 条新 key 在 en 侧全部在场", () => {
    const missing = newKeys.filter((k) => !enDict.map.has(k));
    ok(missing.length === 0, "缺 " + missing.length + " 条：" + missing.join(","));
    return { ok: true, detail: newKeys.length + " 条" };
  });
  check("B", "62 条复用 key 两侧都在场（合同不得挂不存在的键）", () => {
    const missing = reuseKeys.filter((k) => !zhDict.map.has(k) || !enDict.map.has(k));
    ok(missing.length === 0, "缺 " + missing.length + " 条：" + missing.join(","));
    return { ok: true, detail: reuseKeys.length + " 条" };
  });
  check("B", "同一 key 的 {var} 占位符集合两侧相同", () => {
    const bad = [];
    for (const [k, zv] of zhDict.map) {
      const ev = enDict.map.get(k);
      if (ev === undefined) continue;
      if (placeholderSet(zv) !== placeholderSet(ev)) bad.push(k);
    }
    ok(bad.length === 0, "不一致 " + bad.length + " 条：" + bad.slice(0, 10).join(","));
  });
  check("B", "en 侧零 CJK（豁免 settings.language.zhCN）", () => {
    const CJK = new RegExp("[\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]");
    const EXEMPT = ["settings.language.zhCN"];
    const hits = [...enDict.map].filter(([k, v]) => CJK.test(v) && !EXEMPT.includes(k)).map(([k]) => k);
    ok(hits.length === 0, "CJK 命中：" + hits.join(","));
  });
  check("B", "en 侧零空串（豁免 scrubby.unit）", () => {
    const EXEMPT = ["scrubby.unit"];
    const hits = [...enDict.map].filter(([k, v]) => v.trim() === "" && !EXEMPT.includes(k)).map(([k]) => k);
    ok(hits.length === 0, "空串：" + hits.join(","));
  });
  for (const literal of requiredLiterals) {
    check("B", "必保留中文字面量逐字一致：" + literal.key, () => {
      const actual = zhDict.map.get(literal.key);
      ok(actual !== undefined, "zh 侧缺该键");
      ok(actual === literal.zhCN,
        "期望 " + JSON.stringify(literal.zhCN) + " 实际 " + JSON.stringify(actual));
    });
  }
}

/* ===================================================================== *
 * C CSS 类名
 * ===================================================================== */
const BUSINESS_CSS = path.join(SRC, "styles", "business-pages.css");
const TOKENS_CSS = path.join(SRC, "styles", "tokens.css");
const NEW_SECTION_ANCHOR = "批次 5 · #12 总结台";
const stripCssComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, " ");

/** 新增段：锚点字符串落在段首块注释内部，必须回退到该块注释开头再切，
 *  否则切出来的是没有开头的残句，后续剥注释匹配不上，注释里的说明会被当代码判红。 */
function newSectionRaw() {
  if (!fs.existsSync(BUSINESS_CSS)) throw new Error("business-pages.css 不存在");
  const raw = fs.readFileSync(BUSINESS_CSS, "utf8");
  const at = raw.indexOf(NEW_SECTION_ANCHOR);
  if (at < 0) throw new Error("找不到新增段锚点「" + NEW_SECTION_ANCHOR + "」");
  const commentStart = raw.lastIndexOf("/*", at);
  return raw.slice(commentStart >= 0 ? commentStart : at);
}

function runCssChecks() {
  const cssFiles = listFiles(path.join(SRC, "styles"), [".css"]);
  const defined = new Set();
  for (const file of cssFiles) {
    for (const m of stripCssComments(fs.readFileSync(file, "utf8")).matchAll(/\.([A-Za-z_][-\w]*)/g)) {
      defined.add(m[1]);
    }
  }
  check("C", "36 个合同类名在 styles/*.css 里逐个有定义", () => {
    const missing = contractClasses.filter((name) => !defined.has(name));
    ok(missing.length === 0, "缺 " + missing.length + " 个：" + missing.join(","));
    return { ok: true, detail: contractClasses.length + " 个" };
  });
  check("C", "36 个合同类名都落在 business-pages.css 里", () => {
    ok(fs.existsSync(BUSINESS_CSS), "business-pages.css 不存在");
    const businessCode = stripCssComments(fs.readFileSync(BUSINESS_CSS, "utf8"));
    const missing = contractClasses.filter(
      (name) => !new RegExp("\\." + name.replace(/[-]/g, "\\-") + "(?![\\w-])").test(businessCode)
    );
    ok(missing.length === 0, "business-pages.css 里缺 " + missing.length + " 个：" + missing.join(","));
  });
  check("C", "business-pages.css 存在批次 5 新增段锚点", () => {
    ok(newSectionRaw().length > 0, "新增段为空");
  });
  check("C", "新增段只引用 tokens.css 里定义过的变量", () => {
    ok(fs.existsSync(TOKENS_CSS), "tokens.css 不存在");
    const section = stripCssComments(newSectionRaw());
    const tokens = new Set(
      [...stripCssComments(fs.readFileSync(TOKENS_CSS, "utf8")).matchAll(/(--[a-z0-9-]+)\s*:/g)]
        .map((m) => m[1])
    );
    const RADIX = [
      "--radix-context-menu-content-transform-origin",
      "--radix-popover-content-transform-origin",
      "--radix-select-content-available-height",
      "--radix-select-content-transform-origin",
      "--radix-select-trigger-width",
    ];
    const used = [...new Set([...section.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map((m) => m[1]))];
    const undefinedVars = used.filter((v) => !tokens.has(v) && !RADIX.includes(v));
    ok(undefinedVars.length === 0, "未定义变量：" + undefinedVars.join(","));
    return { ok: true, detail: "used=" + used.length };
  });
}

/* ===================================================================== *
 * D 硬闸门
 * ===================================================================== */
/**
 * P3 判红条件按 scan_preburial.py 原文逐字翻译：
 *   re.search(r"/\^?\[[^\]]*A-Za-z[^\]]*\][^/\n]X/", code)   <- 原文的「星号斜杠」在此改写为 X，避免提前终止块注释
 * 即「正则字面量里出现带 A-Za-z 的字符类」—— 盘符正则 /^[A-Za-z]:\\/ 那一类。
 * 我一开始自己发明成「任何大小写混合字符类」，把 [route, setRoute] 这类数组解构
 * 全判红（实测 684 处），那不是 P3 的意思，判据放宽=假红，比漏检更贵。
 */
const P3_DRIVE_REGEX = /\/\^?\[[^\]]*A-Za-z[^\]]*\][^\/\n]*\//;

/** P3 的另一半：反斜杠字面量切分（原文 split_patterns 四串）。 */
const BSL = String.fromCharCode(92);
const BSL2 = BSL + BSL;
const P3_SPLIT_TOKENS = [
  '.split("' + BSL2 + '")',
  ".split('" + BSL2 + "')",
  '+ "' + BSL2 + '"',
  "+ '" + BSL2 + "'",
];

function runGuardChecks() {
  check("D", "desktop/src 的 .ts/.tsx 非注释代码行零盘符正则（scan_preburial P3 原文判据）", () => {
    const hits = [];
    for (const row of codeCorpus([".ts", ".tsx"], false)) {
      if (P3_DRIVE_REGEX.test(row.text)) hits.push(row.file + ":" + row.line + " " + row.text.trim().slice(0, 80));
    }
    ok(hits.length === 0, "p3_drive_hits=" + hits.length + "：" + hits.slice(0, 6).join(" | "));
    return { ok: true, detail: "p3_drive_hits=0" };
  });
  check("D", "desktop/src 的 .ts/.tsx 非注释代码行零反斜杠切分（scan_preburial P3 原文判据）", () => {
    const hits = [];
    for (const row of codeCorpus([".ts", ".tsx"], false)) {
      for (const token of P3_SPLIT_TOKENS) {
        if (row.text.includes(token)) hits.push(row.file + ":" + row.line);
      }
    }
    ok(hits.length === 0, "p3_split_hits=" + hits.length + "：" + hits.slice(0, 6).join(" | "));
    return { ok: true, detail: "p3_split_hits=0" };
  });
  check("D", "business-pages.css 新增段零硬编码颜色（跨行剥注释后判）", () => {
    const sectionRaw = newSectionRaw();
    const stripped = sectionRaw.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    const HEX = /(?<![0-9A-Za-z_-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/;
    const FUNC = /\b(?:rgba?|hsla?)\s*\(/;
    const hits = [];
    stripped.split("\n").forEach((code, index) => {
      if (HEX.test(code) || FUNC.test(code)) hits.push(sectionRaw.split("\n")[index].trim().slice(0, 90));
    });
    ok(hits.length === 0, "命中 " + hits.length + " 处：" + hits.join(" | "));
  });
  check("D", "business-pages.css 新增段零 px 硬宽度与 100vw", () => {
    const hits = [];
    newSectionRaw().split("\n").forEach((line, index) => {
      if (/@media/.test(line)) return;
      for (const m of line.matchAll(/^\s*(width|min-width)\s*:\s*(\d{3,})px/g)) {
        if (Number(m[2]) >= 360) hits.push("+" + index + " " + line.trim());
      }
      if (/\b100vw\b/.test(line)) hits.push("+" + index + " " + line.trim());
    });
    ok(hits.length === 0, "命中 " + hits.length + " 处：" + hits.slice(0, 6).join(" | "));
  });
  check("D", "desktop/src 的 .ts/.tsx 非注释代码行零硬编码颜色", () => {
    const HEX = /(?<![0-9A-Za-z_-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/;
    const FUNC = /\b(?:rgba?|hsla?)\s*\(/;
    const hits = [];
    for (const row of codeCorpus([".ts", ".tsx"], false)) {
      if (HEX.test(row.text) || FUNC.test(row.text)) hits.push(row.file + ":" + row.line);
    }
    ok(hits.length === 0, "命中 " + hits.length + " 处：" + hits.slice(0, 8).join(" | "));
  });
  check("D", "index.html 的 CSP 三条不变量在场", () => {
    const html = fs.readFileSync(path.join(desktop, "index.html"), "utf8");
    const m = /content="([^"]*default-src[^"]*)"/.exec(html);
    ok(m !== null, "找不到 CSP meta");
    const csp = m[1];
    ok(csp.includes("connect-src " + SQ + "none" + SQ), "connect-src 不再是 none");
    ok(csp.includes("default-src " + SQ + "self" + SQ), "default-src 不再是 self");
    ok(csp.includes("script-src " + SQ + "self" + SQ), "script-src 不再是 self");
  });
}

/* ===================================================================== *
 * E/F 锚点保活与落地
 * ===================================================================== */
function runAnchorChecks() {
  const corpus = codeCorpus([".ts", ".tsx"], true).map((row) => row.text).join("\n");
  check("E", "preserved 39 条既有 testid 在 desktop/src 里逐个出现", () => {
    const missing = preservedTestIds.filter((id) => !corpus.includes(id));
    ok(missing.length === 0, "缺 " + missing.length + " 条：" + missing.join(","));
    return { ok: true, detail: preservedTestIds.length + " 条" };
  });
  check("E", "preserved 里 publish-bind-input 仍在（t2 去重时被点名的那一条）", () => {
    ok(preservedTestIds.includes("publish-bind-input"), "清单里没有 publish-bind-input");
    ok(corpus.includes("publish-bind-input"), "src 里找不到 publish-bind-input");
  });
  check("F", "new 29 条 testid 在 desktop/src 里逐个出现（施工中段为红，t7 须转绿）", () => {
    const missing = newTestIds.filter((id) => !corpus.includes(id));
    ok(missing.length === 0, "缺 " + missing.length + " 条：" + missing.join(","));
    return { ok: true, detail: newTestIds.length + " 条" };
  });
}

/* ===================================================================== *
 * G RPC 消费锁（批次 5 契约面新增的三处，t1 交付）
 * ===================================================================== */
const B5_RPC = [
  { method: "publish.withdraw", anchor: "publish.withdraw" },
  { method: "app.open_url", anchor: "app.open_url" },
  { method: "summary.start.extra_prompt", anchor: "extra_prompt" },
];

function runRpcChecks() {
  const rows = codeCorpus([".ts", ".tsx"], true);
  for (const item of B5_RPC) {
    check("G", "RPC 消费点在场：" + item.method, () => {
      const hits = rows.filter((row) => row.text.includes(item.anchor));
      ok(hits.length > 0, "desktop/src 非注释代码行里找不到 " + item.anchor);
      return { ok: true, detail: hits.length + " 处，首处 " + hits[0].file + ":" + hits[0].line };
    });
  }
}

/* ===================================================================== *
 * H 新 key 消费锁（零死键）
 * ===================================================================== */
function runKeyUsageChecks() {
  const rows = codeCorpus([".ts", ".tsx"], true);
  check("H", "48 条新 key 都被 desktop/src 的代码行消费（零死键）", () => {
    const missing = newKeys.filter((key) => !rows.some((row) => row.text.includes(key)));
    ok(missing.length === 0, "没人用 " + missing.length + " 条：" + missing.join(","));
    return { ok: true, detail: newKeys.length + " 条" };
  });
}

/* ===================================================================== *
 * main
 * ===================================================================== */
function main() {
  runContractChecks();
  runI18nChecks();
  runCssChecks();
  runGuardChecks();
  runAnchorChecks();
  runRpcChecks();
  runKeyUsageChecks();

  const okCount = checks.filter((entry) => entry.pass).length;
  const red = checks.filter((entry) => !entry.pass);
  const byGroup = {};
  for (const entry of checks) {
    if (!byGroup[entry.group]) byGroup[entry.group] = { ok: 0, red: 0 };
    if (entry.pass) byGroup[entry.group].ok += 1;
    else byGroup[entry.group].red += 1;
  }

  const report = {
    batch: "parity-b5",
    generated_at: new Date().toISOString(),
    cwd: desktop,
    src: SRC,
    contract: CONTRACT,
    total: checks.length,
    ok: okCount,
    red: red.length,
    by_group: byGroup,
    readings: {
      i18nKeysZh: zhDict.map.size,
      i18nKeysEn: enDict.map.size,
      newKeys: newKeys.length,
      reuseKeys: reuseKeys.length,
      cssClasses: contractClasses.length,
      newTestIds: newTestIds.length,
      preservedTestIds: preservedTestIds.length,
      preservedUnique: new Set(preservedTestIds).size,
    },
    checks,
  };
  try {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, "unit-checks.json"), JSON.stringify(report, null, 2), "utf8");
  } catch (err) {
    console.error("写 evidence/unit-checks.json 失败：" + String(err && err.message ? err.message : err));
  }

  for (const group of ["A", "B", "C", "D", "E", "F", "G", "H"]) {
    const stat = byGroup[group] || { ok: 0, red: 0 };
    const total = stat.ok + stat.red;
    console.log(
      "[" + group + "] " + (stat.red === 0 ? "GREEN" : "RED  ")
      + "  ok=" + stat.ok + " red=" + stat.red + " / " + total
    );
  }
  console.log("");
  for (const entry of checks) {
    console.log((entry.pass ? "  ok  " : "  RED ") + "[" + entry.group + "] " + entry.name);
    if (!entry.pass && entry.detail) console.log("        -> " + entry.detail);
  }
  console.log("");
  console.log("READINGS i18n_zh=" + zhDict.map.size + " i18n_en=" + enDict.map.size
    + " new_keys=" + newKeys.length + " reuse_keys=" + reuseKeys.length
    + " css_classes=" + contractClasses.length + " testids_new=" + newTestIds.length
    + " testids_preserved=" + preservedTestIds.length);
  console.log("ok=" + okCount + " red=" + red.length + " total=" + checks.length);
  if (red.length > 0) {
    console.log("");
    console.log("红灯清单（逐条点名，不整组跳过）：");
    for (const entry of red) console.log("  [red] " + entry.group + " :: " + entry.name + " -> " + entry.detail);
  }
  process.exitCode = red.length === 0 ? 0 : 1;
}

try {
  main();
} catch (err) {
  console.error("环境失败：" + String(err && err.stack ? err.stack : err));
  process.exitCode = 2;
}
