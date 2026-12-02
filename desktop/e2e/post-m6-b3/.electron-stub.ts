/**
 * e2e/post-m6-b3/.electron-stub.ts —— 仅用于 unit-checks 的 vite alias。
 * shell-ipc.ts 在模块顶层 import electron；Node 侧无法加载真实 Electron 命名导出。
 * 这里给出导入期安全的空实现，让 allowMediaPathsFromRpc 这类纯函数可以在 Node 里被单测。
 * 不参与产品构建，也不改变任何产品行为。
 */
export const app = {
  getPath: (): string => "",
  getName: (): string => "videoworkbench-e2e",
  getVersion: (): string => "0.0.0",
  isPackaged: false,
  on: (): void => undefined,
  once: (): void => undefined,
  quit: (): void => undefined,
  whenReady: async (): Promise<void> => undefined,
  requestSingleInstanceLock: (): boolean => true,
  releaseSingleInstanceLock: (): void => undefined,
};

export class BrowserWindow {
  static getAllWindows(): BrowserWindow[] {
    return [];
  }
  static fromWebContents(): BrowserWindow | null {
    return null;
  }
  webContents = { send: (): void => undefined, on: (): void => undefined, openDevTools: (): void => undefined };
  isDestroyed(): boolean {
    return true;
  }
  isMinimized(): boolean {
    return false;
  }
  isVisible(): boolean {
    return false;
  }
  isFocused(): boolean {
    return false;
  }
  on(): void {
    return undefined;
  }
  once(): void {
    return undefined;
  }
  show(): void {
    return undefined;
  }
  focus(): void {
    return undefined;
  }
  setProgressBar(): void {
    return undefined;
  }
  flashFrame(): void {
    return undefined;
  }
  setTitleBarOverlay(): void {
    return undefined;
  }
  setBackgroundColor(): void {
    return undefined;
  }
  setMenuBarVisibility(): void {
    return undefined;
  }
}

export class Notification {
  static isSupported(): boolean {
    return false;
  }
  show(): void {
    return undefined;
  }
  on(): void {
    return undefined;
  }
}

export const ipcMain = {
  handle: (): void => undefined,
  on: (): void => undefined,
  removeHandler: (): void => undefined,
};

export const nativeTheme = {
  shouldUseDarkColors: false,
  themeSource: "system",
  on: (): void => undefined,
};

export const screen = {
  getAllDisplays: (): unknown[] => [],
  getPrimaryDisplay: (): Record<string, unknown> => ({ workAreaSize: { width: 1920, height: 1080 }, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
  on: (): void => undefined,
};

export const session = {
  defaultSession: {
    fetch: async (): Promise<unknown> => ({ status: 200, headers: new Map() }),
    webRequest: { onHeadersReceived: (): void => undefined },
  },
};

export const protocol = {
  handle: (): void => undefined,
  registerSchemesAsPrivileged: (): void => undefined,
};

export const clipboard = {
  writeText: (): void => undefined,
  readText: (): string => "",
};

export const shell = {
  openExternal: async (): Promise<void> => undefined,
  showItemInFolder: (): void => undefined,
  openPath: async (): Promise<string> => "",
};

export const dialog = {
  showOpenDialog: async (): Promise<{ canceled: boolean; filePaths: string[] }> => ({ canceled: true, filePaths: [] }),
  showSaveDialog: async (): Promise<{ canceled: boolean; filePath: string }> => ({ canceled: true, filePath: "" }),
};

export const Menu = {
  buildFromTemplate: (): Record<string, unknown> => ({}),
  setApplicationMenu: (): void => undefined,
};

export const nativeImage = {
  createFromPath: (): Record<string, unknown> => ({}),
};

export default { app, BrowserWindow, Notification, ipcMain, nativeTheme, screen, session, protocol, clipboard, shell, dialog, Menu, nativeImage };
