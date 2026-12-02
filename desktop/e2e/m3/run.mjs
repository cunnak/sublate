/**
 * M3 端到端验收（真 Electron + playwright-core _electron）。
 * ---------------------------------------------------------------------------
 * 覆盖 A 阶段 / B 九 Tab 零坍缩 / C 三态 / D 布局预设 / E NLE 顺序 / F 皮肤×视口 / G 截图。
 * 唯一写者：qa-m3-e2e。只写 e2e/m3、tests/evidence/M3、docs/screenshots/desktop-pro-m3。
 * 隔离：WB_CONFIG 指向 %TEMP% 下复制自真实配置的副本，storage 路径全部改到临时目录；
 * 跑前跑后各记一次三份真实配置的 sha256 并逐字比对。
 */
import { _electron as electron } from "playwright-core";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const outDir = path.resolve(repo, "docs", "screenshots", "desktop-pro-m3");
const evidenceDir = path.resolve(desktop, "tests", "evidence", "M3");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");

const STAGES = ["capture", "library", "subtitle", "summary", "clip", "merge"];
const JOB_TABS = ["all", "download", "transcribe", "subtitle", "summary", "clip", "merge", "export", "system"];
const SKINS = ["studio", "ark", "exhibition", "system"];
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 1100, height: 720 },
];
const PRESETS = ["default", "dual", "review"];

const REAL_CONFIGS = [
  { label: ".video-workbench/config.yaml", file: path.join(os.homedir(), ".video-workbench", "config.yaml") },
  { label: ".bili-scribe/config.yaml", file: path.join(os.homedir(), ".bili-scribe", "config.yaml") },
  { label: ".bili-scribe/workbench.json", file: path.join(os.homedir(), ".bili-scribe", "workbench.json") },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const r2 = (value) => Number(Number(value).toFixed(2));

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = { stages: [], jobsTabs: [], states: {}, layouts: {}, nle: null, matrix: [] };

function check(group, name, pass, detail) {
  const entry = { group, name, pass: Boolean(pass), detail };
  checks.push(entry);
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
    return "unreadable:" + String(error && error.message ? error.message : error);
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
  screenshots.push({ name, file: path.relative(repo, file).split(path.sep).join("/"), ...info });
  console.log("[shot] " + name + " " + info.width + "x" + info.height + " " + info.bytes + "B");
  return info;
}

/** 复制真实配置到 %TEMP%，只改 storage 路径；断言副本里不再出现真实 home 路径。 */
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-m3-" + tag + "-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export"]) {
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

  const realYaml = fs.readFileSync(REAL_CONFIGS[0].file, "utf8");
  const yamlBlock =
    "storage:\n" +
    Object.keys(paths)
      .map((key) => "  " + key + ": " + quote(paths[key]) + "\n")
      .join("");
  const isolatedYaml = realYaml.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, yamlBlock);
  if (isolatedYaml === realYaml) throw new Error("config.yaml storage block was not rewritten");
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(configPath, isolatedYaml, "utf8");

  const realExt = JSON.parse(fs.readFileSync(REAL_CONFIGS[2].file, "utf8"));
  const isolatedExt = { ...realExt, storage: { ...(realExt.storage || {}), ...paths } };
  delete isolatedExt.desktop;
  fs.writeFileSync(path.join(dir, "workbench.json"), JSON.stringify(isolatedExt, null, 2) + "\n", "utf8");

  // 临时目录本身就在 %USERPROFILE%\\AppData\\Local\\Temp 下，先把它抹掉再看有没有别处的真实路径。
  const scrub = (text) => text.split(asPosix(dir)).join("<ISO>").split(dir).join("<ISO>");
  const leaks = [isolatedYaml, JSON.stringify(isolatedExt)].filter((text) => {
    const rest = scrub(text);
    return rest.includes(os.homedir()) || rest.includes("C:/Users") || rest.includes("C:\\\\Users");
  });
  if (leaks.length) throw new Error("isolated config still points at the real home directory: " + leaks[0].slice(0, 400));
  return { dir, configPath, storage };
}

async function resizeWindow(app, page, width, height) {
  const info = await app.evaluate(
    ({ BrowserWindow }, size) => {
      const windows = BrowserWindow.getAllWindows();
      const main = windows.find((win) => !String(win.webContents.getURL()).includes("popout")) || windows[0];
      main.setContentSize(size.width, size.height);
      return { windowCount: windows.length, content: main.getContentSize(), id: main.id };
    },
    { width, height },
  );
  await delay(450);
  const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio }));
  return { requested: { width, height }, actual, ...info };
}

function readModes(page) {
  return page.evaluate(() => {
    const out = {};
    for (const element of document.querySelectorAll("[data-panel-mode]")) {
      out[element.getAttribute("data-panel-mode")] = (element.textContent || "").trim();
    }
    return out;
  });
}

function measureTopbar(page) {
  return page.evaluate(() => {
    const rail = document.querySelector('[data-testid="wb-stage-tabs"]');
    const railRect = rail.getBoundingClientRect();
    const tabs = [...document.querySelectorAll("[data-stage-tab]")].map((element) => {
      const rect = element.getBoundingClientRect();
      // 文字是否被自身裁切要看内层 label（外层 button 有 ellipsis 兜底，scrollWidth 永远不溢出）
      const label = element.querySelector(".wb-stage-tab__label");
      return {
        key: element.getAttribute("data-stage-tab"),
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        label: label
          ? {
              text: (label.textContent || "").trim(),
              scrollWidth: label.scrollWidth,
              clientWidth: label.clientWidth,
            }
          : null,
      };
    });
    const doc = document.documentElement;
    const dockHeader = document.querySelector(".dv-tabs-and-actions-container");
    const dockHeaderBg = dockHeader ? getComputedStyle(dockHeader).backgroundColor : null;
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--panel-2)";
    document.body.appendChild(probe);
    const expectedPanel2Bg = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      skin: document.documentElement.dataset.skin || null,
      dockTheme: { headerBg: dockHeaderBg, expectedPanel2Bg, matches: Boolean(dockHeaderBg) && dockHeaderBg === expectedPanel2Bg },
      doc: { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth },
      rail: {
        left: railRect.left,
        right: railRect.right,
        width: railRect.width,
        scrollWidth: rail.scrollWidth,
        clientWidth: rail.clientWidth,
      },
      tabs,
    };
  });
}

