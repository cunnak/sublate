/**
 * parity-b2/unit-checks.mjs —— 字幕台闭环 + 双入口转录的纯逻辑与契约判据。
 *
 * 运行：cd desktop && node e2e/parity-b2/unit-checks.mjs
 *
 * 四组：
 *   A  纯逻辑：src/pages/subtitle-logic.ts 的每个导出函数都有一条**行为**断言
 *      （不是「函数存在」）。
 *   B  契约：ipc-contract.ts 里 19 个 RPC 键都在，且每块都有 params 与 result。
 *   C  subtitle.rollback 的参数名必须是 id —— 那一块里不许出现 project_id。
 *   D  静态扫描：两个文件的**非注释代码行**零中文、零硬编码颜色。
 *
 * 判据为什么这么写：
 *   - A 组走真实打包产物（vite 打成 ESM 再 import），不抄一份实现来断言自己；
 *   - B/C 组读源码文本，因为 RpcMap 是纯类型、运行期不存在，唯一可测的形状就是
 *     源码本身；
 *   - D 组必须**先剥注释再扫**，否则实现层解释「为什么这里没有文案」的那段中文
 *     会被判成违规（注释可以有，代码行不行）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const evidenceDir = path.join(here, "evidence");

const BS = String.fromCharCode(92);
const NLCH = String.fromCharCode(10);
const BT = String.fromCharCode(96);
const DQ = String.fromCharCode(34);

const checks = [];

function check(group, name, fn) {
  const entry = { group, name, pass: false, detail: "" };
  try {
    const result = fn();
    if (result === undefined || result === true) {
      entry.pass = true;
    } else if (result && typeof result === "object") {
      entry.pass = result.ok === true;
      entry.detail = typeof result.detail === "string" ? result.detail : "";
    } else {
      entry.detail = "unexpected return value";
    }
  } catch (err) {
    entry.pass = false;
    entry.detail = String(err && err.message ? err.message : err);
  }
  checks.push(entry);
}

function ok(condition, message) {
  if (!condition) throw new Error(message);
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(label + ": expected " + b + ", got " + a);
}

function readSource(relative) {
  return fs.readFileSync(path.join(desktop, relative), "utf8");
}

/** 剥注释，返回与原始行号对齐的代码行数组（第 0 项 = 第 1 行）。 */
function stripCommentsToCodeLines(source) {
  const out = [];
  let current = "";
  let i = 0;
  let state = "code";
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === NLCH) {
      out.push(current);
      current = "";
      if (state === "line") state = "code";
      i += 1;
      continue;
    }
    if (state === "line") {
      current += " ";
      i += 1;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        current += "  ";
        i += 2;
        state = "code";
        continue;
      }
      current += " ";
      i += 1;
      continue;
    }
    if (state === "sq" || state === "dq" || state === "tpl") {
      const quote = state === "sq" ? "'" : state === "dq" ? DQ : BT;
      if (ch === BS) {
        current += ch + (next === undefined ? "" : next);
        i += 2;
        continue;
      }
      if (ch === quote) state = "code";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      state = "line";
      current += "  ";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "block";
      current += "  ";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "sq";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === DQ) {
      state = "dq";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === BT) {
      state = "tpl";
      current += ch;
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  out.push(current);
  return out;
}

const ENTRY_SOURCE = 'export * as subtitleLogic from "../../src/pages/subtitle-logic.ts";' + NLCH;

async function bundleLogic() {
  const entryPath = path.join(here, ".entry.ts");
  const outDir = path.join(here, ".out");
  fs.writeFileSync(entryPath, ENTRY_SOURCE, "utf8");
  try {
    const vite = await import("vite");
    await vite.build({
      configFile: false,
      logLevel: "silent",
      root: desktop,
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        target: "es2022",
        lib: {
          entry: entryPath,
          formats: ["es"],
          fileName: () => "logic.mjs",
        },
        rollupOptions: {
          external: [/^node:/, "react", "react-dom", "react/jsx-runtime", "lucide-react", /^@radix-ui/],
        },
      },
    });
  } finally {
    fs.rmSync(entryPath, { force: true });
  }
  return pathToFileURL(path.join(outDir, "logic.mjs")).href;
}

