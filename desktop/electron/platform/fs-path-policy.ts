/**
 * Pure filesystem path & extension security policy (zero Electron dependency).
 * Shared by electron/platform/fs-actions.ts, electron/media-protocol.ts, and
 * electron/shell-path-guard.ts so unit tests can import it directly under Node.
 */
import * as path from "node:path";

/** Safe non-executable extensions allowed for system-default open (wb:shell:open-path). */
export const SAFE_OPEN_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp4",
  ".mkv",
  ".mov",
  ".webm",
  ".flv",
  ".ts",
  ".avi",
  ".m4v",
  ".mp3",
  ".wav",
  ".flac",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".srt",
  ".ass",
  ".ssa",
  ".vtt",
  ".md",
  ".txt",
  ".json",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".fcpxml",
  ".otio",
  ".xml",
  ".zip",
  ".csv",
  ".pdf",
]);

/** Explicitly blocked executable / script / shell-shortcut extensions. */
export const DANGEROUS_OPEN_EXTENSIONS: ReadonlySet<string> = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".js",
  ".mjs",
  ".cjs",
  ".lnk",
  ".msi",
  ".scr",
  ".com",
  ".pif",
  ".hta",
  ".reg",
  ".dll",
]);

/**
 * Reject UNC paths (\\host\share, //host/share), Win32 device namespaces
 * (\\?\, \\.\, //?/, //./), mixed double-slash prefixes, and NUL bytes.
 */
export function isUncOrDevicePath(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.includes("\0")) return true;
  return /^[\\/]{2}/.test(trimmed);
}

/** Reject NTFS alternate data streams (colons past drive prefix) and trailing dots. */
export function hasUnsafeWindowsPathSyntax(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) return true;
  const rest = /^[A-Za-z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (rest.includes(":")) return true;
  const base = path.win32.basename(trimmed);
  if (!base || base.endsWith(".")) return true;
  return false;
}

/**
 * Validate that a file path carries an allowlisted non-executable extension
 * before handing it to shell.openPath (wb:shell:open-path).
 */
export function isSafeOpenPathExtension(filePath: unknown): boolean {
  if (typeof filePath !== "string") return false;
  const trimmed = filePath.trim();
  if (!trimmed || isUncOrDevicePath(trimmed) || hasUnsafeWindowsPathSyntax(trimmed)) {
    return false;
  }
  const ext = path.extname(trimmed).toLowerCase();
  if (!ext) return false;
  if (DANGEROUS_OPEN_EXTENSIONS.has(ext)) return false;
  return SAFE_OPEN_EXTENSIONS.has(ext);
}
