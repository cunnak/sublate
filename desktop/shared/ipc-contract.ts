/**
 * VideoWorkbench Desktop IPC Contract
 * ---------------------------------------------------------------------------
 * FROZEN at milestone M0. This file is the single source of truth shared by:
 *   - Electron main process / preload (desktop/electron/**)
 *   - React renderer (desktop/src/**)
 *   - QA and smoke harnesses (desktop/tests/**, desktop/e2e/**)
 *
 * Change policy: additive changes require an explicit decision record and a
 * matching update in docs/decisions-desktop-pro-redesign.md. The wire format,
 * pipe naming, frame limit and event envelope are frozen.
 */

export const WB_IPC_VERSION = 1 as const;
export const WB_IPC_MAX_FRAME_BYTES = 32 * 1024 * 1024;
export const WB_RPC_PIPE_PREFIX = "wb-rpc-";
export const WB_MEDIA_SCHEME = "wb-media";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/* ------------------------------------------------------------------ frames */

export interface RpcRequestFrame {
  v: typeof WB_IPC_VERSION;
  type: "req";
  id: string;
  method: string;
  params?: JsonValue;
}

export interface RpcErrorPayload {
  code: string;
  message: string;
  detail?: JsonValue;
  retryable?: boolean;
}

export interface RpcSuccessFrame {
  v: typeof WB_IPC_VERSION;
  type: "res";
  id: string;
  ok: true;
  result: JsonValue;
}

export interface RpcFailureFrame {
  v: typeof WB_IPC_VERSION;
  type: "res";
  id: string;
  ok: false;
  error: RpcErrorPayload;
}

export type RpcResponseFrame = RpcSuccessFrame | RpcFailureFrame;

export interface RpcEventFrame {
  v: typeof WB_IPC_VERSION;
  type: "evt";
  name: string;
  payload: JsonValue;
}

export interface RpcPingFrame {
  v: typeof WB_IPC_VERSION;
  type: "ping";
  ts?: number;
}

export interface RpcPongFrame {
  v: typeof WB_IPC_VERSION;
  type: "pong";
  ts?: number;
}

export type WbFrame = RpcRequestFrame | RpcResponseFrame | RpcEventFrame | RpcPingFrame | RpcPongFrame;

/** 4-byte big-endian payload length + UTF-8 JSON bytes. */
export interface FrameCodec {
  encode(frame: WbFrame): Uint8Array;
  decode(buffer: Uint8Array): WbFrame;
}

/* ------------------------------------------------------------- domain types */

export type StageKey = "capture" | "library" | "subtitle" | "summary" | "clip" | "merge" | "publish";
export type SkinName = "studio" | "ark" | "exhibition" | "system";
export type FloatingPanelId = "jobs" | "history" | "exportQueue";
export type FloatingPanelMode = "docked" | "floating" | "popout";

export interface DiskUsage {
  free_bytes: number;
  total_bytes: number;
}

export interface AppInfo {
  name: string;
  version: string;
  config_path: string;
  db_path: string;
  log_dir: string;
  log_file: string;
  media_root: string;
  skin: string;
  rail_collapsed: boolean;
  onboarded: boolean;
  uptime: number;
  recovery: JsonObject;
  foreign_keys: string[];
  disk: DiskUsage | null;
  deps: { ffmpeg: boolean; yt_dlp: boolean; faster_whisper: boolean };
}

export interface AppBootstrap {
  info: AppInfo;
  settings: JsonObject;
  library: JsonValue;
  jobs: JsonValue;
  styles: JsonValue;
}

export interface DesktopPrefs {
  skin: SkinName;
  mica_enabled: boolean;
  sound_mode: "all" | "background" | "muted";
  keymap_preset: "premiere" | "resolve" | "capcut";
  custom_keymaps: JsonObject;
  active_layout: string;
  saved_layouts: WorkspaceLayoutPreset[];
  dev_tools_visible: boolean;
}

export interface WorkspaceLayoutPreset {
  id: string;
  name: string;
  readonly?: boolean;
  workspaces: Partial<Record<StageKey, JsonObject>>;
  floatingPanels: Record<FloatingPanelId, {
    mode: FloatingPanelMode;
    bounds?: { x: number; y: number; width: number; height: number; displayId?: number };
  }>;
}

