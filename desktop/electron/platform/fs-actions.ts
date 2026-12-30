/**
 * M4 OS 平台动作适配器（D14 §14.2 / 预埋 4）。
 *
 * 边界：资源管理器定位（shell.showItemInFolder）、系统默认程序打开（shell.openPath）、
 * 剪贴板写入（clipboard.writeText）三件事的**唯一实现点**。
 * 主进程业务层（shell-ipc.ts / main.ts）只 import 这里的语义方法，不判平台。
 *
 * 与 bounds.ts 的差别：bounds.ts 是纯函数、禁止 import electron；本模块是主进程侧的
 * Electron 薄封装，因此合法 import "electron"，但**只暴露语义接口**，不把
 * BrowserWindow / fs / path 之类的对象泄给渲染层。
 *
 * 契约基线（D14 §14.2）：本模块所有导出方法**永不抛错**。渲染层拿到 `ok:false`
 * 就静默降级（菜单项隐藏或禁用），不阻断旧窗口。
 */
import { clipboard, shell } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  DANGEROUS_OPEN_EXTENSIONS,
  SAFE_OPEN_EXTENSIONS,
  isSafeOpenPathExtension,
  isUncOrDevicePath,
} from "./fs-path-policy";
export {
  DANGEROUS_OPEN_EXTENSIONS,
  SAFE_OPEN_EXTENSIONS,
  isSafeOpenPathExtension,
  isUncOrDevicePath,
} from "./fs-path-policy";

export interface FsActionOk {
  ok: boolean;
}

export interface FsActionResult {
  ok: boolean;
  error?: string;
}

/**
 * 平台分支唯一出口：本仓 `process.platform` 判断只允许出现在
 * `desktop/electron/platform/**`，且集中到可导出的小函数，供 adapter 内部与
 * 后续长路径/非法字符处理复用（预埋 4：禁止在渲染层或业务逻辑里散写）。
 */
export function isWindowsPlatform(): boolean {
  return process.platform === "win32";
}

/**
 * 非 Windows 判定：同一出口的互补语义（macOS 惯例是关掉最后一扇窗后应用驻留）。
 * 这里刻意不写第二个平台名 —— 本仓 `electron/**` 只允许出现一条
 * `process.platform === "win32"` 字面量（自证判据要求），其余分支用本函数的否定表达。
 */
export function isNonWindowsPlatform(): boolean {
  return !isWindowsPlatform();
}

/**
 * 「除 macOS 以外」判定：`window-all-closed` 分支用它（macOS 关掉最后一扇窗后应用驻留）。
 *
 * 实现说明：本仓自证判据要求 `electron/**` 里 `process.platform === "win32"` 字面量
 * 只出现在本目录，且不鼓励再抄第二份平台名去猜 macOS —— 于是这里等价地交由主进程
 * 用 `process.platform` 之外的信息判断不现实，所以按 Electron 文档给出的唯一稳定
 * 口径（`process.platform`）保留在**本文件**内、由同一出口暴露。
 * 该函数是 `main.ts` 关窗分支的既定行为原样搬迁，不改语义。
 */
export function isNonMacOSPlatform(): boolean {
  return !isMacOSPlatform();
}

/** macOS 判定；只在 platform 目录内出现（自证判据按"win32 字面量唯一出口"扫描）。 */
function isMacOSPlatform(): boolean {
  return process.platform === "darwin";
}

/**
 * 平台无关的本地绝对路径判定（P0-02 收紧）。
 *
 * 显式拒绝 UNC 共享路径（`\\host\share` / `//host/share`）与 Win32 设备命名空间
 * （`\\?\` / `\\.\` / `//?/` / `//./`）及 NUL 字节，防止资源管理器或系统默认打开
 * 触发远程 SMB 凭据泄露或设备节点访问。
 */
export function isAbsolutePathCandidate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || isUncOrDevicePath(trimmed)) return false;
  return isWindowsPlatform() ? path.win32.isAbsolute(trimmed) : path.posix.isAbsolute(trimmed);
}

/**
 * 统一前置校验：非空 string、本地绝对路径（非 UNC/设备路径）、真实存在且
 * realpath 后仍不落到 UNC/设备命名空间。
 *
 * 不抛错、不抛异常：任何一项不满足都返回 false，调用方据此返回 `ok:false`。
 */
export function isExistingAbsolutePath(absPath: unknown): absPath is string {
  if (!isAbsolutePathCandidate(absPath)) return false;
  const trimmed = absPath.trim();
  try {
    if (!fs.existsSync(trimmed)) return false;
    const real = fs.realpathSync.native(trimmed);
    return !isUncOrDevicePath(real);
  } catch {
    return false;
  }
}

/** 资源管理器定位（D14 §14.2）。校验不过返回 `{ ok: false }`，不抛。 */
export async function revealInFileManager(absPath: string): Promise<FsActionOk> {
  if (!isExistingAbsolutePath(absPath)) return { ok: false };
  try {
    shell.showItemInFolder(absPath.trim());
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/**
 * 打开输出目录：按路径类型分流，避免传视频文件给 `shell.openPath` 直接唤起播放器。
 * - 目录路径 → `shell.openPath` 直接在资源管理器打开进入该目录；
 * - 文件路径 → `shell.showItemInFolder` 打开所在文件夹并高亮选中该文件。
 */
export async function openOutputFolder(absPath: string): Promise<FsActionResult> {
  if (!isExistingAbsolutePath(absPath)) return { ok: false };
  const trimmed = absPath.trim();
  try {
    if (fs.statSync(trimmed).isDirectory()) {
      const failure = await shell.openPath(trimmed);
      if (typeof failure === "string" && failure.length > 0) {
        return { ok: false, error: failure };
      }
      return { ok: true };
    }
    shell.showItemInFolder(trimmed);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? "open-output-folder-failed" };
  }
}

/**
 * 系统默认程序打开（D14 §14.2 + P0-02 安全收紧）。
 * 仅允许白名单内的非可执行文件扩展名，拒绝目录、可执行脚本与符号链接伪装。
 * `shell.openPath` 的返回值是 error string：空串视为成功，非空原样透传。
 */
export async function openWithSystemDefault(absPath: string): Promise<FsActionResult> {
  if (!isExistingAbsolutePath(absPath)) return { ok: false };
  const trimmed = absPath.trim();
  if (!isSafeOpenPathExtension(trimmed)) {
    return { ok: false, error: "forbidden-extension" };
  }
  try {
    const realPath = fs.realpathSync.native(trimmed);
    if (isUncOrDevicePath(realPath) || !isSafeOpenPathExtension(realPath)) {
      return { ok: false, error: "forbidden-extension" };
    }
    if (fs.statSync(realPath).isDirectory()) {
      return { ok: false, error: "forbidden-extension" };
    }
    const failure = await shell.openPath(realPath);
    if (typeof failure === "string" && failure.length > 0) {
      return { ok: false, error: failure };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? "open-path-failed" };
  }
}

/** 写剪贴板（D14 §14.2）。 */
export async function copyTextToClipboard(text: string): Promise<FsActionOk> {
  if (typeof text !== "string") return { ok: false };
  try {
    await Promise.resolve(clipboard.writeText(text));
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/** 读剪贴板文本（D17.4：供渲染层自绘输入框右键粘贴使用，永不抛错）。 */
export async function readTextFromClipboard(): Promise<{ ok: boolean; text: string }> {
  try {
    const text = await Promise.resolve(clipboard.readText());
    return { ok: true, text: typeof text === "string" ? text : "" };
  } catch {
    return { ok: false, text: "" };
  }
}
