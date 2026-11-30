import { app, BrowserWindow } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

import type { SidecarClient } from "./sidecar-client";
import type { MediaProtocol } from "./media-protocol";
import type { JobObjectKeeper } from "./job-object";

export interface SmokeContext {
  appRoot: string;
  repoRoot: string;
  pipeName: string;
  sidecarMode: string;
  sidecar: SidecarClient | null;
  sidecarPid: number | null;
  media: MediaProtocol;
  jobKeeper: JobObjectKeeper | null;
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function writeJson(filePath: string, value: unknown): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function generateFixture(target: string): void {
  const ffmpeg = process.env.WB_FFMPEG || "ffmpeg";
  const args = [
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=30:duration=4",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=4",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    target,
  ];
  execFileSync(ffmpeg, args, { stdio: "ignore", timeout: 180_000 });
}

function resolveSmokeVideo(smokeDir: string): string {
  const fromEnv = process.env.WB_SMOKE_VIDEO;
  if (fromEnv) {
    const absolute = path.resolve(fromEnv);
    if (!fs.existsSync(absolute)) {
      throw new Error(`WB_SMOKE_VIDEO does not exist: ${absolute}`);
    }
    return absolute;
  }
  const fixture = path.join(smokeDir, "smoke-fixture.mp4");
  if (fs.existsSync(fixture) && fs.statSync(fixture).size > 1024) {
    return fixture;
  }
  generateFixture(fixture);
  if (!fs.existsSync(fixture) || fs.statSync(fixture).size <= 1024) {
    throw new Error("failed to generate smoke fixture video (ffmpeg)");
  }
  return fixture;
}

function playbackScript(videoPath: string): string {
  return `(async () => {
    const statusEl = document.getElementById("status");
    const video = document.getElementById("wb-smoke-video");
    const info = await window.wbDesktop.rpc("app.info");
    const url = window.wbDesktop.mediaUrl(${JSON.stringify(videoPath)});
    const metadata = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("loadedmetadata timeout")), 20000);
      video.addEventListener("loadedmetadata", () => {
        clearTimeout(timer);
        resolve({ duration: video.duration });
      }, { once: true });
      video.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("media error " + (video.error ? video.error.code : "?")));
      }, { once: true });
      video.src = url;
      video.load();
    });
    const target = metadata.duration * 0.5;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("seeked timeout")), 20000);
      video.addEventListener("seeked", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      video.currentTime = target;
    });
    video.pause();
    await new Promise((resolve) => setTimeout(resolve, 600));
    const result = {
      info,
      duration: video.duration,
      target,
      currentTime: video.currentTime,
      readyState: video.readyState,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      mediaUrl: url,
      statusText: "",
    };
    statusEl.textContent = JSON.stringify(result, null, 2);
    statusEl.style.opacity = "0.999";
    void statusEl.offsetHeight;
    statusEl.style.opacity = "1";
    result.statusText = statusEl.textContent;
    return result;
  })()`;
}

function createSmokeWindow(appRoot: string, show: boolean): BrowserWindow {
  return new BrowserWindow({
    width: 1000,
    height: 640,
    show,
    title: "VideoWorkbench Smoke",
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
}

function createAppShellWindow(appRoot: string): BrowserWindow {
  return new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    title: "VideoWorkbench",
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
}

interface TcpScanResult {
  ok: boolean;
  error: string;
  listeners: Array<{ protocol: string; local: string; pid: number }>;
}

function listListeningTcpPorts(pids: Set<number>): TcpScanResult {
  let output = "";
  try {
    output = execFileSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true });
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      listeners: [],
    };
  }
  const found: Array<{ protocol: string; local: string; pid: number }> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^(TCP)\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
    if (!match) continue;
    const pid = Number(match[4]);
    if (pids.has(pid)) {
      found.push({ protocol: match[1], local: match[2], pid });
    }
  }
  return { ok: true, error: "", listeners: found };
}