function overlapPairs(tabs, tolerance) {
  const pairs = [];
  for (let i = 0; i < tabs.length; i += 1) {
    for (let j = i + 1; j < tabs.length; j += 1) {
      const a = tabs[i];
      const b = tabs[j];
      const horizontal = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const vertical = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (horizontal > tolerance && vertical > tolerance) {
        pairs.push({ a: a.key, b: b.key, overlapX: r2(horizontal), overlapY: r2(vertical) });
      }
    }
  }
  return pairs;
}

async function selectSkin(page, skin) {
  await page.click('[data-testid="theme-menu-trigger"]');
  await page.waitForSelector('[data-testid="theme-menu-content"]', { state: "visible", timeout: 8000 });
  await page.click('[data-testid="theme-menu-item-' + skin + '"]');
  await page.waitForFunction((expected) => document.documentElement.dataset.skin === expected, skin, { timeout: 8000 });
  await page.keyboard.press("Escape");
  await delay(320);
}

async function readPrefs(page) {
  return page.evaluate(async () => {
    try {
      const prefs = await window.wbDesktop.rpc("app.desktop_prefs.get");
      return { via: "rpc", prefs };
    } catch (error) {
      let fallback = null;
      try {
        fallback = JSON.parse(window.localStorage.getItem("wb.layouts.fallback") || "null");
      } catch (caught) {
        fallback = null;
      }
      return { via: "localStorage", error: String(error && error.message ? error.message : error), fallback };
    }
  });
}

function layoutState(reading) {
  if (reading.via === "rpc" && reading.prefs) {
    return {
      active: reading.prefs.active_layout || null,
      saved: Array.isArray(reading.prefs.saved_layouts) ? reading.prefs.saved_layouts : [],
    };
  }
  const fallback = reading.fallback;
  if (fallback) {
    const saved = Array.isArray(fallback.presets)
      ? fallback.presets.filter((item) => item && typeof item.id === "string" && ["default", "dual", "review"].indexOf(item.id) < 0)
      : [];
    return { active: fallback.activeId || null, saved };
  }
  return { active: null, saved: [] };
}

function popoutPages(app) {
  return app.windows().filter((page) => String(page.url()).includes("#/popout"));
}

async function waitForPopout(app, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = popoutPages(app);
    if (list.length) return list[0];
    await delay(150);
  }
  return null;
}

async function closePopoutWindows(app) {
  const closed = await app.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    const main = windows.find((win) => !String(win.webContents.getURL()).includes("popout"));
    let count = 0;
    for (const win of windows) {
      if (win === main) continue;
      count += 1;
      win.close();
    }
    return count;
  });
  await delay(700);
  return closed;
}

async function openLayoutMenu(page) {
  const open = await page.evaluate(() => Boolean(document.querySelector('[data-testid="layout-menu-content"]')));
  if (!open) await page.click('[data-testid="layout-menu-trigger"]');
  await page.waitForSelector('[data-testid="layout-menu-content"]', { state: "visible", timeout: 8000 });
  await delay(150);
}

/** 抓住浮窗标题条拖动；dx/dy 是相对位移。 */
async function dragFloat(page, dx, dy) {
  const head = await page.locator('[data-panel="jobs"].wb-float [data-testid="wb-float-head"]').boundingBox();
  const cx = head.x + head.width / 2;
  const cy = head.y + head.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + dx, cy + dy, { steps: 10 });
  await page.mouse.up();
  await delay(400);
}

