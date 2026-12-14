/**
 * unit-checks.mjs —— 长录播 B+C（Batch 5）前端纯函数与「八条 RPC 真有人消费」的机械闸。
 * ---------------------------------------------------------------------------
 * 跑法（不需要起 GUI、不需要后端、不写仓库任何文件）：
 *   node desktop/e2e/clip-longform-bc/unit-checks.mjs
 *
 * 三类判据：
 *   A. multi-range 数学层（timeline/multi-range.ts）
 *   B. 播放器跳播与有效进度（components/video-player-logic.ts）
 *   C. clip-logic 投影 + clip-longform-actions 参数形状
 *   D. 八条后端 RPC 的「零空壳」锁：每条在 desktop/src/** 里必须有带参数的 callRpc /
 *      callRawRpc 调用点，否则这条 RPC 属于「接口加了但没人用」。
 *
 * TS 源码用 desktop/node_modules 的 typescript 在内存里转成 CJS 再求值；
 * 只有跨模块的运行时 import（business-shared / system/rpc）用等价 stub 顶掉。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..", "..");
const requireFromDesktop = createRequire(path.join(desktopRoot, "package.json"));
const ts = requireFromDesktop("typescript");

/* ------------------------------------------------------------------ 装载器 */

const STUBS = {
  "../business-shared": {
    asRecord: (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}),
    asRows: (value) => (Array.isArray(value) ? value.filter((item) => Boolean(item) && typeof item === "object") : []),
    pickString: (source, keys) => {
      for (const key of keys) {
        const value = source[key];
        if (typeof value === "string" && value) return value;
      }
      return "";
    },
    pickNumber: (source, keys) => {
      for (const key of keys) {
        const value = source[key];
        if (typeof value === "number" && Number.isFinite(value)) return value;
        if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
      }
      return null;
    },
  },
  "../../system/rpc": { callRpc: async () => ({ job: { id: "job_stub" } }) },
  "../../i18n": {},
};

const moduleCache = new Map();

function loadTs(absFile) {
  if (moduleCache.has(absFile)) return moduleCache.get(absFile).exports;
  const source = fs.readFileSync(absFile, "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: absFile,
  }).outputText;
  const mod = { exports: {} };
  moduleCache.set(absFile, mod);
  const requireFn = (spec) => {
    if (Object.prototype.hasOwnProperty.call(STUBS, spec)) return STUBS[spec];
    const candidate = path.resolve(path.dirname(absFile), spec) + ".ts";
    if (fs.existsSync(candidate)) return loadTs(candidate);
    throw new Error("unit-checks: 未登记的 import " + spec + "（来自 " + absFile + "）");
  };
  // eslint-disable-next-line no-new-func
  new Function("exports", "require", "module", output)(mod.exports, requireFn, mod);
  return mod.exports;
}

const src = path.join(desktopRoot, "src");
const multiRange = loadTs(path.join(src, "timeline", "multi-range.ts"));
const playerLogic = loadTs(path.join(src, "components", "video-player-logic.ts"));
const clipLogic = loadTs(path.join(src, "pages", "clip", "clip-logic.ts"));
const actions = loadTs(path.join(src, "pages", "clip", "clip-longform-actions.ts"));

/* -------------------------------------------------------------------- 判据 */

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: detail || "" });
  } catch (caught) {
    results.push({ name, ok: false, detail: String(caught && caught.message ? caught.message : caught) });
  }
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(label + "：期望 " + e + "，实测 " + a);
  return a;
}
function ok(value, label) {
  if (!value) throw new Error(label + "：断言为假");
  return label;
}

/* ------------------------------------------------------------ A. 数学层 */

const R = [
  { startMs: 0, endMs: 1000 },
  { startMs: 2000, endMs: 3000 },
  { startMs: 5000, endMs: 6000 },
];

check("A1 normalizeRanges 排序并合并严格重叠、相接不合并", () => {
  const merged = multiRange.normalizeRanges([
    { startMs: 2000, endMs: 3000 },
    { startMs: 0, endMs: 1000 },
    { startMs: 900, endMs: 1500 },
    { startMs: 3000, endMs: 3200 },
  ]);
  eq(merged.map((r) => [r.startMs, r.endMs]), [[0, 1500], [2000, 3000], [3000, 3200]], "规整结果");
  return "3 段";
});

