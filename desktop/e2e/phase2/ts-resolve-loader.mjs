/**
 * ts-resolve-loader.mjs —— 让 Node 的 ESM 解析器认识 TS 风格的裸相对导入。
 * ---------------------------------------------------------------------------
 * 为什么需要：desktop/src/i18n/error-message.ts 里写的是
 *   import { hasI18nKey, t } from "./index";
 * tsc 与 vite 都会自动补 .ts，Node 的 ESM 解析器不会 —— 它只认精确路径，于是
 *   ERR_MODULE_NOT_FOUND: Cannot find module '…/i18n/index'
 *
 * 这个 loader 只做一件事：相对 specifier 解析失败时，依次试 .ts / .tsx / /index.ts。
 * 先调 next() 再兜底，所以绝对路径、node: 内置、真实存在的扩展名一律走原路，行为不变。
 *
 * 它住在仓库里（不是 %TEMP%），因为用它的 E2E 判据要能被任何人 clone 下来直接跑 ——
 * 「常驻判据必须住进仓库，%TEMP% 里的那份等于不存在」。
 *
 * 用法（E2E 脚本自己注册，不靠外部 --import 参数）：
 *   import { register } from "node:module";
 *   import { pathToFileURL } from "node:url";
 *   register("./ts-resolve-loader.mjs", pathToFileURL(import.meta.url));
 */
const TRY_EXTENSIONS = [".ts", ".tsx", "/index.ts"];

function isBareRelative(specifier) {
  if (!specifier.startsWith(".")) return false;
  return !/\.[cm]?[jt]sx?$/.test(specifier);
}

export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    if (!isBareRelative(specifier)) throw error;
    for (const ext of TRY_EXTENSIONS) {
      try {
        return await next(specifier + ext, context);
      } catch {
        // 试下一个后缀；全试完还不行就把最初那个错抛出去，别掩盖真实原因。
      }
    }
    throw error;
  }
}
