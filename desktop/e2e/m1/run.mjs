import { chromium } from "playwright-core";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const outDir = path.resolve(repo, "docs", "screenshots", "desktop-pro-m1");
const evidenceDir = path.resolve(repo, "desktop", "tests", "evidence", "M1");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeIsolatedConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-m1-e2e-config-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export"]) {
    fs.mkdirSync(path.join(storage, child), { recursive: true });
  }
  const asPosix = (value) => value.replace(/\\/g, "/");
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
  return { dir, configPath };
}

async function waitForDevTools(port, timeoutMs = 60000) {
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

function pngSize(file) {
  const bytes = fs.readFileSync(file);
  if (bytes.length < 24 || bytes.toString("ascii", 1, 4) !== "PNG") return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.length };
}

const metrics = {
  generatedAt: new Date().toISOString(),
  app: { electron: null, chrome: null, configDir: null },
  screenshots: [],
  skins: {},
  systemMapping: null,
  consoleErrors: [],
  verdict: null,
};

const isolated = makeIsolatedConfig();
metrics.app.configDir = isolated.dir;
const port = 9360 + Math.floor(Math.random() * 200);
const env = { ...process.env, WB_CONFIG: isolated.configPath };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electronExe, ["--remote-debugging-port=" + port, desktop], {
  cwd: desktop,
  env,
  stdio: "inherit",
  windowsHide: false,
});
child.on("exit", (code, signal) => console.log("[app] exit", code, signal));

