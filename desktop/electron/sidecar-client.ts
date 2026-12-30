import * as net from "node:net";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { EventEmitter } from "node:events";

import {
  WB_IPC_MAX_FRAME_BYTES,
  WB_IPC_VERSION,
  type RpcAuthFrame,
  type RpcErrorPayload,
  type RpcEventFrame,
  type RpcPingFrame,
  type RpcPongFrame,
  type RpcRequestFrame,
  type RpcResponseFrame,
  type WbFrame,
} from "../shared/ipc-contract";

/** sidecar 可执行文件解析结果。source 只用于日志与验收报告。 */
export interface SidecarExecutableResolution {
  command: string;
  mode: "packaged-sidecar" | "python";
  source: "env:WB_SIDECAR_EXE" | "env:WB_PYTHON_EXE" | "packaged" | "dev-default";
}

export interface SidecarExecutableOptions {
  isPackaged: boolean;
  resourcesPath: string;
  defaultPython: string;
  env?: NodeJS.ProcessEnv;
}

function looksLikeSidecarBinary(command: string): boolean {
  const base = path.basename(command).toLowerCase();
  if (/^videoworkbenchsidecar(\.exe)?$/i.test(base)) return true;
  // 其它显式 .exe（非 python）按独立 sidecar 处理：它自己就是入口，不能再加 -m。
  return base.endsWith(".exe") && !base.startsWith("python");
}

/**
 * 解析 sidecar 启动命令。优先级：
 * 1) WB_SIDECAR_EXE（显式独立 sidecar，最高优先）
 * 2) WB_PYTHON_EXE（开发/验收用的 Python 解释器，或显式 sidecar exe）
 * 3) app.isPackaged 时固定位置 process.resourcesPath/sidecar/VideoWorkbenchSidecar.exe
 * 4) 开发态默认 Python
 */
export function resolveSidecarExecutable(options: SidecarExecutableOptions): SidecarExecutableResolution {
  const env = options.env ?? process.env;
  const sidecarExe = String(env.WB_SIDECAR_EXE || "").trim();
  if (sidecarExe) {
    return { command: sidecarExe, mode: looksLikeSidecarBinary(sidecarExe) ? "packaged-sidecar" : "python", source: "env:WB_SIDECAR_EXE" };
  }
  const pythonExe = String(env.WB_PYTHON_EXE || "").trim();
  if (pythonExe) {
    return { command: pythonExe, mode: looksLikeSidecarBinary(pythonExe) ? "packaged-sidecar" : "python", source: "env:WB_PYTHON_EXE" };
  }
  if (options.isPackaged) {
    return {
      command: path.join(options.resourcesPath, "sidecar", "VideoWorkbenchSidecar.exe"),
      mode: "packaged-sidecar",
      source: "packaged",
    };
  }
  return { command: options.defaultPython, mode: "python", source: "dev-default" };
}

/** 内置 FFmpeg 目录解析入参。全部由调用方注入，函数本身不读 process.*。 */
export interface BundledFfmpegOptions {
  isPackaged: boolean;
  resourcesPath: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * 解析内置 FFmpeg 的 bin 目录（打包态 `resourcesPath/ffmpeg/bin`）。优先级：
 * 1) WB_BUNDLED_FFMPEG_DIR 已显式设置 → 原样保留（验收/开发注入永远压过内置布局）
 * 2) 打包态且 resourcesPath/ffmpeg/bin 存在（含 ffmpeg.exe 或目录本身）→ 返回该目录。
 *    候选**必须是目录**：bin 误落成一个普通文件时不算命中（否则会把文件路径当目录注入，
 *    Python 侧 resolve_binary 找不到 exe，整条内置链路静默失效）
 * 3) 其余（开发态，或打包态但没随包带上）→ 空串，表示"没有内置 FFmpeg 可用"
 *
 * 纯函数：只吃入参 + 两次 fs 探测，可被 e2e 直接 import 调用。
 */
export function resolveBundledFfmpegDir(options: BundledFfmpegOptions): string {
  const env = options.env ?? process.env;
  const explicit = String(env.WB_BUNDLED_FFMPEG_DIR ?? "").trim();
  if (explicit) return explicit;
  if (!options.isPackaged) return "";
  const resourcesPath = String(options.resourcesPath ?? "").trim();
  if (!resourcesPath) return "";
  const candidate = path.join(resourcesPath, "ffmpeg", "bin");
  try {
    // 更强的证据优先：bin 里真有 ffmpeg.exe。
    if (fs.existsSync(path.join(candidate, "ffmpeg.exe"))) return candidate;
    // 退一步只看 bin 本身，但必须是目录 —— 普通文件不算命中。
    if (fs.statSync(candidate).isDirectory()) return candidate;
  } catch {
    // statSync 对不存在的路径会抛，这里统一按"没有内置 FFmpeg"处理。
    return "";
  }
  return "";
}


