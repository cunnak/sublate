/**
 * index.ts —— 零依赖强类型 i18n 运行时。
 * ---------------------------------------------------------------------------
 * 不引入 i18next / react-i18next：换壳期只需要一套 zh-CN 字典 + 编译期键名校验。
 * Phase 3 新增 en-US 时把它声明成 Record<I18nKey, string>，tsc --noEmit 会直接
 * 拦死漏翻与拼写错误。
 */
import { zhCN, type I18nKey } from "./zh-CN";

export type { I18nKey };
export type LocaleCode = "zh-CN" | "en-US";
export type I18nVars = Record<string, string | number>;

const DICTS: Record<LocaleCode, Record<I18nKey, string>> = {
  "zh-CN": zhCN,
  // Phase 3 替换为真实 enUS 字典；此刻回落 zh-CN 保证 t() 永不为空。
  "en-US": zhCN,
};

let currentLocale: LocaleCode = "zh-CN";

export function setLocale(locale: LocaleCode): void {
  currentLocale = locale;
}

export function getLocale(): LocaleCode {
  return currentLocale;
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

export function useT(): typeof t {
  return t;
}
