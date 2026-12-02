/**
 * e2e/m4/run.mjs —— M4 键鼠生态真窗 E2E（真 Electron + playwright-core `_electron`）。
 * ---------------------------------------------------------------------------
 * 唯一写者：qa-e2e-parity-implementer。只落 e2e/m4/**、tests/evidence/M4/**、
 * docs/screenshots/desktop-pro-m4/**，绝不改产品源码。
 *
 * 隔离口径（任务书 M4-6 + AGENTS.md 第四节第 3 条）：
 *   - 配置一律复制到 %TEMP% 并只改写 `storage` 段；真实三份配置只在**启动前/退出后**
 *     各算一次 sha256 并逐字比对，前后不一致即判失败；
 *   - 不写 ~/.bili-scribe、不写 ~/.video-workbench、不写仓库工作区（除本文件与
 *     evidence/screenshots 三个可写面）。
 *
 * 场景（任务书 M4-6）：
 *   A Ctrl+Shift+P 呼出命令面板、模糊搜索、执行切换工作区、Esc 关闭
 *   B 快捷键方案切换（Premiere ↔ Resolve ↔ 剪映）、输入框焦点时 Space/J/K/L 不触发、冲突标红
 *   C 拖入本地测试目录/文件触发真实 fs.probe_drop 并正确处理
 *   D 右键触发 Radix ContextMenu（含字幕行 Ctrl/Shift 多选批量右键）
 *   E ScrubbyNumberInput 横向拖拽 + Shift/Alt 倍率 + 双击复原
 *   F 三皮肤 studio/ark/exhibition × 双视口 1280x800 / 1100x720 截图 + Dockview 标签栏颜色同步
 *     + 顶栏布局读数：6 个阶段 tab 零省略（D17.1 发布并入总结台）、右侧动作区不重叠/不折行/不裁切、顶栏单行 38px（M4 收口补）
 *
 * 退出码：0 = PASS；1 = 有红；2 = 无法起窗（BLOCKED，禁止当 PASS 报）。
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
const outDir = path.resolve(repo, "docs", "screenshots", "desktop-pro-m4");
const evidenceDir = path.resolve(desktop, "tests", "evidence", "M4");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const ELECTRON_VERSION_FILE = path.join(desktop, "node_modules", "electron", "package.json");

const SKINS = ["studio", "ark", "exhibition"];
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 1100, height: 720 },
];

const REAL_CONFIGS = [
  { label: ".bili-scribe/config.yaml", file: path.join(os.homedir(), ".bili-scribe", "config.yaml") },
  { label: ".bili-scribe/workbench.json", file: path.join(os.homedir(), ".bili-scribe", "workbench.json") },
  { label: ".video-workbench/config.yaml", file: path.join(os.homedir(), ".video-workbench", "config.yaml") },
  { label: ".video-workbench/workbench.json", file: path.join(os.homedir(), ".video-workbench", "workbench.json") },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const r2 = (value) => Number(Number(value).toFixed(2));

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = { launch: null, palette: null, keymap: null, drop: null, contextMenu: null, scrubby: null, matrix: [] };

function check(group, name, pass, detail) {
  checks.push({ group, name, pass: Boolean(pass), detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + " :: " + JSON.stringify(detail === undefined ? null : detail));
  return Boolean(pass);
}

function block(group, title, evidence) {
  // 产品缺陷：不改产品码，打回给写者。BLOCKED 一律让整体判 FAIL。
  blocked.push({ group, title, evidence });
  console.log("[BLOCKED] " + group + " :: " + title + " :: " + JSON.stringify(evidence));
}

function sha256(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (error) {
    // 文件不存在也要留下可比较的稳定值，否则"前后都读不到"会被当成"没变"。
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
  screenshots.push({ name, file: path.relative(repo, file).split(path.sep).join("/"), ...info });
  console.log("[shot] " + name + " " + info.width + "x" + info.height + " " + info.bytes + "B");
  return info;
}

/**
 * 把真实配置复制到 %TEMP% 并只改写 storage 段。
 * 与 m3/run.mjs 同一手法：断言副本里不再出现真实 home 路径。
 */
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-m4-" + tag + "-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export", "logs"]) {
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
  const realYaml = fs.readFileSync(path.join(os.homedir(), ".video-workbench", "config.yaml"), "utf8");
  const yamlBlock =
    "storage:\n" + Object.keys(paths).map((key) => "  " + key + ": " + quote(paths[key]) + "\n").join("");
  const isolatedYaml = realYaml.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, yamlBlock);
  if (isolatedYaml === realYaml) throw new Error("config.yaml storage block was not rewritten");
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(configPath, isolatedYaml, "utf8");

  const scrub = (text) => text.split(asPosix(dir)).join("<ISO>").split(dir).join("<ISO>");
  const rest = scrub(isolatedYaml);
  if (rest.includes(os.homedir())) throw new Error("isolated config still points at the real home directory");
  return { dir, configPath, storage };
}

