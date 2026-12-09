#!/usr/bin/env node
/**
 * e2e/parity-b3/run.mjs —— Sublate Parity 批次 3 真窗闭环 E2E。
 * ---------------------------------------------------------------------------
 * 唯一写者：t3-verify。只写 desktop/e2e/parity-b3/**；不修改任何产品源码。
 *
 * 覆盖（批次 3：合并导出清理补齐 + 素材库全量，方案 A1）：
 *   A  unit-checks.mjs 退出码 0（纯逻辑 / 16 条 RPC 锁 / 假控件锁 / CSP / 排序枚举 / 阶段映射）。
 *   B  16 条 RPC 在 desktop/src/**（排除 i18n）非注释代码行有调用点。
 *   C  假控件清除锁：MergePage 及其子组件的 8 个 token 全部消失。
 *   D  CSP 锁：img-src 含 wb-media:；connect-src 'none' 仍在；script-src 仍 'self' 且无 unsafe-eval。
 *   E  合法排序枚举锁：SORT_VALUES 恰好 4 项 === {created_desc, created_asc, collection_index, title}，
 *      源码非注释行零 title_asc / duration_desc。
 *   F  阶段映射 8 项全覆盖：STAGE_KEYS 与后端 stages.py 的 STAGE_ORDER 逐字同序；label 8 条互不相同；
 *      stageLabel 有 unknown 回落；真窗阶段 Chips 数 === 1 + 8。
 *   G  Merge 真窗：零假控件 + 预检差异表 ≥1 行 + 排序上移/下移/删除/反转/清空真实改变顺序 +
 *      合并历史表（时间/名称/模式/状态/体积）+「打开成片目录」走 merge.reveal_output 且 params 只有 merge_id。
 *   H  Library 真窗：阶段 Chips（全部计数 === total）+ 点阶段 offset 归 0 + 排序重请求 + limit 50→20 重请求 +
 *      导入三类计数可见 + 归档真实回读 + 缺失文件红标 + 缩略图 200 且零破图 + 代理按钮文案与 tooltip。
 *   I  双视口 1280x800 / 1100x720：library-table 第 5/6 列（体积 / 创建时间）不裁切且零横向重叠，各截一张图。
 *   J  事件与文案铁律：src 零 window.addEventListener 挂 job.finished / library.changed / media.proxy.status；
 *      中文字面量含 {xxx} 却不在 t() 调用里 = 占位符残留；Select 的「全部」选项值必须是空串。
 *   K  T2 交付形状：.wb-field__label 带 white-space: nowrap；复选框走 .wb-check（框在左字在右，无 row-reverse）。
 *   Z  四份真实用户配置 sha256 跑前跑后逐字一致。
 *
 * 断言失败分两类，绝不互相掩盖：
 *   ① testId 缺失 —— check 名字里明写「testId 缺失」，detail 列出缺的名字；
 *   ② testId 在但断言不过 —— detail 给实际值 vs 期望值。
 * 缺 testId 不许静默变成 skip（那等于假绿）。
 *
 * RPC 参数断言靠 installRpcTap()：优先在主进程替换 ipcMain 的 wb:rpc invoke 处理器（能如实看见
 * params === undefined），退而求其次包渲染层的 window.wbDesktop。两条都装不上时该组断言直接记红并说明原因。
 *
 * 退出码：0 = PASS、1 = 有红、2 = 无法起窗 / 产品阻塞（BLOCKED）。
 *
 * 注意：本文件在 t3-verify 的沙箱里**未执行**（真窗口 E2E 归 AGY 宿主机）。
 * 所有 testId / RPC 名均按 desktop/src 现读产物写成；T2 未落地的 testId 会被明确记红，不会被跳过。
 */
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const evidenceDir = path.join(here, "evidence");
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE = process.env.WB_PYTHON_EXE || "C:\\anaconda\\python.exe";

const VIEWPORTS = [
  { width: 1280, height: 800, tag: "1280x800" },
  { width: 1100, height: 720, tag: "1100x720" },
];

/** 四份真实用户配置：跑前跑后 sha256 必须逐字一致。 */
const REAL_CONFIGS = [
  { label: ".bili-scribe/config.yaml", file: path.join(os.homedir(), ".bili-scribe", "config.yaml") },
  { label: ".bili-scribe/workbench.json", file: path.join(os.homedir(), ".bili-scribe", "workbench.json") },
  { label: ".video-workbench/config.yaml", file: path.join(os.homedir(), ".video-workbench", "config.yaml") },
  { label: ".video-workbench/workbench.json", file: path.join(os.homedir(), ".video-workbench", "workbench.json") },
];

/** 本批必须被渲染层消费的 16 条 RPC（决策档 docs/decisions-sublate-parity.md 的批次 3 冻结清单）。 */
const REQUIRED_RPC = [
  "merge.sources",
  "merge.preflight",
  "merge.start",
  "merge.list",
  "merge.reveal_output",
  "library.list",
  "library.get",
  "library.archive",
  "library.delete_preview",
  "library.delete_many",
  "media.proxy.status",
  "media.proxy.ensure",
  "media.proxy.clear",
  "import.local",
  "fs.media",
  "fs.reveal",
];

/** 合并页必须彻底消失的假控件 token（导出队列 / 字幕模式 / 编码 / 硬件摘要）。 */
const FAKE_CONTROL_TOKENS = [
  "SUBTITLE_OPTIONS",
  "subtitleMode",
  "merge-subtitle",
  "merge-codec",
  "enqueueExport",
  "merge-enqueue",
  "export.queue.enqueue",
  "system.hardware.summary",
];

/** 本批静态契约扫描面（非注释代码行）。 */
const BATCH3_FILES = [
  "src/pages/MergePage.tsx",
  "src/pages/LibraryPage.tsx",
  "src/pages/merge-logic.ts",
  "src/pages/library-logic.ts",
  "src/styles/business-pages.css",
  "index.html",
  "shared/ipc-contract.ts",
  "src/components/ui/Toolbar.tsx",
];

/** 后端权威阶段枚举（video_workbench/core/stages.py STAGE_ORDER）。 */
const STAGE_ORDER = ["new", "downloaded", "subtitle", "transcribed", "summarized", "clipped", "merged", "published"];

/** 合法排序枚举（后端 video_workbench/infra/repo.py SORTS 的键）。 */
const SORT_ENUM = ["created_desc", "created_asc", "collection_index", "title"];

/** 必须走 window.wbDesktop.onEvent 的事件名。 */
const FORBIDDEN_DOM_EVENTS = ["job.finished", "library.changed", "media.proxy.status"];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = {};

function check(group, name, pass, detail) {
  checks.push({ group, name, pass: Boolean(pass), detail: detail === undefined ? null : detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + " :: " + JSON.stringify(detail === undefined ? null : detail));
  return Boolean(pass);
}

function block(group, title, evidence) {
  blocked.push({ group, title, evidence });
  console.log("[BLOCKED] " + group + " :: " + title + " :: " + JSON.stringify(evidence));
}

function asObj(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function asArr(value) {
  return Array.isArray(value) ? value : [];
}
function pickStr(obj, keys) {
  for (const key of keys) {
    const value = asObj(obj)[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}
function pickNum(obj, keys) {
  for (const key of keys) {
    const value = asObj(obj)[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}
function rel(file) {
  return path.relative(repo, file).split(path.sep).join("/");
}

/* ===================================================================== *
 * 证据：sha256 / PNG 尺寸 / 截图
 * ===================================================================== */
function sha256(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (error) {
    return "unreadable:" + String(error && error.code ? error.code : error);
  }
}

function pngSize(file) {
  try {
    const buf = fs.readFileSync(file);
    const sigOk = buf.length > 24 && buf.toString("ascii", 1, 4) === "PNG";
    return { ok: sigOk, width: sigOk ? buf.readUInt32BE(16) : 0, height: sigOk ? buf.readUInt32BE(20) : 0, bytes: buf.length };
  } catch (error) {
    return { ok: false, width: 0, height: 0, bytes: 0, error: String(error && error.message ? error.message : error) };
  }
}

async function shot(page, name) {
  const file = path.join(evidenceDir, name);
  await page.screenshot({ path: file });
  const size = pngSize(file);
  const info = { name, file: rel(file), width: size.width, height: size.height, bytes: size.bytes };
  screenshots.push(info);
  console.log("[shot] " + info.file + " " + info.width + "x" + info.height + " " + info.bytes + "B");
  return info;
}

/* ===================================================================== *
 * 隔离配置：照抄 parity-b1/b2 —— 副本落 %TEMP%，只改 storage 段
 * ===================================================================== */
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-p3-" + tag + "-"));
  const storageRoot = path.join(dir, "storage");
  const storage = {};
  for (const name of ["media", "cache", "models", "bin", "export", "logs"]) {
    const full = path.join(storageRoot, name);
    fs.mkdirSync(full, { recursive: true });
    storage[name] = full;
  }
  const asPosix = (value) => value.replace(/\\/g, "/");
  const quote = (value) => '"' + value + '"';
  const paths = {
    db_path: asPosix(path.join(storageRoot, "bili-scribe.db")),
    key_path: asPosix(path.join(storageRoot, "key.bin")),
    media_root: asPosix(storage.media),
    cache_root: asPosix(storage.cache),
    models_root: asPosix(storage.models),
    ffmpeg_dir: asPosix(storage.bin),
    export_dir: asPosix(storage.export),
  };
  const realConfig = path.join(os.homedir(), ".video-workbench", "config.yaml");
  const text = fs.readFileSync(realConfig, "utf8");
  const block =
    "storage:\n" + Object.keys(paths).map((key) => "  " + key + ": " + quote(paths[key]) + "\n").join("");
  const rewritten = text.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, block);
  if (rewritten === text) throw new Error("隔离配置改写失败：真实 config.yaml 里没找到 storage 段");
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(configPath, rewritten, "utf8");
  const scrub = (raw) => raw.split(asPosix(dir)).join("<ISO>").split(dir).join("<ISO>");
  if (scrub(rewritten).includes(os.homedir())) throw new Error("隔离配置里仍残留用户主目录绝对路径");
  const profileDir = path.join(dir, "electron-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  return { dir, configPath, storage, storageRoot, profileDir };
}

function seedIsolatedWorkbench(isolated) {
  const realFile = path.join(os.homedir(), ".video-workbench", "workbench.json");
  const doc = JSON.parse(fs.readFileSync(realFile, "utf8"));
  const storageRoot = isolated.storageRoot || path.join(isolated.dir, "storage");
  doc.storage = {
    ...(asObj(doc.storage)),
    db_path: path.join(storageRoot, "bili-scribe.db"),
    key_path: path.join(storageRoot, "key.bin"),
    media_root: isolated.storage.media,
    cache_root: isolated.storage.cache,
    models_root: isolated.storage.models,
    ffmpeg_dir: isolated.storage.bin,
    export_dir: isolated.storage.export,
  };
  doc.ui = asObj(doc.ui);
  // 首屏引导层会异步接管路由，把 wb-stage 卸掉；真窗口验收必须先关掉它。
  doc.ui.onboarded = true;
  doc.desktop = asObj(doc.desktop);
  doc.desktop.dev_tools_visible = true;
  const isolatedPrefix = isolated.dir.toLowerCase() + path.sep.toLowerCase();
  const leaked = Object.entries(doc.storage)
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .filter(([, value]) => !String(value).toLowerCase().startsWith(isolatedPrefix));
  if (leaked.length > 0) throw new Error("隔离 workbench.json 里仍有越界 storage 路径: " + JSON.stringify(leaked));
  const file = path.join(isolated.dir, "workbench.json");
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", "utf8");
  return { file, storageDb: doc.storage, leaked: leaked.length };
}

/* ===================================================================== *
 * 子进程：unit-checks.mjs（用临时文件做 stdio，沙箱禁命名管道）
 *
 * 只此一处起子进程，且用异步 spawn + 文件 stdio：
 *   - 沙箱禁命名管道，pipe 型 stdio 会 EPERM，所以 stdout/stderr 落临时文件再读回；
 *   - 沙箱同时禁 spawnSync 的同步嵌套，因此不用 spawnSync，也不在 node 里再起第二层
 *     node 去跑别的闸。
 * 静态闸（rpc / 假控件 / CSP / 枚举 / 阶段映射）在 unit-checks.mjs 里跑，本文件只消费
 * 它的 ok= red= total= 汇总行；真窗口断言才在这里跑。宿主机也可以直接
 * "node e2e/parity-b3/unit-checks.mjs" 单独跑一遍静态闸，不依赖本文件。
 * ===================================================================== */
function runCaptured(command, args, options) {
  const logFile = path.join(os.tmpdir(), "wb-p3-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".log");
  const fd = fs.openSync(logFile, "w");
  let result;
  try {
    result = spawn(command, args, { ...options, stdio: ["ignore", fd, fd] });
  } finally {
    fs.closeSync(fd);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      let text = "";
      try { text = fs.readFileSync(logFile, "utf8"); } catch { /* 忽略 */ }
      resolve({ ...payload, text });
    };
    result.on("exit", (code, signal) => finish({ status: code, signal, error: null }));
    result.on("error", (error) => finish({ status: null, signal: null, error }));
  });
}

async function runUnitChecks() {
  const result = await runCaptured(process.execPath, [path.join(here, "unit-checks.mjs")], { cwd: desktop, timeout: 300000 });
  const text = String(result.text || "");
  const lines = text.split(/\r?\n/).filter(Boolean);
  const summaryLine = lines.find((line) => line.startsWith("ok=")) || "";
  const parsed = /ok=(\d+)\s+red=(\d+)\s+total=(\d+)/.exec(summaryLine);
  return {
    exitCode: result.status,
    spawnError: result.error ? String(result.error.code || result.error) : null,
    summary: summaryLine,
    ok: parsed ? Number(parsed[1]) : null,
    red: parsed ? Number(parsed[2]) : null,
    total: parsed ? Number(parsed[3]) : null,
    tail: lines.slice(-6),
  };
}

/* ===================================================================== *
 * 源码扫描：一律只看非注释代码行
 * ===================================================================== */
function listSourceFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
    }
  };
  walk(path.join(desktop, "src"));
  return out;
}

/** 把注释替换成等长空白，保留行号对齐；返回按行数组。 */
function stripComments(text) {
  const out = [];
  let state = "code";
  let buffer = "";
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    const next = text[index + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") { state = "line"; index += 1; continue; }
      if (ch === "/" && next === "*") { state = "block"; index += 1; continue; }
      if (ch === "\"") { state = "dq"; buffer += ch; continue; }
      if (ch === "'") { state = "sq"; buffer += ch; continue; }
      if (ch === "`") { state = "tpl"; buffer += ch; continue; }
      buffer += ch;
      continue;
    }
    if (state === "line") {
      if (ch === "\n") { state = "code"; buffer += ch; }
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") { state = "code"; index += 1; }
      else if (ch === "\n") buffer += ch;
      continue;
    }
    if (state === "dq") {
      if (ch === "\\") { buffer += ch + (next || ""); index += 1; continue; }
      if (ch === "\"") state = "code";
      buffer += ch;
      continue;
    }
    if (state === "sq") {
      if (ch === "\\") { buffer += ch + (next || ""); index += 1; continue; }
      if (ch === "'") state = "code";
      buffer += ch;
      continue;
    }
    if (state === "tpl") {
      if (ch === "\\") { buffer += ch + (next || ""); index += 1; continue; }
      if (ch === "`") state = "code";
      buffer += ch;
      continue;
    }
  }
  for (const line of buffer.split("\n")) out.push(line);
  return out;
}

