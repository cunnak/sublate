/**
 * updater.ts -- lightweight in-house updater for the Electron main process.
 * ---------------------------------------------------------------------------
 * Batch 4A (D1 + D6 + D9): zero third-party runtime dependencies.
 * Only Electron built-ins (net / session / shell) and Node built-ins
 * (node:crypto, node:fs, node:path, node:os, node:child_process) are used.
 * All user-visible text goes through mt(...) from ./i18n; this file must stay
 * free of bare CJK characters so scan_bare_cjk.py --electron reports zero.
 */
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { mt } from "./i18n";
import type {
  UpdaterAssetKind,
  UpdaterInstallResult,
  UpdaterState,
  UpdaterStatus,
  UpdaterBridge,
} from "../shared/ipc-contract";

export type { UpdaterAssetKind, UpdaterInstallResult, UpdaterState, UpdaterStatus, UpdaterBridge };

export const DEFAULT_RELEASE_API_URL = "https://api.github.com/repos/cunnak/sublate/releases/latest";
export const DEFAULT_RELEASE_PAGE_URL = "https://github.com/cunnak/sublate/releases";
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_AUTO_CHECK_THROTTLE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_STARTUP_CHECK_DELAY_MS = 5_000;
export const DEFAULT_NSIS_WAIT_TIMEOUT_SEC = 30;
export const SIDECAR_EXE_NAME = "VideoWorkbenchSidecar.exe";
export const SHA256SUMS_ASSET_NAME = "SHA256SUMS.txt";

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface ReleaseInfo {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: ReleaseAsset[];
}

/* ----------------------------------------------------------- pure helpers */