export interface SidecarLog {
  (level: "info" | "warn" | "error", message: string): void;
}

export interface SidecarClientOptions {
  pipeName: string;
  /** Optional shared secret for first-frame Named Pipe auth handshake (never logged). */
  authToken?: string;
  onEvent?: (name: string, payload: unknown) => void;
  log?: SidecarLog;
  heartbeatMs?: number;
  requestTimeoutMs?: number;
  /** Upper bound of the exponential reconnect backoff (default 5000ms). */
  maxReconnectDelayMs?: number;
  /** Pong silence limit before the pipe is reset (default max(heartbeatMs * 2, 15000)). */
  pongTimeoutMs?: number;
}

/** Info reported by the owner of the sidecar OS process when it exits. */
export interface SidecarProcessExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  reason?: string;
}

interface ConnectWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

const RECONNECT_BASE_DELAY_MS = 400;
const RECONNECT_MAX_DELAY_MS = 5000;

/** Bounded exponential backoff: 400 -> 800 -> 1600 -> 3200 -> 5000 (cap). */
export function computeReconnectDelay(attempt: number, maxMs: number = RECONNECT_MAX_DELAY_MS): number {
  const exp = RECONNECT_BASE_DELAY_MS * 2 ** Math.min(Math.max(0, attempt), 20);
  return Math.min(exp, Math.max(1, maxMs));
}

/**
 * Node-side client for the Python named-pipe sidecar.
 *
 * Wire format (frozen in desktop/shared/ipc-contract.ts):
 *   4-byte big-endian payload length + UTF-8 JSON frame.
 */
export class SidecarClient extends EventEmitter {
  readonly pipePath: string;
  private readonly options: Required<
    Pick<SidecarClientOptions, "heartbeatMs" | "requestTimeoutMs" | "maxReconnectDelayMs">
  > &
    SidecarClientOptions;
  private socket: net.Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private pending = new Map<string, PendingRequest>();
  private stopped = false;
  private connected = false;
  private connecting = false;
  private authenticating = false;
  private authTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private waiters: ConnectWaiter[] = [];
  private reconnectAttempts = 0;
  private awaitingPongSince: number | null = null;
  private processExitedError: Error | null = null;
  private log: SidecarLog;

  constructor(options: SidecarClientOptions) {
    super();
    this.options = {
      heartbeatMs: 5000,
      requestTimeoutMs: 90_000,
      maxReconnectDelayMs: RECONNECT_MAX_DELAY_MS,
      ...options,
    };
    this.pipePath = options.pipeName.startsWith("\\\\")
      ? options.pipeName
      : `\\\\.\\pipe\\${options.pipeName}`;
    this.log = options.log ?? ((level, message) => console.log(`[sidecar:${level}] ${message}`));
  }