function codeLinesOf(file) {
  return stripComments(fs.readFileSync(file, "utf8")).map((line, index) => ({ no: index + 1, text: line }));
}

/** 16 条 RPC 的调用点计数（排除 i18n 与注释）。 */
function scanRpcUsage() {
  const counts = {};
  for (const method of REQUIRED_RPC) counts[method] = { total: 0, sites: [] };
  for (const file of listSourceFiles()) {
    if (file.includes(path.sep + "i18n" + path.sep)) continue;
    for (const line of codeLinesOf(file)) {
      for (const method of REQUIRED_RPC) {
        if (line.text.includes(method)) {
          counts[method].total += 1;
          if (counts[method].sites.length < 5) counts[method].sites.push(rel(file) + ":" + line.no);
        }
      }
    }
  }
  return counts;
}

/* ===================================================================== *
 * 静态锁（B/C/D/E/F/J/K）—— 与 unit-checks.mjs 同源口径，但这里额外核真窗可观测性
 * ===================================================================== */
function readBatchFile(relPath) {
  const file = path.join(desktop, relPath.split("/").join(path.sep));
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function runRpcChecks() {
  const scan = scanRpcUsage();
  readings.rpcScan = scan;
  const zero = REQUIRED_RPC.filter((method) => scan[method].total === 0);
  check("B", "16 条 RPC 在 desktop/src/**（排除 i18n、排除注释）全部有调用点", zero.length === 0, {
    required: REQUIRED_RPC.length,
    zeroCalls: zero,
    counts: Object.fromEntries(REQUIRED_RPC.map((method) => [method, scan[method].total])),
  });
}

function runFakeControlChecks() {
  const file = path.join(desktop, "src", "pages", "MergePage.tsx");
  const dir = path.join(desktop, "src", "pages");
  const files = [file];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && /^Merge.*\.tsx$/.test(entry.name)) files.push(path.join(dir, entry.name));
  }
  const hits = [];
  for (const candidate of files) {
    for (const line of codeLinesOf(candidate)) {
      for (const token of FAKE_CONTROL_TOKENS) {
        if (line.text.includes(token)) hits.push({ file: rel(candidate), no: line.no, token });
      }
    }
  }
  readings.fakeControls = { files: files.map(rel), hits };
  check("C", "合并页假控件 8 个 token 在非注释代码行全部消失（字幕模式 / 编码 / 导出队列 / 硬件摘要）", hits.length === 0, {
    tokens: FAKE_CONTROL_TOKENS,
    hits,
  });
}

