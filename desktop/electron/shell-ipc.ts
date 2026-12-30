/** M2 shell IPC 与状态组装（窗口、标题栏、任务栏、Toast/提示音、shell IPC）。 */
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Notification,
  nativeTheme,
  screen,
  type Display,
} from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

import { CleanFeedManager } from "./clean-feed";
import {
  JobActivityTracker,
  isPipelineChildJob,
  normalizeJobStatus,
  shouldFlashFrame,
  shouldPlayJobSound,
  shouldPlaySound,
  shouldShowJobNotification,
  WaitingReviewAlertTracker,
  type SoundMode,
  type TaskbarState,
  type WaitingReviewAlert,
} from "./job-activity";
import { mt, normalizeMainLocale, setMainLocale, type MainLocale } from "./i18n";
import type { MediaProtocol } from "./media-protocol";
import {
  applyDynamicWindowIcon,
  copyTextToClipboard,
  disposeDynamicWindowIcon,
  openOutputFolder,
  openWithSystemDefault,
  readTextFromClipboard,
  revealInFileManager,
} from "./platform";
import type { PowerSaveController } from "./power-save";
import { ShellPathGuard } from "./shell-path-guard";
export { ShellPathGuard } from "./shell-path-guard";
import type { AppUpdater, UpdaterState } from "./updater";
import { resolveSidecarExecutable, type SidecarClient } from "./sidecar-client";
import {
  emptyTitleBarOverlay,
  NATIVE_WINDOW_CONTROLS_WIDTH,
  nativeThemeSourceForSkin,
  normalizeTitleBarTheme,
  TITLEBAR_HEIGHT,
} from "./titlebar-theme";
import type {
  CleanFeedStatus,
  DisplayInfo,
  McpConfigInfo,
  MockJobRequest,
  ShellNotificationRecord,
  ShellNotificationRequest,
  ShellWindowState,
  TaskbarProgressMode,
  TitleBarTheme,
} from "../shared/ipc-contract";

export type ShellRunMode = "app" | "smoke" | "hold";

/** getMcpConfigInfo 需要的只读环境；由 main.ts 注入，测试可传最小假对象。 */
export interface McpConfigOptions {
  isPackaged: boolean;
  resourcesPath: string;
  execPath: string;
  defaultPython: string;
}

/** 主进程语言要与后端保持一致：这些方法的结果/参数里带 language。 */
const LOCALE_SYNC_METHODS = new Set([
  "app.desktop_prefs.put",
  "app.desktop_prefs.get",
  "app.settings.put",
  "app.settings.get",
  "app.info",
]);

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function pickFirstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/**
 * 读一层 language；再往 prefs / settings / app / desktop 里各探一层。
 *
 * 后端把偏好包了一层：app.settings.get / app.settings.put 的真实形状是
 * `{ values: { app: { language } } }`，app.desktop_prefs.* 是 `{ desktop: { language } }`
 * 或 `{ prefs: { language } }`。少探任何一条路径，主进程语言就会停在上一个值。
 */
function readLanguage(value: unknown): MainLocale | null {
  const record = asPlainObject(value);
  if (!record) return null;
  const direct = normalizeMainLocale(record.language);
  if (direct) return direct;
  const values = asPlainObject(record.values);
  const scopes = [
    asPlainObject(record.prefs),
    asPlainObject(record.settings),
    asPlainObject(record.app),
    asPlainObject(record.desktop),
    asPlainObject(values?.app),
    asPlainObject(values?.desktop),
  ];
  for (const scope of scopes) {
    const found = normalizeMainLocale(scope?.language);
    if (found) return found;
  }
  return null;
}

/** 跨 IPC 的结构化错误信封；preload 据此在渲染层重建一个真 Error。 */
interface RpcErrorEnvelope {
  name: string;
  message: string;
  code?: string;
  detail?: unknown;
  retryable?: boolean;
  msg_code?: string;
  msg_params?: Record<string, unknown>;
}

function describeRpcError(caught: unknown): RpcErrorEnvelope {
  const source = caught instanceof Error ? caught : null;
  const carrier = (source ?? caught) as
    | {
        code?: unknown;
        detail?: unknown;
        retryable?: unknown;
        msg_code?: unknown;
        msg_params?: unknown;
      }
    | null;
  const envelope: RpcErrorEnvelope = {
    name: source?.name ?? "Error",
    message: source?.message ?? String(caught ?? "unknown error"),
  };
  if (typeof carrier?.code === "string") envelope.code = carrier.code;
  if (carrier?.detail !== undefined) envelope.detail = carrier.detail;
  if (typeof carrier?.retryable === "boolean") envelope.retryable = carrier.retryable;
  if (typeof carrier?.msg_code === "string") envelope.msg_code = carrier.msg_code;
  if (carrier?.msg_params && typeof carrier.msg_params === "object") {
    envelope.msg_params = carrier.msg_params as Record<string, unknown>;
  }
  return envelope;
}

export interface ShellIpcHost {
  appRoot: string;
  hasSingleInstanceLock: boolean;
  getRunMode(): ShellRunMode;
  getSecondInstanceCount(): number;
  getSidecar(): SidecarClient | null;
  getMedia(): MediaProtocol | null;
  getPowerSave(): PowerSaveController | null;
  getCleanFeed(): CleanFeedManager | null;
  getUpdater?(): AppUpdater | null;
  log(level: "info" | "warn" | "error", message: string): void;
  /** S3-A：外部 MCP 接线信息需要的只读环境；缺省时按当前进程环境兜底。 */
  getMcpConfigOptions?(): McpConfigOptions;
  /** Phase 4 S1：主窗口图标绝对路径；解析逻辑住在 electron/app-icon.ts。 */
  getWindowIconPath?(): string | undefined;
}