check("A2 normalizeRanges 丢零长并夹到时长", () => {
  const out = multiRange.normalizeRanges(
    [
      { startMs: 100, endMs: 100 },
      { startMs: -50, endMs: 400 },
      { startMs: 900, endMs: 99999 },
    ],
    1000,
  );
  eq(out.map((r) => [r.startMs, r.endMs]), [[0, 400], [900, 1000]], "夹取结果");
  return "2 段";
});

check("A3 effectiveDurationMs / envelopeOf / originalDurationMs / savedRatio", () => {
  eq(multiRange.effectiveDurationMs(R), 3000, "有效时长");
  eq(multiRange.envelopeOf(R), { startMs: 0, endMs: 6000 }, "外包络");
  const dropped = [{ startMs: 1000, endMs: 2000 }, { startMs: 3000, endMs: 5000 }];
  eq(multiRange.originalDurationMs(R, dropped), 6000, "原始时长");
  eq(multiRange.savedRatio(3000, 6000), 0.5, "已省比例");
  eq(multiRange.savedRatio(0, 0), 0, "除零保护");
  return "3000 / 6000 / 0.5";
});

check("A4 splitRangeAt 段内可切、贴边拒切", () => {
  const cut = multiRange.splitRangeAt(R, 0, 500);
  eq(cut.map((r) => [r.startMs, r.endMs]), [[0, 500], [500, 1000], [2000, 3000], [5000, 6000]], "切开结果");
  if (multiRange.splitRangeAt(R, 0, 100) !== null) throw new Error("贴边 100ms 不该可切");
  if (multiRange.splitRangeAt(R, 0, 950) !== null) throw new Error("贴边 950ms 不该可切");
  return "4 段";
});

check("A5 removeRangeAt 只剩一段时拒绝", () => {
  const two = multiRange.removeRangeAt(R, 1);
  eq(two.map((r) => [r.startMs, r.endMs]), [[0, 1000], [5000, 6000]], "删除结果");
  if (multiRange.removeRangeAt([{ startMs: 0, endMs: 1000 }], 0) !== null) throw new Error("单段不该可删");
  if (multiRange.removeRangeAt(R, 9) !== null) throw new Error("越界不该可删");
  return "2 段";
});

check("A6 moveRangeEdge 不越邻段、不越时长、不短于 400ms", () => {
  const startClamped = multiRange.moveRangeEdge(R, 1, "start", 0, 10000);
  eq(startClamped[1].startMs, 1000, "左邻夹取");
  const endClamped = multiRange.moveRangeEdge(R, 1, "end", 9999, 10000);
  eq(endClamped[1].endMs, 5000, "右邻夹取");
  // 夹到最小长度：拖到 100ms 会被夹回 400ms（仍是合法子段，不该是 null）。
  const minLen = multiRange.moveRangeEdge(R, 0, "end", 100, 10000);
  eq(minLen[0].endMs, 400, "夹到最小长度 400ms");
  // 夹完仍不合法（最小长度 5000ms 比右邻还宽）才返回 null。
  if (multiRange.moveRangeEdge(R, 0, "end", 100, 10000, 5000) !== null) {
    throw new Error("夹完仍不合法时应返回 null");
  }
  if (multiRange.moveRangeEdge(R, 0, "end", 1000, 10000) !== null) throw new Error("值没变应返回 null");
  return "夹取正确";
});

check("A7 restoreDroppedAt 把相接邻段并回一段", () => {
  const dropped = [{ startMs: 1000, endMs: 2000 }];
  const next = multiRange.restoreDroppedAt(R, dropped, 0, 10000);
  eq(next.map((r) => [r.startMs, r.endMs]), [[0, 3000], [5000, 6000]], "恢复结果");
  if (multiRange.restoreDroppedAt(R, dropped, 5, 10000) !== null) throw new Error("越界水段下标应返回 null");
  return "2 段";
});

check("A8 reconcileDropped 剔掉已被覆盖的水段", () => {
  const dropped = [
    { startMs: 1000, endMs: 2000 },
    { startMs: 500, endMs: 900 },
  ];
  const out = multiRange.reconcileDropped(R, dropped, 10000);
  eq(out.map((r) => [r.startMs, r.endMs]), [[1000, 2000]], "对账结果");
  return "1 段";
});

