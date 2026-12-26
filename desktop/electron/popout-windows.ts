/**
 * M3 Popout 独立 OS 副窗（三态浮窗的 popout 态）。
 *
 * 职责边界：
 *   - 同一时刻只保留一扇 Popout 窗口；换面板时先关旧窗再开新窗。
 *   - 坐标回笼走 ./platform/bounds（D12 §12.3 单一算法源），本文件不复制算法。
 *   - 主题只透传渲染端算好的 CSS 值（主进程零色值），与 shell-ipc 的 M2 逻辑同族。
 *   - IPC 通道自注册；不塞进 shell-ipc.ts（该文件已 534 行，禁止继续膨胀）。
 */
import { BrowserWindow, ipcMain, screen, type Display } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

import { mt } from "./i18n";
import { clampBoundsToWorkArea, type WorkAreaLike } from "./platform/bounds";
import { normalizeTitleBarTheme, TITLEBAR_HEIGHT } from "./titlebar-theme";
import {
  WB_POPOUT_MIN_HEIGHT,
  WB_POPOUT_MIN_WIDTH,
  type ClampBoundsResult,
  type DisplayInfo,
  normalizePopoutAction,
  type PopoutActionResult,
  type PopoutOpenOptions,
  type PopoutPanelId,
  type PopoutStatus,
  type PopoutSyncState,
  type RectBounds,
  type TitleBarTheme,
} from "../shared/ipc-contract";

export type PopoutLog = (level: "info" | "warn" | "error", message: string) => void;

/** 缺省窗口尺寸：下限之上的一档，仍会被 workArea 压住。 */
const PREFERRED_WIDTH = 720;
const PREFERRED_HEIGHT = 560;

const PANEL_IDS: readonly PopoutPanelId[] = ["jobs", "history", "exportQueue"];

export { normalizePopoutAction };
export const POPOUT_ACTION_CHANNEL = "wb:popout:action";



const EMPTY_BOUNDS: RectBounds = { x: 0, y: 0, width: 0, height: 0 };

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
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

function workAreasFromDisplays(displays: Display[]): WorkAreaLike[] {
  return displays.map(toWorkArea);
}

/** 与 shell-ipc 的显示器投影同形（该模块未导出，故此处保留一份只读投影）。 */
export function listDisplays(): DisplayInfo[] {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map((display: Display, index: number) => ({
    id: display.id,
    label: display.label || mt("display.fallback", { index: index + 1 }),
    primary: display.id === primary.id,
    scaleFactor: display.scaleFactor,
    rotation: display.rotation,
    bounds: { ...display.bounds },
    workArea: { ...display.workArea },
  }));
}

export function normalizePopoutPanelId(input: unknown): PopoutPanelId | null {
  if (typeof input !== "string") return null;
  return (PANEL_IDS as readonly string[]).includes(input) ? (input as PopoutPanelId) : null;
}

/** 坐标必须四个分量齐全、宽高为正；四舍五入后交给 BrowserWindow。 */
export function normalizeRectBounds(input: unknown): RectBounds | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  if (
    !isFiniteNumber(record.x) ||
    !isFiniteNumber(record.y) ||
    !isFiniteNumber(record.width) ||
    !isFiniteNumber(record.height)
  ) {
    return null;
  }
  const width = Math.round(record.width);
  const height = Math.round(record.height);
  if (width <= 0 || height <= 0) return null;
  return { x: Math.round(record.x), y: Math.round(record.y), width, height };
}

/**
 * 收敛 IPC 入参。panel 非法 ⇒ 返回 null（调用方给结构化失败，不抛）。
 * bounds 给了但形状不对 ⇒ 同样 null；theme 非法只丢主题，不阻断开窗。
 */
export function normalizePopoutOpenOptions(input: unknown): PopoutOpenOptions | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const panel = normalizePopoutPanelId(record.panel);
  if (!panel) return null;
  const hasBounds = record.bounds !== undefined && record.bounds !== null;
  const bounds = hasBounds ? normalizeRectBounds(record.bounds) : null;
  if (hasBounds && !bounds) return null;
  const theme = record.theme === undefined || record.theme === null ? null : normalizeTitleBarTheme(record.theme);
  return {
    panel,
    ...(bounds ? { bounds } : {}),
    ...(isFiniteNumber(record.displayId) ? { displayId: Math.trunc(record.displayId) } : {}),
    ...(theme ? { theme } : {}),
  };
}

