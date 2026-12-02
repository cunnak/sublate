#!/usr/bin/env node
/**
 * e2e/post-m6-hotfix/unit-checks.mjs —— D17.3 热修的纯函数单测 + 静态契约检查（不起 Electron）。
 * ---------------------------------------------------------------------------
 * 覆盖（对应决策档 D17.3 的第 1/3/5/6 条）：
 *   1. `shell-ipc.ts`
 *      - `isInternalSidecarMethod`：拦 `app.shutdown` 与 `sidecar.*`，放行普通 RPC；
 *      - `buildOpenDialogOptions`：dir / file / files / audio / subtitle 五种 kind
 *        （外加未知 kind 回落到 dir）；
 *      - `executeFsPick`：选目录（必须调 `registerPickedDir`）、多选文件（`|` 拼接 +
 *        `paths` 数组 + 逐条 `allowFile`）、单选、取消返回空；
 *      - 静态契约：`wb:rpc` 先过内部方法闸、`fs.pick` 分支在 `sidecar.request(method)`
 *        之前返回（即不再把 `fs.pick` 转发给 sidecar）。
 *   2. `DropZone.tsx` 的 `wb:global-drop` 分发链路：`GlobalDropLayer` 广播一次，
 *      带 `onFiles` 的区域只被通知一次（不重复触发）；stage 不匹配不打扰；解绑即静音。
 *      **这条只测事件总线这一层**——「同一次拖放不会在 `DropZone` 的 `onDrop` 上再
 *      触发一遍」靠的是捕获阶段 `preventDefault + stopPropagation`，脚本用静态契约
 *      钉住那句（真 DOM 的事件传播在无浏览器的 Node 里造不出可信模型）。
 *   3. 三页与文案契约：`capture.pick.dir === "选择本地目录"`、多选 `files`、`subtitle`，
 *      以及 `resolvePickedPaths` 的 `paths` 优先 / `|` 兜底 / 去重 / 空取消。
 *
 * 打包沿用 M4/M5/M6/B1/B2/B3 的做法：vite 把 TS/TSX 里导出的纯函数打成 ESM，产物落
 * 本目录 .out，跑完清理。`shell-ipc.ts` 顶部 import electron，这里复用
 * `../post-m6-b3/.electron-stub.ts`（已含 dialog）做 alias，不改产品代码。
 *
 * 退出码：0 = 全绿；1 = 有红；2 = 模块加载/环境失败。
 * 只读产品源码，不修改任何产品文件。
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const evidenceDir = path.join(desktop, "tests", "evidence", "PostM6-Hotfix");
fs.mkdirSync(evidenceDir, { recursive: true });

const checks = [];

async function check(group, name, fn) {
  let pass = false;
  let detail;
  try {
    const result = await fn();
    if (result === undefined || result === true) pass = true;
    else if (result && typeof result === "object") pass = result.ok === undefined ? true : Boolean(result.ok);
    else pass = Boolean(result);
    detail = result && typeof result === "object" ? result.detail : undefined;
  } catch (error) {
    pass = false;
    detail = "threw: " + String(error && error.stack ? error.stack.split("\n").slice(0, 4).join(" | ") : error);
  }
  checks.push({ group, name, pass, detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
  return pass;
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error((label || "value") + " expected " + b + " got " + a);
  return true;
}

function ok(condition, message) {
  if (!condition) throw new Error(message || "assertion failed");
  return true;
}

function readSource(relative) {
  return fs.readFileSync(path.join(desktop, relative), "utf8");
}

function stripComments(text) {
  const withoutBlock = text.replace(/\/\*[\s\S]*?\*\//g, (m) => "\n".repeat((m.match(/\n/g) || []).length));
  return withoutBlock.replace(/^[ \t]*\/\/[^\n]*$/gm, "");
}

/* ===================================================================== *
 * 打包：shell-ipc + DropZone + pick-result -> ESM
 * ===================================================================== */
const ENTRY_SOURCE = [
  'export * as shell from "../../electron/shell-ipc.ts";',
  'export * as drop from "../../src/components/DropZone.tsx";',
  'export * as pick from "../../src/system/pick-result.ts";',
  'export * as summaryDrop from "../../src/pages/summary-drop.ts";',
].join("\n");

async function bundleModules() {
  const { build } = await import("vite");
  const outDir = path.join(here, ".out");
  const entryPath = path.join(here, ".entry.ts");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.writeFileSync(entryPath, ENTRY_SOURCE, "utf8");
  try {
    await build({
      configFile: false,
      logLevel: "silent",
      root: desktop,
      resolve: {
        alias: [{ find: /^electron$/, replacement: path.join(desktop, "e2e", "post-m6-b3", ".electron-stub.ts") }],
      },
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        target: "es2022",
        lib: { entry: entryPath, formats: ["es"], fileName: () => "logic.mjs" },
        rollupOptions: {
          external: [/^node:/, "react", "react-dom", "react/jsx-runtime", "lucide-react", /^@radix-ui\//, /^dockview/],
        },
      },
    });
  } finally {
    fs.rmSync(entryPath, { force: true });
  }
  return pathToFileURL(path.join(outDir, "logic.mjs")).href;
}

