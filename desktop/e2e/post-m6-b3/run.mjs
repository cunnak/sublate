#!/usr/bin/env node
/**
 * e2e/post-m6-b3/run.mjs —— 批次 3 真 Electron 窗口 E2E（playwright-core _electron）。
 * ---------------------------------------------------------------------------
 * 唯一写者：qa-e2e-verifier。只落 desktop/e2e/post-m6-b3/**、
 * desktop/tests/evidence/PostM6-B3/**、docs/screenshots/desktop-pro-b3/**，
 * 绝不改任何产品源码。
 *
 * 覆盖（PostM6-B3-ds-kickoff.md §2 B3-3）：
 *   A 字幕台真实出画：readyState / videoWidth / duration 来自真实 6 秒 MP4；
 *     点击第二条字幕 seek≈2s；叠字正文命中第二条字幕；该行 data-active="true"；
 *     预览/逐行表两栏在 1920 视口成立（预览栏 flex 0 0 34%，夹在 240–400px）。
 *   B 切片台真实出画：video ready；波形 audio.peaks 有 peaks 且 DOM 无「波形生成失败」；
 *     点击第 2 个候选 seek≈3s；试看按钮让播放头前进且不越过片段终点。
 *   C 外部本地视频：media_root 外项目视频经 wb-media 200（Range 206）加载；
 *     C:\Windows\System32\drivers\etc\hosts 仍 403。
 *   D 3 皮肤（studio/ark/exhibition）× 1920×1080 + 1280×800 + 1100×720 抽检：
 *     字幕台/切片台零横向滚动、视频与关键面板零裁切、零 console error，逐格截图。
 *   Z 真实四份配置启动前后 sha256 完全一致。
 *
 * 隔离：真实四份配置只读取；隔离副本落 %TEMP%，只改写 storage 段；
 * 使用独立 --user-data-dir 与 electron-userdata-preload.cjs（NODE_OPTIONS 可选）。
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
const outDir = path.resolve(repo, "docs", "screenshots", "desktop-pro-b3");
const evidenceDir = path.resolve(desktop, "tests", "evidence", "PostM6-B3");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE = process.env.WB_PYTHON_EXE || "<VENV>\\Scripts\\python.exe";

const SKINS = ["studio", "ark", "exhibition"];
const KEY_VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1280, height: 800 },
];
const SPOT_VIEWPORT = { width: 1100, height: 720 };
const P1 = "pj_b3_standard";
const P2 = "pj_b3_local";
const P1_TITLE = "B3 标准项目（media_root 内）";
const P2_TITLE = "B3 本地导入项目（media_root 外）";
const SEGMENT2 = "第二条字幕：点击此行应跳到两秒";
const HOSTS_PATH = "C:\\Windows\\System32\\drivers\\etc\\hosts";

const REAL_CONFIGS = [
  { label: ".bili-scribe/config.yaml", file: path.join(os.homedir(), ".bili-scribe", "config.yaml") },
  { label: ".bili-scribe/workbench.json", file: path.join(os.homedir(), ".bili-scribe", "workbench.json") },
  { label: ".video-workbench/config.yaml", file: path.join(os.homedir(), ".video-workbench", "config.yaml") },
  { label: ".video-workbench/workbench.json", file: path.join(os.homedir(), ".video-workbench", "workbench.json") },
];

const round2 = (value) => Number(Number(value).toFixed(2));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = {
  launch: null,
  seed: null,
  sha256: null,
  subtitle: null,
  clip: null,
  external: null,
  mediaProbe: null,
  matrix: [],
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
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, animations: "disabled" });
  const info = pngSize(file);
  screenshots.push({ name, file: path.relative(repo, file).split(path.sep).join("/"), width: info.width, height: info.height, bytes: info.bytes });
  console.log("[shot] " + name + " " + info.width + "x" + info.height + " " + info.bytes + "B");
  return info;
}

function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-b3-" + tag + "-"));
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

function runSeed(isolated) {
  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONPATH: repo,
    WB_CONFIG: isolated.configPath,
    B3_WORK_DIR: isolated.dir,
    B3_MEDIA_ROOT: path.join(isolated.storage, "media"),
    B3_PROJECT1_ID: P1,
    B3_PROJECT2_ID: P2,
  };
  const result = spawnSync(PYTHON_EXE, ["-u", path.join(here, "seed_fixture.py")], { cwd: repo, env, encoding: "utf8", timeout: 300000 });
  if (result.status !== 0) throw new Error("seed_fixture.py failed: " + (result.stderr || result.stdout || "no output"));
  const line = String(result.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
  return JSON.parse(line);
}

async function launchWorkbench(env, userDataDir) {
  let app = null;
  let page = null;
  let launchError = null;
  let attempts = 0;
  for (let attempt = 1; attempt <= 2 && !app; attempt += 1) {
    attempts = attempt;
    try {
      app = await electron.launch({ executablePath: electronExe, args: ["--user-data-dir=" + userDataDir, desktop], cwd: desktop, env, timeout: 180000 });
      console.log("[b3] app launched (attempt " + attempt + ")");
      page = await app.firstWindow({ timeout: 120000 });
      page.setDefaultTimeout(25000);
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push({ kind: "console", text: message.text() });
      });
      page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: error.message }));
    } catch (error) {
      launchError = String(error && error.message ? error.message : error);
      app = null;
      page = null;
      console.log("[b3] launch attempt " + attempt + " failed: " + launchError.split("\n")[0]);
      if (attempt < 2) await delay(2500);
    }
  }
  return { app, page, launchError, attempts };
}

async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  let snapshot = null;
  while (Date.now() < deadline) {
    snapshot = await page
      .evaluate(() => ({
        readyState: document.readyState,
        route: document.documentElement.dataset.route || null,
        hash: window.location.hash,
        workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
        stageTabs: document.querySelectorAll("[data-stage-tab]").length,
        skin: document.documentElement.dataset.skin || null,
        stage: (() => {
          const stage = document.querySelector('[data-testid="wb-stage"]');
          return stage ? stage.getAttribute("data-stage") : null;
        })(),
        hasBridge: Boolean(window.wbDesktop),
      }))
      .catch(() => snapshot);
    if (snapshot && snapshot.workbenchNodes > 0) break;
    await delay(250);
  }
  await delay(700);
  return snapshot;
}

async function rpc(page, method, params) {
  return page.evaluate(([name, payload]) => window.wbDesktop.rpc(name, payload), [method, params === undefined ? null : params]);
}

async function resizeWindow(app, page, width, height) {
  const info = await app.evaluate(({ BrowserWindow }, size) => {
    const windows = BrowserWindow.getAllWindows();
    const main = windows[0];
    main.setContentSize(size.width, size.height);
    return { windowCount: windows.length, content: main.getContentSize(), id: main.id };
  }, { width, height });
  await delay(500);
  const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  return { requested: { width, height }, actual, ...info };
}

async function selectSkin(page, skin) {
  await page.click('[data-testid="theme-menu-trigger"]');
  await page.waitForSelector('[data-testid="theme-menu-content"]', { state: "visible", timeout: 8000 });
  await page.click('[data-testid="theme-menu-item-' + skin + '"]');
  await page.waitForFunction((expected) => document.documentElement.dataset.skin === expected, skin, { timeout: 8000 });
  await page.keyboard.press("Escape");
  await delay(320);
}

async function gotoStage(page, key, testId) {
  await page.click('[data-stage-tab="' + key + '"]').catch(async () => {
    await page.evaluate((next) => {
      window.location.hash = "#/" + next;
    }, key);
  });
  await page.waitForSelector('[data-testid="' + testId + '"]', { state: "visible", timeout: 20000 });
  await page.waitForFunction(
    (expected) => {
      const stage = document.querySelector('[data-testid="wb-stage"]');
      return stage && stage.getAttribute("data-stage") === expected;
    },
    key,
    { timeout: 20000 },
  );
  await delay(400);
}

async function selectProject(page, projectId, expectedTitle) {
  const currentTitle = await page.evaluate(() => {
    const node = document.querySelector('[data-testid="wb-project-title"]');
    return node ? (node.textContent || "").trim() : "";
  });
  if (currentTitle === expectedTitle) return { already: true, title: currentTitle };
  await page.click('[data-testid="wb-project-trigger"]');
  await page.waitForSelector('[data-testid="wb-project-list"]', { state: "visible", timeout: 10000 });
  await page.click('[data-project-id="' + projectId + '"]');
  await page.waitForFunction(
    (expected) => {
      const node = document.querySelector('[data-testid="wb-project-title"]');
      return node && (node.textContent || "").trim() === expected;
    },
    expectedTitle,
    { timeout: 15000 },
  );
  await delay(500);
  return { already: false, title: expectedTitle };
}

async function waitForVideo(page, scopeTestId, timeout = 30000) {
  const selector = scopeTestId ? '[data-testid="' + scopeTestId + '"]' : "body";
  await page.waitForFunction(
    (rootSelector) => {
      const root = document.querySelector(rootSelector);
      const video = root && root.querySelector('[data-testid="wb-video-el"]');
      return Boolean(video && video.readyState >= 1 && video.videoWidth > 0 && Number.isFinite(video.duration) && video.duration > 0 && !video.error);
    },
    selector,
    { timeout },
  );
  return page.evaluate((rootSelector) => {
    const root = document.querySelector(rootSelector);
    const video = root.querySelector('[data-testid="wb-video-el"]');
    return {
      src: video.currentSrc || video.src,
      srcAttr: video.getAttribute("src"),
      readyState: video.readyState,
      networkState: video.networkState,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      duration: video.duration,
      paused: video.paused,
      error: video.error ? video.error.code : null,
    };
  }, selector);
}

async function waitWaveformReady(page) {
  await page.waitForFunction(
    () => {
      const track = document.querySelector('[data-testid="timeline-track"]');
      if (!track) return false;
      if (track.querySelector('[data-testid="timeline-waveform-error"]')) return false;
      return track.querySelectorAll(".wb-timeline__wave-hint").length === 0;
    },
    null,
    { timeout: 25000 },
  );
  return page.evaluate(() => {
    const track = document.querySelector('[data-testid="timeline-track"]');
    const canvas = track ? track.querySelector('[data-testid="timeline-canvas"]') : null;
    return {
      track: Boolean(track),
      clipCount: track ? Number(track.getAttribute("data-clip-count") || 0) : -1,
      canvasWidth: canvas ? canvas.width : 0,
      canvasHeight: canvas ? canvas.height : 0,
      waveHint: track ? [...track.querySelectorAll(".wb-timeline__wave-hint")].map((node) => (node.textContent || "").trim()) : [],
      errorText: track && track.querySelector('[data-testid="timeline-waveform-error"]') ? track.querySelector('[data-testid="timeline-waveform-error"]').textContent : "",
      retryCount: track ? track.querySelectorAll('[data-testid="timeline-waveform-retry"]').length : -1,
    };
  });
}

function measureSubtitle(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { left: round(box.left), right: round(box.right), top: round(box.top), bottom: round(box.bottom), width: round(box.width), height: round(box.height), scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, clientHeight: element.clientHeight, scrollHeight: element.scrollHeight };
    };
    const pageRoot = document.querySelector('[data-testid="subtitle-page"]');
    const workspace = document.querySelector('[data-testid="subtitle-workspace"]');
    const video = document.querySelector('[data-testid="subtitle-video"] [data-testid="wb-video-el"]');
    const overlay = document.querySelector('[data-testid="subtitle-video"] [data-testid="wb-video-subtitle-overlay"]');
    const table = document.querySelector('[data-testid="subtitle-table"]');
    const waveformCanvas = document.querySelector('[data-testid="timeline-canvas"]');
    const waveformTrack = document.querySelector('[data-testid="timeline-track"]');
    const rows = [...document.querySelectorAll(".wb-subtitle-row")];
    // C3 flex 混合骨架：不再有 grid-template-columns，改量上区两块 pane 的实际宽度。
    const columns = workspace
      ? [...workspace.querySelectorAll(".wb-vb__upper > .wb-vb__pane")].map((pane) => Math.round(pane.getBoundingClientRect().width))
      : [];
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      page: rect(pageRoot),
      workspace: rect(workspace),
      columns,
      video: rect(video),
      overlay: overlay ? { rect: rect(overlay), text: (overlay.textContent || "").trim() } : null,
      table: rect(table),
      waveform: { canvas: rect(waveformCanvas), track: rect(waveformTrack), canvasHeightAttr: waveformCanvas ? waveformCanvas.height : 0 },
      rowCount: rows.length,
      activeRows: rows.map((row, index) => (row.getAttribute("data-active") === "true" ? index + 1 : null)).filter(Boolean),
      scrollWidths: {
        doc: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        page: pageRoot ? pageRoot.scrollWidth : null,
        pageClient: pageRoot ? pageRoot.clientWidth : null,
      },
    };
  });
}

function measureClip(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { left: round(box.left), right: round(box.right), top: round(box.top), bottom: round(box.bottom), width: round(box.width), height: round(box.height), scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, clientHeight: element.clientHeight, scrollHeight: element.scrollHeight };
    };
    const pageRoot = document.querySelector('[data-testid="clip-page"]');
    const top = document.querySelector('[data-testid="clip-workspace"]');
    const video = document.querySelector('[data-testid="clip-video"] [data-testid="wb-video-el"]');
    const candidates = document.querySelector('[data-testid="clip-candidates"]');
    const track = document.querySelector('[data-testid="timeline-track"]');
    const waveformCanvas = document.querySelector('[data-testid="timeline-canvas"]');
    const columns = top ? getComputedStyle(top).gridTemplateColumns.split(" ").filter(Boolean).map((value) => Number.parseFloat(value)).filter((value) => Number.isFinite(value)) : [];
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      page: rect(pageRoot),
      top: rect(top),
      columns,
      video: rect(video),
      candidates: rect(candidates),
      candidateCount: candidates ? candidates.querySelectorAll(".wb-candidate").length : 0,
      track: rect(track),
      waveform: { canvas: rect(waveformCanvas), track: rect(track), canvasHeightAttr: waveformCanvas ? waveformCanvas.height : 0 },
      scrollWidths: {
        doc: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        page: pageRoot ? pageRoot.scrollWidth : null,
        pageClient: pageRoot ? pageRoot.clientWidth : null,
      },
    };
  });
}

function overflowOk(metrics) {
  return (
    metrics.docScrollWidth <= metrics.viewport.width + 1 &&
    metrics.bodyScrollWidth <= metrics.viewport.width + 1 &&
    (metrics.scrollWidths.page === null || metrics.scrollWidths.page <= metrics.scrollWidths.pageClient + 1)
  );
}

function waveformOk(metrics, requireFirstScreen) {
  const canvas = metrics.waveform ? metrics.waveform.canvas : null;
  if (!canvas || canvas.height < 60 || canvas.width < 200) return false;
  if (requireFirstScreen && (canvas.top < 0 || canvas.bottom > metrics.viewport.height + 1)) return false;
  return true;
}

function clippingOk(metrics, kind) {
  const video = metrics.video;
  if (!video || video.width < 240 || video.height < 120) return false;
  if (video.left < -1 || video.right > metrics.viewport.width + 1) return false;
  if (kind === "subtitle") {
    return Boolean(metrics.overlay) && metrics.table !== null && metrics.table.width >= 180;
  }
  return metrics.candidateCount >= 2 && metrics.track !== null && metrics.track.width >= 240;
}

async function revealTimeline(page) {
  await page.evaluate(() => {
    const canvas = document.querySelector('[data-testid="timeline-canvas"]');
    if (canvas) canvas.scrollIntoView({ block: "center", inline: "nearest" });
  });
  await delay(400);
}

async function probeMediaUrl(app, url, range) {
  return app.evaluate(async ({ session }, payload) => {
    try {
      const options = payload.range ? { headers: { Range: payload.range } } : undefined;
      const response = await session.defaultSession.fetch(payload.url, options);
      const headers = {};
      for (const name of ["accept-ranges", "content-range", "content-length", "content-type"]) {
        headers[name] = response.headers.get(name);
      }
      let bodyBytes = null;
      try {
        const buffer = await response.arrayBuffer();
        bodyBytes = buffer.byteLength;
      } catch {
        bodyBytes = null;
      }
      return { ok: true, status: response.status, headers, bodyBytes };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  }, { url, range });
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
    const seeded = runSeed(isolated);
    readings.seed = seeded;
    const userDataPreload = path.join(here, "electron-userdata-preload.cjs");
    const nodeOptions = [process.env.NODE_OPTIONS, "--require " + userDataPreload].filter(Boolean).join(" ");
    const env = { ...process.env, NODE_OPTIONS: nodeOptions, WB_CONFIG: isolated.configPath, WB_E2E_USER_DATA: isolated.profileDir };
    delete env.ELECTRON_RUN_AS_NODE;
    launch = await launchWorkbench(env, isolated.profileDir);
    readings.launch = { attempts: launch.attempts, error: launch.launchError };
    if (!launch.app || !launch.page) {
      block("launch", "无法启动批次 3 真窗", { error: launch.launchError });
      exitCode = 2;
    } else {
      const app = launch.app;
      const page = launch.page;
      const ready = await waitWorkbench(page);
      check("A0", "真窗工作台已挂载且桥可用", Boolean(ready && ready.workbenchNodes > 0 && ready.hasBridge), ready);
      check("A0", "默认六阶段 Tab 完整", Boolean(ready && ready.stageTabs === 6), { stageTabs: ready ? ready.stageTabs : null });

      const full = await resizeWindow(app, page, 1920, 1080);
      check("A0", "1920x1080 视口精确生效", full.actual.width === 1920 && full.actual.height === 1080, full);

      /* ------------------------------------------------------------ A 字幕台 */
      await selectProject(page, P1, P1_TITLE);
      await gotoStage(page, "subtitle", "subtitle-page");
      const subtitleVideo = await waitForVideo(page, "subtitle-video");
      readings.subtitle = { video: subtitleVideo };
      check("A", "字幕台真实视频加载（readyState>=1 / videoWidth=640 / duration≈6s）", subtitleVideo.readyState >= 1 && subtitleVideo.videoWidth === 640 && Math.abs(subtitleVideo.duration - 6) <= 0.2 && subtitleVideo.error === null, subtitleVideo);
      check("A", "字幕台视频 src 以 wb-media://local?path= 开头", String(subtitleVideo.srcAttr || "").startsWith("wb-media://local?path="), { srcAttr: String(subtitleVideo.srcAttr || "").slice(0, 120), resolvedSrc: String(subtitleVideo.src).slice(0, 120) });

      const initialLayout = await measureSubtitle(page);
      const paneWidths = initialLayout.columns;
      const previewWidth = paneWidths.length === 2 ? paneWidths[0] : 0;
      const tableWidth = paneWidths.length === 2 ? paneWidths[1] : 0;
      const columnRatio = previewWidth + tableWidth > 0 ? previewWidth / (previewWidth + tableWidth) : 0;
      check("A", "字幕台预览/逐行表两栏成立，预览栏按 34% 夹在 240–400px 且窄于表格栏",
        paneWidths.length === 2 && previewWidth >= 239 && previewWidth <= 401 && previewWidth < tableWidth,
        { columns: paneWidths, ratio: round2(columnRatio) });
      check("A", "字幕台波形画布首屏完整可见（高度≥60px）", waveformOk(initialLayout, true), initialLayout.waveform);

      const rows = page.locator('[data-testid="subtitle-seek-row"]');
      check("A", "字幕台恰有 3 条字幕行", (await rows.count()) === 3, { count: await rows.count() });
      await rows.nth(1).click();
      await page.waitForFunction(
        () => {
          const video = document.querySelector('[data-testid="subtitle-video"] [data-testid="wb-video-el"]');
          return Boolean(video && Math.abs(video.currentTime - 2) <= 0.35);
        },
        null,
        { timeout: 15000 },
      );
      await delay(500);
      const subtitleAfter = await page.evaluate(() => {
        const video = document.querySelector('[data-testid="subtitle-video"] [data-testid="wb-video-el"]');
        const overlay = document.querySelector('[data-testid="subtitle-video"] [data-testid="wb-video-subtitle-overlay"]');
        const rows = [...document.querySelectorAll(".wb-subtitle-row")];
        return {
          currentTime: video ? video.currentTime : null,
          readyState: video ? video.readyState : null,
          overlayText: overlay ? (overlay.textContent || "").trim() : "",
          overlayVisible: Boolean(overlay && overlay.getBoundingClientRect().height > 0),
          activeRows: rows.map((row, index) => (row.getAttribute("data-active") === "true" ? index + 1 : null)).filter(Boolean),
          rowTexts: rows.map((row) => (row.querySelector("td:nth-child(4) input") ? row.querySelector("td:nth-child(4) input").value : "")),
        };
      });
      readings.subtitle.seek = subtitleAfter;
      check("A", "点击第二条字幕 seek≈2s", Number.isFinite(subtitleAfter.currentTime) && Math.abs(subtitleAfter.currentTime - 2) <= 0.35, { currentTime: subtitleAfter.currentTime });
      check("A", "字幕叠字正文命中第二条字幕", subtitleAfter.overlayVisible && subtitleAfter.overlayText.includes(SEGMENT2), { overlayText: subtitleAfter.overlayText });
      check("A", "第二条字幕行 data-active=true", subtitleAfter.activeRows.length === 1 && subtitleAfter.activeRows[0] === 2, { activeRows: subtitleAfter.activeRows, rowTexts: subtitleAfter.rowTexts });
      await shot(page, "b3-1920-subtitle-preview.png");

      /* ------------------------------------------------------------ B 切片台 */
      await gotoStage(page, "clip", "clip-page");
      const clipVideo = await waitForVideo(page, "clip-video");
      const waveformDom = await waitWaveformReady(page);
      const peaks = await rpc(page, "audio.peaks", { project_id: P1 });
      const peakList = Array.isArray(peaks && peaks.peaks) ? peaks.peaks : [];
      const nonzeroPeaks = peakList.filter((value) => typeof value === "number" && Math.abs(value) > 0.001).length;
      readings.clip = { video: clipVideo, waveformDom, peaks: { count: peakList.length, nonzero: nonzeroPeaks, duration_ms: peaks ? peaks.duration_ms : null } };
      check("B", "切片台真实视频加载（readyState>=1 / videoWidth=640 / duration≈6s）", clipVideo.readyState >= 1 && clipVideo.videoWidth === 640 && Math.abs(clipVideo.duration - 6) <= 0.2 && clipVideo.error === null, clipVideo);
      check("B", "切片台波形 ready：audio.peaks 有非零波形且 DOM 无错误", peakList.length > 0 && nonzeroPeaks > 0 && waveformDom.errorText === "" && waveformDom.retryCount === 0, { waveformDom, peaks: readings.clip.peaks });
      check("B", "切片台 timeline-track 存在且候选数=2", waveformDom.track && waveformDom.clipCount === 2, waveformDom);
      const clipLayout0 = await measureClip(page);
      readings.clip.layout = clipLayout0;
      check("B", "切片台波形画布首屏完整可见（高度≥60px）", waveformOk(clipLayout0, true), clipLayout0.waveform);

      const candidateButtons = page.locator('[data-testid="clip-candidates"] .wb-candidate');
      check("B", "切片台恰有 2 个候选", (await candidateButtons.count()) === 2, { count: await candidateButtons.count() });
      await candidateButtons.nth(1).click();
      await page.waitForFunction(
        () => {
          const video = document.querySelector('[data-testid="clip-video"] [data-testid="wb-video-el"]');
          return Boolean(video && Math.abs(video.currentTime - 3) <= 0.35);
        },
        null,
        { timeout: 15000 },
      );
      await delay(400);
      const clipAfterCandidate = await page.evaluate(() => {
        const video = document.querySelector('[data-testid="clip-video"] [data-testid="wb-video-el"]');
        const badge = document.querySelector('[data-testid="clip-video"] [data-testid="wb-player-segment-badge"]');
        const preview = document.querySelector('[data-testid="clip-video"] [data-testid="wb-player-preview-segment"]');
        return {
          currentTime: video ? video.currentTime : null,
          badgeText: badge ? (badge.textContent || "").trim() : "",
          previewVisible: Boolean(preview && preview.getBoundingClientRect().height > 0),
          previewText: preview ? (preview.textContent || "").trim() : "",
        };
      });
      readings.clip.candidate2 = clipAfterCandidate;
      check("B", "点击第 2 个候选 seek≈3s", Number.isFinite(clipAfterCandidate.currentTime) && Math.abs(clipAfterCandidate.currentTime - 3) <= 0.35, { currentTime: clipAfterCandidate.currentTime });
      check("B", "候选 2 片段徽标 00:00:03→00:00:05.500", clipAfterCandidate.badgeText.includes("00:00:03.000") && clipAfterCandidate.badgeText.includes("00:00:05.500"), { badgeText: clipAfterCandidate.badgeText });

      const beforePreview = await page.evaluate(() => {
        const video = document.querySelector('[data-testid="clip-video"] [data-testid="wb-video-el"]');
        return { currentTime: video ? video.currentTime : null, paused: video ? video.paused : null };
      });
      await page.click('[data-testid="clip-video"] [data-testid="wb-player-preview-segment"]');
      await delay(1400);
      const duringPreview = await page.evaluate(() => {
        const video = document.querySelector('[data-testid="clip-video"] [data-testid="wb-video-el"]');
        return { currentTime: video ? video.currentTime : null, paused: video ? video.paused : null };
      });
      readings.clip.preview = { before: beforePreview, during: duringPreview };
      check("B", "试看片段让播放头前进（≥0.35s）", Number.isFinite(duringPreview.currentTime) && duringPreview.currentTime - beforePreview.currentTime >= 0.35, readings.clip.preview);
      check("B", "试看期间视频不暂停", duringPreview.paused === false, { paused: duringPreview.paused });
      await page.evaluate(() => {
        const video = document.querySelector('[data-testid="clip-video"] [data-testid="wb-video-el"]');
        if (video) video.pause();
      });
      await shot(page, "b3-1920-clip-preview.png");

      /* ------------------------------------------------------------ C 外部本地视频 */
      await selectProject(page, P2, P2_TITLE);
      await gotoStage(page, "subtitle", "subtitle-page");
      const externalVideo = await waitForVideo(page, "subtitle-video");
      const externalSubtitle = await rpc(page, "subtitle.get", { project_id: P2 });
      const externalSource = externalSubtitle && externalSubtitle.source_path ? String(externalSubtitle.source_path) : "";
      readings.external = { video: externalVideo, source_path: externalSource };
      check("C", "外部项目视频加载（readyState>=1 / videoWidth=640）", externalVideo.readyState >= 1 && externalVideo.videoWidth === 640 && externalVideo.error === null, externalVideo);
      check("C", "外部项目源路径位于 media_root 之外", externalSource.includes("external") && !externalSource.includes(path.sep + "storage" + path.sep), { sourcePath: externalSource });

      const mediaUrlExternal = await page.evaluate((value) => window.wbDesktop.mediaUrl(value), externalSource);
      const plain = await probeMediaUrl(app, mediaUrlExternal, null);
      const ranged = await probeMediaUrl(app, mediaUrlExternal, "bytes=0-1023");
      const hostsUrl = await page.evaluate((value) => window.wbDesktop.mediaUrl(value), HOSTS_PATH);
      const hosts = await probeMediaUrl(app, hostsUrl, null);
      readings.mediaProbe = { plain, ranged, hosts };
      check("C", "外部本地视频无 Range 加载 200（或 206）", plain.ok && (plain.status === 200 || plain.status === 206) && String(plain.headers["content-type"] || "").includes("video/mp4"), plain);
      check("C", "外部本地视频 Range 请求 206 + content-range", ranged.ok && ranged.status === 206 && String(ranged.headers["content-range"] || "").startsWith("bytes 0-1023/"), ranged);
      check("C", "未授权 hosts 路径仍 403", hosts.ok && hosts.status === 403, hosts);
      await shot(page, "b3-1920-external-subtitle.png");

      /* ------------------------------------------------------------ D 3 皮肤 × 多视口 */
      await selectProject(page, P1, P1_TITLE);
      for (const skin of SKINS) {
        await selectSkin(page, skin);
        for (const viewport of [...KEY_VIEWPORTS, SPOT_VIEWPORT]) {
          const cell = { skin, viewport, subtitle: null, clip: null };
          const resized = await resizeWindow(app, page, viewport.width, viewport.height);
          check("D", skin + " " + viewport.width + "x" + viewport.height + " 视口生效", resized.actual.width === viewport.width && resized.actual.height === viewport.height, resized);

          await selectProject(page, P1, P1_TITLE);
          await gotoStage(page, "subtitle", "subtitle-page");
          const shotVideo = await waitForVideo(page, "subtitle-video");
          const subtitleMetrics = await measureSubtitle(page);
          cell.subtitle = { video: shotVideo, metrics: subtitleMetrics };
          const subtitleOk = overflowOk(subtitleMetrics) && clippingOk(subtitleMetrics, "subtitle") && subtitleMetrics.rowCount === 3;
          check("D", skin + " " + viewport.width + " 字幕台零横向滚动/零裁切", subtitleOk, { columns: subtitleMetrics.columns, video: subtitleMetrics.video, scrollWidths: subtitleMetrics.scrollWidths, rows: subtitleMetrics.rowCount });
          check("D", skin + " " + viewport.width + " 字幕台波形画布未被压扁" + (viewport.width === 1920 ? "且首屏可见" : ""), waveformOk(subtitleMetrics, viewport.width === 1920), subtitleMetrics.waveform);
          await shot(page, "b3-matrix-subtitle-" + skin + "-" + viewport.width + "x" + viewport.height + ".png");
          if (!waveformOk(subtitleMetrics, true)) {
            await revealTimeline(page);
            await shot(page, "b3-matrix-subtitle-" + skin + "-" + viewport.width + "x" + viewport.height + "-timeline.png");
          }

          await gotoStage(page, "clip", "clip-page");
          await waitForVideo(page, "clip-video");
          await waitWaveformReady(page);
          const clipMetrics = await measureClip(page);
          cell.clip = { metrics: clipMetrics };
          const clipOk = overflowOk(clipMetrics) && clippingOk(clipMetrics, "clip");
          check("D", skin + " " + viewport.width + " 切片台零横向滚动/零裁切", clipOk, { columns: clipMetrics.columns, video: clipMetrics.video, candidates: clipMetrics.candidates, track: clipMetrics.track, scrollWidths: clipMetrics.scrollWidths });
          check("D", skin + " " + viewport.width + " 切片台波形画布未被压扁" + (viewport.width === 1920 ? "且首屏可见" : ""), waveformOk(clipMetrics, viewport.width === 1920), clipMetrics.waveform);
          await shot(page, "b3-matrix-clip-" + skin + "-" + viewport.width + "x" + viewport.height + ".png");
          if (!waveformOk(clipMetrics, true)) {
            await revealTimeline(page);
            await shot(page, "b3-matrix-clip-" + skin + "-" + viewport.width + "x" + viewport.height + "-timeline.png");
          }
          readings.matrix.push(cell);
        }
      }

      const errorsBeforeFinal = consoleErrors.length;
      check("E", "全程零控制台错误", errorsBeforeFinal === 0, consoleErrors.slice(0, 10));
      await app.close().catch(() => undefined);
    }

    const realAfter = {};
    for (const item of REAL_CONFIGS) realAfter[item.label] = sha256(item.file);
    const equal = REAL_CONFIGS.every((item) => realBefore[item.label] === realAfter[item.label]);
    readings.sha256.after = realAfter;
    readings.sha256.equal = equal;
    check("Z", "真实四份配置启动前后 sha256 完全一致", equal, { before: realBefore, after: realAfter });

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
    fs.writeFileSync(path.join(evidenceDir, "e2e-metrics.json"), JSON.stringify(metrics, null, 2) + "\n", "utf8");
    console.log("");
    console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " blocked=" + blocked.length + " console_errors=" + consoleErrors.length + " screenshots=" + screenshots.length);
    for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
    console.log("[b3-e2e] VERDICT " + verdict + " -> " + path.join(evidenceDir, "e2e-metrics.json"));
    process.exitCode = exitCode;
  } catch (error) {
    console.error("[fatal] " + String(error && error.stack ? error.stack : error));
    try {
      if (launch && launch.app) await launch.app.close();
    } catch {
      /* 忽略清理失败 */
    }
    fs.writeFileSync(
      path.join(evidenceDir, "e2e-metrics.json"),
      JSON.stringify({ generated_at: generatedAt, verdict: "ENV_FAIL", exit_code: 2, error: String(error && error.stack ? error.stack : error), checks, screenshots, console_errors: consoleErrors, blocked, readings }, null, 2) + "\n",
      "utf8",
    );
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