  get isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    this.stopped = false;
    this.resetProcessState();
    this.connect();
  }

  /** Clear the terminal process-exit state (a fresh sidecar process is being started). */
  resetProcessState(): void {
    this.processExitedError = null;
    this.reconnectAttempts = 0;
  }

  /**
   * The owner of the sidecar OS process reports an unexpected exit: stop probing the dead
   * pipe and fail every waiter / in-flight RPC immediately with a descriptive error.
   */
  markProcessExited(info: SidecarProcessExitInfo): void {
    if (this.stopped || this.processExitedError) return;
    const detail = `sidecar process exited (code=${info.code ?? "null"}, signal=${info.signal ?? "null"})`;
    const error = new Error(info.reason ? `${detail}: ${info.reason}` : detail);
    this.processExitedError = error;
    this.log("error", error.message);
    this.clearTimers();
    const wasConnected = this.connected;
    this.dropSocket();
    this.failAll(error);
    if (wasConnected) this.emit("disconnected");
    this.emit("process-exited", info);
  }

  waitForConnection(timeoutMs = 30_000): Promise<void> {
    if (this.connected) return Promise.resolve();
    const dead = this.terminalError();
    if (dead) return Promise.reject(dead);
    return new Promise<void>((resolve, reject) => {
      const entry: ConnectWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== entry);
          reject(new Error(`named pipe ${this.pipePath} not connected within ${timeoutMs}ms`));
        }, timeoutMs),
      };
      this.waiters.push(entry);
    });
  }

  waitUntilConnected(timeoutMs = 30_000): Promise<void> {
    return this.waitForConnection(timeoutMs);
  }

  private terminalError(): Error | null {
    if (this.processExitedError) return this.processExitedError;
    if (this.stopped) return new Error("sidecar client stopped while waiting for connection");
    return null;
  }

  private failAll(error: Error): void {
    const waiters = this.waiters.splice(0);
    for (const entry of waiters) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private dropSocket(): void {
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      sock.removeAllListeners();
      sock.on("error", () => {});
      sock.destroy();
    }
    this.connected = false;
    this.connecting = false;
    this.authenticating = false;
    this.clearAuthTimer();
    this.buffer = Buffer.alloc(0);
    this.awaitingPongSince = null;
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const attempt = async () => {
        if (!this.connected) {
          const connectBudget = timeoutMs !== undefined ? Math.min(timeoutMs, 30_000) : 30_000;
          await this.waitForConnection(connectBudget);
        }
        const dead = this.terminalError();
        if (dead) throw dead;
        const id = crypto.randomUUID();
        const frame: RpcRequestFrame = {
          v: WB_IPC_VERSION,
          type: "req",
          id,
          method,
        };
        if (params !== undefined) frame.params = params as RpcRequestFrame["params"];
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`rpc timeout: ${method} (${timeoutMs ?? this.options.requestTimeoutMs}ms)`));
        }, timeoutMs ?? this.options.requestTimeoutMs);
        this.pending.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
          timer,
          method,
        });
        try {
          this.send(frame);
        } catch (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error as Error);
        }
      };
      void attempt().catch(reject);
    });
  }

  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    return this.request<T>(method, params, timeoutMs);
  }

  send(frame: WbFrame): void {
    if (!this.socket || !this.connected) {
      throw new Error("sidecar pipe is not connected");
    }
    this.writeFrame(this.socket, frame);
  }

  private writeFrame(socket: net.Socket, frame: WbFrame): void {
    const json = Buffer.from(JSON.stringify(frame), "utf8");
    if (json.length > WB_IPC_MAX_FRAME_BYTES) {
      throw new Error(`frame exceeds ${WB_IPC_MAX_FRAME_BYTES} bytes`);
    }
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(json.length, 0);
    socket.write(Buffer.concat([header, json]));
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const waiters = this.waiters.splice(0);
    for (const entry of waiters) {
      clearTimeout(entry.timer);
      entry.reject(new Error("sidecar client stopped while waiting for connection"));
    }
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`sidecar stopped while ${pending.method} was in flight`));
      this.pending.delete(id);
    }
    this.dropSocket();
    this.reconnectAttempts = 0;
  }

  private connect(): void {
    if (this.stopped || this.processExitedError || this.connecting || this.socket) return;
    this.connecting = true;
    const socket = net.createConnection(this.pipePath, () => {
      if (this.socket !== socket || this.stopped || this.processExitedError) return;
      this.connecting = false;
      this.buffer = Buffer.alloc(0);
      this.awaitingPongSince = null;
      const token = this.options.authToken;
      if (token) {
        this.authenticating = true;
        this.startAuthTimer(socket);
        try {
          const authFrame: RpcAuthFrame = { v: WB_IPC_VERSION, type: "auth", token };
          this.writeFrame(socket, authFrame);
        } catch (error) {
          this.log("warn", `sidecar auth write failed: ${(error as Error).message}`);
          socket.destroy();
        }
        return;
      }
      this.completeConnect();
    });
    this.socket = socket;

    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      this.log("warn", `pipe error: ${error.code ?? ""} ${error.message}`);
    });
    socket.on("close", () => {
      const wasConnected = this.connected;
      this.connected = false;
      this.connecting = false;
      this.authenticating = false;
      this.clearAuthTimer();
      this.socket = null;
      this.buffer = Buffer.alloc(0);
      this.awaitingPongSince = null;
      this.clearHeartbeat();
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`sidecar pipe closed while ${pending.method} was in flight`));
        this.pending.delete(id);
      }
      if (wasConnected) {
        this.log("warn", "sidecar pipe closed");
        this.emit("disconnected");
      }
      this.scheduleReconnect();
    });
  }

  private completeConnect(): void {
    this.authenticating = false;
    this.clearAuthTimer();
    this.connected = true;
    this.reconnectAttempts = 0;
    this.awaitingPongSince = null;
    this.log("info", `connected ${this.pipePath}`);
    this.startHeartbeat();
    const waiters = this.waiters.splice(0);
    for (const entry of waiters) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this.emit("connected");
  }

  private startAuthTimer(socket: net.Socket): void {
    this.clearAuthTimer();
    const limit = Math.min(this.options.pongTimeoutMs ?? 10_000, 10_000);
    this.authTimer = setTimeout(() => {
      this.authTimer = null;
      if (this.socket === socket && this.authenticating) {
        this.log("warn", "sidecar auth handshake timeout; closing pipe");
        socket.destroy();
      }
    }, Math.max(100, limit));
    this.authTimer.unref?.();
  }

  private clearAuthTimer(): void {
    if (this.authTimer) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.processExitedError || this.reconnectTimer) return;
    const delay = computeReconnectDelay(this.reconnectAttempts, this.options.maxReconnectDelayMs);
    this.reconnectAttempts += 1;
    this.emit("reconnect-scheduled", this.reconnectAttempts, delay);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > WB_IPC_MAX_FRAME_BYTES) {
        this.log("error", `frame length ${length} exceeds limit; closing pipe`);
        this.socket?.destroy();
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const payload = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let frame: WbFrame;
      try {
        frame = JSON.parse(payload.toString("utf8")) as WbFrame;
      } catch (error) {
        this.log("error", `invalid JSON frame: ${(error as Error).message}`);
        continue;
      }
      this.dispatch(frame);
    }
  }

  private dispatch(frame: WbFrame): void {
    if (this.authenticating) {
      if (frame.type === "auth_ok") {
        this.completeConnect();
        return;
      }
      this.log("warn", "sidecar auth handshake rejected or unexpected frame; closing pipe");
      this.socket?.destroy();
      return;
    }
    if (frame.type === "auth_ok") return;
    // Any valid inbound frame proves the sidecar is alive.
    this.awaitingPongSince = null;
    if (frame.type === "res") {
      this.handleResponse(frame);
      return;
    }
    if (frame.type === "evt") {
      const event = frame as RpcEventFrame;
      this.options.onEvent?.(event.name, event.payload);
      this.emit("event", event.name, event.payload);
      return;
    }
    if (frame.type === "ping") {
      const pong: RpcPongFrame = { v: WB_IPC_VERSION, type: "pong", ts: (frame as RpcPingFrame).ts ?? Date.now() };
      try {
        this.send(pong);
      } catch {
        /* socket may be closing */
      }
      return;
    }
    if (frame.type === "pong") {
      this.emit("pong", (frame as RpcPongFrame).ts ?? null);
    }
  }

  private handleResponse(frame: RpcResponseFrame): void {
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(frame.id);
    if (frame.ok) {
      pending.resolve(frame.result);
    } else {
      const payload = frame.error as RpcErrorPayload;
      const error = new Error(payload?.message ?? "sidecar rpc failed") as Error & {
        code?: string;
        detail?: unknown;
        retryable?: boolean;
        msg_code?: string;
        msg_params?: Record<string, unknown>;
      };
      error.code = payload?.code;
      error.detail = payload?.detail;
      error.retryable = payload?.retryable;
      // S3-A：细语义码与它的占位值一起挂上，shell-ipc 的 RPC 信封原样带过 IPC，
      // 渲染层据此查 i18n 词条；旧后端没有这两个键时保持 undefined。
      error.msg_code = payload?.msg_code;
      error.msg_params = payload?.msg_params as Record<string, unknown> | undefined;
      pending.reject(error);
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.connected) return;
      const limit = this.options.pongTimeoutMs ?? Math.max(this.options.heartbeatMs * 2, 15_000);
      if (this.awaitingPongSince !== null && Date.now() - this.awaitingPongSince > limit) {
        this.log("warn", "sidecar heartbeat pong timeout; resetting pipe");
        this.awaitingPongSince = null;
        this.socket?.destroy();
        return;
      }
      try {
        const ping: RpcPingFrame = { v: WB_IPC_VERSION, type: "ping", ts: Date.now() };
        this.send(ping);
        if (this.awaitingPongSince === null) this.awaitingPongSince = Date.now();
        this.emit("heartbeat");
      } catch {
        /* connection state is handled by socket events */
      }
    }, this.options.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  private clearHeartbeat(): void {
    this.awaitingPongSince = null;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearAuthTimer();
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}