function runCspChecks() {
  const html = readBatchFile("index.html");
  const meta = /<meta[^>]*http-equiv=["']Content-Security-Policy["'][^>]*content="([^"]*)"/i.exec(html);
  const policy = meta ? meta[1] : "";
  const directives = {};
  for (const chunk of policy.split(";")) {
    const parts = chunk.trim().split(/\s+/).filter(Boolean);
    if (parts.length > 0) directives[parts[0].toLowerCase()] = parts.slice(1);
  }
  readings.csp = { found: Boolean(meta), policy, directives };
  const imgSrc = (directives["img-src"] || []).join(" ");
  const connectSrc = (directives["connect-src"] || []).join(" ");
  const scriptSrc = (directives["script-src"] || []).join(" ");
  check("D", "CSP img-src 含 wb-media:（本地媒体走自定义协议）", Boolean(meta) && (directives["img-src"] || []).includes("wb-media:"), { imgSrc });
  check("D", "CSP connect-src 仍是 'none'（桌面壳零网络）", connectSrc.replace(/\s+/g, " ").trim() === "'none'", { connectSrc });
  check("D", "CSP script-src 仍只 'self' 且无 unsafe-eval", scriptSrc.trim() === "'self'", { scriptSrc });
}

function arrayLiteralStrings(source, symbol) {
  const match = new RegExp(symbol + "\\s*=\\s*\\[([\\s\\S]*?)\\]").exec(source);
  if (!match) return null;
  const out = [];
  const re = /["'`]([^"'`]+)["'`]/g;
  let hit = re.exec(match[1]);
  while (hit) {
    out.push(hit[1]);
    hit = re.exec(match[1]);
  }
  return out;
}

function runSortEnumChecks() {
  const source = readBatchFile("src/pages/library-logic.ts");
  const values = arrayLiteralStrings(source, "SORT_VALUES");
  const sorted = values ? [...values].sort() : null;
  const expected = [...SORT_ENUM].sort();
  readings.sortEnum = { values, expected: SORT_ENUM };
  check("E", "SORT_VALUES 恰好 4 项且 === {created_desc, created_asc, collection_index, title}", Boolean(values) && values.length === 4 && JSON.stringify(sorted) === JSON.stringify(expected), {
    actual: values,
    expected: SORT_ENUM,
  });
  const forbidden = [];
  for (const candidate of [path.join(desktop, "src", "pages", "library-logic.ts"), path.join(desktop, "src", "pages", "LibraryPage.tsx")]) {
    for (const line of codeLinesOf(candidate)) {
      for (const token of ["title_asc", "duration_desc"]) {
        if (line.text.includes(token)) forbidden.push({ file: rel(candidate), no: line.no, token });
      }
    }
  }
  readings.sortForbidden = forbidden;
  check("E", "源码非注释行零非法排序枚举 title_asc / duration_desc", forbidden.length === 0, forbidden);
}

function runStageMapChecks() {
  const source = readBatchFile("src/pages/library-logic.ts");
  const keys = arrayLiteralStrings(source, "STAGE_KEYS");
  const backendFile = path.join(repo, "video_workbench", "core", "stages.py");
  const backendText = fs.existsSync(backendFile) ? fs.readFileSync(backendFile, "utf8") : "";
  const backendMatch = /STAGE_ORDER\s*=\s*\[([\s\S]*?)\]/.exec(backendText);
  const backendKeys = backendMatch ? (backendMatch[1].match(/["']([^"']+)["']/g) || []).map((item) => item.slice(1, -1)) : [];
  readings.stageMap = { keys, backendKeys, backendFile: rel(backendFile), backendFound: Boolean(backendMatch) };
  check("F", "STAGE_KEYS 8 项且与后端 stages.py 的 STAGE_ORDER 逐字同序", Boolean(keys) && keys.length === 8 && JSON.stringify(keys) === JSON.stringify(backendKeys), {
    actual: keys,
    backend: backendKeys,
  });

  // 8 个阶段的 label 必须互不相同，且没有裸 new / subtitle 当标签。
  const labelBlock = /STAGE_LABELS\s*(?::[^=]+)?=\s*\{([\s\S]*?)\}/.exec(source);
  const labelKeys = labelBlock ? (labelBlock[1].match(/["']([^"']+)["']/g) || []).map((item) => item.slice(1, -1)) : [];
  readings.stageLabels = { labelKeys };
  check("F", "STAGE_LABELS 覆盖 8 个阶段且键名互不相同", labelKeys.length === 8 && new Set(labelKeys).size === 8, { labelKeys });

  const hasUnknownFallback = /stageLabel[\s\S]{0,400}?STAGE_UNKNOWN_LABEL/.test(source);
  check("F", "stageLabel 对未知阶段回落 STAGE_UNKNOWN_LABEL（不返回裸 key）", hasUnknownFallback, { hasUnknownFallback });
}

function runEventAndCopyChecks() {
  const offenders = [];
  const onEventUsers = [];
  for (const file of listSourceFiles()) {
    const lines = codeLinesOf(file);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.text.includes("addEventListener")) {
        const window = lines.slice(Math.max(0, index - 1), index + 3).map((item) => item.text).join("\n");
        for (const event of FORBIDDEN_DOM_EVENTS) {
          if (window.includes(event)) offenders.push({ file: rel(file), no: line.no, event });
        }
      }
      if (line.text.includes("onEvent")) onEventUsers.push(rel(file) + ":" + line.no);
    }
  }
  readings.eventLock = { offenders, onEventUsers };
  check("J", "src 零 window.addEventListener 挂 job.finished / library.changed / media.proxy.status", offenders.length === 0, { offenders, events: FORBIDDEN_DOM_EVENTS });
  check("J", "事件消费一律走 window.wbDesktop?.onEvent（至少一个真实消费点）", onEventUsers.length > 0, { onEventUsers: onEventUsers.slice(0, 8) });

  // 中文字符串字面量里带 {placeholder} 却不在 t() 调用里 = 占位符残留（排除 JSX 表达式如 <span>版本 {VAR}</span>）。
  const residue = [];
  const quotedCjkBrace = /["'`][^"'`\n]*[\u3400-\u4dbf\u4e00-\u9fff][^"'`\n]*\{[a-zA-Z_][a-zA-Z0-9_]*\}[^"'`\n]*["'`]/;
  for (const file of listSourceFiles()) {
    if (rel(file).startsWith("desktop/src/i18n/")) continue;
    for (const line of codeLinesOf(file)) {
      if (!quotedCjkBrace.test(line.text)) continue;
      if (/\bt\s*\(/.test(line.text)) continue;
      if (/^\s*\*/.test(line.text)) continue;
      residue.push({ file: rel(file), no: line.no, text: line.text.trim().slice(0, 160) });
    }
  }
  readings.placeholderResidue = residue;
  check("J", "中文字面量带 {占位符} 却不在 t() 调用里 = 0（无未替换模板残留）", residue.length === 0, residue.slice(0, 10));

  // Select 的「全部」必须是空串，不许 value="all" hack。
  const selectSrc = readBatchFile("src/components/ui/Select.tsx");
  const libLines = codeLinesOf(path.join(desktop, "src", "pages", "LibraryPage.tsx"));
  const allValueHack = libLines.filter((line) => /value:\s*["']all["']/.test(line.text)).map((line) => ({ no: line.no, text: line.text.trim().slice(0, 120) }));
  const emptyValueInLib = libLines.some((line) => /value:\s*["']["']/.test(line.text));
  readings.selectEmpty = { hasSentinel: selectSrc.includes("EMPTY_SENTINEL"), allValueHack, emptyValueInLib };
  check("J", "Select 组件用 EMPTY_SENTINEL 承载空串选项（Radix 禁 value=\"\"）", selectSrc.includes("EMPTY_SENTINEL"), { hasSentinel: selectSrc.includes("EMPTY_SENTINEL") });
  check("J", "素材库阶段「全部」选项值必须是空串，不许 value=\"all\" hack", allValueHack.length === 0 && emptyValueInLib, {
    offenders: allValueHack,
    emptyValueInLib,
  });
}

function cssRuleBlock(source, selector) {
  const index = source.indexOf(selector);
  if (index < 0) return "";
  const open = source.indexOf("{", index);
  if (open < 0) return "";
  let depth = 0;
  for (let cursor = open; cursor < source.length; cursor += 1) {
    if (source[cursor] === "{") depth += 1;
    else if (source[cursor] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, cursor);
    }
  }
  return "";
}

function runShapeChecks() {
  const cssFiles = [];
  const stylesDir = path.join(desktop, "src", "styles");
  if (fs.existsSync(stylesDir)) {
    for (const entry of fs.readdirSync(stylesDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".css")) cssFiles.push(path.join(stylesDir, entry.name));
    }
  }
  let nowrapFound = 0;
  let nowrapMissing = 0;
  const offenders = [];
  for (const file of cssFiles) {
    const text = fs.readFileSync(file, "utf8");
    const block = cssRuleBlock(text, ".wb-field__label");
    if (!block) continue;
    if (/white-space:\s*nowrap/.test(block)) nowrapFound += 1;
    else { nowrapMissing += 1; offenders.push(rel(file)); }
  }
  readings.fieldLabel = { cssFiles: cssFiles.map(rel), nowrapFound, nowrapMissing, offenders };
  check("K", "表单行内标签 .wb-field__label 带 white-space: nowrap（不折行不裁切）", nowrapFound > 0, { nowrapFound, nowrapMissing, offenders });

  let checkBlock = "";
  let checkFile = "";
  for (const file of cssFiles) {
    const text = fs.readFileSync(file, "utf8");
    const block = cssRuleBlock(text, ".wb-check");
    if (block) { checkBlock = block; checkFile = rel(file); break; }
  }
  const reversed = /flex-direction:\s*row-reverse/.test(checkBlock);
  readings.checkbox = { file: checkFile, defined: checkBlock.length > 0, reversed, block: checkBlock.replace(/\s+/g, " ").trim().slice(0, 200) };
  check("K", "复选框走 .wb-check（框在左字在右，无 row-reverse 自造反序）", checkBlock.length > 0 && !reversed, readings.checkbox);
}

/* ===================================================================== *
 * 契约 testId 清单：缺一个就单列一条红（绝不静默 skip）
 * ===================================================================== */
/**
 * 清单按 desktop/src 现读产物写，分两类：
 *   · 无条件 —— 页面挂载就一定在（PageFrame / 工具条 / 分页条 / 阶段胶囊条）；
 *   · 有条件（GATED）—— 绑在数据上：有序列行才有行内按钮、有预检项才有预检表、
 *     有历史行才有行内「打开目录」、有选中才有详情徽标、空库才有「导入示例」。
 *
 * GATED 的合同写成「gate 成立 ⇒ 这些 testId 必须在」。gate 不成立时这条不红，
 * 但 detail 里明写 gateAbsent=true —— 它不是 skip：gate 该成立却在没成立的地方
 * （例如合并历史明明有行却查不到 merge-history-reveal）由 G/H 组的业务闭环断言去红，
 * 那里不依赖这份清单。把 GATED 塞进无条件清单只会让空夹具恒红，把真缺口淹掉。
 */
const MERGE_TESTIDS = [
  "merge-page",
  "merge-dropzone",
  "merge-start",
  "merge-preflight",
  "merge-pick-file",
  "merge-open-output",
  "merge-list",
  "merge-reverse",
  "merge-clear",
  "merge-history-table",
];

const MERGE_TESTIDS_GATED = [
  { id: "merge-row", gate: "mergeHasRows", gateDesc: "序列列表至少一行" },
  { id: "merge-move-up", gate: "mergeHasRows", gateDesc: "序列列表至少一行" },
  { id: "merge-move-down", gate: "mergeHasRows", gateDesc: "序列列表至少一行" },
  { id: "merge-remove", gate: "mergeHasRows", gateDesc: "序列列表至少一行" },
  { id: "merge-preflight-table", gate: "mergeHasPreflightItems", gateDesc: "预检差异表 items 非空" },
  { id: "merge-history-reveal", gate: "mergeHasHistory", gateDesc: "合并历史至少一行" },
];

const LIBRARY_TESTIDS = [
  "library-page",
  "library-search",
  "library-stage",
  "library-sort",
  "library-include-archived",
  "library-refresh",
  "library-import-local",
  "library-open-media",
  "library-archive",
  "library-proxy",
  "library-facets",
  "library-facet-all",
  "library-pager",
  "library-page-prev",
  "library-page-next",
  "library-page-info",
  "library-page-limit",
];

const LIBRARY_TESTIDS_GATED = [
  { id: "library-table", gate: "libraryHasRowsOrEmpty", gateDesc: "有行或空库提示已出现" },
  { id: "library-import-demo", gate: "libraryIsEmpty", gateDesc: "空库提示已出现" },
  { id: "library-proxy-status", gate: "libraryHasDetail", gateDesc: "详情面板已渲染" },
];

/** GATED 清单的前置条件：全部在真窗里现量，不靠夹具假设。 */
const TESTID_GATES = {
  mergeHasRows: async (page) => (await page.$$('[data-testid="merge-row"]')).length > 0,
  mergeHasPreflightItems: async (page) => (await page.$$('[data-testid="merge-diff-row"]')).length > 0,
  mergeHasHistory: async (page) => (await page.$$('[data-testid="merge-history-row"]')).length > 0,
  libraryHasRowsOrEmpty: async (page) =>
    (await page.$$('[data-testid^="library-row-"]')).length > 0 ||
    (await page.$$('[data-testid="library-empty"]')).length > 0,
  libraryIsEmpty: async (page) => (await page.$$('[data-testid="library-empty"]')).length > 0,
  libraryHasDetail: async (page) => (await page.$$('[data-testid="library-detail"]')).length > 0,
};

async function presentTestIds(page, ids) {
  return page.evaluate((list) => {
    const out = {};
    for (const id of list) out[id] = document.querySelectorAll('[data-testid="' + id + '"]').length;
    return out;
  }, ids);
}

/** 缺 testId 单独记红，名字里明写「testId 缺失」，和断言失败彻底分开。 */
async function checkTestIds(page, group, label, ids) {
  const counts = await presentTestIds(page, ids);
  const missing = ids.filter((id) => !counts[id]);
  check(group, label + '：testId 缺失 ' + missing.length + ' 个', missing.length === 0, {
    missing,
    counts,
  });
  return { counts, missing };
}

/**
 * GATED 契约：gate 成立 ⇒ 这些 testId 必须在；gate 不成立 ⇒ 本行不红，但 detail 里
 * gateAbsent=true 明确写出来。它不是 skip：gate 该成立却没成立的那种缺口，由 G/H 组
 * 的业务闭环断言去红（那里不依赖这份清单）。空夹具恒红只会把真缺口淹掉。
 */
async function checkTestIdsGated(page, group, label, entries) {
  const gateState = {};
  for (const entry of entries) {
    const fn = TESTID_GATES[entry.gate];
    gateState[entry.gate] = fn ? await fn(page) : false;
  }
  const active = entries.filter((entry) => gateState[entry.gate]);
  const absent = entries.filter((entry) => !gateState[entry.gate]);
  if (active.length === 0) {
    check(group, label + '：GATED testId 的前置条件全部不成立（gateAbsent）', true, {
      gateAbsent: true,
      gates: gateState,
      notChecked: absent.map((entry) => entry.id + '(' + entry.gateDesc + ')'),
      note: 'gate 不成立时这些 testId 本就不该渲染；该渲染却没渲染的缺口由业务闭环断言负责',
    });
    return { active: [], missing: [], gateState };
  }
  const ids = active.map((entry) => entry.id);
  const counts = await presentTestIds(page, ids);
  const missing = ids.filter((id) => !counts[id]);
  check(group, label + '：GATED testId 缺失 ' + missing.length + ' 个（gate 已成立）', missing.length === 0, {
    missing,
    counts,
    gates: gateState,
    skippedByGate: absent.map((entry) => entry.id),
  });
  return { active: ids, missing, gateState };
}

/**
 * 读序列顺序。merge-row 身上只有 data-index 与 data-ok —— 没有 data-merge-key /
 * data-key / data-id 任何一种（现读 SequenceList.tsx）。所以身份只能取行内路径文本：
 * 那一格是 truncatePathMiddle 的产物，同一批素材里唯一。
 * data-index 是渲染位置，上移后会重排 0..n-1，它能证明"行序变了"却当不了身份，
 * 所以顺序比较只用文本，索引序列另用 readListIndexes 单独自检。
 */
async function readListOrder(page, listTestId, itemTestId) {
  return page.evaluate(({ listTestId: listId, itemTestId: itemId }) => {
    const list = document.querySelector('[data-testid="' + listId + '"]');
    if (!list) return null;
    const rows = Array.from(list.querySelectorAll('[data-testid="' + itemId + '"]'));
    return rows.map((row) => {
      const pathNode = row.querySelector('.wb-merge-list__path');
      const raw = pathNode ? pathNode.textContent : row.textContent;
      return (raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    });
  }, { listTestId, itemTestId });
}

/** data-index 序列：每次渲染都应是 0..n-1 的连续整数。 */
async function readListIndexes(page, listTestId, itemTestId) {
  return page.evaluate(({ listTestId: listId, itemTestId: itemId }) => {
    const list = document.querySelector('[data-testid="' + listId + '"]');
    if (!list) return null;
    return Array.from(list.querySelectorAll('[data-testid="' + itemId + '"]')).map((row) =>
      row.getAttribute('data-index'),
    );
  }, { listTestId, itemTestId });
}

async function clickInRow(page, listTestId, itemTestId, controlTestId, index) {
  return page.evaluate(({ listId, itemId, controlId, at }) => {
    const list = document.querySelector('[data-testid="' + listId + '"]');
    if (!list) return { ok: false, reason: 'list 不存在' };
    const rows = Array.from(list.querySelectorAll('[data-testid="' + itemId + '"]'));
    if (at >= rows.length) return { ok: false, reason: '行数不足: ' + rows.length };
    const control = rows[at].querySelector('[data-testid="' + controlId + '"]');
    if (!control) return { ok: false, reason: '行内控件不存在: ' + controlId };
    control.click();
    return { ok: true };
  }, { listId: listTestId, itemId: itemTestId, controlId: controlTestId, at: index });
}

async function clickTestId(page, testId) {
  const node = await page.$('[data-testid="' + testId + '"]');
  if (!node) return { ok: false, reason: 'testId 不存在: ' + testId };
  try {
    await node.click({ timeout: 8000 });
    await delay(500);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error) };
  }
}

async function readTable(page, tableTestId) {
  return page.evaluate((id) => {
    const table = document.querySelector('[data-testid="' + id + '"]');
    if (!table) return null;
    const headers = Array.from(table.querySelectorAll('thead th')).map((cell) => (cell.textContent || '').trim());
    const rows = Array.from(table.querySelectorAll('tbody tr')).map((row) =>
      Array.from(row.querySelectorAll('td')).map((cell) => (cell.textContent || '').replace(/\s+/g, ' ').trim()),
    );
    return { headers, rows };
  }, tableTestId);
}

/* ===================================================================== *
 * G 组合并页真窗闭环
 * ===================================================================== */
async function runMergeGroup(page, launch) {
  const opened = await gotoStage(page, 'merge', 'merge-page');
  check('G', '合并页可进入（data-stage-tab=merge 且 merge-page 挂载）', opened, { opened });

  // 从右侧真实可合并素材列表点击前 2 个「加入」，把真实视频送进合并序列。
  const addedCount = await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('[data-testid="merge-sources-section"] .wb-source-list button'));
    let clicked = 0;
    for (const btn of buttons.slice(0, 2)) {
      btn.click();
      clicked += 1;
    }
    return clicked;
  });
  if (addedCount > 0) await delay(500);

  await checkTestIds(page, 'G', '合并页契约（无条件）', MERGE_TESTIDS);
  await checkTestIdsGated(page, 'G', '合并页契约', MERGE_TESTIDS_GATED);

  // 假控件必须在真窗里也看不到（不是只在源码里消失）。
  const fakeInDom = await page.evaluate(() => {
    const needles = ['merge-subtitle', 'merge-codec', 'merge-enqueue'];
    const hits = [];
    for (const needle of needles) if (document.querySelector('[data-testid="' + needle + '"]')) hits.push(needle);
    return hits;
  });
  check('G', '真窗 DOM 里零假控件（merge-subtitle / merge-codec / merge-enqueue）', fakeInDom.length === 0, { fakeInDom });

  // 预检：先点 merge-preflight 触发，再读差异表 ≥1 行。
  const preflightBtn = await clickTestId(page, 'merge-preflight');
  await delay(800);
  const preflightSummary = await page.evaluate(() => {
    const node = document.querySelector('[data-testid="merge-preflight-summary"]');
    return node ? (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  });
  const diffRows = await page.evaluate(
    () => document.querySelectorAll('[data-testid="merge-diff-row"]').length,
  );
  const preflight = await readTable(page, 'merge-preflight-table');
  const preflightRows = preflight ? preflight.rows.length : 0;
  readings.mergePreflight = { summary: preflightSummary, diffRows, tableRows: preflightRows };
  // 预检面板的常态是「汇总 + 逐字段差异表」，merge-preflight-table（逐素材表）只在 items 非空时渲染。
  // 所以判据挂在 summary 有文案 且（差异行 ≥1 或 逐素材表 ≥1 行）上；不把「表没渲染」直接当失败。
  check('G', '预检真窗有产出（summary 非空 且 差异行或逐素材表至少 1 行）',
    preflightSummary.length > 0 && (diffRows >= 1 || preflightRows >= 1), {
      triggered: preflightBtn,
      summary: preflightSummary,
      diffRows,
      tableRows: preflightRows,
      headers: preflight ? preflight.headers : null,
    });

  // 排序真实改变顺序：上移 / 下移 / 删除 / 反转 / 清空。
  // 行身份取路径文本（merge-row 只有 data-index，没有 key 类属性）；索引序列另做连续性自检。
  const before = await readListOrder(page, 'merge-list', 'merge-row');
  const beforeIdx = await readListIndexes(page, 'merge-list', 'merge-row');
  const orderProof = { before, beforeIdx };
  const contiguous = (list) => Array.isArray(list) && list.every((value, at) => String(value) === String(at));
  check('G', '序列行的 data-index 是 0..n-1 连续整数（渲染位置自洽）', contiguous(beforeIdx), { beforeIdx });
  if (!before || before.length < 2) {
    // 隔离夹具里序列可能只有 0–1 条；这时排序闭环没被覆盖，必须如实记红而不是跳过。
    check('G', '排序前置：merge-list 至少 2 行（隔离环境 ' + (before ? before.length : 'null') + ' 行，排序闭环未覆盖）', false, {
      rows: before ? before.length : null,
    });
  } else {
    await clickInRow(page, 'merge-list', 'merge-row', 'merge-move-up', 1);
    await delay(400);
    const afterUp = await readListOrder(page, 'merge-list', 'merge-row');
    const upSwapped = afterUp && afterUp[0] === before[1] && afterUp[1] === before[0];
    check('G', '上移真实改变顺序（第 2 行上移后与第 1 行互换）', Boolean(upSwapped), { before: before.slice(0, 3), after: afterUp ? afterUp.slice(0, 3) : null });

    await clickInRow(page, 'merge-list', 'merge-row', 'merge-move-down', 0);
    await delay(400);
    const afterDown = await readListOrder(page, 'merge-list', 'merge-row');
    const downRestored = afterDown && JSON.stringify(afterDown) === JSON.stringify(before);
    check('G', '下移把顺序还原（第 1 行下移后回到原始顺序）', Boolean(downRestored), { after: afterDown });

    await clickTestId(page, 'merge-reverse');
    await delay(400);
    const afterReverse = await readListOrder(page, 'merge-list', 'merge-row');
    const reversed = afterReverse && JSON.stringify(afterReverse) === JSON.stringify([...before].reverse());
    check('G', '反转真实倒序（reverse 后 === 原顺序的逆序）', Boolean(reversed), { after: afterReverse });

    await clickTestId(page, 'merge-reverse');
    await delay(300);
    await clickInRow(page, 'merge-list', 'merge-row', 'merge-remove', 0);
    await delay(400);
    const afterRemove = await readListOrder(page, 'merge-list', 'merge-row');
    const removed = afterRemove && afterRemove.length === before.length - 1 && !afterRemove.includes(before[0]);
    check('G', '删除真实移除该行（行数 -1 且被删项不在列表里）', Boolean(removed), {
      beforeLen: before.length,
      afterLen: afterRemove ? afterRemove.length : null,
      removedText: before[0],
    });

    await clickTestId(page, 'merge-clear');
    await delay(400);
    const afterClear = await readListOrder(page, 'merge-list', 'merge-row');
    check('G', '清空真实清空（merge-list 行数 0）', Array.isArray(afterClear) && afterClear.length === 0, { afterClear });
    orderProof.afterUp = afterUp;
    orderProof.afterReverse = afterReverse;
    orderProof.afterRemove = afterRemove;
    orderProof.afterClear = afterClear;
  }
  readings.mergeOrder = orderProof;

  // 合并历史表：时间 / 名称 / 模式 / 状态 / 体积 五列。
  const history = await readTable(page, 'merge-history-table');
  const headers = history ? history.headers.join(' ') : '';
  const columns = ['时间', '名称', '模式', '状态', '体积'].filter((label) => headers.includes(label));
  check('G', '合并历史表五列齐全（时间 / 名称 / 模式 / 状态 / 体积）', columns.length === 5, {
    headers: history ? history.headers : null,
    matched: columns,
  });
  readings.mergeHistory = { headers: history ? history.headers : null, rows: history ? history.rows.length : null };

  // 「打开成片目录」必须走 merge.reveal_output，且 params 只有 merge_id 一个键。
  // 后端真读（不能凭语义猜）：merge.reveal_output 只收 merge_id；真正的磁盘揭示在
  // fs.reveal，而 fs.reveal 有白名单 —— path 必须来自 fs.media 的返回，不能自己拼。
  // 所以断言分两段：①merge.reveal_output 的 params 键集恰为 {merge_id}；
  //             ②它之后的 fs.reveal 的 path 必须等于此前 fs.media 返回的 path。
  // 不把 output_path 与磁盘文件名比（后端会加 _precise 后缀，那不是缺陷）。
  const listed = await rpc(page, 'merge.list');
  const listedRows = listed.ok ? asArr(asObj(listed.value).items || asObj(listed.value).merges || listed.value) : [];
  const historyRowCount = await page.evaluate(
    () => document.querySelectorAll('[data-testid="merge-history-row"]').length,
  );

  // P1-6：receiptRow 由 job.finished 刷新，点「打开成片目录」前先等历史行出现。
  let revealClick = { ok: false, reason: '无可用点击入口' };
  if (historyRowCount > 0) {
    revealClick = await clickInRow(page, 'merge-history-table', 'merge-history-row', 'merge-history-reveal', 0);
    await delay(600);
  }
  const outputBtn = await page.evaluate(() => {
    const node = document.querySelector('[data-testid="merge-output-open"]');
    return node ? { present: true, disabled: Boolean(node.disabled) } : { present: false, disabled: null };
  });
  if (!revealClick.ok && outputBtn.present && outputBtn.disabled === false) {
    revealClick = await clickTestId(page, 'merge-output-open');
    await delay(600);
  }

  await tapClear(launch);
  // 有历史时再点一次「打开成片目录」，把调用序列抓干净（首次点击的 tap 已被清掉）。
  if (historyRowCount > 0) {
    await clickInRow(page, 'merge-history-table', 'merge-history-row', 'merge-history-reveal', 0);
    await delay(900);
  }
  const taps = (await tapCalls(launch)) || [];
  const revealCalls = taps.filter((item) => item.method === 'merge.reveal_output');
  const mediaCalls = taps.filter((item) => item.method === 'fs.media');
  const fsRevealCalls = taps.filter((item) => item.method === 'fs.reveal');
  readings.mergeReveal = {
    listOk: listed.ok,
    listRows: listedRows.length,
    historyRowCount,
    revealClick,
    outputBtn,
    tapCalls: taps.length,
    revealCalls: revealCalls.length,
    mediaCalls: mediaCalls.length,
    fsRevealCalls: fsRevealCalls.length,
  };

  if (revealCalls.length > 0) {
    const badKeys = revealCalls.filter((item) => {
      const keys = Object.keys(asObj(item.params));
      return keys.length !== 1 || keys[0] !== 'merge_id';
    });
    check('G', 'merge.reveal_output 的 params 只有 merge_id 一个键（真窗点击实测）', badKeys.length === 0, {
      calls: revealCalls.map((item) => ({ hasParams: item.hasParams, keys: Object.keys(asObj(item.params)) })),
    });
  } else {
    const src = readBatchFile('src/pages/MergePage.tsx');
    const callSite = /merge\.reveal_output/.test(src);
    const paramShape = /merge\.reveal_output[\s\S]{0,240}?merge_id/.test(src);
    check(
      'G',
      'merge.reveal_output 契约锁（真窗未产生调用：历史 ' + historyRowCount + ' 行、output-open 存在=' +
        String(outputBtn.present) + '）',
      callSite && paramShape,
      {
        callSite,
        paramShape,
        historyRowCount,
        outputBtn,
        note: '有合并历史或回执时本组改走真窗点击 + RPC 探针断言 params 键集',
      },
    );
  }

  // fs.media → fs.reveal 的序列与路径传递：只在真窗真的点了「打开成片目录」时才可断。
  if (fsRevealCalls.length > 0) {
    const lastMedia = mediaCalls.length > 0 ? mediaCalls[mediaCalls.length - 1] : null;
    const lastReveal = fsRevealCalls[fsRevealCalls.length - 1];
    const revealPath = pickStr(asObj(lastReveal.params), ['path']);
    const mediaPath = lastMedia ? pickStr(asObj(lastMedia.value), ['path']) : '';
    const mediaParamKeys = lastMedia ? Object.keys(asObj(lastMedia.params)) : null;
    check('G', 'fs.reveal 的 path 来自 fs.media 的返回（不自己拼路径）', Boolean(revealPath) && revealPath === mediaPath, {
      revealPath,
      mediaPath,
      mediaParamKeys,
    });
    check('G', 'fs.media 零参数（params 为 undefined 或空对象，不是 {path:...}）', mediaParamKeys !== null && mediaParamKeys.length === 0, {
      mediaParamKeys,
      lastMediaHasParams: lastMedia ? lastMedia.hasParams : null,
    });
    const mediaIdx = taps.indexOf(lastMedia);
    const revealIdx = taps.indexOf(lastReveal);
    check('G', 'fs.media 在 fs.reveal 之前被调用（先取白名单路径再揭示）', mediaIdx >= 0 && mediaIdx < revealIdx, {
      mediaIdx,
      revealIdx,
      sequence: taps.map((item) => item.method),
    });
  } else {
    check(
      'G',
      'fs.media → fs.reveal 序列锁（素材库「打开媒体目录」源码契约）',
      /fs\.media[\s\S]{0,400}?fs\.reveal/.test(readBatchFile('src/pages/LibraryPage.tsx')),
      { fsRevealCalls: fsRevealCalls.length, mediaCalls: mediaCalls.length },
    );
  }
}


/* ===================================================================== *
 * H 组素材库真窗闭环
 * ===================================================================== */
/**
 * 阶段胶囊条。现读 FacetsBar.tsx：容器是 data-testid="library-facets"，里面
 * 「全部」= library-facet-all，其余 = library-facet-<stageKey>，计数在同一个 chip 的
 * 文本里（「全部」那个计数是各 facet 求和）。所以读的就是这两个前缀，不猜别的名字。
 */
async function readStageChips(page) {
  return page.evaluate(() => {
    const host = document.querySelector('[data-testid="library-facets"]');
    if (!host) return null;
    const all = host.querySelector('[data-testid="library-facet-all"]');
    const others = Array.from(host.querySelectorAll('[data-testid^="library-facet-"]')).filter(
      (node) => node !== all,
    );
    const readOne = (node, stage) => ({
      text: (node.textContent || '').replace(/\s+/g, ' ').trim(),
      stage,
      testId: node.getAttribute('data-testid') || '',
      active:
        node.getAttribute('aria-pressed') === 'true' ||
        node.getAttribute('data-active') === 'true' ||
        node.getAttribute('data-state') === 'on' ||
        node.className.includes('active'),
    });
    const out = [];
    if (all) out.push(readOne(all, ''));
    for (const node of others) {
      const id = node.getAttribute('data-testid') || '';
      out.push(readOne(node, id.replace('library-facet-', '')));
    }
    return out;
  });
}

/* ------------------------------------------------------------------ *
 * 首屏 wb-media:// 竞态探针（AGY 宿主机实测 parity-b2 的 ok=33 red=1 就是这条）
 *
 * 根因：LibraryPage 挂载时 library.list 与 app.info 并发 —— 列表先回，缩略图立刻挂
 * wb-media://，而主进程还没把 media_root 注册进白名单，于是 403。
 * 这条断言的价值全在「时点」：必须在列表首屏渲染的那一刻就在监听，等 settle 之后再抓
 * 竞态已经过去了，抓到的永远是绿。所以监听要在进页之前挂上，在首批缩略图落地之后就收，
 * 不等到全页稳定。
 * 判据用 page.on('response') 过滤 wb-media:// 且 status >= 400，另加 requestfailed
 * （连接被拒不会走 response，只走 requestfailed，两种都要抓）。
 * ------------------------------------------------------------------ */
function startMediaRaceWatch(page) {
  const race = { responses: [], failed: [], console: [] };
  const isMedia = (url) => typeof url === 'string' && url.startsWith('wb-media://');
  const onResponse = (response) => {
    let url = '';
    try { url = response.url(); } catch { return; }
    if (!isMedia(url)) return;
    let status = -1;
    try { status = response.status(); } catch { status = -1; }
    race.responses.push({ url: url.slice(0, 200), status });
  };
  const onFailed = (request) => {
    let url = '';
    try { url = request.url(); } catch { return; }
    if (!isMedia(url)) return;
    let errorText = '';
    try { errorText = request.failure() ? request.failure().errorText : ''; } catch { errorText = ''; }
    race.failed.push({ url: url.slice(0, 200), errorText });
  };
  const onConsole = (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (text.includes('wb-media://') || /403|Forbidden/.test(text)) race.console.push(text.slice(0, 300));
  };
  page.on('response', onResponse);
  page.on('requestfailed', onFailed);
  page.on('console', onConsole);
  return {
    race,
    stop: () => {
      try { page.off('response', onResponse); } catch { /* 忽略 */ }
      try { page.off('requestfailed', onFailed); } catch { /* 忽略 */ }
      try { page.off('console', onConsole); } catch { /* 忽略 */ }
    },
  };
}

async function readLibraryRpcCalls(launch) {
  const taps = await tapCalls(launch);
  if (!taps) return null;
  return taps.filter((item) => item.method === 'library.list').map((item) => asObj(item.params));
}

async function runLibraryGroup(page, launch) {
  // 首屏竞态探针必须在进页之前挂上 —— 挂在 gotoStage 之后，竞态窗口已经过去了。
  const mediaWatch = startMediaRaceWatch(page);
  const opened = await gotoStage(page, 'library', 'library-page');
  check('H', '素材库页可进入（data-stage-tab=library 且 library-page 挂载）', opened, { opened });

  // 首批缩略图落地的时间窗：一出现 wb-media:// 响应就再等 500ms 收口，最多等 6s。
  const mediaDeadline = Date.now() + 6000;
  let sawMedia = false;
  while (Date.now() < mediaDeadline) {
    if (mediaWatch.race.responses.length > 0 || mediaWatch.race.failed.length > 0) { sawMedia = true; break; }
    await delay(200);
  }
  if (sawMedia) await delay(500);
  mediaWatch.stop();
  const race = mediaWatch.race;
  const badMedia = race.responses.filter((item) => item.status >= 400);
  readings.mediaRace = {
    mediaResponses: race.responses.length,
    badMedia,
    failed: race.failed,
    console: race.console,
    sawMedia,
    sample: race.responses.slice(0, 6),
  };
  // ① 没有 wb-media:// 的 4xx/5xx（AGY 那条 403 就是这个）。
  check('H', '首屏零 wb-media:// 失败响应（status >= 400 计数为 0）', badMedia.length === 0, {
    mediaResponses: race.responses.length,
    badMedia,
  });
  // ② 没有 wb-media:// 的 requestfailed（连接被拒不走 response，只走这条）。
  check('H', '首屏零 wb-media:// requestfailed（协议被拒/连接失败计数为 0）', race.failed.length === 0, {
    failed: race.failed,
  });
  // ③ 控制台里没有 wb-media:// 或 403 的报错。
  check('H', '首屏控制台零 wb-media:// / 403 报错', race.console.length === 0, {
    console: race.console,
  });
  // ④ 探针自证：必须真的抓到过 wb-media:// 响应。抓不到时上面三条是空绿（vacuous），
  //    按「探针没生效」记红，不能读成「没有 403」。这条是前三条的牙。
  check('H', '首屏探针自证：确实观察到 wb-media:// 响应（否则前三条为空绿）',
    race.responses.length > 0, {
      mediaResponses: race.responses.length,
      sawMedia,
      sample: race.responses.slice(0, 6),
    });

  await checkTestIds(page, 'H', '素材库契约（无条件）', LIBRARY_TESTIDS);
  await checkTestIdsGated(page, 'H', '素材库契约', LIBRARY_TESTIDS_GATED);

  // 点击第一行以激活详情面板，随后读当前选中行。
  await page.evaluate(() => {
    const first = document.querySelector('[data-testid^="library-row-"]');
    if (first) first.click();
  });
  await delay(600);
  const selectedId = await page.evaluate(() => {
    const row = document.querySelector('[data-testid^="library-row-"][data-selected="true"]');
    return row ? (row.getAttribute('data-testid') || '').replace('library-row-', '') : '';
  });
  readings.librarySelectedId = selectedId;

  // 阶段 Chips：1 + 8 = 9 个，且「全部」计数 === total。
  const chips = await readStageChips(page);
  check('H', '阶段 Chips 共 9 个（全部 + 后端 8 阶段）', Array.isArray(chips) && chips.length === 9, {
    count: chips ? chips.length : null,
    chips: chips ? chips.map((item) => item.text) : null,
  });

  const listedAll = await rpc(page, 'library.list', { stage: '', limit: 50, offset: 0, sort: 'created_desc' });
  const total = listedAll.ok ? pickNum(asObj(listedAll.value), ['total', 'count']) : null;
  const allChip = Array.isArray(chips) ? chips.find((item) => item.text.includes('全部')) : null;
  const allChipNumber = allChip ? Number((allChip.text.match(/(\d+)/) || [])[1]) : null;
  check('H', '「全部」Chip 的计数 === library.list 的 total（同源）', total !== null && allChipNumber === total, {
    total,
    allChipText: allChip ? allChip.text : null,
    allChipNumber,
  });

  // 点一个非「全部」阶段后，请求参数 offset 必须归 0。
  await tapClear(launch);
  const stageClick = await page.evaluate(() => {
    const host = document.querySelector('[data-testid="library-facets"]');
    if (!host) return { ok: false, reason: 'library-facets 不存在' };
    const all = host.querySelector('[data-testid="library-facet-all"]');
    const target = Array.from(host.querySelectorAll('[data-testid^="library-facet-"]')).find(
      (node) => node !== all,
    );
    if (!target) return { ok: false, reason: '找不到非「全部」的 facet chip' };
    target.click();
    return { ok: true, text: (target.textContent || '').trim(), testId: target.getAttribute('data-testid') };
  });
  await delay(900);
  const afterStage = await readLibraryRpcCalls(launch);
  const stageCall = afterStage && afterStage.length > 0 ? afterStage[afterStage.length - 1] : null;
  check('H', '点阶段 Chip 后 library.list 重请求且 offset 归 0', Boolean(stageCall) && Number(stageCall.offset) === 0, {
    click: stageClick,
    lastParams: stageCall,
    calls: afterStage ? afterStage.length : null,
  });

  // 排序切换必须重请求，且参数进的是白名单值。
  await tapClear(launch);
  // 现读 zh-CN.ts：library.sort.createdDesc =「最新创建」、createdAsc =「最早创建」、
  // collectionIndex =「合集顺序」、title =「标题排序」。没有「创建时间」这个文案。
  const sortPick = await chooseSelectOption(page, 'library-sort', '最早创建');
  await delay(900);
  const afterSort = await readLibraryRpcCalls(launch);
  const sortCall = afterSort && afterSort.length > 0 ? afterSort[afterSort.length - 1] : null;
  check('H', '切换排序触发 library.list 重请求且 sort 落在白名单内', Boolean(sortCall) && SORT_ENUM.includes(String(sortCall.sort)), {
    pick: sortPick,
    lastParams: sortCall,
    whitelist: SORT_ENUM,
  });

  // 分页 limit 50 → 20 必须重请求且 limit === 20。
  await tapClear(launch);
  // P0-1：每页条数已从原生 <select> 改成 Radix Select（triggerTestId="library-page-limit"）。
  // Radix 的交互是 click trigger → [role="option"] 弹出 → 点目标项，所以这里走 Radix 流程，
  // 不是原生 select 的 selectOption。
  const limitPick = await chooseSelectOption(page, 'library-page-limit', '20');
  await delay(900);
  const afterLimit = await readLibraryRpcCalls(launch);
  const limitCall = afterLimit && afterLimit.length > 0 ? afterLimit[afterLimit.length - 1] : null;
  check('H', '切换每页条数后 library.list 的 limit === 20（Radix Select 真窗实测）', Boolean(limitCall) && Number(limitCall.limit) === 20, {
    pick: limitPick,
    lastParams: limitCall,
  });

  // 恢复「全部」阶段并切回 50 条，确保后续归档/缺失/缩略图/表格几何都在完整真实列表上验证。
  await clickTestId(page, 'library-facet-all');
  await chooseSelectOption(page, 'library-page-limit', '50');
  await delay(700);
  // 重新点选第一行（非缺失行优先）以驱动归档与代理状态。
  const activeRowId = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid^="library-row-"]'));
    if (!rows.length) return '';
    rows[0].click();
    return (rows[0].getAttribute('data-testid') || '').replace('library-row-', '');
  });
  await delay(600);

  // 归档：点归档后必须收到 library.changed 并把行状态回读出来（include_archived=true 才能回读已归档行）。
  await tapClear(launch);
  const archiveClick = await clickTestId(page, 'library-archive');
  await delay(1200);
  const archiveTaps = (await tapCalls(launch)) || [];
  const archiveCall = archiveTaps.filter((item) => item.method === 'library.archive');
  const listedAfter = await rpc(page, 'library.list', { stage: '', limit: 50, offset: 0, sort: 'created_desc', include_archived: true });
  const rowsAfter = listedAfter.ok ? asArr(asObj(listedAfter.value).items || asObj(listedAfter.value).rows || listedAfter.value) : [];
  const archivedRows = rowsAfter.filter((row) => Boolean(asObj(row).archived_at || asObj(row).archived));
  readings.archive = {
    click: archiveClick,
    rpcCalls: archiveCall.length,
    rowsAfter: rowsAfter.length,
    archivedRows: archivedRows.length,
  };
  check('H', '归档真实落库并可回读（library.archive 被调用且列表出现 archived_at）', archiveCall.length > 0 && archivedRows.length > 0, readings.archive);
  // 还原归档，避免影响后续缩略图/表格截图。
  if (activeRowId) {
    await rpc(page, 'library.archive', { ids: [activeRowId], archived: false });
    await clickTestId(page, 'library-refresh');
    await delay(700);
    await page.evaluate((id) => {
      const target = document.querySelector('[data-testid="library-row-' + id + '"]');
      if (target) target.click();
    }, activeRowId);
    await delay(500);
  }

  // 缺失文件红徽标。现读 ListTable.tsx：testId 是动态的 library-missing-<rowId>（排除勾选框 library-missing-only）。
  const missingBadge = await page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('[data-testid^="library-missing-"]:not([data-testid="library-missing-only"])'));
    return nodes.map((node) => ({
      testId: node.getAttribute('data-testid') || '',
      text: (node.textContent || '').trim(),
      color: getComputedStyle(node).color,
      title: node.getAttribute('title') || '',
    }));
  });
  readings.missingBadge = missingBadge;
  check(
    'H',
    '缺失文件红徽标存在且文案是「缺 N 个文件」（隔离环境若素材都在则本条会红，属真实缺口）',
    missingBadge.length > 0 && missingBadge.every((item) => /缺\s*\d+\s*个文件/.test(item.text)),
    { count: missingBadge.length, sample: missingBadge.slice(0, 3) },
  );

  // 缩略图。现读 ListTable.tsx：图在 library-row-<id> 的 .wb-table__thumb 里，两种形态——
  //   · 有缩略图 → <img class="wb-thumb" src="wb-media://...">
  //   · 无缩略图 / onError → <span class="wb-thumb" data-fallback="true">（src 被移除）
  // 所以「零破图」的判据是：每个 thumb 要么是 naturalWidth>0 的 img，要么是带
  // data-fallback="true" 的回落节点；绝不能是「有 src 但 naturalWidth === 0」。
  // 协议是白名单 wb-media://（不是 http），CSP img-src 已在静态组单独锁住。
  const thumbs = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid^="library-row-"]'));
    const out = [];
    for (const row of rows.slice(0, 8)) {
      const node = row.querySelector('.wb-thumb');
      if (!node) {
        out.push({ row: row.getAttribute('data-testid') || '', kind: 'missing-node' });
        continue;
      }
      const isImg = node.tagName === 'IMG';
      const src = isImg ? node.getAttribute('src') || '' : '';
      out.push({
        row: row.getAttribute('data-testid') || '',
        kind: isImg ? 'img' : 'fallback',
        fallback: node.getAttribute('data-fallback') === 'true',
        src: src.slice(0, 160),
        protocol: src ? src.split(':')[0] : '',
        naturalWidth: isImg ? node.naturalWidth : 0,
      });
    }
    return out;
  });
  const thumbBad = thumbs.filter((item) => {
    if (item.kind === 'missing-node') return true;
    if (item.kind === 'fallback') return !item.fallback;
    return item.naturalWidth <= 0;
  });
  readings.thumbs = { count: thumbs.length, bad: thumbBad, sample: thumbs.slice(0, 4) };
  check('H', '缩略图零破图（img 的 naturalWidth>0，或带 data-fallback="true" 的回落节点）',
    thumbs.length > 0 && thumbBad.length === 0, {
      count: thumbs.length,
      bad: thumbBad,
      sample: thumbs.slice(0, 4),
    });

  // 代理按钮。现读 LibraryPage.tsx：testId 是 library-proxy（Toolbar secondary，直接可点，
  // 不需要开 Popover），文案 = tKey(proxyLabelKey) 即「生成预览代理」/「清理预览代理」，
  // title = t(PROXY_TOOLTIP)。
  const proxy = await page.evaluate(() => {
    const node = document.querySelector('[data-testid="library-proxy"]');
    if (!node) return null;
    return {
      text: (node.textContent || '').replace(/\s+/g, ' ').trim(),
      title: node.getAttribute('title') || '',
      aria: node.getAttribute('aria-label') || '',
      disabled: Boolean(node.disabled),
    };
  });
  const proxyText = proxy ? proxy.text : '';
  const proxyHint = proxy ? proxy.title + ' ' + proxy.aria : '';
  readings.proxy = proxy;
  check('H', '代理按钮存在且文案是「生成预览代理」或「清理预览代理」',
    proxy !== null && (proxyText.includes('生成预览代理') || proxyText.includes('清理预览代理')),
    { proxyText, proxy });
  check('H', '代理 tooltip 含「720p」且明说「不是网络代理」',
    proxyHint.includes('720p') && proxyHint.includes('不是网络代理'),
    { proxyHint: proxyHint.slice(0, 200) });

  // 代理状态真读（P0-2）：proxy.py 即使没有代理也返回 6 个字段（status:"none"），
  // 所以「有代理」只能按 status === "ready"（或 proxy_path 非空）判，
  // 绝不能用 Object.keys(...).length 判 —— 那会把「没有」读成「有」。
  const proxyStatus = await page.evaluate(() => {
    const node = document.querySelector('[data-testid="library-proxy-status"]');
    return node ? (node.textContent || '').replace(/\s+/g, ' ').trim() : '';
  });
  const proxyTargetId = activeRowId || selectedId;
  const proxyRpc = await rpc(page, 'media.proxy.status', proxyTargetId ? { project_id: proxyTargetId } : {});
  const proxyObj = proxyRpc.ok ? asObj(proxyRpc.value) : {};
  const proxyState = pickStr(proxyObj, ['status']);
  const proxyPath = pickStr(proxyObj, ['proxy_path', 'path']);
  const hasProxy = proxyState === 'ready' || proxyPath.length > 0;
  readings.proxyStatus = {
    ui: proxyStatus,
    ok: proxyRpc.ok,
    status: proxyState,
    proxyPath: proxyPath.slice(0, 160),
    keyCount: Object.keys(proxyObj).length,
    hasProxy,
  };
  check('H', 'media.proxy.status 的「有代理」按 status === "ready" 判（不是数键个数）',
    proxyRpc.ok && (hasProxy === true || proxyState === 'none' || proxyState === 'error' || proxyState === 'queued' || proxyState === 'building') &&
      (hasProxy ? proxyText.includes('清理预览代理') : proxyText.includes('生成预览代理')),
    readings.proxyStatus);
}

