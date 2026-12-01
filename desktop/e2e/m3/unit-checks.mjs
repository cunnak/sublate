/**
 * M3 纯函数单测（node 直接跑，不依赖 Electron / 不依赖浏览器）。
 * ---------------------------------------------------------------------------
 * 直接 import 的（.ts，Node 24 type-stripping 可用）：
 *   src/layout/viewport.ts        clampFloatToViewport
 *   shared/path-utils.ts          isWindowsPath / truncatePathMiddle / pathBasename / pathDirname
 *   src/panels/types.ts           PANEL_IDS（给 enforceSinglePopout 当依赖核对）
 *
 * 含 JSX 的 .tsx 不能直接 import。下面三组走「抽取临时副本」：
 *   把源文件里该函数/常量的**逐字切片**拼成 %TEMP% 下的临时 .ts 再 import，
 *   并用 source.indexOf(chunk) === source.lastIndexOf(chunk) 证明这段文本在源文件里
 *   唯一出现、且临时文件内容 === 切片拼接（逐字节回读比对）。
 *   - src/panels/FloatingPanel.tsx        resizeRect / moveRect / FLOAT_MIN_WIDTH / FLOAT_MIN_HEIGHT
 *   - src/panels/NleDeliveryPanel.tsx     orderNleChannels / resolveDefaultChannel / NLE_CHANNEL_ORDER
 *   - src/workspace/WorkbenchShell.tsx    enforceSinglePopout（依赖真 PANEL_IDS）
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-m3-unit-"));

let ok = 0;
let red = 0;
const failures = [];
const notCovered = [];

function check(name, pass, detail) {
  if (pass) {
    ok += 1;
    console.log("[ok] " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
  } else {
    red += 1;
    failures.push({ name, detail });
    console.log("[RED] " + name + " :: " + JSON.stringify(detail === undefined ? null : detail));
  }
  return pass;
}

function equal(name, actual, expected) {
  return check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
}

/** 从源文件里按「声明前缀 + 配对花括号」切出逐字文本。 */
function sliceDeclaration(source, marker, file) {
  const first = source.indexOf(marker);
  if (first < 0) throw new Error("declaration not found in " + file + ": " + marker);
  if (source.indexOf(marker, first + 1) >= 0) throw new Error("declaration appears twice in " + file + ": " + marker);
  const braceStart = source.indexOf("{", first);
  if (braceStart < 0) throw new Error("no body found in " + file + ": " + marker);
  let depth = 0;
  let index = braceStart;
  for (; index < source.length; index += 1) {
    const character = source[index];
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        index += 1;
        break;
      }
    }
  }
  if (depth !== 0) throw new Error("unbalanced braces in " + file + ": " + marker);
  return source.slice(first, index);
}

/** 单行声明（const 这类没有花括号体的）：从 marker 切到行尾。 */
function sliceLineDeclaration(source, marker, file) {
  const first = source.indexOf(marker);
  if (first < 0) throw new Error("declaration not found in " + file + ": " + marker);
  if (source.indexOf(marker, first + 1) >= 0) throw new Error("declaration appears twice in " + file + ": " + marker);
  const lineEnd = source.indexOf("\n", first);
  if (lineEnd < 0) throw new Error("no line end in " + file + ": " + marker);
  return source.slice(first, lineEnd).trimEnd();
}

function makeTempModule(name, chunks, prefix) {
  const file = path.join(tmp, name + ".ts");
  const body = (prefix ? prefix + "\n\n" : "") + chunks.join("\n\n") + "\n";
  fs.writeFileSync(file, body, "utf8");
  const readback = fs.readFileSync(file, "utf8");
  const expected = (prefix ? prefix + "\n\n" : "") + chunks.join("\n\n") + "\n";
  check("副本逐字回读一致：" + name, readback === expected, { bytes: Buffer.byteLength(readback), chunks: chunks.length });
  return file;
}

