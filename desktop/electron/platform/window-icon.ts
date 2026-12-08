/**
 * Dynamic window / taskbar / desktop shortcut icon synchronization.
 *
 * On Windows 11, Explorer resolves a running app's taskbar icon from the
 * Start Menu shortcut bound to its AppUserModelID (in addition to HWND
 * WM_SETICON and PKEY_AppUserModel_RelaunchIconResource), while Desktop
 * shortcuts read their own .lnk IconLocation. Writing a content-hashed
 * multi-resolution .ico and updating existing shortcuts that target the
 * current packaged executable ensures taskbar, Start Menu, Alt-Tab, and
 * Desktop icons all follow the user's live skin and accent palette.
 *
 * Strictly guarded by `allowShortcutSync` (packaged interactive `app` mode
 * only): smoke tests and `--package-probe` never touch user shortcuts.
 */
import { app, nativeImage, shell, type BrowserWindow, type NativeImage } from "electron";
import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { isWindowsPlatform } from "./fs-actions";

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256] as const;
const MAX_ICON_DATA_URL_LENGTH = 393_216;
const SHORTCUT_SYNC_DEBOUNCE_MS = 320;
const TASKBAR_REENTER_DELAY_MS = 220;
const SHELL_NOTIFY_SETTLE_MS = 140;
const ICON_FILE_PREFIX = "sublate-";
const ICON_FILE_EXT = ".ico";
const SHORTCUT_FILE_NAME = "Sublate.lnk";
const APP_DISPLAY_NAME = "Sublate";

export interface DynamicIconSyncOptions {
  allowShortcutSync: boolean;
  appUserModelId: string;
}

let pendingSyncTimer: ReturnType<typeof setTimeout> | null = null;
let pendingTaskbarRestoreTimer: ReturnType<typeof setTimeout> | null = null;
let pendingShellSettleTimer: ReturnType<typeof setTimeout> | null = null;
let pendingShowCleanup: (() => void) | null = null;
let taskbarSkippedWindow: BrowserWindow | null = null;
let taskbarRestoreIconPath: string | null = null;
let commitGeneration = 0;
let lastAppliedHash = "";

/** Pack multi-resolution PNG frames into a standard 32bpp Windows .ico buffer. */
export function buildIcoFromNativeImage(image: NativeImage): Buffer {
  const frames: Array<{ size: number; png: Buffer }> = [];
  for (const size of ICO_SIZES) {
    const png = image.resize({ width: size, height: size, quality: "best" }).toPNG();
    if (png.length > 0) {
      frames.push({ size, png });
    }
  }
  if (frames.length === 0) {
    return Buffer.alloc(0);
  }

  const headerSize = 6;
  const dirEntrySize = 16;
  const directoryBytes = headerSize + frames.length * dirEntrySize;
  const totalBytes = directoryBytes + frames.reduce((acc, frame) => acc + frame.png.length, 0);
  const out = Buffer.alloc(totalBytes);

  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(frames.length, 4);

  let dataOffset = directoryBytes;
  frames.forEach((frame, index) => {
    const entryOffset = headerSize + index * dirEntrySize;
    const dim = frame.size >= 256 ? 0 : frame.size;
    out.writeUInt8(dim, entryOffset);
    out.writeUInt8(dim, entryOffset + 1);
    out.writeUInt8(0, entryOffset + 2);
    out.writeUInt8(0, entryOffset + 3);
    out.writeUInt16LE(1, entryOffset + 4);
    out.writeUInt16LE(32, entryOffset + 6);
    out.writeUInt32LE(frame.png.length, entryOffset + 8);
    out.writeUInt32LE(dataOffset, entryOffset + 12);
    frame.png.copy(out, dataOffset);
    dataOffset += frame.png.length;
  });

  return out;
}

function normalizeWinPath(candidate: string): string {
  return path.resolve(candidate).toLowerCase();
}

function sameWindowsTarget(a: string, b: string): boolean {
  if (normalizeWinPath(a) === normalizeWinPath(b)) return true;
  try {
    return normalizeWinPath(fs.realpathSync.native(a)) === normalizeWinPath(fs.realpathSync.native(b));
  } catch {
    return false;
  }
}

