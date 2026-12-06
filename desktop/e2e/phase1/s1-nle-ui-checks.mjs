#!/usr/bin/env node
/**
 * e2e/phase1/s1-nle-ui-checks.mjs —— Phase 1 S1 真 Electron 窗口 UI 走查（Playwright _electron）。
 * ---------------------------------------------------------------------------
 * 覆盖（SPEC AC-D3；PLAN §1.5 R-10）：
 *   - 进入切片台，候选复选框可见且初态 0 勾选；
 *   - 全选 / 清空真实点击，勾选不得改变当前单选高亮（selectedId）；
 *   - 排序切换「按原片时间 / 按勾选顺序」，NLE 多选摘要 data-order-mode 跟随；
 *   - NLE 面板 5 通道按后端顺序渲染，默认 fcpxml；
 *   - 多选下 fcpxml 可交付；切到 bundle（multi_clip=false）出现禁用提示且按钮 disabled；
 *   - 任一 console.error / pageerror 即失败。
 *
 * 数据：seed_fixture.py 在隔离 HOME/配置下创建 1 个项目 + 3 个候选 + 1 段真实 MP4。
 * 截图与结果只写 build/accept/phase1_s1/ui/；临时 Electron profile 在 %TEMP% 并跑完清理。
 * 退出码：0 = PASS；1 = 有红；2 = 环境无法起窗 / 产品阻塞（BLOCKED，绝不伪造 PASS）。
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
const outRoot = path.join(repo, "build", "accept", "phase1_s1", "ui");
const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE = process.env.WB_PYTHON_EXE || path.join(os.homedir(), "Desktop", "<VENV_DIR>", ".venv", "Scripts", "python.exe");
const PROJECT_TITLE = "S1 多选夹具项目";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-s1-" + tag + "-"));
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
    WB_PROJECT_ID: "pj_s1_ui_" + Date.now(),
    WB_PROJECT_TITLE: PROJECT_TITLE,
  };
  // DSH 等 Windows 沙箱禁止 Node 用 pipe 捕获子进程输出（spawnSync 默认 stdio 会 EPERM）。
  // 这里把 stdout/stderr 直接重定向到文件描述符，既能跑通也保留完整诊断。
  const stdoutPath = path.join(isolated.dir, "seed.stdout.json");
  const stderrPath = path.join(isolated.dir, "seed.stderr.log");
  const outFd = fs.openSync(stdoutPath, "w");
  const errFd = fs.openSync(stderrPath, "w");
  let result;
  try {
    result = spawnSync(PYTHON_EXE, ["-u", path.join(here, "seed_fixture.py")], {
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
    if (result.status !== 0) console.log("[warn] seed 进程退出码 " + result.status + "，但已拿到完整 JSON（解释器退出阶段故障）");
    return parsed;
  }
  const spawnError = result && result.error ? String(result.error) : "";
  throw new Error("seed_fixture.py failed: status=" + (result ? result.status : "null") + " signal=" + (result ? result.signal : "null") + " error=" + spawnError + " stderr=" + scrub(stderr.slice(-2000) || stdout.slice(-2000) || "no output"));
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

async function readClipState(page) {
  return page.evaluate(() => {
    const boxes = [...document.querySelectorAll('[data-testid="clip-candidate-checkbox"]')];
    const selectedButton = document.querySelector('[data-testid="clip-candidates"] .wb-candidate[data-selected="true"]');
    const selectedBox = selectedButton ? selectedButton.closest("li")?.querySelector('[data-testid="clip-candidate-checkbox"]') : null;
    const channels = [...document.querySelectorAll('[data-testid^="nle-channel-"]')].map((node) => ({
      key: node.getAttribute("data-channel"),
      order: node.getAttribute("data-order"),
      checked: node.getAttribute("aria-checked"),
      defaultBadge: Boolean(node.querySelector(".wb-nle__default")),
    }));
    const deliver = document.querySelector('[data-testid="nle-deliver-button"]');
    const hint = document.querySelector('[data-testid="nle-deliver-disabled-hint"]');
    const multi = document.querySelector('[data-testid="nle-multi-summary"]');
    return {
      countText: (document.querySelector('[data-testid="clip-multi-select-count"]')?.textContent || "").trim(),
      candidateCount: boxes.length,
      checkedCount: boxes.filter((box) => box.checked).length,
      checkedIds: boxes.filter((box) => box.checked).map((box) => box.getAttribute("data-candidate-id")),
      selectedId: selectedBox ? selectedBox.getAttribute("data-candidate-id") : null,
      channels,
      deliverDisabled: deliver ? Boolean(deliver.disabled) : null,
      deliverDisabledReason: deliver ? deliver.getAttribute("data-disabled-reason") : null,
      hintVisible: Boolean(hint),
      hintText: hint ? (hint.textContent || "").trim() : null,
      multiVisible: Boolean(multi),
      multiCountText: (document.querySelector('[data-testid="nle-multi-count"]')?.textContent || "").trim(),
      multiOrderMode: multi ? multi.getAttribute("data-order-mode") : null,
    };
  });
}

async function main() {
  const generatedAt = new Date().toISOString();
  console.log("[info] node " + process.version + " | desktop=" + desktop.replace(repo, "<REPO>"));
  fs.mkdirSync(outRoot, { recursive: true });

  if (!fs.existsSync(electronExe)) {
    const reason = "找不到 electron.exe: " + scrub(electronExe);
    block("launch", "Electron 未安装", { reason });
    writeResult(generatedAt, "BLOCKED", reason);
    console.log("S1_UI_CHECKS=BLOCKED");
    console.log("REASON=" + reason);
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(path.join(desktop, "dist-electron", "electron", "main.js")) || !fs.existsSync(path.join(desktop, "dist", "index.html"))) {
    const reason = "桌面构建产物缺失（dist-electron/electron/main.js 或 dist/index.html）；先跑 npm run build";
    block("launch", "构建产物缺失", { reason });
    writeResult(generatedAt, "BLOCKED", reason);
    console.log("S1_UI_CHECKS=BLOCKED");
    console.log("REASON=" + reason);
    process.exitCode = 2;
    return;
  }

  let isolated = null;
  let app = null;
  let page = null;
  try {
    isolated = makeIsolatedConfig("ui");
    const seeded = runSeed(isolated);
    console.log("[seed] project=" + seeded.project_id + " candidates=" + (seeded.candidate_ids || []).length);

    const env = { ...process.env, WB_CONFIG: isolated.configPath, WB_E2E_USER_DATA: isolated.profileDir };
    delete env.ELECTRON_RUN_AS_NODE;
    const launch = await launchWorkbench(env, isolated.profileDir);
    app = launch.app;
    page = launch.page;
    if (!app || !page) {
      block("launch", "无法启动真 Electron 窗口", { error: launch.launchError || "unknown" });
      writeResult(generatedAt, "BLOCKED", launch.launchError || "unknown");
      console.log("S1_UI_CHECKS=BLOCKED");
      console.log("REASON=" + String(launch.launchError || "unknown").split("\n")[0]);
      process.exitCode = 2;
      return;
    }

    const ready = await waitWorkbench(page);
    check("A", "真窗工作台挂载且桥可用", Boolean(ready && ready.workbenchNodes > 0 && ready.hasBridge), ready);

    const selection = await selectProject(page, seeded.project_id, PROJECT_TITLE);
    check("A", "选中 S1 夹具项目", selection.title === PROJECT_TITLE, selection);

    await gotoStage(page, "clip", "clip-page");
    await page.waitForSelector('[data-testid="clip-candidates"]', { state: "visible", timeout: 20000 });
    await page.waitForSelector('[data-testid="nle-channels"]', { state: "visible", timeout: 20000 });

    const initial = await readClipState(page);
    check("B", "候选复选框数量 = 3，初态 0 勾选", initial.candidateCount === 3 && initial.checkedCount === 0, { candidateCount: initial.candidateCount, checkedCount: initial.checkedCount, countText: initial.countText });
    check("B", "NLE 5 通道按后端顺序渲染且默认 fcpxml", JSON.stringify(initial.channels.map((item) => item.key)) === JSON.stringify(["fcpxml", "otio", "premiere_xml", "bundle", "jianying"]) && initial.channels[0] && initial.channels[0].checked === "true" && initial.channels[0].defaultBadge === true, initial.channels);
    await shot(page, "01-clip-initial.png");

    const beforeSelectAll = initial.selectedId;
    await page.click('[data-testid="clip-select-all"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="clip-candidate-checkbox"]:checked').length === 3, null, { timeout: 8000 });
    const afterSelectAll = await readClipState(page);
    check("C", "全选后 3 个复选框全部勾选", afterSelectAll.checkedCount === 3 && afterSelectAll.countText.includes("3"), { checkedCount: afterSelectAll.checkedCount, countText: afterSelectAll.countText });
    check("C", "勾选复选框不改变当前单选高亮", afterSelectAll.selectedId === beforeSelectAll && Boolean(beforeSelectAll), { before: beforeSelectAll, after: afterSelectAll.selectedId });
    await shot(page, "02-select-all.png");

    await page.click('[data-testid="clip-order-mode-selection"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="clip-order-mode-selection"]')?.getAttribute("aria-pressed") === "true", null, { timeout: 8000 });
    const afterOrder = await readClipState(page);
    check("D", "排序切到按勾选顺序，NLE 摘要 data-order-mode=selection", afterOrder.multiOrderMode === "selection" && afterOrder.multiCountText.includes("3"), { multiOrderMode: afterOrder.multiOrderMode, multiCountText: afterOrder.multiCountText });
    await shot(page, "03-order-selection.png");

    check("E", "多选下默认 fcpxml 可交付（按钮启用、无禁用提示）", afterOrder.deliverDisabled === false && afterOrder.hintVisible === false, { deliverDisabled: afterOrder.deliverDisabled, hintVisible: afterOrder.hintVisible });

    await page.click('[data-testid="nle-channel-bundle"]');
    await page.waitForSelector('[data-testid="nle-deliver-disabled-hint"]', { state: "visible", timeout: 8000 });
    const afterBundle = await readClipState(page);
    check("E", "bundle 不支持多片段：出现禁用提示且交付按钮 disabled", afterBundle.deliverDisabled === true && afterBundle.deliverDisabledReason === "multi_clip" && afterBundle.hintVisible && (afterBundle.hintText || "").includes("FCPXML"), { deliverDisabled: afterBundle.deliverDisabled, reason: afterBundle.deliverDisabledReason, hint: afterBundle.hintText });
    await shot(page, "04-bundle-blocked.png");

    await page.click('[data-testid="nle-channel-fcpxml"]');
    await page.waitForFunction(() => {
      const hint = document.querySelector('[data-testid="nle-deliver-disabled-hint"]');
      const button = document.querySelector('[data-testid="nle-deliver-button"]');
      return !hint && button && !button.disabled;
    }, null, { timeout: 8000 });
    const afterBack = await readClipState(page);
    check("E", "切回 fcpxml 后禁用提示消失、按钮恢复启用", afterBack.hintVisible === false && afterBack.deliverDisabled === false, { hintVisible: afterBack.hintVisible, deliverDisabled: afterBack.deliverDisabled });

    await page.click('[data-testid="clip-clear-selection"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="clip-candidate-checkbox"]:checked').length === 0, null, { timeout: 8000 });
    const afterClear = await readClipState(page);
    check("F", "清空后 0 勾选、NLE 多选摘要消失", afterClear.checkedCount === 0 && afterClear.multiVisible === false && afterClear.countText.includes("0"), { checkedCount: afterClear.checkedCount, multiVisible: afterClear.multiVisible, countText: afterClear.countText });
    await shot(page, "05-cleared.png");

    check("Z", "全程零 console.error / pageerror", consoleErrors.length === 0, { consoleErrors });
  } catch (error) {
    const reason = scrub(error && error.stack ? error.stack : error);
    block("exception", "UI 走查异常", { error: reason.split("\n").slice(0, 6).join(" | ") });
    writeResult(generatedAt, "BLOCKED", reason);
    console.log("S1_UI_CHECKS=BLOCKED");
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
  console.log("S1_UI_CHECKS=" + (failed.length === 0 ? "PASS" : "FAIL"));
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
