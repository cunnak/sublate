/**
 * 应用图标解析（纯函数，只吃入参 + 一次 fs 探测）。
 *
 * 三处消费方：主窗口（shell-ipc.ts 的 createMainWindow）、打包态验收探针窗口
 * （main.ts 的 runPackageProbe）、以及打包配置 electron-builder.yml 的 win.icon。
 * 后者的真源是 desktop/build/icon.ico，运行期则是 extraResources 挂到
 * resources/icon.ico —— 两处都指向同一个文件，所以这里按打包与否分两条路：
 *
 *   dev（未打包）：<appRoot>/build/icon.ico，appRoot 就是 desktop/ 目录。
 *   packaged    ：<resourcesPath>/icon.ico，来自 electron-builder.yml 的
 *                 extraResources 条目（from: build/icon.ico, to: icon.ico）。
 *
 * 两处都探不到就返回 undefined：窗口照常开，只是系统用 Electron 默认图标。
 * 启动编排不能因为少一个图标文件而中断，所以这里绝不抛异常。
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** 图标在 dev / packaged 两种布局下的相对落点（相对各自的根）。 */
const DEV_ICON_RELATIVE = ["build", "icon.ico"] as const;
const PACKAGED_ICON_FILE = "icon.ico";

export interface AppIconLookup {
  /** app.getAppPath()：dev 下是 desktop/，packaged 下是 app.asar 内路径。 */
  appRoot: string;
  /** process.resourcesPath：只在该进程已打包时有意义。 */
  resourcesPath: string;
  isPackaged: boolean;
}

function existingFileOrNull(candidate: string): string | null {
  const trimmed = String(candidate ?? "").trim();
  if (!trimmed) return null;
  try {
    return fs.statSync(trimmed).isFile() ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * 返回当前进程应当用于 BrowserWindow.icon 的绝对路径；找不到返回 undefined。
 *
 * packaged 分支优先，因为打包后 appRoot 落在 app.asar 内部，那里的 build/ 目录
 * 根本不进包（electron-builder.yml 的 files 显式列了 dist / dist-electron 等，
 * 不含 build/**）。dev 分支保留 appRoot 探测，让 `npm run smoke` 与本地开发
 * 都能拿到产品图标。
 */
export function resolveWindowIconPath(lookup: AppIconLookup): string | undefined {
  const resourcesPath = String(lookup?.resourcesPath ?? "").trim();
  const appRoot = String(lookup?.appRoot ?? "").trim();
  if (lookup?.isPackaged && resourcesPath) {
    const packaged = existingFileOrNull(path.join(resourcesPath, PACKAGED_ICON_FILE));
    if (packaged) return packaged;
  }
  if (!appRoot) return undefined;
  const dev = existingFileOrNull(path.join(appRoot, ...DEV_ICON_RELATIVE));
  return dev ?? undefined;
}