/* ===================================================================== *
 * 1. shell-ipc：内部方法闸 + 对话框参数 + executeFsPick
 * ===================================================================== */
function runInternalMethodGate(shell) {
  const gate = shell.isInternalSidecarMethod;
  eq(gate("app.shutdown"), true, "app.shutdown 被拦");
  eq(gate("sidecar.register_picked_dir"), true, "sidecar.register_picked_dir 被拦");
  eq(gate("sidecar.anything"), true, "sidecar.* 前缀被拦");
  eq(gate("app.info"), false, "app.info 放行");
  eq(gate("fs.pick"), false, "fs.pick 放行（它由主进程自己处理）");
  eq(gate("merge.start"), false, "业务 RPC 放行");
  eq(gate("sidecars.not-a-real-thing"), false, "只有 'sidecar.' 带点前缀才拦");
  eq(gate(""), false, "空方法名不拦（由后端报错）");
  return { detail: { cases: 8 } };
}

function runDialogOptions(shell) {
  const dir = shell.buildOpenDialogOptions();
  eq(dir.properties, ["openDirectory"], "缺省即选目录");
  eq(shell.buildOpenDialogOptions("dir").properties, ["openDirectory"], "显式 dir");
  eq(shell.buildOpenDialogOptions("DIR").properties, ["openDirectory"], "kind 大小写归一");

  const files = shell.buildOpenDialogOptions("files");
  eq(files.properties, ["openFile", "multiSelections"], "files 多选");
  ok(Array.isArray(files.filters) && files.filters.length >= 2, "files 至少两档过滤器");
  const videoExts = files.filters[0].extensions;
  ok(videoExts.includes("mp4") && videoExts.includes("mkv"), "files 过滤含常见视频");
  ok(videoExts.includes("mp3") && videoExts.includes("wav"), "files 过滤含常见音频");
  eq(files.filters[files.filters.length - 1].extensions, ["*"], "files 末档全部文件");

  const audio = shell.buildOpenDialogOptions("audio");
  eq(audio.properties, ["openFile"], "audio 单选");
  ok(audio.filters[0].extensions.includes("flac") && audio.filters[0].extensions.includes("m4a"), "audio 过滤含音频格式");
  eq(audio.filters[audio.filters.length - 1].extensions, ["*"], "audio 末档全部文件");

  const subtitle = shell.buildOpenDialogOptions("subtitle");
  eq(subtitle.properties, ["openFile"], "subtitle 单选");
  const subExts = subtitle.filters[0].extensions;
  eq(subExts.slice().sort(), ["ass", "srt", "ssa", "vtt"], "subtitle 过滤 srt/ass/ssa/vtt");
  eq(subtitle.filters[subtitle.filters.length - 1].extensions, ["*"], "subtitle 末档全部文件");

  const file = shell.buildOpenDialogOptions("file");
  eq(file.properties, ["openFile"], "file 单选");
  eq(file.filters, undefined, "file 不带过滤器");

  eq(shell.buildOpenDialogOptions("video").properties, ["openDirectory"], "未知 kind 回落 dir");

  return {
    detail: {
      kinds: 5,
      filesProperties: files.properties,
      subtitleExtensions: subExts,
    },
  };
}