const CONTRACT_KEYS = [
  "subtitle.get",
  "subtitle.save",
  "subtitle.op",
  "subtitle.split",
  "subtitle.split.apply",
  "subtitle.split.dismiss",
  "subtitle.optimize",
  "subtitle.optimize.apply",
  "subtitle.optimize.dismiss",
  "subtitle.rollback",
  "subtitle.translate",
  "subtitle.translation",
  "subtitle.translation.apply",
  "subtitle.export",
  "transcribe.start",
  "transcribe.models",
  "transcribe.languages",
  "subtitle.reveal_export",
  "style.list",
];

/**
 * 取某个 RPC 键的源码块：从它的那一行开始，按花括号深度收尾。
 *
 * 不能用「行尾是 };」判断——多行 params 自己的 } 也长那样，会在 params 结束处
 * 就截断，result 那一行永远读不到（这正是第一版把 9 条合法条目判红的原因）。
 */
function rpcBlock(codeLines, key) {
  const needle = '"' + key + '":';
  const start = codeLines.findIndex((line) => line.includes(needle));
  if (start < 0) return null;
  const block = [];
  let depth = 0;
  let opened = false;
  for (let i = start; i < codeLines.length; i += 1) {
    const line = codeLines[i];
    block.push(line);
    for (const ch of line) {
      if (ch === "{") {
        depth += 1;
        opened = true;
      } else if (ch === "}") {
        depth -= 1;
      }
    }
    if (opened && depth <= 0) break;
  }
  return block.join(NLCH);
}

