/**
 * index.ts —— 零依赖强类型 i18n 运行时（Phase 3 S3-A：响应式）。
 * ---------------------------------------------------------------------------
 * 不引入 i18next / react-i18next：换壳期只需要一套 zh-CN 字典 + 编译期键名校验。
 * Phase 3 新增 en-US 时把它声明成 Record<I18nKey, string>，tsc --noEmit 会直接
 * 拦死漏翻与拼写错误。
 *
 * S3-A 把「当前语言」从模块变量升级成外部可订阅的 store：setLocale() 会通知
 * useSyncExternalStore 的订阅者重渲染，并把语言同步给主进程（对话框 / Toast）。
 */
import { useSyncExternalStore } from "react";

import { getDesktopShell } from "../system/shell-bridge";
import { enUS } from "./en-US";
import { zhCN, type I18nKey } from "./zh-CN";

export type { I18nKey };
export type LocaleCode = "zh-CN" | "en-US";
export type I18nVars = Record<string, string | number>;

const DICTS: Record<LocaleCode, Record<I18nKey, string>> = {
  "zh-CN": zhCN,
  "en-US": enUS,
};

let currentLocale: LocaleCode = "zh-CN";
const listeners = new Set<() => void>();

/** 只认两个精确取值；其它（undefined / 旧后端 / 乱码）一律 null。 */
export function normalizeLocale(raw: unknown): LocaleCode | null {
  return raw === "zh-CN" || raw === "en-US" ? raw : null;
}

/** useSyncExternalStore 的订阅入口：返回退订函数。 */
export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLocale(): LocaleCode {
  return currentLocale;
}

/**
 * 切语言：更新 store、告诉浏览器（<html lang>）、静默同步主进程、通知订阅者。
 * 主进程同步走可选桥接，旧 preload 没有 setLocale 时静默降级，不抛。
 */
export function setLocale(locale: LocaleCode): void {
  currentLocale = locale;
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
  }
  try {
    const sync = getDesktopShell()?.setLocale;
    if (typeof sync === "function") {
      void Promise.resolve(sync(locale)).catch(() => undefined);
    }
  } catch {
    /* 旧 preload / 非浏览器环境：主进程保持原语言即可 */
  }
  for (const listener of Array.from(listeners)) listener();
}

export function hasI18nKey(key: string): key is I18nKey {
  return Object.prototype.hasOwnProperty.call(zhCN, key);
}

export function t(key: I18nKey, vars?: I18nVars): string {
  const template = DICTS[currentLocale][key] ?? zhCN[key];
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_match: string, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : "{" + name + "}",
  );
}

/** 订阅当前语言；语言变了就重渲染。 */
export function useLocale(): LocaleCode {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

/** 组件里用的 t()：先订阅语言，再返回同一个查表函数。 */
export function useT(): typeof t {
  useLocale();
  return t;
}
