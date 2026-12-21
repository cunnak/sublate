/**
 * os-actions.ts —— 右键菜单里的 OS 级动作唯一封装（M4-4 / D14 §14.2）。
 * ---------------------------------------------------------------------------
 * 三条纪律：
 *   1. **不判平台**：只调语义方法 `revealInFileManager` / `openPath` / `copyText`，
 *      `process.platform` 判断只允许出现在 `desktop/electron/platform/**`（预埋 4）。
 *   2. **静默降级**：桥不存在（旧 preload / 浏览器直开）时返回 `unavailable`，
 *      调用方据此把菜单项隐藏或禁用——不抛错、不弹"功能坏了"。
 *   3. **不吞掉真实失败**：桥在、但返回 `ok:false`（路径不存在、被占用），
 *      这要如实带回给 UI 提示，不能和"没有这个能力"混成一句话。
 */
import { getDesktopShell } from "./shell-bridge";

export type OsActionResult =
  | { status: "ok" }
  | { status: "failed"; message: string }
  | { status: "unavailable" };

/**
 * 非浏览器环境（纯函数单测 / 预渲染）没有 `window`：直接判「能力不可用」。
 * `getDesktopShell()` 内部读 `window.wbDesktop`，不加这层守卫会在 Node 里抛
 * `window is not defined`——而菜单构建本身是纯函数，应该在无 DOM 环境下也能跑。
 */
function shellAvailable(): boolean {
  return typeof window !== "undefined";
}

/** 该 OS 能力此刻是否可用（决定菜单项渲染为可用 / 禁用）。 */
export function hasRevealAction(): boolean {
  if (!shellAvailable()) return false;
  return typeof getDesktopShell()?.revealInFileManager === "function";
}

export function hasOpenOutputFolderAction(): boolean {
  if (!shellAvailable()) return false;
  const shell = getDesktopShell();
  return typeof shell?.openOutputFolder === "function" || typeof shell?.revealInFileManager === "function";
}

export function hasOpenPathAction(): boolean {
  if (!shellAvailable()) return false;
  return typeof getDesktopShell()?.openPath === "function";
}

export function hasCopyTextAction(): boolean {
  if (!shellAvailable()) return false;
  return typeof getDesktopShell()?.copyText === "function";
}

export function hasReadTextAction(): boolean {
  if (!shellAvailable()) return false;
  return typeof getDesktopShell()?.readText === "function";
}

function cleanPath(value: string): string {
  return String(value ?? "").trim();
}

/** 资源管理器定位。空路径直接判 unavailable（没有可定位的东西）。 */
export async function revealInFileManager(absPath: string): Promise<OsActionResult> {
  const path = cleanPath(absPath);
  if (!path || !shellAvailable()) return { status: "unavailable" };
  const action = getDesktopShell()?.revealInFileManager;
  if (!action) return { status: "unavailable" };
  try {
    const result = await action(path);
    return result?.ok ? { status: "ok" } : { status: "failed", message: path };
  } catch (caught) {
    return { status: "failed", message: caught instanceof Error ? caught.message : String(caught) };
  }
}

/** 打开输出目录：优先走主进程按文件/目录分流；旧 preload 降级到 revealInFileManager（绝不误播视频）。 */
export async function openOutputFolder(absPath: string): Promise<OsActionResult> {
  const path = cleanPath(absPath);
  if (!path || !shellAvailable()) return { status: "unavailable" };
  const shell = getDesktopShell();
  if (typeof shell?.openOutputFolder === "function") {
    try {
      const result = await shell.openOutputFolder(path);
      if (result?.ok) return { status: "ok" };
      return { status: "failed", message: result?.error || path };
    } catch (caught) {
      return { status: "failed", message: caught instanceof Error ? caught.message : String(caught) };
    }
  }
  return revealInFileManager(path);
}

/** 系统默认程序打开。 */
export async function openWithSystemDefault(absPath: string): Promise<OsActionResult> {
  const path = cleanPath(absPath);
  if (!path || !shellAvailable()) return { status: "unavailable" };
  const action = getDesktopShell()?.openPath;
  if (!action) return { status: "unavailable" };
  try {
    const result = await action(path);
    if (result?.ok) return { status: "ok" };
    return { status: "failed", message: result?.error || path };
  } catch (caught) {
    return { status: "failed", message: caught instanceof Error ? caught.message : String(caught) };
  }
}

/** 写剪贴板（复制绝对路径 / 错误详情都用它）。 */
export async function copyTextToClipboard(text: string): Promise<OsActionResult> {
  const value = String(text ?? "");
  if (!value.trim() || !shellAvailable()) return { status: "unavailable" };
  const action = getDesktopShell()?.copyText;
  if (!action) return { status: "unavailable" };
  try {
    const result = await action(value);
    return result?.ok ? { status: "ok" } : { status: "failed", message: "clipboard" };
  } catch (caught) {
    return { status: "failed", message: caught instanceof Error ? caught.message : String(caught) };
  }
}

/** 读剪贴板文本（D17.4：输入框右键粘贴用）。 */
export async function readTextFromClipboard(): Promise<{ ok: boolean; text: string }> {
  if (!shellAvailable()) return { ok: false, text: "" };
  const action = getDesktopShell()?.readText;
  if (!action) return { ok: false, text: "" };
  try {
    const result = await action();
    return result?.ok ? { ok: true, text: String(result.text ?? "") } : { ok: false, text: "" };
  } catch {
    return { ok: false, text: "" };
  }
}
