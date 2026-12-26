
/**
 * asr-phase4b.mjs —— Phase 4B（ASR 多引擎 / 热词 / QC 第 8 类）前端落地断言。
 * ---------------------------------------------------------------------------
 * 自包含：自己用 vite 打一次包，自己跑断言，不依赖 scripts/ 下的任何既有入口。
 * 跑法（cwd 任意，脚本自己定位 desktop/）：
 *
 *     node src/tests/asr-phase4b.mjs
 *
 * 为什么放在 src/tests/ 而不是 scripts/：Phase 4B 的可改面被限死在 desktop/src/**，
 * 往 scripts/ 里加文件等于越界；而这条闸必须能被人复跑，所以它得住进仓库。
 *
 * 四组判据：
 *   A. asr-capabilities / onboard-asr / subtitle-logic 的纯函数行为（含三态与边界）；
 *   B. zh-CN ↔ en-US 字典键 100% 对称 + Phase 4B 键非空；
 *   C. AST 裸中文闸（只扫字符串字面量 / JsxText，注释天然不在扫描域）；
 *   D. TranscribeDialog 不写 app.settings.put（源码级）。
 *
 * C 组的自证：扫描器必须先在**已知有裸中文**的两个冻结文件上数出 > 0，
 * 再谈「别处是 0」。一个恒返回 0 的扫描器看起来像「全绿」，其实是坏的。
 */
import { build } from "vite";
import ts from "typescript";
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DESKTOP = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SRC = join(DESKTOP, "src");
process.chdir(DESKTOP);

const ENTRY = `
export * as caps from "./src/pages/asr-capabilities.ts";
export * as onboard from "./src/pages/onboard-asr.ts";
export * as logic from "./src/pages/subtitle-logic.ts";
export { zhCN } from "./src/i18n/zh-CN.ts";
export { enUS } from "./src/i18n/en-US.ts";
`;

const ENTRY_PATH = join(DESKTOP, ".m4-logic-entry.ts");
const OUT_DIR = join(DESKTOP, ".m4-out");
const OUT_FILE = join(OUT_DIR, "asr-phase4b.mjs");

async function bundle() {
  rmSync(OUT_FILE, { force: true });
  writeFileSync(ENTRY_PATH, ENTRY, "utf8");
  try {
    await build({
      configFile: false,
      logLevel: "silent",
      root: DESKTOP,
      build: {
        outDir: OUT_DIR,
        emptyOutDir: false,
        minify: false,
        target: "es2022",
        lib: { entry: ENTRY_PATH, formats: ["es"], fileName: () => "asr-phase4b.mjs" },
        rollupOptions: {
          external: ["react", "react-dom", "react/jsx-runtime", "lucide-react", /^@radix-ui\//, /^dockview/],
        },
      },
    });
  } finally {
    rmSync(ENTRY_PATH, { force: true });
  }
  return pathToFileURL(OUT_FILE).href;
}

/* ------------------------------------------------------------------ 断言器 */

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    const result = fn();
    if (result === false) throw new Error("returned false");
    passed += 1;
  } catch (caught) {
    failures.push(name + " :: " + (caught && caught.message ? caught.message : String(caught)));
  }
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error((label || "eq") + ": expected " + b + ", got " + a);
}

function ok(value, label) {
  if (!value) throw new Error((label || "ok") + ": got " + JSON.stringify(value));
}

/**
 * 造一份「itemCount 条、总字符数恰为 total」的热词表（口径 = ", ".join 长度）。
 *
 * 两个坑，缺一个这条判据就会变成假绿：
 *   ① 每个词必须**互不相同** —— splitHotwords 会保序去重，一串相同的 "ab" 会被折成一条；
 *   ② 条数必须自己钉死 —— 只按字符数堆词会堆出上百条，被 50 条的配置层上限先拦下，
 *      「500 字刚好不拦」这条就再也没被真正测到。
 *
 * total = sum(len) + 2 * (itemCount - 1)。
 */
function wordsWithChars(total, itemCount) {
  const sumLen = total - 2 * (itemCount - 1);
  if (sumLen < itemCount) throw new Error("wordsWithChars: 条数太多，凑不出这个字符数");
  const base = Math.floor(sumLen / itemCount);
  let extra = sumLen - base * itemCount;
  const words = [];
  for (let index = 0; index < itemCount; index += 1) {
    const length = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra -= 1;
    const head = "w" + index + "-";
    if (head.length > length) throw new Error("wordsWithChars: 单条太短，装不下唯一前缀");
    words.push(head.padEnd(length, "x"));
  }
  return words;
}

/* --------------------------------------------------------------- AST 扫描 */

const HAN = /[\u4e00-\u9fff]/;

function walkFiles(dir, exts, out) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 用 TypeScript 的 AST 找「字符串字面量 / 模板片段 / JsxText」里的汉字。
 * 注释不是 AST 节点，天然不在扫描域 —— 这正是 AGENTS.md 要的口径。
 */
