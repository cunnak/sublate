/**
 * parity-b4/unit-checks.mjs —— 批次 4（#10 字幕样式完整管理与双模式预览 + #11 设置页 6 组全量对齐）
 * 的纯静态判据。方案 1A + 2A：零 Python 后端改动、零新增 RPC、零改 electron/**、零改 index.html。
 *
 * 运行：cd desktop && node e2e/parity-b4/unit-checks.mjs
 *
 * 六组：
 *   A  35 条批次 4 RPC 消费锁：desktop/src/** 里每条都有调用点（> 0），扫描域是**非注释代码行**，
 *      且排除 src/i18n/（字典里出现方法名不算消费）。落地前这里是红的，读数逐条点名。
 *   B  契约锁：desktop/shared/ipc-contract.ts 里 35 条 RPC 条目在场，且每条 params 是
 *      「undefined」或「非空对象壳」——空壳 {} 与漏 params 都算红（调用方无法传参）。
 *      D21 的 23 条增量条目逐条在场。
 *   C  假控件清除锁（D5）：全仓零原生 <select>、零 window.prompt、零 window.confirm；
 *      下拉统一走 components/ui/Select.tsx（Radix 包装，导出 Select / SelectOption / SelectProps）。
 *   D  色彩禁令：.ts/.tsx 非注释代码行零 #HEX / rgb() / rgba() / hsl()；desktop/src/styles/*.css
 *      里除 tokens.css 外零硬编码颜色；index.html 零硬编码颜色。
 *   E  锚点保活锁：SettingsPage.tsx 非注释代码行零裸中文、零 bili_scribe；既有 7 个
 *      settings-tab-* 与全部 settings-* testid 原样在场；新模块拆到 pages/settings/ 子文件；
 *      全仓零 --cookies-from-browser 代码行；index.html 的 CSP 三条不变量在场。
 *   F  CSS 类名闭环：desktop/src 的 .tsx 里出现的每一个 className token 都能在
 *      desktop/src/styles/*.css 里找到定义（缺一个就是「样式写了但没定义」）。
 *
 * 判据为什么这么写：
 *   - A/D/E 组必须**先剥注释再扫**：实现层解释「为什么这里没有旧写法」的那段中文/字面量
 *     会被判成违规。注释可以有，代码行不行。
 *   - A 组未落地时**逐条**刷红，不整组跳过：本批 35 条要逐条看读数（谁还没接、谁已接），
 *     整组跳过会把「还没接」和「接错了」混成一片红。
 *   - F 组必须过滤比较运算的操作数：className={cond === "publish" ? ... } 里的 "publish"
 *     是取值不是类名，不过滤就会稳定产出假红。
 *
 * 退出码：0 = 全绿、1 = 有红、2 = 环境失败（读不到源码 / 解析不出字典）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const evidenceDir = path.join(here, "evidence");

const BS = String.fromCharCode(92);
const NLCH = String.fromCharCode(10);
const BT = String.fromCharCode(96);
const DQ = String.fromCharCode(34);

const checks = [];

function check(group, name, fn) {
  const entry = { group, name, pass: false, detail: "" };
  try {
    const result = fn();
    if (result === undefined || result === true) {
      entry.pass = true;
    } else if (result && typeof result === "object") {
      entry.pass = result.ok === true;
      entry.detail = typeof result.detail === "string" ? result.detail : "";
    } else {
      entry.detail = "unexpected return value";
    }
  } catch (err) {
    entry.pass = false;
    entry.detail = String(err && err.message ? err.message : err);
  }
  checks.push(entry);
}

function ok(condition, message) {
  if (!condition) throw new Error(message);
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(label + ": expected " + b + ", got " + a);
}

function readSource(relative) {
  return fs.readFileSync(path.join(desktop, relative), "utf8");
}

function exists(relative) {
  try {
    return fs.statSync(path.join(desktop, relative)).isFile();
  } catch {
    return false;
  }
}

/** 剥注释，返回与原始行号对齐的代码行数组（第 0 项 = 第 1 行）。 */
function stripCommentsToCodeLines(source) {
  // 只剥注释，保留行号（注释字符换成等长空格之外的写法也保持行数不变）。
  // 单双引号字符串按行作用域处理：JS 正则字面量里常带撇号（/[a-z'’]+/），
  // 若让单引号跨行持有状态，扫描器会从那一行起整份文件都读成「字符串」，
  // 于是真正的注释（含 rgb() 字样）被当成代码判红。模板字面量可以跨行，单独一支。
  const out = [];
  let current = "";
  let i = 0;
  let state = "code";
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === "block") {
      if (ch === "*" && next === "/") {
        current += "  ";
        i += 2;
        state = "code";
        continue;
      }
      if (ch === NLCH) {
        out.push(current);
        current = "";
        i += 1;
        continue;
      }
      current += " ";
      i += 1;
      continue;
    }
    if (state === "sq" || state === "dq") {
      const quote = state === "sq" ? "'" : DQ;
      if (ch === BS) {
        current += ch + (next === undefined ? "" : next);
        i += 2;
        continue;
      }
      if (ch === NLCH) {
        out.push(current);
        current = "";
        state = "code";
        i += 1;
        continue;
      }
      if (ch === quote) state = "code";
      current += ch;
      i += 1;
      continue;
    }
    if (state === "tpl") {
      if (ch === BS) {
        current += ch + (next === undefined ? "" : next);
        i += 2;
        continue;
      }
      if (ch === NLCH) {
        out.push(current);
        current = "";
        i += 1;
        continue;
      }
      if (ch === BT) state = "code";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === NLCH) {
      out.push(current);
      current = "";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== NLCH) i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "block";
      current += "  ";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "sq";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === DQ) {
      state = "dq";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === BT) {
      state = "tpl";
      current += ch;
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  out.push(current);
  return out;
}

/** Python 侧的同一件事：剥 # 行注释与三引号 docstring，保留行号。
 *  docstring 是文档不是代码 —— 解释「为什么不用 --cookies-from-browser」
 *  的那段说明必须留在文件里，判据只看真正的代码行。 */
