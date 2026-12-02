// e2e/post-m6-b1/electron-userdata-preload.cjs
// ---------------------------------------------------------------------------
// QA 夹具：当复跑 m6/run.mjs（该文件不允许 QA 修改）时，给被测 Electron 子进程
// 注入一个隔离的 --user-data-dir。原因：本机已有一个正在运行的 VideoWorkbench
// （release/win-unpacked）占用 %APPDATA%\videoworkbench-desktop；Electron 的
// app.requestSingleInstanceLock() 会让不带 --user-data-dir 的开发实例直接退出。
//
// 用法：
//   NODE_OPTIONS="--require <绝对路径>/electron-userdata-preload.cjs" \
//   WB_E2E_USER_DATA="<TEMP 下唯一目录>" node e2e/m6/run.mjs
//
// 只影响子进程 spawn 的 CLI 参数，不修改任何产品代码 / 既有测试代码。
if (!process.versions.electron) {
  const cp = require("node:child_process");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const originalSpawn = cp.spawn;
  cp.spawn = function patchedSpawn(command, args, options) {
    try {
      const exe = String(command || "").toLowerCase();
      if (Array.isArray(args) && exe.includes("electron") && !args.some((arg) => String(arg).startsWith("--user-data-dir="))) {
        const dir = process.env.WB_E2E_USER_DATA || path.join(os.tmpdir(), "wb-electron-profile");
        fs.mkdirSync(dir, { recursive: true });
        args = ["--user-data-dir=" + dir, ...args];
      }
    } catch (error) {
      /* fall through to unmodified spawn */
    }
    return originalSpawn.call(this, command, args, options);
  };
}
