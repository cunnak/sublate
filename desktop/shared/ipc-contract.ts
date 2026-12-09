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

export type WbFrame = RpcRequestFrame | RpcResponseFrame | RpcEventFrame | RpcPingFrame | RpcPongFrame;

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
  deps: { ffmpeg: boolean; yt_dlp: boolean; faster_whisper: boolean };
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

export interface DownloadBackendsResult {
  default: string;
  ytdlp: DownloadBackendInfo;
  bbdown: DownloadBackendInfo;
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
export interface TaskModeModuleParam {
  kind: "select" | "role";
  /** 参数的默认值；缺省表示该参数没有默认值（不是空串）。 */
  default?: JsonPrimitive;
  /** `kind==="select"` 的选项表。`kind==="role"` 时后端不产出这个键。 */
  options?: Array<{ value: string; label: string }>;
  /** 参数的中文标题（后端 `MODULE_SPECS` 里逐字写着）。 */
  label: string;
}

/** 模块目录的一条（`task_modes.modules_view()` 的逐字段投影）。 */
export interface TaskModeModule {
  /** 模块 id，例如 `merge.run` / `transcribe` / `summary.run`。 */
  module: string;
  label: string;
  desc: string;
  /** 硬前置模块 id 列表；顺序即插入顺序，**不许在前端重排或推断**。 */
  requires: string[];
  /** `true` 表示这一步要用户手动确认（当前只有 `merge.run`）。 */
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
      height?: number;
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
    };
    result: { jobs: WbJobSnapshot[]; count: number; skipped: Array<{ project_id: string; reason: string }> };
  };
  "transcribe.models": { params: undefined; result: JsonObject };
  // 双入口转录：可用语言清单（后端 transcribe_languages()，无入参）。
  "transcribe.languages": { params: undefined; result: JsonObject };
  "transcribe.hardware": { params: undefined; result: JsonObject };
  // 字幕台闭环：导出后在系统文件管理器里定位产物（后端校验路径是否在已授权导出目录内）。
  "subtitle.reveal_export": { params: { path: string }; result: JsonObject };
  // 字幕台闭环：样式清单（后端 style_list()，无入参）。
  "style.list": { params: undefined; result: JsonObject };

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
    params: { project_id?: string; requirement?: string; role?: string; summary_id?: string };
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
  "clip.analyze": {
    params: {
      project_id?: string;
      kinds?: string[];
      count?: number;
      refine?: boolean | null;
      require_summary?: boolean;
    };
    result: { job: WbJobSnapshot };
  };
  "clip.candidates": { params: { id: string }; result: JsonObject };
  "clip.update": {
    params: {
      id?: string;
      start_ms?: number | null;
      end_ms?: number | null;
      title?: string | null;
      score?: number | null;
      status?: string;
      align?: string;
    };
    result: JsonObject;
  };
  "clip.create": {
    params: {
      project_id?: string;
      kind?: string;
      start_ms?: number;
      end_ms?: number;
      title?: string;
      align?: string;
    };
    result: JsonObject;
  };
  "clip.delete": { params: { id: string }; result: JsonObject };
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
    };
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
    };
    result: { batch_id: string; jobs: Array<{ candidate_id: string; job_id: string; name: string }>; skipped: Array<{ candidate_id: string; reason: string }>; submitted: number; estimate_bytes: number };
  };
  "clip.exports": { params: { project_id?: string }; result: JsonObject };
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
  "publish.records": { params: { limit?: number }; result: JsonObject };
  "publish.regenerate": { params: { id: string; part?: string }; result: JsonObject };
  "publish.delete": { params: { id: string }; result: JsonObject };

  // ---- 设置 / 系统
  "app.settings.get": { params: undefined; result: JsonObject };
  "app.settings.put": { params: { values?: JsonObject }; result: JsonObject };
  "app.skin.set": { params: { skin: string }; result: JsonObject };
  "app.diagnostics": { params: { path?: string; log_lines?: number }; result: JsonObject };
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
  "app.demo.import": { params: undefined; result: DemoImportResult };
  /** Phase 0：从旧目录只读导入（第 147 条 RPC；D2.2 1A：参数/结果精确形状）。 */
  "app.legacy_import.run": {
    params: { include_credential?: boolean };
    result: {
      imported_tables: Record<string, number>;
      credential_imported: boolean;
      source_dir: string;
    };
  };
  "llm.models": { params: undefined; result: JsonObject };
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
  "llm.test": { params: undefined; result: JsonObject };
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