async function runExecuteFsPick(shell) {
  const calls = { dialog: [], registered: [], allowed: [] };
  const makeDeps = (result) => ({
    showOpenDialog: async (options) => {
      calls.dialog.push(options);
      return result;
    },
    registerPickedDir: async (dir) => {
      calls.registered.push(dir);
    },
    allowFile: (file) => {
      calls.allowed.push(file);
    },
  });
  const dirPath = "C:\\Users\\someone\\Videos\\out";
  const fileA = "C:\\media\\a.mp4";
  const fileB = "C:\\media\\b.mkv";
  const fileC = "C:\\media\\c.mp3";

  // 选目录：必须登记
  const dirResult = await shell.executeFsPick({ kind: "dir" }, makeDeps({ canceled: false, filePaths: [dirPath] }));
  eq(dirResult, { path: dirPath, paths: [dirPath] }, "dir 返回值");
  eq(calls.dialog[0].properties, ["openDirectory"], "dir 走 openDirectory");
  eq(calls.registered, [dirPath], "dir 必须 registerPickedDir 一次");
  eq(calls.allowed, [], "dir 不放行媒体文件");

  // 多选文件：| 拼接 + paths 数组 + 逐条放行
  calls.dialog.length = 0;
  calls.registered.length = 0;
  calls.allowed.length = 0;
  const filesResult = await shell.executeFsPick(
    { kind: "files" },
    makeDeps({ canceled: false, filePaths: [fileA, fileB, fileC] }),
  );
  eq(filesResult.path, [fileA, fileB, fileC].join("|"), "files 用 | 拼接 path");
  eq(filesResult.paths, [fileA, fileB, fileC], "files 给 paths 数组");
  eq(calls.allowed, [fileA, fileB, fileC], "files 逐条 allowFile");
  eq(calls.registered, [], "files 不登记目录");
  eq(calls.dialog[0].properties, ["openFile", "multiSelections"], "files 走多选");

  // 单选三兄弟
  for (const kind of ["file", "audio", "subtitle"]) {
    calls.dialog.length = 0;
    calls.registered.length = 0;
    calls.allowed.length = 0;
    const single = await shell.executeFsPick({ kind }, makeDeps({ canceled: false, filePaths: [fileA] }));
    eq(single, { path: fileA, paths: [fileA] }, kind + " 返回值");
    eq(calls.allowed, [fileA], kind + " 只放行第一条");
    eq(calls.registered, [], kind + " 不登记目录");
  }

  // 取消 / 空数组
  calls.dialog.length = 0;
  const canceled = await shell.executeFsPick({ kind: "files" }, makeDeps({ canceled: true, filePaths: [fileA] }));
  eq(canceled, { path: "", paths: [] }, "取消返回空");
  const empty = await shell.executeFsPick({ kind: "dir" }, makeDeps({ canceled: false, filePaths: [] }));
  eq(empty, { path: "", paths: [] }, "空数组返回空");

  // 缺省 params 当 dir
  const noParams = await shell.executeFsPick(undefined, makeDeps({ canceled: false, filePaths: [dirPath] }));
  eq(noParams.path, dirPath, "缺参按 dir 处理");

  return { detail: { dirRegistered: 1, filesAllowed: 3 } };
}

function runFsPickWiringContract() {
  const source = stripComments(readSource("electron/shell-ipc.ts"));
  ok(source.includes("isInternalSidecarMethod"), "wb:rpc 里有内部方法闸");
  ok(source.includes("forbidden internal sidecar method"), "命中内部方法就抛 forbidden");
  const gateAt = source.indexOf("isInternalSidecarMethod(method)");
  const forwardAt = source.indexOf("await sidecar.request(method, params)");
  const pickAt = source.indexOf('method === "fs.pick"');
  ok(gateAt > 0 && pickAt > 0 && forwardAt > 0, "三处锚点都要在（闸 / fs.pick 分支 / 转发）");
  ok(gateAt < forwardAt, "内部方法闸必须挡在转发之前");
  ok(pickAt < forwardAt, "fs.pick 分支必须在通用转发之前 —— 不再把 fs.pick 发给 sidecar");
  ok(source.includes("dialog.showOpenDialog"), "真弹系统对话框");
  ok(source.includes('"sidecar.register_picked_dir"'), "选目录后经传输层登记");
  ok(source.includes("allowFile"), "多选文件进 wb-media 白名单");
  return { detail: { order: { gate: gateAt, pick: pickAt, forward: forwardAt } } };
}

/* ===================================================================== *
 * 2. wb:global-drop 分发链路
 * ===================================================================== */
function makeFakeWindow() {
  const listeners = new Map();
  const win = {
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      const set = listeners.get(type);
      if (set) set.delete(handler);
    },
    dispatchEvent(event) {
      const set = listeners.get(event.type);
      if (!set) return true;
      for (const handler of [...set]) handler(event);
      return true;
    },
    listenerCount(type) {
      const set = listeners.get(type);
      return set ? set.size : 0;
    },
  };
  return win;
}