/* ===================================================================== *
 * I 组：library-table 第 5/6 列几何（不裁切 + 零横向重叠）
 * ===================================================================== */
async function measureLibraryTable(page) {
  return page.evaluate(() => {
    const table = document.querySelector('[data-testid="library-table"]');
    if (!table) return { ok: false, reason: 'library-table 不存在' };
    const firstRow = table.querySelector('tbody tr');
    if (!firstRow) return { ok: false, reason: '表格没有数据行' };
    const cells = Array.from(firstRow.querySelectorAll('td'));
    const info = cells.map((cell, index) => {
      const rect = cell.getBoundingClientRect();
      return {
        index: index + 1,
        text: (cell.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
        scrollWidth: cell.scrollWidth,
        clientWidth: cell.clientWidth,
        overflowX: getComputedStyle(cell).overflowX,
        textOverflow: getComputedStyle(cell).textOverflow,
      };
    });
    const tableRect = table.getBoundingClientRect();
    return {
      ok: true,
      cellCount: info.length,
      cells: info,
      table: { left: Math.round(tableRect.left), right: Math.round(tableRect.right), scrollWidth: table.scrollWidth, clientWidth: table.clientWidth },
    };
  });
}

async function runTableGeometry(page, tag) {
  const measured = await measureLibraryTable(page);
  readings['libraryTable_' + tag] = measured;
  if (!measured.ok) {
    check('I', '[' + tag + '] library-table 可量（第 5/6 列几何）', false, measured);
    return;
  }
  const cell5 = measured.cells[4];
  const cell6 = measured.cells[5];
  check('I', '[' + tag + '] library-table 至少 6 列（第 5 列体积、第 6 列创建时间）', measured.cellCount >= 6, { cellCount: measured.cellCount });
  const clipped = [cell5, cell6].filter((cell) => cell && cell.scrollWidth > cell.clientWidth + 1);
  check('I', '[' + tag + '] 第 5/6 列内容不裁切（scrollWidth <= clientWidth + 1）', clipped.length === 0, {
    cell5: cell5 ? { scrollWidth: cell5.scrollWidth, clientWidth: cell5.clientWidth, text: cell5.text } : null,
    cell6: cell6 ? { scrollWidth: cell6.scrollWidth, clientWidth: cell6.clientWidth, text: cell6.text } : null,
  });
  const overlap = cell5 && cell6 && cell5.right > cell6.left + 1;
  check('I', '[' + tag + '] 第 5/6 列零横向重叠（cell5.right <= cell6.left + 1）', !overlap, {
    cell5Right: cell5 ? cell5.right : null,
    cell6Left: cell6 ? cell6.left : null,
  });
}

/* ===================================================================== *
 * 启动 / 基础观测（照抄 parity-b1/b2：宿主机 playwright._electron，沙箱 spawn EPERM 时回退 CDP）
 * ===================================================================== */
async function launchWorkbench(env, userDataDir) {
  const { _electron: electron, chromium } = await import("playwright-core");
  const childEnv = { ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  try {
    const app = await electron.launch({
      executablePath: electronExe,
      args: ["--user-data-dir=" + userDataDir, desktop],
      cwd: desktop,
      env: childEnv,
      timeout: 180000,
    });
    const page = await app.firstWindow({ timeout: 120000 });
    page.setDefaultTimeout(25000);
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push({ kind: "console", text: message.text() });
    });
    page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: error.message }));
    return {
      app, page, port: null, args: ["--user-data-dir=" + userDataDir, desktop],
      exitInfo: null, connectError: null, electronLog: "",
      close: async () => { try { await app.close(); } catch { /* 忽略 */ } },
      ok: true, launchError: null, mode: "electron",
    };
  } catch (error) {
    const msg = String(error && error.message ? error.message : error);
    if (!msg.includes("EPERM")) {
      return {
        app: null, page: null, port: null, args: ["--user-data-dir=" + userDataDir, desktop],
        exitInfo: null, connectError: msg, electronLog: "",
        close: async () => undefined, ok: false, launchError: msg, mode: "electron-failed",
      };
    }
  }

  const port = 49900 + Math.floor(Math.random() * 300);
  const logFile = path.join(userDataDir, "..", "electron-out.log");
  const fd = fs.openSync(logFile, "w");
  const args = ["--no-sandbox", "--remote-debugging-port=" + port, "--user-data-dir=" + userDataDir, desktop];
  const child = spawn(electronExe, args, { cwd: desktop, env: childEnv, stdio: ["ignore", fd, fd] });
  let exitInfo = null;
  child.on("exit", (code, signal) => { exitInfo = { code, signal }; });

  let browser = null;
  let connectError = null;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (exitInfo) break;
    try {
      browser = await chromium.connectOverCDP("http://127.0.0.1:" + port, { timeout: 5000 });
      break;
    } catch (error) {
      connectError = String(error && error.message ? error.message : error).split("\n")[0];
      await delay(700);
    }
  }

  let page = null;
  if (browser) {
    const pageDeadline = Date.now() + 90000;
    while (Date.now() < pageDeadline && !page) {
      for (const context of browser.contexts()) {
        const pages = context.pages().filter((candidate) => !candidate.url().startsWith("devtools://"));
        if (pages.length > 0) { page = pages[pages.length - 1]; break; }
      }
      if (!page) await delay(500);
    }
    if (page) {
      page.setDefaultTimeout(25000);
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push({ kind: "console", text: message.text() });
      });
      page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: error.message }));
    }
  }

  fs.closeSync(fd);
  const electronLog = (() => {
    try { return fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).slice(-8).join("\n"); } catch { return ""; }
  })();
  const close = async () => {
    try { if (browser) await browser.close(); } catch { /* 忽略 */ }
    try { if (!exitInfo) child.kill(); } catch { /* 忽略 */ }
  };
  return {
    app: null, page, port, args, exitInfo, connectError, electronLog, close,
    ok: Boolean(page), launchError: page ? null : "CDP 已连上但没拿到页面",
    mode: "cdp",
  };
}