export function candidateShortcutPaths(): string[] {
  const raw: string[] = [];
  try {
    raw.push(path.join(app.getPath("desktop"), SHORTCUT_FILE_NAME));
  } catch {
    /* ignore unavailable desktop path */
  }
  const publicDir = process.env.PUBLIC?.trim();
  if (publicDir) {
    raw.push(path.join(publicDir, "Desktop", SHORTCUT_FILE_NAME));
  }
  try {
    const appData = app.getPath("appData");
    raw.push(
      path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", SHORTCUT_FILE_NAME),
      path.join(
        appData,
        "Microsoft",
        "Internet Explorer",
        "Quick Launch",
        "User Pinned",
        "TaskBar",
        SHORTCUT_FILE_NAME,
      ),
    );
  } catch {
    /* ignore unavailable appData path */
  }
  const programData = process.env.ProgramData?.trim();
  if (programData) {
    raw.push(path.join(programData, "Microsoft", "Windows", "Start Menu", "Programs", SHORTCUT_FILE_NAME));
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const candidate of raw) {
    const key = normalizeWinPath(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(candidate);
    }
  }
  return deduped;
}

function updateMatchingShortcuts(icoPath: string, appUserModelId: string): string[] {
  const updated: string[] = [];
  for (const lnkPath of candidateShortcutPaths()) {
    try {
      if (!fs.existsSync(lnkPath)) continue;
      const details = shell.readShortcutLink(lnkPath);
      if (!details.target || !sameWindowsTarget(details.target, process.execPath)) {
        continue;
      }
      if (
        details.icon &&
        normalizeWinPath(details.icon) === normalizeWinPath(icoPath) &&
        (details.iconIndex ?? 0) === 0
      ) {
        continue;
      }
      const ok = shell.writeShortcutLink(lnkPath, "update", {
        target: details.target,
        cwd: details.cwd,
        args: details.args,
        description: details.description,
        appUserModelId: details.appUserModelId || appUserModelId,
        ...(details.toastActivatorClsid ? { toastActivatorClsid: details.toastActivatorClsid } : {}),
        icon: icoPath,
        iconIndex: 0,
      });
      if (ok) updated.push(lnkPath);
    } catch {
      /* best-effort per shortcut; never break window icon sync */
    }
  }
  return updated;
}

function clearPendingShowBounce(): void {
  if (pendingShowCleanup) {
    pendingShowCleanup();
    pendingShowCleanup = null;
  }
}

function restoreTaskbarButton(): void {
  if (pendingTaskbarRestoreTimer) {
    clearTimeout(pendingTaskbarRestoreTimer);
    pendingTaskbarRestoreTimer = null;
  }
  const target = taskbarSkippedWindow;
  const restoreIconPath = taskbarRestoreIconPath;
  taskbarSkippedWindow = null;
  taskbarRestoreIconPath = null;
  if (target && !target.isDestroyed()) {
    try {
      target.setSkipTaskbar(false);
      if (restoreIconPath && fs.existsSync(restoreIconPath)) {
        target.setIcon(restoreIconPath);
      }
    } catch {
      /* best-effort restore */
    }
  }
}

/**
 * Force Windows 11 Taskband to drop its cached CTaskBtnGroup icon for the
 * live window and re-read the newly written .ico / shortcut icon without
 * closing or reloading the BrowserWindow.
 */
function bounceTaskbarButton(win: BrowserWindow, icoPath: string, expectedGeneration: number): void {
  if (win.isDestroyed() || win.isMinimized() || expectedGeneration !== commitGeneration) return;
  if (!win.isVisible()) {
    clearPendingShowBounce();
    const onShow = (): void => {
      pendingShowCleanup = null;
      bounceTaskbarButton(win, icoPath, expectedGeneration);
    };
    win.once("show", onShow);
    pendingShowCleanup = () => {
      if (!win.isDestroyed()) {
        win.removeListener("show", onShow);
      }
    };
    return;
  }
  clearPendingShowBounce();
  restoreTaskbarButton();
  try {
    win.setSkipTaskbar(true);
    taskbarSkippedWindow = win;
    taskbarRestoreIconPath = icoPath;
    pendingTaskbarRestoreTimer = setTimeout(() => {
      restoreTaskbarButton();
    }, TASKBAR_REENTER_DELAY_MS);
  } catch {
    restoreTaskbarButton();
  }
}

