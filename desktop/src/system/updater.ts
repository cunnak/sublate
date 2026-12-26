/**
 * updater.ts —— Batch 4B 更新器状态订阅层（渲染层唯一 owner）。
 * ---------------------------------------------------------------------------
 * 主进程 electron/updater.ts 是状态机真源；这里只做三件事：
 *   1. 首帧水合一次 updater.getState()；
 *   2. 订阅 wb:event 的 updater.state 广播，实时覆盖本地快照；
 *   3. 把动作转发给 window.wbDesktop.updater —— 桥缺失或调用失败时安全返回，
 *      不把未捕获异常抛给 UI。
 *
 * 纯工具函数（hasUpdateNotice / formatUpdaterBytes / countActiveJobsFromList）
 * 不碰 window 与桥，供无头单测直接覆盖。
 */
import { useSyncExternalStore } from "react";

import type { UpdaterBridge, UpdaterState } from "../../shared/ipc-contract";

/** 桥缺失时的初始快照：idle、无版本、无错误。 */
export const INITIAL_UPDATER_STATE: UpdaterState = {
  status: "idle",
  currentVersion: "",
  latestVersion: "",
  releaseNotes: "",
  releaseUrl: "",
  assetName: "",
  assetKind: "nsis",
  progress: 0,
  bytesDownloaded: 0,
  bytesTotal: 0,
  downloadedPath: "",
  sha256Verified: false,
  isPackaged: false,
  autoCheckUpdates: true,
  errorMessage: "",
  checkedAt: null,
};

/** job.list 里算「还在跑」的状态集合。 */
const ACTIVE_JOB_STATUSES = new Set(["queued", "pending", "running", "paused"]);

let state: UpdaterState = { ...INITIAL_UPDATER_STATE };
let hydrated = false;
let eventSubscribed = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      /* 单个订阅失败不阻塞其余 UI */
    }
  }
}

function getBridge(): UpdaterBridge | undefined {
  try {
    return window.wbDesktop?.updater;
  } catch {
    return undefined;
  }
}

function applyState(next: unknown): void {
  if (!next || typeof next !== "object") return;
  state = { ...state, ...(next as Partial<UpdaterState>) };
  emit();
}

/** 模块初始化 / 首次订阅时水合一次并挂事件监听；桥不存在时什么都不做。 */
function ensureSubscribed(): void {
  const bridge = getBridge();
  if (!hydrated && bridge?.getState) {
    try {
      const pending = bridge.getState();
      if (pending && typeof (pending as Promise<UpdaterState>).then === "function") {
        void (pending as Promise<UpdaterState>).then(
          (next) => {
            hydrated = true;
            applyState(next);
          },
          () => undefined,
        );
      } else {
        hydrated = true;
        applyState(pending);
      }
    } catch {
      /* hydration failure can retry on the next subscription or action */
    }
  }
  if (!eventSubscribed) {
    try {
      const onEvent = window.wbDesktop?.onEvent;
      if (typeof onEvent === "function") {
        const stop = onEvent((event: unknown) => {
          const raw = event as { name?: unknown; payload?: unknown } | null;
          if (!raw || raw.name !== "updater.state") return;
          applyState(raw.payload);
        });
        eventSubscribed = typeof stop === "function";
      }
    } catch {
      eventSubscribed = false;
    }
  }
}

function failActionState(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error ?? "");
  applyState({
    ...state,
    status: "error",
    errorMessage: message || "updater action failed",
  });
}

export function getUpdaterState(): UpdaterState {
  ensureSubscribed();
  return state;
}