interface ParsedSemver {
  core: number[];
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver {
  let text = String(raw ?? "").trim();
  if (text.startsWith("v") || text.startsWith("V")) text = text.slice(1);
  // Drop build metadata; it never participates in precedence.
  const plusIndex = text.indexOf("+");
  if (plusIndex >= 0) text = text.slice(0, plusIndex);
  const dashIndex = text.indexOf("-");
  const coreText = dashIndex >= 0 ? text.slice(0, dashIndex) : text;
  const preText = dashIndex >= 0 ? text.slice(dashIndex + 1) : "";
  const core = coreText.split(".").map((part) => {
    const match = /^\d+/.exec(part.trim());
    return match ? Number.parseInt(match[0], 10) : 0;
  });
  while (core.length < 3) core.push(0);
  const prerelease = preText ? preText.split(".").filter((part) => part.length > 0) : [];
  return { core, prerelease };
}

/** Semver precedence: negative when a < b, zero when equal, positive when a > b. */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  const len = Math.max(left.core.length, right.core.length);
  for (let i = 0; i < len; i += 1) {
    const x = left.core[i] ?? 0;
    const y = right.core[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  const lp = left.prerelease;
  const rp = right.prerelease;
  if (lp.length === 0 && rp.length === 0) return 0;
  // A version without prerelease identifiers has higher precedence.
  if (lp.length === 0) return 1;
  if (rp.length === 0) return -1;
  const preLen = Math.max(lp.length, rp.length);
  for (let i = 0; i < preLen; i += 1) {
    const x = lp[i];
    const y = rp[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const diff = Number.parseInt(x, 10) - Number.parseInt(y, 10);
      if (diff !== 0) return diff > 0 ? 1 : -1;
      continue;
    }
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * Parse SHA256SUMS.txt content into basename(lowercase) -> hex(lowercase).
 * Accepts "<64hex>  <filename>", "<64hex> *<filename>", path prefixes and
 * uppercase hex digits. Malformed lines are skipped.
 */
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of String(content ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hex = match[1].toLowerCase();
    let name = match[2].trim().replace(/^["']|["']$/g, "");
    name = name.replace(/\\/g, "/");
    const base = name.split("/").pop() ?? name;
    if (!base) continue;
    map.set(base.toLowerCase(), hex);
  }
  return map;
}

function normalizeVersionTag(version: string): string {
  let text = String(version ?? "").trim();
  if (text.startsWith("v") || text.startsWith("V")) text = text.slice(1);
  return text;
}

const STRICT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Strict version gate for values that flow into filesystem paths.
 * Rejects path traversal ("..", "/", "\\") and anything outside semver-ish form.
 */
export function isValidVersionTag(version: string): boolean {
  const text = String(version ?? "").trim();
  if (!text) return false;
  if (text.includes("..") || text.includes("/") || text.includes("\\")) return false;
  return STRICT_VERSION_RE.test(text);
}

/**
 * Pick the exact release asset for the running install kind plus the checksum
 * manifest. Returns nulls when the release has no matching asset.
 */
export function pickReleaseAsset(
  assets: ReleaseAsset[],
  version: string,
  kind: UpdaterAssetKind,
): { asset: ReleaseAsset | null; checksums: ReleaseAsset | null } {
  const list = Array.isArray(assets) ? assets : [];
  const ver = normalizeVersionTag(version);
  const wanted =
    kind === "nsis"
      ? "Sublate-Setup-" + ver + "-win-x64.exe"
      : "Sublate-" + ver + "-win-x64-portable.zip";
  let asset: ReleaseAsset | null = null;
  let checksums: ReleaseAsset | null = null;
  for (const item of list) {
    if (!item || typeof item.name !== "string") continue;
    const name = item.name.trim();
    // Asset names are used as local file names: reject path separators and any
    // value that is not already a bare basename.
    if (!name || name.includes("/") || name.includes("\\") || path.basename(name) !== name) continue;
    if (name === wanted) asset = item;
    if (name.toLowerCase() === SHA256SUMS_ASSET_NAME.toLowerCase()) checksums = item;
  }
  return { asset, checksums };
}

/** Installed NSIS builds carry an uninstaller next to the executable. */
export function detectInstallKind(
  execPath: string,
  existsFn: (p: string) => boolean = (p) => fs.existsSync(p),
): UpdaterAssetKind {
  const dir = path.dirname(String(execPath ?? ""));
  const candidates = ["Uninstall Sublate.exe", "Uninstall VideoWorkbench.exe"];
  for (const name of candidates) {
    try {
      if (existsFn(path.join(dir, name))) return "nsis";
    } catch {
      /* treat probe failure as absent */
    }
  }
  return "portable";
}

/** Startup silent check gate: enabled, never checked yet, or older than throttle. */
export function shouldRunAutoCheck(
  lastCheckedAt: number | null,
  nowMs: number,
  autoCheckUpdates: boolean,
  throttleMs: number = DEFAULT_AUTO_CHECK_THROTTLE_MS,
): boolean {
  if (!autoCheckUpdates) return false;
  if (lastCheckedAt === null || !Number.isFinite(lastCheckedAt) || lastCheckedAt <= 0) return true;
  if (!Number.isFinite(nowMs)) return false;
  // Clock rollback: do not stay throttled forever; allow one fresh check.
  if (nowMs < lastCheckedAt) return true;
  return nowMs - lastCheckedAt >= throttleMs;
}

/** Streamed SHA-256 over a local file; returns lowercase actual hex. */
export function verifyFileSha256(
  filePath: string,
  expectedHex: string,
): Promise<{ ok: boolean; actual: string }> {
  const expected = String(expectedHex ?? "").trim().toLowerCase();
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk: Buffer | string) => {
      hash.update(chunk);
    });
    stream.on("end", () => {
      const actual = hash.digest("hex").toLowerCase();
      resolve({ ok: expected.length === 64 && actual === expected, actual });
    });
  });
}

function psSingleQuote(value: string): string {
  return String(value ?? "").replace(/'/g, "''");
}

export interface NsisLauncherOptions {
  appPid: number;
  appExeName: string;
  sidecarExeName: string;
  installerPath: string;
  timeoutSec?: number;
}

/**
 * Build a standalone PowerShell guard script that waits for the current app
 * PID, the app executable and the sidecar executable to fully exit (bounded by
 * timeoutSec, default 30s), then launches the standard NSIS installer wizard.
 * The script removes its own temporary .ps1 file before exiting.
 */
export function buildNsisLauncherScript(opts: NsisLauncherOptions): string {
  const timeoutSec =
    typeof opts.timeoutSec === "number" && Number.isFinite(opts.timeoutSec) && opts.timeoutSec > 0
      ? Math.floor(opts.timeoutSec)
      : DEFAULT_NSIS_WAIT_TIMEOUT_SEC;
  const appPid = Number.isFinite(opts.appPid) ? Math.floor(opts.appPid) : 0;
  const appExe = psSingleQuote(opts.appExeName || "Sublate.exe");
  const sidecarExe = psSingleQuote(opts.sidecarExeName || SIDECAR_EXE_NAME);
  const installer = psSingleQuote(opts.installerPath || "");
  const scriptLines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$appPid = " + appPid,
    "$appExe = '" + appExe + "'",
    "$sidecarExe = '" + sidecarExe + "'",
    "$installer = '" + installer + "'",
    "$timeoutSec = " + timeoutSec,
    "function Test-WbProcessAlive([int]$procId, [string]$procName) {",
    "  if ($procId -gt 0) {",
    "    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue",
    "    if ($p) { return $true }",
    "  }",
    "  if ($procName) {",
    "    $n = [System.IO.Path]::GetFileNameWithoutExtension($procName)",
    "    $q = Get-Process -Name $n -ErrorAction SilentlyContinue",
    "    if ($q) { return $true }",
    "  }",
    "  return $false",
    "}",
    "$deadline = (Get-Date).AddSeconds($timeoutSec)",
    "try {",
    "  while ((Get-Date) -lt $deadline) {",
    "    $alive = $false",
    "    if (Test-WbProcessAlive $appPid $appExe) { $alive = $true }",
    "    if (Test-WbProcessAlive 0 $sidecarExe) { $alive = $true }",
    "    if (-not $alive) { break }",
    "    Start-Sleep -Milliseconds 400",
    "  }",
    "  $stillAlive = $false",
    "  if (Test-WbProcessAlive $appPid $appExe) { $stillAlive = $true }",
    "  if (Test-WbProcessAlive 0 $sidecarExe) { $stillAlive = $true }",
    "  if (-not $stillAlive) {",
    "    Start-Process -FilePath $installer",
    "  }",
    "} finally {",
    "  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
    "}",
  ];
  return scriptLines.join("\r\n") + "\r\n";
}

/* ------------------------------------------------------- runtime plumbing */

export type UpdaterLog = (level: "info" | "warn" | "error", message: string) => void;

export interface AppUpdaterOptions {
  currentVersion: string;
  isPackaged: boolean;
  execPath: string;
  userDataDir: string;
  releaseApiUrl?: string;
  fallbackReleasePageUrl?: string;
  getProxyUrl?: () => string | Promise<string>;
  requestTimeoutMs?: number;
  openExternal?: (url: string) => Promise<void> | void;
  showItemInFolder?: (filePath: string) => void;
  spawnInstaller?: (scriptPath: string, installerPath: string) => void;
  requestQuit?: () => void;
  onStateChange?: (state: UpdaterState) => void;
  log?: UpdaterLog;
  fetchImpl?: typeof fetch;
  existsFn?: (p: string) => boolean;
  tmpDir?: string;
  now?: () => number;
  /** Test seam: override the delay used by scheduleStartupCheck. */
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  /** Test seam: override the package file write stream factory. */
  createWriteStream?: (filePath: string) => fs.WriteStream;
}

export interface BackpressureWriter {
  write(chunk: Buffer): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** Write one chunk under backpressure; drain, error, and close always settle once. */
export function writeChunkWithBackpressure(
  writer: BackpressureWriter,
  chunk: Uint8Array,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      writer.off("drain", onDrain);
      writer.off("error", onError);
      writer.off("close", onClose);
    };
    const done = (failure?: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (failure !== undefined) {
        reject(failure instanceof Error ? failure : new Error(String(failure)));
      } else {
        resolve();
      }
    };
    const onDrain = (): void => done();
    const onError = (error: unknown): void => done(error ?? new Error("write stream error"));
    const onClose = (): void => done(new Error("write stream closed before drain"));

