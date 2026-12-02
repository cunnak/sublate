#!/usr/bin/env node
/**
 * e2e/post-m6-b1/run.mjs —— 批次 1 真 Electron 窗口 E2E（playwright-core _electron）。
 * ---------------------------------------------------------------------------
 * 唯一写者：qa-e2e-verifier。只落 desktop/e2e/post-m6-b1/**、
 * desktop/tests/evidence/PostM6-B1/**、docs/screenshots/desktop-pro-b1/**，
 * 绝不改任何产品源码。
 *
 * 覆盖（PostM6-B1-ds-kickoff.md §2 第 3 条）：
 *   #1  命令面板关闭键：Ctrl+Shift+P 打开 → 点击 [data-testid="palette-close"] 关闭
 *   #3  素材库详情：素材类型 pill 全中文（总结/源文件…），无裸英文 summary
 *   #7  合并导出：宽度/高度框 boundingBox.width >= 84；直输态 input.value != 「跟随源片」；
 *       键入 1280 + Enter 切 custom 并保留 1280；ArrowUp/Down 同步输入框
 *   #10 新建采集：视频链接输入框与画质标签/下拉框 boundingBox 零重叠且底边对齐
 *   #12/#2 1920×1080 全屏截图 5 张 + 1280×800 / 1100×720 三皮肤矩阵：
 *       零横向滚动、7 阶段 Tab 零省略、卡片 backgroundColor != 画布且 borderTopWidth=1px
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
const outDir = path.resolve(repo, "docs", "screenshots", "desktop-pro-b1");
const evidenceDir = path.resolve(desktop, "tests", "evidence", "PostM6-B1");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE = process.env.WB_PYTHON_EXE || "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe";

const SKINS = ["studio", "ark", "exhibition"];
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 1100, height: 720 },
];
const PROJECT_ID = "pj_b1_e2e";
const PROJECT_TITLE = "Post-M6 批次 1 E2E 项目";

const BUSINESS_PAGES = [
  { key: "capture", testId: "capture-page", label: "采集" },
  { key: "library", testId: "library-page", label: "素材库" },
  { key: "subtitle", testId: "subtitle-page", label: "字幕" },
  { key: "summary", testId: "summary-page", label: "总结" },
  { key: "clip", testId: "clip-page", label: "切片" },
  { key: "merge", testId: "merge-page", label: "合并" },
  { key: "publish", testId: "publish-page", label: "发布" },
];
const STAGE_KEYS = ["capture", "library", "subtitle", "summary", "clip", "merge", "publish"];

const REAL_CONFIGS = [
  { label: ".bili-scribe/config.yaml", file: path.join(os.homedir(), ".bili-scribe", "config.yaml") },
  { label: ".bili-scribe/workbench.json", file: path.join(os.homedir(), ".bili-scribe", "workbench.json") },
  { label: ".video-workbench/config.yaml", file: path.join(os.homedir(), ".video-workbench", "config.yaml") },
  { label: ".video-workbench/workbench.json", file: path.join(os.homedir(), ".video-workbench", "workbench.json") },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (value) => Number(Number(value).toFixed(2));

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = {
  launch: null,
  seed: null,
  surface1920: [],
  captureLink: null,
  palette: null,
  library: null,
  merge: null,
  summary: null,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-b1-" + tag + "-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export", "logs"]) fs.mkdirSync(path.join(storage, child), { recursive: true });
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
  const source = path.join(root, "b1-source.mp4");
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
    B1_PROJECT_ID: PROJECT_ID,
    B1_PROJECT_TITLE: PROJECT_TITLE,
    B1_SOURCE: media.source,
    B1_ROOT: media.root,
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

function measureSurfaces(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const root = document.querySelector('[data-testid="wb-stage"] .wb-page') || document.querySelector(".wb-page");
    if (!root) return { exists: false };
    const sections = [...root.querySelectorAll(".wb-page__section")].filter((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.height > 4 && style.display !== "none" && style.visibility !== "hidden";
    });
    const first = sections[0] || null;
    const rootStyle = getComputedStyle(root);
    const firstStyle = first ? getComputedStyle(first) : null;
    const rootRect = root.getBoundingClientRect();
    const firstRect = first ? first.getBoundingClientRect() : null;
    return {
      exists: true,
      pageTestId: root.getAttribute("data-testid"),
      sectionCount: sections.length,
      canvasBg: rootStyle.backgroundColor,
      canvasRect: { width: round(rootRect.width), height: round(rootRect.height) },
      sectionBg: firstStyle ? firstStyle.backgroundColor : null,
      borderTopWidth: firstStyle ? firstStyle.borderTopWidth : null,
      borderTopStyle: firstStyle ? firstStyle.borderTopStyle : null,
      borderRadius: firstStyle ? firstStyle.borderTopLeftRadius : null,
      paddingTop: firstStyle ? firstStyle.paddingTop : null,
      paddingLeft: firstStyle ? firstStyle.paddingLeft : null,
      sectionWidth: firstRect ? round(firstRect.width) : null,
      sectionLeft: firstRect ? round(firstRect.left) : null,
      differs: Boolean(firstStyle) && rootStyle.backgroundColor !== firstStyle.backgroundColor,
    };
  });
}

function measureCaptureLink(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const rect = (element) => {
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), width: round(r.width), height: round(r.height) };
    };
    const intersects = (a, b) => Boolean(a && b) && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    const url = document.querySelector('[data-testid="capture-url"]');
    const field = url ? url.closest(".wb-capture-link__field") : null;
    const quality = document.querySelector(".wb-capture-link__quality");
    const label = quality ? quality.querySelector(".wb-field__label") : null;
    const trigger = quality ? quality.querySelector(".wb-select__trigger") : null;
    const urlRect = rect(url);
    const fieldRect = rect(field);
    const qualityRect = rect(quality);
    const labelRect = rect(label);
    const triggerRect = rect(trigger);
    return {
      exists: Boolean(url && field && quality && label && trigger),
      url: urlRect,
      field: fieldRect,
      quality: qualityRect,
      label: labelRect,
      trigger: triggerRect,
      gapUrlToQuality: urlRect && qualityRect ? round(qualityRect.left - urlRect.right) : null,
      bottomDeltaUrlTrigger: urlRect && triggerRect ? round(Math.abs(urlRect.bottom - triggerRect.bottom)) : null,
      labelAboveTrigger: labelRect && triggerRect ? labelRect.bottom <= triggerRect.top + 1 : null,
      urlVsQualityIntersect: intersects(urlRect, qualityRect),
      urlVsLabelIntersect: intersects(urlRect, labelRect),
      urlVsTriggerIntersect: intersects(urlRect, triggerRect),
      labelVsTriggerIntersect: intersects(labelRect, triggerRect),
      qualityWidth: qualityRect ? qualityRect.width : null,
      urlHeight: urlRect ? urlRect.height : null,
      triggerHeight: triggerRect ? triggerRect.height : null,
    };
  });
}

function measurePalette(page) {
  return page.evaluate(() => {
    const button = document.querySelector('[data-testid="palette-close"]');
    const palette = document.querySelector('[data-testid="command-palette"]');
    const rect = button ? button.getBoundingClientRect() : null;
    const style = button ? getComputedStyle(button) : null;
    return {
      paletteVisible: Boolean(palette),
      buttonExists: Boolean(button),
      width: rect ? Math.round(rect.width * 100) / 100 : null,
      height: rect ? Math.round(rect.height * 100) / 100 : null,
      ariaLabel: button ? button.getAttribute("aria-label") : null,
      title: button ? button.getAttribute("title") : null,
      type: button ? button.getAttribute("type") : null,
      cursor: style ? style.cursor : null,
      svgCount: button ? button.querySelectorAll("svg").length : 0,
    };
  });
}

function measureLibrary(page) {
  return page.evaluate(() => {
    const detail = document.querySelector('[data-testid="library-detail"]');
    const pills = [...document.querySelectorAll('[data-testid="library-asset-kind"]')].map((element) => (element.textContent || "").trim());
    const text = detail ? detail.innerText : "";
    const table = document.querySelector('[data-testid="library-table"]');
    const firstRow = table ? table.querySelector("tbody tr") : null;
    const cell = (index) => {
      const node = firstRow ? firstRow.children[index] : null;
      if (!node) return null;
      return {
        index,
        text: (node.textContent || "").trim(),
        title: node.getAttribute("title"),
        clientWidth: node.clientWidth,
        scrollWidth: node.scrollWidth,
        clipped: node.scrollWidth > node.clientWidth,
      };
    };
    return {
      detailExists: Boolean(detail),
      pillCount: pills.length,
      pills,
      hasSummaryChinese: pills.includes("总结"),
      hasSourceChinese: pills.includes("源文件"),
      englishPills: pills.filter((value) => /^(source|thumb|audio|subtitle|transcript|summary|export|proxy|danmaku|unknown)$/i.test(value)),
      bareSummaryInDetail: /(^|[^A-Za-z])summary([^A-Za-z]|$)/i.test(text),
      detailSample: text.slice(0, 500),
      sizeCell: cell(4),
      createdCell: cell(5),
    };
  });
}

async function measureLibraryTruncationTeeth(page) {
  return page.evaluate(() => {
    const style = document.createElement("style");
    style.id = "b1-1r-truncation-teeth";
    style.textContent =
      '[data-testid="library-table"] th:nth-child(5) { width: 40px !important; }' +
      '[data-testid="library-table"] th:nth-child(6) { width: 48px !important; }';
    document.head.appendChild(style);
    const table = document.querySelector('[data-testid="library-table"]');
    const firstRow = table ? table.querySelector("tbody tr") : null;
    const cell = (index) => {
      const node = firstRow ? firstRow.children[index] : null;
      return node ? { text: (node.textContent || "").trim(), clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, clipped: node.scrollWidth > node.clientWidth } : null;
    };
    const result = { size: cell(4), created: cell(5) };
    style.remove();
    return result;
  });
}

function measureMerge(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const rect = (element) => {
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { left: round(r.left), right: round(r.right), top: round(r.top), bottom: round(r.bottom), width: round(r.width), height: round(r.height) };
    };
    const widthRoot = document.querySelector('[data-testid="merge-width"]');
    const heightRoot = document.querySelector('[data-testid="merge-height"]');
    const widthValue = document.querySelector('[data-testid="merge-width-value"]');
    const heightValue = document.querySelector('[data-testid="merge-height-value"]');
    const pair = document.querySelector('[data-testid="merge-size-pair"]');
    const text = (element) => (element ? (element.textContent || "").trim() : null);
    return {
      exists: Boolean(widthRoot && heightRoot && widthValue && heightValue),
      widthRoot: rect(widthRoot),
      heightRoot: rect(heightRoot),
      widthValue: rect(widthValue),
      heightValue: rect(heightValue),
      widthValueText: text(widthValue),
      heightValueText: text(heightValue),
      pair: rect(pair),
      pairChildCount: pair ? pair.children.length : 0,
    };
  });
}

async function readMergeTypingState(page, testId) {
  return page.evaluate((id) => {
    const root = document.querySelector('[data-testid="' + id + '"]');
    const input = document.querySelector('[data-testid="' + id + '-input"]');
    const value = document.querySelector('[data-testid="' + id + '-value"]');
    return {
      modeRoot: root ? root.getAttribute("data-mode") : null,
      inputExists: Boolean(input),
      inputValue: input ? input.value : null,
      valueExists: Boolean(value),
      valueText: value ? (value.textContent || "").trim() : null,
    };
  }, testId);
}

function measureOverflow(page) {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="wb-stage"] .wb-page') || document.querySelector(".wb-page");
    return {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      pageScrollWidth: root ? root.scrollWidth : null,
      pageClientWidth: root ? root.clientWidth : null,
      stage: (() => { const stage = document.querySelector('[data-testid="wb-stage"]'); return stage ? stage.getAttribute("data-stage") : null; })(),
    };
  });
}

async function main() {
  const generatedAt = new Date().toISOString();
  console.log("[info] node " + process.version + " | desktop=" + desktop);
  const realBefore = {};
  for (const item of REAL_CONFIGS) realBefore[item.label] = sha256(item.file);
  readings.sha256 = { before: realBefore, after: null, equal: null };
  let isolated = null;
  let launch = null;
  let exitCode = 0;
  try {
    isolated = makeIsolatedConfig("run");
    readings.isolated = { dir: isolated.dir, config: isolated.configPath, underTemp: isolated.dir.toLowerCase().startsWith(os.tmpdir().toLowerCase()) };
    const media = makeSourceMedia(isolated);
    const seeded = seedDatabase(isolated, media);
    readings.seed = seeded;
    const env = { ...process.env, WB_CONFIG: isolated.configPath };
    delete env.ELECTRON_RUN_AS_NODE;
    launch = await launchWorkbench(env, "b1", isolated.profileDir);
    readings.launch = { attempts: launch.attempts, error: launch.launchError };
    if (!launch.app || !launch.page) {
      block("launch", "无法启动批次 1 真窗", { error: launch.launchError });
      exitCode = 2;
    } else {
      const app = launch.app;
      const page = launch.page;
      const ready = await waitWorkbench(page);
      check("A", "真窗工作台已挂载", Boolean(ready && ready.workbenchNodes > 0), ready);
      check("A", "默认路由为 capture", Boolean(ready && ready.stage === "capture"), ready ? { stage: ready.stage, hash: ready.hash } : null);
      const tabKeys = await page.evaluate(() => [...document.querySelectorAll("[data-stage-tab]")].map((element) => element.getAttribute("data-stage-tab")));
      check("A", "顶栏 7 个阶段 Tab 完整", JSON.stringify(tabKeys) === JSON.stringify(STAGE_KEYS), tabKeys);

      // ---------- 1920x1080 全屏 ----------
      const full = await resizeWindow(app, page, 1920, 1080);
      check("B", "1920x1080 视口精确生效", full.actual.width === 1920 && full.actual.height === 1080, full);

      // #10 采集链接与画质
      await gotoStage(page, "capture", "capture-page");
      const surfacesCapture = await measureSurfaces(page);
      readings.surface1920.push({ page: "capture", ...surfacesCapture });
      const captureLink = await measureCaptureLink(page);
      readings.captureLink = captureLink;
      check("C", "#10 采集链接输入框与画质容器存在", captureLink.exists, captureLink);
      check("C", "#10 视频链接与画质横向零重叠（gap >= 8px）", captureLink.urlVsQualityIntersect === false && captureLink.gapUrlToQuality !== null && captureLink.gapUrlToQuality >= 8, { gap: captureLink.gapUrlToQuality, intersect: captureLink.urlVsQualityIntersect });
      check("C", "#10 视频链接输入框与画质标签/下拉框零相交", captureLink.urlVsLabelIntersect === false && captureLink.urlVsTriggerIntersect === false && captureLink.labelVsTriggerIntersect === false, { urlVsLabel: captureLink.urlVsLabelIntersect, urlVsTrigger: captureLink.urlVsTriggerIntersect, labelVsTrigger: captureLink.labelVsTriggerIntersect });
      check("C", "#10 链接输入框与画质下拉框底边齐平（<=1px）", captureLink.bottomDeltaUrlTrigger !== null && captureLink.bottomDeltaUrlTrigger <= 1, captureLink.bottomDeltaUrlTrigger);
      check("C", "#10 画质标签在控件上方", captureLink.labelAboveTrigger === true, captureLink.labelAboveTrigger);
      check("C", "#10 画质字段固定宽 148px", captureLink.qualityWidth !== null && Math.abs(captureLink.qualityWidth - 148) <= 1, captureLink.qualityWidth);
      check("D", "#12 采集页卡片与画布分层（backgroundColor 不同）", surfacesCapture.differs && surfacesCapture.borderTopWidth === "1px" && surfacesCapture.borderTopStyle === "solid", surfacesCapture);
      check("D", "#12 采集页单栏内容最大宽 <= 1124px 且居中", surfacesCapture.sectionWidth !== null && surfacesCapture.sectionWidth <= 1124 && surfacesCapture.sectionLeft > 100, { sectionWidth: surfacesCapture.sectionWidth, sectionLeft: surfacesCapture.sectionLeft });
      await shot(page, "b1-1920-capture.png");

      // #1 命令面板关闭键
      await page.keyboard.press("Control+Shift+P");
      await page.waitForSelector('[data-testid="command-palette"]', { state: "visible", timeout: 10000 });
      await delay(250);
      const palette = await measurePalette(page);
      readings.palette = palette;
      await shot(page, "b1-1920-palette.png");
      check("E", "#1 命令面板可打开且关闭按钮存在", palette.paletteVisible && palette.buttonExists, palette);
      check("E", "#1 关闭按钮热区 >= 24x24", palette.width !== null && palette.height !== null && palette.width >= 24 && palette.height >= 24, { width: palette.width, height: palette.height });
      check("E", "#1 关闭按钮 aria-label/title = 关闭命令面板", palette.ariaLabel === "关闭命令面板" && palette.title === "关闭命令面板", { ariaLabel: palette.ariaLabel, title: palette.title });
      check("E", "#1 关闭按钮为 button 且含 X 图标", palette.type === "button" && palette.svgCount === 1, { type: palette.type, svgCount: palette.svgCount });
      await page.click('[data-testid="palette-close"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="command-palette"]'), null, { timeout: 8000 });
      const paletteAfter = await page.evaluate(() => Boolean(document.querySelector('[data-testid="command-palette"]')));
      check("E", "#1 点击关闭按钮后面板确实关闭", paletteAfter === false, { paletteAfter });

      // #3 素材库详情中文类型
      await gotoStage(page, "library", "library-page");
      await page.waitForSelector('[data-testid="library-table"] tbody tr', { state: "visible", timeout: 20000 });
      await page.click('[data-testid="library-table"] tbody tr');
      await page.waitForSelector('[data-testid="library-detail"]', { state: "visible", timeout: 20000 });
      await delay(350);
      const library = await measureLibrary(page);
      readings.library = library;
      const surfacesLibrary = await measureSurfaces(page);
      readings.surface1920.push({ page: "library", ...surfacesLibrary });
      check("F", "#3 素材库详情展示 9 类资产徽标", library.detailExists && library.pillCount === 9, { pillCount: library.pillCount, pills: library.pills });
      check("F", "#3 素材类型为中文（含 总结/源文件）", library.hasSummaryChinese && library.hasSourceChinese, library.pills);
      check("F", "#3 无裸英文类型徽标、详情无裸 summary", library.englishPills.length === 0 && library.bareSummaryInDetail === false, { englishPills: library.englishPills, bareSummary: library.bareSummaryInDetail });
      check("F", "B1-1R 素材库「大小」列不截断（scrollWidth <= clientWidth）", Boolean(library.sizeCell) && library.sizeCell.scrollWidth <= library.sizeCell.clientWidth && !library.sizeCell.text.endsWith("…"), library.sizeCell);
      check("F", "B1-1R 素材库「创建时间」列不截断（scrollWidth <= clientWidth）", Boolean(library.createdCell) && library.createdCell.scrollWidth <= library.createdCell.clientWidth && !library.createdCell.text.endsWith("…"), library.createdCell);
      const truncationTeeth = await measureLibraryTruncationTeeth(page);
      readings.truncationTeeth = truncationTeeth;
      check("F", "B1-1R 截断断言牙齿：旧窄列样式下大小/创建时间必红", Boolean(truncationTeeth.size) && Boolean(truncationTeeth.created) && truncationTeeth.size.clipped === true && truncationTeeth.created.clipped === true, truncationTeeth);
      check("D", "#12 素材库页卡片与画布分层", surfacesLibrary.differs && surfacesLibrary.borderTopWidth === "1px", { differs: surfacesLibrary.differs, borderTopWidth: surfacesLibrary.borderTopWidth });
      await shot(page, "b1-1920-library.png");

      // #7 合并导出宽高
      await gotoStage(page, "merge", "merge-page");
      const merge = await measureMerge(page);
      readings.merge = { initial: merge };
      check("G", "#7 合并宽高控件存在且成对同行", merge.exists && merge.pairChildCount === 2 && merge.widthRoot.top === merge.heightRoot.top, { pairChildCount: merge.pairChildCount, widthTop: merge.widthRoot ? merge.widthRoot.top : null, heightTop: merge.heightRoot ? merge.heightRoot.top : null });
      check("G", "#7 宽度框 boundingBox.width >= 84", merge.widthValue !== null && merge.widthValue.width >= 84, merge.widthValue);
      check("G", "#7 高度框 boundingBox.width >= 84", merge.heightValue !== null && merge.heightValue.width >= 84, merge.heightValue);
      check("G", "#7 source 模式初始显示「跟随源片」", ((merge.widthValueText || "").includes("跟随源片")) && ((merge.heightValueText || "").includes("跟随源片")), { width: merge.widthValueText, height: merge.heightValueText });

      await page.click('[data-testid="merge-height-value"]');
      await page.waitForSelector('[data-testid="merge-height-input"]', { state: "visible", timeout: 8000 });
      const heightTyping = await readMergeTypingState(page, "merge-height");
      check("G", "#7 高度直输态 input.value 不是「跟随源片」", heightTyping.inputExists && heightTyping.inputValue !== "跟随源片" && heightTyping.inputValue === "1080", heightTyping);
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="merge-height-value"]', { state: "visible", timeout: 8000 });

      await page.click('[data-testid="merge-width-value"]');
      await page.waitForSelector('[data-testid="merge-width-input"]', { state: "visible", timeout: 8000 });
      const widthTyping = await readMergeTypingState(page, "merge-width");
      check("G", "#7 宽度直输态 input.value 不是「跟随源片」", widthTyping.inputExists && widthTyping.inputValue !== "跟随源片" && widthTyping.inputValue === "1920", widthTyping);
      await page.fill('[data-testid="merge-width-input"]', "1280");
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="merge-width-value"]', { state: "visible", timeout: 8000 });
      const afterCommit = await readMergeTypingState(page, "merge-width");
      check("G", "#7 键入 1280 + Enter 后保留 1280（切 custom）", (afterCommit.valueText || "").trim() === "1280", afterCommit);
      await page.click('[data-testid="merge-width-value"]');
      await page.waitForSelector('[data-testid="merge-width-input"]', { state: "visible", timeout: 8000 });
      const beforeArrow = await page.inputValue('[data-testid="merge-width-input"]');
      await page.keyboard.press("ArrowUp");
      const afterArrowUp = await page.inputValue('[data-testid="merge-width-input"]');
      await page.keyboard.press("ArrowDown");
      const afterArrowDown = await page.inputValue('[data-testid="merge-width-input"]');
      check("G", "#7 ArrowUp/Down 同步输入框文本（1280→1282→1280）", beforeArrow === "1280" && afterArrowUp === "1282" && afterArrowDown === "1280", { beforeArrow, afterArrowUp, afterArrowDown });
      await page.keyboard.press("Enter");
      const surfacesMerge = await measureSurfaces(page);
      readings.surface1920.push({ page: "merge", ...surfacesMerge });
      check("D", "#12 合并页卡片与画布分层", surfacesMerge.differs && surfacesMerge.borderTopWidth === "1px", { differs: surfacesMerge.differs, borderTopWidth: surfacesMerge.borderTopWidth });
      await shot(page, "b1-1920-merge.png");

      // 总结页 1920 截图
      await gotoStage(page, "summary", "summary-page");
      await page.waitForSelector('[data-testid="summary-editor-section"]', { state: "visible", timeout: 20000 });
      await delay(350);
      const surfacesSummary = await measureSurfaces(page);
      readings.surface1920.push({ page: "summary", ...surfacesSummary });
      check("D", "#12 总结页卡片与画布分层", surfacesSummary.differs && surfacesSummary.borderTopWidth === "1px", { differs: surfacesSummary.differs, borderTopWidth: surfacesSummary.borderTopWidth });
      await shot(page, "b1-1920-summary.png");

      // ---------- 三皮肤 × 双视口矩阵 ----------
      for (const skin of SKINS) {
        for (const viewport of VIEWPORTS) {
          const resized = await resizeWindow(app, page, viewport.width, viewport.height);
          await selectSkin(page, skin);
          await gotoStage(page, "capture", "capture-page");
          const topbar = await measureTopbar(page);
          const surfaces = await measureSurfaces(page);
          const overflows = [];
          for (const key of STAGE_KEYS) {
            const def = BUSINESS_PAGES.find((item) => item.key === key);
            await gotoStage(page, key, def.testId);
            overflows.push({ key, ...(await measureOverflow(page)) });
          }
          await gotoStage(page, "capture", "capture-page");
          const name = "b1-matrix-" + skin + "-" + viewport.width + "x" + viewport.height + ".png";
          await shot(page, name);
          const tabs = topbar.tabs;
          const tabsOk = tabs.length === 7 && tabs.every((tab) => tab.label && tab.label.text && tab.label.scrollWidth <= tab.label.clientWidth + 1 && tab.label.textWidth <= tab.label.boxWidth + 0.01);
          const topbarOk = Boolean(topbar.rail && topbar.topbar) && topbar.rail.scrollWidth <= topbar.rail.clientWidth + 1 && topbar.topbar.scrollWidth <= topbar.topbar.clientWidth + 1;
          const overflowBad = overflows.filter((item) => item.docScrollWidth > item.viewportWidth + 1 || (item.bodyScrollWidth || 0) > item.viewportWidth + 1 || (item.pageScrollWidth !== null && item.pageClientWidth !== null && item.pageScrollWidth > item.pageClientWidth + 1));
          readings.matrix.push({ skin, viewport, actual: resized.actual, tabs: tabs.map((tab) => ({ key: tab.key, text: tab.label ? tab.label.text : null, textWidth: tab.label ? tab.label.textWidth : null, boxWidth: tab.label ? tab.label.boxWidth : null, scrollWidth: tab.label ? tab.label.scrollWidth : null, clientWidth: tab.label ? tab.label.clientWidth : null, slack: tab.label ? tab.label.slack : null })), topbar: topbar.topbar, rail: topbar.rail, surfaces, overflows, screenshot: name });
          check("H", skin + " " + viewport.width + "x" + viewport.height + " 7 阶段 Tab 零省略", tabsOk, tabs.map((tab) => ({ key: tab.key, slack: tab.label ? tab.label.slack : null })));
          check("H", skin + " " + viewport.width + "x" + viewport.height + " 顶栏/阶段栏零横向滚动", topbarOk, { rail: topbar.rail, topbar: topbar.topbar });
          check("H", skin + " " + viewport.width + "x" + viewport.height + " 全站 7 页零横向滚动", overflowBad.length === 0, overflowBad);
          check("H", skin + " " + viewport.width + "x" + viewport.height + " 卡片 background != 画布且 borderTopWidth=1px", surfaces.differs && surfaces.borderTopWidth === "1px", { canvasBg: surfaces.canvasBg, sectionBg: surfaces.sectionBg, borderTopWidth: surfaces.borderTopWidth, differs: surfaces.differs });
        }
      }

      await resizeWindow(app, page, 1280, 800);
      await selectSkin(page, "studio");
      check("I", "全程零控制台错误", consoleErrors.length === 0, consoleErrors.slice(0, 10));
      await app.close().catch(() => undefined);
    }
  } catch (error) {
    block("run", "批次 1 E2E 执行异常", { error: String(error && error.stack ? error.stack : error) });
    exitCode = 2;
  } finally {
    const realAfter = {};
    for (const item of REAL_CONFIGS) realAfter[item.label] = sha256(item.file);
    const equal = REAL_CONFIGS.every((item) => realBefore[item.label] === realAfter[item.label]);
    readings.sha256.after = realAfter;
    readings.sha256.equal = equal;
    check("J", "真实四份配置启动前后 sha256 完全一致", equal, { before: realBefore, after: realAfter });
    const failed = checks.filter((entry) => !entry.pass);
    if (blocked.length > 0 && exitCode === 0) exitCode = 2;
    if (failed.length > 0 && exitCode === 0) exitCode = 1;
    const verdict = exitCode === 0 ? "PASS" : exitCode === 2 ? "BLOCKED" : "FAIL";
    const metrics = { generated_at: generatedAt, verdict, exit_code: exitCode, checks, screenshots, console_errors: consoleErrors, blocked, readings };
    fs.writeFileSync(path.join(evidenceDir, "e2e-metrics.json"), JSON.stringify(metrics, null, 2), "utf8");
    const lines = [];
    lines.push("# Post-M6 批次 1 真窗 E2E 证据");
    lines.push("");
    lines.push("- 生成时间：" + generatedAt);
    lines.push("- 结论：**" + verdict + "**（exit=" + exitCode + "）");
    lines.push("- 检查：ok=" + (checks.length - failed.length) + " red=" + failed.length + " blocked=" + blocked.length + " console_errors=" + consoleErrors.length);
    lines.push("- 截图：" + screenshots.length + " 张");
    lines.push("");
    lines.push("## 截图清单");
    for (const item of screenshots) lines.push("- " + item.file + " " + item.width + "x" + item.height);
    lines.push("");
    lines.push("## 失败项");
    if (failed.length === 0) lines.push("- 无");
    for (const entry of failed) lines.push("- " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
    fs.writeFileSync(path.join(evidenceDir, "run-summary.md"), lines.join("\n") + "\n", "utf8");
    console.log("");
    console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " blocked=" + blocked.length + " console_errors=" + consoleErrors.length + " screenshots=" + screenshots.length);
    for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
    console.log("[post-m6-b1-e2e] VERDICT " + verdict);
    process.exitCode = exitCode;
  }
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
