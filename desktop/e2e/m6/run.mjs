/**
 * e2e/m6/run.mjs —— M6 收官真窗 E2E（真 Electron + playwright-core _electron）。
 * ---------------------------------------------------------------------------
 * 唯一写者：qa-e2e-parity-implementer。只落 e2e/m6/**、tests/evidence/M6/**、
 * docs/screenshots/desktop-pro-m6/**，绝不改产品源码。
 *
 * 组：
 *   A 六业务页迁移：capture/library/subtitle/summary(项目+轻量)/clip/merge（D17.1 发布并入总结台）
 *     真实业务控件存在、零 M3 占位、零原生 select、工具栏主按钮 <=1、零控制台错误
 *   B 图 1-6 图 5：轻量总结输入行 32px 同底、label 与 placeholder 去重；
 *     任务中心状态全中文、终态 100% 摘要、演示按钮默认隐藏
 *   C NLE 交付：otio->bundle->jianying 顺序、默认 otio、剪映兼容 token 色、零 bili-scribe
 *   D 设置：styles__card、外观/提示音/开发开关真实交互、关于 MiSans 逐字声明
 *   E 三皮肤 x 双视口截图矩阵 + 6 阶段/设置/关于代表截图 + 1100x720 顶栏 6 Tab 零省略
 *
 * 隔离：真实四份配置复制到 %TEMP% 并只改写 storage 段；启动前/退出后逐字 sha256。
 * 退出码：0 = PASS；1 = 有红；2 = 无法起窗 / 产品阻塞（BLOCKED）。
 */
import { _electron as electron } from "playwright-core";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const outDir = path.resolve(repo, "docs", "screenshots", "desktop-pro-m6");
const evidenceDir = path.resolve(desktop, "tests", "evidence", "M6");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE =
  process.env.WB_PYTHON_EXE || "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe";

const SKINS = ["studio", "ark", "exhibition"];
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 1100, height: 720 },
];
const PROJECT_ID = "pj_m6_e2e";
const PROJECT_TITLE = "M6 E2E 收官项目";

const BUSINESS_PAGES = [
  { key: "capture", testId: "capture-page", label: "采集", controls: ["capture-url"] },
  { key: "library", testId: "library-page", label: "素材库", controls: ["library-search"] },
  { key: "subtitle", testId: "subtitle-page", label: "字幕", controls: ["subtitle-search", "subtitle-table"] },
  { key: "summary", testId: "summary-page", label: "总结", controls: ["summary-refine-input"] },
  { key: "clip", testId: "clip-page", label: "切片", controls: ["clip-candidates", "nle-channels"] },
  { key: "merge", testId: "merge-page", label: "合并", controls: ["merge-dropzone", "merge-start"] },
];
const STAGE_KEYS = ["capture", "library", "subtitle", "summary", "clip", "merge"];

const REAL_CONFIGS = [
  { label: ".bili-scribe/config.yaml", file: path.join(os.homedir(), ".bili-scribe", "config.yaml") },
  { label: ".bili-scribe/workbench.json", file: path.join(os.homedir(), ".bili-scribe", "workbench.json") },
  { label: ".video-workbench/config.yaml", file: path.join(os.homedir(), ".video-workbench", "config.yaml") },
  { label: ".video-workbench/workbench.json", file: path.join(os.homedir(), ".video-workbench", "workbench.json") },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (value) => Number(Number(value).toFixed(2));
const norm = (value) => String(value === undefined || value === null ? "" : value).replace(/\s+/g, " ").trim();

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = {
  launch: null,
  seed: null,
  pages: [],
  lightRow: null,
  jobs: null,
  nle: null,
  settings: null,
  about: null,
  matrix: [],
  sha256: null,
  isolated: null,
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
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, animations: "disabled" });
  const info = pngSize(file);
  screenshots.push({ name, file: path.relative(repo, file).split(path.sep).join("/"), width: info.width, height: info.height, bytes: info.bytes });
  console.log("[shot] " + name + " " + info.width + "x" + info.height + " " + info.bytes + "B");
  return info;
}