async function captureAppShell(
  appRoot: string,
  smokeDir: string,
): Promise<{ screenshot: string; backendText: string; appTitle: string }> {
  const indexHtml = path.join(appRoot, "dist", "index.html");
  if (!fs.existsSync(indexHtml)) {
    throw new Error("dist/index.html not found; run npm run build before npm run smoke");
  }
  const win = createAppShellWindow(appRoot);
  try {
    await win.loadFile(indexHtml);
    const details = (await win.webContents.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFor = async (selector, timeout = 20000) => {
          const started = Date.now();
          while (Date.now() - started < timeout) {
            const element = document.querySelector(selector);
            if (element) return element;
            await sleep(100);
          }
          throw new Error("timeout waiting for " + selector);
        };
        const button = await waitFor('[data-testid="rpc-button"]');
        button.click();
        const facts = await waitFor(".facts--backend");
        await sleep(300);
        return { backendText: facts.innerText, appTitle: document.title };
      })()`,
      true,
    )) as { backendText: string; appTitle: string };
    await new Promise((resolve) => setTimeout(resolve, 300));
    const image = await win.webContents.capturePage();
    const screenshot = path.join(smokeDir, "app-shell.png");
    fs.writeFileSync(screenshot, image.toPNG());
    return { screenshot, backendText: details.backendText, appTitle: details.appTitle };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

export async function runSmoke(context: SmokeContext): Promise<{ exitCode: number; resultPath: string }> {
  const smokeDir = path.join(context.appRoot, ".smoke");
  ensureDir(smokeDir);
  const resultPath = path.join(smokeDir, "smoke.json");
  const screenshotPath = path.join(smokeDir, "smoke.png");
  const startedAt = Date.now();
  const result: Record<string, unknown> = {
    ok: false,
    mode: "smoke",
    startedAt: new Date(startedAt).toISOString(),
    appRoot: context.appRoot,
    pipeName: context.pipeName,
    sidecarMode: context.sidecarMode,
    electronPid: process.pid,
    sidecarPid: context.sidecarPid,
    jobObject: context.jobKeeper
      ? { ready: context.jobKeeper.ready, helperPid: context.jobKeeper.helperPid, assignedPid: context.jobKeeper.assignedPid }
      : null,
    checks: {} as Record<string, boolean>,
    errors: [] as string[],
  };

  let win: BrowserWindow | null = null;
  try {
    const videoPath = resolveSmokeVideo(smokeDir);
    result.videoPath = videoPath;
    context.media.allowFile(videoPath);
    context.media.resetStats();

    win = createSmokeWindow(context.appRoot, false);
    await win.loadFile(path.join(context.appRoot, "electron", "smoke", "smoke.html"));

    const rangeProbe = await context.media.probeRange(videoPath, 0, 1023);
    result.rangeProbe = rangeProbe;

    const playback = (await win.webContents.executeJavaScript(playbackScript(videoPath), true)) as {
      info?: Record<string, unknown>;
      duration: number;
      target: number;
      currentTime: number;
      readyState: number;
      videoWidth: number;
      videoHeight: number;
      mediaUrl: string;
    };
    result.appInfo = playback.info;
    const displayPlayback = { ...playback } as Record<string, unknown>;
    delete displayPlayback.statusText;
    await win.webContents.executeJavaScript(
      `document.getElementById("status").textContent = ${JSON.stringify(JSON.stringify(displayPlayback, null, 2))}`,
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 400));

    result.playback = {
      statusText: (playback as { statusText?: string }).statusText,
      duration: playback.duration,
      target: playback.target,
      currentTime: playback.currentTime,
      readyState: playback.readyState,
      videoWidth: playback.videoWidth,
      videoHeight: playback.videoHeight,
      mediaUrl: playback.mediaUrl,
    };

    if (playback.info && typeof playback.info.media_root === "string") {
      context.media.addRoot(playback.info.media_root as string);
    }

    const unauthorized = await context.media.probeUnauthorized();
    result.unauthorizedProbe = unauthorized;

    await new Promise((resolve) => setTimeout(resolve, 500));
    if (win && !win.isDestroyed()) {
      const image = await win.webContents.capturePage();
      fs.writeFileSync(screenshotPath, image.toPNG());
      result.screenshot = screenshotPath;
    }

    let appShell: { screenshot: string; backendText: string; appTitle: string } | null = null;
    try {
      appShell = await captureAppShell(context.appRoot, smokeDir);
      result.appShellScreenshot = appShell.screenshot;
      result.appShell = { appTitle: appShell.appTitle, backendText: appShell.backendText };
    } catch (error) {
      result.appShellError = error instanceof Error ? error.message : String(error);
    }

    const listeningPids = new Set<number>([process.pid]);
    if (context.sidecarPid) listeningPids.add(context.sidecarPid);
    const tcpScan = listListeningTcpPorts(listeningPids);
    const tcpListeners = tcpScan.listeners;
    result.tcpListeners = tcpListeners;
    result.tcpListenersOk = tcpScan.ok;
    if (tcpScan.error) result.tcpListenersError = tcpScan.error;

    const requests = context.media.getRequestLog();
    result.mediaRequests = requests.slice(-12);
    result.rangeRequestCount = requests.filter((entry) => Boolean(entry.range)).length;
    result.firstRangeStatus = context.media.getFirstRangeStatus();

    const infoForChecks = playback.info as
      | { name?: unknown; version?: unknown; config_path?: unknown; media_root?: unknown; disk?: { free_bytes?: unknown; total_bytes?: unknown } }
      | undefined;
    const checks: Record<string, boolean> = {
      appInfoOk: Boolean(
        infoForChecks &&
          infoForChecks.name === "VideoWorkbench" &&
          typeof infoForChecks.version === "string" &&
          infoForChecks.version.length > 0 &&
          typeof infoForChecks.config_path === "string" &&
          typeof infoForChecks.media_root === "string" &&
          typeof infoForChecks.disk?.free_bytes === "number" &&
          typeof infoForChecks.disk?.total_bytes === "number",
      ),
      firstRangeStatus206: result.firstRangeStatus === 206,
      rangeProbe206: rangeProbe.status === 206,
      rangeHeadersOk:
        rangeProbe.headers["accept-ranges"] === "bytes" &&
        String(rangeProbe.headers["content-range"] ?? "").startsWith("bytes 0-1023/") &&
        rangeProbe.headers["content-length"] === "1024" &&
        String(rangeProbe.headers["content-type"] ?? "").startsWith("video/mp4"),
      readyStateAtLeast2: playback.readyState >= 2,
      seekedToHalf: Math.abs(playback.currentTime - playback.target) < Math.max(0.5, playback.duration * 0.1),
      unauthorized403: unauthorized.status === 403,
      appShellRendered: Boolean(
        appShell &&
          appShell.backendText.includes("产品名称") &&
          appShell.backendText.includes("VideoWorkbench") &&
          appShell.backendText.includes("0.5.0"),
      ),
      netstatOk: tcpScan.ok,
      noTcpListeners: tcpScan.ok && tcpListeners.length === 0,
    };
    result.app = playback.info;
    result.media = {
      firstRangeStatus: result.firstRangeStatus,
      readyState: playback.readyState,
      unauthorizedStatus: unauthorized.status,
      seekRatio: playback.duration > 0 ? playback.currentTime / playback.duration : null,
      rangeHeaders: rangeProbe.headers,
      videoPath,
    };
    result.checks = checks;
    result.ok = Object.values(checks).every(Boolean);

    result.durationMs = Date.now() - startedAt;
    writeJson(resultPath, result);
    return { exitCode: result.ok ? 0 : 1, resultPath };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    (result.errors as string[]).push(message);
    result.durationMs = Date.now() - startedAt;
    try {
      if (win && !win.isDestroyed()) {
        const image = await win.webContents.capturePage();
        fs.writeFileSync(screenshotPath, image.toPNG());
        result.screenshot = screenshotPath;
      }
    } catch {
      /* screenshot is best-effort on failure */
    }
    writeJson(resultPath, result);
    return { exitCode: 1, resultPath };
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
}

export async function runHold(context: SmokeContext): Promise<{ holdPath: string }> {
  const smokeDir = path.join(context.appRoot, ".smoke");
  ensureDir(smokeDir);
  const holdPath = path.join(smokeDir, "hold.json");
  const win = createSmokeWindow(context.appRoot, true);
  await win.loadFile(path.join(context.appRoot, "electron", "smoke", "smoke.html"));
  await win.webContents.executeJavaScript(
    `document.getElementById("status").textContent = "HOLD MODE — QA may terminate the Electron process";`,
    true,
  );
  writeJson(holdPath, {
    electronPid: process.pid,
    sidecarPid: context.sidecarPid,
    jobObjectHelperPid: context.jobKeeper?.helperPid ?? null,
    pipeName: context.pipeName,
    sidecarMode: context.sidecarMode,
    startedAt: new Date().toISOString(),
  });
  return { holdPath };
}