#!/usr/bin/env node
/**
 * e2e/parity-b2/run.mjs —— 批次 2 闭环 E2E（真 Electron + 真 sidecar + 隔离配置）。
 * ---------------------------------------------------------------------------
 * 唯一写者：tests-and-gates(T3)。只写 desktop/e2e/parity-b2/**；不修改任何产品源码。
 *
 * 覆盖（Sublate Parity 批次 2 / 团队目标 #3 #5 #6 #8 #9）：
 *   A  纯逻辑单测：调同目录 unit-checks.mjs，断言退出码 0（36 条）。
 *   B  19 条 RPC 消费零上锁 + 零 seg_id：扫 src 调用点，断言没有绕过契约、没有
 *      seg_id 参数（旧写法残留只允许在注释里）。
 *   C+D1 段编辑保存后 words / key 仍在：先抓 subtitle.save 出参形状（若桥可包装），
 *      再用 subtitle.get 落盘回读交叉验证（两条任一成立即算通过，RPC 桥被冻结时走回读）。
 *   D2  QC 真实条数；过滤态下相邻合并用全量索引；最后一行合并禁用；
 *      HistoryPanel 撤销后经 wb:subtitle:changed 刷新。
 *   D3  查找替换落盘；空格式拦截；导出同步返回且文案无残留 {id}，文件真的落盘。
 *   D4  库页与字幕台双入口都能打开 TranscribeDialog，读到 languages / models，
 *      且全局设置未被改写。
 *   E   1280x800 与 1100x720：布局不塌、无省略号截断、零 console error，截图落
 *      desktop/tests/evidence/parity-b2/。
 *   Z   四个真实用户配置文件 sha256 跑前跑后逐字一致。
 *
 * 隔离手法照抄 e2e/parity-b1/run.mjs：隔离副本落 %TEMP%，只改 storage 段；
 * 独立 --user-data-dir；WB_PYTHON_EXE 指向 C:\anaconda\python.exe。
 *
 * 退出码：0 = PASS、1 = 有红、2 = 无法起窗 / 产品阻塞（BLOCKED）。
 *
 * 注意：本文件在 T3 的沙箱里**未执行**（真窗口 E2E 归主控）。所有 testId / RPC 名
 * 均按 src 现读产物写成，主控在真窗口里跑并根据现场微调。
 */
import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const evidenceDir = path.resolve(desktop, "tests", "evidence", "parity-b2");
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE = process.env.WB_PYTHON_EXE || "C:\\anaconda\\python.exe";

const VIEWPORTS = [
  { width: 1280, height: 800, tag: "1280x800" },
  { width: 1100, height: 720, tag: "1100x720" },
];

const REAL_CONFIGS = [
  { label: ".bili-scribe/config.yaml", file: path.join(os.homedir(), ".bili-scribe", "config.yaml") },
  { label: ".bili-scribe/workbench.json", file: path.join(os.homedir(), ".bili-scribe", "workbench.json") },
  { label: ".video-workbench/config.yaml", file: path.join(os.homedir(), ".video-workbench", "config.yaml") },
  { label: ".video-workbench/workbench.json", file: path.join(os.homedir(), ".video-workbench", "workbench.json") },
];

/** 本批必须被渲染层消费的 19 条 RPC（D19 追加三条 + 既有 16 条）。 */
const REQUIRED_RPC = [
  "subtitle.get",
  "subtitle.save",
  "subtitle.op",
  "subtitle.split",
  "subtitle.split.apply",
  "subtitle.split.dismiss",
  "subtitle.optimize",
  "subtitle.optimize.apply",
  "subtitle.optimize.dismiss",
  "subtitle.rollback",
  "subtitle.translate",
  "subtitle.translation",
  "subtitle.translation.apply",
  "subtitle.export",
  "transcribe.start",
  "transcribe.models",
  "transcribe.languages",
  "subtitle.reveal_export",
  "style.list",
];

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
function pickStr(source, keys) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}
function pickNum(source, keys) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return 0;
}

function sha256(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (error) {
    return "unreadable:" + String(error && error.code ? error.code : error);
  }
}

function pngSize(file) {
  const bytes = fs.readFileSync(file);
  if (bytes.toString("ascii", 1, 4) !== "PNG") throw new Error("not a PNG: " + file);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.length };
}

async function shot(page, name) {
  const file = path.join(evidenceDir, name);
  await page.screenshot({ path: file, animations: "disabled" });
  const info = pngSize(file);
  screenshots.push({
    name,
    file: path.relative(repo, file).split(path.sep).join("/"),
    width: info.width,
    height: info.height,
    bytes: info.bytes,
  });
  console.log("[shot] " + name + " " + info.width + "x" + info.height + " " + info.bytes + "B");
  return info;
}

/* ===================================================================== *
 * 隔离配置（照抄 parity-b1 / post-m6-b3：只改 storage 段，其余字节原样）
 * ===================================================================== */
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-p2-" + tag + "-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export", "logs"]) {
    fs.mkdirSync(path.join(storage, child), { recursive: true });
  }
  const asPosix = (value) => value.replace(/\\/g, "/");
  const quote = (value) => '"' + value + '"';
  const paths = {
    db_path: asPosix(path.join(storage, "bili-scribe.db")),
    key_path: asPosix(path.join(storage, "key.bin")),
    media_root: asPosix(path.join(storage, "media")),
    cache_root: asPosix(path.join(storage, "cache")),
    models_root: asPosix(path.join(storage, "models")),
    ffmpeg_dir: asPosix(path.join(storage, "bin")),
    export_dir: asPosix(path.join(storage, "export")),
  };
  const realYaml = fs.readFileSync(path.join(os.homedir(), ".video-workbench", "config.yaml"), "utf8");
  const yamlBlock =
    "storage:\n" + Object.keys(paths).map((key) => "  " + key + ": " + quote(paths[key]) + "\n").join("");
  const isolatedYaml = realYaml.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, yamlBlock);
  if (isolatedYaml === realYaml) throw new Error("config.yaml storage block was not rewritten");
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(configPath, isolatedYaml, "utf8");
  const scrub = (text) => text.split(asPosix(dir)).join("<ISO>").split(dir).join("<ISO>");
  if (scrub(isolatedYaml).includes(os.homedir())) {
    throw new Error("isolated config still points at the real home directory");
  }
  const profileDir = path.join(dir, "electron-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  return { dir, configPath, storage, profileDir };
}

