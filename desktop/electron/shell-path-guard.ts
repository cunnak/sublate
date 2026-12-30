/**
 * Main-process allowlist guard for shell filesystem actions:
 *   wb:shell:reveal-in-file-manager, wb:shell:open-output-folder, wb:shell:open-path.
 *
 * Zero Electron dependency so unit tests can exercise real filesystem paths and
 * symlinks directly under Node.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { isInside } from "./media-paths";
import { isSafeOpenPathExtension, isUncOrDevicePath } from "./platform/fs-path-policy";

export interface MediaPathSource {
  getRoots(): string[];
  getAllowedFiles?(): string[];
}

const CASE_INSENSITIVE = path.sep === "\\";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isAbsoluteLocalPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || isUncOrDevicePath(trimmed)) return false;
  return path.isAbsolute(trimmed);
}

function isFilesystemRoot(resolved: string): boolean {
  return path.dirname(resolved) === resolved;
}

function normalizeExistingOrLexical(input: string, requireExists: boolean): string | null {
  const trimmed = input.trim();
  if (!trimmed || isUncOrDevicePath(trimmed) || !path.isAbsolute(trimmed)) return null;
  let resolved = path.resolve(trimmed);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    if (requireExists) return null;
  }
  if (isUncOrDevicePath(resolved)) return null;
  return CASE_INSENSITIVE ? resolved.toLowerCase() : resolved;
}

const OUTPUT_FILE_KEYS = [
  "output_path",
  "output",
  "path",
  "file",
  "exported_path",
  "project_path",
  "proxy_path",
  "source_path",
  "badge_path",
] as const;

const OUTPUT_DIR_KEYS = [
  "out_dir",
  "dir",
  "bundle_dir",
  "export_dir",
  "root_dir",
] as const;

export class ShellPathGuard {
  private readonly allowedRoots = new Set<string>();
  private readonly allowedFiles = new Set<string>();

  addRoot(root: unknown): boolean {
    if (!isAbsoluteLocalPath(root)) return false;
    const normalized = normalizeExistingOrLexical(root, false);
    if (!normalized || isFilesystemRoot(normalized)) return false;
    this.allowedRoots.add(normalized);
    return true;
  }

  allowFile(filePath: unknown): boolean {
    if (!isAbsoluteLocalPath(filePath)) return false;
    const normalized = normalizeExistingOrLexical(filePath, false);
    if (!normalized) return false;
    this.allowedFiles.add(normalized);
    return true;
  }

  allowPath(candidate: unknown, preferDir = false): boolean {
    if (!isAbsoluteLocalPath(candidate)) return false;
    const trimmed = candidate.trim();
    try {
      const stat = fs.statSync(trimmed);
      if (stat.isDirectory()) return this.addRoot(trimmed);
      return this.allowFile(trimmed);
    } catch {
      return preferDir ? this.addRoot(trimmed) : this.allowFile(trimmed);
    }
  }

  getRoots(): string[] {
    return Array.from(this.allowedRoots);
  }

  getFiles(): string[] {
    return Array.from(this.allowedFiles);
  }

  /**
   * Verify that `absPath` exists on disk, resolves (via realpathSync.native) to a
   * non-UNC/non-device path, and falls inside an allowlisted root or exact file.
   */
  isAllowed(absPath: unknown, media?: MediaPathSource | null): boolean {
    if (!isAbsoluteLocalPath(absPath)) return false;
    const normalized = normalizeExistingOrLexical(absPath, true);
    if (!normalized) return false;
    if (this.allowedFiles.has(normalized)) return true;
    const mediaFiles = media?.getAllowedFiles?.() ?? [];
    if (mediaFiles.includes(normalized)) return true;
    for (const root of this.allowedRoots) {
      if (isInside(normalized, root)) return true;
    }
    const mediaRoots = media?.getRoots() ?? [];
    for (const root of mediaRoots) {
      if (!root || isUncOrDevicePath(root)) continue;
      if (isInside(normalized, root)) return true;
    }
    return false;
  }

  /**
   * Check both allowlist ownership and non-executable extension safety for
   * wb:shell:open-path (opening a file with the OS default handler).
   */
  isAllowedForOpenPath(absPath: unknown, media?: MediaPathSource | null): {
    ok: boolean;
    error?: "forbidden-path" | "forbidden-extension";
  } {
    if (!this.isAllowed(absPath, media)) {
      return { ok: false, error: "forbidden-path" };
    }
    if (typeof absPath !== "string" || !isSafeOpenPathExtension(absPath)) {
      return { ok: false, error: "forbidden-extension" };
    }
    const real = normalizeExistingOrLexical(absPath, true);
    if (!real || !isSafeOpenPathExtension(real)) {
      return { ok: false, error: "forbidden-extension" };
    }
    try {
      if (fs.statSync(real).isDirectory()) {
        return { ok: false, error: "forbidden-extension" };
      }
    } catch {
      return { ok: false, error: "forbidden-path" };
    }
    return { ok: true };
  }

  absorbSettings(payload: unknown): void {
    const rec = asRecord(payload);
    if (!rec) return;
    const scopes: Array<Record<string, unknown> | null> = [
      rec,
      asRecord(rec.settings),
      asRecord(rec.values),
    ];
    for (const scope of scopes) {
      if (!scope) continue;
      this.addRoot(scope.export_dir);
      this.addRoot(scope.media_root);
      const storage = asRecord(scope.storage);
      if (storage) {
        this.addRoot(storage.export_dir);
        this.addRoot(storage.media_root);
      }
      this.absorbPickedDirs(scope.picked_dirs);
      const appScope = asRecord(scope.app);
      if (appScope) this.absorbPickedDirs(appScope.picked_dirs);
    }
  }

  absorbJobs(raw: unknown): void {
    const items = Array.isArray(raw)
      ? raw
      : Array.isArray(asRecord(raw)?.items)
        ? (asRecord(raw)?.items as unknown[])
        : [];
    for (const item of items) {
      this.absorbJobRecord(item);
    }
  }

  absorbJobEvent(payload: unknown): void {
    const rec = asRecord(payload);
    if (!rec) return;
    this.absorbJobRecord(rec);
    if (rec.job) this.absorbJobRecord(rec.job);
  }

  absorbExportQueue(payload: unknown): void {
    const items = Array.isArray(payload)
      ? payload
      : Array.isArray(asRecord(payload)?.items)
        ? (asRecord(payload)?.items as unknown[])
        : [];
    for (const item of items) {
      const rec = asRecord(item);
      if (!rec) continue;
      this.allowPath(rec.output_path, false);
      this.allowPath(rec.output, false);
      this.allowPath(rec.path, false);
    }
  }

  absorbRpcResult(method: string, result: unknown): void {
    if (!result || typeof result !== "object") return;
    if (method === "app.info" || method === "app.bootstrap") {
      const rec = asRecord(result);
      if (!rec) return;
      const info = method === "app.bootstrap" ? asRecord(rec.info) : rec;
      if (info) {
        this.addRoot(info.media_root);
        this.addRoot(info.log_dir);
        this.addRoot(info.export_dir);
        this.absorbPickedDirs(info.picked_dirs);
      }
      if (method === "app.bootstrap") {
        this.absorbSettings(rec.settings);
        this.absorbLibraryList(rec.library);
        this.absorbJobs(rec.jobs);
      }
      return;
    }
    if (method === "app.settings.get" || method === "app.settings.put") {
      this.absorbSettings(result);
      return;
    }
    if (method === "library.list") {
      this.absorbLibraryList(result);
      return;
    }
    if (method === "library.get") {
      const rec = asRecord(result);
      if (rec?.project) this.absorbProjectRecord(rec.project);
      return;
    }
    if (method === "library.import" || method === "app.demo.import") {
      const rec = asRecord(result);
      if (!rec) return;
      this.allowPath(rec.path, false);
      if (Array.isArray(rec.imported)) {
        for (const item of rec.imported) this.absorbProjectRecord(item);
      }
      return;
    }
    if (method === "job.list") {
      this.absorbJobs(result);
      return;
    }
    if (method === "job.get") {
      this.absorbJobRecord(result);
      return;
    }
    if (method === "export.queue.list") {
      this.absorbExportQueue(result);
      return;
    }
    if (
      method === "merge.list" ||
      method === "merge.start" ||
      method === "nle.deliver" ||
      method === "summary.export" ||
      method === "subtitle.export" ||
      method === "clip.export"
    ) {
      this.absorbOutputObject(result);
      const rec = asRecord(result);
      if (Array.isArray(rec?.items)) {
        for (const item of rec.items) this.absorbOutputObject(item);
      }
      return;
    }
    if (method === "clip.candidates" || method === "subtitle.get" || method === "media.proxy.status") {
      this.absorbOutputObject(result);
      return;
    }
    if (
      method === "clip.hud.preview" ||
      method === "clip.cover" ||
      method === "clip.cover.frames" ||
      method === "clip.cover.upload"
    ) {
      const rec = asRecord(result);
      if (!rec) return;
      for (const entry of [rec, asRecord(rec.data), asRecord(rec.payload)]) {
        if (!entry) continue;
        this.allowFile(entry.path);
        this.allowFile(entry.badge_path);
        const cover = asRecord(entry.cover);
        if (cover) this.allowFile(cover.path);
        if (Array.isArray(entry.frames)) {
          for (const frame of entry.frames) {
            const frameRec = asRecord(frame);
            if (frameRec) this.allowFile(frameRec.path);
          }
        }
      }
    }
  }

  private absorbPickedDirs(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    for (const entry of raw) this.addRoot(entry);
  }

  private absorbLibraryList(raw: unknown): void {
    const items = Array.isArray(raw)
      ? raw
      : Array.isArray(asRecord(raw)?.items)
        ? (asRecord(raw)?.items as unknown[])
        : [];
    for (const item of items) this.absorbProjectRecord(item);
  }

  private absorbProjectRecord(raw: unknown): void {
    const rec = asRecord(raw);
    if (!rec) return;
    this.addRoot(rec.root_dir);
    this.allowFile(rec.source_path);
    this.allowFile(rec.path);
    if (Array.isArray(rec.assets)) {
      for (const asset of rec.assets) {
        const assetRec = asRecord(asset);
        if (assetRec) this.allowFile(assetRec.path);
      }
    }
  }

  private absorbJobRecord(raw: unknown): void {
    const rec = asRecord(raw);
    if (!rec) return;
    this.absorbOutputObject(rec);
    const resultRaw = rec.result_json ?? rec.result;
    let parsedResult: unknown = resultRaw;
    if (typeof resultRaw === "string" && resultRaw.trim()) {
      try {
        parsedResult = JSON.parse(resultRaw);
      } catch {
        parsedResult = null;
      }
    }
    if (parsedResult) this.absorbOutputObject(parsedResult);
  }

  private absorbOutputObject(raw: unknown): void {
    const rec = asRecord(raw);
    if (!rec) return;
    for (const key of OUTPUT_DIR_KEYS) {
      if (rec[key] !== undefined) this.allowPath(rec[key], true);
    }
    for (const key of OUTPUT_FILE_KEYS) {
      if (rec[key] !== undefined) this.allowPath(rec[key], false);
    }
    for (const listKey of ["files", "outputs", "artifacts", "items"]) {
      const list = rec[listKey];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (typeof entry === "string") {
          this.allowPath(entry, false);
        } else {
          const item = asRecord(entry);
          if (!item) continue;
          for (const key of OUTPUT_DIR_KEYS) {
            if (item[key] !== undefined) this.allowPath(item[key], true);
          }
          for (const key of OUTPUT_FILE_KEYS) {
            if (item[key] !== undefined) this.allowPath(item[key], false);
          }
        }
      }
    }
  }
}