function chineseStrings(text, fileName) {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const hits = [];
  const visit = (node) => {
    let literal = "";
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literal = node.text;
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      literal = node.text;
    } else if (ts.isJsxText(node)) {
      literal = node.getText(source);
    }
    if (literal && HAN.test(literal)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      hits.push({ line, text: literal.slice(0, 60) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

/* ------------------------------------------------------------------ 主流程 */

const href = await bundle();
const mod = await import(href);
const caps = mod.caps;
const onboard = mod.onboard;
const logic = mod.logic;
const zhCN = mod.zhCN;
const enUS = mod.enUS;

/* ============================== A. 纯函数行为 ============================== */

check("A01 ASR_ENGINE_IDS 与后端 config.ASR_ENGINES 同序", () => {
  eq(caps.ASR_ENGINE_IDS, ["auto", "whisper", "parakeet", "qwen3-asr"]);
});
check("A02 isAsrEngineId 只认真值", () => {
  ok(caps.isAsrEngineId("parakeet"));
  ok(caps.isAsrEngineId("whisper"));
  ok(!caps.isAsrEngineId("faster-whisper"), "老别名不是真值");
  ok(!caps.isAsrEngineId(1));
  ok(!caps.isAsrEngineId(null));
});
check("A02b normalizeEngineId 只折别名、不判合法", () => {
  eq(caps.normalizeEngineId("faster-whisper"), "whisper");
  eq(caps.normalizeEngineId("  Faster_Whisper "), "whisper");
  eq(caps.normalizeEngineId("fasterwhisper"), "whisper");
  eq(caps.normalizeEngineId("ctranslate2"), "whisper");
  eq(caps.normalizeEngineId("parakeet-tdt"), "parakeet");
  eq(caps.normalizeEngineId("qwen3"), "qwen3-asr");
  eq(caps.normalizeEngineId("mystery"), "mystery", "认不出的原样返回");
  eq(caps.normalizeEngineId(undefined), "");
  eq(caps.normalizeEngineId(7), "");
});
check("A03 coerceEngine 归一化 + 回落", () => {
  eq(caps.coerceEngine("  Parakeet ", "auto"), "parakeet");
  eq(caps.coerceEngine("faster-whisper", "auto"), "whisper", "老配置值必须落进真值");
  eq(caps.coerceEngine("ctranslate2", "auto"), "whisper");
  eq(caps.coerceEngine("nope", "auto"), "auto");
  eq(caps.coerceEngine(undefined, ""), "");
});
check("A03b coerceDevice：cuda / gpu 折成 auto，认不出的落 fallback", () => {
  eq(caps.ASR_DEVICE_IDS, ["auto", "cpu"]);
  eq(caps.coerceDevice("cuda"), "auto");
  eq(caps.coerceDevice(" GPU "), "auto");
  eq(caps.coerceDevice("cpu"), "cpu");
  eq(caps.coerceDevice(""), "auto");
  eq(caps.coerceDevice("nope"), "auto");
  eq(caps.coerceDevice("nope", "cpu"), "cpu");
  eq(caps.coerceDevice(undefined), "auto");
});

check("A04 读不到 capabilities → null（不禁用任何控件）", () => {
  eq(caps.parseAsrCapabilities(undefined), null);
  eq(caps.parseAsrCapabilities(null), null);
  eq(caps.parseAsrCapabilities({}), null);
  eq(caps.parseAsrCapabilities([]), null);
  eq(caps.parseAsrCapabilities({ hotwords_max_items: 3 }), null);
});
check("A05 单个布尔键缺失按可用处理", () => {
  const parsed = caps.parseAsrCapabilities({ supports_gpu: true });
  ok(parsed);
  eq(parsed.supportsGpu, true);
  eq(parsed.supportsComputeType, true);
  eq(parsed.supportsVad, true);
  eq(parsed.supportsHotwords, true);
  eq(parsed.nativeWordTimestamps, true);
  eq(parsed.requiresAligner, false);
  eq(parsed.hotwordsBestEffort, false);
});
check("A06 后端显式 false 才禁用", () => {
  const parsed = caps.parseAsrCapabilities({ supports_gpu: false, supports_compute_type: false });
  eq(parsed.supportsGpu, false);
  eq(parsed.supportsComputeType, false);
});
check("A07 hotwords_limit_kind 归一化 + 未知值落空串", () => {
  eq(caps.parseAsrCapabilities({ supports_hotwords: true, hotwords_limit_kind: "HARD_CUT" }).hotwordsLimitKind, "hard_cut");
  eq(caps.parseAsrCapabilities({ supports_hotwords: true, hotwords_limit_kind: "slow_down" }).hotwordsLimitKind, "slow_down");
  eq(caps.parseAsrCapabilities({ supports_hotwords: true, hotwords_limit_kind: "weird" }).hotwordsLimitKind, "");
});
check("A08 上限数值：非正数一律当「没声明」", () => {
  const parsed = caps.parseAsrCapabilities({
    supports_hotwords: true,
    hotwords_max_items: 0,
    hotwords_max_chars: -5,
  });
  eq(parsed.hotwordsMaxItems, 0);
  eq(parsed.hotwordsMaxChars, 0);
  eq(caps.parseAsrCapabilities({ supports_hotwords: true, hotwords_max_items: 7 }).hotwordsMaxItems, 7);
});
check("A09 字符串列表清洗（去空、去空白）", () => {
  const parsed = caps.parseAsrCapabilities({
    supports_hotwords: true,
    hotwords_languages: [" zh ", "", 3, "en"],
    supported_languages: "nope",
  });
  eq(parsed.hotwordsLanguages, ["zh", "en"]);
  eq(parsed.supportedLanguages, []);
});

check("A10 aggregate 全 null → null", () => {
  eq(caps.aggregateCapabilities([]), null);
  eq(caps.aggregateCapabilities([null, null]), null);
});
check("A11 aggregate 能力开关取并集、上限取最严", () => {
  const gpuOff = caps.parseAsrCapabilities({ supports_gpu: false, supports_hotwords: true, hotwords_limit_kind: "hard_cut", hotwords_max_items: 2 });
  const gpuOn = caps.parseAsrCapabilities({ supports_gpu: true, supports_hotwords: true, hotwords_limit_kind: "best_effort", hotwords_max_items: 9, hotwords_max_chars: 40 });
  const merged = caps.aggregateCapabilities([gpuOff, gpuOn]);
  eq(merged.supportsGpu, true, "并集");
  eq(merged.hotwordsLimitKind, "hard_cut", "最严");
  eq(merged.hotwordsMaxItems, 2, "min 正数");
  eq(merged.hotwordsMaxChars, 40, "只算正数");
  eq(merged.hotwordsBestEffort, false, "every");
  eq(merged.nativeWordTimestamps, true, "every");
});
check("A12 aggregate requiresAligner 取 some", () => {
  const a = caps.parseAsrCapabilities({ supports_hotwords: true, requires_aligner: true });
  const b = caps.parseAsrCapabilities({ supports_hotwords: true });
  eq(caps.aggregateCapabilities([a, b]).requiresAligner, true);
  eq(caps.aggregateCapabilities([b, b]).requiresAligner, false);
});

const rows = caps.parseAsrModelRows([
  { name: "qwen3-asr-1.7b", engine: "qwen3-asr", label: "Q", capabilities: { supports_hotwords: true, hotwords_limit_kind: "hard_cut", hotwords_max_items: 2 } },
  { name: "qwen3-asr-0.6b", engine: "qwen3-asr" },
  { name: "parakeet-tdt", engine: "parakeet", capabilities: { supports_gpu: false, supports_compute_type: false, supports_hotwords: true } },
  /** 故意用老别名：后端 transcribe.models 仍可能这么发。 */
  { name: "large-v3-turbo", engine: "faster-whisper" },
  { name: "mystery-1", engine: "mystery" },
  { name: "  " },
  null,
]);

check("A13 parseAsrModelRow 拒绝无名 / 非对象", () => {
  eq(caps.parseAsrModelRow(null), null);
  eq(caps.parseAsrModelRow({}), null);
  eq(caps.parseAsrModelRow({ name: "   " }), null);
  eq(caps.parseAsrModelRows("x"), []);
  eq(caps.parseAsrModelRows(undefined), []);
});
check("A14 模型行数量与引擎归一化", () => {
  eq(rows.length, 5, "两条无名/非对象被丢");
  eq(rows[0].engine, "qwen3-asr");
  eq(caps.parseAsrModelRow({ name: "a", engine: " Qwen3-ASR " }).engine, "qwen3-asr");
  eq(caps.parseAsrModelRow({ name: "b", engine: "faster-whisper" }).engine, "whisper", "行上的老别名必须折");
  eq(caps.parseAsrModelRow({ name: "c", engine: "ctranslate2" }).engine, "whisper");
});
check("A15 伴生组件解析（坏的跳过）", () => {
  const row = caps.parseAsrModelRow({
    name: "m",
    components: [{ name: "c1", label: "C1", approx_label: "1 GB", downloaded: true, bytes_on_disk: 12 }, { name: "" }, null],
  });
  eq(row.components.length, 1);
  eq(row.components[0], { name: "c1", label: "C1", approxLabel: "1 GB", downloaded: true, bytesOnDisk: 12 });
  eq(caps.parseAsrComponentRow({ name: "c" }), { name: "c", label: "", approxLabel: "", downloaded: false, bytesOnDisk: null });
  eq(caps.parseAsrComponentRow(null), null);
});

check("A16 groupModelsByEngine：已知按序、未知追加", () => {
  eq(caps.groupModelsByEngine(rows).map((group) => group.engine), [
    "qwen3-asr",
    "parakeet",
    "whisper",
    "mystery",
  ]);
  eq(caps.groupModelsByEngine(rows)[0].rows.length, 2);
  eq(caps.groupModelsByEngine([]), []);
});
check("A17 rowsForEngine：空串 / auto = 全部", () => {
  eq(caps.rowsForEngine(rows, "").length, 5);
  eq(caps.rowsForEngine(rows, "auto").length, 5);
  eq(caps.rowsForEngine(rows, "parakeet").map((row) => row.name), ["parakeet-tdt"]);
  eq(caps.rowsForEngine(rows, " ParaKeet ").map((row) => row.name), ["parakeet-tdt"], "大小写 / 空白归一");
  eq(caps.rowsForEngine(rows, "faster-whisper").map((row) => row.name), ["large-v3-turbo"], "老别名也认");
  eq(caps.rowsForEngine(rows, "mystery").map((row) => row.name), ["mystery-1"]);
});
check("A18 isModelInEngine / coerceModelForEngine 绝不带错配发出去", () => {
  ok(caps.isModelInEngine(rows, "parakeet-tdt", "parakeet"));
  ok(!caps.isModelInEngine(rows, "parakeet-tdt", "qwen3-asr"));
  ok(!caps.isModelInEngine(rows, "nope", "parakeet"));
  ok(caps.isModelInEngine(rows, "anything", ""));
  ok(caps.isModelInEngine(rows, "large-v3-turbo", "whisper"));
  ok(caps.isModelInEngine(rows, "large-v3-turbo", "faster-whisper"), "老别名等价于 whisper");
  eq(caps.coerceModelForEngine(rows, "parakeet-tdt", "qwen3-asr"), "");
  eq(caps.coerceModelForEngine(rows, "parakeet-tdt", "parakeet"), "parakeet-tdt");
  eq(caps.coerceModelForEngine(rows, "", "parakeet"), "");
  eq(caps.findModelRow(rows, " parakeet-tdt ").name, "parakeet-tdt", "查询串会 trim");
  eq(caps.findModelRow(rows, "parakeet-tdt").name, "parakeet-tdt");
  eq(caps.findModelRow(rows, ""), null);
});

check("A19 resolveEngineControlState：空清单保持可点", () => {
  const state = caps.resolveEngineControlState([], "auto", "");
  eq(state.capabilities, null);
  eq(state.deviceEnabled, true);
  eq(state.computeEnabled, true);
  eq(state.hotwordsEnabled, true, "读不到能力就不禁用热词");
  eq(state.noteKey, "");
});
check("A20 显式引擎 + 模型自身能力 → cpuOnly 说明", () => {
  const state = caps.resolveEngineControlState(rows, "parakeet", "parakeet-tdt");
  eq(state.engine, "parakeet");
  eq(state.deviceEnabled, false);
  eq(state.computeEnabled, false);
  eq(state.hotwordsEnabled, true);
  eq(state.noteKey, "settings.asr.engine.note.cpuOnly");
});
check("A21 auto → auto 说明；显式引擎能加速就不加说明行", () => {
  eq(caps.resolveEngineControlState(rows, "auto", "").noteKey, "settings.asr.engine.note.auto");
  const gpuOk = caps.parseAsrModelRow({
    name: "p2",
    engine: "whisper",
    capabilities: { supports_gpu: true, supports_compute_type: false },
  });
  const state = caps.resolveEngineControlState([gpuOk], "whisper", "p2");
  eq(state.deviceEnabled, true);
  eq(state.noteKey, "", "能加速就不该再印一句解释");
});
check("A21b Parakeet 不吃热词 → hotwordsEnabled=false", () => {
  const row = caps.parseAsrModelRow({
    name: "parakeet-tdt-0.6b-v3",
    engine: "parakeet",
    capabilities: { supports_gpu: true, supports_compute_type: false, supports_hotwords: false },
  });
  const state = caps.resolveEngineControlState([row], "parakeet", "parakeet-tdt-0.6b-v3");
  eq(state.hotwordsEnabled, false);
  eq(state.deviceEnabled, true, "不吃热词与能不能加速是两件事");
  eq(caps.evaluateHotwords("a,b", state.capabilities).hotwordsEnabled, false);
});
check("A22 模型不属于该引擎时按该引擎聚合", () => {
  const state = caps.resolveEngineControlState(rows, "parakeet", "large-v3-turbo");
  eq(state.deviceEnabled, false, "parakeet 组内全是 false");
});
check("A23 非法引擎回落 auto", () => {
  eq(caps.resolveEngineControlState(rows, "bogus", "").engine, "auto");
  eq(caps.resolveEngineControlState(rows, "faster-whisper", "").engine, "whisper", "老别名不是非法值");
});

check("A24 splitHotwords 与后端 config._HOTWORD_SPLIT 同源", () => {
  eq(caps.splitHotwords("a, b，c;d；e、f\ng\th"), ["a", "b", "c", "d", "e", "f", "g", "h"]);
  eq(caps.splitHotwords([" a ", "a", "", "  "]), ["a"], "去空 + 保序去重");
  eq(caps.splitHotwords(null), []);
  eq(caps.splitHotwords(undefined), []);
  eq(caps.splitHotwords(7), ["7"]);
});
check("A25 splitHotwords 不截断", () => {
  const many = Array.from({ length: 60 }, (_, index) => "w" + index);
  eq(caps.splitHotwords(many).length, 60);
});
check("A26 字符数口径 = ', '.join 长度", () => {
  eq(caps.countHotwordsChars(["ab", "cd"]), 6);
  eq(caps.countHotwordsChars([]), 0);
  eq(caps.measureHotwords("ab, cd"), { items: 2, chars: 6 });
  eq(caps.hotwordsToText(["a", "b"]), "a\nb");
  eq(caps.HOTWORDS_MAX_ITEMS, 50);
  eq(caps.HOTWORDS_MAX_CHARS, 500);
});
check("A27 evaluateHotwords：配置层 50 / 500 硬拦", () => {
  const fifty = Array.from({ length: 50 }, (_, index) => "w" + index);
  eq(caps.evaluateHotwords(fifty, null).blocked, false, "50 条刚好不拦");
  const fiftyOne = Array.from({ length: 51 }, (_, index) => "w" + index);
  const over = caps.evaluateHotwords(fiftyOne, null);
  eq(over.globalOver, true);
  eq(over.blocked, true);
  eq(over.blockReason, "global");
  const at500 = wordsWithChars(500, 50);
  eq(at500.length, 50, "夹具自证：条数");
  eq(caps.countHotwordsChars(at500), 500, "夹具自证：字符数");
  const at500State = caps.evaluateHotwords(at500, null);
  eq(at500State.items, 50);
  eq(at500State.chars, 500);
  eq(at500State.blocked, false, "500 字 / 50 条刚好不拦");
  const at501 = wordsWithChars(501, 50);
  eq(caps.countHotwordsChars(at501), 501, "夹具自证：字符数");
  const charOver = caps.evaluateHotwords(at501, null);
  eq(charOver.chars, 501);
  eq(charOver.items, 50, "拦它的是字符数不是条数");
  eq(charOver.blocked, true);
  eq(charOver.blockReason, "global");
});
check("A28 引擎侧 hard_cut = 硬拦；slow_down / best_effort 只提示", () => {
  const base = { supports_hotwords: true, hotwords_max_items: 2 };
  const hard = caps.parseAsrCapabilities({ ...base, hotwords_limit_kind: "hard_cut" });
  const slow = caps.parseAsrCapabilities({ ...base, hotwords_limit_kind: "slow_down" });
  const best = caps.parseAsrCapabilities({ ...base, hotwords_limit_kind: "best_effort" });
  const words = ["a", "b", "c"];
  const hardState = caps.evaluateHotwords(words, hard);
  eq(hardState.engineOver, true);
  eq(hardState.blocked, true);
  eq(hardState.blockReason, "engine");
  const slowState = caps.evaluateHotwords(words, slow);
  eq(slowState.engineOver, true);
  eq(slowState.blocked, false);
  eq(slowState.limitKind, "slow_down");
  eq(caps.evaluateHotwords(words, best).blocked, false);
  const noHotwords = caps.parseAsrCapabilities({ supports_hotwords: false, hotwords_max_items: 1, hotwords_limit_kind: "hard_cut" });
  eq(caps.evaluateHotwords(words, noHotwords).engineOver, false, "引擎不支持热词就不算超限");
});
check("A29 全局超限优先于引擎侧", () => {
  const hard = caps.parseAsrCapabilities({ supports_hotwords: true, hotwords_max_items: 1, hotwords_limit_kind: "hard_cut" });
  const many = Array.from({ length: 60 }, (_, index) => "w" + index);
  eq(caps.evaluateHotwords(many, hard).blockReason, "global");
});

check("A30 deriveLidHint：≥2 个不同引擎且未就绪才提示", () => {
  eq(caps.deriveLidHint(["a"], false).visible, false);
  eq(caps.deriveLidHint(["a", "b"], false).visible, true);
  eq(caps.deriveLidHint(["a", "b"], true).visible, false);
  eq(caps.deriveLidHint(["a", "b"], true).ready, true);
  eq(caps.deriveLidHint(["a", "A"], false).visible, false, "大小写去重");
  eq(caps.deriveLidHint(["a", " ", 3], false).engineCount, 1);
  eq(caps.deriveLidHint(undefined, false).engineCount, 0);
  eq(caps.deriveLidHint(["a", "b"], "true").ready, false, "只认布尔 true");
  eq(caps.LID_MODEL_NAME, "lid-whisper-tiny");
});

const RAW_RECOMMENDED = {
  engine: "Qwen3-ASR",
  model: "qwen3-asr-1.7b",
  label: "Qwen3-ASR 1.7B",
  reason: "后端给的中文理由",
  note: "后端给的中文备注",
  alternatives: ["qwen3-asr-0.6b", "", " large-v3-turbo ", "qwen3-asr-0.6b"],
  cpu_slow_warning: true,
  has_nvidia: true,
  has_gpu: true,
  runtime_ready: true,
};

check("A31 parseRecommendedAsr 结构上不带 reason / note", () => {
  const parsed = onboard.parseRecommendedAsr(RAW_RECOMMENDED);
  eq(parsed, {
    engine: "qwen3-asr",
    model: "qwen3-asr-1.7b",
    label: "Qwen3-ASR 1.7B",
    alternatives: ["qwen3-asr-0.6b", "large-v3-turbo", "qwen3-asr-0.6b"],
    hasNvidia: true,
    hasGpu: true,
    runtimeReady: true,
  });
  ok(!("reason" in parsed), "reason 不许进计划对象");
  ok(!("note" in parsed), "note 不许进计划对象");
  ok(!("cpuSlowWarning" in parsed), "cpu_slow_warning 后端恒 false，结构上不再带它");
  eq(onboard.parseRecommendedAsr(null), null);
  eq(onboard.parseRecommendedAsr({}), null);
  eq(onboard.parseRecommendedAsr({ model: "  " }), null);
});
check("A32 deriveOnboardAsrPlan 正常路径", () => {
  const plan = onboard.deriveOnboardAsrPlan(RAW_RECOMMENDED, [
    "qwen3-asr-1.7b",
    "qwen3-asr-0.6b",
    "large-v3-turbo",
    "parakeet-tdt",
  ]);
  eq(plan.primary, "qwen3-asr-1.7b");
  eq(plan.alternatives, ["qwen3-asr-0.6b", "large-v3-turbo"]);
  eq(plan.fallback, false);
  eq(plan.engine, "qwen3-asr");
  eq(plan.hasNvidia, true);
  eq(plan.hasGpu, true);
  eq(plan.runtimeReady, true);
  ok(!("cpuSlowWarning" in plan), "计划对象也不许再有 cpuSlowWarning");
});
check("A33 推荐名不在清单里 → 退到真实存在的并置 fallback", () => {
  const plan = onboard.deriveOnboardAsrPlan(RAW_RECOMMENDED, ["large-v3-turbo", "parakeet-tdt"]);
  eq(plan.primary, "large-v3-turbo");
  eq(plan.fallback, true);
  eq(plan.alternatives, []);
});
check("A34 备选全不在 → 退到清单首项", () => {
  const plan = onboard.deriveOnboardAsrPlan(RAW_RECOMMENDED, ["parakeet-tdt"]);
  eq(plan.primary, "parakeet-tdt");
  eq(plan.fallback, true);
});
check("A35 清单为空 / 无推荐", () => {
  eq(onboard.deriveOnboardAsrPlan(null, []), null);
  eq(onboard.deriveOnboardAsrPlan(RAW_RECOMMENDED, []).primary, "qwen3-asr-1.7b");
  eq(onboard.deriveOnboardAsrPlan(RAW_RECOMMENDED, []).fallback, true);
  eq(onboard.deriveOnboardAsrPlan(null, ["x"]).primary, "x");
  const noRec = onboard.deriveOnboardAsrPlan(null, ["x", "x", " y "]);
  eq(noRec.primary, "x", "清单内部保序去重");
  eq(noRec.alternatives, [], "没有推荐就没有备选");
  eq(noRec.fallback, true);
});
check("A36 onboardReasonKey / asrEngineLabelKey 永不回落后端中文", () => {
  eq(onboard.onboardReasonKey("qwen3-asr"), "onboard.asr.reason.qwen3-asr");
  eq(onboard.onboardReasonKey("  QWEN3-ASR "), "onboard.asr.reason.qwen3-asr");
  eq(onboard.onboardReasonKey("parakeet"), "onboard.asr.reason.parakeet");
  eq(onboard.onboardReasonKey("whisper"), "onboard.asr.reason.whisper");
  eq(onboard.onboardReasonKey("faster-whisper"), "onboard.asr.reason.whisper", "老别名折到同一个键");
  eq(onboard.onboardReasonKey("ctranslate2"), "onboard.asr.reason.whisper");
  eq(onboard.onboardReasonKey("auto"), "onboard.asr.reason.auto");
  eq(onboard.onboardReasonKey("mystery"), "onboard.asr.reason.generic");
  eq(onboard.onboardReasonKey(""), "onboard.asr.reason.generic");
  eq(onboard.asrEngineLabelKey("parakeet"), "asr.engine.parakeet");
  eq(onboard.asrEngineLabelKey("auto"), "asr.engine.auto");
  eq(onboard.asrEngineLabelKey("mystery"), "asr.engine.unknown");
});

check("A37 buildTranscribeStartParams：engine 键必须在场且归一化", () => {
  const params = logic.buildTranscribeStartParams({
    projectIds: ["a", " a ", "b", ""],
    model: "m",
    language: "zh",
    engine: "  Parakeet ",
  });
  eq(params.project_ids, ["a", "b"]);
  eq(params.engine, "parakeet");
  ok("engine" in params, "键必须在场");
  ok("hotwords" in params, "键必须在场");
  eq(params.hotwords, null);
});
check("A38 热词三态：null / [] / 数组互不相同", () => {
  const base = { projectIds: ["p"] };
  eq(logic.buildTranscribeStartParams(base).hotwords, null, "缺省 = 跟随全局");
  eq(logic.buildTranscribeStartParams({ ...base, hotwords: null }).hotwords, null);
  const cleared = logic.buildTranscribeStartParams({ ...base, hotwords: [] });
  eq(cleared.hotwords, [], "显式清空必须发 []");
  ok(cleared.hotwords !== null, "[] 与 null 是两件事");
  eq(logic.buildTranscribeStartParams({ ...base, hotwords: ["a", "a", " b "] }).hotwords, ["a", "b"]);
});
check("A39 旧调用向后兼容（不传 engine / hotwords）", () => {
  const params = logic.buildTranscribeStartParams({ projectIds: ["p"], model: "m" });
  eq(params.engine, "");
  eq(params.hotwords, null);
  eq(params.vad, null);
  eq(params.word_timestamps, null);
  eq(params.device, "");
  eq(params.compute_type, "");
  eq(params.model, "m");
});
check("A40 布尔只有真布尔才透传", () => {
  const params = logic.buildTranscribeStartParams({ projectIds: ["p"], vad: true, wordTimestamps: false });
  eq(params.vad, true);
  eq(params.word_timestamps, false);
  eq(params.force, false, "缺省 force 必须为 false");
  eq(logic.buildTranscribeStartParams({ projectIds: ["p"], vad: 1 }).vad, null);
  eq(logic.buildTranscribeStartParams({ projectIds: ["p"], force: true }).force, true);
  eq(logic.buildTranscribeStartParams({ projectIds: ["p"], force: 1 }).force, false);
});

const ISSUES = logic.parseSubtitleQc([
  { kind: "too_long", level: "warn", segment_ids: ["s1", "s2"], message: "太长" },
  { kind: "unaligned_words", level: "warn", segment_ids: ["s2"], message: "词级时间戳为估算值，建议人工复核" },
  { kind: "empty", level: "error", segment_ids: ["s3"], message: "空" },
  { kind: "mystery", level: "info", segment_ids: [], message: "?" },
  { kind: "unaligned_words", level: "warn", segment_ids: ["s2", "s4"], message: "词级时间戳为估算值，建议人工复核" },
]);

check("A41 QC_KINDS = 既有 7 类 + unaligned_words", () => {
  eq(logic.QC_KINDS, [
    "empty",
    "negative",
    "overlap",
    "too_short",
    "too_long",
    "too_many_chars",
    "unaligned_words",
    "big_gap",
  ]);
  eq(logic.UNALIGNED_WORDS_KIND, "unaligned_words");
  eq(ISSUES.length, 5);
});
check("A42 qcKindMeta：已知走专键、未知走 unknown", () => {
  eq(logic.qcKindMeta("empty"), {
    labelKey: "subtitle.qc.kind.empty.label",
    hintKey: "subtitle.qc.kind.empty.hint",
  });
  eq(logic.qcKindMeta("unaligned_words"), {
    labelKey: "subtitle.qc.kind.unaligned_words.label",
    hintKey: "subtitle.qc.kind.unaligned_words.hint",
  });
  eq(logic.qcKindMeta("mystery"), {
    labelKey: "subtitle.qc.kind.unknown.label",
    hintKey: "subtitle.qc.kind.unknown.hint",
  });
  eq(logic.qcKindMeta(""), logic.qcKindMeta("mystery"));
});
check("A43 qcLevelTone", () => {
  eq(logic.qcLevelTone("error"), "danger");
  eq(logic.qcLevelTone("warn"), "warn");
  eq(logic.qcLevelTone("info"), "muted");
});
check("A44 isUnalignedWordsIssue 只认 kind + warn", () => {
  ok(logic.isUnalignedWordsIssue({ kind: "unaligned_words", level: "warn" }));
  ok(!logic.isUnalignedWordsIssue({ kind: "unaligned_words", level: "error" }));
  ok(!logic.isUnalignedWordsIssue({ kind: "too_long", level: "warn" }));
  ok(!logic.isUnalignedWordsIssue({}));
  eq(ISSUES.filter((issue) => logic.isUnalignedWordsIssue(issue)).length, 2);
});
check("A45 collectQcKinds：已知按 QC_KINDS 序、未知追加", () => {
  eq(logic.collectQcKinds(ISSUES), ["empty", "too_long", "unaligned_words", "mystery"]);
  eq(logic.collectQcKinds([]), []);
});
check("A46 filterQcIssues：空串 / all = 不过滤", () => {
  eq(logic.filterQcIssues(ISSUES, "").length, 5);
  eq(logic.filterQcIssues(ISSUES, "all").length, 5);
  eq(logic.filterQcIssues(ISSUES, "unaligned_words").length, 2);
  eq(logic.filterQcIssues(ISSUES, "nope").length, 0);
});
check("A47 qcSegmentIdsForKind：保序去重、空 kind 返回空", () => {
  eq(logic.qcSegmentIdsForKind(ISSUES, ""), []);
  eq(logic.qcSegmentIdsForKind(ISSUES, "all"), []);
  eq(logic.qcSegmentIdsForKind(ISSUES, "unaligned_words"), ["s2", "s4"]);
  eq(logic.qcSegmentIdsForKind(ISSUES, "too_long"), ["s1", "s2"]);
  eq(logic.qcSegmentIdsForKind(ISSUES, "mystery"), []);
});
check("A48 hasUnalignedWordsFlag 与后端 _has_unaligned_words 同源", () => {
  ok(logic.hasUnalignedWordsFlag({ qa_flags: ["unaligned_words"] }));
  ok(logic.hasUnalignedWordsFlag({ qa_flags: "unaligned_words" }));
  ok(logic.hasUnalignedWordsFlag({ words: [{ qa_flags: ["unaligned_words"] }] }));
  ok(!logic.hasUnalignedWordsFlag({}));
  ok(!logic.hasUnalignedWordsFlag(null));
  ok(!logic.hasUnalignedWordsFlag({ qa_flags: ["other"], words: [{ qa_flags: ["x"] }] }));
  ok(logic.hasUnalignedWordsFlag({ qa_flags: " unaligned_words " }), "字符串形式会 trim");
  ok(!logic.hasUnalignedWordsFlag({ words: "nope" }));
});
check("A49 countOverwriteTargets 两种键拼写都认", () => {
  eq(logic.countOverwriteTargets([{ has_transcript: true }, { hasTranscript: true }, { has_transcript: false }, null]), 2);
  eq(logic.countOverwriteTargets("x"), 0);
});

/* ====================== E. 返修判据（AGY 审码 P1 / P2） ====================== */

const E_ROWS = caps.parseAsrModelRows([
  { name: "large-v3-turbo", engine: "faster-whisper", downloaded: true },
  { name: "large-v3", engine: "faster-whisper" },
  { name: "parakeet-tdt-0.6b-v3", engine: "parakeet" },
  { name: "qwen3-asr-1.7b", engine: "qwen3-asr" },
  { name: "qwen3-asr-0.6b", engine: "qwen3-asr", downloaded: true },
]);

check("E01 pickDefaultModelForEngine 优先已下载", () => {
  eq(caps.pickDefaultModelForEngine(E_ROWS, "qwen3-asr"), "qwen3-asr-0.6b", "已下载优先");
  eq(caps.pickDefaultModelForEngine(E_ROWS, "whisper"), "large-v3-turbo");
  eq(caps.pickDefaultModelForEngine(E_ROWS, "faster-whisper"), "large-v3-turbo");
  eq(caps.pickDefaultModelForEngine(E_ROWS, "parakeet"), "parakeet-tdt-0.6b-v3", "都没下 → 列表第一个");
  eq(caps.pickDefaultModelForEngine(E_ROWS, "mystery"), "");
  eq(caps.pickDefaultModelForEngine([], "qwen3-asr"), "");
});

check("E02 resolveDialogModelForEngine：显式引擎绝不留空落回不匹配的全局模型", () => {
  eq(caps.resolveDialogModelForEngine(E_ROWS, "qwen3-asr", "", "large-v3-turbo"), "qwen3-asr-0.6b");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "qwen3-asr", "large-v3-turbo", "large-v3-turbo"), "qwen3-asr-0.6b", "旧模型不属于该引擎");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "whisper", "", "large-v3-turbo"), "", "全局模型属于该引擎 → 可留空");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "faster-whisper", "", "large-v3-turbo"), "", "全局模型属于该引擎 → 可留空");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "faster-whisper", "large-v3-turbo", "large-v3-turbo"), "large-v3-turbo");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "", "parakeet-tdt-0.6b-v3", "large-v3-turbo"), "parakeet-tdt-0.6b-v3", "跟随全局不动");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "auto", "parakeet-tdt-0.6b-v3", "large-v3-turbo"), "parakeet-tdt-0.6b-v3");
});

