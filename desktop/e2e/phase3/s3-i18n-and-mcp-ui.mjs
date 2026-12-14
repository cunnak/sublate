#!/usr/bin/env node
/**
 * e2e/phase3/s3-i18n-and-mcp-ui.mjs —— Phase 3 S3-C2 唯一入口：
 * 纯净首启 OS 语言初选（en-US）+ 向导顶栏实时热切换 + 设置页三项（外观语言 / 模型总结语言 /
 * MCP 接入卡片）+ en-US 全站零意外中文扫描（6 阶段 + 总结台「发布到 B 站」子视图 +
 * 设置页全部 tab + 命令面板），全在一个真 Electron 窗口里跑完。
 * ---------------------------------------------------------------------------
 * 起窗方式、dist-electron / dist 双腿新鲜度校验、隔离 WB_CONFIG + 独立 --user-data-dir、
 * 退出码 0 / 1 / 2 约定，全部沿用 desktop/e2e/phase2/s2-onboard-ui-checks.mjs。
 *
 * 隔离（与 phase2 的关键差别）：
 *   phase2 是「复制真实 config.yaml 再改写 storage 段」；本脚本要验的是**纯净首启的语言初选**，
 *   而 config.load() 的纯净首启判据是「目标 workbench.json 不存在 + 没有旧家迁移 + raw/side 都空」。
 *   只要我们预先写一份带 storage 段的配置，raw 就非空，detect_os_language() 根本不会跑，
 *   断言就变成在测「我们自己写进去的值」。所以这里 **WB_CONFIG 指向一个尚不存在的 workbench.json**：
 *   显式 .json 路径不存在时 load() 走纯默认 + 纯净首启分支，db/key/cache 由「显式 --config 且没写
 *   storage 键」那条不变量重定向到配置所在目录，真实 ~/.video-workbench 一个字节都不写。
 *   已知边界（不是缺陷）：media_root / models_root / ffmpeg_dir 的默认值是 %APPDATA%/VideoWorkbench，
 *   纯首启下改不了它们；它们不在 ~/.video-workbench 里，本脚本用前后快照逐项比对守那条线。
 *
 * 中文扫描的允许面（fail-closed 之外唯一放行项，全部在 detail 里打出来）：
 *   1) 语言自称按钮：onboard-lang-toggle / settings-language-zh / settings-language-en
 *      （en-US 字典里 settings.language.zhCN 就是「简体中文」，那是按钮自称，不是漏翻）；
 *   2) 整段文本恰好等于「简体中文」；
 *   3) 带 data-cjk-allowed 属性的元素；
 *   4) 看起来是真实路径 / 媒体文件名（盘符 + 分隔符、%APPDATA%、~/、已知扩展名结尾）——
 *      用户名或素材名带中文时那不是界面漏翻。
 *   aria-label / title 里的中文只进 advisory（提示，不判红），因为它们不是 innerText。
 *
 * 运行（**仓库根**，不是 desktop/）：
 *   node desktop/e2e/phase3/s3-i18n-and-mcp-ui.mjs
 *   node desktop/e2e/phase3/s3-i18n-and-mcp-ui.mjs --screenshots-dir build/accept/phase3_s3/shots
 *   node desktop/e2e/phase3/s3-i18n-and-mcp-ui.mjs --viewport 1100x760
 * 退出码：0 = PASS；1 = 有红；2 = 环境起不来（编译失败 / 缺 playwright-core / 缺 electron.exe / 起窗失败）。
 * 收尾两行：S3_E2E_OK=<n> RED=<m> 与 S3_E2E_VERDICT=PASS|FAIL。
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const outRoot = path.join(repo, "build", "accept", "phase3_s3", "ui");
const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const MAIN_SRC = path.join(desktop, "electron", "main.ts");
const MAIN_JS = path.join(desktop, "dist-electron", "electron", "main.js");
const TSC_BIN = path.join(desktop, "node_modules", "typescript", "bin", "tsc");

/** 顶栏阶段 tab（desktop/src/workspace/stages.ts 的 STAGES，data-stage-tab=key）。 */
const STAGE_KEYS = ["capture", "library", "subtitle", "summary", "clip", "merge"];
/** 设置页全部 tab（SettingsPage.tsx 的 TABS）。 */
const SETTINGS_TABS = ["appearance", "notify", "keymap", "storage", "model", "download", "about"];
/** 语言自称按钮：en-US 字典里 settings.language.zhCN 仍是「简体中文」。 */
const LANGUAGE_SELF_NAME_TESTIDS = ["onboard-lang-toggle", "settings-language-zh", "settings-language-en"];
const LANGUAGE_SELF_NAME_TEXTS = ["简体中文"];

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
  for (const prefix of [os.homedir(), repo, desktop]) value = value.split(prefix).join("<PATH>");
  return value;
}

// ---------------------------------------------------------------- CLI 参数
function parseViewport(raw) {
  const matched = /^(\d{3,5})x(\d{3,5})$/.exec(String(raw || "").trim());
  if (!matched) return { width: 1440, height: 900, invalid: String(raw) };
  return { width: Number(matched[1]), height: Number(matched[2]) };
}

function parseArgs(argv) {
  const out = { screenshotsDir: null, viewport: { width: 1440, height: 900 } };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (arg === "--screenshots-dir") {
      out.screenshotsDir = path.resolve(String(argv[index + 1] || ""));
      index += 1;
      continue;
    }
    if (arg.indexOf("--screenshots-dir=") === 0) {
      out.screenshotsDir = path.resolve(arg.slice("--screenshots-dir=".length));
      continue;
    }
    if (arg === "--viewport") {
      out.viewport = parseViewport(argv[index + 1]);
      index += 1;
      continue;
    }
    if (arg.indexOf("--viewport=") === 0) {
      out.viewport = parseViewport(arg.slice("--viewport=".length));
      continue;
    }
  }
  return out;
}