/* ===================================================================== *
 * RPC 参数探针：在主进程包一层 ipcMain 的 wb:rpc 处理器
 * —— 只有这一层能如实看见 params === undefined（渲染层被 contextBridge 冻结，改不动）
 * ===================================================================== */
function tapInstaller({ ipcMain }) {
  const maps = [ipcMain._invokeHandlers, ipcMain._invokeHandlerMap];
  let map = null;
  for (const candidate of maps) {
    if (candidate && typeof candidate.get === "function" && typeof candidate.set === "function") { map = candidate; break; }
  }
  if (!map) return { installed: false, reason: "ipcMain 上找不到 invoke 处理器 Map（Electron 内部结构变了）" };
  const original = map.get("wb:rpc");
  if (typeof original !== "function") return { installed: false, reason: "wb:rpc 处理器未注册" };
  if (globalThis.__wbRpcTapInstalled) return { installed: true, reason: "already" };
  const calls = [];
  globalThis.__wbRpcTap = calls;
  globalThis.__wbRpcTapInstalled = true;
  map.set("wb:rpc", async (event, method, params) => {
    // undefined 与 {} 必须区分：fs.media 的契约是 params: undefined
    calls.push({ method: String(method), hasParams: params !== undefined, params: params === undefined ? null : params });
    return original(event, method, params);
  });
  return { installed: true, reason: "ok" };
}

