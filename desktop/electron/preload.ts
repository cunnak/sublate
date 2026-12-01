import { contextBridge, ipcRenderer } from "electron";

import type {
  CleanFeedBridge,
  CleanFeedOpenOptions,
  CleanFeedStatus,
  CleanFeedSyncState,
  DisplayInfo,
  MockJobRequest,
  PowerSaveBridge,
  ShellBridge,
  ShellNotificationRequest,
  ShellWindowState,
  TaskbarProgressMode,
  TitleBarTheme,
} from "../shared/ipc-contract";

export interface WbRpcEvent {
  name: string;
  payload: unknown;
  at: number;
}

function listen<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: unknown, payload: T): void => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const shell: ShellBridge = {
  platform: process.platform as ShellBridge["platform"],
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  setTitleBarTheme: async (theme: TitleBarTheme): Promise<void> => {
    await ipcRenderer.invoke("wb:shell:set-title-bar-theme", theme);
  },
  setTaskbarProgress: (progress: number, mode: TaskbarProgressMode = "normal") =>
    ipcRenderer.invoke("wb:shell:set-taskbar-progress", progress, mode) as Promise<{
      ok: boolean;
      mode: TaskbarProgressMode;
      progress: number;
    }>,
  flashFrame: (flag: boolean) =>
    ipcRenderer.invoke("wb:shell:flash-frame", flag) as Promise<{ ok: boolean; flashing: boolean }>,
  notify: (request: ShellNotificationRequest) =>
    ipcRenderer.invoke("wb:shell:notify", request) as Promise<{
      shown: boolean;
      recorded: boolean;
      supported: boolean;
    }>,
  getWindowState: () => ipcRenderer.invoke("wb:shell:get-window-state") as Promise<ShellWindowState>,
  onWindowFocusChanged: (listener) => listen("wb:window-focus", listener),
  onNativeThemeUpdated: (listener) => listen("wb:native-theme", listener),
  onNotificationClick: (listener) => listen("wb:notification-click", listener),
  getDisplays: () => ipcRenderer.invoke("wb:shell:get-displays") as Promise<DisplayInfo[]>,
  onDisplaysChanged: (listener) => listen("wb:displays-changed", listener),
  mockJob: (request: MockJobRequest) =>
    ipcRenderer.invoke("wb:shell:mock-job", request) as Promise<ShellWindowState>,
  openCleanFeed: (options?: CleanFeedOpenOptions) =>
    ipcRenderer.invoke("wb:clean-feed:open", options ?? {}) as Promise<CleanFeedStatus>,
  closeCleanFeed: () => ipcRenderer.invoke("wb:clean-feed:close") as Promise<CleanFeedStatus>,
  syncCleanFeed: (state: CleanFeedSyncState) =>
    ipcRenderer.invoke("wb:clean-feed:sync", state) as Promise<CleanFeedStatus>,
};

const cleanFeed: CleanFeedBridge = {
  open: (options?: CleanFeedOpenOptions) =>
    ipcRenderer.invoke("wb:clean-feed:open", options ?? {}) as Promise<CleanFeedStatus>,
  close: () => ipcRenderer.invoke("wb:clean-feed:close") as Promise<CleanFeedStatus>,
  sync: (state: CleanFeedSyncState) =>
    ipcRenderer.invoke("wb:clean-feed:sync", state) as Promise<CleanFeedStatus>,
  onSync: (listener) => listen("wb:clean-feed:sync", listener),
  getStatus: () => ipcRenderer.invoke("wb:clean-feed:status") as Promise<CleanFeedStatus>,
};

const powerSave: PowerSaveBridge = {
  getStatus: () =>
    ipcRenderer.invoke("wb:shell:power-save-status") as Promise<import("../shared/ipc-contract").PowerSaveStatus>,
};

const bridge = {
  rpc: (method: string, params?: unknown): Promise<unknown> => ipcRenderer.invoke("wb:rpc", method, params),
  onEvent: (listener: (event: WbRpcEvent) => void): (() => void) => listen("wb:event", listener),
  mediaUrl: (absPath: string): string => `wb-media://local?path=${encodeURIComponent(String(absPath))}`,
  shell,
  cleanFeed,
  powerSave,
};

contextBridge.exposeInMainWorld("wbDesktop", bridge);
