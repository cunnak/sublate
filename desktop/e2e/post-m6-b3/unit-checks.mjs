#!/usr/bin/env node
/**
 * e2e/post-m6-b3/unit-checks.mjs —— 批次 3 纯函数单测 + 静态契约检查（不起 Electron）。
 * ---------------------------------------------------------------------------
 * 覆盖（PostM6-B3-ds-kickoff.md §2 B3-3 第 1 条）：
 *   1. video-player-logic.ts：代理优先/原片兜底、活跃字幕半开区间、试看片段停边界、
 *      时间码格式、倍速夹逼、library.get 源路径提取、时长兜底；
 *   2. shell-ipc.ts allowMediaPathsFromRpc：app.info/app.bootstrap 放行 media_root +
 *      cache_root；library.get/clip.candidates/subtitle.get/media.proxy.status 放行
 *      合法绝对路径；相对路径/空值/未列出方法一律不放行；
 *   3. 静态契约：SubtitlePage 与 ClipPage 都渲染 <VideoPlayer>；TimelinePanel 保留
 *      具体波形错误与 timeline-waveform-retry 重试按钮；新增 TSX 零裸中文、零原生
 *      <select>；timeline.css 零硬编码颜色；check_css_classes.mjs 真实仓库 missing=0。
 *
 * 打包沿用 M4/M5/M6/B1/B2 的做法：vite 把 TSX/TS 里导出的纯函数打成 ESM，产物落本目录
 * .out，跑完清理。shell-ipc.ts 顶部 import electron，本目录的 .electron-stub.ts 只提供
 * 导入期安全的空实现（alias 只作用于本次打包，不改产品代码）。
 *
 * 退出码：0 = 全绿；1 = 有红；2 = 模块加载/环境失败。
 * 唯一写者：qa-e2e-verifier。只读产品源码，不修改任何产品文件。
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const evidenceDir = path.join(desktop, "tests", "evidence", "PostM6-B3");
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

/* ===================================================================== *
 * 打包：video-player-logic + shell-ipc -> ESM（electron 用本地 stub）
 * ===================================================================== */
const ENTRY_SOURCE = [
  'export * as logic from "../../src/components/video-player-logic.ts";',
  'export * as shell from "../../electron/shell-ipc.ts";',
].join("\n");