// ---------------------------------------------------------------- 截图（可选）
async function shot(page, name, dir) {
  if (!dir) return null;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  await page.screenshot({ path: file, animations: "disabled" });
  const bytes = fs.readFileSync(file);
  const info = { name, path: file, bytes: bytes.length };
  screenshots.push(info);
  console.log("[shot] " + name + " " + bytes.length + "B");
  return info;
}

// ---------------------------------------------------------------- 编译（两条腿，照抄 phase2）
function ensureCompiled() {
  const electronStale = !fs.existsSync(MAIN_JS) || fs.statSync(MAIN_JS).mtimeMs < fs.statSync(MAIN_SRC).mtimeMs;
  const rendererStale = rendererIsStale();
  if (!electronStale && !rendererStale) {
    console.log("[build] reused (electron fresh, renderer fresh)");
    return "reused";
  }
  if (electronStale) buildElectron();
  if (rendererStale) buildRenderer();
  const reading = electronStale && rendererStale ? "rebuilt:both" : electronStale ? "rebuilt:electron" : "rebuilt:renderer";
  console.log("[build] " + reading + " (electronStale=" + electronStale + " rendererStale=" + rendererStale + ")");
  return reading;
}

/** 渲染层落后于源码吗：比 desktop/src 下 .ts/.tsx/.css 的最新 mtime 与 dist/index.html。 */
function rendererIsStale() {
  const indexHtml = path.join(desktop, "dist", "index.html");
  if (!fs.existsSync(indexHtml)) return true;
  const indexMtime = fs.statSync(indexHtml).mtimeMs;
  let newest = 0;
  let newestFile = "";
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > newest) {
          newest = mtime;
          newestFile = full;
        }
      }
    }
  };
  walk(path.join(desktop, "src"));
  if (newest > indexMtime) {
    console.log("[build] renderer stale: " + path.relative(repo, newestFile).split(path.sep).join("/") + " newer than dist/index.html");
    return true;
  }
  return false;
}

function buildElectron() {
  if (!fs.existsSync(TSC_BIN)) throw new Error("typescript not installed: " + TSC_BIN);
  execFileSync(process.execPath, [TSC_BIN, "-p", "tsconfig.electron.json"], { cwd: desktop, stdio: "inherit" });
  if (!fs.existsSync(MAIN_JS)) throw new Error("build produced no " + MAIN_JS);
}

function buildRenderer() {
  const viteBin = path.join(desktop, "node_modules", "vite", "bin", "vite.js");
  if (!fs.existsSync(viteBin)) throw new Error("vite not installed: " + viteBin + " —— 渲染层没法重编，不许静默跳过");
  execFileSync(process.execPath, [viteBin, "build"], { cwd: desktop, stdio: "inherit" });
  if (!fs.existsSync(path.join(desktop, "dist", "index.html"))) {
    throw new Error("renderer build produced no dist/index.html");
  }
}

// ---------------------------------------------------------------- 隔离配置（纯净首启）
/**
 * 纯净首启夹具：**故意不写配置文件**。
 * WB_CONFIG 指向 <tmp>/workbench.json（不存在），sidecar 的 config.load() 走
 * 「显式 .json + 目标不存在 + raw/side 皆空」=> detect_os_language() 生效，
 * 且 db_path / key_path / cache_root 被重定向到本目录。真实 ~/.video-workbench 只读不写。
 */
function makeFreshConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-s3-" + tag + "-"));
  const configPath = path.join(dir, "workbench.json");
  if (fs.existsSync(configPath)) throw new Error("fresh config path must not exist: " + configPath);
  const profileDir = path.join(dir, "electron-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  return { dir, configPath, profileDir };
}

/** 真实配置家快照：存在性 + 每个文件的相对路径 / 字节 / mtime，用来判「零污染」。 */
function snapshotRealHome() {
  const home = path.join(os.homedir(), ".video-workbench");
  if (!fs.existsSync(home)) return { exists: false, entries: [] };
  const entries = [];
  const walk = (dir, rel) => {
    let items = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      const relPath = rel ? rel + "/" + item.name : item.name;
      if (item.isDirectory()) {
        walk(full, relPath);
        continue;
      }
      try {
        const stat = fs.statSync(full);
        entries.push({ path: relPath, bytes: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
      } catch (error) {
        /* 读不到就当它不在快照里 */
      }
    }
  };
  walk(home, "");
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { exists: true, entries };
}

// ---------------------------------------------------------------- 起窗
async function launchWorkbench(env, userDataDir) {
  const { _electron: electron } = await import("playwright-core");
  let app = null;
  let page = null;
  let launchError = null;
  let attempts = 0;
  for (let attempt = 1; attempt <= 2 && !app; attempt += 1) {
    attempts = attempt;
    try {
      app = await electron.launch({ executablePath: electronExe, args: ["--user-data-dir=" + userDataDir, desktop], cwd: desktop, env, timeout: 180000 });
      console.log("[launch] app launched (attempt " + attempt + ")");
      page = await app.firstWindow({ timeout: 120000 });
      page.setDefaultTimeout(25000);
      page.on("console", (message) => { if (message.type() === "error") consoleErrors.push({ kind: "console", text: scrub(message.text()) }); });
      page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: scrub(error.message) }));
    } catch (error) {
      launchError = scrub(error && error.message ? error.message : error);
      app = null;
      page = null;
      console.log("[launch] attempt " + attempt + " failed: " + launchError.split("\n")[0]);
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
      workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
      stageTabs: document.querySelectorAll("[data-stage-tab]").length,
      skin: document.documentElement.dataset.skin || null,
      lang: document.documentElement.lang || null,
      hasBridge: Boolean(window.wbDesktop),
    })).catch(() => snapshot);
    if (snapshot && snapshot.workbenchNodes > 0) break;
    await delay(250);
  }
  await delay(600);
  return snapshot;
}

