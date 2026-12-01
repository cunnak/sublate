/**
 * M2 桌面桥接可选门面。
 * ---------------------------------------------------------------------------
 * 契约类型在 desktop/shared/ipc-contract.ts；M2 新增方法由 preload 提供。
 * 渲染层统一从这里取 Partial 门面，旧 preload 缺失时静默降级，
 * 不在组件里散落 window 强转与重复类型。
 */
import type {
  CleanFeedBridge,
  CleanFeedOpenOptions,
  CleanFeedSyncState,
  MockJobRequest,
  ShellBridge,
  TitleBarTheme,
} from "../../shared/ipc-contract";

export type DesktopShellFacade = Partial<ShellBridge>;
export type CleanFeedFacade = Partial<CleanFeedBridge>;

export type MockJobState = NonNullable<MockJobRequest["state"]>;

export type {
  CleanFeedOpenOptions,
  CleanFeedSyncState,
  MockJobRequest,
  TitleBarTheme,
};

interface M2BridgeSurface {
  shell?: DesktopShellFacade;
  cleanFeed?: CleanFeedFacade;
}

function getBridgeSurface(): M2BridgeSurface | undefined {
  return window.wbDesktop as unknown as M2BridgeSurface | undefined;
}

export function getDesktopShell(): DesktopShellFacade | undefined {
  return getBridgeSurface()?.shell;
}

export function getCleanFeedBridge(): CleanFeedFacade | undefined {
  return getBridgeSurface()?.cleanFeed;
}

/** 调用可选桥接方法：同步异常与 rejected promise 都不冒泡到 UI。 */
export function callSilently(action: () => Promise<unknown> | void): void {
  try {
    const result = action();
    if (result && typeof (result as Promise<unknown>).catch === "function") {
      void (result as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    /* 旧 preload 没有该能力时静默降级 */
  }
}

export function requestCloseCleanFeed(): void {
  const cleanFeed = getCleanFeedBridge();
  if (cleanFeed?.close) {
    callSilently(() => cleanFeed.close?.());
    return;
  }
  const shell = getDesktopShell();
  if (shell?.closeCleanFeed) {
    callSilently(() => shell.closeCleanFeed?.());
  }
}