async function bundleLogic() {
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
        alias: [{ find: /^electron$/, replacement: path.join(here, ".electron-stub.ts") }],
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
 * 1. video-player-logic 纯函数
 * ===================================================================== */
function runPlaybackMedia(logic) {
  const resolve = logic.resolvePlaybackMedia;
  const proxyReady = { status: "ready", progress: 100, proxy_path: "C:\\cache\\proxies\\p1.mp4" };
  const both = resolve({ sourcePath: "C:\\media\\src.mp4", proxyStatus: proxyReady });
  eq(both.activeKind, "proxy", "proxy preferred");
  eq(both.activePath, "C:\\cache\\proxies\\p1.mp4", "proxy path");
  eq(both.sourcePath, "C:\\media\\src.mp4", "source retained");
  eq([both.canSwitchSource, both.canSwitchProxy], [true, true], "both switchable");
  eq([both.canGenerateProxy, both.proxyPercent], [false, 100], "ready no generate");

  const preferSource = resolve({ sourcePath: "C:\\media\\src.mp4", proxyStatus: proxyReady, preferProxy: false });
  eq([preferSource.activeKind, preferSource.activePath], ["source", "C:\\media\\src.mp4"], "manual source");

  const building = resolve({ sourcePath: "C:\\media\\src.mp4", proxyStatus: { status: "building", progress: 42 } });
  eq([building.activeKind, building.proxyState, building.proxyPercent], ["source", "building", 42], "building fallback");
  eq(building.canGenerateProxy, false, "building cannot retrigger");

  const proxyOnly = resolve({ sourcePath: "", proxyStatus: proxyReady });
  eq([proxyOnly.activeKind, proxyOnly.activePath], ["proxy", "C:\\cache\\proxies\\p1.mp4"], "proxy fallback when source missing");

  const sourceOnly = resolve({ sourcePath: "C:\\media\\src.mp4", proxyStatus: null });
  eq([sourceOnly.activeKind, sourceOnly.canGenerateProxy], ["source", true], "source only can generate");

  const empty = resolve({ sourcePath: "   ", proxyStatus: { status: "ready", proxy_path: "" } });
  eq([empty.activeKind, empty.activePath, empty.sourcePath, empty.proxyPath], ["none", "", "", ""], "empty everything");

  const dirty = resolve({ sourcePath: " C:\\media\\src.mp4 ", proxyStatus: { status: "exploded", progress: 250 } });
  eq([dirty.activeKind, dirty.proxyState, dirty.proxyPercent], ["source", "none", 100], "dirty status normalized + percent clamp");
  eq(dirty.sourcePath, "C:\\media\\src.mp4", "trim path");

  const negative = resolve({ sourcePath: "C:\\media\\src.mp4", proxyStatus: { status: "ready", progress: -9, proxy_path: "C:\\cache\\p.mp4" } });
  eq(negative.proxyPercent, 0, "negative percent clamp");

  return { detail: { cases: 8, both, preferSource, building, proxyOnly, sourceOnly, empty, dirty } };
}

function runActiveSubtitle(logic) {
  const find = logic.findActiveSubtitle;
  const segments = [
    { id: "s1", startMs: 0, endMs: 2000, text: "第一句" },
    { id: "s2", startMs: 2000, endMs: 4000, text: "第二句" },
    { id: "s3", startMs: 4000, endMs: 6000, text: "第三句" },
  ];
  eq(find(segments, 0)?.id, "s1", "left edge inclusive");
  eq(find(segments, 1999)?.id, "s1", "before boundary");
  eq(find(segments, 2000)?.id, "s2", "half-open boundary belongs to next");
  eq(find(segments, 3999)?.id, "s2", "still second");
  eq(find(segments, 4000)?.id, "s3", "third start");
  eq(find(segments, 6000)?.id, "s3", "last segment right edge inclusive");
  eq(find(segments, -1), null, "negative time");
  eq(find(segments, 6001), null, "past last end");
  eq(find(segments, Number.NaN), null, "NaN time");
  eq(find([], 0), null, "empty segments");
  const overlap = [
    { id: "a", startMs: 0, endMs: 5000 },
    { id: "b", startMs: 1000, endMs: 2000 },
  ];
  eq(find(overlap, 1500)?.id, "a", "overlap returns first");
  const broken = [{ id: "bad", startMs: Number.NaN, endMs: 10 }, ...segments];
  eq(find(broken, 100)?.id, "s1", "invalid row skipped");
  eq(logic.findActiveSegment, logic.findActiveSubtitle, "legacy alias points to same function");
  return { detail: { count: segments.length, lastEdge: 6000 } };
}

function runSegmentStop(logic) {
  const stop = logic.shouldStopAtSegmentEnd;
  const range = { startMs: 3000, endMs: 5500 };
  eq(stop(5479, range), false, "before end - 20ms");
  eq(stop(5480, range), true, "exact tolerance boundary");
  eq(stop(5500, range), true, "at end");
  eq(stop(9000, range), true, "past end");
  eq(stop(0, range), false, "before start");
  eq(stop(1000, null), false, "null range");
  eq(stop(1000, { startMs: 2000, endMs: 2000 }), false, "zero length range");
  eq(stop(999, { startMs: 1000, endMs: 2000 }), false, "custom tolerance still not reached");
  eq(stop(1000, range, 0), false, "no tolerance 1000ms");
  eq(stop(5500, range, 500), true, "500ms tolerance");
  return { detail: { toleranceDefault: 20 } };
}

function runTimecode(logic) {
  const f = logic.formatPlayerTimecode;
  eq(f(0), "00:00:00.000", "zero");
  eq(f(1), "00:00:00.001", "one ms");
  eq(f(999), "00:00:00.999", "999 ms");
  eq(f(1000), "00:00:01.000", "one second");
  eq(f(59999), "00:00:59.999", "59.999");
  eq(f(60000), "00:01:00.000", "one minute");
  eq(f(3661234), "01:01:01.234", "hour rollover");
  eq(f(-5), "00:00:00.000", "negative clamp");
  eq(f(Number.NaN), "00:00:00.000", "NaN clamp");
  eq(f(3600000), "01:00:00.000", "one hour");
  return { detail: { fixedWidth: f(3661234).length } };
}

function runRate(logic) {
  const clamp = logic.clampPlaybackRate;
  eq(logic.PLAYBACK_RATES, [0.5, 0.75, 1, 1.25, 1.5, 2], "rate table");
  eq(clamp(0.1), 0.5, "below min");
  eq(clamp(0.6), 0.5, "0.6 rounds to 0.5");
  eq(clamp(0.7), 0.75, "0.7 rounds to 0.75");
  eq(clamp(1), 1, "exact 1");
  eq(clamp(1.1), 1, "1.1 rounds to 1");
  eq(clamp(1.4), 1.5, "1.4 rounds to 1.5");
  eq(clamp(2.9), 2, "above max");
  eq(clamp(Number.NaN), 1, "NaN -> 1");
  eq(clamp(Number.POSITIVE_INFINITY), 1, "Infinity -> 1");
  return { detail: { rates: logic.PLAYBACK_RATES } };
}

function runExtract(logic) {
  const extract = logic.extractLibrarySourcePath;
  eq(extract({ project: { assets: [{ kind: "thumb", path: "C:\\x\\thumb.png" }, { kind: "source", path: "C:\\x\\source.mp4" }], source_path: "C:\\x\\fallback.mp4" } }), "C:\\x\\source.mp4", "source asset wins");
  eq(extract({ assets: [{ kind: "source", path: "C:\\y\\s.mp4" }] }), "C:\\y\\s.mp4", "bare project payload");
  eq(extract({ project: { assets: [], source_path: "C:\\z\\f.mp4" } }), "C:\\z\\f.mp4", "fallback source_path");
  eq(extract({ project: { assets: [{ kind: "source", path: "relative.mp4" }] } }), "relative.mp4", "extractor is path-shape agnostic; whitelist enforces absolute");
  eq(extract(null), "", "null payload");
  eq(extract({}), "", "empty payload");
  const duration = logic.resolvePlaybackDuration;
  eq(duration(6000, 12000), 6000, "video duration wins");
  eq(duration(0, 12000), 12000, "fallback used");
  eq(duration(Number.NaN, 12000), 12000, "NaN fallback");
  eq(duration(0, 0), 0, "both zero");
  return { detail: { extractCases: 6, durationCases: 4 } };
}

/* ===================================================================== *
 * 2. shell-ipc allowMediaPathsFromRpc
 * ===================================================================== */
function makeMediaRecorder() {
  const roots = [];
  const files = [];
  return {
    roots,
    files,
    addRoot(value) {
      roots.push(value);
    },
    allowFile(value) {
      files.push(value);
    },
  };
}

function runAllowMedia(shell) {
  const allow = shell.allowMediaPathsFromRpc;
  ok(typeof allow === "function", "allowMediaPathsFromRpc must be exported");

  let media = makeMediaRecorder();
  allow(media, "app.info", { media_root: "C:\\media", cache_root: "C:\\cache", config_path: "C:\\cfg.yaml" });
  eq(media.roots, ["C:\\media", "C:\\cache"], "app.info roots");
  eq(media.files, [], "app.info does not allow files");

  media = makeMediaRecorder();
  allow(media, "app.bootstrap", { info: { media_root: "C:\\media2", cache_root: "C:\\cache2" } });
  eq(media.roots, ["C:\\media2", "C:\\cache2"], "app.bootstrap roots");

  media = makeMediaRecorder();
  allow(media, "app.info", { media_root: "relative\\media", cache_root: "", other: 3 });
  eq(media.roots, [], "relative/empty roots rejected");

  media = makeMediaRecorder();
  allow(media, "library.get", {
    project: {
      source_path: "C:\\proj\\source.mp4",
      assets: [
        { kind: "source", path: "C:\\proj\\source.mp4" },
        { kind: "proxy", path: "C:\\cache\\proxies\\p.mp4" },
        { kind: "thumb", path: "relative\\thumb.png" },
        { kind: "audio", path: "" },
        null,
        "junk",
      ],
    },
  });
  eq(media.files, ["C:\\proj\\source.mp4", "C:\\proj\\source.mp4", "C:\\cache\\proxies\\p.mp4"], "library.get allows every absolute asset + source_path");
  eq(media.roots, [], "library.get does not touch roots");

  media = makeMediaRecorder();
  allow(media, "clip.candidates", { source_path: "C:\\clips\\source.mp4" });
  eq(media.files, ["C:\\clips\\source.mp4"], "clip.candidates source_path");

  media = makeMediaRecorder();
  allow(media, "subtitle.get", { source_path: "C:\\subs\\source.mp4", duration_ms: 6000 });
  eq(media.files, ["C:\\subs\\source.mp4"], "subtitle.get source_path");

  media = makeMediaRecorder();
  allow(media, "media.proxy.status", { status: "ready", proxy_path: "C:\\cache\\proxies\\p.mp4", source_path: "C:\\src\\source.mp4" });
  eq(media.files, ["C:\\cache\\proxies\\p.mp4", "C:\\src\\source.mp4"], "media.proxy.status allows proxy + source");

  media = makeMediaRecorder();
  allow(media, "media.proxy.status", { status: "ready", proxy_path: "relative\\p.mp4", source_path: "" });
  eq(media.files, [], "media.proxy.status rejects relative/empty");

  media = makeMediaRecorder();
  allow(media, "library.list", { items: [{ path: "C:\\leak\\x.mp4" }], source_path: "C:\\leak\\y.mp4" });
  eq([media.roots, media.files], [[], []], "unlisted method untouched");

  media = makeMediaRecorder();
  allow(media, "app.info", null);
  allow(null, "app.info", { media_root: "C:\\x" });
  allow(media, "app.info", "not-an-object");
  eq([media.roots, media.files], [[], []], "null/primitive payloads are safe");

  return { detail: { methodsCovered: ["app.info", "app.bootstrap", "library.get", "clip.candidates", "subtitle.get", "media.proxy.status"] } };
}

/* ===================================================================== *
 * 3. 静态契约
 * ===================================================================== */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => "\n".repeat((m.match(/\n/g) || []).length))
    .replace(/\/\/[^\n]*/g, "");
}