/** 真 IPC：渲染层 window.wbDesktop.rpc -> preload -> ipcMain("wb:rpc") -> Named Pipe -> Python。 */
async function rpc(page, method, params) {
  return page.evaluate(([name, payload]) => window.wbDesktop.rpc(name, payload), [method, params === undefined ? null : params]);
}

async function waitHash(page, want, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 30000);
  let seen = null;
  while (Date.now() < deadline) {
    seen = await page.evaluate(() => window.location.hash).catch(() => seen);
    if (seen === want) return seen;
    await delay(200);
  }
  return seen;
}

async function waitBox(page, selector, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);
  let last = { found: false, height: 0, width: 0 };
  while (Date.now() < deadline) {
    last = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false, height: 0, width: 0 };
      const box = el.getBoundingClientRect();
      return { found: true, height: Math.round(box.height), width: Math.round(box.width) };
    }, selector).catch(() => last);
    if (last.found && last.height > 0) return last;
    await delay(250);
  }
  return last;
}

async function waitLang(page, want, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  let seen = null;
  while (Date.now() < deadline) {
    seen = await page.evaluate(() => document.documentElement.lang || null).catch(() => seen);
    if (seen === want) return seen;
    await delay(200);
  }
  return seen;
}

async function pollUntil(fn, predicate, timeoutMs, intervalMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  let last = null;
  while (Date.now() < deadline) {
    last = await fn().catch(() => last);
    if (predicate(last)) return last;
    await delay(intervalMs || 400);
  }
  return last;
}

async function firstExisting(page, selectors) {
  for (const selector of selectors) {
    const found = await page.evaluate((sel) => Boolean(document.querySelector(sel)), selector).catch(() => false);
    if (found) return selector;
  }
  return null;
}

// ---------------------------------------------------------------- 中文扫描
/**
 * 扫可见文本里的 CJK。命中必须带视图名 + 片段 + 所属元素，fail-closed。
 * rootSelector 给定时只扫匹配到的那些元素（用来单看 Dockview 页签）。
 */
function scanCjk(page, options) {
  const opts = options || {};
  return page.evaluate((cfg) => {
    const CJK = /[\u4e00-\u9fff]/;
    const view = cfg.view || "";
    const allowTestIds = cfg.allowTestIds || [];
    const allowExact = cfg.allowExact || [];
    const allowAttr = cfg.allowAttr || "data-cjk-allowed";
    const rootSelector = cfg.rootSelector || "";
    const backslash = String.fromCharCode(92);
    const allowSelector = allowTestIds.map((id) => '[data-testid="' + id + '"]').join(",");
    const roots = rootSelector
      ? Array.from(document.querySelectorAll(rootSelector))
      : (document.body ? [document.body] : []);
    const hits = [];
    const skipped = [];
    const advisory = [];
    let scanned = 0;

    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const style = window.getComputedStyle(el);
      if (!style) return false;
      if (style.visibility === "hidden" || style.display === "none") return false;
      if (Number(style.opacity) === 0) return false;
      return el.getClientRects().length > 0;
    };

    const describe = (el, text) => ({
      view: view,
      tag: el && el.tagName ? el.tagName.toLowerCase() : "?",
      testid: el && el.getAttribute ? el.getAttribute("data-testid") : null,
      cls: el && typeof el.className === "string" ? el.className.slice(0, 60) : "",
      text: text.slice(0, 80),
      matched: (text.match(CJK) || []).slice(0, 8).join(""),
    });

    const isAllowed = (el, text) => {
      if (allowSelector && el && el.closest && el.closest(allowSelector)) return true;
      if (el && el.hasAttribute && el.hasAttribute(allowAttr)) return true;
      if (el && el.closest && el.closest("[" + allowAttr + "]")) return true;
      if (allowExact.indexOf(text) >= 0) return true;
      return false;
    };

    const isPathish = (text) => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      const hasDrive = trimmed.indexOf(":") > 0 && (trimmed.indexOf("/") >= 0 || trimmed.indexOf(backslash) >= 0);
      const hasExt = /\.(mp4|mkv|mov|flv|mp3|m4a|srt|ass|jpg|jpeg|png|webp|json|exe|py|db|bin)$/i.test(trimmed);
      const hasEnv = trimmed.indexOf("%APPDATA%") >= 0 || trimmed.indexOf("%LOCALAPPDATA%") >= 0 || trimmed.charAt(0) === "~";
      return hasDrive || hasExt || hasEnv;
    };

    const judge = (el, text, kind) => {
      const trimmed = String(text || "").replace(/\s+/g, " ").trim();
      if (!trimmed) return;
      scanned += 1;
      if (!CJK.test(trimmed)) return;
      if (isAllowed(el, trimmed)) {
        skipped.push({ view: view, reason: "allow-list", kind: kind, text: trimmed.slice(0, 60) });
        return;
      }
      if (isPathish(trimmed)) {
        skipped.push({ view: view, reason: "path-or-media-name", kind: kind, text: trimmed.slice(0, 60) });
        return;
      }
      const hit = describe(el, trimmed);
      hit.kind = kind;
      hits.push(hit);
    };

    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      let node = walker.nextNode();
      while (node) {
        const parent = node.parentElement;
        if (parent) {
          const tag = parent.tagName ? parent.tagName.toUpperCase() : "";
          if (tag !== "SCRIPT" && tag !== "STYLE" && tag !== "NOSCRIPT" && tag !== "TEMPLATE" && isVisible(parent)) {
            judge(parent, node.nodeValue, "text");
          }
        }
        node = walker.nextNode();
      }
      const fields = root.querySelectorAll ? Array.from(root.querySelectorAll("input, textarea, select")) : [];
      for (const field of fields) {
        if (!isVisible(field)) continue;
        if (field.value) judge(field, String(field.value), "value");
        const placeholder = field.getAttribute ? field.getAttribute("placeholder") : null;
        if (placeholder) judge(field, placeholder, "placeholder");
      }
      const labelled = root.querySelectorAll ? Array.from(root.querySelectorAll("[aria-label], [title]")) : [];
      for (const el of labelled) {
        if (!isVisible(el)) continue;
        for (const attr of ["aria-label", "title"]) {
          const value = el.getAttribute(attr);
          if (value && CJK.test(value) && !isAllowed(el, value)) {
            advisory.push({ view: view, attr: attr, text: String(value).slice(0, 60) });
          }
        }
      }
    }

    return { view: view, roots: roots.length, scanned: scanned, hits: hits, skipped: skipped, advisory: advisory };
  }, opts);
}