function runGlobalDropFanout(drop) {
  ok(typeof drop.dispatchGlobalDrop === "function", "dispatchGlobalDrop 导出");
  ok(typeof drop.subscribeGlobalDrop === "function", "subscribeGlobalDrop 导出");
  eq(drop.WB_GLOBAL_DROP_EVENT, "wb:global-drop", "事件名固定");

  const previousWindow = globalThis.window;
  const fakeWindow = makeFakeWindow();
  globalThis.window = fakeWindow;
  try {
    const handled = {
      stage: "capture",
      filtered: { accepted: [], rejected: [] },
      rows: [],
      raw: { files: [], rejected: [] },
    };
    const seenByCapture = [];
    const seenByMerge = [];
    const offCapture = drop.subscribeGlobalDrop("capture", (item) => seenByCapture.push(item));
    const offMerge = drop.subscribeGlobalDrop("merge", (item) => seenByMerge.push(item));
    eq(fakeWindow.listenerCount("wb:global-drop"), 2, "两个订阅者各挂一次监听");

    // 整窗层自己的 onFiles 回调（同一次拖放里它也会被调一次）+ 广播。
    let layerCalls = 0;
    const layerOnFiles = () => {
      layerCalls += 1;
    };
    layerOnFiles(handled);
    drop.dispatchGlobalDrop(handled);

    eq(layerCalls, 1, "整窗层自己只处理一次");
    eq(seenByCapture.length, 1, "带 onFiles 的 DropZone 只收到一次（不重复触发）");
    eq(seenByCapture[0], handled, "转发的是同一个 DropHandled");
    eq(seenByMerge.length, 0, "stage 不匹配的区域不被通知");

    // 再来一次拖放：各自再收一次（广播不吞事件）
    drop.dispatchGlobalDrop(handled);
    eq(seenByCapture.length, 2, "第二次拖放照样送达");
    eq(seenByMerge.length, 0, "stage 不匹配依旧静音");

    // 解绑之后静音
    offCapture();
    offMerge();
    eq(fakeWindow.listenerCount("wb:global-drop"), 0, "解绑后不留监听");
    drop.dispatchGlobalDrop(handled);
    eq(seenByCapture.length, 2, "解绑后不再收到");

    // 没有 detail 的裸事件不能炸
    fakeWindow.dispatchEvent(new CustomEvent(drop.WB_GLOBAL_DROP_EVENT));
    return { detail: { deliveries: 2, stageFiltered: true } };
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
}

function runGlobalDropWiringContract() {
  const source = stripComments(readSource("src/components/DropZone.tsx"));
  ok(source.includes('window.addEventListener("drop", onDrop, true)'), "整窗接管走捕获阶段");
  const enterHandlerAt = source.indexOf("const onDragEnter = (event: DragEvent)");
  const overHandlerAt = source.indexOf("const onDragOver = (event: DragEvent)");
  const leaveHandlerAt = source.indexOf("const onDragLeave = (event: DragEvent)");
  const dropHandlerAt = source.indexOf("const onDrop = (event: DragEvent)");
  ok(enterHandlerAt > 0 && overHandlerAt > enterHandlerAt && leaveHandlerAt > overHandlerAt && dropHandlerAt > leaveHandlerAt, "整窗四路拖拽处理器都在");
  ok(source.slice(enterHandlerAt, overHandlerAt).includes("event.stopPropagation()"), "onDragEnter 捕获停播，防止内层 DropZone 叠遮罩");
  ok(source.slice(overHandlerAt, leaveHandlerAt).includes("event.stopPropagation()"), "onDragOver 捕获停播，防止内层 DropZone 卡 hovering");
  ok(source.slice(leaveHandlerAt, dropHandlerAt).includes("event.stopPropagation()"), "onDragLeave 捕获停播，与 dragenter 成对");
  const stopAt = source.indexOf("event.stopPropagation()", dropHandlerAt);
  ok(stopAt > dropHandlerAt, "捕获阶段 stopPropagation —— 页面里的 DropZone.onDrop 不会重复触发");
  ok(source.includes('window.addEventListener("dragend", resetHover, true)'), "dragend 兜底清遮罩");
  ok(source.includes('window.addEventListener("blur", resetHover)'), "blur 兜底清遮罩");
  ok(
    source.includes("onFilesRef.current?.(handled)") && source.includes("dispatchGlobalDrop(handled)"),
    "整窗层处理完就广播",
  );
  ok(source.includes("subscribeGlobalDrop(stage"), "带 onFiles 的 DropZone 订阅该事件");
  ok(source.includes("if (!hasOnFiles) return undefined;"), "没有 onFiles 就不订阅");
  // 独立挂载的 DropZone 仍保留自有 onDrop（不依赖整窗层）
  ok(source.includes("onDrop={intake.handleDrop}"), "DropZone 自有 onDrop 仍在");
  return { detail: { captureListeners: 4 } };
}

/* ===================================================================== *
 * 3. pick-result 拆解 + 三页契约 + 文案
 * ===================================================================== */
function runResolvePickedPaths(pick) {
  const resolve = pick.resolvePickedPaths;
  eq(resolve({ path: "C:\\a.mp4|C:\\b.mp4", paths: ["C:\\a.mp4", "C:\\b.mp4"] }), ["C:\\a.mp4", "C:\\b.mp4"], "paths 优先");
  eq(resolve({ path: "C:\\a.mp4|C:\\b.mp4" }), ["C:\\a.mp4", "C:\\b.mp4"], "旧返回按 | 兜底");
  eq(resolve({ path: " C:\\a.mp4 | C:\\a.mp4 | C:\\b.mp4 " }), ["C:\\a.mp4", "C:\\b.mp4"], "trim + 去重");
  eq(resolve({ path: "", paths: [] }), [], "取消为空");
  eq(resolve({}), [], "没有字段为空");
  eq(resolve(null), [], "null 安全");
  eq(resolve("garbage"), [], "字符串入参安全");
  eq(resolve({ paths: ["C:\\a.mp4", 42, ""] }), ["C:\\a.mp4"], "非字符串项丢弃");
  return { detail: { cases: 8 } };
}

function runPageContracts() {
  const capture = stripComments(readSource("src/pages/CapturePage.tsx"));
  const merge = stripComments(readSource("src/pages/MergePage.tsx"));
  const summary = stripComments(readSource("src/pages/SummaryPage.tsx"));
  const contract = stripComments(readSource("shared/ipc-contract.ts"));

  ok(capture.includes('callRawRpc("fs.pick", { kind })'), "CapturePage 由 pickPaths 统一取 kind");
  ok(capture.includes('pickPaths("files")'), "「选择本地文件」走后端多选");
  ok(capture.includes('pickPaths("dir")'), "「选择本地目录」仍走 dir");
  ok(capture.includes("resolvePickedPaths"), "CapturePage 复用拆解逻辑");
  const onDropAt = capture.indexOf("const onDrop = (handled: DropHandled)");
  ok(onDropAt > 0, "CapturePage 存在 onDrop");
  ok(capture.slice(onDropAt, onDropAt + 420).includes('setTab("local")'), "在链接采集页拖入本地文件后自动切到本地导入页");
  ok(merge.includes('callRawRpc("fs.pick", { kind: "files" })'), "MergePage 多选加入合并源");
  ok(merge.includes('callRawRpc("fs.pick", { kind: "dir" })'), "MergePage 输出目录仍走 dir");
  ok(summary.includes('callRawRpc("fs.pick", { kind: "subtitle" })'), "SummaryPage 轻量总结选字幕");
  ok(contract.includes("{ path: string; paths?: string[] }"), "契约里 fs.pick 的 result 已向后兼容扩展");

  for (const [name, source] of [["CapturePage", capture], ["MergePage", merge], ["SummaryPage", summary]]) {
    ok(!/<select[\s>]/.test(source), name + " 不许出现原生 <select>");
  }
  return { detail: { pages: 3 } };
}

function runI18nContract() {
  const dict = fs.readFileSync(path.join(desktop, "src", "i18n", "zh-CN.ts"), "utf8");
  ok(dict.includes('"capture.pick.dir": "选择本地目录"'), "capture.pick.dir = 选择本地目录");
  ok(!dict.includes('"capture.pick.dir": "选择输出目录"'), "旧的「选择输出目录」已撤");
  ok(/"capture\.pick\.multi": "[^"]*\{count\}/.test(dict), "多选提示带 {count}");
  ok(dict.includes('"merge.drop.added"'), "合并页复用已有多选提示");

  // 新增/改动 TSX 的可见文本必须走 t()：剥掉注释后不应再有裸中文。
  const offenders = [];
  for (const rel of [
    "src/components/DropZone.tsx",
    "src/pages/CapturePage.tsx",
    "src/pages/MergePage.tsx",
    "src/pages/SummaryPage.tsx",
    "src/system/pick-result.ts",
  ]) {
    const code = stripComments(readSource(rel));
    const hits = code.match(/[\u4e00-\u9fff]+/g) || [];
    if (hits.length) offenders.push(rel + " :: " + hits.slice(0, 3).join(","));
  }
  ok(offenders.length === 0, "裸中文字面量：" + JSON.stringify(offenders));
  return { detail: { dictKeysChecked: 4, offenders: 0 } };
}

