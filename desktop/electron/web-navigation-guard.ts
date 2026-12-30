/**
 * Global WebContents navigation and popup security guard (P1-03).
 *
 * Pure decision helpers live here without importing `electron` so unit tests
 * can verify URL/navigation policies directly under Node.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const CASE_INSENSITIVE = path.sep === "\\";

function canonicalFilePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    /* target may live inside an asar archive or not exist yet */
  }
  return CASE_INSENSITIVE ? real.toLowerCase() : real;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface WindowOpenDecision {
  action: "deny";
  openExternalUrl: string | null;
}

/**
 * Always deny in-app popups; forward valid http(s) URLs to the OS browser.
 */
export function decideWindowOpenAction(rawUrl: string): WindowOpenDecision {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed || hasControlChars(trimmed) || !/^https?:\/\//i.test(trimmed)) {
    return { action: "deny", openExternalUrl: null };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return { action: "deny", openExternalUrl: trimmed };
    }
  } catch {
    /* malformed URL */
  }
  return { action: "deny", openExternalUrl: null };
}

export interface NavigationDecision {
  allow: boolean;
  openExternalUrl: string | null;
}

/**
 * Allow navigation ONLY to the local app entry (`<appRoot>/dist/index.html`,
 * plus `<appRoot>/electron/smoke/smoke.html` in smoke/hold modes). Everything
 * else is blocked; valid `https://` links are handed off to openExternal.
 */
export function decideNavigationAction(
  rawUrl: string,
  appRoot: string,
  options?: { allowSmokeHtml?: boolean },
): NavigationDecision {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed || hasControlChars(trimmed)) {
    return { allow: false, openExternalUrl: null };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allow: false, openExternalUrl: null };
  }
  if (parsed.protocol === "file:") {
    if (!appRoot) return { allow: false, openExternalUrl: null };
    try {
      const stripped = new URL(parsed.href);
      stripped.search = "";
      stripped.hash = "";
      const targetPath = canonicalFilePath(fileURLToPath(stripped));
      const allowedFiles = [canonicalFilePath(path.join(appRoot, "dist", "index.html"))];
      if (options?.allowSmokeHtml) {
        allowedFiles.push(canonicalFilePath(path.join(appRoot, "electron", "smoke", "smoke.html")));
      }
      if (allowedFiles.includes(targetPath)) {
        return { allow: true, openExternalUrl: null };
      }
    } catch {
      /* invalid file:// URL (e.g. remote host or bad encoding) */
    }
    return { allow: false, openExternalUrl: null };
  }
  if (parsed.protocol === "https:") {
    return { allow: false, openExternalUrl: trimmed };
  }
  return { allow: false, openExternalUrl: null };
}

export interface GuardedWebContents {
  setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
  on(
    event: "will-navigate" | "will-redirect",
    listener: (event: { preventDefault(): void }, url: string) => void,
  ): void;
}

export interface WebContentsGuardDeps {
  getAppRoot(): string;
  allowSmokeHtml?(): boolean;
  openExternal(url: string): Promise<void> | void;
  log?(level: "info" | "warn" | "error", message: string): void;
}

/** Attach global popup-deny and navigation-allowlist hooks to a WebContents. */
export function attachWebContentsGuards(
  contents: GuardedWebContents,
  deps: WebContentsGuardDeps,
): void {
  contents.setWindowOpenHandler(({ url }) => {
    const decision = decideWindowOpenAction(url);
    if (decision.openExternalUrl) {
      void Promise.resolve(deps.openExternal(decision.openExternalUrl)).catch(() => undefined);
    } else if (url) {
      deps.log?.("warn", "blocked popup window open");
    }
    return { action: "deny" };
  });

  const guardNavigation = (event: { preventDefault(): void }, url: string): void => {
    const decision = decideNavigationAction(url, deps.getAppRoot(), {
      allowSmokeHtml: Boolean(deps.allowSmokeHtml?.()),
    });
    if (decision.allow) return;
    event.preventDefault();
    if (decision.openExternalUrl) {
      void Promise.resolve(deps.openExternal(decision.openExternalUrl)).catch(() => undefined);
    } else {
      deps.log?.("warn", "blocked disallowed webContents navigation");
    }
  };

  contents.on("will-navigate", guardNavigation);
  contents.on("will-redirect", guardNavigation);
}