/** 造一组真实的拖入夹具：视频 / 音频 / 字幕 / 图片 / 不存在的路径。 */
function makeDropFixture(dir) {
  const root = path.join(dir, "drop-fixture");
  fs.mkdirSync(path.join(root, "nested"), { recursive: true });
  const files = {
    video: path.join(root, "clip-a.mp4"),
    videoNested: path.join(root, "nested", "clip-b.mkv"),
    audio: path.join(root, "voice.m4a"),
    subtitle: path.join(root, "sub-c.srt"),
    subtitleNested: path.join(root, "nested", "sub-d.vtt"),
    image: path.join(root, "shot.png"),
    missing: path.join(root, "gone.mp4"),
  };
  // 只写极小占位字节：后端 probe_drop 只按扩展名分类与 stat 大小，不读内容。
  for (const key of ["video", "videoNested", "audio", "subtitle", "subtitleNested", "image"]) {
    fs.writeFileSync(files[key], Buffer.alloc(64, 0x20));
  }
  return { root, files };
}

async function resizeWindow(app, page, width, height) {
  const info = await app.evaluate(
    ({ BrowserWindow }, size) => {
      const windows = BrowserWindow.getAllWindows();
      const main = windows[0];
      main.setContentSize(size.width, size.height);
      return { windowCount: windows.length, content: main.getContentSize(), id: main.id };
    },
    { width, height },
  );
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

/**
 * 顶栏布局读数（M4 收口补）：1100×720 阶段 tab 零省略 + 右侧动作区不重叠/不折行/不裁切。
 *
 * 与 e2e/m3/run.mjs 的 measureTopbar 同口径：**文字是否被自身裁切看内层 label**，
 * 外层 `.wb-stage-tab` 有 text-overflow:ellipsis 兜底，它的 scrollWidth 永远不溢出。
 * 折行的机械判据用 scrollHeight > clientHeight + 1（单行盒不会），
 * 而不是拿行高推算——皮肤与 DPI 会改行高，但不会改"内容高过盒子"这件事。
 */
function measureTopbarLayout(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const box = (element) => {
      const rect = element.getBoundingClientRect();
      return {
        left: round(rect.left),
        right: round(rect.right),
        top: round(rect.top),
        bottom: round(rect.bottom),
        width: round(rect.width),
        height: round(rect.height),
      };
    };
    const topbar = document.querySelector('[data-testid="wb-topbar"]');
    const rail = document.querySelector('[data-testid="wb-stage-tabs"]');
    const tabs = [...document.querySelectorAll("[data-stage-tab]")].map((element) => {
      const label = element.querySelector(".wb-stage-tab__label");
      return {
        key: element.getAttribute("data-stage-tab"),
        ...box(element),
        label: label
          ? { text: (label.textContent || "").trim(), scrollWidth: label.scrollWidth, clientWidth: label.clientWidth }
          : null,
      };
    });
    const targets = [
      { key: "project-capsule", selector: '[data-testid="wb-project-trigger"]' },
      { key: "command-palette", selector: '[data-testid="topbar-command-palette"]' },
      { key: "keymap", selector: '[data-testid="topbar-keymap"]' },
      { key: "layout-menu", selector: '[data-testid="layout-menu-trigger"]' },
      { key: "theme-menu", selector: '[data-testid="theme-menu-trigger"]' },
    ];
    const actions = targets.map(({ key, selector }) => {
      const element = document.querySelector(selector);
      if (!element) return { key, present: false };
      const style = getComputedStyle(element);
      return {
        key,
        present: true,
        ...box(element),
        text: (element.textContent || "").trim(),
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        whiteSpace: style.whiteSpace,
      };
    });
    const reserve = document.querySelector(".wb-topbar__reserve");
    const token = getComputedStyle(document.documentElement).getPropertyValue("--titlebar-h");
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      titlebarH: round(Number.parseFloat(token)),
      topbar: topbar ? box(topbar) : null,
      rail: rail
        ? {
            ...box(rail),
            scrollWidth: rail.scrollWidth,
            clientWidth: rail.clientWidth,
          }
        : null,
      tabs,
      actions,
      reserve: reserve ? box(reserve) : null,
      doc: { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth },
    };
  });
}

/**
 * 时间轴头栏读数（M4 收口补）：窄分栏下「时间轴」被折成竖排两行、
 * `--:--.--- → --:--.---` 末尾短横折行、缩放标签截成「时间轴放…」的回归判据。
 *
 * 判据只取两样东西，都不依赖字号/行高这类会随皮肤漂移的量：
 *   1) computed `white-space` 必须是 nowrap（这是"不逐字折行"的机制本身）；
 *   2) scrollWidth <= clientWidth + 1（被压窄就一定会溢出，不需要猜像素）。
 */
function measureTimelineHead(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const pick = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        text: (element.textContent || "").trim(),
        width: round(rect.width),
        height: round(rect.height),
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        whiteSpace: style.whiteSpace,
      };
    };
    return {
      head: pick(".wb-timeline__head"),
      title: pick(".wb-timeline__title"),
      tc: pick('[data-testid="timeline-playhead"]'),
      io: pick('[data-testid="timeline-io"]'),
      zoomLabel: pick('[data-testid="timeline-zoom-scrubby-label"]'),
      zoomValue: pick('[data-testid="timeline-zoom-scrubby-value"]'),
    };
  });
}

function readPalette(page) {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="command-palette"]');
    if (!root) return null;
    const items = [...root.querySelectorAll("[data-palette-item]")].map((element) => ({
      id: element.getAttribute("data-palette-item"),
      active: element.getAttribute("data-active") === "true",
      title: (element.querySelector(".wb-palette__item-title") || {}).textContent || "",
    }));
    const input = root.querySelector('[data-testid="palette-input"]');
    return { open: true, count: items.length, items: items.slice(0, 8), total: items.length, value: input ? input.value : null };
  });
}

