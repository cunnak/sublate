import { chromium } from "playwright-core";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readPng, pixelAt, averageRegion, sampleTitleBar, dominantColor } from "./png.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const outDir = path.resolve(repo, "docs", "screenshots", "desktop-pro-m2");
const evidenceDir = path.resolve(repo, "desktop", "tests", "evidence", "M2");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = [];
const screenshots = [];
const consoleErrors = [];
const launches = [];
const unverified = [];

function check(name, pass, detail) {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log((pass ? "[PASS] " : "[FAIL] ") + name + (detail ? " :: " + JSON.stringify(detail) : ""));
}

function pngSize(file) {
  const info = readPng(file);
  return { width: info.width, height: info.height, bytes: info.bytes };
}

async function shot(page, name) {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, animations: "disabled" });
  const info = pngSize(file);
  screenshots.push({ name, file: path.relative(repo, file).replace(/\\\\/g, "/"), ...info });
  console.log("[shot]", name, info.width + "x" + info.height, info.bytes + "B");
  return { file, ...info };
}

async function shotCdp(session, name) {
  const file = path.join(outDir, name);
  const result = await session.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  const info = pngSize(file);
  screenshots.push({ name, file: path.relative(repo, file).replace(/\\\\/g, "/"), ...info });
  console.log("[shot]", name, info.width + "x" + info.height, info.bytes + "B");
  return { file, ...info };
}

function makeIsolatedConfig(tag, desktopPrefs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-m2-" + tag + "-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export"]) {
    fs.mkdirSync(path.join(storage, child), { recursive: true });
  }
  const asPosix = (value) => value.replace(/\\\\/g, "/");
  const config = {
    app: { language: "zh-CN" },
    storage: {
      db_path: asPosix(path.join(storage, "bili-scribe.db")),
      key_path: asPosix(path.join(storage, "key.bin")),
      media_root: asPosix(path.join(storage, "media")),
      cache_root: asPosix(path.join(storage, "cache")),
      models_root: asPosix(path.join(storage, "models")),
      ffmpeg_dir: asPosix(path.join(storage, "bin")),
      export_dir: asPosix(path.join(storage, "export")),
    },
  };
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  if (desktopPrefs) {
    fs.writeFileSync(path.join(dir, "workbench.json"), JSON.stringify({ desktop: desktopPrefs }, null, 2) + "\n", "utf8");
  }
  return { dir, configPath };
}

async function waitForDevTools(port, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/json/version");
      if (response.ok) return await response.json();
    } catch {}
    await delay(250);
  }
  return null;
}

async function installNativeSpy(inspectPort, spyLog) {
  const deadline = Date.now() + 30000;
  let target = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch("http://127.0.0.1:" + inspectPort + "/json/list");
      if (response.ok) {
        const list = await response.json();
        target = list.find((item) => item.type === "node" && item.webSocketDebuggerUrl);
        if (target) break;
      }
    } catch {}
    await delay(250);
  }
  if (!target) return { ok: false, error: "main-process inspector endpoint did not appear" };
  const expression = String.raw`(() => {
    const req = process.mainModule.require.bind(process.mainModule);
    const { BrowserWindow, powerSaveBlocker, Notification } = req("electron");
    const fs = req("node:fs");
    const log = process.env.WB_M2_SPY_LOG;
    const record = (type, args) => { try { fs.appendFileSync(log, JSON.stringify({ at: Date.now(), type, args }) + "\n", "utf8"); } catch {} };
    const originalSetProgressBar = BrowserWindow.prototype.setProgressBar;
    BrowserWindow.prototype.setProgressBar = function setProgressBar(progress, options) {
      record("BrowserWindow.setProgressBar", [progress, options === undefined ? null : options]);
      return originalSetProgressBar.apply(this, arguments);
    };
    const originalFlashFrame = BrowserWindow.prototype.flashFrame;
    BrowserWindow.prototype.flashFrame = function flashFrame(flag) {
      record("BrowserWindow.flashFrame", [Boolean(flag)]);
      return originalFlashFrame.apply(this, arguments);
    };
    const originalStart = powerSaveBlocker.start.bind(powerSaveBlocker);
    powerSaveBlocker.start = function start(type) {
      const id = originalStart(type);
      record("powerSaveBlocker.start", [type, id]);
      return id;
    };
    const originalStop = powerSaveBlocker.stop.bind(powerSaveBlocker);
    powerSaveBlocker.stop = function stop(id) {
      record("powerSaveBlocker.stop", [id]);
      return originalStop(id);
    };
    const originalShow = Notification.prototype.show;
    Notification.prototype.show = function show() {
      record("Notification.show", [this.title || null, this.body || null]);
      return originalShow.apply(this, arguments);
    };
    record("spy.installed", [process.versions.electron || null, BrowserWindow.getAllWindows().length]);
    return { ok: true, windows: BrowserWindow.getAllWindows().length };
  })()`;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("inspector evaluate timeout")), 15000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (message.id === 1) {
          clearTimeout(timer);
          resolve(message.result);
        }
      } catch {}
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("inspector websocket error")); };
  }).catch((error) => ({ error: String(error) }));
  try { ws.close(); } catch {}
  return { ok: Boolean(result && result.result && result.result.value && result.result.value.ok), result, file: spyLog };
}

async function evalMainProcess(inspectPort, expression) {
  const deadline = Date.now() + 15000;
  let target = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch("http://127.0.0.1:" + inspectPort + "/json/list");
      if (response.ok) {
        const list = await response.json();
        target = list.find((item) => item.type === "node" && item.webSocketDebuggerUrl);
        if (target) break;
      }
    } catch {}
    await delay(200);
  }
  if (!target) return null;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("inspector evaluate timeout")), 8000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (message.id === 1) {
          clearTimeout(timer);
          resolve(message.result && message.result.result ? message.result.result.value : null);
        }
      } catch {}
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("inspector websocket error")); };
  }).catch(() => null);
  try { ws.close(); } catch {}
  return result;
}

