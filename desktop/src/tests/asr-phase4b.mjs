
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
  eq(caps.ASR_ENGINE_IDS, ["auto", "faster-whisper", "parakeet", "qwen3-asr"]);
});
check("A02 isAsrEngineId 只认真值", () => {
  ok(caps.isAsrEngineId("parakeet"));
  ok(!caps.isAsrEngineId("whisper"));
  ok(!caps.isAsrEngineId(1));
  ok(!caps.isAsrEngineId(null));
});
check("A03 coerceEngine 归一化 + 回落", () => {
  eq(caps.coerceEngine("  Parakeet ", "auto"), "parakeet");
  eq(caps.coerceEngine("nope", "auto"), "auto");
  eq(caps.coerceEngine(undefined, ""), "");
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
    "faster-whisper",
    "mystery",
  ]);
  eq(caps.groupModelsByEngine(rows)[0].rows.length, 2);
  eq(caps.groupModelsByEngine([]), []);
});
check("A17 rowsForEngine：空串 / auto = 全部", () => {
  eq(caps.rowsForEngine(rows, "").length, 5);
  eq(caps.rowsForEngine(rows, "auto").length, 5);
  eq(caps.rowsForEngine(rows, "parakeet").map((row) => row.name), ["parakeet-tdt"]);
  eq(caps.rowsForEngine(rows, " PARAKET ").length, 0);
});
check("A18 isModelInEngine / coerceModelForEngine 绝不带错配发出去", () => {
  ok(caps.isModelInEngine(rows, "parakeet-tdt", "parakeet"));
  ok(!caps.isModelInEngine(rows, "parakeet-tdt", "qwen3-asr"));
  ok(!caps.isModelInEngine(rows, "nope", "parakeet"));
  ok(caps.isModelInEngine(rows, "anything", ""));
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
  eq(state.noteKey, "");
});
check("A20 显式引擎 + 模型自身能力 → cpuOnly 说明", () => {
  const state = caps.resolveEngineControlState(rows, "parakeet", "parakeet-tdt");
  eq(state.engine, "parakeet");
  eq(state.deviceEnabled, false);
  eq(state.computeEnabled, false);
  eq(state.noteKey, "settings.asr.engine.note.cpuOnly");
});
check("A21 部分禁用 → partial；auto → auto 说明", () => {
  const partial = caps.parseAsrModelRow({
    name: "p2",
    engine: "parakeet",
    capabilities: { supports_gpu: true, supports_compute_type: false },
  });
  eq(caps.resolveEngineControlState([partial], "parakeet", "p2").noteKey, "settings.asr.engine.note.partial");
  eq(caps.resolveEngineControlState(rows, "auto", "").noteKey, "settings.asr.engine.note.auto");
});
check("A22 模型不属于该引擎时按该引擎聚合", () => {
  const state = caps.resolveEngineControlState(rows, "parakeet", "large-v3-turbo");
  eq(state.deviceEnabled, false, "parakeet 组内全是 false");
});
check("A23 非法引擎回落 auto", () => {
  eq(caps.resolveEngineControlState(rows, "bogus", "").engine, "auto");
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
};

check("A31 parseRecommendedAsr 结构上不带 reason / note", () => {
  const parsed = onboard.parseRecommendedAsr(RAW_RECOMMENDED);
  eq(parsed, {
    engine: "qwen3-asr",
    model: "qwen3-asr-1.7b",
    label: "Qwen3-ASR 1.7B",
    alternatives: ["qwen3-asr-0.6b", "large-v3-turbo", "qwen3-asr-0.6b"],
    cpuSlowWarning: true,
    hasNvidia: true,
  });
  ok(!("reason" in parsed), "reason 不许进计划对象");
  ok(!("note" in parsed), "note 不许进计划对象");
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
  eq(plan.cpuSlowWarning, true);
  eq(plan.hasNvidia, true);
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
  eq(onboard.onboardReasonKey("faster-whisper"), "onboard.asr.reason.faster-whisper");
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
  eq(logic.buildTranscribeStartParams({ projectIds: ["p"], vad: 1 }).vad, null);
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
  eq(caps.pickDefaultModelForEngine(E_ROWS, "faster-whisper"), "large-v3-turbo");
  eq(caps.pickDefaultModelForEngine(E_ROWS, "parakeet"), "parakeet-tdt-0.6b-v3", "都没下 → 列表第一个");
  eq(caps.pickDefaultModelForEngine(E_ROWS, "mystery"), "");
  eq(caps.pickDefaultModelForEngine([], "qwen3-asr"), "");
});

check("E02 resolveDialogModelForEngine：显式引擎绝不留空落回不匹配的全局模型", () => {
  eq(caps.resolveDialogModelForEngine(E_ROWS, "qwen3-asr", "", "large-v3-turbo"), "qwen3-asr-0.6b");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "qwen3-asr", "large-v3-turbo", "large-v3-turbo"), "qwen3-asr-0.6b", "旧模型不属于该引擎");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "faster-whisper", "", "large-v3-turbo"), "", "全局模型属于该引擎 → 可留空");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "faster-whisper", "large-v3-turbo", "large-v3-turbo"), "large-v3-turbo");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "", "parakeet-tdt-0.6b-v3", "large-v3-turbo"), "parakeet-tdt-0.6b-v3", "跟随全局不动");
  eq(caps.resolveDialogModelForEngine(E_ROWS, "auto", "parakeet-tdt-0.6b-v3", "large-v3-turbo"), "parakeet-tdt-0.6b-v3");
});