/* ===================================================================== *
 * 4. 总结台拖入本地字幕：模式/子视图切换 + prepare 参数
 * ===================================================================== */

function runSummaryDropRouting(summaryDrop) {
  const next = summaryDrop.nextPendingSummaryDrop;
  const consumed = summaryDrop.isPendingSummaryDropConsumed;
  const build = summaryDrop.buildLightPrepareParams;

  const handled = (accepted, rejected) => ({
    stage: "summary",
    filtered: { accepted, skipped: [], rejected: rejected || [] },
    rows: [],
    raw: {},
  });

  eq(next(handled([{ path: "C:\\a.srt", name: "a.srt", kind: "subtitle", size: 1 }]), 1),
    { path: "C:\\a.srt", name: "a.srt", seq: 1 }, "首条本地字幕 -> 待处理请求");
  eq(next(handled([{ path: "C:\\a.srt", name: "a.srt" }]), 7).seq, 7, "seq 原样透传");

  eq(next(handled([]), 1), null, "accepted 为空 -> null（不切模式）");
  eq(next(handled([], [{ path: "C:\\a.mp4", name: "a.mp4", reason: "stage" }]), 1), null,
    "只有被拒文件 -> null（不切模式）");
  eq(next(handled([{ path: "   ", name: "a.srt" }]), 1), null, "空白路径 -> null");
  eq(next(handled([{ name: "a.srt" }]), 1), null, "缺 path 字段 -> null");

  eq(consumed(null, 0), true, "没有待处理项 = 已消费");
  eq(consumed({ path: "C:\\a.srt", name: "a.srt", seq: 3 }, 0), false, "新 seq 未消费");
  eq(consumed({ path: "C:\\a.srt", name: "a.srt", seq: 3 }, 3), true, "同 seq 已消费（不重复发 prepare）");
  eq(consumed({ path: "C:\\a.srt", name: "a.srt", seq: 4 }, 3), false, "更大的 seq 是新请求");
  eq(consumed({ path: "C:\\a.srt", name: "a.srt", seq: 2 }, 3), true, "更小的 seq 不再触发");

  eq(build({ url: "https://b/x", lang: "zh", path: "C:\\a.srt" }), { path: "C:\\a.srt" },
    "本地字幕只发 path（残留 url 会顶替标题）");
  eq(Object.keys(build({ url: "https://b/x", lang: "zh", path: "C:\\a.srt" })), ["path"], "键集只有 path");
  eq(build({ url: "  https://b/x  ", lang: " zh " }), { url: "https://b/x", lang: "zh" }, "链接路径 trim 后照发");
  eq(build({ url: "  ", lang: "  ", path: "  " }), {}, "全空 -> 空参数");
  eq(build({ path: "C:\\a.ass", url: "" }), { path: "C:\\a.ass" }, "无链接时同样只发 path");
  return { detail: { cases: 15 } };
}