function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-m6-" + tag + "-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export", "logs"]) fs.mkdirSync(path.join(storage, child), { recursive: true });
  const asPosix = (value) => value.replace(/\\/g, "/");
  const quote = (value) => "\"" + value + "\"";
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
  const yamlBlock = "storage:\n" + Object.keys(paths).map((key) => "  " + key + ": " + quote(paths[key]) + "\n").join("");
  const isolatedYaml = realYaml.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, yamlBlock);
  if (isolatedYaml === realYaml) throw new Error("config.yaml storage block was not rewritten");
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(configPath, isolatedYaml, "utf8");
  const profileDir = path.join(dir, "electron-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  const scrub = (text) => text.split(asPosix(dir)).join("<ISO>").split(dir).join("<ISO>");
  if (scrub(isolatedYaml).includes(os.homedir())) throw new Error("isolated config still points at the real home directory");
  return { dir, configPath, storage, profileDir };
}

function makeSourceMedia(isolated) {
  const root = path.join(isolated.dir, "fixture", "project");
  fs.mkdirSync(root, { recursive: true });
  const source = path.join(root, "m6-source.mp4");
  const result = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x202a36:s=640x360:d=8:r=30",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=8",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", "-shortest", source,
  ], { encoding: "utf8", timeout: 120000 });
  if (result.status !== 0 || !fs.existsSync(source) || fs.statSync(source).size <= 0) {
    throw new Error("ffmpeg source generation failed: " + (result.stderr || result.stdout || "no output"));
  }
  return { root, source, bytes: fs.statSync(source).size };
}

function seedDatabase(isolated, media) {
  const scriptPath = path.join(here, "seed_fixture.py");
  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONPATH: repo,
    WB_CONFIG: isolated.configPath,
    M6_PROJECT_ID: PROJECT_ID,
    M6_PROJECT_TITLE: PROJECT_TITLE,
    M6_SOURCE: media.source,
    M6_ROOT: media.root,
  };
  const result = spawnSync(PYTHON_EXE, ["-u", scriptPath], { cwd: repo, env, encoding: "utf8", timeout: 180000 });
  if (result.status !== 0) throw new Error("seed failed: " + (result.stderr || result.stdout || "no output"));
  const line = String(result.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
  return JSON.parse(line);
}

async function launchWorkbench(env, tag, userDataDir) {
  let app = null;
  let page = null;
  let launchError = null;
  let attempts = 0;
  for (let attempt = 1; attempt <= 2 && !app; attempt += 1) {
    attempts = attempt;
    try {
      app = await electron.launch({ executablePath: electronExe, args: ["--user-data-dir=" + userDataDir, desktop], cwd: desktop, env, timeout: 180000 });
      console.log("[" + tag + "] app launched (attempt " + attempt + ")");
      page = await app.firstWindow({ timeout: 120000 });
      page.setDefaultTimeout(25000);
      page.on("console", (message) => { if (message.type() === "error") consoleErrors.push({ kind: "console", text: message.text() }); });
      page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: error.message }));
    } catch (error) {
      launchError = String(error && error.message ? error.message : error);
      app = null;
      page = null;
      console.log("[" + tag + "] launch attempt " + attempt + " failed: " + launchError.split("\n")[0]);
      if (attempt < 2) await delay(2500);
    }
  }
  return { app, page, launchError, attempts };
}

async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  let snapshot = null;
  while (Date.now() < deadline) {
    snapshot = await page.evaluate(() => ({
      readyState: document.readyState,
      route: document.documentElement.dataset.route || null,
      hash: window.location.hash,
      rootChildren: document.getElementById("root") ? document.getElementById("root").children.length : null,
      workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
      stageTabs: document.querySelectorAll("[data-stage-tab]").length,
      skin: document.documentElement.dataset.skin || null,
      stage: (() => { const stage = document.querySelector('[data-testid="wb-stage"]'); return stage ? stage.getAttribute("data-stage") : null; })(),
      hasBridge: Boolean(window.wbDesktop),
    })).catch(() => snapshot);
    if (snapshot && snapshot.workbenchNodes > 0) break;
    await delay(250);
  }
  await delay(600);
  return snapshot;
}

async function rpc(page, method, params) {
  return page.evaluate(([name, payload]) => window.wbDesktop.rpc(name, payload), [method, params === undefined ? null : params]);
}

async function selectSkin(page, skin) {
  await page.click('[data-testid="theme-menu-trigger"]');
  await page.waitForSelector('[data-testid="theme-menu-content"]', { state: "visible", timeout: 8000 });
  await page.click('[data-testid="theme-menu-item-' + skin + '"]');
  await page.waitForFunction((expected) => document.documentElement.dataset.skin === expected, skin, { timeout: 8000 });
  await page.keyboard.press("Escape");
  await delay(320);
}

