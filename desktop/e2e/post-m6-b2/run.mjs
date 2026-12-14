#!/usr/bin/env node
/**
 * e2e/post-m6-b2/run.mjs —— 批次 2 真 Electron 窗口 E2E。
 * ---------------------------------------------------------------------------
 * 覆盖 PostM6-B2-ds-kickoff.md §2.2 的 E2E 项：
 *   1A/#8  顶栏仅 6 个阶段 Tab（无 publish）；总结台内可切发布视图并完整渲染；
 *          #/publish 旧链接自动落总结台发布区；
 *   2B/#11 总结台无手动弹幕 textarea，展示自动弹幕状态/缓存读数与开关；
 *   3A/#13/#4 预置 v1/v2 两版总结：默认 v2 正文 + v2 单版用量 + v1+v2 累计；
 *          点 v1 后正文/单版用量切 v1、累计不变、数据库当前指针不动；恢复按钮可用；
 *   #5      轻量总结 Radix 角色/模型下拉、32px 底边齐平、一键按钮存在；
 *   自动刷新 后台插入 v3 + job.finished 事件后版本列表自动变 3 条。
 * 截图 5 张：b2-1920-summary-v2/v1-preview/publish/light + b2-1280-exhibition-topbar6。
 *
 * 隔离：真实四份配置复制到 %TEMP% 并只改写 storage 段；启动前/退出后逐字 sha256。
 * 退出码：0 = PASS；1 = 有红；2 = 无法起窗 / 产品阻塞（BLOCKED）。
 *
 * 唯一写者：qa-e2e-verifier。只落 e2e/post-m6-b2/**、tests/evidence/PostM6-B2/**、
 * docs/screenshots/desktop-pro-b2/**，绝不改任何产品源码。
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
const outDir = path.resolve(repo, "docs", "screenshots", "desktop-pro-b2");
const matrixDir = path.join(outDir, "matrix");
const evidenceDir = path.resolve(desktop, "tests", "evidence", "PostM6-B2");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(matrixDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const PYTHON_EXE = process.env.WB_PYTHON_EXE || "<VENV>\\Scripts\\python.exe";

const SKINS = ["studio", "ark", "exhibition"];
const MATRIX_VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1280, height: 800 },
  { width: 1100, height: 720 },
];
const PROJECT_ID = "pj_b2_e2e";
const PROJECT_TITLE = "Post-M6 批次 2 E2E 项目";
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
  sha256: null,
  topbar: null,
  summaryV2: null,
  summaryV1: null,
  publish: null,
  light: null,
  refresh: null,
  restore: null,
  matrix: [],
  topbar1280: null,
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

async function shot(page, name, targetDir = outDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const file = path.join(targetDir, name);
  await page.screenshot({ path: file, animations: "disabled" });
  const info = pngSize(file);
  screenshots.push({ name, file: path.relative(repo, file).split(path.sep).join("/"), width: info.width, height: info.height, bytes: info.bytes });
  console.log("[shot] " + name + " " + info.width + "x" + info.height + " " + info.bytes + "B");
  return info;
}

function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-b2-" + tag + "-"));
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
  const source = path.join(root, "b2-source.mp4");
  const result = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x1d2733:s=640x360:d=12:r=30",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", "-shortest", source,
  ], { encoding: "utf8", timeout: 120000 });
  if (result.status !== 0 || !fs.existsSync(source) || fs.statSync(source).size <= 0) {
    throw new Error("ffmpeg source generation failed: " + (result.stderr || result.stdout || "no output"));
  }
  return { root, source, bytes: fs.statSync(source).size };
}

function runPython(script, isolated, extraEnv) {
  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONPATH: repo,
    WB_CONFIG: isolated.configPath,
    B2_PROJECT_ID: PROJECT_ID,
    B2_PROJECT_TITLE: PROJECT_TITLE,
    ...extraEnv,
  };
  const result = spawnSync(PYTHON_EXE, ["-u", path.join(here, script)], { cwd: repo, env, encoding: "utf8", timeout: 180000 });
  if (result.status !== 0) throw new Error(script + " failed: " + (result.stderr || result.stdout || "no output"));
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
      console.log("[b2] app launched (attempt " + attempt + ")");
      page = await app.firstWindow({ timeout: 120000 });
      page.setDefaultTimeout(25000);
      page.on("console", (message) => { if (message.type() === "error") consoleErrors.push({ kind: "console", text: message.text() }); });
      page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: error.message }));
    } catch (error) {
      launchError = String(error && error.message ? error.message : error);
      app = null;
      page = null;
      console.log("[b2] launch attempt " + attempt + " failed: " + launchError.split("\n")[0]);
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
    await page.evaluate((next) => { window.location.hash = "#/" + next; }, key);
  });
  await page.waitForSelector('[data-testid="' + testId + '"]', { state: "visible", timeout: 20000 });
  await page.waitForFunction((expected) => {
    const stage = document.querySelector('[data-testid="wb-stage"]');
    return stage && stage.getAttribute("data-stage") === expected;
  }, key, { timeout: 20000 });
  await delay(350);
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

function readUsage(page) {
  return page.evaluate(() => {
    const group = (testId) => {
      const root = document.querySelector('[data-testid="' + testId + '"]');
      const rows = root ? [...root.querySelectorAll(".wb-usage__row")] : [];
      return Object.fromEntries(rows.map((row) => {
        const dt = row.querySelector("dt");
        const dd = row.querySelector("dd");
        return [(dt ? dt.textContent : "").trim(), (dd ? dd.textContent : "").trim()];
      }));
    };
    return { current: group("summary-usage-current"), total: group("summary-usage-total") };
  });
}

function readSummaryDom(page) {
  return page.evaluate(() => {
    const content = document.querySelector('[data-testid="summary-content"]');
    const versions = [...document.querySelectorAll('[data-testid^="summary-version-"]')].map((element) => ({
      key: element.getAttribute("data-testid"),
      current: element.getAttribute("data-current"),
      viewing: element.getAttribute("data-viewing"),
      pressed: element.getAttribute("aria-pressed"),
      text: (element.textContent || "").trim(),
    }));
    const danmakuSection = document.querySelector('[data-testid="summary-danmaku-section"]');
    const danmakuNone = document.querySelector('[data-testid="summary-danmaku-none"]');
    const status = document.querySelector('[data-testid="summary-danmaku-status"]');
    const toggle = document.querySelector('[data-testid="summary-danmaku-toggle"]');
    const note = document.querySelector('[data-testid="summary-danmaku-note"]');
    const history = document.querySelector('[data-testid="summary-history-banner"]');
    const groups = {};
    for (const testId of ["summary-usage-current", "summary-usage-total"]) {
      const root = document.querySelector('[data-testid="' + testId + '"]');
      const rows = root ? [...root.querySelectorAll(".wb-usage__row")] : [];
      groups[testId] = Object.fromEntries(rows.map((row) => [(row.querySelector("dt") ? row.querySelector("dt").textContent : "").trim(), (row.querySelector("dd") ? row.querySelector("dd").textContent : "").trim()]));
    }
    return {
      contentText: content ? content.innerText : "",
      contentHtml: content ? content.innerHTML : "",
      dangerousNodes: content ? content.querySelectorAll("img,script,iframe,object,embed").length : -1,
      xss: Boolean(window.__b2Xss),
      versions,
      historyVisible: Boolean(history),
      historyText: history ? history.innerText : "",
      restoreCount: document.querySelectorAll('[data-testid="summary-restore"]').length,
      backCount: document.querySelectorAll('[data-testid="summary-history-back"]').length,
    danmaku: {
      section: Boolean(danmakuSection),
      collapsed: Boolean(danmakuNone),
        textareaCount: danmakuSection ? danmakuSection.querySelectorAll("textarea").length : -1,
        inputCount: danmakuSection ? danmakuSection.querySelectorAll("input[type=text], input:not([type])").length : -1,
        status: Boolean(status),
        enabled: status ? status.getAttribute("data-enabled") : null,
        available: status ? status.getAttribute("data-available") : null,
        note: note ? note.textContent.trim() : "",
        toggle: Boolean(toggle),
        checked: toggle ? Boolean(toggle.checked) : null,
        countText: status ? status.innerText.replace(/\s+/g, " ").trim() : "",
      },
      usage: groups,
      projectView: {
        draft: document.querySelector('[data-testid="summary-view-draft"]') ? document.querySelector('[data-testid="summary-view-draft"]').getAttribute("aria-pressed") : null,
        publish: document.querySelector('[data-testid="summary-view-publish"]') ? document.querySelector('[data-testid="summary-view-publish"]').getAttribute("aria-pressed") : null,
      },
      publishPanel: Boolean(document.querySelector('[data-testid="publish-panel"], [data-testid="publish-title"]')),
    };
  });
}

function readMatrixCell(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const rect = (element) => {
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { left: round(r.left), top: round(r.top), right: round(r.right), bottom: round(r.bottom), width: round(r.width), height: round(r.height) };
    };
    const pageRoot = document.querySelector('[data-testid="summary-page"]');
    const section = document.querySelector('[data-testid="summary-danmaku-section"]');
    const sectionBody = section ? section.querySelector(".wb-page__section-body") : null;
    const status = document.querySelector('[data-testid="summary-danmaku-status"]');
    const content = document.querySelector('[data-testid="summary-content"]');
    const statusRect = rect(status);
    const sectionRect = rect(section);
    const inside = (inner, outer, slack = 2) => Boolean(inner && outer && inner.top >= outer.top - slack && inner.bottom <= outer.bottom + slack && inner.left >= outer.left - slack && inner.right <= outer.right + slack);
    const pageOverflowY = pageRoot ? getComputedStyle(pageRoot).overflowY : null;
    const innerScrollables = pageRoot ? [...pageRoot.querySelectorAll("*")].map((element) => {
      const style = getComputedStyle(element);
      if (!/(auto|scroll)/.test(style.overflowY) || element.scrollHeight <= element.clientHeight + 2) return null;
      return {
        className: String(element.className || ""),
        testId: element.getAttribute("data-testid") || "",
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        overflowY: style.overflowY,
      };
    }).filter(Boolean) : [];
    const group = (testId) => {
      const root = document.querySelector('[data-testid="' + testId + '"]');
      const rows = root ? [...root.querySelectorAll(".wb-usage__row")] : [];
      return Object.fromEntries(rows.map((row) => [(row.querySelector("dt") ? row.querySelector("dt").textContent : "").trim(), (row.querySelector("dd") ? row.querySelector("dd").textContent : "").trim()]));
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      pageScrollWidth: pageRoot ? pageRoot.scrollWidth : null,
      pageClientWidth: pageRoot ? pageRoot.clientWidth : null,
      pageScrollHeight: pageRoot ? pageRoot.scrollHeight : null,
      pageClientHeight: pageRoot ? pageRoot.clientHeight : null,
      pageScrollTop: pageRoot ? pageRoot.scrollTop : null,
      pageOverflowY,
      pageScrollable: Boolean(pageRoot && pageRoot.scrollHeight > pageRoot.clientHeight + 2),
      sectionScroll: section ? section.scrollHeight : null,
      clientHeight: section ? section.clientHeight : null,
      sectionBodyScroll: sectionBody ? sectionBody.scrollHeight : null,
      sectionBodyClient: sectionBody ? sectionBody.clientHeight : null,
      status: {
        exists: Boolean(status),
        rect: statusRect,
        text: status ? status.innerText.replace(/\s+/g, " ").trim() : "",
        visible: Boolean(statusRect && statusRect.width > 0 && statusRect.height > 0),
        insideSection: inside(statusRect, sectionRect),
        inViewport: Boolean(statusRect && statusRect.top >= -1 && statusRect.bottom <= window.innerHeight + 1),
      },
      contentText: content ? content.innerText.slice(0, 120) : "",
      versions: [...document.querySelectorAll('[data-testid^="summary-version-"]')].map((element) => ({
        key: element.getAttribute("data-testid"),
        current: element.getAttribute("data-current"),
        viewing: element.getAttribute("data-viewing"),
      })),
      historyVisible: Boolean(document.querySelector('[data-testid="summary-history-banner"]')),
      restoreCount: document.querySelectorAll('[data-testid="summary-restore"]').length,
      usage: { current: group("summary-usage-current"), total: group("summary-usage-total") },
      innerScrollables,
    };
  });
}

function readLight(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const rect = (element) => element ? element.getBoundingClientRect() : null;
    const row = document.querySelector(".wb-light-row");
    const field = row ? row.querySelector(".wb-light-row__field") : null;
    const input = row ? row.querySelector(".wb-light-row__input, input") : null;
    const buttons = row ? [...row.querySelectorAll("button")] : [];
    const parse = document.querySelector('[data-testid="summary-light-parse"]');
    const pick = document.querySelector('[data-testid="summary-light-pick"]');
    const start = document.querySelector('[data-testid="summary-light-start"]');
    const params = document.querySelector(".wb-light-params");
    const paramTriggers = params ? [...params.querySelectorAll(".wb-select__trigger")] : [];
    const rectRow = rect(row);
    const rectField = rect(field);
    const rectInput = rect(input);
    const rectParse = rect(parse);
    const rectPick = rect(pick);
    const rectStart = rect(start);
    return {
      rowExists: Boolean(row && field && input && parse && pick && start),
      rowHeight: rectRow ? round(rectRow.height) : null,
      fieldHeight: rectField ? round(rectField.height) : null,
      inputHeight: rectInput ? round(rectInput.height) : null,
      buttonHeights: buttons.map((button) => round(button.getBoundingClientRect().height)),
      parseHeight: rectParse ? round(rectParse.height) : null,
      pickHeight: rectPick ? round(rectPick.height) : null,
      bottomDeltas: [rectInput, rectParse, rectPick].map((r) => r ? round(Math.abs(r.bottom - rectInput.bottom)) : null),
      alignItems: row ? getComputedStyle(row).alignItems : null,
      label: field && field.querySelector(".wb-field__label") ? field.querySelector(".wb-field__label").textContent.trim() : "",
      placeholder: input ? input.getAttribute("placeholder") || "" : "",
      roleCount: document.querySelectorAll('[data-testid="summary-light-role"]').length,
      modelCount: document.querySelectorAll('[data-testid="summary-light-model"]').length,
      trackCount: document.querySelectorAll('[data-testid="summary-light-track"]').length,
      paramTriggerCount: paramTriggers.length,
      paramTriggerHeights: paramTriggers.map((trigger) => round(trigger.getBoundingClientRect().height)),
      paramBottomDeltas: paramTriggers.map((trigger) => {
        const r = trigger.getBoundingClientRect();
        return rectStart ? round(Math.abs(r.bottom - rectStart.bottom)) : null;
      }),
      startHeight: rectStart ? round(rectStart.height) : null,
      startText: start ? start.textContent.trim() : "",
      nativeSelects: document.querySelectorAll(".wb-page--summary-light select").length,
      startDisabled: start ? start.disabled : null,
      pageScrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
    };
  });
}

function readPublish(page) {
  return page.evaluate(() => {
    const count = (testId) => document.querySelectorAll('[data-testid="' + testId + '"]').length;
    const title = document.querySelector('[data-testid="publish-title"]');
    const content = document.querySelector('[data-testid="publish-content"]');
    const gates = document.querySelector('[data-testid="publish-gates"]');
    return {
      title: count("publish-title"),
      content: count("publish-content"),
      gates: count("publish-gates"),
      gateRows: gates ? gates.querySelectorAll("li").length : 0,
      confirm: count("publish-confirm"),
      submit: count("publish-submit"),
      save: count("publish-save"),
      drafts: count("publish-drafts"),
      records: count("publish-records"),
      titleValue: title ? title.value : "",
      contentValue: content ? content.value : "",
      panelVisible: Boolean(document.querySelector('[data-testid="publish-panel"]')) || count("publish-title") > 0,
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
    const seeded = runPython("seed_fixture.py", isolated, { B2_SOURCE: media.source, B2_ROOT: media.root });
    readings.seed = seeded;
    const env = { ...process.env, WB_CONFIG: isolated.configPath };
    delete env.ELECTRON_RUN_AS_NODE;
    launch = await launchWorkbench(env, isolated.profileDir);
    readings.launch = { attempts: launch.attempts, error: launch.launchError };
    if (!launch.app || !launch.page) {
      block("launch", "无法启动批次 2 真窗", { error: launch.launchError });
      exitCode = 2;
    } else {
      const app = launch.app;
      const page = launch.page;
      const ready = await waitWorkbench(page);
      check("A", "真窗工作台已挂载", Boolean(ready && ready.workbenchNodes > 0), ready);
      check("A", "默认路由为 capture", Boolean(ready && ready.stage === "capture"), ready ? { stage: ready.stage, hash: ready.hash } : null);
      const tabKeys = await page.evaluate(() => [...document.querySelectorAll("[data-stage-tab]")].map((element) => element.getAttribute("data-stage-tab")));
      readings.topbar = { tabKeys };
      check("A", "顶栏实测仅 6 个阶段 Tab", JSON.stringify(tabKeys) === JSON.stringify(STAGE_KEYS), tabKeys);
      check("A", "顶栏无独立 publish Tab", !tabKeys.includes("publish"), tabKeys);

      const full = await resizeWindow(app, page, 1920, 1080);
      check("B", "1920x1080 视口精确生效", full.actual.width === 1920 && full.actual.height === 1080, full);

      await gotoStage(page, "summary", "summary-page");
      await page.waitForSelector('[data-testid="summary-versions"]', { state: "visible", timeout: 20000 });
      await page.waitForSelector('[data-testid="summary-version-2"]', { state: "visible", timeout: 20000 });
      await delay(500);

      const v2 = await readSummaryDom(page);
      readings.summaryV2 = v2;
      check("C", "默认展示 v2 正文", v2.contentText.includes("第二版总结正文"), v2.contentText.slice(0, 80));
      check("C", "v2 版本项标记为 current 且 viewing", v2.versions.find((item) => item.key === "summary-version-2")?.current === "true" && v2.versions.find((item) => item.key === "summary-version-2")?.viewing === "true", v2.versions);
      check("C", "版本列表恰有 v2/v1 两条", v2.versions.length === 2 && v2.versions[0].key === "summary-version-2" && v2.versions[1].key === "summary-version-1", v2.versions.map((item) => item.key));
      check("C", "Markdown 正文仍渲染标题/列表", v2.contentHtml.includes("<h1>") || v2.contentHtml.includes("<h2>"), v2.contentHtml.slice(0, 160));
      // 无弹幕源（后端回 source="none"）时整块折叠成一行说明：状态条与开关都不渲染。
      if (v2.danmaku.collapsed) {
        check("C", "无弹幕源时自动弹幕折叠为单行说明且无开关", !v2.danmaku.status && !v2.danmaku.toggle && !v2.danmaku.section && v2.danmaku.note.length > 0, v2.danmaku);
      } else {
        check("C", "自动弹幕状态条存在且显示缓存 68 条", v2.danmaku.status && v2.danmaku.note.includes("已缓存 68 条弹幕") && v2.danmaku.countText.includes("68"), v2.danmaku);
        check("C", "自动弹幕开关存在且默认开启", v2.danmaku.toggle && v2.danmaku.checked === true && v2.danmaku.enabled === "true", v2.danmaku);
        check("C", "总结台无手动弹幕 textarea", v2.danmaku.section && v2.danmaku.textareaCount === 0 && v2.danmaku.inputCount === 0, { textareaCount: v2.danmaku.textareaCount, inputCount: v2.danmaku.inputCount });
      }
      check("C", "v2 单版用量与合计正确", v2.usage["summary-usage-current"]["本版合计 tokens"] === "3,700" && v2.usage["summary-usage-current"]["耗时"] === "00:21" && v2.usage["summary-usage-current"]["预读段数"] === "3", v2.usage["summary-usage-current"]);
      check("C", "全版本累计 = v1+v2 之和", v2.usage["summary-usage-total"]["版本数"] === "2" && v2.usage["summary-usage-total"]["总 tokens"] === "5,700" && v2.usage["summary-usage-total"]["累计耗时"] === "00:34", v2.usage["summary-usage-total"]);
      await shot(page, "b2-1920-summary-v2.png");

      // 自动弹幕开关可交互（不启动真实任务，只验证状态投影）
      if (v2.danmaku.collapsed) {
        check("C", "折叠态没有可点的自动弹幕开关", (await page.locator('[data-testid="summary-danmaku-toggle"]').count()) === 0, { collapsed: true });
      } else {
        await page.click('[data-testid="summary-danmaku-toggle"]');
        await delay(200);
        const off = await page.getAttribute('[data-testid="summary-danmaku-status"]', "data-enabled");
        await page.click('[data-testid="summary-danmaku-toggle"]');
        await delay(200);
        const on = await page.getAttribute('[data-testid="summary-danmaku-status"]', "data-enabled");
        check("C", "自动弹幕开关可切换且状态条同步", off === "false" && on === "true", { off, on });
      }

      // v1 历史预览
      await page.click('[data-testid="summary-version-1"]');
      await page.waitForSelector('[data-testid="summary-history-banner"]', { state: "visible", timeout: 10000 });
      await delay(400);
      const v1 = await readSummaryDom(page);
      readings.summaryV1 = v1;
      check("D", "点击 v1 后正文切换为第一版", v1.contentText.includes("第一版总结正文") && !v1.contentText.includes("第二版总结正文"), v1.contentText.slice(0, 80));
      check("D", "历史态显示恢复按钮与返回按钮", v1.historyVisible && v1.restoreCount === 1 && v1.backCount === 1, { history: v1.historyText, restore: v1.restoreCount, back: v1.backCount });
      check("D", "v1 单版用量切为 v1 数据", v1.usage["summary-usage-current"]["本版合计 tokens"] === "2,000" && v1.usage["summary-usage-current"]["耗时"] === "00:13" && v1.usage["summary-usage-current"]["预读段数"] === "1", v1.usage["summary-usage-current"]);
      check("D", "v1 预览时全版本累计保持 5,700 不变", v1.usage["summary-usage-total"]["总 tokens"] === "5,700" && v1.usage["summary-usage-total"]["版本数"] === "2", v1.usage["summary-usage-total"]);
      const previewRpc = await rpc(page, "summary.get", { id: PROJECT_ID, summary_id: seeded.v1_id });
      check("D", "v1 预览不移动数据库当前版指针", previewRpc.current_id === seeded.v2_id && previewRpc.summary.id === seeded.v1_id && previewRpc.summary.version === 1, { current: previewRpc.current_id, viewing: previewRpc.summary.id, v2: seeded.v2_id });
      await shot(page, "b2-1920-summary-v1-preview.png");

      // 回到当前版，发布面板应带入当前 v2 正文
      await page.click('[data-testid="summary-history-back"]');
      await page.waitForSelector('[data-testid="summary-history-banner"]', { state: "hidden", timeout: 10000 });
      await page.waitForSelector('[data-testid="summary-content"]', { state: "visible", timeout: 10000 });
      await delay(300);

      // F2 三皮肤 × 三视口矩阵：每格 v2 默认态 + v1 历史态 + 弹幕条可见/无内层滚动/无横向滚动/无 console error
      for (const skin of SKINS) {
        for (const viewport of MATRIX_VIEWPORTS) {
          const label = skin + " " + viewport.width + "x" + viewport.height;
          const errorsBefore = consoleErrors.length;
          const sized = await resizeWindow(app, page, viewport.width, viewport.height);
          await selectSkin(page, skin);
          await gotoStage(page, "summary", "summary-page");
          await page.click('[data-testid="summary-version-2"]').catch(() => undefined);
          await page.waitForSelector('[data-testid="summary-history-banner"]', { state: "hidden", timeout: 8000 }).catch(() => undefined);
          await page.evaluate(() => {
            const root = document.querySelector('[data-testid="summary-page"]');
            if (root) root.scrollTop = 0;
          });
          await delay(320);

          const defaultCell = await readMatrixCell(page);
          const defaultDom = await readSummaryDom(page);
          const v2Usage = defaultDom.usage["summary-usage-current"];
          const v2Total = defaultDom.usage["summary-usage-total"];
          const v2Ok = defaultDom.contentText.includes("第二版总结正文") && defaultDom.versions.length === 2 && defaultDom.versions.find((item) => item.key === "summary-version-2")?.current === "true" && defaultDom.versions.find((item) => item.key === "summary-version-2")?.viewing === "true" && v2Usage["本版合计 tokens"] === "3,700" && v2Usage["耗时"] === "00:21" && v2Usage["预读段数"] === "3" && v2Total["总 tokens"] === "5,700" && v2Total["版本数"] === "2";
          const statusOk = defaultCell.status.exists && defaultCell.status.visible && defaultCell.status.insideSection && defaultCell.status.inViewport;
          const sectionOk = defaultCell.sectionScroll !== null && defaultCell.clientHeight !== null && defaultCell.sectionScroll <= defaultCell.clientHeight + 1;
          const innerScrollOk = defaultCell.innerScrollables.length === 0;
          const horizontalOk = defaultCell.scrollWidth <= defaultCell.clientWidth + 1 && defaultCell.bodyScrollWidth <= defaultCell.clientWidth + 1 && (defaultCell.pageScrollWidth === null || defaultCell.pageScrollWidth <= defaultCell.pageClientWidth + 1);
          const consoleOk = consoleErrors.length === errorsBefore;
          const v2Shot = "matrix-" + skin + "-" + viewport.width + "x" + viewport.height + "-v2.png";
          await shot(page, v2Shot, matrixDir);

          await page.click('[data-testid="summary-version-1"]');
          await page.waitForSelector('[data-testid="summary-history-banner"]', { state: "visible", timeout: 10000 });
          await delay(260);
          const historyCell = await readMatrixCell(page);
          const historyDom = await readSummaryDom(page);
          const v1Usage = historyDom.usage["summary-usage-current"];
          const v1Total = historyDom.usage["summary-usage-total"];
          const v1Ok = historyDom.contentText.includes("第一版总结正文") && !historyDom.contentText.includes("第二版总结正文") && historyDom.historyVisible && historyDom.restoreCount === 1 && v1Usage["本版合计 tokens"] === "2,000" && v1Usage["耗时"] === "00:13" && v1Usage["预读段数"] === "1" && v1Total["总 tokens"] === "5,700" && v1Total["版本数"] === "2";
          const v1Shot = "matrix-" + skin + "-" + viewport.width + "x" + viewport.height + "-v1.png";
          await shot(page, v1Shot, matrixDir);

          readings.matrix.push({
            skin,
            viewport: { width: viewport.width, height: viewport.height },
            actual: sized.actual,
            scrollWidth: defaultCell.scrollWidth,
            clientWidth: defaultCell.clientWidth,
            sectionScroll: defaultCell.sectionScroll,
            clientHeight: defaultCell.clientHeight,
            sectionBodyScroll: defaultCell.sectionBodyScroll,
            sectionBodyClient: defaultCell.sectionBodyClient,
            pageScrollHeight: defaultCell.pageScrollHeight,
            pageClientHeight: defaultCell.pageClientHeight,
            pageScrollTop: defaultCell.pageScrollTop,
            pageOverflowY: defaultCell.pageOverflowY,
            pageScrollable: defaultCell.pageScrollable,
            status: defaultCell.status,
            innerScrollables: defaultCell.innerScrollables,
            v2: { content: defaultDom.contentText.slice(0, 100), versions: defaultDom.versions, usageCurrent: defaultDom.usage["summary-usage-current"], usageTotal: defaultDom.usage["summary-usage-total"] },
            v1: { content: historyDom.contentText.slice(0, 100), versions: historyDom.versions, usageCurrent: v1Usage, usageTotal: v1Total, history: historyDom.historyText, restoreCount: historyDom.restoreCount },
            consoleErrors: consoleErrors.length - errorsBefore,
            screenshots: [v2Shot, v1Shot],
          });
          check("G", label + "：v2 默认态", v2Ok, { content: defaultDom.contentText.slice(0, 80), versions: defaultDom.versions });
          check("G", label + "：v1 历史态", v1Ok, { content: historyDom.contentText.slice(0, 80), restore: historyDom.restoreCount, current: v1Usage, total: v1Total });
          check("G", label + "：自动弹幕条完整可见", statusOk, defaultCell.status);
          check("G", label + "：无内层纵向滚动", sectionOk && innerScrollOk, { sectionScroll: defaultCell.sectionScroll, clientHeight: defaultCell.clientHeight, sectionBodyScroll: defaultCell.sectionBodyScroll, sectionBodyClient: defaultCell.sectionBodyClient, innerScrollables: defaultCell.innerScrollables });
          check("G", label + "：无横向滚动", horizontalOk, { scrollWidth: defaultCell.scrollWidth, clientWidth: defaultCell.clientWidth, bodyScrollWidth: defaultCell.bodyScrollWidth, pageScrollWidth: defaultCell.pageScrollWidth, pageClientWidth: defaultCell.pageClientWidth });
          check("G", label + "：无 console error", consoleOk, { before: errorsBefore, after: consoleErrors.length });

          await page.click('[data-testid="summary-history-back"]');
          await page.waitForSelector('[data-testid="summary-history-banner"]', { state: "hidden", timeout: 10000 });
          await delay(260);
        }
      }

      // 矩阵后恢复主截图环境：1920×1080 / studio / 草稿视图
      await resizeWindow(app, page, 1920, 1080);
      await selectSkin(page, "studio");
      await gotoStage(page, "summary", "summary-page");
      await page.click('[data-testid="summary-history-back"]').catch(() => undefined);
      await page.waitForSelector('[data-testid="summary-history-banner"]', { state: "hidden", timeout: 8000 }).catch(() => undefined);
      await delay(300);

      // 发布面板
      await page.click('[data-testid="summary-view-publish"]');
      await page.waitForSelector('[data-testid="publish-title"]', { state: "visible", timeout: 15000 });
      await delay(600);
      const publish = await readPublish(page);
      readings.publish = publish;
      check("E", "总结台可切入发布视图", publish.panelVisible, publish);
      check("E", "发布面板完整：标题/正文/门禁/确认/发布/保存/草稿/记录", ["title", "content", "gates", "confirm", "submit", "save", "drafts", "records"].every((key) => publish[key] >= 1), publish);
      check("E", "发布门禁至少渲染 3 条且正文带入总结", publish.gateRows >= 3 && publish.contentValue.includes("第二版总结正文"), { gates: publish.gateRows, content: publish.contentValue.slice(0, 60) });
      await shot(page, "b2-1920-summary-publish.png");

      // #/publish 旧链接兼容
      await page.evaluate(() => { window.location.hash = "#/capture"; });
      await page.waitForSelector('[data-testid="capture-page"]', { state: "visible", timeout: 15000 });
      await page.evaluate(() => { window.location.hash = "#/publish"; });
      await page.waitForFunction(() => {
        const stage = document.querySelector('[data-testid="wb-stage"]');
        const view = document.querySelector('[data-testid="summary-view-publish"]');
        return stage && stage.getAttribute("data-stage") === "summary" && view && view.getAttribute("aria-pressed") === "true";
      }, null, { timeout: 15000 });
      await page.waitForSelector('[data-testid="publish-title"]', { state: "visible", timeout: 15000 });
      check("E", "#/publish 旧链接自动落总结台发布区", true, { hash: await page.evaluate(() => window.location.hash) });

      // 轻量总结
      await page.click('[data-testid="summary-view-draft"]');
      await page.waitForSelector('[data-testid="summary-refine-input"]', { state: "visible", timeout: 15000 });
      await page.click('[data-testid="summary-mode"] [data-mode="light"]');
      await page.waitForSelector('[data-testid="summary-light-url"]', { state: "visible", timeout: 15000 });
      await delay(500);
      const light = await readLight(page);
      readings.light = light;
      check("F", "轻量总结输入行存在", light.rowExists, light);
      check("F", "输入框/按钮高 32px（±1）", light.inputHeight !== null && Math.abs(light.inputHeight - 32) <= 1 && light.parseHeight !== null && Math.abs(light.parseHeight - 32) <= 1 && light.pickHeight !== null && Math.abs(light.pickHeight - 32) <= 1, { input: light.inputHeight, parse: light.parseHeight, pick: light.pickHeight });
      check("F", "输入行底边齐平（±1px）", light.bottomDeltas.every((delta) => delta !== null && delta <= 1), light.bottomDeltas);
      check("F", "角色/模型 Radix Select 存在", light.roleCount === 1 && light.modelCount === 1 && light.paramTriggerCount >= 2, { role: light.roleCount, model: light.modelCount, triggers: light.paramTriggerCount });
      check("F", "参数行触发器高 32px 且与开始按钮底边齐平", light.paramTriggerHeights.every((height) => Math.abs(height - 32) <= 1) && light.startHeight !== null && Math.abs(light.startHeight - 32) <= 1, { triggerHeights: light.paramTriggerHeights, startHeight: light.startHeight });
      check("F", "一键「提取字幕并总结」按钮存在", light.startText.includes("提取字幕并总结"), light.startText);
      check("F", "轻量总结无原生 select、无横向滚动", light.nativeSelects === 0 && light.pageScrollWidth <= light.viewportWidth + 1, { nativeSelects: light.nativeSelects, scrollWidth: light.pageScrollWidth, viewport: light.viewportWidth });
      await shot(page, "b2-1920-summary-light.png");

      // 轻量总结内嵌发布面板
      await page.click('[data-testid="summary-light-view-publish"]');
      await page.waitForSelector('[data-testid="publish-title"]', { state: "visible", timeout: 15000 });
      await delay(500);
      const lightPublish = await readPublish(page);
      readings.lightPublish = lightPublish;
      check("F", "轻量总结可切入发布面板且带入总结", lightPublish.panelVisible && ["title", "content", "gates", "confirm", "submit", "save", "drafts", "records"].every((key) => lightPublish[key] >= 1) && lightPublish.contentValue.includes("第二版总结正文"), lightPublish);
      await shot(page, "b2-1920-summary-light-publish.png");
      await page.click('[data-testid="summary-light-view-draft"]');
      await page.waitForSelector('[data-testid="summary-light-url"]', { state: "visible", timeout: 15000 });

      // 自动刷新：外部插入 v3，UI 不应主动变化；job.finished 事件后自动更新
      await page.click('[data-testid="summary-mode"] [data-mode="project"]');
      await page.waitForSelector('[data-testid="summary-versions"]', { state: "visible", timeout: 15000 });
      await delay(300);
      const beforeCount = await page.locator('[data-testid^="summary-version-"]').count();
      const extra = runPython("seed_extra.py", isolated, {});
      await delay(800);
      const afterSilence = await page.locator('[data-testid^="summary-version-"]').count();
      const pushed = await app.evaluate(({ BrowserWindow }, payload) => {
        const windows = BrowserWindow.getAllWindows();
        if (windows[0]) windows[0].webContents.send("wb:event", payload);
        return windows.length;
      }, { name: "job.finished", payload: { job: { id: "job_b2_auto", type: "summary.run", status: "succeeded" } }, at: Date.now() });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid^="summary-version-"]').length === 3, null, { timeout: 10000 }).catch(() => undefined);
      await delay(400);
      const afterEvent = await page.locator('[data-testid^="summary-version-"]').count();
      const refreshed = await readSummaryDom(page);
      readings.refresh = { beforeCount, afterSilence, afterEvent, pushed, extra, versionKeys: refreshed.versions.map((item) => item.key) };
      check("H", "插入 v3 后未收到事件时 UI 不自行变化", beforeCount === 2 && afterSilence === 2, { beforeCount, afterSilence });
      check("H", "job.finished 事件后版本列表自动刷新为 3 条", afterEvent === 3 && refreshed.versions[0].key === "summary-version-3", readings.refresh);
      check("H", "自动刷新后正文切到 v3", refreshed.contentText.includes("第三版总结正文"), refreshed.contentText.slice(0, 80));
      check("H", "Markdown 安全：v3 中的恶意 img 不产生 DOM 节点", refreshed.dangerousNodes === 0 && refreshed.xss === false, { dangerousNodes: refreshed.dangerousNodes, xss: refreshed.xss });

      // 恢复为当前版：v3 当前时点 v1 恢复
      await page.click('[data-testid="summary-version-1"]');
      await page.waitForSelector('[data-testid="summary-history-banner"]', { state: "visible", timeout: 10000 });
      await page.click('[data-testid="summary-restore"]');
      await page.waitForFunction(() => {
        const button = document.querySelector('[data-testid="summary-version-1"]');
        return button && button.getAttribute("data-current") === "true" && button.getAttribute("data-viewing") === "true";
      }, null, { timeout: 15000 });
      await delay(400);
      const restored = await readSummaryDom(page);
      readings.restore = { versions: restored.versions, content: restored.contentText.slice(0, 80) };
      check("I", "恢复按钮把 v1 设为当前版并刷新", restored.versions.find((item) => item.key === "summary-version-1")?.current === "true" && restored.contentText.includes("第一版总结正文"), readings.restore);

      // 1280 展台皮肤顶栏
      await page.evaluate(() => { window.location.hash = "#/summary"; });
      await page.waitForSelector('[data-testid="summary-page"]', { state: "visible", timeout: 15000 });
      await page.click('[data-testid="summary-view-draft"]').catch(() => undefined);
      await page.click('[data-testid="summary-mode"] [data-mode="project"]').catch(() => undefined);
      const resized = await resizeWindow(app, page, 1280, 800);
      await selectSkin(page, "exhibition");
      await gotoStage(page, "summary", "summary-page");
      await page.click('[data-testid="summary-version-1"]').catch(() => undefined);
      await delay(250);
      const top = await measureTopbar(page);
      const overflow = await measureOverflow(page);
      const tabsOk = top.tabs.length === 6 && top.tabs.every((tab) => tab.label && tab.label.text && tab.label.scrollWidth <= tab.label.clientWidth + 1 && tab.label.textWidth <= tab.label.boxWidth + 0.01);
      readings.topbar1280 = { skin: "exhibition", viewport: resized.actual, tabs: top.tabs.map((tab) => ({ key: tab.key, text: tab.label ? tab.label.text : null, slack: tab.label ? tab.label.slack : null })), rail: top.rail, topbar: top.topbar, overflow };
      check("J", "1280x800 展台皮肤 6 阶段 Tab 零省略", tabsOk, top.tabs.map((tab) => ({ key: tab.key, text: tab.label ? tab.label.text : null, slack: tab.label ? tab.label.slack : null })));
      check("J", "1280x800 顶栏/页面零横向滚动", top.rail && top.rail.scrollWidth <= top.rail.clientWidth + 1 && top.topbar && top.topbar.scrollWidth <= top.topbar.clientWidth + 1 && overflow.docScrollWidth <= overflow.viewportWidth + 1, { rail: top.rail, topbar: top.topbar, docScrollWidth: overflow.docScrollWidth });
      await shot(page, "b2-1280-exhibition-topbar6.png");

      check("K", "全程零控制台错误", consoleErrors.length === 0, consoleErrors.slice(0, 10));
      await app.close().catch(() => undefined);
    }
  } catch (error) {
    block("run", "批次 2 E2E 执行异常", { error: String(error && error.stack ? error.stack : error) });
    exitCode = 2;
  } finally {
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
    fs.writeFileSync(path.join(evidenceDir, "e2e-metrics.json"), JSON.stringify(metrics, null, 2), "utf8");
    console.log("");
    console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " blocked=" + blocked.length + " console_errors=" + consoleErrors.length + " screenshots=" + screenshots.length);
    for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
    for (const entry of blocked) console.log("[blocked] " + entry.group + " :: " + entry.title + " :: " + JSON.stringify(entry.evidence));
    console.log("[metrics] " + path.join(evidenceDir, "e2e-metrics.json"));
    process.exitCode = exitCode;
  }
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