check("A9 interleaveSubRanges 按时间交错且下标对齐", () => {
  const dropped = [{ startMs: 1000, endMs: 2000 }, { startMs: 3000, endMs: 5000 }];
  const entries = multiRange.interleaveSubRanges(R, dropped, 10000);
  eq(
    entries.map((e) => e.kind + ":" + e.index + "@" + e.startMs),
    ["keep:0@0", "drop:0@1000", "keep:1@2000", "drop:1@3000", "keep:2@5000"],
    "交错顺序",
  );
  return "5 行";
});

check("A10 hitTestRange / isInsideRange / toRpcRanges", () => {
  eq(multiRange.hitTestRange(R, 2500), 1, "命中第 2 段");
  eq(multiRange.hitTestRange(R, 1500), -1, "段间不命中");
  eq(multiRange.hitTestRange(R, 1010, 20), 0, "容差命中");
  ok(multiRange.isInsideRange(R[0], 500), "段内可切");
  ok(!multiRange.isInsideRange(R[0], 100), "贴边不可切");
  eq(multiRange.toRpcRanges(R), [
    { start_ms: 0, end_ms: 1000 },
    { start_ms: 2000, end_ms: 3000 },
    { start_ms: 5000, end_ms: 6000 },
  ], "RPC 形状");
  return "OK";
});

check("A11 rangesEqual 深比较", () => {
  ok(multiRange.rangesEqual(R, multiRange.cloneRanges(R)), "克隆后相等");
  ok(!multiRange.rangesEqual(R, [{ startMs: 0, endMs: 1001 }, ...R.slice(1)]), "改一毫秒即不等");
  return "OK";
});

/* ------------------------------------------------------- B. 播放器跳播 */

const P = [
  { startMs: 0, endMs: 1000 },
  { startMs: 2000, endMs: 3000 },
  { startMs: 5000, endMs: 6000 },
];

check("B1 段内不跳、段尾跳下一段起点", () => {
  eq(playerLogic.resolveMultiRangeAdvance(P, 0, 500), { nextIndex: 0, seekMs: null, stop: false }, "段内");
  eq(playerLogic.resolveMultiRangeAdvance(P, 0, 990), { nextIndex: 1, seekMs: 2000, stop: false }, "段尾");
  return "OK";
});

check("B2 最后一段播完即停、越界也停", () => {
  eq(playerLogic.resolveMultiRangeAdvance(P, 2, 5990), { nextIndex: 2, seekMs: null, stop: true }, "末段收尾");
  eq(playerLogic.resolveMultiRangeAdvance(P, 1, 9000), { nextIndex: 1, seekMs: null, stop: true }, "越界");
  return "OK";
});

check("B3 空 ranges / 越界下标不抛", () => {
  eq(playerLogic.resolveMultiRangeAdvance([], 0, 100), { nextIndex: 0, seekMs: null, stop: false }, "空数组");
  eq(playerLogic.resolveMultiRangeAdvance(P, 99, 100), { nextIndex: 0, seekMs: null, stop: false }, "下标回落");
  return "OK";
});

check("B4 resolveMultiRangeProgress 只算有效时长", () => {
  eq(playerLogic.resolveMultiRangeProgress(P, 1, 2500), { elapsedMs: 1500, totalMs: 3000, index: 2, count: 3 }, "第 2 段中");
  eq(playerLogic.resolveMultiRangeProgress(P, 2, 7000), { elapsedMs: 3000, totalMs: 3000, index: 3, count: 3 }, "越界夹住");
  eq(playerLogic.resolveMultiRangeProgress([], 0, 0), { elapsedMs: 0, totalMs: 0, index: 0, count: 0 }, "空");
  return "1500 / 3000";
});

check("B5 单段试看旧行为不变", () => {
  ok(playerLogic.shouldStopAtSegmentEnd(995, { startMs: 0, endMs: 1000 }), "到点停");
  ok(!playerLogic.shouldStopAtSegmentEnd(500, { startMs: 0, endMs: 1000 }), "未到不停");
  ok(!playerLogic.shouldStopAtSegmentEnd(500, null), "无区间不停");
  return "OK";
});

/* ----------------------------------------------- C. clip-logic / actions */