function runSummaryDropWiringContract() {
  const summary = stripComments(readSource("src/pages/SummaryPage.tsx"));

  const mounts = summary.split('stage="summary"').length - 1;
  eq(mounts, 1, 'SummaryPage 全文件只有一个 stage="summary" 接收区');

  const pageAt = summary.indexOf("export function SummaryPage()");
  const projectAt = summary.indexOf("function ProjectSummary(");
  const mountAt = summary.indexOf('stage="summary"');
  ok(pageAt > 0 && projectAt > pageAt && mountAt > pageAt && mountAt < projectAt,
    "接收区挂在 SummaryPage 上（ProjectSummary/LightSummary 之外），两种模式下都常驻");

  const lightAt = summary.indexOf("function LightSummary(");
  ok(lightAt > projectAt, "LightSummary 在 ProjectSummary 之后");
  ok(!summary.slice(lightAt).includes("<DropZone"), "LightSummary 内部不再挂 DropZone");

  const between = summary.slice(mountAt, projectAt);
  ok(between.includes('mode === "light"'), "接收区同时包住 light 分支");
  ok(between.includes("<ProjectSummary"), "接收区同时包住 project 分支");

  const handlerAt = summary.indexOf("const onSummaryDrop = (handled: DropHandled)");
  ok(handlerAt > 0, "SummaryPage 有 onSummaryDrop");
  const handler = summary.slice(handlerAt, handlerAt + 520);
  ok(handler.includes("nextPendingSummaryDrop(handled"), "回调复用纯逻辑取首条");
  const guardAt = handler.indexOf("if (!next) return;");
  const setModeAt = handler.indexOf('setMode("light")');
  ok(guardAt > 0 && setModeAt > guardAt, "先判空再切模式（被拒文件不弹走用户）");

  const consumeAt = summary.indexOf("isPendingSummaryDropConsumed(pendingDrop");
  ok(consumeAt > 0, "LightSummary 用 seq 判重消费");
  const consume = summary.slice(consumeAt, consumeAt + 900);
  ok(consume.includes('setLightView("draft")'), "消费时切回抽取视图（发布视图下拖入不再卡住）");
  ok(consume.includes("preparePayload(dropped.path)"), "消费时准备这条本地字幕");
  ok(consume.includes("onConsumePendingDrop(dropped.seq)"), "消费后立刻清空待处理项");

  const prepareAt = summary.indexOf("const preparePayload = async (path?: string)");
  ok(prepareAt > 0, "preparePayload 仍在");
  const prepare = summary.slice(prepareAt, prepareAt + 360);
  ok(prepare.includes("buildLightPrepareParams("), "prepare 参数走 buildLightPrepareParams");
  ok(!prepare.includes("params.url ="), "不再手动塞 url");

  // 请求代际：run() 必须发/核票，且五类写回都走 applyIfLatest
  const runAt = summary.indexOf("const run = async (task: (request: LightRequest) => Promise<string>)");
  ok(runAt > 0, "run 接收请求票");
  const runBody = summary.slice(runAt, runAt + 700);
  ok(runBody.includes("beginLightRequest(requestSeq.current)"), "run 起手领票");
  ok(runBody.includes("requestSeq.current = request.seq"), "领到票立刻记为最新代际");
  ok(runBody.includes("applyIfLatest(request, requestSeq.current, next, setMessage)"), "message 走代际守卫");
  ok(runBody.includes("applyIfLatest(request, requestSeq.current, resolveUnknownError(caught), setError)"),
    "error 走代际守卫");
  ok(runBody.includes("applyIfLatest(request, requestSeq.current, false, setBusy)"),
    "busy 复位走代际守卫（慢请求不许提前清零）");
  ok(!/\n\s*setBusy\(false\);/.test(runBody), "run 里不再有裸 setBusy(false)");
  ok(!/\n\s*setMessage\(await task\(\)\);/.test(runBody), "run 里不再有裸 setMessage(await task())");

  ok(summary.includes("applyIfLatest(request, requestSeq.current, probed, setProbe)"), "probe 写回走守卫");

  // 本地字幕接管：消费拖放与点选两条路径都要清旧 B 站态，取消选文件不许清
  const takeoverAt = summary.indexOf("const takeLocalSubtitle = (request: LightRequest)");
  ok(takeoverAt > 0, "有 takeLocalSubtitle");
  const takeover = summary.slice(takeoverAt, takeoverAt + 420);
  ok(takeover.includes("localSubtitleTakeover()"), "接管复用纯逻辑");
  ok(takeover.includes("setProbe(takeover.probe)"), "接管清 probe");
  ok(takeover.includes("setTrack(takeover.track)"), "接管清 track");
  ok(takeover.includes("setPrepared(null)"), "接管清 prepared");

  const pickAt = summary.indexOf("const pickSubtitle = (): void =>");
  ok(pickAt > 0, "pickSubtitle 仍在");
  const pick = summary.slice(pickAt, pickAt + 640);
  const cancelAt = pick.indexOf("if (!path) return t(\"summary.light.pick.canceled\");");
  const takeAt = pick.indexOf("takeLocalSubtitle(request)");
  ok(cancelAt > 0, "取消选文件有独立分支");
  ok(takeAt > cancelAt, "先判取消再接管（取消不动旧状态）");
  ok(pick.includes("applyIfLatest(request, requestSeq.current, payload, setPrepared)"), "选中的字幕走代际守卫");

  const consumeTakeAt = consume.indexOf("takeLocalSubtitle(request)");
  ok(consumeTakeAt > 0, "拖入消费时也接管（清掉旧解析卡片）");
  ok(consume.includes("applyIfLatest(request, requestSeq.current, payload, setPrepared)"),
    "拖入的结果写回走代际守卫");

  return { detail: { summaryDropMounts: mounts } };
}

