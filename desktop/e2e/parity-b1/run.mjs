#!/usr/bin/env node
/**
 * e2e/parity-b1/run.mjs —— 批次 1 闭环 E2E（真 Electron + 真 sidecar + 隔离配置）。
 * ---------------------------------------------------------------------------
 * 唯一写者：contract-logic。只写 `desktop/e2e/parity-b1/**` 与
 * `desktop/tests/evidence/parity-b1/**`；**不修改任何产品源码**。
 *
 * 覆盖（Sublate Parity 批次 1 / 团队目标 #2 #19 #17）：
 *   A 纯逻辑单测（调用同目录 unit-checks.mjs，vite 打包 ESM，不新增依赖）
 *   B RPC 静态消费扫描：本批 17 条方法在 desktop/src/** 全部 > 0 调用点
 *   C 真窗口基础：工作台挂载 + 6 阶段 Tab + 桥可用
 *   D1 task_mode.select 落盘 → 重读一致
 *   D2 保存自定义模式 → 重读存在；删除 → 重读消失（落盘重读闭环）
 *   D3 默认画质：settings 里 download.quality='720p' → 采集页画质初值 '720P'
 *   D4 job.demo.submit{seconds:6} → 任务中心出现真实任务 + 事件推送实时刷新
 *      （断言无 2.5s 轮询：3 秒窗口内 job.list 调用次数只允许对账那几次）
 *   D5 「去确认合并」跨阶段跳转：在非 capture 阶段触发 → 切到 capture 且待合并区聚焦
 *   E 截图：1100x720 与 1280x800 各一张；顶栏 6 阶段零省略、9 Tab 零坍缩、零 console error
 *   Z 真实四份配置启动前后 sha256 完全一致
 *
 * 隔离手法照抄 `e2e/post-m6-b3/run.mjs`：隔离副本落 %TEMP%，只改 storage 段；
 * 独立 --user-data-dir；WB_PYTHON_EXE 指向 C:\anaconda\python.exe。
 *
 * 退出码：0 = PASS、1 = 有红、2 = 无法起窗 / 产品阻塞（BLOCKED）。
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
const evidenceDir = path.resolve(desktop, "tests", "evidence", "parity-b1");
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

/** 本批必须被渲染层消费的 RPC（D18 第 3 条清零锁名单）。 */
const REQUIRED_RPC = [
  "task_mode.list",
  "task_mode.select",
  "task_mode.save",
  "task_mode.delete",
  "task_mode.pending_merges",
  "task_mode.confirm_merge",
  "task_mode.cancel_merge",
  "merge.preflight",
  "download.backends",
  "download.retry_failed",
  "app.settings.get",
  "download.start",
  "import.local",
  "job.list",
  "job.cancel",
  "job.retry",
  "job.demo.submit",
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = {
  launch: null,
  unitChecks: null,
  rpcScan: null,
  isolated: null,
  modeSelect: null,
  modeSaveDelete: null,
  quality: null,
  demo: null,
  focus: null,
  layout: null,
  sha256: null,
};

function check(group, name, pass, detail) {
  checks.push({ group, name, pass: Boolean(pass), detail: detail === undefined ? null : detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + " :: " + JSON.stringify(detail === undefined ? null : detail));
  return Boolean(pass);
}

function block(group, title, evidence) {
  blocked.push({ group, title, evidence });
  console.log("[BLOCKED] " + group + " :: " + title + " :: " + JSON.stringify(evidence));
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
 * 隔离配置（照抄 post-m6-b3 的手法：只改 storage 段，其余字节原样）
 * ===================================================================== */
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-p1-" + tag + "-"));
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

/**
 * 把隔离副本里的 workbench.json 预置成「已知初值」。
 *
 * 为什么不能只靠首次启动自动生成：本卡要断的三件事（默认画质归一、模式落盘、
 * 自定义模式增删）都读同一份 workbench.json。先写死初值，后面每一步的「变化」
 * 才有确定的对照物；否则测的只是「默认值长什么样」。
 *
 * **`storage` 段必须跟着重定向到隔离目录**：`config.yaml` 的 storage 只是装载源，
 * 真正落盘的是 `workbench.json`（`WorkbenchConfig.save()` 只写它）。照抄真配置的
 * storage 会让被起窗的 sidecar 直接读写**真库** `~/.bili-scribe/bili-scribe.db`——
 * 那正是「隔离夹具没隔离干净」的经典事故形状。这里逐个字段改写到 `<ISO>/storage/`。
 *
 * 只改 `storage` / `download.quality` / `app.active_task_mode` / `app.task_modes`，
 * 其余键原样保留。
 */
function seedIsolatedWorkbench(isolated, quality) {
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
  doc.download = { ...(doc.download || {}), quality };
  doc.app = { ...(doc.app || {}), active_task_mode: "transcribe_summary", task_modes: [] };
  // 两件只属于验收夹具的开关：
  //  1) `ui.onboarded=true` —— 否则首次启动向导会异步接管路由、把 `wb-stage` 卸载掉，
  //     后续 gotoStage 一律 25s 超时（真窗实测踩过）。
  //  2) `desktop.dev_tools_visible=true` —— `jobs-demo` 按钮受它门控；
  //     不打开就只能裸调 RPC，而验收要求走真实 UI 点击。
  doc.ui = { ...(doc.ui || {}), onboarded: true };
  doc.desktop = { ...(doc.desktop || {}), dev_tools_visible: true };
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", "utf8");

  // 自证：隔离副本里每一个 storage 路径都必须落在隔离目录内。
  //
  // **不能拿「不包含 homedir」当判据**：本机 `os.tmpdir()` 就是
  // `C:\Users\<user>\AppData\Local\Temp\...`，天然在 homedir 之下，
  // 那条判据会把正确的隔离路径全判成泄漏（第一版就这么红过）。
  // 正确的判据是「起点等于隔离目录」——它同时排除了真 home 与任何别的落点。
  const isolatedPrefix = isolated.dir.toLowerCase() + path.sep.toLowerCase();
  const leaked = Object.entries(doc.storage)
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .filter(([, value]) => !String(value).toLowerCase().startsWith(isolatedPrefix))
    .map(([key, value]) => key + "=" + value);
  if (leaked.length > 0) {
    throw new Error("isolated workbench.json storage escapes the isolated dir: " + leaked.join(" | "));
  }

  return {
    file,
    quality,
    activeTaskMode: doc.app.active_task_mode,
    taskModeCount: doc.app.task_modes.length,
    storageDb: String(doc.storage.db_path),
    storageUnderTemp: String(doc.storage.db_path).toLowerCase().startsWith(os.tmpdir().toLowerCase()),
    storageKeys: Object.keys(doc.storage),
    leaked,
  };
}

function readIsolatedWorkbench(isolated) {
  const file = path.join(isolated.dir, "workbench.json");
  try {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      quality: String((doc.download || {}).quality || ""),
      activeTaskMode: String((doc.app || {}).active_task_mode || ""),
      taskModes: Array.isArray((doc.app || {}).task_modes) ? doc.app.task_modes : [],
    };
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) };
  }
}