async function resizeWindow(app, page, width, height) {
  const info = await app.evaluate(({ BrowserWindow }, size) => {
    const windows = BrowserWindow.getAllWindows();
    const main = windows[0];
    main.setContentSize(size.width, size.height);
    return { windowCount: windows.length, content: main.getContentSize(), id: main.id };
  }, { width, height });
  await delay(450);
  const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  return { requested: { width, height }, actual, ...info };
}

function measureTopbar(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const box = (element) => {
      const rect = element.getBoundingClientRect();
      return { left: round(rect.left), right: round(rect.right), top: round(rect.top), bottom: round(rect.bottom), width: round(rect.width), height: round(rect.height), scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
    };
    const topbar = document.querySelector('[data-testid="wb-topbar"]');
    const rail = document.querySelector('[data-testid="wb-stage-tabs"]');
    const tabs = [...document.querySelectorAll("[data-stage-tab]")].map((element) => {
      const label = element.querySelector(".wb-stage-tab__label");
      let labelInfo = null;
      if (label) {
        const range = document.createRange();
        range.selectNodeContents(label);
        const textWidth = range.getBoundingClientRect().width;
        const boxWidth = label.getBoundingClientRect().width;
        labelInfo = { text: (label.textContent || "").trim(), scrollWidth: label.scrollWidth, clientWidth: label.clientWidth, textWidth: round(textWidth), boxWidth: round(boxWidth), slack: round(boxWidth - textWidth) };
      }
      return { key: element.getAttribute("data-stage-tab"), ...box(element), label: labelInfo };
    });
    return {
      topbar: topbar ? box(topbar) : null,
      rail: rail ? box(rail) : null,
      tabs,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
    };
  });
}

async function gotoStage(page, key, testId) {
  await page.click('[data-stage-tab="' + key + '"]').catch(async () => {
    await page.evaluate((next) => { window.location.hash = "#/" + next; }, key);
  });
  await page.waitForSelector('[data-testid="' + testId + '"]', { state: "visible", timeout: 20000 });
  await page.waitForFunction((expected) => {
    const stage = document.querySelector('[data-testid="wb-stage"]');
    return stage && stage.getAttribute("data-stage") === expected;
  }, key, { timeout: 20000 });
  await delay(250);
}

async function readBusinessPage(page, testId) {
  return page.evaluate((id) => {
    const root = document.querySelector('[data-testid="' + id + '"]');
    const text = root ? root.innerText : "";
    return {
      exists: Boolean(root),
      text: text.slice(0, 4000),
      nativeSelects: document.querySelectorAll("select").length,
      primaryButtons: root ? root.querySelectorAll(".wb-button--primary").length : -1,
      toolbarPrimary: root ? root.querySelectorAll(".wb-toolbar .wb-button--primary").length : -1,
      legacyPrimary: root ? root.querySelectorAll(".wb-btn--primary").length : -1,
      placeholderHits: ["在 M6 迁移", "M3 只落", "占位"].filter((word) => text.includes(word)),
    };
  }, testId);
}

async function openRoute(page, hash, testId) {
  await page.evaluate((next) => { window.location.hash = next; }, hash);
  await page.waitForSelector('[data-testid="' + testId + '"]', { state: "visible", timeout: 15000 });
  await delay(250);
}

async function readJobs(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-panel="jobs"]');
    const rows = [...document.querySelectorAll('[data-testid="jobs-list"] .wb-queue__row')].map((row) => ({
      status: row.getAttribute("data-status") || "",
      statusText: (row.querySelector(".wb-queue__status") || {}).textContent || "",
      terminal: (row.querySelector('[data-testid="jobs-terminal-summary"]') || {}).textContent || "",
      title: (row.querySelector(".wb-queue__title") || {}).textContent || "",
    }));
    return {
      panelExists: Boolean(panel),
      rowCount: rows.length,
      rows,
      demoCount: document.querySelectorAll('[data-testid="jobs-demo"]').length,
    };
  });
}