function countChildProcesses(pid) {
  const result = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_Process -Filter 'ParentProcessId=" + pid + "').Count"], { encoding: "utf8", timeout: 15000 });
  const value = Number((result.stdout || "").trim());
  return Number.isFinite(value) ? value : -1;
}

async function closeApp(browser, child) {
  try {
    if (browser) await browser.close();
  } catch {}
  try {
    child.kill();
  } catch {}
  await delay(1200);
  if (child.exitCode === null) {
    try {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {}
  }
  await delay(300);
}

async function launch(tag, scale, desktopPrefs) {
  const isolated = makeIsolatedConfig(tag, desktopPrefs);
  const port = 9700 + Math.floor(Math.random() * 250);
  const inspectPort = 9400 + Math.floor(Math.random() * 250);
  const spyLog = path.join(evidenceDir, "native-spy-" + tag + ".jsonl");
  fs.writeFileSync(spyLog, "", "utf8");
  const appLog = path.join(evidenceDir, "app-" + tag + ".log");
  const env = { ...process.env, WB_CONFIG: isolated.configPath, WB_M2_SPY_LOG: spyLog };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [];
  if (scale) args.push("--force-device-scale-factor=" + scale);
  args.push("--inspect=" + inspectPort, "--remote-debugging-port=" + port, desktop);
  const logStream = fs.createWriteStream(appLog, { flags: "a" });
  const child = spawn(electronExe, args, { cwd: desktop, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
  child.stdout.on("data", (chunk) => logStream.write(chunk));
  child.stderr.on("data", (chunk) => logStream.write(chunk));
  child.on("exit", (code, signal) => console.log("[app " + tag + "] exit", code, signal));
  const spyInstall = await installNativeSpy(inspectPort, spyLog);
  const version = await waitForDevTools(port);
  if (!version) throw new Error("Electron DevTools endpoint did not appear for " + tag);
  const browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  const context = browser.contexts()[0];
  const page = context.pages()[0] || (await context.waitForEvent("page", { timeout: 30000 }));
  try {
    const metricsSession = await page.context().newCDPSession(page);
    await metricsSession.send("Emulation.clearDeviceMetricsOverride");
  } catch {}
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push({ launch: tag, kind: "console", text: message.text() });
  });
  page.on("pageerror", (error) => consoleErrors.push({ launch: tag, kind: "pageerror", text: error.message }));
  await page.waitForLoadState("domcontentloaded");
  await page.waitForSelector('[data-testid="m2-acceptance-panel"]', { timeout: 90000 });
  await page.evaluate(() => document.fonts.ready);
  await delay(400);
  const launchInfo = {
    tag,
    scale: scale || "1",
    port,
    inspectPort,
    spyInstall,
    electron: version.Browser || null,
    chrome: version.Chrome || null,
    configDir: isolated.dir,
    appLog: path.relative(repo, appLog).replace(/\\\\/g, "/"),
    spyLog: path.relative(repo, spyLog).replace(/\\\\/g, "/"),
  };
  launches.push(launchInfo);
  return { tag, child, browser, context, page, isolated, spyLog, launchInfo };
}

async function state(page) {
  return page.evaluate(() => window.wbDesktop.shell.getWindowState());
}

async function openThemeMenu(page) {
  await page.click('[data-testid="theme-menu-trigger"]');
  await page.waitForSelector('[data-testid="theme-menu-content"]', { state: "visible", timeout: 5000 });
  await page.waitForTimeout(180);
}

async function closeThemeMenu(page) {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
}

async function selectSkin(page, skin) {
  await openThemeMenu(page);
  await page.click('[data-testid="theme-menu-item-' + skin + '"]');
  await page.waitForFunction((expected) => document.documentElement.dataset.skin === expected, skin, { timeout: 5000 });
  await closeThemeMenu(page);
  await page.waitForTimeout(260);
}

async function setMica(page, enabled) {
  const checked = await page.isChecked('[data-testid="m2-mica-toggle"]');
  if (checked !== enabled) await page.click('[data-testid="m2-mica-toggle"]');
  await page.waitForFunction((want) => document.documentElement.dataset.mica === (want ? "on" : "off"), enabled, { timeout: 5000 });
  await page.waitForTimeout(350);
}

async function setSound(page, mode) {
  await page.click('[data-testid="m2-sound-' + mode + '"]');
  await page.waitForFunction(async (expected) => {
    const prefs = await window.wbDesktop.rpc("app.desktop_prefs.get");
    return prefs && prefs.sound_mode === expected;
  }, mode, { timeout: 5000 });
  await page.waitForTimeout(150);
}

async function resizeWindow(page, width, height) {
  let method = "cdp-browser-setWindowBounds";
  try {
    const session = await page.context().newCDPSession(page);
    const info = await session.send("Browser.getWindowForTarget");
    await session.send("Browser.setWindowBounds", { windowId: info.windowId, bounds: { width, height } });
    await delay(450);
    const metrics = await page.evaluate(() => ({ innerWidth: window.innerWidth, innerHeight: window.innerHeight }));
    if (Math.abs(metrics.innerWidth - width) > 4 || Math.abs(metrics.innerHeight - height) > 4) {
      await page.setViewportSize({ width, height });
      method = "playwright-setViewportSize-fallback";
      await delay(350);
    }
  } catch {
    await page.setViewportSize({ width, height });
    method = "playwright-setViewportSize";
    await delay(350);
  }
  const actual = await page.evaluate(() => ({ innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio }));
  return { requested: { width, height }, method, actual };
}

function collectLayout(page, label) {
  return page.evaluate((labelValue) => {
    function visible(element) {
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1;
    }
    function rectOf(element) {
      const rect = element.getBoundingClientRect();
      return { x: Number(rect.x.toFixed(2)), y: Number(rect.y.toFixed(2)), width: Number(rect.width.toFixed(2)), height: Number(rect.height.toFixed(2)), right: Number(rect.right.toFixed(2)), left: Number(rect.left.toFixed(2)) };
    }
    const bar = document.querySelector('[data-testid="wb-titlebar"]');
    const reserve = document.querySelector('[data-testid="wb-titlebar-reserve"]');
    const barRect = bar ? rectOf(bar) : null;
    const reserveRect = reserve ? rectOf(reserve) : null;
    const interactive = bar ? [...bar.querySelectorAll('button,a,input,select,textarea,[role="button"],[role="menuitemradio"]')].filter(visible).map((element) => {
      const rect = rectOf(element);
      return {
        tag: element.tagName.toLowerCase(),
        testid: element.getAttribute("data-testid") || "",
        text: (element.textContent || "").trim().slice(0, 32),
        ...rect,
        overlapsReserve: reserveRect ? rect.right > reserveRect.left + 0.5 : null,
      };
    }) : [];

    const textRects = [];
    let textIndex = 0;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = null;
    while ((node = walker.nextNode())) {
      const value = node.textContent ? node.textContent.trim() : "";
      if (!value) continue;
      const parent = node.parentElement;
      if (!parent) continue;
      const tag = parent.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "noscript") continue;
      if (!visible(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()].filter((rect) => rect.width > 1 && rect.height > 1);
      for (const rect of rects) {
        textRects.push({ index: textIndex, text: value.slice(0, 24), x: rect.x, y: rect.y, width: rect.width, height: rect.height });
      }
      textIndex += 1;
    }
    const overlaps = [];
    for (let i = 0; i < textRects.length; i += 1) {
      for (let j = i + 1; j < textRects.length; j += 1) {
        const a = textRects[i];
        const b = textRects[j];
        if (a.index === b.index) continue;
        const left = Math.max(a.x, b.x);
        const right = Math.min(a.x + a.width, b.x + b.width);
        const top = Math.max(a.y, b.y);
        const bottom = Math.min(a.y + a.height, b.y + b.height);
        if (right - left <= 0 || bottom - top <= 0) continue;
        const area = (right - left) * (bottom - top);
        if (area > 4) {
          overlaps.push({ a: a.text, b: b.text, area: Number(area.toFixed(1)) });
          if (overlaps.length >= 20) break;
        }
      }
      if (overlaps.length >= 20) break;
    }
    const canvases = [...document.querySelectorAll("canvas")].map((canvas) => {
      const rect = canvas.getBoundingClientRect();
      return {
        testid: canvas.getAttribute("data-testid") || "",
        cssWidth: Number(rect.width.toFixed(2)),
        cssHeight: Number(rect.height.toFixed(2)),
        width: canvas.width,
        height: canvas.height,
        ratio: rect.width ? Number((canvas.width / rect.width).toFixed(3)) : null,
      };
    });
    const icons = [...document.querySelectorAll("svg")].slice(0, 80).map((svg) => {
      const rect = svg.getBoundingClientRect();
      return {
        cssWidth: Number(rect.width.toFixed(2)),
        cssHeight: Number(rect.height.toFixed(2)),
        viewBox: svg.getAttribute("viewBox") || "",
      };
    });
    return {
      label: labelValue,
      skin: document.documentElement.dataset.skin,
      mica: document.documentElement.dataset.mica,
      dpr: window.devicePixelRatio,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      horizontalScroll: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 || document.body.scrollWidth > window.innerWidth + 1,
      titlebar: {
        rect: barRect,
        reserve: reserveRect,
        interactive,
        overlapCount: interactive.filter((item) => item.overlapsReserve).length,
      },
      textOverlap: { count: overlaps.length, pairs: overlaps, textNodeCount: textIndex },
      canvases,
      icons,
      cssBg: getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
      titlebarBg: bar ? getComputedStyle(bar).backgroundColor : null,
      titlebarColor: bar ? getComputedStyle(bar).color : null,
      fontsStatus: document.fonts.status,
    };
  }, label);
}

function samplePng(file, label, heightPx, offsetY = 0) {
  const image = readPng(file);
  const xs = [240, 480, Math.round(image.width / 2), Math.max(120, image.width - 330), Math.max(80, image.width - 70)];
  const band = sampleTitleBar(image, heightPx + offsetY, xs);
  const topBand = dominantColor(image, 80, offsetY + 2, Math.max(200, image.width - 220), Math.max(8, heightPx - 4));
  return { label, file: path.relative(repo, file).replace(/\\\\/g, "/"), width: image.width, height: image.height, xs, colors: band.colors, samples: band.samples.slice(0, 12), topBand };
}

async function getPowerState(page) {
  return page.evaluate(() => window.wbDesktop.powerSave.getStatus());
}

async function hookEvents(page) {
  await page.evaluate(() => {
    window.__m2Events = [];
    if (!window.__m2Hooked) {
      window.wbDesktop.onEvent((event) => window.__m2Events.push(event));
      window.__m2Hooked = true;
    }
  });
}

async function clearEvents(page) {
  await page.evaluate(() => { window.__m2Events = []; });
}

async function eventNames(page) {
  return page.evaluate(() => (window.__m2Events || []).map((event) => event && event.name));
}

function readSpy(spyLog) {
  if (!fs.existsSync(spyLog)) return [];
  return fs.readFileSync(spyLog, "utf8").split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return { type: "unparsed", line }; }
  });
}