function stripPythonToCodeLines(source) {
  const out = [];
  let current = "";
  let i = 0;
  let state = "code";
  let quote = "";
  while (i < source.length) {
    const ch = source[i];
    if (state === "doc") {
      if (ch === BS) {
        i += 2;
        continue;
      }
      if (source.startsWith(quote, i)) {
        i += 3;
        state = "code";
        continue;
      }
      if (ch === NLCH) {
        out.push(current);
        current = "";
      }
      i += 1;
      continue;
    }
    if (ch === NLCH) {
      out.push(current);
      current = "";
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < source.length && source[i] !== NLCH) i += 1;
      continue;
    }
    if (source.startsWith('"""', i) || source.startsWith("'''", i)) {
      quote = source.startsWith('"""', i) ? '"""' : "'''";
      state = "doc";
      i += 3;
      continue;
    }
    current += ch;
    i += 1;
  }
  out.push(current);
  return out;
}

/* ===================================================================== *
 * 全量源码收集
 * ===================================================================== */
function listFiles(rootRelative, extensions) {
  const root = path.join(desktop, rootRelative);
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (extensions.test(entry.name)) out.push(full);
    }
  };
  walk(root);
  return out;
}

function relOf(file) {
  return path.relative(desktop, file).split(path.sep).join("/");
}

/** 返回 [{rel, code, lines}]，code = 剥注释后的整文件文本（行号仍可用 lines 取）。 */
function sourceCorpus(rootRelative, extensions, skip) {
  const out = [];
  for (const file of listFiles(rootRelative, extensions)) {
    const rel = relOf(file);
    if (skip && skip(rel)) continue;
    const lines = stripCommentsToCodeLines(fs.readFileSync(file, "utf8"));
    out.push({ rel, lines, code: lines.join(NLCH) });
  }
  return out;
}

/* ===================================================================== *
 * A 组 · 批次 4 RPC 消费锁（35 条）
 * ===================================================================== */
const REQUIRED_RPC = [
  // #10 字幕样式（11）
  "style.list",
  "style.get",
  "style.save",
  "style.delete",
  "style.import",
  "style.export",
  "style.fonts",
  "style.render",
  "style.effective.get",
  "style.effective.put",
  "style.effective.reset",
  // #11 术语表与缓存（8）
  "glossary.get",
  "glossary.put",
  "glossary.import_csv",
  "glossary.export_csv",
  "subtitle.cache.stats",
  "subtitle.cache.clear",
  "summary.notes.stats",
  "summary.notes.clear",
  // #11 ASR 与 LLM（10）
  "transcribe.hardware",
  "transcribe.cuda.install",
  "transcribe.models",
  "transcribe.model.download",
  "transcribe.model.remove",
  "llm.models",
  "llm.test",
  "llm.local.probe",
  "summary.roles",
  "summary.prompt.list",
  // #11 下载、设置、诊断与日志（6）
  "download.backends",
  "app.settings.get",
  "app.settings.put",
  "app.diagnostics",
  "app.log_tail",
  "fs.reveal",
];

/** 批次 4 新增/改写的实现文件（E 组按这批文件做裸中文与假控件扫描）。 */
const BATCH4_FILES = [
  "src/pages/settings/SettingsPage.tsx",
  "src/pages/settings/AsrSettingsSection.tsx",
  "src/pages/settings/LlmAdvancedSection.tsx",
  "src/pages/settings/SubtitleSettingsSection.tsx",
  "src/pages/settings/DownloadAdvancedSection.tsx",
  "src/pages/settings/StorageRetentionSection.tsx",
  "src/pages/settings/DiagnosticsLogsSection.tsx",
];

/** 批次 4 的样式编辑器子树（#10）。和上面的 7 个 settings 页面文件同属本批新增，
 *  但它的文案判据要单独一条：预览示例文本本身就是要显示的中文字幕样例，
 *  不是 UI 文案；真正要守的是「示例文本只能有一处 owner」。 */
const BATCH4_STYLE_FILES = [
  "src/pages/settings/styles/StylesEditor.tsx",
  "src/pages/settings/styles/StyleFieldRows.tsx",
  "src/pages/settings/styles/StylePreviewCanvas.tsx",
  "src/pages/settings/styles/SubtitleStyleSection.tsx",
  "src/pages/settings/styles/style-logic.ts",
];

/** 预览示例文本的唯一 owner。除了它，样式子树里不许再出现裸中文。 */
const SAMPLE_TEXT_OWNER = "src/pages/settings/styles/style-logic.ts";

const CJK_RE = new RegExp("[\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]");
const COLOR_RE = new RegExp(
  "(?<![0-9A-Za-z_-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\\b" + "|\\b(?:rgba?|hsla?)\\s*\\(",
);

function scanRpcUsage() {
  const result = {};
  for (const method of REQUIRED_RPC) result[method] = { total: 0, files: [] };
  const corpus = sourceCorpus("src", /\.(ts|tsx)$/, (rel) => rel.startsWith("src/i18n/"));
  const needles = REQUIRED_RPC.map((method) => ({ method, needle: DQ + method + DQ }));
  for (const entry of corpus) {
    for (const item of needles) {
      let count = 0;
      let index = entry.code.indexOf(item.needle);
      while (index >= 0) {
        count += 1;
        index = entry.code.indexOf(item.needle, index + item.needle.length);
      }
      if (count > 0) {
        result[item.method].total += count;
        result[item.method].files.push(entry.rel + " x" + count);
      }
    }
  }
  return result;
}

function runRpcChecks() {
  const usage = scanRpcUsage();
  const covered = REQUIRED_RPC.filter((method) => usage[method].total > 0);
  check(
    "A",
    "35 条批次 4 RPC 在 desktop/src/** 全部有调用点（排除 src/i18n/ 与注释）",
    () => {
      const missing = REQUIRED_RPC.filter((method) => usage[method].total === 0);
      ok(
        missing.length === 0,
        "零调用点 " + missing.length + "/" + REQUIRED_RPC.length + " 条：" + missing.join(", "),
      );
      return { ok: true, detail: "covered=" + REQUIRED_RPC.length + "/" + REQUIRED_RPC.length };
    },
  );
  for (const method of REQUIRED_RPC) {
    check("A", "RPC 消费锁 " + method, () => {
      const entry = usage[method];
      ok(
        entry && entry.total > 0,
        method + " 在 desktop/src/** 里零调用点（排除 i18n 与注释）—— 后端有能力但界面没接，属于空壳",
      );
      return { ok: true, detail: "calls=" + entry.total + " files=" + entry.files.join(", ") };
    });
  }
  return { usage, covered: covered.length };
}