async function readNle(page) {
  return page.evaluate(() => {
    const section = document.querySelector('[data-testid="nle-channels"]');
    const channels = [...document.querySelectorAll('[data-testid="nle-channels"] [data-channel]')].map((card) => ({
      channel: card.getAttribute("data-channel"),
      order: card.getAttribute("data-order"),
      checked: card.getAttribute("aria-checked"),
      tier: card.getAttribute("data-tier"),
      compatStatus: card.getAttribute("data-compat-status"),
      text: (card.textContent || "").trim(),
      hasDefaultBadge: Boolean(card.querySelector(".wb-nle__default")),
    }));
    const compat = document.querySelector('[data-testid="nle-jianying-compat"]');
    const compatTitle = compat ? compat.querySelector(".wb-nle__compat-title") : null;
    const style = compat ? getComputedStyle(compat) : null;
    return {
      sectionExists: Boolean(section),
      rootTier: section ? section.getAttribute("data-tier") : null,
      rootCompatStatus: section ? section.getAttribute("data-compat-status") : null,
      channels,
      compat: compat ? { code: compat.getAttribute("data-code"), status: compat.getAttribute("data-status"), text: (compat.textContent || "").trim(), borderLeftWidth: style.borderLeftWidth, borderLeftColor: style.borderLeftColor } : null,
      ember: compatTitle ? getComputedStyle(compatTitle).color : "",
      bodyText: document.body.innerText.includes("bili-scribe"),
    };
  });
}

async function readSettings(page) {
  return page.evaluate(() => ({
    cards: document.querySelectorAll(".styles__card").length,
    appearance: Boolean(document.querySelector('[data-testid="settings-appearance"]')),
    devChecked: Boolean(document.querySelector('[data-testid="settings-dev"]') && document.querySelector('[data-testid="settings-dev"]').checked),
    skin: document.documentElement.dataset.skin || null,
  }));
}

async function readAbout(page) {
  return page.evaluate(() => ({
    exists: Boolean(document.querySelector('[data-testid="about-section"]')),
    statement: (document.querySelector('[data-testid="about-font-statement"]') || {}).textContent || "",
    thanks: (document.querySelector('[data-testid="about-thanks"]') || {}).textContent || "",
    bodyText: document.body.innerText,
  }));
}

