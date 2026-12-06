#!/usr/bin/env node
/**
 * e2e/phase2/s1-main-ffmpeg-checks.mjs —— Phase 2 S1-A1：内置 FFmpeg 目录解析的纯函数断言（不起 Electron）。
 * ---------------------------------------------------------------------------
 * 被测对象：desktop/electron/sidecar-client.ts 的 resolveBundledFfmpegDir({ isPackaged, resourcesPath, env })。
 * 该函数是 resolveSidecarCommand() 决定是否把 WB_BUNDLED_FFMPEG_DIR 写进 sidecar env 的唯一依据。
 *
 * 覆盖：
 *   1. 打包态命中：resourcesPath/ffmpeg/bin 里存在 ffmpeg.exe → 返回该目录。
 *   2. 打包态只有目录、没有 ffmpeg.exe → 仍返回该目录（目录存在即认为内置 FFmpeg 已随包）。
 *   3. 打包态但目录不存在 → 空串。
 *   4. 开发态无内置目录 → 空串。
 *   5. 显式 WB_BUNDLED_FFMPEG_DIR 覆盖：开发态也原样返回。
 *   6. 显式 WB_BUNDLED_FFMPEG_DIR 覆盖打包态命中：环境变量赢。
 *   7. 纯空白的环境变量不算"已显式设置"，打包态仍按内置布局解析。
 *   8. 缺陷 5：resources/ffmpeg/bin 误落成一个**普通文件**时不算命中 → 空串。
 *   9. 反向对照：bin 是真目录、只是里面没有 ffmpeg.exe → 仍返回该目录（既有语义不许被打断）。
 *  10. main.ts 的接线：两种 sidecar 模式都走同一个 env 注入器（源码级，因为 main.ts 依赖 electron 无法直接 import）。
 *
 * 运行：cd desktop && node e2e/phase2/s1-main-ffmpeg-checks.mjs
 * 退出码：0 = 全绿；1 = 有断言失败；2 = 模块没跑起来（编译/加载失败）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const require = createRequire(import.meta.url);

const SIDECAR_SRC = path.join(desktop, "electron", "sidecar-client.ts");
const SIDECAR_JS = path.join(desktop, "dist-electron", "electron", "sidecar-client.js");
const TSC_BIN = path.join(desktop, "node_modules", "typescript", "bin", "tsc");

function ensureCompiled() {
  const needBuild = !fs.existsSync(SIDECAR_JS) || fs.statSync(SIDECAR_JS).mtimeMs < fs.statSync(SIDECAR_SRC).mtimeMs;
  if (!needBuild) return "reused";
  if (!fs.existsSync(TSC_BIN)) throw new Error(`typescript not installed: ${TSC_BIN}`);
  execFileSync(process.execPath, [TSC_BIN, "-p", "tsconfig.electron.json"], { cwd: desktop, stdio: "inherit" });
  if (!fs.existsSync(SIDECAR_JS)) throw new Error(`build produced no ${SIDECAR_JS}`);
  return "rebuilt";
}

const buildMode = ensureCompiled();
const { resolveBundledFfmpegDir } = require(SIDECAR_JS);
if (typeof resolveBundledFfmpegDir !== "function") {
  console.error("FATAL: resolveBundledFfmpegDir is not exported from sidecar-client");
  process.exit(2);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-s1-ffmpeg-"));
const withExe = path.join(root, "packaged-with-exe");
const withExeBin = path.join(withExe, "ffmpeg", "bin");
fs.mkdirSync(withExeBin, { recursive: true });
fs.writeFileSync(path.join(withExeBin, "ffmpeg.exe"), Buffer.alloc(16, 0));

const dirOnly = path.join(root, "packaged-dir-only");
const dirOnlyBin = path.join(dirOnly, "ffmpeg", "bin");
fs.mkdirSync(dirOnlyBin, { recursive: true });

const missing = path.join(root, "packaged-no-ffmpeg");
fs.mkdirSync(missing, { recursive: true });

const explicitDir = path.join(root, "explicit", "bin");
fs.mkdirSync(explicitDir, { recursive: true });

// 缺陷 5 的夹具：resources/ffmpeg/bin 误落成一个**普通文件**（不是目录）。
const binIsFile = path.join(root, "packaged-bin-is-file");
const binIsFilePath = path.join(binIsFile, "ffmpeg", "bin");
fs.mkdirSync(path.dirname(binIsFilePath), { recursive: true });
fs.writeFileSync(binIsFilePath, Buffer.from("not a directory\n"));

// 反向对照的夹具：真的是目录，但里面没有 ffmpeg.exe（既有语义必须保持）。
const realDirNoExe = path.join(root, "packaged-real-dir-no-exe");
const realDirNoExeBin = path.join(realDirNoExe, "ffmpeg", "bin");
fs.mkdirSync(realDirNoExeBin, { recursive: true });

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
}

check("packaged hit: ffmpeg.exe present -> resources/ffmpeg/bin", () => {
  const actual = resolveBundledFfmpegDir({ isPackaged: true, resourcesPath: withExe, env: {} });
  assert.equal(actual, withExeBin);
});

check("packaged hit: dir exists without ffmpeg.exe -> same dir", () => {
  const actual = resolveBundledFfmpegDir({ isPackaged: true, resourcesPath: dirOnly, env: {} });
  assert.equal(actual, dirOnlyBin);
});

check("packaged miss: no resources/ffmpeg/bin -> empty string", () => {
  const actual = resolveBundledFfmpegDir({ isPackaged: true, resourcesPath: missing, env: {} });
  assert.equal(actual, "");
});

check("dev mode: isPackaged=false without bundled dir -> empty string", () => {
  const actual = resolveBundledFfmpegDir({ isPackaged: false, resourcesPath: withExe, env: {} });
  assert.equal(actual, "");
});

check("explicit env wins in dev mode: WB_BUNDLED_FFMPEG_DIR kept verbatim", () => {
  const actual = resolveBundledFfmpegDir({
    isPackaged: false,
    resourcesPath: withExe,
    env: { WB_BUNDLED_FFMPEG_DIR: explicitDir },
  });
  assert.equal(actual, explicitDir);
});

check("explicit env wins in packaged mode: env beats bundled layout", () => {
  const actual = resolveBundledFfmpegDir({
    isPackaged: true,
    resourcesPath: withExe,
    env: { WB_BUNDLED_FFMPEG_DIR: explicitDir },
  });
  assert.equal(actual, explicitDir);
});

check("blank env value is not an explicit setting: falls back to packaged layout", () => {
  const actual = resolveBundledFfmpegDir({
    isPackaged: true,
    resourcesPath: withExe,
    env: { WB_BUNDLED_FFMPEG_DIR: "   " },
  });
  assert.equal(actual, withExeBin);
});

check("packaged miss: resources/ffmpeg/bin is a plain file, not a directory -> empty string", () => {
  assert.ok(fs.statSync(binIsFilePath).isFile(), "fixture must be a plain file");
  const actual = resolveBundledFfmpegDir({ isPackaged: true, resourcesPath: binIsFile, env: {} });
  assert.equal(actual, "");
});

check("reverse control: real bin directory without ffmpeg.exe is still accepted", () => {
  assert.ok(fs.statSync(realDirNoExeBin).isDirectory(), "fixture must be a real directory");
  const actual = resolveBundledFfmpegDir({ isPackaged: true, resourcesPath: realDirNoExe, env: {} });
  assert.equal(actual, realDirNoExeBin);
});

check("main.ts wires WB_BUNDLED_FFMPEG_DIR into both sidecar modes", () => {
  const source = fs.readFileSync(path.join(desktop, "electron", "main.ts"), "utf8");
  assert.ok(
    source.includes("resolveBundledFfmpegDir("),
    "main.ts must call resolveBundledFfmpegDir()",
  );
  assert.ok(
    source.includes("env.WB_BUNDLED_FFMPEG_DIR = bundledFfmpegDir"),
    "main.ts must write WB_BUNDLED_FFMPEG_DIR into the sidecar env",
  );
  // packaged-sidecar 与 python 两个 return 都必须经过同一个注入器，避免只修一半。
  assert.ok(source.includes("const withFfmpegDir ="), "the env injector must be defined once");
  const callSites = source.match(/env: withFfmpegDir\(/g) ?? [];
  assert.equal(
    callSites.length,
    2,
    `both sidecar modes must pass env through the injector; saw ${callSites.length} call sites`,
  );
  assert.ok(
    /mode: "packaged-sidecar" \}/.test(source) && /mode: "python",/.test(source),
    "both packaged-sidecar and python return shapes must still be present",
  );
});

fs.rmSync(root, { recursive: true, force: true });

const failed = results.filter((item) => !item.ok);
console.log(
  JSON.stringify(
    {
      ok: failed.length === 0,
      build: buildMode,
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.length,
      failedNames: failed.map((item) => item.name),
    },
    null,
    2,
  ),
);
process.exit(failed.length === 0 ? 0 : 1);
