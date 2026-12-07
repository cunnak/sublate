#!/usr/bin/env node
/**
 * e2e/phase1/s2-summary-ui-checks.mjs —— Phase 1 S2 真 Electron 窗口 UI 走查。
 *
 * 覆盖：总结台原地导出条（folder / zip 真调 summary.export 落盘）、
 * 顶部第三个「合集综述」模式、合集分集准备状态、合集总览预览与合集笔记导出。
 * 截图与结果只写 build/accept/phase1_s2/ui/；0 console.error 才算 PASS。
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
const outRoot = path.join(repo, "build", "accept", "phase1_s2", "ui");
const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE = process.env.WB_PYTHON_EXE || path.join(os.homedir(), "Desktop", "<VENV_DIR>", ".venv", "Scripts", "python.exe");
const PROJECT_TITLE = "S2 总结导出夹具";
const COLLECTION_TITLE = "S2 合集夹具";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-s2-" + tag + "-"));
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
  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONPATH: repo,
    WB_CONFIG: isolated.configPath,
    WB_WORK_DIR: isolated.dir,
    WB_MEDIA_ROOT: path.join(isolated.storage, "media"),
    WB_PROJECT_ID: "pj_s2_ui_" + Date.now(),
    WB_PROJECT_TITLE: PROJECT_TITLE,
    WB_COLLECTION_TITLE: COLLECTION_TITLE,
  };
  const stdoutPath = path.join(isolated.dir, "seed.stdout.json");
  const stderrPath = path.join(isolated.dir, "seed.stderr.log");
  const outFd = fs.openSync(stdoutPath, "w");
  const errFd = fs.openSync(stderrPath, "w");
  let result;
  try {
    result = spawnSync(PYTHON_EXE, ["-u", path.join(here, "seed_summary_fixture.py")], {
      cwd: repo, env, timeout: 300000, stdio: ["ignore", outFd, errFd],
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stdout = fs.existsSync(stdoutPath) ? fs.readFileSync(stdoutPath, "utf8") : "";
  const stderr = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
  const line = String(stdout).trim().split(/\r?\n/).filter(Boolean).pop() || "";
  let parsed = null;
  try { parsed = line ? JSON.parse(line) : null; } catch (error) { parsed = null; }
  if (parsed && parsed.ok) {
    if (result.status !== 0) console.log("[warn] seed 进程退出码 " + result.status + "，但已拿到完整 JSON");
    return parsed;
  }
  const spawnError = result && result.error ? String(result.error) : "";
  throw new Error("seed_summary_fixture.py failed: status=" + (result ? result.status : "null") + " signal=" + (result ? result.signal : "null") + " error=" + spawnError + " stderr=" + scrub(stderr.slice(-2000) || stdout.slice(-2000) || "no output"));
}

async function launchWorkbench(env, userDataDir) {
  let app = null;
  let page = null;
  let launchError = null;
  try {
    app = await electron.launch({ executablePath: electronExe, args: ["--user-data-dir=" + userDataDir, desktop], cwd: desktop, env, timeout: 90000 });
    page = await app.firstWindow({ timeout: 90000 });
    page.setDefaultTimeout(25000);
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push({ kind: "console", text: scrub(message.text()) });
    });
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
  if (currentTitle === expectedTitle) return { already: true, title: currentTitle };
  await page.click('[data-testid="wb-project-trigger"]');
  await page.waitForSelector('[data-testid="wb-project-list"]', { state: "visible", timeout: 10000 });
  await page.click('[data-project-id="' + projectId + '"]');
  await page.waitForFunction((expected) => {
    const node = document.querySelector('[data-testid="wb-project-title"]');
    return node && (node.textContent || "").trim() === expected;
  }, expectedTitle, { timeout: 15000 });
  await delay(400);
  return { already: false, title: expectedTitle };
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

function extractExportPath(text) {
  const marker = "已导出到 ";
  const start = text.indexOf(marker);
  if (start < 0) return "";
  const rest = text.slice(start + marker.length);
  const end = rest.lastIndexOf("（");
  return (end > 0 ? rest.slice(0, end) : rest).trim();
}

async function readMessage(page) {
  return page.evaluate(() => {
    const node = document.querySelector('[data-testid="summary-message"], [data-testid="summary-collection-message"]');
    return node ? (node.textContent || "").trim() : "";
  });
}

async function waitForNewMessage(page, oldText) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const text = await readMessage(page);
    if (text && text !== oldText) return text;
    await delay(200);
  }
  return await readMessage(page);
}

async function main() {
  const generatedAt = new Date().toISOString();
  console.log("[info] node " + process.version + " | desktop=" + desktop.replace(repo, "<REPO>"));
  fs.mkdirSync(outRoot, { recursive: true });

  if (!fs.existsSync(electronExe)) {
    block("launch", "Electron 未安装", { reason: "找不到 electron.exe: " + scrub(electronExe) });
    writeResult(generatedAt, "BLOCKED", "找不到 electron.exe");
    console.log("S2_UI_CHECKS=BLOCKED");
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(path.join(desktop, "dist-electron", "electron", "main.js")) || !fs.existsSync(path.join(desktop, "dist", "index.html"))) {
    block("launch", "构建产物缺失", { reason: "先跑 npm run build" });
    writeResult(generatedAt, "BLOCKED", "构建产物缺失");
    console.log("S2_UI_CHECKS=BLOCKED");
    process.exitCode = 2;
    return;
  }

  let isolated = null;
  let app = null;
  let page = null;
  try {
    isolated = makeIsolatedConfig("ui");
    const seeded = runSeed(isolated);
    console.log("[seed] project=" + seeded.project_id + " collection=" + seeded.collection_id);

    const env = { ...process.env, WB_CONFIG: isolated.configPath, WB_E2E_USER_DATA: isolated.profileDir };
    delete env.ELECTRON_RUN_AS_NODE;
    const launch = await launchWorkbench(env, isolated.profileDir);
    app = launch.app;
    page = launch.page;
    if (!app || !page) {
      block("launch", "无法启动真 Electron 窗口", { error: launch.launchError || "unknown" });
      writeResult(generatedAt, "BLOCKED", launch.launchError || "unknown");
      console.log("S2_UI_CHECKS=BLOCKED");
      process.exitCode = 2;
      return;
    }

    const ready = await waitWorkbench(page);
    check("A", "真窗工作台挂载且桥可用", Boolean(ready && ready.workbenchNodes > 0 && ready.hasBridge), ready);
    await selectProject(page, seeded.project_id, PROJECT_TITLE);
    await gotoStage(page, "summary", "summary-page");
    await page.waitForSelector('[data-testid="summary-editor-section"]', { state: "visible", timeout: 20000 });
    check("A", "总结草稿视图可见", true);
    await shot(page, "00-summary-project.png");

    const modeButtons = await page.evaluate(() => [...document.querySelectorAll('[data-testid="summary-mode"] [data-mode]')].map((node) => node.getAttribute("data-mode")));
    check("B", "顶部总结模式有 project/light/collection 三项", JSON.stringify(modeButtons) === JSON.stringify(["project", "light", "collection"]), modeButtons);

    await page.click('[data-testid="summary-export"]');
    await page.waitForSelector('[data-testid="summary-export-panel"]', { state: "visible", timeout: 10000 });
    const panel = await page.evaluate(() => ({
      format: (document.querySelector('[data-testid="summary-export-format"]')?.textContent || "").trim(),
      includeFrames: Boolean(document.querySelector('[data-testid="summary-export-include-frames"]')?.checked),
      maxFrames: document.querySelector('[data-testid="summary-export-max-frames"]')?.value,
      submit: (document.querySelector('[data-testid="summary-export-submit"]')?.textContent || "").trim(),
      embedded: Boolean(document.querySelector('[data-testid="summary-editor-section"] [data-testid="summary-export-panel"]')),
      aboveDanmaku: Boolean(document.querySelector('[data-testid="summary-danmaku-section"] [data-testid="summary-export-panel"]')),
    }));
    check("B", "导出条默认 folder、含图、16 张且内嵌总结正文", panel.format.includes("文件夹") && panel.includeFrames === true && panel.maxFrames === "16" && panel.embedded && !panel.aboveDanmaku, panel);
    await shot(page, "01-summary-export-panel.png");

    const beforeFolder = await readMessage(page);
    await page.click('[data-testid="summary-export-submit"]');
    const folderMessage = await waitForNewMessage(page, beforeFolder);
    const folderPath = extractExportPath(folderMessage);
    const folderPack = folderPath && fs.existsSync(folderPath) && fs.statSync(folderPath).isDirectory();
    const folderMarkdown = folderPack ? fs.readdirSync(folderPath).filter((name) => name.endsWith(".md")) : [];
    const folderAssets = folderPack && fs.existsSync(path.join(folderPath, "assets")) ? fs.readdirSync(path.join(folderPath, "assets")).filter((name) => name.endsWith(".jpg")) : [];
    check("C", "folder 导出落盘且 Markdown/配图存在", Boolean(folderPack && folderMarkdown.length === 1 && folderAssets.length >= 2), { message: folderMessage, folderPath, folderMarkdown, folderAssets });
    await shot(page, "02-summary-export-folder.png");

    await page.click('[data-testid="summary-export"]');
    await page.waitForSelector('[data-testid="summary-export-panel"]', { state: "visible", timeout: 10000 });
    await page.click('[data-testid="summary-export-format"]');
    await page.locator('[role="option"]', { hasText: "ZIP 压缩包" }).click();
    const beforeZip = await readMessage(page);
    await page.click('[data-testid="summary-export-submit"]');
    const zipMessage = await waitForNewMessage(page, beforeZip);
    const zipPath = extractExportPath(zipMessage);
    const zipOk = Boolean(zipPath && fs.existsSync(zipPath) && fs.statSync(zipPath).isFile() && zipPath.toLowerCase().endsWith(".zip"));
    check("C", "zip 导出落盘且扩展名正确", zipOk, { message: zipMessage, zipPath });
    await shot(page, "03-summary-export-zip.png");

    await page.click('[data-testid="summary-mode"] [data-mode="collection"]');
    await page.waitForSelector('[data-testid="summary-collection-page"]', { state: "visible", timeout: 20000 });
    await page.waitForSelector('[data-testid="summary-collection-overview"]', { state: "visible", timeout: 20000 });
    const collectionState = await page.evaluate(() => ({
      status: (document.querySelector('[data-testid="summary-collection-status"]')?.textContent || "").trim(),
      selectLabel: (document.querySelector('[data-testid="summary-collection-select"]')?.textContent || "").trim(),
      children: document.querySelectorAll('[data-testid^="summary-collection-child-"]').length,
      readyChildren: [...document.querySelectorAll('[data-testid^="summary-collection-child-"]')].filter((node) => node.getAttribute("data-ready") === "true").length,
      overviewText: (document.querySelector('[data-testid="summary-collection-overview"]')?.textContent || "").trim(),
      exportDisabled: Boolean(document.querySelector('[data-testid="summary-collection-export-submit"]')?.disabled),
    }));
    check("D", "合集模式显示 2 / 2 集已就绪", collectionState.status.includes("2 / 2") && collectionState.children === 2 && collectionState.readyChildren === 2, collectionState);
    check("D", "合集总览含核心结论与推荐观看顺序", collectionState.overviewText.includes("核心结论") && collectionState.overviewText.includes("推荐观看顺序"), collectionState.overviewText.slice(0, 180));
    check("D", "合集导出按钮可用", collectionState.exportDisabled === false, collectionState.exportDisabled);
    await shot(page, "04-summary-collection.png");

    const beforeCollection = await readMessage(page);
    await page.click('[data-testid="summary-collection-export-submit"]');
    const collectionMessage = await waitForNewMessage(page, beforeCollection);
    const collectionPath = extractExportPath(collectionMessage);
    const collectionPack = Boolean(collectionPath && fs.existsSync(collectionPath) && fs.statSync(collectionPath).isDirectory());
    const collectionMarkdown = collectionPack ? fs.readdirSync(collectionPath).filter((name) => name.endsWith(".md")) : [];
    let collectionBody = "";
    if (collectionMarkdown.length === 1) collectionBody = fs.readFileSync(path.join(collectionPath, collectionMarkdown[0]), "utf8");
    check("E", "合集笔记导出落盘且含分集索引", Boolean(collectionPack && collectionMarkdown.length === 1 && collectionBody.includes("## 分集索引")), { message: collectionMessage, collectionPath, collectionMarkdown });
    await shot(page, "05-summary-collection-export.png");

    check("Z", "全程零 console.error / pageerror", consoleErrors.length === 0, { consoleErrors });
  } catch (error) {
    const reason = scrub(error && error.stack ? error.stack : error);
    block("exception", "UI 走查异常", { error: reason.split("\n").slice(0, 6).join(" | ") });
    writeResult(generatedAt, "BLOCKED", reason);
    console.log("S2_UI_CHECKS=BLOCKED");
    console.log("REASON=" + reason.split("\n")[0]);
    process.exitCode = 2;
    return;
  } finally {
    if (app) await app.close().catch(() => {});
    if (isolated) {
      try { fs.rmSync(isolated.dir, { recursive: true, force: true }); } catch (error) { console.log("[warn] 清理隔离目录失败：" + scrub(error && error.message ? error.message : error)); }
    }
  }

  const failed = checks.filter((entry) => !entry.pass);
  console.log("");
  console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  writeResult(generatedAt, failed.length === 0 ? "PASS" : "FAIL", null, failed);
  console.log("S2_UI_CHECKS=" + (failed.length === 0 ? "PASS" : "FAIL"));
  process.exitCode = failed.length === 0 ? 0 : 1;
}

function writeResult(generatedAt, status, reason, failed = []) {
  try {
    fs.mkdirSync(outRoot, { recursive: true });
    fs.writeFileSync(path.join(outRoot, "ui-checks.json"), JSON.stringify({
      status, generatedAt, reason: reason ? scrub(reason) : null,
      ok: checks.filter((entry) => entry.pass).length,
      red: failed.length, total: checks.length,
      checks, screenshots, consoleErrors,
    }, null, 2), "utf8");
  } catch (error) {
    console.log("[warn] 写 ui-checks.json 失败：" + scrub(error && error.message ? error.message : error));
  }
}

main().catch((error) => {
  console.error("[fatal] " + scrub(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