check("E03 resolveDialogModelForEngine 的结果永远自洽（穷举）", () => {
  const bad = [];
  for (const engine of ["qwen3-asr", "parakeet", "whisper", "faster-whisper"]) {
    for (const model of ["", "large-v3-turbo", "qwen3-asr-1.7b", "parakeet-tdt-0.6b-v3"]) {
      for (const globalModel of ["large-v3-turbo", "qwen3-asr-0.6b", ""]) {
        const resolved = caps.resolveDialogModelForEngine(E_ROWS, engine, model, globalModel);
        if (resolved === "") {
          if (!caps.isModelInEngine(E_ROWS, globalModel, engine)) bad.push("留空但全局不属于该引擎: " + engine + "/" + globalModel);
        } else if (!caps.isModelInEngine(E_ROWS, resolved, engine)) {
          bad.push(engine + "/" + model + "/" + globalModel + " -> " + resolved);
        }
      }
    }
  }
  eq(bad, []);
});

check("E04 resolveSettingsModelForEngine：切 auto 不动、错配必改", () => {
  eq(caps.resolveSettingsModelForEngine(E_ROWS, "auto", "large-v3-turbo"), null);
  eq(caps.resolveSettingsModelForEngine(E_ROWS, "", "large-v3-turbo"), null);
  eq(caps.resolveSettingsModelForEngine(E_ROWS, "faster-whisper", "large-v3-turbo"), null, "本来就属于");
  eq(caps.resolveSettingsModelForEngine(E_ROWS, "qwen3-asr", "large-v3-turbo"), "qwen3-asr-0.6b");
  eq(caps.resolveSettingsModelForEngine(E_ROWS, "parakeet", "large-v3-turbo"), "parakeet-tdt-0.6b-v3");
  eq(caps.resolveSettingsModelForEngine(E_ROWS, "mystery", "large-v3-turbo"), null, "该引擎没有模型 → 不写空串");
});