check("C1 toClipCandidate 投影多段与去水备注", () => {
  const candidate = clipLogic.toClipCandidate(
    {
      id: "cd_1",
      title: "第一章",
      kind: "segment",
      status: "draft",
      start_ms: 0,
      end_ms: 6000,
      compacted: true,
      ranges: [
        { start_ms: 0, end_ms: 1000 },
        { start_ms: 2000, end_ms: 3000 },
        { start_ms: 5000, end_ms: 6000 },
      ],
      notes: {
        origin: "topic_compile",
        compact_level: "standard",
        original_ranges: [{ start_ms: 0, end_ms: 6000 }],
        dropped_ranges: [{ start_ms: 1000, end_ms: 2000, reason: "寒暄", category: "filler" }],
      },
    },
    0,
  );
  eq(candidate.ranges.length, 3, "子段数");
  ok(candidate.isMultiRange, "多段");
  ok(candidate.compacted, "已去水");
  eq(candidate.effectiveMs, 3000, "有效时长");
  eq(candidate.originalMs, 6000, "原始时长");
  eq(candidate.savedRatio, 0.5, "已省比例");
  eq(candidate.notes.droppedRanges.length, 1, "水段数");
  eq(candidate.notes.compactLevel, "standard", "去水档位");
  eq(clipLogic.candidateOriginKey(candidate), "topic", "来源徽章");
  ok(clipLogic.requiresPreciseExport(candidate), "必须精确重编码");
  return "3 段 / 省 50%";
});

check("C2 toClipCandidate 缺 ranges 回退单段", () => {
  const candidate = clipLogic.toClipCandidate({ id: "cd_2", start_ms: 100, end_ms: 900 }, 3);
  eq(candidate.ranges, [{ startMs: 100, endMs: 900 }], "回退单段");
  ok(!candidate.isMultiRange, "单段");
  ok(!clipLogic.requiresPreciseExport(candidate), "单段可走 fast");
  eq(candidate.id, "cd_2", "id");
  eq(candidate.title, "clip 4", "缺标题回落");
  return "OK";
});

/** 把递归节点压成 `id[tier:子项…]` 字符串，断言树形状时一眼可比。 */
function shape(node) {
  return (
    node.candidate.id
    + ":" + node.tier
    + "[" + node.children.map(shape).join(",") + "]"
  );
}

/** 展平整棵树，收集每个节点 id（用于「不丢节点 / 不重复」断言）。 */
function flatten(nodes, out = []) {
  for (const node of nodes) {
    out.push(node.candidate.id);
    flatten(node.children, out);
  }
  return out;
}

check("C3 buildChapterTree 两级扁平：章节 + 子高光 + 孤儿高光上浮", () => {
  const list = [
    clipLogic.toClipCandidate({ id: "seg_1", kind: "segment", start_ms: 0, end_ms: 1000 }, 0),
    clipLogic.toClipCandidate({ id: "hl_1", kind: "highlight", parent_id: "seg_1", start_ms: 0, end_ms: 500 }, 1),
    clipLogic.toClipCandidate({ id: "hl_2", kind: "highlight", parent_id: "seg_missing", start_ms: 600, end_ms: 900 }, 2),
    clipLogic.toClipCandidate({ id: "hl_3", kind: "highlight", start_ms: 1000, end_ms: 1500 }, 3),
  ];
  const tree = clipLogic.buildChapterTree(list);
  eq(tree.map(shape), ["seg_1:section[hl_1:highlight[]]", "hl_2:highlight[]", "hl_3:highlight[]"], "树形状");
  ok(tree[0].chapter === tree[0].candidate, "兼容别名 chapter 与 candidate 同值");
  return "3 个顶层";
});

check("C8 buildChapterTree 三级嵌套：大章 → 小节 → 高光", () => {
  const list = [
    clipLogic.toClipCandidate({ id: "ch_1", kind: "segment", notes: { tier: "chapter" }, start_ms: 0, end_ms: 60000 }, 0),
    clipLogic.toClipCandidate({ id: "sec_1", kind: "segment", notes: { tier: "section" }, parent_id: "ch_1", start_ms: 0, end_ms: 30000 }, 1),
    clipLogic.toClipCandidate({ id: "sec_2", kind: "segment", notes: { tier: "section" }, parent_id: "ch_1", start_ms: 30000, end_ms: 60000 }, 2),
    clipLogic.toClipCandidate({ id: "hl_1", kind: "highlight", parent_id: "sec_1", start_ms: 0, end_ms: 900 }, 3),
    clipLogic.toClipCandidate({ id: "hl_2", kind: "highlight", parent_id: "ch_1", start_ms: 40000, end_ms: 41000 }, 4),
  ];
  const tree = clipLogic.buildChapterTree(list);
  eq(
    tree.map(shape),
    ["ch_1:chapter[sec_1:section[hl_1:highlight[]],sec_2:section[],hl_2:highlight[]]"],
    "三级树形状",
  );
  eq(flatten(tree).sort(), ["ch_1", "hl_1", "hl_2", "sec_1", "sec_2"], "不丢节点");
  return "1 大章 / 2 小节 / 2 高光";
});

