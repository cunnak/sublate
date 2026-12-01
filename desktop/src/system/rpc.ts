/**
 * rpc.ts —— 渲染层对 sidecar RPC 的唯一调用入口。
 * 桥不存在（浏览器直开、旧 preload）时抛 offline 语义错误，由调用方降级。
 */
import type { JsonObject, WbRpcMethod, WbRpcParams, WbRpcResult } from "../../shared/ipc-contract";

export const OFFLINE_CODE = "OFFLINE";

export class OfflineError extends Error {
  readonly code = OFFLINE_CODE;

  constructor() {
    super("sidecar offline");
    this.name = "OfflineError";
  }
}

export function hasDesktopBridge(): boolean {
  return typeof window !== "undefined" && Boolean(window.wbDesktop && window.wbDesktop.rpc);
}

export async function callRpc<M extends WbRpcMethod>(
  method: M,
  params?: WbRpcParams<M>,
): Promise<WbRpcResult<M>> {
  const bridge = window.wbDesktop;
  if (!bridge || !bridge.rpc) throw new OfflineError();
  return bridge.rpc(method, params) as Promise<WbRpcResult<M>>;
}

/**
 * 调用 **未收录进 `WbRpcMethodMap` 的既有 RPC**（M4 新增）。
 *
 * 为什么需要这一条：`video_workbench/app/service.py` 已注册 130+ 条 RPC，而
 * `ipc-contract.ts` 的 `WbRpcMethodMap` 只收录了换壳期真正在用的那些（D12 §12.5 /
 * D14 §14.1 都是 additive，谁都不许私自扩冻结面）。M4 的右键菜单要调
 * `library.archive` / `subtitle.get` / `subtitle.split` / `subtitle.optimize`
 * 这类既有方法——它们**不新增通道**，只是没进类型表。
 *
 * 因此这里给一个显式的「未命名空间」出口：调用方写全方法名，返回 `unknown`
 * 由调用方按后端文档投影。**不改契约、不加类型条目、不猜参数形状**；
 * 需要类型安全的新通道仍然要走 D14 那种「先冻后写」的流程。
 */
export async function callRawRpc(method: string, params?: unknown): Promise<unknown> {
  const bridge = window.wbDesktop;
  if (!bridge || !bridge.rpc) throw new OfflineError();
  return bridge.rpc(method, params as never) as Promise<unknown>;
}

/* --------------------------------------------------------- M5 类型化门面 */
/**
 * D15 已冻结的 recovery / export.queue 方法优先走类型化门面，避免调用点各自
 * 猜参数名。未收录进契约的既有方法继续走 callRawRpc。
 */
export const recoveryRpc = {
  get: () => callRpc("workspace.recovery.get"),
  save: (snapshot: JsonObject) => callRpc("workspace.recovery.save", { dirty: true, snapshot }),
  clear: () => callRpc("workspace.recovery.clear"),
} as const;

export const exportQueueRpc = {
  list: () => callRpc("export.queue.list"),
  enqueue: (items: JsonObject[]) => callRpc("export.queue.enqueue", { items }),
  control: (id: string, action: "pause" | "resume" | "cancel" | "up" | "down" | "clear_done") =>
    callRpc("export.queue.control", { id, action }),
  retrySoftware: (id: string, applyAllPending = false) =>
    callRpc("export.queue.retry_software", { id, apply_all_pending: applyAllPending }),
  /** t17 additive：按原条目 id 重建并换输出路径（params/duration/bitrate 由后端 raw(item_id) 取）。 */
  changeOutput: (itemId: string, outputPath: string) =>
    callRawRpc("export.queue.change_output", { item_id: itemId, output_path: outputPath }),
} as const;
