/**
 * error-message.ts —— RPC 错误语义码解析器（预埋 2）。
 * ---------------------------------------------------------------------------
 * 后端 WBError 目前多数只吐 code + 中文 message；Phase 0/3 additive 补齐
 * msg_code + msg_params 后，这里零改动自动切到多语言。
 * 查找优先级：msg_code → err.<code> → 后端原文 message → err.UNKNOWN。
 */
import { hasI18nKey, t, type I18nKey, type I18nVars } from "./index";

export interface RpcErrorLike {
  code?: string;
  message?: string;
  msg_code?: string;
  msg_params?: Record<string, string | number | boolean | null>;
}

const MESSAGE_VAR = "message";

/** 模板里未被填值的 `{message}`（连同它前面那个冒号）——渲染前要剥掉，别让用户读到字面量。 */
const DANGLING_MESSAGE = /\s*[：:]\s*\{message\}|\{message\}/g;

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** 模板变量是否真的有值（`msg_params` 允许数字，所以不能只认字符串）。 */
function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  return String(value).trim() !== "";
}

/**
 * 插值出口。模板里有 `{message}` 却拿不到值时（后端没给 message、也没给 msg_params.message），
 * 连冒号一起剥掉：宁可只剩「参数不合法」，也不给用户看「参数不合法：」或字面量 `{message}`。
 */
function fill(key: I18nKey, vars: I18nVars | undefined): string {
  const rendered = t(key, vars);
  if (vars && hasValue(vars[MESSAGE_VAR])) return rendered;
  return rendered.replace(DANGLING_MESSAGE, "").trim();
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

/**
 * `{message}` 的取值来源：msg_params.message 优先（后端结构化给的多语言参数），
 * 缺了才退回后端原文 message。两者都没有就返回 undefined，让模板走「剥掉占位符」那一支。
 */
function varsFor(err: RpcErrorLike): I18nVars | undefined {
  const vars = toVars(err.msg_params);
  const fallback = hasText(err.message) ? err.message.trim() : "";
  if (!fallback) return vars;
  if (vars && hasValue(vars[MESSAGE_VAR])) return vars;
  return { ...vars, message: fallback };
}

export function resolveRpcError(err: RpcErrorLike | null | undefined): string {
  if (!err) return fill("err.UNKNOWN", undefined);
  const vars = varsFor(err);
  if (err.msg_code && hasI18nKey(err.msg_code)) {
    return fill(err.msg_code, vars);
  }
  if (err.code) {
    const codeKey = "err." + err.code;
    if (hasI18nKey(codeKey)) {
      return fill(codeKey, vars);
    }
  }
  return err.message || fill("err.UNKNOWN", hasText(err.code) ? { message: err.code } : undefined);
}

/** 便捷封装：任意抛出物 → 可直接渲染的中文串。 */
export function resolveUnknownError(error: unknown): string {
  return resolveRpcError(asRpcError(error));
}
