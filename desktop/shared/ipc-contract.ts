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

import type { WbEventMapExtra, WbRpcMethodMapExtra } from "./ipc-contract-extra";
export type { JobClearScope, JobDeleteResult } from "./ipc-contract-extra";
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
  /** 细语义码（i18n 词条 key）；缺省 = 旧后端，不增字段。 */
  msg_code?: string;
  /** 语义码文案的占位值。 */
  msg_params?: Record<string, JsonPrimitive>;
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
export interface RpcAuthFrame { v: typeof WB_IPC_VERSION; type: "auth"; token: string; }
export interface RpcAuthOkFrame { v: typeof WB_IPC_VERSION; type: "auth_ok"; }
export type WbFrame = RpcRequestFrame | RpcResponseFrame | RpcEventFrame | RpcPingFrame | RpcPongFrame | RpcAuthFrame | RpcAuthOkFrame;

/** 4-byte big-endian payload length + UTF-8 JSON bytes. */
export interface FrameCodec {
  encode(frame: WbFrame): Uint8Array;
  decode(buffer: Uint8Array): WbFrame;
}

/* ------------------------------------------------------------- domain types */

/**
 * 阶段键（D17.1 批次 2 修订）。
 *
 * 顶栏正式工作区是 **6 个**（ACTIVE_STAGE_KEYS，不含独立 publish）；
 * "publish" 是历史键：旧布局预设、旧持久化状态与旧的 #/publish 深链里还会出现，
 * 读取时一律经 normalizeStageKey() 归一化为 "summary"（发布区收进总结台），
 * 写回时不再产生 "publish"。保留在 StageKey 联合里是为了让旧数据仍能通过类型检查，
 * 而不是宣称它还是一个可进入的阶段。
 */
export type StageKey = "capture" | "library" | "subtitle" | "summary" | "clip" | "merge" | "publish";
export type ActiveStageKey = Exclude<StageKey, "publish">;
export const ACTIVE_STAGE_KEYS: readonly ActiveStageKey[] = [
  "capture",
  "library",
  "subtitle",
  "summary",
  "clip",
  "merge",
];

export function normalizeStageKey(value: string): ActiveStageKey {
  if (value === "publish") return "summary";
  return (ACTIVE_STAGE_KEYS as readonly string[]).includes(value)
    ? (value as ActiveStageKey)
    : "capture";
}

export type SkinName = "studio" | "ark" | "exhibition" | "system";
export type FloatingPanelId = "jobs" | "history" | "exportQueue";
export type FloatingPanelMode = "docked" | "floating" | "popout";

export interface DiskUsage {
  free_bytes: number;
  total_bytes: number;
}