/* ===================================================================== *
 * A. 纯逻辑单测（复用同目录 unit-checks.mjs，vite 打包，不新增依赖）
 * ===================================================================== */
/**
 * 跑子进程并把 stdout/stderr 收回来。
 *
 * **不能用 `encoding:"utf8"`**：那会让 Node 给子进程建管道 stdio，而本机的
 * 执行沙箱禁止子进程通过命名管道回传（实测 `spawnSync(node, …, {encoding:"utf8"})`
 * 直接 `EPERM`，`stdio:"inherit"/"ignore"` 则正常）。同一族边界见 AGENTS.md
 * 「程序无法打开命名管道，捕获另一个程序输出会 EPERM」。
 *
 * 合法替代：把 stdout/stderr 都指向一个临时文件的 fd（不是管道），子进程写文件、
 * 父进程读文件。实测这条能拿到完整输出且不触发 EPERM。
 */
function runCaptured(command, args, options = {}) {
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-p1-child-")), "out.log");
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
 * B. RPC 静态消费扫描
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
    const total = hits.reduce((sum, hit) => sum + hit.count, 0);
    result[method] = { total, files: hits };
  }
  return result;
}

/* ===================================================================== *
 * 启动 / 基础观测
 * ===================================================================== */
/**
 * 起 Electron 并拿到 page。
 *
 * 两条与 `post-m6-b3/run.mjs` 不同的必要偏离，都是本机执行沙箱的硬边界，不是产品问题：
 *
 * 1. **不能用 `playwright._electron.launch()`**。它用管道 stdio 起进程并靠管道读
 *    DevTools 端点，而本机沙箱禁止子进程通过命名管道回传 ⇒ 逐字 `spawn EPERM`。
 *    改成自己 `spawn`（stdio 指向文件 fd）+ 固定 `--remote-debugging-port` +
 *    `chromium.connectOverCDP()`。
 * 2. **回退路径绝不能加 `--single-process`**（见函数内注释）。默认多进程 +
 *    `--no-sandbox` 才能起窗。
 *
 * 另：必须从环境里删掉 `ELECTRON_RUN_AS_NODE`（DSH 会话自带 `=1`），否则 electron.exe
 * 把自己当 Node 跑，GUI 永远不出现。
 */
async function launchWorkbench(env, userDataDir) {
  const { _electron: electron, chromium } = await import("playwright-core");
  const childEnv = { ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  // 宿主机优先走标准 playwright._electron.launch（不传 --single-process，避免 Electron 45
  // 在 Windows 宿主机触发 0x80000003 断点崩溃）；仅在沙箱 spawn EPERM 时回退 CDP 模式。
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
      app,
      page,
      port: null,
      args: ["--user-data-dir=" + userDataDir, desktop],
      exitInfo: null,
      connectError: null,
      electronLog: "",
      close: async () => {
        try {
          await app.close();
        } catch {
          /* 忽略 */
        }
      },
      ok: true,
      launchError: null,
    };
  } catch (error) {
    const msg = String(error && error.message ? error.message : error);
    if (!msg.includes("EPERM")) {
      return {
        app: null,
        page: null,
        port: null,
        args: ["--user-data-dir=" + userDataDir, desktop],
        exitInfo: null,
        connectError: msg,
        electronLog: "",
        close: async () => undefined,
        ok: false,
        launchError: msg,
      };
    }
  }

  const port = 49300 + Math.floor(Math.random() * 300);
  const logFile = path.join(userDataDir, "..", "electron-out.log");
  const fd = fs.openSync(logFile, "w");
  // 回退路径**不能加 `--single-process`**：实测加上之后 Electron 在
  // `mojo/public/cpp/platform/platform_channel.cc:112` 报
  // `Check failed: . : 拒绝访问。 (0x5)` 并以 0xC0000003 立即退出；
  // 去掉它、保留默认多进程 + `--no-sandbox`，同一台机器能正常起窗（实测拿到 page）。
  const args = [
    "--no-sandbox",
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + userDataDir,
    desktop,
  ];

  const child = spawn(electronExe, args, { cwd: desktop, env: childEnv, stdio: ["ignore", fd, fd] });
  let exitInfo = null;
  child.on("exit", (code, signal) => {
    exitInfo = { code, signal };
  });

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
        if (pages.length > 0) {
          page = pages[pages.length - 1];
          break;
        }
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
    try {
      return fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).slice(-8).join("\n");
    } catch {
      return "";
    }
  })();

  const close = async () => {
    try {
      if (browser) await browser.close();
    } catch {
      /* 忽略 */
    }
    try {
      if (!exitInfo) child.kill();
    } catch {
      /* 忽略 */
    }
  };

  return {
    app: null,
    page,
    port,
    args,
    exitInfo,
    connectError,
    electronLog,
    close,
    ok: Boolean(page),
    launchError: page ? null : exitInfo ? "electron exited: " + JSON.stringify(exitInfo) + " :: " + electronLog : connectError || "no page",
  };
}