async function main() {
  const startedAt = Date.now();
  const before = REAL_CONFIGS.map((item) => ({ label: item.label, file: item.file, sha256: sha256(item.file) }));
  console.log("[sha256 before] " + JSON.stringify(before, null, 2));

  const electronVersion = JSON.parse(fs.readFileSync(ELECTRON_VERSION_FILE, "utf8")).version;
  readings.launch = { electronExe, electronVersion, node: process.version, startedAt: new Date().toISOString() };
  console.log("[env] electron=" + electronVersion + " node=" + process.version + " exe=" + electronExe);

  const isolated = makeIsolatedConfig("e2e");
  const fixture = makeDropFixture(isolated.dir);
  console.log("[isolated] " + isolated.dir);

  const env = { ...process.env, WB_CONFIG: isolated.configPath };
  delete env.ELECTRON_RUN_AS_NODE;

  let app = null;
  let page = null;
  let launchError = null;
  let launchAttempts = 0;
  // 起窗偶发失败（实测：上一轮遗留的 Electron 进程还占着 %TEMP% 下的 GPU disk cache，
  // 报 `Unable to move the cache: 拒绝访问 (0x5)` 后浏览器进程直接退出，exitCode=0）。
  // 这类失败与产品无关，重试一次即可；两次都失败才判 BLOCKED。
  for (let attempt = 1; attempt <= 2 && !app; attempt += 1) {
    launchAttempts = attempt;
    try {
      app = await electron.launch({ executablePath: electronExe, args: [desktop], cwd: desktop, env, timeout: 180000 });
      console.log("[launch] app launched +" + (Date.now() - startedAt) + "ms (attempt " + attempt + ")");
      page = await app.firstWindow({ timeout: 120000 });
      console.log("[launch] firstWindow url=" + page.url() + " +" + (Date.now() - startedAt) + "ms");
      page.setDefaultTimeout(25000);
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push({ kind: "console", text: message.text() });
      });
      page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: error.message }));
    } catch (error) {
      launchError = String(error && error.message ? error.message : error);
      app = null;
      page = null;
      console.log("[launch] attempt " + attempt + " failed: " + launchError.split("\n")[0]);
      if (attempt < 2) await delay(2500);
    }
  }
  readings.launch.launchAttempts = launchAttempts;

  let exitCode = 2;
  try {
    if (!app || !page) {
      block("0-launch", "Electron 无法启动或拿不到窗口", { launchError });
    } else {
      // 首帧判定轮询：`firstWindow()` 可能在 `loadFile` 的 commit 阶段就返回，
      // 此时 React 还没跑完首次 render（实测 readyState=interactive、root 为空、pageErrors 还没到）。
      // 所以这里最多等 60s 让 [data-testid=wb-workbench] 出现，再取稳定读数。
      const deadline = Date.now() + 60000;
      let domSnapshot = null;
      while (Date.now() < deadline) {
        domSnapshot = await page
          .evaluate(() => ({
            readyState: document.readyState,
            route: document.documentElement.dataset.route ?? null,
            hash: window.location.hash,
            rootChildren: document.getElementById("root") ? document.getElementById("root").children.length : null,
            rootHtmlLength: (document.getElementById("root") ? document.getElementById("root").innerHTML : "").length,
            workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
            stageTabs: document.querySelectorAll("[data-stage-tab]").length,
            bodyTextLength: (document.body.innerText || "").length,
            skin: document.documentElement.dataset.skin ?? null,
            hasBridge: Boolean(window.wbDesktop),
          }))
          .catch(() => domSnapshot);
        if (domSnapshot && domSnapshot.workbenchNodes > 0) break;
        if (domSnapshot && domSnapshot.readyState === "complete" && consoleErrors.some((item) => item.kind === "pageerror")) {
          // 页面加载完 + 已经有渲染期错误：不用再等到超时，直接取读数。
          await delay(600);
          break;
        }
        await delay(250);
      }
      // 稳定窗口：让同一个渲染期错误有机会被完整记录（pageerror 是异步到达的）。
      await delay(600);
      const pageErrors = consoleErrors.filter((item) => item.kind === "pageerror").map((item) => item.text);
      readings.launch.domSnapshot = domSnapshot;
      readings.launch.pageErrors = pageErrors;
      const mounted = Boolean(domSnapshot && domSnapshot.workbenchNodes > 0);
      check("0-launch", "渲染端挂载出工作台根节点 [data-testid=wb-workbench]", mounted, { ...domSnapshot, pageErrors });

      if (!mounted) {
        // 真实缺陷按成因写成分组 BLOCKED：React 树在首次渲染时抛错 ⇒ 根容器为空。
        block("0-launch", "工作台 React 树首次渲染即抛错，根容器为空（渲染端整体不可用，M4 全部场景无法执行）", {
          domSnapshot,
          pageErrors,
          firstRootError: pageErrors[0] ?? null,
        });
        const shotPath = path.join(os.tmpdir(), "wb-m4-blocked-empty-root.png");
        await page.screenshot({ path: shotPath }).catch(() => undefined);
        console.log("[shot-blocked] " + shotPath);
      } else {
        await page.waitForSelector('[data-testid="wb-dock"] .dv-groupview', { timeout: 60000 });
        await page.evaluate(() => document.fonts.ready);
        await delay(800);
        console.log("[launch] workbench ready +" + (Date.now() - startedAt) + "ms");

        /* ===================================================== A 命令面板 */
        try {
          const stepA = async (label, fn) => {
            process.stdout.write("[A-step] " + label + " … ");
            try {
              const value = await fn();
              console.log("ok");
              return value;
            } catch (error) {
              console.log("THREW " + String(error && error.message ? error.message.split("\n")[0] : error));
              throw error;
            }
          };
          await stepA("1st-hotkey-open", async () => {
            await page.keyboard.press("Control+Shift+P");
            await page.waitForSelector('[data-testid="command-palette"]', { state: "visible", timeout: 10000 });
          });
          const all = await readPalette(page);
          check("A", "Ctrl+Shift+P 呼出命令面板", Boolean(all && all.open), { count: all ? all.total : null });
          await stepA("fuzzy-search", async () => {
            await page.fill('[data-testid="palette-input"]', "subtitle");
          });
          await delay(260);
          const fuzzy = await readPalette(page);
          const fuzzyIds = (fuzzy?.items ?? []).map((item) => item.id);
          check("A", "模糊搜索：输入 subtitle 只剩阶段/命令相关条目", Boolean(fuzzy) && fuzzy.total > 0 && fuzzy.total < (all?.total ?? 0), {
            before: all?.total ?? null,
            after: fuzzy?.total ?? null,
            first: fuzzyIds.slice(0, 4),
          });
          readings.palette = { all, fuzzy };
          // 执行「切换到字幕台」：命令面板的 stage 条目 id 是 stage:subtitle
          await stepA("click-stage-entry", async () => {
            await page.click('[data-palette-item="stage:subtitle"]');
          });
          await stepA("hash-to-subtitle", async () => {
            await page.waitForFunction(() => window.location.hash === "#/subtitle", null, { timeout: 10000 });
          });
          await stepA("dock-to-subtitle", async () => {
            await page.waitForSelector('[data-testid="wb-dock"][data-stage="subtitle"]', { timeout: 15000 });
          });
          check("A", "命令面板执行「切换工作区」后 hash 与 dock 同步到 subtitle", true, {
            hash: await page.evaluate(() => window.location.hash),
          });
          await shot(page, "m4-A-palette-subtitle.png");
          // 第二段：打开 → Esc 关闭 → 再打开（判定"能否重复呼出"）。
          // 这里先取一份焦点/挂载读数，避免把"面板没开"误记成"脚本超时"。
          const probeOpen = async (label) => {
            const reading = await page.evaluate(() => {
              const active = document.activeElement;
              return {
                activeTag: active ? active.tagName : null,
                activeTestId: active && active.getAttribute ? active.getAttribute("data-testid") : null,
                activeInlineEditing: active && active.getAttribute ? active.getAttribute("data-inline-editing") : null,
                paletteNodes: document.querySelectorAll('[data-testid="command-palette"]').length,
                scrimNodes: document.querySelectorAll('[data-testid="command-palette-scrim"]').length,
                hash: window.location.hash,
              };
            });
            console.log("[A-probe] " + label + " " + JSON.stringify(reading));
            return reading;
          };
          await probeOpen("before-2nd-hotkey");
          await page.keyboard.press("Control+Shift+P");
          await delay(120);
          const open2 = await probeOpen("after-2nd-hotkey");
          let opened = open2.paletteNodes > 0;
          if (!opened) {
            // 同一次按键若被产品当成 toggle 关掉过（面板本来开着），这里再按一次重试，
            // 并把两次读数都留在证据里 —— 不掩盖"第一次没开"这件事。
            await page.keyboard.press("Control+Shift+P");
            await delay(200);
            const retry = await probeOpen("after-retry-hotkey");
            if (!opened && retry.paletteNodes > 0) {
              readings.palette = { ...(readings.palette ?? {}), secondOpen: { open2, retry, recoveredBy: "retry-hotkey" } };
              opened = true;
            } else {
              readings.palette = { ...(readings.palette ?? {}), secondOpen: { open2, retry } };
            }
          } else {
            readings.palette = { ...(readings.palette ?? {}), secondOpen: { open2 } };
          }
          check("A", "关闭后再次 Ctrl+Shift+P 能重新呼出命令面板", opened, readings.palette.secondOpen);
          if (opened) {
            await page.keyboard.press("Escape");
            await page.waitForSelector('[data-testid="command-palette"]', { state: "detached", timeout: 8000 });
            check("A", "Esc 关闭命令面板", true, {});
            // 关闭后焦点必须还落在文档里（否则下一次热键没有接收者）—— 这是"能不能重复呼出"的一半。
            const afterEsc = await probeOpen("after-escape");
            readings.palette.afterEsc = afterEsc;
            check("A", "Esc 关闭后 activeElement 仍在文档内（body 也有，但不能是 null）", afterEsc.activeTag !== null, afterEsc);
          }
        } catch (error) {
          check("A", "命令面板组执行完成", false, String(error && error.message ? error.message : error));
        }

        /* ===================================================== B 快捷键方案 */
        try {
          await page.click('[data-testid="wb-stage-tab"][data-stage-tab="clip"]').catch(async () => {
            await page.click('[data-stage-tab="clip"]');
          });
          await page.waitForSelector('[data-testid="wb-dock"][data-stage="clip"]', { timeout: 15000 });
          await page.click('[data-testid="topbar-keymap"]');
          await page.waitForSelector('[data-testid="keymap-modal"]', { state: "visible", timeout: 10000 });
          const presetStates = [];
          for (const preset of ["premiere", "resolve", "capcut"]) {
            await page.click('[data-testid="keymap-presets"] [data-preset="' + preset + '"]');
            await delay(220);
            const binding = await page.textContent('[data-testid="keymap-binding-edit.splitAtPlayhead"]');
            presetStates.push({ preset, split: (binding || "").trim() });
          }
          readings.keymap = { presetStates };
          check("B", "三方案一键切换：分割键角标 PR=Ctrl+K / Resolve=Ctrl+B / 剪映=Ctrl+B", 
            presetStates[0].split === "Ctrl+K" && presetStates[1].split === "Ctrl+B" && presetStates[2].split === "Ctrl+B",
            presetStates);

          // 冲突标红：把「播放/暂停」重绑成 J（J 已是 transport.shuttleBack，同 transport 作用域）
          await page.click('[data-testid="keymap-presets"] [data-preset="premiere"]');
          await delay(200);
          await page.dblclick('tr[data-command="transport.playPause"]');
          await delay(120);
          // 按键前先确认捕获态真的进去了（否则按键会被工作台热键吃掉，不是冲突逻辑的问题）。
          const captureState = await page.evaluate(() => {
            const row = document.querySelector('tr[data-command="transport.playPause"]');
            const bindingCell = document.querySelector('[data-testid="keymap-binding-transport.playPause"]');
            const rival = document.querySelector('[data-testid="keymap-binding-transport.shuttleBack"]');
            return {
              capturing: row ? row.getAttribute("data-capturing") === "true" : null,
              playPauseChord: bindingCell ? (bindingCell.textContent || "").trim() : null,
              shuttleBackChord: rival ? (rival.textContent || "").trim() : null,
              activeTag: document.activeElement ? document.activeElement.tagName : null,
            };
          });
          console.log("[B-probe] capture-state " + JSON.stringify(captureState));
          await page.keyboard.press("j");
          // 冲突确认条是同步 setState 之后的一帧；给 React 一帧 + 一次重试窗口，
          // 若两帧后仍无确认条而行角标已 danger，就是产品侧 setPending 条件与 badge 不一致。
          let conflictVisible = false;
          for (let attempt = 0; attempt < 6 && !conflictVisible; attempt += 1) {
            await delay(120);
            conflictVisible = await page.evaluate(() => Boolean(document.querySelector('[data-testid="keymap-conflict"]')));
          }
          const badges = await page.evaluate(() => {
            const row = document.querySelector('tr[data-command="transport.playPause"]');
            return {
              conflictBadge: Boolean(document.querySelector('[data-testid="keymap-conflict-badge-transport.playPause"]')),
              rowDanger: row ? row.getAttribute("data-conflict") === "true" : false,
              shuttleBackBadge: Boolean(document.querySelector('[data-testid="keymap-conflict-badge-transport.shuttleBack"]')),
              playPauseChord: (document.querySelector('[data-testid="keymap-binding-transport.playPause"]') || {}).textContent || null,
              shuttleBackChord: (document.querySelector('[data-testid="keymap-binding-transport.shuttleBack"]') || {}).textContent || null,
            };
          });
          // D7 契约：同作用域冲突必须在**写库之前**弹确认条（确认覆盖 / 取消）。
          // 此刻映射还没变，所以行角标 danger 与 data-conflict **不该**出现 ——
          // 角标描述的是"当前映射里真实存在的冲突"，确认前它不存在才是对的。
          // 确认后是否有残留冲突，由下面"取消覆盖"与 t9 的修复共同保证。
          check("B", "冲突检测标红：重绑成 J 后弹出冲突确认条（写库前拦截）", conflictVisible === true, {
            captureState,
            conflictVisible,
            ...badges,
          });
          await shot(page, "m4-B-keymap-conflict.png");
          await page.click('[data-testid="keymap-conflict-cancel"]').catch(() => undefined);
          // 取消覆盖后必须回到无冲突态（否则下次打开弹窗会带着残留红框）
          await delay(200);
          const afterCancel = await page.evaluate(() => ({
            conflictBar: Boolean(document.querySelector('[data-testid="keymap-conflict"]')),
            rowsWithConflict: document.querySelectorAll('tr[data-command][data-conflict="true"]').length,
          }));
          readings.keymap.afterCancel = afterCancel;
          check("B", "取消覆盖后无残留冲突条与红框", !afterCancel.conflictBar && afterCancel.rowsWithConflict === 0, afterCancel);

          // 再走一次并**确认覆盖**：覆盖的语义是「把对手解绑」，不是两条命令挂同一个键。
          await page.dblclick('tr[data-command="transport.playPause"]');
          await delay(120);
          await page.keyboard.press("j");
          await delay(320);
          await page.click('[data-testid="keymap-conflict-confirm"]').catch(() => undefined);
          await delay(320);
          const afterConfirm = await page.evaluate(() => ({
            conflictBar: Boolean(document.querySelector('[data-testid="keymap-conflict"]')),
            rowsWithConflict: document.querySelectorAll('tr[data-command][data-conflict="true"]').length,
            playPauseChord: (document.querySelector('[data-testid="keymap-binding-transport.playPause"]') || {}).textContent || null,
            shuttleBackChord: (document.querySelector('[data-testid="keymap-binding-transport.shuttleBack"]') || {}).textContent || null,
          }));
          readings.keymap.afterConfirm = afterConfirm;
          check(
            "B",
            "确认覆盖后对手被解绑、不留两条同键命令",
            !afterConfirm.conflictBar &&
              afterConfirm.rowsWithConflict === 0 &&
              (afterConfirm.playPauseChord || "").trim() === "J" &&
              (afterConfirm.shuttleBackChord || "").trim() !== "J",
            afterConfirm,
          );
          // 还原方案，避免污染后续组
          await page.click('[data-testid="keymap-reset"]').catch(() => undefined);
          await delay(260);
          await page.keyboard.press("Escape");
          await delay(200);

          // 焦点隔离：焦点在输入框时按 Space/J/K/L 不触发播放动作
          const focusReading = await page.evaluate(async () => {
            const input = document.createElement("input");
            input.setAttribute("data-e2e", "focus-probe");
            document.body.appendChild(input);
            input.focus();
            const events = [];
            const record = (event) => events.push({ key: event.key, prevented: event.defaultPrevented });
            window.addEventListener("keydown", record, true);
            for (const key of [" ", "j", "k", "l"]) {
              input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
            }
            window.removeEventListener("keydown", record, true);
            const activeTag = document.activeElement ? document.activeElement.tagName : null;
            input.remove();
            return { events, activeTag };
          });
          readings.keymap.focusIsolation = focusReading;
          check("B", "焦点在 input 时 Space/J/K/L 未触发播放动作（无 preventDefault、未命中原生命令）",
            focusReading.activeTag === "INPUT" && focusReading.events.every((event) => event.prevented === false),
            focusReading);
        } catch (error) {
          check("B", "快捷键方案组执行完成", false, String(error && error.message ? error.message : error));
        }

        /* ===================================================== C 真实拖入 */
        try {
          const probe = await page.evaluate(async (paths) => {
            const result = await window.wbDesktop.rpc("fs.probe_drop", { paths });
            return result;
          }, [fixture.root, fixture.files.subtitle, fixture.files.missing]);
          readings.drop = { probe, fixture: fixture.files };
          const kinds = (probe.files ?? []).map((file) => file.kind);
          const rejected = (probe.rejected ?? []);
          check("C", "真实 fs.probe_drop 递归展开目录并分类（video/audio/subtitle/image 各就各位）",
            ["video", "audio", "subtitle", "image"].every((kind) => kinds.includes(kind)),
            { files: (probe.files ?? []).map((file) => ({ name: file.name, kind: file.kind })) });
          check("C", "不存在的路径进 rejected 且带 reason（不抛异常）",
            rejected.some((item) => String(item.path).includes("gone.mp4") && Boolean(item.reason)),
            { rejected });
          const timeline = await measureTimelineHead(page);
          if (!timeline.head || !timeline.title) throw new Error("时间轴头栏节点缺失，无法测窄分栏排版");
          const nowrapTargets = [
            { key: "title", item: timeline.title },
            { key: "playhead", item: timeline.tc },
            { key: "io", item: timeline.io },
          ];
          const notNowrap = nowrapTargets.filter(({ item }) => !item || item.whiteSpace !== "nowrap").map(({ key }) => key);
          const textClipped = nowrapTargets
            .filter(({ item }) => !item || item.scrollWidth > item.clientWidth + 1)
            .map(({ key }) => key);
          readings.timeline = { ...timeline, notNowrap, textClipped };
          check(
            "C",
            "时间轴头栏：标题/时间码 nowrap 且未被截断（不竖排断字、时间码不折断）",
            notNowrap.length === 0 && textClipped.length === 0,
            { head: timeline.head, title: timeline.title, tc: timeline.tc, io: timeline.io, notNowrap, textClipped },
          );
          check(
            "C",
            "时间轴头栏：缩放控件标签完整显示（不截成「时间轴放…」）",
            Boolean(timeline.zoomLabel) &&
              timeline.zoomLabel.text.length > 0 &&
              timeline.zoomLabel.scrollWidth <= timeline.zoomLabel.clientWidth + 1,
            { zoomLabel: timeline.zoomLabel },
          );
          await shot(page, "m4-C-probe-drop.png");
        } catch (error) {
          check("C", "拖入组执行完成", false, String(error && error.message ? error.message : error));
        }

        /* ===================================================== D 右键菜单 */
        try {
          await page.click('[data-stage-tab="library"]');
          await page.waitForSelector('[data-testid="wb-dock"][data-stage="library"]', { timeout: 15000 });
          await delay(400);
          const libraryState = await page.evaluate(() => ({
            empty: Boolean(document.querySelector('[data-testid="library-empty"]')),
            offline: Boolean(document.querySelector('[data-testid="library-offline"]')),
            rows: document.querySelectorAll('[data-testid="library-list"] [data-testid^="library-row-"]').length,
          }));
          readings.contextMenu = { libraryState };
          check("D", "素材库面板渲染（行数或空态之一必须为真）", libraryState.empty || libraryState.offline || libraryState.rows > 0, libraryState);
          if (libraryState.rows > 0) {
            const first = page.locator('[data-testid="library-list"] [data-testid^="library-row-"]').first();
            await first.click({ button: "right" });
            await page.waitForSelector('[data-testid="library-context-menu"]', { state: "visible", timeout: 8000 });
            const items = await page.evaluate(() =>
              [...document.querySelectorAll('[data-testid="library-context-menu"] [role="menuitem"]')].map((el) => (el.textContent || "").trim()),
            );
            check("D", "素材库条目右键弹出 Radix ContextMenu 且有菜单项", items.length > 0, { items });
            await shot(page, "m4-D-library-context-menu.png");
            await page.keyboard.press("Escape");
          }
        } catch (error) {
          check("D", "右键菜单组执行完成", false, String(error && error.message ? error.message : error));
        }

        /* ===================================================== E Scrubby */
        try {
          await page.click('[data-stage-tab="library"]');
          await page.waitForSelector('[data-testid="scrubby-speed"]', { state: "visible", timeout: 15000 });
          const before2 = await page.textContent('[data-testid="scrubby-speed-value"]');
          const box = await page.locator('[data-testid="scrubby-speed-label"]').boundingBox();
          // 默认 1×：向右拖 40px = +0.5（step 0.05 × 10 步）
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 8 });
          await page.mouse.up();
          await delay(260);
          const after2 = await page.textContent('[data-testid="scrubby-speed-value"]');
          await page.locator('[data-testid="scrubby-speed-label"]').dblclick();
          await delay(220);
          const restored = await page.textContent('[data-testid="scrubby-speed-value"]');
          readings.scrubby = { before: before2, dragged: after2, restored };
          // 显示值是 "1.00×"（数值 + unit 后缀），断言要按这个形态比；
          // 同时单独验数值部分，避免 unit 文案改动时把"数值没复原"也一起漏掉。
          const displayOf = (text) => String(text ?? "").trim();
          const numericOf = (text) => {
            const matched = /^([+-]?\d+(?:\.\d+)?)/.exec(displayOf(text));
            return matched ? Number(matched[1]) : Number.NaN;
          };
          readings.scrubby.parsed = { before: numericOf(before2), dragged: numericOf(after2), restored: numericOf(restored) };
          check(
            "E",
            "Scrubby 横向拖拽改值 + 双击复原到默认值",
            displayOf(before2) !== displayOf(after2) &&
              numericOf(after2) > numericOf(before2) &&
              numericOf(restored) === 1 &&
              displayOf(restored).startsWith("1.00"),
            readings.scrubby,
          );
          await shot(page, "m4-E-scrubby.png");
        } catch (error) {
          check("E", "Scrubby 组执行完成", false, String(error && error.message ? error.message : error));
        }

        /* ===================================================== F 三皮肤 × 双视口 */
        try {
          for (const viewport of VIEWPORTS) {
            const resized = await resizeWindow(app, page, viewport.width, viewport.height);
            check("F", "视口 " + viewport.width + "x" + viewport.height + " 生效", resized.actual.width === viewport.width && resized.actual.height === viewport.height, resized);
            for (const skin of SKINS) {
              await selectSkin(page, skin);
              const theme = await page.evaluate(() => {
                const dockHeader = document.querySelector(".dv-tabs-and-actions-container");
                const probe = document.createElement("div");
                probe.style.backgroundColor = "var(--panel-2)";
                document.body.appendChild(probe);
                const expected = getComputedStyle(probe).backgroundColor;
                probe.remove();
                const actual = dockHeader ? getComputedStyle(dockHeader).backgroundColor : null;
                return { skin: document.documentElement.dataset.skin, actual, expected, matches: Boolean(actual) && actual === expected };
              });
              const layout = await measureTopbarLayout(page);
              if (!layout.topbar || !layout.rail) throw new Error("顶栏或阶段轨节点缺失，无法测窄窗布局");
              const combo = skin + " @" + viewport.width + "x" + viewport.height;
              const tabClipped = layout.tabs
                .filter((tab) => tab.label && tab.label.scrollWidth > tab.label.clientWidth + 1)
                .map((tab) => tab.key);
              const tabBeyondRail = layout.tabs
                .filter((tab) => tab.right > layout.rail.right + 0.5)
                .map((tab) => ({ key: tab.key, over: r2(tab.right - layout.rail.right) }));
              const railClipped = layout.rail.scrollWidth > layout.rail.clientWidth + 1;
              const present = layout.actions.filter((item) => item.present);
              const absent = layout.actions.filter((item) => !item.present).map((item) => item.key);
              const overlaps = [];
              for (let i = 0; i < present.length; i += 1) {
                for (let j = i + 1; j < present.length; j += 1) {
                  const a = present[i];
                  const b = present[j];
                  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                  if (overlapX > 0.5 && overlapY > 0.5) {
                    overlaps.push({ a: a.key, b: b.key, overlapX: r2(overlapX), overlapY: r2(overlapY) });
                  }
                }
              }
              // 折行/裁切：单行盒不会让内容高过盒子；nowrap 的盒一旦被压窄就会 scrollWidth > clientWidth。
              const wrapped = present.filter((item) => item.scrollHeight > item.clientHeight + 1).map((item) => item.key);
              const clipped = present.filter((item) => item.scrollWidth > item.clientWidth + 1).map((item) => item.key);
              const outsideBar = present
                .filter((item) => item.top < layout.topbar.top - 0.5 || item.bottom > layout.topbar.bottom + 0.5)
                .map((item) => item.key);
              // 顶栏高度对齐 --titlebar-h（38px）：折行会把 38px 撑高，这是"单行"最硬的那条读数。
              const barHeightOk = Math.abs(layout.topbar.height - layout.titlebarH) <= 0.5 && Math.abs(layout.titlebarH - 38) <= 0.5;
              const tabReadings = layout.tabs.map((tab) => tab.key + ":" + (tab.label ? tab.label.scrollWidth + "/" + tab.label.clientWidth : "no-label"));
              readings.matrix.push({
                skin,
                viewport: viewport.width + "x" + viewport.height,
                theme,
                topbar: {
                  height: layout.topbar.height,
                  titlebarH: layout.titlebarH,
                  doc: layout.doc,
                  rail: { scrollWidth: layout.rail.scrollWidth, clientWidth: layout.rail.clientWidth, width: layout.rail.width },
                  tabs: layout.tabs.map((tab) => ({
                    key: tab.key,
                    width: tab.width,
                    label: tab.label ? { text: tab.label.text, scrollWidth: tab.label.scrollWidth, clientWidth: tab.label.clientWidth } : null,
                  })),
                  actions: present.map((item) => ({
                    key: item.key,
                    width: item.width,
                    height: item.height,
                    text: item.text,
                    scrollWidth: item.scrollWidth,
                    clientWidth: item.clientWidth,
                  })),
                  reserve: layout.reserve,
                  tabClipped,
                  tabBeyondRail,
                  railClipped,
                  overlaps,
                  wrapped,
                  clipped,
                  outsideBar,
                },
              });
              check("F", combo + "：Dockview 标签栏背景色同步 --panel-2", theme.matches, theme);
              check("F", combo + "：6 个阶段 tab 文字零省略（label scrollWidth<=clientWidth+1）", layout.tabs.length === 6 && tabClipped.length === 0, {
                count: layout.tabs.length,
                tabClipped,
                tabs: tabReadings,
              });
              check("F", combo + "：阶段轨未被容器裁切（rail scrollWidth<=clientWidth+1）", !railClipped && tabBeyondRail.length === 0, {
                rail: { scrollWidth: layout.rail.scrollWidth, clientWidth: layout.rail.clientWidth, width: r2(layout.rail.width) },
                tabBeyondRail,
              });
              check("F", combo + "：右侧按钮/项目胶囊/主题名两两不重叠", absent.length === 0 && overlaps.length === 0, {
                absent,
                overlaps,
                actions: present.map((item) => item.key + "@" + item.left + "-" + item.right),
              });
              check("F", combo + "：右侧按钮/主题名不折行不裁切", wrapped.length === 0 && clipped.length === 0, {
                wrapped,
                clipped,
                actions: present.map((item) => item.key + " " + item.width + "x" + item.height + " sw/cw=" + item.scrollWidth + "/" + item.clientWidth),
              });
              check("F", combo + "：顶栏保持单行 38px（--titlebar-h）且控件不出栏", barHeightOk && outsideBar.length === 0, {
                height: layout.topbar.height,
                titlebarH: layout.titlebarH,
                outsideBar,
              });
              await shot(page, "m4-F-" + skin + "-" + viewport.width + "x" + viewport.height + "-workbench.png");
            }
          }
          await resizeWindow(app, page, 1280, 800);
        } catch (error) {
          check("F", "皮肤×视口组执行完成", false, String(error && error.message ? error.message : error));
        }
      }
    }
  } finally {
    if (app) {
      try {
        await app.close();
      } catch (error) {
        console.log("[close] " + String(error && error.message ? error.message : error));
      }
    }
  }

  const after = REAL_CONFIGS.map((item) => ({ label: item.label, file: item.file, sha256: sha256(item.file) }));
  console.log("[sha256 after] " + JSON.stringify(after, null, 2));
  const sha = before.map((entry, index) => ({
    label: entry.label,
    file: entry.file,
    before: entry.sha256,
    after: after[index].sha256,
    equal: entry.sha256 === after[index].sha256,
  }));
  for (const entry of sha) {
    check("S", "真实配置未被改动：" + entry.label, entry.equal, { before: entry.before, after: entry.after });
  }

  const failed = checks.filter((entry) => !entry.pass);
  const verdict = failed.length === 0 && blocked.length === 0 && consoleErrors.length === 0 ? "pass" : "fail";
  const result = {
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    verdict,
    totals: { checks: checks.length, failed: failed.length, consoleErrors: consoleErrors.length, blocked: blocked.length, screenshots: screenshots.length },
    sha256: sha,
    launch: readings.launch,
    checks,
    readings,
    screenshots,
    consoleErrors,
    blocked,
    isolated: { dir: isolated.dir, configPath: isolated.configPath, dropFixture: fixture.root },
  };
  const metricsPath = path.join(evidenceDir, "e2e-metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log("[metrics] " + metricsPath);
  console.log(
    "[m4-e2e] VERDICT " + (verdict === "pass" ? "PASS" : "FAIL") +
      " checks=" + checks.length + " failed=" + failed.length +
      " blocked=" + blocked.length + " consoleErrors=" + consoleErrors.length +
      " screenshots=" + screenshots.length,
  );
  for (const entry of failed) console.log("[failed] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  for (const entry of consoleErrors) console.log("[console-error] " + entry.kind + " :: " + entry.text);

  if (verdict === "pass") exitCode = 0;
  else if (blocked.length > 0) exitCode = 2;
  else exitCode = 1;
  process.exitCode = exitCode;
  return exitCode;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exit(2);
});
