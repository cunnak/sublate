/**
 * 平台适配边界（D12 §12.3 / D14 §14.2 / 预埋 4）：主进程 OS 专属交互的唯一入口面。
 * 主进程从这里取，渲染层不复制这些算法（需要回笼时走 layout.clampBounds，
 * 需要 OS 动作时走 wb:shell:reveal-in-file-manager / wb:shell:open-path / wb:shell:copy-text）。
 */
export {
  WB_CLAMP_MIN_HEIGHT,
  WB_CLAMP_MIN_WIDTH,
  WB_MIN_VISIBLE_OVERLAP,
  clampBoundsToWorkArea,
  rectsOverlapAtLeast,
} from "./bounds";
export type { ClampBoundsResult, RectBounds, WorkAreaLike } from "./bounds";

/** M4/D17.4：资源管理器定位 / 默认程序打开 / 剪贴板读写（D14 §14.2，永不抛错）。 */
export {
  copyTextToClipboard,
  isAbsolutePathCandidate,
  isExistingAbsolutePath,
  isNonMacOSPlatform,
  isNonWindowsPlatform,
  isWindowsPlatform,
  openOutputFolder,
  openWithSystemDefault,
  readTextFromClipboard,
  revealInFileManager,
} from "./fs-actions";
export type { FsActionOk, FsActionResult } from "./fs-actions";

export {
  applyDynamicWindowIcon,
  buildIcoFromNativeImage,
  disposeDynamicWindowIcon,
} from "./window-icon";
export type { DynamicIconSyncOptions } from "./window-icon";