check("C9 buildChapterTree 环检测：自环 / 双节点互指 / 三节点环都上浮且不丢节点", () => {
  const list = [
    clipLogic.toClipCandidate({ id: "self", kind: "segment", parent_id: "self" }, 0),
    clipLogic.toClipCandidate({ id: "a", kind: "segment", parent_id: "b" }, 1),
    clipLogic.toClipCandidate({ id: "b", kind: "segment", parent_id: "a" }, 2),
    clipLogic.toClipCandidate({ id: "x", kind: "segment", parent_id: "y" }, 3),
    clipLogic.toClipCandidate({ id: "y", kind: "segment", parent_id: "z" }, 4),
    clipLogic.toClipCandidate({ id: "z", kind: "segment", parent_id: "x" }, 5),
    clipLogic.toClipCandidate({ id: "hl_1", kind: "highlight", parent_id: "a" }, 6),
  ];
  const tree = clipLogic.buildChapterTree(list);
  eq(tree.length, 6, "环上节点全部上浮成顶层");
  eq(flatten(tree).sort(), ["a", "b", "hl_1", "self", "x", "y", "z"], "不丢节点");
  eq(flatten(tree).length, 7, "不重复节点");
  ok(tree.every((node) => node.tier === "section"), "旧数据 segment 一律算小节");
  return "6 个顶层 / 7 个节点";
});

check("C10 buildChapterTree 孤儿安全上浮：父不存在 / 父是 highlight", () => {
  const list = [
    clipLogic.toClipCandidate({ id: "seg_1", kind: "segment" }, 0),
    clipLogic.toClipCandidate({ id: "hl_1", kind: "highlight", parent_id: "seg_1" }, 1),
    clipLogic.toClipCandidate({ id: "hl_2", kind: "highlight", parent_id: "ghost" }, 2),
    clipLogic.toClipCandidate({ id: "hl_3", kind: "highlight", parent_id: "hl_1" }, 3),
  ];
  const tree = clipLogic.buildChapterTree(list);
  eq(tree.map(shape), ["seg_1:section[hl_1:highlight[]]", "hl_2:highlight[]", "hl_3:highlight[]"], "树形状");
  eq(flatten(tree).length, 4, "不丢节点");
  return "3 个顶层";
});

check("C11 buildChapterTree 短片扁平兼容：不造大章层", () => {
  const list = [
    clipLogic.toClipCandidate({ id: "seg_1", kind: "segment", start_ms: 0, end_ms: 20000 }, 0),
    clipLogic.toClipCandidate({ id: "hl_1", kind: "highlight", parent_id: "seg_1", start_ms: 100, end_ms: 20000 }, 1),
  ];
  const tree = clipLogic.buildChapterTree(list);
  eq(tree.map(shape), ["seg_1:section[hl_1:highlight[]]"], "两层扁平");
  ok(!tree.some((node) => node.tier === "chapter"), "没有 notes.tier=chapter 就不出现大章");
  return "两层";
});

check("C12 canMergeSections / mergeBlockKey / mergeableSectionIds 四种判定", () => {
  const list = [
    clipLogic.toClipCandidate({ id: "ch_1", kind: "segment", notes: { tier: "chapter" } }, 0),
    clipLogic.toClipCandidate({ id: "sec_1", kind: "segment", notes: { tier: "section" }, parent_id: "ch_1" }, 1),
    clipLogic.toClipCandidate({ id: "sec_2", kind: "segment", notes: { tier: "section" }, parent_id: "ch_1" }, 2),
    clipLogic.toClipCandidate({ id: "sec_3", kind: "segment", notes: { tier: "section" } }, 3),
    clipLogic.toClipCandidate({ id: "hl_1", kind: "highlight", parent_id: "sec_1" }, 4),
  ];
  ok(!clipLogic.canMergeSections(["sec_1"], list), "<2 条拒");
  eq(clipLogic.mergeBlockKey(["sec_1"], list), "clip.chapter.merge.block.tooFew", "<2 条原因");
  ok(!clipLogic.canMergeSections(["sec_2", "hl_1"], list), "含 highlight 拒");
  eq(clipLogic.mergeBlockKey(["sec_2", "hl_1"], list), "clip.chapter.merge.block.notSegment", "含高光原因");
  ok(!clipLogic.canMergeSections(["ch_1", "sec_1"], list), "父子祖先关系拒");
  eq(clipLogic.mergeBlockKey(["ch_1", "sec_1"], list), "clip.chapter.merge.block.nested", "祖先原因");
  ok(clipLogic.canMergeSections(["sec_1", "sec_2", "sec_3"], list), "≥2 条独立小节允许");
  eq(clipLogic.mergeBlockKey(["sec_1", "sec_2", "sec_3"], list), null, "允许时无原因");
  eq(clipLogic.mergeableSectionIds(["sec_1", "sec_2", "hl_1"], list), ["sec_1", "sec_2"], "提交清单只留小节");
  return "4 类判定";
});