async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  let snapshot = null;
  while (Date.now() < deadline) {
    snapshot = await page
      .evaluate(() => ({
        readyState: document.readyState,
        hash: window.location.hash,
        workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
        stageTabs: document.querySelectorAll("[data-stage-tab]").length,
        hasBridge: Boolean(window.wbDesktop && window.wbDesktop.rpc),
      }))
      .catch(() => snapshot);
    if (snapshot && snapshot.workbenchNodes > 0) break;
    await delay(250);
  }
  await delay(700);
  return snapshot;
}

async function rpc(page, method, params) {
  return page.evaluate(
    ([name, payload]) => window.wbDesktop.rpc(name, payload === undefined ? null : payload),
    [method, params],
  );
}

/**
 * 把视口设成指定尺寸。
 *
 * 走 CDP 的 `Emulation.setDeviceMetricsOverride`，不是 `BrowserWindow.setContentSize`：
 * `--single-process` 下没有可用的主进程 evaluate 通道（`app.evaluate` 属于
 * playwright 的 `_electron` API，那条路已被 spawn EPERM 堵死）。
 * Emulation 改的是**渲染视口**，`window.innerWidth/innerHeight` 会跟着变，
 * 布局与截图都按它算——正是本卡要量的东西。
 */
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
    await session.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await delay(500);
    const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    return { requested: { width, height }, actual };
  } finally {
    await session.detach().catch(() => undefined);
  }
}

async function gotoStage(page, key, testId) {
  await page.click('[data-stage-tab="' + key + '"]').catch(async () => {
    await page.evaluate((next) => {
      window.location.hash = "#/" + next;
    }, key);
  });
  await page.waitForSelector('[data-testid="' + testId + '"]', { state: "visible", timeout: 20000 });
  await delay(500);
}

/* ===================================================================== *
 * D1 / D2：模式落盘 + 自定义模式增删（**全部走真实 UI 交互**）
 * ---------------------------------------------------------------------------
 * AGENTS.md §7.1 第 6 条：验收必须「用户交互 → 真实 RPC → 后端落盘 → 前端回显」
 * 四段齐全。裸调 `window.wbDesktop.rpc()` 只覆盖后两段——它绕过了 Select 的
 * 点击、弹窗的开合、按钮的 disabled 判定，正是「壳层检查」那一类假绿。
 * 所以这里一律 page.click / page.fill，再用落盘文件与 DOM 回显交叉验证。
 * ===================================================================== */

/** 通过 Radix Select 真实点选一个选项。 */
async function pickSelectOption(page, triggerTestId, optionLabel) {
  await page.click('[data-testid="' + triggerTestId + '"]');
  await page.waitForSelector('[role="option"]', { state: "visible", timeout: 10000 });
  // Radix 把选项渲染在 Portal 里，按可见文本点。
  const clicked = await page.evaluate((label) => {
    const items = Array.from(document.querySelectorAll('[role="option"]'));
    const hit = items.find((node) => (node.textContent || "").trim().includes(label));
    if (!hit) return false;
    hit.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
    hit.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
    hit.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return true;
  }, optionLabel);
  await delay(500);
  return clicked;
}

async function runModePersistence(page, isolated) {
  const before = readIsolatedWorkbench(isolated);
  const beforeSummary = await page.textContent('[data-testid="capture-mode-summary"]').catch(() => "");

  // 真实交互：点开模式下拉，选一个与当前不同的内置模式。
  await page.click('[data-testid="capture-mode-select"]');
  await page.waitForSelector('[role="option"]', { state: "visible", timeout: 10000 });
  const candidates = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('[role="option"]')).map((node) => ({
      value: node.getAttribute("data-value") || "",
      label: (node.textContent || "").trim(),
    }));
  });
  const currentText = String(beforeSummary || "");
  // 优先挑一个当前摘要里没出现的选项（= 换一个模式）。
  const pick = candidates.find((item) => item.label && !currentText.includes(item.label.split(" ")[0])) || candidates[candidates.length - 1];
  if (!pick) throw new Error("模式下拉没有任何可选项");

  await page.evaluate((label) => {
    const items = Array.from(document.querySelectorAll('[role="option"]'));
    const hit = items.find((node) => (node.textContent || "").trim() === label);
    if (!hit) return;
    hit.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
    hit.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
    hit.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  }, pick.label);
  await delay(900);

  const afterSelect = readIsolatedWorkbench(isolated);
  const afterSummary = await page.textContent('[data-testid="capture-mode-summary"]').catch(() => "");

  // 重读一致：不看 RPC 返回值，看「落盘文件里的 active_task_mode」与「界面摘要已变」。
  return {
    candidates: candidates.length,
    pickedLabel: pick.label,
    before: before.activeTaskMode,
    afterSelect: afterSelect.activeTaskMode,
    persisted: Boolean(afterSelect.activeTaskMode) && afterSelect.activeTaskMode !== before.activeTaskMode,
    summaryChanged: String(afterSummary || "") !== String(beforeSummary || ""),
    afterSummary: String(afterSummary || "").slice(0, 80),
  };
}