async function installRpcTap(launch) {
  if (!launch || !launch.app || typeof launch.app.evaluate !== "function") {
    return { installed: false, reason: "当前是 CDP 回退模式，没有主进程句柄，装不上 wb:rpc 探针" };
  }
  try {
    const result = await launch.app.evaluate(tapInstaller);
    return result && typeof result === "object" ? result : { installed: false, reason: "evaluate 返回非对象" };
  } catch (error) {
    return { installed: false, reason: String(error && error.message ? error.message : error) };
  }
}

async function tapCalls(launch) {
  if (!launch || !launch.app || typeof launch.app.evaluate !== "function") return null;
  try {
    return await launch.app.evaluate(() => (globalThis.__wbRpcTap || []).slice());
  } catch {
    return null;
  }
}

async function tapClear(launch) {
  if (!launch || !launch.app || typeof launch.app.evaluate !== "function") return false;
  try {
    await launch.app.evaluate(() => { if (globalThis.__wbRpcTap) globalThis.__wbRpcTap.length = 0; return true; });
    return true;
  } catch {
    return false;
  }
}

/* ===================================================================== *
 * 页面操作原语
 * ===================================================================== */

/** 关掉恢复提示遮罩：最多等 5s，不存在就直接跳过。 */
async function dismissRecovery(page) {
  const selectors = [
    '[data-testid="recovery-discard"]',
    '[data-testid="recovery-dismiss"]',
    '[data-testid="recovery-close"]',
    '[data-testid="recovery-panel"] button',
  ];
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const node = await page.$(selector);
      if (!node) continue;
      try {
        await node.click({ timeout: 1500 });
        await node.waitForElementState("hidden", { timeout: 3000 }).catch(() => undefined);
        return { dismissed: true, selector };
      } catch {
        // 点不动就换下一个候选，不阻塞后续步骤
      }
    }
    const panel = await page.$('[data-testid="recovery-panel"]');
    if (!panel) return { dismissed: false, selector: null };
    await delay(300);
  }
  return { dismissed: false, selector: null, reason: "5s 内没能关掉恢复提示" };
}