/** 后端 app.onboard 的两份真实推荐（zh-CN / en-US 分流）。 */
const ZH_RECOMMENDED = {
  engine: "qwen3-asr",
  model: "qwen3-asr-1.7b",
  label: "Qwen3-ASR 1.7B",
  alternatives: ["qwen3-asr-0.6b", "large-v3-turbo"],
  cpu_slow_warning: true,
  has_nvidia: false,
};
const EN_RECOMMENDED = {
  engine: "parakeet",
  model: "parakeet-tdt-0.6b-v3",
  label: "Parakeet TDT 0.6B v3",
  alternatives: ["large-v3-turbo"],
  cpu_slow_warning: false,
  has_nvidia: false,
};
/** 后端 SPECS 的真实顺序：Whisper 在前、Parakeet 在中、Qwen3 在后。 */
const SPEC_ORDER_ROWS = [
  { name: "large-v3-turbo" },
  { name: "parakeet-tdt-0.6b-v3" },
  { name: "qwen3-asr-1.7b" },
  { name: "qwen3-asr-0.6b" },
];
const SPEC_NAMES = SPEC_ORDER_ROWS.map((row) => row.name);

check("E05 向导列表首项必须是后端推荐的那一档（zh-CN）", () => {
  const plan = onboard.deriveOnboardAsrPlan(ZH_RECOMMENDED, SPEC_NAMES);
  eq(plan.primary, "qwen3-asr-1.7b");
  const projected = onboard.projectOnboardRows(SPEC_ORDER_ROWS, plan);
  eq(projected.map((row) => row.name), ["qwen3-asr-1.7b", "qwen3-asr-0.6b", "large-v3-turbo"]);
  eq(projected[0].name, plan.primary, "首项 = 推荐");
});
check("E06 向导列表首项必须是后端推荐的那一档（en-US）", () => {
  const plan = onboard.deriveOnboardAsrPlan(EN_RECOMMENDED, SPEC_NAMES);
  eq(plan.primary, "parakeet-tdt-0.6b-v3");
  const projected = onboard.projectOnboardRows(SPEC_ORDER_ROWS, plan);
  eq(projected.map((row) => row.name), ["parakeet-tdt-0.6b-v3", "large-v3-turbo"]);
  eq(projected[0].name, plan.primary);
});
check("E07 projectOnboardRows：一个都对不上 / plan 为空时返回全部", () => {
  const orphan = onboard.deriveOnboardAsrPlan(ZH_RECOMMENDED, ["only-one"]);
  eq(onboard.projectOnboardRows(SPEC_ORDER_ROWS, orphan).length, SPEC_ORDER_ROWS.length);
  eq(onboard.projectOnboardRows(SPEC_ORDER_ROWS, null).length, SPEC_ORDER_ROWS.length);
  eq(onboard.projectOnboardRows([], orphan).length, 0);
});
check("E08 牙齿：旧的 rows.filter 写法会把 Whisper 顶到第一位", () => {
  const plan = onboard.deriveOnboardAsrPlan(ZH_RECOMMENDED, SPEC_NAMES);
  const wanted = [plan.primary, ...plan.alternatives];
  const buggy = SPEC_ORDER_ROWS.filter((row) => wanted.includes(row.name));
  eq(buggy[0].name, "large-v3-turbo", "旧写法的首项确实不是推荐");
  ok(buggy[0].name !== plan.primary, "这条判据拦的正是这个");
});

const QWEN_CAPS = caps.parseAsrCapabilities({
  supports_hotwords: true,
  hotwords_limit_kind: "hard_cut",
  hotwords_max_items: 20,
  hotwords_max_chars: 100,
});

