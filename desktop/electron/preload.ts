import { contextBridge, ipcRenderer, webUtils } from "electron";

import type {
  ClampBoundsResult,
  CleanFeedBridge,
  CleanFeedOpenOptions,
  CleanFeedStatus,
  CleanFeedSyncState,
  DisplayInfo,
  LayoutBridge,
  MockJobRequest,
  PopoutBridge,
  PopoutOpenOptions,
  PopoutPanelId,
  PopoutStatus,
  PopoutSyncState,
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
  // M4 / D14 §14.2：OS 平台动作。四个成员在契约里都是 optional 的补充能力，
  // 旧 preload 取不到即静默降级，不影响上面任何既有字段。
  revealInFileManager: (absPath: string) =>
    ipcRenderer.invoke("wb:shell:reveal-in-file-manager", absPath) as Promise<{ ok: boolean }>,
  openPath: (absPath: string) =>
    ipcRenderer.invoke("wb:shell:open-path", absPath) as Promise<{ ok: boolean; error?: string }>,
  copyText: (text: string) =>
    ipcRenderer.invoke("wb:shell:copy-text", text) as Promise<{ ok: boolean }>,
  // 拖拽路径桥：webUtils 在 preload 内可用，路径提取无需往返主进程（不新增通道）。
  // 只取路径字符串，不把 Node fs/path 能力交给渲染层；入参不是 File 时返回空串、不抛。
  getPathForFile: (file: File) => {
    if (typeof File === "undefined" || !(file instanceof File)) return "";
    try {
      return webUtils.getPathForFile(file) ?? "";
    } catch {
      return "";
    }
  },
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

// M3：Popout 独立 OS 副窗。全部方法都是可选能力，旧窗口取不到时静默降级。
const popout: PopoutBridge = {
  open: (options: PopoutOpenOptions) =>
    ipcRenderer.invoke("wb:popout:open", options ?? {}) as Promise<PopoutStatus>,
  close: (panel?: PopoutPanelId) =>
    ipcRenderer.invoke("wb:popout:close", panel) as Promise<PopoutStatus>,
  getStatus: () => ipcRenderer.invoke("wb:popout:status") as Promise<PopoutStatus>,
  sync: (state: PopoutSyncState) =>
    ipcRenderer.invoke("wb:popout:sync", state) as Promise<PopoutStatus>,
  setTheme: (theme: TitleBarTheme) =>
    ipcRenderer.invoke("wb:popout:theme", theme) as Promise<PopoutStatus>,
  onSync: (listener) => listen<PopoutSyncState>("wb:popout:sync", listener),
  onClosed: (listener) => listen<PopoutStatus>("wb:popout:closed", listener),
};

// M3：断屏坐标回笼由主进程权威计算，渲染层不复制算法（D12 §12.3）。
const layout: LayoutBridge = {
  clampBounds: (bounds) =>
    ipcRenderer.invoke("wb:layout:clamp-bounds", bounds) as Promise<ClampBoundsResult>,
  getDisplays: () => ipcRenderer.invoke("wb:layout:displays") as Promise<DisplayInfo[]>,
};

const bridge = {
  rpc: (method: string, params?: unknown): Promise<unknown> => ipcRenderer.invoke("wb:rpc", method, params),
  onEvent: (listener: (event: WbRpcEvent) => void): (() => void) => listen("wb:event", listener),
  mediaUrl: (absPath: string): string => `wb-media://local?path=${encodeURIComponent(String(absPath))}`,
  shell,
  cleanFeed,
  powerSave,
  popout,
  layout,
};

contextBridge.exposeInMainWorld("wbDesktop", bridge);