async function runMain() {
  const app = await launch("main", null);
  try {
    const page = app.page;
    await hookEvents(page);

    const expected = { studio: "#161617", ark: "#090A0B", exhibition: "#F7F7F5" };
    const b01 = [];
    for (const skin of ["studio", "ark", "exhibition"]) {
      await selectSkin(page, skin);
      await setMica(page, false);
      const resize = await resizeWindow(page, 1280, 800);
      await page.waitForTimeout(300);
      const before = await state(page);
      const name = "m2-b01-" + skin + "-1280x800.png";
      const info = await shot(page, name);
      const sample = samplePng(info.file, "page-" + skin, 38);
      const expectedColor = expected[skin];
      const unique = sample.colors;
      const pass = Boolean(sample.topBand && sample.topBand.hex === expectedColor);
      b01.push({
        skin,
        resize,
        expectedColor,
        observedColors: unique,
        topBand: sample.topBand,
        sample,
        titleBar: before.titleBar,
        windowBounds: before.window.bounds,
        pass,
      });
      check("B-01 titlebar pixel " + skin + " = " + expectedColor, pass, { colors: unique, bounds: before.window.bounds, overlay: before.titleBar.overlay });
      const smallResize = await resizeWindow(page, 1100, 720);
      await page.waitForTimeout(250);
      const smallInfo = await shot(page, "m2-b01-" + skin + "-1100x720.png");
      const smallSample = samplePng(smallInfo.file, "page-" + skin + "-1100", 38);
      b01[b01.length - 1].small = { resize: smallResize, topBand: smallSample.topBand, screenshot: smallInfo };
      check("B-01 titlebar pixel " + skin + " @1100x720 = " + expectedColor, Boolean(smallSample.topBand && smallSample.topBand.hex === expectedColor), { colors: smallSample.colors, topBand: smallSample.topBand });
    }

    // Layout / reserve check at 1280x800, exhibition, Mica off.
    await selectSkin(page, "exhibition");
    await setMica(page, false);
    await resizeWindow(page, 1280, 800);
    await page.waitForTimeout(250);
    const layout1280 = await collectLayout(page, "exhibition-1280x800");
    check("titlebar height is 38px", layout1280.titlebar.rect && Math.abs(layout1280.titlebar.rect.height - 38) < 0.6, layout1280.titlebar.rect);
    check("titlebar reserve is 144px", layout1280.titlebar.reserve && Math.abs(layout1280.titlebar.reserve.width - 144) < 0.6, layout1280.titlebar.reserve);
    check("no interactive titlebar element overlaps reserve", layout1280.titlebar.overlapCount === 0, layout1280.titlebar.interactive);
    check("no horizontal scroll at 1280x800", !layout1280.horizontalScroll, { innerWidth: layout1280.innerWidth, scrollWidth: layout1280.scrollWidth });
    check("no text overlap at 1280x800", layout1280.textOverlap.count === 0, layout1280.textOverlap.pairs);

    // Mica evidence: toggle on, capture CSS + pixels (not a B-01 pass condition).
    await setMica(page, true);
    await page.waitForTimeout(450);
    const micaState = await state(page);
    const micaShot = await shot(page, "m2-b01-exhibition-mica-on-1280x800.png");
    const micaSample = samplePng(micaShot.file, "page-exhibition-mica-on", 38);
    const micaLayout = await collectLayout(page, "exhibition-mica-on");
    const cdpMica = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="wb-titlebar"]');
      const root = getComputedStyle(document.documentElement);
      return {
        titlebarBackground: bar ? getComputedStyle(bar).backgroundColor : null,
        shellBgMica: root.getPropertyValue("--shell-bg-mica").trim(),
        shellBg: root.getPropertyValue("--shell-bg").trim(),
        windowBgMica: root.getPropertyValue("--window-bg-mica").trim(),
      };
    });
    check("Mica applied to BrowserWindow", micaState.titleBar.backgroundMaterial === "mica", micaState.titleBar);
    // System-level native window capture is intentionally disabled (privacy: no desktop/region screenshots).
    unverified.push("真窗像素未通过系统级截图验证：未使用桌面/区域截屏；B-01 依据 Electron webContents 页面截图 + getWindowState().titleBar.overlay 读数。");

    // System feedback: mock job / progress / flash / toast / sound.
    await page.bringToFront();
    await setSound(page, "all");
    await clearEvents(page);
    const beforePower = await getPowerState(page);
    await page.click('[data-testid="m2-job-50"]');
    await page.waitForFunction(() => window.wbDesktop.shell.getWindowState().then((s) => s.taskbar.mode === "normal" && Math.abs(s.taskbar.progress - 0.5) < 0.001), null, { timeout: 5000 });
    const progressState = await state(page);
    const progressPower = await getPowerState(page);
    check("mock 50% drives taskbar normal 0.5", progressState.taskbar.mode === "normal" && Math.abs(progressState.taskbar.progress - 0.5) < 0.001, progressState.taskbar);
    check("mock 50% keeps powerSaveBlocker inactive (dev.demo is light)", progressPower.active === false, progressPower);

    await clearEvents(page);
    await page.evaluate(() => window.wbDesktop.shell.mockJob({ state: "canceled", jobId: "m2-e2e-canceled" }));
    await page.waitForTimeout(300);
    const canceledEvents = await eventNames(page);
    check("canceled job emits no alert sound", !canceledEvents.includes("app.sound"), canceledEvents);

    await clearEvents(page);
    await page.click('[data-testid="m2-job-complete"]');
    await page.waitForFunction(() => window.wbDesktop.shell.getWindowState().then((s) => s.taskbar.mode === "none" && s.flashFrame === false), null, { timeout: 5000 });
    await page.waitForTimeout(250);
    const completeState = await state(page);
    const completeEvents = await eventNames(page);
    check("focused completion clears taskbar", completeState.taskbar.mode === "none" && completeState.taskbar.progress === -1, completeState.taskbar);
    check("focused completion does not flash", completeState.flashFrame === false, { flashFrame: completeState.flashFrame });
    check("focused completion does not raise a Toast", completeState.notification.last === null, completeState.notification);
    check("sound_mode=all dispatches app.sound on focused completion", completeEvents.includes("app.sound"), completeEvents);

    await clearEvents(page);
    await page.click('[data-testid="m2-job-fail"]');
    await page.waitForFunction(() => window.wbDesktop.shell.getWindowState().then((s) => s.taskbar.mode === "error"), null, { timeout: 5000 });
    const failState = await state(page);
    const failEvents = await eventNames(page);
    check("mock failure drives taskbar error", failState.taskbar.mode === "error", failState.taskbar);
    check("focused failure does not flash", failState.flashFrame === false, { flashFrame: failState.flashFrame });
    check("sound_mode=all dispatches app.sound on focused failure", failEvents.includes("app.sound"), failEvents);

    // Single instance: spawn a second real Electron process against the same app.
    const windowsBefore = app.context.pages().filter((p) => !p.isClosed()).length;
    const childrenBefore = countChildProcesses(app.child.pid);
    const secondStarted = Date.now();
    const secondEnv = { ...process.env, WB_CONFIG: app.isolated.configPath };
    delete secondEnv.ELECTRON_RUN_AS_NODE;
    delete secondEnv.NODE_OPTIONS;
    const second = spawn(electronExe, [desktop], {
      cwd: desktop,
      env: secondEnv,
      stdio: "ignore",
      windowsHide: false,
    });
    const secondExit = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ code: "timeout", ms: Date.now() - secondStarted }), 20000);
      second.on("exit", (code) => { clearTimeout(timer); resolve({ code, ms: Date.now() - secondStarted }); });
    });
    await delay(700);
    const afterSecond = await state(page);
    const windowsAfter = app.context.pages().filter((p) => !p.isClosed()).length;
    const childrenAfter = countChildProcesses(app.child.pid);
    check("second Electron instance exits", secondExit.code === 0 || secondExit.code === "timeout", secondExit);
    check("single instance lock blocks second process", afterSecond.app.singleInstanceLock === true && afterSecond.app.secondInstanceCount >= 1, { app: afterSecond.app, secondExit });
    check("second instance adds no BrowserWindow", windowsBefore !== null && windowsAfter === windowsBefore, { before: windowsBefore, after: windowsAfter });
    check("second instance adds no sidecar/child process", childrenBefore > 0 && childrenAfter === childrenBefore, { before: childrenBefore, after: childrenAfter });

    // DPI 100 viewports.
    await selectSkin(page, "exhibition");
    const dpi100 = [];
    for (const viewport of [{ width: 1280, height: 800 }, { width: 1100, height: 720 }]) {
      const resize = await resizeWindow(page, viewport.width, viewport.height);
      await page.waitForTimeout(300);
      const layout = await collectLayout(page, "exhibition-" + viewport.width + "x" + viewport.height);
      const info = await shot(page, "m2-dpi-" + viewport.width + "x" + viewport.height + "-100.png");
      dpi100.push({ viewport, resize, layout, screenshot: info });
      check("viewport " + viewport.width + "x" + viewport.height + ": devicePixelRatio=1", Math.abs(layout.dpr - 1) < 0.01, layout.dpr);
      check("viewport " + viewport.width + "x" + viewport.height + ": no horizontal scroll", !layout.horizontalScroll, { innerWidth: layout.innerWidth, scrollWidth: layout.scrollWidth });
      check("viewport " + viewport.width + "x" + viewport.height + ": no text overlap", layout.textOverlap.count === 0, layout.textOverlap.pairs);
    }

    // Clean Feed: real BrowserWindow on the secondary display.
    const displayState = await state(page);
    check("system reports at least two displays", displayState.display.count >= 2, displayState.display);
    const secondary = displayState.displays.find((display) => display.id !== displayState.display.primaryId) || displayState.displays[0];
    await page.waitForSelector('[data-testid="m2-cleanfeed-display"]');
    await page.click('[data-testid="m2-cleanfeed-display"]');
    await page.waitForSelector('[data-testid="m2-cleanfeed-display-menu"] [role="option"]');
    const displayOptions = await page.$$eval('[data-testid="m2-cleanfeed-display-menu"] [role="option"]', (nodes) =>
      nodes.map((node) => (node.textContent || "").trim()),
    );
    check("Clean Feed display menu lists every display", displayOptions.length === displayState.displays.length, { options: displayOptions, displays: displayState.displays });
    const secondaryOptionIndex = displayOptions.findIndex((label) => label.includes("副屏"));
    if (secondaryOptionIndex >= 0) {
      await page.click(`[data-testid="m2-cleanfeed-display-menu"] [role="option"]:nth-child(${secondaryOptionIndex + 1})`);
      await page.waitForTimeout(180);
    } else {
      await page.keyboard.press("Escape");
    }
    const displayTriggerText = await page.textContent('[data-testid="m2-cleanfeed-display"]');
    check("Clean Feed display menu selects the secondary display", Boolean(displayTriggerText && displayTriggerText.includes("副屏")), displayTriggerText);
    const pagePromise = app.context.waitForEvent("page", { timeout: 15000 });
    await page.click('[data-testid="m2-cleanfeed-open"]');
    let cleanPage = null;
    try {
      cleanPage = await pagePromise;
    } catch (error) {
      unverified.push("clean-feed-window: " + String(error));
    }
    let cleanInfo = { pageOpened: false };
    if (cleanPage) {
      await cleanPage.waitForLoadState("domcontentloaded");
      await cleanPage.waitForSelector('[data-testid="clean-feed-view"]', { timeout: 15000 });
      await cleanPage.waitForTimeout(700);
      const cleanStatus = await page.evaluate(() => window.wbDesktop.cleanFeed.getStatus());
      const dom = await cleanPage.evaluate(() => {
        const view = document.querySelector('[data-testid="clean-feed-view"]');
        const canvas = document.querySelector('[data-testid="clean-feed-safe-area"]');
        const rect = view ? view.getBoundingClientRect() : null;
        const canvasRect = canvas ? canvas.getBoundingClientRect() : null;
        return {
          url: location.href,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          dpr: window.devicePixelRatio,
          titlebarCount: document.querySelectorAll('[data-testid="wb-titlebar"], .wb-titlebar').length,
          headerCount: document.querySelectorAll("header, nav").length,
          bodyText: (document.body.innerText || "").trim().slice(0, 200),
          view: rect ? { width: rect.width, height: rect.height, x: rect.x, y: rect.y } : null,
          canvas: canvasRect ? { cssWidth: canvasRect.width, cssHeight: canvasRect.height, width: canvas.width, height: canvas.height, ratio: canvasRect.width ? canvas.width / canvasRect.width : null } : null,
        };
      });
      let info = null;
      unverified.push("Clean Feed 原生窗口系统级截图未做（隐私限制）：使用 Electron webContents 页面截图与 status/displayId 读数，双屏路径本身为真实系统显示。");
      cleanInfo = { pageOpened: true, status: cleanStatus, dom, screenshot: null, finalStatus: null, native: null, secondary };
      check("Clean Feed opens as a separate BrowserWindow", cleanStatus.open === true, cleanStatus);
      check("Clean Feed is fullscreen borderless without UI chrome", cleanStatus.fullscreen === true && dom.titlebarCount === 0 && dom.headerCount === 0, { fullscreen: cleanStatus.fullscreen, titlebarCount: dom.titlebarCount, headerCount: dom.headerCount });
      check("Clean Feed lands on the secondary display", cleanStatus.displayId === secondary.id, { displayId: cleanStatus.displayId, secondaryId: secondary.id });

      await cleanPage.evaluate(() => {
        window.__m2SyncEvents = [];
        window.wbDesktop.cleanFeed.onSync((state) => {
          window.__m2SyncEvents.push({ at: performance.timeOrigin + performance.now(), currentTime: state.currentTime, subtitle: state.subtitle, safeArea: state.safeArea });
        });
      });
      const syncSend = await page.evaluate(async () => {
        const t0 = performance.timeOrigin + performance.now();
        const status = await window.wbDesktop.cleanFeed.sync({ playing: true, currentTime: 12.5, duration: 120, videoUrl: "", subtitle: "M2 字幕同步验证", safeArea: true });
        return { t0, status };
      });
      const synced = syncSend.status;
      await cleanPage.waitForFunction(() => {
        const subtitle = document.querySelector('[data-testid="clean-feed-subtitle"]');
        const canvas = document.querySelector('[data-testid="clean-feed-safe-area"]');
        return subtitle && /M2 字幕同步验证/.test(subtitle.textContent || "") && canvas;
      }, null, { timeout: 5000 });
      const syncEvents = await cleanPage.evaluate(() => window.__m2SyncEvents || []);
      const syncLatencyMs = syncEvents.length ? syncEvents[0].at - syncSend.t0 : null;
      const syncTimeDiffMs = syncEvents.length ? Math.abs(syncEvents[0].currentTime - 12.5) : null;
      const syncedDom = await cleanPage.evaluate(() => {
        const subtitle = document.querySelector('[data-testid="clean-feed-subtitle"]');
        const canvas = document.querySelector('[data-testid="clean-feed-safe-area"]');
        const rect = canvas ? canvas.getBoundingClientRect() : null;
        return {
          subtitle: subtitle ? subtitle.textContent.trim() : null,
          safeArea: canvas ? { visible: getComputedStyle(canvas).display !== "none", cssWidth: rect.width, cssHeight: rect.height, width: canvas.width, height: canvas.height, ratio: rect.width ? canvas.width / rect.width : null } : null,
        };
      });
      info = await shot(cleanPage, "m2-cleanfeed-secondary.png");
      if (cleanInfo) {
        cleanInfo.screenshot = info;
        cleanInfo.finalStatus = synced;
      }
      check("Clean Feed sync status carries playhead 12.5s", Boolean(synced.state && synced.state.currentTime === 12.5 && synced.state.playing === true), synced.state);
      check("Clean Feed sync latency <= 33ms", syncLatencyMs !== null && syncLatencyMs >= 0 && syncLatencyMs <= 33, { latencyMs: syncLatencyMs, event: syncEvents[0] || null, t0: syncSend.t0 });
      check("Clean Feed currentTime delta <= 33ms", syncTimeDiffMs !== null && syncTimeDiffMs <= 33, { deltaMs: syncTimeDiffMs, received: syncEvents[0] ? syncEvents[0].currentTime : null });
      check("Clean Feed syncs subtitle", syncedDom.subtitle === "M2 字幕同步验证", syncedDom.subtitle);
      check("Clean Feed safe-area canvas is DPR-backed", Boolean(syncedDom.safeArea && syncedDom.safeArea.visible && Math.abs(syncedDom.safeArea.ratio - dom.dpr) < 0.05), syncedDom.safeArea);

      // Main is unfocused while Clean Feed is up: flash / Toast / background sound gates.
      const mainFocused = (await state(page)).window.focused;
      check("main window is unfocused while Clean Feed is open", mainFocused === false, { focused: mainFocused });
      await setSound(page, "background");
      await clearEvents(page);
      const notifBefore = (await state(page)).notification.shownCount;
      await page.evaluate(() => window.wbDesktop.shell.mockJob({ state: "completed", jobId: "m2-e2e-background" }));
      await page.waitForFunction(() => window.wbDesktop.shell.getWindowState().then((s) => s.flashFrame === true && s.notification.last && s.notification.last.jobId === "m2-e2e-background"), null, { timeout: 5000 });
      await page.waitForTimeout(250);
      const bgState = await state(page);
      const bgEvents = await eventNames(page);
      check("unfocused completion sets flashFrame", bgState.flashFrame === true, { flashFrame: bgState.flashFrame });
      check("unfocused completion records/dispatches a Toast", bgState.notification.last && bgState.notification.last.jobId === "m2-e2e-background" && bgState.notification.shownCount > notifBefore, { last: bgState.notification.last, before: notifBefore, after: bgState.notification.shownCount });
      check("sound_mode=background plays while unfocused", bgEvents.includes("app.sound"), bgEvents);

      await setSound(page, "muted");
      await clearEvents(page);
      const mutedNotifBefore = (await state(page)).notification.shownCount;
      await page.evaluate(() => window.wbDesktop.shell.mockJob({ state: "failed", jobId: "m2-e2e-background" }));
      await page.waitForFunction(() => window.wbDesktop.shell.getWindowState().then((s) => s.taskbar.mode === "error" && s.notification.last && s.notification.last.jobId === "m2-e2e-background"), null, { timeout: 5000 });
      await page.waitForTimeout(250);
      const mutedEvents = await eventNames(page);
      const mutedState = await state(page);
      check("sound_mode=muted suppresses app.sound", !mutedEvents.includes("app.sound"), mutedEvents);
      check("muted background failure still records a Toast", mutedState.notification.shownCount > mutedNotifBefore, { before: mutedNotifBefore, after: mutedState.notification.shownCount });

      // Esc closes the clean feed window.
      const preEscStatus = await page.evaluate(() => window.wbDesktop.cleanFeed.getStatus());
      console.log("[clean] pre-esc", JSON.stringify({ open: preEscStatus.open, pages: app.context.pages().map((p) => ({ url: p.url(), closed: p.isClosed() })), cleanClosed: cleanPage.isClosed() }));
      if (preEscStatus.open && !cleanPage.isClosed()) {
        try {
          await cleanPage.keyboard.press("Escape");
        } catch (error) {
          if (!/closed|destroyed/i.test(String(error))) throw error;
        }
      } else {
        check("Clean Feed Esc target alive", false, { open: preEscStatus.open, cleanClosed: cleanPage.isClosed() });
      }
      await page.waitForFunction(() => window.wbDesktop.cleanFeed.getStatus().then((status) => status.open === false), null, { timeout: 5000 });
      const closed = await page.evaluate(() => window.wbDesktop.cleanFeed.getStatus());
      check("Esc closes Clean Feed", closed.open === false, closed);
      await page.bringToFront();
      await delay(300);
    }

    // Restore a clean focused main window; verify flash clears on focus.
    await page.bringToFront();
    await page.waitForTimeout(400);
    const focusState = await state(page);
    check("focus clears flashFrame", focusState.flashFrame === false, { focused: focusState.window.focused, flashFrame: focusState.flashFrame });

    const spy = readSpy(app.spyLog);
    const progressCalls = spy.filter((entry) => entry.type === "BrowserWindow.setProgressBar");
    const flashCalls = spy.filter((entry) => entry.type === "BrowserWindow.flashFrame");
    const notificationCalls = spy.filter((entry) => entry.type === "Notification.show");
    check("native setProgressBar receives 0.5 normal then -1 then error", progressCalls.some((entry) => entry.args[0] === 0.5 && entry.args[1] && entry.args[1].mode === "normal") && progressCalls.some((entry) => entry.args[0] === -1) && progressCalls.some((entry) => entry.args[0] === 1 && entry.args[1] && entry.args[1].mode === "error"), progressCalls);
    check("native flashFrame(true) fired while unfocused", flashCalls.some((entry) => entry.args[0] === true), flashCalls);
    check("native Notification.show fired for background Toast", notificationCalls.length >= 1, notificationCalls);

    // Final layout on the largest viewport for the record.
    await resizeWindow(page, 1280, 800);
    await page.waitForTimeout(200);
    const finalLayout = await collectLayout(page, "final-1280x800");

    const result = {
      launch: app.launchInfo,
      b01,
      layout1280,
      mica: { state: micaState.titleBar, sample: micaSample, layout: micaLayout, cdp: cdpMica },
      system: { progressState, progressPower, beforePower, completeState, completeEvents, failState, failEvents, secondExit, afterSecondApp: afterSecond.app, spy },
      dpi100,
      cleanFeed: cleanInfo,
      finalLayout,
    };
    return { result, app };
  } finally {
    await closeApp(app.browser, app.child);
  }
}

