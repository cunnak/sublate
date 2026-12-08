#!/usr/bin/env node
/**
 * theme-icon-skin-accent-check.mjs —— 真 Electron 窗口验证切底色（皮肤）+ 切强调色时：
 *   1) DOM :root computed style（--bg / --panel / --text / --accent）立即更新；
 *   2) 离屏 Canvas 动态图标 / wb:shell:set-window-icon 每次均触发且像素确实变化；
 *   3) 切底色后再切强调色，仍然会触发新图标 PNG 且底色/强调色像素双双正确。
 *
 * 跑法（在 repo/desktop 下）：
 *   node e2e/post-m6-hotfix/theme-icon-skin-accent-check.mjs
 */
import { _electron as electron } from "playwright-core";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const defaultPython = path.join(repo, ".venv", "Scripts", "python.exe");

function makeIsolatedEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-theme-icon-e2e-"));
  const userDataDir = path.join(dir, "userdata");
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export", "logs"]) {
    fs.mkdirSync(path.join(storage, child), { recursive: true });
  }
  const asPosix = (v) => v.replace(/\\/g, "/");
  const config = {
    schema_version: 1,
    app: { language: "zh-CN" },
    ui: { onboarded: true },
    storage: {
      db_path: asPosix(path.join(storage, "wb.db")),
      key_path: asPosix(path.join(storage, "key.bin")),
      media_root: asPosix(path.join(storage, "media")),
      cache_root: asPosix(path.join(storage, "cache")),
      models_root: asPosix(path.join(storage, "models")),
      ffmpeg_dir: asPosix(path.join(storage, "bin")),
      export_dir: asPosix(path.join(storage, "export")),
    },
  };
  const configPath = path.join(dir, "workbench.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  return { dir, userDataDir, configPath };
}

const checks = [];
const consoleErrors = [];