/* ===================================================================== *
 * 5. 轻量总结请求代际：慢请求晚到不许覆盖最新结果
 * ===================================================================== */

function runLightRequestGuard(summaryDrop) {
  const begin = summaryDrop.beginLightRequest;
  const isLatest = summaryDrop.isLatestLightRequest;
  const apply = summaryDrop.applyIfLatest;
  const takeover = summaryDrop.localSubtitleTakeover;

  // 连拖两次：a.srt 慢、b.srt 快
  const slow = begin(0);
  eq(slow.seq, 1, "第一次请求领到 seq=1");
  let latest = slow.seq;
  const fast = begin(latest);
  latest = fast.seq;
  eq(fast.seq, 2, "第二次请求领到 seq=2");
  ok(fast.seq > slow.seq, "代际号严格递增");

  // 快请求先回：写回被接受
  const written = [];
  eq(apply(fast, latest, { title: "b" }, (value) => written.push(["prepared", value.title])), true,
    "最新请求的结果写回被接受");
  eq(written, [["prepared", "b"]], "prepared 落成 b.srt 的结果");

  // 慢请求后到：四类写回全部必须被拒
  eq(apply(slow, latest, { title: "a" }, (value) => written.push(["prepared", value.title])), false,
    "慢请求晚到不许覆盖 prepared");
  eq(apply(slow, latest, { title: "a" }, (value) => written.push(["probe", value.title])), false,
    "慢请求晚到不许覆盖 probe");
  eq(apply(slow, latest, "已准备：a.srt", (value) => written.push(["message", value])), false,
    "慢请求晚到不许覆盖 message");
  eq(apply(slow, latest, "boom", (value) => written.push(["error", value])), false,
    "慢请求晚到不许覆盖 error");
  eq(apply(slow, latest, false, (value) => written.push(["busy", value])), false,
    "慢请求 finally 不许把 busy 提前清零");
  eq(written, [["prepared", "b"]], "被拒的写回一个都没落地");

  // 最新请求自己的 finally 才能清 busy
  eq(apply(fast, latest, false, (value) => written.push(["busy", value])), true,
    "最新请求自己可以清 busy");
  eq(written[written.length - 1], ["busy", false], "busy 由最新请求清零");

  // 票的判等语义
  eq(isLatest({ seq: 2 }, 2), true, "票号等于最新代际号 = 最新");
  eq(isLatest({ seq: 1 }, 2), false, "更小的票号 = 过期");
  eq(isLatest({ seq: 3 }, 2), false, "更大的票号不该出现（只能等于）");

  // 本地字幕接管必须清掉旧 B 站解析态
  eq(takeover(), { prepared: null, probe: null, track: "" },
    "本地字幕接管清 prepared/probe/track（否则上下两张卡片自相矛盾）");
  return { detail: { cases: 12 } };
}