/** wb-media:// 白名单只需要这两个写入口，单测可以传最小假对象。 */
export interface MediaAllowList {
  addRoot(root: string | null | undefined): void;
  allowFile(filePath: string): void;
}

function allowRootValue(media: MediaAllowList, value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return;
  media.addRoot(trimmed);
}

function allowFileValue(media: MediaAllowList, value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return;
  media.allowFile(trimmed);
}

/** 根据 RPC 返回值把合法的媒体路径补进 wb-media:// 白名单；协议层 isAllowed 负责最终 403 判定。 */
export function allowMediaPathsFromRpc(
  media: MediaAllowList | null | undefined,
  method: string,
  result: unknown,
): void {
  if (!media || !result || typeof result !== "object") return;
  const payload = result as Record<string, unknown>;
  if (method === "app.info" || method === "app.bootstrap") {
    const info =
      method === "app.bootstrap"
        ? (payload.info as Record<string, unknown> | undefined)
        : payload;
    if (info && typeof info === "object") {
      allowRootValue(media, info.media_root);
      if (typeof info.cache_root === "string" && info.cache_root.trim()) {
        allowRootValue(media, path.join(info.cache_root.trim(), "proxies"));
      }
    }
    return;
  }
  if (method === "library.get") {
    const project = payload.project as Record<string, unknown> | undefined;
    if (!project || typeof project !== "object") return;
    allowFileValue(media, project.source_path);
    const assets = Array.isArray(project.assets) ? project.assets : [];
    for (const asset of assets) {
      if (asset && typeof asset === "object") {
        allowFileValue(media, (asset as Record<string, unknown>).path);
      }
    }
    return;
  }
  if (method === "clip.candidates" || method === "subtitle.get") {
    allowFileValue(media, payload.source_path);
    return;
  }
  // 首次启动向导第 5 步「导入示例素材」直接拿这个 path 去 wb-media:// 出缩略图，
  // 不放行的话现场是「导入了但预览不出来」的 403。
  if (method === "app.demo.import") {
    allowFileValue(media, payload.path);
    return;
  }
  if (method === "media.proxy.status") {
    allowFileValue(media, payload.proxy_path);
    allowFileValue(media, payload.source_path);
    return;
  }
  if (method === "clip.hud.preview") {
    allowFileValue(media, payload.path);
    allowFileValue(media, payload.badge_path);
  }
  if (
    method === "clip.cover" ||
    method === "clip.cover.frames" ||
    method === "clip.cover.upload"
  ) {
    const containers: unknown[] = [payload, payload.data, payload.payload];
    for (const entry of containers) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      allowFileValue(media, rec.path);
      if (rec.cover && typeof rec.cover === "object") {
        allowFileValue(media, (rec.cover as Record<string, unknown>).path);
      }
      if (Array.isArray(rec.frames)) {
        for (const frame of rec.frames) {
          if (frame && typeof frame === "object") {
            allowFileValue(media, (frame as Record<string, unknown>).path);
          }
        }
      }
    }
  }
}

/* ------------------------------------------------- D17.3 fs.pick / 内部方法 */

/** 视频与音频的常见容器（`files` 选材用，只做过滤器，不做格式校验）。 */
const PICK_VIDEO_AUDIO_EXTENSIONS = [
  "mp4",
  "mkv",
  "webm",
  "mov",
  "avi",
  "flv",
  "m4v",
  "ts",
  "mp3",
  "wav",
  "flac",
  "m4a",
  "aac",
  "ogg",
  "opus",
];

/** 纯音频（`audio` 选材用）。 */
const PICK_AUDIO_EXTENSIONS = ["mp3", "wav", "flac", "m4a", "aac", "ogg", "opus", "wma"];

/** 字幕（`subtitle` 选材用）。 */
const PICK_SUBTITLE_EXTENSIONS = ["srt", "ass", "ssa", "vtt"];

/** 「全部文件」档的名字必须在调用时取：主进程语言可在运行期被渲染层改掉。 */
function allFilesFilter(): { name: string; extensions: string[] } {
  return { name: mt("dialog.filter.all"), extensions: ["*"] };
}

/** 内部方法闸：渲染进程不许直接调 app.shutdown 或 sidecar.* 传输层命令。 */
export function isInternalSidecarMethod(method: string): boolean {
  return method === "app.shutdown" || method.startsWith("sidecar.");
}

/** 把渲染层给的 `kind` 折成 Electron 对话框参数（D17.3；默认 dir）。 */
export function buildOpenDialogOptions(kind?: string): Electron.OpenDialogOptions {
  const normalized = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if (normalized === "files") {
    return {
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: mt("dialog.filter.videoAudio"), extensions: PICK_VIDEO_AUDIO_EXTENSIONS },
        allFilesFilter(),
      ],
    };
  }
  if (normalized === "audio") {
    return {
      properties: ["openFile"],
      filters: [{ name: mt("dialog.filter.audio"), extensions: PICK_AUDIO_EXTENSIONS }, allFilesFilter()],
    };
  }
  if (normalized === "subtitle") {
    return {
      properties: ["openFile"],
      filters: [{ name: mt("dialog.filter.subtitle"), extensions: PICK_SUBTITLE_EXTENSIONS }, allFilesFilter()],
    };
  }
  if (normalized === "file") {
    return { properties: ["openFile"] };
  }
  return { properties: ["openDirectory"] };
}