async function main() {
  // ------------------------------------------------------------ 1. viewport
  const viewportModule = await import(pathToFileURL(path.join(desktop, "src", "layout", "viewport.ts")).href);
  const clamp = viewportModule.clampFloatToViewport;
  const MIN_W = 560;
  const MIN_H = 440;
  equal("clamp 正常矩形原值返回", clamp({ x: 120, y: 96, width: 720, height: 520 }, { width: 1280, height: 800 }, MIN_W, MIN_H), { x: 120, y: 96, width: 720, height: 520 });
  equal("clamp 左上越界收回到 0", clamp({ x: -50, y: -40, width: 720, height: 520 }, { width: 1280, height: 800 }, MIN_W, MIN_H), { x: 0, y: 0, width: 720, height: 520 });
  equal("clamp 右下越界只压到 viewport-64，尺寸不变", clamp({ x: 5000, y: 5000, width: 720, height: 520 }, { width: 1280, height: 800 }, MIN_W, MIN_H), { x: 1216, y: 736, width: 720, height: 520 });
  equal("clamp 宽高小于下限抬到 560x440", clamp({ x: 10, y: 10, width: 100, height: 100 }, { width: 1280, height: 800 }, MIN_W, MIN_H), { x: 10, y: 10, width: 560, height: 440 });
  equal("clamp 宽高大于视口压到视口", clamp({ x: 0, y: 0, width: 5000, height: 5000 }, { width: 1280, height: 800 }, MIN_W, MIN_H), { x: 0, y: 0, width: 1280, height: 800 });
  let zeroViewport = null;
  let zeroThrew = null;
  try {
    zeroViewport = clamp({ x: 0, y: 0, width: 100, height: 100 }, { width: 0, height: 0 }, MIN_W, MIN_H);
  } catch (error) {
    zeroThrew = String(error && error.message ? error.message : error);
  }
  check("clamp 视口 0x0 不抛且返回下限尺寸", zeroThrew === null && zeroViewport.width === MIN_W && zeroViewport.height === MIN_H && zeroViewport.x === 0 && zeroViewport.y === 0, { zeroViewport, zeroThrew });

  // ------------------------------------------------------- 2. FloatingPanel
  const floatingSource = fs.readFileSync(path.join(desktop, "src", "panels", "FloatingPanel.tsx"), "utf8");
  const floatChunks = [
    sliceLineDeclaration(floatingSource, "export const FLOAT_MIN_WIDTH", "FloatingPanel.tsx"),
    sliceLineDeclaration(floatingSource, "export const FLOAT_MIN_HEIGHT", "FloatingPanel.tsx"),
    sliceDeclaration(floatingSource, "export function resizeRect", "FloatingPanel.tsx"),
    sliceDeclaration(floatingSource, "export function moveRect", "FloatingPanel.tsx"),
  ];
  const floatingFile = makeTempModule("floating-panel-extract", floatChunks);
  const floating = await import(pathToFileURL(floatingFile).href);
  equal("FloatingPanel 下限常量与 CSS 口径一致 560x440", [floating.FLOAT_MIN_WIDTH, floating.FLOAT_MIN_HEIGHT], [560, 440]);
  equal("resizeRect e 边右扩", floating.resizeRect({ x: 120, y: 96, width: 720, height: 520 }, "e", 100, 0), { x: 120, y: 96, width: 820, height: 520 });
  equal("resizeRect w 边左扩（x 同步左移）", floating.resizeRect({ x: 120, y: 96, width: 720, height: 520 }, "w", -100, 0), { x: 20, y: 96, width: 820, height: 520 });
  equal("resizeRect n 边上扩（y 同步上移）", floating.resizeRect({ x: 120, y: 96, width: 720, height: 520 }, "n", 0, -50), { x: 120, y: 46, width: 720, height: 570 });
  equal("resizeRect s 边下扩", floating.resizeRect({ x: 120, y: 96, width: 720, height: 520 }, "s", 0, 50), { x: 120, y: 96, width: 720, height: 570 });
  equal("resizeRect se 双向", floating.resizeRect({ x: 120, y: 96, width: 720, height: 520 }, "se", 100, 50), { x: 120, y: 96, width: 820, height: 570 });
  equal("resizeRect nw 双向（x/y 反向）", floating.resizeRect({ x: 120, y: 96, width: 720, height: 520 }, "nw", -100, -50), { x: 20, y: 46, width: 820, height: 570 });
  equal("resizeRect e 边收缩到下限 560", floating.resizeRect({ x: 120, y: 96, width: 720, height: 520 }, "e", -1000, 0), { x: 120, y: 96, width: 560, height: 520 });
  equal("resizeRect w 边收缩到下限且 x 让位", floating.resizeRect({ x: 120, y: 96, width: 720, height: 520 }, "w", 1000, 0), { x: 280, y: 96, width: 560, height: 520 });
  equal("moveRect 只平移不改尺寸", floating.moveRect({ x: 120, y: 96, width: 720, height: 520 }, 30, -20), { x: 150, y: 76, width: 720, height: 520 });

  // ----------------------------------------------------- 3. NleDeliveryPanel
  const nleSource = fs.readFileSync(path.join(desktop, "src", "panels", "NleDeliveryPanel.tsx"), "utf8");
  const nleChunks = [
    sliceLineDeclaration(nleSource, "export const NLE_CHANNEL_ORDER", "NleDeliveryPanel.tsx"),
    sliceDeclaration(nleSource, "export function orderNleChannels", "NleDeliveryPanel.tsx"),
    sliceDeclaration(nleSource, "export function resolveDefaultChannel", "NleDeliveryPanel.tsx"),
  ];
  const nleFile = makeTempModule("nle-delivery-extract", nleChunks);
  const nle = await import(pathToFileURL(nleFile).href);
  const channel = (key) => ({ key, label: key, note: "", ready: true });
  equal("NLE 前端口径常量顺序", Array.from(nle.NLE_CHANNEL_ORDER), ["otio", "bundle", "jianying"]);
  equal("orderNleChannels 把后端的 jianying 在前改成 otio 在前", nle.orderNleChannels([channel("jianying"), channel("otio"), channel("bundle")]).map((item) => item.key), ["otio", "bundle", "jianying"]);
  equal("orderNleChannels 未知通道排最后且保持相对顺序", nle.orderNleChannels([channel("zzz"), channel("jianying"), channel("aaa"), channel("otio")]).map((item) => item.key), ["otio", "jianying", "zzz", "aaa"]);
  equal("orderNleChannels 缺通道时只排存在的", nle.orderNleChannels([channel("jianying"), channel("bundle")]).map((item) => item.key), ["bundle", "jianying"]);
  equal("orderNleChannels 空数组给空数组", nle.orderNleChannels([]).map((item) => item.key), []);
  const nleInput = [channel("jianying"), channel("otio")];
  nle.orderNleChannels(nleInput);
  equal("orderNleChannels 不改动入参数组", nleInput.map((item) => item.key), ["jianying", "otio"]);
  equal("resolveDefaultChannel 空串回落 otio", nle.resolveDefaultChannel(""), "otio");
  equal("resolveDefaultChannel 空白回落 otio", nle.resolveDefaultChannel("   "), "otio");
  equal("resolveDefaultChannel undefined 回落 otio", nle.resolveDefaultChannel(undefined), "otio");
  equal("resolveDefaultChannel 非字符串回落 otio", nle.resolveDefaultChannel(42), "otio");
  equal("resolveDefaultChannel 正常值原样返回", nle.resolveDefaultChannel("jianying"), "jianying");

  // ------------------------------------------------- 4. WorkbenchShell 三态
  const panelTypes = await import(pathToFileURL(path.join(desktop, "src", "panels", "types.ts")).href);
  equal("PANEL_IDS 真源仍是 jobs/history/exportQueue", panelTypes.PANEL_IDS, ["jobs", "history", "exportQueue"]);
  const shellSource = fs.readFileSync(path.join(desktop, "src", "workspace", "WorkbenchShell.tsx"), "utf8");
  const shellChunk = sliceDeclaration(shellSource, "export function enforceSinglePopout", "WorkbenchShell.tsx");
  const typesUrl = pathToFileURL(path.join(desktop, "src", "panels", "types.ts")).href;
  const shellFile = makeTempModule("workbench-shell-extract", [shellChunk], 'import { PANEL_IDS } from "' + typesUrl + '";');
  const shell = await import(pathToFileURL(shellFile).href);
  equal(
    "enforceSinglePopout 两个 popout 只留 keep 指定的那个",
    shell.enforceSinglePopout({ jobs: "popout", history: "popout", exportQueue: "docked" }, "history"),
    { jobs: "docked", history: "popout", exportQueue: "docked" },
  );
  equal(
    "enforceSinglePopout 未指定 keep 时留第一个 popout",
    shell.enforceSinglePopout({ jobs: "popout", history: "popout", exportQueue: "popout" }),
    { jobs: "popout", history: "docked", exportQueue: "docked" },
  );
  equal(
    "enforceSinglePopout 三个 docked 不变",
    shell.enforceSinglePopout({ jobs: "docked", history: "docked", exportQueue: "docked" }),
    { jobs: "docked", history: "docked", exportQueue: "docked" },
  );
  equal(
    "enforceSinglePopout keep 指向非 popout 时保留原有第一个 popout",
    shell.enforceSinglePopout({ jobs: "popout", history: "popout", exportQueue: "docked" }, "exportQueue"),
    { jobs: "popout", history: "docked", exportQueue: "docked" },
  );
  const shellInput = { jobs: "popout", history: "popout", exportQueue: "docked" };
  shell.enforceSinglePopout(shellInput, "jobs");
  equal("enforceSinglePopout 不改动入参对象", shellInput, { jobs: "popout", history: "popout", exportQueue: "docked" });

  // ------------------------------------------------------------- 5. path-utils
  const pathUtils = await import(pathToFileURL(path.join(desktop, "shared", "path-utils.ts")).href);
  check("isWindowsPath 盘符反斜杠", pathUtils.isWindowsPath("C:\\Users\\me\\clip.mp4") === true, pathUtils.isWindowsPath("C:\\Users\\me\\clip.mp4"));
  check("isWindowsPath UNC", pathUtils.isWindowsPath("\\\\server\\share\\clip.mp4") === true, pathUtils.isWindowsPath("\\\\server\\share\\clip.mp4"));
  check("isWindowsPath 相对路径为 false", pathUtils.isWindowsPath("media\\clip.mp4") === false, pathUtils.isWindowsPath("media\\clip.mp4"));
  check("isWindowsPath POSIX 为 false", pathUtils.isWindowsPath("/home/me/clip.mp4") === false, pathUtils.isWindowsPath("/home/me/clip.mp4"));
  equal("truncatePathMiddle 短路径原样返回", pathUtils.truncatePathMiddle("C:\\Users\\me\\clip.mp4", 64), "C:\\Users\\me\\clip.mp4");
  const longPath = "C:\\Users\\me\\Videos\\2026\\project-a\\render\\final\\episode-07\\clip-with-a-long-name.mp4";
  const truncated = pathUtils.truncatePathMiddle(longPath, 32);
  check(
    "truncatePathMiddle 超长路径中间省略且首尾保留",
    truncated.length <= 32 && truncated.indexOf("…") >= 0 && truncated.startsWith("C:\\") && truncated.endsWith(pathUtils.pathBasename(longPath)),
    { truncated, length: truncated.length, limit: 32, tailKept: truncated.endsWith(pathUtils.pathBasename(longPath)) },
  );
  const floorTruncated = pathUtils.truncatePathMiddle(longPath, 5);
  check("truncatePathMiddle maxLen 下限 12", floorTruncated.length <= 12 && floorTruncated.indexOf("…") >= 0, { floorTruncated, length: floorTruncated.length });
  equal("pathBasename Windows", pathUtils.pathBasename("C:\\Users\\me\\clip.mp4"), "clip.mp4");
  equal("pathBasename POSIX", pathUtils.pathBasename("/home/me/clip.mp4"), "clip.mp4");
  equal("pathBasename 末尾分隔符被忽略", pathUtils.pathBasename("C:\\Users\\me\\"), "me");
  equal("pathDirname Windows", pathUtils.pathDirname("C:\\Users\\me\\clip.mp4"), "C:\\Users\\me");
  equal("pathDirname POSIX", pathUtils.pathDirname("/home/me/clip.mp4"), "/home/me");
  equal("pathDirname 盘符根", pathUtils.pathDirname("C:\\clip.mp4"), "C:\\");
  equal("pathDirname POSIX 根", pathUtils.pathDirname("/clip.mp4"), "/");
  equal("pathDirname 无父级给空串", pathUtils.pathDirname("clip.mp4"), "");

  notCovered.push("GlobalPanelHost / FloatingPanel 的 React 组件渲染：含 JSX，node 无法 import；由 e2e/m3/run.mjs 的 C 组（三态）与 B 组（9 Tab 尺寸）覆盖。");
  notCovered.push("readViewport：依赖 window，node 下只有 0 尺寸分支；由 run.mjs 的 F 组视口断言覆盖。");
  notCovered.push("PopoutWindowManager / clampBoundsToWorkArea（electron/platform/bounds.ts，需要 electron 运行时）：由 run.mjs 的 C 组副窗用例覆盖。");

  console.log("");
  console.log("未覆盖：");
  for (const line of notCovered) console.log("  - " + line);
  console.log("");
  if (failures.length) {
    console.log("失败项：");
    for (const entry of failures) console.log("  - " + entry.name + " :: " + JSON.stringify(entry.detail));
  }
  console.log("ok=" + ok + " red=" + red);
  process.exitCode = red ? 1 : 0;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