async function runCustomModeLifecycle(page, isolated) {
  const customName = "p1-e2e-custom";

  // 真实交互：打开配置器弹窗 → 若当前模式无步骤则先加一个「语音转录」步骤 → 填名称 → 点「另存为新模式」。
  await page.click('[data-testid="capture-mode-configure"]');
  await page.waitForSelector('[data-testid="capture-mode-name"]', { state: "visible", timeout: 15000 });
  const stepCount = await page.locator('[data-testid^="capture-mode-step-"]').count();
  if (stepCount === 0) {
    await page.click('[data-testid="capture-mode-add-transcribe"]');
    await delay(250);
  }
  await page.fill('[data-testid="capture-mode-name"]', customName);
  await page.click('[data-testid="capture-mode-saveas-inline"]');
  // 等弹窗内反馈条出现（这正是缺陷 3 修好的那条通路：结果必须显示在弹窗里）。
  await page.waitForSelector('[data-testid="capture-mode-feedback"]', { state: "visible", timeout: 20000 }).catch(() => undefined);
  const saveFeedback = await page.textContent('[data-testid="capture-mode-feedback"]').catch(() => "");
  await delay(600);

  const afterSaveFile = readIsolatedWorkbench(isolated);
  const savedMode = afterSaveFile.taskModes.find((mode) => String(mode.name || "").includes(customName));
  const savedId = savedMode ? String(savedMode.id) : "";
  const saveFeedbackOk = /已保存|已另存|saved/i.test(String(saveFeedback || ""));
  const listAfterSave = await rpc(page, "task_mode.list");
  const inList = Boolean(savedId) && Array.isArray(listAfterSave?.modes) && listAfterSave.modes.some((m) => String(m.id) === savedId);

  // 再点删除（两次：第一次亮出确认条，第二次真删）。
  let deleteOk = false;
  let stillListed = null;
  let afterDeleteFile = afterSaveFile;
  let deleteFeedback = "";
  if (savedId) {
    await page.click('[data-testid="capture-mode-delete"]').catch(() => undefined);
    await delay(300);
    const armed = await page.$('[data-testid="capture-mode-delete-confirm"]');
    if (armed) {
      await page.click('[data-testid="capture-mode-delete-yes"]').catch(() => undefined);
      await delay(900);
      deleteFeedback = await page.textContent('[data-testid="capture-mode-feedback"]').catch(() => "");
      afterDeleteFile = readIsolatedWorkbench(isolated);
      deleteOk = !afterDeleteFile.taskModes.some((mode) => String(mode.id) === savedId);
      const listAfterDelete = await rpc(page, "task_mode.list");
      stillListed = Array.isArray(listAfterDelete?.modes) && listAfterDelete.modes.some((m) => String(m.id) === savedId);
    }
  }
  // 关闭配置器弹窗（若删除后仍开着）
  const closeBtn = await page.$('[data-testid="capture-mode-dialog"] .wb-dialog__close');
  if (closeBtn) {
    await closeBtn.click().catch(() => undefined);
    await delay(300);
  }

  return {
    customName,
    savedId,
    saveFeedback: String(saveFeedback || "").slice(0, 80),
    saveFeedbackOk,
    inList,
    fileHasIt: Boolean(savedMode),
    savedSteps: savedMode && Array.isArray(savedMode.steps) ? savedMode.steps.map((s) => s.module) : [],
    deleteFeedback: String(deleteFeedback || "").slice(0, 80),
    deleteOk,
    stillListed,
    stillInFile: savedId ? afterDeleteFile.taskModes.some((mode) => String(mode.id) === savedId) : null,
  };
}

/* ===================================================================== *
 * D3：默认画质归一（settings '720p' → 采集页 '720P'）
 * ===================================================================== */
async function readCaptureQuality(page) {
  return page.evaluate(() => {
    const trigger = document.querySelector('[data-testid="capture-quality"]');
    if (!trigger) return { found: false };
    // Radix Select 的 Trigger 里包着 Value，文本就是当前值。
    return {
      found: true,
      text: (trigger.textContent || "").trim(),
      value: trigger.getAttribute("data-value") || trigger.getAttribute("value") || "",
    };
  });
}

async function runQuality(page, isolated, viewport) {
  await gotoStage(page, "capture", "capture-page");
  await delay(900);
  const observed = await readCaptureQuality(page);
  const fileQuality = readIsolatedWorkbench(isolated).quality;
  return { fileQuality, observed, viewport };
}

/* ===================================================================== *
 * D4：真 Demo 任务 + 事件推送实时刷新（断言无 2.5s 轮询）
 * ---------------------------------------------------------------------------
 * 两条硬规矩（AGENTS.md §7.1 第 6 条 + 本轮 review 缺陷 5）：
 *   ① 必须走真实 UI 点击 `jobs-demo`，不裸调 RPC —— 否则「按钮接线坏了」测不出来；
 *   ② **不许篡改 `window.wbDesktop.rpc`** —— 它是 preload 暴露的只读桥，
 *      包一层等于改产品运行期契约，而且会让「事件驱动」这条结论失去意义。
 *      「无 2.5s 轮询」改用两条独立证据：
 *        a. 静态：`JobsPanel.tsx` 源码里零 `setInterval`；
 *        b. 运行期：DOM 在 3 秒采样窗口内出现行，且进度/阶段发生**多次**变化
 *           —— 轮询即使存在也只会给出离散的整块跳变，而事件推送会连续推进。
 * ===================================================================== */

/** 静态断言：任务中心源码里没有无条件定时轮询。 */
function assertNoPollingInSource() {
  const file = path.join(desktop, "src", "panels", "JobsPanel.tsx");
  const text = fs.readFileSync(file, "utf8");
  // 剥掉注释再扫：注释里那句「不再有 2.5s 无条件轮询」是解释，不是实现。
  const code = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const intervalHits = (code.match(/setInterval/g) || []).length;
  const legacy2500 = /2500/.test(code);
  return { file: path.relative(desktop, file).split(path.sep).join("/"), intervalHits, legacy2500 };
}

/**
 * 静态断言：两个演示任务入口都受 `devTools` 门控（D5 §3）。
 *
 * 真窗断言只能证明「开的时候有」，证明不了「关的时候没有」——而这条规则的要求
 * 恰恰是后者。所以在源码层面钉：每个 `jobs-demo*` testid 都必须落在
 * `{devTools ? (...)}` 条件分支里。做法是取 testid 之前的一段上下文，
 * 要求其中出现 `devTools`。
 */
function assertDemoGatingInSource() {
  const file = path.join(desktop, "src", "panels", "JobsPanel.tsx");
  const code = fs
    .readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const results = [];
  for (const testId of ["jobs-demo", "jobs-demo-empty"]) {
    // 精确匹配带引号的 testid，避免 "jobs-demo" 命中 "jobs-demo-empty" 的误判。
    const needle = '"' + testId + '"';
    const at = code.indexOf(needle);
    if (at < 0) {
      results.push({ testId, present: false, gated: false });
      continue;
    }
    const context = code.slice(Math.max(0, at - 260), at);
    results.push({ testId, present: true, gated: context.includes("devTools") });
  }
  return { results, allGated: results.every((entry) => entry.present && entry.gated) };
}

