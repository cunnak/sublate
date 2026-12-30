/**
 * updater-release.ts -- release probing for the in-house updater.
 * ---------------------------------------------------------------------------
 * Primary path: GitHub REST API (releases/latest).
 * Fallback path (only on HTTP 403 / 429, i.e. anonymous API rate limiting on a
 * shared proxy / NAT exit IP): GitHub web (releases/latest -> tag, then
 * releases/expanded_assets/<tag> HTML -> official asset links).
 * Both paths yield the same ReleaseInfo shape, so asset picking, download and
 * the mandatory SHA256SUMS.txt verification behave identically.
 * Zero third-party dependencies; user-visible text goes through mt(...), and
 * this file must stay free of bare CJK characters.
 */
import * as path from "node:path";

import { mt } from "./i18n";

export const SHA256SUMS_ASSET_NAME = "SHA256SUMS.txt";

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface ReleaseInfo {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: ReleaseAsset[];
  /** Which probe produced this release; "web" assets get the strict host allowlist. */
  source?: "api" | "web";
}

export function normalizeVersionTag(version: string): string {
  let text = String(version ?? "").trim();
  if (text.startsWith("v") || text.startsWith("V")) text = text.slice(1);
  return text;
}

const STRICT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Strict version gate for values that flow into filesystem paths.
 * Rejects path traversal (".." , "/", "\\") and anything outside semver-ish form.
 */
export function isValidVersionTag(version: string): boolean {
  const text = String(version ?? "").trim();
  if (!text) return false;
  if (text.includes("..") || text.includes("/") || text.includes("\\")) return false;
  return STRICT_VERSION_RE.test(text);
}

/* ------------------------------------------------------------ URL policy */

const OFFICIAL_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

/** True only when the API url is the local http mock server used by tests. */
export function isLocalMockApiUrl(apiUrl: string): boolean {
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(String(apiUrl ?? "").trim());
}

/** HTTPS + official GitHub host allowlist (local http only for the mock server). */
export function isOfficialReleaseUrl(rawUrl: string, allowLocal: boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl ?? "").trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "https:") return parsed.port === "" && OFFICIAL_HOSTS.has(host);
  if (parsed.protocol === "http:" && allowLocal) return host === "127.0.0.1" || host === "localhost";
  return false;
}

export function assertOfficialReleaseUrl(rawUrl: string, allowLocal: boolean): void {
  if (!isOfficialReleaseUrl(rawUrl, allowLocal)) {
    throw Object.assign(new Error(mt("updater.error.badUrl")), { code: "EBADURL" });
  }
}

/* ------------------------------------------------------------- web parse */

export function extractTagFromReleaseUrl(rawUrl: string): string {
  const match = /\/releases\/tag\/([^/?#"'<>\s]+)/.exec(String(rawUrl ?? ""));
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return "";
  }
}

function decodeHtmlAttr(value: string): string {
  return value.replace(/&amp;/gi, "&").replace(/&#x2F;/gi, "/").replace(/&#47;/g, "/");
}

/**
 * Extract the official win-x64 installer / portable / SHA256SUMS links for one
 * tag from an expanded_assets HTML fragment. Only links under
 * "<basePath>/download/<tag>/<basename>" are accepted; names are matched
 * exactly (no traversal, no nested paths) and de-duplicated (first wins).
 */
export function parseExpandedAssets(
  html: string,
  baseUrl: string,
  tag: string,
): ReleaseAsset[] {
  const ver = normalizeVersionTag(tag);
  const wanted = new Set([
    "Sublate-Setup-" + ver + "-win-x64.exe",
    "Sublate-" + ver + "-win-x64-portable.zip",
    SHA256SUMS_ASSET_NAME,
  ]);
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return [];
  }
  const prefix = base.pathname.replace(/\/+$/, "") + "/download/";
  const found = new Map<string, ReleaseAsset>();
  const hrefRe = /href\s*=\s*["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = hrefRe.exec(String(html ?? ""))) !== null) {
    const href = decodeHtmlAttr(match[1]).trim();
    if (!href.includes("/releases/download/")) continue;
    let resolved: URL;
    try {
      resolved = new URL(href, base.origin);
    } catch {
      continue;
    }
    if (resolved.origin !== base.origin) continue;
    if (!resolved.pathname.startsWith(prefix)) continue;
    const parts = resolved.pathname.slice(prefix.length).split("/");
    if (parts.length !== 2) continue;
    let tagPart: string;
    let name: string;
    try {
      tagPart = decodeURIComponent(parts[0]);
      name = decodeURIComponent(parts[1]);
    } catch {
      continue;
    }
    if (tagPart !== tag) continue;
    if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) continue;
    if (path.basename(name) !== name || !wanted.has(name) || found.has(name)) continue;
    found.set(name, {
      name,
      browser_download_url: resolved.origin + resolved.pathname,
    });
  }
  return Array.from(found.values());
}

