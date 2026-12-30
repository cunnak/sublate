import { protocol, session } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable } from "node:stream";

import { WB_MEDIA_SCHEME } from "../shared/ipc-contract";
import { isWindowsPlatform } from "./platform";
import { hasUnsafeWindowsPathSyntax, isUncOrDevicePath } from "./platform/fs-path-policy";
import { isInside } from "./media-paths";
export { isInside } from "./media-paths";
export { isUncOrDevicePath } from "./platform/fs-path-policy";

export const MEDIA_SCHEME = WB_MEDIA_SCHEME;

const MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".flv": "video/x-flv",
  ".ts": "video/mp2t",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".wma": "audio/x-ms-wma",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".heic": "image/heic",
  ".avif": "image/avif",
  ".srt": "text/plain; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  ".ass": "text/plain; charset=utf-8",
  ".ssa": "text/plain; charset=utf-8",
};

/** Safe media/preview extensions allowed through wb-media:// (excludes .svg, .txt, .json, .db, executables). */
export function isAllowedMediaExtension(filePath: string): boolean {
  const trimmed = String(filePath ?? "").trim();
  if (!trimmed || isUncOrDevicePath(trimmed) || hasUnsafeWindowsPathSyntax(trimmed)) {
    return false;
  }
  const ext = path.extname(trimmed).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_BY_EXT, ext);
}

export interface MediaRequestRecord {
  url: string;
  method: string;
  range: string | null;
  status: number;
  at: number;
  path: string | null;
  bytes?: number;
}

export type RangeParseResult =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "unsatisfiable" }
  | { kind: "range"; start: number; end: number };

export function parseRangeHeader(header: string | null, size: number): RangeParseResult {
  if (!header) return { kind: "none" };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { kind: "invalid" };
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return { kind: "invalid" };
  let start: number;
  let end: number;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: "invalid" };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Number(rawEnd);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { kind: "invalid" };
  if (start >= size || start > end) return { kind: "unsatisfiable" };
  return { kind: "range", start, end: Math.min(end, size - 1) };
}

function normalizePath(input: string): string {
  let resolved = path.resolve(input);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    /* keep the lexical path when the target does not exist yet */
  }
  // 预埋 4：Windows 路径大小写不敏感的比较收敛到 electron/platform 的统一出口。
  return isWindowsPlatform() ? resolved.toLowerCase() : resolved;
}