async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => ({
      workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
      stageTabs: document.querySelectorAll("[data-stage-tab]").length,
      hasBridge: Boolean(window.wbDesktop && typeof window.wbDesktop.rpc === "function"),
      hasOnEvent: Boolean(window.wbDesktop && typeof window.wbDesktop.onEvent === "function"),
    })).catch(() => null);
    if (state && state.workbenchNodes > 0) {
      const recovery = await dismissRecovery(page);
      return { ...state, recovery };
    }
    await delay(500);
  }
  return null;
}

async function rpc(page, method, params) {
  return page.evaluate(
    async ({ method: m, params: p }) => {
      try {
        const bridge = window.wbDesktop;
        if (!bridge || typeof bridge.rpc !== "function") return { ok: false, error: "no bridge" };
        const value = p === undefined ? await bridge.rpc(m) : await bridge.rpc(m, p);
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      }
    },
    { method, params },
  );
}

async function resizeWindow(page, width, height, app) {
  try {
    if (app && typeof app.evaluate === "function") {
      await app.evaluate(({ BrowserWindow }, size) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win) return false;
        win.setContentSize(size.width, size.height);
        return true;
      }, { width, height });
    }
    await page.setViewportSize({ width, height });
    await delay(400);
    const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    return { ok: actual.width === width && actual.height === height, actual };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
}

async function gotoStage(page, stage, pageTestId) {
  const tab = '[data-stage-tab="' + stage + '"]';
  try {
    await page.click(tab, { timeout: 10000 });
  } catch {
    await page.evaluate((key) => { window.location.hash = "#/" + key; }, stage);
  }
  await delay(600);
  await dismissRecovery(page);
  if (pageTestId) {
    await page.waitForSelector('[data-testid="' + pageTestId + '"]', { state: "visible", timeout: 20000 }).catch(() => undefined);
  }
  return page.evaluate((testId) => Boolean(document.querySelector('[data-testid="' + testId + '"]')), pageTestId || "wb-workbench");
}

async function openSelectAndCount(page, triggerTestId) {
  const before = consoleErrors.length;
  const trigger = '[data-testid="' + triggerTestId + '"]';
  const present = await page.$(trigger);
  if (!present) return { opened: false, count: 0, reason: "trigger 不存在", newErrors: [] };
  try {
    await page.click(trigger, { timeout: 8000 });
    await page.waitForSelector('[role="option"]', { state: "visible", timeout: 8000 });
    const count = await page.evaluate(() => document.querySelectorAll('[role="option"]').length);
    return { opened: true, count, newErrors: consoleErrors.slice(before) };
  } catch (error) {
    return { opened: false, count: 0, reason: String(error && error.message ? error.message : error), newErrors: consoleErrors.slice(before) };
  }
}

/** 打开下拉并按文案选一项。返回 {ok, chosen, options}。 */
async function chooseSelectOption(page, triggerTestId, matcher) {
  const trigger = '[data-testid="' + triggerTestId + '"]';
  if (!(await page.$(trigger))) return { ok: false, reason: "trigger 不存在: " + triggerTestId, options: [] };
  try {
    await page.click(trigger, { timeout: 8000 });
    await page.waitForSelector('[role="option"]', { state: "visible", timeout: 8000 });
    const options = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="option"]')).map((node) => (node.textContent || "").trim()),
    );
    const index = options.findIndex((text) => String(text).includes(matcher));
    if (index < 0) {
      await page.keyboard.press("Escape").catch(() => undefined);
      return { ok: false, reason: "没找到匹配项: " + matcher, options };
    }
    const handles = await page.$$('[role="option"]');
    await handles[index].click();
    await delay(400);
    return { ok: true, chosen: options[index], options };
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error), options: [] };
  }
}

/** 读回当前下拉 trigger 的可见文案。 */
async function readSelectText(page, triggerTestId) {
  return page.evaluate((testId) => {
    const node = document.querySelector('[data-testid="' + testId + '"]');
    return node ? (node.textContent || "").trim() : "";
  }, triggerTestId);
}

/* ===================================================================== *
 * main
 * ===================================================================== */
