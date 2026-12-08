#!/usr/bin/env node
/**
 * window-icon-sync-check.mjs —— 真 Electron 进程验证动态图标与快捷方式/Shell 刷新链路。
 * ---------------------------------------------------------------------------
 * 隔离策略：
 *   - 使用独立 %TEMP% 目录重定向 app.getPath("userData" / "desktop" / "appData")，
 *     绝不触碰用户真实的桌面、开始菜单、任务栏固定快捷方式或 ~/.video-workbench。
 *   - 直接在真 Electron 主进程中加载编译产物 `dist-electron/electron/platform/window-icon.js`，
 *     验证：
 *       1) buildShellIconNotifyScript 输出含 SHCNE_UPDATEITEM / SHCNE_UPDATEDIR / SHCNE_ASSOCCHANGED；
 *       2) 首帧尚未 show() 时写入新颜色图标，show() 后仍正确调度/执行同步且 3 处 .lnk 全部更新并保留 AUMID/CLSID；
 *       3) 切色后防抖落盘新 .ico、3 处 .lnk 更新、旧 .ico 被清理、setSkipTaskbar 成对还原。
 *
 * 跑法（在 repo/desktop 下，需先 npm run build:electron）：
 *   node e2e/post-m6-hotfix/window-icon-sync-check.mjs
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const windowIconJs = path.join(desktop, "dist-electron", "electron", "platform", "window-icon.js");

if (!fs.existsSync(windowIconJs)) {
  console.error("Missing compiled dist-electron/electron/platform/window-icon.js; run npm run build:electron first.");
  process.exit(2);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wb-icon-sync-test-"));
const harnessFile = path.join(tempRoot, "electron-harness.cjs");

const HARNESS = `
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, nativeImage, shell } = require("electron");

const root = process.env.WB_ICON_TEST_ROOT;
const userDataDir = path.join(root, "userData");
const desktopDir = path.join(root, "Desktop");
const appDataDir = path.join(root, "AppData");
const startMenuDir = path.join(appDataDir, "Microsoft", "Windows", "Start Menu", "Programs");
const taskBarDir = path.join(appDataDir, "Microsoft", "Internet Explorer", "Quick Launch", "User Pinned", "TaskBar");

for (const d of [userDataDir, desktopDir, startMenuDir, taskBarDir]) {
  fs.mkdirSync(d, { recursive: true });
}

app.setPath("userData", userDataDir);
app.setPath("desktop", desktopDir);
app.setPath("appData", appDataDir);
app.setAppUserModelId("com.videoworkbench.testicon");

const {
  applyDynamicWindowIcon,
  buildIcoFromNativeImage,
  buildShellIconNotifyScript,
  candidateShortcutPaths,
  disposeDynamicWindowIcon,
} = require(${JSON.stringify(windowIconJs)});

function makePngDataUrl(r, g, b) {
  const size = 64;
  const buf = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    buf[i * 4 + 0] = b;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = r;
    buf[i * 4 + 3] = 255;
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size }).toDataURL();
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run() {
  const checks = [];
  const check = (name, fn) => {
    fn();
    checks.push(name);
    console.log("[ok] " + name);
  };

  const oldIco = path.join(root, "old-installer.ico");
  const imgOld = nativeImage.createFromDataURL(makePngDataUrl(120, 120, 120));
  const icoOld = buildIcoFromNativeImage(imgOld);
  fs.writeFileSync(oldIco, icoOld);

  check("buildIcoFromNativeImage outputs valid 7-frame 32bpp ICO", () => {
    assert.equal(icoOld.readUInt16LE(0), 0);
    assert.equal(icoOld.readUInt16LE(2), 1);
    assert.equal(icoOld.readUInt16LE(4), 7);
  });

  const desktopLnk = path.join(desktopDir, "Sublate.lnk");
  const startMenuLnk = path.join(startMenuDir, "Sublate.lnk");
  const taskBarLnk = path.join(taskBarDir, "Sublate.lnk");
  const clsid = "{A9E1699A-5FAD-40A4-B46F-A5654E8A1FC2}";

  assert.equal(shell.writeShortcutLink(desktopLnk, "create", {
    target: process.execPath,
    description: "Sublate Desktop",
    appUserModelId: "com.videoworkbench.desktop",
    icon: oldIco,
    iconIndex: 0,
  }), true);
  assert.equal(shell.writeShortcutLink(startMenuLnk, "create", {
    target: process.execPath,
    description: "Sublate Start",
    appUserModelId: "com.videoworkbench.desktop",
    toastActivatorClsid: clsid,
    icon: oldIco,
    iconIndex: 0,
  }), true);
  assert.equal(shell.writeShortcutLink(taskBarLnk, "create", {
    target: process.execPath,
    description: "Sublate TaskBar",
    appUserModelId: "com.videoworkbench.desktop",
    toastActivatorClsid: clsid,
    icon: oldIco,
    iconIndex: 0,
  }), true);

  check("candidateShortcutPaths includes redirected Desktop/StartMenu/TaskBar", () => {
    const candidates = candidateShortcutPaths().map((p) => p.toLowerCase());
    assert.ok(candidates.includes(desktopLnk.toLowerCase()));
    assert.ok(candidates.includes(startMenuLnk.toLowerCase()));
    assert.ok(candidates.includes(taskBarLnk.toLowerCase()));
  });

  check("buildShellIconNotifyScript generates SHChangeNotify with escaped apostrophe", () => {
    const script = buildShellIconNotifyScript([desktopLnk, "C:\\\\Users\\\\O'Neil\\\\Desktop\\\\Sublate.lnk"], oldIco);
    assert.ok(script.includes("SHChangeNotify"));
    assert.ok(script.includes("0x00002000"));
    assert.ok(script.includes("0x00001000"));
    assert.ok(script.includes("0x1005"));
    assert.ok(script.includes("0x08000000"));
    assert.ok(script.includes("O''Neil"));
  });

  const win = new BrowserWindow({ width: 320, height: 240, show: false });
  const skipCalls = [];
  const origSetSkipTaskbar = win.setSkipTaskbar.bind(win);
  win.setSkipTaskbar = (flag) => {
    skipCalls.push(Boolean(flag));
    return origSetSkipTaskbar(flag);
  };

  // First sync BEFORE win.show(): shortcut differs from oldIco, so bounce waits for show()
  const dataUrl1 = makePngDataUrl(91, 155, 213);
  const res1 = applyDynamicWindowIcon(win, dataUrl1, {
    allowShortcutSync: true,
    appUserModelId: "com.videoworkbench.desktop",
  });
  assert.equal(res1.ok, true);

  await delay(900);
  win.show();
  await delay(500);

  const iconDir = path.join(userDataDir, "theme-icons");
  const files1 = fs.readdirSync(iconDir);
  check("startup sync creates theme ico and updates all 3 shortcuts while preserving CLSID", () => {
    assert.equal(files1.length, 1);
    const icoPath1 = path.join(iconDir, files1[0]);
    for (const lnk of [desktopLnk, startMenuLnk, taskBarLnk]) {
      const d = shell.readShortcutLink(lnk);
      assert.equal(d.icon.toLowerCase(), icoPath1.toLowerCase(), "icon mismatch on " + lnk);
      assert.equal(d.iconIndex, 0);
      assert.equal(d.appUserModelId, "com.videoworkbench.desktop");
    }
    assert.equal(shell.readShortcutLink(startMenuLnk).toastActivatorClsid, clsid);
    assert.equal(shell.readShortcutLink(taskBarLnk).toastActivatorClsid, clsid);
  });

  check("startup shortcut update bounced taskbar once visible and restored false", () => {
    assert.deepEqual(skipCalls, [true, false]);
  });

  // Live accent switch while visible
  const dataUrl2 = makePngDataUrl(220, 62, 66);
  const res2 = applyDynamicWindowIcon(win, dataUrl2, {
    allowShortcutSync: true,
    appUserModelId: "com.videoworkbench.desktop",
  });
  assert.equal(res2.ok, true);

  await delay(1400);

  const files2 = fs.readdirSync(iconDir);
  check("live accent switch creates new ico, updates all 3 shortcuts, prunes stale ico", () => {
    assert.equal(files2.length, 1);
    assert.notEqual(files2[0], files1[0]);
    const icoPath2 = path.join(iconDir, files2[0]);
    for (const lnk of [desktopLnk, startMenuLnk, taskBarLnk]) {
      const d = shell.readShortcutLink(lnk);
      assert.equal(d.icon.toLowerCase(), icoPath2.toLowerCase(), "updated icon mismatch on " + lnk);
    }
  });

  check("live accent switch bounced taskbar cleanly [true, false]", () => {
    assert.deepEqual(skipCalls, [true, false, true, false]);
  });

  // Rapid skin -> accent back-to-back updates (~450ms apart) must NOT prune the newer .ico
  const dataUrl3 = makePngDataUrl(247, 247, 245);
  const dataUrl4 = makePngDataUrl(107, 140, 255);
  assert.equal(applyDynamicWindowIcon(win, dataUrl3, {
    allowShortcutSync: true,
    appUserModelId: "com.videoworkbench.desktop",
  }).ok, true);
  await delay(450);
  assert.equal(applyDynamicWindowIcon(win, dataUrl4, {
    allowShortcutSync: true,
    appUserModelId: "com.videoworkbench.desktop",
  }).ok, true);

  await delay(2000);
  const files3 = fs.readdirSync(iconDir);
  check("rapid consecutive skin+accent commits keep only latest ico and update shortcuts", () => {
    assert.equal(files3.length, 1);
    const icoPath4 = path.join(iconDir, files3[0]);
    for (const lnk of [desktopLnk, startMenuLnk, taskBarLnk]) {
      const d = shell.readShortcutLink(lnk);
      assert.equal(d.icon.toLowerCase(), icoPath4.toLowerCase(), "final shortcut icon mismatch on " + lnk);
    }
    assert.equal(skipCalls[skipCalls.length - 1], false);
  });

  disposeDynamicWindowIcon();
  win.destroy();
  console.log("WINDOW_ICON_SYNC_PASSED=" + checks.length);
  app.exit(0);
}

app.whenReady().then(() => {
  run().catch((err) => {
    console.error(err);
    app.exit(1);
  });
});
`;

fs.writeFileSync(harnessFile, HARNESS, "utf8");

try {
  const env = {
    ...process.env,
    WB_ICON_TEST_ROOT: tempRoot,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(electronExe, [harnessFile], { env, stdio: "inherit", timeout: 30000 });
} finally {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