export function mimeForFile(filePath: string): string {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Read-only wb-media:// protocol with full HTTP Range semantics.
 *
 * Only files inside an allow-listed root (or explicitly imported single file)
 * may be served; everything else returns 403 before touching the filesystem.
 * The protocol never opens a TCP/HTTP listener.
 */
export class MediaProtocol {
  private roots: string[] = [];
  private importedFiles = new Set<string>();
  private records: MediaRequestRecord[] = [];
  private firstRangeStatus: number | null = null;
  private installed = false;

  constructor(initialRoots: string[] = []) {
    for (const root of initialRoots) this.addRoot(root);
  }

  addRoot(root: string | null | undefined): void {
    if (!root) return;
    const trimmed = String(root).trim();
    if (!trimmed || isUncOrDevicePath(trimmed) || !path.isAbsolute(trimmed)) return;
    const normalized = normalizePath(trimmed);
    if (isUncOrDevicePath(normalized)) return;
    if (!this.roots.includes(normalized)) {
      this.roots.push(normalized);
    }
  }

  /** Explicitly imported single file path (drag/drop, dialog, project import). */
  allowFile(filePath: string): void {
    if (!filePath) return;
    const trimmed = String(filePath).trim();
    if (!trimmed || isUncOrDevicePath(trimmed) || !path.isAbsolute(trimmed)) return;
    const normalized = normalizePath(trimmed);
    if (isUncOrDevicePath(normalized)) return;
    this.importedFiles.add(normalized);
  }

  getRoots(): string[] {
    return [...this.roots];
  }

  getAllowedFiles(): string[] {
    return Array.from(this.importedFiles);
  }

  isAllowed(filePath: string): boolean {
    if (!filePath) return false;
    const trimmed = String(filePath).trim();
    if (!trimmed || isUncOrDevicePath(trimmed) || !path.isAbsolute(trimmed)) return false;
    if (!isAllowedMediaExtension(trimmed)) return false;
    const normalized = normalizePath(trimmed);
    if (isUncOrDevicePath(normalized) || !isAllowedMediaExtension(normalized)) return false;
    if (this.importedFiles.has(normalized)) return true;
    return this.roots.some((root) => isInside(normalized, root));
  }

  install(): void {
    if (this.installed) return;
    this.installed = true;
    protocol.handle(MEDIA_SCHEME, (request) => this.handle(request));
  }

  getRequestLog(): MediaRequestRecord[] {
    return [...this.records];
  }

  getFirstRangeStatus(): number | null {
    return this.firstRangeStatus;
  }

  resetStats(): void {
    this.records = [];
    this.firstRangeStatus = null;
  }

  async handle(request: Request): Promise<Response> {
    const method = request.method || "GET";
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return this.jsonResponse(400, { error: "bad-url" });
    }
    if (url.protocol !== `${MEDIA_SCHEME}:`) {
      return this.jsonResponse(400, { error: "bad-scheme" });
    }
    if (url.hostname !== "local" && url.hostname !== "") {
      return this.jsonResponse(403, { error: "forbidden-host" });
    }
    const rawPath = url.searchParams.get("path");
    if (!rawPath) {
      return this.jsonResponse(400, { error: "missing-path" });
    }
    const filePath = rawPath;

    if (method !== "GET" && method !== "HEAD") {
      return this.jsonResponse(405, { error: "method-not-allowed" });
    }

    if (!this.isAllowed(filePath)) {
      const record = this.record(request, 403, null, filePath);
      return this.jsonResponse(403, { error: "forbidden", path: record.path });
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      this.record(request, 404, null, filePath);
      return this.jsonResponse(404, { error: "not-found" });
    }
    if (!stat.isFile()) {
      this.record(request, 404, null, filePath);
      return this.jsonResponse(404, { error: "not-a-file" });
    }

    const size = stat.size;
    const rangeHeader = request.headers.get("range");
    const parsed = parseRangeHeader(rangeHeader, size);
    const mime = mimeForFile(filePath);

    if (parsed.kind === "invalid" || parsed.kind === "unsatisfiable") {
      const status = parsed.kind === "unsatisfiable" ? 416 : 400;
      this.record(request, status, rangeHeader, filePath);
      return new Response(parsed.kind === "unsatisfiable" ? "Range Not Satisfiable" : "Bad Range", {
        status,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Accept-Ranges": "bytes",
          ...(parsed.kind === "unsatisfiable" ? { "Content-Range": `bytes */${size}` } : {}),
        },
      });
    }

    const headers: Record<string, string> = {
      "Content-Type": mime,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };

    if (parsed.kind === "range") {
      const { start, end } = parsed;
      const length = end - start + 1;
      headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
      headers["Content-Length"] = String(length);
      const status = 206;
      this.record(request, status, rangeHeader, filePath, length);
      if (method === "HEAD") {
        return new Response(null, { status, headers });
      }
      const stream = fs.createReadStream(filePath, { start, end });
      return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status, headers });
    }

    headers["Content-Length"] = String(size);
    this.record(request, 200, rangeHeader, filePath, size);
    if (method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    const stream = fs.createReadStream(filePath);
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status: 200, headers });
  }

  /** Probe a Range request through Chromium's session (real protocol dispatch). */
  async probeRange(
    filePath: string,
    start = 0,
    end = 1023,
  ): Promise<{ status: number; source: string; headers: Record<string, string | null> }> {
    const url = this.buildUrl(filePath);
    const readHeaders = (response: Response): Record<string, string | null> => ({
      "accept-ranges": response.headers.get("accept-ranges"),
      "content-range": response.headers.get("content-range"),
      "content-length": response.headers.get("content-length"),
      "content-type": response.headers.get("content-type"),
    });
    try {
      const response = await session.defaultSession.fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
      });
      return { status: response.status, source: "session.fetch", headers: readHeaders(response) };
    } catch {
      const response = await this.handle(new Request(url, { headers: { Range: `bytes=${start}-${end}` } }));
      return { status: response.status, source: "handler", headers: readHeaders(response) };
    }
  }

  /** Probe a forbidden absolute path; must return 403. */
  async probeUnauthorized(target = "C:\\Windows\\System32\\drivers\\etc\\hosts"): Promise<{ status: number; source: string }> {
    const url = this.buildUrl(target);
    try {
      const response = await session.defaultSession.fetch(url);
      return { status: response.status, source: "session.fetch" };
    } catch {
      const response = await this.handle(new Request(url));
      return { status: response.status, source: "handler" };
    }
  }

  buildUrl(filePath: string): string {
    return `${MEDIA_SCHEME}://local?path=${encodeURIComponent(filePath)}`;
  }

  private record(
    request: Request,
    status: number,
    range: string | null,
    filePath: string | null,
    bytes?: number,
  ): MediaRequestRecord {
    const record: MediaRequestRecord = {
      url: request.url,
      method: request.method || "GET",
      range,
      status,
      at: Date.now(),
      path: filePath,
      bytes,
    };
    this.records.push(record);
    if (this.records.length > 200) this.records.shift();
    if (range && this.firstRangeStatus === null) {
      this.firstRangeStatus = status;
    }
    return record;
  }

  private jsonResponse(status: number, payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
}

export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        stream: true,
        supportFetchAPI: true,
        bypassCSP: false,
        corsEnabled: true,
      },
    },
  ]);
}

export function parseMediaRoots(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;|]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}