/**
 * Build PowerShell snippet calling Win32 SHChangeNotify so Explorer invalidates
 * both the modified .lnk items/directories and its association icon cache.
 */
export function buildShellIconNotifyScript(shortcutPaths: readonly string[], icoPath: string): string {
  const itemPaths = Array.from(new Set([...shortcutPaths, icoPath].filter((p) => Boolean(p && p.trim()))));
  const dirPaths = Array.from(
    new Set(shortcutPaths.filter((p) => Boolean(p && p.trim())).map((p) => path.dirname(p))),
  );
  const psString = (value: string): string => `'${value.replace(/'/g, "''")}'`;
  const lines: string[] = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class WbShellNotify {",
    "  [DllImport(\"shell32.dll\")]",
    "  public static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);",
    "  public static void NotifyItem(string p) {",
    "    if (string.IsNullOrEmpty(p)) return;",
    "    IntPtr ptr = Marshal.StringToHGlobalUni(p);",
    "    try { SHChangeNotify(0x00002000, 0x1005, ptr, IntPtr.Zero); } finally { Marshal.FreeHGlobal(ptr); }",
    "  }",
    "  public static void NotifyDir(string p) {",
    "    if (string.IsNullOrEmpty(p)) return;",
    "    IntPtr ptr = Marshal.StringToHGlobalUni(p);",
    "    try { SHChangeNotify(0x00001000, 0x1005, ptr, IntPtr.Zero); } finally { Marshal.FreeHGlobal(ptr); }",
    "  }",
    "  public static void NotifyAssoc() {",
    "    SHChangeNotify(0x08000000, 0x2000, IntPtr.Zero, IntPtr.Zero);",
    "  }",
    "}",
    "'@",
  ];
  for (const item of itemPaths) {
    lines.push(`[WbShellNotify]::NotifyItem(${psString(item)})`);
  }
  for (const dir of dirPaths) {
    lines.push(`[WbShellNotify]::NotifyDir(${psString(dir)})`);
  }
  lines.push("[WbShellNotify]::NotifyAssoc()");
  return lines.join("\n");
}

function notifyWindowsShellIconRefresh(
  updatedShortcutPaths: readonly string[],
  icoPath: string,
  expectedGeneration: number,
  onDone?: () => void,
): void {
  if (pendingShellSettleTimer) {
    clearTimeout(pendingShellSettleTimer);
    pendingShellSettleTimer = null;
  }

  let finished = false;
  const complete = (): void => {
    if (finished || expectedGeneration !== commitGeneration) return;
    finished = true;
    pendingShellSettleTimer = setTimeout(() => {
      pendingShellSettleTimer = null;
      if (expectedGeneration !== commitGeneration) return;
      onDone?.();
    }, SHELL_NOTIFY_SETTLE_MS);
  };

  try {
    const script = buildShellIconNotifyScript(updatedShortcutPaths, icoPath);
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: 5000 },
      () => complete(),
    );
  } catch {
    complete();
  }

  try {
    const systemRoot = process.env.SystemRoot || process.env.windir || "";
    const exe = systemRoot ? path.join(systemRoot, "System32", "ie4uinit.exe") : "ie4uinit.exe";
    execFile(exe, ["-show"], { windowsHide: true, timeout: 4000 }, () => undefined);
  } catch {
    /* best-effort legacy icon cache ping */
  }
}

function pruneStaleThemeIcons(iconDir: string, keepFileName: string): void {
  try {
    for (const entry of fs.readdirSync(iconDir)) {
      if (!entry.startsWith(ICON_FILE_PREFIX) || !entry.endsWith(ICON_FILE_EXT)) continue;
      if (entry === keepFileName) continue;
      try {
        fs.unlinkSync(path.join(iconDir, entry));
      } catch {
        /* Explorer may still hold a transient handle on the previous icon */
      }
    }
  } catch {
    /* best-effort cleanup */
  }
}

