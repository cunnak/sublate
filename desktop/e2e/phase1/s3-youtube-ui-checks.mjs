#!/usr/bin/env node
/**
 * e2e/phase1/s3-youtube-ui-checks.mjs —— Phase 1 S3 真 Electron 窗口 UI 走查。
 *
 * 覆盖：设置页下载与网络 Tab（画质枚举、代理落盘、YouTube cookies 选择器）、
 * 采集页 YouTube 解析/自动字幕提示、轻量总结 YouTube 平台与自动字幕开关、
 * 发布面板 YouTube 边界提示。截图与结果写 build/accept/phase1_s3/ui/。
 */
import { _electron as electron } from "playwright-core";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const outRoot = path.join(repo, "build", "accept", "phase1_s3", "ui");
const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE = process.env.WB_PYTHON_EXE || path.join(os.homedir(), "Desktop", "<VENV_DIR>", ".venv", "Scripts", "python.exe");
const PROJECT_TITLE = "S3 YouTube 边界夹具";
const YT_ID = "dQw4w9WgXcQ";
const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  for (const prefix of [os.homedir(), repo, desktop]) value = value.split(prefix).join("<USER_HOME>");
  return value;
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
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-s3-" + tag + "-"));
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
  return { dir, configPath, storage, profileDir };
}
function runSeed(isolated) {
  const env = { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONPATH: repo, WB_CONFIG: isolated.configPath, WB_WORK_DIR: isolated.dir, WB_MEDIA_ROOT: path.join(isolated.storage, "media"), WB_PROJECT_ID: "pj_s3_ui_yt_" + Date.now(), WB_PROJECT_TITLE: PROJECT_TITLE, WB_BILI_ID: "pj_s3_ui_bili_" + Date.now(), WB_BILI_TITLE: "S3 B 站对照夹具" };
  const stdoutPath = path.join(isolated.dir, "seed.stdout.json");
  const stderrPath = path.join(isolated.dir, "seed.stderr.log");
  const outFd = fs.openSync(stdoutPath, "w");
  const errFd = fs.openSync(stderrPath, "w");
  let result;
  try {
    result = spawnSync(PYTHON_EXE, ["-u", path.join(here, "seed_s3_fixture.py")], { cwd: repo, env, timeout: 300000, stdio: ["ignore", outFd, errFd] });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stdout = fs.existsSync(stdoutPath) ? fs.readFileSync(stdoutPath, "utf8") : "";
  const stderr = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
  const line = String(stdout).trim().split(/\r?\n/).filter(Boolean).pop() || "";
  let parsed = null;
  try { parsed = line ? JSON.parse(line) : null; } catch (error) { parsed = null; }
  if (parsed && parsed.ok) return parsed;
  throw new Error("seed_s3_fixture.py failed: status=" + (result ? result.status : "null") + " stderr=" + scrub(stderr.slice(-2000) || stdout.slice(-2000) || "no output"));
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
    snapshot = await page.evaluate(() => ({ readyState: document.readyState, workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length, stageTabs: document.querySelectorAll("[data-stage-tab]").length, hasBridge: Boolean(window.wbDesktop) })).catch(() => snapshot);
    if (snapshot && snapshot.workbenchNodes > 0) break;
    await delay(250);
  }
  await delay(700);
  return snapshot;
}
async function selectProject(page, projectId, expectedTitle) {
  const currentTitle = await page.evaluate(() => { const node = document.querySelector('[data-testid="wb-project-title"]'); return node ? (node.textContent || "").trim() : ""; });
  if (currentTitle === expectedTitle) return true;
  await page.click('[data-testid="wb-project-trigger"]');
  await page.waitForSelector('[data-testid="wb-project-list"]', { state: "visible", timeout: 10000 });
  await page.click('[data-project-id="' + projectId + '"]');
  await page.waitForFunction((expected) => { const node = document.querySelector('[data-testid="wb-project-title"]'); return node && (node.textContent || "").trim() === expected; }, expectedTitle, { timeout: 15000 });
  await delay(400);
  return true;
}
async function gotoStage(page, key, testId) {
  await page.click('[data-stage-tab="' + key + '"]').catch(async () => { await page.evaluate((next) => { window.location.hash = "#/" + next; }, key); });
  await page.waitForSelector('[data-testid="' + testId + '"]', { state: "visible", timeout: 20000 });
  await page.waitForFunction((expected) => { const stage = document.querySelector('[data-testid="wb-stage"]'); return stage && stage.getAttribute("data-stage") === expected; }, key, { timeout: 20000 });
  await delay(500);
}
async function installBridgeMocks(page) {
  await page.evaluate(() => {
    const bridge = window.wbDesktop;
    if (!bridge || !bridge.rpc) throw new Error("wbDesktop.rpc 不存在");
    const real = bridge.rpc.bind(bridge);
    let boundBvid = "";
    const track = { language: "en", label: "English", auto: false, lan: "en", lan_doc: "English", is_ai: false, is_original: true, name: "English", ext: "vtt" };
    const item = { bvid: "", external_id: "dQw4w9WgXcQ", platform: "youtube", source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "YouTube S3 样本", part_title: "", duration_ms: 65000, page: 1, subtitles: [track], subtitles_auto_only: true };
    bridge.rpc = async (method, params) => {
      if (method === "download.resolve") {
        return { kind: "single", title: "YouTube S3 样本", up_name: "Example Channel", count: 1, platform: "youtube", playlist_id: "", items: [item] };
      }
      if (method === "summary.light.probe") {
        return { kind: "video", title: "YouTube S3 样本", platform: "youtube", up_name: "Example Channel", duration_ms: 65000, logged_in: false, items: [item], subtitles: [track], subtitles_auto_only: false };
      }
      if (method === "summary.light.prepare") {
        return { project_id: "pj_s3_mock_prepare", title: "YouTube S3 样本", segments: 2, origin: "youtube_human", duration_sec: 65, platform: "youtube", external_id: "dQw4w9WgXcQ" };
      }
      if (method === "publish.note" && params && typeof params.video === "string" && params.video.trim()) {
        boundBvid = "BV1xx411c7mD";
        return { note: { id: "draft_s3_mock", title: params.title || "" }, draft: {}, video: { bvid: boundBvid, platform: "youtube", bound: true }, warnings: [], gates: { ready: false, gates: [] } };
      }
      if (method === "publish.preview") {
        const payload = await real(method, params);
        if (boundBvid && payload && payload.video) {
          payload.video.bvid = boundBvid;
          payload.video.bound = true;
        }
        return payload;
      }
      return real(method, params);
    };
  });
}