check("E09 引擎侧文案数字取该引擎真实上限，没声明才回落配置层", () => {
  const state = caps.evaluateHotwords("a,b,c", QWEN_CAPS);
  eq(state.engineMaxItems, 20);
  eq(state.engineMaxChars, 100);
  const whisper = caps.parseAsrCapabilities({
    supports_hotwords: true,
    hotwords_limit_kind: "best_effort",
    hotwords_max_items: 0,
    hotwords_max_chars: 200,
  });
  const wState = caps.evaluateHotwords("a", whisper);
  eq(wState.engineMaxItems, 50, "条数没声明 → 回落配置层");
  eq(wState.engineMaxChars, 200);
  eq(caps.evaluateHotwords("a", null).engineMaxItems, 50);
  eq(caps.evaluateHotwords("a", null).engineMaxChars, 500);
});
check("E10 21 词在显式 qwen3 下被拦，且提示数字是 20 / 100 而不是 50 / 500", () => {
  const words = Array.from({ length: 21 }, (_, index) => "w" + index);
  const state = caps.evaluateHotwords(words, QWEN_CAPS);
  eq(state.items, 21);
  eq(state.blocked, true);
  eq(state.blockReason, "engine");
  eq(state.engineMaxItems, 20, "文案里的上限");
  ok(state.engineMaxItems !== 50, "绝不能印配置层的 50");
});
check("E11 auto 档不按引擎侧硬拦，只给 warn.auto", () => {
  const words = Array.from({ length: 21 }, (_, index) => "w" + index);
  const state = caps.evaluateHotwords(words, QWEN_CAPS, { isAuto: true });
  eq(state.engineOver, true);
  eq(state.blocked, false, "auto 不锁死");
  eq(state.blockReason, "");
  eq(state.warnKind, "auto");
});
check("E12 auto 档仍按配置层 50 / 500 硬拦", () => {
  const many = Array.from({ length: 51 }, (_, index) => "w" + index);
  const state = caps.evaluateHotwords(many, QWEN_CAPS, { isAuto: true });
  eq(state.blocked, true);
  eq(state.blockReason, "global");
  eq(state.warnKind, "", "被拦时不再叠一条 warn");
});
check("E13 warnKind：显式引擎下三种后果各归其位", () => {
  const words = ["a", "b", "c"];
  const slow = caps.parseAsrCapabilities({ supports_hotwords: true, hotwords_limit_kind: "slow_down", hotwords_max_items: 2 });
  const best = caps.parseAsrCapabilities({ supports_hotwords: true, hotwords_limit_kind: "best_effort", hotwords_max_items: 2 });
  eq(caps.evaluateHotwords(words, slow).warnKind, "slow_down");
  eq(caps.evaluateHotwords(words, best).warnKind, "best_effort");
  eq(caps.evaluateHotwords(words, QWEN_CAPS).warnKind, "", "hard_cut 被拦，不给 warn");
  eq(caps.evaluateHotwords(["a"], slow).warnKind, "", "没超限就没有提示");
});
check("E14 warnKind 的每个取值都有中英字典键", () => {
  for (const kind of ["slow_down", "best_effort", "auto"]) {
    const key = "asr.hotwords.warn." + kind;
    ok(key in zhCN, key + " zh");
    ok(key in enUS, key + " en");
  }
});
check("E15 LID 体积文案与后端 model_catalog 的 103.6 MB 对齐", () => {
  ok(String(zhCN["asr.manager.lid.hint"]).includes("100"), "zh 仍是 40 MB？");
  ok(String(enUS["asr.manager.lid.hint"]).includes("100"), "en 仍是 40 MB？");
  ok(!String(zhCN["asr.manager.lid.hint"]).includes("40 MB"), "zh 不许再出现 40 MB");
  ok(!String(enUS["asr.manager.lid.hint"]).includes("40 MB"), "en 不许再出现 40 MB");
});
/* ====================== F. 第二轮返修判据（AGY 二次审码 + 看图盲审 P1） ====================== */

check("F01 resolveEngineForSelectedModel：auto / 空 / 已匹配 / 模型无引擎 一律不动", () => {
  eq(caps.resolveEngineForSelectedModel("auto", "qwen3-asr"), null);
  eq(caps.resolveEngineForSelectedModel("", "qwen3-asr"), null);
  eq(caps.resolveEngineForSelectedModel("qwen3-asr", "qwen3-asr"), null);
  eq(caps.resolveEngineForSelectedModel("qwen3-asr", ""), null, "模型行没声明引擎 → 不动");
  eq(caps.resolveEngineForSelectedModel("qwen3-asr", "  QWEN3-ASR  "), null, "大小写 / 空白归一");
});
check("F02 resolveEngineForSelectedModel：显式引擎 + 异引擎模型必须同步切引擎", () => {
  eq(caps.resolveEngineForSelectedModel("qwen3-asr", "faster-whisper"), "whisper", "写回配置的一律是规范名");
  eq(caps.resolveEngineForSelectedModel("qwen3-asr", "whisper"), "whisper");
  eq(caps.resolveEngineForSelectedModel("faster-whisper", "parakeet"), "parakeet");
  eq(caps.resolveEngineForSelectedModel("parakeet", "qwen3-asr"), "qwen3-asr");
  eq(caps.resolveEngineForSelectedModel("faster-whisper", "whisper"), null, "别名与规范名是同一个引擎");
});
check("F03 牙齿：两个方向缺任何一边都会留下必报 VALIDATION 的组合", () => {
  eq(caps.resolveEngineForSelectedModel("qwen3-asr", "faster-whisper"), "whisper", "换模型必须换引擎");
  eq(
    caps.resolveSettingsModelForEngine(E_ROWS, "faster-whisper", "qwen3-asr-0.6b"),
    "large-v3-turbo",
    "换引擎必须换模型",
  );
});
check("F04 QC 只有一个名字：筛选片与卡片标题同键，且不许留第二份 chip 词条", () => {
  const meta = logic.qcKindMeta("unaligned_words");
  eq(Object.keys(meta).sort(), ["hintKey", "labelKey"], "qcKindMeta 不许再吐 chipKey");
  ok(!("subtitle.qc.kind.unaligned_words.chip" in zhCN), "zh 还留着第二份 chip 词条");
  ok(!("subtitle.qc.kind.unaligned_words.chip" in enUS), "en 还留着第二份 chip 词条");
  eq(String(zhCN[meta.labelKey]), "估算词时间");
  eq(String(enUS[meta.labelKey]), "Estimated words");
});
check("F05 单一命名后标题必须短到一行放得下", () => {
  const meta = logic.qcKindMeta("unaligned_words");
  const zh = String(zhCN[meta.labelKey]);
  const en = String(enUS[meta.labelKey]);
  ok(zh.length <= 8, "zh " + zh.length + ": " + zh);
  ok(en.length <= 20, "en " + en.length + ": " + en);
});
check("F06 「默认」只属于用户实际选中的那一档，静态描述不许自称默认", () => {
  const zh = String(zhCN["asr.model.large-v3-turbo.label"]);
  const en = String(enUS["asr.model.large-v3-turbo.label"]);
  ok(!zh.includes("推荐"), "zh: " + zh);
  ok(!/recommend/i.test(en), "en: " + en);
  ok(!zh.includes("默认"), "静态描述不许自称默认: " + zh);
  ok(!/default/i.test(en), "静态描述不许自称 default: " + en);
  ok(String(zhCN["asr.manager.current"]).includes("当前默认"), "「当前默认」只留给用户选中的那一档");
  ok(/current default/i.test(String(enUS["asr.manager.current"])), String(enUS["asr.manager.current"]));
});
check("F07 覆盖警告英文不再靠复数动词", () => {
  const en = String(enUS["transcribe.overwrite"]);
  ok(!/of them already have/i.test(en), "en: " + en);
  ok(en.includes("{count}"), "en 必须带 {count}");
  ok(String(zhCN["transcribe.overwrite"]).includes("{count}"), "zh 必须带 {count}");
});
check("F08 伴生提示只留一条、只说真正还会一并下载的东西", () => {
  for (const dict of [zhCN, enUS]) {
    ok(!("asr.manager.companion.ready" in dict), "还留着 companion.ready");
    ok(!("asr.manager.companion.shared" in dict), "还留着 companion.shared");
    ok(!("asr.manager.companion.pending" in dict), "还留着 companion.pending");
    const missing = String(dict["asr.manager.companion.missing"]);
    ok(missing.includes("{items}"), missing);
    ok(!/主模型|main model/i.test(missing), "这一行渲染在主模型自己的卡片上，不许再提主模型: " + missing);
  }
});
check("F09 cpuSlow 已随底座迁移整体下线", () => {
  ok(!("onboard.asr.cpuSlow" in zhCN), "zh 还留着 cpuSlow");
  ok(!("onboard.asr.cpuSlow" in enUS), "en 还留着 cpuSlow");
  const plan = onboard.deriveOnboardAsrPlan(RAW_RECOMMENDED, ["qwen3-asr-1.7b"]);
  ok(plan && !("cpuSlowWarning" in plan), "计划对象不许再带 cpuSlowWarning");
});
check("F10 向导理由只讲「为什么这台机器命中这一档」，不复读模型行 note、不伪称无显卡", () => {
  const bad = [];
  for (const engine of ["qwen3-asr", "parakeet", "whisper", "auto", "generic"]) {
    const zhReason = String(zhCN[`onboard.asr.reason.${engine}`]);
    const enReason = String(enUS[`onboard.asr.reason.${engine}`]);
    if (/1:1/.test(zhReason) || /极速/.test(zhReason)) bad.push("zh 复读了模型行口径 " + engine + ": " + zhReason);
    if (/1:1 realtime/i.test(enReason) || /very fast/i.test(enReason)) bad.push("en 复读了模型行口径 " + engine + ": " + enReason);
    if (!/界面|显卡/.test(zhReason)) bad.push("zh 没讲语言环境或硬件 " + engine + ": " + zhReason);
    if (!/interface|GPU/i.test(enReason)) bad.push("en 没讲语言环境或硬件 " + engine + ": " + enReason);
    if (/没有可用显卡/.test(zhReason) || /no usable GPU/i.test(enReason)) {
      bad.push("误称机器没有可用显卡 " + engine);
    }
  }
  eq(bad, []);
});
check("F11 CTA 单一命名：useThis 词条不许再存在", () => {
  ok(!("asr.manager.useThis" in zhCN), "zh 还留着 useThis");
  ok(!("asr.manager.useThis" in enUS), "en 还留着 useThis");
  ok("asr.manager.setDefault" in zhCN && "asr.manager.setDefault" in enUS);
});
check("F12 推荐块标题词条两侧都在", () => {
  ok("onboard.asr.recommendHeading" in zhCN, "zh 缺 recommendHeading");
  ok("onboard.asr.recommendHeading" in enUS, "en 缺 recommendHeading");
  ok(/machine/i.test(String(enUS["onboard.asr.recommendHeading"])), String(enUS["onboard.asr.recommendHeading"]));
});
check("F13 热词超限文案不许再说会截断音频", () => {
  for (const key of [
    "asr.hotwords.warn.auto",
    "asr.hotwords.blocked.engine",
    "asr.hotwords.note.qwen3-asr",
  ]) {
    const zh = String(zhCN[key]);
    const en = String(enUS[key]);
    ok(!/截断音频/.test(zh), `${key} zh: ${zh}`);
    ok(!/truncate the audio/i.test(en), `${key} en: ${en}`);
  }
  const zhAuto = String(zhCN["asr.hotwords.warn.auto"]);
  const enAuto = String(enUS["asr.hotwords.warn.auto"]);
  ok(/丢弃/.test(zhAuto), "zh 必须说清多出的热词被丢弃: " + zhAuto);
  ok(/dropped/i.test(enAuto), "en 必须说清多出的热词被丢弃: " + enAuto);
});
check("F14 引擎说明压成一行", () => {
  const zh = String(zhCN["settings.asr.engine.hint"]);
  const en = String(enUS["settings.asr.engine.hint"]);
  ok(zh.length <= 32, "zh " + zh.length + ": " + zh);
  ok(en.length <= 90, "en " + en.length + ": " + en);
});
check("F15 识别语言是真源：英文界面 + 中文识别语言不许推 Parakeet", () => {
  const zh = onboard.recommendAsrForLanguage("zh");
  ok(zh && zh.engine === "qwen3-asr", "zh 必须落到 Qwen3: " + JSON.stringify(zh));
  eq(zh.model, "qwen3-asr-1.7b");
  eq(zh.alternatives, ["qwen3-asr-0.6b", "large-v3-turbo"]);
  eq(onboard.recommendAsrForLanguage("YUE").engine, "qwen3-asr", "粤语同族，且大小写归一");
  eq(onboard.recommendAsrForLanguage("en").engine, "parakeet");
  eq(onboard.recommendAsrForLanguage("ja").engine, "whisper", "Parakeet 不吃日语，不能推它");
  eq(onboard.recommendAsrForLanguage("auto"), null, "auto 回落按界面语言");
  eq(onboard.recommendAsrForLanguage(""), null);
  eq(onboard.recommendAsrForLanguage(undefined), null);
  /* 回归：后端按界面语言给的英文推荐（Parakeet）必须被中文识别语言整份顶掉。 */
  const plan = onboard.deriveOnboardAsrPlan(EN_RECOMMENDED, SPEC_NAMES, { language: "zh" });
  eq(plan.engine, "qwen3-asr");
  eq(plan.primary, "qwen3-asr-1.7b");
  ok(plan.primary !== "parakeet-tdt-0.6b-v3", "英文界面 + 中文识别语言推了 Parakeet");
  ok(!plan.alternatives.includes("parakeet-tdt-0.6b-v3"), "备选里也不许混进 Parakeet");
  eq(plan.basis, "language");
  eq(onboard.deriveOnboardAsrPlan(EN_RECOMMENDED, SPEC_NAMES).basis, "ui", "不给语言时按界面语言");
  eq(onboard.onboardReasonKey("parakeet", "language"), "onboard.asr.langReason.parakeet");
  eq(onboard.onboardReasonKey("parakeet"), "onboard.asr.reason.parakeet", "默认签名不变");
  for (const engine of ["qwen3-asr", "parakeet", "whisper", "auto", "generic"]) {
    ok(`onboard.asr.langReason.${engine}` in zhCN, "zh 缺 langReason " + engine);
    ok(`onboard.asr.langReason.${engine}` in enUS, "en 缺 langReason " + engine);
  }
});
check("F16 语种显示名两侧各 100 条，英文侧零汉字", () => {
  const keys = Object.keys(zhCN).filter((key) => key.startsWith("asr.language."));
  eq(keys.length, 100, "语种键数 " + keys.length);
  const bad = [];
  for (const key of keys) {
    if (!(key in enUS)) bad.push("en 缺 " + key);
    if (!String(zhCN[key]).trim()) bad.push("zh 空 " + key);
    const en = String(enUS[key] ?? "");
    if (!en.trim()) bad.push("en 空 " + key);
    if (/[\u4e00-\u9fff]/.test(en)) bad.push("en 有汉字 " + key + ": " + en);
  }
  eq(bad, []);
  /* 与后端 infra/languages.py 的 CODES 同源：少一条就是英文界面漏一个语种。 */
  for (const code of ["yue", "zh", "haw", "jw", "bo", "nn", "oc"]) {
    ok(`asr.language.${code}` in zhCN, "缺 " + code);
  }
});
check("F17 伴生术语 / 一屏一枚主按钮 / 识别语言传下去", () => {
  const src = readFileSync(join(SRC, "components/AsrModelManager.tsx"), "utf8");
  ok(!/伴件/.test(src), "术语必须是「伴生」，不许出现「伴件」");
  ok(/missingCompanions/.test(src), "必须只统计未下载的伴生");
  ok(/asr\.manager\.companion\.missing/.test(src), "必须走 companion.missing");
  ok(!/companion\.(ready|shared|pending)/.test(src), "三态词条必须全部下线");
  ok(/stepReady/.test(src), "必须按 stepReady 降级下载按钮");
  const page = readFileSync(join(SRC, "pages/OnboardPage.tsx"), "utf8");
  ok(/recognitionLanguage/.test(page), "向导必须把识别语言传下去");
  ok(/!modelReady/.test(page), "向导必须按 modelReady 切主按钮层级");
});
/* ============================== B. i18n 对称 ============================== */