export interface HardwareSummary {
  encoder_active: "nvenc" | "amf" | "qsv" | "cpu";
  encoders_available: string[];
  cuda_ready: boolean;
  cuda_reason: string;
  gpu_name: string;
  cpu_threads: number;
  heavy_concurrency: number;
  disk_free_bytes: number | null;
}

export type MediaProxyState = "none" | "queued" | "building" | "ready" | "error";

export interface MediaProxyStatus {
  project_id: string;
  status: MediaProxyState;
  progress: number;
  proxy_path: string;
  codec: string;
  reason: string;
}

export interface RecoveryEnvelope {
  dirty: boolean;
  snapshot: JsonObject | null;
  saved_at?: string;
}

export interface ExportQueueItem {
  id: string;
  project_id: string;
  title: string;
  status: "queued" | "running" | "paused" | "done" | "failed" | "canceled";
  progress: number;
  estimated_bytes: number | null;
  output_path: string;
  encoder: string;
  error_code: string;
  error_message: string;
  /** M5 additive（D15 §15.3）：该条目已降级为 CPU 软解（libx264）重跑。 */
  force_software?: boolean;
}

export interface FsProbeDropResult {
  files: Array<{
    path: string;
    name: string;
    kind: "video" | "audio" | "subtitle" | "image" | "other";
    size: number;
  }>;
  rejected: Array<{ path: string; reason: string }>;
}

/* --------------------------------------------------------------- RPC table */

/** M0 methods actually implemented by the Python sidecar. */
export const WB_M0_IMPLEMENTED_RPC_METHODS = ["app.info", "app.bootstrap", "app.shutdown"] as const;

export interface WbRpcMethodMap {
  /** M0: implemented in video_workbench/app/sidecar.py. */
  "app.info": { params: undefined; result: AppInfo };
  "app.bootstrap": { params: undefined; result: AppBootstrap };
  "app.shutdown": { params: undefined; result: { ok: true } };

  /* The methods below are M1+ planned contracts. They are intentionally not
   * registered by the M0 sidecar; do not call them until their milestone lands. */
  "app.desktop_prefs.get": { params: undefined; result: DesktopPrefs };
  "app.desktop_prefs.put": { params: Partial<DesktopPrefs>; result: DesktopPrefs };
  "system.hardware.summary": { params: undefined; result: HardwareSummary };
  "media.proxy.status": { params: { project_id: string }; result: MediaProxyStatus };
  "media.proxy.ensure": { params: { project_id: string; force?: boolean }; result: { job_id: string } };
  "media.proxy.clear": { params: { project_id?: string }; result: { removed: number } };
  "workspace.recovery.get": { params: undefined; result: RecoveryEnvelope };
  "workspace.recovery.save": { params: { dirty: boolean; snapshot: JsonObject }; result: { saved: true } };
  "workspace.recovery.clear": { params: undefined; result: { cleared: true } };
  "export.queue.list": { params: undefined; result: ExportQueueItem[] };
  "export.queue.enqueue": { params: { items: JsonObject[] }; result: { queued: string[] } };
  "export.queue.control": { params: { id: string; action: "pause" | "resume" | "cancel" | "up" | "down" | "clear_done" }; result: { ok: true } };
  "export.queue.retry_software": { params: { id: string; apply_all_pending?: boolean }; result: { retried: number } };
  /** D15-amend-1（2026-12-04）：换输出目录；后端按原条目内部 params/duration/bitrate 重建新任务。 */
  "export.queue.change_output": {
    params: { item_id: string; output_path: string };
    result: { id: string };
  };
  "fs.probe_drop": { params: { paths: string[] }; result: FsProbeDropResult };

  /* M3 (D12 §12.5): pure type entries for RPC methods the Python sidecar already
   * registers (video_workbench/app/service.py). No new channel, no sidecar change. */
  "library.list": {
    params: {
      query?: string;
      limit?: number;
      offset?: number;
      stage?: string;
      sort?: string;
      include_archived?: boolean;
      collection?: string;
      group?: string;
    };
    result: {
      items: JsonObject[];
      total: number;
      limit: number;
      offset: number;
      facets: JsonObject[];
      stage_labels: JsonObject;
      archived_total: number;
    };
  };
  "nle.info": {
    params: undefined;
    result: {
      channels: Array<{ key: string; label: string; note: string; ready: boolean }>;
      apps: JsonObject;
    };
  };
}