    writer.on("error", onError);
    writer.once("close", onClose);
    try {
      const ready = writer.write(Buffer.from(chunk));
      if (settled) return;
      if (ready) {
        done();
        return;
      }
      writer.on("drain", onDrain);
    } catch (error) {
      done(error);
    }
  });
}

interface PersistedUpdaterState {
  checkedAt?: number | null;
  autoCheckUpdates?: boolean;
}

interface ElectronModuleLike {
  net?: { fetch?: (url: string, init?: RequestInit) => Promise<Response> };
  session?: {
    fromPartition?: (partition: string, options?: { cache?: boolean }) => {
      setProxy?: (config: { mode?: string; proxyRules?: string }) => Promise<void>;
      fetch?: (url: string, init?: RequestInit) => Promise<Response>;
    };
  };
  shell?: {
    openExternal?: (url: string) => Promise<void>;
    showItemInFolder?: (p: string) => void;
  };
}

function loadElectronModule(): ElectronModuleLike | null {
  try {
    const g = globalThis as unknown as {
      require?: (id: string) => unknown;
      module?: { require?: (id: string) => unknown };
    };
    let req: ((id: string) => unknown) | null = null;
    if (typeof g.module?.require === "function") req = g.module.require.bind(g.module);
    else if (typeof g.require === "function") req = g.require;
    else if (typeof require === "function") req = require;
    if (!req) return null;
    const mod = req("electron") as ElectronModuleLike | undefined;
    if (!mod || typeof mod !== "object") return null;
    return mod;
  } catch {
    return null;
  }
}

export class AppUpdater {
  private readonly options: Required<
    Pick<
      AppUpdaterOptions,
      | "currentVersion"
      | "isPackaged"
      | "execPath"
      | "userDataDir"
      | "releaseApiUrl"
      | "fallbackReleasePageUrl"
      | "requestTimeoutMs"
    >
  >;
  private readonly getProxyUrl: () => string | Promise<string>;
  private readonly openExternalFn: (url: string) => Promise<void> | void;
  private readonly showItemInFolderFn: (filePath: string) => void;
  private readonly spawnInstallerFn: (scriptPath: string, installerPath: string) => void;
  private readonly requestQuitFn: () => void;
  private readonly onStateChange?: (state: UpdaterState) => void;
  private readonly logFn: UpdaterLog;
  private readonly fetchImpl?: typeof fetch;
  private readonly existsFn: (p: string) => boolean;
  private readonly tmpDir: string;
  private readonly nowFn: () => number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly createWriteStreamFn: (filePath: string) => fs.WriteStream;

  private state: UpdaterState;
  private release: ReleaseInfo | null = null;
  private selectedAsset: ReleaseAsset | null = null;
  private checksumsAsset: ReleaseAsset | null = null;
  private checking = false;
  private downloadAbort: AbortController | null = null;
  private downloadPromise: Promise<UpdaterState> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly stateFilePath: string;

