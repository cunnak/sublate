#!/usr/bin/env node
/**
 * e2e/phase1/s4-final-ui-checks.mjs —— Phase 1 S4 真 Electron 终验（Subagent B）。
 *
 * 覆盖三条真交互面：
 *   A. 发布页 YouTube 源：边界提示 → 输入新 BV → 点绑定 → 成功提示 → 刷新后
 *      publish.preview 与 publish_bvid 持久化回读（真后端，不 mock）。
 *   B. 设置页旧 Tab：模型 / 下载与网络两个既有 Tab 修改安全字段 → 保存 → 刷新
 *      → 后端 settings 与页面控件双回读。
 *   C. S1+S2+S3 同进程跨页串检：切片台 5 通道（默认 fcpxml）、总结台三模式与
 *      原生导出按钮、设置页 7 个 Tab 中「下载与网络」正常、全会话 0 console.error。
 *
 * 隔离：真实四份配置只读复制到 workspace 的 build/accept/phase1_s4/_tmp 下，
 * storage 段全部改到隔离目录；启动前/退出后逐字比对真实四份配置 sha256。
 *
 * 运行：node desktop/e2e/phase1/s4-final-ui-checks.mjs
 * 退出码：0 = PASS；1 = 有红；2 = 无法起窗/构建缺失（BLOCKED）。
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
const runRoot = path.join(repo, "build", "accept", "phase1_s4");
const outRoot = path.join(runRoot, "ui");
const tmpRoot = path.join(runRoot, "_tmp");
const electronExe = process.env.WB_E2E_ELECTRON || path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE = process.env.WB_PYTHON_EXE || path.join(os.homedir(), "Desktop", "<VENV_DIR>", ".venv", "Scripts", "python.exe");
const YT_TITLE = "S4 YouTube 发布绑定夹具";
const CLIP_TITLE = "S4 切片五通道夹具";
const NEW_BV = "BV1GJ411x7h7";
const BASE_URL_SENTINEL = "http://127.0.0.1:39191/v1";
const PROXY_SENTINEL = "http://127.0.0.1:7898";
const CHANNEL_ORDER = ["fcpxml", "otio", "premiere_xml", "bundle", "jianying"];

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = { seed: null, settings: null, publish: null, config: null, db: null };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REAL_CONFIGS = [
  { label: ".bili-scribe/config.yaml", file: path.join(os.homedir(), ".bili-scribe", "config.yaml") },
  { label: ".bili-scribe/workbench.json", file: path.join(os.homedir(), ".bili-scribe", "workbench.json") },
  { label: ".video-workbench/config.yaml", file: path.join(os.homedir(), ".video-workbench", "config.yaml") },
  { label: ".video-workbench/workbench.json", file: path.join(os.homedir(), ".video-workbench", "workbench.json") },
];

function check(group, name, pass, detail) {
  checks.push({ group, name, pass: Boolean(pass), detail: detail === undefined ? null : detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + " :: " + JSON.stringify(detail === undefined ? null : detail));
  return Boolean(pass);
}
function block(group, title, evidence) {
  blocked.push({ group, title, evidence });
  console.log("[BLOCKED] " + group + " :: " + title + " :: " + JSON.stringify(evidence));
}
function scrub(text) {
  let value = String(text == null ? "" : text);
  for (const prefix of [os.homedir(), repo, desktop, runRoot]) value = value.split(prefix).join("<REPO>");
  return value;
}
function sha256(file) {
  if (!fs.existsSync(file)) return null;
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function shot(page, name) {
  fs.mkdirSync(outRoot, { recursive: true });
  const file = path.join(outRoot, name);
  return page.screenshot({ path: file, animations: "disabled" }).then(() => {
    const bytes = fs.readFileSync(file);
    const info = { name, path: path.relative(repo, file).split(path.sep).join("/"), bytes: bytes.length };
    screenshots.push(info);
    console.log("[shot] " + name + " " + bytes.length + "B");
    return info;
  });
}
function makeIsolatedConfig() {
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpRoot, "run-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export", "logs"]) fs.mkdirSync(path.join(storage, child), { recursive: true });
  const temp = path.join(dir, "tmp");
  fs.mkdirSync(temp, { recursive: true });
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
  const realYamlPath = path.join(os.homedir(), ".video-workbench", "config.yaml");
  if (!fs.existsSync(realYamlPath)) throw new Error("找不到基准配置: " + realYamlPath);
  const realYaml = fs.readFileSync(realYamlPath, "utf8");
  const yamlBlock = "storage:\n" + Object.keys(paths).map((key) => "  " + key + ": " + quote(paths[key]) + "\n").join("");
  const isolatedYaml = realYaml.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, yamlBlock);
  if (isolatedYaml === realYaml) throw new Error("config.yaml storage 段未替换");
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(configPath, isolatedYaml, "utf8");
  const profileDir = path.join(dir, "electron-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  if (scrub(isolatedYaml).includes(os.homedir())) throw new Error("隔离配置仍指向真实 HOME");
  return { dir, configPath, storage, temp, profileDir, dbPath: path.join(storage, "bili-scribe.db") };
}
function runSeed(scriptName, extraEnv) {
  const scriptPath = path.join(here, scriptName);
  if (!fs.existsSync(scriptPath)) throw new Error("找不到夹具: " + scriptPath);
  const stdoutPath = path.join(isolated.dir, scriptName + ".stdout.json");
  const stderrPath = path.join(isolated.dir, scriptName + ".stderr.log");
  const outFd = fs.openSync(stdoutPath, "w");
  const errFd = fs.openSync(stderrPath, "w");
  let result;
  try {
    result = spawnSync(PYTHON_EXE, ["-u", scriptPath], {
      cwd: repo,
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        PYTHONPATH: repo,
        WB_CONFIG: isolated.configPath,
        WB_WORK_DIR: isolated.dir,
        WB_MEDIA_ROOT: path.join(isolated.storage, "media"),
        TEMP: isolated.temp,
        TMP: isolated.temp,
        TMPDIR: isolated.temp,
        ...extraEnv,
      },
      timeout: 300000,
      stdio: ["ignore", outFd, errFd],
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stdout = fs.existsSync(stdoutPath) ? fs.readFileSync(stdoutPath, "utf8") : "";
  const stderr = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
  const line = String(stdout).trim().split(/\r?\n/).filter(Boolean).pop() || "";
  let parsed = null;
  try { parsed = line ? JSON.parse(line) : null; } catch { parsed = null; }
  if (parsed && parsed.ok) return parsed;
  throw new Error(scriptName + " failed: status=" + (result ? result.status : "null") + " stderr=" + scrub((stderr.slice(-2500) || stdout.slice(-2500) || "no output")));
}
async function launchWorkbench(env, userDataDir) {
  let app = null;
  let page = null;
  let launchError = null;
  try {
    app = await electron.launch({ executablePath: electronExe, args: ["--user-data-dir=" + userDataDir, desktop], cwd: desktop, env, timeout: 90000 });
    page = await app.firstWindow({ timeout: 90000 });
    page.setDefaultTimeout(25000);
    page.on("console", (message) => { if (message.type() === "error") consoleErrors.push({ kind: "console", text: scrub(message.text()) }); });
    page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: scrub(error.message) }));
  } catch (error) {
    launchError = scrub(error && error.message ? error.message : error);
    if (app) await app.close().catch(() => {});
    app = null;
    page = null;
  }
  return { app, page, launchError };
}
async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  let snapshot = null;
  while (Date.now() < deadline) {
    snapshot = await page.evaluate(() => ({
      readyState: document.readyState,
      workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
      stageTabs: document.querySelectorAll("[data-stage-tab]").length,
      hasBridge: Boolean(window.wbDesktop),
    })).catch(() => snapshot);
    if (snapshot && snapshot.workbenchNodes > 0) break;
    await delay(250);
  }
  await delay(700);
  return snapshot;
}
async function selectProject(page, projectId, expectedTitle) {
  const currentTitle = await page.evaluate(() => {
    const node = document.querySelector('[data-testid="wb-project-title"]');
    return node ? (node.textContent || "").trim() : "";
  });
  if (currentTitle === expectedTitle) return true;
  await page.click('[data-testid="wb-project-trigger"]');
  await page.waitForSelector('[data-testid="wb-project-list"]', { state: "visible", timeout: 10000 });
  await page.click('[data-project-id="' + projectId + '"]');
  await page.waitForFunction((expected) => {
    const node = document.querySelector('[data-testid="wb-project-title"]');
    return node && (node.textContent || "").trim() === expected;
  }, expectedTitle, { timeout: 15000 });
  await delay(400);
  return true;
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
  await delay(500);
}
async function openSettings(page) {
  await page.click('[data-testid="topbar-settings"]');
  await page.waitForSelector('[data-testid="settings-page"]', { state: "visible", timeout: 20000 });
  await delay(300);
}
async function backToWorkbench(page) {
  await page.click('[data-testid="settings-back"]');
  await page.waitForSelector('[data-testid="wb-workbench"]', { state: "visible", timeout: 20000 });
  await delay(400);
}
async function settingsObject(page) {
  const raw = await page.evaluate(async () => await window.wbDesktop.rpc("app.settings.get", {}));
  return raw && raw.settings ? raw.settings : raw;
}
async function tabInfo(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('[data-testid^="settings-tab-"]')).map((node) => ({
    id: node.getAttribute("data-testid") || "",
    label: (node.textContent || "").trim(),
    active: node.getAttribute("data-active") === "true",
  })));
}
async function readPublishBound(page) {
  return page.evaluate(() => (document.querySelector('[data-testid="publish-bound"]')?.textContent || "").trim());
}
async function openPublishView(page, projectId, title) {
  await selectProject(page, projectId, title);
  await gotoStage(page, "summary", "summary-page");
  await page.click('[data-testid="summary-mode"] [data-mode="project"]');
  await page.waitForSelector('[data-testid="summary-page"]', { state: "visible", timeout: 15000 });
  await page.click('[data-testid="summary-view-publish"]');
  await page.waitForSelector('[data-testid="publish-youtube-boundary"]', { state: "visible", timeout: 20000 });
  await delay(400);
}
async function readChannels(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('[data-testid^="nle-channel-"]')).map((node) => ({
    key: node.getAttribute("data-channel") || "",
    order: Number(node.getAttribute("data-order") || -1),
    checked: node.getAttribute("aria-checked") || "",
    defaultBadge: Boolean(node.querySelector(".wb-nle__default")),
    text: (node.textContent || "").trim(),
  })));
}
async function checkBackendValue(page, predicateFnBody, expected) {
  return page.waitForFunction(new Function("expected", "return (async () => { " + predicateFnBody + " })();"), expected, { timeout: 20000 });
}
async function dbProjectRows(dbPath, projectIds) {
  const code = [
    "import json, os, sqlite3",
    "conn = sqlite3.connect(os.environ['WB_DB'])",
    "try:",
    "    cur = conn.cursor()",
    "    rows = cur.execute('SELECT id, publish_bvid, publish_aid FROM wb_project WHERE id IN (?, ?)', (os.environ['WB_ID1'], os.environ['WB_ID2'])).fetchall()",
    "    print(json.dumps([{'id': row[0], 'publish_bvid': row[1], 'publish_aid': row[2]} for row in rows], ensure_ascii=False))",
    "finally:",
    "    conn.close()",
  ].join("\n");
  const result = spawnSync(PYTHON_EXE, ["-c", code], {
    cwd: repo,
    env: { ...process.env, PYTHONIOENCODING: "utf-8", WB_DB: dbPath, WB_ID1: projectIds[0], WB_ID2: projectIds[1] },
    encoding: "utf8",
    timeout: 30000,
  });
  if (result.status !== 0) throw new Error("db check failed: " + scrub(result.stderr || result.stdout || "no output"));
  return JSON.parse(String(result.stdout || "[]").trim() || "[]");
}

let isolated = null;

async function main() {
  const generatedAt = new Date().toISOString();
  console.log("[info] node " + process.version + " | desktop=" + desktop.replace(repo, "<REPO>"));
  fs.mkdirSync(outRoot, { recursive: true });
  fs.mkdirSync(tmpRoot, { recursive: true });

  const realBefore = {};
  for (const item of REAL_CONFIGS) realBefore[item.label] = sha256(item.file);
  readings.config = { before: realBefore, after: null, equal: null };

  if (!fs.existsSync(electronExe)) {
    block("launch", "Electron 未安装", { reason: "找不到 electron.exe: " + scrub(electronExe) });
    writeResult(generatedAt, "BLOCKED", "找不到 electron.exe");
    console.log("S4_UI_CHECKS=BLOCKED");
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(path.join(desktop, "dist-electron", "electron", "main.js")) || !fs.existsSync(path.join(desktop, "dist", "index.html"))) {
    block("launch", "构建产物缺失", { reason: "先跑 npm run build" });
    writeResult(generatedAt, "BLOCKED", "构建产物缺失");
    console.log("S4_UI_CHECKS=BLOCKED");
    process.exitCode = 2;
    return;
  }

  let app = null;
  let page = null;
  try {
    isolated = makeIsolatedConfig();
    const seedS3 = runSeed("seed_s3_fixture.py", {
      WB_PROJECT_ID: "pj_s4_yt_" + Date.now(),
      WB_PROJECT_TITLE: YT_TITLE,
      WB_BILI_ID: "pj_s4_bili_" + Date.now(),
      WB_BILI_TITLE: "S4 B 站对照",
    });
    const seedS1 = runSeed("seed_fixture.py", {
      WB_PROJECT_ID: "pj_s4_clip_" + Date.now(),
      WB_PROJECT_TITLE: CLIP_TITLE,
    });
    readings.seed = { youtube: seedS3, clip: seedS1 };
    check("D", "隔离夹具两个项目种子成功", Boolean(seedS3.project_id && seedS1.project_id), { youtube: seedS3.project_id, clip: seedS1.project_id });

    const env = {
      ...process.env,
      WB_CONFIG: isolated.configPath,
      WB_E2E_USER_DATA: isolated.profileDir,
      WB_S4_PRODUCT: "1",
      WB_REPO_ROOT: repo,
      TEMP: isolated.temp,
      TMP: isolated.temp,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const launch = await launchWorkbench(env, isolated.profileDir);
    app = launch.app;
    page = launch.page;
    if (!app || !page) {
      block("launch", "无法启动真 Electron 窗口", { error: launch.launchError || "unknown" });
      writeResult(generatedAt, "BLOCKED", launch.launchError || "unknown");
      console.log("S4_UI_CHECKS=BLOCKED");
      process.exitCode = 2;
      return;
    }
    const ready = await waitWorkbench(page);
    check("D", "真窗工作台挂载且桥可用", Boolean(ready && ready.workbenchNodes > 0 && ready.hasBridge && ready.stageTabs >= 6), ready);

    // ---------------------------------------------------------------- A. 发布绑定
    await openPublishView(page, seedS3.project_id, YT_TITLE);
    const boundaryText = await page.evaluate(() => (document.querySelector('[data-testid="publish-youtube-boundary"]')?.textContent || "").trim());
    check("A", "YouTube 源发布页显示平台边界提示", boundaryText.includes("YouTube") && boundaryText.length > 10, boundaryText);
    const initialBound = await readPublishBound(page);
    check("A", "种子绑定的 BV1xx411c7mD 在发布面板回显", initialBound.includes("BV1xx411c7mD"), initialBound);
    const inputReady = await page.evaluate(() => ({
      input: Boolean(document.querySelector('[data-testid="publish-bind-input"]')),
      button: Boolean(document.querySelector('[data-testid="publish-bind"]')),
    }));
    check("A", "发布面板有绑定输入框与按钮", inputReady.input && inputReady.button, inputReady);

    await page.fill('[data-testid="publish-bind-input"]', NEW_BV);
    const bindHit = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="publish-bind"]');
      if (!el) return { missing: true };
      const body = el.closest(".wb-page__section-body");
      if (body) {
        const rect = el.getBoundingClientRect();
        const bodyRect = body.getBoundingClientRect();
        body.scrollTop += rect.top - bodyRect.top - (body.clientHeight - rect.height) / 2;
      }
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { missing: false, hitTestId: hit?.getAttribute("data-testid") || "", disabled: Boolean(el.disabled), visible: rect.height > 0 };
    });
    check("A", "绑定按钮在视口内且命中自身可点击", !bindHit.missing && !bindHit.disabled && bindHit.visible && bindHit.hitTestId === "publish-bind", bindHit);
    await page.click('[data-testid="publish-bind"]');
    await page.waitForSelector('[data-testid="publish-message"]', { state: "visible", timeout: 30000 });
    await delay(600);
    const bindMessage = await page.evaluate(() => (document.querySelector('[data-testid="publish-message"]')?.textContent || "").trim());
    check("A", "点击绑定后返回成功提示（正文契约已对齐）", /已.*绑定|绑定.*已/.test(bindMessage) && !/正文不能为空/.test(bindMessage), bindMessage);
    const boundAfterBind = await readPublishBound(page);
    check("A", "绑定成功后发布面板即时回显新 BV", boundAfterBind.includes(NEW_BV), boundAfterBind);
    const previewAfterBind = await page.evaluate(async (pid) => await window.wbDesktop.rpc("publish.preview", { project_id: pid }), seedS3.project_id);
    readings.publish = { previewAfterBind };
    check("A", "publish.preview 的 video.bvid 与 boundBvid 字段一致", previewAfterBind?.video?.bvid === NEW_BV && previewAfterBind?.video?.bound === true, previewAfterBind?.video);

    await page.reload({ waitUntil: "domcontentloaded" });
    await waitWorkbench(page);
    await openPublishView(page, seedS3.project_id, YT_TITLE);
    const boundAfterReload = await readPublishBound(page);
    check("A", "刷新页面后 publish_bvid 仍回显（真持久化）", boundAfterReload.includes(NEW_BV), boundAfterReload);
    const previewAfterReload = await page.evaluate(async (pid) => await window.wbDesktop.rpc("publish.preview", { project_id: pid }), seedS3.project_id);
    check("A", "刷新后 publish.preview 后端字段仍为新 BV", previewAfterReload?.video?.bvid === NEW_BV && previewAfterReload?.video?.bound === true, previewAfterReload?.video);
    await shot(page, "00-publish-bind-persisted.png");

    await gotoStage(page, "clip", "clip-page");
    await gotoStage(page, "summary", "summary-page");
    await page.click('[data-testid="summary-mode"] [data-mode="project"]');
    await page.click('[data-testid="summary-view-publish"]');
    await page.waitForSelector('[data-testid="publish-youtube-boundary"]', { state: "visible", timeout: 20000 });
    const boundAfterSwitch = await readPublishBound(page);
    check("A", "切到切片台再切回发布页仍回显新 BV", boundAfterSwitch.includes(NEW_BV), boundAfterSwitch);

    // ---------------------------------------------------------------- B. 设置旧 Tab
    await openSettings(page);
    const tabs = await tabInfo(page);
    check("B", "设置页 7 个旧 Tab 全部存在", tabs.length === 7 && ["appearance", "notify", "keymap", "storage", "model", "download", "about"].every((id) => tabs.some((tab) => tab.id === "settings-tab-" + id)), tabs);

    await page.click('[data-testid="settings-tab-model"]');
    await page.waitForSelector('[data-testid="settings-model"]', { state: "visible", timeout: 15000 });
    await delay(400);
    const providerCount = await page.evaluate(() => document.querySelectorAll('[data-testid="settings-model"] .settings-provider').length);
    check("B", "模型 Tab 渲染可保存的服务商卡片", providerCount > 0, { providerCount });
    const baseInput = page.locator('[data-testid="settings-model"] .settings-provider').first().locator("input.wb-input").nth(0);
    await baseInput.fill(BASE_URL_SENTINEL);
    await page.click('[data-testid="settings-provider-save-0"]');
    await page.waitForFunction(async (expected) => {
      const raw = await window.wbDesktop.rpc("app.settings.get", {});
      const settings = raw && raw.settings ? raw.settings : raw;
      return Boolean(settings && settings.llm && settings.llm.providers && settings.llm.providers[0] && settings.llm.providers[0].base_url === expected);
    }, BASE_URL_SENTINEL, { timeout: 20000 });
    await delay(500);
    const modelMessage = await page.evaluate(() => (document.querySelector('[data-testid="settings-message"]')?.textContent || "").trim());
    const settingsAfterModel = await settingsObject(page);
    readings.settings = { settingsAfterModel };
    check("B", "模型 Tab 保存后后端回读 base_url 一致", settingsAfterModel?.llm?.providers?.[0]?.base_url === BASE_URL_SENTINEL, { message: modelMessage, base_url: settingsAfterModel?.llm?.providers?.[0]?.base_url });

    await page.click('[data-testid="settings-tab-download"]');
    await page.waitForSelector('[data-testid="settings-download"]', { state: "visible", timeout: 15000 });
    const downloadPanel = await page.evaluate(() => ({
      quality: (document.querySelector('[data-testid="settings-download-quality"]')?.textContent || "").trim(),
      hasProxy: Boolean(document.querySelector('[data-testid="settings-download-proxy"]')),
      cookiesPick: Boolean(document.querySelector('[data-testid="settings-download-cookies-pick"]')),
      cookiesClear: Boolean(document.querySelector('[data-testid="settings-download-cookies-clear"]')),
      save: Boolean(document.querySelector('[data-testid="settings-download-save"]')),
    }));
    check("B", "下载与网络 Tab 控件完整（画质/代理/cookies/保存）", downloadPanel.quality.length > 0 && downloadPanel.hasProxy && downloadPanel.cookiesPick && downloadPanel.cookiesClear && downloadPanel.save, downloadPanel);
    await page.fill('[data-testid="settings-download-proxy"]', PROXY_SENTINEL);
    await page.click('[data-testid="settings-download-save"]');
    await page.waitForFunction(async (expected) => {
      const raw = await window.wbDesktop.rpc("app.settings.get", {});
      const settings = raw && raw.settings ? raw.settings : raw;
      return Boolean(settings && settings.download && settings.download.proxy === expected);
    }, PROXY_SENTINEL, { timeout: 20000 });
    await delay(500);
    const downloadMessage = await page.evaluate(() => (document.querySelector('[data-testid="settings-message"]')?.textContent || "").trim());
    const settingsAfterDownload = await settingsObject(page);
    check("B", "下载 Tab 保存后后端回读 proxy 一致", settingsAfterDownload?.download?.proxy === PROXY_SENTINEL, { message: downloadMessage, proxy: settingsAfterDownload?.download?.proxy });
    await shot(page, "01-settings-legacy-tabs-saved.png");

    await backToWorkbench(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitWorkbench(page);
    await openSettings(page);
    await page.click('[data-testid="settings-tab-model"]');
    await page.waitForSelector('[data-testid="settings-model"]', { state: "visible", timeout: 15000 });
    await delay(500);
    const modelInputAfterReload = await page.locator('[data-testid="settings-model"] .settings-provider').first().locator("input.wb-input").nth(0).inputValue();
    check("B", "刷新后模型 Tab 控件回读 base_url 一致", modelInputAfterReload === BASE_URL_SENTINEL, { value: modelInputAfterReload });
    await page.click('[data-testid="settings-tab-download"]');
    await page.waitForSelector('[data-testid="settings-download"]', { state: "visible", timeout: 15000 });
    await delay(500);
    const proxyInputAfterReload = await page.locator('[data-testid="settings-download-proxy"]').inputValue();
    const settingsAfterReload = await settingsObject(page);
    check("B", "刷新后下载 Tab 控件回读 proxy 一致", proxyInputAfterReload === PROXY_SENTINEL, { value: proxyInputAfterReload });
    check("B", "刷新后后端 settings 双字段仍一致", settingsAfterReload?.llm?.providers?.[0]?.base_url === BASE_URL_SENTINEL && settingsAfterReload?.download?.proxy === PROXY_SENTINEL, { base_url: settingsAfterReload?.llm?.providers?.[0]?.base_url, proxy: settingsAfterReload?.download?.proxy });
    await backToWorkbench(page);

    // ---------------------------------------------------------------- C. 跨页串检
    await selectProject(page, seedS1.project_id, CLIP_TITLE);
    await gotoStage(page, "clip", "clip-page");
    await page.waitForSelector('[data-testid="clip-candidates"]', { state: "visible", timeout: 20000 });
    const candidateCount = await page.evaluate(() => document.querySelectorAll('[data-testid="clip-candidate-checkbox"]').length);
    check("C", "切片台加载 3 个真实候选", candidateCount >= 3, { candidateCount });
    await page.waitForSelector('[data-testid="nle-channels"]', { state: "visible", timeout: 20000 });
    await delay(600);
    const channels = await readChannels(page);
    check("C", "NLE 五通道齐全且渲染顺序 fcpxml→otio→premiere_xml→bundle→jianying", channels.length === 5 && JSON.stringify(channels.map((item) => item.key)) === JSON.stringify(CHANNEL_ORDER), channels.map((item) => item.key));
    check("C", "NLE 默认通道为 fcpxml 且处于选中态", channels[0]?.key === "fcpxml" && channels[0]?.checked === "true" && channels[0]?.defaultBadge === true, channels[0]);
    const deliverButton = await page.evaluate(() => ({
      exists: Boolean(document.querySelector('[data-testid="nle-deliver-button"]')),
      text: (document.querySelector('[data-testid="nle-deliver-button"]')?.textContent || "").trim(),
    }));
    check("C", "NLE 交付按钮存在", deliverButton.exists && deliverButton.text.length > 0, deliverButton);
    await shot(page, "02-cross-slice-nle.png");

    await selectProject(page, seedS3.project_id, YT_TITLE);
    await gotoStage(page, "summary", "summary-page");
    const modes = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="summary-mode"] [data-mode]')).map((node) => ({
      mode: node.getAttribute("data-mode") || "",
      pressed: node.getAttribute("aria-pressed") || "",
      label: (node.textContent || "").trim(),
    })));
    check("C", "总结台三模式齐全（项目总结/轻量总结/合集综述）", modes.length === 3 && modes.map((item) => item.mode).join(",") === "project,light,collection" && modes.every((item) => item.label.length > 0), modes);
    await page.click('[data-testid="summary-mode"] [data-mode="light"]');
    await page.waitForSelector('[data-testid="summary-light-section"]', { state: "visible", timeout: 20000 });
    check("C", "轻量总结模式页面正常渲染", true, { mode: "light" });
    await page.click('[data-testid="summary-mode"] [data-mode="collection"]');
    await page.waitForSelector('[data-testid="summary-collection-page"]', { state: "visible", timeout: 20000 });
    check("C", "合集综述模式页面正常渲染", true, { mode: "collection" });
    await page.click('[data-testid="summary-mode"] [data-mode="project"]');
    await page.waitForSelector('[data-testid="summary-page"]', { state: "visible", timeout: 20000 });
    await page.click('[data-testid="summary-view-draft"]');
    await page.waitForSelector('[data-testid="summary-editor-section"]', { state: "visible", timeout: 20000 });
    await page.click('[data-testid="summary-export"]');
    await page.waitForSelector('[data-testid="summary-export-panel"]', { state: "visible", timeout: 15000 });
    const exportPanel = await page.evaluate(() => ({
      submit: Boolean(document.querySelector('[data-testid="summary-export-submit"]')),
      submitText: (document.querySelector('[data-testid="summary-export-submit"]')?.textContent || "").trim(),
      format: (document.querySelector('[data-testid="summary-export-format"]')?.textContent || "").trim(),
      panelText: (document.querySelector('[data-testid="summary-export-panel"]')?.textContent || "").slice(0, 300),
    }));
    check("C", "总结台原生导出按钮与格式选择正常", exportPanel.submit && exportPanel.submitText.length > 0 && exportPanel.format.length > 0, exportPanel);
    await shot(page, "03-cross-slice-summary-export.png");

    await openSettings(page);
    const tabsFinal = await tabInfo(page);
    check("C", "设置页 7 Tab 中「下载与网络」Tab 正常", tabsFinal.length === 7 && tabsFinal.some((tab) => tab.id === "settings-tab-download"), tabsFinal);
    await page.click('[data-testid="settings-tab-download"]');
    await page.waitForSelector('[data-testid="settings-download"]', { state: "visible", timeout: 15000 });
    check("C", "跨页串检末尾下载与网络面板仍可渲染", Boolean(await page.$('[data-testid="settings-download-save"]')), { tab: "download" });

    const failedBeforeConsole = checks.filter((entry) => !entry.pass);
    check("C", "全会话 0 个 console.error / pageerror（排除 favicon/DevTools/Autofill）", effectiveConsoleErrors().length === 0, effectiveConsoleErrors().slice(0, 5));
    void failedBeforeConsole;
  } catch (error) {
    console.error("[fatal] " + scrub(error && error.stack ? error.stack : error));
    writeResult(generatedAt, "FAIL", scrub(error && error.message ? error.message : error), checks.filter((entry) => !entry.pass));
    if (app) await app.close().catch(() => {});
    process.exitCode = 1;
    return;
  }

  if (app) await app.close().catch(() => {});
  await delay(500);

  const realAfter = {};
  for (const item of REAL_CONFIGS) realAfter[item.label] = sha256(item.file);
  const configEqual = REAL_CONFIGS.every((item) => realBefore[item.label] === realAfter[item.label]);
  readings.config.after = realAfter;
  readings.config.equal = configEqual;
  check("D", "真实四份配置启动前后 sha256 完全一致", configEqual, { before: realBefore, after: realAfter });

  try {
    const rows = await dbProjectRows(isolated.dbPath, [readings.seed.youtube.project_id, readings.seed.clip.project_id]);
    readings.db = rows;
    const ytRow = rows.find((row) => row.id === readings.seed.youtube.project_id);
    check("D", "隔离库 wb_project.publish_bvid 落盘为新 BV", Boolean(ytRow && ytRow.publish_bvid === NEW_BV), ytRow);
  } catch (error) {
    check("D", "隔离库 publish_bvid 可读并落盘", false, scrub(error && error.message ? error.message : error));
  }

  check("D", "隔离配置存在且未被真实配置替换", Boolean(isolated && fs.existsSync(isolated.configPath) && fs.existsSync(isolated.dbPath)), { config: Boolean(isolated && fs.existsSync(isolated.configPath)), db: Boolean(isolated && fs.existsSync(isolated.dbPath)) });

  const failed = checks.filter((entry) => !entry.pass);
  writeResult(generatedAt, failed.length === 0 ? "PASS" : "FAIL", null, failed);
  console.log("S4_UI_CHECKS=" + (failed.length === 0 ? "PASS" : "FAIL"));
  process.exitCode = failed.length === 0 ? 0 : 1;
}

function effectiveConsoleErrors() {
  return consoleErrors.filter((entry) => !/favicon|DevTools|Autofill/i.test(entry.text));
}

function writeResult(generatedAt, status, reason, failed = []) {
  try {
    fs.mkdirSync(outRoot, { recursive: true });
    const payload = {
      status,
      generatedAt,
      reason: reason ? scrub(reason) : null,
      ok: checks.filter((entry) => entry.pass).length,
      red: failed.length,
      total: checks.length,
      checks,
      screenshots,
      consoleErrors,
      readings,
      blocked,
      isolated: isolated ? { dir: path.relative(repo, isolated.dir).split(path.sep).join("/"), config: path.relative(repo, isolated.configPath).split(path.sep).join("/") } : null,
    };
    fs.writeFileSync(path.join(outRoot, "s4-ui-report.json"), JSON.stringify(payload, null, 2), "utf8");
  } catch (error) {
    console.log("[warn] 写 s4-ui-report.json 失败：" + scrub(error && error.message ? error.message : error));
  }
}

main().catch((error) => {
  console.error("[fatal] " + scrub(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
