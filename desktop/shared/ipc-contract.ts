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
  "fs.probe_drop": { params: { paths: string[] }; result: FsProbeDropResult };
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
  "app.toast": { level: "info" | "success" | "warning" | "error"; message?: string; text?: string };
  "library.changed": JsonObject;
  "config.changed": JsonObject;
  "clip.updated": JsonObject;
  "publish.updated": JsonObject;
  "media.proxy.status": MediaProxyStatus;
}

export type WbEventName = keyof WbEventMap;

export interface WbRpcEvent<N extends WbEventName = WbEventName> {
  name: N;
  payload: WbEventMap[N];
  at: number;
}

/* ------------------------------------------------------------- preload bridge */

export interface ShellBridge {
  platform: "win32" | "darwin" | "linux";
  versions: { electron: string; chrome: string; node: string };
  /** M2+ surface, optional in M0. */
  setTitleBarTheme?: (theme: { color: string; symbolColor: string; backgroundMaterial?: "mica" | "none" }) => Promise<void>;
  getDisplays?: () => Promise<Array<{ id: number; label: string; workArea: { x: number; y: number; width: number; height: number } }>>;
}

export interface WbDesktopBridge {
  rpc<M extends WbRpcMethod>(method: M, params?: WbRpcParams<M>): Promise<WbRpcResult<M>>;
  rpc(method: string, params?: JsonValue): Promise<JsonValue>;
  onEvent(listener: (event: WbRpcEvent) => void): () => void;
  mediaUrl(absPath: string): string;
  shell: ShellBridge;
}

declare global {
  interface Window {
    wbDesktop: WbDesktopBridge;
  }
}

export {};