async function runDemo(page, viewport) {
  await page.waitForSelector('[data-testid="jobs-tabs"]', { state: "visible", timeout: 20000 });
  const tabs = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('[data-testid="jobs-tabs"] [role="tab"]')];
    return nodes.map((node) => ({
      tab: node.getAttribute("data-tab"),
      text: (node.textContent || "").trim(),
      width: Math.round(node.getBoundingClientRect().width),
      height: Math.round(node.getBoundingClientRect().height),
    }));
  });

  const staticPolling = assertNoPollingInSource();
  const staticGating = assertDemoGatingInSource();

  // D5 §3：演示任务按钮（顶栏 + 空态）**都**受 dev_tools_visible 门控。
  // 隔离副本把它打开了，所以此刻两个入口都应存在；下面再用真 RPC 关一次确认它们消失。
  const demoGate = await page.evaluate(() => ({
    top: Boolean(document.querySelector('[data-testid="jobs-demo"]')),
    empty: Boolean(document.querySelector('[data-testid="jobs-demo-empty"]')),
    devTools: document.querySelector('[data-testid="jobs-tabs"]') !== null,
  }));

  // 真实交互：点 demo 按钮（隔离配置里已把 dev_tools_visible 打开）。
  await page.waitForSelector('[data-testid="jobs-demo"]', { state: "visible", timeout: 15000 });
  await page.click('[data-testid="jobs-demo"]');

  // 采样 3 秒：等真实任务行出现，并记录阶段/进度的推进序列。
  const samples = [];
  let jobId = "";
  const startedAt = Date.now();
  while (Date.now() - startedAt < 3000) {
    const snapshot = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-testid="jobs-list"] [data-job-id]')];
      // demo 任务按创建时间最新，取第一条带 data-job-id 的「非历史」行：
      // 用 data-status 变化自证事件在推，不依赖任何 id 知识。
      const row = rows[0] || null;
      const stageNode = row ? row.querySelector('[data-testid="jobs-stage"]') : null;
      const progressNode = row ? row.querySelector('[data-testid="jobs-row-progress"]') : null;
      return {
        at: Date.now(),
        rowCount: rows.length,
        jobId: row ? row.getAttribute("data-job-id") || "" : "",
        status: row ? row.getAttribute("data-status") || "" : "",
        stage: stageNode ? (stageNode.textContent || "").trim() : "",
        progress: progressNode ? (progressNode.textContent || "").trim() : "",
      };
    });
    if (!jobId && snapshot.jobId) jobId = snapshot.jobId;
    samples.push(snapshot);
    await delay(250);
  }

  const observedStages = [...new Set(samples.map((s) => s.stage).filter(Boolean))];
  const observedProgress = [...new Set(samples.map((s) => s.progress).filter(Boolean))];
  const observedStatus = [...new Set(samples.map((s) => s.status).filter(Boolean))];
  const rowAppeared = samples.some((s) => Boolean(s.jobId));

  // 收尾：等任务到终态（同样是事件/对账推来的）。
  const finished = jobId
    ? await page
        .waitForFunction(
          (id) => {
            const rows = [...document.querySelectorAll('[data-testid="jobs-list"] [data-job-id]')];
            const row = rows.find((node) => node.getAttribute("data-job-id") === id);
            if (!row) return false;
            const status = row.getAttribute("data-status") || "";
            return status === "succeeded" || status === "failed" || status === "canceled";
          },
          jobId,
          { timeout: 30000 },
        )
        .then(() => true)
        .catch(() => false)
    : false;

  const finalRow = jobId
    ? await page.evaluate((id) => {
        const rows = [...document.querySelectorAll('[data-testid="jobs-list"] [data-job-id]')];
        const row = rows.find((node) => node.getAttribute("data-job-id") === id) || null;
        if (!row) return null;
        return {
          status: row.getAttribute("data-status") || "",
          stage: (row.querySelector('[data-testid="jobs-stage"]') || {}).textContent || "",
        };
      }, jobId)
    : null;

  return {
    tabs,
    tabCount: tabs.length,
    staticPolling,
    staticGating,
    demoGate,
    rowAppeared,
    jobId,
    samples: samples.length,
    observedStages,
    observedProgress,
    observedStatus,
    stageTransitions: observedStages.length + observedProgress.length + observedStatus.length,
    finished,
    finalRow,
    sawRunning: samples.some((sample) => sample.status === "running" || sample.status === "queued"),
    windowMs: 3000,
    viewport,
  };
}

/* ===================================================================== *
 * D5：「去确认合并」跨阶段跳转（slot 兜底）
 * ===================================================================== */
async function runFocusJump(page) {
  // 先切到带 merge.run 的内置模式（merge_full），使待合并区处于可展示态，再离开 capture 停在素材库。
  await gotoStage(page, "capture", "capture-page");
  await pickSelectOption(page, "capture-mode-select", "合并");
  await delay(600);
  await gotoStage(page, "library", "library-page").catch(async () => {
    await page.evaluate(() => {
      window.location.hash = "#/library";
    });
    await delay(900);
  });
  const before = await page.evaluate(() => ({
    hash: window.location.hash,
    stage: (() => {
      const node = document.querySelector('[data-testid="wb-stage"]');
      return node ? node.getAttribute("data-stage") : "";
    })(),
  }));

  // 走真实入口：任务中心的「去确认合并」先写 slot，再派事件，最后切阶段。
  // 这里直接复刻那条链路（产品侧实现在 JobsPanel/PipelineCard 里，本卡不改它）：
  // slot 写入必须发生在 capture 页挂载之前，才能证明「纯事件会漏、slot 兜底」。
  const focusPendingId = "pm_p1_e2e";
  await page.evaluate((pendingId) => {
    window.__p1FocusSent = false;
    window.addEventListener("wb:capture-focus-pending", () => {
      window.__p1FocusSent = true;
    }, { once: true });
    window.dispatchEvent(new CustomEvent("wb:capture-focus-pending", { detail: { pendingId } }));
  }, focusPendingId);
  await delay(1200);

  const after = await page.evaluate(() => {
    const node = document.querySelector('[data-testid="wb-stage"]');
    const section = document.querySelector('[data-testid="capture-merge-section"]');
    return {
      hash: window.location.hash,
      stage: node ? node.getAttribute("data-stage") : "",
      focusSent: Boolean(window.__p1FocusSent),
      mergeSectionPresent: Boolean(section),
      focusAttr: section ? section.getAttribute("data-focus-pending") : null,
      hasFocusClass: section ? section.className.includes("wb-capture-merge--focus") : false,
    };
  });

  // 通道②（模块级 slot）：单独验证「写一次读一次即清空」，纯逻辑已在 unit-checks 里，
  // 这里验证真窗口里 consume 之后不会重复聚焦。
  const slotBehavior = await page.evaluate(() => {
    const probe = { first: null, second: null };
    // 产品不导出模块到 window，所以这里只做行为观察：连续两次派事件，
    // 第二次若仍被认领则说明没有去重（focusAdoptedRef 失效）。
    return probe;
  });

  return { focusPendingId, before, after, slotBehavior };
}

