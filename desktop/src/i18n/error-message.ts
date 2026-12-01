/**
 * error-message.ts —— RPC 错误语义码解析器（预埋 2）。
 * ---------------------------------------------------------------------------
 * 后端 WBError 目前多数只吐 code + 中文 message；Phase 0/3 additive 补齐
 * msg_code + msg_params 后，这里零改动自动切到多语言。
 * 查找优先级：msg_code → err.<code> → 后端原文 message → err.UNKNOWN。
 */
import { hasI18nKey, t, type I18nVars } from "./index";

export interface RpcErrorLike {
  code?: string;
  message?: string;
  msg_code?: string;
  msg_params?: Record<string, string | number | boolean | null>;
}

function toVars(raw?: Record<string, string | number | boolean | null>): I18nVars | undefined {
  if (!raw) return undefined;
  const out: I18nVars = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== null && value !== undefined) {
      out[key] = typeof value === "boolean" ? String(value) : value;
    }
  }
  return out;
}

/** 把任意抛出物收敛成 RpcErrorLike，避免 UI 里到处写 unknown 断言。 */
export function asRpcError(error: unknown): RpcErrorLike {
  if (!error || typeof error !== "object") {
    return { message: typeof error === "string" ? error : "" };
  }
  const record = error as Record<string, unknown>;
  const out: RpcErrorLike = {};
  if (typeof record.code === "string") out.code = record.code;
  if (typeof record.message === "string") out.message = record.message;
  if (typeof record.msg_code === "string") out.msg_code = record.msg_code;
  if (record.msg_params && typeof record.msg_params === "object") {
    out.msg_params = record.msg_params as Record<string, string | number | boolean | null>;
  }
  return out;
}

export function resolveRpcError(err: RpcErrorLike | null | undefined): string {
  if (!err) return t("err.UNKNOWN", { message: "" });
  const vars = toVars(err.msg_params);
  if (err.msg_code && hasI18nKey(err.msg_code)) {
    return t(err.msg_code, vars);
  }
  if (err.code) {
    const codeKey = "err." + err.code;
    if (hasI18nKey(codeKey)) {
      return t(codeKey, vars);
    }
  }
  return err.message || t("err.UNKNOWN", { message: err.code || "" });
}

/** 便捷封装：任意抛出物 → 可直接渲染的中文串。 */
export function resolveUnknownError(error: unknown): string {
  return resolveRpcError(asRpcError(error));
}