check("C13 hasChildCandidates 只认直接子节点", () => {
  const list = [
    clipLogic.toClipCandidate({ id: "ch_1", kind: "segment" }, 0),
    clipLogic.toClipCandidate({ id: "sec_1", kind: "segment", parent_id: "ch_1" }, 1),
    clipLogic.toClipCandidate({ id: "hl_1", kind: "highlight", parent_id: "sec_1" }, 2),
    clipLogic.toClipCandidate({ id: "leaf", kind: "highlight" }, 3),
  ];
  ok(clipLogic.hasChildCandidates("ch_1", list), "大章有子节点");
  ok(clipLogic.hasChildCandidates("sec_1", list), "小节有高光");
  ok(!clipLogic.hasChildCandidates("leaf", list), "叶子无子节点");
  ok(!clipLogic.hasChildCandidates("", list), "空 id 不误判");
  return "OK";
});

check("C14 buildAnalyzeParams：带 chapter_granularity 且 chapters 阶段强制关掉 compact", () => {
  const chapters = actions.buildAnalyzeParams({
    projectId: "pj_1",
    mode: "auto",
    stage: "chapters",
    compact: true,
    compactLevel: "light",
    chapterGranularity: "compact",
  });
  eq(chapters.stage, "chapters", "stage");
  eq(chapters.compact, false, "chapters 关 compact");
  eq(chapters.chapter_granularity, "compact", "chapter_granularity");
  const fallback = actions.buildAnalyzeParams({
    projectId: "pj_1",
    mode: "auto",
    stage: "full",
    compact: false,
    compactLevel: "light",
    chapterGranularity: "",
  });
  eq(fallback.chapter_granularity, "", "空串原样发出（后端回退配置）");
  const omitted = actions.buildAnalyzeParams({
    projectId: "pj_1",
    mode: "auto",
    stage: "full",
    compact: false,
    compactLevel: "light",
  });
  if ("chapter_granularity" in omitted) throw new Error("未传 chapterGranularity 时不该出现在参数里");
  return "OK";
});

check("C15 buildChapterMergeParams / buildDeleteCandidateParams 形状", () => {
  eq(
    actions.buildChapterMergeParams("pj_1", ["sec_1", "sec_2"], "  新大章  "),
    { section_ids: ["sec_1", "sec_2"], project_id: "pj_1", title: "新大章" },
    "带标题",
  );
  const auto = actions.buildChapterMergeParams("", ["sec_1", "sec_2"], "   ");
  eq(auto, { section_ids: ["sec_1", "sec_2"] }, "留空标题 / 空项目 id 不发键");
  eq(actions.buildDeleteCandidateParams("cd_1", true), { id: "cd_1", cascade: true }, "级联删除");
  eq(actions.buildDeleteCandidateParams("cd_1", false), { id: "cd_1", cascade: false }, "仅删当前");
  return "OK";
});

check("C4 buildAnalyzeParams：chapters 阶段强制关掉 compact", () => {
  const full = actions.buildAnalyzeParams({
    projectId: "pj_1",
    mode: "chunked",
    stage: "full",
    compact: true,
    compactLevel: "aggressive",
    kinds: ["highlight", "segment"],
  });
  eq(full.project_id, "pj_1", "project_id");
  eq(full.mode, "chunked", "mode");
  eq(full.stage, "full", "stage");
  eq(full.compact, true, "compact");
  eq(full.compact_level, "aggressive", "compact_level");
  const chapters = actions.buildAnalyzeParams({
    projectId: "pj_1",
    mode: "auto",
    stage: "chapters",
    compact: true,
    compactLevel: "light",
  });
  eq(chapters.compact, false, "chapters 关 compact");
  if ("count" in chapters) throw new Error("未传 count 时不该出现在参数里");
  return "OK";
});