let browser = null;
try {
  const version = await waitForDevTools(port);
  if (!version) throw new Error("Electron DevTools endpoint did not appear");
  metrics.app.electron = version["Browser"] ?? null;
  metrics.app.chrome = version["Chrome"] ?? null;
  console.log("[e2e] electron", metrics.app.electron, "chrome", metrics.app.chrome);
  browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 30000 }));

  page.on("console", (message) => {
    if (message.type() === "error") metrics.consoleErrors.push({ kind: "console", text: message.text() });
  });
  page.on("pageerror", (error) => metrics.consoleErrors.push({ kind: "pageerror", text: error.message }));

  await page.waitForLoadState("domcontentloaded");
  await page.waitForSelector('[data-testid="showcase-view"]', { timeout: 60000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);

  async function shot(name) {
    const file = path.join(outDir, name);
    await page.screenshot({ path: file, animations: "disabled" });
    const info = pngSize(file);
    metrics.screenshots.push({ name, file: path.relative(repo, file).replace(/\\/g, "/"), ...info });
    if (!info) throw new Error("Screenshot missing or not PNG: " + name);
    console.log("[shot]", name, info.width + "x" + info.height, info.bytes + "B");
    return info;
  }

  async function openThemeMenu() {
    await page.click('[data-testid="theme-menu-trigger"]');
    await page.waitForSelector('[data-testid="theme-menu-content"]', { state: "visible", timeout: 5000 });
    await page.waitForTimeout(180);
  }

  async function closeThemeMenu() {
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="theme-menu-content"]');
        if (!el) return true;
        const style = getComputedStyle(el);
        return style.display === "none" || style.visibility === "hidden" || el.getAttribute("data-state") === "closed";
      },
      { timeout: 5000 },
    );
    await page.waitForTimeout(120);
  }

  async function selectSkin(skin) {
    await openThemeMenu();
    await page.click('[data-testid="theme-menu-item-' + skin + '"]');
    await page.waitForFunction(
      (expected) => document.documentElement.dataset.skin === expected,
      skin,
      { timeout: 5000 },
    );
    await closeThemeMenu();
    await page.waitForTimeout(220);
  }

  async function openSelect() {
    await page.click('[data-testid="showcase-select-trigger"]');
    await page.waitForSelector('[data-testid="showcase-select-content"]', { state: "visible", timeout: 5000 });
    await page.waitForTimeout(180);
  }

  async function closeSelect() {
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="showcase-select-content"]');
        if (!el) return true;
        const style = getComputedStyle(el);
        return style.display === "none" || style.visibility === "hidden" || el.getAttribute("data-state") === "closed";
      },
      { timeout: 5000 },
    );
    await page.waitForTimeout(120);
  }

  async function collect(label) {
    return page.evaluate((labelValue) => {
      function parseColor(value) {
        if (!value) return null;
        const text = String(value).trim();
        if (text === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
        if (text.startsWith("#")) {
          const hex = text.slice(1);
          const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
          return {
            r: parseInt(full.slice(0, 2), 16),
            g: parseInt(full.slice(2, 4), 16),
            b: parseInt(full.slice(4, 6), 16),
            a: full.length >= 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
          };
        }
        const match = text.match(/rgba?\(([^)]+)\)/i);
        if (!match) return null;
        const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
        if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return null;
        return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
      }
      function channelToLinear(value) {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      }
      function luminance(color) {
        return 0.2126 * channelToLinear(color.r) + 0.7152 * channelToLinear(color.g) + 0.0722 * channelToLinear(color.b);
      }
      function contrast(a, b) {
        const l1 = luminance(a);
        const l2 = luminance(b);
        const hi = Math.max(l1, l2);
        const lo = Math.min(l1, l2);
        return (hi + 0.05) / (lo + 0.05);
      }
      function composite(src, dst) {
        const outA = src.a + dst.a * (1 - src.a);
        if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
        return {
          r: (src.r * src.a + dst.r * dst.a * (1 - src.a)) / outA,
          g: (src.g * src.a + dst.g * dst.a * (1 - src.a)) / outA,
          b: (src.b * src.a + dst.b * dst.a * (1 - src.a)) / outA,
          a: outA,
        };
      }
      function toHex(color) {
        const hex = (n) => Math.round(n).toString(16).padStart(2, "0");
        return "#" + hex(color.r) + hex(color.g) + hex(color.b);
      }
      function selectorOf(element) {
        if (!element) return "?";
        const parts = [];
        let node = element;
        for (let depth = 0; node && node.nodeType === 1 && depth < 3; depth += 1) {
          let part = node.tagName.toLowerCase();
          if (node.id) {
            part += "#" + node.id;
            parts.unshift(part);
            break;
          }
          const cls = [...node.classList].slice(0, 2);
          if (cls.length) part += "." + cls.join(".");
          parts.unshift(part);
          node = node.parentElement;
        }
        return parts.join(" > ");
      }
      function effectiveBackground(element) {
        const layers = [];
        let node = element;
        while (node) {
          const color = parseColor(getComputedStyle(node).backgroundColor);
          if (color && color.a > 0) layers.push(color);
          node = node.parentElement;
        }
        let background = { r: 255, g: 255, b: 255, a: 1 };
        for (let index = layers.length - 1; index >= 0; index -= 1) background = composite(layers[index], background);
        return background;
      }
      const rootStyle = getComputedStyle(document.documentElement);
      const tokenNames = ["--bg", "--panel", "--panel-2", "--panel-3", "--text", "--text-2", "--muted", "--dim", "--accent"];
      const tokens = {};
      for (const name of tokenNames) tokens[name] = rootStyle.getPropertyValue(name).trim();
      const tokenMatrix = [];
      for (const fgName of ["--text", "--text-2", "--muted", "--dim"]) {
        for (const bgName of ["--bg", "--panel", "--panel-2", "--panel-3"]) {
          const fg = parseColor(tokens[fgName]);
          const bg = parseColor(tokens[bgName]);
          tokenMatrix.push({
            fg: fgName,
            bg: bgName,
            ratio: fg && bg ? Number(contrast(fg, bg).toFixed(2)) : null,
          });
        }
      }

      const textNodes = [];
      const overlapRects = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let textNode = null;
      let textIndex = 0;
      while ((textNode = walker.nextNode())) {
        const text = textNode.textContent ? textNode.textContent.trim() : "";
        if (!text) continue;
        const parent = textNode.parentElement;
        if (!parent) continue;
        const tag = parent.tagName.toLowerCase();
        if (tag === "script" || tag === "style" || tag === "noscript") continue;
        const style = getComputedStyle(parent);
        if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) continue;
        const range = document.createRange();
        range.selectNodeContents(textNode);
        const rects = [...range.getClientRects()].filter((rect) => rect.width > 1 && rect.height > 1);
        if (!rects.length) continue;
        const fg = parseColor(style.color);
        if (!fg) continue;
        const bg = effectiveBackground(parent);
        const ratio = Number(contrast(fg, bg).toFixed(2));
        textNodes.push({
          text: text.slice(0, 48),
          selector: selectorOf(parent),
          color: style.color,
          background: toHex(bg),
          ratio,
          fontSize: style.fontSize,
          fontWeight: style.fontWeight,
        });
        for (const rect of rects) {
          overlapRects.push({
            index: textIndex,
            text: text.slice(0, 24),
            selector: selectorOf(parent),
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          });
        }
        textIndex += 1;
      }

      const overlaps = [];
      for (let i = 0; i < overlapRects.length; i += 1) {
        for (let j = i + 1; j < overlapRects.length; j += 1) {
          const a = overlapRects[i];
          const b = overlapRects[j];
          if (a.index === b.index) continue;
          const left = Math.max(a.x, b.x);
          const right = Math.min(a.x + a.width, b.x + b.width);
          const top = Math.max(a.y, b.y);
          const bottom = Math.min(a.y + a.height, b.y + b.height);
          if (right - left <= 0 || bottom - top <= 0) continue;
          const area = (right - left) * (bottom - top);
          if (area > 4) {
            overlaps.push({
              a: a.text,
              aSelector: a.selector,
              b: b.text,
              bSelector: b.selector,
              area: Number(area.toFixed(1)),
            });
            if (overlaps.length >= 20) break;
          }
        }
        if (overlaps.length >= 20) break;
      }

      const scroll = {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        documentScrollWidth: document.documentElement.scrollWidth,
        documentClientWidth: document.documentElement.clientWidth,
        bodyScrollWidth: document.body.scrollWidth,
        hasHorizontalScroll:
          document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 ||
          document.body.scrollWidth > window.innerWidth + 1,
        verticalScrollHeight: document.documentElement.scrollHeight,
      };

      const fontFaces = [];
      document.fonts.forEach((face) => {
        fontFaces.push({ family: face.family, weight: face.weight, style: face.style, status: face.status });
      });
      const performanceEntries = performance.getEntries().map((entry) => ({
        name: entry.name,
        initiatorType: entry.initiatorType,
        transferSize: entry.transferSize,
        decodedBodySize: entry.decodedBodySize,
      }));
      const fontResources = performanceEntries
        .map((entry) => entry.name)
        .filter((name) => /\.woff2(\?|$)/i.test(name));
      const fontFaceRules = [];
      for (const sheet of document.styleSheets) {
        let rules = [];
        try {
          rules = [...sheet.cssRules];
        } catch {
          continue;
        }
        for (const rule of rules) {
          if (rule instanceof CSSFontFaceRule) {
            fontFaceRules.push({
              family: rule.style.getPropertyValue("font-family"),
              src: rule.style.getPropertyValue("src"),
              weight: rule.style.getPropertyValue("font-weight"),
            });
          }
        }
      }
      const canvas = document.createElement("canvas");
      const context2d = canvas.getContext("2d");
      context2d.font = '16px "Geist"';
      const geistWidth = context2d.measureText("VideoWorkbench").width;
      context2d.font = "16px sans-serif";
      const fallbackWidth = context2d.measureText("VideoWorkbench").width;
      const bodyFont = getComputedStyle(document.body).fontFamily;
      const fonts = {
        checkGeist: document.fonts.check('16px "Geist"'),
        checkMiSans: document.fonts.check('16px "MiSans"'),
        checkGeistMono: document.fonts.check('16px "Geist Mono"'),
        bodyFont,
        bodyFontUsesGeist: /Geist/.test(bodyFont),
        bodyFontUsesMiSans: /MiSans/.test(bodyFont),
        fontFaces,
        fontResources,
        fontFaceRules,
        performanceEntryCount: performanceEntries.length,
        performanceEntries,
        measure: { geistWidth: Number(geistWidth.toFixed(2)), fallbackWidth: Number(fallbackWidth.toFixed(2)), differs: Math.abs(geistWidth - fallbackWidth) > 0.5 },
      };

      return {
        label: labelValue,
        skin: document.documentElement.dataset.skin,
        colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
        tokens,
        tokenMatrix,
        visibleTextCount: textNodes.length,
        contrast: {
          min: textNodes.length ? Math.min(...textNodes.map((item) => item.ratio)) : null,
          below45: textNodes.filter((item) => item.ratio < 4.5).slice(0, 30),
          samples: textNodes.slice(0, 80),
        },
        overlap: { count: overlaps.length, pairs: overlaps },
        scroll,
        fonts,
      };
    }, label);
  }

  const skinNames = ["studio", "ark", "exhibition"];
  for (const skin of skinNames) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await selectSkin(skin);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(250);
    const desktopMetrics = await collect("main-1280x800-" + skin);
    await shot("m1-" + skin + "-1280x800.png");
    await openThemeMenu();
    await shot("m1-" + skin + "-theme-menu-1280x800.png");
    await closeThemeMenu();
    await openSelect();
    await shot("m1-" + skin + "-select-1280x800.png");
    await closeSelect();
    await page.setViewportSize({ width: 1100, height: 720 });
    await page.waitForTimeout(250);
    const compactMetrics = await collect("main-1100x720-" + skin);
    await shot("m1-" + skin + "-1100x720.png");
    metrics.skins[skin] = {
      desktop: desktopMetrics,
      compact: compactMetrics,
      screenshotNames: ["m1-" + skin + "-1280x800.png", "m1-" + skin + "-1100x720.png", "m1-" + skin + "-theme-menu-1280x800.png", "m1-" + skin + "-select-1280x800.png"],
    };
    console.log("[skin]", skin, "desktop min contrast", desktopMetrics.contrast.min, "hscroll", desktopMetrics.scroll.hasHorizontalScroll, "overlap", desktopMetrics.overlap.count);
    console.log("[skin]", skin, "compact min contrast", compactMetrics.contrast.min, "hscroll", compactMetrics.scroll.hasHorizontalScroll, "overlap", compactMetrics.overlap.count);
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  await openThemeMenu();
  await page.click('[data-testid="theme-menu-item-system"]');
  await page.waitForFunction(() => document.documentElement.dataset.skin === "system", null, { timeout: 5000 });
  await closeThemeMenu();
  await page.waitForTimeout(200);
  const readSystemVars = () =>
    page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const names = ["--bg", "--panel", "--panel-2", "--panel-3", "--text", "--text-2", "--muted", "--dim", "--accent"];
      const out = {};
      for (const name of names) out[name] = style.getPropertyValue(name).trim();
      return out;
    });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(150);
  const systemDarkVars = await readSystemVars();
  await shot("m1-system-dark-1280x800.png");
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(150);
  const systemLightVars = await readSystemVars();
  await shot("m1-system-light-1280x800.png");
  const studioVars = metrics.skins.studio.desktop.tokens;
  const exhibitionVars = metrics.skins.exhibition.desktop.tokens;
  const diff = (a, b) => Object.keys(a).filter((key) => a[key] !== b[key]);
  metrics.systemMapping = {
    systemDarkVars,
    systemLightVars,
    studioVars,
    exhibitionVars,
    darkEqualsStudio: diff(systemDarkVars, studioVars).length === 0,
    lightEqualsExhibition: diff(systemLightVars, exhibitionVars).length === 0,
    darkDiffKeys: diff(systemDarkVars, studioVars),
    lightDiffKeys: diff(systemLightVars, exhibitionVars),
  };
  console.log("[system]", JSON.stringify({ dark: metrics.systemMapping.darkEqualsStudio, light: metrics.systemMapping.lightEqualsExhibition }));

  for (const skin of skinNames) {
    const data = metrics.skins[skin];
    const failures = [];
    for (const key of ["desktop", "compact"]) {
      const item = data[key];
      if (item.scroll.hasHorizontalScroll) failures.push(key + ":hscroll");
      if (item.overlap.count > 0) failures.push(key + ":overlap=" + item.overlap.count);
      if (item.contrast.min < 4.5) failures.push(key + ":contrast=" + item.contrast.min);
      if (!item.fonts.checkGeist || !item.fonts.checkMiSans || !item.fonts.bodyFontUsesGeist || !item.fonts.bodyFontUsesMiSans) failures.push(key + ":fonts");
    }
    data.failures = failures;
  }
  metrics.consoleErrorCount = metrics.consoleErrors.length;
  metrics.verdict = {
    allSkinsPass:
      skinNames.every((skin) => metrics.skins[skin].failures.length === 0) &&
      metrics.consoleErrors.length === 0 &&
      metrics.systemMapping.darkEqualsStudio &&
      metrics.systemMapping.lightEqualsExhibition,
    failedSkins: Object.fromEntries(skinNames.map((skin) => [skin, metrics.skins[skin].failures])),
    consoleErrors: metrics.consoleErrors,
  };
  const metricsPath = path.join(evidenceDir, "e2e-metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(metrics, null, 2) + "\n", "utf8");
  console.log("[e2e] metrics written", metricsPath);
  console.log("[e2e] VERDICT", metrics.verdict.allSkinsPass ? "PASS" : "FAIL");
  if (!metrics.verdict.allSkinsPass) process.exitCode = 2;
} finally {
  await closeApp(browser, child);
}
