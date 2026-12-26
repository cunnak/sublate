import { contextBridge, ipcRenderer, webUtils } from "electron";

import type {
  ClampBoundsResult,
  CleanFeedBridge,
  CleanFeedOpenOptions,
  CleanFeedStatus,
  CleanFeedSyncState,
  DisplayInfo,
  LayoutBridge,
  McpConfigInfo,
  MockJobRequest,
  PopoutAction,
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
  UpdaterBridge,
  UpdaterInstallResult,
  UpdaterState,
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
  openOutputFolder: (absPath: string) =>
    ipcRenderer.invoke("wb:shell:open-output-folder", absPath) as Promise<{ ok: boolean; error?: string }>,
  openPath: (absPath: string) =>
    ipcRenderer.invoke("wb:shell:open-path", absPath) as Promise<{ ok: boolean; error?: string }>,
  copyText: (text: string) =>
    ipcRenderer.invoke("wb:shell:copy-text", text) as Promise<{ ok: boolean }>,
  readText: () =>
    ipcRenderer.invoke("wb:shell:read-text") as Promise<{ ok: boolean; text: string }>,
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
  // S3-A：主进程 i18n 语言同步 + 外部 MCP 接线信息。
  setLocale: async (locale: "zh-CN" | "en-US"): Promise<void> => {
    await ipcRenderer.invoke("wb:shell:set-locale", locale);
  },
  getMcpConfigInfo: () => ipcRenderer.invoke("wb:shell:get-mcp-config-info") as Promise<McpConfigInfo>,
  setWindowIcon: (pngDataUrl: string) =>
    ipcRenderer.invoke("wb:shell:set-window-icon", pngDataUrl) as Promise<{ ok: boolean }>,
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
  dispatchAction: (action: PopoutAction) =>
    ipcRenderer.invoke("wb:popout:action", action) as Promise<{ ok: boolean }>,
  onAction: (listener: (action: PopoutAction) => void) =>
    listen<PopoutAction>("wb:popout:action", listener),
};

// M3：断屏坐标回笼由主进程权威计算，渲染层不复制算法（D12 §12.3）。
const layout: LayoutBridge = {
  clampBounds: (bounds) =>
    ipcRenderer.invoke("wb:layout:clamp-bounds", bounds) as Promise<ClampBoundsResult>,
  getDisplays: () => ipcRenderer.invoke("wb:layout:displays") as Promise<DisplayInfo[]>,
};

// Batch 4A: main-process lightweight updater. State snapshots are also pushed
// through the existing wb:event channel as { name: "updater.state" }.
const updater: UpdaterBridge = {
  getState: () => ipcRenderer.invoke("wb:updater:get-state") as Promise<UpdaterState>,
  check: (options?: { manual?: boolean }) =>
    ipcRenderer.invoke("wb:updater:check", options ?? {}) as Promise<UpdaterState>,
  download: () => ipcRenderer.invoke("wb:updater:download") as Promise<UpdaterState>,
  cancelDownload: () => ipcRenderer.invoke("wb:updater:cancel-download") as Promise<UpdaterState>,
  installAndRestart: () =>
    ipcRenderer.invoke("wb:updater:install-and-restart") as Promise<UpdaterInstallResult>,
  openReleasePage: async () => {
    await ipcRenderer.invoke("wb:updater:open-release-page");
  },
  revealDownloaded: async () => {
    await ipcRenderer.invoke("wb:updater:reveal-downloaded");
  },
  setAutoCheck: (enabled: boolean) =>
    ipcRenderer.invoke("wb:updater:set-auto-check", enabled) as Promise<UpdaterState>,
};

/** 主进程 RPC 信封里的错误字段（wb:rpc 失败分支）。 */
interface RpcErrorEnvelope {
  name?: string;
  message?: string;
  code?: string;
  detail?: unknown;
  retryable?: boolean;
  msg_code?: string;
  msg_params?: Record<string, unknown>;
}

/**
 * S3-A：解包主进程的结构化 RPC 信封。
 *
 * Electron 的 IPC 序列化只保 message，自定义属性一律蒸发；主进程因此改成
 * 「正常 { __wbRpcOk: true, value } / 异常 { __wbRpcOk: false, error }」。
 * 这里把失败分支重建成一个带 code/detail/retryable/msg_code/msg_params 的真 Error
 * 再抛，渲染层的归因与 i18n 才有据可依。非信封返回（旧主进程 / 旧桩）原样透传。
 */
function unwrapRpcEnvelope(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || !("__wbRpcOk" in raw)) return raw;
  const envelope = raw as { __wbRpcOk: boolean; value?: unknown; error?: RpcErrorEnvelope };
  if (envelope.__wbRpcOk) return envelope.value;
  const detail = envelope.error ?? {};
  const error = new Error(typeof detail.message === "string" ? detail.message : "sidecar rpc failed") as Error & {
    code?: string;
    detail?: unknown;
    retryable?: boolean;
    msg_code?: string;
    msg_params?: Record<string, unknown>;
  };
  if (typeof detail.name === "string" && detail.name) error.name = detail.name;
  if (typeof detail.code === "string") error.code = detail.code;
  if (detail.detail !== undefined) error.detail = detail.detail;
  if (typeof detail.retryable === "boolean") error.retryable = detail.retryable;
  if (typeof detail.msg_code === "string") error.msg_code = detail.msg_code;
  if (detail.msg_params && typeof detail.msg_params === "object") error.msg_params = detail.msg_params;
  throw error;
}

const bridge = {
  rpc: async (method: string, params?: unknown): Promise<unknown> =>
    unwrapRpcEnvelope(await ipcRenderer.invoke("wb:rpc", method, params)),
  onEvent: (listener: (event: WbRpcEvent) => void): (() => void) => listen("wb:event", listener),
  mediaUrl: (absPath: string): string => `wb-media://local?path=${encodeURIComponent(String(absPath))}`,
  shell,
  cleanFeed,
  powerSave,
  popout,
  layout,
  updater,
};

contextBridge.exposeInMainWorld("wbDesktop", bridge);