export type WbRpcMethod = keyof WbRpcMethodMap;
export type WbRpcParams<M extends WbRpcMethod> = WbRpcMethodMap[M]["params"];
export type WbRpcResult<M extends WbRpcMethod> = WbRpcMethodMap[M]["result"];

/* -------------------------------------------------------------- event table */

export interface WbEventMap {
  "job.created": { job: JsonObject };
  "job.updated": JsonObject;
  "job.log": { id: string; lines: string[] };
  "app.skin": { skin: string };
  "app.settings": { settings: JsonObject; saved: boolean; restart?: boolean };
  "app.toast": {
    level: "info" | "success" | "warning" | "error";
    message?: string;
    text?: string;
    jobId?: string;
    projectId?: string;
    focus?: boolean;
  };
  "app.notification-click": { jobId?: string; projectId?: string; focus: true };
  "app.sound": { mode: "all" | "background" | "muted"; kind: "success" | "failure" };
  "shell.native-theme": { shouldUseDarkColors: boolean; themeSource: string };
  "shell.displays-changed": DisplayInfo[];
  "library.changed": JsonObject;
  "config.changed": JsonObject;
  "clip.updated": JsonObject;
  "publish.updated": JsonObject;
  "media.proxy.status": MediaProxyStatus;
  /** M5 additive（D15 §15.2）：导出队列任何状态变更后的完整队列快照。 */
  "export.queue.updated": ExportQueueItem[];
}

export type WbEventName = keyof WbEventMap;

export interface WbRpcEvent<N extends WbEventName = WbEventName> {
  name: N;
  payload: WbEventMap[N];
  at: number;
}

/* ------------------------------------------------------------- preload bridge */

/* ------------------------------------------------------- M2 shell surface */

/** 融合标题栏固定高度（M2-1 / D4.1）。 */
export const WB_TITLEBAR_HEIGHT = 38 as const;
/** 右侧为 Windows 原生窗口按钮预留的宽度（用户 M2 口径 144px）。 */
export const WB_NATIVE_WINDOW_CONTROLS_WIDTH = 144 as const;

export interface TitleBarTheme {
  /** Renderer computed style: --bg normally, --shell-bg-mica when Mica is on. Main never hard-codes a colour. */
  color: string;
  /** Renderer computed style --text. */
  symbolColor: string;
  height?: number;
  backgroundMaterial?: "mica" | "none";
  /** Renderer computed style: --window-bg-mica for the transparent Mica surface, --bg otherwise. */
  windowBackground?: string;
  /** Optional provenance used by ThemeMenu / tests; main does not resolve it. */
  skin?: SkinName;
}

export type TaskbarProgressMode = "none" | "normal" | "paused" | "error" | "indeterminate";

export interface ShellNotificationRequest {
  title: string;
  body: string;
  jobId?: string;
  projectId?: string;
  /** Automatic job notifications stay silent; renderer owns the three-tier sound. */
  silent?: boolean;
}

export interface ShellNotificationRecord extends ShellNotificationRequest {
  at: number;
  shown: boolean;
  supported: boolean;
}

export type MockJobState = "progress" | "completed" | "failed" | "canceled";

export interface MockJobRequest {
  state: MockJobState;
  progress?: number;
  jobId?: string;
}

export interface DisplayInfo {
  id: number;
  label: string;
  primary: boolean;
  scaleFactor: number;
  rotation: number;
  bounds: { x: number; y: number; width: number; height: number };
  workArea: { x: number; y: number; width: number; height: number };
}

export interface PowerSaveStatus {
  active: boolean;
  id: number | null;
  reason: string;
}

export interface CleanFeedSyncState {
  playing: boolean;
  currentTime: number;
  duration: number;
  /** Optional so the acceptance panel can push timecode-only sync states. */
  videoUrl?: string;
  subtitle?: string | null;
  safeArea?: boolean;
}

export interface CleanFeedOpenOptions {
  displayId?: number;
  alwaysOnTop?: boolean;
  safeArea?: boolean;
}

export interface CleanFeedStatus {
  open: boolean;
  displayId: number | null;
  alwaysOnTop: boolean;
  fullscreen: boolean;
  safeArea: boolean;
  bounds: { x: number; y: number; width: number; height: number } | null;
  state: CleanFeedSyncState | null;
}