export interface FsPickDialogResult {
  canceled: boolean;
  filePaths: string[];
}

/** `executeFsPick` 的副作用入口，全部注入，便于单测不碰真 Electron。 */
export interface FsPickDeps {
  showOpenDialog(options: Electron.OpenDialogOptions): Promise<FsPickDialogResult>;
  registerPickedDir(dirPath: string): Promise<void> | void;
  allowFile(filePath: string): void;
}

export interface FsPickResult {
  path: string;
  paths: string[];
}

/** 真弹系统对话框并翻译成 { path, paths }（D17.3）；选目录登记回 sidecar，选文件放行媒体白名单。 */
export async function executeFsPick(params: unknown, deps: FsPickDeps): Promise<FsPickResult> {
  const kind =
    params && typeof params === "object" && typeof (params as Record<string, unknown>).kind === "string"
      ? String((params as Record<string, unknown>).kind)
      : undefined;
  const normalized = kind && kind.trim() ? kind.trim().toLowerCase() : "dir";
  const selection = await deps.showOpenDialog(buildOpenDialogOptions(normalized));
  const filePaths = (selection?.filePaths ?? []).filter(
    (item): item is string => typeof item === "string" && Boolean(item.trim()),
  );
  if (selection?.canceled || filePaths.length === 0) return { path: "", paths: [] };

  if (normalized === "files") {
    for (const picked of filePaths) {
      if (path.isAbsolute(picked)) deps.allowFile(picked);
    }
    return { path: filePaths.join("|"), paths: [...filePaths] };
  }
  if (normalized === "dir") {
    await deps.registerPickedDir(filePaths[0]);
    return { path: filePaths[0], paths: [filePaths[0]] };
  }
  if (path.isAbsolute(filePaths[0])) deps.allowFile(filePaths[0]);
  return { path: filePaths[0], paths: [filePaths[0]] };
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function broadcastEvent(name: string, payload: unknown): void {
  const event = { name, payload, at: Date.now() };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send("wb:event", event);
  }
}

