#!/usr/bin/env node
/**
 * edit-context-menu-ui.mjs —— 真 Electron 窗口验证输入框右键剪切/复制/粘贴/全选。
 * ---------------------------------------------------------------------------
 * 隔离策略（严守 AGENTS.md 第四节）：
 *   - 独立 %TEMP% userDataDir + 隔离 WB_CONFIG，绝不写 ~/.video-workbench 或真 userData；
 *   - 测前保存原系统剪贴板文本并在 finally 中还原；
 *   - 截图落到 %TEMP%（或 --screenshots-dir 参数），不写仓库 docs/screenshots/**。
 *
 * 跑法（在 repo/desktop 下）：
 *   node e2e/post-m6-hotfix/edit-context-menu-ui.mjs --screenshots-dir <dir>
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

function readArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return null;
}

const shotsDir = readArg("--screenshots-dir") || fs.mkdtempSync(path.join(os.tmpdir(), "wb-edit-menu-shots-"));
fs.mkdirSync(shotsDir, { recursive: true });

function makeIsolatedEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-edit-menu-e2e-"));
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
  let previousClipboard = "";
  let clipboardCaptured = false;

  try {
    app = await electron.launch({
      executablePath: electronExe,
      args: [desktop, "--user-data-dir=" + isolated.userDataDir],
      cwd: desktop,
      env,
      timeout: 120000,
    });
    previousClipboard = await app.evaluate(({ clipboard }) => clipboard.readText());
    clipboardCaptured = true;

    const page = await app.firstWindow({ timeout: 60000 });
    page.setDefaultTimeout(20000);
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push({ kind: "console", text: msg.text() });
    });
    page.on("pageerror", (err) => consoleErrors.push({ kind: "pageerror", text: err.message }));

    await page.waitForSelector('[data-testid="wb-workbench"]', { timeout: 60000 });

    // 等开屏片头自然结束或跳过（如有）
    await page.waitForTimeout(1200);

    const captureUrl = page.locator('[data-testid="capture-url"]');
    await captureUrl.waitFor({ state: "visible", timeout: 15000 });

    // 1. 写入初始剪贴板、输入文本、选中前 8 个字符并右键文本区打开编辑菜单
    await app.evaluate(({ clipboard }) => clipboard.writeText("seed-clip"));
    await captureUrl.click();
    await captureUrl.fill("BV1testCopyPaste123");
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="capture-url"]');
      if (el instanceof HTMLInputElement) {
        el.focus();
        el.setSelectionRange(0, 8);
      }
    });
    await captureUrl.click({ button: "right", position: { x: 24, y: 16 } });

    const menu = page.locator('[data-testid="wb-edit-context-menu"]');
    await menu.waitFor({ state: "visible", timeout: 5000 });
    const menuItems = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="wb-edit-context-menu"] [data-menu-item]')].map((el) => ({
        id: el.getAttribute("data-menu-item"),
        label: (el.querySelector(".wb-menu__label")?.textContent ?? "").trim(),
        disabled: el.getAttribute("data-disabled") === "true",
      })),
    );
    check(
      "capture-url input opens edit context menu with 4 items",
      menuItems.length === 4 &&
        menuItems.every((x) => !x.disabled),
      menuItems,
    );

    const shot1 = path.join(shotsDir, "01-input-context-menu.png");
    await page.screenshot({ path: shot1, animations: "disabled" });
    check("screenshot 1 saved", fs.existsSync(shot1) && fs.statSync(shot1).size > 0, shot1);

    // 2. 点击「复制」并核验真实系统剪贴板
    await page.click('[data-testid="wb-edit-context-menu"] [data-menu-item="edit.copy"]');
    await menu.waitFor({ state: "hidden", timeout: 5000 });
    const copiedClip = await app.evaluate(({ clipboard }) => clipboard.readText());
    check("copy puts selected substring into OS clipboard", copiedClip === "BV1testC", copiedClip);

    // 3. 右键「全选」然后右键文本区「剪切」
    await captureUrl.click({ button: "right", position: { x: 24, y: 16 } });
    await menu.waitFor({ state: "visible", timeout: 5000 });
    await page.click('[data-testid="wb-edit-context-menu"] [data-menu-item="edit.selectAll"]');
    await menu.waitFor({ state: "hidden", timeout: 5000 });

    const selAfterAll = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="capture-url"]');
      return el instanceof HTMLInputElement ? [el.selectionStart, el.selectionEnd, el.value.length] : null;
    });
    check("selectAll selects entire input value", Array.isArray(selAfterAll) && selAfterAll[0] === 0 && selAfterAll[1] === selAfterAll[2], selAfterAll);

    await captureUrl.click({ button: "right", position: { x: 24, y: 16 } });
    await menu.waitFor({ state: "visible", timeout: 5000 });
    await page.click('[data-testid="wb-edit-context-menu"] [data-menu-item="edit.cut"]');
    await menu.waitFor({ state: "hidden", timeout: 5000 });

    const valAfterCut = await captureUrl.inputValue();
    const clipAfterCut = await app.evaluate(({ clipboard }) => clipboard.readText());
    check("cut clears React input and updates OS clipboard", valAfterCut === "" && clipAfterCut === "BV1testCopyPaste123", {
      valAfterCut,
      clipAfterCut,
    });

    // 4. 写入剪贴板新内容后右键「粘贴」进 React 受控输入框
    await app.evaluate(({ clipboard }) => clipboard.writeText("https://www.bilibili.com/video/BV1xx411c7mD"));
    await captureUrl.click({ button: "right" });
    await menu.waitFor({ state: "visible", timeout: 5000 });
    await page.click('[data-testid="wb-edit-context-menu"] [data-menu-item="edit.paste"]');
    await menu.waitFor({ state: "hidden", timeout: 5000 });

    const valAfterPaste = await captureUrl.inputValue();
    check(
      "paste inserts clipboard text into React controlled input",
      valAfterPaste === "https://www.bilibili.com/video/BV1xx411c7mD",
      valAfterPaste,
    );

    const shot2 = path.join(shotsDir, "02-after-paste.png");
    await page.screenshot({ path: shot2, animations: "disabled" });
    check("screenshot 2 saved", fs.existsSync(shot2) && fs.statSync(shot2).size > 0, shot2);

    // 5. 在模态弹窗（命令面板 Ctrl+Shift+P）的输入框中右键粘贴，不关闭弹窗
    await page.keyboard.press("Control+Shift+P");
    const paletteInput = page.locator('[data-testid="palette-input"]');
    await paletteInput.waitFor({ state: "visible", timeout: 5000 });
    await app.evaluate(({ clipboard }) => clipboard.writeText("设置"));
    await paletteInput.click({ button: "right" });
    await menu.waitFor({ state: "visible", timeout: 5000 });

    const shot3 = path.join(shotsDir, "03-palette-modal-context-menu.png");
    await page.screenshot({ path: shot3, animations: "disabled" });
    check("screenshot 3 saved", fs.existsSync(shot3) && fs.statSync(shot3).size > 0, shot3);

    await page.click('[data-testid="wb-edit-context-menu"] [data-menu-item="edit.paste"]');
    await menu.waitFor({ state: "hidden", timeout: 5000 });

    const paletteStillOpen = await page.locator('[data-testid="command-palette"]').isVisible();
    const paletteVal = await paletteInput.inputValue();
    check(
      "paste inside modal dialog keeps dialog open and updates input",
      paletteStillOpen && paletteVal === "设置",
      { paletteStillOpen, paletteVal },
    );

    check("zero console/page errors", consoleErrors.length === 0, consoleErrors);
  } finally {
    if (app) {
      if (clipboardCaptured) {
        try {
          await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), previousClipboard);
        } catch {
          /* ignore */
        }
      }
      await app.close().catch(() => undefined);
    }
    try {
      fs.rmSync(isolated.dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const failed = checks.filter((c) => !c.pass);
  console.log(`SUMMARY passed=${checks.length - failed.length} failed=${failed.length}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
