import { app, BrowserWindow, Menu, nativeTheme, powerSaveBlocker, screen } from "electron";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

import { CleanFeedManager } from "./clean-feed";
import { JobObjectKeeper } from "./job-object";
import { MediaProtocol, parseMediaRoots, registerMediaScheme } from "./media-protocol";
import { PopoutWindowManager, registerPopoutIpc } from "./popout-windows";
import { isNonMacOSPlatform, isWindowsPlatform } from "./platform";
import { PowerSaveController } from "./power-save";
import { SidecarClient, resolveBundledFfmpegDir, resolveSidecarExecutable } from "./sidecar-client";
import { ShellIpcController, type ShellRunMode } from "./shell-ipc";
import { runHold, runSmoke, type SmokeContext } from "./smoke-runner";

// Must run before app.whenReady(): wb-media is a privileged, secure, streaming
// scheme with fetch support. bypassCSP stays false — the renderer CSP in
// index.html remains authoritative.
registerMediaScheme();

const APP_USER_MODEL_ID = "com.videoworkbench.desktop";
const DEFAULT_PYTHON = "C:\\Users\\b1596\\Desktop\\视频内容总结\\.venv\\Scripts\\python.exe";

type RunMode = ShellRunMode;

function resolveRunMode(argv: string[]): RunMode {
  if (argv.includes("--smoke-hold")) return "hold";
  // --package-probe 复用 smoke 的启动编排（隔离配置 + 等 sidecar），但产出
  // 打包态验收 JSON，不写 app.asar 内的 .smoke 目录。
  if (argv.includes("--smoke") || argv.includes("--package-probe")) return "smoke";
  return "app";
}

/** 打包态验收探针：真实 exe + 隔离配置 + 真 RPC/wb-media 往返。 */
const packageProbeMode = process.argv.includes("--package-probe");

let appRoot = "";
let repoRoot = "";
let smokeDir = "";
let logFile = "";
let runMode: RunMode = resolveRunMode(process.argv);
let sidecar: SidecarClient | null = null;
let sidecarProcess: ChildProcess | null = null;
let jobKeeper: JobObjectKeeper | null = null;
let media: MediaProtocol | null = null;
let pipeName = "";
let sidecarMode = "python";
let shuttingDown = false;
let shutdownPromise: Promise<void> | null = null;
let smokeConfigDir: string | null = null;
let smokeConfigPath: string | null = null;
let cleanFeed: CleanFeedManager | null = null;
let popout: PopoutWindowManager | null = null;
let powerSave: PowerSaveController | null = null;
let shell: ShellIpcController | null = null;
let secondInstanceCount = 0;

// M2-2: requestSingleInstanceLock must run before app.whenReady(). Smoke/hold
// modes are allowed to skip it so parallel test processes do not fight over
// the same lock and never spawn a second sidecar by accident.
const singleInstanceRequired = runMode === "app";
const hasSingleInstanceLock = singleInstanceRequired ? app.requestSingleInstanceLock() : true;