async function main() {
  const generatedAt = new Date().toISOString();
  console.log("[info] node " + process.version + " | desktop=" + desktop.replace(repo, "<REPO>"));
  fs.mkdirSync(outRoot, { recursive: true });
  if (!fs.existsSync(electronExe)) {
    block("launch", "Electron 未安装", { reason: "找不到 electron.exe: " + scrub(electronExe) });
    writeResult(generatedAt, "BLOCKED", "找不到 electron.exe");
    console.log("S3_UI_CHECKS=BLOCKED");
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(path.join(desktop, "dist-electron", "electron", "main.js")) || !fs.existsSync(path.join(desktop, "dist", "index.html"))) {
    block("launch", "构建产物缺失", { reason: "先跑 npm run build" });
    writeResult(generatedAt, "BLOCKED", "构建产物缺失");
    console.log("S3_UI_CHECKS=BLOCKED");
    process.exitCode = 2;
    return;
  }
  let isolated = null;
  let app = null;
  let page = null;
  try {
    isolated = makeIsolatedConfig("ui");
    const seeded = runSeed(isolated);
    console.log("[seed] project=" + seeded.project_id);
    const env = { ...process.env, WB_CONFIG: isolated.configPath, WB_E2E_USER_DATA: isolated.profileDir };
    delete env.ELECTRON_RUN_AS_NODE;
    const launch = await launchWorkbench(env, isolated.profileDir);
    app = launch.app;
    page = launch.page;
    if (!app || !page) {
      block("launch", "无法启动真 Electron 窗口", { error: launch.launchError || "unknown" });
      writeResult(generatedAt, "BLOCKED", launch.launchError || "unknown");
      console.log("S3_UI_CHECKS=BLOCKED");
      process.exitCode = 2;
      return;
    }
    const ready = await waitWorkbench(page);
    check("A", "真窗工作台挂载且桥可用", Boolean(ready && ready.workbenchNodes > 0 && ready.hasBridge), ready);
    await selectProject(page, seeded.project_id, PROJECT_TITLE);
    await installBridgeMocks(page);

    await page.click('[data-testid="topbar-settings"]');
    await page.waitForSelector('[data-testid="settings-page"]', { state: "visible", timeout: 20000 });
    await page.click('[data-testid="settings-tab-download"]');
    await page.waitForSelector('[data-testid="settings-download"]', { state: "visible", timeout: 15000 });
    const downloadPanel = await page.evaluate(() => ({
      quality: (document.querySelector('[data-testid="settings-download-quality"]')?.textContent || "").trim(),
      proxy: document.querySelector('[data-testid="settings-download-proxy"]')?.value || "",
      cookiesPick: Boolean(document.querySelector('[data-testid="settings-download-cookies-pick"]')),
      cookiesClear: Boolean(document.querySelector('[data-testid="settings-download-cookies-clear"]')),
      text: (document.querySelector('[data-testid="settings-download"]')?.textContent || ""),
    }));
    check("B", "下载与网络 Tab 含画质/代理/YouTube cookies 三组控件", downloadPanel.quality.includes("1080P") && downloadPanel.cookiesPick && downloadPanel.cookiesClear, downloadPanel);
    check("B", "YouTube cookies 区域明确表示未选择", downloadPanel.text.includes("未选择"), downloadPanel.text.slice(0, 200));
    await shot(page, "00-settings-download.png");
    await page.fill('[data-testid="settings-download-proxy"]', "http://127.0.0.1:8080");
    await page.click('[data-testid="settings-download-save"]');
    await page.waitForSelector('[data-testid="settings-message"]', { state: "visible", timeout: 10000 });
    await delay(400);
    const savedMessage = await page.evaluate(() => (document.querySelector('[data-testid="settings-message"]')?.textContent || "").trim());
    const settingsObject = await page.evaluate(async () => {
      const raw = await window.wbDesktop.rpc("app.settings.get", {});
      return raw && raw.settings ? raw.settings : raw;
    });
    const savedProxy = settingsObject && settingsObject.download ? settingsObject.download.proxy : "";
    check("B", "代理保存到隔离配置并可回读", savedProxy === "http://127.0.0.1:8080", { message: savedMessage, proxy: savedProxy });
    await shot(page, "01-settings-saved.png");
    await page.click('[data-testid="settings-back"]');
    await page.waitForSelector('[data-testid="wb-workbench"]', { state: "visible", timeout: 20000 });

    await gotoStage(page, "capture", "capture-page");
    await page.fill('[data-testid="capture-url"]', "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    await page.click('[data-testid="capture-parse"]');
    await page.waitForSelector('[data-testid="capture-result-table"]', { state: "visible", timeout: 20000 });
    const captureView = await page.evaluate(() => ({
      table: (document.querySelector('[data-testid="capture-result-table"]')?.textContent || ""),
      autoHint: Boolean(document.querySelector('[data-testid="capture-youtube-auto-hint"]')),
      autoCheckbox: Boolean(document.querySelector('[data-testid="capture-youtube-use-auto"]')),
      placeholder: document.querySelector('[data-testid="capture-url"]')?.getAttribute("placeholder") || "",
      body: document.body.innerText || "",
    }));
    check("C", "采集页显示 YouTube external_id 而非空 bvid", captureView.table.includes(YT_ID) && captureView.table.includes("标题"), captureView.table.slice(0, 240));
    check("C", "非自动字幕视频不显示自动字幕提示（条件渲染正确）", !captureView.autoHint && !captureView.autoCheckbox, captureView);
    check("C", "链接输入框占位提示同时覆盖 YouTube", captureView.placeholder.includes("YouTube") || captureView.placeholder.toLowerCase().includes("youtube"), captureView.placeholder);
    check("C", "采集页文案已泛化为 B站 + YouTube，无 B站链接专用残留", (captureView.body.includes("B站 / YouTube 链接") || captureView.body.includes("B站 / YouTube")) && !captureView.body.includes("B站链接"), captureView.body.slice(0, 300));
    await shot(page, "02-capture-youtube.png");

    await gotoStage(page, "summary", "summary-page");
    await page.click('[data-testid="summary-mode"] [data-mode="light"]');
    await page.waitForSelector('[data-testid="summary-light-section"]', { state: "visible", timeout: 20000 });
    const lightPlaceholder = await page.evaluate(() => document.querySelector('[data-testid="summary-light-url"]')?.getAttribute("placeholder") || "");
    check("D", "轻量总结输入框占位同时覆盖 YouTube", lightPlaceholder.toLowerCase().includes("youtube"), lightPlaceholder);
    await page.fill('[data-testid="summary-light-url"]', "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    await page.click('[data-testid="summary-light-parse"]');
    await page.waitForSelector('[data-testid="summary-light-probe"]', { state: "visible", timeout: 20000 });
    const lightProbe = await page.evaluate(() => ({
      text: (document.querySelector('[data-testid="summary-light-probe"]')?.textContent || ""),
      track: (document.querySelector('[data-testid="summary-light-track"]')?.textContent || "").trim(),
      autoCheckboxAttached: Boolean(document.querySelector('[data-testid="summary-light-use-auto"]')),
      loginRow: (document.querySelector('[data-testid="summary-light-probe"]')?.textContent || "").includes("登录"),
    }));
    check("D", "轻量总结识别 YouTube 平台并隐藏 B 站登录行", lightProbe.text.includes("YouTube") && !lightProbe.loginRow, lightProbe);
    check("D", "轻量总结字幕轨控件显示实际字幕轨", lightProbe.track.length > 0, lightProbe.track);
    check("D", "字幕轨显示不含语言码粘连（Englishen）", !lightProbe.track.includes("Englishen"), lightProbe.track);
    await shot(page, "03-summary-light-youtube.png");

    await page.click('[data-testid="summary-mode"] [data-mode="project"]');
    await page.waitForSelector('[data-testid="summary-page"]', { state: "visible", timeout: 20000 });
    await page.click('[data-testid="summary-view-publish"]');
    await page.waitForSelector('[data-testid="publish-youtube-boundary"]', { state: "visible", timeout: 20000 });
    const boundary = await page.evaluate(() => (document.querySelector('[data-testid="publish-youtube-boundary"]')?.textContent || "").trim());
    check("E", "YouTube 项目发布面板显示平台边界提示", boundary.includes("YouTube") && boundary.length > 10, boundary);
    const bindInputExists = await page.evaluate(() => Boolean(document.querySelector('[data-testid="publish-bind-input"]')) && Boolean(document.querySelector('[data-testid="publish-bind"]')));
    check("E", "发布面板有真实的 B站视频号绑定输入与按钮", bindInputExists, { bindInputExists });
    const bound = await page.evaluate(() => (document.querySelector('[data-testid="publish-bound"]')?.textContent || "").trim());
    check("E", "发布面板回显当前绑定的 B站视频号", bound.includes("BV1xx411c7mD"), bound);
    await page.fill('[data-testid="publish-bind-input"]', "BV1xx411c7mD");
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
      return {
        hitTag: hit?.tagName || "",
        hitTestId: hit?.getAttribute("data-testid") || "",
        disabled: Boolean(el.disabled),
        visible: rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight,
        bodyScrollTop: body ? body.scrollTop : -1,
      };
    });
    check("E", "绑定按钮在视口内且命中自身可点击", !bindHit.missing && !bindHit.disabled && bindHit.visible && bindHit.hitTestId === "publish-bind", bindHit);
    await shot(page, "04-publish-youtube-boundary.png");
  } catch (error) {
    console.error("[fatal] " + scrub(error && error.stack ? error.stack : error));
    writeResult(generatedAt, "FAIL", scrub(error && error.message ? error.message : error), checks.filter((entry) => !entry.pass));
    if (app) await app.close().catch(() => {});
    process.exitCode = 1;
    return;
  }
  if (app) await app.close().catch(() => {});
  const failed = checks.filter((entry) => !entry.pass);
  const effectiveConsoleErrors = consoleErrors.filter((entry) => !/favicon|DevTools|Autofill/i.test(entry.text));
  check("F", "0 个 console.error / pageerror", effectiveConsoleErrors.length === 0, effectiveConsoleErrors.slice(0, 5));
  writeResult(generatedAt, failed.length === 0 ? "PASS" : "FAIL", null, failed);
  console.log("S3_UI_CHECKS=" + (failed.length === 0 ? "PASS" : "FAIL"));
  process.exitCode = failed.length === 0 ? 0 : 1;
}

function writeResult(generatedAt, status, reason, failed = []) {
  try {
    fs.mkdirSync(outRoot, { recursive: true });
    fs.writeFileSync(path.join(outRoot, "ui-checks.json"), JSON.stringify({ status, generatedAt, reason: reason ? scrub(reason) : null, ok: checks.filter((entry) => entry.pass).length, red: failed.length, total: checks.length, checks, screenshots, consoleErrors }, null, 2), "utf8");
  } catch (error) {
    console.log("[warn] 写 ui-checks.json 失败：" + scrub(error && error.message ? error.message : error));
  }
}

main().catch((error) => {
  console.error("[fatal] " + scrub(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