function seedIsolatedWorkbench(isolated) {
  const file = path.join(isolated.dir, "workbench.json");
  const real = path.join(os.homedir(), ".video-workbench", "workbench.json");
  const doc = JSON.parse(fs.readFileSync(real, "utf8"));
  const storage = isolated.storage;
  const redirect = {
    db_path: path.join(storage, "bili-scribe.db"),
    key_path: path.join(storage, "key.bin"),
    media_root: path.join(storage, "media"),
    cache_root: path.join(storage, "cache"),
    models_root: path.join(storage, "models"),
    ffmpeg_dir: path.join(storage, "bin"),
    export_dir: path.join(storage, "export"),
  };
  doc.storage = { ...(doc.storage || {}), ...redirect };
  // 验收夹具开关：onboarded=true 关掉首屏引导（否则它会异步接管路由、把 wb-stage 卸掉）；
  // dev_tools_visible=true 打开演示入口。
  doc.ui = { ...(doc.ui || {}), onboarded: true };
  doc.desktop = { ...(doc.desktop || {}), dev_tools_visible: true };
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", "utf8");
  const isolatedPrefix = isolated.dir.toLowerCase() + path.sep.toLowerCase();
  const leaked = Object.entries(doc.storage)
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .filter(([, value]) => !String(value).toLowerCase().startsWith(isolatedPrefix))
    .map(([key, value]) => key + "=" + value);
  if (leaked.length > 0) throw new Error("isolated workbench.json storage escapes the isolated dir: " + leaked.join(" | "));
  return { file, storageDb: String(doc.storage.db_path), leaked };
}

/* ===================================================================== *
 * 子进程捕获（不用管道 stdio —— 本机沙箱禁止命名管道回传，用临时文件 fd）
 * ===================================================================== */
function runCaptured(command, args, options = {}) {
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-p2-child-")), "out.log");
  const fd = fs.openSync(logFile, "w");
  try {
    const result = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout,
      stdio: ["ignore", fd, fd],
    });
    const text = fs.readFileSync(logFile, "utf8");
    return { status: result.status, error: result.error, signal: result.signal, text };
  } finally {
    fs.closeSync(fd);
  }
}

function runUnitChecks() {
  const result = runCaptured(process.execPath, [path.join(here, "unit-checks.mjs")], {
    cwd: desktop,
    timeout: 300000,
  });
  const lines = String(result.text || "").trim().split(/\r?\n/).filter(Boolean);
  const summary = lines.find((line) => line.startsWith("ok=")) || "";
  const parsed = /ok=(\d+) red=(\d+) total=(\d+)/.exec(summary);
  return {
    exitCode: result.status,
    spawnError: result.error ? String(result.error.code || result.error) : null,
    summary,
    ok: parsed ? Number(parsed[1]) : null,
    red: parsed ? Number(parsed[2]) : null,
    total: parsed ? Number(parsed[3]) : null,
    tail: lines.slice(-6),
  };
}

/* ===================================================================== *
 * B. RPC 静态消费扫描 + seg_id 检查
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

/** 剥注释（块 + 行），用于「代码行」判据 —— 注释里解释旧写法不算违规。 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function scanRpcUsage() {
  const files = listSourceFiles().map((file) => ({
    rel: path.relative(desktop, file).split(path.sep).join("/"),
    text: fs.readFileSync(file, "utf8"),
  }));
  const result = {};
  for (const method of REQUIRED_RPC) {
    const needle = '"' + method + '"';
    const hits = [];
    for (const file of files) {
      let count = 0;
      let index = file.text.indexOf(needle);
      while (index >= 0) {
        count += 1;
        index = file.text.indexOf(needle, index + needle.length);
      }
      if (count > 0) hits.push({ file: file.rel, count });
    }
    result[method] = { total: hits.reduce((sum, hit) => sum + hit.count, 0), files: hits };
  }
  return result;
}

function scanSegId() {
  const files = listSourceFiles();
  const codeHits = [];
  const paramKeyHits = [];
  for (const file of files) {
    const code = stripComments(fs.readFileSync(file, "utf8"));
    const lines = code.split(/\r?\n/);
    lines.forEach((line, index) => {
      if (/\bseg_id\b/.test(line)) codeHits.push({ file: path.relative(desktop, file).split(path.sep).join("/"), line: index + 1, text: line.trim().slice(0, 120) });
      if (/seg_id\s*:/.test(line)) paramKeyHits.push({ file: path.relative(desktop, file).split(path.sep).join("/"), line: index + 1 });
    });
  }
  return { codeHits, paramKeyHits };
}

/* ===================================================================== *
 * 启动 / 基础观测（照抄 parity-b1 launchWorkbench：宿主机 playwright._electron，
 * 沙箱 spawn EPERM 时回退 CDP）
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

  const port = 49700 + Math.floor(Math.random() * 300);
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
    ok: Boolean(page), mode: "cdp",
    launchError: page ? null : exitInfo ? "electron exited: " + JSON.stringify(exitInfo) + " :: " + electronLog : connectError || "no page",
  };
}

/**
 * 关掉崩溃恢复弹窗（RecoveryModal）。
 * ---------------------------------------------------------------
 * 隔离库上一轮跑到一半被杀时 workspace.recovery.get 会带 dirty=true，
 * 页面一挂载就弹 <div class="wb-dialog__overlay" data-testid="recovery-modal">，
 * 它盖住整页、吃掉所有 pointer 事件 —— 后面的 page.click 全部 30s 超时，
 * 现场看起来像「点不动」，实际是遮罩还在。
 * 这里按产品自己的按钮关（discard），不做 JS 硬删节点。
 */
async function dismissRecovery(page) {
  const modal = page.locator('[data-testid="recovery-modal"]');
  if ((await modal.count()) === 0) return false;
  if (!(await modal.first().isVisible().catch(() => false))) return false;
  await page.click('[data-testid="recovery-discard"]', { timeout: 8000 }).catch(() => undefined);
  await modal.first().waitFor({ state: "detached", timeout: 15000 }).catch(() => undefined);
  return (await modal.count()) === 0;
}