async function main() {
  const before = REAL_CONFIGS.map((item) => ({ label: item.label, file: item.file, sha256: sha256(item.file) }));
  console.log("[sha256 before] " + JSON.stringify(before));

  const isolated = makeIsolatedConfig("e2e");
  console.log("[isolated] " + isolated.dir);

  const env = { ...process.env, WB_CONFIG: isolated.configPath };
  delete env.ELECTRON_RUN_AS_NODE;

  const app = await electron.launch({
    executablePath: electronExe,
    args: [desktop],
    cwd: desktop,
    env,
    timeout: 180000,
  });

  let exitCode = 0;
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(25000);
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push({ kind: "console", text: message.text() });
    });
    page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: error.message }));
    await page.waitForSelector('[data-testid="wb-workbench"]', { timeout: 120000 });
    await page.waitForSelector('[data-testid="wb-dock"] .dv-groupview', { timeout: 60000 });
    await page.evaluate(() => document.fonts.ready);
    await delay(800);

    const mainWindowId = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].id);
    console.log("[launch] windows=" + app.windows().length + " mainWindowId=" + mainWindowId);

    // ---------------------------------------------------------------- A 阶段
    try {
      const tabKeys = await page.evaluate(() => [...document.querySelectorAll("[data-stage-tab]")].map((el) => el.getAttribute("data-stage-tab")));
      check("A", "6 个阶段 tab 全部存在且顺序为 capture..merge（D17.1 发布并入总结台）", tabKeys.length === 6 && STAGES.every((key, index) => tabKeys[index] === key), { expected: STAGES, actual: tabKeys });

      for (let index = 0; index < STAGES.length; index += 1) {
        const stage = STAGES[index];
        await page.click('[data-stage-tab="' + stage + '"]');
        await page.waitForFunction((expected) => window.location.hash === "#/" + expected, stage, { timeout: 10000 });
        await page.waitForSelector('[data-testid="wb-dock"][data-stage="' + stage + '"]', { timeout: 15000 });
        await delay(320);
        const state = await page.evaluate(() => ({
          hash: window.location.hash,
          workbench: document.querySelector('[data-testid="wb-workbench"]').getAttribute("data-stage"),
          stageWrap: document.querySelector('[data-testid="wb-stage"]').getAttribute("data-stage"),
          dock: document.querySelector('[data-testid="wb-dock"]').getAttribute("data-stage"),
          stageTitle: (document.querySelector('[data-testid="wb-stage-title"]') || {}).textContent || null,
          statusStage: (document.querySelector('[data-testid="wb-status-stage"]') || {}).textContent || null,
          groupviews: document.querySelectorAll('[data-testid="wb-dock"] .dv-groupview').length,
        }));
        const synced = state.hash === "#/" + stage && state.workbench === stage && state.stageWrap === stage && state.dock === stage;
        const reading = { stage, ...state };
        readings.stages.push(reading);
        check("A", "阶段 " + stage + "：hash 与 data-stage 同步且 dv-groupview>=1", synced && state.groupviews >= 1, reading);
        await shot(page, "m3-stage-" + (index + 1) + "-" + stage + "-studio-1280x800.png");
      }

      await page.click('[data-stage-tab="summary"]');
      await page.waitForSelector('[data-testid="summary-mode"]', { timeout: 10000 });
      const modeStates = [];
      for (const mode of ["light", "project"]) {
        await page.click('[data-testid="summary-mode"] [data-mode="' + mode + '"]');
        await delay(220);
        const pressed = await page.evaluate(() =>
          [...document.querySelectorAll('[data-testid="summary-mode"] button')].map((el) => ({ mode: el.getAttribute("data-mode"), pressed: el.getAttribute("aria-pressed") })),
        );
        modeStates.push({ clicked: mode, pressed });
      }
      const exclusive = modeStates.every((entry) => {
        const truthy = entry.pressed.filter((item) => item.pressed === "true");
        return truthy.length === 1 && truthy[0].mode === entry.clicked;
      });
      check("A", "summary 双模式 aria-pressed 互斥且跟随点击", exclusive, modeStates);
    } catch (error) {
      check("A", "阶段组执行完成", false, String(error && error.stack ? error.stack : error));
    }

    // ------------------------------------------------------- B 九 Tab 零坍缩
    try {
      await page.click('[data-action="float"][data-panel="jobs"]');
      await page.waitForSelector('[data-panel="jobs"].wb-float', { timeout: 10000 });
      await delay(400);
      const boxes = [];
      for (const tab of JOB_TABS) {
        await page.click('[data-panel="jobs"].wb-float [data-tab="' + tab + '"]');
        await delay(160);
        const box = await page.locator('[data-panel="jobs"].wb-float').boundingBox();
        const selected = await page.evaluate(() => {
          const active = document.querySelector('[data-panel="jobs"].wb-float [data-tab][aria-selected="true"]');
          return active ? active.getAttribute("data-tab") : null;
        });
        boxes.push({ tab, selected, x: r2(box.x), y: r2(box.y), width: r2(box.width), height: r2(box.height) });
      }
      readings.jobsTabs = boxes;
      const widths = boxes.map((entry) => entry.width);
      const heights = boxes.map((entry) => entry.height);
      const widthStable = widths.every((value) => Math.abs(value - widths[0]) <= 0.5);
      const heightStable = heights.every((value) => Math.abs(value - heights[0]) <= 0.5);
      check("B", "9 个任务 Tab 切换后浮动面板 width 全相等", widthStable, { widths, first: widths[0] });
      check("B", "9 个任务 Tab 切换后浮动面板 height 全相等", heightStable, { heights, first: heights[0] });
      check("B", "浮动面板 width >= 560", widths.every((value) => value >= 560), { widths });
      check("B", "浮动面板 height >= 440", heights.every((value) => value >= 440), { heights });
      check("B", "每次切换都真的落到目标 Tab", boxes.every((entry) => entry.selected === entry.tab), boxes.map((entry) => entry.tab + ":" + entry.selected));
    } catch (error) {
      check("B", "九 Tab 零坍缩组执行完成", false, String(error && error.stack ? error.stack : error));
    }

    // ------------------------------------------------------------- C 三态
    try {
      // 先把 jobs 收回停靠，得到干净的 C1 基线
      await page.click('[data-panel="jobs"].wb-float [data-action="dock"]');
      await page.waitForSelector('[data-docked-panel="jobs"]', { timeout: 10000 });
      await delay(300);
      const dockedModes = await readModes(page);
      const dockedShot = await shot(page, "m3-state-docked-studio-1280x800.png");
      readings.states.docked = { docked: true, modes: dockedModes, shot: dockedShot.name };
      check("C", "C1 docked：[data-docked-panel=jobs] 存在且状态条显示区内停靠", Boolean(await page.$('[data-docked-panel="jobs"]')) && dockedModes.jobs === "区内停靠", dockedModes);

      // C1b：停靠态 9 个分类 Tab 的换行读数（浮动态外框另有 C 组上面的 9 次量测，不受这条 CSS 影响）
      const dockedTabs = await page.evaluate(() => {
        const strip = document.querySelector('[data-docked-panel="jobs"] [data-testid="jobs-tabs"]');
        if (!strip) return null;
        const box = strip.getBoundingClientRect();
        const tabs = [...strip.querySelectorAll("[data-tab]")].map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            tab: el.getAttribute("data-tab"),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            top: Math.round(rect.top),
            inside:
              rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5 && rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5,
          };
        });
        return {
          strip: {
            width: Math.round(box.width),
            height: Math.round(box.height),
            scrollWidth: strip.scrollWidth,
            clientWidth: strip.clientWidth,
            scrollHeight: strip.scrollHeight,
            clientHeight: strip.clientHeight,
          },
          rows: new Set(tabs.map((tab) => tab.top)).size,
          tabs,
        };
      });
      readings.states.dockedTabs = dockedTabs;
      check(
        "C",
        "C1b 停靠态 9 个分类 Tab 全部完整可见（无横向滚动、无纵向裁切）",
        Boolean(dockedTabs) &&
          dockedTabs.tabs.length === JOB_TABS.length &&
          dockedTabs.tabs.every((tab) => tab.inside && tab.width > 0 && tab.height > 0) &&
          dockedTabs.strip.scrollWidth <= dockedTabs.strip.clientWidth + 1 &&
          dockedTabs.strip.scrollHeight <= dockedTabs.strip.clientHeight + 1,
        dockedTabs,
      );

      await page.click('[data-action="float"][data-panel="jobs"]');
      await page.waitForSelector('[data-panel="jobs"].wb-float', { timeout: 10000 });
      await delay(350);
      const floatingModes = await readModes(page);
      const floatingBox = await page.locator('[data-panel="jobs"].wb-float').boundingBox();
      const floatingShot = await shot(page, "m3-state-floating-studio-1280x800.png");
      readings.states.floating = { box: { x: r2(floatingBox.x), y: r2(floatingBox.y), width: r2(floatingBox.width), height: r2(floatingBox.height) }, modes: floatingModes, shot: floatingShot.name };
      check("C", "C2 floating：.wb-float 出现且状态条显示主窗内浮动", Boolean(await page.$('[data-panel="jobs"].wb-float')) && floatingModes.jobs === "主窗内浮动", floatingModes);

      const windowsBefore = app.windows().length;
      await page.click('[data-panel="jobs"].wb-float [data-action="popout"]');
      const popoutPage = await waitForPopout(app, 20000);
      const windowsAfter = app.windows().length;
      readings.states.popout = { windowsBefore, windowsAfter, url: popoutPage ? popoutPage.url() : null };
      check("C", "C3 popout 后 electronApp.windows() 数量 +1", windowsAfter === windowsBefore + 1, { windowsBefore, windowsAfter });

      let popoutRoot = null;
      if (popoutPage) {
        popoutPage.setDefaultTimeout(25000);
        await popoutPage.waitForLoadState("domcontentloaded").catch(() => {});
        await popoutPage.waitForSelector('[data-testid="wb-popout-root"][data-panel="jobs"]', { timeout: 25000 }).catch(() => {});
        popoutRoot = await popoutPage.evaluate(() => {
          const root = document.querySelector('[data-testid="wb-popout-root"]');
          return root ? { panel: root.getAttribute("data-panel"), tabs: document.querySelectorAll("[data-tab]").length } : null;
        }).catch(() => null);
      }
      const popoutUrl = popoutPage ? popoutPage.url() : "";
      check("C", "C4 副窗 URL 含 #/popout?panel=jobs", popoutUrl.indexOf("#/popout?panel=jobs") >= 0, { url: popoutUrl });
      check("C", "C5 副窗内可读到 [data-testid=wb-popout-root][data-panel=jobs]", Boolean(popoutRoot && popoutRoot.panel === "jobs"), popoutRoot);
      if (popoutPage) {
        const popoutShot = await shot(popoutPage, "m3-state-popout-jobs-720x520.png");
        readings.states.popout.shot = popoutShot.name;
      }

      await closePopoutWindows(app);
      await page.waitForSelector('[data-docked-panel="jobs"]', { timeout: 20000 });
      await delay(300);
      const afterCloseModes = await readModes(page);
      readings.states.afterClose = { modes: afterCloseModes, windows: app.windows().length };
      check("C", "C6 关闭副窗后主窗该面板回到 docked", Boolean(await page.$('[data-docked-panel="jobs"]')) && afterCloseModes.jobs === "区内停靠", afterCloseModes);
    } catch (error) {
      check("C", "三态组执行完成", false, String(error && error.stack ? error.stack : error));
    }

    // ------------------------------------------------------------ D 布局
    try {
      await openLayoutMenu(page);
      const presetRows = await page.evaluate(() =>
        [...document.querySelectorAll("[data-layout-id]")].map((el) => ({ id: el.getAttribute("data-layout-id"), readonly: el.getAttribute("data-layout-readonly") })),
      );
      readings.layouts.presetRows = presetRows;
      check("D", "D0 三个出厂预设都在菜单里且标记只读", PRESETS.every((id) => presetRows.some((row) => row.id === id && row.readonly === "true")), presetRows);

      const presetReadings = {};
      for (const preset of PRESETS) {
        await openLayoutMenu(page);
        await page.click('[data-layout-id="' + preset + '"]');
        await delay(650);
        const modes = await readModes(page);
        const prefs = await readPrefs(page);
        const state = layoutState(prefs);
        presetReadings[preset] = { modes, prefsVia: prefs.via, active: state.active, saved: state.saved.length, error: prefs.error || null };
        await closePopoutWindows(app);
        await delay(400);
      }
      readings.layouts.presets = presetReadings;

      const distinctWithin = (modes) => new Set(Object.values(modes)).size;
      const triStateProven =
        distinctWithin(presetReadings.default.modes) === 1 &&
        distinctWithin(presetReadings.dual.modes) === 3 &&
        distinctWithin(presetReadings.review.modes) === 3 &&
        JSON.stringify(presetReadings.default.modes) !== JSON.stringify(presetReadings.dual.modes) &&
        JSON.stringify(presetReadings.dual.modes) !== JSON.stringify(presetReadings.review.modes) &&
        PRESETS.every((id) => presetReadings[id].active === id);
      check("D", "D1 三个出厂预设 apply 后 [data-panel-mode] 三态文本互不相同且 active_layout 落盘", triStateProven, presetReadings);

      await openLayoutMenu(page);
      await page.click('[data-layout-id="default"]');
      await delay(500);
      await openLayoutMenu(page);
      const overwriteDisabled = await page.isDisabled('[data-testid="layout-overwrite"]');
      const readonlyMessage = await page.evaluate(() => {
        const node = document.querySelector('[data-testid="layout-message"]');
        return node ? (node.textContent || "").trim() : null;
      });
      readings.layouts.readonly = { overwriteDisabled, readonlyMessage };
      check(
        "D",
        "D2 default 预设点 layout-overwrite 被拒（按钮 disabled 或出现 readonly 文案）",
        overwriteDisabled === true || (readonlyMessage !== null && readonlyMessage.indexOf("出厂预设不可覆盖或删除") >= 0),
        readings.layouts.readonly,
      );

      await page.fill('[data-testid="layout-save-input"]', "M3 自定义布局");
      await page.click('[data-testid="layout-save"]');
      await delay(700);
      const savedPrefs = await readPrefs(page);
      const savedState = layoutState(savedPrefs);
      const customId = savedState.active;
      readings.layouts.save = { prefsVia: savedPrefs.via, active: customId, saved: savedState.saved.map((item) => item.name) };
      check(
        "D",
        "D3 保存自定义布局后 active_layout 变为 custom-* 且 saved_layouts 含该名字",
        typeof customId === "string" && customId.indexOf("custom-") === 0 && savedState.saved.some((item) => item.name === "M3 自定义布局"),
        readings.layouts.save,
      );

      // D4：把浮窗往左下拖开（不压住顶栏右侧的布局菜单），再点覆盖
      await page.click('[data-action="float"][data-panel="jobs"]');
      await page.waitForSelector('[data-panel="jobs"].wb-float', { timeout: 10000 });
      await delay(350);
      const beforeDrag = await page.locator('[data-panel="jobs"].wb-float').boundingBox();
      await dragFloat(page, -100, 40);
      const afterDrag = await page.locator('[data-panel="jobs"].wb-float').boundingBox();
      const moved = Math.abs(afterDrag.x - beforeDrag.x) > 1 || Math.abs(afterDrag.y - beforeDrag.y) > 1;
      await openLayoutMenu(page);
      await page.click('[data-testid="layout-overwrite"]');
      await delay(700);
      const overwritten = await readPrefs(page);
      const overwrittenState = layoutState(overwritten);
      const overwrittenCustom = overwrittenState.saved.find((item) => item.id === customId);
      const storedX = overwrittenCustom && overwrittenCustom.floatingPanels && overwrittenCustom.floatingPanels.jobs ? overwrittenCustom.floatingPanels.jobs.bounds.x : null;
      readings.layouts.overwrite = {
        before: { x: r2(beforeDrag.x), y: r2(beforeDrag.y) },
        after: { x: r2(afterDrag.x), y: r2(afterDrag.y) },
        moved,
        prefsVia: overwritten.via,
        storedX: storedX === null ? null : r2(storedX),
        storedMode: overwrittenCustom && overwrittenCustom.floatingPanels && overwrittenCustom.floatingPanels.jobs ? overwrittenCustom.floatingPanels.jobs.mode : null,
      };
      check(
        "D",
        "D4 拖动浮窗后 layout-overwrite 把新位置落盘",
        moved && storedX !== null && Math.abs(storedX - afterDrag.x) <= 2 && readings.layouts.overwrite.storedMode === "floating",
        readings.layouts.overwrite,
      );

      // 重命名
      await openLayoutMenu(page);
      await page.click('[data-layout-rename="' + customId + '"]');
      await page.waitForSelector('[data-testid="layout-rename-input"]', { timeout: 8000 });
      await page.fill('[data-testid="layout-rename-input"]', "M3 重命名布局");
      await page.click('[data-testid="layout-rename-confirm"]');
      await delay(700);
      const renamed = await readPrefs(page);
      const renamedState = layoutState(renamed);
      readings.layouts.rename = { prefsVia: renamed.via, names: renamedState.saved.map((item) => item.name) };
      check("D", "D5 重命名后 saved_layouts 里出现新名字", renamedState.saved.some((item) => item.id === customId && item.name === "M3 重命名布局"), readings.layouts.rename);

      // 删除
      await openLayoutMenu(page);
      await page.click('[data-layout-delete="' + customId + '"]');
      await delay(700);
      const deleted = await readPrefs(page);
      const deletedState = layoutState(deleted);
      readings.layouts.remove = { prefsVia: deleted.via, active: deletedState.active, saved: deletedState.saved.length };
      check(
        "D",
        "D6 删除后 saved_layouts 清空且 active_layout 回到 default",
        deletedState.saved.length === 0 && deletedState.active === "default",
        readings.layouts.remove,
      );

      // D7：把浮窗挪到「覆盖布局菜单按钮」的位置，再看按钮还能不能点（探针，不真点）
      await page.click('[data-testid="wb-status"]');
      await delay(250);
      await page.click('[data-action="float"][data-panel="jobs"]');
      await page.waitForSelector('[data-panel="jobs"].wb-float', { timeout: 10000 });
      await delay(350);
      // 先量菜单里覆盖按钮的中心，再让浮窗正好压住它（只横向移动，保持 y 不压顶栏，菜单才点得开）
      await openLayoutMenu(page);
      const overwriteBox = await page.evaluate(() => {
        const button = document.querySelector('[data-testid="layout-overwrite"]');
        if (!button) return null;
        const rect = button.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      });
      await page.click('[data-testid="wb-status"]');
      await delay(250);
      const floatBox = await page.locator('[data-panel="jobs"].wb-float').boundingBox();
      const moveDx = Math.round(overwriteBox.x + overwriteBox.width / 2 - (floatBox.x + floatBox.width / 2));
      await dragFloat(page, moveDx, 0);
      await openLayoutMenu(page);
      const menuProbe = await page.evaluate(() => {
        const button = document.querySelector('[data-testid="layout-overwrite"]');
        const menu = document.querySelector('[data-testid="layout-menu-content"]');
        if (!button || !menu) return null;
        const rect = button.getBoundingClientRect();
        const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        const hit = document.elementFromPoint(point.x, point.y);
        const menuRect = menu.getBoundingClientRect();
        const floatRect = document.querySelector('[data-panel="jobs"].wb-float').getBoundingClientRect();
        const styleOf = (element) => {
          const computed = getComputedStyle(element);
          return { position: computed.position, zIndex: computed.zIndex };
        };
        const chain = [];
        let node = hit;
        while (node && chain.length < 6) {
          chain.push(String(node.className || node.tagName).split(" ")[0]);
          node = node.parentElement;
        }
        return {
          button: { x: Number(rect.x.toFixed(1)), y: Number(rect.y.toFixed(1)), width: Number(rect.width.toFixed(1)), height: Number(rect.height.toFixed(1)) },
          point: { x: Number(point.x.toFixed(1)), y: Number(point.y.toFixed(1)) },
          menu: { x: Number(menuRect.x.toFixed(1)), y: Number(menuRect.y.toFixed(1)), width: Number(menuRect.width.toFixed(1)), height: Number(menuRect.height.toFixed(1)), ...styleOf(menu) },
          float: { x: Number(floatRect.x.toFixed(1)), y: Number(floatRect.y.toFixed(1)), width: Number(floatRect.width.toFixed(1)), height: Number(floatRect.height.toFixed(1)), ...styleOf(document.querySelector('[data-panel="jobs"].wb-float')) },
          hitChain: chain,
          hitInMenu: Boolean(hit && menu.contains(hit)),
          hitIsButton: Boolean(hit && button && (hit === button || button.contains(hit))),
          coversButton: Boolean(
            floatRect.x < point.x && floatRect.x + floatRect.width > point.x && floatRect.y < point.y && floatRect.y + floatRect.height > point.y,
          ),
        };
      });
      readings.layouts.menuOverlap = menuProbe;
      check(
        "D",
        "D7 浮窗压住布局菜单时菜单按钮仍可点击",
        Boolean(menuProbe && menuProbe.coversButton && menuProbe.hitIsButton),
        menuProbe,
      );
      if (menuProbe && !menuProbe.hitIsButton) {
        block("D", "浮窗层级压过布局菜单：.wb-float-layer(z-index 50, fixed, DOM 在后) 与 [data-testid=layout-menu-content](z-index 50, absolute, DOM 在前) 同层，浮窗盖住菜单下半部，layout-overwrite 收不到指针事件", menuProbe);
      }

      // 收尾：关菜单，把浮窗拖回窗内再收回停靠，避免污染后续 F 组截图
      await page.click('[data-testid="wb-status"]');
      await delay(250);
      await dragFloat(page, -700, 0);
      const dockBtn = await page.$('[data-panel="jobs"].wb-float [data-action="dock"]');
      if (dockBtn) await dockBtn.click();
      await page.waitForSelector('[data-docked-panel="jobs"]', { timeout: 10000 }).catch(() => {});
      await delay(300);
    } catch (error) {
      check("D", "布局组执行完成", false, String(error && error.stack ? error.stack : error));
    }

    // ------------------------------------ H 应用布局预设重放当前阶段分割树
    // 造一棵与默认不同的树（真实拖 tab → 合并成 1 组），再点「单屏标准」，
    // 断言当前阶段的 Dockview 分割树被真的重放回 2 组；随后再拖分隔条并保存自定义布局，
    // 断言落盘的 clip 树是重放后的实时树（leaf size == 实时组宽），不是合并后的旧树。
    try {
      await page.click('[data-stage-tab="clip"]');
      await page.waitForSelector('[data-testid="wb-dock"][data-stage="clip"]', { timeout: 30000 });
      await delay(700);

      const dockShape = () =>
        page.evaluate(() => {
          const dock = document.querySelector('[data-testid="wb-dock"][data-stage]');
          if (!dock) return null;
          const rect = (el) => {
            const box = el.getBoundingClientRect();
            return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
          };
          return {
            stage: dock.getAttribute("data-stage"),
            groups: [...dock.querySelectorAll(".dv-groupview")].map(rect),
            tabs: [...dock.querySelectorAll(".dv-tab")].map((el) => ({ title: (el.textContent || "").trim(), ...rect(el) })),
            sashes: [...dock.querySelectorAll(".dv-sash")].map(rect).filter((item) => item.width > 0 || item.height > 0),
            panels: [...dock.querySelectorAll("[data-dock-panel]")].map((el) => el.getAttribute("data-dock-panel")),
          };
        });

      const replayInitial = await dockShape();
      check(
        "H",
        "H1 clip 阶段初始为 2 个分割组、2 个 tab",
        Boolean(replayInitial) && replayInitial.groups.length === 2 && replayInitial.tabs.length === 2,
        replayInitial && { groups: replayInitial.groups.length, tabs: replayInitial.tabs.length, titles: replayInitial.tabs.map((tab) => tab.title) },
      );

      const movingTab = replayInitial.tabs[1];
      const targetGroup = replayInitial.groups[0];
      const startX = movingTab.x + movingTab.width / 2;
      const startY = movingTab.y + movingTab.height / 2;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX + 24, startY + 12, { steps: 6 });
      await delay(120);
      await page.mouse.move(targetGroup.x + targetGroup.width / 2, targetGroup.y + targetGroup.height / 2, { steps: 12 });
      await delay(400);
      await page.mouse.up();
      await delay(700);
      const replayMerged = await dockShape();
      await shot(page, "m3-layout-replay-merged-clip-1280x800.png");
      check(
        "H",
        "H2 拖动 tab 合并成 1 个分割组、2 个 tab（与默认 2 组树不同）",
        Boolean(replayMerged) && replayMerged.groups.length === 1 && replayMerged.tabs.length === 2 && replayMerged.sashes.length === 0,
        replayMerged && { groups: replayMerged.groups.length, tabs: replayMerged.tabs.length, sashes: replayMerged.sashes.length, tabX: replayMerged.tabs.map((tab) => tab.x) },
      );

      await openLayoutMenu(page);
      await page.click('[data-layout-id="default"]');
      await delay(900);
      const replayApplied = await dockShape();
      await shot(page, "m3-layout-replay-restored-clip-1280x800.png");
      const rightTabBackInRightHalf =
        replayApplied && replayApplied.tabs.length === 2 && replayApplied.groups.length === 2
          ? replayApplied.tabs[1].x >= replayApplied.groups[0].x + replayApplied.groups[0].width - 2
          : false;
      check(
        "H",
        "H3 应用「单屏标准」后当前阶段分割树被重放：回到 2 组、右 tab 回右半区、分隔条回来",
        Boolean(replayApplied) &&
          replayApplied.groups.length === 2 &&
          replayApplied.tabs.length === 2 &&
          rightTabBackInRightHalf &&
          replayApplied.sashes.length >= 1,
        replayApplied && {
          groups: replayApplied.groups.length,
          tabs: replayApplied.tabs.map((tab) => tab.x),
          groupRight: replayApplied.groups[0] ? replayApplied.groups[0].x + replayApplied.groups[0].width : null,
          rightTabBackInRightHalf,
          sashes: replayApplied.sashes.length,
        },
      );

      // 重放后再拖分隔条（真实手势触发 onDidLayoutChange），保存自定义布局，验证落盘的是重放后的实时树
      const sash = replayApplied.sashes[0];
      await page.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2);
      await page.mouse.down();
      await page.mouse.move(sash.x + sash.width / 2 + 60, sash.y + sash.height / 2, { steps: 8 });
      await page.mouse.up();
      await delay(700);
      const replayResized = await dockShape();

      await openLayoutMenu(page);
      await page.fill('[data-testid="layout-save-input"]', "M3 复放布局");
      await page.click('[data-testid="layout-save"]');
      await delay(900);
      const replayPrefs = await readPrefs(page);
      const replaySaved = layoutState(replayPrefs).saved.find((item) => item.name === "M3 复放布局");
      const replayTree = replaySaved && replaySaved.workspaces ? replaySaved.workspaces.clip : null;
      const replayLeaves = replayTree && replayTree.grid && Array.isArray(replayTree.grid.root.data) ? replayTree.grid.root.data : [];
      const leafSizes = replayLeaves.map((leaf) => Math.round(leaf.size));
      const liveWidths = replayResized ? replayResized.groups.map((group) => group.width) : [];
      readings.layouts.replay = {
        initial: replayInitial && { groups: replayInitial.groups.length, tabs: replayInitial.tabs.length, groupWidths: replayInitial.groups.map((group) => group.width) },
        merged: replayMerged && { groups: replayMerged.groups.length, tabs: replayMerged.tabs.length, sashes: replayMerged.sashes.length },
        applied: replayApplied && { groups: replayApplied.groups.length, tabs: replayApplied.tabs.length, sashes: replayApplied.sashes.length, rightTabBackInRightHalf },
        shots: { merged: "m3-layout-replay-merged-clip-1280x800.png", restored: "m3-layout-replay-restored-clip-1280x800.png" },
        resized: { groupWidths: liveWidths },
        savedLeafSizes: leafSizes,
        savedPanelIds: replayTree ? Object.keys(replayTree.panels || {}) : null,
      };
      check(
        "H",
        "H4 重放后再拖动并保存：落盘 clip 树是实时 2 组树（leaf size 与实时组宽一致），不是合并后的旧树",
        replayLeaves.length === 2 && leafSizes.length === 2 && leafSizes.every((size, index) => Math.abs(size - liveWidths[index]) <= 2),
        readings.layouts.replay,
      );

      // 收尾：删掉 H 造的自定义布局并回到 default，保持与 D6 结束时的持久化状态一致
      await openLayoutMenu(page);
      if (replaySaved) {
        await page.click('[data-layout-delete="' + replaySaved.id + '"]');
        await delay(700);
      }
      await openLayoutMenu(page);
      await page.click('[data-layout-id="default"]');
      await delay(600);
    } catch (error) {
      check("H", "应用布局重放组执行完成", false, String(error && error.stack ? error.stack : error));
    }

    // -------------------------------------------------------------- E NLE
    try {
      await page.click('[data-stage-tab="merge"]');
      await page.waitForSelector('[data-testid="nle-channels"]', { timeout: 20000 });
      await delay(500);
      const channels = await page.evaluate(() =>
        [...document.querySelectorAll('[data-testid="nle-channels"] [data-channel]')].map((el) => ({
          channel: el.getAttribute("data-channel"),
          order: Number(el.getAttribute("data-order")),
          text: (el.textContent || "").trim().slice(0, 40),
        })),
      );
      const compat = await page.evaluate(() => {
        const node = document.querySelector('[data-testid="nle-jianying-compat"]');
        return node ? (node.textContent || "").trim() : null;
      });
      readings.nle = { channels, compat };
      const orderOk =
        channels.length === 3 &&
        channels.find((item) => item.channel === "otio" && item.order === 0) !== undefined &&
        channels.find((item) => item.channel === "bundle" && item.order === 1) !== undefined &&
        channels.find((item) => item.channel === "jianying" && item.order === 2) !== undefined;
      check("E", "E1 三个交付通道 data-order 恰为 otio=0 bundle=1 jianying=2", orderOk, channels);
      check(
        "E",
        "E2 剪映兼容提示存在且含版本限制",
        compat !== null && compat.indexOf("剪映") >= 0 && (compat.indexOf("5.9") >= 0 || compat.indexOf("加密") >= 0),
        { compat },
      );
    } catch (error) {
      check("E", "NLE 组执行完成", false, String(error && error.stack ? error.stack : error));
    }

    // --------------------------------------------------- F 皮肤 × 视口
    try {
      await page.click('[data-stage-tab="capture"]');
      await page.waitForSelector('[data-testid="wb-dock"][data-stage="capture"]', { timeout: 15000 });
      await delay(400);
      for (const viewport of VIEWPORTS) {
        const resized = await resizeWindow(app, page, viewport.width, viewport.height);
        const sizeOk = resized.actual.width === viewport.width && resized.actual.height === viewport.height;
        check("F", "视口 " + viewport.width + "x" + viewport.height + " 生效", sizeOk, resized);
        for (const skin of SKINS) {
          await selectSkin(page, skin);
          const measured = await measureTopbar(page);
          const overlaps = overlapPairs(measured.tabs, 0.5);
          const tabClip = measured.tabs.filter((tab) => tab.label && tab.label.scrollWidth > tab.label.clientWidth + 1);
          const clipped = measured.tabs
            .map((tab) => ({ key: tab.key, clippedPx: r2(Math.max(0, tab.right - measured.rail.right)) }))
            .filter((tab) => tab.clippedPx > 0.5);
          const noHorizontalScroll = measured.doc.scrollWidth <= measured.doc.clientWidth + 1;
          const railClip = measured.rail.scrollWidth > measured.rail.clientWidth + 1;
          const record = {
            skin,
            viewport: viewport.width + "x" + viewport.height,
            skinApplied: measured.skin,
            dockTheme: measured.dockTheme,
            doc: measured.doc,
            rail: { scrollWidth: measured.rail.scrollWidth, clientWidth: measured.rail.clientWidth, width: r2(measured.rail.width) },
            tabs: measured.tabs.map((tab) => ({
          key: tab.key,
          left: r2(tab.left),
          right: r2(tab.right),
          width: r2(tab.width),
          scrollWidth: tab.scrollWidth,
          clientWidth: tab.clientWidth,
          label: tab.label ? { text: tab.label.text, scrollWidth: tab.label.scrollWidth, clientWidth: tab.label.clientWidth } : null,
        })),
            overlaps,
            tabClip: tabClip.map((tab) => tab.key),
            clipped,
            noHorizontalScroll,
            railClip,
            shot: "m3-skin-" + skin + "-" + viewport.width + "x" + viewport.height + "-stage-capture.png",
          };
          readings.matrix.push(record);
          await shot(page, record.shot);
          check("F", skin + " @" + record.viewport + "：document 零横向滚动", noHorizontalScroll, { scrollWidth: measured.doc.scrollWidth, clientWidth: measured.doc.clientWidth });
          check("F", skin + " @" + record.viewport + "：6 个阶段 tab 两两不重叠", overlaps.length === 0, { overlaps, count: measured.tabs.length });
          check("F", skin + " @" + record.viewport + "：每个阶段 tab 文字未被自身裁切", tabClip.length === 0, { tabClip: record.tabClip });
          check(
            "F",
            skin + " @" + record.viewport + "：顶栏阶段轨未被容器裁切（rail scrollWidth<=clientWidth+1）",
            !railClip,
            { rail: record.rail, clipped },
          );
          check(
            "F",
            skin + " @" + record.viewport + "：Dockview 标签栏背景色同步当前皮肤 --panel-2",
            Boolean(measured.dockTheme && measured.dockTheme.matches),
            measured.dockTheme,
          );
        }
      }
      await resizeWindow(app, page, 1280, 800);
    } catch (error) {
      check("F", "皮肤×视口组执行完成", false, String(error && error.stack ? error.stack : error));
    }

    if (readings.matrix.some((entry) => entry.railClip)) {
      const worst = readings.matrix
        .filter((entry) => entry.railClip)
        .map((entry) => ({
          combo: entry.skin + " @" + entry.viewport,
          rail: entry.rail.scrollWidth + "/" + entry.rail.clientWidth,
          clipped: entry.clipped,
        }));
      block("F", "顶栏阶段轨 overflow:hidden 把最后 1-2 个阶段 tab 裁掉（选择器 [data-testid=wb-stage-tabs]，overflow:hidden + min-width:0）", worst);
    }
  } finally {
    try {
      await app.close();
    } catch (error) {
      console.log("[close] " + String(error && error.message ? error.message : error));
    }
  }

  const after = REAL_CONFIGS.map((item) => ({ label: item.label, file: item.file, sha256: sha256(item.file) }));
  const sha = before.map((entry, index) => ({ label: entry.label, file: entry.file, before: entry.sha256, after: after[index].sha256, equal: entry.sha256 === after[index].sha256 }));
  console.log("[sha256 after] " + JSON.stringify(after));
  for (const entry of sha) {
    check("S", "真实配置未被改动：" + entry.label, entry.equal, { before: entry.before, after: entry.after });
  }

  const failed = checks.filter((entry) => !entry.pass);
  const verdict = failed.length === 0 ? "pass" : "fail";
  const result = {
    generatedAt: new Date().toISOString(),
    verdict,
    totals: { checks: checks.length, failed: failed.length },
    sha256: sha,
    checks,
    readings,
    screenshots,
    consoleErrors,
    blocked,
  };
  const metricsPath = path.join(evidenceDir, "e2e-metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log("[metrics] " + metricsPath);
  console.log("[m3-e2e] VERDICT " + (verdict === "pass" ? "PASS" : "FAIL") + " checks=" + checks.length + " failed=" + failed.length + " consoleErrors=" + consoleErrors.length + " screenshots=" + screenshots.length);
  for (const entry of failed) console.log("[failed] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  exitCode = verdict === "pass" ? 0 : 1;
  process.exitCode = exitCode;
  return exitCode;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exit(2);
});