  constructor(options: AppUpdaterOptions) {
    this.options = {
      currentVersion: String(options.currentVersion ?? "0.0.0"),
      isPackaged: Boolean(options.isPackaged),
      execPath: String(options.execPath ?? ""),
      userDataDir: String(options.userDataDir ?? ""),
      releaseApiUrl: String(options.releaseApiUrl || DEFAULT_RELEASE_API_URL),
      fallbackReleasePageUrl: String(options.fallbackReleasePageUrl || DEFAULT_RELEASE_PAGE_URL),
      requestTimeoutMs:
        typeof options.requestTimeoutMs === "number" && options.requestTimeoutMs > 0
          ? options.requestTimeoutMs
          : DEFAULT_REQUEST_TIMEOUT_MS,
    };
    this.getProxyUrl = options.getProxyUrl ?? (() => "");
    this.openExternalFn = options.openExternal ?? ((url) => {
      const electron = loadElectronModule();
      if (electron?.shell?.openExternal) return electron.shell.openExternal(url);
      throw new Error("openExternal is unavailable");
    });
    this.showItemInFolderFn = options.showItemInFolder ?? ((filePath) => {
      const electron = loadElectronModule();
      if (electron?.shell?.showItemInFolder) electron.shell.showItemInFolder(filePath);
    });
    this.spawnInstallerFn = options.spawnInstaller ?? ((scriptPath) => {
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath],
        { detached: true, stdio: "ignore", windowsHide: true },
      );
      child.unref();
    });
    this.requestQuitFn = options.requestQuit ?? (() => {});
    this.onStateChange = options.onStateChange;
    this.logFn = options.log ?? (() => {});
    this.fetchImpl = options.fetchImpl;
    this.existsFn = options.existsFn ?? ((p) => fs.existsSync(p));
    this.tmpDir = options.tmpDir || os.tmpdir();
    this.nowFn = options.now ?? (() => Date.now());
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
    this.createWriteStreamFn = options.createWriteStream ?? ((p) => fs.createWriteStream(p));
    this.stateFilePath = this.options.userDataDir
      ? path.join(this.options.userDataDir, "updater-state.json")
      : "";
    const persisted = this.readPersisted();
    this.state = {
      status: "idle",
      currentVersion: this.options.currentVersion,
      latestVersion: "",
      releaseNotes: "",
      releaseUrl: this.options.fallbackReleasePageUrl,
      assetName: "",
      assetKind: detectInstallKind(this.options.execPath, this.existsFn),
      progress: 0,
      bytesDownloaded: 0,
      bytesTotal: 0,
      downloadedPath: "",
      sha256Verified: false,
      isPackaged: this.options.isPackaged,
      autoCheckUpdates: typeof persisted.autoCheckUpdates === "boolean" ? persisted.autoCheckUpdates : true,
      errorMessage: "",
      checkedAt: typeof persisted.checkedAt === "number" ? persisted.checkedAt : null,
    };
  }

  /* --------------------------------------------------------- persistence */

  private readPersisted(): PersistedUpdaterState {
    if (!this.stateFilePath) return {};
    try {
      if (!fs.existsSync(this.stateFilePath)) return {};
      const raw = fs.readFileSync(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedUpdaterState;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  private persist(): void {
    if (!this.stateFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const payload: PersistedUpdaterState = {
        checkedAt: this.state.checkedAt,
        autoCheckUpdates: this.state.autoCheckUpdates,
      };
      fs.writeFileSync(this.stateFilePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    } catch (error) {
      this.log("warn", "updater state persist failed: " + String((error as Error)?.message ?? error));
    }
  }

  /* ------------------------------------------------------------- helpers */

  private log(level: "info" | "warn" | "error", message: string): void {
    try {
      this.logFn(level, message);
    } catch {
      /* logging is best-effort */
    }
  }

  private snapshot(): UpdaterState {
    return { ...this.state };
  }

  private emit(): void {
    const snap = this.snapshot();
    try {
      this.onStateChange?.(snap);
    } catch {
      /* listener errors never break updater flow */
    }
  }

  private patch(partial: Partial<UpdaterState>): UpdaterState {
    this.state = { ...this.state, ...partial };
    this.emit();
    return this.snapshot();
  }

  getState(): UpdaterState {
    return this.snapshot();
  }

  /**
   * Runs a request with a header timeout. The timeout timer is cleared once the
   * Response resolves, but the external signal -> internal controller bridge
   * stays attached when a cleanups array is supplied, so cancelling a stalled
   * body stream (blocked on reader.read()) actually aborts the fetch. The
   * caller owns the returned cleanup list and must run it when the stream ends.
   */
  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
    cleanups?: Array<() => void>,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutMs = this.options.requestTimeoutMs;
    let timedOut = false;
    const onAbort = (): void => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const detach = (): void => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    let rejectTimeout!: (error: Error) => void;
    const timeoutPromise = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
    });
    // A shared rejection source must never trigger unhandledRejection on its own.
    timeoutPromise.catch(() => undefined);
    const makeTimeoutError = (): Error => {
      const err = new Error(mt("updater.error.timeout")) as Error & { code?: string };
      err.name = "TimeoutError";
      err.code = "ETIMEDOUT";
      return err;
    };
    let finished = false;
    const finishOnce = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      detach();
    };
    const timer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      controller.abort();
      rejectTimeout(makeTimeoutError());
    }, timeoutMs);
    if (typeof timer === "object" && timer && "unref" in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
    const withBodyTimeout = <T,>(work: Promise<T>): Promise<T> => {
      const raced = Promise.race([work, timeoutPromise]);
      raced.catch(() => undefined);
      return raced.finally(finishOnce);
    };
    const wrapReader = (reader: {
      read: () => Promise<{ done: boolean; value?: unknown }>;
      releaseLock?: () => void;
      cancel?: (reason?: unknown) => Promise<unknown>;
    }) => new Proxy(reader, {
      get(rObj, rProp, rReceiver) {
        if (rProp === "read") {
          return () => {
            const p = rObj.read();
            return new Promise<{ done: boolean; value?: unknown }>((resolve, reject) => {
              p.then((result) => {
                if (result.done) finishOnce();
                resolve(result);
              }, (err) => {
                finishOnce();
                reject(err);
              });
              timeoutPromise.then(() => undefined, (err: Error) => reject(err));
            });
          };
        }
        if (rProp === "releaseLock") {
          return (...args: unknown[]) => {
            finishOnce();
            return typeof rObj.releaseLock === "function" ? rObj.releaseLock() : undefined;
          };
        }
        if (rProp === "cancel") {
          return (...args: unknown[]) => {
            finishOnce();
            return typeof rObj.cancel === "function" ? rObj.cancel(args[0]) : Promise.resolve();
          };
        }
        const rv = Reflect.get(rObj, rProp, rObj) as unknown;
        return typeof rv === "function" ? (rv as (...x: unknown[]) => unknown).bind(rObj) : rv;
      },
    });
    const wrapBodyStream = (stream: unknown): unknown => {
      if (!stream || typeof (stream as { getReader?: unknown }).getReader !== "function") return stream;
      const rawStream = stream as ReadableStream<Uint8Array>;
      return new Proxy(rawStream, {
        get(obj, prop) {
          if (prop === "getReader") return () => wrapReader(obj.getReader());
          const value = Reflect.get(obj, prop, obj) as unknown;
          return typeof value === "function" ? (value as (...x: unknown[]) => unknown).bind(obj) : value;
        },
      });
    };
    const wrapBodyTarget = <T extends object>(target: T): T => {
      return new Proxy(target, {
        get(obj, prop) {
          const value = Reflect.get(obj, prop, obj) as unknown;
          if (prop === "body") return wrapBodyStream(value);
          if (typeof value !== "function") return value;
          if (prop === "json" || prop === "text" || prop === "arrayBuffer" || prop === "blob" || prop === "formData") {
            return (...args: unknown[]) =>
              withBodyTimeout(Promise.resolve((value as (...a: unknown[]) => unknown).apply(obj, args)));
          }
          return (value as (...x: unknown[]) => unknown).bind(obj);
        },
      });
    };
    try {
      const fetchFn = await this.resolveFetch();
      const rawFetch = fetchFn(url, { ...init, signal: controller.signal });
      rawFetch.catch(() => undefined);
      const response = await Promise.race([rawFetch, timeoutPromise]);
      const wrapped = wrapBodyTarget(response);
      if (cleanups) cleanups.push(finishOnce);
      // Keep timer alive until body methods complete; cleanups can also finish it.
      return wrapped;
    } catch (error) {
      finishOnce();
      if (timedOut || (error as { code?: string })?.code === "ETIMEDOUT") {
        throw makeTimeoutError();
      }
      throw error;
    }
  }

  private async resolveFetch(): Promise<(url: string, init?: RequestInit) => Promise<Response>> {
    if (this.fetchImpl) return this.fetchImpl as (url: string, init?: RequestInit) => Promise<Response>;
    let proxy = "";
    try {
      proxy = String((await this.getProxyUrl()) ?? "").trim();
    } catch {
      proxy = "";
    }
    const electron = loadElectronModule();
    if (electron) {
      const fromPartition = electron.session?.fromPartition;
      if (proxy && typeof fromPartition === "function") {
        try {
          const ses = fromPartition("wb-updater-network", { cache: false });
          if (ses?.setProxy) await ses.setProxy({ mode: "fixed_servers", proxyRules: proxy });
          const sesFetch = ses?.fetch;
          if (typeof sesFetch === "function") {
            return (url, init) => sesFetch.call(ses, url, init);
          }
        } catch (error) {
          this.log("warn", "updater proxy session setup failed: " + String((error as Error)?.message ?? error));
        }
      }
      const netFetch = electron.net?.fetch;
      if (typeof netFetch === "function") {
        return (url, init) => netFetch.call(electron.net, url, init);
      }
    }
    if (typeof globalThis.fetch === "function") {
      return (url, init) => globalThis.fetch(url, init);
    }
    throw new Error(mt("updater.error.network"));
  }

  /** Only https is allowed; http is tolerated solely for the local mock server. */
  private assertAllowedUrl(rawUrl: string): void {
    const text = String(rawUrl ?? "").trim();
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      throw Object.assign(new Error(mt("updater.error.badUrl")), { code: "EBADURL" });
    }
    if (parsed.protocol === "https:") return;
    if (parsed.protocol === "http:") {
      const api = String(this.options.releaseApiUrl || "").trim();
      if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(api)) return;
    }
    throw Object.assign(new Error(mt("updater.error.badUrl")), { code: "EBADURL" });
  }

  private describeFetchError(error: unknown, manual: boolean): string {
    const code = String((error as { code?: string })?.code ?? "");
    const message = String((error as Error)?.message ?? error ?? "");
    if (code === "EBADURL") return mt("updater.error.badUrl");
    if (code === "ETIMEDOUT" || /timeout|timed out/i.test(message)) {
      return mt("updater.error.timeout");
    }
    if (/HTTP\s+\d{3}/.test(message)) {
      const match = /HTTP\s+(\d{3})/.exec(message);
      return mt("updater.error.http", { status: match ? match[1] : "?" });
    }
    if (!manual) return "";
    return mt("updater.error.network");
  }

  /* -------------------------------------------------------------- check */

  async check(options?: { manual?: boolean }): Promise<UpdaterState> {
    const manual = options?.manual !== false;
    if (this.checking) return this.snapshot();
    if (this.state.status === "downloading") return this.snapshot();
    this.checking = true;
    const previous = this.snapshot();
    const priorReady =
      previous.status === "ready" && previous.sha256Verified && Boolean(previous.downloadedPath)
        ? { ...previous }
        : null;
    if (manual) {
      this.patch({ status: "checking", errorMessage: "" });
    }
    try {
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": "Sublate-Updater/" + this.options.currentVersion,
      };
      const response = await this.fetchWithTimeout(this.options.releaseApiUrl, { method: "GET", headers });
      if (!response.ok) {
        throw Object.assign(new Error("HTTP " + response.status), { code: "EHTTP" });
      }
      let release: ReleaseInfo;
      try {
        release = (await response.json()) as ReleaseInfo;
      } catch {
        const invalid = new Error(mt("updater.error.invalidResponse"));
        (invalid as Error & { code?: string }).code = "EINVALID";
        throw invalid;
      }
      if (!release || typeof release !== "object" || typeof release.tag_name !== "string") {
        const invalid = new Error(mt("updater.error.invalidResponse"));
        (invalid as Error & { code?: string }).code = "EINVALID";
        throw invalid;
      }
      const now = this.nowFn();
      if (release.draft || release.prerelease) {
        this.release = null;
        this.selectedAsset = null;
        this.checksumsAsset = null;
        this.state = {
          ...this.state,
          status: "up_to_date",
          latestVersion: this.options.currentVersion,
          releaseNotes: "",
          releaseUrl: release.html_url || this.options.fallbackReleasePageUrl,
          assetName: "",
          progress: 0,
          bytesDownloaded: 0,
          bytesTotal: 0,
          downloadedPath: "",
          sha256Verified: false,
          errorMessage: "",
          checkedAt: now,
        };
        this.persist();
        return this.patch({});
      }
      const latest = normalizeVersionTag(release.tag_name);
      // A release tag flows into updates/<version>/<asset>; reject anything that
      // is not a strict semver (path traversal, separators, control chars).
      if (!isValidVersionTag(latest)) {
        const invalid = new Error(mt("updater.error.invalidResponse"));
        (invalid as Error & { code?: string }).code = "EINVALID";
        throw invalid;
      }
      const newer = compareSemver(latest, this.options.currentVersion) > 0;
      if (!newer) {
        this.release = null;
        this.selectedAsset = null;
        this.checksumsAsset = null;
        this.state = {
          ...this.state,
          status: "up_to_date",
          latestVersion: latest,
          releaseNotes: typeof release.body === "string" ? release.body : "",
          releaseUrl: release.html_url || this.options.fallbackReleasePageUrl,
          assetName: "",
          progress: 0,
          bytesDownloaded: 0,
          bytesTotal: 0,
          downloadedPath: "",
          sha256Verified: false,
          errorMessage: "",
          checkedAt: now,
        };
        this.persist();
        return this.patch({});
      }
      const kind = detectInstallKind(this.options.execPath, this.existsFn);
      const picked = pickReleaseAsset(release.assets ?? [], latest, kind);
      this.release = release;
      this.selectedAsset = picked.asset;
      this.checksumsAsset = picked.checksums;
      if (!picked.asset) {
        const message = mt("updater.error.noAsset");
        if (!manual) {
          this.log("warn", "silent update check found no asset for " + latest + " (" + kind + ")");
          this.state = { ...previous, checkedAt: now };
          this.persist();
          return this.snapshot();
        }
        this.state = {
          ...this.state,
          ...(priorReady
            ? {
                status: "ready" as const,
                downloadedPath: priorReady.downloadedPath,
                sha256Verified: true,
                progress: priorReady.progress,
                bytesDownloaded: priorReady.bytesDownloaded,
              }
            : {}),
          latestVersion: latest,
          releaseNotes: typeof release.body === "string" ? release.body : "",
          releaseUrl: release.html_url || this.options.fallbackReleasePageUrl,
          assetName: priorReady ? priorReady.assetName : "",
          assetKind: kind,
          errorMessage: message,
          checkedAt: now,
        };
        this.persist();
        return this.patch({});
      }
      const keepReady =
        priorReady &&
        priorReady.latestVersion === latest &&
        priorReady.assetName === picked.asset.name &&
        Boolean(priorReady.downloadedPath);
      this.state = {
        ...this.state,
        status: keepReady ? "ready" : "available",
        latestVersion: latest,
        releaseNotes: typeof release.body === "string" ? release.body : "",
        releaseUrl: release.html_url || this.options.fallbackReleasePageUrl,
        assetName: picked.asset.name,
        assetKind: kind,
        progress: keepReady ? 1 : 0,
        bytesDownloaded: keepReady ? priorReady.bytesDownloaded : 0,
        bytesTotal: typeof picked.asset.size === "number" ? picked.asset.size : 0,
        downloadedPath: keepReady ? priorReady.downloadedPath : "",
        sha256Verified: keepReady ? true : false,
        errorMessage: "",
        checkedAt: now,
      };
      this.persist();
      return this.patch({});
    } catch (error) {
      const message = this.describeFetchError(error, manual);
      const code = String((error as { code?: string })?.code ?? "");
      const friendly =
        code === "EINVALID" ? mt("updater.error.invalidResponse") : message || mt("updater.error.network");
      if (!manual) {
        this.log("warn", "silent update check failed: " + String((error as Error)?.message ?? error));
        this.state = { ...previous };
        return this.snapshot();
      }
      this.state = priorReady
        ? { ...priorReady, errorMessage: friendly }
        : { ...this.state, status: "error", errorMessage: friendly, checkedAt: this.state.checkedAt };
      return this.patch({});
    } finally {
      this.checking = false;
    }
  }

  /* ----------------------------------------------------------- download */

  async download(): Promise<UpdaterState> {
    if (this.downloadPromise) return this.downloadPromise;
    const run = this.runDownload();
    this.downloadPromise = run;
    try {
      return await run;
    } finally {
      if (this.downloadPromise === run) this.downloadPromise = null;
    }
  }

  private failDownload(message: string, extra?: Partial<UpdaterState>): UpdaterState {
    return this.patch({
      status: "error",
      sha256Verified: false,
      downloadedPath: "",
      errorMessage: message,
      ...extra,
    });
  }

  private safeUnlink(filePath: string): void {
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (error) {
      this.log("warn", "updater cleanup failed: " + String((error as Error)?.message ?? error));
    }
  }

  private async runDownload(): Promise<UpdaterState> {
    const startSnapshot = this.snapshot();
    const priorReadyDownload =
      startSnapshot.status === "ready" && startSnapshot.sha256Verified && Boolean(startSnapshot.downloadedPath)
        ? startSnapshot
        : null;
    const restoreReadyExtra = priorReadyDownload
      ? {
          status: "ready" as const,
          downloadedPath: priorReadyDownload.downloadedPath,
          sha256Verified: true,
          progress: priorReadyDownload.progress,
          bytesDownloaded: priorReadyDownload.bytesDownloaded,
          assetName: priorReadyDownload.assetName,
          latestVersion: priorReadyDownload.latestVersion,
          releaseUrl: priorReadyDownload.releaseUrl,
        }
      : undefined;
    const failDownloadKeeping = (msg: string): UpdaterState =>
      this.failDownload(msg, restoreReadyExtra);
    const asset = this.selectedAsset;
    const version = this.state.latestVersion;
    if (!asset || !version) {
      return failDownloadKeeping(mt("updater.error.noAsset"));
    }
    if (!isValidVersionTag(version)) {
      return failDownloadKeeping(mt("updater.error.invalidResponse"));
    }
    try {
      this.assertAllowedUrl(asset.browser_download_url);
      if (this.checksumsAsset) this.assertAllowedUrl(this.checksumsAsset.browser_download_url);
    } catch {
      return failDownloadKeeping(mt("updater.error.badUrl"));
    }
    const dir = path.join(this.options.userDataDir, "updates", version);
    const finalPath = path.join(dir, asset.name);
    const partPath = finalPath + ".part";
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
      return failDownloadKeeping(mt("updater.error.downloadFailed"));
    }
    const abort = new AbortController();
    this.downloadAbort = abort;
    this.patch({
      status: "downloading",
      progress: 0,
      bytesDownloaded: 0,
      bytesTotal: typeof asset.size === "number" ? asset.size : 0,
      downloadedPath: "",
      sha256Verified: false,
      errorMessage: "",
    });
    let writeStream: fs.WriteStream | null = null;
    const abortCleanups: Array<() => void> = [];
    try {
      const response = await this.fetchWithTimeout(
        asset.browser_download_url,
        { method: "GET" },
        abort.signal,
        abortCleanups,
      );
      if (!response.ok) {
        throw Object.assign(new Error("HTTP " + response.status), { code: "EHTTP" });
      }
      const contentLength = Number(response.headers.get("content-length") ?? "");
      const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : this.state.bytesTotal;
      let downloaded = 0;
      let lastEmit = 0;
      let lastProgress = 0;
      writeStream = this.createWriteStreamFn(partPath);
      const writer = writeStream;
      let writerError: Error | null = null;
      writer.on("error", (err: Error) => {
        writerError = err;
      });
      const writeChunk = (chunk: Uint8Array): Promise<void> => {
        if (writerError) return Promise.reject(writerError);
        return writeChunkWithBackpressure(writer, chunk);
      };
      const body = response.body as unknown as {
        getReader?: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel?: () => Promise<void>; releaseLock?: () => void };
        [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
      } | null;
      if (!body) {
        const buffer = Buffer.from(await response.arrayBuffer());
        downloaded = buffer.length;
        await writeChunk(buffer);
      } else if (typeof body.getReader === "function") {
        const reader = body.getReader();
        for (;;) {
          if (abort.signal.aborted) {
            try { await reader.cancel?.(); } catch { /* ignore */ }
            throw Object.assign(new Error("aborted"), { code: "EABORTED" });
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length > 0) {
            downloaded += value.length;
            await writeChunk(value);
            const nowMs = this.nowFn();
            const progress = total > 0 ? Math.min(1, downloaded / total) : 0;
            if (nowMs - lastEmit >= 100 || progress - lastProgress >= 0.05) {
              lastEmit = nowMs;
              lastProgress = progress;
              this.patch({ progress, bytesDownloaded: downloaded, bytesTotal: total });
            }
          }
        }
      } else if (typeof body[Symbol.asyncIterator] === "function") {
        for await (const value of body as AsyncIterable<Uint8Array>) {
          if (abort.signal.aborted) throw Object.assign(new Error("aborted"), { code: "EABORTED" });
          downloaded += value.length;
          await writeChunk(value);
          const nowMs = this.nowFn();
          const progress = total > 0 ? Math.min(1, downloaded / total) : 0;
          if (nowMs - lastEmit >= 100 || progress - lastProgress >= 0.05) {
            lastEmit = nowMs;
            lastProgress = progress;
            this.patch({ progress, bytesDownloaded: downloaded, bytesTotal: total });
          }
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        downloaded = buffer.length;
        await writeChunk(buffer);
      }
      await new Promise<void>((resolve, reject) => {
        writer.once("error", reject);
        writer.end(() => resolve());
      });
      if (writerError) throw writerError;
      writeStream = null;
      if (abort.signal.aborted) throw Object.assign(new Error("aborted"), { code: "EABORTED" });
      this.patch({
        progress: total > 0 ? Math.min(1, downloaded / total) : 1,
        bytesDownloaded: downloaded,
        bytesTotal: total,
      });
      // Checksum manifest is mandatory: never trust an unverified installer.
      if (!this.checksumsAsset) {
        this.safeUnlink(partPath);
        return failDownloadKeeping(mt("updater.error.shaMissing"));
      }
      const sumsResponse = await this.fetchWithTimeout(
        this.checksumsAsset.browser_download_url,
        { method: "GET" },
        abort.signal,
        abortCleanups,
      );
      if (!sumsResponse.ok) {
        this.safeUnlink(partPath);
        return failDownloadKeeping(mt("updater.error.shaMissing"));
      }
      const sumsText = await sumsResponse.text();
      const sums = parseSha256Sums(sumsText);
      const expected = sums.get(asset.name.toLowerCase()) ?? "";
      if (!expected) {
        this.safeUnlink(partPath);
        return failDownloadKeeping(mt("updater.error.shaMissing"));
      }
      const verified = await verifyFileSha256(partPath, expected);
      if (!verified.ok) {
        this.safeUnlink(partPath);
        return failDownloadKeeping(mt("updater.error.shaMismatch"));
      }
      try {
        if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
      } catch {
        /* rename below will surface any remaining conflict */
      }
      fs.renameSync(partPath, finalPath);
      return this.patch({
        status: "ready",
        progress: 1,
        bytesDownloaded: downloaded,
        bytesTotal: total,
        downloadedPath: finalPath,
        sha256Verified: true,
        errorMessage: "",
      });
    } catch (error) {
      const stream = writeStream;
      writeStream = null;
      if (stream) {
        await new Promise<void>((resolve) => {
          if (stream.closed) {
            resolve();
            return;
          }
          let settled = false;
          const done = (): void => {
            if (settled) return;
            settled = true;
            resolve();
          };
          stream.once("close", done);
          stream.once("error", done);
          try {
            stream.destroy();
          } catch {
            done();
          }
        });
      }
      const code = String((error as { code?: string })?.code ?? "");
      if (abort.signal.aborted || code === "EABORTED" || code === "ABORT_ERR") {
        this.safeUnlink(partPath);
        return this.patch({
          status: "available",
          progress: 0,
          bytesDownloaded: 0,
          downloadedPath: "",
          sha256Verified: false,
          errorMessage: "",
          ...(restoreReadyExtra ?? {}),
        });
      }
      this.safeUnlink(partPath);
      const message = this.describeFetchError(error, true) || mt("updater.error.downloadFailed");
      return failDownloadKeeping(message);
    } finally {
      for (const cleanup of abortCleanups) {
        try {
          cleanup();
        } catch {
          /* ignore */
        }
      }
      abortCleanups.length = 0;
      if (this.downloadAbort === abort) this.downloadAbort = null;
    }
  }

  async cancelDownload(): Promise<UpdaterState> {
    const abort = this.downloadAbort;
    if (abort) abort.abort();
    if (this.downloadPromise) {
      try {
        await this.downloadPromise;
      } catch {
        /* runDownload already normalizes errors into state */
      }
    }
    if (this.state.status === "downloading") {
      return this.patch({
        status: "available",
        progress: 0,
        bytesDownloaded: 0,
        downloadedPath: "",
        sha256Verified: false,
        errorMessage: "",
      });
    }
    return this.snapshot();
  }

  /* ------------------------------------------------------------- install */

  async installAndRestart(): Promise<UpdaterInstallResult> {
    if (!this.options.isPackaged) {
      return { started: false, reason: "dev_mode_blocked" };
    }
    const downloadedPath = this.state.downloadedPath;
    const ready = this.state.status === "ready" && this.state.sha256Verified && Boolean(downloadedPath);
    if (!ready || !this.existsFn(downloadedPath)) {
      return { started: false, reason: "not_ready" };
    }
    if (this.state.assetKind === "portable") {
      this.showItemInFolderFn(downloadedPath);
      return { started: true, reason: "portable_revealed" };
    }
    const script = buildNsisLauncherScript({
      appPid: process.pid,
      appExeName: path.basename(this.options.execPath) || "Sublate.exe",
      sidecarExeName: SIDECAR_EXE_NAME,
      installerPath: downloadedPath,
      timeoutSec: DEFAULT_NSIS_WAIT_TIMEOUT_SEC,
    });
    const scriptPath = path.join(this.tmpDir, "wb-updater-" + process.pid + "-" + Date.now() + ".ps1");
    try {
      fs.mkdirSync(this.tmpDir, { recursive: true });
      fs.writeFileSync(scriptPath, script, "utf8");
    } catch (error) {
      this.log("error", "updater launcher script write failed: " + String((error as Error)?.message ?? error));
      return { started: false, reason: "launcher_write_failed" };
    }
    try {
      this.spawnInstallerFn(scriptPath, downloadedPath);
    } catch (error) {
      this.log("error", "updater installer spawn failed: " + String((error as Error)?.message ?? error));
      return { started: false, reason: "spawn_failed" };
    }
    try {
      this.requestQuitFn();
    } catch (error) {
      this.log("warn", "updater requestQuit failed: " + String((error as Error)?.message ?? error));
    }
    return { started: true, reason: "nsis_launched" };
  }

  /* ------------------------------------------------------- misc actions */

  async openReleasePage(): Promise<void> {
    const url = String(this.state.releaseUrl || this.options.fallbackReleasePageUrl || "").trim();
    if (!/^https:\/\//i.test(url)) {
      this.log("warn", "updater refused non-https release url");
      return;
    }
    await this.openExternalFn(url);
  }

  async revealDownloaded(): Promise<void> {
    const target = this.state.downloadedPath;
    if (!target) return;
    if (!this.existsFn(target)) return;
    this.showItemInFolderFn(target);
  }

  async setAutoCheck(enabled: boolean): Promise<UpdaterState> {
    this.state = { ...this.state, autoCheckUpdates: Boolean(enabled) };
    this.persist();
    return this.patch({});
  }

  scheduleStartupCheck(delayMs: number = DEFAULT_STARTUP_CHECK_DELAY_MS): void {
    if (this.startupTimer) {
      this.clearTimeoutFn(this.startupTimer);
      this.startupTimer = null;
    }
    const wait = typeof delayMs === "number" && delayMs >= 0 ? delayMs : DEFAULT_STARTUP_CHECK_DELAY_MS;
    this.startupTimer = this.setTimeoutFn(() => {
      this.startupTimer = null;
      if (this.disposed) return;
      if (!shouldRunAutoCheck(this.state.checkedAt, this.nowFn(), this.state.autoCheckUpdates)) return;
      void this.check({ manual: false });
    }, wait);
    const maybeUnref = this.startupTimer as unknown as { unref?: () => void };
    if (typeof maybeUnref?.unref === "function") maybeUnref.unref();
  }

  dispose(): void {
    this.disposed = true;
    if (this.startupTimer) {
      this.clearTimeoutFn(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.downloadAbort) {
      try {
        this.downloadAbort.abort();
      } catch {
        /* ignore */
      }
      this.downloadAbort = null;
    }
  }
}