const PHASE4B_KEYS = [];
for (const engine of ["auto", "whisper", "parakeet", "qwen3-asr", "unknown"]) {
  PHASE4B_KEYS.push(`asr.engine.${engine}`);
}
for (const key of [
  "settings.asr.engine.title",
  "settings.asr.engine.hint",
  "settings.asr.engine.note.auto",
  "settings.asr.engine.note.cpuOnly",
]) {
  PHASE4B_KEYS.push(key);
}
for (const key of [
  "count",
  "blocked.global",
  "blocked.engine",
  "warn.slow_down",
  "warn.best_effort",
  "warn.auto",
  "note.qwen3-asr",
  "note.whisper",
  "note.auto",
  "note.unknown",
  "unsupported",
]) {
  PHASE4B_KEYS.push(`asr.hotwords.${key}`);
}
/* 「empty」已随冗余占位句一起下线：0 条热词时不再印「还没有热词」。 */
for (const key of ["title", "hint", "placeholder", "save", "saved", "saveFailed"]) {
  PHASE4B_KEYS.push(`settings.asr.hotwords.${key}`);
}
for (const key of [
  "transcribe.engine",
  "transcribe.engine.follow",
  "transcribe.engine.hint",
  "transcribe.hotwords",
  "transcribe.hotwords.placeholder",
  "transcribe.hotwords.follow",
  "transcribe.hotwords.clear",
  "transcribe.hotwords.cleared",
  "transcribe.hotwords.unsupportedCount",
  "transcribe.model.hint",
]) {
  PHASE4B_KEYS.push(key);
}
for (const key of [
  "totalSize",
  "onDisk",
  "companion.missing",
  "lid.title",
  "lid.hint",
  "lid.download",
  "lid.ready",
  "lid.downloading",
  "import",
  "importing",
  "imported",
  "importPickCanceled",
  "legacy.title",
  "legacy.hint",
  "legacy.action",
  "legacy.confirm",
  "legacy.cancel",
  "legacy.cleaning",
  "legacy.freed",
]) {
  PHASE4B_KEYS.push(`asr.manager.${key}`);
}
for (const model of [
  "parakeet-tdt-0.6b-v3",
  "qwen3-asr-1.7b",
  "qwen3-asr-0.6b",
  "qwen3-forced-aligner-0.6b",
  "silero-vad",
  "lid-whisper-tiny",
]) {
  PHASE4B_KEYS.push(`asr.model.${model}.label`, `asr.model.${model}.note`);
}
for (const key of [
  "primary",
  "alternatives",
  "reason.qwen3-asr",
  "reason.parakeet",
  "reason.whisper",
  "reason.auto",
  "reason.generic",
  "recommendHeading",
  "fallback",
  "accel.ready",
  "accel.willInstall",
  "accel.cpu",
  "accel.cpuAuto",
]) {
  PHASE4B_KEYS.push(`onboard.asr.${key}`);
}
for (const key of [
  "title",
  "status.vulkan",
  "status.cpu",
  "status.none",
  "mode.vulkan",
  "mode.cpu",
  "mode.none",
  "version",
  "unhealthy",
  "warmup",
  "install",
  "reinstall",
  "installVulkan",
  "installCpu",
  "import",
  "importing",
  "pickCanceled",
  "imported",
  "refresh",
  "cancel",
  "installing",
  "ready",
  "done",
]) {
  PHASE4B_KEYS.push(`settings.asr.runtime.${key}`);
}
for (const key of ["settings.asr.device.auto", "settings.asr.device.cpu", "settings.asr.device.title", "settings.asr.device.hint"]) {
  PHASE4B_KEYS.push(key);
}
for (const key of [
  "jobs.kind.runtime.install",
  "err.LEGACY_CLEAN_CONFIRM",
  "err.RUNTIME_VARIANT",
  "err.RUNTIME_ZIP_REQUIRED",
  "err.MODEL_FILE_REQUIRED",
]) {
  PHASE4B_KEYS.push(key);
}
for (const key of ["filter", "filter.all", "filter.count", "rowFlag"]) {
  PHASE4B_KEYS.push(`subtitle.qc.${key}`);
}
for (const kind of [
  "empty",
  "negative",
  "overlap",
  "too_short",
  "too_long",
  "too_many_chars",
  "unaligned_words",
  "big_gap",
  "unknown",
]) {
  PHASE4B_KEYS.push(`subtitle.qc.kind.${kind}.label`, `subtitle.qc.kind.${kind}.hint`);
}

check("B01 zh-CN / en-US 键集合 100% 对称", () => {
  const zh = Object.keys(zhCN).sort();
  const en = Object.keys(enUS).sort();
  const onlyZh = zh.filter((key) => !(key in enUS));
  const onlyEn = en.filter((key) => !(key in zhCN));
  eq(onlyZh, [], "只在 zh-CN");
  eq(onlyEn, [], "只在 en-US");
  eq(zh.length, en.length);
});
check("B02 Phase 4B 键两侧都在且非空", () => {
  const missing = [];
  const empty = [];
  for (const key of PHASE4B_KEYS) {
    if (!(key in zhCN) || !(key in enUS)) {
      missing.push(key);
      continue;
    }
    if (!String(zhCN[key]).trim() || !String(enUS[key]).trim()) empty.push(key);
  }
  eq(missing, [], "缺键");
  eq(empty, [], "空值");
  ok(PHASE4B_KEYS.length >= 70, "键数 " + PHASE4B_KEYS.length);
});
check("B03 en-US 的 Phase 4B 键不含汉字", () => {
  const dirty = PHASE4B_KEYS.filter((key) => key in enUS && /[\u4e00-\u9fff]/.test(String(enUS[key])));
  eq(dirty, []);
});
check("B04 语义键与实际会被用到的键对得上", () => {
  for (const engine of ["qwen3-asr", "parakeet", "faster-whisper", "auto"]) {
    ok(onboard.onboardReasonKey(engine) in enUS, "reason " + engine);
    ok(onboard.onboardReasonKey(engine, "language") in enUS, "langReason " + engine);
    ok(onboard.asrEngineLabelKey(engine) in enUS, "label " + engine);
  }
  ok(onboard.onboardReasonKey("mystery") in enUS);
  ok(onboard.asrEngineLabelKey("mystery") in enUS);
  for (const kind of logic.QC_KINDS) {
    const meta = logic.qcKindMeta(kind);
    ok(meta.labelKey in enUS, meta.labelKey);
    ok(meta.hintKey in enUS, meta.hintKey);
  }
  const unknown = logic.qcKindMeta("mystery");
  ok(unknown.labelKey in enUS);
  ok(unknown.hintKey in enUS);
});