function cjkHits(files) {
  const hits = [];
  for (const relative of files) {
    const code = stripComments(readSource(relative));
    code.split("\n").forEach((line, index) => {
      if (/[\u4e00-\u9fff]/.test(line)) hits.push({ file: relative, line: index + 1, text: line.trim().slice(0, 180) });
    });
  }
  return hits;
}

function runStaticContracts() {
  const subtitle = readSource("src/pages/SubtitlePage.tsx");
  const clip = readSource("src/pages/ClipPage.tsx");
  const clipTree = readSource("src/pages/clip/ChapterTreeList.tsx");
  const timeline = readSource("src/panels/TimelinePanel.tsx");
  const player = readSource("src/components/VideoPlayer.tsx");
  const logic = readSource("src/components/video-player-logic.ts");
  const expected = {
    "subtitle-player": ["<VideoPlayer", "subtitleText={activeSegment?.text ?? \"\"}", "onTimeUpdate={setCurrentMs}", "testId=\"subtitle-video\""],
    // Batch C · C5：字幕台骨架同样换成 wb-vb + subtitle-workspace testId。
    "subtitle-rows": ["wb-vb", "data-testid=\"subtitle-workspace\"", "data-testid=\"subtitle-seek-row\"", "data-active={activeSegment?.id === segment.id ? \"true\" : undefined}"],
    "clip-player": ["<VideoPlayer", "segmentRange={endMs > startMs ?", "seekRequest={seekRequest}", "testId=\"clip-video\""],
    // Batch C · C5：切片台骨架已换成 wb-vb，候选列表迁到 clip/ChapterTreeList.tsx。
    "clip-layout": ["wb-vb", "data-testid=\"clip-workspace\"", "data-testid=\"clip-timeline-section\""],
    "clip-candidates": ["data-testid=\"clip-candidates\""],
    "timeline-error": ["data-testid=\"timeline-waveform-error\"", "data-testid=\"timeline-waveform-retry\"", "\"timeline.waveform.errorDetail\"", "loadPeaks(true)", "audio.peaks"],
    "player-contract": ["data-testid=\"wb-video-el\"", "data-testid=\"wb-video-subtitle-overlay\"", "data-testid=\"wb-player-preview-segment\"", "data-testid=\"wb-player-seek\"", "wb:player-time", "wb:timeline-seek"],
  };
  const sources = { "subtitle-player": subtitle, "subtitle-rows": subtitle, "clip-player": clip, "clip-layout": clip, "clip-candidates": clipTree, "timeline-error": timeline, "player-contract": player };
  const missing = [];
  for (const [key, tokens] of Object.entries(expected)) {
    for (const token of tokens) if (!sources[key].includes(token)) missing.push(key + " :: " + token);
  }
  if (missing.length) throw new Error("missing static tokens: " + JSON.stringify(missing));

  const cjk = cjkHits([
    "src/components/VideoPlayer.tsx",
    "src/components/video-player-logic.ts",
    "src/pages/SubtitlePage.tsx",
    "src/pages/ClipPage.tsx",
    "src/panels/TimelinePanel.tsx",
  ]);
  eq(cjk, [], "new TSX bare Chinese hits");

  const selectHits = ["src/components/VideoPlayer.tsx", "src/components/video-player-logic.ts", "src/pages/SubtitlePage.tsx", "src/pages/ClipPage.tsx", "src/panels/TimelinePanel.tsx"]
    .filter((file) => /<select[\s>]/.test(readSource(file)));
  eq(selectHits, [], "native <select> hits");

  const timelineCss = stripComments(readSource("src/styles/timeline.css"));
  const colorHits = [...timelineCss.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g)].map((m) => m[0]);
  eq(colorHits, [], "timeline.css hardcoded colors");

  return { detail: { tokenGroups: Object.keys(expected).length, cjkFiles: 5, nativeSelects: 0, cssColorHits: 0 } };
}