export function normalizePopoutSyncState(input: unknown): PopoutSyncState | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const panel = normalizePopoutPanelId(record.panel);
  if (!panel) return null;
  const snapshot = record.snapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  return { panel, snapshot: snapshot as PopoutSyncState["snapshot"] };
}

/** 缺省落点：指定显示器（缺省取第一个非主屏）居中的一扇常规尺寸窗。 */
function defaultBounds(displayId: number | undefined, displays: Display[], primary: Display): RectBounds {
  const target =
    (displayId !== undefined ? displays.find((display) => display.id === displayId) : undefined) ??
    displays.find((display) => display.id !== primary.id) ??
    primary;
  const area = target.workArea;
  const width = Math.min(area.width, Math.max(WB_POPOUT_MIN_WIDTH, PREFERRED_WIDTH));
  const height = Math.min(area.height, Math.max(WB_POPOUT_MIN_HEIGHT, PREFERRED_HEIGHT));
  return {
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
    width,
    height,
  };
}

export interface PopoutWindowManagerOptions {
  appRoot: string;
  log: PopoutLog;
  /** 关窗时向主窗渲染层推 wb:popout:closed；缺省时不推。 */
  getMainWindow?: () => BrowserWindow | null;
}

export class PopoutWindowManager {
  private window: BrowserWindow | null = null;
  private panel: PopoutPanelId | null = null;
  private displayId: number | null = null;
  private clamped = false;
  private theme: TitleBarTheme | null = null;
  private lastSync: PopoutSyncState | null = null;
  private readonly appRoot: string;
  private readonly log: PopoutLog;
  private readonly getMainWindow: () => BrowserWindow | null;

  constructor(options: PopoutWindowManagerOptions) {
    this.appRoot = options.appRoot;
    this.log = options.log;
    this.getMainWindow = options.getMainWindow ?? (() => null);
  }