function summarizeScan(scan) {
  return {
    view: scan.view,
    roots: scan.roots,
    scanned: scan.scanned,
    hitCount: scan.hits.length,
    hits: scan.hits.slice(0, 6),
    skippedCount: scan.skipped.length,
    skipped: scan.skipped.slice(0, 6),
    advisoryCount: scan.advisory.length,
    advisory: scan.advisory.slice(0, 4),
  };
}

// ---------------------------------------------------------------- 读回形状
function readPrefsLanguage(prefs) {
  if (!prefs || typeof prefs !== "object") return null;
  const candidates = [
    prefs.language,
    prefs.desktop && prefs.desktop.language,
    prefs.prefs && prefs.prefs.language,
    prefs.values && prefs.values.desktop && prefs.values.desktop.language,
  ];
  for (const value of candidates) {
    if (value === "zh-CN" || value === "en-US") return value;
  }
  return null;
}

function readSettingsLanguage(settings) {
  if (!settings || typeof settings !== "object") return null;
  const candidates = [
    settings.app && settings.app.language,
    settings.values && settings.values.app && settings.values.app.language,
    settings.language,
    settings.settings && settings.settings.app && settings.settings.app.language,
  ];
  for (const value of candidates) {
    if (value === "zh-CN" || value === "en-US") return value;
  }
  return null;
}

function readSummaryLanguage(settings) {
  if (!settings || typeof settings !== "object") return null;
  const llm = settings.llm || (settings.values && settings.values.llm) || null;
  if (!llm || typeof llm !== "object") return null;
  const value = llm.summary_language;
  return typeof value === "string" ? value : null;
}

/** Radix Select：点开触发器，按文案优先 / 序号兜底选一项。 */
async function pickSelectOption(page, triggerSelector, want) {
  await page.click(triggerSelector);
  await page.waitForSelector('[role="option"]', { timeout: 10000 }).catch(() => null);
  const options = await page.evaluate(() => Array.from(document.querySelectorAll('[role="option"]')).map((el, index) => ({
    index: index,
    text: String(el.textContent || "").trim(),
  })));
  if (!options.length) {
    await page.keyboard.press("Escape").catch(() => {});
    return { ok: false, options };
  }
  let target = null;
  if (want && want.prefer) target = options.find((item) => want.prefer.test(item.text)) || null;
  if (!target && want && typeof want.index === "number") target = options[want.index] || null;
  if (!target) {
    await page.keyboard.press("Escape").catch(() => {});
    return { ok: false, options };
  }
  const handles = await page.$$('[role="option"]');
  await handles[target.index].click();
  await delay(500);
  return { ok: true, chosen: target, options };
}