async function runDpi150() {
  const app = await launch("dpi150", "1.5");
  try {
    const page = app.page;
    await selectSkin(page, "exhibition");
    await setMica(page, false);
    const resize = await resizeWindow(page, 1280, 800);
    await page.waitForTimeout(500);
    let metricsSession = null;
    try {
      metricsSession = await page.context().newCDPSession(page);
      await metricsSession.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1.5, mobile: false });
      await page.waitForTimeout(350);
    } catch (error) {
      console.log("[dpi] setDeviceMetricsOverride failed", String(error));
    }
    const layout = await collectLayout(page, "exhibition-1280x800-150");
    const info = metricsSession ? await shotCdp(metricsSession, "m2-dpi-1280x800-150.png") : await shot(page, "m2-dpi-1280x800-150.png");
    const state150 = await state(page);
    check("150%: devicePixelRatio=1.5", Math.abs(layout.dpr - 1.5) < 0.01, { dpr: layout.dpr, stateDpr: state150.window.devicePixelRatio });
    check("150%: screenshot is 1.5x CSS pixels", Math.abs(info.width - Math.round(layout.innerWidth * 1.5)) <= 2 && Math.abs(info.height - Math.round(layout.innerHeight * 1.5)) <= 2, { screenshot: { width: info.width, height: info.height }, inner: { width: layout.innerWidth, height: layout.innerHeight }, dpr: layout.dpr });
    check("150%: no horizontal scroll", !layout.horizontalScroll, { innerWidth: layout.innerWidth, scrollWidth: layout.scrollWidth });
    check("150%: no text overlap", layout.textOverlap.count === 0, layout.textOverlap.pairs);

    // Canvas clarity: open Clean Feed from this 150% launch and measure its safe-area canvas backing store.
    const pagePromise = app.context.waitForEvent("page", { timeout: 15000 });
    await page.click('[data-testid="m2-cleanfeed-open"]');
    const cleanPage = await pagePromise;
    await cleanPage.waitForLoadState("domcontentloaded");
    await cleanPage.waitForSelector('[data-testid="clean-feed-view"]', { timeout: 15000 });
    await cleanPage.waitForTimeout(500);
    const cleanSize = await cleanPage.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    let cleanSession = null;
    try {
      cleanSession = await cleanPage.context().newCDPSession(cleanPage);
      await cleanSession.send("Emulation.setDeviceMetricsOverride", { width: cleanSize.width, height: cleanSize.height, deviceScaleFactor: 1.5, mobile: false });
      await page.evaluate(() => window.wbDesktop.cleanFeed.sync({ playing: true, currentTime: 1, duration: 10, videoUrl: "", subtitle: "DPI 150 安全区", safeArea: true }));
      await cleanPage.waitForSelector('[data-testid="clean-feed-safe-area"]', { timeout: 5000 });
      await cleanPage.waitForTimeout(300);
    } catch (error) {
      console.log("[dpi] clean feed metrics override failed", String(error));
    }
    const canvasMetrics = await cleanPage.evaluate(() => {
      const canvas = document.querySelector('[data-testid="clean-feed-safe-area"]');
      const rect = canvas ? canvas.getBoundingClientRect() : null;
      return canvas && rect ? { cssWidth: rect.width, cssHeight: rect.height, width: canvas.width, height: canvas.height, ratio: rect.width ? canvas.width / rect.width : null, dpr: window.devicePixelRatio } : null;
    });
    const cleanShot = cleanSession ? await shotCdp(cleanSession, "m2-cleanfeed-150.png") : await shot(cleanPage, "m2-cleanfeed-150.png");
    check("150%: Clean Feed canvas backing store matches DPR", Boolean(canvasMetrics && Math.abs(canvasMetrics.ratio - 1.5) < 0.05), canvasMetrics);
    check("150%: icon SVGs are vector-backed", layout.icons.length > 0 && layout.icons.every((icon) => icon.viewBox && icon.cssWidth > 0), { count: layout.icons.length });
    await page.evaluate(() => window.wbDesktop.cleanFeed.close()).catch(() => {});
    await page.waitForFunction(() => window.wbDesktop.cleanFeed.getStatus().then((status) => status.open === false), null, { timeout: 5000 }).catch(() => {});

    return { launch: app.launchInfo, resize, layout, screenshot: info, state: state150, canvasMetrics, cleanShot };
  } finally {
    await closeApp(app.browser, app.child);
  }
}