export interface ShellWindowState {
  app: {
    name: string;
    version: string;
    appUserModelId: string;
    singleInstanceLock: boolean;
    runMode: "app" | "smoke" | "hold";
    secondInstanceCount: number;
    /** Effective sound gate owned by the main process; proves app-mode prefs hydration. */
    soundMode: "all" | "background" | "muted";
  };
  window: {
    id: number | null;
    title: string;
    visible: boolean;
    focused: boolean;
    maximized: boolean;
    minimized: boolean;
    fullScreen: boolean;
    bounds: { x: number; y: number; width: number; height: number } | null;
    devicePixelRatio: number;
  };
  titleBar: {
    style: "hidden" | "unknown";
    overlay: { height: number; color: string; symbolColor: string };
    backgroundMaterial: "mica" | "none" | "unknown";
    backgroundColor: string | null;
    nativeControlsWidth: number;
    skin: SkinName | null;
  };
  taskbar: { mode: TaskbarProgressMode; progress: number };
  flashFrame: boolean;
  powerSave: PowerSaveStatus;
  notification: { supported: boolean; last: ShellNotificationRecord | null; shownCount: number };
  cleanFeed: CleanFeedStatus;
  displays: DisplayInfo[];
  display: { count: number; primaryId: number | null; scaleFactor: number };
  nativeTheme: { shouldUseDarkColors: boolean; themeSource: string };
}

export interface ShellBridge {
  platform: "win32" | "darwin" | "linux";
  versions: { electron: string; chrome: string; node: string };
  /** M2-1: first-frame theme sync. Renderer sends computed --bg/--text. */
  setTitleBarTheme: (theme: TitleBarTheme) => Promise<void>;
  /** M2-4: manual taskbar override (job aggregation also drives this automatically). */
  setTaskbarProgress: (progress: number, mode?: TaskbarProgressMode) => Promise<{ ok: boolean; mode: TaskbarProgressMode; progress: number }>;
  /** M2-4: background flash gate. */
  flashFrame: (flag: boolean) => Promise<{ ok: boolean; flashing: boolean }>;
  /** M2-5: explicit Windows toast. */
  notify: (request: ShellNotificationRequest) => Promise<{ shown: boolean; recorded: boolean; supported: boolean }>;
  /** M2 testability: full native-shell snapshot. */
  getWindowState: () => Promise<ShellWindowState>;
  onWindowFocusChanged: (listener: (state: { focused: boolean }) => void) => () => void;
  onNativeThemeUpdated: (listener: (state: { shouldUseDarkColors: boolean; themeSource: string }) => void) => () => void;
  onNotificationClick: (listener: (payload: { jobId?: string; projectId?: string; focus: true }) => void) => () => void;
  getDisplays: () => Promise<DisplayInfo[]>;
  onDisplaysChanged: (listener: (displays: DisplayInfo[]) => void) => () => void;
  /** Test hook used by the Showcase M2 acceptance panel; routes through the real job pipeline. */
  mockJob: (request: MockJobRequest) => Promise<ShellWindowState>;
  openCleanFeed: (options?: CleanFeedOpenOptions) => Promise<CleanFeedStatus>;
  closeCleanFeed: () => Promise<CleanFeedStatus>;
  /** Compatibility alias used by the M2 acceptance panel fallback path. */
  syncCleanFeed?: (state: CleanFeedSyncState) => Promise<CleanFeedStatus>;
  /* ------------------------------------------------- M4 OS 平台动作（D14 §14.2） */
  /**
   * 全部 optional：M4 增量对 M1–M3 已冻结的契约只做 additive 追加，
   * 旧 preload（未升级的窗口 / 旧 smoke 产物）拿不到就是 `undefined`，
   * 渲染层沿用 M2 的 getDesktopShell() 门面静默降级（隐藏或禁用菜单项），
   * 不抛错、不阻断旧窗口。通道：wb:shell:reveal-in-file-manager。
   * 主进程先校验绝对路径且存在，否则 `ok:false`，不抛错。
   */
  revealInFileManager?: (absPath: string) => Promise<{ ok: boolean }>;
  /** M4 / D14 §14.2：系统默认程序打开（wb:shell:open-path）。校验先行，error 透传 shell.openPath。 */
  openPath?: (absPath: string) => Promise<{ ok: boolean; error?: string }>;
  /** M4 / D14 §14.2：写剪贴板（wb:shell:copy-text），经 Electron clipboard.writeText。 */
  copyText?: (text: string) => Promise<{ ok: boolean }>;
  /**
   * M4 / D14 §14.2：拖拽路径桥。preload 内同步调 webUtils.getPathForFile(file)，
   * **不新增 IPC 通道**、只取本地绝对路径，不返回 Node fs/path 能力。
   * 入参缺失或不是 File 句柄时返回空串，不抛错。
   */
  getPathForFile?: (file: File) => string;
}

