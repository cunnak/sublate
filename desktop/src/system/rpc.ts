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

/* ------------------------------------------- RPC 错误码还原（t15） */
/**
 * 为什么要在渲染层还原 `code`：
 *
 * 主进程侧本来是对的——`video_workbench/app/errors.py` 的 `WBError.to_payload()` 吐
 * `{code, message, detail, retryable}`，`app/sidecar.py` 的 `_error_payload()` 原样透传，
 * `electron/sidecar-client.ts` 的 `handleResponse()` 也把 `code`/`detail` 挂到了 `new Error` 上。
 *
 * 丢的那一跳是 **Electron 的 IPC 序列化**：`preload.ts` 是裸的 `ipcRenderer.invoke`，
 * 跨进程只保留 `message`，自定义属性一律蒸发 ⇒ 渲染层拿到的 `err.code` 恒为 `undefined`。
 * 于是 `LlmProviderToolkit` 那四个归因键（err401/err404/errTimeout/errProxy）从来没被渲染过，
 * 用户看到的是兜底那句「Error invoking remote method 'wb:rpc': Error: [LLM_AUTH] …」——
 * 把 Electron 内部方法名和 Python 码直接摆给用户。
 *
 * 好消息是码还在消息串里：`WBError.__str__` 是 `f"[{self.code}] {self.message}"`，
 * 所以 message 逐字以 `[LLM_AUTH]` / `[NETWORK]` 这类大写码开头。这里就地把它取回来，
 * 既不改 IPC 契约（冻结面），也不让每个调用点各自解析文案。
 */
const RPC_CODE_IN_MESSAGE = /\[([A-Z][A-Z0-9_]{2,})\]/;

/**
 * Electron 给跨 IPC 的异常套的壳：`Error invoking remote method 'wb:rpc': Error: `。
 * 它不是产品说的话，是框架说的话——留在界面文案里等于把 `wb:rpc` 这个内部通道名
 * 摆给用户看（这正是 t15 要消掉的那半句）。
 */
const RPC_INVOKE_WRAPPER = /^Error invoking remote method '[^']*': Error: /;

/** `WBError.__str__` 的码前缀 `[CODE] `。还原成 `code` 之后这半句在文案里就是噪音。 */
const RPC_CODE_PREFIX = /^\[[A-Z][A-Z0-9_]{2,}\]\s*/;

/** 主进程 RPC 信封（wb:rpc 失败分支）挂在 Error 上的结构化字段。 */
interface StructuredRpcFields {
  code?: string;
  detail?: unknown;
  retryable?: boolean;
  msg_code?: string;
  msg_params?: Record<string, unknown>;
}

/** 把已经挂在原错误上的结构化字段原样搬到重建后的 Error 上；没有就不写。 */
function copyStructuredFields(from: unknown, to: Error & StructuredRpcFields): void {
  if (!from || typeof from !== "object") return;
  const carrier = from as {
    detail?: unknown;
    retryable?: unknown;
    msg_code?: unknown;
    msg_params?: unknown;
  };
  if (carrier.detail !== undefined) to.detail = carrier.detail;
  if (typeof carrier.retryable === "boolean") to.retryable = carrier.retryable;
  if (typeof carrier.msg_code === "string") to.msg_code = carrier.msg_code;
  if (carrier.msg_params && typeof carrier.msg_params === "object") {
    to.msg_params = carrier.msg_params as Record<string, unknown>;
  }
}

/**
 * 把 IPC 边界丢掉的结构化错误码从消息串里还原出来（纯函数，可单测）。
 *
 * - 已经是 `OfflineError`（`code === OFFLINE_CODE`）原样返回，别覆盖它的语义；
 * - 已经带非空 `code` 的原样返回，别把更准的码降级成正则命中的那个；
 * - 命中 `[CODE]` 就新建 `Error` 并把 `code` 挂上；同时把 Electron 的
 *   `Error invoking remote method …` 外壳与 `[CODE] ` 前缀从 message 里剥掉
 *   （码已经有结构化去处，留在文案里只是噪音），stack 原样保留给排查；
 * - 没命中就原样返回，由调用方按原错误处理。
 *
 * 正则要求「大写开头 + 至少 3 个字符」，是为了别把 message 里普通的 `[xxx]` 当成码。
 */
export function rehydrateRpcError(caught: unknown): unknown {
  if (caught instanceof OfflineError) return caught;
  const carrier = caught as { code?: unknown; message?: unknown } | null;
  if (carrier && typeof carrier.code === "string" && carrier.code.length > 0) return caught;
  const source = caught instanceof Error ? caught : null;
  const message = source ? source.message : String(caught ?? "");
  const matched = RPC_CODE_IN_MESSAGE.exec(message);
  if (!matched) return caught;
  // 码已经挂到 `code` 上了，文案里就只留后端真正说的那句：先剥 Electron 的壳，
  // 再剥 `[CODE] ` 前缀。剥空了（只有码没有正文）就退回原串，别给用户一个空错误。
  const stripped = message.replace(RPC_INVOKE_WRAPPER, "").replace(RPC_CODE_PREFIX, "").trim();
  const restored = new Error(stripped || message) as Error & StructuredRpcFields;
  if (source && source.name) restored.name = source.name;
  if (source && source.stack) restored.stack = source.stack;
  restored.code = matched[1];
  // S3-A：主进程结构化信封带来的字段不许被正则兜底洗掉——重建 Error 只换 message，
  // detail / retryable / msg_code / msg_params 必须原样跟着走。
  copyStructuredFields(carrier, restored);
  return restored;
}

/** callRpc / callRawRpc 共用的一跳：桥检查 + 错误码还原，两处不许各写一份。 */
async function invoke(method: string, params?: unknown): Promise<unknown> {
  const bridge = window.wbDesktop;
  if (!bridge || !bridge.rpc) throw new OfflineError();
  try {
    return await bridge.rpc(method, params as never);
  } catch (caught) {
    throw rehydrateRpcError(caught);
  }
}

export function hasDesktopBridge(): boolean {
  return typeof window !== "undefined" && Boolean(window.wbDesktop && window.wbDesktop.rpc);
}

export async function callRpc<M extends WbRpcMethod>(
  method: M,
  params?: WbRpcParams<M>,
): Promise<WbRpcResult<M>> {
  return (await invoke(method, params)) as WbRpcResult<M>;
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
  return invoke(method, params);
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