// 预埋 4：平台判断统一走 electron/platform 的语义函数（主进程业务层不写平台名）。
if (isWindowsPlatform()) {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

if (!hasSingleInstanceLock) {
  app.quit();
} else if (singleInstanceRequired) {
  app.on("second-instance", (_event, argv) => {
    secondInstanceCount += 1;
    log("warn", `second instance blocked; argv=${JSON.stringify(argv)}`);
    const win = shell?.getMainWindow();
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function log(level: "info" | "warn" | "error", message: string): void {
  const line = `[${new Date().toISOString()}][${level}] ${message}`;
  console.log(line);
  try {
    if (logFile) {
      ensureDir(path.dirname(logFile));
      fs.appendFileSync(logFile, line + "\n", "utf8");
    }
  } catch {
    /* logging is best-effort */
  }
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

function broadcastEvent(name: string, payload: unknown): void {
  const event = { name, payload, at: Date.now() };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("wb:event", event);
    }
  }
}

function installNativeThemeWatcher(): void {
  nativeTheme.on("updated", () => {
    const payload = {
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
      themeSource: String(nativeTheme.themeSource),
    };
    broadcast("wb:native-theme", payload);
    broadcastEvent("shell.native-theme", payload);
  });
}

function installDisplayWatchers(): void {
  const onChange = (): void => {
    cleanFeed?.handleDisplaysChanged();
    popout?.handleDisplaysChanged();
    shell?.broadcastDisplaysChanged();
  };
  screen.on("display-added", onChange);
  screen.on("display-removed", onChange);
  screen.on("display-metrics-changed", onChange);
}

function resolveSidecarCommand(): { command: string; args: string[]; env: NodeJS.ProcessEnv; mode: string } {
  const pipeArgs = ["--sidecar-pipe", pipeName];
  if (runMode === "app") {
    if (process.env.WB_CONFIG) {
      pipeArgs.push("--config", process.env.WB_CONFIG);
    }
  } else {
    if (!smokeConfigPath) {
      throw new Error("isolated smoke config was not prepared");
    }
    pipeArgs.push("--config", smokeConfigPath);
  }
  if (process.env.WB_SMOKE_STUB === "1") {
    const stubEnv: NodeJS.ProcessEnv = { ...process.env };
    if (smokeDir) stubEnv.WB_STUB_MEDIA_ROOT = smokeDir;
    if (smokeConfigPath) stubEnv.WB_STUB_CONFIG_PATH = smokeConfigPath;
    return {
      command: process.env.WB_NODE_EXE || "node",
      args: [path.join(appRoot, "electron", "smoke", "stub-sidecar.cjs"), pipeName],
      env: stubEnv,
      mode: "stub",
    };
  }
  // 打包态优先解析 process.resourcesPath/sidecar/VideoWorkbenchSidecar.exe；
  // WB_SIDECAR_EXE / WB_PYTHON_EXE 等环境变量可覆盖（开发与验收都必须能注入）。
  const resolved = resolveSidecarExecutable({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    defaultPython: DEFAULT_PYTHON,
  });
  const pythonExe = resolved.command;
  // S1-A1：把内置 FFmpeg 的 bin 目录（打包态 resources/ffmpeg/bin）显式交给 sidecar，
  // 两种启动模式都带；解析结果为空串时不写这个键，保持"没有内置 FFmpeg"的原语义。
  const bundledFfmpegDir = resolveBundledFfmpegDir({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    env: process.env,
  });
  if (bundledFfmpegDir) {
    log("info", `bundled ffmpeg dir: ${bundledFfmpegDir}`);
  }
  const withFfmpegDir = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...base };
    if (bundledFfmpegDir) env.WB_BUNDLED_FFMPEG_DIR = bundledFfmpegDir;
    return env;
  };
  if (resolved.mode === "packaged-sidecar") {
    if (app.isPackaged && resolved.source === "packaged" && !fs.existsSync(pythonExe)) {
      throw new Error(`packaged sidecar not found: ${pythonExe}; set WB_SIDECAR_EXE or WB_PYTHON_EXE for development`);
    }
    return { command: pythonExe, args: pipeArgs, env: withFfmpegDir(process.env), mode: "packaged-sidecar" };
  }
  return {
    command: pythonExe,
    args: ["-m", "video_workbench.desktop", ...pipeArgs],
    env: withFfmpegDir({ ...process.env, PYTHONIOENCODING: "utf-8" }),
    mode: "python",
  };
}

function prepareSmokeConfig(): void {
  if (runMode === "app" || smokeConfigPath) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-smoke-config-"));
  const storageRoot = path.join(dir, "storage");
  const asPosix = (value: string): string => value.replace(/\\/g, "/");
  const config = {
    schema_version: 1,
    app: { language: "zh-CN" },
    storage: {
      db_path: asPosix(path.join(storageRoot, "wb.db")),
      key_path: asPosix(path.join(storageRoot, "key.bin")),
      media_root: asPosix(path.join(storageRoot, "media")),
      cache_root: asPosix(path.join(storageRoot, "cache")),
      models_root: asPosix(path.join(storageRoot, "models")),
      ffmpeg_dir: asPosix(path.join(storageRoot, "bin")),
      export_dir: asPosix(path.join(storageRoot, "export")),
    },
  };
  for (const child of ["media", "cache", "models", "bin", "export"]) {
    fs.mkdirSync(path.join(storageRoot, child), { recursive: true });
  }
  const file = path.join(dir, "workbench.json");
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8");
  smokeConfigDir = dir;
  smokeConfigPath = file;
  log("info", `isolated smoke config prepared: ${file} (real user configs are never used in smoke/hold)`);
}

function cleanupSmokeConfig(): void {
  if (!smokeConfigDir) return;
  const dir = smokeConfigDir;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    log("info", `isolated smoke config cleaned: ${dir}`);
  } catch (error) {
    log("warn", `failed to clean isolated smoke config ${dir}: ${(error as Error).message}`);
  }
  smokeConfigDir = null;
  smokeConfigPath = null;
}