export interface CleanFeedBridge {
  open: (options?: CleanFeedOpenOptions) => Promise<CleanFeedStatus>;
  close: () => Promise<CleanFeedStatus>;
  sync: (state: CleanFeedSyncState) => Promise<CleanFeedStatus>;
  onSync: (listener: (state: CleanFeedSyncState) => void) => () => void;
  getStatus: () => Promise<CleanFeedStatus>;
}

export interface PowerSaveBridge {
  getStatus: () => Promise<PowerSaveStatus>;
}

/* ------------------------------------------------- M3 popout / layout surface */

/** Popout 独立 OS 副窗尺寸下限（D12 §12.1）。 */
export const WB_POPOUT_MIN_WIDTH = 560 as const;
export const WB_POPOUT_MIN_HEIGHT = 440 as const;
/** 区内浮窗（Dockview floating group）尺寸下限，与 Popout 同口径。 */
export const WB_FLOATING_MIN_WIDTH = 560 as const;
export const WB_FLOATING_MIN_HEIGHT = 440 as const;
/** 断屏回笼判定：与任一显示器工作区至少 64×64 交集才算可见（D12 §12.3）。 */
export const WB_MIN_VISIBLE_OVERLAP = 64 as const;

export interface RectBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Popout 只服务三态浮窗的三个面板，与 FloatingPanelId 同源别名。 */
export type PopoutPanelId = FloatingPanelId;

export interface PopoutOpenOptions {
  panel: PopoutPanelId;
  /** 候选坐标；缺省时主进程按 displayId 居中给一扇默认尺寸的窗。 */
  bounds?: RectBounds;
  displayId?: number;
  /** 首帧皮肤；主进程零色值，只把渲染端算好的 CSS 值透传给窗口。 */
  theme?: TitleBarTheme;
}

export interface PopoutStatus {
  open: boolean;
  panel: PopoutPanelId | null;
  bounds: RectBounds | null;
  displayId: number | null;
  /** 本次打开是否发生过断屏回笼（bounds 被主进程改写）。 */
  clamped: boolean;
  theme: TitleBarTheme | null;
}

export interface PopoutSyncState {
  panel: PopoutPanelId;
  snapshot: JsonObject;
}

export interface ClampBoundsResult {
  bounds: RectBounds;
  /** -1 表示没有任何显示器工作区可用（主进程按安全值返回原 bounds）。 */
  displayId: number;
  moved: boolean;
}

export interface PopoutBridge {
  open: (options: PopoutOpenOptions) => Promise<PopoutStatus>;
  close: (panel?: PopoutPanelId) => Promise<PopoutStatus>;
  getStatus: () => Promise<PopoutStatus>;
  sync: (state: PopoutSyncState) => Promise<PopoutStatus>;
  setTheme: (theme: TitleBarTheme) => Promise<PopoutStatus>;
  onSync: (listener: (state: PopoutSyncState) => void) => () => void;
  onClosed: (listener: (status: PopoutStatus) => void) => () => void;
}

export interface LayoutBridge {
  clampBounds: (bounds: RectBounds) => Promise<ClampBoundsResult>;
  getDisplays: () => Promise<DisplayInfo[]>;
}

export interface WbDesktopBridge {
  rpc<M extends WbRpcMethod>(method: M, params?: WbRpcParams<M>): Promise<WbRpcResult<M>>;
  rpc(method: string, params?: JsonValue): Promise<JsonValue>;
  onEvent(listener: (event: WbRpcEvent) => void): () => void;
  mediaUrl(absPath: string): string;
  shell: ShellBridge;
  cleanFeed: CleanFeedBridge;
  powerSave: PowerSaveBridge;
  /** M3: Popout 独立 OS 副窗（三态浮窗的 popout 态）。 */
  popout: PopoutBridge;
  /** M3: 断屏坐标回笼的权威计算与显示器清单。 */
  layout: LayoutBridge;
}

declare global {
  interface Window {
    wbDesktop: WbDesktopBridge;
  }
}

export {};
