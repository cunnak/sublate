import { BrowserWindow, screen, type Display, type Rectangle } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

import type { CleanFeedOpenOptions, CleanFeedStatus, CleanFeedSyncState } from "../shared/ipc-contract";
import {
  clampBoundsToWorkArea,
  rectsOverlapAtLeast as rectsOverlapAtLeastImpl,
  WB_MIN_VISIBLE_OVERLAP,
  type WorkAreaLike,
} from "./platform/bounds";

export type CleanFeedLog = (level: "info" | "warn" | "error", message: string) => void;

function clampNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function normalizeCleanFeedState(input: unknown): CleanFeedSyncState | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  return {
    playing: Boolean(record.playing),
    currentTime: Math.max(0, clampNumber(record.currentTime, 0)),
    duration: Math.max(0, clampNumber(record.duration, 0)),
    videoUrl: typeof record.videoUrl === "string" ? record.videoUrl : "",
    ...(typeof record.subtitle === "string" || record.subtitle === null ? { subtitle: record.subtitle } : {}),
    ...(typeof record.safeArea === "boolean" ? { safeArea: record.safeArea } : {}),
  };
}

/**
 * D6 / M2-6 兼容薄封装：算法本体在 ./platform/bounds（D12 §12.3 单一算法源）。
 * 对外签名与返回值保持不变，M2 验收脚本与 m2-selftest.cjs 继续按原样调用。
 */
export function rectsOverlapAtLeast(
  a: Rectangle,
  b: Rectangle,
  minimum: number = WB_MIN_VISIBLE_OVERLAP,
): boolean {
  return rectsOverlapAtLeastImpl(a, b, minimum);
}

export interface ClampResult {
  bounds: Rectangle;
  displayId: number;
  moved: boolean;
}

function toWorkArea(display: Display): WorkAreaLike {
  return {
    id: display.id,
    x: display.workArea.x,
    y: display.workArea.y,
    width: display.workArea.width,
    height: display.workArea.height,
  };
}

/**
 * D6 / M2-6 兼容薄封装：恢复坐标前检查与在线显示器 workArea 至少 64×64 交集；
 * 不满足则居中回笼主屏，并把窗口尺寸压进主屏工作区。回笼目标始终是调用方
 * 传入的 primary —— 即使它不在 displays 列表里（正常路径下必然在里面）。
 */
export function clampBoundsToDisplays(
  bounds: Rectangle,
  displays: Display[],
  primary: Display,
): ClampResult {
  const workAreas = displays.map(toWorkArea);
  if (!workAreas.some((area) => area.id === primary.id)) {
    workAreas.unshift(toWorkArea(primary));
  }
  const result = clampBoundsToWorkArea(bounds, workAreas, primary.id);
  return { bounds: result.bounds, displayId: result.displayId, moved: result.moved };
}

export interface CleanFeedManagerOptions {
  appRoot: string;
  log: CleanFeedLog;
}

/**
 * M2-6：唯一 CleanFeedWindow。只显示视频 + 字幕 + 可选安全区；
 * 主窗通过 clean-feed:sync 推送播放状态，本类负责跨屏坐标与断屏回笼。
 */
export class CleanFeedManager {
  private window: BrowserWindow | null = null;
  private displayId: number | null = null;
  private alwaysOnTop = false;
  private safeArea = true;
  private lastState: CleanFeedSyncState | null = null;
  private readonly appRoot: string;
  private readonly log: CleanFeedLog;

  constructor(options: CleanFeedManagerOptions) {
    this.appRoot = options.appRoot;
    this.log = options.log;
  }

  open(options: CleanFeedOpenOptions = {}): CleanFeedStatus {
    if (this.window && !this.window.isDestroyed()) {
      this.alwaysOnTop = Boolean(options.alwaysOnTop ?? this.alwaysOnTop);
      if (typeof options.safeArea === "boolean") this.safeArea = options.safeArea;
      this.window.setAlwaysOnTop(this.alwaysOnTop);
      if (this.window.isMinimized()) this.window.restore();
      this.window.show();
      this.window.focus();
      return this.getStatus();
    }

    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const target =
      (typeof options.displayId === "number" ? displays.find((display) => display.id === options.displayId) : undefined) ??
      displays.find((display) => display.id !== primary.id) ??
      primary;
    this.displayId = target.id;
    this.alwaysOnTop = Boolean(options.alwaysOnTop);
    this.safeArea = options.safeArea ?? true;

    const win = new BrowserWindow({
      x: target.bounds.x,
      y: target.bounds.y,
      width: target.bounds.width,
      height: target.bounds.height,
      show: false,
      frame: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: true,
      skipTaskbar: true,
      alwaysOnTop: this.alwaysOnTop,
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(this.appRoot, "dist-electron", "electron", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    this.window = win;
    win.setMenu(null);

    win.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape") {
        event.preventDefault();
        this.close();
      }
    });
    win.on("closed", () => {
      this.window = null;
      this.displayId = null;
    });
    win.once("ready-to-show", () => {
      if (win.isDestroyed()) return;
      win.setBounds(target.bounds);
      win.setFullScreen(true);
      win.show();
      if (this.lastState) this.sendSync(this.lastState);
    });

    const indexHtml = path.join(this.appRoot, "dist", "index.html");
    if (fs.existsSync(indexHtml)) {
      void win.loadFile(indexHtml, { hash: "/clean-feed" }).catch((error: Error) => {
        this.log("error", `clean feed load failed: ${error.message}`);
      });
    } else {
      this.log("warn", "clean feed requested before dist/index.html exists; run npm run build");
    }
    return this.getStatus();
  }

  close(): CleanFeedStatus {
    const win = this.window;
    this.window = null;
    this.displayId = null;
    if (win && !win.isDestroyed()) win.close();
    return this.getStatus();
  }

  sync(input: unknown): CleanFeedStatus {
    const state = normalizeCleanFeedState(input);
    if (state) {
      this.lastState = state;
      this.sendSync(state);
    }
    return this.getStatus();
  }

  getStatus(): CleanFeedStatus {
    const win = this.window && !this.window.isDestroyed() ? this.window : null;
    return {
      open: Boolean(win),
      displayId: this.displayId,
      alwaysOnTop: this.alwaysOnTop,
      fullscreen: Boolean(win && win.isFullScreen()),
      safeArea: this.safeArea,
      bounds: win ? win.getBounds() : null,
      state: this.lastState,
    };
  }

  /** display-added / removed / metrics-changed 时调用；断屏回笼到主屏可见区。 */
  handleDisplaysChanged(): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const result = clampBoundsToDisplays(win.getBounds(), displays, primary);
    if (result.moved) {
      const wasFullScreen = win.isFullScreen();
      if (wasFullScreen) win.setFullScreen(false);
      win.setBounds(result.bounds);
      this.displayId = result.displayId;
      if (wasFullScreen) win.setFullScreen(true);
      this.log("warn", "clean feed display disappeared; clamped back to the primary display");
    } else {
      this.displayId = result.displayId;
    }
  }

  dispose(): void {
    this.close();
  }

  private sendSync(state: CleanFeedSyncState): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    if (win.webContents.isLoading()) return;
    win.webContents.send("wb:clean-feed:sync", state);
  }
}