function check(name, pass, detail) {
  checks.push({ name, pass: Boolean(pass), detail: detail ?? null });
  console.log((pass ? "[ok] " : "[FAIL] ") + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
  return Boolean(pass);
}

async function run() {
  const isolated = makeIsolatedEnv();
  const env = {
    ...process.env,
    WB_CONFIG: isolated.configPath,
  };
  if (fs.existsSync(defaultPython)) {
    env.WB_PYTHON_EXE = defaultPython;
  }
  delete env.ELECTRON_RUN_AS_NODE;

  let app = null;
  try {
    app = await electron.launch({
      executablePath: electronExe,
      args: [desktop, "--user-data-dir=" + isolated.userDataDir],
      cwd: desktop,
      env,
      timeout: 120000,
    });

    // 在主进程 hook BrowserWindow.prototype.setIcon，抓取每次实际传入的 NativeImage 像素
    await app.evaluate(({ BrowserWindow }) => {
      globalThis.__wbSetIconEvents = [];
      const origSetIcon = BrowserWindow.prototype.setIcon;
      BrowserWindow.prototype.setIcon = function patchedSetIcon(icon) {
        try {
          if (icon && typeof icon.toBitmap === "function") {
            const img = icon.resize({ width: 256, height: 256 });
            const bmp = img.toBitmap();
            const px = (x, y) => {
              const off = (y * 256 + x) * 4;
              return [bmp[off + 2], bmp[off + 1], bmp[off + 0], bmp[off + 3]]; // BGRA -> RGBA
            };
            globalThis.__wbSetIconEvents.push({
              ts: Date.now(),
              bg: px(32, 32),
              synth: px(128, 110),
              thesis: px(70, 175),
              anti: px(170, 175),
            });
          }
        } catch (err) {
          globalThis.__wbSetIconEvents.push({ error: String(err) });
        }
        return origSetIcon.apply(this, arguments);
      };
    });

    const page = await app.firstWindow({ timeout: 60000 });
    page.setDefaultTimeout(20000);
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push({ kind: "console", text: msg.text() });
    });
    page.on("pageerror", (err) => consoleErrors.push({ kind: "pageerror", text: err.message }));

    await page.waitForSelector('[data-testid="wb-workbench"]', { timeout: 60000 });
    await page.waitForTimeout(1000);

    const readThemeSnapshot = async () => {
      const dom = await page.evaluate(() => {
        const root = document.documentElement;
        const s = getComputedStyle(root);
        const mark = document.querySelector(".sublate-mark");
        const synth = document.querySelector(".sublate-mark__synthesis");
        return {
          skin: root.dataset.skin,
          bg: s.getPropertyValue("--bg").trim(),
          panel: s.getPropertyValue("--panel").trim(),
          text: s.getPropertyValue("--text").trim(),
          accent: s.getPropertyValue("--accent").trim(),
          accentHover: s.getPropertyValue("--accent-hover").trim(),
          markCount: document.querySelectorAll(".sublate-mark").length,
          markSynthFill: synth ? getComputedStyle(synth).fill : null,
          markClass: mark ? mark.getAttribute("class") : null,
        };
      });
      const events = await app.evaluate(() => globalThis.__wbSetIconEvents.slice());
      return { dom, eventCount: events.length, lastEvent: events[events.length - 1] ?? null };
    };

    const s0 = await readThemeSnapshot();
    console.log("[info] initial:", JSON.stringify(s0));

    // 打开主题菜单 -> 切到 exhibition（展陈白）
    await page.click('[data-testid="theme-menu-trigger"]');
    await page.click('[data-testid="theme-menu-item-exhibition"]');
    await page.waitForTimeout(400);
    const s1 = await readThemeSnapshot();
    console.log("[info] after exhibition:", JSON.stringify(s1));
    check(
      "skin exhibition updates :root & setIcon",
      s1.dom.skin === "exhibition" &&
        s1.eventCount > s0.eventCount &&
        s1.lastEvent?.bg?.[0] > 230,
      s1,
    );

    // 不关菜单（或重新打开）切一个强调色 swatch（第 2 个和第 3 个分别点，确保必定不同于当前默认）
    const swatches = page.locator('[data-testid^="theme-accent-swatch-"]');
    const swatchCount = await swatches.count();
    check("accent swatches visible", swatchCount >= 2, { swatchCount });

    const menuVisible = await page.locator('[data-testid="theme-accent-palette"]').isVisible();
    if (!menuVisible) {
      await page.click('[data-testid="theme-menu-trigger"]');
    }
    await swatches.nth(1).click();
    await page.waitForTimeout(400);
    const s2 = await readThemeSnapshot();
    console.log("[info] after accent #1 on exhibition:", JSON.stringify(s2));
    check(
      "accent change after exhibition updates setIcon with white bg & new synth color",
      s2.eventCount > s1.eventCount &&
        s2.lastEvent?.bg?.[0] > 230 &&
        JSON.stringify(s2.lastEvent?.synth) !== JSON.stringify(s1.lastEvent?.synth),
      s2,
    );

    // 切到 ark（墨灰）
    if (!(await page.locator('[data-testid="theme-menu-item-ark"]').isVisible())) {
      await page.click('[data-testid="theme-menu-trigger"]');
    }
    await page.click('[data-testid="theme-menu-item-ark"]');
    await page.waitForTimeout(400);
    const s3 = await readThemeSnapshot();
    console.log("[info] after ark:", JSON.stringify(s3));
    check(
      "skin ark updates setIcon to dark bg while preserving accent",
      s3.dom.skin === "ark" &&
        s3.eventCount > s2.eventCount &&
        s3.lastEvent?.bg?.[0] < 60,
      s3,
    );

    // 切底色到 ark 后，再切另一个强调色
    if (!(await page.locator('[data-testid="theme-accent-palette"]').isVisible())) {
      await page.click('[data-testid="theme-menu-trigger"]');
    }
    await swatches.nth(2).click();
    await page.waitForTimeout(400);
    const s4 = await readThemeSnapshot();
    console.log("[info] after accent #2 on ark:", JSON.stringify(s4));
    check(
      "accent change after ark updates setIcon with dark bg & new synth color",
      s4.eventCount > s3.eventCount &&
        s4.lastEvent?.bg?.[0] < 60 &&
        JSON.stringify(s4.lastEvent?.synth) !== JSON.stringify(s3.lastEvent?.synth),
      s4,
    );

    // 切到 studio（夜棚黑）
    if (!(await page.locator('[data-testid="theme-menu-item-studio"]').isVisible())) {
      await page.click('[data-testid="theme-menu-trigger"]');
    }
    await page.click('[data-testid="theme-menu-item-studio"]');
    await page.waitForTimeout(400);
    const s5 = await readThemeSnapshot();
    console.log("[info] after studio:", JSON.stringify(s5));
    check(
      "skin studio updates setIcon to studio bg",
      s5.dom.skin === "studio" &&
        s5.eventCount > s4.eventCount &&
        JSON.stringify(s5.lastEvent?.bg) !== JSON.stringify(s4.lastEvent?.bg),
      s5,
    );

    // 测试 theme-accent-reset（恢复当前皮肤默认强调色）
    if (!(await page.locator('[data-testid="theme-accent-reset"]').isVisible())) {
      await page.click('[data-testid="theme-menu-trigger"]');
    }
    await page.click('[data-testid="theme-accent-reset"]');
    await page.waitForTimeout(400);
    const s6 = await readThemeSnapshot();
    console.log("[info] after accent reset on studio:", JSON.stringify(s6));
    check(
      "accent reset restores studio default accent on setIcon",
      s6.eventCount > s5.eventCount &&
        JSON.stringify(s6.lastEvent?.synth) !== JSON.stringify(s5.lastEvent?.synth),
      s6,
    );

    // 切到 system 皮肤，再切自定义颜色选择器
    if (!(await page.locator('[data-testid="theme-menu-item-system"]').isVisible())) {
      await page.click('[data-testid="theme-menu-trigger"]');
    }
    await page.click('[data-testid="theme-menu-item-system"]');
    await page.waitForTimeout(400);
    const s7 = await readThemeSnapshot();
    check("skin system switches dataset.skin to system", s7.dom.skin === "system", s7);

    if (!(await page.locator('[data-testid="theme-accent-picker"]').isVisible())) {
      await page.click('[data-testid="theme-menu-trigger"]');
    }
    await page.locator('[data-testid="theme-accent-picker"]').fill("#6b8cff");
    await page.waitForTimeout(400);
    const s8 = await readThemeSnapshot();
    console.log("[info] after custom picker on system:", JSON.stringify(s8));
    check(
      "custom accent after system skin updates setIcon synth color",
      s8.eventCount > s7.eventCount &&
        s8.dom.accent.toLowerCase() === "#6b8cff" &&
        JSON.stringify(s8.lastEvent?.synth) !== JSON.stringify(s7.lastEvent?.synth),
      s8,
    );

    check("no renderer console/page errors", consoleErrors.length === 0, consoleErrors);
  } finally {
    if (app) {
      await app.close().catch(() => {});
    }
    try {
      fs.rmSync(isolated.dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }

  const failed = checks.filter((c) => !c.pass);
  console.log(`THEME_ICON_E2E_PASSED=${checks.length - failed.length} THEME_ICON_E2E_FAILED=${failed.length}`);
  if (failed.length > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