/* ============================== C. 裸中文闸 ============================== */

/**
 * 冻结白名单：Showcase 与 M2AcceptancePanel 已退役，desktop/src 达到零裸中文。
 * **任何文件出现裸中文都必须红。**
 */
const FROZEN_ALLOW = new Set();
/** 字典目录整体豁免：zh-CN 按设计就是中文；en-US 另有一条更严的专用闸（见 C03）。 */
const I18N_DIR = join("i18n") + sep;
/** 本文件自己住在 src/tests/，它不是界面源码。 */
const TESTS_DIR = join("tests") + sep;

const sourceFiles = walkFiles(SRC, [".ts", ".tsx"], []);
const perFile = new Map();
for (const full of sourceFiles) {
  const rel = relative(SRC, full);
  perFile.set(rel, chineseStrings(readFileSync(full, "utf8"), full));
}

check("C00 扫描器自证：zh-CN 词典必须被数出且冻结白名单已清零", () => {
  eq(FROZEN_ALLOW.size, 0, "FROZEN_ALLOW 必须为空");
  const zhHits = perFile.get(join("i18n", "zh-CN.ts"));
  if (!zhHits) throw new Error("i18n/zh-CN.ts 不在扫描域里");
  ok(zhHits.length > 100, "i18n/zh-CN.ts 应有 >100 条中文，实际 " + zhHits.length + " —— 扫描器可能坏了");
});
check("C00b 扫描器自证：合成样本必须被命中", () => {
  const hits = chineseStrings(
    "const a = '中文'; const b = `模板${x}中文`; const c = <span>文字</span>;",
    "probe.tsx",
  );
  ok(hits.length >= 3, "合成样本命中数 " + hits.length);
  eq(chineseStrings("// 注释里的中文不算\nconst a = 1;", "probe.ts").length, 0, "注释不在扫描域");
});
check("C01 界面源码（除冻结白名单与字典目录）零裸中文", () => {
  const offenders = [];
  for (const [rel, hits] of perFile) {
    if (!hits.length) continue;
    if (FROZEN_ALLOW.has(rel)) continue;
    if (rel.startsWith(I18N_DIR)) continue;
    if (rel.startsWith(TESTS_DIR)) continue;
    offenders.push(rel + " x" + hits.length + " 首条 L" + hits[0].line + " " + hits[0].text);
  }
  eq(offenders, []);
});
/**
 * 扫描域自证：目录遍历若静默漏掉一个子树，上面几条会一起变成恒真。
 * 所以这里点名要求「本次改过的文件必须真的在扫描域里」。
 */
check("C04 扫描域确实覆盖到本次改过的文件", () => {
  const required = [
    join("pages", "asr-capabilities.ts"),
    join("pages", "onboard-asr.ts"),
    join("pages", "subtitle-logic.ts"),
    join("pages", "SubtitlePage.tsx"),
    join("pages", "OnboardPage.tsx"),
    join("pages", "subtitle", "TranscribeDialog.tsx"),
    join("pages", "settings", "AsrSettingsSection.tsx"),
    join("components", "AsrModelManager.tsx"),
    join("panels", "SubtitleTablePanel.tsx"),
    join("panels", "subtitle-menu.ts"),
    join("i18n", "zh-CN.ts"),
    join("i18n", "en-US-pages.ts"),
  ];
  const absent = required.filter((rel) => !perFile.has(rel));
  eq(absent, [], "这些文件必须被扫到");
  ok(perFile.size > 100, "扫描文件数 " + perFile.size + " 明显偏少，遍历可能漏了子树");
});
check("C02 冻结白名单之外没有新增裸中文文件", () => {
  const withHan = [...perFile].filter(([, hits]) => hits.length > 0).map(([rel]) => rel);
  const unexpected = withHan.filter((rel) => !FROZEN_ALLOW.has(rel) && !rel.startsWith(I18N_DIR));
  eq(unexpected, []);
});
check("C03 en-US 字典除语言名外零汉字", () => {
  const allowed = new Set(["简体中文"]);
  const dirty = [];
  for (const [rel, hits] of perFile) {
    if (!rel.startsWith(I18N_DIR)) continue;
    if (!rel.startsWith(join("i18n", "en-US"))) continue;
    for (const hit of hits) {
      const text = hit.text.trim();
      if (allowed.has(text)) continue;
      dirty.push(rel + " L" + hit.line + " " + text);
    }
  }
  eq(dirty, []);
});

/* ========================= D. TranscribeDialog 边界 ========================= */

const dialogPath = join(SRC, "pages", "subtitle", "TranscribeDialog.tsx");
const dialogText = readFileSync(dialogPath, "utf8");