/* ===================================================================== *
 * 主流程
 * ===================================================================== */
let logic;
try {
  const href = await bundleModules();
  logic = await import(href);
} catch (error) {
  console.error("[ENV] bundle/load failed: " + String(error && error.stack ? error.stack : error));
  fs.rmSync(path.join(here, ".out"), { recursive: true, force: true });
  process.exit(2);
}

if (!logic.shell || !logic.drop || !logic.pick || !logic.summaryDrop) {
  console.error("[ENV] 打包产物缺少导出：shell / drop / pick / summaryDrop");
  fs.rmSync(path.join(here, ".out"), { recursive: true, force: true });
  process.exit(2);
}

await check("1-shell-ipc", "isInternalSidecarMethod 拦 sidecar.* 与 app.shutdown、放行普通 RPC", () => runInternalMethodGate(logic.shell));
await check("1-shell-ipc", "buildOpenDialogOptions 五种 kind（dir/file/files/audio/subtitle）", () => runDialogOptions(logic.shell));
await check("1-shell-ipc", "executeFsPick 选目录/多选/单选/取消", () => runExecuteFsPick(logic.shell));
await check("1-shell-ipc", "wb:rpc 静态契约：内部闸在前、fs.pick 不再转发 sidecar", () => runFsPickWiringContract());
await check("2-dropzone", "wb:global-drop：广播一次只送达一次、stage 过滤、解绑静音", () => runGlobalDropFanout(logic.drop));
await check("2-dropzone", "DropZone/GlobalDropLayer 静态契约：捕获停播 + 订阅 + 自有 onDrop 兼容", () => runGlobalDropWiringContract());
await check("3-pages", "resolvePickedPaths：paths 优先 / | 兜底 / 去重 / 取消", () => runResolvePickedPaths(logic.pick));
await check("3-pages", "Capture/Merge/Summary 三页 kind 与契约扩展", () => runPageContracts());
await check("3-pages", "zh-CN 文案与零裸中文", () => runI18nContract());
await check("4-summary-drop", "拖入本地字幕：切模式/切子视图/seq 判重/prepare 只发 path", () => runSummaryDropRouting(logic.summaryDrop));
await check("4-summary-drop", "SummaryPage 静态契约：唯一接收区在父组件、LightSummary 内不再挂", () => runSummaryDropWiringContract());
await check("5-light-guard", "慢请求晚到不许覆盖最新结果、本地字幕接管清旧解析态", () => runLightRequestGuard(logic.summaryDrop));

const passed = checks.filter((item) => item.pass).length;
const failed = checks.length - passed;
const summary = {
  generatedAt: new Date().toISOString(),
  scope: "post-m6-hotfix / D17.3",
  total: checks.length,
  passed,
  failed,
  checks,
};
fs.writeFileSync(path.join(evidenceDir, "unit-checks.json"), JSON.stringify(summary, null, 2), "utf8");

for (const item of checks.filter((entry) => !entry.pass)) {
  console.log("[red] " + item.group + " :: " + item.name + " :: " + String(item.detail));
}
console.log("[post-m6-hotfix] checks=" + checks.length + " ok=" + passed + " red=" + failed);
console.log("POST_M6_HOTFIX_VERDICT " + (failed === 0 ? "PASS" : "FAIL"));
fs.rmSync(path.join(here, ".out"), { recursive: true, force: true });
process.exit(failed === 0 ? 0 : 1);
