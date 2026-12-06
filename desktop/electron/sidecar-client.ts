import * as net from "node:net";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { EventEmitter } from "node:events";

import {
  WB_IPC_MAX_FRAME_BYTES,
  WB_IPC_VERSION,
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
  onEvent?: (name: string, payload: unknown) => void;
  log?: SidecarLog;
  heartbeatMs?: number;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

const RECONNECT_DELAY_MS = 400;

/**
 * Node-side client for the Python named-pipe sidecar.
 *
 * Wire format (frozen in desktop/shared/ipc-contract.ts):
 *   4-byte big-endian payload length + UTF-8 JSON frame.
 */
export class SidecarClient extends EventEmitter {
  readonly pipePath: string;
  private readonly options: Required<Pick<SidecarClientOptions, "heartbeatMs" | "requestTimeoutMs">> &
    SidecarClientOptions;
  private socket: net.Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private pending = new Map<string, PendingRequest>();
  private stopped = false;
  private connected = false;
  private connecting = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private waiters: Array<() => void> = [];
  private log: SidecarLog;

  constructor(options: SidecarClientOptions) {
    super();
    this.options = {
      heartbeatMs: 5000,
      requestTimeoutMs: 90_000,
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
    this.connect();
  }

  async waitForConnection(timeoutMs = 30_000): Promise<void> {
    if (this.connected) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== onReady);
        reject(new Error(`named pipe ${this.pipePath} not connected within ${timeoutMs}ms`));
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      this.waiters.push(onReady);
    });
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const attempt = async () => {
        if (!this.connected) {
          await this.waitForConnection(30_000);
        }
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

  send(frame: WbFrame): void {
    if (!this.socket || !this.connected) {
      throw new Error("sidecar pipe is not connected");
    }
    const json = Buffer.from(JSON.stringify(frame), "utf8");
    if (json.length > WB_IPC_MAX_FRAME_BYTES) {
      throw new Error(`frame exceeds ${WB_IPC_MAX_FRAME_BYTES} bytes`);
    }
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(json.length, 0);
    this.socket.write(Buffer.concat([header, json]));
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`sidecar stopped while ${pending.method} was in flight`));
      this.pending.delete(id);
    }
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    this.connected = false;
  }

  private connect(): void {
    if (this.stopped || this.connecting || this.socket) return;
    this.connecting = true;
    const socket = net.createConnection(this.pipePath, () => {
      this.connecting = false;
      this.connected = true;
      this.buffer = Buffer.alloc(0);
      this.log("info", `connected ${this.pipePath}`);
      this.startHeartbeat();
      const waiters = this.waiters.splice(0);
      for (const waiter of waiters) waiter();
      this.emit("connected");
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
      this.socket = null;
      this.buffer = Buffer.alloc(0);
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

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, RECONNECT_DELAY_MS);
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
      try {
        const ping: RpcPingFrame = { v: WB_IPC_VERSION, type: "ping", ts: Date.now() };
        this.send(ping);
        this.emit("heartbeat");
      } catch {
        /* connection state is handled by socket events */
      }
    }, this.options.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}