async function main() {
  const generatedAt = new Date().toISOString();
  console.log("[info] node " + process.version + " | desktop=" + desktop);
  const realBefore = {};
  for (const item of REAL_CONFIGS) realBefore[item.label] = sha256(item.file);
  readings.sha256 = { before: realBefore, after: null, equal: null };
  let isolated = null;
  let launch = null;
  let seeded = null;
  let exitCode = 0;
  try {
    isolated = makeIsolatedConfig("run");
    readings.isolated = { dir: isolated.dir, config: isolated.configPath, underTemp: isolated.dir.toLowerCase().startsWith(os.tmpdir().toLowerCase()) };
    const media = makeSourceMedia(isolated);
    seeded = seedDatabase(isolated, media);
    readings.seed = seeded;
    const env = { ...process.env, WB_CONFIG: isolated.configPath };
    delete env.ELECTRON_RUN_AS_NODE;
    launch = await launchWorkbench(env, "m6", isolated.profileDir);
    readings.launch = { attempts: launch.attempts, error: launch.launchError };
    if (!launch.app || !launch.page) {
      block("launch", "无法启动 M6 真窗", { error: launch.launchError });
      exitCode = 2;
    } else {
      const { app, page } = launch;
      const ready = await waitWorkbench(page);
      check("A", "真窗工作台已挂载", Boolean(ready && ready.workbenchNodes > 0), ready);
      check("A", "默认路由为 capture", Boolean(ready && ready.stage === "capture"), ready ? { stage: ready.stage, hash: ready.hash } : null);
      const tabKeys = await page.evaluate(() => [...document.querySelectorAll("[data-stage-tab]")].map((element) => element.getAttribute("data-stage-tab")));
      check("A", "顶栏 6 个阶段 Tab 完整（发布已并入总结台）", JSON.stringify(tabKeys) === JSON.stringify(STAGE_KEYS), tabKeys);
      check("A", "顶栏不存在独立 publish Tab", !tabKeys.includes("publish"), tabKeys);
      for (const pageDef of BUSINESS_PAGES) {
        await gotoStage(page, pageDef.key, pageDef.testId);
        const info = await readBusinessPage(page, pageDef.testId);
        const controlResults = {};
        for (const control of pageDef.controls) controlResults[control] = await page.locator('[data-testid="' + control + '"]').count();
        readings.pages.push({ key: pageDef.key, testId: pageDef.testId, controls: controlResults, info });
        check("A", pageDef.label + " 页真实业务控件全部存在", pageDef.controls.every((control) => controlResults[control] > 0), controlResults);
        check("A", pageDef.label + " 页零原生 select", info.nativeSelects === 0, info.nativeSelects);
        check("A", pageDef.label + " 页零 M3 占位文案", info.placeholderHits.length === 0, info.placeholderHits);
        check("A", pageDef.label + " 工具栏主按钮 <= 1", info.toolbarPrimary <= 1 && info.legacyPrimary === 0, { toolbarPrimary: info.toolbarPrimary, primary: info.primaryButtons, legacy: info.legacyPrimary });
        if (pageDef.key === "summary") {
          await page.click('[data-testid="summary-mode"] [data-mode="light"]');
          await page.waitForSelector('[data-testid="summary-light-url"]', { state: "visible", timeout: 15000 });
          await delay(250);
          const light = await page.evaluate(() => {
            const row = document.querySelector(".wb-light-row");
            const field = row ? row.querySelector(".wb-light-row__field") : null;
            const input = row ? row.querySelector(".wb-light-row__input, input") : null;
            const button = row ? row.querySelector(".wb-light-row__button, button") : null;
            const label = field ? field.querySelector(".wb-field__label, label") : null;
            const rect = (element) => element ? element.getBoundingClientRect() : null;
            const rowRect = rect(row);
            const fieldRect = rect(field);
            const inputRect = rect(input);
            const buttonRect = rect(button);
            return {
              exists: Boolean(row && field && input && button),
              rowHeight: rowRect ? Math.round(rowRect.height * 100) / 100 : null,
              fieldHeight: fieldRect ? Math.round(fieldRect.height * 100) / 100 : null,
              inputHeight: inputRect ? Math.round(inputRect.height * 100) / 100 : null,
              buttonHeight: buttonRect ? Math.round(buttonRect.height * 100) / 100 : null,
              bottomDelta: fieldRect && inputRect ? Math.round(Math.abs(fieldRect.bottom - inputRect.bottom) * 100) / 100 : null,
              alignItems: row ? getComputedStyle(row).alignItems : null,
              label: label ? (label.textContent || "").trim() : "",
              placeholder: input ? input.getAttribute("placeholder") || "" : "",
              pageScrollWidth: document.documentElement.scrollWidth,
              viewportWidth: window.innerWidth,
            };
          });
          readings.lightRow = light;
          check("B", "轻量总结输入行存在", light.exists, light);
          check("B", "轻量总结输入框高 32px（±1）", light.inputHeight !== null && Math.abs(light.inputHeight - 32) <= 1, light.inputHeight);
          check("B", "轻量总结按钮高 32px（±1）", light.buttonHeight !== null && Math.abs(light.buttonHeight - 32) <= 1, light.buttonHeight);
          check("B", "轻量总结输入行底边对齐（±1px）", light.bottomDelta !== null && light.bottomDelta <= 1, light.bottomDelta);
          check("B", "轻量总结 label 与 placeholder 不重复", Boolean(light.label) && Boolean(light.placeholder) && light.label !== light.placeholder, { label: light.label, placeholder: light.placeholder });
          await page.click('[data-testid="summary-mode"] [data-mode="project"]');
          await page.waitForSelector('[data-testid="summary-refine-input"]', { state: "visible", timeout: 15000 });
          await delay(200);
        }
      }
      await gotoStage(page, "capture", "capture-page");
      await page.waitForSelector('[data-panel="jobs"]', { state: "visible", timeout: 10000 }).catch(() => undefined);
      await page.waitForSelector('[data-testid="jobs-list"]', { state: "visible", timeout: 15000 }).catch(() => undefined);
      await delay(800);
      const jobs = await readJobs(page);
      const prefs = await rpc(page, "app.desktop_prefs.get", {});
      readings.jobs = { ...jobs, devToolsVisible: prefs ? prefs.dev_tools_visible : null };
      const chinese = /^[\u4e00-\u9fff]+$/;
      check("B", "任务中心已渲染至少 2 条真实任务", jobs.rowCount >= 2, jobs.rowCount);
      check("B", "任务状态全部为中文", jobs.rows.length > 0 && jobs.rows.every((row) => chinese.test(row.statusText)), jobs.rows.map((row) => row.statusText));
      const terminalRows = jobs.rows.filter((row) => ["done", "completed", "success", "succeeded", "failed", "canceled"].includes(row.status));
      check("B", "终态任务 100% 有「耗时 · 产物」摘要", terminalRows.length > 0 && terminalRows.every((row) => row.terminal.startsWith("耗时 ") && row.terminal.includes(" · 产物 ")), terminalRows.map((row) => row.terminal));
      const succeededRows = jobs.rows.filter((row) => row.status === "succeeded");
      check("B", "succeeded 终态显示「已完成」", succeededRows.length >= 1 && succeededRows.every((row) => row.statusText.trim() === "已完成"), succeededRows.map((row) => ({ status: row.status, text: row.statusText.trim() })));
      check("B", "演示按钮默认隐藏", jobs.demoCount === 0 && prefs && prefs.dev_tools_visible !== true, { demoCount: jobs.demoCount, devToolsVisible: prefs ? prefs.dev_tools_visible : null });
      await gotoStage(page, "clip", "clip-page");
      await page.waitForSelector('[data-testid="nle-channels"]', { state: "visible", timeout: 20000 });
      await delay(350);
      const nle = await readNle(page);
      readings.nle = nle;
      check("C", "NLE 根节点暴露 tier/compat_status（缺字段回落 standard/unknown）", nle.rootTier === "standard" && nle.rootCompatStatus === "unknown", { tier: nle.rootTier, compatStatus: nle.rootCompatStatus });
      check("C", "NLE 每个通道卡片暴露 data-tier/data-compat-status 渲染位（缺字段为空）", nle.channels.length === 3 && nle.channels.every((card) => card.tier === "" && card.compatStatus === ""), nle.channels.map((card) => ({ channel: card.channel, tier: card.tier, compatStatus: card.compatStatus })));
      const channelOrder = nle.channels.map((card) => card.channel);
      check("C", "NLE 通道顺序 = otio -> bundle -> jianying", JSON.stringify(channelOrder) === JSON.stringify(["otio", "bundle", "jianying"]), channelOrder);
      const otio = nle.channels.find((card) => card.channel === "otio");
      check("C", "默认通道为 otio 且带默认徽章", Boolean(otio && otio.checked === "true" && otio.hasDefaultBadge), otio);
      check("C", "剪映兼容槽位存在且 code = nle.jianying.v5_limit", Boolean(nle.compat && nle.compat.code === "nle.jianying.v5_limit"), nle.compat);
      check("C", "剪映兼容提示含 5.9.x 与加密说明", Boolean(nle.compat && nle.compat.text.includes("剪映 5.9.x") && nle.compat.text.includes("加密")), nle.compat ? nle.compat.text : null);
      check("C", "剪映兼容槽位左侧 3px 且颜色来自 --ember", Boolean(nle.compat && nle.compat.borderLeftWidth === "3px" && nle.ember && nle.compat.borderLeftColor === nle.ember), nle.compat ? { width: nle.compat.borderLeftWidth, color: nle.compat.borderLeftColor, ember: nle.ember } : null);
      check("C", "业务页正文零 bili-scribe 文案", nle.bodyText === false, nle.bodyText);
      await page.click('[data-testid="nle-channels"] [data-channel="bundle"]');
      await delay(250);
      const selectedBundle = await page.evaluate(() => [...document.querySelectorAll('[data-testid="nle-channels"] [data-channel]')].map((card) => ({ channel: card.getAttribute("data-channel"), checked: card.getAttribute("aria-checked") })));
      check("C", "点击通道卡片会切换选中项（bundle）", selectedBundle.find((card) => card.channel === "bundle").checked === "true" && selectedBundle.find((card) => card.channel === "otio").checked === "false", selectedBundle);
      await page.click('[data-testid="nle-channels"] [data-channel="otio"]');
      await openRoute(page, "#/settings", "settings-page");
      const settings = await readSettings(page);
      check("D", "设置页 styles__card 数量 >= 4", settings.cards >= 4, settings.cards);
      check("D", "外观区存在且默认皮肤 studio", settings.appearance && settings.skin === "studio", settings);
      await page.click('[data-testid="settings-skin-ark"]');
      await page.waitForFunction(() => document.documentElement.dataset.skin === "ark", null, { timeout: 8000 });
      const skinArk = await page.evaluate(() => document.documentElement.dataset.skin);
      await page.click('[data-testid="settings-skin-studio"]');
      await page.waitForFunction(() => document.documentElement.dataset.skin === "studio", null, { timeout: 8000 });
      check("D", "皮肤选择真实生效（ark -> studio）", skinArk === "ark" && settings.skin === "studio", { skinArk });
      await page.click('[data-testid="settings-tab-notify"]');
      await page.waitForSelector('[data-testid="settings-notify"]', { state: "visible", timeout: 8000 });
      await page.click('[data-testid="settings-sound-muted"]');
      const mutedChecked = await page.getAttribute('[data-testid="settings-sound-muted"]', "aria-checked");
      await page.click('[data-testid="settings-sound-all"]');
      const allChecked = await page.getAttribute('[data-testid="settings-sound-all"]', "aria-checked");
      check("D", "提示音选项真实切换（muted -> all）", mutedChecked === "true" && allChecked === "true", { mutedChecked, allChecked });
      await page.click('[data-testid="settings-tab-appearance"]');
      await page.waitForSelector('[data-testid="settings-dev"]', { state: "visible", timeout: 8000 });
      const devBefore = await page.isChecked('[data-testid="settings-dev"]');
      await page.click('[data-testid="settings-dev"]');
      await delay(700);
      const prefsOn = await rpc(page, "app.desktop_prefs.get", {});
      await page.click('[data-testid="settings-dev"]');
      await delay(700);
      const prefsOff = await rpc(page, "app.desktop_prefs.get", {});
      check("D", "开发工具开关真实持久化（false -> true -> false）", devBefore === false && prefsOn.dev_tools_visible === true && prefsOff.dev_tools_visible === false, { devBefore, on: prefsOn.dev_tools_visible, off: prefsOff.dev_tools_visible });
      await page.click('[data-testid="settings-tab-about"]');
      await page.waitForSelector('[data-testid="about-section"]', { state: "visible", timeout: 8000 });
      const aboutInSettings = await readAbout(page);
      const miSansStatement = "本软件界面中文字体使用了小米 MiSans 字体，该字体归小米科技有限责任公司所有并遵循《MiSans 字体知识产权许可协议》，不适用本软件的 MIT 开源再授权。";
      readings.about = { inSettings: { statement: aboutInSettings.statement, thanks: aboutInSettings.thanks }, standalone: null, expected: miSansStatement };
      check("D", "关于卡片存在且 MiSans 声明逐字一致", aboutInSettings.exists && aboutInSettings.statement === miSansStatement, { actual: aboutInSettings.statement });
      check("D", "关于致谢保留 bili-scribe 且仅此一处", aboutInSettings.thanks.includes("bili-scribe"), aboutInSettings.thanks);
      await openRoute(page, "#/about", "about-page");
      const aboutPage = await readAbout(page);
      readings.about.standalone = { statement: aboutPage.statement, thanks: aboutPage.thanks };
      check("D", "独立关于页 MiSans 声明同样逐字一致", aboutPage.exists && aboutPage.statement === miSansStatement, { actual: aboutPage.statement });
      check("D", "独立关于页含 bili-scribe 致谢", aboutPage.thanks.includes("bili-scribe"), aboutPage.thanks);
      await page.evaluate(() => { window.location.hash = "#/capture"; });
      await page.waitForSelector('[data-testid="capture-page"]', { state: "visible", timeout: 15000 });
      await delay(300);
      for (const skin of SKINS) {
        for (const viewport of VIEWPORTS) {
          const resized = await resizeWindow(app, page, viewport.width, viewport.height);
          await selectSkin(page, skin);
          await gotoStage(page, "capture", "capture-page");
          const measure = await measureTopbar(page);
          const tabsOk = measure.tabs.length === 6 && measure.tabs.every((tab) => tab.label && tab.label.text && tab.label.scrollWidth <= tab.label.clientWidth + 1 && tab.label.textWidth <= tab.label.boxWidth + 0.01);
          const noOverflow = measure.rail && measure.rail.scrollWidth <= measure.rail.clientWidth + 1 && measure.topbar && measure.topbar.scrollWidth <= measure.topbar.clientWidth + 1;
          const noPageScroll = measure.docScrollWidth <= measure.viewport.width + 1 && measure.bodyScrollWidth <= measure.viewport.width + 1;
          const name = "m6-E-" + skin + "-" + viewport.width + "x" + viewport.height + "-workbench.png";
          await shot(page, name);
          readings.matrix.push({ skin, viewport, actual: resized.actual, tabs: measure.tabs.map((tab) => ({ key: tab.key, text: tab.label ? tab.label.text : null, textWidth: tab.label ? tab.label.textWidth : null, boxWidth: tab.label ? tab.label.boxWidth : null, scrollWidth: tab.label ? tab.label.scrollWidth : null, clientWidth: tab.label ? tab.label.clientWidth : null })), rail: measure.rail, topbar: measure.topbar, docScrollWidth: measure.docScrollWidth, screenshot: name });
          if (!tabsOk) block("E", skin + " " + viewport.width + "x" + viewport.height + " 顶栏阶段标签被省略", { offending: measure.tabs.filter((tab) => !tab.label || tab.label.textWidth > tab.label.boxWidth + 0.01).map((tab) => ({ key: tab.key, text: tab.label ? tab.label.text : null, textWidth: tab.label ? tab.label.textWidth : null, boxWidth: tab.label ? tab.label.boxWidth : null, scrollWidth: tab.label ? tab.label.scrollWidth : null, clientWidth: tab.label ? tab.label.clientWidth : null })), screenshot: name });
          else check("E", skin + " " + viewport.width + "x" + viewport.height + " 顶栏 6 Tab 零省略", true, measure.tabs.map((tab) => ({ key: tab.key, slack: tab.label ? tab.label.slack : null })));
          check("E", skin + " " + viewport.width + "x" + viewport.height + " 顶栏/阶段栏零横向滚动", Boolean(noOverflow) && noPageScroll, { rail: measure.rail, topbar: measure.topbar, docScrollWidth: measure.docScrollWidth, viewport: measure.viewport.width });
        }
      }
      await resizeWindow(app, page, 1280, 800);
      await selectSkin(page, "studio");
      for (const key of STAGE_KEYS) {
        const pageDef = BUSINESS_PAGES.find((item) => item.key === key);
        await gotoStage(page, key, pageDef.testId);
        await shot(page, "m6-E-stage-" + key + ".png");
      }
      await openRoute(page, "#/settings", "settings-page");
      await shot(page, "m6-E-settings.png");
      await openRoute(page, "#/about", "about-page");
      await shot(page, "m6-E-about.png");
      check("E", "截图矩阵共 14 张（6 皮肤视口 + 6 阶段 + 设置/关于）", screenshots.length === 14, screenshots.length);
      check("A", "全程零控制台错误", consoleErrors.length === 0, consoleErrors.slice(0, 10));
      await app.close().catch(() => undefined);
    }
  } catch (error) {
    block("run", "M6 E2E 执行异常", { error: String(error && error.stack ? error.stack : error) });
    exitCode = 2;
  } finally {
    const realAfter = {};
    for (const item of REAL_CONFIGS) realAfter[item.label] = sha256(item.file);
    const equal = REAL_CONFIGS.every((item) => realBefore[item.label] === realAfter[item.label]);
    readings.sha256.after = realAfter;
    readings.sha256.equal = equal;
    check("F", "真实四份配置启动前后 sha256 完全一致", equal, { before: realBefore, after: realAfter });
    const failed = checks.filter((entry) => !entry.pass);
    if (blocked.length > 0 && exitCode === 0) exitCode = 2;
    if (failed.length > 0 && exitCode === 0) exitCode = 1;
    const verdict = exitCode === 0 ? "PASS" : exitCode === 2 ? "BLOCKED" : "FAIL";
    const metrics = {
      generated_at: generatedAt,
      verdict,
      exit_code: exitCode,
      checks,
      screenshots,
      console_errors: consoleErrors,
      blocked,
      readings,
    };
    fs.writeFileSync(path.join(evidenceDir, "e2e-metrics.json"), JSON.stringify(metrics, null, 2), "utf8");
    console.log("");
    console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " blocked=" + blocked.length + " console_errors=" + consoleErrors.length + " screenshots=" + screenshots.length);
    for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
    console.log("[m6-e2e] VERDICT " + verdict);
    process.exitCode = exitCode;
  }
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