/**
 * 真点开一个 Radix Select，数 [role="option"]，顺手收控制台错误，再 Escape 收起。
 * ---------------------------------------------------------------
 * Radix 的 <Select.Item value=""> 会在渲染期直接抛
 * 「A Select.Item must have a value prop that is not an empty string」，
 * 把整棵渲染树打崩。静态检查看不出来，只有真点开才暴露；
 * 光读触发器文本也看不出来（崩之前文本可能还是占位符）。
 * 所以这里按真实交互点开、数选项、比对文案，再收起。
 */
async function openSelectAndCount(page, testId) {
  const before = consoleErrors.length;
  const trigger = page.locator('[data-testid="' + testId + '"]');
  if ((await trigger.count()) === 0) return { opened: false, reason: "trigger-missing", count: 0, texts: [], newErrors: [] };
  await trigger.first().click({ timeout: 10000 }).catch(() => undefined);
  await page.waitForSelector('[role="option"]', { state: "visible", timeout: 8000 }).catch(() => undefined);
  const snap = await page.evaluate(() => {
    const options = Array.from(document.querySelectorAll('[role="option"]'));
    return { count: options.length, texts: options.slice(0, 12).map((n) => (n.textContent || "").trim()) };
  });
  await page.keyboard.press("Escape").catch(() => undefined);
  await delay(300);
  return { opened: snap.count > 0, count: snap.count, texts: snap.texts, newErrors: consoleErrors.slice(before) };
}

async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  let snapshot = null;
  while (Date.now() < deadline) {
    snapshot = await page.evaluate(() => ({
      readyState: document.readyState,
      hash: window.location.hash,
      workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
      stageTabs: document.querySelectorAll("[data-stage-tab]").length,
      hasBridge: Boolean(window.wbDesktop && window.wbDesktop.rpc),
    })).catch(() => snapshot);
    if (snapshot && snapshot.workbenchNodes > 0) break;
    await delay(250);
  }
  await delay(700);
  const dismissed = await dismissRecovery(page);
  if (dismissed) await delay(500);
  return { ...snapshot, recoveryDismissed: dismissed };
}

async function rpc(page, method, params) {
  return page.evaluate(
    ([name, payload]) => window.wbDesktop.rpc(name, payload === undefined ? null : payload),
    [method, params],
  );
}

async function resizeWindow(page, width, height, app = null) {
  if (app) {
    await app.evaluate(
      ({ BrowserWindow }, size) => {
        const main = BrowserWindow.getAllWindows()[0];
        if (main && !main.isDestroyed()) main.setContentSize(size.width, size.height);
      },
      { width, height },
    );
    await delay(500);
    const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    return { requested: { width, height }, actual };
  }
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await delay(500);
    const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    return { requested: { width, height }, actual };
  } finally {
    await session.detach().catch(() => undefined);
  }
}

async function gotoStage(page, key, testId) {
  // 切阶段前再探一次：某些路径（reload / 新建项目）会重新挂载恢复弹窗。
  await dismissRecovery(page);
  await page.click('[data-stage-tab="' + key + '"]').catch(async () => {
    await page.evaluate((next) => { window.location.hash = "#/" + next; }, key);
  });
  if (testId) await page.waitForSelector('[data-testid="' + testId + '"]', { state: "visible", timeout: 20000 });
  await dismissRecovery(page);
  await delay(500);
}

async function dispatchSubtitleChanged(page) {
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("wb:subtitle:changed", { detail: { projectId: localStorage.getItem("wb.workspace.activeProject") || "" } }));
  });
  await delay(700);
}

/* ===================================================================== *
 * 夹具：建立/定位项目 & 播种字幕段
 * ===================================================================== */
async function ensureProject(page) {
  const listing = asObj(await rpc(page, "library.list", { limit: 10, offset: 0 }));
  let items = asArr(listing.items);
  if (items.length === 0) {
    const imported = asObj(await rpc(page, "app.demo.import", {}));
    const skipped = pickStr(imported, ["skipped_reason"]);
    const projectId = pickStr(imported, ["project_id"]);
    const again = asObj(await rpc(page, "library.list", { limit: 10, offset: 0 }));
    items = asArr(again.items);
    return { items, demo: { skipped, projectId, imported: pickNum(imported, ["imported"]) } };
  }
  return { items, demo: null };
}

function segFixture(rows) {
  return rows.map((row, index) => ({
    id: row.id,
    start_ms: row.start_ms,
    end_ms: row.end_ms,
    text: row.text,
    words: row.words || [],
    ...(row.key ? { key: row.key } : {}),
  }));
}

const FIXTURE_WORDS_KEY = [
  { id: "w1", start_ms: 0, end_ms: 900, text: "alpha zero", words: [{ start_ms: 0, end_ms: 300, text: "alpha" }, { start_ms: 300, end_ms: 900, text: "zero" }], key: "k-alpha-zero" },
];
const FIXTURE_MERGE = [
  { id: "m0", start_ms: 0, end_ms: 1000, text: "alpha zero", words: [] },
  { id: "m1", start_ms: 1000, end_ms: 2000, text: "beta one", words: [] },
  { id: "m2", start_ms: 3000, end_ms: 4000, text: "alpha two", words: [] },
];
/*
 * QC 夹具：至少两条真问题，且都要能被 core/subtitles.py 的 qc() 认出来。
 * 早先 D2 用的 FIXTURE_MERGE 本身零问题，于是断言退化成 0 === 0 —— 页面把 QC
 * 整块删掉也照样绿。这里按规则表造两种：
 *   - 空文本段（"字幕内容为空"，error）
 *   - 与上一条重叠 500ms（overlap，error；OVERLAP_WARN_MS = 50）
 * 两条都带 segment_ids，所以问题行和「定位」按钮都应该各渲染出来。
 */
const FIXTURE_QC = [
  { id: "q0", start_ms: 0, end_ms: 1000, text: "alpha zero", words: [] },
  { id: "q1", start_ms: 1000, end_ms: 2000, text: "", words: [] },
  { id: "q2", start_ms: 1500, end_ms: 2500, text: "overlap here", words: [] },
];
const FIXTURE_REPLACE = [
  { id: "r0", start_ms: 0, end_ms: 1000, text: "FOO token here", words: [] },
  { id: "r1", start_ms: 1000, end_ms: 2000, text: "nothing here", words: [] },
];

