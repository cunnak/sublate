/**
 * path-utils.ts —— 渲染层跨平台路径工具。
 * ---------------------------------------------------------------------------
 * 为什么不用 node:path：本文件同时被 Electron 主进程（CommonJS 编译）与
 * 渲染进程（Vite ESM）引用，且渲染进程开 sandbox:true + nodeIntegration:false，
 * 拿不到 Node 内置模块。所以这里只写纯函数，不 import 任何 Node API。
 *
 * 覆盖三种形状：
 *   - Windows 盘符：C:\\Users\\me\\clip.mp4  /  C:/Users/me/clip.mp4
 *   - UNC 网络路径：\\\\server\\share\\clip.mp4
 *   - POSIX：/Users/me/clip.mp4
 *
 * 纪律（docs/handoff-gemini-m3-m6-preburial.md 预埋 3）：desktop/src/** 中禁止
 * 手写 .split("\\\\")、手拼 dir + "\\\\" + name 或硬编码盘符正则，一律走本文件。
 */

const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const UNC_RE = /^[\\/]{2}[^\\/]/;

/** 该路径是否按 Windows 语义（盘符或 UNC）解析。 */
export function isWindowsPath(input: string): boolean {
  const text = String(input ?? "");
  return WIN_DRIVE_RE.test(text) || UNC_RE.test(text);
}

/** 把任意混用分隔符的路径收敛成单一显示形态；空串原样返回空串。 */
export function normalizeDisplayPath(input: string): string {
  const text = String(input ?? "").trim();
  if (!text) return "";
  const windows = isWindowsPath(text);
  const sep = windows ? "\\" : "/";
  const unc = UNC_RE.test(text);
  const body = unc ? text.slice(2) : text;
  const parts = body.split(/[\\/]+/).filter((part) => part.length > 0);
  const joined = parts.join(sep);
  if (unc) return "\\\\" + joined;
  if (!windows && /^[\\/]/.test(text)) return "/" + joined;
  return joined;
}

/** 末段文件名；末尾分隔符被忽略。 */
export function pathBasename(input: string): string {
  const text = String(input ?? "").trim();
  if (!text) return "";
  const trimmed = text.replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/** 父目录；盘符根返回 "C:\\"，POSIX 根返回 "/"，无父级返回空串。 */
export function pathDirname(input: string): string {
  const text = String(input ?? "").trim();
  if (!text) return "";
  const windows = isWindowsPath(text);
  const trimmed = text.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (index < 0) return "";
  const head = trimmed.slice(0, index);
  if (!head) return windows ? "" : "/";
  if (/^[A-Za-z]:$/.test(head)) return head + (windows ? "\\" : "/");
  return head;
}

/** 扩展名（含点）；无扩展名或点开头的隐藏文件返回空串。 */
export function pathExtname(input: string): string {
  const base = pathBasename(input);
  const index = base.lastIndexOf(".");
  if (index <= 0) return "";
  return base.slice(index);
}

/**
 * 中间省略的路径显示：保留开头与末段文件名，中间用 … 折叠。
 * 折叠后的字符数不超过 maxLen（maxLen 下限 12）。
 */
export function truncatePathMiddle(input: string, maxLen = 64): string {
  const text = normalizeDisplayPath(input);
  const limit = Math.max(12, Math.floor(Number(maxLen) || 64));
  if (text.length <= limit) return text;
  const sep = isWindowsPath(text) ? "\\" : "/";
  const tail = pathBasename(text);
  if (tail.length + 4 >= limit) return "…" + sep + tail.slice(-(limit - 2));
  const headLen = Math.max(4, limit - tail.length - 3);
  return text.slice(0, headLen) + sep + "…" + sep + tail;
}
