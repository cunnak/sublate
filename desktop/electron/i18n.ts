/**
 * i18n.ts —— 主进程零依赖双语模块（Phase 3 S3-A）。
 * ---------------------------------------------------------------------------
 * 主进程没有 React，也没有 i18next：这里只提供「够用就好」的四件事——
 * 语言归一、当前语言读写、词条查表、{name} 插值。
 *
 * 词条覆盖 shell-ipc.ts / popout-windows.ts 里全部用户可见文案；这些文案原先是
 * 裸中文写死在源码里的，S3-A 把它们收口到这里，源码因此可以被
 * scan_bare_cjk.py --electron 判成零裸中文。
 *
 * 本文件是中文词条的家（扫描器显式排除 electron/i18n.ts），不属于违规面。
 */
export type MainLocale = "zh-CN" | "en-US";

/** zh-CN 是词条真源；键名统一 <scope>.<module>.<item>，插值统一 {name}。 */
const ZH = {
  "dialog.filter.all": "全部文件",
  "dialog.filter.videoAudio": "视频 / 音频",
  "dialog.filter.audio": "音频",
  "dialog.filter.subtitle": "字幕",
  "display.fallback": "显示器 {index}",
  "notify.jobFallback": "任务",
  "notify.jobSucceeded.title": "任务完成",
  "notify.jobFailed.title": "任务失败",
  "notify.waitingReview.title": "等待人工挑片",
  "notify.waitingReview.body": "{title} 的切片分析已完成，请到切片台挑选候选并确认继续",
  "notify.jobSucceeded.body": "{title} 已完成",
  "notify.jobFailed.body": "{title} 失败",
  "notify.mockSucceeded.body": "Mock {id} 已完成",
  "notify.mockFailed.body": "Mock {id} 失败",
  "notify.locatedJob": "已定位到任务",
  "updater.error.network": "检查更新失败：网络请求失败",
  "updater.error.timeout": "检查更新超时，请稍后重试",
  "updater.error.http": "更新服务器返回错误（HTTP {status}）",
  "updater.error.invalidResponse": "更新服务器返回了无法识别的数据",
  "updater.error.noRelease": "暂无可用的正式版本",
  "updater.error.noAsset": "当前版本没有可用的安装包",
  "updater.error.shaMissing": "SHA-256 校验信息缺失，已拒绝安装",
  "updater.error.shaMismatch": "SHA-256 校验失败，安装包已删除",
  "updater.error.downloadFailed": "下载安装包失败",
  "updater.error.cancelled": "下载已取消",
  "updater.error.badUrl": "更新地址无效（仅允许 HTTPS）",
  "updater.error.rateLimit": "GitHub 访问频率受限（当前出口 IP 请求过多），备用通道也不可用，请稍后重试或更换代理",
} as const;

export type MainI18nKey = keyof typeof ZH;

/** en-US 必须逐键齐全：Record<MainI18nKey, string> 让漏翻在 tsc 阶段就红。 */
const EN: Record<MainI18nKey, string> = {
  "dialog.filter.all": "All Files",
  "dialog.filter.videoAudio": "Video / Audio",
  "dialog.filter.audio": "Audio",
  "dialog.filter.subtitle": "Subtitles",
  "display.fallback": "Display {index}",
  "notify.jobFallback": "Job",
  "notify.jobSucceeded.title": "Job Completed",
  "notify.jobFailed.title": "Job Failed",
  "notify.waitingReview.title": "Waiting for clip review",
  "notify.waitingReview.body": "{title} clips are ready. Open the Clip stage to pick candidates and resume the pipeline.",
  "notify.jobSucceeded.body": "{title} completed",
  "notify.jobFailed.body": "{title} failed",
  "notify.mockSucceeded.body": "Mock {id} completed",
  "notify.mockFailed.body": "Mock {id} failed",
  "notify.locatedJob": "Located job",
  "updater.error.network": "Update check failed: network request failed",
  "updater.error.timeout": "Update request timed out, please try again later",
  "updater.error.http": "Update server returned an error (HTTP {status})",
  "updater.error.invalidResponse": "Update server returned an unrecognized response",
  "updater.error.noRelease": "No official release is available yet",
  "updater.error.noAsset": "No installable asset is available for this release",
  "updater.error.shaMissing": "SHA-256 checksum information is missing; installation refused",
  "updater.error.shaMismatch": "SHA-256 verification failed; the installer was removed",
  "updater.error.downloadFailed": "Failed to download the installer",
  "updater.error.cancelled": "Download cancelled",
  "updater.error.badUrl": "Invalid update URL (HTTPS only)",
  "updater.error.rateLimit": "GitHub rate limit reached for this network exit IP and the web fallback is unavailable; try again later or switch proxy",
};

const DICTS: Record<MainLocale, Record<MainI18nKey, string>> = {
  "zh-CN": ZH,
  "en-US": EN,
};

let currentLocale: MainLocale = "zh-CN";

/** 只认两个精确取值；其它一律 null（调用方据此保持原语言）。 */
export function normalizeMainLocale(raw: unknown): MainLocale | null {
  return raw === "zh-CN" || raw === "en-US" ? raw : null;
}

export function setMainLocale(locale: MainLocale): void {
  currentLocale = locale;
}

export function getMainLocale(): MainLocale {
  return currentLocale;
}

/** 主进程词条查表；缺变量时保留 {name} 原样，不静默吞掉。 */
export function mt(key: MainI18nKey, vars?: Record<string, string | number>): string {
  const template = DICTS[currentLocale][key] ?? ZH[key];
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_match: string, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : "{" + name + "}",
  );
}