async function seedSegments(page, pid, segs) {
  const saved = asObj(await rpc(page, "subtitle.save", { project_id: pid, segments: segFixture(segs) }));
  await dispatchSubtitleChanged(page);
  return saved;
}

async function readSubtitle(page, pid) {
  return asObj(await rpc(page, "subtitle.get", { project_id: pid }));
}

/*
 * 这里原先有一个 installRpcSpy：想包装 window.wbDesktop.rpc 记下 subtitle.save 的出参。
 * 它永远 ok:false —— preload 用 contextBridge.exposeInMainWorld 暴露的对象是冻结的，
 * defineProperty 和直接赋值都抛，于是 D1 里那条「出参形状」判据实际测的是 spy.ok=false
 * 分支，等于只跑回读。既然包不上就删掉，D1 只认落盘回读这一条真证据。
 */

/* ===================================================================== *
 * D2 / D3 页面内小工具
 * ===================================================================== */
async function setRowText(page, segId, value) {
  return page.evaluate(([id, val]) => {
    const row = document.querySelector('tr[data-segment-id="' + id + '"]');
    const input = row ? row.querySelector("input.wb-input--block") : null;
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, val);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }, [segId, value]);
}

async function mergeButtonState(page, segId) {
  return page.evaluate((id) => {
    const btn = document.querySelector('[data-testid="subtitle-row-merge-' + id + '"]');
    if (!btn) return { present: false };
    return { present: true, disabled: Boolean(btn.disabled) };
  }, segId);
}

async function visibleRowIds(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="subtitle-table"] tbody tr[data-segment-id]')).map((node) => node.getAttribute("data-segment-id")),
  );
}

async function readQcShown(page) {
  return page.evaluate(() => {
    const node = document.querySelector('[data-testid="subtitle-qc"]');
    if (!node) return { present: false, text: "" };
    const text = (node.textContent || "").trim();
    const matched = /(\d+)/.exec(text);
    return { present: true, text, shown: matched ? Number(matched[1]) : null };
  });
}

/* ===================================================================== *
 * C3 新骨架的展开动作：查找条 / 更多菜单 / Inspector 都不是常驻 DOM，
 * 断言前必须按真实用户路径点开。Popover 会被外部 mousedown 收掉，
 * 所以「更多」永远最后开。
 * ===================================================================== */
async function openSubtitleFind(page) {
  if (await page.$('[data-testid="subtitle-find-bar"]')) return true;
  if (!(await page.$('[data-testid="subtitle-find-toggle"]'))) return false;
  await page.click('[data-testid="subtitle-find-toggle"]');
  await page.waitForSelector('[data-testid="subtitle-find-bar"]', { state: "visible", timeout: 10000 }).catch(() => undefined);
  return Boolean(await page.$('[data-testid="subtitle-find-bar"]'));
}

async function ensureSubtitleInspector(page, tab) {
  if (!(await page.$('[data-testid="subtitle-inspector"]'))) {
    if (!(await page.$('[data-testid="subtitle-inspector-toggle"]'))) return false;
    await page.click('[data-testid="subtitle-inspector-toggle"]');
    await page.waitForSelector('[data-testid="subtitle-inspector"]', { state: "visible", timeout: 10000 }).catch(() => undefined);
  }
  if (tab) {
    await page.click('[data-testid="subtitle-inspector-tab-' + tab + '"]').catch(() => undefined);
    await delay(300);
  }
  return Boolean(await page.$('[data-testid="subtitle-inspector"]'));
}

async function openSubtitleMore(page) {
  if (await page.$('[data-testid="subtitle-more-popover"]')) return true;
  if (!(await page.$('[data-testid="subtitle-more-trigger"]'))) return false;
  await page.click('[data-testid="subtitle-more-trigger"]');
  await page.waitForSelector('[data-testid="subtitle-more-popover"]', { state: "visible", timeout: 10000 }).catch(() => undefined);
  return Boolean(await page.$('[data-testid="subtitle-more-popover"]'));
}

/* ===================================================================== *
 * E：布局测量
 * ===================================================================== */