async function main() {
  const generatedAt = new Date().toISOString();
  let exitCode = 0;
  let launch = { ok: false, page: null, launchError: null };

  /* 四份真实用户配置：跑前先记 sha256（窗口可能在你看不见的时候写盘） */
  const realBefore = {};
  for (const item of REAL_CONFIGS) realBefore[item.label] = sha256(item.file);
  readings.sha256 = { before: realBefore };

  try {
    /* ---------------------------------------------------------- A 单测 */
    const unit = await runUnitChecks();
    readings.unitChecks = unit;
    check(
      "A",
      "unit-checks.mjs 退出码 0 且 red=0（纯逻辑 / 16 条 RPC 锁 / 假控件锁 / CSP / 排序枚举 / 阶段映射）",
      unit.exitCode === 0 && unit.red === 0 && unit.total > 0,
      { exitCode: unit.exitCode, summary: unit.summary, ok: unit.ok, red: unit.red, total: unit.total, tail: unit.tail },
    );

    /* ------------------------------------------- B/C/D/E/F/J/K 静态契约 */
    runRpcChecks();
    runFakeControlChecks();
    runCspChecks();
    runSortEnumChecks();
    runStageMapChecks();
    runEventAndCopyChecks();
    runShapeChecks();

    /* ---------------------------------------------------------- 隔离环境 + 起窗 */
    const isolated = makeIsolatedConfig("run");
    const seeded = seedIsolatedWorkbench(isolated);
    readings.isolated = {
      dir: isolated.dir,
      config: isolated.configPath,
      underTemp: isolated.dir.toLowerCase().startsWith(os.tmpdir().toLowerCase()),
      seeded,
    };

    const preloadPath = path.join(here, "..", "post-m6-b3", "electron-userdata-preload.cjs");
    const nodeOptions = [process.env.NODE_OPTIONS, fs.existsSync(preloadPath) ? "--require " + preloadPath : ""].filter(Boolean).join(" ");
    const env = {
      ...process.env,
      NODE_OPTIONS: nodeOptions,
      WB_CONFIG: isolated.configPath,
      WB_E2E_USER_DATA: isolated.profileDir,
      WB_PYTHON_EXE: PYTHON_EXE,
    };
    delete env.ELECTRON_RUN_AS_NODE;

    launch = await launchWorkbench(env, isolated.profileDir);
    readings.launch = {
      ok: launch.ok,
      mode: launch.mode,
      port: launch.port,
      args: launch.args,
      exitInfo: launch.exitInfo,
      connectError: launch.connectError,
      electronLog: launch.electronLog,
      error: launch.launchError,
    };

    if (!launch.ok) {
      block("launch", "无法启动批次 3 真窗", {
        error: launch.launchError,
        exitInfo: launch.exitInfo,
        electronLog: launch.electronLog,
        electronExe,
        python: PYTHON_EXE,
      });
      exitCode = 2;
    } else {
      const page = launch.page;
      const ready = await waitWorkbench(page);
      readings.ready = ready;
      check("L", "真窗工作台已挂载且桥可用（wb-workbench 节点 + window.wbDesktop.rpc）", Boolean(ready && ready.workbenchNodes > 0 && ready.hasBridge), ready);
      check("L", "顶栏 6 个阶段 Tab 完整（data-stage-tab 计数 === 6）", Boolean(ready && ready.stageTabs === 6), { stageTabs: ready ? ready.stageTabs : null });
      check("L", "恢复提示遮罩已按产品路径处理（dismissRecovery 返回可读结果）", Boolean(ready && ready.recovery), ready ? ready.recovery : null);

      const tap = await installRpcTap(launch);
      readings.rpcTap = tap;
      // 探针装不上（CDP 回退）时，G/H 组里依赖 params 形状的断言会明确记红，绝不静默跳过。
      check("L", "wb:rpc 主进程探针已装（能如实区分 params === undefined 与 {}）", Boolean(tap && tap.installed), tap);

      /* ------------------------------------------------ 0) 真窗空态导入示例 + 造出 2 个真实视频 + 1 个真实缺文件素材 */
      await gotoStage(page, "library", "library-page");
      await tapClear(launch);
      const importRes = await clickTestId(page, "library-import-demo");
      await delay(2000);
      const importTaps = (await tapCalls(launch)) || [];
      const demoCalls = importTaps.filter((item) => item.method === "app.demo.import");
      const importUi = await page.evaluate(() => {
        const msg = document.querySelector('[data-testid="library-message"]');
        const alert = document.querySelector('.wb-page__error[role="alert"]');
        return {
          message: msg ? (msg.textContent || "").replace(/\s+/g, " ").trim() : "",
          alert: alert ? (alert.textContent || "").replace(/\s+/g, " ").trim() : "",
        };
      });
      const successBranch = /已导入\s*\d+\s*个素材/.test(importUi.message);
      const errorBranch = importUi.alert.length > 0;
      readings.importDemo = {
        click: importRes,
        rpcCalls: demoCalls.length,
        message: importUi.message.slice(0, 200),
        alert: importUi.alert.slice(0, 200),
        branch: successBranch ? "success" : errorBranch ? "skipped_reason" : "neither",
      };
      check("H", "导入示例真的走了 app.demo.import（RPC 被调用）", demoCalls.length > 0, {
        click: importRes,
        rpcCalls: demoCalls.length,
        params: demoCalls.map((item) => Object.keys(asObj(item.params))),
      });
      check(
        "H",
        "导入示例落到两条合法分支之一（成功文案「已导入 N 个素材」或错误行给出 skipped_reason）",
        successBranch || errorBranch,
        readings.importDemo,
      );

      // 用真实演示视频副本再导入 2 个本地素材（其中第 3 个删掉盘上源文件，造出真实缺失文件红徽标）。
      const demoList = await rpc(page, "library.list", { limit: 10, offset: 0, sort: "created_desc" });
      const demoRows = demoList.ok ? asArr(asObj(demoList.value).items) : [];
      if (demoRows.length > 0) {
        const firstId = pickStr(asObj(demoRows[0]), ["id"]);
        const got = firstId ? await rpc(page, "library.get", { id: firstId }) : { ok: false };
        const proj = got.ok ? asObj(asObj(got.value).project) : {};
        const srcAsset = asArr(proj.assets).find((a) => pickStr(asObj(a), ["kind"]) === "source" || pickStr(asObj(a), ["path"]).endsWith(".mp4"));
        const srcFile = srcAsset ? pickStr(asObj(srcAsset), ["path"]) : "";
        if (srcFile && fs.existsSync(srcFile)) {
          const clipB = path.join(isolated.dir, "clip_b_real.mp4");
          const clipMissing = path.join(isolated.dir, "clip_c_missing.mp4");
          fs.copyFileSync(srcFile, clipB);
          fs.copyFileSync(srcFile, clipMissing);
          await rpc(page, "import.local", { paths: [clipB, clipMissing], recursive: false });
          // 删掉第 3 个项目的源文件，触发真实缺失检测（library.list 的 missing 数组非空）。
          const afterSeed = await rpc(page, "library.list", { limit: 10, offset: 0, sort: "created_desc" });
          const seededRows = afterSeed.ok ? asArr(asObj(afterSeed.value).items) : [];
          const missingRow = seededRows.find((r) => pickStr(asObj(r), ["title"]).includes("clip_c_missing"));
          if (missingRow) {
            const mGet = await rpc(page, "library.get", { id: pickStr(asObj(missingRow), ["id"]) });
            const mAssets = mGet.ok ? asArr(asObj(asObj(mGet.value).project).assets) : [];
            for (const asset of mAssets) {
              const p = pickStr(asObj(asset), ["path"]);
              if (p && p.toLowerCase().startsWith(isolated.dir.toLowerCase()) && fs.existsSync(p)) {
                try { fs.unlinkSync(p); } catch { /* 忽略 */ }
              }
            }
          }
          if (fs.existsSync(clipMissing)) {
            try { fs.unlinkSync(clipMissing); } catch { /* 忽略 */ }
          }
        }
      }

      /* ------------------------------------------------ G 合并页真窗闭环 */
      await runMergeGroup(page, launch);

      /* ------------------------------------------------ H 素材库真窗闭环 */
      await runLibraryGroup(page, launch);

      /* ------------------------------------------------ I 双视口几何 + 截图（素材库 + 合并页） */
      const layoutResults = [];
      for (const viewport of VIEWPORTS) {
        await gotoStage(page, "library", "library-page");
        const resized = await resizeWindow(page, viewport.width, viewport.height, launch.app);
        await delay(700);
        await runTableGeometry(page, viewport.tag);
        const info = await shot(page, "parity-b3-" + viewport.tag + ".png");
        // 同时截合并页（填入 2 个真实视频并跑预检）供视觉审查。
        await gotoStage(page, "merge", "merge-page");
        await page.evaluate(() => {
          const rows = document.querySelectorAll('[data-testid="merge-row"]').length;
          if (rows < 2) {
            const btns = Array.from(document.querySelectorAll('[data-testid="merge-sources-section"] .wb-source-list button'));
            for (const b of btns.slice(0, 2)) b.click();
          }
        });
        await delay(400);
        await clickTestId(page, "merge-preflight");
        await delay(800);
        const mergeShot = await shot(page, "parity-b3-merge-" + viewport.tag + ".png");
        layoutResults.push({ viewport, resized, screenshot: info, mergeScreenshot: mergeShot });
        check(
          "I",
          "[" + viewport.tag + "] 内容尺寸到位且截图尺寸正确",
          Boolean(resized && resized.ok) && info.width === viewport.width && info.height === viewport.height,
          { resized, shot: info, mergeShot },
        );
      }
      readings.layout = layoutResults;

      check("L", "全流程零控制台错误", consoleErrors.length === 0, consoleErrors.slice(0, 10));

      await launch.close();
    }

    /* ---------------------------------------------------------- Z 真配置不变 */
    const realAfter = {};
    for (const item of REAL_CONFIGS) realAfter[item.label] = sha256(item.file);
    const equal = REAL_CONFIGS.every((item) => realBefore[item.label] === realAfter[item.label]);
    readings.sha256 = { before: realBefore, after: realAfter, equal };
    check("Z", "真实四份用户配置启动前后 sha256 逐字一致（窗口没偷写盘）", equal, { before: realBefore, after: realAfter });

    /* ---------------------------------------------------------- 判决 */
    const failed = checks.filter((entry) => !entry.pass);
    if (blocked.length > 0 && exitCode === 0) exitCode = 2;
    if (failed.length > 0 && exitCode === 0) exitCode = 1;
    const verdict = exitCode === 0 ? "PASS" : exitCode === 2 ? "BLOCKED" : "FAIL";
    const reportFile = path.join(evidenceDir, "run-report.json");
    fs.writeFileSync(
      reportFile,
      JSON.stringify(
        {
          generated_at: generatedAt,
          batch: "parity-b3",
          verdict,
          exit_code: exitCode,
          checks,
          screenshots,
          console_errors: consoleErrors,
          blocked,
          readings,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    console.log("");
    console.log(
      "ok=" + (checks.length - failed.length) + " red=" + failed.length + " blocked=" + blocked.length +
      " console_errors=" + consoleErrors.length + " screenshots=" + screenshots.length,
    );
    for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
    for (const entry of blocked) console.log("[blocked] " + entry.group + " :: " + entry.title + " :: " + JSON.stringify(entry.evidence));
    console.log("[p3-e2e] VERDICT " + verdict + " -> " + rel(reportFile));
    process.exitCode = exitCode;
  } catch (error) {
    console.error("[fatal] " + String(error && error.stack ? error.stack : error));
    try { if (launch && typeof launch.close === "function") await launch.close(); } catch { /* 忽略清理失败 */ }
    const reportFile = path.join(evidenceDir, "run-report.json");
    fs.writeFileSync(
      reportFile,
      JSON.stringify(
        {
          generated_at: generatedAt,
          batch: "parity-b3",
          verdict: "ENV_FAIL",
          exit_code: 2,
          error: String(error && error.stack ? error.stack : error),
          checks,
          screenshots,
          console_errors: consoleErrors,
          blocked,
          readings,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});

