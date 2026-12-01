/**
 * rpc.ts —— 渲染层对 sidecar RPC 的唯一调用入口。
 * 桥不存在（浏览器直开、旧 preload）时抛 offline 语义错误，由调用方降级。
 */
import type { WbRpcMethod, WbRpcParams, WbRpcResult } from "../../shared/ipc-contract";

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