function commitWindowsThemeIcon(
  win: BrowserWindow,
  image: NativeImage,
  hash: string,
  appUserModelId: string,
  bounceTaskbar: boolean,
): void {
  if (win.isDestroyed()) return;
  const iconDir = path.join(app.getPath("userData"), "theme-icons");
  const fileName = `${ICON_FILE_PREFIX}${hash}${ICON_FILE_EXT}`;
  const icoPath = path.join(iconDir, fileName);

  try {
    fs.mkdirSync(iconDir, { recursive: true });
    if (!fs.existsSync(icoPath)) {
      const icoBuffer = buildIcoFromNativeImage(image);
      if (icoBuffer.length === 0) return;
      fs.writeFileSync(icoPath, icoBuffer);
    }
  } catch {
    return;
  }

  try {
    win.setIcon(icoPath);
  } catch {
    /* fallback already applied with in-memory image */
  }

  try {
    win.setAppDetails({
      appId: appUserModelId,
      appIconPath: icoPath,
      appIconIndex: 0,
      relaunchCommand: process.execPath,
      relaunchDisplayName: APP_DISPLAY_NAME,
    });
  } catch {
    /* best-effort HWND relaunch icon resource update */
  }

  const generation = ++commitGeneration;
  const updatedShortcuts = updateMatchingShortcuts(icoPath, appUserModelId);
  const shouldBounce = bounceTaskbar || updatedShortcuts.length > 0;
  if (updatedShortcuts.length > 0 || bounceTaskbar) {
    notifyWindowsShellIconRefresh(updatedShortcuts, icoPath, generation, () => {
      if (generation !== commitGeneration) return;
      if (shouldBounce) bounceTaskbarButton(win, icoPath, generation);
      pruneStaleThemeIcons(iconDir, fileName);
    });
  } else {
    pruneStaleThemeIcons(iconDir, fileName);
  }
}

/**
 * Apply a theme-rendered PNG icon to the live BrowserWindow and, in packaged
 * Windows app mode, synchronize the multi-size .ico + matching shortcuts.
 */
export function applyDynamicWindowIcon(
  win: BrowserWindow,
  pngDataUrl: unknown,
  options: DynamicIconSyncOptions,
): { ok: boolean } {
  if (win.isDestroyed()) return { ok: false };
  if (
    typeof pngDataUrl !== "string" ||
    !pngDataUrl.startsWith("data:image/png;base64,") ||
    pngDataUrl.length > MAX_ICON_DATA_URL_LENGTH
  ) {
    return { ok: false };
  }

  try {
    const image = nativeImage.createFromDataURL(pngDataUrl);
    if (image.isEmpty()) return { ok: false };

    // Immediate in-memory window icon update (Alt-Tab / WM_SETICON).
    win.setIcon(image);

    if (!isWindowsPlatform() || !options.allowShortcutSync) {
      return { ok: true };
    }

    const base64Payload = pngDataUrl.slice("data:image/png;base64,".length);
    const hash = crypto.createHash("sha256").update(base64Payload).digest("hex").slice(0, 10);
    if (hash === lastAppliedHash) {
      return { ok: true };
    }

    if (pendingSyncTimer) {
      clearTimeout(pendingSyncTimer);
      pendingSyncTimer = null;
    }

    const isFirstSync = !lastAppliedHash;
    const runCommit = (): void => {
      pendingSyncTimer = null;
      lastAppliedHash = hash;
      commitWindowsThemeIcon(win, image, hash, options.appUserModelId, !isFirstSync);
    };

    // First sync runs immediately on startup; subsequent color-picker changes debounce cleanly.
    if (isFirstSync) {
      runCommit();
    } else {
      pendingSyncTimer = setTimeout(runCommit, SHORTCUT_SYNC_DEBOUNCE_MS);
    }

    return { ok: true };
  } catch {
    return { ok: false };
  }
}

export function disposeDynamicWindowIcon(): void {
  commitGeneration += 1;
  if (pendingSyncTimer) {
    clearTimeout(pendingSyncTimer);
    pendingSyncTimer = null;
  }
  if (pendingShellSettleTimer) {
    clearTimeout(pendingShellSettleTimer);
    pendingShellSettleTimer = null;
  }
  clearPendingShowBounce();
  restoreTaskbarButton();
}