check("E03 resolveDialogModelForEngine 的结果永远自洽（穷举）", () => {
  const bad = [];
  for (const engine of ["qwen3-asr", "parakeet", "faster-whisper"]) {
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
  eq(caps.resolveEngineForSelectedModel("qwen3-asr", "faster-whisper"), "faster-whisper");
  eq(caps.resolveEngineForSelectedModel("faster-whisper", "parakeet"), "parakeet");
  eq(caps.resolveEngineForSelectedModel("parakeet", "qwen3-asr"), "qwen3-asr");
});
check("F03 牙齿：两个方向缺任何一边都会留下必报 VALIDATION 的组合", () => {
  eq(caps.resolveEngineForSelectedModel("qwen3-asr", "faster-whisper"), "faster-whisper", "换模型必须换引擎");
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
check("F06 large-v3-turbo 不再自称「推荐」（与向导主推项撞车）", () => {
  const zh = String(zhCN["asr.model.large-v3-turbo.label"]);
  const en = String(enUS["asr.model.large-v3-turbo.label"]);
  ok(!zh.includes("推荐"), "zh: " + zh);
  ok(!/recommend/i.test(en), "en: " + en);
  ok(zh.includes("通用"), "zh 必须有替代说法");
  ok(/general/i.test(en), "en 必须有替代说法");
});
check("F07 覆盖警告英文不再靠复数动词", () => {
  const en = String(enUS["transcribe.overwrite"]);
  ok(!/of them already have/i.test(en), "en: " + en);
  ok(en.includes("{count}"), "en 必须带 {count}");
  ok(String(zhCN["transcribe.overwrite"]).includes("{count}"), "zh 必须带 {count}");
});
check("F08 伴生「共用已就绪」词条两侧都在，且与 ready 是两句话", () => {
  for (const dict of [zhCN, enUS]) {
    ok("asr.manager.companion.shared" in dict, "缺 companion.shared");
    const shared = String(dict["asr.manager.companion.shared"]);
    ok(shared.includes("{name}") && shared.includes("{size}"), shared);
    ok(shared !== String(dict["asr.manager.companion.ready"]), "shared 与 ready 必须区分得开");
  }
});
check("F09 cpuSlow 只讲引擎纯 CPU 限制与运行时内存峰值，不伪称无显卡、不复读 1:1", () => {
  const zh = String(zhCN["onboard.asr.cpuSlow"]);
  const en = String(enUS["onboard.asr.cpuSlow"]);
  ok(zh.includes("3.3 GB") && /内存/.test(zh), "zh: " + zh);
  ok(en.includes("3.3 GB") && /memory/i.test(en), "en: " + en);
  ok(/运行时/.test(zh), "zh 必须点明是运行时");
  ok(/runtime/i.test(en), "en 必须点明是 runtime");
  ok(!/1:1/.test(zh) && !/1:1/.test(en), "不许复读模型行的 1:1 实时口径");
  ok(!/没有可用显卡/.test(zh) && !/no usable GPU/i.test(en), "不许把纯 CPU 引擎误写成机器无显卡");
});
check("F10 向导理由只讲「为什么这台机器命中这一档」，不复读模型行 note、不伪称无显卡", () => {
  const bad = [];
  for (const engine of ["qwen3-asr", "parakeet", "faster-whisper", "auto", "generic"]) {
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
/* ============================== B. i18n 对称 ============================== */

const PHASE4B_KEYS = [];
for (const engine of ["auto", "faster-whisper", "parakeet", "qwen3-asr", "unknown"]) {
  PHASE4B_KEYS.push(`asr.engine.${engine}`);
}
for (const key of [
  "settings.asr.engine.title",
  "settings.asr.engine.hint",
  "settings.asr.engine.note.auto",
  "settings.asr.engine.note.cpuOnly",
  "settings.asr.engine.note.partial",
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
  "note.parakeet",
  "note.faster-whisper",
  "note.auto",
  "note.unknown",
]) {
  PHASE4B_KEYS.push(`asr.hotwords.${key}`);
}
for (const key of ["title", "hint", "placeholder", "empty", "save", "saved", "saveFailed"]) {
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
  "transcribe.model.hint",
]) {
  PHASE4B_KEYS.push(key);
}
for (const key of [
  "totalSize",
  "onDisk",
  "companion.ready",
  "companion.pending",
  "companion.shared",
  "lid.title",
  "lid.hint",
  "lid.download",
  "lid.ready",
  "lid.downloading",
]) {
  PHASE4B_KEYS.push(`asr.manager.${key}`);
}
for (const model of [
  "parakeet-tdt-0.6b-v3",
  "qwen3-asr-1.7b",
  "qwen3-asr-0.6b",
  "qwen3-forced-aligner-0.6b",
  "lid-whisper-tiny",
]) {
  PHASE4B_KEYS.push(`asr.model.${model}.label`, `asr.model.${model}.note`);
}
for (const key of [
  "primary",
  "alternatives",
  "reason.qwen3-asr",
  "reason.parakeet",
  "reason.faster-whisper",
  "reason.auto",
  "reason.generic",
  "cpuSlow",
  "recommendHeading",
  "fallback",
]) {
  PHASE4B_KEYS.push(`onboard.asr.${key}`);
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
 * 冻结白名单：这两个文件是既有的 `#/showcase` 设计系统陈列页（仅显式 hash 可达），
 * 裸中文是历史存量，不在 Phase 4B 范围。**任何新文件出现裸中文都必须红。**
 */
const FROZEN_ALLOW = new Set([
  join("components", "M2AcceptancePanel.tsx"),
  "Showcase.tsx",
]);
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

check("C00 扫描器自证：已知有裸中文的两个冻结文件必须被数出来", () => {
  for (const rel of FROZEN_ALLOW) {
    const hits = perFile.get(rel);
    if (!hits) throw new Error("冻结白名单里的文件找不到：" + rel);
    ok(hits.length > 0, rel + " 应有裸中文，实际 0 —— 扫描器可能坏了");
  }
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
    "transcribe-start",
    "transcribe-engine",
    "transcribe-hotwords",
    "transcribe-hotwords-clear",
  ]) {
    ok(dialogText.includes('"' + id + '"'), "缺 testid " + id);
  }
});
check("D03 TranscribeDialog 用纯逻辑组参数（不手搓 payload）", () => {
  ok(dialogText.includes("buildTranscribeStartParams"), "必须走纯逻辑层");
  ok(!dialogText.includes("transcribe.start\", {"), "不许手搓 transcribe.start 载荷");
});

/* ------------------------------------------------------------------ 收尾 */

const total = passed + failures.length;
process.stdout.write("passed=" + passed + " failed=" + failures.length + " total=" + total + "\n");
for (const line of failures) process.stdout.write("FAIL " + line + "\n");
process.stdout.write(failures.length === 0 ? "VERDICT PASS\n" : "VERDICT FAIL\n");
process.exit(failures.length === 0 ? 0 : 1);