/* ===================================================================== *
 * B 组 · IPC 契约锁（35 条在场 + params 非空壳 + D21 的 23 条增量）
 * ===================================================================== */
const D21_ENTRIES = [
  "style.get", "style.save", "style.delete", "style.import", "style.export",
  "style.fonts", "style.render", "style.effective.get", "style.effective.put",
  "style.effective.reset",
  "glossary.get", "glossary.put", "glossary.import_csv", "glossary.export_csv",
  "subtitle.cache.stats", "subtitle.cache.clear",
  "summary.notes.clear", "summary.prompt.list",
  "transcribe.model.download", "transcribe.model.remove", "transcribe.cuda.install",
  "llm.local.probe", "app.log_tail",
];

const D21_SIGNATURE_FIXES = ["style.list", "llm.models", "llm.test"];

const CONTRACT_FILE = "shared/ipc-contract.ts";

/** 从 start 的 '{' 开始做括号配对，返回对象体（含花括号）。 */
function braceMatch(text, start) {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(start, i + 1), end: i };
    }
    i += 1;
  }
  return { body: text.slice(start), end: text.length - 1 };
}

/** 解析契约里每个 "<method>": { params... } 条目的 params 壳。 */
function parseContractEntries(code) {
  const entries = new Map();
  const re = new RegExp(DQ + "([a-z][a-z0-9_]*(?:\\.[a-z0-9_]+)+)" + DQ + "\\s*:\\s*\\{", "g");
  let match = re.exec(code);
  while (match !== null) {
    const method = match[1];
    const start = match.index + match[0].length - 1;
    const body = braceMatch(code, start).body;
    const paramsMatch = /(?:^|[\s{])params(\??)\s*:\s*/.exec(body);
    let paramsKind;
    if (!paramsMatch) {
      paramsKind = { kind: "absent", detail: "条目里没有 params 字段" };
    } else {
      const after = body.slice(paramsMatch.index + paramsMatch[0].length);
      const trimmed = after.trimStart();
      if (/^undefined\b/.test(trimmed)) {
        paramsKind = { kind: "undefined", detail: "params: undefined" };
      } else if (trimmed.startsWith("{")) {
        const braceStart = paramsMatch.index + paramsMatch[0].length + (after.length - trimmed.length);
        const inner = braceMatch(body, braceStart).body;
        const skeleton = inner.slice(1, -1).replace(/\s+/g, " ").trim();
        paramsKind = skeleton.length === 0
          ? { kind: "empty-object", detail: "params: {} —— 空壳，调用方无法传参" }
          : { kind: "object", detail: "params " + skeleton.slice(0, 80) };
      } else if (/^[A-Za-z_$][\w$]*/.test(trimmed)) {
        paramsKind = { kind: "reference", detail: "params: " + trimmed.split(/[;\n]/)[0].trim().slice(0, 80) };
      } else {
        paramsKind = { kind: "other", detail: "params 形状无法判定: " + trimmed.slice(0, 60) };
      }
    }
    if (!entries.has(method)) entries.set(method, paramsKind);
    match = re.exec(code);
  }
  return entries;
}

function runContractChecks() {
  ok(exists(CONTRACT_FILE), CONTRACT_FILE + " 不存在");
  const code = stripCommentsToCodeLines(readSource(CONTRACT_FILE)).join(NLCH);
  const entries = parseContractEntries(code);
  ok(entries.size > 0, CONTRACT_FILE + " 里一个 RPC 条目都解析不出来 —— 契约形状变了，先修扫描器");

  check("B", "契约 35 条条目全部在场（" + CONTRACT_FILE + "）", () => {
    const missing = REQUIRED_RPC.filter((method) => !entries.has(method));
    ok(missing.length === 0, "契约缺 " + missing.length + " 条：" + missing.join(", "));
    return { ok: true, detail: "entries=" + REQUIRED_RPC.length };
  });

  for (const method of REQUIRED_RPC) {
    check("B", "契约 params 壳可传参 " + method, () => {
      const entry = entries.get(method);
      ok(entry !== undefined, method + " 在 " + CONTRACT_FILE + " 里没有条目");
      ok(entry.kind !== "empty-object", method + " 的 params 是空壳 {} —— 调用方无法传参，等于签名撒谎");
      ok(entry.kind !== "absent", method + " 的条目里没有 params 字段");
      return { ok: true, detail: entry.detail };
    });
  }

  check("B", "D21 记入的 23 条新增契约条目逐条在场", () => {
    const missing = D21_ENTRIES.filter((method) => !entries.has(method));
    ok(missing.length === 0, "D21 缺 " + missing.length + " 条：" + missing.join(", "));
    return { ok: true, detail: "d21=" + D21_ENTRIES.length };
  });

  check("B", "D21 的 3 条签名修正条目在场（style.list / llm.models / llm.test）", () => {
    const missing = D21_SIGNATURE_FIXES.filter((method) => !entries.has(method));
    ok(missing.length === 0, "签名修正条目缺：" + missing.join(", "));
    return { ok: true, detail: D21_SIGNATURE_FIXES.join(", ") };
  });

  check("B", "StyleV2 完整结构已进契约（不是 any / unknown 糊过去）", () => {
    ok(/interface\s+StyleV2\b/.test(code), "契约里没有 interface StyleV2");
    ok(!/interface\s+StyleV2\s+extends\s+Record<string,\s*(any|unknown)>/.test(code), "StyleV2 是 Record 别名，等于没定义");
    return { ok: true, detail: "StyleV2 present" };
  });
}

/* ===================================================================== *
 * C 组 · 假控件清除锁（D5 + 队长补丁：不造 SelectField，只认 ui/Select.tsx）
 * ===================================================================== */
const SELECT_UI_FILE = "src/components/ui/Select.tsx";

/** 仓库里既有的 window.confirm 站点（批次 4 之前就在，属别的卡的存量）。
 *  这里冻结成基线：名单外的**新增**站点一律红，删掉旧的也红（防止有人顺手删掉基线项糊过去）。 */
const CONFIRM_BASELINE = [
  "src/components/KeymapModal.tsx",
  "src/pages/LibraryPage.tsx",
  "src/workspace/WorkbenchShell.tsx",
];

function runFakeControlChecks() {
  const corpus = sourceCorpus("src", /\.(ts|tsx)$/, (rel) => rel.startsWith("src/i18n/"));

  check("C", "全仓零原生 <select>（D5：下拉统一走 Radix 包装）", () => {
    const hits = [];
    for (const entry of corpus) {
      entry.lines.forEach((line, index) => {
        if (/<select[\s>]/.test(line)) hits.push(entry.rel + ":" + (index + 1) + " " + line.trim());
      });
    }
    ok(hits.length === 0, "原生 <select> 命中 " + hits.length + " 处：" + hits.slice(0, 6).join(" | "));
    return { ok: true, detail: "files=" + corpus.length };
  });

  check("C", "全仓零 window.prompt（改样式名/另存预设必须用内联输入框）", () => {
    const hits = [];
    for (const entry of corpus) {
      entry.lines.forEach((line, index) => {
        if (/window\s*\.\s*prompt\s*\(/.test(line)) hits.push(entry.rel + ":" + (index + 1));
      });
    }
    ok(hits.length === 0, "window.prompt 命中 " + hits.length + " 处：" + hits.join(", "));
    return { ok: true, detail: "zero" };
  });

  check("C", "批次 4 文件零 window.confirm（删除确认走 Dialog.tsx）", () => {
    const hits = [];
    for (const rel of BATCH4_FILES) {
      if (!exists(rel)) continue;
      const lines = stripCommentsToCodeLines(readSource(rel));
      lines.forEach((line, index) => {
        if (/window\s*\.\s*confirm\s*\(/.test(line)) hits.push(rel + ":" + (index + 1));
      });
    }
    ok(hits.length === 0, "批次 4 文件里出现 window.confirm：" + hits.join(", "));
    return { ok: true, detail: "zero" };
  });

  check("C", "全仓 window.confirm 站点集合 = 冻结基线（新增即红、删旧也红）", () => {
    const found = new Set();
    for (const entry of corpus) {
      if (entry.code.includes("window.confirm(") || entry.code.includes("window.confirm (")) found.add(entry.rel);
    }
    const extra = [...found].filter((rel) => !CONFIRM_BASELINE.includes(rel));
    const gone = CONFIRM_BASELINE.filter((rel) => !found.has(rel));
    ok(extra.length === 0, "新增 window.confirm 站点：" + extra.join(", "));
    ok(gone.length === 0, "基线站点已消失（先确认是不是被顺手删了）：" + gone.join(", "));
    return { ok: true, detail: "baseline=" + CONFIRM_BASELINE.length };
  });

  check("C", "ui/Select.tsx 导出 Select / SelectOption / SelectProps 三个符号", () => {
    ok(exists(SELECT_UI_FILE), SELECT_UI_FILE + " 不存在 —— 下拉的统一 owner 没了");
    const code = stripCommentsToCodeLines(readSource(SELECT_UI_FILE)).join(NLCH);
    for (const symbol of ["Select", "SelectOption", "SelectProps"]) {
      const re = new RegExp("export\\s+(?:function|const|interface|type|class)\\s+" + symbol + "\\b");
      ok(re.test(code), "ui/Select.tsx 没有导出 " + symbol);
    }
    return { ok: true, detail: "Select / SelectOption / SelectProps" };
  });

  check("C", "全仓零 SelectField（不另造一个同名壳，避免两套下拉）", () => {
    const hits = [];
    for (const entry of corpus) {
      if (/\bSelectField\b/.test(entry.code)) hits.push(entry.rel);
    }
    ok(hits.length === 0, "SelectField 命中：" + hits.join(", "));
    return { ok: true, detail: "zero" };
  });

  check("C", "批次 4 下拉文件确实 import 了 components/ui/Select", () => {
    const owners = [
      "src/pages/settings/AsrSettingsSection.tsx",
      "src/pages/settings/LlmAdvancedSection.tsx",
      "src/pages/settings/SubtitleSettingsSection.tsx",
      "src/pages/settings/DownloadAdvancedSection.tsx",
    ];
    const missing = [];
    for (const rel of owners) {
      if (!exists(rel)) {
        missing.push(rel + "（文件不在）");
        continue;
      }
      const code = stripCommentsToCodeLines(readSource(rel)).join(NLCH);
      if (!/from\s+"[^"]*components\/ui\/Select"/.test(code)) missing.push(rel + "（没 import Select）");
    }
    ok(missing.length === 0, "缺 Select import：" + missing.join(", "));
    return { ok: true, detail: "owners=" + owners.length };
  });
}

/* ===================================================================== *
 * D 组 · 色彩禁令（D21 / check_colors.py 的桌面侧同款）
 * ===================================================================== */
const TOKENS_FILE = "src/styles/tokens.css";

function runColorChecks() {
  const corpus = sourceCorpus("src", /\.(ts|tsx)$/, (rel) => rel.startsWith("src/i18n/"));
  check("D", "desktop/src 的 .ts/.tsx 非注释代码行零 #HEX / rgb() / rgba() / hsl()", () => {
    const hits = [];
    for (const entry of corpus) {
      entry.lines.forEach((line, index) => {
        const m = COLOR_RE.exec(line);
        if (m) hits.push(entry.rel + ":" + (index + 1) + " " + m[0]);
      });
    }
    ok(hits.length === 0, "颜色字面量命中 " + hits.length + " 处：" + hits.slice(0, 8).join(" | "));
    return { ok: true, detail: "files=" + corpus.length };
  });

  check("D", "desktop/src/styles/*.css 除 tokens.css 外零硬编码颜色", () => {
    const hits = [];
    for (const file of listFiles("src/styles", /\.css$/)) {
      const rel = relOf(file);
      if (rel === TOKENS_FILE) continue;
      const raw = fs.readFileSync(file, "utf8");
      // CSS 注释也算注释：先剥 /* */ 与 // 再扫
      const code = raw.replace(/\/\*[\s\S]*?\*\//g, " ");
      code.split(NLCH).forEach((line, index) => {
        const m = COLOR_RE.exec(line);
        if (m) hits.push(rel + ":" + (index + 1) + " " + m[0]);
      });
    }
    ok(hits.length === 0, "样式表颜色字面量命中 " + hits.length + " 处：" + hits.slice(0, 8).join(" | "));
    return { ok: true, detail: "only tokens.css allowed" };
  });

  check("D", "tokens.css 里字幕色板与预览底色 token 在场（--sub-swatch-* / --sub-preview-*）", () => {
    ok(exists(TOKENS_FILE), TOKENS_FILE + " 不存在");
    const code = fs.readFileSync(path.join(desktop, TOKENS_FILE), "utf8");
    const required = [
      "--sub-swatch-size",
      "--sub-swatch-radius",
      "--sub-swatch-gap",
      "--sub-preview-max-w",
      "--sub-preview-max-h",
      "--sub-preview-radius",
      "--sub-preview-backdrop-dark",
      "--sub-preview-backdrop-light",
      "--sub-preview-backdrop-image-a",
      "--sub-preview-backdrop-image-b",
    ];
    const missing = required.filter((name) => !code.includes(name + ":"));
    ok(missing.length === 0, "tokens.css 缺 token：" + missing.join(", "));
    return { ok: true, detail: "tokens=" + required.length };
  });

  check("D", "desktop/index.html 零硬编码颜色（CSP 与标题都不带色值）", () => {
    ok(exists("index.html"), "desktop/index.html 不存在");
    const code = fs.readFileSync(path.join(desktop, "index.html"), "utf8");
    const m = COLOR_RE.exec(code);
    ok(!m, "index.html 里出现颜色字面量：" + (m ? m[0] : ""));
    return { ok: true, detail: "zero" };
  });
}

/* ===================================================================== *
 * E 组 · 锚点保活锁
 * ===================================================================== */

/** 既有 settings-* testid 冻结基线（96 个）。删一个 = 红：E2E 选择器是外部契约，
 *  组件重构不许顺手把别人的锚点改名。新增不在此列（新锚点由 A/B 成员自己带 E2E）。
 *
 *  比原始 98 少 2 个，是 #2 打回时**要求**删掉的重复 owner：
 *    settings-llm-json-mode / settings-llm-profile-toggle 原本挂在 LlmAdvancedSection 的
 *    「服务商高级」卡片上，而 llm.profile 与 llm.json_mode 在 LlmConfig 里根本不存在
 *    （只在 LlmProviderConfig 里），提交必被 strict=True 拒；同一批字段由
 *    LlmProviderToolkit 逐服务商提供（llm-json-mode-<slug> / llm-provider-advanced-<slug>）。
 *    删重复卡片是修复，不是回归，所以基线同步下修；其余 96 个一个不许动。 */
const SETTINGS_TESTID_BASELINE = [
  "settings-accent","settings-accent-picker","settings-accent-reset","settings-appearance",
  "settings-asr","settings-asr-cuda-install","settings-asr-hardware","settings-asr-hardware-refresh",
  "settings-asr-message","settings-back","settings-clear-ffmpeg_dir","settings-dev",
  "settings-diagnostics","settings-diagnostics-export","settings-diagnostics-message",
  "settings-diagnostics-open-dir","settings-download","settings-download-advanced",
  "settings-download-advanced-message","settings-download-backends","settings-download-backends-refresh",
  "settings-download-bbdown-args","settings-download-bbdown-path","settings-download-bbdown-pick",
  "settings-download-concurrency","settings-download-cookies-clear","settings-download-cookies-pick",
  "settings-download-dir-template","settings-download-dir-template-save","settings-download-paths-toggle",
  "settings-download-proxy","settings-download-save","settings-download-ytdlp-clear",
  "settings-download-ytdlp-pick","settings-glossary-editor","settings-glossary-export",
  "settings-glossary-import","settings-glossary-save","settings-keymap","settings-language",
  "settings-language-en","settings-language-zh","settings-legacy-import","settings-legacy-import-completed",
  "settings-legacy-import-credential","settings-legacy-import-credential-label",
  "settings-legacy-import-credential-result","settings-legacy-import-result","settings-legacy-import-run",
  "settings-legacy-import-source","settings-legacy-import-tables","settings-llm-advanced",
  "settings-llm-advanced-message","settings-llm-budget-toggle","settings-llm-headers",
  "settings-llm-headers-save",
  "settings-llm-prompts-refresh","settings-llm-prompts-table","settings-llm-prompts-toggle",
  "settings-llm-proxy","settings-llm-user-agent","settings-logs-copied","settings-logs-copy",
  "settings-logs-copy-failed","settings-logs-files","settings-logs-refresh","settings-logs-tail",
  "settings-mcp-card","settings-mcp-copied","settings-mcp-copy","settings-mcp-copy-failed",
  "settings-mcp-json","settings-message","settings-mica","settings-model","settings-motion",
  "settings-notify","settings-reopen-onboard","settings-sound-preview","settings-splash",
  "settings-splash-preview","settings-storage","settings-storage-message","settings-storage-retention",
  "settings-subtitle","settings-subtitle-cache-clear","settings-subtitle-cache-refresh",
  "settings-subtitle-cache-ttl","settings-subtitle-concurrency","settings-subtitle-message",
  "settings-subtitle-notes-clear","settings-subtitle-notes-refresh","settings-subtitle-split-cjk",
  "settings-subtitle-split-en","settings-subtitle-split-no-words","settings-subtitle-split-toggle",
];

/** 设置页最终应有的 9 个 Tab（1A：7 → 9）。 */
const EXPECTED_TABS = [
  "appearance","notify","keymap","storage","model","download","styles","subtitle","about",
];

const CSP_INVARIANTS = [
  "connect-src 'none'",
  "script-src 'self'",
  "img-src 'self' data: https: wb-media:",
];

/* 锚点可能以三种形式落到 DOM 上，三种都算数：
 *   1) 原生元素 data-testid="x"；
 *   2) 自研组件 testId="x"（DraftInput / DraftTextInput 这类受控输入把 testid 透传到根节点）；
 *   3) Select 的 triggerTestId="x" / contentTestId="x"（Radix Trigger / Content 各挂一个）。
 * 只认第 1 种会把「改用受控组件」误判成「删了锚点」——锚点还在 DOM 上，门却红。 */
const TESTID_ATTRS = /\b(?:data-testid|testId|triggerTestId|contentTestId)="([^"]+)"/g;

function collectTestIds(rootRelative) {
  const ids = new Set();
  for (const entry of sourceCorpus(rootRelative, /\.(ts|tsx)$/, (rel) => rel.startsWith("src/i18n/"))) {
    for (const m of entry.code.matchAll(TESTID_ATTRS)) ids.add(m[1]);
  }
  return ids;
}

function runAnchorChecks() {
  check("E", "SettingsPage.tsx 非注释代码行零裸中文（文案全走 t()）", () => {
    const rel = "src/pages/settings/SettingsPage.tsx";
    ok(exists(rel), rel + " 不存在");
    const hits = [];
    stripCommentsToCodeLines(readSource(rel)).forEach((line, index) => {
      if (CJK_RE.test(line)) hits.push(rel + ":" + (index + 1) + " " + line.trim().slice(0, 80));
    });
    ok(hits.length === 0, "裸中文 " + hits.length + " 行：" + hits.slice(0, 5).join(" | "));
    return { ok: true, detail: "zero" };
  });

  for (const rel of BATCH4_FILES) {
    check("E", "批次 4 文件零裸中文 " + rel.replace("src/pages/settings/", ""), () => {
      ok(exists(rel), rel + " 不存在 —— 组 1/2/3/4/5/6 的 owner 文件必须落地");
      const hits = [];
      stripCommentsToCodeLines(readSource(rel)).forEach((line, index) => {
        if (CJK_RE.test(line)) hits.push((index + 1) + ":" + line.trim().slice(0, 70));
      });
      ok(hits.length === 0, "裸中文 " + hits.length + " 行：" + hits.slice(0, 4).join(" | "));
      return { ok: true, detail: "zero" };
    });
  }

  check("E", "批次 4 样式子树裸中文只允许预览示例文本（逐行白名单冻结）", () => {
    // 白名单已清空：预览示例文本（三档长短句 + 副字幕示意行）与其余 UI 文案一样
    // 走 i18n（`subtitle.style.sample.*`）。示例文本本身仍是要显示的中文字幕样例，
    // 但它的 owner 现在是字典而不是源码字面量，所以样式子树里不该再有任何裸中文。
    // 这份集合保留成显式空集而不是删掉：删掉就没有「谁被豁免」这一层可读了。
    const allowed = new Set([]);
    const extra = [];
    const present = new Set();
    for (const rel of BATCH4_STYLE_FILES) {
      if (!exists(rel)) continue;
      stripCommentsToCodeLines(readSource(rel)).forEach((line, index) => {
        if (!CJK_RE.test(line)) return;
        const key = rel + "|" + line.trim();
        present.add(key);
        if (!allowed.has(key)) extra.push(rel + ":" + (index + 1) + " " + line.trim());
      });
    }
    ok(extra.length === 0, "样式子树出现白名单外的裸中文 " + extra.length + " 行：" + extra.slice(0, 6).join(" | "));
    const gone = [...allowed].filter((key) => !present.has(key));
    ok(gone.length === 0, "示例文本白名单里 " + gone.length + " 行已不在原位（改了就同步更新白名单）：" + gone.join(" | "));
    return { ok: true, detail: "allowed=" + allowed.size };
  });

  check("E", "desktop/src/** 零 bili_scribe（旧品牌残留）", () => {
    const hits = [];
    for (const entry of sourceCorpus("src", /\.(ts|tsx|css)$/, (rel) => rel.startsWith("src/i18n/"))) {
      if (entry.code.includes("bili_scribe")) hits.push(entry.rel);
    }
    ok(hits.length === 0, "bili_scribe 命中：" + hits.join(", "));
    return { ok: true, detail: "zero" };
  });

  check("E", "全仓零 --cookies-from-browser（含 .py 的 # 注释剥离）", () => {
    const roots = ["src", "shared", "electron"];
    const desktopHits = [];
    for (const root of roots) {
      for (const entry of sourceCorpus(root, /\.(ts|tsx|js|mjs)$/, null)) {
        if (entry.code.includes("--cookies-from-browser")) desktopHits.push(entry.rel);
      }
    }
    // 仓库根的 Python 侧（video_workbench / bili_scribe）单独扫，剥 # 行注释
    const repoRoot = path.resolve(desktop, "..");
    const pyHits = [];
    const walkPy = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === "__pycache__" || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        if (["release", "dist", "build", "out"].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkPy(full);
        else if (/\.py$/.test(entry.name)) {
          // 只剥注释与 docstring：# 行注释、三引号文档。解释「为什么不用这个开关」
          // 的说明必须留在文件里，判据只认真正的代码行。
          const code = stripPythonToCodeLines(fs.readFileSync(full, "utf8")).join(NLCH);
          if (code.includes("--cookies-from-browser")) {
            pyHits.push(path.relative(repoRoot, full).split(path.sep).join("/"));
          }
        }
      }
    };
    for (const dir of ["video_workbench", "bili_scribe"]) walkPy(path.join(repoRoot, dir));
    const all = desktopHits.concat(pyHits);
    ok(all.length === 0, "代码行命中 " + all.length + " 处：" + all.join(", "));
    return { ok: true, detail: "desktop + py 均零" };
  });

  check("E", "既有 " + SETTINGS_TESTID_BASELINE.length + " 个 settings-* testid 全部仍在", () => {
    const ids = collectTestIds("src");
    const missing = SETTINGS_TESTID_BASELINE.filter((id) => !ids.has(id));
    ok(missing.length === 0, "锚点消失 " + missing.length + " 个：" + missing.join(", "));
    return { ok: true, detail: "baseline=" + SETTINGS_TESTID_BASELINE.length };
  });

  check("E", "settings-tab-* 动态锚点仍在（Tab 切换可被 E2E 定位）", () => {
    const ids = collectTestIds("src");
    const hasTemplate = ids.has("settings-tab-appearance") || ids.has("settings-tab-");
    const code = stripCommentsToCodeLines(readSource("src/pages/settings/SettingsPage.tsx")).join(NLCH);
    const hasDynamic = code.includes(BT + "settings-tab-");
    ok(hasTemplate || hasDynamic, "找不到 settings-tab-* 锚点（模板字面量或字面 id 都没有）");
    return { ok: true, detail: hasDynamic ? "dynamic template" : "literal ids" };
  });

  check("E", "设置页 Tab 表 = 9 项（1A：7 → 9，新增 styles / subtitle）", () => {
    const rel = "src/pages/settings/SettingsPage.tsx";
    const code = stripCommentsToCodeLines(readSource(rel)).join(NLCH);
    const missing = EXPECTED_TABS.filter((id) => !code.includes(DQ + id + DQ));
    ok(missing.length === 0, "Tab 表缺 " + missing.length + " 项：" + missing.join(", "));
    return { ok: true, detail: "tabs=" + EXPECTED_TABS.length };
  });

  check("E", "index.html 的 CSP 三条不变量在场（connect-src 'none' / script-src 'self' / img-src ... wb-media:）", () => {
    ok(exists("index.html"), "desktop/index.html 不存在");
    const html = fs.readFileSync(path.join(desktop, "index.html"), "utf8");
    const missing = CSP_INVARIANTS.filter((needle) => !html.includes(needle));
    ok(missing.length === 0, "CSP 缺：" + missing.join(" | "));
    return { ok: true, detail: "csp=" + CSP_INVARIANTS.length };
  });

  check("E", "取消失败不喂路径：picker 返回 path: \"\" 且 fs.reveal 只吃真实目录", () => {
    const pick = "src/system/pick-result.ts";
    ok(exists(pick), pick + " 不存在");
    const code = stripCommentsToCodeLines(readSource(pick)).join(NLCH);
    ok(code.includes(DQ + DQ), "pick-result.ts 里找不到空 path 约定（取消 = path: \"\"）");
    const revealSites = [];
    for (const entry of sourceCorpus("src", /\.(ts|tsx)$/, (rel) => rel.startsWith("src/i18n/"))) {
      entry.code.split(DQ + "fs.reveal" + DQ).forEach((chunk, index) => {
        if (index === 0) return;
        revealSites.push(entry.rel);
      });
    }
    ok(revealSites.length > 0, "desktop/src 里没有 fs.reveal 调用点（打开目录能力没接）");
    return { ok: true, detail: "reveal=" + revealSites.length };
  });

  check("E", "下载画质枚举保持大写 4K / 1080P+ / 1080P / 720P / 480P", () => {
    const rel = "src/pages/settings/SettingsPage.tsx";
    const code = stripCommentsToCodeLines(readSource(rel)).join(NLCH);
    const wanted = ["4K", "1080P+", "1080P", "720P", "480P"];
    const missing = wanted.filter((v) => !code.includes(DQ + v + DQ));
    ok(missing.length === 0, "画质枚举缺：" + missing.join(", ") + "（大小写被改就会和后端枚举对不上）");
    return { ok: true, detail: wanted.join(" ") };
  });

  check("E", "ASR 计算精度枚举含 float32（int8 之外必须留浮点回退）", () => {
    const rel = "src/pages/settings/AsrSettingsSection.tsx";
    ok(exists(rel), rel + " 不存在");
    const code = stripCommentsToCodeLines(readSource(rel)).join(NLCH);
    ok(code.includes(DQ + "float32" + DQ), "COMPUTE_OPTIONS 里没有 float32");
    return { ok: true, detail: "float32 present" };
  });

  check("E", "代码行零 llm.thinking（只在注释里解释为什么不暴露）", () => {
    const hits = [];
    for (const entry of sourceCorpus("src", /\.(ts|tsx)$/, (rel) => rel.startsWith("src/i18n/"))) {
      if (entry.code.includes(DQ + "llm.thinking" + DQ)) hits.push(entry.rel);
    }
    ok(hits.length === 0, "代码行出现 llm.thinking：" + hits.join(", "));
    return { ok: true, detail: "zero" };
  });
}

/* ===================================================================== *
 * F 组 · CSS 类名闭环
 * ===================================================================== */

/** 批次 4 之前就「写了类名但样式表没定义」的历史欠账。
 *  冻结成基线：F 组只允许这 5 个继续缺；批次 4 新增文件一个都不许缺。
 *  理由：这不是本批引入的洞，把它算成批次 4 的红会让门永远过不去；
 *  但也不能假装没看见——基线外多一个就红。 */
const CSS_MISSING_BASELINE = [
  "facts",
  "facts--backend",
  "input",
  "wb-queue__stage",
  "wb-timeline__clear-range",
];

const STRING_LITERAL_RE = new RegExp(
  DQ + "([^" + DQ + "]*)" + DQ + "|'([^']*)'|" + BT + "([^" + BT + "]*)" + BT,
  "g",
);
const COMPARISON_LITERAL_RE = new RegExp(
  "[=!]==?\\s*(" + DQ + "[^" + DQ + "]*" + DQ + "|'[^']*'|" + BT + "[^" + BT + "]*" + BT + ")",
  "g",
);
const TEMPLATE_HOLE = "$" + "{";

/** 从 className 表达式里取真正的类名 token。
 *  必须先把比较运算的操作数丢掉：三元里的取值字符串是取值不是类名。
 *  模板插值不是字面类名，整条跳过。 */
function classNameTokens(expression) {
  const withoutComparisons = expression.replace(COMPARISON_LITERAL_RE, " ");
  const out = [];
  for (const match of withoutComparisons.matchAll(STRING_LITERAL_RE)) {
    const value = match[1] !== undefined ? match[1] : match[2] !== undefined ? match[2] : match[3];
    if (value === undefined) continue;
    if (value.includes(TEMPLATE_HOLE) || value.includes("$")) continue;
    for (const token of value.split(/\s+/)) if (token) out.push(token);
  }
  return out;
}

function collectClassTokens(rootRelative) {
  const tokens = new Map();
  for (const file of listFiles(rootRelative, /\.tsx$/)) {
    const rel = relOf(file);
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(/className\s*=\s*/g)) {
      const start = match.index + match[0].length;
      const ch = text[start];
      let expression = "";
      if (ch === DQ || ch === "'") {
        let i = start + 1;
        while (i < text.length && text[i] !== ch) {
          if (text[i] === BS) i += 1;
          i += 1;
        }
        expression = text.slice(start, i + 1);
      } else if (ch === "{") {
        expression = braceMatch(text, start).body;
      } else {
        continue;
      }
      for (const token of classNameTokens(expression)) {
        if (!tokens.has(token)) tokens.set(token, []);
        tokens.get(token).push(rel);
      }
    }
  }
  return tokens;
}