async function runLogicChecks(logic) {
  const seg = (id, startMs, endMs, text, extra) =>
    Object.assign({ id, start_ms: startMs, end_ms: endMs, text }, extra || {});

  check("A", "toEditableSegment keeps unknown fields and maps snake_case timing", () => {
    const editable = logic.toEditableSegment(
      seg("s1", 0, 1500, "hi", { words: [{ w: "h", s: 0 }], key: "k1" }),
    );
    eq(editable.id, "s1", "id");
    eq(editable.startMs, 0, "startMs");
    eq(editable.endMs, 1500, "endMs");
    eq(editable.text, "hi", "text");
    eq(Array.isArray(editable.raw.words), true, "raw.words preserved");
    eq(editable.raw.key, "k1", "raw.key preserved");
    const camel = logic.toEditableSegment({ id: "s2", startMs: 5, endMs: 9, text: "x" });
    eq([camel.startMs, camel.endMs], [5, 9], "camelCase fallback");
    const blank = logic.toEditableSegment(null);
    eq([blank.id, blank.startMs, blank.endMs, blank.text], ["", 0, 0, ""], "null input");
  });

  check("A", "serializeSegment round-trips an edit without dropping words", () => {
    const source = seg("s1", 0, 1500, "hi", { words: [{ w: "h" }] });
    const editable = logic.toEditableSegment(source);
    editable.text = "hi there";
    editable.endMs = 1800;
    const out = logic.serializeSegment(editable);
    eq(out.text, "hi there", "text written back");
    eq(out.end_ms, 1800, "end_ms written back");
    eq(out.words, [{ w: "h" }], "words survive the round trip");
    eq(out.id, "s1", "id written back");
    const noId = logic.serializeSegment({ id: "", startMs: 0, endMs: 1, text: "t", raw: {} });
    eq("id" in noId, false, "empty id is not written (backend backfills s1..sN)");
  });

  check("A", "resolveMergePair merges the full-array neighbour, not the filtered one", () => {
    const rows = [
      logic.toEditableSegment(seg("s1", 0, 1000, "a", { words: [{ w: "a" }] })),
      logic.toEditableSegment(seg("s2", 1200, 2000, "b", { words: [{ w: "b" }] })),
      logic.toEditableSegment(seg("s3", 3000, 4000, "c")),
    ];
    const first = logic.resolveMergePair(rows, 0);
    eq(first.ok, true, "index 0 merges");
    eq(first.merged.text, "a b", "texts joined with a space");
    eq(first.merged.endMs, 2000, "endMs is the max of the pair");
    eq(first.merged.id, "s1", "merged keeps the first id");
    eq(first.merged.raw.words, [{ w: "a" }, { w: "b" }], "words concatenated");
    const second = logic.resolveMergePair(rows, 1);
    eq(second.merged.text, "b c", "index 1 pairs rows[1] with rows[2]");
    const last = logic.resolveMergePair(rows, 2);
    eq(last.ok, false, "last row has no neighbour");
    eq(last.reason, "index.out_of_range", "reason key");
    eq(logic.resolveMergePair(rows, -1).ok, false, "negative index rejected");
  });

  check("A", "parseSubtitleQc normalizes the backend issue shape", () => {
    const parsed = logic.parseSubtitleQc([
      { kind: "overlap", level: "error", segment_ids: ["s1", "s2"], message: "m1" },
      { kind: "too_long", segment_ids: ["s3"] },
    ]);
    eq(parsed.length, 2, "issue count");
    eq(parsed[0].segmentIds, ["s1", "s2"], "segment_ids becomes segmentIds");
    eq(parsed[0].level, "error", "level kept");
    eq(parsed[1].level, "warn", "missing level defaults to warn");
    eq(parsed[1].message, "", "missing message defaults to empty");
    eq(logic.parseSubtitleQc(null), [], "null payload yields no issues");
    eq(logic.parseSubtitleQc({ issues: [{ kind: "empty", level: "info" }] }).length, 1,
      "wrapped issues object is accepted");
  });

  check("A", "resolveSplitAtMs clamps to the segment and survives inverted input", () => {
    eq(logic.resolveSplitAtMs(0, 1000, 500, 100), 500, "inside the window");
    eq(logic.resolveSplitAtMs(0, 1000, 0, 100), 100, "clamped up to start + gap");
    eq(logic.resolveSplitAtMs(0, 1000, 2000, 100), 900, "clamped down to end - gap");
    eq(logic.resolveSplitAtMs(0, 100, 50, 100), 50, "too short for two gaps falls back to the midpoint");
    eq(logic.resolveSplitAtMs(1000, 0, 300, 100), 300, "inverted bounds are normalized");
  });

  check("A", "validateExportRequest blocks the payloads the backend would reject", () => {
    const empty = logic.validateExportRequest({ formats: [] });
    eq(empty.ok, false, "empty formats is rejected");
    eq(empty.problems.includes("formats.empty"), true, "formats.empty reported");
    const fine = logic.validateExportRequest({ formats: ["srt"], mode: "none" });
    eq(fine.ok, true, "a legal request passes");
    eq(fine.problems, [], "no problems");
    // height: 0 是后端的「跟随源视频高度」，soft/hard 都合法（service.py 的
    // subtitle_export 从不校验 height）。早先这里断言 hard 必须给高度，等于把
    // 产品默认值拦成了错误。
    const hard = logic.validateExportRequest({ formats: ["srt"], mode: "hard", height: 0 });
    eq(hard.ok, true, "hard mode accepts height 0 (follow the source video)");
    eq(hard.problems.includes("height.required"), false, "height is not required");
    const negative = logic.validateExportRequest({ formats: ["srt"], mode: "hard", height: -1 });
    eq(negative.ok, false, "a negative height is rejected");
    eq(negative.problems.includes("height.negative"), true, "height.negative reported");
    const badMode = logic.validateExportRequest({ formats: ["srt"], mode: "bogus" });
    eq(badMode.problems.includes("mode.invalid"), true, "unknown mode reported");
    const badFormat = logic.validateExportRequest({ formats: ["mkv"] });
    eq(badFormat.problems.includes("formats.unknown"), true, "unknown format reported");
  });

  check("A", "buildExportParams emits exactly the backend parameter keys", () => {
    const params = logic.buildExportParams({
      projectId: "pj1",
      formats: ["srt", "srt", "vtt"],
      mode: "soft",
      height: 1080,
      styleId: "st1",
      language: "zh",
      outDir: "C:/out",
      stripPunctuation: true,
    });
    eq(Object.keys(params).sort(), [
      "formats", "height", "language", "mode", "out_dir", "project_id",
      "strip_punctuation", "style_id",
    ], "key set matches SubtitleExportParams");
    eq(params.formats, ["srt", "vtt"], "formats deduped, order kept");
    eq(params.strip_punctuation, true, "strip flag passed through");
    const bare = logic.buildExportParams({});
    eq("project_id" in bare, false, "empty project id is omitted");
    eq([bare.mode, bare.height, bare.style_id, bare.language, bare.out_dir, bare.strip_punctuation],
      ["none", 0, "", "", "", false], "defaults mirror the backend defaults");
  });

  check("A", "buildTranscribeStartParams keeps every key present and dedupes ids", () => {
    const params = logic.buildTranscribeStartParams({
      projectIds: ["a", "a", " b ", ""],
      device: "cuda",
      computeType: "int8",
      vad: true,
      wordTimestamps: null,
    });
    eq(params.project_ids, ["a", "b"], "ids trimmed and deduped");
    eq("model" in params, true, "follow-global keys stay present as empty strings");
    eq(params.model, "", "follow-global model is the empty string");
    eq(params.language, "", "follow-global language is the empty string");
    eq(params.vad, true, "vad passed through");
    eq(params.word_timestamps, null, "null word_timestamps stays null");
    eq(logic.buildTranscribeStartParams({}).project_ids, [], "no ids yields an empty array");
  });

  check("A", "countOverwriteTargets counts both key spellings", () => {
    eq(logic.countOverwriteTargets([
      { has_transcript: true },
      { hasTranscript: true },
      { has_transcript: false },
      {},
    ]), 2, "two projects already carry subtitles");
    eq(logic.countOverwriteTargets([]), 0, "empty selection counts zero");
  });

  check("A", "toggleReviewChecked returns a new Set and leaves the input untouched", () => {
    const before = new Set(["a"]);
    const after = logic.toggleReviewChecked(before, "a");
    eq(after.has("a"), false, "existing id toggled off");
    eq(before.has("a"), true, "input set is not mutated");
    eq(logic.toggleReviewChecked(before, "b").has("b"), true, "new id toggled on");
    eq(logic.toggleReviewChecked(before, "b", false).has("b"), false, "explicit false keeps it off");
    eq(logic.toggleReviewChecked(new Set(), "c", true).has("c"), true, "explicit true adds it");
  });

  check("A", "paginateReviewRows clamps the page and always has one page", () => {
    const rows = Array.from({ length: 25 }, (_, i) => i);
    const first = logic.paginateReviewRows(rows, 1, 10);
    eq([first.rows.length, first.page, first.pageCount], [10, 1, 3], "first page");
    eq(first.rows[0], 0, "first row of page 1");
    const last = logic.paginateReviewRows(rows, 9, 10);
    eq([last.page, last.rows.length], [3, 5], "out-of-range page clamps to the last page");
    const tiny = logic.paginateReviewRows(rows, 1, 0);
    eq([tiny.rows.length, tiny.pageCount], [1, 25], "page size 0 falls back to 1");
    const empty = logic.paginateReviewRows([], 1, 10);
    eq([empty.rows.length, empty.pageCount, empty.page], [0, 1, 1], "empty list still has one page");
  });

  check("A", "extractThinkingWarning surfaces only the thinking warning", () => {
    const flat = { warnings: [{ code: "OTHER", message: "x" }, { code: "THINKING_NOT_SUPPRESSED", message: "m1" }] };
    eq(logic.extractThinkingWarning(flat), "m1", "warning picked out of the list");
    const nested = { result: { warnings: [{ code: "THINKING_NOT_SUPPRESSED", message: "m2" }] } };
    eq(logic.extractThinkingWarning(nested), "m2", "nested result.warnings is accepted");
    eq(logic.extractThinkingWarning({ warnings: [{ code: "OTHER", message: "x" }] }), "",
      "no thinking warning yields the empty string");
    eq(logic.extractThinkingWarning(null), "", "null job result yields the empty string");
    eq(logic.extractThinkingWarning({ warnings: [{ reasoning_tokens: 120, message: "m3" }] }), "m3",
      "reasoning_tokens alone still identifies the warning");
  });
}