function listDisplays(): DisplayInfo[] {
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

export class ShellIpcController {
  readonly jobTracker = new JobActivityTracker();
  readonly pathGuard = new ShellPathGuard();
  private readonly reviewAlerts = new WaitingReviewAlertTracker();
  private mainWindow: BrowserWindow | null = null;
  private readonly titleBarThemeByWindow = new Map<number, TitleBarTheme>();
  private lastTaskbar: TaskbarState = { mode: "none", progress: -1 };
  private flashFrameState = false;
  private soundMode: SoundMode = "all";
  private lastNotification: ShellNotificationRecord | null = null;
  private readonly notificationHistory: ShellNotificationRecord[] = [];
  private readonly liveNotifications = new Set<Notification>();
  private notificationShownCount = 0;
  /** app.info 的 config_path 缓存，供 getMcpConfigInfo 用；没读到就留空串。 */
  private appInfoConfigPath = "";

  constructor(private readonly host: ShellIpcHost) {}

  getMainWindow(): BrowserWindow | null {
    return this.mainWindow;
  }

  getSoundMode(): SoundMode {
    return this.soundMode;
  }

  createMainWindow(): BrowserWindow {
    const iconPath = this.host.getWindowIconPath?.();
    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      minWidth: 900,
      minHeight: 600,
      show: false,
      title: "Sublate",
      // undefined 时 Electron 忽略该键；有值才传，免得传空串被当成非法路径。
      ...(iconPath ? { icon: iconPath } : {}),
      titleBarStyle: "hidden",
      titleBarOverlay: { height: TITLEBAR_HEIGHT },
      backgroundMaterial: "mica",
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(this.host.appRoot, "dist-electron", "electron", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
      },
    });
    win.setMenu(null);
    win.setMenuBarVisibility(false);
    win.on("focus", () => {
      this.flashFrameState = false;
      if (!win.isDestroyed()) win.flashFrame(false);
      if (!win.webContents.isDestroyed()) win.webContents.send("wb:window-focus", { focused: true });
    });
    win.on("blur", () => {
      if (!win.webContents.isDestroyed()) win.webContents.send("wb:window-focus", { focused: false });
    });
    win.on("maximize", () => {
      if (!win.webContents.isDestroyed()) win.webContents.send("wb:window-focus", { focused: win.isFocused() });
    });
    const indexPath = path.join(this.host.appRoot, "dist", "index.html");
    if (fs.existsSync(indexPath)) {
      void win.loadFile(indexPath);
    } else {
      void win.loadURL(
        "data:text/html;charset=utf-8," +
          encodeURIComponent(
            "<!doctype html><meta charset='utf-8'><body style='font-family:Segoe UI'><h1>VideoWorkbench</h1><p>Renderer bundle not built yet — run npm run build.</p></body>",
          ),
      );
    }
    win.once("ready-to-show", () => {
      if (!win.isDestroyed()) win.show();
    });
    win.on("closed", () => {
      if (this.mainWindow === win) this.mainWindow = null;
      this.host.getCleanFeed()?.close();
    });
    this.mainWindow = win;
    return win;
  }

  async refreshDesktopPrefs(): Promise<void> {
    const sidecar = this.host.getSidecar();
    if (!sidecar?.isConnected) return;
    try {
      const prefs = await sidecar.request<{ sound_mode?: unknown; auto_check_updates?: unknown }>(
        "app.desktop_prefs.get",
      );
      const value = prefs?.sound_mode;
      if (value === "all" || value === "background" || value === "muted") {
        this.soundMode = value;
      }
      // Batch 4A: keep the main-process updater's auto-check flag in step with
      // desktop_prefs (the single source of truth persisted in workbench.json).
      const updater = this.host.getUpdater?.() ?? null;
      if (updater && typeof prefs?.auto_check_updates === "boolean") {
        if (updater.getState().autoCheckUpdates !== prefs.auto_check_updates) {
          await updater.setAutoCheck(prefs.auto_check_updates);
        }
      }
    } catch (error) {
      this.host.log("warn", `desktop prefs unavailable; keeping sound mode=${this.soundMode}: ${(error as Error).message}`);
    }
  }

  async hydrateJobs(): Promise<void> {
    const sidecar = this.host.getSidecar();
    if (!sidecar?.isConnected) return;
    try {
      const jobs = await sidecar.request<unknown>("job.list");
      this.pathGuard.absorbJobs(jobs);
      this.jobTracker.hydrate(jobs);
      this.reviewAlerts.seedFromJobs(jobs);
      this.applyTaskbar(this.jobTracker.aggregate());
      this.host.getPowerSave()?.refresh("startup-hydrate");
      this.host.log("info", `job hydration complete: ${Array.isArray(jobs) ? jobs.length : 0} job(s)`);
    } catch (error) {
      this.host.log("warn", `job hydration failed: ${(error as Error).message}`);
    }
  }

  handleSidecarEvent(name: string, payload: unknown): void {
    broadcastEvent(name, payload);
    if (name === "app.settings") {
      this.pathGuard.absorbSettings(payload);
      void this.refreshDesktopPrefs();
    } else if (name === "job.created" || name === "job.updated" || name === "job.finished") {
      this.pathGuard.absorbJobEvent(payload);
    } else if (name === "export.queue.updated") {
      this.pathGuard.absorbExportQueue(payload);
    }
    this.jobTracker.handleEvent(name, payload);
    this.applyTaskbar(this.jobTracker.aggregate());
    this.host.getPowerSave()?.refresh(this.jobTracker.hasHeavyActive() ? "heavy-jobs-active" : "idle");

    const body = asPlainObject(payload) ?? {};
    if (name === "job.updated") {
      this.handleWaitingReviewAlert(this.reviewAlerts.observeJobUpdated(body));
    } else if (name === "task_mode.waiting_review") {
      this.handleWaitingReviewAlert(this.reviewAlerts.observeTaskModeWaitingReview(body));
    }
    if (name !== "job.finished") return;

    const jobRecord = asPlainObject(body.job) ?? {};
    const jobPayload = asPlainObject(jobRecord.payload) ?? {};
    const id = pickFirstString(body.id, body.job_id, jobRecord.id);
    const status = normalizeJobStatus(body.status ?? jobRecord.status);
    this.reviewAlerts.clear(id);
    const tracked = id ? this.jobTracker.get(id) : undefined;
    const pipelineId =
      pickFirstString(jobRecord.pipeline_id, jobPayload.pipeline_id, body.pipeline_id) ||
      tracked?.pipelineId ||
      "";
    const jobType = pickFirstString(jobRecord.type, body.type) || tracked?.type || "";
    // Pipeline child steps never notify/flash/chime on their own; the parent owns it.
    if (isPipelineChildJob({ pipelineId, type: jobType })) return;

    const focused = this.mainWindow?.isFocused() ?? false;
    if (shouldFlashFrame(status, focused)) {
      this.flashFrameState = true;
      this.mainWindow?.flashFrame(true);
    }
    if (shouldShowJobNotification(status, focused)) {
      const title = tracked?.title || jobType || id || mt("notify.jobFallback");
      const projectId = pickFirstString(tracked?.projectId, jobRecord.project_id, body.project_id);
      this.showNotification(
        {
          title: status === "failed" ? mt("notify.jobFailed.title") : mt("notify.jobSucceeded.title"),
          body:
            status === "failed"
              ? mt("notify.jobFailed.body", { title })
              : mt("notify.jobSucceeded.body", { title }),
          ...(id ? { jobId: id } : {}),
          ...(projectId ? { projectId } : {}),
          silent: true,
        },
        true,
      );
    }
    if (shouldPlayJobSound(this.soundMode, focused, status)) {
      this.emitSound(status === "failed" ? "failure" : "success");
    }
  }

  private handleWaitingReviewAlert(alert: WaitingReviewAlert | null): void {
    if (!alert) return;
    const focused = this.mainWindow?.isFocused() ?? false;
    if (shouldPlaySound(this.soundMode, focused)) {
      this.emitSound("action");
    }
    if (!focused) {
      this.flashFrameState = true;
      const win = this.mainWindow;
      if (win && !win.isDestroyed()) win.flashFrame(true);
      const projectTitle = alert.projectTitle || mt("notify.jobFallback");
      this.showNotification(
        {
          title: mt("notify.waitingReview.title"),
          body: mt("notify.waitingReview.body", { title: projectTitle }),
          jobId: alert.pipelineId,
          ...(alert.projectId ? { projectId: alert.projectId } : {}),
          action: "clip_review",
          silent: true,
        },
        true,
      );
    }
  }

  broadcastDisplaysChanged(): void {
    const displays = listDisplays();
    broadcast("wb:displays-changed", displays);
    broadcastEvent("shell.displays-changed", displays);
  }

  register(): void {
    // S3-A：RPC 改成「结构化信封」返回。Electron 的 IPC 序列化只保 message，
    // 自定义属性全蒸发 ⇒ 渲染层拿不到 code/detail/retryable/msg_code/msg_params。
    // 这里正常返回 { __wbRpcOk: true, value }、异常返回 { __wbRpcOk: false, error }，
    // preload 负责解包并在渲染层重建一个带全部字段的真 Error。
    ipcMain.handle("wb:rpc", async (event, method: string, params?: unknown) => {
      try {
        return { __wbRpcOk: true, value: await this.dispatchRpc(event, method, params) };
      } catch (error) {
        return { __wbRpcOk: false, error: describeRpcError(error) };
      }
    });

    // S3-A：渲染层切语言时把主进程一起切过去（对话框 / Toast 文案同语言）。
    ipcMain.handle("wb:shell:set-locale", (_event, locale: unknown) => {
      const normalized = normalizeMainLocale(locale);
      if (normalized) setMainLocale(normalized);
    });

    // S3-A：外部 MCP 客户端接线信息；只读探测，任何失败都降级为空串，不抛。
    ipcMain.handle("wb:shell:get-mcp-config-info", () => this.buildMcpConfigInfo());

    ipcMain.handle("wb:shell:set-title-bar-theme", (event, input: unknown) => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? this.mainWindow;
      if (!win || win.isDestroyed()) return { ok: false, error: "no-window" };
      return this.applyTitleBarTheme(win, input);
    });

    ipcMain.handle("wb:shell:set-window-icon", (event, pngDataUrl: unknown) => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? this.mainWindow;
      if (!win || win.isDestroyed()) return { ok: false };
      return applyDynamicWindowIcon(win, pngDataUrl, {
        allowShortcutSync: app.isPackaged && this.host.getRunMode() === "app",
        appUserModelId: "com.videoworkbench.desktop",
      });
    });

    ipcMain.handle("wb:shell:set-taskbar-progress", (_event, progress: unknown, mode?: TaskbarProgressMode) => {
      const numeric = typeof progress === "number" && Number.isFinite(progress) ? progress : -1;
      const requestedMode: TaskbarProgressMode = mode ?? "normal";
      if (numeric < 0 || requestedMode === "none") {
        this.applyTaskbar({ mode: "none", progress: -1 });
        return { ok: true, mode: "none" as TaskbarProgressMode, progress: -1 };
      }
      const clamped = Math.max(0, Math.min(1, numeric));
      this.applyTaskbar({ mode: requestedMode === "indeterminate" ? "normal" : requestedMode, progress: clamped });
      return { ok: true, mode: requestedMode, progress: clamped };
    });

    ipcMain.handle("wb:shell:flash-frame", (_event, flag: unknown) => {
      const flashing = Boolean(flag);
      this.flashFrameState = flashing;
      const win = this.mainWindow;
      if (win && !win.isDestroyed()) win.flashFrame(flashing);
      return { ok: true, flashing };
    });

    ipcMain.handle("wb:shell:notify", (_event, request: ShellNotificationRequest) => {
      if (!request || typeof request !== "object") {
        return { shown: false, recorded: false, supported: Notification.isSupported() };
      }
      return this.showNotification(request, false);
    });

    ipcMain.handle("wb:shell:get-window-state", (event) => {
      const win = BrowserWindow.fromWebContents(event.sender) ?? this.mainWindow;
      return this.buildWindowState(win);
    });

    ipcMain.handle("wb:shell:get-displays", () => listDisplays());
    ipcMain.handle("wb:shell:power-save-status", () => this.host.getPowerSave()?.getStatus() ?? { active: false, id: null, reason: "not-initialized" });
    ipcMain.handle("wb:shell:mock-job", (_event, request: MockJobRequest) => this.handleMockJob(request ?? { state: "progress" }));

    ipcMain.handle("wb:clean-feed:open", (_event, options) => {
      const cleanFeed = this.host.getCleanFeed();
      if (!cleanFeed) return this.buildCleanFeedClosedStatus();
      return cleanFeed.open(options ?? {});
    });
    ipcMain.handle("wb:clean-feed:close", () => {
      const cleanFeed = this.host.getCleanFeed();
      if (!cleanFeed) return this.buildCleanFeedClosedStatus();
      return cleanFeed.close();
    });
    ipcMain.handle("wb:clean-feed:sync", (_event, state) => {
      const cleanFeed = this.host.getCleanFeed();
      if (!cleanFeed) return this.buildCleanFeedClosedStatus();
      return cleanFeed.sync(state);
    });
    ipcMain.handle("wb:clean-feed:status", () => this.host.getCleanFeed()?.getStatus() ?? this.buildCleanFeedClosedStatus());

    // M4 / P0-02：OS 平台动作受 ShellPathGuard 白名单与安全扩展名双重闸门保护。
    ipcMain.handle("wb:shell:reveal-in-file-manager", (_event, absPath: unknown) => {
      if (typeof absPath !== "string" || !this.pathGuard.isAllowed(absPath, this.host.getMedia())) {
        return { ok: false };
      }
      return revealInFileManager(absPath);
    });
    ipcMain.handle("wb:shell:open-output-folder", (_event, absPath: unknown) => {
      if (typeof absPath !== "string" || !this.pathGuard.isAllowed(absPath, this.host.getMedia())) {
        return { ok: false, error: "forbidden-path" };
      }
      return openOutputFolder(absPath);
    });
    ipcMain.handle("wb:shell:open-path", (_event, absPath: unknown) => {
      if (typeof absPath !== "string") return { ok: false, error: "forbidden-path" };
      const verdict = this.pathGuard.isAllowedForOpenPath(absPath, this.host.getMedia());
      if (!verdict.ok) return verdict;
      return openWithSystemDefault(absPath);
    });
    ipcMain.handle("wb:shell:copy-text", (_event, text: unknown) => {
      if (typeof text !== "string") return { ok: false };
      return copyTextToClipboard(text);
    });
    ipcMain.handle("wb:shell:read-text", () => readTextFromClipboard());

    // Batch 4A: lightweight in-house updater (main-process owner: updater.ts).
    ipcMain.handle("wb:updater:get-state", () => this.requireUpdater().getState());
    ipcMain.handle("wb:updater:check", (_event, options: unknown) => {
      const manual = !(
        options &&
        typeof options === "object" &&
        (options as { manual?: unknown }).manual === false
      );
      return this.requireUpdater().check({ manual });
    });
    ipcMain.handle("wb:updater:download", () => this.requireUpdater().download());
    ipcMain.handle("wb:updater:cancel-download", () => this.requireUpdater().cancelDownload());
    ipcMain.handle("wb:updater:install-and-restart", () => this.requireUpdater().installAndRestart());
    ipcMain.handle("wb:updater:open-release-page", async () => {
      await this.requireUpdater().openReleasePage();
    });
    ipcMain.handle("wb:updater:reveal-downloaded", async () => {
      await this.requireUpdater().revealDownloaded();
    });
    ipcMain.handle("wb:updater:set-auto-check", (_event, enabled: unknown) =>
      this.requireUpdater().setAutoCheck(Boolean(enabled)),
    );
  }

  /** Batch 4A: broadcast updater.state over the existing wb:event channel. */
  broadcastUpdaterState(state: UpdaterState): void {
    broadcastEvent("updater.state", state);
  }

  private requireUpdater(): AppUpdater {
    const updater = this.host.getUpdater?.() ?? null;
    if (!updater) throw new Error("updater is not initialized");
    return updater;
  }

  private async dispatchRpc(
    event: Electron.IpcMainInvokeEvent,
    method: string,
    params?: unknown,
  ): Promise<unknown> {
    // D17.3：`app.shutdown` 与 `sidecar.*` 是传输层控制命令，只有主进程能发。
    if (isInternalSidecarMethod(method)) {
      throw new Error("forbidden internal sidecar method");
    }
    const sidecar = this.host.getSidecar();
    if (!sidecar) throw new Error("sidecar is not started");
    if (method === "fs.pick") {
      // D17.3：对话框由 Electron 主进程弹，不再转发给 sidecar。选目录时把路径
      // 经 `sidecar.register_picked_dir` 登记回 Python（`_picked_dirs`），
      // 否则 `merge.start` 会拒掉工作区外的输出目录。
      const win = BrowserWindow.fromWebContents(event.sender) ?? this.mainWindow;
      return executeFsPick(params, {
        showOpenDialog: (options) =>
          win && !win.isDestroyed() ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options),
        registerPickedDir: async (picked: string) => {
          this.pathGuard.addRoot(picked);
          await sidecar.request("sidecar.register_picked_dir", { path: picked });
        },
        allowFile: (picked: string) => {
          this.host.getMedia()?.allowFile(picked);
          this.pathGuard.allowFile(picked);
        },
      });
    }
    const result = await sidecar.request(method, params);
    allowMediaPathsFromRpc(this.host.getMedia(), method, result);
    this.pathGuard.absorbRpcResult(method, result);
    if (method === "app.desktop_prefs.put") void this.refreshDesktopPrefs();
    if (method === "app.info" && result && typeof result === "object") {
      const configPath = (result as Record<string, unknown>).config_path;
      if (typeof configPath === "string") this.appInfoConfigPath = configPath;
    }
    if (LOCALE_SYNC_METHODS.has(method)) {
      const locale = readLanguage(result) ?? readLanguage(params);
      if (locale) setMainLocale(locale);
    }
    return result;
  }

  /**
   * 外部 MCP 客户端接线信息（只读）。
   *
   * 打包态优先找 `videoworkbench-mcp.cmd`（exe 同级 / resources 下），找不到才退到
   * 内置 sidecar exe + `--mcp`；开发态走 resolveSidecarExecutable 的 Python 入口。
   * 任何探测异常都降级成空串对象，绝不抛给渲染层。
   */
  private buildMcpConfigInfo(): McpConfigInfo {
    const degraded: McpConfigInfo = {
      command: "",
      args: [],
      mode: "python-module",
      configPath: "",
      shimPath: null,
      sidecarExePath: null,
    };
    try {
      const options = this.host.getMcpConfigOptions?.() ?? {
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        execPath: process.execPath,
        defaultPython: "",
      };
      const configPath = this.appInfoConfigPath || "";
      const sidecarExe = path.join(options.resourcesPath, "sidecar", "VideoWorkbenchSidecar.exe");
      const sidecarExePath = fs.existsSync(sidecarExe) ? sidecarExe : null;
      if (options.isPackaged) {
        const shimName = "videoworkbench-mcp.cmd";
        const candidates = [
          path.join(path.dirname(options.execPath), shimName),
          path.join(options.resourcesPath, shimName),
        ];
        for (const candidate of candidates) {
          if (!fs.existsSync(candidate)) continue;
          return {
            command: candidate,
            args: [],
            mode: "cmd-shim",
            configPath,
            shimPath: candidate,
            sidecarExePath,
          };
        }
        return {
          command: sidecarExe,
          args: ["--mcp"],
          mode: "packaged-sidecar",
          configPath,
          shimPath: null,
          sidecarExePath,
        };
      }
      const resolved = resolveSidecarExecutable({
        isPackaged: options.isPackaged,
        resourcesPath: options.resourcesPath,
        defaultPython: options.defaultPython,
      });
      // 开发态也可能显式指向独立 sidecar（WB_SIDECAR_EXE / WB_PYTHON_EXE 指向 .exe）：
      // 那时入口就是它自己，再加 "-m video_workbench.mcp_server" 会直接起不来。
      if (resolved.mode === "packaged-sidecar") {
        return {
          command: resolved.command,
          args: ["--mcp"],
          mode: "packaged-sidecar",
          configPath,
          shimPath: null,
          sidecarExePath,
        };
      }
      return {
        command: resolved.command,
        args: ["-m", "video_workbench.mcp_server"],
        mode: "python-module",
        configPath,
        shimPath: null,
        sidecarExePath,
      };
    } catch (error) {
      this.host.log("warn", `mcp config info unavailable: ${(error as Error).message}`);
      return degraded;
    }
  }

  dispose(): void {
    disposeDynamicWindowIcon();
    for (const notification of this.liveNotifications) {
      try {
        notification.close();
      } catch {
        /* best-effort */
      }
    }
    this.liveNotifications.clear();
  }

  buildWindowState(target?: BrowserWindow | null): ShellWindowState {
    const win =
      target && !target.isDestroyed()
        ? target
        : this.mainWindow && !this.mainWindow.isDestroyed()
          ? this.mainWindow
          : null;
    const bounds = win ? win.getBounds() : null;
    const displays = listDisplays();
    const primary = screen.getPrimaryDisplay();
    const matchedDisplay = bounds ? screen.getDisplayMatching(bounds) : primary;
    const theme = win ? this.titleBarThemeByWindow.get(win.id) : undefined;
    const overlay = theme
      ? { height: theme.height ?? TITLEBAR_HEIGHT, color: theme.color, symbolColor: theme.symbolColor }
      : emptyTitleBarOverlay();
    return {
      app: {
        name: app.getName(),
        version: app.getVersion(),
        appUserModelId: "com.videoworkbench.desktop",
        singleInstanceLock: this.host.hasSingleInstanceLock,
        runMode: this.host.getRunMode(),
        secondInstanceCount: this.host.getSecondInstanceCount(),
        soundMode: this.soundMode,
      },
      window: {
        id: win?.id ?? null,
        title: win?.getTitle() ?? "",
        visible: win?.isVisible() ?? false,
        focused: win?.isFocused() ?? false,
        maximized: win?.isMaximized() ?? false,
        minimized: win?.isMinimized() ?? false,
        fullScreen: win?.isFullScreen() ?? false,
        bounds: bounds ? { ...bounds } : null,
        devicePixelRatio: matchedDisplay.scaleFactor,
      },
      titleBar: {
        style: win && win === this.mainWindow ? "hidden" : "unknown",
        overlay,
        backgroundMaterial: theme?.backgroundMaterial ?? "unknown",
        backgroundColor: win ? win.getBackgroundColor() : null,
        nativeControlsWidth: NATIVE_WINDOW_CONTROLS_WIDTH,
        skin: theme?.skin ?? null,
      },
      taskbar: { ...this.lastTaskbar },
      flashFrame: this.flashFrameState,
      powerSave: this.host.getPowerSave()?.getStatus() ?? { active: false, id: null, reason: "not-initialized" },
      notification: {
        supported: Notification.isSupported(),
        last: this.lastNotification,
        shownCount: this.notificationShownCount,
      },
      cleanFeed: this.host.getCleanFeed()?.getStatus() ?? this.buildCleanFeedClosedStatus(),
      displays,
      display: {
        count: displays.length,
        primaryId: primary.id,
        scaleFactor: primary.scaleFactor,
      },
      nativeTheme: {
        shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
        themeSource: String(nativeTheme.themeSource),
      },
    };
  }

  private handleMockJob(request: MockJobRequest): ShellWindowState {
    const id = typeof request.jobId === "string" && request.jobId.trim() ? request.jobId.trim() : `mock-${Date.now()}`;
    if (request.state === "progress") {
      this.jobTracker.upsert({
        id,
        status: "running",
        progress: Math.max(0, Math.min(1, typeof request.progress === "number" ? request.progress : 0.5)),
        type: "dev.demo",
        projectId: "",
        title: `Mock ${id}`,
      });
      this.applyTaskbar(this.jobTracker.aggregate());
      this.host.getPowerSave()?.refresh("mock-progress");
      return this.buildWindowState();
    }
    const status = request.state === "completed" ? "succeeded" : request.state === "canceled" ? "canceled" : "failed";
    this.jobTracker.upsert({
      id,
      status,
      progress: status === "succeeded" ? 1 : Math.max(0, Math.min(1, typeof request.progress === "number" ? request.progress : 0.5)),
      type: "dev.demo",
      projectId: "",
      title: `Mock ${id}`,
    });
    this.applyTaskbar(this.jobTracker.aggregate());
    this.host.getPowerSave()?.refresh("mock-terminal");
    const focused = this.mainWindow?.isFocused() ?? false;
    if (shouldFlashFrame(status, focused)) {
      this.flashFrameState = true;
      this.mainWindow?.flashFrame(true);
    }
    if (shouldShowJobNotification(status, focused)) {
      this.showNotification(
        {
          title: status === "failed" ? mt("notify.jobFailed.title") : mt("notify.jobSucceeded.title"),
          body:
            status === "failed"
              ? mt("notify.mockFailed.body", { id })
              : mt("notify.mockSucceeded.body", { id }),
          jobId: id,
          silent: true,
        },
        true,
      );
    }
    if (shouldPlayJobSound(this.soundMode, focused, status)) {
      this.emitSound(status === "failed" ? "failure" : "success");
    }
    return this.buildWindowState();
  }

  private applyTaskbar(state: TaskbarState): void {
    this.lastTaskbar = state;
    const win = this.mainWindow;
    if (!win || win.isDestroyed()) return;
    if (state.mode === "none" || state.progress < 0) {
      win.setProgressBar(-1);
      return;
    }
    win.setProgressBar(Math.max(0, Math.min(1, state.progress)), { mode: state.mode });
  }

  private emitSound(kind: "success" | "failure" | "action"): void {
    const payload = { mode: this.soundMode, kind };
    broadcastEvent("app.sound", payload);
  }

  private handleNotificationClick(payload: {
    jobId?: string;
    projectId?: string;
    action?: string;
    focus: true;
  }): void {
    const win = this.mainWindow;
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send("wb:notification-click", payload);
    }
    broadcastEvent("app.notification-click", payload);
    broadcastEvent("app.toast", {
      level: "info",
      message: mt("notify.locatedJob"),
      jobId: payload.jobId,
      projectId: payload.projectId,
      focus: true,
    });
  }

  private showNotification(
    request: ShellNotificationRequest,
    automatic = false,
  ): { shown: boolean; recorded: boolean; supported: boolean } {
    const title = typeof request.title === "string" && request.title.trim() ? request.title.trim().slice(0, 120) : "VideoWorkbench";
    const body = typeof request.body === "string" ? request.body.trim().slice(0, 400) : "";
    const supported = Notification.isSupported();
    const record: ShellNotificationRecord = {
      title,
      body,
      ...(request.jobId ? { jobId: request.jobId } : {}),
      ...(request.projectId ? { projectId: request.projectId } : {}),
      ...(request.action ? { action: request.action } : {}),
      silent: request.silent ?? true,
      at: Date.now(),
      shown: false,
      supported,
    };
    if (this.host.getRunMode() === "app" && supported) {
      try {
        const notification = new Notification({ title, body, silent: record.silent });
        this.liveNotifications.add(notification);
        const releaseNotification = (): void => {
          this.liveNotifications.delete(notification);
        };
        notification.on("click", () => {
          releaseNotification();
          this.handleNotificationClick({
            ...(record.jobId ? { jobId: record.jobId } : {}),
            ...(record.projectId ? { projectId: record.projectId } : {}),
            ...(record.action ? { action: record.action } : {}),
            focus: true,
          });
        });
        notification.on("close", releaseNotification);
        notification.on("failed", releaseNotification);
        notification.show();
        record.shown = true;
        this.notificationShownCount += 1;
      } catch (error) {
        this.host.log("warn", `notification failed: ${(error as Error).message}`);
      }
    } else if (automatic) {
      this.host.log("info", `notification recorded without native show (mode=${this.host.getRunMode()}): ${title} — ${body}`);
    }
    this.lastNotification = record;
    this.notificationHistory.unshift(record);
    if (this.notificationHistory.length > 20) this.notificationHistory.length = 20;
    return { shown: record.shown, recorded: true, supported };
  }

  private applyTitleBarTheme(
    win: BrowserWindow,
    input: unknown,
  ): { ok: boolean; applied?: TitleBarTheme; error?: string } {
    const theme = normalizeTitleBarTheme(input);
    if (!theme) {
      return { ok: false, error: "invalid-titlebar-theme: color/symbolColor must be a CSS color string" };
    }
    const height = theme.height ?? TITLEBAR_HEIGHT;
    if (theme.skin) {
      const source = nativeThemeSourceForSkin(theme.skin);
      if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
    }
    try {
      win.setTitleBarOverlay({ color: theme.color, symbolColor: theme.symbolColor, height });
    } catch (error) {
      return { ok: false, error: `setTitleBarOverlay failed: ${(error as Error).message}` };
    }
    let applied: TitleBarTheme = { ...theme, height };
    if (theme.backgroundMaterial) {
      try {
        win.setBackgroundMaterial(theme.backgroundMaterial);
        applied = { ...applied, backgroundMaterial: theme.backgroundMaterial };
      } catch (error) {
        this.host.log("warn", `setBackgroundMaterial(${theme.backgroundMaterial}) failed: ${(error as Error).message}`);
        applied = { ...applied, backgroundMaterial: "none" };
      }
    }
    const backgroundColor = applied.windowBackground ?? theme.color;
    try {
      win.setBackgroundColor(backgroundColor);
    } catch (error) {
      this.host.log("warn", `setBackgroundColor failed: ${(error as Error).message}`);
    }
    this.titleBarThemeByWindow.set(win.id, applied);
    return { ok: true, applied };
  }

  private buildCleanFeedClosedStatus(): CleanFeedStatus {
    return {
      open: false,
      displayId: null,
      alwaysOnTop: false,
      fullscreen: false,
      safeArea: true,
      bounds: null,
      state: null,
    };
  }
}