async function measureSubtitleLayout(page) {
  return page.evaluate(() => {
    const stages = Array.from(document.querySelectorAll("[data-stage-tab]")).map((node) => {
      const rect = node.getBoundingClientRect();
      return { key: node.getAttribute("data-stage-tab"), width: Math.round(rect.width), height: Math.round(rect.height), visible: rect.width > 0 && rect.height > 0, truncated: node.scrollWidth > node.clientWidth + 1 };
    });
    const CONTROLS = ["subtitle-search", "subtitle-shift-input", "subtitle-find-pattern", "subtitle-export-outdir", "subtitle-export-submit"];
    const controls = [];
    for (const testId of CONTROLS) {
      const el = document.querySelector('[data-testid="' + testId + '"]');
      if (!el) { controls.push({ testId, present: false }); continue; }
      const rect = el.getBoundingClientRect();
      const section = el.closest(".wb-page__section");
      const sectionRect = section ? section.getBoundingClientRect() : null;
      controls.push({
        testId, present: true, height: Math.round(rect.height),
        okHeight: rect.height >= 24,
        okInside: sectionRect ? rect.bottom <= sectionRect.bottom + 2 : true,
        okNoOverflow: section ? section.scrollHeight <= section.clientHeight + 3 : true,
      });
    }
    const workspace = document.querySelector('[data-testid="subtitle-workspace"]');
    const wsRect = workspace ? workspace.getBoundingClientRect() : null;
    const tableRows = document.querySelectorAll('[data-testid="subtitle-table"] tbody tr[data-segment-id]').length;
    // C3 flex 混合骨架：不再有 grid-template-columns，改量上区两块 pane 的实际宽度。
    const columns = workspace
      ? [...workspace.querySelectorAll(".wb-vb__upper > .wb-vb__pane")].map((pane) => Math.round(pane.getBoundingClientRect().width))
      : [];
    return {
      stages,
      stageCount: stages.length,
      stageTruncated: stages.filter((s) => s.truncated).map((s) => s.key),
      stageInvisible: stages.filter((s) => !s.visible).map((s) => s.key),
      controls,
      controlsBroken: controls.filter((c) => !c.present || !c.okHeight || !c.okInside || !c.okNoOverflow).map((c) => c.testId),
      workspacePresent: Boolean(workspace),
      workspaceWidth: wsRect ? Math.round(wsRect.width) : 0,
      workspaceHeight: wsRect ? Math.round(wsRect.height) : 0,
      columns,
      tableRows,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  });
}

/* ===================================================================== *
 * main
 * ===================================================================== */
async function main() {
  const generatedAt = new Date().toISOString();
  let exitCode = 0;
  let launch = { ok: false, page: null, launchError: null };
  const realBefore = {};
  for (const item of REAL_CONFIGS) realBefore[item.label] = sha256(item.file);
  let pid = "";

  try {
    /* ---------------------------------------------------------- A 单测 */
    const unit = runUnitChecks();
    readings.unitChecks = unit;
    check("A", "纯逻辑单测全绿（unit-checks.mjs，36 条，vite 打包 ESM）", unit.exitCode === 0 && unit.red === 0 && unit.total > 0, { exitCode: unit.exitCode, summary: unit.summary, total: unit.total });

    /* ---------------------------------------------------------- B RPC 扫描 */
    const scan = scanRpcUsage();
    readings.rpcScan = scan;
    const zeroCalls = REQUIRED_RPC.filter((method) => (scan[method] ? scan[method].total : 0) === 0);
    check("B", "19 条 RPC 在 desktop/src/** 全部有调用点（零上锁）", zeroCalls.length === 0, { required: REQUIRED_RPC.length, zeroCalls, counts: Object.fromEntries(REQUIRED_RPC.map((m) => [m, scan[m].total])) });

    const seg = scanSegId();
    readings.segId = seg;
    check("B", "src 代码行零 seg_id（旧写法残留只允许在注释）", seg.codeHits.length === 0 && seg.paramKeyHits.length === 0, { codeHits: seg.codeHits, paramKeyHits: seg.paramKeyHits });

    /* ---------------------------------------------------------- 起窗 */
    const isolated = makeIsolatedConfig("run");
    readings.isolated = { dir: isolated.dir, config: isolated.configPath, underTemp: isolated.dir.toLowerCase().startsWith(os.tmpdir().toLowerCase()) };
    readings.isolated.seeded = seedIsolatedWorkbench(isolated);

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
    readings.launch = { ok: launch.ok, mode: launch.mode, port: launch.port, args: launch.args, exitInfo: launch.exitInfo, connectError: launch.connectError, electronLog: launch.electronLog, error: launch.launchError };
    if (!launch.ok) {
      block("launch", "无法启动批次 2 真窗", { error: launch.launchError, exitInfo: launch.exitInfo, electronLog: launch.electronLog, python: PYTHON_EXE });
      exitCode = 2;
    } else {
      const page = launch.page;
      const ready = await waitWorkbench(page);
      check("C", "真窗工作台已挂载且桥可用", Boolean(ready && ready.workbenchNodes > 0 && ready.hasBridge), ready);
      check("C", "默认六阶段 Tab 完整", Boolean(ready && ready.stageTabs === 6), { stageTabs: ready ? ready.stageTabs : null });

      /* -------------------------------------------------- 建立/定位项目 */
      const project = await ensureProject(page);
      readings.ensureProject = { count: project.items.length, demo: project.demo };
      if (project.items.length > 0) {
        pid = pickStr(asObj(project.items[0]), ["id", "project_id"]);
      }
      if (!pid) {
        block("D", "隔离库里没有可用的项目（demo 导入失败或无素材）", project.demo);
        exitCode = 2;
        await launch.close();
      } else {
        // 固定激活项目，reload 让 ActiveProjectProvider 重新 list 到它
        await page.evaluate((id) => { try { window.localStorage.setItem("wb.workspace.activeProject", id); } catch { /* 忽略 */ } }, pid);
        await page.reload({ waitUntil: "domcontentloaded" });
        await waitWorkbench(page);

        /* ------------------------------------------------ C+D1 words / key 保留 */
        await seedSegments(page, pid, FIXTURE_WORDS_KEY);
        await gotoStage(page, "subtitle", "subtitle-page");
        const seededGet = await readSubtitle(page, pid);
        const seededSegs = asArr(seededGet.segments);
        const seededWords = seededSegs.length > 0 ? asArr(asObj(seededSegs[0]).words) : [];
        const seededKey = seededSegs.length > 0 ? pickStr(asObj(seededSegs[0]), ["key"]) : "";
        check("C", "后端 subtitle.save 落盘能把 words / key 存住（回读确认）", seededWords.length > 0 && seededKey === "k-alpha-zero", { wordsLen: seededWords.length, key: seededKey });

        // UI 编辑第一行文本并保存
        const firstId = seededSegs.length > 0 ? pickStr(asObj(seededSegs[0]), ["id"]) : "w1";
        await page.waitForSelector('[data-testid="subtitle-table"]', { state: "visible", timeout: 20000 });
        await setRowText(page, firstId, "EDITED TEXT");
        await delay(200);
        await page.click('[data-testid="subtitle-save"]');
        await delay(1200);
        const afterSave = await readSubtitle(page, pid);
        const afterSegs = asArr(afterSave.segments);
        const afterFirst = afterSegs.length > 0 ? asObj(afterSegs[0]) : {};
        const afterWords = asArr(afterFirst.words);
        const afterKey = pickStr(afterFirst, ["key"]);
        const afterText = pickStr(afterFirst, ["text"]);
        readings.d1 = { afterText, afterWordsLen: afterWords.length, afterKey };
        // 只认落盘回读：UI 改文本 → 点保存 → subtitle.get 读回来的三段证据。
        // 文本变了说明保存真发了，words/key 还在说明前端序列化没把附加字段丢掉。
        check(
          "D1",
          "UI 编辑保存后文本已落盘，且 words / key 没被序列化丢掉",
          afterText === "EDITED TEXT" && afterWords.length > 0 && afterKey === "k-alpha-zero",
          readings.d1,
        );

        /* ------------------------------------------------ D2 QC 条数（真问题夹具） */
        await seedSegments(page, pid, FIXTURE_QC);
        await gotoStage(page, "subtitle", "subtitle-page");
        const qcGet = await readSubtitle(page, pid);
        const qcActual = asArr(qcGet.qc).length;
        const qcKinds = asArr(qcGet.qc).map((issue) => pickStr(asObj(issue), ["kind"]));
        // QC 住在 Inspector 的「质检」Tab 里，且问题列表默认收起。
        await ensureSubtitleInspector(page, "qc");
        await page.click('[data-testid="subtitle-qc-toggle"]').catch(() => undefined);
        await delay(300);
        const qcShown = await readQcShown(page);
        const qcDom = await page.evaluate(() => ({
          items: document.querySelectorAll('[data-testid="subtitle-qc"] li.wb-subtitle-qc__item').length,
          jumps: document.querySelectorAll('[data-testid^="subtitle-qc-jump-"]').length,
        }));
        readings.qc = { qcActual, qcKinds, qcShown, qcDom };
        // 夹具必须真造出 ≥2 条问题，否则下面三条都是空断言。
        check("D2", "QC 夹具至少造出 2 条真问题（空文本 + 重叠）", qcActual >= 2 && qcKinds.includes("empty") && qcKinds.includes("overlap"), readings.qc);
        check("D2", "QC 显示条数 == 后端真实 QC 条数", qcShown.present && qcShown.shown === qcActual, { shown: qcShown, actual: qcActual });
        check("D2", "QC 问题行逐条渲染，且每条都带可点的「定位」按钮", qcDom.items === qcActual && qcDom.jumps === qcActual, { dom: qcDom, actual: qcActual });

        /* ------------------------------------------------ D2 最后一行合并禁用 */
        // 换回三行干净夹具：上面 QC 夹具的段 id 是 q0/q1/q2，合并按钮只认 m*。
        await seedSegments(page, pid, FIXTURE_MERGE);
        await gotoStage(page, "subtitle", "subtitle-page");
        const lastMerge = await mergeButtonState(page, "m2");
        check("D2", "最后一行（m2）合并按钮禁用", lastMerge.present && lastMerge.disabled === true, lastMerge);

        /* ------------------------------------------------ D2 过滤态合并用全量索引 */
        await page.fill('[data-testid="subtitle-search"]', "alpha");
        await delay(500);
        const filteredIds = await visibleRowIds(page);
        // 过滤后应只剩 m0 与 m2（非相邻）；点 m0 合并必须并 m1（全量相邻），不是 m2。
        await page.click('[data-testid="subtitle-row-merge-m0"]');
        await delay(1200);
        await page.fill('[data-testid="subtitle-search"]', "");
        await delay(500);
        const mergeGet = await readSubtitle(page, pid);
        const mergeSegs = asArr(mergeGet.segments).map((s) => asObj(s));
        const mergedTexts = mergeSegs.map((s) => pickStr(s, ["text"]));
        const mergedHit = mergedTexts.some((t) => t.includes("alpha zero") && t.includes("beta one"));
        const wrongMerge = mergedTexts.some((t) => t.includes("alpha zero") && t.includes("alpha two"));
        const keptAlphaTwo = mergedTexts.some((t) => t.includes("alpha two"));
        readings.merge = { filteredIds, mergedTexts, mergedHit, wrongMerge, keptAlphaTwo };
        check("D2", "过滤态下相邻合并用全量索引（并 m1 不并 m2）", mergedHit && !wrongMerge && keptAlphaTwo, readings.merge);

        /* ------------------------------------------------ D2 HistoryPanel 撤销经 wb:subtitle:changed 刷新 */
        await seedSegments(page, pid, FIXTURE_MERGE);
        await gotoStage(page, "subtitle", "subtitle-page");
        const beforeUndo = await readSubtitle(page, pid);
        const beforeText = asArr(beforeUndo.segments).length > 0 ? pickStr(asObj(asArr(beforeUndo.segments)[0]), ["text"]) : "";
        await setRowText(page, "m0", "UNIQ HISTORY EDIT");
        await delay(200);
        // 记录 wb:subtitle:changed 是否在撤销后派发
        await page.evaluate(() => { window.__p2Changed = 0; window.addEventListener("wb:subtitle:changed", () => { window.__p2Changed += 1; }); });
        await page.click('[data-testid="subtitle-save"]');
        await delay(1400);
        // HistoryPanel 住在 Inspector 的「历史」Tab 里。
        await ensureSubtitleInspector(page, "history");
        const historyCount = await page.locator('[data-testid="history-entry"]').count();
        await page.evaluate(() => { window.__p2Changed = 0; });
        const undoDisabled = await page.evaluate(() => { const b = document.querySelector('[data-testid="history-undo"]'); return b ? b.disabled : true; });
        if (!undoDisabled) { await page.click('[data-testid="history-undo"]'); }
        await delay(1400);
        const changedCount = await page.evaluate(() => window.__p2Changed || 0);
        const afterUndo = await readSubtitle(page, pid);
        const afterUndoText = asArr(afterUndo.segments).length > 0 ? pickStr(asObj(asArr(afterUndo.segments)[0]), ["text"]) : "";
        readings.history = { historyCount, undoDisabled, changedCount, beforeText, afterUndoText };
        check("D2", "HistoryPanel 记录保存命令（history-entry 出现）", historyCount > 0, { historyCount });
        check("D2", "撤销后经 wb:subtitle:changed 刷新且文本回退", changedCount > 0 && afterUndoText === beforeText, readings.history);

        /* ------------------------------------------------ D3 查找替换落盘 */
        await seedSegments(page, pid, FIXTURE_REPLACE);
        await gotoStage(page, "subtitle", "subtitle-page");
        await openSubtitleFind(page);
        await page.fill('[data-testid="subtitle-find-pattern"]', "FOO");
        await page.fill('[data-testid="subtitle-find-replacement"]', "BAR");
        await page.click('[data-testid="subtitle-find-apply"]');
        await delay(1400);
        const replacedGet = await readSubtitle(page, pid);
        const replacedTexts = asArr(replacedGet.segments).map((s) => pickStr(asObj(s), ["text"]));
        const replacePersisted = replacedTexts.some((t) => t.includes("BAR")) && !replacedTexts.some((t) => t.includes("FOO"));
        check("D3", "查找替换经 subtitle.op 落盘（回读含 BAR 不含 FOO）", replacePersisted, { replacedTexts });

        /* ------------------------------------------------ D3 空格式拦截 */
        // 取消唯一勾选的 srt → formats 为空 → 前端应拦住并显示 problems，不发 RPC
        await ensureSubtitleInspector(page, "export");
        await page.uncheck('[data-testid="subtitle-export-format-srt"]').catch(() => undefined);
        await delay(200);
        const formatsChecked = await page.evaluate(() => ["srt", "ass", "vtt"].filter((f) => { const el = document.querySelector('[data-testid="subtitle-export-format-' + f + '"]'); return el && el.checked; }));
        await page.click('[data-testid="subtitle-export-submit"]');
        await delay(600);
        const problemsShown = await page.evaluate(() => Boolean(document.querySelector('[data-testid="subtitle-export-problems"]')));
        check("D3", "空格式被前端拦截（problems 出现，未起任务）", formatsChecked.length === 0 && problemsShown, { formatsChecked, problemsShown });

        /* ------------------------------------------------ D3 导出同步返回 + 文件落盘 + 无 {id} 残留 */
        await page.check('[data-testid="subtitle-export-format-srt"]').catch(() => undefined);
        const exportDir = path.join(isolated.dir, "storage", "export");
        fs.mkdirSync(exportDir, { recursive: true });
        await page.fill('[data-testid="subtitle-export-outdir"]', exportDir.replace(/\\/g, "/"));
        await delay(200);
        // 默认 mode = none（同步出文件，不起任务）
        await page.click('[data-testid="subtitle-export-submit"]');
        await page.waitForSelector('[data-testid="subtitle-export-files"]', { state: "visible", timeout: 20000 }).catch(() => undefined);
        await delay(1000);
        const exportFiles = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="subtitle-export-files"] li')).map((n) => (n.textContent || "").trim()));
        const onDisk = exportFiles.map((f) => ({ file: f, exists: (() => { try { return fs.existsSync(f); } catch { return false; } })() }));
        const notice = await page.textContent('[data-testid="subtitle-message"]').catch(() => "");
        const noIdResidue = !String(notice || "").includes("{id}") && !String(notice || "").includes("{count}");
        readings.export = { exportFiles, onDisk, notice: String(notice || "").slice(0, 120), noIdResidue };
        check("D3", "导出 mode=none 同步返回文件清单且文件真的落盘", exportFiles.length > 0 && onDisk.every((o) => o.exists), { exportFiles, onDisk });
        check("D3", "导出成功文案无残留 {id}/{count}", noIdResidue, { notice: readings.export.notice });

        // 导出语言下拉同样有 value:"" 的那一项（「原文」），一并真点开验证。
        const exportLangSelect = await openSelectAndCount(page, "subtitle-export-language");
        readings.exportLangSelect = exportLangSelect;
        const hasOriginal = (exportLangSelect.texts || []).some((t) => t.includes("原文"));
        check("D3", "导出语言下拉真实展开且含「原文」一项、零控制台错误", exportLangSelect.opened && exportLangSelect.count >= 1 && hasOriginal && (exportLangSelect.newErrors || []).length === 0, exportLangSelect);

        /* ------------------------------------------------ D4 双入口 TranscribeDialog */
        const settingsBefore = JSON.stringify(asObj(await rpc(page, "app.settings.get", {})));
        const modelsRaw = asObj(await rpc(page, "transcribe.models", {}));
        const langsRaw = asObj(await rpc(page, "transcribe.languages", {}));
        readings.transcribeData = { models: asArr(modelsRaw.items).length, languages: asArr(langsRaw.all).length };

        // 入口①：素材库详情
        await gotoStage(page, "library", "library-page");
        await delay(800);
        const libRow = await page.$('[data-testid="library-table"] tbody tr');
        let libraryDialog = { opened: false };
        if (libRow) {
          await libRow.click();
          await delay(800);
          const detailBtn = await page.$('[data-testid="library-transcribe-detail"]');
          if (detailBtn) {
            await detailBtn.click();
            await page.waitForSelector('[data-testid="transcribe-dialog"]', { state: "visible", timeout: 15000 }).catch(() => undefined);
            await delay(1000);
            libraryDialog = await page.evaluate(() => ({
              opened: Boolean(document.querySelector('[data-testid="transcribe-dialog"]')),
              modelTrigger: Boolean(document.querySelector('[data-testid="transcribe-model"]')),
              modelText: (document.querySelector('[data-testid="transcribe-model"]') || {}).textContent || "",
              langTrigger: Boolean(document.querySelector('[data-testid="transcribe-language"]')),
              langText: (document.querySelector('[data-testid="transcribe-language"]') || {}).textContent || "",
              error: Boolean(document.querySelector('[data-testid="transcribe-dialog"] .wb-error')),
            }));
            // 真点开两个下拉：Radix 的 <Select.Item value=""> 是渲染期抛错、整棵树崩，
            // 只看触发器文本看不出来（崩之前文本仍是占位符），必须点开数选项。
            libraryDialog.modelSelect = await openSelectAndCount(page, "transcribe-model");
            libraryDialog.langSelect = await openSelectAndCount(page, "transcribe-language");
            await page.keyboard.press("Escape").catch(() => undefined);
            await delay(500);
          }
        }
        readings.libraryDialog = libraryDialog;

        // 入口②：字幕台工具栏
        await gotoStage(page, "subtitle", "subtitle-page");
        await delay(800);
        // 「重新转录」现在收在更多菜单里。
        await openSubtitleMore(page);
        const subTranscribe = (await page.$('[data-testid="subtitle-transcribe"]')) || (await page.$('[data-testid="subtitle-transcribe-empty"]'));
        let subtitleDialog = { opened: false };
        if (subTranscribe) {
          await subTranscribe.click();
          await page.waitForSelector('[data-testid="transcribe-dialog"]', { state: "visible", timeout: 15000 }).catch(() => undefined);
          await delay(1000);
          subtitleDialog = await page.evaluate(() => ({
            opened: Boolean(document.querySelector('[data-testid="transcribe-dialog"]')),
            modelTrigger: Boolean(document.querySelector('[data-testid="transcribe-model"]')),
            modelText: (document.querySelector('[data-testid="transcribe-model"]') || {}).textContent || "",
            langTrigger: Boolean(document.querySelector('[data-testid="transcribe-language"]')),
            langText: (document.querySelector('[data-testid="transcribe-language"]') || {}).textContent || "",
          }));
          subtitleDialog.modelSelect = await openSelectAndCount(page, "transcribe-model");
          subtitleDialog.langSelect = await openSelectAndCount(page, "transcribe-language");
          await page.keyboard.press("Escape").catch(() => undefined);
          await delay(500);
        }
        readings.subtitleDialog = subtitleDialog;

        const settingsAfter = JSON.stringify(asObj(await rpc(page, "app.settings.get", {})));
        readings.settingsUnchanged = settingsBefore === settingsAfter;
        check("D4", "库页入口能打开 TranscribeDialog 且模型/语言已读", libraryDialog.opened && libraryDialog.modelTrigger && libraryDialog.langTrigger && String(libraryDialog.modelText).trim().length > 0 && String(libraryDialog.langText).trim().length > 0, libraryDialog);
        check("D4", "字幕台入口能打开 TranscribeDialog 且模型/语言已读", subtitleDialog.opened && subtitleDialog.modelTrigger && subtitleDialog.langTrigger && String(subtitleDialog.modelText).trim().length > 0 && String(subtitleDialog.langText).trim().length > 0, subtitleDialog);
        check("D4", "打开弹窗前后全局设置未被改写（app.settings.get 逐字一致）", readings.settingsUnchanged, { beforeLen: settingsBefore.length, afterLen: settingsAfter.length });
        // 「跟随全局 / 自动检测」是 value:"" 的那一项，Radix 会把 value="" 当未选中而回落 placeholder。
        // 断言两条：①文案不是 placeholder「请选择」；②真点开后 [role="option"] 至少一项且零新控制台错误。
        const d4Placeholder = "请选择";
        const selectOk = (d) => Boolean(d && d.opened && d.count >= 1 && (d.newErrors || []).length === 0);
        const notPlaceholder = (text) => String(text || "").trim().length > 0 && !String(text).includes(d4Placeholder);
        check("D4", "库页入口模型下拉真实展开且非占位符文案", notPlaceholder(libraryDialog.modelText) && selectOk(libraryDialog.modelSelect), { text: libraryDialog.modelText, select: libraryDialog.modelSelect });
        check("D4", "库页入口语言下拉真实展开且非占位符文案", notPlaceholder(libraryDialog.langText) && selectOk(libraryDialog.langSelect), { text: libraryDialog.langText, select: libraryDialog.langSelect });
        check("D4", "字幕台入口模型下拉真实展开且非占位符文案", notPlaceholder(subtitleDialog.modelText) && selectOk(subtitleDialog.modelSelect), { text: subtitleDialog.modelText, select: subtitleDialog.modelSelect });
        check("D4", "字幕台入口语言下拉真实展开且非占位符文案", notPlaceholder(subtitleDialog.langText) && selectOk(subtitleDialog.langSelect), { text: subtitleDialog.langText, select: subtitleDialog.langSelect });

        /* ------------------------------------------------ E 布局 + 截图 */
        const layoutResults = [];
        for (const viewport of VIEWPORTS) {
          await gotoStage(page, "subtitle", "subtitle-page");
          const resized = await resizeWindow(page, viewport.width, viewport.height, launch.app);
          await delay(700);
          // C3：先把查找条 / Inspector / 更多菜单按真实路径展开，再量控件。
          await ensureSubtitleInspector(page, "export");
          await openSubtitleFind(page);
          await openSubtitleMore(page);
          await delay(300);
          const layout = await measureSubtitleLayout(page);
          const info = await shot(page, "parity-b2-" + viewport.tag + ".png");
          layoutResults.push({ viewport, resized, layout, screenshot: info });
          check("E", viewport.tag + " 顶栏 6 阶段零省略零不可见", layout.stageCount === 6 && layout.stageTruncated.length === 0 && layout.stageInvisible.length === 0, { stageCount: layout.stageCount, truncated: layout.stageTruncated, invisible: layout.stageInvisible });
          check("E", viewport.tag + " 字幕台双栏工作区在、核心控件零塌陷零裁切", layout.workspacePresent && layout.columns.length === 2 && layout.controlsBroken.length === 0 && layout.tableRows > 0, { workspace: layout.workspacePresent, columns: layout.columns, controlsBroken: layout.controlsBroken, tableRows: layout.tableRows });
          check("E", viewport.tag + " 截图落盘尺寸正确", info.width === viewport.width && info.height === viewport.height, info);
        }
        readings.layout = layoutResults;

        check("E", "全流程零控制台错误", consoleErrors.length === 0, consoleErrors.slice(0, 10));

        await launch.close();
      }
    }

    /* ---------------------------------------------------------- Z 真配置不变 */
    const realAfter = {};
    for (const item of REAL_CONFIGS) realAfter[item.label] = sha256(item.file);
    const equal = REAL_CONFIGS.every((item) => realBefore[item.label] === realAfter[item.label]);
    readings.sha256 = { before: realBefore, after: realAfter, equal };
    check("Z", "真实四份配置启动前后 sha256 完全一致", equal, { before: realBefore, after: realAfter });

    const failed = checks.filter((entry) => !entry.pass);
    if (blocked.length > 0 && exitCode === 0) exitCode = 2;
    if (failed.length > 0 && exitCode === 0) exitCode = 1;
    const verdict = exitCode === 0 ? "PASS" : exitCode === 2 ? "BLOCKED" : "FAIL";
    fs.writeFileSync(
      path.join(evidenceDir, "e2e-metrics.json"),
      JSON.stringify({ generated_at: generatedAt, verdict, exit_code: exitCode, pid, checks, screenshots, console_errors: consoleErrors, blocked, readings }, null, 2) + "\n",
      "utf8",
    );
    console.log("");
    console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " blocked=" + blocked.length + " console_errors=" + consoleErrors.length + " screenshots=" + screenshots.length);
    for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
    console.log("[p2-e2e] VERDICT " + verdict + " -> " + path.join(evidenceDir, "e2e-metrics.json"));
    process.exitCode = exitCode;
  } catch (error) {
    console.error("[fatal] " + String(error && error.stack ? error.stack : error));
    try { if (launch && typeof launch.close === "function") await launch.close(); } catch { /* 忽略清理失败 */ }
    fs.writeFileSync(
      path.join(evidenceDir, "e2e-metrics.json"),
      JSON.stringify({ generated_at: generatedAt, verdict: "ENV_FAIL", exit_code: 2, error: String(error && error.stack ? error.stack : error), pid, checks, screenshots, console_errors: consoleErrors, blocked, readings }, null, 2) + "\n",
      "utf8",
    );
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