function subscribe(listener: () => void): () => void {
  ensureSubscribed();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 订阅更新器状态快照（顶栏微提示点与关于页更新卡共用同一份）。 */
export function useUpdaterState(): UpdaterState {
  return useSyncExternalStore(subscribe, getUpdaterState, getUpdaterState);
}

ensureSubscribed();

/* ------------------------------------------------------------------ 动作 */

/** 检查更新；manual=false 时主进程按自己的节流规则处理。 */
export async function checkForUpdates(manual = true): Promise<void> {
  const bridge = getBridge();
  if (!bridge?.check) return;
  try {
    applyState(await bridge.check({ manual }));
  } catch (error) {
    failActionState(error);
  }
}

export async function downloadUpdate(): Promise<void> {
  const bridge = getBridge();
  if (!bridge?.download) return;
  try {
    applyState(await bridge.download());
  } catch (error) {
    failActionState(error);
  }
}

export async function cancelUpdateDownload(): Promise<void> {
  const bridge = getBridge();
  if (!bridge?.cancelDownload) return;
  try {
    applyState(await bridge.cancelDownload());
  } catch (error) {
    failActionState(error);
  }
}

export async function installUpdateAndRestart(): Promise<void> {
  const bridge = getBridge();
  if (!bridge?.installAndRestart) return;
  try {
    await bridge.installAndRestart();
  } catch (error) {
    failActionState(error);
  }
}

export async function openUpdaterReleasePage(): Promise<void> {
  const bridge = getBridge();
  if (!bridge?.openReleasePage) return;
  try {
    await bridge.openReleasePage();
  } catch {
    /* 浏览器没起来时不阻塞界面 */
  }
}

export async function revealDownloadedUpdate(): Promise<void> {
  const bridge = getBridge();
  if (!bridge?.revealDownloaded) return;
  try {
    await bridge.revealDownloaded();
  } catch {
    /* 文件管理器没起来时不阻塞界面 */
  }
}

export async function setUpdaterAutoCheck(enabled: boolean): Promise<void> {
  const bridge = getBridge();
  if (!bridge?.setAutoCheck) return;
  try {
    applyState(await bridge.setAutoCheck(enabled));
  } catch {
    /* 主进程没接住时保持本地开关 */
  }
}

/* ------------------------------------------------------------ 纯工具函数 */

/** 顶栏是否该亮微提示点：有新版本可下载或已就绪。 */
export function hasUpdateNotice(next: UpdaterState): boolean {
  return next.status === "available" || next.status === "ready";
}

/** 字节数 → 人类可读（B / KB / MB / GB）；脏输入一律归 0 B。 */
export function formatUpdaterBytes(bytes: number): string {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const rounded = index === 0 ? String(Math.round(size)) : (Math.round(size * 10) / 10).toFixed(1);
  return rounded + " " + units[index];
}

/** 更新日志轻量结构化：剥掉 # 与列表符，跳过与目标版本重复的顶层标题。 */
export function parseReleaseNotes(
  raw: string,
  latestVersion?: string,
): Array<{ kind: "heading" | "item" | "text"; text: string }> {
  const out: Array<{ kind: "heading" | "item" | "text"; text: string }> = [];
  const version = String(latestVersion ?? "").trim().replace(/^v/i, "");
  let sawFirst = false;
  for (const rawLine of String(raw ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
    if (!sawFirst) {
      sawFirst = true;
      if (headingMatch && version) {
        const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const dup = new RegExp("^(?:Sublate\\s+)?v?" + escaped + "(?:$|[\\s:\\uFF1A\\u2013\\u2014-])", "i");
        if (dup.test(headingMatch[1].trim())) continue;
      }
    }
    if (headingMatch) {
      out.push({ kind: "heading", text: headingMatch[1].trim() });
      continue;
    }
    const itemMatch = line.match(/^[-*•]\s+(.+)$/);
    if (itemMatch) {
      out.push({ kind: "item", text: itemMatch[1].trim() });
      continue;
    }
    out.push({ kind: "text", text: line });
  }
  return out;
}

/** job.list 返回里仍占着执行位的任务数；非数组与脏条目按 0 处理。 */
export function countActiveJobsFromList(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  let count = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const status = (item as { status?: unknown }).status;
    if (typeof status === "string" && ACTIVE_JOB_STATUSES.has(status)) count += 1;
  }
  return count;
}