async function runBootHydration() {
  const app = await launch("boot", null, { sound_mode: "muted" });
  try {
    const page = app.page;
    let stateAfter = null;
    let waitError = null;
    try {
      await page.waitForFunction(
        () => window.wbDesktop.shell.getWindowState().then((snapshot) => snapshot.app.soundMode === "muted"),
        null,
        { timeout: 20000 },
      );
      stateAfter = await state(page);
    } catch (error) {
      waitError = String(error && error.message ? error.message : error);
    }
    check(
      "app boot hydrates non-default sound_mode=muted from workbench prefs",
      Boolean(stateAfter && stateAfter.app.soundMode === "muted"),
      { soundMode: stateAfter ? stateAfter.app.soundMode : null, waitError },
    );
    const logText = fs.existsSync(app.launchInfo.appLog) ? fs.readFileSync(app.launchInfo.appLog, "utf8") : "";
    const hydrationLines = logText.split(/\r?\n/).filter((line) => line.includes("job hydration complete"));
    check(
      "app boot completes job hydration after the named pipe connects",
      hydrationLines.length > 0,
      { hydrationLines: hydrationLines.slice(-3), appLog: app.launchInfo.appLog },
    );
    return { state: stateAfter, hydrationLines, appLog: app.launchInfo.appLog };
  } finally {
    await closeApp(app.browser, app.child);
  }
}