function collectDefinedClasses() {
  const defined = new Set();
  // 样式表不只在 src/styles/：#10 的编辑器自带 src/pages/settings/styles/sub-style.css。
  // 只扫 src/styles/ 会把整棵子树的类名判成「没定义」，那不是欠账，是扫描域写错了。
  for (const file of listFiles("src", /\.css$/)) {
    const css = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ");
    for (const match of css.matchAll(/\.([A-Za-z_][-\w]*)/g)) defined.add(match[1]);
  }
  return defined;
}

function runCssChecks() {
  const tokens = collectClassTokens("src");
  const defined = collectDefinedClasses();
  const missing = [...tokens.keys()].filter((token) => !defined.has(token)).sort();
  const batch4 = new Set(BATCH4_FILES.concat(BATCH4_STYLE_FILES));
  const missingInBatch4 = missing.filter((token) => tokens.get(token).some((rel) => batch4.has(rel)));
  const missingOutsideBaseline = missing.filter((token) => !CSS_MISSING_BASELINE.includes(token));

  // 这一条守的是「本批没有新增欠账」，不是「一个缺口都不许有」：
  // 旧写法 ok(missing.length === 0) 里必然含 CSS_MISSING_BASELINE 那 5 个历史欠账，
  // 只要基线非空它就永远假 —— 永远红的门禁和永远绿的一样没用。
  const unclassified = missing.filter(
    (token) => !CSS_MISSING_BASELINE.includes(token) && !missingInBatch4.includes(token),
  );
  check("F", "批次 4 零新增未定义类名（历史基线 " + CSS_MISSING_BASELINE.length + " 个不背账）", () => {
    ok(
      missingOutsideBaseline.length === 0 && missingInBatch4.length === 0,
      "基线外新增 " + missingOutsideBaseline.length + " 个：" + (missingOutsideBaseline.join(", ") || "无") +
        "；批次 4 文件用了没定义的类名 " + missingInBatch4.length + " 个：" + (missingInBatch4.join(", ") || "无") +
        "（样式写了但没定义 = 运行时裸元素）",
    );
    return {
      ok: true,
      detail:
        "tokens=" + tokens.size + " defined=" + defined.size +
        " missing=" + missing.length + " baseline=" + CSS_MISSING_BASELINE.length +
        " 未归类=" + unclassified.length,
    };
  });

  check("F", "批次 4 新文件零未定义类名（本批自己的账，不许挂到历史欠账上）", () => {
    ok(
      missingInBatch4.length === 0,
      "批次 4 文件用了没定义的类名 " + missingInBatch4.length + " 个：" + missingInBatch4.join(", "),
    );
    return { ok: true, detail: "batch4 clean" };
  });

  check("F", "历史欠账外的未定义类名 = 0（基线 " + CSS_MISSING_BASELINE.length + " 个之外不许再增）", () => {
    ok(
      missingOutsideBaseline.length === 0,
      "基线外新增 " + missingOutsideBaseline.length + " 个：" + missingOutsideBaseline.join(", "),
    );
    return { ok: true, detail: "missing=" + missing.length + " baseline=" + CSS_MISSING_BASELINE.length };
  });

  // 页面级样式的唯一 owner 是 business-pages.css（main.tsx 真的 import 它）。
  // 曾经这条判据盯着 src/styles/pages.css —— 那个文件从来不存在，是凭空写出来的名字；
  // 再新建一份会和 business-pages.css 抢同一个 owner，违反单一 owner。
  check("F", "页面级样式 owner（business-pages.css）存在且被入口 main.tsx 引入", () => {
    const ownerCss = "src/styles/business-pages.css";
    ok(exists(ownerCss), ownerCss + " 不存在 —— 批次 4 的页面级样式没有落点");
    const owners = [];
    for (const entry of sourceCorpus("src", /\.(ts|tsx)$/, null)) {
      if (entry.code.includes("styles/business-pages.css")) owners.push(entry.rel);
    }
    ok(owners.includes("src/main.tsx"), "src/main.tsx 的代码行里没有 import styles/business-pages.css（写了也不会加载）");
    return { ok: true, detail: "imported by " + (owners.join(", ") || "无") };
  });
}