/** 旧目录导入探测（D2.2 1A：恰 4 键）。 */
export interface LegacyImportInfo {
  available: boolean;
  source_dir: string;
  has_credential: boolean;
  completed: boolean;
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
  deps: {
    ffmpeg: boolean;
    yt_dlp: boolean;
    /** 旧键：语义已换成「推理底座装好没有」，后端仍然下发。 */
    faster_whisper: boolean;
    /** CrispASR 推理底座是否就绪（Batch 4 additive；旧后端缺省）。 */
    asr_runtime?: boolean;
  };
  /** 界面语言（Phase 0 增量；旧后端缺省）。 */
  language?: "zh-CN" | "en-US";
  /** 旧目录导入探测（Phase 0 增量；旧后端缺省）。 */
  legacy_import?: LegacyImportInfo;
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
  /** 界面语言（Phase 0 增量；缺省视为 zh-CN）。 */
  language?: "zh-CN" | "en-US";
  /** Batch 4A：启动后自动检查更新（默认开启；缺省视为 true）。 */
  auto_check_updates?: boolean;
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

/* --------------------------------------------------- M6-0 领域类型（D16 §16.1/16.2） */

/** 后端 `wb_job` 行 + `_decorate_jobs` 追加的展示字段。 */
export interface WbJobSnapshot {
  id: string;
  type: string;
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  progress: number;
  stage: string | null;
  project_id: string | null;
  payload?: JsonObject | null;
  result?: JsonObject | null;
  error_code?: string | null;
  error_message?: string | null;
  attempts?: number;
  cancel_requested?: boolean;
  created_at?: string;
  updated_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  kind?: string;
  target_title?: string;
  batch_total?: number;
  /** S3-A additive：stage 的语义码（i18n 词条 key）；缺省 = 旧后端，渲染层回落 stage 原文。 */
  stage_code?: string;
  /** S3-A additive：stage_code 的占位值。 */
  stage_params?: Record<string, JsonPrimitive>;
}

/** download.backends 的单个下载后端探测结果（downloader.*_info()）。 */
export interface DownloadBackendInfo {
  found: boolean;
  path: string;
  name: string;
  configured: string;
  hint: string;
  module?: boolean;
}

export interface BbdownManagedInfo {
  dir: string;
  installed: boolean;
  version: string;
  path: string;
  exe_name: string;
}

export interface DownloadBackendsResult {
  default: string;
  ytdlp: DownloadBackendInfo;
  bbdown: DownloadBackendInfo;
  bbdown_managed?: BbdownManagedInfo;
}

/** YouTube 字幕轨（download.resolve 的 subtitles 增量）。 */
export interface DownloadSubtitleTrack {
  language: string;
  label: string;
  auto: boolean;
  ext: string;
  name: string;
}

/** download.resolve 的单个候选条目。 */
export interface DownloadResolveItem {
  bvid: string;
  aid: number;
  cid: number;
  page: number;
  title: string;
  part_title: string;
  page_count: number;
  duration_ms: number;
  collection_index: number | null;
  cover: string;
  platform?: "bilibili" | "youtube" | string;
  external_id?: string;
  source_url?: string;
  chapters?: Array<{ title: string; start_ms: number; end_ms: number }>;
  subtitles?: DownloadSubtitleTrack[];
  subtitles_auto_only?: boolean;
}

export interface DownloadResolveResult {
  kind: string;
  title: string;
  up_name: string;
  up_mid: number | null;
  cover: string;
  collection_title: string;
  season_id: number | null;
  note: string;
  raw: JsonObject;
  count: number;
  items: DownloadResolveItem[];
  platform?: string;
  playlist_id?: string;
}

export interface LibraryArchiveResult {
  changed: number;
  skipped: Array<{ id: string; reason: string }>;
}

export interface LibraryDeletePreviewResult {
  total: number;
  with_draft: number;
  with_clip: number;
  with_candidate: number;
  items: JsonObject[];
}

export interface LibraryDeleteManyResult {
  deleted: number;
  skipped: Array<{ id: string; reason: string }>;
}

/** nle.info 单通道能力（M6 预埋 5：除 key/label/note/ready 外均为可选增量）。 */
export interface NleChannelInfo {
  key: string;
  label: string;
  note: string;
  ready: boolean;
  tier?: "recommended" | "fallback" | "legacy";
  compat_status?: "verified" | "version_limited" | "experimental";
  compat_code?: string;
  note_code?: string;
  note_params?: Record<string, string | number>;
  capabilities?: {
    timeline: boolean;
    subtitle_track: boolean;
    multi_clip: boolean;
    copy_media: boolean;
  };
}

/** 向导单步上的可点动作（Phase 2 S2 增量；与 `core/onboard.py` 的 `_step` 同源）。 */
export interface OnboardStepAction {
  kind: "url" | "rpc" | "route" | "note";
  label: string;
  url?: string;
  method?: string;
  params?: JsonObject;
  route?: string;
}

/**
 * 首次启动向导的一步。
 *
 * `status` 比三态多一个 `skipped`：Electron 壳自带 Chromium，WebView2 那一步
 * 既不 ok 也不 missing——没检测到就是没检测到，别把「不需要」写成「已就绪」。
 */
export interface OnboardStep {
  id: string;
  title: string;
  status: "ok" | "todo" | "missing" | "skipped";
  detail: string;
  hint: string;
  action: OnboardStepAction | null;
  secondary_action: OnboardStepAction | null;
  /** 只有 ffmpeg 那一步有：用的是哪一份。 */
  source?: "configured" | "bundled" | "path" | "missing";
  /** S3-A additive：标题的语义码（i18n 词条 key）；缺省 = 旧后端，渲染层回落 title 原文。 */
  title_code?: string;
  /** S3-A additive：详情文案的语义码。 */
  detail_code?: string;
  /** S3-A additive：detail_code 的占位值。 */
  detail_params?: Record<string, JsonPrimitive>;
  /** S3-A additive：提示文案的语义码。 */
  hint_code?: string;
}

/**
 * `app.onboard` 的载荷（Phase 2 S2 增量；既有键一个没动，新键都是附加）。
 *
 * **边界**：这份形状是**后端 RPC 的返回值**，不是 `core.onboard.report()` 的返回值。
 * `first_run` 由 `app/service.py` 的 `app_onboard` 在拿到 `core.onboard.report(...)`
 * 之后再补（`not cfg.ui.onboarded`）——核心层不知道「用户看过向导没有」，它只体检。
 * 所以 `core.onboard.report()` 返回的是**本接口去掉 `first_run`** 的形状；直接把它当
 * `OnboardReport` 用会缺一个必填键，渲染层读 `report.first_run` 会拿到 `undefined`。
 * 要拿完整载荷只能走 RPC（`rpc("app.onboard")`）。
 */
export interface OnboardReport {
  steps: OnboardStep[];
  ok_count: number;
  total: number;
  ready: boolean;
  blocking: string[];
  missing: string[];
  done: boolean;
  command_line: string;
  first_run: boolean;
  ffmpeg_source: "configured" | "bundled" | "path" | "missing";
  model_mirror: string;
  demo_available: boolean;
  demo_path: string;
  platform: string;
}

/** 本机模型服务里的一条模型（零 key 探测）。 */
export interface LlmProbeModel {
  id: string;
  label: string;
}

/** 一家本机模型服务的探测结果（Ollama / LM Studio 同形）。 */
export interface LlmProbeService {
  name: string;
  base_url: string;
  protocol: "openai";
  available: boolean;
  reachable: boolean;
  latency_ms: number;
  models: LlmProbeModel[];
  error: string;
}

/** 内置示例素材的导入结果；素材不在时报 `skipped_reason`，不抛。 */
export interface DemoImportResult {
  project_id: string;
  name: string;
  path: string;
  imported: number;
  skipped_reason: string;
}

/* ---------------------- D18 批次 1：task_mode 流水线契约（纯类型，零后端改动） */

/**
 * 模块参数规格。真源是后端 `video_workbench/core/task_modes.py` 的 `MODULE_SPECS`，
 * 由 `modules_view()` 原样透出——**这里不抄第二份模块表**，界面只渲染后端给的形状。
 *
 * - `kind: "select"`：固定选项表，`options` 一定有值（`_select()` 产出）；
 * - `kind: "role"`：总结角色，`options` 一定没有值（后端只给 `kind:"role"`），
 *   选项必须由调用方拿 `task_mode.list` 的 `roles` 现填，见 `capture-logic.resolveParamOptions`。
 */
export type TaskModeModuleGroupKey = "intake" | "subtitle" | "summary" | "clip";

export interface TaskModeModuleGroup {
  key: TaskModeModuleGroupKey;
  label: string;
}

export interface TaskModeModuleParam {
  kind:
    | "select"
    | "role"
    | "style"
    | "model"
    | "bool"
    | "number"
    | "range"
    | "text"
    | "file_audio"
    | "export_preset";
  /** 参数的默认值；缺省表示该参数没有默认值（不是空串）。 */
  default?: JsonPrimitive;
  /** `kind==="select"` 的选项表。`kind==="role"` 时后端不产出这个键。 */
  options?: Array<{ value: string; label: string }>;
  /** 参数的中文标题（后端 `MODULE_SPECS` 里逐字写着）。 */
  label: string;
  tier?: "primary" | "advanced";
  /** `number` / `range` 的取值下界（后端 `_number` / `_range` 透出）。 */
  min?: number;
  /** `number` / `range` 的取值上界。 */
  max?: number;
  /** `number` / `range` 的步进。 */
  step?: number;
  /** 数值单位（`%` / `秒` / `ms`）；只用于展示，不参与换算。 */
  unit?: string;
  /** `text` / `file_audio` 的输入占位文案（后端给的字面串）。 */
  placeholder?: string;
  /** 允许空值（`style_id` / `bgm` / `vertical_mode` 这类）。 */
  nullable?: boolean;
}

/* ---------------- Sublate v3 · 共享导出规格预设（clip.export_preset.*） ---------------- */

/**
 * 切片导出规格的 18 项字段（真源 `video_workbench/core/clip_presets.py` 的
 * `CLIP_EXPORT_PRESET_FIELDS`）。单位口径与后端逐字一致：`crop_x` / `bgm_volume`
 * 都是 0..100 的百分比数值，`hud_duration_sec` 是秒，`fade_ms` 是毫秒——
 * **前端不做任何 100 倍换算**。
 */
export interface ClipExportPresetConfig {
  aspect: "16x9" | "9x16";
  vertical_mode: "" | "center" | "follow" | "blur";
  crop_x: number;
  mode: "precise" | "fast";
  subtitle_mode: "none" | "soft" | "hard";
  style_id: string;
  strip_punctuation: boolean;
  hud_enabled: boolean;
  hud_mode: "chapter_card" | "card_and_badge";
  hud_style: "dark" | "light" | "minimal";
  hud_position: "top_left" | "top_right";
  hud_duration_sec: number;
  loudnorm: boolean;
  write_chapters: boolean;
  bgm: string;
  bgm_volume: number;
  bgm_duck: boolean;
  fade_ms: number;
}

export interface ClipExportPreset {
  id: string;
  name: string;
  desc: string;
  /** 内置预设只读：不能覆盖、不能删除。 */
  builtin: boolean;
  config: ClipExportPresetConfig;
}

export interface ClipExportPresetListResult {
  presets: ClipExportPreset[];
}

export interface ClipExportPresetSaveParams {
  /** 留空 = 新建；非空 = 覆盖那条自定义预设（内置预设会被后端拒）。 */
  id?: string;
  name: string;
  desc?: string;
  config: ClipExportPresetConfig;
}

export interface ClipExportPresetSaveResult {
  preset: ClipExportPreset;
  presets: ClipExportPreset[];
}

export interface ClipExportPresetDeleteParams {
  id: string;
}

export interface ClipExportPresetDeleteResult {
  deleted_id: string;
  presets: ClipExportPreset[];
  /** 引用了被删预设的自定义模式：后端已就地固化为解析后的 18 项。 */
  migrated_modes: Array<{ id: string; name: string }>;
}

/** 模块目录的一条（`task_modes.modules_view()` 的逐字段投影）。 */
export interface TaskModeModule {
  /** 模块 id，例如 `merge.run` / `transcribe` / `summary.run`。 */
  module: string;
  label: string;
  desc: string;
  group?: TaskModeModuleGroupKey;
  /** 硬前置模块 id 列表；顺序即插入顺序，**不许在前端重排或推断**。 */
  requires: string[];
  /** `true` 表示这一步要用户手动确认（当前只有 `merge.run` / `clip.review`）。 */
  manual: boolean;
  params: Record<string, TaskModeModuleParam>;
  /** `default_params(module)` 的结果：只含有默认值的键。 */
  default_params: Record<string, JsonPrimitive>;
}

/** 一个处理步骤。`params` 已由后端 `normalize_steps` 补齐默认值。 */
export interface TaskModeStep {
  module: string;
  params: Record<string, JsonPrimitive>;
}

/** 处理模式（内置 5 个 + 用户自定义）。 */
export interface TaskModeMode {
  id: string;
  name: string;
  desc: string;
  steps: TaskModeStep[];
  /** 内置模式不可覆盖、不可删除（后端 `builtin_mode()` 拦截）。 */
  builtin: boolean;
}

/**
 * `task_mode.save` 落盘后回传的那条记录。
 *
 * **不是 `TaskModeMode`**：后端 `task_mode_save` 写进 `cfg.app.task_modes` 的记录只有
 * `{id, name, steps}` 三个键（`desc` 与 `builtin` 由 `all_modes()` 在读出时补），
 * 所以这里照实际形状声明。要拿带 `desc`/`builtin` 的完整模式，去 `modes` 数组里按
 * `mode.id` 找——那是唯一有完整形状的地方。
 */
export interface SavedTaskMode {
  id: string;
  name: string;
  steps: TaskModeStep[];
}

/**
 * `task_mode.list` 的 `roles` 一条（后端 `summarizer.roles_view()`）。
 *
 * 只有公开角色，**不含退役行**：退役角色的中文名在 `summary.roles` 的
 * `retired_labels` 里单独产，两个载荷的语义不同，别在这里补一个 `display`。
 */
export interface TaskModeRole {
  key: string;
  name: string;
  tagline: string;
  passes: number;
  prompt_source: JsonValue;
  prompt_bytes: number;
  prompt_sha8: string;
}

/** `task_mode.list` / `select` 的完整载荷。 */
export interface TaskModeListResult {
  modes: TaskModeMode[];
  /** 当前选中的模式 id（`cfg.app.active_task_mode`）。 */
  active_id: string;
  /** 模块目录，顺序即后端 `MODULE_ORDER`。 */
  modules: TaskModeModule[];
  roles: TaskModeRole[];
  groups?: TaskModeModuleGroup[];
  styles?: Array<{ id: string; name: string }>;
  models?: Array<{ id: string; label: string }>;
  engines?: Array<{ id: string; label: string }>;
  /** 共享导出规格预设（内置 + 自定义），与 `clip.export_preset.list` 同一份。 */
  export_presets?: ClipExportPreset[];
}

export interface PendingReviewStepDetail {
  module: string;
  label: string;
  scope: string;
  eligible_kinds?: Array<"segment" | "highlight">;
}

export interface PendingClipReviewItem {
  review_id: string;
  pipeline_id: string;
  project_id: string;
  project_title: string;
  candidate_count: number;
  remaining_steps: string[];
  remaining_labels: string[];
  remaining_step_details?: PendingReviewStepDetail[];
  mode_id: string;
  created_at: string;
}

export interface PendingClipReviewsResult {
  items: PendingClipReviewItem[];
  count: number;
}

export interface TaskModeRunProjectsResult {
  pipeline_id?: string;
  job?: WbJobSnapshot;
  pending_merge?: PendingMergeItem;
  count: number;
}

export interface TaskModeConfirmReviewResult {
  review_id: string;
  pipeline_id: string;
  project_id: string;
  selected_count: number;
  resumed: boolean;
}

/** 待合并片段（`_register_pending` 里的 `segments` 一条）。 */
export interface PendingMergeSegment {
  path: string;
  name: string;
  project_id: string;
}

/**
 * 待确认合并队列的一条。
 *
 * `post_steps` **只在 `pending_merges` 载荷里出现**：`task_mode.waiting_merge`
 * 事件走 `_public_pending()`，那里逐字把 `post_steps` 剔掉了。所以这个键是可选的，
 * 消费方不得假设事件里一定有它。
 */
export interface PendingMergeItem {
  id: string;
  title: string;
  /** `auto` / `quick` / `precise`。 */
  mode: string;
  out_dir: string;
  segments: PendingMergeSegment[];
  /** 所属流水线；`_register_pending` 在流水线上下文里才写。 */
  pipeline_id?: string;
  post_steps?: TaskModeStep[];
  mode_id: string;
  collection_title: string;
  /** `%Y-%m-%dT%H:%M:%S` 本地时间字符串（后端 `time.strftime`，不是 ISO 8601 带时区）。 */
  created_at: string;
}

/**
 * `task_mode.pending_merges` 的载荷。
 *
 * `items` 与 `pending` 是**同一批对象的两个名字**（后端 `pending_merges()` 里
 * `"pending": items`），保留两个键只为兼容既有消费方；新增代码只读 `items`。
 */
export interface PendingMergesResult {
  items: PendingMergeItem[];
  pending: PendingMergeItem[];
  count: number;
}

/**
 * `job.retry` 命中父任务 `pipeline.run` 时的续跑摘要（后端 `resume_pipeline()`）。
 *
 * 子任务重试仍返回 `WbJobSnapshot`，所以 `job.retry` 的结果是这两者的联合。
 */
export interface PipelineResumeSummary {
  pipeline_id: string;
  /** 被续跑的那条父任务 id。 */
  resumed_from: string;
  /** 仍然存活、会继续跑的项目 id。 */
  projects: string[];
  /** 项目或源视频已删除、本次只跳过自己那几组的项目 id。 */
  skipped: string[];
  /** 产物仍在、被直接继承（不重跑）的步骤。 */
  inherited: Array<{ project_id: string; module: string }>;
}

/* ------------------------------------------------- 字幕样式 v2（P3-07 全量） */

/**
 * 一个 face（主字幕 / 副字幕）的完整字段集。
 *
 * 与 `video_workbench/core/styles.py` 的 `_face()` 逐字段对齐：那里的
 * `FACE_BOOL_KEYS` / `FACE_HEX_KEYS` / `FACE_FLOAT_KEYS` / `FACE_INT_KEYS`
 * 四张分族表就是这里的键集，多一个少一个都算契约漂移。
 *
 * **单位是 1080P 参考画布下的像素**（横屏 1920×1080 / 竖屏 1080×1920），
 * 不是导出高度下的像素——导出时由后端按目标高度换算，界面只按参考画布显示。
 */
export interface StyleFaceV2 {
  font: string;
  size: number;
  spacing: number;
  color: string;
  opacity: number;
  outline_color: string;
  outline_opacity: number;
  outline_width: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikeout: boolean;
  scale_x: number;
  scale_y: number;
  angle: number;
  blur: number;
  /** ASS numpad 编号 1–9。 */
  alignment: number;
  margin_l: number;
  margin_r: number;
  margin_v: number;
  /** 只能是 1（描边+阴影）或 3（实心框）。 */
  border_style: number;
  background_color: string;
  background_opacity: number;
  shadow_color: string;
  shadow_opacity: number;
  shadow_distance: number;
}

/** 圆角背景条（`mode === "rounded"` 时生效），对齐 `styles.py` 的 `_rounded()`。 */
export interface StyleRoundedV2 {
  font: string;
  size: number;
  text_color: string;
  bg_color: string;
  bg_alpha: number;
  corner_radius: number;
  padding_h: number;
  padding_v: number;
  margin_bottom: number;
  line_spacing: number;
  letter_spacing: number;
  primary_box: boolean;
  secondary_box: boolean;
}

/** 预览示意参数（`_preview()`）。三者都只影响预览，不影响成片。 */
export interface StylePreviewV2 {
  text_length: "short" | "medium" | "long";
  orientation: "landscape" | "portrait";
  background: "dark" | "light" | "image";
}

/** 一份完整字幕样式（schema v2）。`styles_core.normalize()` 的输出形状。 */
export interface StyleV2 {
  schema_version: number;
  id: string;
  name: string;
  mode: "ass" | "rounded";
  layout: "original_top" | "translated_top" | "original_only" | "translated_only";
  /** 主副字幕之间的垂直间距（参考画布像素）。 */
  vertical_gap: number;
  /** 由哪个内置预设派生；空串表示没有来源预设。 */
  base_preset_id: string;
  primary: StyleFaceV2;
  secondary: StyleFaceV2;
  rounded: StyleRoundedV2;
  preview: StylePreviewV2;
}

/** `style.save` / `style.render` 的局部补丁：字段可缺，face 也可只给一部分键。 */
export interface StylePatchV2 {
  schema_version?: number;
  id?: string;
  name?: string;
  mode?: string;
  layout?: string;
  vertical_gap?: number;
  base_preset_id?: string;
  primary?: Partial<StyleFaceV2>;
  secondary?: Partial<StyleFaceV2>;
  rounded?: Partial<StyleRoundedV2>;
  preview?: Partial<StylePreviewV2>;
}

/**
 * `style.list` 的一行。
 *
 * 后端 `style_list()` 返回的是**数组**（不是 `{items}` 信封），每行除摘要字段
 * 外还带完整 `config`——设置页的样式编辑器要能直接打开它，不再回查一次
 * `style.get`。摘要字段（`size`/`font`）取自 `config.primary`，是给列表
 * 快速渲染用的冗余投影。
 */
export interface StyleSummaryRow {
  id: string;
  name: string;
  mode: string;
  layout: string;
  builtin: boolean;
  size: number;
  font: string;
  config: StyleV2;
}

/** 预览画布尺寸（1280×720 / 720×1280），不是参考画布。 */
export interface StyleCanvas {
  width: number;
  height: number;
}

/** `style.fonts`：系统已装字体家族（只读注册表，不扫描字体文件）。 */
export interface StyleFontsResult {
  fonts: string[];
  count: number;
  /** 读不到字体列表时的说明；正常为空串。 */
  note: string;
}

/** `style.effective.get` 里的「实际会用的字体」：缺字体时说明退到了哪个后备。 */
export interface StyleActualFonts {
  fonts: Record<string, string>;
  missing: string[];
  fallback: string;
  note: string;
}

/** `style.get` / `style.save` 的共同外壳。 */
export interface StyleDetailResult {
  style: StyleV2;
  builtin: boolean;
  /** 软告警（例如圆角条过宽）；硬错误走 RPC 错误信封。 */
  warnings: string[];
  /** 这份样式对应的 `styles/{id}.json` 路径（可用于 `fs.reveal`）。 */
  file: string;
  canvas: StyleCanvas;
}

/** `style.save` 的结果：多一个 `renamed`（重名自动加序号）与落库行投影。 */
export interface StyleSaveResult extends StyleDetailResult {
  renamed: boolean;
  row: { id: string | null; name: string | null; mode: string | null };
}

/** `style.render`：真渲染一张 PNG 预览（有项目时抽真实帧 + 真实字幕）。 */
export interface StyleRenderResult {
  path: string;
  width: number;
  height: number;
  style_id: string;
  warnings: string[];
  /** 中间产物 ASS 路径。 */
  ass: string;
  bytes: number;
  /** 抽到的真实帧路径；空串表示退回色块背景。 */
  frame: string;
  real_frame: boolean;
  /** 退回示例文本 / 色块时的说明。 */
  note: string;
}

/** `style.effective.*` 的作用域：显式 style_id / 项目覆盖 / 全局。 */
export type StyleScope = "style_id" | "project" | "global";

/**
 * 有效样式（`style.effective.get`）。
 *
 * `canvas` 与 `reference` 是两个不同的东西：前者是预览示意图尺寸
 * （1280×720），后者是字号的实际基准（1920×1080）。只给 canvas 会让人以为
 * 「72 号」是按 1280 宽算的，换到成片上对不上。
 */
export interface StyleEffectiveResult {
  config: StyleV2;
  scope: StyleScope;
  inherited: boolean;
  base_preset_id: string;
  revision: string;
  global_revision: string;
  warnings: string[];
  actual_fonts: StyleActualFonts;
  canvas: StyleCanvas;
  reference: StyleCanvas;
}

/** `style.effective.put`：返回**保存后**的作用域（不是保存前解析到的那个）。 */
export interface StyleEffectivePutResult {
  config: StyleV2;
  scope: StyleScope;
  inherited: boolean;
  previous_scope: StyleScope;
  revision: string;
  warnings: string[];
  saved: boolean;
}

/** `style.effective.reset`：恢复继承后的有效样式。 */
export interface StyleEffectiveResetResult {
  config: StyleV2;
  scope: StyleScope;
  inherited: boolean;
  revision: string;
  warnings: string[];
  reset: boolean;
}

/* ------------------------------------------------- 术语表 / 缓存 / 提示词 */

/** `glossary.get`：原始行 + 解析后的配对，界面两处都要用。 */
export interface GlossaryResult {
  /** `"原文=译文"` 原始行，与配置里存的一字不差。 */
  entries: string[];
  pairs: Array<{ source: string; target: string }>;
  target: string;
  bilingual: boolean;
  layout: string;
}

/** `config.save()` 的回执（`glossary.put` 等落盘接口共用）。 */
export interface WbConfigSaveResult {
  path: string;
  ext: null;
  backup: null;
  bytes: number;
  schema_version: number;
}

/** `glossary.put` / `glossary.import_csv`：整表替换后的结果。 */
export interface GlossaryPutResult {
  entries: string[];
  count: number;
  saved: WbConfigSaveResult;
}

/** `subtitle.cache.stats`：字幕 AI 缓存占用。 */
export interface SubtitleCacheStatsResult {
  root: string;
  files: number;
  bytes: number;
  /** 已过期（下次启动会被清）的条目数。 */
  expired: number;
}

/** `subtitle.cache.clear`：清空字幕 AI 缓存。 */
export interface SubtitleCacheClearResult {
  root: string;
  removed: number;
  freed_bytes: number;
}

/** `summary.prompt.list` 的一行：包内一个提示词 txt 的真源信息。 */
export interface SummaryPromptRow {
  name: string;
  bytes: number;
  sha256: string;
  /** 被哪个角色绑走；空串表示躺在目录里没接进任何角色。 */
  bound_role: string;
  is_extra: boolean;
  in_map: boolean;
}

/* ------------------------------------------------------- LLM / 日志细形 */

/** `llm.models` 的一项（`normalize_models()` 的归一口径）。 */
export interface LlmModelEntry {
  id: string;
  owned_by: string;
}

/** `llm.test` 里结构化思考告警：只在「要求关思考却仍在思考」时非 null。 */
export interface LlmThinkingWarning {
  code: string;
  reasoning_tokens: number;
  message: string;
}

/** `app.log_tail` 的日志文件清单项（`log.list_logs()`）。 */
export interface LogFileEntry {
  name: string;
  path: string;
  bytes: number;
  /** epoch 秒。 */
  mtime: number;
}

/* --------------------------------------------------------------- RPC table */

/** M0 methods actually implemented by the Python sidecar. */
export const WB_M0_IMPLEMENTED_RPC_METHODS = ["app.info", "app.bootstrap", "app.shutdown"] as const;

/* ------------------------------------------ Phase 2 Q5–Q8：章节 HUD 增量 */

/** 章节卡触发模式：`chapter_card` = 仅章首弹出；`card_and_badge` = 章首大卡 + 迷你角标。 */
export type ClipHudMode = "chapter_card" | "card_and_badge";
export type ClipHudStyle = "dark" | "light" | "minimal";
export type ClipHudPosition = "top_left" | "top_right";

/**
 * `clip.export` / `clip.export.batch` / `clip.export.merged` 共用的 Phase 2 参数面。
 *
 * 三项任一为真时后端会把导出模式**静默升级到 `precise`**：HUD 要叠滤镜、
 * loudnorm 要重采样、章节元数据要重封装容器，`-c copy` 一样都做不了。
 * 前端因此必须同步锁 `precise` 并给出原因，不能让用户以为 fast 生效了。
 */
export interface ClipHudExportParams {
  hud_enabled?: boolean;
  hud_mode?: ClipHudMode;
  hud_style?: ClipHudStyle;
  hud_position?: ClipHudPosition;
  /** 3–10 秒，默认 5.0；越界由后端夹紧。 */
  hud_duration_sec?: number;
  loudnorm?: boolean;
  write_chapters?: boolean; strip_punctuation?: boolean;
}

/**
 * 候选行上本轮新增的字段。`clip.candidates` 的结果仍是 `JsonObject`（线格式已冻结），
 * 这里只把前端真正会读的字段写成类型，供 `toClipCandidate` 对齐。
 */
export interface ClipCandidateFields {
  /**
   * 画面副标题（Q8）：章节标题卡上标题下面那一行。
   * 后端 `_candidate_row` 三级回退 `notes.subtitle` → `summary` → `description`；
   * 没有就是空串，前端按「空串 = 没有副标题」处理。
   */
  subtitle?: string;
}

/** `clip.chapters.text` 的一行：时间码已格式化成 `MM:SS`。 */
export interface ClipChapterRow {
  index: number;
  start_ms: number;
  end_ms: number;
  timecode: string;
  title: string;
  subtitle: string;
}

export interface ClipChaptersTextResult {
  /** 回显这次算的是哪一种范围，前端不用自己猜。 */
  scope: "merged" | "candidate" | "project";
  project_id: string;
  candidate_id: string;
  candidate_ids: string[];
  total_ms: number;
  rows: ClipChapterRow[];
  /** B 站章节文本编辑器可直接粘贴的纯文本（标题 ≤ 16 字）；没有章节时是空串。 */
  text: string;
  /** 导出时因超出 16 字而被自动截断的章节条数。 */
  truncated_count?: number;
  /** 相邻章节起点间隔不足 5 秒的条数。 */
  short_gap_count?: number;
  /** 超出 B 站章节数量上限（默认 10 章）的章数。 */
  over_limit_count?: number;
  /** 本次检查的章节数量上限（默认 10）。 */
  max_count?: number;
}

/** `clip.chapters.compact` 的返回：一键合并相邻短章后的收敛统计。 */
export interface ClipChaptersCompactResult {
  scope: "merged" | "candidate" | "project";
  project_id: string;
  max_count: number;
  before_count: number;
  after_count: number;
  merged_pairs: number;
  remaining_over_limit: number;
  deleted_ids?: string[];
  survivor_candidate_id?: string;
  survivor_candidate_ids?: string[];
}

export interface ClipVisualLayout {
  recommended_hud_position: string;
  occupied_corners: string[];
  has_bottom_hardsub: boolean;
  safe_subtitle_margin_v: number | null;
  summary: string;
  source_fingerprint?: { size: number; mtime_ns: number };
  model?: string;
}

export interface ClipVisualLayoutResult {
  visual_layout: ClipVisualLayout;
  cache_hit: boolean;
}

export interface ClipHudPreviewResult {
  /** 大卡 PNG 的绝对路径（落在 `cache_root/hud/preview/`）。 */
  path: string;
  canvas_width: number;
  canvas_height: number;
  /** `render_*` 返回的是**卡片本身**（贴图），不是整幅画布；两者别混成一个字段。 */
  card_width: number;
  card_height: number;
  x: number;
  y: number;
  mode: ClipHudMode;
  style: ClipHudStyle;
  position: ClipHudPosition;
  aspect: string;
  /** 迷你角标只在 `card_and_badge` 下存在；`chapter_card` 明确回空串 + 0。 */
  badge_path: string;
  badge_width: number;
  badge_height: number;
  badge_x: number;
  badge_y: number;
  description: string;
}

export interface BiliAuthStatusResult {
  logged_in: boolean;
  mid: string;
  uname: string;
  face: string;
  vip_status: number;
  vip_label: string;
}

export interface BiliAuthQrGenerateResult {
  key: string;
  url: string;
  qr_data_url: string;
}

export interface BiliAuthQrPollResult extends BiliAuthStatusResult {
  status: "waiting" | "scanned" | "expired" | "confirmed" | "unknown";
  code: number;
  message: string;
}

export interface WbRpcMethodMap extends WbRpcMethodMapExtra {
  "bili.auth.status": { params?: { verify?: boolean }; result: BiliAuthStatusResult };
  "bili.auth.qr.generate": { params?: Record<string, never>; result: BiliAuthQrGenerateResult };
  "bili.auth.qr.poll": { params: { key: string }; result: BiliAuthQrPollResult };
  "bili.auth.cookies": {
    params: { sessdata: string; bili_jct: string; dedeuserid?: string };
    result: BiliAuthStatusResult;
  };
  "bili.auth.logout": { params?: Record<string, never>; result: { logged_in: false } };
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
      channels: NleChannelInfo[];
      apps: JsonObject;
      /** S1：5 通道联合类型；后端当前不返回时前端回落 "fcpxml"。 */
      default_channel?: "fcpxml" | "otio" | "premiere_xml" | "bundle" | "jianying";
    };
  };

  /* M6-0（D16 §16.1）：7 大业务页 + 设置页消费的既有 RPC 纯类型签名。
   * 全部已在 service.py:_register_rpc 注册；本段不新增通道、不改后端。 */

  // ---- 采集 / 导入 / 任务
  "download.backends": { params: undefined; result: DownloadBackendsResult };
  "download.bbdown.install": {
    params: { force?: boolean };
    result: Record<string, unknown>;
  };
  "download.resolve": { params: { url: string }; result: DownloadResolveResult };
  "download.start": {
    params: {
      url?: string;
      quality?: string;
      items?: JsonObject[] | null;
      up_name?: string;
      collection_title?: string;
      backend?: string;
      mode_id?: string;
      steps?: JsonObject[] | null;
      out_dir?: string;
      use_auto_subtitle?: boolean;
    };
    result: { job: WbJobSnapshot; count: number; title: string; pipeline?: JsonObject };
  };
  "import.local": {
    params: {
      paths?: string[];
      recursive?: boolean;
      mode_id?: string;
      steps?: JsonObject[] | null;
      out_dir?: string;
    };
    result: JsonObject;
  };

  /* D18 批次 1（#2 新建采集 / #19 下载批次重试）：8 条后端已注册的既有 RPC。
   * 纯类型增补——不新增通道、不改 sidecar、不改 service.py。 */
  "task_mode.list": { params: undefined; result: TaskModeListResult };
  "task_mode.select": { params: { mode_id: string }; result: TaskModeListResult };
  /** `id` 为空 = 新建；非空 = 覆盖那条自定义模式（内置模式会被后端 `CONFLICT` 拦下）。 */
  "task_mode.save": {
    params: { id?: string; name?: string; steps?: TaskModeStep[] | null };
    result: TaskModeListResult & { mode: SavedTaskMode };
  };
  "task_mode.delete": { params: { id: string }; result: TaskModeListResult & { deleted: string } };
  "task_mode.pending_merges": { params: undefined; result: PendingMergesResult };
  /**
   * 用户点「确认合并」。
   *
   * 两种入口：`pending_id` 命中队列；或者「合并片段」是模式第一步、前端还没有队列
   * 记录时直接给 `paths` + `post_steps`。两条路都要求至少两段素材。
   */
  "task_mode.confirm_merge": {
    params: {
      pending_id?: string;
      paths?: string[];
      mode?: string;
      title?: string;
      post_steps?: TaskModeStep[] | null;
      out_dir?: string;
    };
    result: { pending_id: string; job: WbJobSnapshot; started: boolean; pipeline_id?: string };
  };
  "task_mode.cancel_merge": {
    params: { pending_id: string };
    result: PendingMergesResult & { canceled: string };
  };
  "task_mode.run_projects": {
    params: {
      project_ids: string[];
      mode_id?: string;
      steps?: TaskModeStep[] | null;
      out_dir?: string;
      force_rerun?: boolean;
    };
    result: TaskModeRunProjectsResult;
  };
  "task_mode.pending_reviews": {
    params: undefined;
    result: PendingClipReviewsResult;
  };
  "task_mode.confirm_review": {
    params: { review_id: string; candidate_ids: string[] };
    result: TaskModeConfirmReviewResult;
  };
  "task_mode.cancel_review": {
    params: { review_id: string };
    result: PendingClipReviewsResult & { canceled: string };
  };
  /**
   * 只重跑失败项（`service.download_retry_failed`）。
   *
   * 失败项从父任务 `result.items` 里捞，已成功的不重下。`backend` 留空 = 跟随原批次；
   * `"bbdown"` 是手动兜底入口，**不会**因为 yt-dlp 失败就自动切。
   */
  "download.retry_failed": {
    params: { id: string; backend?: string };
    result: { job: WbJobSnapshot; count: number };
  };
  "job.list": { params: undefined; result: WbJobSnapshot[] };
  "job.get": { params: { id: string }; result: WbJobSnapshot };
  "job.cancel": { params: { id: string }; result: WbJobSnapshot };
  /**
   * D18 批次 1：父任务 `pipeline.run` 走「续跑」、子任务走「重试 + 回挂」。
   *
   * 两条路的结果形状不同：子任务返回新的 `WbJobSnapshot`；父任务返回
   * `PipelineResumeSummary`（`resume_pipeline()` 的返回）。消费方必须按
   * `pipeline_id` 是否存在来分支，不能当快照读。
   */
  "job.retry": { params: { id: string }; result: WbJobSnapshot | PipelineResumeSummary };
  "job.demo.submit": { params: { seconds?: number }; result: WbJobSnapshot };

  // ---- 素材库
  "library.get": { params: { id: string }; result: JsonObject };
  "library.archive": { params: { ids?: string[]; archived?: boolean }; result: LibraryArchiveResult };
  "library.delete_preview": {
    params: { ids?: string[]; query?: string; stage?: string; collection?: string; group?: string };
    result: LibraryDeletePreviewResult;
  };
  "library.delete_many": {
    params: {
      ids?: string[];
      query?: string;
      stage?: string;
      collection?: string;
      group?: string;
      expect_total: number;
    };
    result: LibraryDeleteManyResult;
  };

  // ---- 字幕台
  "subtitle.get": { params: { project_id?: string }; result: JsonObject };
  "subtitle.save": { params: { project_id?: string; segments?: JsonObject[] }; result: JsonObject };
  "subtitle.op": {
    params: {
      project_id?: string;
      op?: string;
      segment_id?: string;
      segment_ids?: string[];
      at_ms?: number;
      offset_ms?: number;
      pattern?: string;
      replacement?: string;
      text?: string;
      regex?: boolean;
      case_sensitive?: boolean;
      segment?: JsonObject;
    };
    result: JsonObject;
  };
  "subtitle.split": {
    params: { project_id?: string; segment_ids?: string[]; allow_no_words?: boolean | string | null };
    result: { job: WbJobSnapshot; segments: number; model: string };
  };
  "subtitle.split.apply": {
    params: { project_id?: string; segments?: JsonObject[]; accepted_ids?: string[]; job_id?: string };
    result: JsonObject;
  };
  "subtitle.split.dismiss": { params: { project_id?: string; job_id?: string }; result: JsonObject };
  "subtitle.optimize": {
    params: {
      project_id?: string;
      batch_size?: number;
      segment_ids?: string[];
      auto_apply?: boolean | null;
      extra_context?: string;
      retry_job_id?: string;
    };
    result: { job: WbJobSnapshot; segments: number; model: string };
  };
  "subtitle.optimize.apply": {
    params: {
      project_id?: string;
      changes?: JsonObject[];
      accepted_ids?: string[];
      job_id?: string;
      skip_stale?: boolean;
    };
    result: JsonObject;
  };
  "subtitle.optimize.dismiss": { params: { project_id?: string; job_id?: string }; result: JsonObject };
  "subtitle.rollback": { params: { id: string }; result: JsonObject };
  "subtitle.translate": {
    params: {
      project_id?: string;
      target?: string;
      layout?: string;
      batch_size?: number;
      segment_ids?: string[];
      extra_context?: string;
      mode?: string;
    };
    result: { job: WbJobSnapshot; target: string; source: string; segments: number; model: string };
  };
  "subtitle.translation": { params: { project_id?: string; target?: string }; result: JsonObject };
  "subtitle.translation.apply": {
    params: {
      project_id?: string;
      target?: string;
      layout?: string;
      accepted_ids?: string[];
      overrides?: Record<string, string>;
    };
    result: JsonObject;
  };
  "subtitle.export": {
    params: {
      project_id?: string;
      formats?: string[];
      mode?: string;
      height?: number; width?: number;
      style_id?: string;
      language?: string;
      out_dir?: string;
      strip_punctuation?: boolean;
    };
    result: JsonObject;
  };
  "audio.peaks": { params: { project_id?: string; refresh?: boolean }; result: JsonObject };
  "transcribe.start": {
    params: {
      project_ids?: string[];
      model?: string;
      language?: string;
      device?: string;
      compute_type?: string;
      vad?: boolean | null;
      word_timestamps?: boolean | null;
      engine?: string;
      hotwords?: string[] | null;
      force?: boolean;
    };
    result: { jobs: WbJobSnapshot[]; count: number; skipped: Array<{ project_id: string; reason: string }> };
  };
  "transcribe.models": { params: undefined; result: JsonObject };
  /**
   * 起一条模型下载任务（`model.download`）。
   *
   * **任务本身是「下模型 + 顺手把底座装上」二合一**（进度 0.01→0.15 装底座、
   * 0.15→0.99 下权重），所以「能不能空返」必须同时看权重与底座：本地导入过权重
   * （`downloaded=true`）但底座没装时后端**仍然返回非空 job**。前端只能按
   * `!result.job` 短路，不能只看 `result.downloaded === true`。
   *
   * `name` 留空跟随 `transcribe.model`。
   */
  "transcribe.model.download": {
    params?: { name?: string };
    result: { job: WbJobSnapshot | null; downloaded: boolean; name: string };
  };
  /** 删本地模型。`name` 必填（留空报 VALIDATION）。 */
  "transcribe.model.remove": {
    params?: { name?: string };
    result: { name: string; removed: boolean; bytes_freed: number };
  };
  /**
   * **旧名薄转发**：等价于 `transcribe.runtime.install(variant="auto")`。
   *
   * 名字留着是因为桌面壳与首启向导按它调用；语义已经换成「装推理底座」——显卡走底座
   * 自带的 Vulkan，不再单独下载 cuBLAS / cuDNN。
   */
  "transcribe.cuda.install": { params: undefined; result: { job: WbJobSnapshot } };
  // 双入口转录：可用语言清单（后端 transcribe_languages()，无入参）。
  "transcribe.languages": { params: undefined; result: JsonObject };
  "transcribe.hardware": { params: undefined; result: JsonObject };
  /** 推理底座（CrispASR runtime）全量状态：版本 / 活跃变体 / 熔断 / 候选下载源。 */
  "transcribe.runtime.status": { params: undefined; result: JsonObject };
  /**
   * 安装推理底座。不在 RPC 里同步装：起 `runtime.install` 任务，走 `job.get` 轮询、
   * `job.cancel` 取消。
   *
   * `variant` 缺省 `auto`（带 Vulkan → CPU 的自动降级保险丝）；`force` 是
   * 「明知已装也要重装」。已就绪且未 force 时 `job` 为 null。
   */
  "transcribe.runtime.install": {
    params?: { variant?: "auto" | "vulkan" | "cpu" | "cpu-legacy"; force?: boolean };
    result: { job: WbJobSnapshot | null; ready: boolean; variant: string };
  };
  /** 离线导入本地底座 `.zip`（同步返回；`variant="auto"` 按 SHA256 认包）。 */
  "transcribe.runtime.import": { params: { path: string; variant?: string }; result: JsonObject };
  /** 手动导入单个权重文件（按 SHA256 认件，不按文件名；`name="auto"` 反查）。 */
  "transcribe.model.import": {
    params: { path: string; name?: "auto" };
    result: {
      name: string;
      filename: string;
      path: string;
      bytes: number;
      sha256: string;
      engine: string;
      companions_missing: string[];
    };
  };
  /** 只读扫描旧版语音引擎残留目录（只认登记过的那几个名字，不递归）。 */
  "transcribe.legacy.scan": {
    params: undefined;
    result: {
      has_legacy: boolean;
      total_bytes: number;
      total_label: string;
      items: Array<{ name: string; path: string; bytes: number; label?: string }>;
    };
  };
  /**
   * 删除旧版残留目录。**`confirmed` 必须为 true**，否则后端报
   * `err.LEGACY_CLEAN_CONFIRM` —— 这是不可撤销的磁盘删除。
   */
  "transcribe.legacy.clean": {
    params: { confirmed: boolean };
    result: {
      removed: string[];
      bytes_freed: number;
      bytes_freed_label: string;
      items: Array<{ name: string; path: string; bytes: number; label?: string }>;
    };
  };
  // 字幕台闭环：导出后在系统文件管理器里定位产物（后端校验路径是否在已授权导出目录内）。
  "subtitle.reveal_export": { params: { path: string }; result: JsonObject };
  /** 术语表：原始行 + 解析后的配对（设置页「术语表」卡片）。 */
  "glossary.get": { params: undefined; result: GlossaryResult };
  /**
   * 整表替换术语表并落盘。
   *
   * 非法行（不是「原文=译文」）在这里就被挡掉并整批拒收——不要静默少一条，
   * 那会让用户以为翻译时术语没生效是模型的问题。
   */
  "glossary.put": { params?: { entries?: string[] }; result: GlossaryPutResult };
  /** 从 CSV 导入。表头可有可无，只认「第一列=原文，第二列=译文」；`merge` 按原文键合并。 */
  "glossary.import_csv": {
    params?: { path?: string; merge?: boolean };
    result: GlossaryPutResult;
  };
  /** 导出术语表 CSV；`path` 留空落到 `<media_root>/glossary.csv`。 */
  "glossary.export_csv": { params?: { path?: string }; result: { path: string; count: number } };
  /** 字幕 AI 缓存占用（条目数 / 字节 / 过期数）。 */
  "subtitle.cache.stats": { params: undefined; result: SubtitleCacheStatsResult };
  /** 清空字幕 AI 缓存，返回删掉的条目数与释放字节数。 */
  "subtitle.cache.clear": { params: undefined; result: SubtitleCacheClearResult };
  // 字幕台闭环 + 设置页「字幕样式」Tab：样式清单（后端 style_list()，无入参）。
  // **返回的是数组**，不是 { items } 信封；每行带完整 StyleV2 config。
  "style.list": { params: undefined; result: StyleSummaryRow[] };
  /** 单份样式（含内置预设回退）：`id` 留空走 `subtitle.default_style`。 */
  "style.get": { params?: { id?: string }; result: StyleDetailResult };
  /**
   * 新建或整份覆盖保存一份样式。
   *
   * 三处一起写（内存 config / `wb_style` 行 / `styles/{id}.json`）——少一处
   * 就会出现「列表里有、导出后换机器丢了」或反之。内置样式不可改（后端 CONFLICT），
   * 要先复制一份。重名会自动加「 2」「 3」序号，`renamed` 说明这次改了名。
   */
  "style.save": {
    params?: { id?: string; name?: string; config?: StylePatchV2 };
    result: StyleSaveResult;
  };
  /** 删除一份样式（库行 + json 文件）。内置样式由后端拒绝。 */
  "style.delete": { params?: { id?: string }; result: { id: string | null; removed: true } };
  /** 从 JSON 文件导入；永远生成新 id（不覆盖同名样式）。 */
  "style.import": { params?: { id?: string; path?: string }; result: StyleSaveResult };
  /** 导出到 `path`；留空落到 `<media_root>/styles/{id}.json`。给了路径必须落在媒体/缓存目录内。 */
  "style.export": {
    params?: { id?: string; path?: string };
    result: { path: string; bytes: number; builtin: boolean; style: StyleV2 };
  };
  /** 系统已装字体家族（只读注册表，不扫描字体文件）。 */
  "style.fonts": { params: undefined; result: StyleFontsResult };
  /**
   * 真渲染一张 PNG 预览（ffmpeg + ASS）。
   *
   * 有 `project_id` 时抽该时刻真实帧、用该时刻真实字幕文本；抽不出来退回色块
   * 背景 + 示例文本，并在 `note` 里说清楚——「预览」不该被素材缺失卡死。
   * `time_ms` 为 -1 表示不带时刻（取最近一条字幕、第 0 秒的帧）。
   * 返回的 `path` 是本地文件路径，界面要用 `fs.media` 转 `wb-media://` 才能显示。
   */
  "style.render": {
    params?: { id?: string; config?: StylePatchV2; text?: string; project_id?: string; time_ms?: number };
    result: StyleRenderResult;
  };
  /** 当前作用域的有效样式。**只读**：查看项目不会创建覆盖。 */
  "style.effective.get": { params?: { project_id?: string }; result: StyleEffectiveResult };
  /**
   * 保存当前作用域：`project_id` 空 = 全局（写 `subtitle.default_style_config`），
   * 非空 = 项目覆盖。`revision` 是乐观锁，与当前指纹不符时报 CONFLICT。
   * 无效配置**不落盘**，上一份有效配置原样保留。
   */
  "style.effective.put": {
    params?: { project_id?: string; config?: StylePatchV2; base_preset_id?: string; revision?: string };
    result: StyleEffectivePutResult;
  };
  /** 恢复继承：项目清空覆盖回全局，全局清掉工作配置回内置 default。 */
  "style.effective.reset": { params?: { project_id?: string }; result: StyleEffectiveResetResult };

  // ---- 总结台（双模式）
  "summary.models": { params: undefined; result: JsonObject };
  "summary.start": {
    params: {
      project_id?: string;
      role?: string;
      /** 兼容旧调用：显式传一批弹幕正文；空数组 = 交给 use_danmaku / 配置决定。 */
      danmaku?: string[];
      /** D17.1：null/缺省跟随 collect.danmaku.enabled；false 显式关闭自动弹幕。 */
      use_danmaku?: boolean | null;
      /**
       * 附加提示词开关，对应 service.py 的 SummaryStartParams.extra_prompt（service.py:637）。
       * None/缺省 ＝ 跟随 config.llm.extra_prompt；false 是"明确不用"，与"没传"不是一种状态。
       */
      extra_prompt?: boolean | null;
      model?: string;
      /** S3-A additive：总结输出语言（"zh-CN" | "en-US"）；缺省由后端按配置决定。 */
      summary_language?: string;
    };
    result: { job: WbJobSnapshot; role: string; model: string; provider: string; segments: number };
  };
  "summary.get": {
    params: {
      /** 项目 id。 */
      id: string;
      /** 可选：只读查看指定历史版本；不传 = 当前版。绝不移动库里的当前指针。 */
      summary_id?: string;
    };
    result: {
      found: boolean;
      summary: JsonObject;
      versions: JsonObject[];
      totals: JsonObject;
      /** 当前版 id（即使 summary_id 指向旧版，这里仍是库里的当前指针）。 */
      current_id: string;
      danmaku: {
        available: boolean;
        count: number;
        cached: boolean;
        can_fetch: boolean;
        enabled: boolean;
        source: string;
        note: string;
      };
    };
  };
  "summary.versions": { params: { id: string }; result: JsonObject };
  "summary.refine": {
    params: { project_id?: string; requirement?: string; role?: string; summary_id?: string; model?: string };
    result: { job: WbJobSnapshot; requirement: string; base: JsonValue };
  };
  "summary.restore": { params: { project_id?: string; summary_id?: string }; result: JsonObject };
  "summary.export": {
    params: {
      /** 单集导出：项目 id；与 collection_id 二选一。 */
      project_id?: string;
      /** 合集导出：合集 id 或合集名；与 project_id 二选一。 */
      collection_id?: string;
      /** 可选：导出指定历史版本；不传 = 当前版。 */
      summary_id?: string;
      include_frames?: boolean;
      max_frames?: number;
      format?: "folder" | "zip";
      /** 可选：绝对路径；不传走配置/项目导出目录。 */
      out_dir?: string;
    };
    result: JsonObject;
  };
  "summary.roles": {
    params: undefined;
    result: {
      roles: JsonObject[];
      default: string;
      configured_unrecognized: string;
      configured_hint: string;
      /** S3-A additive：configured_hint 的语义码（i18n 词条 key）；缺省 = 旧后端。 */
      configured_hint_code?: string;
      /** S3-A additive：configured_hint_code 的占位值。 */
      configured_hint_params?: Record<string, JsonPrimitive>;
      retired: string[];
      retired_labels: Array<{ key: string; display: string }>;
      extra_prompt: boolean;
    };
  };
  "summary.light.probe": { params: { url?: string }; result: JsonObject };
  "summary.light.prepare": {
    params: { url?: string; lang?: string; path?: string; use_auto_subtitle?: boolean };
    result: JsonObject;
  };
  "summary.notes.stats": { params: undefined; result: JsonObject };
  /** 清空预读缓存（只删磁盘那一层，内存里那份预读结果不动）。 */
  "summary.notes.clear": { params: undefined; result: { removed: number } };
  /** 包内 6 个提示词 txt 的清单：字节数、sha256、被谁绑走、是不是附加。 */
  "summary.prompt.list": { params: undefined; result: { prompts: SummaryPromptRow[] } };

  // ---- 合集综述
  "collection.list": {
    params: undefined;
    result: {
      collections: Array<{
        title: string;
        collection_id: string;
        items: number;
        summarized: number;
        ready: boolean;
        has_overview: boolean;
        version: number;
        updated_at: string;
        children: Array<{
          id: string;
          title: string;
          stage: string;
          bvid: string;
          has_summary: boolean;
          one_line: string;
        }>;
      }>;
    };
  };
  "summary.collection.overview": {
    params: { collection?: string; role?: string; extra?: string; model?: string };
    result: {
      job: WbJobSnapshot;
      collection: string;
      items: number;
      model: string;
      provider: string;
      role: string;
    };
  };
  "summary.collection.get": { params: { id: string }; result: JsonObject };

  // ---- 切片台
  /**
   * 长录播 B+C 改造（Batch 1-4 已落地）后的完整参数面。
   *
   * 与 service.py 的 ClipAnalyzeParams 逐字对齐：
   *   - mode："" | "auto" | "single" | "chunked"，空串等同 auto；
   *   - stage："chapters"（只分章）| "full"（分章 + 章内高光）；
   *   - compact 只在 stage="full" 时可用（后端会报 VALIDATION，不是静默吞掉）；
   *   - compact_level："" | "light" | "standard" | "aggressive"，空串回退配置。
   *   - chapter_granularity："" | "compact" | "long" | "natural"，大章聚类粒度，
   *     空串回退配置 clip.chapter_granularity；只影响 REDUCE 的聚类导向，
   *     大章起止永远由子小节时间包络硬算，模型给的起止不采信。
   * count 放宽成 number | null：null = 走配置 clip.candidate_count。
   */
  "clip.analyze": {
    params: {
      project_id?: string;
      kinds?: string[];
      count?: number | null;
      refine?: boolean | null;
      require_summary?: boolean;
      mode?: "" | "auto" | "single" | "chunked";
      stage?: "chapters" | "full";
      compact?: boolean;
      compact_level?: "" | "light" | "standard" | "aggressive";
      chapter_granularity?: "" | "compact" | "long" | "natural";
    };
    result: { job: WbJobSnapshot };
  };
  /**
   * 读一个项目的全部候选。每个候选除既有字段外还带：
   *   parent_id（highlight 挂靠的章节）、ranges（多段有效区间）、
   *   effective_ms / is_multi_range / compacted，
   * 以及 notes 里的 origin / compact_level / original_ranges / dropped_ranges。
   * Phase 2 Q8 起每个候选行还带 `subtitle`（画面副标题，见 `ClipCandidateFields`）。
   */
  "clip.candidates": { params: { id: string }; result: JsonObject };
  /**
   * 手工合章：把 2 条以上同项目 segment 小节合并成一个大章（决策 #6）。
   * 新大章 parent_id=null、notes.tier="chapter"，起止取被并小节的 min/max；
   * 被并小节 parent_id 指向新大章并标 notes.tier="section"。
   * 返回里的 candidate / chapter 是同一份新大章快照，merged 是成功挂靠的节数。
   */
  "clip.chapter.merge": {
    params: { project_id?: string; section_ids?: string[]; title?: string };
    result: JsonObject;
  };
  /**
   * 改候选。ranges 是多段的权威坐标：给了就以它为准，后端会自动用外包络回写
   * start_ms / end_ms，并且不再接受单独的 start/end 覆盖。
   * parent_id：不传 / null 不改；"" 清空；非空须指向同项目的 segment。
   * subtitle（Q8）：不传 / null 不改；"" 明确清空；非空写入 notes.subtitle。
   */
  "clip.update": {
    params: {
      id?: string;
      start_ms?: number | null;
      end_ms?: number | null;
      title?: string | null;
      subtitle?: string | null;
      score?: number | null;
      status?: string;
      align?: string;
      ranges?: Array<{ start_ms: number; end_ms: number; label?: string; reason?: string }> | null;
      parent_id?: string | null;
    };
    result: JsonObject;
  };
  /** 对一条 segment 章节抽高光（异步任务 clip.highlights）。 */
  "clip.highlights": {
    params: { candidate_id: string; count?: number; refine?: boolean | null };
    result: { job: WbJobSnapshot };
  };
  /** 单章去水重组（异步任务 clip.compact）；level 空串回退配置 clip.compact_level。 */
  "clip.compact": {
    params: {
      candidate_id: string;
      level?: "" | "light" | "standard" | "aggressive";
      min_keep_ms?: number | null;
      min_cut_gap_ms?: number | null;
    };
    result: { job: WbJobSnapshot };
  };
  /** 还原整章未去水（同步）：按 notes.original_ranges 回写并清掉去水备注。 */
  "clip.compact.restore": {
    params: { candidate_id: string };
    result: { candidate: JsonObject };
  };
  /** 按主题全片聚合一条新的多段 segment（异步任务 clip.topic.compile）。 */
  "clip.topic.compile": {
    params: {
      project_id: string;
      topic: string;
      max_duration_sec?: number;
      chapter_ids?: string[] | null;
    };
    result: { job: WbJobSnapshot };
  };
  /** 单条候选的视觉精析（异步任务 clip.refine）。 */
  "clip.refine": {
    params: { candidate_id: string };
    result: { job: WbJobSnapshot };
  };
  "clip.create": {
    params: {
      project_id?: string;
      kind?: string;
      start_ms?: number;
      end_ms?: number;
      title?: string;
      align?: string;
      /** 画面副标题（Q8）：章节标题卡上的第二行，落 notes.subtitle。 */
      subtitle?: string;
    };
    result: JsonObject;
  };
  /**
   * 删候选。cascade=false（默认）只删当前节点，直接子节点 parent_id 置 null 上浮；
   * cascade=true 级联删未锁定后代，已锁定的子节点保留并上浮（锁优先于级联）。
   * 返回 deleted（被删节点 id）/ deleted_count / skipped（因锁定保留的 id 列表）/
   * skipped_count / cascade。
   */
  "clip.delete": { params: { id: string; cascade?: boolean }; result: JsonObject };
  "clip.export": {
    params: {
      project_id?: string;
      candidate_id?: string;
      mode?: string;
      subtitle_mode?: string;
      aspect?: string;
      vertical_mode?: string;
      crop_x?: number;
      style_id?: string;
      bgm?: string;
      bgm_volume?: number;
      bgm_duck?: boolean | null;
      fade_ms?: number;
      output_name?: string;
      out_dir?: string;
    } & ClipHudExportParams;
    result: { job: WbJobSnapshot };
  };
  "clip.export.batch": {
    params: {
      project_id?: string;
      candidate_ids?: string[];
      mode?: string;
      subtitle_mode?: string;
      aspect?: string;
      vertical_mode?: string;
      crop_x?: number;
      style_id?: string;
      skip_exported?: boolean;
      bgm?: string;
      bgm_volume?: number;
      bgm_duck?: boolean | null;
      fade_ms?: number;
      out_dir?: string;
    } & ClipHudExportParams;
    result: { batch_id: string; jobs: Array<{ candidate_id: string; job_id: string; name: string }>; skipped: Array<{ candidate_id: string; reason: string }>; submitted: number; estimate_bytes: number };
  };
  /**
   * Q8：把勾选的多个切片（或整片全部 segment）合并成**一条**带章节的成片。
   * `candidate_ids` 传空 / null 时按全片所有 segment 章节按时间排序合并。
   * 与 `clip.export.batch` 的分工：batch 是「N 条 → N 个文件」，这里是「N 条 → 1 个文件」。
   */
  "clip.export.merged": {
    params: {
      project_id?: string;
      candidate_ids?: string[] | null;
      mode?: string;
      subtitle_mode?: string;
      aspect?: string;
      vertical_mode?: string;
      crop_x?: number;
      style_id?: string;
      bgm?: string;
      bgm_volume?: number;
      bgm_duck?: boolean | null;
      fade_ms?: number;
      output_name?: string;
      out_dir?: string;
    } & ClipHudExportParams;
    result: { job: WbJobSnapshot; merged_from: string[] };
  };
  /**
   * 只读：把章节渲成 B 站简介可直接粘贴的纯文本，不导出、不落盘、不改库。
   * 范围优先级：`candidate_ids` 非空 → `candidate_id` 非空 → 只给 `project_id`。
   */
  "clip.chapters.text": {
    params: { project_id?: string; candidate_id?: string; candidate_ids?: string[] };
    result: ClipChaptersTextResult;
  };
  /** 一键合并相邻短章至 ≤max_count（默认 10），不静默丢弃任何章节内容。 */
  "clip.chapters.compact": {
    params: { project_id?: string; candidate_id?: string; candidate_ids?: string[]; max_count?: number };
    result: ClipChaptersCompactResult;
  };
  /** 整片版式与遮挡感知（决策 Q5-1A）：缓存于项目根 visual_layout.json，缓存命中不重跑 VLM。 */
  "clip.visual.layout": {
    params: { project_id?: string; force?: boolean };
    result: ClipVisualLayoutResult;
  };
  /**
   * 只读：渲一张章节卡 PNG 落 `cache_root/hud/preview/`，返回路径与尺寸。
   * `aspect` 只认 `16x9` / `9x16`——`1x1` 会被后端 `normalize_aspect` 判 VALIDATION，
   * 所以前端必须先映射，不能把导出画幅原样透传。
   */
  "clip.hud.preview": {
    params: {
      project_id?: string;
      candidate_id?: string;
      index?: number;
      title?: string;
      subtitle?: string;
      hud_mode: ClipHudMode;
      hud_style: ClipHudStyle;
      hud_position: ClipHudPosition;
      aspect?: "16x9" | "9x16";
    };
    result: ClipHudPreviewResult;
  };
  "clip.exports": { params: { project_id?: string }; result: JsonObject };
  /** 共享导出规格预设：内置（只读）+ 自定义。 */
  "clip.export_preset.list": { params: undefined; result: ClipExportPresetListResult };
  /** 保存自定义预设：名称非空且唯一，18 项字段严格校验。 */
  "clip.export_preset.save": { params: ClipExportPresetSaveParams; result: ClipExportPresetSaveResult };
  /** 删除自定义预设；引用它的自定义模式就地固化为解析后的 18 项。 */
  "clip.export_preset.delete": {
    params: ClipExportPresetDeleteParams;
    result: ClipExportPresetDeleteResult;
  };
  "clip.deliver": {
    params: {
      project_id?: string;
      candidate_id?: string;
      channel?: string;
      place_in_app?: boolean;
      /** S1 多选：显式传入时必须非空；长度 1 仍按单选兼容。 */
      candidate_ids?: string[];
      order_mode?: "timeline" | "selection";
    };
    result: JsonObject;
  };
  "clip.focus": { params: { project_id?: string }; result: JsonObject };
  "clip.focus.save": {
    params: {
      project_id?: string;
      focus?: Array<{ t_ms: number; x: number; manual?: boolean }>;
      clear?: boolean;
    };
    result: JsonObject;
  };
  "clip.focus.analyze": {
    params: {
      project_id?: string;
      enhance?: boolean | null;
      subject?: string;
    };
    result: { job: WbJobSnapshot };
  };
  "clip.focus.subject": {
    params: { project_id?: string; subject?: string };
    result: JsonObject;
  };
  "clip.copy": {
    params: { candidate_id: string; regenerate?: boolean };
    result: JsonObject;
  };
  "clip.copy.save": {
    params: {
      candidate_id: string;
      title?: string;
      description?: string;
      tags?: string[];
    };
    result: JsonObject;
  };
  "clip.cover": {
    params: { candidate_id: string; at_ms?: number };
    result: JsonObject;
  };
  "clip.cover.frames": {
    params: { candidate_id: string; count?: number };
    result: JsonObject;
  };
  "clip.cover.upload": {
    params: { candidate_id: string; path: string };
    result: JsonObject;
  };

  // ---- 合并导出
  "merge.sources": { params: { project_id?: string; query?: string }; result: JsonObject };
  "merge.preflight": {
    params: { paths?: string[]; width?: number; height?: number; fps?: number };
    result: JsonObject;
  };
  "merge.start": {
    params: {
      paths?: string[];
      mode?: string;
      out_dir?: string;
      out_name?: string;
      width?: number;
      height?: number;
      fps?: number;
    };
    result: JsonObject;
  };
  "merge.list": { params: undefined; result: JsonObject };
  /** 打开合并成片所在目录；后端 merge_reveal_output(merge_id)。 */
  "merge.reveal_output": { params: { merge_id?: string }; result: { path: string } };

  // ---- 发布
  "publish.resolve_video": { params: { video?: string }; result: JsonObject };
  "publish.preview": {
    params: { project_id: string; summary_id?: string; confirmed?: boolean };
    result: JsonObject;
  };
  "publish.note": {
    params: {
      project_id: string;
      note_pk?: string;
      summary_id?: string;
      title?: string;
      summary?: string;
      content?: string;
      video?: string;
      bvid?: string;
      aid?: string;
    };
    result: JsonObject;
  };
  "publish.list": { params: { project_id?: string }; result: JsonObject };
  "publish.get": { params: { id: string; confirmed?: boolean }; result: JsonObject };
  "publish.publish": { params: { id: string; confirmed?: boolean }; result: JsonObject };
  /** 与 service.py 的 PublishRecordsParams（service.py:731，limit 默认 50）一致。 */
  "publish.records": { params: { limit?: number }; result: JsonObject };
  /** 与 service.py 的 PublishRegenerateParams（service.py:687，part 默认 "all"｜"summary"｜"title"）一致。 */
  "publish.regenerate": { params: { id: string; part?: string }; result: JsonObject };
  "publish.delete": { params: { id: string }; result: JsonObject };
  /**
   * 撤回已发布笔记，对应 service.py 的 PublishWithdrawParams（service.py:727，只有 id）。
   * 分发注册见 service.py:1549。
   */
  "publish.withdraw": { params: { id: string }; result: JsonObject };

  // ---- 设置 / 系统
  "app.settings.get": { params: undefined; result: JsonObject };
  "app.settings.put": { params: { values?: JsonObject }; result: JsonObject };
  "app.skin.set": { params: { skin: string }; result: JsonObject };
  /**
   * 用系统默认浏览器打开外链，对应 service.py 的 OpenUrlParams（service.py:314，只有 url）。
   * 分发注册见 service.py:1556；发布台与总结台的引用链接都走它。
   */
  "app.open_url": { params: { url: string }; result: JsonObject };
  "app.diagnostics": { params: { path?: string; log_lines?: number }; result: JsonObject };
  /**
   * 最近若干行日志（已脱敏）。设置页「最近日志」的查看与复制用它。
   *
   * `lines` 会被后端夹到 1–2000（默认 200）。返回的 `text` 是脱敏后的整段，
   * `files` 是日志目录里的文件清单（新的在前）。
   */
  "app.log_tail": {
    params?: { lines?: number };
    result: {
      file: string;
      dir: string;
      lines: number;
      text: string;
      files: LogFileEntry[];
    };
  };
  /**
   * Phase 2 S2：首次启动向导的体检载荷（纯只读：不改配置、不下载、不发请求）。
   *
   * `runtime` 由窗口外壳传：`"electron"` 时 WebView2 那一步取 `skipped`
   * 且不算阻塞（Electron 自带 Chromium）；`""` 与 `"pywebview"` 逐字节等价于
   * 老行为。判定只有一份，在 `core/onboard.py` 的 `report`。
   */
  "app.onboard": {
    params?: { runtime?: "" | "pywebview" | "electron" };
    result: OnboardReport;
  };
  /** 记下「看过了」；跳过一次也算看过，否则每次启动都弹窗。 */
  "app.onboard.done": {
    params?: { skipped?: boolean };
    result: { onboarded: true; skipped: boolean };
  };
  /**
   * 把内置示例素材导入素材库，返回那个项目的 id（首次启动向导用）。
   *
   * 素材不在就报 `skipped_reason`、**不抛**：示例素材是加分项不是可用前提。
   */
  "app.demo.import": { params?: { language?: string }; result: DemoImportResult };
  /** Phase 0：从旧目录只读导入（第 147 条 RPC；D2.2 1A：参数/结果精确形状）。 */
  "app.legacy_import.run": {
    params: { include_credential?: boolean };
    result: {
      imported_tables: Record<string, number>;
      credential_imported: boolean;
      source_dir: string;
    };
  };
  /**
   * 「获取可用模型」：问这家密钥能用哪些模型。
   *
   * 和 `llm.test` 一样指名某张服务商卡；区别是**不需要模型名**——用户点它的时候
   * 正是还不知道有哪些模型。只校验地址 + 密钥，不走 `require()`。
   * 参数放宽成可选对象是为了兼容旧的无参调用（旧调用跟随当前生效服务商）。
   */
  "llm.models": {
    params?: { provider?: string; base_url?: string; api_key?: string };
    result: { provider: string; base_url: string; models: LlmModelEntry[]; count: number };
  };
  /**
   * Phase 2 S2：零 key 探测本机模型服务（Ollama / LM Studio 并发问一遍）。
   *
   * 渲染层不许直连 127.0.0.1（CSP `connect-src 'none'`），探测只能走这条。
   * 不抛：连不上是本机常态，报 `reachable=false` + `error`。
   * 注入的地址同样过回环校验，不是任意地址的 SSRF 跳板。
   */
  "llm.local.probe": {
    params?: { ollama_url?: string; lmstudio_url?: string };
    result: { probed: LlmProbeService[]; count: number };
  };
  /**
   * 设置页的「测试连接」。失败必须说清是没配还是连不上（`LLM_NOT_CONFIGURED` /
   * `LLM_AUTH` / `NETWORK` / `LLM_TIMEOUT` 分类原样透出）。
   *
   * `provider` 指名某张服务商卡；留空用当前生效那家。打的是这家自己的地址与密钥，
   * 不借当前生效服务商的配置——否则「新加的一家没填 key」会被误测成能通过。
   * 参数放宽成可选对象是为了兼容旧的无参调用。
   *
   * 推理型模型即使正文回了 OK，也可能把预算全烧在思考上：`reasoning_tokens` /
   * `thinking_protocol` / `thinking_warning` 三个读数就是那个现场证据。
   */
  "llm.test": {
    params?: { provider?: string; model?: string; base_url?: string; api_key?: string };
    result: {
      ok: true;
      model: string;
      base_url: string;
      provider: string;
      latency_ms: number;
      /** 回复正文前 40 字。 */
      reply: string;
      reasoning_tokens: number;
      thinking_protocol: string;
      thinking_fallback: boolean;
      thinking_warning: LlmThinkingWarning | null;
      warning: string;
    };
  };
  /**
   * D17.3：`fs.pick` 已由 Electron 主进程接管（`dialog.showOpenDialog`）。
   *
   * `kind`：`dir`（默认）/ `file` / `files` / `audio` / `subtitle`。
   * 返回向后兼容：单选与选目录时 `path` 是那一条路径；多选（`files`）时
   * `path` 是多条绝对路径以 `|` 拼接，`paths` 是同一批路径的数组；
   * 取消或无选择时 `{ path: "", paths: [] }`。旧调用点只读 `path` 即可。
   */
  "fs.pick": { params: { kind?: string }; result: { path: string; paths?: string[] } };
  /**
   * 素材库封面/缩略图的只读取址：主进程把本地文件映射成白名单只读
   * `wb-media://` 地址（CSP 的 `img-src` 已放行该协议）。
   * `exists` 为 false 时前端必须走占位图，不得当成功。
   */
  "fs.media": { params: undefined; result: { path: string; exists?: boolean } };
  /** 在系统文件管理器中定位一个已存在的路径（素材库"在文件夹中显示"）。 */
  "fs.reveal": { params: { path: string }; result: { path: string } };
}