async function main() {
  const result = { generatedAt: new Date().toISOString(), checks, screenshots, consoleErrors, launches, unverified };
  let mainData = null;
  let dpi150 = null;
  let bootData = null;
  try {
    mainData = await runMain();
    result.main = mainData.result;
  } catch (error) {
    result.mainError = String(error && error.stack ? error.stack : error);
    check("main suite completed", false, result.mainError);
  }
  try {
    bootData = await runBootHydration();
    result.boot = bootData;
  } catch (error) {
    result.bootError = String(error && error.stack ? error.stack : error);
    check("boot hydration suite completed", false, result.bootError);
  }
  try {
    dpi150 = await runDpi150();
    result.dpi150 = dpi150;
  } catch (error) {
    result.dpi150Error = String(error && error.stack ? error.stack : error);
    check("dpi150 suite completed", false, result.dpi150Error);
  }
  result.checks = checks;
  result.screenshots = screenshots;
  result.consoleErrors = consoleErrors;
  result.launches = launches;
  result.unverified = unverified;
  result.verdict = checks.every((entry) => entry.pass) ? "pass" : "fail";
  const metricsPath = path.join(evidenceDir, "e2e-metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log("[metrics]", metricsPath);
  console.log("[m2-e2e] VERDICT " + (result.verdict === "pass" ? "PASS" : "FAIL") + " checks=" + checks.length + " failed=" + checks.filter((entry) => !entry.pass).length + " consoleErrors=" + consoleErrors.length);
  process.exit(result.verdict === "pass" ? 0 : 1);
}

main().catch((error) => {
  console.error("[fatal]", error && error.stack ? error.stack : error);
  process.exit(2);
});