// ---------------------------------------------------------------- 主流程
async function main() {
  const generatedAt = new Date().toISOString();
  const cli = parseArgs(process.argv.slice(2));
  let build = "skipped";
  let isolated = null;
  let app = null;
  let page = null;
  let bodyError = null;
  const homeBefore = snapshotRealHome();

  try {
    build = ensureCompiled();
  } catch (error) {
    block("build", "electron / 渲染层编译失败", { error: scrub(error && error.message ? error.message : error) });
    writeResult(generatedAt, "BLOCKED", "build failed", [], build, cli, homeBefore, homeBefore);
    console.log("S3_E2E_OK=0 RED=0");
    console.log("S3_E2E_VERDICT=FAIL");
    process.exitCode = 2;
    return;
  }

  if (!fs.existsSync(electronExe)) {
    block("env", "electron.exe 不存在", { electronExe: scrub(electronExe) });
    writeResult(generatedAt, "BLOCKED", "electron.exe missing", [], build, cli, homeBefore, homeBefore);
    console.log("S3_E2E_OK=0 RED=0");
    console.log("S3_E2E_VERDICT=FAIL");
    process.exitCode = 2;
    return;
  }
  try {
    await import("playwright-core");
  } catch (error) {
    block("env", "playwright-core 不可解析（应在 desktop/e2e/node_modules 下）", { error: scrub(error && error.message ? error.message : error) });
    writeResult(generatedAt, "BLOCKED", "playwright-core missing", [], build, cli, homeBefore, homeBefore);
    console.log("S3_E2E_OK=0 RED=0");
    console.log("S3_E2E_VERDICT=FAIL");
    process.exitCode = 2;
    return;
  }

  try {
    isolated = makeFreshConfig("i18n");
    const env = { ...process.env, WB_CONFIG: isolated.configPath, WB_DEFAULT_LANGUAGE: "en-US" };
    delete env.ELECTRON_RUN_AS_NODE;
    console.log("[env] WB_CONFIG=" + scrub(isolated.configPath) + " WB_DEFAULT_LANGUAGE=en-US viewport=" + cli.viewport.width + "x" + cli.viewport.height);

    const launched = await launchWorkbench(env, isolated.profileDir);
    app = launched.app;
    page = launched.page;
    if (!page) {
      block("launch", "真 Electron 窗口没起来", { attempts: launched.attempts, error: launched.launchError });
      writeResult(generatedAt, "BLOCKED", "launch failed: " + String(launched.launchError || ""), [], build, cli, homeBefore, homeBefore);
      console.log("S3_E2E_OK=0 RED=0");
      console.log("S3_E2E_VERDICT=FAIL");
      process.exitCode = 2;
      return;
    }

    // ------------------------------------------------------------ 视口
    const sizeApplied = await app.evaluate(({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) return null;
      win.setContentSize(size.width, size.height);
      return { width: win.getContentSize()[0], height: win.getContentSize()[1] };
    }, cli.viewport).catch((error) => ({ error: scrub(error && error.message ? error.message : error) }));
    await delay(700);
    const innerSize = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => null);
    check("ENV", "视口按 --viewport 生效（内容区尺寸与请求一致，容差 2px）",
      Boolean(innerSize)
      && Math.abs(innerSize.width - cli.viewport.width) <= 2
      && Math.abs(innerSize.height - cli.viewport.height) <= 2,
      { requested: cli.viewport, applied: sizeApplied, inner: innerSize });

    // ------------------------------------------------------------ L1 纯净首启 en-US
    const onboardHash = await waitHash(page, "#/onboard", 45000);
    const onboardBox = await waitBox(page, '[data-testid="onboard-page"]', 20000);
    check("L1", "纯净首启自动进向导（ui.onboarded 缺省 false，脚本没碰过 hash）",
      onboardHash === "#/onboard" && onboardBox.found === true && onboardBox.height > 0,
      { hash: onboardHash, box: onboardBox });

    const langFirst = await waitLang(page, "en-US", 30000);
    check("L1", "首启 OS 语言初选：documentElement.lang === en-US（WB_DEFAULT_LANGUAGE=en-US 注入）",
      langFirst === "en-US", { lang: langFirst });

    const onboardScan = await scanCjk(page, {
      view: "onboard(en-US)",
      allowTestIds: LANGUAGE_SELF_NAME_TESTIDS,
      allowExact: LANGUAGE_SELF_NAME_TEXTS,
    });
    check("L1", "向导页可见文本零意外中文（语言自称按钮除外）", onboardScan.hits.length === 0, summarizeScan(onboardScan));
    await shot(page, "onboard-en.png", cli.screenshotsDir);

    // ------------------------------------------------------------ L2 顶栏热切换
    await page.click('[data-testid="onboard-lang-toggle"]');
    const langZh = await waitLang(page, "zh-CN", 15000);
    check("L2", "点 onboard-lang-toggle 热切到 zh-CN（零重启）", langZh === "zh-CN", { lang: langZh });
    const zhScan = await scanCjk(page, {
      view: "onboard(zh-CN)",
      allowTestIds: LANGUAGE_SELF_NAME_TESTIDS,
      allowExact: LANGUAGE_SELF_NAME_TEXTS,
    });
    check("L2", "zh-CN 下页面真的出现中文（扫描器正对照：有牙）", zhScan.hits.length > 0, summarizeScan(zhScan));

    await page.click('[data-testid="onboard-lang-toggle"]');
    const langBack = await waitLang(page, "en-US", 15000);
    const backScan = await scanCjk(page, {
      view: "onboard(en-US,after-toggle)",
      allowTestIds: LANGUAGE_SELF_NAME_TESTIDS,
      allowExact: LANGUAGE_SELF_NAME_TEXTS,
    });
    check("L2", "再点一次切回 en-US 且可见文本零意外中文",
      langBack === "en-US" && backScan.hits.length === 0,
      { lang: langBack, scan: summarizeScan(backScan) });

    // ------------------------------------------------------------ L3 双端持久化
    const persisted = await pollUntil(async () => {
      const prefs = await rpc(page, "app.desktop_prefs.get", {}).catch(() => null);
      const settings = await rpc(page, "app.settings.get", {}).catch(() => null);
      return {
        prefLanguage: readPrefsLanguage(prefs),
        appLanguage: readSettingsLanguage(settings),
      };
    }, (value) => Boolean(value) && value.prefLanguage === "en-US" && value.appLanguage === "en-US", 20000, 500);
    check("L3", "语言双端持久化一致：desktop_prefs.language 与 settings.app.language 都是 en-US",
      Boolean(persisted) && persisted.prefLanguage === "en-US" && persisted.appLanguage === "en-US",
      persisted);

    // ------------------------------------------------------------ W1 进主工作台
    const doneRaw = await rpc(page, "app.onboard.done", { skipped: true }).catch((error) => ({ error: scrub(error && error.message ? error.message : error) }));
    await page.evaluate(() => { window.location.hash = "#/"; });
    const ready = await waitWorkbench(page);
    check("W1", "走完向导后进主工作台：wb-workbench 挂载 + wbDesktop 桥可用 + 6 个阶段 tab",
      Boolean(ready) && ready.workbenchNodes > 0 && ready.hasBridge === true && ready.stageTabs === STAGE_KEYS.length,
      { done: doneRaw, ready });

    // ------------------------------------------------------------ S1 设置页外观语言
    await page.evaluate(() => { window.location.hash = "#/settings"; });
    await waitBox(page, '[data-testid="settings-page"]', 25000);
    await page.click('[data-testid="settings-tab-appearance"]');
    const enButton = await waitBox(page, '[data-testid="settings-language-en"]', 20000);
    const enActive = await page.getAttribute('[data-testid="settings-language-en"]', "data-active").catch(() => null);
    check("S1", "外观页：settings-language-en 在场且 data-active=true（当前就是英文）",
      enButton.found === true && enButton.height > 0 && enActive === "true",
      { box: enButton, active: enActive });

    await page.click('[data-testid="settings-language-zh"]');
    const settingsZh = await waitLang(page, "zh-CN", 15000);
    check("S1", "点 settings-language-zh → documentElement.lang === zh-CN", settingsZh === "zh-CN", { lang: settingsZh });

    await page.click('[data-testid="settings-language-en"]');
    const settingsEn = await waitLang(page, "en-US", 15000);
    check("S1", "点 settings-language-en → documentElement.lang === en-US", settingsEn === "en-US", { lang: settingsEn });
    await shot(page, "settings-appearance-en.png", cli.screenshotsDir);

    // Dockview 容器只在「自定义布局（Dock）」模式下挂载；默认是 Page 模式，页签根本没渲染，
    // 所以上一版这里扫到 roots=0。语言切换只在设置页，而设置页路由会卸载工作台，
    // 因此顺序是：先在 zh-CN 下挂一次 Dockview（证明扫描域真的看得见页签），
    // 再回设置页做 zh-CN → en-US 切换，回来重新挂上 Dockview 断言零中文残留，最后切回 Page。
    const dockStageTab = '[data-stage-tab="capture"]';
    const dockLayoutTrigger = '[data-testid="layout-menu-trigger"]';
    const dockCustomViewToggle = '[data-testid="layout-toggle-custom-view"]';
    const dockPageToggle = '[data-testid="topbar-return-page"]';
    // 自定义布局入口已并入顶栏布局菜单：开菜单 → 点「自由分屏」；已在布局态就只把菜单收起。
    const enterCustomView = async () => {
      const triggerBox = await waitBox(page, dockLayoutTrigger, 20000);
      if (!triggerBox.found) return false;
      await page.click(dockLayoutTrigger);
      const toggleBox = await waitBox(page, dockCustomViewToggle, 10000);
      if (!toggleBox.found) return false;
      const checked = await page.getAttribute(dockCustomViewToggle, "aria-checked");
      if (checked === "true") {
        // 已在自由分屏态：这一下是「收起菜单」，不能再点开关，否则会弹回 Page 模式。
        await page.click(dockLayoutTrigger);
      } else {
        await page.click(dockCustomViewToggle);
      }
      await delay(900);
      return true;
    };
    const mountDockTabs = async () => {
      await page.evaluate(() => { window.location.hash = "#/"; });
      await waitWorkbench(page);
      const tabBox = await waitBox(page, dockStageTab, 20000);
      if (tabBox.found) {
        await page.click(dockStageTab);
        await delay(700);
      }
      await enterCustomView();
      return waitBox(page, '[class*="dv-tab"]', 20000);
    };

    await page.click('[data-testid="settings-language-zh"]');
    await waitLang(page, "zh-CN", 15000);
    const zhDockBox = await mountDockTabs();
    const zhDockScan = await scanCjk(page, { view: "dock-tabs@workbench(zh-CN)", rootSelector: '[class*="dv-tab"]' });

    await page.evaluate(() => { window.location.hash = "#/settings"; });
    await waitBox(page, '[data-testid="settings-page"]', 25000);
    await page.click('[data-testid="settings-tab-appearance"]');
    await waitBox(page, '[data-testid="settings-language-en"]', 20000);
    await page.click('[data-testid="settings-language-en"]');
    const dockLang = await waitLang(page, "en-US", 15000);

    const dockBox = await mountDockTabs();
    const dockScan = await scanCjk(page, { view: "dock-tabs@workbench(en-US)", rootSelector: '[class*="dv-tab"]' });
    check("S1", "Dockview 面板页签同步切回英文（在场且零中文残留）",
      dockScan.roots > 0 && dockScan.hits.length === 0,
      {
        lang: dockLang,
        mounted: dockBox,
        zhMounted: zhDockBox,
        zhScan: summarizeScan(zhDockScan),
        scan: summarizeScan(dockScan),
      });

    const pageToggleBox = await waitBox(page, dockPageToggle, 10000);
    if (pageToggleBox.found) {
      await page.click(dockPageToggle);
      await delay(500);
    }

    // ------------------------------------------------------------ S2 模型页总结语言
    await page.evaluate(() => { window.location.hash = "#/settings"; });
    await waitBox(page, '[data-testid="settings-page"]', 25000);
    await page.click('[data-testid="settings-tab-model"]');
    const summaryBox = await waitBox(page, '[data-testid="settings-summary-language"]', 25000);
    check("S2", "模型页 settings-summary-language 选择器可见", summaryBox.found === true && summaryBox.height > 0, summaryBox);

    const pickedEn = await pickSelectOption(page, '[data-testid="settings-summary-language"]', { prefer: /english|en-US/i, index: 3 });
    const afterEn = await pollUntil(async () => readSummaryLanguage(await rpc(page, "app.settings.get", {}).catch(() => null)),
      (value) => value === "en-US", 20000, 500);
    check("S2", "切到 en-US 后 app.settings.get 读回 llm.summary_language === en-US",
      afterEn === "en-US", { picked: pickedEn, value: afterEn });

    const pickedFollow = await pickSelectOption(page, '[data-testid="settings-summary-language"]', { prefer: /follow|跟随|界面/i, index: 0 });
    const afterFollow = await pollUntil(async () => readSummaryLanguage(await rpc(page, "app.settings.get", {}).catch(() => null)),
      (value) => value === "follow_ui", 20000, 500);
    check("S2", "切回 follow_ui 并读回一致（不留脏值）", afterFollow === "follow_ui", { picked: pickedFollow, value: afterFollow });

    // ------------------------------------------------------------ S3 MCP 卡片
    const mcpCard = await waitBox(page, '[data-testid="settings-mcp-card"]', 20000);
    check("S3", "模型页 settings-mcp-card 可见", mcpCard.found === true && mcpCard.height > 0, mcpCard);

    const mcpJson = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return el ? String(el.textContent || "") : "";
    }, '[data-testid="settings-mcp-json"]').catch(() => "");
    let parsed = null;
    let parseError = null;
    try {
      parsed = JSON.parse(mcpJson);
    } catch (error) {
      parseError = String(error && error.message ? error.message : error);
    }
    const command = parsed && parsed.mcpServers && parsed.mcpServers.videoworkbench
      ? parsed.mcpServers.videoworkbench.command
      : null;
    check("S3", "settings-mcp-json 是合法 JSON 且 mcpServers.videoworkbench.command 是非空字符串",
      typeof command === "string" && command.trim().length > 0,
      { parseError: parseError, command: command, bytes: mcpJson.length });
    check("S3", "MCP JSON 不含任何 publish 字符串（只读接入，不带发布能力）",
      mcpJson.length > 0 && !/publish/i.test(mcpJson),
      { bytes: mcpJson.length, publishHits: (mcpJson.match(/publish/gi) || []).length });

    await page.click('[data-testid="settings-mcp-copy"]');
    const copiedBox = await waitBox(page, '[data-testid="settings-mcp-copied"]', 8000);
    const copyFailed = await page.evaluate((sel) => Boolean(document.querySelector(sel)), '[data-testid="settings-mcp-copy-failed"]').catch(() => false);
    check("S3", "点 settings-mcp-copy 后出现 settings-mcp-copied 反馈（且不是失败态）",
      copiedBox.found === true && copiedBox.height > 0 && copyFailed === false,
      { copied: copiedBox, copyFailed: copyFailed });
    await shot(page, "settings-model-mcp-en.png", cli.screenshotsDir);

    // ------------------------------------------------------------ SCAN 全站零意外中文
    await page.evaluate(() => { window.location.hash = "#/"; });
    await waitWorkbench(page);
    for (const key of STAGE_KEYS) {
      const tabSelector = '[data-stage-tab="' + key + '"]';
      const tabBox = await waitBox(page, tabSelector, 15000);
      if (!tabBox.found) {
        check("SCAN", "阶段 tab " + key + " 在场", false, tabBox);
        continue;
      }
      await page.click(tabSelector);
      await delay(900);
      const scan = await scanCjk(page, {
        view: "stage:" + key,
        allowTestIds: LANGUAGE_SELF_NAME_TESTIDS,
        allowExact: LANGUAGE_SELF_NAME_TEXTS,
      });
      check("SCAN", "阶段 " + key + " 零意外中文", scan.hits.length === 0, summarizeScan(scan));
      await shot(page, "stage-" + key + "-en.png", cli.screenshotsDir);

      if (key === "summary") {
        // 空白工作区没选中项目：项目总结是空态，没有发布子视图入口（上一版 selector=null 就是这么来的）。
        // 轻量总结（Quick）自带 [data-view="publish"]，先切过去再找入口。
        const lightTab = '[data-testid="summary-mode"] [data-mode="light"]';
        const lightBox = await waitBox(page, lightTab, 15000);
        if (lightBox.found) {
          await page.click(lightTab);
          await delay(900);
        }
        const publishSelector = await firstExisting(page, [
          '[data-view="publish"]',
          '[data-testid="summary-view-publish"]',
          '[data-testid="summary-light-view-publish"]',
        ]);
        check("SCAN", "总结台「发布到 B 站」子视图入口在场", Boolean(publishSelector), { selector: publishSelector });
        if (publishSelector) {
          await page.click(publishSelector);
          await delay(900);
          const publishScan = await scanCjk(page, {
            view: "stage:summary/publish",
            allowTestIds: LANGUAGE_SELF_NAME_TESTIDS,
            allowExact: LANGUAGE_SELF_NAME_TEXTS,
          });
          check("SCAN", "总结台发布子视图零意外中文", publishScan.hits.length === 0, summarizeScan(publishScan));
          await shot(page, "stage-summary-publish-en.png", cli.screenshotsDir);
          const draftSelector = await firstExisting(page, ['[data-testid="summary-view-draft"]', '[data-testid="summary-light-view-draft"]']);
          if (draftSelector) {
            await page.click(draftSelector);
            await delay(600);
          }
        }
      }
    }

    await page.evaluate(() => { window.location.hash = "#/settings"; });
    await waitBox(page, '[data-testid="settings-page"]', 25000);
    for (const tab of SETTINGS_TABS) {
      const tabSelector = '[data-testid="settings-tab-' + tab + '"]';
      const tabBox = await waitBox(page, tabSelector, 15000);
      if (!tabBox.found) {
        check("SCAN", "设置 tab " + tab + " 在场", false, tabBox);
        continue;
      }
      await page.click(tabSelector);
      await delay(800);
      const scan = await scanCjk(page, {
        view: "settings:" + tab,
        allowTestIds: LANGUAGE_SELF_NAME_TESTIDS,
        allowExact: LANGUAGE_SELF_NAME_TEXTS,
      });
      check("SCAN", "设置 tab " + tab + " 零意外中文", scan.hits.length === 0, summarizeScan(scan));
    }

    const jobsInfo = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="jobs-stage"]');
      return el ? { present: true, text: String(el.textContent || "").trim() } : { present: false, text: "" };
    }).catch(() => ({ present: false, text: "" }));
    check("SCAN", "任务中心阶段标签 jobs-stage 在场时无中文", jobsInfo.present === false || !/[\u4e00-\u9fff]/.test(jobsInfo.text), jobsInfo);

    // 命令面板：Ctrl+Shift+P（固定入口）→ Ctrl+K → 顶栏按钮
    await page.evaluate(() => { window.location.hash = "#/"; });
    await waitWorkbench(page);
    await delay(500);
    let openedBy = null;
    let paletteBox = { found: false, height: 0, width: 0 };
    await page.keyboard.press("Control+Shift+P").catch(() => {});
    paletteBox = await waitBox(page, '[data-testid="command-palette"]', 3000);
    if (paletteBox.found && paletteBox.height > 0) openedBy = "Control+Shift+P";
    if (!openedBy) {
      await page.keyboard.press("Control+k").catch(() => {});
      paletteBox = await waitBox(page, '[data-testid="command-palette"]', 3000);
      if (paletteBox.found && paletteBox.height > 0) openedBy = "Control+K";
    }
    if (!openedBy) {
      const triggerBox = await waitBox(page, '[data-testid="topbar-command-palette"]', 8000);
      if (triggerBox.found) {
        await page.click('[data-testid="topbar-command-palette"]');
        paletteBox = await waitBox(page, '[data-testid="command-palette"]', 8000);
        if (paletteBox.found && paletteBox.height > 0) openedBy = "topbar-command-palette";
      }
    }
    check("SCAN", "命令面板能打开（Ctrl+Shift+P / Ctrl+K / 顶栏入口三选一）", Boolean(openedBy), { openedBy: openedBy, box: paletteBox });
    if (openedBy) {
      await delay(500);
      const paletteScan = await scanCjk(page, {
        view: "command-palette",
        allowTestIds: LANGUAGE_SELF_NAME_TESTIDS,
        allowExact: LANGUAGE_SELF_NAME_TEXTS,
      });
      check("SCAN", "命令面板零意外中文", paletteScan.hits.length === 0, summarizeScan(paletteScan));
      await shot(page, "palette-en.png", cli.screenshotsDir);
      await page.keyboard.press("Escape").catch(() => {});
      await delay(300);
    }

    if (consoleErrors.length) {
      console.log("[warn] console/page errors（仅登记，不判红）：" + JSON.stringify(consoleErrors.slice(0, 8)));
    }
  } catch (error) {
    bodyError = scrub(error && error.stack ? error.stack : error);
    block("exception", "E2E 走查异常", { error: bodyError.split("\n").slice(0, 6).join(" | ") });
  } finally {
    if (app) await app.close().catch(() => {});
  }

  // ------------------------------------------------------------ CLEAN 零污染 + 清理
  const homeAfter = snapshotRealHome();
  check("CLEAN", "真实 ~/.video-workbench 零污染（前后快照逐项一致）",
    JSON.stringify(homeBefore) === JSON.stringify(homeAfter),
    {
      existsBefore: homeBefore.exists,
      existsAfter: homeAfter.exists,
      filesBefore: homeBefore.entries.length,
      filesAfter: homeAfter.entries.length,
    });

  const failed = checks.filter((entry) => !entry.pass);
  const verdict = blocked.length ? "FAIL" : failed.length === 0 ? "PASS" : "FAIL";
  const keepForDebug = blocked.length > 0 || failed.length > 0;

  if (isolated) {
    if (keepForDebug) {
      console.log("[keep] 失败保留隔离目录便于排错：" + scrub(isolated.dir));
    } else {
      try {
        fs.rmSync(isolated.dir, { recursive: true, force: true });
        console.log("[clean] 隔离目录已删：" + scrub(isolated.dir));
      } catch (error) {
        console.log("[warn] cleanup failed: " + scrub(error && error.message ? error.message : error));
      }
    }
  }

  console.log("");
  console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  writeResult(generatedAt, verdict, bodyError, failed, build, cli, homeBefore, homeAfter);
  console.log("S3_E2E_OK=" + (checks.length - failed.length) + " RED=" + failed.length);
  console.log("S3_E2E_VERDICT=" + verdict);
  process.exitCode = blocked.length ? 2 : failed.length === 0 ? 0 : 1;
}

function writeResult(generatedAt, status, reason, failed, build, cli, homeBefore, homeAfter) {
  const summary = {
    status,
    generatedAt,
    reason: reason ? scrub(reason) : null,
    build,
    cli,
    ok: checks.filter((entry) => entry.pass).length,
    red: failed.length,
    total: checks.length,
    failedNames: failed.map((entry) => entry.group + " :: " + entry.name),
    checks,
    screenshots,
    consoleErrors,
    blocked,
    realHome: { before: homeBefore, after: homeAfter },
  };
  try {
    fs.mkdirSync(outRoot, { recursive: true });
    const file = path.join(outRoot, "s3-i18n-and-mcp-ui.json");
    fs.writeFileSync(file, JSON.stringify(summary, null, 2), "utf8");
    console.log("[result] " + path.relative(repo, file).split(path.sep).join("/") + " " + fs.statSync(file).size + "B");
  } catch (error) {
    console.log("[warn] write result json failed: " + scrub(error && error.message ? error.message : error));
  }
}

main().catch((error) => {
  console.error("[fatal] " + scrub(error && error.stack ? error.stack : error));
  console.log("S3_E2E_OK=0 RED=0");
  console.log("S3_E2E_VERDICT=FAIL");
  process.exitCode = 2;
});