function runCssGate() {
  const script = path.join(here, "check_css_classes.mjs");
  const result = spawnSync(process.execPath, [script, "--root", desktop], { cwd: desktop, encoding: "utf8", timeout: 120000 });
  const output = String(result.stdout || "") + String(result.stderr || "");
  if (result.status !== 0) throw new Error("check_css_classes exit " + result.status + " :: " + output.slice(0, 500));
  ok(/missing=0/.test(output), "check_css_classes must print missing=0 :: " + output.slice(0, 300));
  return { detail: { exit: result.status, tail: output.split("\n").filter(Boolean).slice(-2).join(" | ") } };
}

/* ===================================================================== *
 * main
 * ===================================================================== */
async function main() {
  const startedAt = new Date().toISOString();
  console.log("[info] node " + process.version + " | desktop=" + desktop);
  let exitCode = 0;
  try {
    const href = await bundleLogic();
    console.log("[bundle] " + href);
    const logic = await import(href);
    await check("1-player-logic", "resolvePlaybackMedia：代理优先/原片兜底/脏值收敛", () => runPlaybackMedia(logic.logic));
    await check("1-player-logic", "findActiveSubtitle：半开区间与末段右端", () => runActiveSubtitle(logic.logic));
    await check("1-player-logic", "shouldStopAtSegmentEnd：20ms 停边界", () => runSegmentStop(logic.logic));
    await check("1-player-logic", "formatPlayerTimecode：定宽 HH:MM:SS.mmm", () => runTimecode(logic.logic));
    await check("1-player-logic", "clampPlaybackRate：六档夹逼", () => runRate(logic.logic));
    await check("1-player-logic", "extractLibrarySourcePath + resolvePlaybackDuration", () => runExtract(logic.logic));
    await check("2-shell-ipc", "allowMediaPathsFromRpc：合法路径放行/相对空值拒绝", () => runAllowMedia(logic.shell));
    await check("3-static", "Subtitle/Clip 渲染 VideoPlayer + Timeline 波形错误重试契约", () => runStaticContracts());
    await check("4-css-gate", "check_css_classes 真实仓库 missing=0", () => runCssGate());
  } catch (error) {
    console.error("[fatal] " + String(error && error.stack ? error.stack : error));
    exitCode = 2;
  }
  try {
    fs.rmSync(path.join(here, ".out"), { recursive: true, force: true });
  } catch {
    /* 清理失败不影响判据 */
  }
  const failed = checks.filter((entry) => !entry.pass);
  if (exitCode === 0) exitCode = failed.length === 0 ? 0 : 1;
  const record = {
    generated_at: startedAt,
    verdict: exitCode === 0 ? "PASS" : exitCode === 1 ? "FAIL" : "ENV_FAIL",
    exit_code: exitCode,
    total: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
  };
  fs.writeFileSync(path.join(evidenceDir, "unit-checks.json"), JSON.stringify(record, null, 2) + "\n", "utf8");
  console.log("");
  console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  console.log("[b3-unit] VERDICT " + record.verdict + " -> " + path.join(evidenceDir, "unit-checks.json"));
  process.exitCode = exitCode;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