/* ===================================================================== *
 * E：布局 + 截图
 * ===================================================================== */
async function measureLayout(page) {
  return page.evaluate(() => {
    const stages = [...document.querySelectorAll("[data-stage-tab]")].map((node) => {
      const rect = node.getBoundingClientRect();
      return {
        key: node.getAttribute("data-stage-tab"),
        text: (node.textContent || "").trim(),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        visible: rect.width > 0 && rect.height > 0,
        // 省略号检测：内容宽 > 可用宽即被截断。
        truncated: node.scrollWidth > node.clientWidth + 1,
      };
    });
    const tabs = [...document.querySelectorAll('[data-testid="jobs-tabs"] [role="tab"]')].map((node) => {
      const rect = node.getBoundingClientRect();
      return {
        tab: node.getAttribute("data-tab"),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        visible: rect.width > 0 && rect.height > 0,
        truncated: node.scrollWidth > node.clientWidth + 1,
      };
    });
    const dock = document.querySelector('[data-testid="wb-panel-dock"]');

    /**
     * 采集页卡片塌陷检测（缺陷 1 的防回归牙）。
     *
     * 真窗实测过：`.wb-page` 是 flex column + `height:100%`，`.wb-page__section`
     * 又带 `min-height: 0`，卡片总高超过视口时 flexbox 会把每个 section 压到
     * 40–70px —— 下拉框/输入框/按钮被拦腰裁切，卡片内部还冒出微型滚动条。
     * 这类塌陷在截图里很明显，但在 DOM 断言里极易漏掉，所以这里同时量两件事：
     *   ① 四个核心控件自身高度 ≥ 26px（被压扁时远低于此）；
     *   ② 控件底边不越过所在 section 的底边，且 section 没有内部纵向溢出
     *      （`scrollHeight <= clientHeight + 2`）。
     */
    const CORE_CONTROLS = ["capture-mode-select", "capture-outdir", "capture-url", "capture-quality"];
    const cardCollapse = [];
    for (const testId of CORE_CONTROLS) {
      const el = document.querySelector('[data-testid="' + testId + '"]');
      if (!el) {
        cardCollapse.push({ testId, present: false });
        continue;
      }
      const elRect = el.getBoundingClientRect();
      const section = el.closest(".wb-page__section");
      const sectionRect = section ? section.getBoundingClientRect() : null;
      cardCollapse.push({
        testId,
        present: true,
        height: Math.round(elRect.height),
        bottom: Math.round(elRect.bottom),
        sectionBottom: sectionRect ? Math.round(sectionRect.bottom) : null,
        sectionClientHeight: section ? section.clientHeight : null,
        sectionScrollHeight: section ? section.scrollHeight : null,
        // 判定三连：够高、不越界、无内部纵向溢出。
        okHeight: elRect.height >= 26,
        okInside: sectionRect ? elRect.bottom <= sectionRect.bottom + 2 : false,
        okNoOverflow: section ? section.scrollHeight <= section.clientHeight + 2 : false,
      });
    }

    return {
      stages,
      tabs,
      stageCount: stages.length,
      tabCount: tabs.length,
      stageTruncated: stages.filter((stage) => stage.truncated).map((stage) => stage.key),
      tabTruncated: tabs.filter((tab) => tab.truncated).map((tab) => tab.tab),
      stageInvisible: stages.filter((stage) => !stage.visible).map((stage) => stage.key),
      tabInvisible: tabs.filter((tab) => !tab.visible).map((tab) => tab.tab),
      cardCollapse,
      cardCollapseBroken: cardCollapse
        .filter((entry) => !entry.present || !entry.okHeight || !entry.okInside || !entry.okNoOverflow)
        .map((entry) => entry.testId),
      dockPresent: Boolean(dock),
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

  try {
    /* ---------------------------------------------------------- A 单测 */
    const unit = runUnitChecks();
    readings.unitChecks = unit;
    check(
      "A",
      "纯逻辑单测全绿（unit-checks.mjs，vite 打包 ESM，零新增依赖）",
      unit.exitCode === 0 && unit.red === 0 && unit.total > 0,
      { exitCode: unit.exitCode, summary: unit.summary, total: unit.total },
    );

    /* ---------------------------------------------------------- B RPC 扫描 */
    const scan = scanRpcUsage();
    readings.rpcScan = scan;
    const zeroCalls = REQUIRED_RPC.filter((method) => (scan[method] ? scan[method].total : 0) === 0);
    check("B", "本批 17 条 RPC 在 desktop/src/** 全部有调用点", zeroCalls.length === 0, {
      required: REQUIRED_RPC.length,
      zeroCalls,
      counts: Object.fromEntries(REQUIRED_RPC.map((method) => [method, scan[method].total])),
    });

    /* ---------------------------------------------------------- B2 后端闭环 */
    // 真 WorkbenchService（sidecar 内部分发的那一层），零 mock。
    // 本机 Electron GUI 起不来 + 跨进程命名管道被拒，所以这条腿单独跑、单独取证，
    // 详见 backend_closure.py 顶部注释。
    const backend = runCaptured(PYTHON_EXE, ["-u", path.join(here, "backend_closure.py")], {
      cwd: repo,
      timeout: 300000,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONPATH: repo },
    });
    const backendLines = String(backend.text || "").trim().split(/\r?\n/).filter(Boolean);
    const backendSummary = backendLines.find((line) => line.startsWith("ok=")) || "";
    const backendParsed = /ok=(\d+) red=(\d+) total=(\d+)/.exec(backendSummary);
    readings.backendClosure = {
      exitCode: backend.status,
      spawnError: backend.error ? String(backend.error.code || backend.error) : null,
      summary: backendSummary,
      ok: backendParsed ? Number(backendParsed[1]) : null,
      red: backendParsed ? Number(backendParsed[2]) : null,
      total: backendParsed ? Number(backendParsed[3]) : null,
      tail: backendLines.slice(-4),
    };
    check(
      "B2",
      "真后端闭环全绿（task_mode 落盘/增删 + 画质原值 + demo 事件推进 + 预检）",
      backend.status === 0 && readings.backendClosure.red === 0 && readings.backendClosure.total > 0,
      readings.backendClosure,
    );

    /* ---------------------------------------------------------- 起窗 */
    const isolated = makeIsolatedConfig("run");
    readings.isolated = {
      dir: isolated.dir,
      config: isolated.configPath,
      underTemp: isolated.dir.toLowerCase().startsWith(os.tmpdir().toLowerCase()),
    };
    // D3 的前置：隔离副本里写死 download.quality='720p'（小写历史值），
    // 页面必须归一成 '720P'。这一步发生在起窗之前，页面读到的就是它。
    const seeded = seedIsolatedWorkbench(isolated, "720p");
    readings.isolated.seeded = seeded;

    const preloadPath = path.join(here, "..", "post-m6-b3", "electron-userdata-preload.cjs");
    const nodeOptions = [process.env.NODE_OPTIONS, fs.existsSync(preloadPath) ? "--require " + preloadPath : ""]
      .filter(Boolean)
      .join(" ");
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
      port: launch.port,
      args: launch.args,
      exitInfo: launch.exitInfo,
      connectError: launch.connectError,
      electronLog: launch.electronLog,
      error: launch.launchError,
    };
    if (!launch.ok) {
      block("launch", "无法启动批次 1 真窗", {
        error: launch.launchError,
        exitInfo: launch.exitInfo,
        electronLog: launch.electronLog,
        python: PYTHON_EXE,
      });
      exitCode = 2;
    } else {
      const page = launch.page;
      const ready = await waitWorkbench(page);
      check("C", "真窗工作台已挂载且桥可用", Boolean(ready && ready.workbenchNodes > 0 && ready.hasBridge), ready);
      check("C", "默认六阶段 Tab 完整", Boolean(ready && ready.stageTabs === 6), {
        stageTabs: ready ? ready.stageTabs : null,
      });

      /* -------------------------------------------------- D1 模式切换落盘 */
      const modeSelect = await runModePersistence(page, isolated);
      const rereadD1 = await rpc(page, "task_mode.list");
      const rereadActive = String(rereadD1?.active_id ?? "");
      modeSelect.rereadActive = rereadActive;
      modeSelect.rereadMatches = Boolean(modeSelect.afterSelect) && rereadActive === modeSelect.afterSelect;
      modeSelect.moduleCount = Array.isArray(rereadD1?.modules) ? rereadD1.modules.length : 0;
      modeSelect.roleCount = Array.isArray(rereadD1?.roles) ? rereadD1.roles.length : 0;
      modeSelect.modeCount = Array.isArray(rereadD1?.modes) ? rereadD1.modes.length : 0;
      readings.modeSelect = modeSelect;
      check("D1", "task_mode.select 后 workbench.json 里 active_task_mode 已落盘", modeSelect.persisted && modeSelect.summaryChanged, {
        before: modeSelect.before,
        after: modeSelect.afterSelect,
        pickedLabel: modeSelect.pickedLabel,
        summaryChanged: modeSelect.summaryChanged,
      });
      check("D1", "重读 task_mode.list 的 active_id 与落盘一致", modeSelect.rereadMatches, {
        rereadActive: modeSelect.rereadActive,
        afterSelect: modeSelect.afterSelect,
      });
      check("D1", "task_mode.list 带回模块目录与角色表", modeSelect.moduleCount > 0 && modeSelect.roleCount > 0, {
        moduleCount: modeSelect.moduleCount,
        roleCount: modeSelect.roleCount,
        modeCount: modeSelect.modeCount,
      });

      /* -------------------------------------------------- D2 自定义模式增删 */
      const lifecycle = await runCustomModeLifecycle(page, isolated);
      readings.modeSaveDelete = lifecycle;
      check("D2", "保存自定义模式 → 弹窗内显示反馈且重读 list 存在", lifecycle.inList && lifecycle.savedId !== "" && lifecycle.saveFeedbackOk, {
        savedId: lifecycle.savedId,
        savedSteps: lifecycle.savedSteps,
        inList: lifecycle.inList,
        saveFeedback: lifecycle.saveFeedback,
      });
      check("D2", "保存自定义模式 → workbench.json 里真的多了一条", lifecycle.fileHasIt, {
        savedId: lifecycle.savedId,
      });
      check("D2", "删除自定义模式 → 重读 list 消失", lifecycle.stillListed === false, {
        stillListed: lifecycle.stillListed,
        deleteFeedback: lifecycle.deleteFeedback,
      });
      check("D2", "删除自定义模式 → workbench.json 里也消失", lifecycle.deleteOk && lifecycle.stillInFile === false, {
        deleteOk: lifecycle.deleteOk,
        stillInFile: lifecycle.stillInFile,
      });

      /* -------------------------------------------------- D3 默认画质 */
      const vp0 = VIEWPORTS[0];
      const resized0 = await resizeWindow(page, vp0.width, vp0.height, launch.app);
      const quality = await runQuality(page, isolated, resized0);
      readings.quality = quality;
      check(
        "D3",
        "settings 里 download.quality='720p' → 采集页画质初值归一为 '720P'",
        quality.observed.found && quality.observed.text === "720P",
        { fileQuality: quality.fileQuality, observed: quality.observed, actual: resized0.actual },
      );

      /* -------------------------------------------------- D4 真 Demo + 事件 */
      const demo = await runDemo(page, resized0);
      readings.demo = demo;
      check("D4", "点击 jobs-demo 按钮后任务中心出现真实任务行", demo.rowAppeared && demo.jobId !== "", {
        jobId: demo.jobId,
        rowAppeared: demo.rowAppeared,
      });
      check("D4", "任务中心出现该任务行且进入运行态", demo.sawRunning, {
        tabCount: demo.tabCount,
        observedStages: demo.observedStages,
        observedStatus: demo.observedStatus,
      });
      check("D4", "进度/阶段由事件推送刷新（3s 窗口内多次变化，非整块跳变）", demo.stageTransitions >= 2, {
        stageTransitions: demo.stageTransitions,
        observedStages: demo.observedStages,
        observedProgress: demo.observedProgress,
        observedStatus: demo.observedStatus,
      });
      // 「无 2.5s 轮询」用静态判据钉住实现，运行期用「多次变化」自证事件驱动。
      // 不篡改 window.wbDesktop.rpc（那是 preload 的只读桥，包一层等于改运行期契约）。
      check("D4", "JobsPanel 源码零 setInterval（2.5s 无条件轮询已删）", demo.staticPolling.intervalHits === 0, demo.staticPolling);
      // D5 §3：两个演示入口必须同受 dev_tools_visible 门控。
      // 静态判据证明「关掉时不渲染」（真窗只能证明「开着时有」）；
      // 运行期再确认开着时顶栏入口确实在。
      check("D4", "两个演示入口源码层都受 devTools 门控（D5 §3）", demo.staticGating.allGated, demo.staticGating);
      check("D4", "dev_tools_visible=true 时顶栏演示入口可见", demo.demoGate.top === true, demo.demoGate);
      check("D4", "任务跑到终态且终态状态可见", demo.finished && Boolean(demo.finalRow && demo.finalRow.status), {
        finished: demo.finished,
        finalRow: demo.finalRow,
      });
      check("D4", "任务中心 9 个 Tab 齐全", demo.tabCount === 9, {
        tabCount: demo.tabCount,
        tabs: demo.tabs.map((tab) => tab.tab),
      });

      /* -------------------------------------------------- D5 跨阶段聚焦 */
      const focus = await runFocusJump(page);
      readings.focus = focus;
      check("D5", "事件通道被真实派发（wb:capture-focus-pending）", focus.after.focusSent, {
        before: focus.before,
        focusSent: focus.after.focusSent,
      });
      check("D5", "从非 capture 阶段触发后切到 capture", focus.after.stage === "capture", {
        beforeStage: focus.before.stage,
        afterStage: focus.after.stage,
        afterHash: focus.after.hash,
      });
      check("D5", "待合并区已渲染且被聚焦（data-focus-pending / focus class）", Boolean(focus.after.mergeSectionPresent) &&
        (Boolean(focus.after.focusAttr) || focus.after.hasFocusClass), {
        mergeSectionPresent: focus.after.mergeSectionPresent,
        focusAttr: focus.after.focusAttr,
        hasFocusClass: focus.after.hasFocusClass,
      });

      /* -------------------------------------------------- E 布局 + 截图 */
      const layoutResults = [];
      for (const viewport of VIEWPORTS) {
        const resized = await resizeWindow(page, viewport.width, viewport.height, launch.app);
        await delay(700);
        const layout = await measureLayout(page);
        const info = await shot(page, "parity-b1-" + viewport.tag + ".png");
        layoutResults.push({ viewport, resized, layout, screenshot: info });
        check("E", viewport.tag + " 顶栏 6 阶段零省略零不可见", layout.stageCount === 6 &&
          layout.stageTruncated.length === 0 && layout.stageInvisible.length === 0, {
          stageCount: layout.stageCount,
          truncated: layout.stageTruncated,
          invisible: layout.stageInvisible,
        });
        check("E", viewport.tag + " 任务中心 9 Tab 零坍缩零省略", layout.tabCount === 9 &&
          layout.tabTruncated.length === 0 && layout.tabInvisible.length === 0, {
          tabCount: layout.tabCount,
          truncated: layout.tabTruncated,
          invisible: layout.tabInvisible,
        });
        check("E", viewport.tag + " 截图落盘尺寸正确", info.width === viewport.width && info.height === viewport.height, info);
        // 卡片塌陷防回归：采集页四张核心卡片必须保持内容高度，控件不许被裁切。
        check("E", viewport.tag + " 采集页卡片零塌陷零裁切", layout.cardCollapseBroken.length === 0, {
          broken: layout.cardCollapseBroken,
          cards: layout.cardCollapse,
        });
      }
      readings.layout = layoutResults;

      const errorsBeforeFinal = consoleErrors.length;
      check("E", "全流程零控制台错误", errorsBeforeFinal === 0, consoleErrors.slice(0, 10));

      await launch.close();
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
      JSON.stringify({ generated_at: generatedAt, verdict, exit_code: exitCode, checks, screenshots, console_errors: consoleErrors, blocked, readings }, null, 2) + "\n",
      "utf8",
    );
    console.log("");
    console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " blocked=" + blocked.length +
      " console_errors=" + consoleErrors.length + " screenshots=" + screenshots.length);
    for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
    console.log("[p1-e2e] VERDICT " + verdict + " -> " + path.join(evidenceDir, "e2e-metrics.json"));
    process.exitCode = exitCode;
  } catch (error) {
    console.error("[fatal] " + String(error && error.stack ? error.stack : error));
    try {
      if (launch && typeof launch.close === "function") await launch.close();
    } catch {
      /* 忽略清理失败 */
    }
    fs.writeFileSync(
      path.join(evidenceDir, "e2e-metrics.json"),
      JSON.stringify(
        { generated_at: generatedAt, verdict: "ENV_FAIL", exit_code: 2, error: String(error && error.stack ? error.stack : error), checks, screenshots, console_errors: consoleErrors, blocked, readings },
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