  open(input: unknown): PopoutStatus {
    const options = normalizePopoutOpenOptions(input);
    if (!options) {
      this.log("warn", "popout open rejected: panel must be one of jobs/history/exportQueue");
      return this.getStatus();
    }

    const current = this.window;
    if (current && !current.isDestroyed() && this.panel === options.panel) {
      if (options.theme) this.theme = this.applyThemeToWindow(current, options.theme);
      if (options.bounds || options.displayId !== undefined) {
        this.applyCandidateBounds(options.bounds, options.displayId);
      }
      if (current.isMinimized()) current.restore();
      current.show();
      current.focus();
      return this.getStatus();
    }

    this.closeWindow();

    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const candidate = options.bounds ?? defaultBounds(options.displayId, displays, primary);
    const clamp = clampBoundsToWorkArea(candidate, workAreasFromDisplays(displays), primary.id);
    const theme = options.theme ?? this.theme;

    this.panel = options.panel;
    this.displayId = clamp.displayId;
    this.clamped = clamp.moved;
    this.theme = theme ?? null;
    this.lastSync = null;
    if (clamp.moved) {
      this.log("warn", "popout candidate bounds were off-screen; clamped back to the primary display");
    }

    const win = new BrowserWindow({
      x: clamp.bounds.x,
      y: clamp.bounds.y,
      width: clamp.bounds.width,
      height: clamp.bounds.height,
      minWidth: WB_POPOUT_MIN_WIDTH,
      minHeight: WB_POPOUT_MIN_HEIGHT,
      show: false,
      frame: false,
      titleBarStyle: "hidden",
      titleBarOverlay: { height: TITLEBAR_HEIGHT },
      ...(theme ? { backgroundColor: theme.windowBackground ?? theme.color } : {}),
      autoHideMenuBar: true,
      title: "VideoWorkbench",
      webPreferences: {
        preload: path.join(this.appRoot, "dist-electron", "electron", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
      },
    });
    this.window = win;
    win.setMenu(null);
    if (theme) this.applyThemeToWindow(win, theme);

    win.on("closed", () => {
      // closeWindow() 会先把 this.window 置空：那种情况状态已重置，不重复通知。
      if (this.window !== win) return;
      this.window = null;
      this.panel = null;
      this.displayId = null;
      this.clamped = false;
      this.lastSync = null;
      this.notifyClosed(this.getStatus());
    });

    win.once("ready-to-show", () => {
      if (win.isDestroyed()) return;
      win.show();
      if (this.lastSync) this.pushSync(win, this.lastSync);
    });

    const indexHtml = path.join(this.appRoot, "dist", "index.html");
    if (fs.existsSync(indexHtml)) {
      void win
        .loadFile(indexHtml, { hash: `/popout?panel=${encodeURIComponent(options.panel)}` })
        .catch((error: Error) => {
          this.log("error", `popout load failed: ${error.message}`);
        });
    } else {
      this.log("warn", "popout requested before dist/index.html exists; run npm run build");
    }
    return this.getStatus();
  }

  close(input?: unknown): PopoutStatus {
    const requested = input === undefined || input === null ? null : normalizePopoutPanelId(input);
    if (input !== undefined && input !== null && !requested) {
      this.log("warn", "popout close rejected: panel must be one of jobs/history/exportQueue");
      return this.getStatus();
    }
    if (requested && this.panel && requested !== this.panel) return this.getStatus();
    this.closeWindow();
    const status = this.getStatus();
    this.notifyClosed(status);
    return status;
  }

  sync(input: unknown): PopoutStatus {
    const state = normalizePopoutSyncState(input);
    if (!state) {
      this.log("warn", "popout sync rejected: panel/snapshot invalid");
      return this.getStatus();
    }
    if (state.panel !== this.panel) {
      this.log("warn", `popout sync ignored: panel=${state.panel} current=${this.panel ?? "none"}`);
      return this.getStatus();
    }
    this.lastSync = state;
    const win = this.window;
    if (win && !win.isDestroyed()) this.pushSync(win, state);
    return this.getStatus();
  }

  setTheme(input: unknown): PopoutStatus {
    const theme = normalizeTitleBarTheme(input);
    if (!theme) {
      this.log("warn", "popout theme rejected: color/symbolColor must be a CSS color string");
      return this.getStatus();
    }
    this.theme = theme;
    const win = this.window;
    if (win && !win.isDestroyed()) this.theme = this.applyThemeToWindow(win, theme);
    return this.getStatus();
  }

  getStatus(): PopoutStatus {
    const win = this.window && !this.window.isDestroyed() ? this.window : null;
    return {
      open: Boolean(win),
      panel: win ? this.panel : null,
      bounds: win ? win.getBounds() : null,
      displayId: win ? this.displayId : null,
      clamped: win ? this.clamped : false,
      theme: this.theme,
    };
  }

  /** display-added / removed / metrics-changed 时调用；断屏回笼到主屏可见区。 */
  handleDisplaysChanged(): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const result = clampBoundsToWorkArea(win.getBounds(), workAreasFromDisplays(displays), primary.id);
    this.displayId = result.displayId;
    if (result.moved) {
      win.setBounds(result.bounds);
      this.clamped = true;
      this.log("warn", "popout display disappeared; clamped back to the primary display");
    }
  }

  dispatchActionToMain(input: unknown): PopoutActionResult {
    const action = normalizePopoutAction(input);
    if (!action) {
      this.log("warn", "popout action rejected: unsupported shape");
      return { ok: false };
    }
    const main = this.getMainWindow();
    if (!main || main.isDestroyed()) {
      this.log("warn", "popout action dropped: main window unavailable");
      return { ok: false };
    }
    if (main.isMinimized()) main.restore();
    main.focus();
    main.webContents.send(POPOUT_ACTION_CHANNEL, action);
    return { ok: true };
  }

  dispose(): void {
    this.closeWindow();
  }

  private closeWindow(): void {
    const win = this.window;
    this.window = null;
    this.panel = null;
    this.displayId = null;
    this.clamped = false;
    this.lastSync = null;
    if (win && !win.isDestroyed()) win.close();
  }