function runContractChecks() {
  const source = readSource("shared/ipc-contract.ts");
  const codeLines = stripCommentsToCodeLines(source);

  for (const key of CONTRACT_KEYS) {
    check("B", "ipc-contract declares " + key, () => {
      const block = rpcBlock(codeLines, key);
      ok(block !== null, key + " is missing from the contract");
      ok(block.includes("params"), key + " has no params field");
      ok(block.includes("result"), key + " has no result field");
      return { ok: true, detail: "params + result present" };
    });
  }

  check("C", "subtitle.rollback takes a single id parameter", () => {
    const block = rpcBlock(codeLines, "subtitle.rollback");
    ok(block !== null, "subtitle.rollback is missing");
    ok(block.includes("id: string"), "the parameter must be named id");
    ok(block.includes("project_id") === false, "subtitle.rollback must not take project_id");
    return { ok: true, detail: "id only" };
  });

  // Radix 的 <Select.Item value=""> 是渲染期直接抛错（整棵树崩），所以空串必须在 Select.tsx
  // 这一层换成私有哨兵再交给 Radix，回调时再换回 ""。四条断言缺一条这个封口就漏。
  check("C", "Select.tsx maps the empty option value through a private sentinel", () => {
    const source = readSource("src/components/ui/Select.tsx");
    ok(source.includes("EMPTY_SENTINEL"), "EMPTY_SENTINEL constant is missing");
    ok(/EMPTY_SENTINEL\s*=\s*"__wb_select_empty__"/.test(source), "the sentinel literal changed");
    ok(source.includes("hasEmptyOption"), "hasEmptyOption is missing");
    ok(/value=\{encodeItem\(option\.value\)\}/.test(source), "Item value is not encoded");
    ok(/onValueChange\(next === EMPTY_SENTINEL \? "" : next\)/.test(source), "onValueChange does not decode back to an empty string");
    return { ok: true, detail: "sentinel encode/decode present" };
  });
}