check("D01 TranscribeDialog 绝不写 app.settings.put", () => {
  const source = ts.createSourceFile(dialogPath, dialogText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) && node.text === "app.settings.put") found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  eq(found, []);
});
check("D02 TranscribeDialog 保留既有 testid 并带上新增控件", () => {
  for (const id of [
    "transcribe-dialog",
    "transcribe-scope",
    "transcribe-overwrite",
    "transcribe-model",
    "transcribe-language",
    "transcribe-vad",
    "transcribe-words",
    "transcribe-force",
    "transcribe-start",
    "transcribe-engine",
    "transcribe-hotwords",
    "transcribe-hotwords-clear",
    "transcribe-hotwords-unsupported",
    "transcribe-device-stat",
  ]) {
    ok(dialogText.includes('"' + id + '"'), "缺 testid " + id);
  }
});
check("D03 TranscribeDialog 用纯逻辑组参数（不手搓 payload）", () => {
  ok(dialogText.includes("buildTranscribeStartParams"), "必须走纯逻辑层");
  ok(!dialogText.includes("transcribe.start\", {"), "不许手搓 transcribe.start 载荷");
});
check("D04 TranscribeDialog 顶部胶囊不再印 CUDA", () => {
  /** 只看字符串字面量：注释里解释「为什么不再印 CUDA」是允许的。 */
  const source = ts.createSourceFile(dialogPath, dialogText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const dirty = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (/CUDA/i.test(node.text)) dirty.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  eq(dirty, [], "字符串字面量里不许再出现 CUDA");
  ok(
    dialogText.includes("transcribe.device.vulkan") &&
      dialogText.includes("transcribe.device.cpu") &&
      dialogText.includes("transcribe.device.auto"),
    "三档标签必须走字典键，不再硬编码 VULKAN / CPU / AUTO 全大写字面量",
  );
  ok(!dialogText.includes('t("transcribe.device",'), "旧键 transcribe.device（算力 {device}）已下线");
  ok(!dialogText.includes("transcribe.global.hint"), "语言下拉下方的重复提示行已删");
  ok(dialogText.includes("parseRuntimeHardware"), "必须读 backend_mode 真源");
});
check("D05 TranscribeDialog 修掉了实参顺序反掉的 resolveDialogModelForEngine", () => {
  ok(
    dialogText.includes("resolveDialogModelForEngine(rows, engine, current, globalModel)"),
    "签名是 (rows, engine, model, globalModel)，调用必须同序",
  );
});

/* ================== G. CrispASR 底座迁移（Batch 4） ================== */

const GONE_KEYS = [
  "onboard.step.cuda",
  "onboard.step.cuda.title",
  "onboard.step.cuda.detail.no_nvidia",
  "onboard.step.cuda.detail.ready",
  "onboard.step.cuda.detail.ready_cpu_mode",
  "onboard.step.cuda.detail.cpu_mode",
  "onboard.step.cuda.detail.installable",
  "onboard.step.cuda.hint.installable",
  "onboard.cuda.title",
  "onboard.cuda.hint",
  "onboard.cuda.noNvidia",
  "onboard.cuda.ready",
  "onboard.cuda.install",
  "onboard.cuda.skipCpu",
  "onboard.cuda.installing",
  "onboard.cuda.cpuSelected",
  "settings.asr.compute.auto",
  "settings.asr.compute.float16",
  "settings.asr.compute.float32",
  "settings.asr.compute.hint",
  "settings.asr.compute.int8",
  "settings.asr.compute.int8_float16",
  "settings.asr.compute.title",
  "settings.asr.cuda.started",
  "settings.asr.device.cuda",
  "settings.asr.hardware.cudaMissing",
  "settings.asr.hardware.cudaReady",
  "settings.asr.hardware.effective",
  "settings.asr.hardware.effective.same",
  "settings.asr.hardware.noNvidia",
  "settings.asr.hardware.refresh",
  "settings.asr.hardware.title",
  "settings.asr.engine.note.partial",
  "asr.engine.faster-whisper",
  "asr.hotwords.note.parakeet",
  "asr.hotwords.note.faster-whisper",
  "onboard.asr.reason.faster-whisper",
  "onboard.asr.cpuSlow",
  "err.CUDA_INSTALL_UNSUPPORTED",
  "asr.model.tiny.label",
  "asr.model.tiny.note",
  "asr.model.small.label",
  "asr.model.medium.label",
  "asr.model.large-v3.label",
  "asr.model.large-v3.note",
];

check("G01 过期字典键两侧都已删除", () => {
  const left = [];
  for (const key of GONE_KEYS) {
    if (key in zhCN) left.push("zh " + key);
    if (key in enUS) left.push("en " + key);
  }
  eq(left, []);
});

check("G02 parseRuntimeHardware：backend_mode 只认三态", () => {
  const empty = caps.parseRuntimeHardware(undefined);
  eq(empty.backendMode, "none");
  eq(empty.hasNvidia, false);
  eq(empty.runtimeReady, false);
  eq(empty.runtimeActiveVariant, "none");
  eq(empty.runtimeVariant, "none");
  eq(empty.runtimeInstalled, {});
  eq(empty.cpuThreads, 0);

  const vulkan = caps.parseRuntimeHardware({
    backend_mode: "VULKAN",
    has_nvidia: true,
    cuda_ready: true,
    gpu_name: "RTX 4060",
    cpu_threads: 12.9,
    runtime_version: "0.4.1",
    runtime_ready: true,
    runtime_active_variant: "vulkan",
    runtime_installed: { vulkan: true, cpu: false, junk: "x" },
    vulkan_unhealthy: true,
    vulkan_unhealthy_reason: "device lost",
    needs_warmup_hint: true,
    gpu_devices: ["RTX 4060", "  ", 3],
  });
  eq(vulkan.backendMode, "vulkan");
  eq(vulkan.hasNvidia, true);
  eq(vulkan.gpuName, "RTX 4060");
  eq(vulkan.cpuThreads, 12, "小数截断");
  eq(vulkan.runtimeVersion, "0.4.1");
  eq(vulkan.runtimeReady, true);
  eq(vulkan.runtimeInstalled, { vulkan: true, cpu: false }, "非布尔值丢弃");
  eq(vulkan.vulkanUnhealthy, true);
  eq(vulkan.vulkanUnhealthyReason, "device lost");
  eq(vulkan.needsWarmupHint, true);
  eq(vulkan.gpuDevices, ["RTX 4060"]);

  eq(caps.parseRuntimeHardware({ backend_mode: "cpu" }).backendMode, "cpu");
  eq(caps.parseRuntimeHardware({ backend_mode: "cuda" }).backendMode, "none", "拼错的值不许当成显卡加速");
  eq(caps.parseRuntimeHardware({ backend_mode: "" }).backendMode, "none");
  eq(caps.parseRuntimeHardware([]).backendMode, "none");
});

/**
 * 真后端 `service.py:transcribe_hardware` 下发的 `gpu_devices` / `vulkan_gpus` 是
 * `crispasr.exe --diagnostics` 的**原样对象数组**。旧实现用 `readStringList` 直接跳过非字符串
 * 元素，真机上会把整个显卡列表洗成 `[]` —— 这条判据就是钉死那个回归。
 */
check("G02b gpu_devices / vulkan_gpus 对象数组：desc 优先、空白回退 name、独显优先于核显", () => {
  const devices = [
    { device_index: 1, kind: "igpu", name: "Vulkan1", desc: "Intel(R) UHD Graphics" },
    { device_index: 0, kind: "gpu", name: "Vulkan0", desc: "NVIDIA GeForce RTX 4060 Laptop GPU" },
    /** desc 是空白串：必须 strip 后回退到 name，不能把这台设备整个丢掉。 */
    { device_index: 2, kind: "igpu", name: "Vulkan2", desc: "   " },
    /** desc 与 name 都空白 → 这台设备没有可读名，整条丢弃。 */
    { device_index: 3, kind: "gpu", name: "  " },
    /** 与独显同名：去重后必须只剩一条，且保留先出现的独显那一条。 */
    { device_index: 4, kind: "igpu", name: "Vulkan4", desc: "NVIDIA GeForce RTX 4060 Laptop GPU" },
    null,
    "legacy-string",
  ];
  const hw = caps.parseRuntimeHardware({
    backend_mode: "vulkan",
    gpu_devices: devices,
    vulkan_gpus: devices,
  });
  eq(hw.gpuDevices, [
    "NVIDIA GeForce RTX 4060 Laptop GPU",
    "Intel(R) UHD Graphics",
    "Vulkan2",
    "legacy-string",
  ]);
  eq(hw.vulkanGpus, hw.gpuDevices, "后端两个键同源，前端也必须同源");
  eq(hw.gpuDevices[0], "NVIDIA GeForce RTX 4060 Laptop GPU", "设置页取 [0] 当卡名，必须是独显");
  ok(!hw.gpuDevices.includes("Vulkan0"), "name 只是 Vulkan 枚举序号，有人可读 desc 时绝不许印它");
  eq(caps.parseRuntimeHardware({ gpu_devices: "nope" }).gpuDevices, []);
  eq(caps.parseRuntimeHardware({}).vulkanGpus, []);
});

check("G03 parseLegacyScan：以实读条目为准，不渲染空横幅", () => {
  eq(caps.parseLegacyScan(undefined), { hasLegacy: false, totalBytes: 0, totalLabel: "", items: [] });
  const lying = caps.parseLegacyScan({ has_legacy: true, total_bytes: 999, items: [] });
  eq(lying.hasLegacy, false, "后端说有、实读到 0 条 → 不渲染");
  eq(lying.totalBytes, 999, "体积仍然如实带回来");

  const real = caps.parseLegacyScan({
    has_legacy: true,
    total_bytes: 1024,
    total_label: "1.0 KB",
    items: [
      { name: " faster-whisper ", path: "C:/a", bytes: 1000 },
      { name: "", bytes: 5 },
      null,
      { name: "parakeet", path: "C:/b", bytes: -3, label: "24 B" },
    ],
  });
  eq(real.hasLegacy, true);
  eq(real.totalLabel, "1.0 KB");
  eq(real.items.length, 2);
  eq(real.items[0], { name: "faster-whisper", path: "C:/a", bytes: 1000, label: "" });
  eq(real.items[1].bytes, 0, "负数夹到 0");
  eq(caps.parseLegacyItems("x"), []);
});

const onboardText = readFileSync(join(SRC, "pages", "OnboardPage.tsx"), "utf8");
const settingsText = readFileSync(join(SRC, "pages", "settings", "AsrSettingsSection.tsx"), "utf8");
const managerText = readFileSync(join(SRC, "components", "AsrModelManager.tsx"), "utf8");
const contractText = readFileSync(join(DESKTOP, "shared", "ipc-contract.ts"), "utf8");
const jobLabelsText = readFileSync(join(SRC, "panels", "jobs", "job-labels.ts"), "utf8");
const jobsLogicText = readFileSync(join(SRC, "panels", "jobs-logic.ts"), "utf8");
const statusBarText = readFileSync(join(SRC, "components", "StatusBar.tsx"), "utf8");

check("G04 向导与当前五步一致，CUDA 那一步连根拔掉", () => {
  const stepKeys = Array.from(
    onboardText.matchAll(/\{ key: "([a-z]+)", titleKey: "[^"]+"/g),
    (m) => m[1],
  );
  eq(
    stepKeys,
    ["ffmpeg", "asr", "llm", "bili", "done"],
    "STEPS 必须是当前 5 项: " + JSON.stringify(stepKeys),
  );
  ok(!stepKeys.includes("cuda"), "STEPS 里不许再有 cuda");
  ok(!onboardText.includes('key: "cuda"'), "STEPS 里不许再有 cuda");
  ok(!onboardText.includes("transcribe.cuda.install"), "不许再调旧 RPC");
  ok(!onboardText.includes("installCuda") && !onboardText.includes("skipCuda"), "旧动作函数必须删干净");
  ok(!onboardText.includes("renderStep3") || !onboardText.includes("renderStep5"), "不允许留旧分步的残余函数");
  ok(!/setIndex\(4\)/.test(onboardText), "硬编码 setIndex(4) 会越界");
  ok(
    onboardText.includes("setIndex(STEPS.length - 1)") ||
      onboardText.includes("Math.min(STEPS.length - 1,"),
    "跳转必须按 STEPS 长度算",
  );
  ok(onboardText.includes("parseRuntimeHardware"), "加速现状必须读 backend_mode");
  ok(onboardText.includes('data-testid="onboard-asr-accel"'), "加速现状那一行必须可测");
});

check("G05 设置页硬件卡改叫推理底座，精度行彻底删除", () => {
  ok(!settingsText.includes("settings.asr.compute"), "精度下拉不许再渲染");
  ok(!settingsText.includes("compute_type"), "不许再写 compute_type");
  ok(!settingsText.includes("settings.asr.hardware"), "旧硬件卡词条不许再用");
  ok(!settingsText.includes("transcribe.cuda.install"), "旧 RPC 不许再调");
  ok(settingsText.includes("settings.asr.runtime."), "必须用新的 runtime 词条");
  ok(settingsText.includes("transcribe.runtime.install"), "必须能装底座");
  ok(settingsText.includes("transcribe.runtime.import"), "必须能导入本地底座");
  ok(
    settingsText.includes("transcribe.runtime.status") || settingsText.includes("transcribe.hardware"),
    "必须读底座状态（transcribe.hardware 已带 runtime_* 全量字段）",
  );
  ok(settingsText.includes('data-testid="settings-asr-hardware"'), "硬件卡 testid 必须保留");
  ok(settingsText.includes("asr.hotwords.unsupported"), "引擎不吃热词时必须说明");
});

check("G06 模型管理区：导入本地模型 + 旧残留两步确认", () => {
  for (const rpc of ["transcribe.model.import", "transcribe.legacy.scan", "transcribe.legacy.clean"]) {
    ok(managerText.includes(rpc), "缺 RPC " + rpc);
  }
  for (const id of [
    "asr-manager-import",
    "asr-legacy-banner",
    "asr-legacy-items",
    "asr-legacy-clean",
    "asr-legacy-confirm",
    "asr-legacy-cancel",
    "asr-legacy-freed",
  ]) {
    ok(managerText.includes('"' + id + '"'), "缺 testid " + id);
  }
  ok(managerText.includes("confirmed: true"), "删除必须带确认位");
  ok(managerText.includes("asr-stage-"), "下载中必须显示真实阶段");
});

check("G07 ipc-contract 登记了 6 个新 RPC", () => {
  for (const rpc of [
    "transcribe.runtime.status",
    "transcribe.runtime.install",
    "transcribe.runtime.import",
    "transcribe.model.import",
    "transcribe.legacy.scan",
    "transcribe.legacy.clean",
  ]) {
    ok(contractText.includes('"' + rpc + '"'), "缺 " + rpc);
  }
  ok(contractText.includes("asr_runtime"), "AppInfo.deps 必须带 asr_runtime");
});

check("G08 runtime.install 进得了任务面板", () => {
  ok(jobLabelsText.includes('"runtime.install"'), "缺 job kind 词条");
  ok(jobsLogicText.includes('kind === "runtime.install"'), "缺分桶规则");
  ok(zhCN["jobs.kind.runtime.install"] && enUS["jobs.kind.runtime.install"], "两侧词典都要有");
});

check("G09 状态栏只改文案，testid 与键名保留", () => {
  ok(statusBarText.includes('data-testid="status-cuda"'), "testid 不许动");
  for (const key of ["statusbar.hardware.cuda.ready", "statusbar.hardware.cuda.missing", "statusbar.hardware.cuda.unknown"]) {
    ok(!/CUDA/.test(String(zhCN[key])), key + " zh 还印着 CUDA");
    ok(!/CUDA/.test(String(enUS[key])), key + " en 还印着 CUDA");
  }
});

/* ------------------------------------------------------------------ 收尾 */

const total = passed + failures.length;
process.stdout.write("passed=" + passed + " failed=" + failures.length + " total=" + total + "\n");
for (const line of failures) process.stdout.write("FAIL " + line + "\n");
process.stdout.write(failures.length === 0 ? "VERDICT PASS\n" : "VERDICT FAIL\n");
process.exit(failures.length === 0 ? 0 : 1);