export type WbRpcMethod = keyof WbRpcMethodMap;
export type WbRpcParams<M extends WbRpcMethod> = WbRpcMethodMap[M]["params"];
export type WbRpcResult<M extends WbRpcMethod> = WbRpcMethodMap[M]["result"];

/* -------------------------------------------------------------- event table */

export interface WbEventMap extends WbEventMapExtra {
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
  "app.sidecar-exited": { code: number | null; signal: string | null; reason?: string };
  "shell.native-theme": { shouldUseDarkColors: boolean; themeSource: string };
  "shell.displays-changed": DisplayInfo[];
  "library.changed": JsonObject;
  "config.changed": JsonObject;
  "clip.updated": JsonObject;
  "publish.updated": JsonObject;
  "media.proxy.status": MediaProxyStatus;
  /** M5 additive（D15 §15.2）：导出队列任何状态变更后的完整队列快照。 */
  "export.queue.updated": ExportQueueItem[];
  /* D18 批次 1（#17 任务中心）：4 条 sidecar 与主进程均已无过滤透传的事件。
   * 与既有 `job.created` / `job.updated` 并存——`job.updated` 是扁平心跳，
   * `job.finished` 是终态跃迁（`jobs.py` 的 `emit_now`，不节流）。 */
  /**
   * 任务收尾（`JobManager` 的终态跃迁）。
   *
   * `job` 是收尾后重新读回来的那一行快照；库已关闭时它可能是空对象
   * （`jobs.py` 里退出竞态那条），所以消费方必须容忍 `job` 缺键。
   */
  "job.finished": {
    id: string;
    status: string;
    stage?: string | null;
    progress?: number;
    result?: JsonValue;
    error?: JsonObject | null;
    error_code?: string | null;
    error_message?: string | null;
    job?: WbJobSnapshot;
  };
  /** 流水线单步进度（`PipelineCoordinator._progress`），`index` 从 1 起、`total` 是本项目步数。 */
  "task_mode.progress": {
    project_id: string;
    mode_id: string;
    module: string;
    label: string;
    index: number;
    total: number;
    status: string;
    message: string;
  };
  /** 流水线停在「等用户确认合并」：`pending` 已剔掉 `post_steps`（`_public_pending`）。 */
  "task_mode.waiting_merge": { pending: PendingMergeItem };
  /** 待合并队列整份快照（新增/确认/取消后各推一次）。 */
  "task_mode.pending_merges": PendingMergesResult;
  /** 流水线停在「等用户人工挑片确认」。 */
  "task_mode.waiting_review": { pending: PendingClipReviewItem };
  /** 待挑片确认队列整份快照。 */
  "task_mode.pending_reviews": PendingClipReviewsResult;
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
  /** Optional click routing action, e.g. "clip_review" jumps straight to Clip stage. */
  action?: string;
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

/**
 * S3-A additive：外部 MCP 客户端接线信息（wb:shell:get-mcp-config-info）。
 *
 * 主进程只做只读探测与拼装，不启动任何进程；任何探测失败都降级为空串，不抛。
 */
export interface McpConfigInfo {
  command: string;
  args: string[];
  mode: "cmd-shim" | "packaged-sidecar" | "python-module";
  configPath: string;
  shimPath: string | null;
  sidecarExePath: string | null;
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
  onNotificationClick: (listener: (payload: { jobId?: string; projectId?: string; action?: string; focus: true }) => void) => () => void;
  getDisplays: () => Promise<DisplayInfo[]>;
  onDisplaysChanged: (listener: (displays: DisplayInfo[]) => void) => () => void;
  /** Test hook used by the Electron smoke-runner M2 taskbar probe; routes through the real job pipeline. */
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
  /** 打开输出目录（wb:shell:open-output-folder）：文件定位高亮、目录直接进入。 */
  openOutputFolder?: (absPath: string) => Promise<{ ok: boolean; error?: string }>;
  /** M4 / D14 §14.2：系统默认程序打开（wb:shell:open-path）。校验先行，error 透传 shell.openPath。 */
  openPath?: (absPath: string) => Promise<{ ok: boolean; error?: string }>;
  /** M4 / D14 §14.2：写剪贴板（wb:shell:copy-text），经 Electron clipboard.writeText。 */
  copyText?: (text: string) => Promise<{ ok: boolean }>;
  /** D17.4：读剪贴板文本（wb:shell:read-text），经 Electron clipboard.readText。 */
  readText?: () => Promise<{ ok: boolean; text: string }>;
  /**
   * M4 / D14 §14.2：拖拽路径桥。preload 内同步调 webUtils.getPathForFile(file)，
   * **不新增 IPC 通道**、只取本地绝对路径，不返回 Node fs/path 能力。
   * 入参缺失或不是 File 句柄时返回空串，不抛错。
   */
  getPathForFile?: (file: File) => string;
  /** S3-A additive：把主进程 i18n 语言同步成渲染层选的那一个（wb:shell:set-locale）。 */
  setLocale: (locale: "zh-CN" | "en-US") => Promise<void>;
  /** S3-A additive：外部 MCP 客户端接线信息（wb:shell:get-mcp-config-info）。 */
  getMcpConfigInfo: () => Promise<McpConfigInfo>;
  /** 主题与调色板自适应运行期窗口/任务栏图标（wb:shell:set-window-icon，传 128px PNG DataURL）。 */
  setWindowIcon?: (pngDataUrl: string) => Promise<{ ok: boolean }>;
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

export type PopoutAction =
  | { kind: "focus-pending-merge"; pendingId: string }
  | { kind: "focus-pending-review"; projectId: string }
  | {
      kind: "restore-recovery";
      projectId: string;
      stage: string;
      snapshot?: JsonObject;
    };

export interface PopoutActionResult {
  ok: boolean;
}

export function normalizePopoutAction(input: unknown): PopoutAction | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as {
    kind?: unknown;
    pendingId?: unknown;
    projectId?: unknown;
    stage?: unknown;
    snapshot?: unknown;
  };
  if (raw.kind === "focus-pending-merge" && typeof raw.pendingId === "string") {
    const pendingId = raw.pendingId.trim();
    return pendingId ? { kind: "focus-pending-merge", pendingId } : null;
  }
  if (raw.kind === "focus-pending-review" && typeof raw.projectId === "string") {
    const projectId = raw.projectId.trim();
    return projectId ? { kind: "focus-pending-review", projectId } : null;
  }
  if (raw.kind === "restore-recovery" && typeof raw.projectId === "string") {
    const projectId = raw.projectId.trim();
    if (!projectId) return null;
    const stage = typeof raw.stage === "string" && raw.stage.trim() ? raw.stage.trim() : "capture";
    const snapshot =
      raw.snapshot && typeof raw.snapshot === "object" && !Array.isArray(raw.snapshot)
        ? (raw.snapshot as JsonObject)
        : undefined;
    return snapshot
      ? { kind: "restore-recovery", projectId, stage, snapshot }
      : { kind: "restore-recovery", projectId, stage };
  }
  return null;
}

export interface PopoutBridge {
  open: (options: PopoutOpenOptions) => Promise<PopoutStatus>;
  /** Dispatch a navigation/review action from a popout window to the main window. */
  dispatchAction: (action: PopoutAction) => Promise<PopoutActionResult>;
  /** Main-window subscription to forwarded popout actions. */
  onAction: (listener: (action: PopoutAction) => void) => () => void;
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

/* ------------------------------------------------- Batch 4A updater surface */

/** 更新器状态机取值（主进程 updater.ts 是唯一 owner）。 */
export type UpdaterStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "ready"
  | "error";

/** 当前运行形态对应的安装包类型：NSIS 安装版或便携 ZIP。 */
export type UpdaterAssetKind = "nsis" | "portable";

/** 主进程更新器对外广播的状态快照（事件 updater.state 的 payload）。 */
export interface UpdaterState {
  status: UpdaterStatus;
  currentVersion: string;
  latestVersion: string;
  releaseNotes: string;
  releaseUrl: string;
  assetName: string;
  assetKind: UpdaterAssetKind;
  progress: number;
  bytesDownloaded: number;
  bytesTotal: number;
  downloadedPath: string;
  sha256Verified: boolean;
  isPackaged: boolean;
  autoCheckUpdates: boolean;
  errorMessage: string;
  checkedAt: number | null;
}

/** installAndRestart 的结构化结果：started=false 时 reason 说明被拦原因。 */
export interface UpdaterInstallResult {
  started: boolean;
  reason?: string;
}

/** Batch 4A：Electron 主进程轻量更新器桥（零 sidecar RPC，全走 shell IPC）。 */
export interface UpdaterBridge {
  getState(): Promise<UpdaterState>;
  check(options?: { manual?: boolean }): Promise<UpdaterState>;
  download(): Promise<UpdaterState>;
  cancelDownload(): Promise<UpdaterState>;
  installAndRestart(): Promise<UpdaterInstallResult>;
  openReleasePage(): Promise<void>;
  revealDownloaded(): Promise<void>;
  setAutoCheck(enabled: boolean): Promise<UpdaterState>;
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
  /** Batch 4A: 轻量自研更新器（主进程 updater.ts）。 */
  updater?: UpdaterBridge;
}

declare global {
  interface Window {
    wbDesktop: WbDesktopBridge;
  }
}
export {};
