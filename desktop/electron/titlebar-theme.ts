import type { SkinName, TitleBarTheme } from "../shared/ipc-contract";

/** M2-1: 融合标题栏固定高度，和 DESIGN / UI 的 --titlebar-h 保持一致。 */
export const TITLEBAR_HEIGHT = 38;
/** 用户 M2 口径：右侧给 Windows 原生窗口按钮预留 144px。 */
export const NATIVE_WINDOW_CONTROLS_WIDTH = 144;

export type EffectiveSkin = Exclude<SkinName, "system">;

/**
 * system 皮肤解析规则（D4.3）：暗色映射 studio，浅色映射 exhibition。
 * 主进程不持有任何色值，本函数只决定语义皮肤名；真实颜色由渲染端
 * 通过 getComputedStyle 读取 tokens.css 后经 setTitleBarTheme 传入。
 */
export function resolveEffectiveSkin(skin: SkinName, systemPrefersDark: boolean): EffectiveSkin {
  if (skin === "system") return systemPrefersDark ? "studio" : "exhibition";
  return skin;
}

/**
 * Mica 由 DWM 按系统明暗绘制；皮肤决定窗口整体明暗，必须同步给 nativeTheme，
 * 否则系统浅色 + studio 皮肤会出现浅色标题栏压着深色内容。
 */
export function nativeThemeSourceForSkin(skin: SkinName): "dark" | "light" | "system" {
  if (skin === "system") return "system";
  return skin === "exhibition" ? "light" : "dark";
}

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const FUNCTION_COLOR = /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.%\s,/+-]+\)$/i;
const NAMED_COLOR = /^[a-zA-Z][a-zA-Z0-9-]{1,31}$/;

/**
 * 校验渲染端传入的 CSS 颜色字符串。主进程源码零颜色字面量，只做格式门禁：
 * 允许 #hex / rgb()/rgba()/hsl()/hsla() / 命名色；拒绝任意表达式与超长串。
 */
export function isValidCssColor(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!text || text.length > 64) return false;
  return HEX_COLOR.test(text) || FUNCTION_COLOR.test(text) || NAMED_COLOR.test(text);
}

/** 把 IPC 原始 payload 收敛成可安全交给 Electron 的标题栏主题。 */
export function normalizeTitleBarTheme(input: unknown): TitleBarTheme | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const color = typeof record.color === "string" ? record.color.trim() : "";
  const symbolColor = typeof record.symbolColor === "string" ? record.symbolColor.trim() : "";
  if (!isValidCssColor(color) || !isValidCssColor(symbolColor)) return null;
  const rawWindowBackground = typeof record.windowBackground === "string" ? record.windowBackground.trim() : "";
  if (rawWindowBackground && !isValidCssColor(rawWindowBackground)) return null;
  const rawHeight = typeof record.height === "number" && Number.isFinite(record.height) ? record.height : TITLEBAR_HEIGHT;
  const height = Math.max(24, Math.min(64, Math.round(rawHeight)));
  const backgroundMaterial =
    record.backgroundMaterial === "mica" || record.backgroundMaterial === "none"
      ? record.backgroundMaterial
      : undefined;
  const skin =
    record.skin === "studio" || record.skin === "ark" || record.skin === "exhibition" || record.skin === "system"
      ? record.skin
      : undefined;
  return {
    color,
    symbolColor,
    height,
    ...(backgroundMaterial ? { backgroundMaterial } : {}),
    ...(rawWindowBackground ? { windowBackground: rawWindowBackground } : {}),
    ...(skin ? { skin } : {}),
  };
}

/** 状态查询用：没有收到首帧主题时的稳定兜底（不含色值）。 */
export function emptyTitleBarOverlay(): { height: number; color: string; symbolColor: string } {
  return { height: TITLEBAR_HEIGHT, color: "", symbolColor: "" };
}