/* --------------------------------------------------------------- probing */

export interface ReleaseProbeDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  releaseApiUrl: string;
  fallbackReleasePageUrl: string;
  userAgent: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

function codedError(message: string, code: string, status?: number): Error {
  return Object.assign(new Error(message), status === undefined ? { code } : { code, status });
}

function invalidResponse(): Error {
  return codedError(mt("updater.error.invalidResponse"), "EINVALID");
}

function rateLimited(): Error {
  return codedError(mt("updater.error.rateLimit"), "ERATELIMIT");
}

function isRateLimitStatus(status: number): boolean {
  return status === 403 || status === 429;
}

async function probeApi(deps: ReleaseProbeDeps): Promise<ReleaseInfo> {
  const allowLocal = isLocalMockApiUrl(deps.releaseApiUrl);
  assertOfficialReleaseUrl(deps.releaseApiUrl, allowLocal);
  const response = await deps.fetch(deps.releaseApiUrl, {
    method: "GET",
    headers: { Accept: "application/vnd.github+json", "User-Agent": deps.userAgent },
  });
  if (!response.ok) {
    throw codedError("HTTP " + response.status, "EHTTP", response.status);
  }
  if (response.url) assertOfficialReleaseUrl(response.url, allowLocal);
  let release: ReleaseInfo;
  try {
    release = (await response.json()) as ReleaseInfo;
  } catch {
    throw invalidResponse();
  }
  if (!release || typeof release !== "object" || typeof release.tag_name !== "string") {
    throw invalidResponse();
  }
  return { ...release, source: "api" };
}

async function resolveWebTag(response: Response): Promise<string> {
  const text = await response.text();
  let tag = "";
  try {
    const parsed = JSON.parse(text) as { tag_name?: unknown };
    if (parsed && typeof parsed.tag_name === "string") tag = parsed.tag_name;
  } catch {
    /* not JSON: fall through to redirect url / html */
  }
  if (!tag) tag = extractTagFromReleaseUrl(response.url);
  if (!tag) tag = extractTagFromReleaseUrl(text);
  return tag;
}

async function probeWeb(deps: ReleaseProbeDeps): Promise<ReleaseInfo> {
  const allowLocal = isLocalMockApiUrl(deps.releaseApiUrl);
  const base = String(deps.fallbackReleasePageUrl ?? "").trim().replace(/\/+$/, "");
  assertOfficialReleaseUrl(base, allowLocal);
  const latest = await deps.fetch(base + "/latest", {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": deps.userAgent },
  });
  if (isRateLimitStatus(latest.status)) throw rateLimited();
  if (!latest.ok) throw codedError("HTTP " + latest.status, "EHTTP", latest.status);
  if (latest.url) assertOfficialReleaseUrl(latest.url, allowLocal);
  const tag = (await resolveWebTag(latest)).trim();
  if (!tag || !isValidVersionTag(normalizeVersionTag(tag))) throw invalidResponse();

  const expanded = await deps.fetch(base + "/expanded_assets/" + encodeURIComponent(tag), {
    method: "GET",
    headers: { Accept: "text/html", "User-Agent": deps.userAgent },
  });
  if (isRateLimitStatus(expanded.status)) throw rateLimited();
  if (!expanded.ok) throw codedError("HTTP " + expanded.status, "EHTTP", expanded.status);
  if (expanded.url) assertOfficialReleaseUrl(expanded.url, allowLocal);
  const assets = parseExpandedAssets(await expanded.text(), base, tag);
  for (const asset of assets) assertOfficialReleaseUrl(asset.browser_download_url, allowLocal);
  return {
    tag_name: tag,
    html_url: base + "/tag/" + encodeURIComponent(tag),
    draft: false,
    prerelease: false,
    assets,
    source: "web",
  };
}

/**
 * Probe the latest release: API first; on HTTP 403 / 429 fall back to GitHub
 * web. Any non rate-limit API failure is surfaced unchanged. When the fallback
 * cannot help either, a rate-limit error is raised (unless the fallback was
 * rejected by the URL policy, which is reported as an invalid URL).
 */
export async function fetchLatestRelease(deps: ReleaseProbeDeps): Promise<ReleaseInfo> {
  try {
    return await probeApi(deps);
  } catch (error) {
    const status = Number((error as { status?: number })?.status ?? 0);
    if (String((error as { code?: string })?.code ?? "") !== "EHTTP" || !isRateLimitStatus(status)) {
      throw error;
    }
    deps.log?.("warn", "release api answered HTTP " + status + "; trying github web fallback");
  }
  try {
    return await probeWeb(deps);
  } catch (error) {
    if (String((error as { code?: string })?.code ?? "") === "EBADURL") throw error;
    deps.log?.(
      "warn",
      "github web fallback failed: " + String((error as Error)?.message ?? error),
    );
    throw rateLimited();
  }
}
