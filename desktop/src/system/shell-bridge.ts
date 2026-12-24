/**
 * 桌面桥接可选门面。
 * ---------------------------------------------------------------------------
 * 契约类型在 desktop/shared/ipc-contract.ts；新增方法由 preload 提供。
 * 渲染层统一从这里取 Partial 门面，旧 preload 缺失时静默降级，
 * 不在组件里散落 window 强转与重复类型。
 */
import type {
  CleanFeedBridge,
  CleanFeedOpenOptions,
  CleanFeedSyncState,
  LayoutBridge,
  MockJobRequest,
  PopoutBridge,
  PopoutOpenOptions,
  PopoutStatus,
  PopoutSyncState,
  ShellBridge,
  TitleBarTheme,
} from "../../shared/ipc-contract";

export type DesktopShellFacade = Partial<ShellBridge>;
export type CleanFeedFacade = Partial<CleanFeedBridge>;
export type PopoutFacade = Partial<PopoutBridge>;
export type LayoutFacade = Partial<LayoutBridge>;

export type MockJobState = NonNullable<MockJobRequest["state"]>;

export type {
  CleanFeedOpenOptions,
  CleanFeedSyncState,
  MockJobRequest,
  PopoutOpenOptions,
  PopoutStatus,
  PopoutSyncState,
  TitleBarTheme,
};

interface BridgeSurface {
  shell?: DesktopShellFacade;
  cleanFeed?: CleanFeedFacade;
  popout?: PopoutFacade;
  layout?: LayoutFacade;
}

function getBridgeSurface(): BridgeSurface | undefined {
  return window.wbDesktop as unknown as BridgeSurface | undefined;
}

export function getDesktopShell(): DesktopShellFacade | undefined {
  return getBridgeSurface()?.shell;
}

export function getCleanFeedBridge(): CleanFeedFacade | undefined {
  return getBridgeSurface()?.cleanFeed;
}

/** M3：Popout 独立 OS 副窗门面（三态浮窗的 popout 态）。 */
export function getPopoutBridge(): PopoutFacade | undefined {
  return getBridgeSurface()?.popout;
}

/** M3：断屏坐标回笼的权威计算与显示器清单。 */
export function getLayoutBridge(): LayoutFacade | undefined {
  return getBridgeSurface()?.layout;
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


/** 命令面板快捷键提示：仅 macOS 使用 ⌘，Windows / Linux 显示 Ctrl K。 */
export function isMacPlatform(platform: string): boolean {
  return platform === "darwin" || /^mac/i.test(platform);
}