async function startSidecar(waitForReady: boolean): Promise<void> {
  pipeName = `wb-rpc-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const command = resolveSidecarCommand();
  sidecarMode = command.mode;
  log("info", `starting sidecar mode=${command.mode} command=${command.command} args=${JSON.stringify(command.args)} pipe=${pipeName}`);

  sidecar = new SidecarClient({
    pipeName,
    onEvent: (name, payload) => shell?.handleSidecarEvent(name, payload),
    log: (level, message) => log(level, message),
  });

  const child = spawn(command.command, command.args, {
    cwd: repoRoot,
    env: command.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  sidecarProcess = child;
  log("info", `sidecar pid=${child.pid ?? "unknown"}`);

  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (text) log("info", `[sidecar stdout] ${text.slice(0, 4000)}`);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (text) log("warn", `[sidecar stderr] ${text.slice(0, 4000)}`);
  });
  child.once("exit", (code, signal) => {
    log("warn", `sidecar exited code=${code ?? "null"} signal=${signal ?? "null"}`);
  });
  child.once("error", (error) => {
    log("error", `sidecar spawn error: ${error.message}`);
  });

  if (JobObjectKeeper.supported && child.pid) {
    const unpackedRoot = appRoot.includes("app.asar")
      ? appRoot.replace(/app\.asar(?=$|[\\/])/, "app.asar.unpacked")
      : appRoot;
    jobKeeper = new JobObjectKeeper(path.join(unpackedRoot, "electron", "job-object.ps1"), log);
    try {
      await jobKeeper.attach(child.pid);
    } catch (error) {
      log("error", `job object attach failed: ${(error as Error).message}`);
    }
  }

  if (jobKeeper && child.pid) {
    jobKeeper.assignTree(child.pid);
  }

  // Every successful (re)connect refreshes shell state and re-binds the job
  // object tree. app mode cannot rely on the initial boot calls: the named
  // pipe is usually still connecting when boot() returns.
  sidecar.on("connected", () => {
    log("info", `sidecar pipe connected; syncing shell state (mode=${runMode})`);
    if (jobKeeper && child.pid) {
      jobKeeper.assignTree(child.pid);
      log("info", `job object process tree assigned for pid ${child.pid}`);
    }
    void shell?.refreshDesktopPrefs();
    void shell?.hydrateJobs();
  });
  sidecar.start();

  if (waitForReady) {
    await sidecar.waitForConnection(60_000);
  }
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve();
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  shutdownPromise = (async () => {
    log("info", "shutting down");
    powerSave?.dispose();
    powerSave = null;
    shell?.dispose();
    shell = null;
    cleanFeed?.dispose();
    cleanFeed = null;
    popout?.dispose();
    popout = null;
    try {
      if (sidecar?.isConnected) {
        await sidecar.request("app.shutdown", undefined, 2000);
        log("info", "sidecar acknowledged app.shutdown");
      }
    } catch (error) {
      log("warn", `app.shutdown failed: ${(error as Error).message}`);
    }
    sidecar?.stop();
    sidecar = null;
    const child = sidecarProcess;
    sidecarProcess = null;
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    if (child) {
      await waitForChildExit(child, 2000);
    }
    if (jobKeeper) {
      await jobKeeper.dispose();
      jobKeeper = null;
    }
  })();
  return shutdownPromise;
}

interface PackageProbeCheck {
  name: string;
  ok: boolean;
  note?: string;
}

/**
 * 打包态验收探针（--package-probe）。
 *
 * 与 --smoke 的区别：它直接运行在已打包的 VideoWorkbench.exe 内，验证的是
 * asar 内的 dist / dist-electron、process.resourcesPath 的 sidecar 解析链和
 * 真实 wb-media:// 协议分发；产物写 WB_PACKAGE_PROBE_OUT，不往 app.asar 里写。
 */
async function runPackageProbe(context: SmokeContext): Promise<number> {
  const startedAt = new Date().toISOString();
  const outPath = process.env.WB_PACKAGE_PROBE_OUT || path.join(os.tmpdir(), "wb-package-probe.json");
  const checks: PackageProbeCheck[] = [];
  const add = (name: string, ok: boolean, note?: string): void => {
    checks.push({ name, ok: Boolean(ok), note });
  };
  const report: Record<string, unknown> = {
    mode: "package-probe",
    ok: false,
    startedAt,
    appRoot,
    resourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged,
    electronPid: process.pid,
    sidecarPid: context.sidecarPid,
    jobObjectPid: context.jobKeeper?.helperPid ?? null,
    sidecarMode: context.sidecarMode,
    pipeName: context.pipeName,
    smokeConfigPath: context.smokeConfigPath,
  };
  let win: BrowserWindow | null = null;
  try {
    add("app.isPackaged", app.isPackaged);
    const indexHtml = path.join(appRoot, "dist", "index.html");
    add("renderer dist/index.html 存在", fs.existsSync(indexHtml), indexHtml);

    win = new BrowserWindow({
      width: 1100,
      height: 760,
      show: false,
      title: "VideoWorkbench Package Probe",
      webPreferences: {
        preload: path.join(appRoot, "dist-electron", "electron", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    // Electron 45 的 WebContents 类型没有暴露 getLastWebPreferences；运行时仍在。
    const webPrefs =
      (win.webContents as unknown as { getLastWebPreferences?: () => Record<string, unknown> }).getLastWebPreferences?.() ??
      {};
    const security = {
      contextIsolation: webPrefs.contextIsolation === true,
      nodeIntegration: webPrefs.nodeIntegration === true,
      sandbox: webPrefs.sandbox === true,
      webSecurity: webPrefs.webSecurity === true,
    };
    report.security = security;
    add("contextIsolation=true", security.contextIsolation);
    add("nodeIntegration=false", security.nodeIntegration === false);
    add("sandbox=true", security.sandbox);
    add("webSecurity=true", security.webSecurity);

    await win.loadFile(indexHtml);

    const script = [
      "(async () => {",
      "  if (!window.wbDesktop || typeof window.wbDesktop.rpc !== 'function') throw new Error('wbDesktop bridge missing');",
      "  const rpc = (method, params) => window.wbDesktop.rpc(method, params);",
      "  const info = await rpc('app.info');",
      "  const before = await rpc('app.desktop_prefs.get');",
      "  const flipped = await rpc('app.desktop_prefs.put', { dev_tools_visible: !before.dev_tools_visible });",
      "  const after = await rpc('app.desktop_prefs.get');",
      "  const restored = await rpc('app.desktop_prefs.put', { dev_tools_visible: before.dev_tools_visible });",
      "  const final = await rpc('app.desktop_prefs.get');",
      "  return { info, before, flipped, after, restored, final };",
      "})()",
    ].join("\n");
    const bridge = (await win.webContents.executeJavaScript(script, true)) as {
      info: { name?: string; version?: string } & Record<string, unknown>;
      before: { dev_tools_visible?: boolean } & Record<string, unknown>;
      flipped: { dev_tools_visible?: boolean } & Record<string, unknown>;
      after: { dev_tools_visible?: boolean } & Record<string, unknown>;
      restored: { dev_tools_visible?: boolean } & Record<string, unknown>;
      final: { dev_tools_visible?: boolean } & Record<string, unknown>;
    };
    report.appInfo = bridge.info;
    report.prefs = {
      before: bridge.before,
      flipped: bridge.flipped,
      after: bridge.after,
      restored: bridge.restored,
      final: bridge.final,
    };
    add("app.info 往返", Boolean(bridge.info && bridge.info.name), String(bridge.info?.name ?? ""));
    const beforeFlag = bridge.before.dev_tools_visible;
    const roundtrip =
      typeof beforeFlag === "boolean" &&
      bridge.flipped.dev_tools_visible === !beforeFlag &&
      bridge.after.dev_tools_visible === !beforeFlag &&
      bridge.restored.dev_tools_visible === beforeFlag &&
      bridge.final.dev_tools_visible === beforeFlag;
    add("app.desktop_prefs.get/put 往返", roundtrip, `before=${String(beforeFlag)}`);

    let videoPath = process.env.WB_SMOKE_VIDEO || "";
    if (!videoPath) {
      videoPath = path.join(os.tmpdir(), `wb-package-probe-${process.pid}.bin`);
      fs.writeFileSync(videoPath, Buffer.alloc(4096, 0x11));
    }
    context.media.allowFile(videoPath);
    const range = await context.media.probeRange(videoPath, 0, 1023);
    const denied = await context.media.probeUnauthorized();
    report.media = { videoPath, range, unauthorized: denied };
    add("wb-media:// 206 Range", range.status === 206, JSON.stringify(range.headers));
    add("wb-media:// 403 越权", denied.status === 403, String(denied.status));
  } catch (error) {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    report.error = message;
    add("probe 未抛异常", false, message);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
  report.checks = checks;
  report.ok = checks.every((item) => item.ok);
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  log(report.ok ? "info" : "error", `package probe ${report.ok ? "PASS" : "FAIL"} -> ${outPath}`);
  await shutdown();
  return report.ok ? 0 : 1;
}

async function boot(): Promise<void> {
  appRoot = app.getAppPath();
  repoRoot = process.env.WB_REPO_ROOT || path.resolve(appRoot, "..");
  runMode = resolveRunMode(process.argv);
  if (runMode === "app") {
    logFile = path.join(app.getPath("logs"), "main.log");
  } else {
    // 开发态仍写仓库内 .smoke（smoke-runner 的既有约定）；打包态 appRoot 在
    // app.asar 内只读，运行产物必须落到系统临时区。
    const artifactRoot = app.isPackaged ? path.join(os.tmpdir(), `wb-${runMode}-${process.pid}`) : appRoot;
    smokeDir = path.join(artifactRoot, ".smoke");
    ensureDir(smokeDir);
    logFile = path.join(smokeDir, "main.log");
  }
  if (runMode !== "app") {
    if (process.env.WB_CONFIG) {
      log("warn", "WB_CONFIG is set but ignored in smoke/hold; using the isolated temp config");
    }
    prepareSmokeConfig();
  }

  Menu.setApplicationMenu(null);
  media = new MediaProtocol(parseMediaRoots(process.env.WB_MEDIA_ROOTS));
  media.install();
  cleanFeed = new CleanFeedManager({ appRoot, log });
  popout = new PopoutWindowManager({ appRoot, log, getMainWindow: () => shell?.getMainWindow() ?? null });
  shell = new ShellIpcController({
    appRoot,
    hasSingleInstanceLock,
    getRunMode: () => runMode,
    getSecondInstanceCount: () => secondInstanceCount,
    getSidecar: () => sidecar,
    getMedia: () => media,
    getPowerSave: () => powerSave,
    getCleanFeed: () => cleanFeed,
    log,
  });
  powerSave = new PowerSaveController(powerSaveBlocker, () => shell?.jobTracker.hasHeavyActive() ?? false);
  shell.register();
  registerPopoutIpc({ getPopout: () => popout, log });
  installNativeThemeWatcher();
  installDisplayWatchers();

  const hasWbVideo = Boolean(process.env.WB_SMOKE_VIDEO) || runMode !== "app";
  if (hasWbVideo) {
    log("info", `mode=${runMode} media roots=${media.getRoots().join(";") || "(none)"}`);
  }

  const readyPromise = startSidecar(runMode !== "app");

  if (runMode === "app") {
    shell.createMainWindow();
    readyPromise.catch((error) => log("error", `sidecar startup failed: ${(error as Error).message}`));
    return;
  }

  try {
    await readyPromise;
  } catch (error) {
    log("error", `sidecar not ready: ${(error as Error).message}`);
  }

  const context: SmokeContext = {
    appRoot,
    repoRoot,
    pipeName,
    sidecarMode,
    sidecar,
    sidecarPid: sidecarProcess?.pid ?? null,
    smokeConfigPath,
    media,
    jobKeeper,
  };

  if (packageProbeMode) {
    const probeExit = await runPackageProbe(context);
    if (probeExit === 0) {
      cleanupSmokeConfig();
    } else if (smokeConfigPath) {
      log("warn", `package probe failed; keeping isolated config for diagnostics: ${smokeConfigPath}`);
    }
    app.exit(probeExit);
    return;
  }

  if (runMode === "smoke") {
    const smoke = await runSmoke(context);
    log(smoke.exitCode === 0 ? "info" : "error", `smoke finished exit=${smoke.exitCode} result=${smoke.resultPath}`);
    await shutdown();
    if (smoke.exitCode === 0) {
      cleanupSmokeConfig();
    } else if (smokeConfigPath) {
      log("warn", `smoke failed; keeping isolated config for diagnostics: ${smokeConfigPath}`);
    }
    app.exit(smoke.exitCode);
    return;
  }

  const hold = await runHold(context);
  log("info", `hold mode active: ${hold.holdPath}`);
}

app.on("before-quit", (event) => {
  if (shuttingDown) return;
  event.preventDefault();
  void shutdown().finally(() => {
    shuttingDown = true;
    app.exit(0);
  });
});

app.on("window-all-closed", () => {
  if (isNonMacOSPlatform()) app.quit();
});

process.on("SIGINT", () => {
  void shutdown().finally(() => app.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().finally(() => app.exit(0));
});

if (hasSingleInstanceLock) {
  void app.whenReady().then(boot).catch((error) => {
    log("error", `fatal boot error: ${(error as Error).stack ?? String(error)}`);
    app.exit(1);
  });
}