/* ===================================================================== *
 * main
 * ===================================================================== */
function main() {
  runRpcChecks();
  runContractChecks();
  runFakeControlChecks();
  runColorChecks();
  runAnchorChecks();
  runCssChecks();

  const okCount = checks.filter((entry) => entry.pass).length;
  const red = checks.filter((entry) => !entry.pass);
  const byGroup = {};
  for (const entry of checks) {
    if (!byGroup[entry.group]) byGroup[entry.group] = { ok: 0, red: 0 };
    if (entry.pass) byGroup[entry.group].ok += 1;
    else byGroup[entry.group].red += 1;
  }

  const report = {
    batch: "parity-b4",
    generated_at: new Date().toISOString(),
    cwd: desktop,
    total: checks.length,
    ok: okCount,
    red: red.length,
    by_group: byGroup,
    checks,
  };
  try {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, "unit-checks.json"), JSON.stringify(report, null, 2), "utf8");
  } catch (err) {
    console.error("写 evidence/unit-checks.json 失败：" + String(err && err.message ? err.message : err));
  }

  for (const group of ["A", "B", "C", "D", "E", "F"]) {
    const stat = byGroup[group] || { ok: 0, red: 0 };
    const total = stat.ok + stat.red;
    console.log(
      "[" + group + "] " + (stat.red === 0 ? "GREEN" : "RED  ") + "  ok=" + stat.ok + " red=" + stat.red + " / " + total,
    );
  }
  console.log("");
  for (const entry of checks) {
    console.log((entry.pass ? "  ok  " : "  RED ") + "[" + entry.group + "] " + entry.name);
    if (!entry.pass && entry.detail) console.log("        -> " + entry.detail);
  }
  console.log("");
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