check("C5 buildCompact / Highlights / TopicCompile / Ranges 参数形状", () => {
  eq(actions.buildCompactParams("cd_1", "standard"), { candidate_id: "cd_1", level: "standard" }, "compact");
  eq(actions.buildHighlightsParams("cd_1", 99).count, 10, "highlights 上限");
  eq(actions.buildHighlightsParams("cd_1", 0).count, 1, "highlights 下限");
  const topic = actions.buildTopicCompileParams("pj_1", "  定价争议  ", 5, ["seg_1"]);
  eq(topic.topic, "定价争议", "topic 去空白");
  eq(topic.max_duration_sec, 15, "时长下限");
  eq(topic.chapter_ids, ["seg_1"], "chapter_ids");
  const noChapters = actions.buildTopicCompileParams("pj_1", "x", 600, []);
  if ("chapter_ids" in noChapters) throw new Error("空 chapter_ids 不该发出去");
  const update = actions.buildRangesUpdateParams("cd_1", R, "frame");
  eq(update.id, "cd_1", "id");
  eq(update.ranges.length, 3, "ranges 段数");
  eq(update.align, "frame", "align");
  return "OK";
});

check("C6 readJobId 对坏载荷回空串", () => {
  eq(actions.readJobId({ job: { id: "job_1" } }), "job_1", "正常");
  eq(actions.readJobId({ job: {} }), "", "缺 id");
  eq(actions.readJobId(null), "", "null");
  eq(actions.readJobId({}), "", "无 job");
  return "OK";
});

check("C7 parseTagList 分隔符行为未变（TAG_SEPARATORS 改用 \\u 转义后）", () => {
  eq(clipLogic.parseTagList("a，b；c、d e\tf"), ["a", "b", "c", "d", "e", "f"], "全角 + 空白分隔");
  eq(clipLogic.parseTagList("#tag1 #tag1 #tag2"), ["tag1", "tag2"], "去 # 与去重");
  eq(clipLogic.parseTagList(""), [], "空串");
  return "OK";
});

/* ------------------------------------------------- D. 八条 RPC 零空壳锁 */

const RPC_METHODS = [
  "clip.analyze",
  "clip.candidates",
  "clip.update",
  "clip.highlights",
  "clip.compact",
  "clip.compact.restore",
  "clip.topic.compile",
  "clip.refine",
  "clip.chapter.merge",
  "clip.delete",
];

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

check("D1 十条 RPC 在 desktop/src 里都有带参数的调用点", () => {
  const files = walk(src, []);
  const hits = {};
  for (const method of RPC_METHODS) hits[method] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const method of RPC_METHODS) {
      const escaped = method.replace(/\./g, "\\.");
      const pattern = new RegExp("call(?:Raw)?Rpc\\(\\s*[\"']" + escaped + "[\"']\\s*,\\s*\\S");
      if (pattern.test(text)) hits[method].push(path.relative(desktopRoot, file).replace(/\\/g, "/"));
    }
  }
  const missing = RPC_METHODS.filter((method) => hits[method].length === 0);
  if (missing.length > 0) throw new Error("没有带参数调用点的 RPC：" + missing.join(", "));
  return RPC_METHODS.map((method) => method + " ← " + hits[method].join(",")).join(" | ");
});

check("D2 契约面与动作层一致：十条都在 ipc-contract 里", () => {
  const contract = fs.readFileSync(path.join(desktopRoot, "shared", "ipc-contract.ts"), "utf8");
  const missing = RPC_METHODS.filter((method) => !contract.includes('"' + method + '"'));
  if (missing.length > 0) throw new Error("契约缺：" + missing.join(", "));
  return RPC_METHODS.length + "/" + RPC_METHODS.length;
});

/* ------------------------------------------------------------------ 汇总 */

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  console.log((item.ok ? "ok   " : "FAIL ") + item.name + (item.detail ? "  → " + item.detail : ""));
}
console.log("");
console.log("ok=" + (results.length - failed.length) + " red=" + failed.length);
process.exit(failed.length === 0 ? 0 : 1);