  private applyCandidateBounds(bounds: RectBounds | undefined, displayId: number | undefined): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const candidate = bounds ?? defaultBounds(displayId, displays, primary);
    const result = clampBoundsToWorkArea(candidate, workAreasFromDisplays(displays), primary.id);
    win.setBounds(result.bounds);
    this.displayId = result.displayId;
    this.clamped = result.moved;
  }

  private applyThemeToWindow(win: BrowserWindow, theme: TitleBarTheme): TitleBarTheme {
    const height = theme.height ?? TITLEBAR_HEIGHT;
    const applied: TitleBarTheme = { ...theme, height };
    try {
      win.setTitleBarOverlay({ color: theme.color, symbolColor: theme.symbolColor, height });
    } catch (error) {
      this.log("warn", `popout setTitleBarOverlay failed: ${(error as Error).message}`);
    }
    try {
      win.setBackgroundColor(theme.windowBackground ?? theme.color);
    } catch (error) {
      this.log("warn", `popout setBackgroundColor failed: ${(error as Error).message}`);
    }
    try {
      win.setBackgroundMaterial(theme.backgroundMaterial === "mica" ? "mica" : "none");
    } catch (error) {
      this.log("warn", `popout setBackgroundMaterial failed: ${(error as Error).message}`);
    }
    return applied;
  }

  private pushSync(win: BrowserWindow, state: PopoutSyncState): void {
    if (win.isDestroyed() || win.webContents.isLoading()) return;
    win.webContents.send("wb:popout:sync", state);
  }

  private notifyClosed(status: PopoutStatus): void {
    const main = this.getMainWindow();
    if (!main || main.isDestroyed()) return;
    main.webContents.send("wb:popout:closed", status);
  }
}

/** wb:layout:clamp-bounds 的权威计算；非法入参给结构化安全值，不抛。 */
export function clampBoundsFromIpc(input: unknown, log: PopoutLog): ClampBoundsResult {
  const bounds = normalizeRectBounds(input);
  if (!bounds) {
    log("warn", "layout clampBounds rejected: bounds must be {x,y,width>0,height>0}");
    return { bounds: EMPTY_BOUNDS, displayId: -1, moved: false };
  }
  const primary = screen.getPrimaryDisplay();
  return clampBoundsToWorkArea(bounds, workAreasFromDisplays(screen.getAllDisplays()), primary.id);
}

export interface PopoutIpcHost {
  getPopout(): PopoutWindowManager | null;
  log: PopoutLog;
}

let popoutIpcRegistered = false;

function closedPopoutStatus(): PopoutStatus {
  return { open: false, panel: null, bounds: null, displayId: null, clamped: false, theme: null };
}

/**
 * 注册 M3 的 Popout / Layout 通道。与 shell-ipc.ts 的 register() 同一族，
 * 但独立成模块：shell-ipc.ts 已 534 行，禁止继续膨胀。
 */
export function registerPopoutIpc(host: PopoutIpcHost): void {
  if (popoutIpcRegistered) {
    host.log("warn", "registerPopoutIpc called twice; keeping the first registration");
    return;
  }
  popoutIpcRegistered = true;

  const manager = (): PopoutWindowManager | null => host.getPopout();

  ipcMain.handle("wb:popout:open", (_event, input: unknown) => manager()?.open(input) ?? closedPopoutStatus());
  ipcMain.handle("wb:popout:close", (_event, input: unknown) => manager()?.close(input) ?? closedPopoutStatus());
  ipcMain.handle("wb:popout:status", () => manager()?.getStatus() ?? closedPopoutStatus());
  ipcMain.handle("wb:popout:sync", (_event, input: unknown) => manager()?.sync(input) ?? closedPopoutStatus());
  ipcMain.handle(POPOUT_ACTION_CHANNEL, (_event, action: unknown) => {
    return manager()?.dispatchActionToMain(action) ?? { ok: false };
  });
  ipcMain.handle("wb:popout:theme", (_event, input: unknown) => manager()?.setTheme(input) ?? closedPopoutStatus());
  ipcMain.handle("wb:layout:clamp-bounds", (_event, input: unknown) => clampBoundsFromIpc(input, host.log));
  ipcMain.handle("wb:layout:displays", () => listDisplays());
}