function runStaticChecks() {
  const cjkRe = new RegExp("[\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]");
  const colorRe = new RegExp(
    "(?<![0-9A-Za-z_-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\\b"
      + "|\\b(?:rgba?|hsla?)\\s*\\(",
  );

  const targets = ["src/pages/subtitle-logic.ts", "shared/ipc-contract.ts"];

  for (const relative of targets) {
    check("D", relative + " carries no CJK in code lines", () => {
      const codeLines = stripCommentsToCodeLines(readSource(relative));
      const hits = [];
      codeLines.forEach((line, index) => {
        if (cjkRe.test(line)) hits.push(index + 1);
      });
      ok(hits.length === 0, "CJK found on code lines: " + hits.join(", "));
      return { ok: true, detail: "scanned " + codeLines.length + " lines" };
    });

    check("D", relative + " carries no hardcoded colour in code lines", () => {
      const codeLines = stripCommentsToCodeLines(readSource(relative));
      const hits = [];
      codeLines.forEach((line, index) => {
        if (colorRe.test(line)) hits.push(index + 1);
      });
      ok(hits.length === 0, "colour literal found on code lines: " + hits.join(", "));
      return { ok: true, detail: "scanned " + codeLines.length + " lines" };
    });
  }
}

async function main() {
  let exitCode = 0;
  try {
    const href = await bundleLogic();
    const logic = (await import(href)).subtitleLogic;
    ok(logic !== undefined, "the bundled module exported no subtitleLogic namespace");
    await runLogicChecks(logic);
    runContractChecks();
    runStaticChecks();
  } catch (err) {
    exitCode = 2;
    checks.push({
      group: "ENV",
      name: "harness",
      pass: false,
      detail: String(err && err.stack ? err.stack : err),
    });
  } finally {
    fs.rmSync(path.join(here, ".out"), { recursive: true, force: true });
  }

  const failed = checks.filter((entry) => !entry.pass);
  if (exitCode === 0) exitCode = failed.length === 0 ? 0 : 1;

  fs.mkdirSync(evidenceDir, { recursive: true });
  const reportPath = path.join(evidenceDir, "unit-checks.json");
  fs.writeFileSync(reportPath, JSON.stringify({
    generated_at: new Date().toISOString(),
    verdict: exitCode === 0 ? "PASS" : exitCode === 1 ? "FAIL" : "ENV_FAIL",
    exit_code: exitCode,
    total: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
  }, null, 2), "utf8");

  const passed = checks.length - failed.length;
  console.log("ok=" + passed + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) {
    console.log("[red] " + entry.group + " :: " + entry.name + (entry.detail ? " -> " + entry.detail : ""));
  }
  console.log("[parity-b2] VERDICT " + (exitCode === 0 ? "PASS" : exitCode === 1 ? "FAIL" : "ENV_FAIL")
    + " -> " + reportPath);
  process.exitCode = exitCode;
}

main().catch((err) => {
  console.error("[parity-b2] harness crashed:", err);
  process.exitCode = 2;
});
