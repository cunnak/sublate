#!/usr/bin/env node
/**
 * e2e/parity-b1/unit-checks.mjs —— 批次 1 纯逻辑单测 + 静态契约检查（不起 Electron）。
 * ---------------------------------------------------------------------------
 * 覆盖（t1 完成判据）：
 *   1. `desktop/src/pages/capture-logic.ts`：#2 新建采集的模式/步骤/预检/待合并聚焦；
 *   2. `desktop/src/panels/jobs-logic.ts`：#17 任务中心的折叠/Tab/事件合并/徽章/分组；
 *   3. `desktop/shared/ipc-contract.ts`：#19 与 #2 的 8 条 RPC + 4 条事件 + `job.retry`
 *      联合返回类型（类型层，用 `tsc` 之外的运行时形状 + 源码级键名断言核对）；
 *   4. 静态契约：三个文件非注释代码行零裸中文、零硬编码颜色。
 *
 * 打包沿用 M4–B3 的做法：vite 把两个 TS 逻辑模块打成 ESM 落本目录 `.out`，跑完清理。
 * 两个逻辑模块都是纯函数（无 React / 无 RPC / 无 DOM），所以不需要 electron stub。
 *
 * 退出码：0 = 全绿；1 = 有红；2 = 模块加载/环境失败。
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
// 证据落在本批自己的目录里：批次 1 的写者范围就是 `desktop/e2e/parity-b1/**`，
// 不往 `desktop/tests/evidence/` 里加新目录（那会让 git status 多出一堆
// 没人跟踪的产物，而历史各批的证据目录也从没入过库）。
const evidenceDir = path.join(here, "evidence");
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

/**
 * 剥掉注释，只留代码行。
 *
 * 为什么要剥：本仓库的规矩是「字面量禁令只看代码行，注释可以有」——三个文件里
 * 大段中文注释解释为什么这么写，那是护栏不是违规。判据必须盯代码。
 *
 * 同时保留行号（用等长空白替换注释体），这样报出来的行号还能对着原文读。
 */
function stripCommentsToCodeLines(source) {
  const out = [];
  let inBlock = false;
  for (const line of source.split("\n")) {
    let kept = "";
    let index = 0;
    while (index < line.length) {
      if (inBlock) {
        const close = line.indexOf("*/", index);
        if (close < 0) {
          index = line.length;
          continue;
        }
        inBlock = false;
        index = close + 2;
        continue;
      }
      const two = line.slice(index, index + 2);
      if (two === "//") break;
      if (two === "/*") {
        inBlock = true;
        index += 2;
        continue;
      }
      kept += line[index];
      index += 1;
    }
    out.push(kept);
  }
  return out;
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const COLOR_RE = /(?<![0-9A-Za-z_-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?)\s*\(/;

/* ===================================================================== *
 * 打包：capture-logic + jobs-logic -> ESM
 * ===================================================================== */
const ENTRY_SOURCE = [
  'export * as capture from "../../src/pages/capture-logic.ts";',
  'export * as jobs from "../../src/panels/jobs-logic.ts";',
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
 * 测试夹具：模块目录 / 角色 / 预检载荷（形状照抄后端 modules_view / roles_view）
 * ===================================================================== */
const MODULES = [
  {
    module: "merge.run",
    label: "合并片段",
    desc: "",
    requires: [],
    manual: true,
    params: { mode: { kind: "select", default: "auto", label: "合并方式", options: [{ value: "auto", label: "自动识别" }, { value: "quick", label: "快速" }, { value: "precise", label: "精确" }] } },
    default_params: { mode: "auto" },
  },
  {
    module: "transcribe",
    label: "语音转录",
    desc: "",
    requires: [],
    manual: false,
    params: {},
    default_params: {},
  },
  {
    module: "subtitle.split",
    label: "智能断句",
    desc: "",
    requires: ["transcribe"],
    manual: false,
    params: {
      allow_no_words: {
        kind: "select",
        default: "",
        label: "无词级时间戳时",
        options: [{ value: "", label: "跟随设置（默认）" }, { value: "skip", label: "仅含词级时间戳时执行" }, { value: "estimate", label: "无词级时按字数估算切分" }],
      },
    },
    default_params: { allow_no_words: "" },
  },
  {
    module: "subtitle.optimize",
    label: "字幕优化",
    desc: "",
    requires: ["transcribe"],
    manual: false,
    params: {},
    default_params: {},
  },
  {
    module: "summary.run",
    label: "内容总结",
    desc: "",
    requires: ["transcribe"],
    manual: false,
    params: { role: { kind: "role", default: "", label: "总结角色" } },
    default_params: { role: "" },
  },
  {
    module: "publish.note",
    label: "生成发布草稿",
    desc: "",
    requires: ["transcribe", "summary.run"],
    manual: false,
    params: {},
    default_params: {},
  },
  {
    module: "summary.collection",
    label: "合集总览",
    desc: "",
    requires: ["transcribe", "summary.run"],
    manual: false,
    params: {},
    default_params: {},
  },
  {
    module: "clip.analyze",
    label: "切片候选生成",
    desc: "",
    requires: ["transcribe", "summary.run"],
    manual: false,
    params: { kinds: { kind: "select", default: "all", label: "候选类型", options: [{ value: "all", label: "高光 + 片段" }] } },
    default_params: { kinds: "all" },
  },
  {
    module: "clip.focus",
    label: "主体检测",
    desc: "",
    requires: [],
    manual: false,
    params: {},
    default_params: {},
  },
];

const ROLES = [
  { key: "wengao", name: "文稿整理", tagline: "", passes: 1, prompt_source: null, prompt_bytes: 0, prompt_sha8: "" },
  { key: "standard", name: "标准总结", tagline: "", passes: 3, prompt_source: null, prompt_bytes: 0, prompt_sha8: "" },
];

const step = (module, params = {}) => ({ module, params });

/**
 * 复刻后端 `video_workbench/core/task_modes.py:validate_steps` 的两条硬规则。
 *
 * 为什么要在这里再写一份：前端的步骤编辑器只保证「拖动时不破坏依赖」，
 * 真正决定能不能保存的是后端这一份。旧版 `newtask.js` 与 T1 首版都产出过
 * 后端拒收的列表，而单测把那个形状当成了期望值 ⇒ 17/17 全绿、保存必失败。
 * 所以判据必须盯「产出的形状后端收不收」，不是「产出等不等于我上次的产出」。
 *
 * 规则（与后端逐条对应）：
 *   1. 同一模块不得出现两次（后端：「模块「X」不能重复」）；
 *   2. 每一步的 `requires` 必须已经在 done 里（后端：「X 需要先执行 Y」）；
 *   3. 遇到 `merge.run` 把 done 重置成 `{"merge.run"}` —— 合并产出的是另一条
 *      视频，合并前那次转录/总结对新的它不算数。
 */
function mirrorValidateSteps(steps, modules) {
  const requiresOf = (id) => {
    const meta = modules.find((entry) => entry.module === id);
    return Array.isArray(meta?.requires) ? meta.requires : [];
  };
  const done = new Set();
  const seen = new Set();
  for (const entry of steps) {
    const id = String(entry?.module ?? "");
    if (!id) throw new Error("mirrorValidateSteps: 空模块名");
    if (seen.has(id)) throw new Error("mirrorValidateSteps: 模块「" + id + "」不能重复");
    for (const req of requiresOf(id)) {
      if (!done.has(req)) {
        throw new Error("mirrorValidateSteps: 「" + id + "」需要先执行「" + req + "」");
      }
    }
    seen.add(id);
    if (id === "merge.run") {
      done.clear();
      done.add("merge.run");
    } else {
      done.add(id);
    }
  }
  return true;
}

/* ===================================================================== *
 * 1. capture-logic —— 画质
 * ===================================================================== */
function runNormalizeQuality(capture) {
  const n = capture.normalizeQuality;
  eq(n("4k"), "4K", "4k");
  eq(n("1080p+"), "1080P+", "1080p+");
  eq(n("1080p"), "1080P", "1080p");
  eq(n("720p"), "720P", "720p");
  eq(n("480p"), "480P", "480p");
  eq(n("1080P"), "1080P", "already canonical upper");
  eq(n("1080P+"), "1080P+", "already canonical plus");
  eq(n("  4K  "), "4K", "trim");
  eq(n("4K"), "4K", "exact 4K");
  eq(n("BEST"), "1080P", "best alias (backend parity)");
  eq(n("best"), "1080P", "best alias lower");
  eq(n("360p"), "480P", "360p alias (backend parity)");
  eq(n("2160p"), "1080P", "unknown falls back");
  eq(n(""), "1080P", "empty falls back");
  eq(n(null), "1080P", "null falls back");
  eq(n(undefined), "1080P", "undefined falls back");
  eq(n(1080), "1080P", "number falls back");
  eq(n("1080p60"), "1080P", "unsupported suffix falls back");
  eq(capture.DEFAULT_QUALITY, "1080P", "default constant");
  eq([...capture.QUALITY_VALUES], ["4K", "1080P+", "1080P", "720P", "480P"], "quality values order");
  return { detail: { cases: 19 } };
}

/* ===================================================================== *
 * 2. capture-logic —— 步骤排序
 * ===================================================================== */
function runCanMoveStep(capture) {
  const can = capture.canMoveStep;
  // 基线：transcribe → subtitle.optimize → summary.run
  const base = [step("transcribe"), step("subtitle.optimize"), step("summary.run")];
  eq(can(base, 0, -1, MODULES), false, "first cannot move up (out of range)");
  eq(can(base, 2, 1, MODULES), false, "last cannot move down (out of range)");
  eq(can(base, -1, 1, MODULES), false, "negative index");
  eq(can(base, 3, -1, MODULES), false, "index === length");
  eq(can(base, 0, 2, MODULES), false, "dir must be +/-1");
  eq(can(base, 0, 0, MODULES), false, "dir 0 rejected");
  // subtitle.optimize 依赖 transcribe ⇒ 不能上移到 transcribe 之前
  eq(can(base, 1, -1, MODULES), false, "dependent cannot move above its requirement");
  // summary.run 依赖 transcribe（隔着一步）⇒ 只挡相邻那一位：越过 subtitle.optimize 可以
  eq(can(base, 2, -1, MODULES), true, "summary can pass non-requirement neighbor");
  // transcribe 下移越过 subtitle.optimize 会被「被越过者依赖移动者」挡住
  eq(can(base, 0, 1, MODULES), false, "requirement cannot move below its dependent");
  // 两步互不依赖时可以换
  const free = [step("clip.focus"), step("transcribe")];
  eq(can(free, 0, 1, MODULES), true, "independent pair swap");
  eq(can(free, 1, -1, MODULES), true, "independent pair swap reverse");
  // 空列表/单步
  eq(can([], 0, 1, MODULES), false, "empty steps");
  eq(can([step("transcribe")], 0, 1, MODULES), false, "single step");
  // 未知模块（目录里没有）按无依赖处理，不崩
  eq(can([step("nope"), step("also.nope")], 0, 1, MODULES), true, "unknown modules treated as dependency-free");

  // moveStep 真的换位；不可移动时返回同一引用
  const moved = capture.moveStep(base, 2, -1, MODULES);
  eq(moved.map((s) => s.module), ["transcribe", "summary.run", "subtitle.optimize"], "moveStep swaps");
  ok(base[0].module === "transcribe", "moveStep does not mutate input");
  const blockedRef = capture.moveStep(base, 1, -1, MODULES);
  ok(blockedRef === base, "blocked move returns the same reference");
  return { detail: { cases: 15 } };
}

function runAddStep(capture) {
  const add = capture.addStep;

  // merge.run 必须置顶（哪怕列表里已有别的模块）
  const withSummary = [step("transcribe"), step("summary.run")];
  const merged = add(withSummary, "merge.run", MODULES);
  eq(merged.steps.map((s) => s.module), ["merge.run", "transcribe", "summary.run"], "merge.run goes to the top");
  eq(merged.auto_added, [], "merge.run needs nothing auto-added");
  eq(merged.steps[0].params, { mode: "auto" }, "merge.run gets default params");

  // 重复添加原样返回
  const dup = add(merged.steps, "merge.run", MODULES);
  eq(dup.steps.map((s) => s.module), ["merge.run", "transcribe", "summary.run"], "duplicate merge.run is a no-op");
  eq(dup.auto_added, [], "duplicate reports no auto-add");

  // 加 publish.note 要补齐 transcribe + summary.run，且插在 merge.run 之后
  const empty = add([], "publish.note", MODULES);
  eq(empty.steps.map((s) => s.module), ["transcribe", "summary.run", "publish.note"], "prerequisites ordered recursively then target");
  eq(empty.auto_added, ["transcribe", "summary.run"], "auto_added order");

  // 已有 transcribe 时只补 summary.run
  const half = add([step("transcribe", {})], "publish.note", MODULES);
  eq(half.steps.map((s) => s.module), ["transcribe", "summary.run", "publish.note"], "only missing requirement added");
  eq(half.auto_added, ["summary.run"], "auto_added only summary.run");

  // 锚点：最后一个 merge.run 之后。merge.run 会被规整到首位——后端
  // `validate_steps` 在 merge.run 处把 done 重置成 {"merge.run"}，合并之前那次
  // transcribe 对新视频不算数，所以它必须排在 merge.run 之后才算「已有」。
  const anchored = add([step("merge.run", { mode: "auto" }), step("transcribe", {})], "summary.run", MODULES);
  eq(anchored.steps.map((s) => s.module), ["merge.run", "transcribe", "summary.run"], "insert after merge anchor");
  eq(anchored.auto_added, [], "transcribe already present");

  // merge.run 不在首位（用户把它下移过）时，先规整到首位再补依赖。
  // 旧实现的形状 [transcribe, merge.run, transcribe, summary.run] 会被后端
  // validate_steps 以「模块不能重复」拒收，见 mirrorValidateSteps 那条结构性判据。
  const unanchored = add([step("transcribe", {}), step("merge.run", {})], "summary.run", MODULES);
  eq(unanchored.steps.map((s) => s.module), ["merge.run", "transcribe", "summary.run"], "merge.run is normalized to the top");
  eq(unanchored.auto_added, [], "normalized list needs no auto-add");

  // 脏列表：merge.run 出现两次 ⇒ 先去重再规整，输出仍合法。
  const twoMerges = add([step("transcribe", {}), step("merge.run", {}), step("merge.run", {})], "summary.run", MODULES);
  eq(twoMerges.steps.map((s) => s.module), ["merge.run", "transcribe", "summary.run"], "duplicate merge.run collapses");

  // 未知模块不动列表
  const unknown = add([step("transcribe", {})], "does.not.exist", MODULES);
  eq(unknown.steps.map((s) => s.module), ["transcribe"], "unknown module rejected");
  eq(unknown.auto_added, [], "unknown module no auto-add");

  // 空 module id
  eq(add([], "", MODULES).steps, [], "empty module id rejected");

  // 默认参数来自模块目录
  const clip = add([], "clip.analyze", MODULES);
  eq(clip.steps.at(-1).params, { kinds: "all" }, "default params from catalog");

  // ---- 结构性判据：addStep 的任何产出都必须能被后端 validate_steps 接受 ----
  // 这一条不抄现输出，而是复刻后端 video_workbench/core/task_modes.py:validate_steps
  // 的两条硬规则。旧实现产出 [transcribe, merge.run, transcribe, summary.run]，
  // 后端以「模块「语音转录」不能重复」拒收——当时的单测把非法形状写成了期望值，
  // 所以 17/17 全绿却仍然保存失败。加这条以后，同类退化会当场红。
  const structural = [
    add([], "merge.run", MODULES),
    add([step("transcribe", {})], "merge.run", MODULES),
    add([step("transcribe", {}), step("merge.run", {})], "summary.run", MODULES),
    add([step("merge.run", {}), step("transcribe", {})], "summary.run", MODULES),
    add([], "publish.note", MODULES),
    add([step("transcribe", {})], "publish.note", MODULES),
    add([step("transcribe", {}), step("merge.run", {}), step("merge.run", {})], "summary.run", MODULES),
  ];
  for (const produced of structural) {
    mirrorValidateSteps(produced.steps, MODULES);
  }

  // v2: clip.review 不置顶、不作锚点，自动补齐 transcribe + clip.analyze
  const v2Modules = [
    ...MODULES.filter((m) => m.module !== "clip.analyze"),
    {
      module: "clip.analyze",
      label: "切片候选生成",
      desc: "",
      group: "clip",
      requires: ["transcribe"],
      manual: false,
      params: {},
      default_params: {},
    },
    {
      module: "clip.review",
      label: "人工挑片确认",
      desc: "",
      group: "clip",
      requires: ["transcribe", "clip.analyze"],
      manual: true,
      params: {},
      default_params: {},
    },
  ];
  const addedReview = add([], "clip.review", v2Modules);
  eq(addedReview.steps.map((s) => s.module), ["transcribe", "clip.analyze", "clip.review"], "clip.review auto-adds transcribe + clip.analyze and does not unshift");
  eq(addedReview.auto_added, ["transcribe", "clip.analyze"], "clip.review auto_added order");
  const afterReview = add(addedReview.steps, "summary.run", v2Modules);
  eq(afterReview.steps.map((s) => s.module), ["transcribe", "clip.analyze", "clip.review", "summary.run"], "summary.run after clip.review reuses transcribe (clip.review is not an anchor)");
  eq(afterReview.auto_added, [], "clip.review does not reset prerequisites");

  return { detail: { cases: 14, structural: structural.length } };
}

function runRemoveStep(capture) {
  const remove = capture.removeStep;

  // 删 transcribe ⇒ 级联删掉所有依赖它的下游
  const chain = [step("merge.run", {}), step("transcribe"), step("summary.run"), step("publish.note")];
  const gone = remove(chain, 1, MODULES);
  eq(gone.steps.map((s) => s.module), ["merge.run"], "cascade removes all dependents");
  eq(gone.removed, ["transcribe", "summary.run", "publish.note"], "removed order starts with the clicked one");

  // 删叶子不影响别人
  const leaf = remove([step("transcribe"), step("subtitle.optimize")], 1, MODULES);
  eq(leaf.steps.map((s) => s.module), ["transcribe"], "removing a leaf keeps upstream");
  eq(leaf.removed, ["subtitle.optimize"], "only one removed");

  // 删 merge.run 不级联（没人依赖它）
  const mergeOnly = remove([step("merge.run", {}), step("transcribe")], 0, MODULES);
  eq(mergeOnly.steps.map((s) => s.module), ["transcribe"], "merge.run has no dependents");
  eq(mergeOnly.removed, ["merge.run"], "merge.run removed alone");

  // 越界 index
  const outOfRange = remove([step("transcribe")], 5, MODULES);
  eq(outOfRange.steps.map((s) => s.module), ["transcribe"], "out of range index is a no-op");
  eq(outOfRange.removed, [], "out of range removes nothing");

  // 不改进程入参
  const input = [step("transcribe"), step("summary.run")];
  remove(input, 0, MODULES);
  eq(input.length, 2, "removeStep does not mutate input");

  // 两步都依赖 transcribe 时一次删干净
  const twins = remove([step("transcribe"), step("subtitle.optimize"), step("subtitle.split")], 0, MODULES);
  eq(twins.steps, [], "all dependents removed");
  eq(twins.removed.length, 3, "removed count");
  return { detail: { cases: 9 } };
}

function runResolveParamOptions(capture) {
  const resolve = capture.resolveParamOptions;
  const index = capture.indexModules(MODULES);

  // kind=role：首项「跟随设置」，标签走 i18n key，不用中文
  const roleSpec = index["summary.run"].params.role;
  const roleOptions = resolve("summary.run", "role", roleSpec, ROLES);
  eq(roleOptions.map((o) => o.value), ["", "wengao", "standard"], "role options = follow + roles");
  eq(roleOptions[0].labelKey, "capture.role.follow", "role follow uses i18n key");
  eq(roleOptions[0].label, "", "role follow has no literal label");
  eq(roleOptions[1].label, "文稿整理", "role label from payload");
  eq(roleOptions.length, 3, "role option count");

  // roles 为空时只有「跟随设置」
  const noRoles = resolve("summary.run", "role", roleSpec, []);
  eq(noRoles.map((o) => o.value), [""], "no roles -> follow only");

  // roles 里有空 key 的被丢掉
  const dirtyRoles = resolve("summary.run", "role", roleSpec, [{ key: "", name: "x" }, { key: "k", name: "" }]);
  eq(dirtyRoles.map((o) => o.value), ["", "k"], "empty role key dropped; empty name falls back to key");
  eq(dirtyRoles[1].label, "k", "empty role name falls back to key");

  // kind=select：原样用后端选项
  const modeSpec = index["merge.run"].params.mode;
  const modeOptions = resolve("merge.run", "mode", modeSpec, ROLES);
  eq(modeOptions.map((o) => o.value), ["auto", "quick", "precise"], "select options passthrough");
  eq(modeOptions[0].label, "自动识别", "select label passthrough");

  // subtitle.split allow_no_words：后端有选项时按后端
  const allowSpec = index["subtitle.split"].params.allow_no_words;
  const allowOptions = resolve("subtitle.split", "allow_no_words", allowSpec, ROLES);
  eq(allowOptions.map((o) => o.value), ["", "skip", "estimate"], "allow_no_words three states");
  eq(allowOptions[1].label, "仅含词级时间戳时执行", "backend label wins");

  // 老后端不给 options 时兜三态 i18n key
  const bare = resolve("subtitle.split", "allow_no_words", { kind: "select", default: "", label: "" }, ROLES);
  eq(bare.map((o) => o.value), ["", "skip", "estimate"], "fallback three states");
  eq(bare.map((o) => o.labelKey), ["capture.allowNoWords.follow", "capture.allowNoWords.skip", "capture.allowNoWords.estimate"], "fallback i18n keys");
  eq(bare.map((o) => o.label), ["", "", ""], "fallback has no literal labels");

  // 未声明的参数
  eq(resolve("summary.run", "nope", undefined, ROLES), [], "unknown spec -> empty");
  eq(resolve("transcribe", "x", index["transcribe"].params.x, ROLES), [], "module without params -> empty");

  // v2: kind=style / model / bool
  const catalog = {
    styles: [{ id: "st_1", name: "字幕样式 A" }, { id: "st_2", name: "" }],
    models: [{ id: "m_1", label: "DeepSeek V3" }, { id: "m_2", label: "" }],
  };
  const styleOptions = resolve("clip.export", "subtitle_style", { kind: "style", default: "", label: "样式" }, ROLES, catalog);
  eq(styleOptions.map((o) => o.value), ["", "st_1", "st_2"], "style options = follow + catalog.styles");
  eq(styleOptions[0].labelKey, "capture.style.follow", "style follow uses i18n key");
  eq(styleOptions[1].label, "字幕样式 A", "style label from catalog");
  eq(styleOptions[2].label, "st_2", "empty style name falls back to id");

  const modelOptions = resolve("summary.run", "model", { kind: "model", default: "", label: "模型" }, ROLES, catalog);
  eq(modelOptions.map((o) => o.value), ["", "m_1", "m_2"], "model options = follow + catalog.models");
  eq(modelOptions[0].labelKey, "capture.model.follow", "model follow uses i18n key");
  eq(modelOptions[1].label, "DeepSeek V3", "model label from catalog");
  eq(modelOptions[2].label, "m_2", "empty model label falls back to id");

  const boolOptions = resolve("clip.export", "burn_sub", { kind: "bool", default: false, label: "烧录" }, ROLES);
  eq(boolOptions.map((o) => o.value), ["false", "true"], "bool options values");
  eq(boolOptions.map((o) => o.labelKey), ["capture.bool.off", "capture.bool.on"], "bool options i18n keys");

  // 导出常量覆盖全部兜底 key
  eq(
    [...capture.CAPTURE_LOGIC_I18N_KEYS],
    [
      "capture.role.follow",
      "capture.style.follow",
      "capture.model.follow",
      "capture.bool.off",
      "capture.bool.on",
      "capture.allowNoWords.follow",
      "capture.allowNoWords.skip",
      "capture.allowNoWords.estimate",
    ],
    "i18n key contract",
  );

  // partitionModuleParams + countOverriddenAdvancedParams
  const tieredModule = {
    module: "clip.export",
    label: "导出切片",
    desc: "",
    group: "clip",
    requires: [],
    manual: false,
    params: {
      aspect: { kind: "select", default: "16x9", label: "画幅", tier: "primary" },
      legacy: { kind: "select", default: "a", label: "旧参数" },
      vertical_mode: { kind: "select", default: "center", label: "构图", tier: "advanced" },
      burn_sub: { kind: "bool", default: false, label: "烧录", tier: "advanced" },
    },
    default_params: { aspect: "16x9", vertical_mode: "center", burn_sub: false },
  };
  const part = capture.partitionModuleParams(tieredModule.params);
  eq(part.primary.map(([k]) => k), ["aspect", "legacy"], "primary + untiered params");
  eq(part.advanced.map(([k]) => k), ["vertical_mode", "burn_sub"], "advanced params");
  eq(capture.countOverriddenAdvancedParams(step("clip.export", { aspect: "9x16" }), tieredModule), 0, "primary override does not count as advanced");
  eq(capture.countOverriddenAdvancedParams(step("clip.export", { vertical_mode: "follow", burn_sub: true }), tieredModule), 2, "two advanced overrides counted");

  // groupModules
  const grouped = capture.groupModules(
    [
      { module: "transcribe", label: "转录", desc: "", group: "intake", requires: [], manual: false, params: {}, default_params: {} },
      { module: "clip.export", label: "导出", desc: "", group: "clip", requires: [], manual: false, params: {}, default_params: {} },
      { module: "custom.x", label: "未知", desc: "", requires: [], manual: false, params: {}, default_params: {} },
    ],
    [
      { key: "intake", label: "采集" },
      { key: "subtitle", label: "字幕" },
      { key: "summary", label: "总结" },
      { key: "clip", label: "切片" },
    ],
  );
  eq(grouped.map((g) => g.key), ["intake", "clip"], "empty groups filtered and order preserved");
  eq(grouped[1].modules.map((m) => m.module), ["clip.export", "custom.x"], "unknown group falls back to last group");

  // needsFocusHint + ensureFocusBeforeExport
  eq(capture.needsFocusHint([step("clip.export", { aspect: "9x16", vertical_mode: "follow" })]), true, "9x16 + follow without clip.focus triggers hint");
  eq(capture.needsFocusHint([step("clip.focus", {}), step("clip.export", { aspect: "9x16", vertical_mode: "follow" })]), false, "with clip.focus suppresses hint");
  eq(capture.needsFocusHint([step("clip.export", { aspect: "16x9", vertical_mode: "follow" })]), false, "16x9 does not trigger hint");
  eq(capture.needsFocusHint([step("clip.export", { aspect: "9x16", vertical_mode: "center" })]), false, "center mode does not trigger hint");
  eq(
    capture.needsFocusHint([
      step("transcribe"),
      step("clip.analyze"),
      step("clip.export", { aspect: "9x16", vertical_mode: "follow" }),
      step("clip.focus"),
    ]),
    true,
    "clip.focus after clip.export still triggers hint",
  );
  eq(
    capture.needsFocusHint([
      step("transcribe"),
      step("clip.analyze"),
      step("clip.focus"),
      step("clip.export", { aspect: "9x16", vertical_mode: "follow" }),
    ]),
    false,
    "clip.focus before clip.export suppresses hint",
  );

  const v2Modules = [
    ...MODULES.filter((m) => m.module !== "clip.analyze" && m.module !== "clip.focus"),
    {
      module: "clip.analyze",
      label: "切片候选生成",
      desc: "",
      group: "clip",
      requires: ["transcribe"],
      manual: false,
      params: {},
      default_params: {},
    },
    {
      module: "clip.focus",
      label: "主体检测",
      desc: "",
      group: "clip",
      requires: ["transcribe"],
      manual: false,
      params: {},
      default_params: {},
    },
    {
      module: "clip.export",
      label: "导出切片",
      desc: "",
      group: "clip",
      requires: ["transcribe", "clip.analyze"],
      manual: false,
      params: {},
      default_params: {},
    },
  ];
  const ensuredMissing = capture.ensureFocusBeforeExport(
    [
      step("transcribe"),
      step("clip.analyze"),
      step("clip.export", { aspect: "9x16", vertical_mode: "follow" }),
    ],
    v2Modules,
  );
  const ensuredMissingIds = ensuredMissing.steps.map((s) => s.module);
  eq(
    ensuredMissingIds.indexOf("clip.focus") >= 0 &&
      ensuredMissingIds.indexOf("clip.focus") < ensuredMissingIds.indexOf("clip.export"),
    true,
    "ensureFocusBeforeExport places clip.focus strictly before clip.export",
  );
  eq(capture.needsFocusHint(ensuredMissing.steps), false, "ensureFocusBeforeExport clears needsFocusHint");
  mirrorValidateSteps(ensuredMissing.steps, v2Modules);

  const ensuredReordered = capture.ensureFocusBeforeExport(
    [
      step("transcribe"),
      step("clip.analyze"),
      step("clip.export", { aspect: "9x16", vertical_mode: "follow" }),
      step("clip.focus"),
    ],
    v2Modules,
  );
  eq(
    ensuredReordered.steps.map((s) => s.module),
    ["transcribe", "clip.analyze", "clip.focus", "clip.export"],
    "ensureFocusBeforeExport moves existing trailing clip.focus before clip.export",
  );
  eq(ensuredReordered.auto_added, [], "reordering existing clip.focus reports empty auto_added");
  eq(capture.needsFocusHint(ensuredReordered.steps), false, "reordered steps clear needsFocusHint");
  mirrorValidateSteps(ensuredReordered.steps, v2Modules);

  // stepParamValue 三档
  const stepValue = capture.stepParamValue;
  eq(stepValue(step("summary.run", { role: "wengao" }), "role", roleSpec), "wengao", "explicit param wins");
  eq(stepValue(step("summary.run", {}), "role", roleSpec), "", "falls back to default (empty)");
  eq(stepValue(step("merge.run", {}), "mode", modeSpec), "auto", "falls back to default (auto)");
  eq(stepValue(undefined, "mode", modeSpec), "auto", "undefined step falls back to default");
  eq(stepValue(step("summary.run", { role: null }), "role", roleSpec), "", "null param falls back to default");
  eq(stepValue(step("summary.run", { role: 0 }), "role", roleSpec), "0", "numeric param stringified");
  return { detail: { cases: 18 } };
}

function runSegmentLabel(capture) {
  const label = capture.segmentLabel;
  eq(label({ path: "C:\\a.mp4", name: "第一段" }), "第一段", "name wins");
  eq(label({ path: "C:\\a.mp4", title: "旧标题" }), "旧标题", "title fallback");
  eq(label({ path: "C:\\a.mp4" }), "C:\\a.mp4", "path last resort");
  eq(label({ path: "C:\\a.mp4", name: "", title: "  " }), "C:\\a.mp4", "blank name/title skipped");
  eq(label({ path: "" }), "", "nothing to show");
  eq(label(null), "", "null segment");
  eq(label(undefined), "", "undefined segment");
  eq(label("C:\\a.mp4"), "", "string is not a segment");

  const segments = capture.toMergeSegments({
    id: "pm_1",
    segments: [
      { path: "C:\\a.mp4", name: "A", project_id: "pj_1" },
      { path: "  ", name: "blank" },
      { path: "C:\\b.mp4", title: "B", project_id: "pj_2" },
    ],
  });
  eq(segments.map((s) => s.path), ["C:\\a.mp4", "C:\\b.mp4"], "blank paths dropped");
  eq(segments.map((s) => s.label), ["A", "B"], "labels resolved");
  eq(segments.map((s) => s.projectId), ["pj_1", "pj_2"], "project ids kept");
  eq(capture.toMergeSegments(null), [], "null pending -> empty");
  eq(capture.toMergeSegments({ id: "x", segments: [] }), [], "empty segments");
  return { detail: { cases: 14 } };
}

function runEvaluateMergePreflight(capture) {
  const evaluate = capture.evaluateMergePreflight;

  const clean = {
    count: 2,
    missing: [],
    broken: [],
    can_quick: true,
    differences: [],
    estimate: {
      quick: { mode: "quick", size_bytes: 100, size_text: "100.0 MB", seconds: 3, seconds_text: "约 3 秒" },
      precise: { mode: "precise", size_bytes: 42, size_text: "42.0 MB", seconds: 120, seconds_text: "约 120 秒" },
    },
  };

  // 少于两段：一律阻断（payload 为空也一样）
  eq(evaluate(null, { segmentCount: 0 }).blocked, true, "no segments blocked");
  eq(evaluate(null, { segmentCount: 1 }).reason, "tooFew", "one segment blocked as tooFew");
  eq(evaluate(clean, { segmentCount: 1 }).blocked, true, "one segment blocked even with clean preflight");

  // 检测中不阻断，tone 压回 pending
  const busy = evaluate(clean, { segmentCount: 2, busy: true });
  eq([busy.blocked, busy.tone], [false, "pending"], "busy does not block");
  eq(busy.estimate, null, "busy has no estimate");

  // 没有预检结果：不阻断；有错误时 tone=warn
  const none = evaluate(null, { segmentCount: 2 });
  eq([none.blocked, none.tone], [false, "pending"], "no preflight does not block");
  const errored = evaluate(null, { segmentCount: 2, error: "预检失败" });
  eq([errored.blocked, errored.tone], [false, "warn"], "preflight error warns but does not block");

  // 缺失/坏文件：所有模式都阻断
  const bad = { ...clean, missing: [{ path: "a", name: "a" }], broken: [{ path: "b", name: "b" }] };
  for (const mode of ["auto", "quick", "precise"]) {
    const verdict = evaluate(bad, { segmentCount: 2, mode });
    eq([verdict.blocked, verdict.reason, verdict.badCount], [true, "badFiles", 2], "bad files block " + mode);
  }

  // quick 规格不一致：阻断
  const mismatch = {
    ...clean,
    can_quick: false,
    differences: [
      { field: "width", label: "分辨率", values: [{ name: "a", value: "1920" }] },
      { field: "fps", label: "帧率", values: [{ name: "a", value: "30 fps" }] },
    ],
  };
  const quickBlocked = evaluate(mismatch, { segmentCount: 2, mode: "quick" });
  eq([quickBlocked.blocked, quickBlocked.reason], [true, "quickMismatch"], "quick blocks on mismatch");
  eq(quickBlocked.differenceLabels, ["分辨率", "帧率"], "difference labels from backend");

  // auto 遇到不一致：放行并降级 precise
  const autoOk = evaluate(mismatch, { segmentCount: 2, mode: "auto" });
  eq([autoOk.blocked, autoOk.resolvedMode, autoOk.tone], [false, "precise", "warn"], "auto downgrades to precise");
  eq(autoOk.estimate?.mode, "precise", "auto picks precise estimate");

  // precise 显式选：放行
  const preciseOk = evaluate(mismatch, { segmentCount: 2, mode: "precise" });
  eq([preciseOk.blocked, preciseOk.resolvedMode], [false, "precise"], "precise always passes");

  // 一致 + auto：走 quick 并给 quick 估算
  const quickOk = evaluate(clean, { segmentCount: 2, mode: "auto" });
  eq([quickOk.blocked, quickOk.resolvedMode, quickOk.tone], [false, "quick", "ok"], "auto uses quick when consistent");
  eq(quickOk.estimate?.mode, "quick", "auto picks quick estimate");
  eq(quickOk.estimate?.size_text, "100.0 MB", "estimate text passthrough");

  // 认不出的 mode 按 auto 处理
  eq(evaluate(clean, { segmentCount: 2, mode: "bogus" }).resolvedMode, "quick", "unknown mode treated as auto");

  // 估算缺失不崩
  eq(evaluate({ ...clean, estimate: undefined }, { segmentCount: 2 }).estimate, null, "missing estimate tolerated");
  return { detail: { cases: 15 } };
}

function runPendingFocusSlot(capture) {
  // 初始为空
  eq(capture.consumePendingFocusMergeId(), "", "initially empty");
  eq(capture.consumePendingFocusMergeId(), "", "still empty on second read");

  // 写一次、读一次即清空
  capture.setPendingFocusMergeId("pm_abc");
  eq(capture.consumePendingFocusMergeId(), "pm_abc", "read returns the id");
  eq(capture.consumePendingFocusMergeId(), "", "cleared after one read");

  // 覆盖写
  capture.setPendingFocusMergeId("pm_1");
  capture.setPendingFocusMergeId("pm_2");
  eq(capture.consumePendingFocusMergeId(), "pm_2", "last write wins");

  // 空串等于清空
  capture.setPendingFocusMergeId("pm_x");
  capture.setPendingFocusMergeId("");
  eq(capture.consumePendingFocusMergeId(), "", "empty write clears");

  // 非字符串入参被收敛
  capture.setPendingFocusMergeId(undefined);
  eq(capture.consumePendingFocusMergeId(), "", "undefined tolerated");
  capture.setPendingFocusMergeId(42);
  eq(capture.consumePendingFocusMergeId(), "42", "number coerced");

  // 模块级变量：不依赖 window
  eq(typeof globalThis.window, "undefined", "no window in node (slot must not need it)");

  // pickPendingMerge
  const items = [{ id: "pm_a", segments: [] }, { id: "pm_b", segments: [] }];
  eq(capture.pickPendingMerge(items, "pm_b")?.id, "pm_b", "focus hit");
  eq(capture.pickPendingMerge(items, "pm_missing")?.id, "pm_a", "focus miss falls back to first");
  eq(capture.pickPendingMerge(items, "")?.id, "pm_a", "empty focus picks first");
  eq(capture.pickPendingMerge([], "pm_a"), null, "empty queue -> null");
  eq(capture.pickPendingMerge(null, "pm_a"), null, "null queue -> null");
  return { detail: { cases: 15 } };
}

function runFailedItems(capture) {
  const failed = capture.failedItemsOf;
  const result = {
    total: 3,
    items: [
      { bvid: "BV1", title: "第一集", page: 1, status: "succeeded" },
      { bvid: "BV2", title: "第二集", page: 2, status: "failed" },
      { bvid: "BV3", title: "第三集", page: 3 },
    ],
  };
  const rows = failed(result);
  eq(rows.map((r) => r.bvid), ["BV2", "BV3"], "non-succeeded counted as failed");
  eq(rows.map((r) => r.page), [2, 3], "page kept");
  eq(failed({ items: [] }), [], "no items");
  eq(failed(null), [], "null result");
  eq(failed("not json"), [], "garbage result");
  eq(failed({ items: [{ bvid: "BV", status: "succeeded" }] }), [], "all succeeded");

  const backends = { default: "ytdlp", ytdlp: { found: true }, bbdown: { found: false } };
  eq(capture.backendReady(backends, "ytdlp"), true, "ytdlp ready");
  eq(capture.backendReady(backends, "bbdown"), false, "bbdown missing");
  eq(capture.backendReady(null, "ytdlp"), false, "null backends");
  eq(capture.backendReady({}, "ytdlp"), false, "empty backends");
  eq(capture.backendReady({ bbdown: "yes" }, "bbdown"), false, "non-object entry");
  return { detail: { cases: 11 } };
}

/* ===================================================================== *
 * 3. jobs-logic —— 折叠 / Tab / 事件 / 徽章 / 分组
 * ===================================================================== */
const PIPELINE = (id, childIds, extra = {}) => ({
  id,
  type: "pipeline.run",
  status: "running",
  result: { child_job_ids: childIds, groups: [], ...extra },
});

function runCollectFoldedChildIds(jobs) {
  const jobs_ = [
    PIPELINE("j_pipe_a", ["j_c1", "j_c2"]),
    { id: "j_c1", type: "transcribe", status: "succeeded", payload: { pipeline_id: "j_pipe_a" } },
    { id: "j_c2", type: "summary.run", status: "running" },
    // 单步重试出来的新任务：父快照还没更新，只靠 payload.pipeline_id 认出
    { id: "j_c3", type: "transcribe", status: "running", payload: { pipeline_id: "j_pipe_a" } },
    // 指向一条不存在的父任务：不许折叠（否则这张卡永远看不到）
    { id: "j_orphan", type: "transcribe", status: "running", payload: { pipeline_id: "j_gone" } },
    { id: "j_solo", type: "download.item", status: "succeeded" },
  ];
  const folded = jobs.collectFoldedChildIds(jobs_);
  eq(Object.keys(folded).sort(), ["j_c1", "j_c2", "j_c3"], "channel 1 + channel 2 folded, orphan kept");
  eq(folded.j_orphan, undefined, "orphan pipeline id not folded");
  eq(folded.j_solo, undefined, "standalone job not folded");

  // 父快照的 result 是 JSON 字符串时也要认
  const stringy = [
    { id: "j_pipe_s", type: "pipeline.run", status: "running", result: JSON.stringify({ child_job_ids: ["j_x"] }) },
    { id: "j_x", type: "transcribe", status: "running" },
  ];
  eq(Object.keys(jobs.collectFoldedChildIds(stringy)), ["j_x"], "string result parsed");

  // 空输入
  eq(jobs.collectFoldedChildIds([]), {}, "empty list");
  eq(jobs.collectFoldedChildIds(null), {}, "null list");

  // findPipelineParentId
  eq(jobs.findPipelineParentId(jobs_, "j_c1"), "j_pipe_a", "direct payload wins");
  eq(jobs.findPipelineParentId(jobs_, "j_c2"), "j_pipe_a", "reverse lookup via child_job_ids");
  eq(jobs.findPipelineParentId(jobs_, "j_solo"), "", "no parent");
  eq(jobs.findPipelineParentId(jobs_, ""), "", "empty child id");
  eq(jobs.findPipelineParentId(null, "j_c1"), "", "null jobs");
  return { detail: { cases: 12 } };
}

function runIsHiddenSingleBatch(jobs) {
  const hidden = jobs.isHiddenSingleBatch;
  eq(hidden({ id: "a", type: "download.batch", batch_total: 1 }), true, "single batch hidden");
  eq(hidden({ id: "b", type: "download.batch", batch_total: 2 }), false, "multi batch visible");
  eq(hidden({ id: "c", type: "download.batch" }), false, "unknown total visible");
  eq(hidden({ id: "d", type: "download.item", batch_total: 1 }), false, "single item is not batch");
  eq(hidden({ id: "e", type: "transcribe", batch_total: 1 }), false, "other types untouched");
  eq(hidden(null), false, "null job");

  // batchTotalOf 四条兜底通道
  const total = jobs.batchTotalOf;
  eq(total({ id: "a", type: "download.batch", batch_total: 5 }), 5, "batch_total first");
  eq(total({ id: "b", type: "download.batch", payload: { items: [{}, {}, {}] } }), 3, "payload.items");
  eq(total({ id: "c", type: "download.batch", payload: { page_count: 7 } }), 7, "payload.page_count");
  eq(total({ id: "d", type: "download.batch", result: { total: 9 } }), 9, "result.total");
  eq(total({ id: "e", type: "download.batch", result: { items: [{}, {}] } }), 2, "result.items");
  eq(total({ id: "f", type: "download.batch" }), 0, "unknown is 0 not 1");
  eq(total({ id: "g", type: "download.batch", payload: JSON.stringify({ page_count: 4 }) }), 4, "string payload");
  return { detail: { cases: 14 } };
}

function runFilterJobsByTab(jobs) {
  const rows = [
    PIPELINE("j_pipe", ["j_tr", "j_sum"]),
    { id: "j_tr", type: "transcribe", status: "running", payload: { pipeline_id: "j_pipe" } },
    { id: "j_sum", type: "summary.run", status: "queued" },
    { id: "j_dl_multi", type: "download.batch", status: "running", batch_total: 3 },
    { id: "j_dl_single", type: "download.batch", status: "succeeded", batch_total: 1 },
    { id: "j_dl_item", type: "download.item", status: "succeeded" },
    { id: "j_merge", type: "merge.run", status: "succeeded" },
    { id: "j_sub_export", type: "subtitle.export", status: "succeeded" },
    { id: "j_sub_opt", type: "subtitle.optimize", status: "running" },
    { id: "j_clip", type: "clip.analyze", status: "succeeded" },
    { id: "j_demo", type: "dev.demo", status: "running" },
    { id: "j_cuda", type: "transcribe.cuda.install", status: "running" },
    { id: "j_publish", type: "publish.note", status: "succeeded" },
  ];

  // all：折叠子任务 + 隐藏单集批次
  eq(
    jobs.filterJobsByTab(rows, "all").map((j) => j.id),
    ["j_pipe", "j_dl_multi", "j_dl_item", "j_merge", "j_sub_export", "j_sub_opt", "j_clip", "j_demo", "j_cuda", "j_publish"],
    "all hides folded children and single batch",
  );

  // 单项 Tab 平铺子任务，pipeline.run 不落任何一格
  eq(jobs.filterJobsByTab(rows, "transcribe").map((j) => j.id), ["j_tr"], "transcribe tab flattens children (cuda.install stays in system)");
  eq(jobs.filterJobsByTab(rows, "summary").map((j) => j.id), ["j_sum"], "summary tab");
  eq(jobs.filterJobsByTab(rows, "download").map((j) => j.id), ["j_dl_multi", "j_dl_single", "j_dl_item"], "download tab keeps single batch");
  eq(jobs.filterJobsByTab(rows, "subtitle").map((j) => j.id), ["j_sub_opt"], "subtitle.export goes to export");
  eq(jobs.filterJobsByTab(rows, "export").map((j) => j.id), ["j_sub_export", "j_publish"], "export bucket (merge.run keeps its own bucket, as in app.js)");
  eq(jobs.filterJobsByTab(rows, "clip").map((j) => j.id), ["j_clip"], "clip tab");
  eq(jobs.filterJobsByTab(rows, "merge").map((j) => j.id), ["j_merge"], "merge tab");
  eq(jobs.filterJobsByTab(rows, "system").map((j) => j.id), ["j_demo", "j_cuda"], "system tab");

  // pipeline.run 不在任何单项 Tab
  for (const tab of ["download", "transcribe", "subtitle", "summary", "clip", "merge", "export", "system"]) {
    ok(!jobs.filterJobsByTab(rows, tab).some((j) => j.id === "j_pipe"), "pipeline.run never lands in tab " + tab);
  }

  // 认不出的 tab 返回空（不是全量）
  eq(jobs.filterJobsByTab(rows, "bogus"), [], "unknown tab -> empty");
  eq(jobs.filterJobsByTab(null, "all"), [], "null jobs");

  // 角标计数
  const counts = jobs.countByTab(rows);
  eq(counts.all, 10, "all count = top-level cards");
  eq(counts.transcribe, 1, "transcribe count (cuda.install counts as system)");
  eq(counts.merge, 1, "merge count");
  eq(counts.export, 2, "export count");
  eq(counts.system, 2, "system count");
  return { detail: { cases: 20 } };
}

function runMergeJobEventPatch(jobs) {
  const prev = {
    id: "j_1",
    type: "download.batch",
    status: "running",
    progress: 0.2,
    target_title: "某视频",
    batch_total: 3,
    payload: { items: [{}, {}, {}] },
    result: { items: [{ status: "succeeded" }] },
    project_id: "pj_1",
    created_at: "2026-12-09T10:00:00",
    started_at: "2026-12-09T10:00:01",
    stage: "下载中",
  };
  // 扁平心跳：只有 id/status/stage/progress
  const merged = jobs.mergeJobEventPatch(prev, { id: "j_1", status: "running", stage: "下载中 2/3", progress: 0.5 });
  eq(merged.status, "running", "status updated");
  eq(merged.progress, 0.5, "progress updated");
  eq(merged.stage, "下载中 2/3", "stage updated");
  for (const key of jobs.MERGE_KEEP) {
    ok(merged[key] !== undefined && merged[key] !== null && merged[key] !== "", "MERGE_KEEP key survives: " + key);
  }
  eq(merged.target_title, "某视频", "target_title kept");
  eq(merged.batch_total, 3, "batch_total kept");
  eq(merged.type, "download.batch", "type kept");
  eq(merged.project_id, "pj_1", "project_id kept");
  eq(merged.created_at, "2026-12-09T10:00:00", "created_at kept");
  eq(merged.started_at, "2026-12-09T10:00:01", "started_at kept");
  eq(merged.payload, prev.payload, "payload kept");
  eq(merged.result, prev.result, "result kept");

  // 补丁里 result 是字符串（序列化快照）时也算有值
  const withResult = jobs.mergeJobEventPatch(prev, { id: "j_1", status: "succeeded", result: { total: 3 } });
  eq(withResult.result, { total: 3 }, "explicit result overrides");

  // 补丁里 result 是空对象时留旧值
  const emptyResult = jobs.mergeJobEventPatch(prev, { id: "j_1", status: "running", result: {} });
  eq(emptyResult.result, prev.result, "empty result patch keeps old");

  // 补丁显式给了空串：留旧值（旧版 lost() 语义）
  const blankPatch = jobs.mergeJobEventPatch(prev, { id: "j_1", status: "running", target_title: "" });
  eq(blankPatch.target_title, "某视频", "blank patch keeps old title");

  // 新任务：直接返回补丁
  const fresh = jobs.mergeJobEventPatch(null, { id: "j_new", status: "queued" });
  eq(fresh.id, "j_new", "new job passthrough");
  const freshById = jobs.mergeJobEventPatch({}, { id: "j_new2", status: "queued" });
  eq(freshById.id, "j_new2", "prev without id treated as new");

  // 补丁缺 id：原样返回 prev
  eq(jobs.mergeJobEventPatch(prev, { status: "running" }), prev, "patch without id keeps prev");
  eq(jobs.mergeJobEventPatch(null, { status: "running" }), null, "no prev no id -> null");

  // 不改进程入参
  ok(prev.status === "running", "prev not mutated");

  // MERGE_KEEP 名单与旧版 app.js 对齐（多两条 created_at/started_at）
  eq([...jobs.MERGE_KEEP], ["target_title", "batch_total", "type", "payload", "result", "project_id", "created_at", "started_at"], "MERGE_KEEP order");
  return { detail: { cases: 20 } };
}

function runJobStatusBadge(jobs) {
  const badge = jobs.jobStatusBadge;
  eq(badge({ id: "a", status: "running" }), { key: "jobs.status.running", tone: "ok", state: "running" }, "running");
  eq(badge({ id: "b", status: "queued" }), { key: "jobs.status.queued", tone: "muted", state: "queued" }, "queued");
  eq(badge({ id: "c", status: "succeeded" }), { key: "jobs.status.done", tone: "ok", state: "succeeded" }, "succeeded");
  eq(badge({ id: "d", status: "failed" }), { key: "jobs.status.failed", tone: "danger", state: "failed" }, "failed");
  eq(badge({ id: "e", status: "canceled" }), { key: "jobs.status.canceled", tone: "muted", state: "canceled" }, "canceled");
  eq(badge({ id: "f", status: "paused" }), { key: "jobs.status.paused", tone: "muted", state: "paused" }, "paused");
  eq(badge({ id: "g", status: "weird" }), { key: "jobs.status.unknown", tone: "muted", state: "unknown" }, "unknown");
  eq(badge(null).state, "unknown", "null job -> unknown");

  // waiting_merge 优先级高于「进行中」
  eq(
    badge({ id: "h", status: "running", result: { waiting_merge: true } }),
    { key: "jobs.status.waitingMerge", tone: "warn", state: "waiting_merge" },
    "waiting_merge wins over running",
  );
  // 非 running 时 waiting_merge 不生效
  eq(badge({ id: "i", status: "succeeded", result: { waiting_merge: true } }).state, "succeeded", "waiting_merge ignored when not running");
  // result 是字符串也要认
  eq(badge({ id: "j", status: "running", result: JSON.stringify({ waiting_merge: true }) }).state, "waiting_merge", "string result parsed");

  // waiting_review 优先级高于「进行中」，次于 waiting_merge
  eq(
    badge({ id: "h2", status: "running", result: { waiting_review: true } }),
    { key: "jobs.status.waitingReview", tone: "warn", state: "waiting_review" },
    "waiting_review wins over running",
  );
  eq(
    badge({ id: "h3", status: "succeeded", result: { waiting_review: true } }).state,
    "succeeded",
    "waiting_review ignored when not running",
  );

  // partial_ok 只在 failed 时生效
  eq(
    badge({ id: "k", status: "failed", result: { partial_ok: true } }),
    { key: "jobs.status.partialOk", tone: "warn", state: "partial_ok" },
    "partial_ok on failed",
  );
  eq(badge({ id: "l", status: "running", result: { partial_ok: true } }).state, "running", "partial_ok ignored when not failed");

  // 兼容 done/completed/success 三个历史别名
  eq(badge({ id: "m", status: "done" }).state, "succeeded", "done alias");
  eq(badge({ id: "n", status: "completed" }).state, "succeeded", "completed alias");
  eq(badge({ id: "o", status: "success" }).state, "succeeded", "success alias");

  // 8 态（任务）：running/queued/succeeded/failed/canceled/paused/unknown/waiting_merge 都已覆盖
  const tones = new Set([badge({ id: "x", status: "running" }).tone, badge({ id: "x", status: "failed" }).tone, badge({ id: "x", status: "queued" }).tone, "warn"]);
  eq([...tones].sort(), ["danger", "muted", "ok", "warn"], "four tones used");

  // 步骤 7 态
  const stepBadge = jobs.stepStatusBadge;
  eq(stepBadge("waiting_merge"), { key: "jobs.step.waitingMerge", tone: "warn", state: "waiting_merge" }, "step waiting_merge");
  eq(stepBadge("waiting_review"), { key: "jobs.step.waitingReview", tone: "warn", state: "waiting_review" }, "step waiting_review");
  eq(stepBadge("succeeded"), { key: "jobs.step.succeeded", tone: "ok", state: "succeeded" }, "step succeeded");
  eq(stepBadge("running"), { key: "jobs.step.running", tone: "ok", state: "running" }, "step running");
  eq(stepBadge("failed"), { key: "jobs.step.failed", tone: "danger", state: "failed" }, "step failed");
  eq(stepBadge("canceled"), { key: "jobs.step.canceled", tone: "muted", state: "canceled" }, "step canceled");
  eq(stepBadge("skipped"), { key: "jobs.step.skipped", tone: "muted", state: "skipped" }, "step skipped");
  eq(stepBadge("queued"), { key: "jobs.step.queued", tone: "muted", state: "queued" }, "step queued");
  eq(stepBadge("pending"), { key: "jobs.step.pending", tone: "muted", state: "pending" }, "step pending");
  eq(stepBadge(null).state, "pending", "null step -> pending");
  eq(stepBadge("").state, "pending", "empty step -> pending");

  // i18n key 合同
  eq([...jobs.JOBS_LOGIC_I18N_KEYS].length, 12, "i18n key contract size");
  return { detail: { cases: 26 } };
}

function runCollectPipelineGroups(jobs) {
  const single = {
    id: "j_pipe_1",
    type: "pipeline.run",
    status: "running",
    result: {
      groups: [
        {
          group_key: "pj_1",
          title: "视频一",
          project_id: "pj_1",
          steps: [
            { step_key: "pj_1:transcribe", module: "transcribe", status: "succeeded" },
            { step_key: "pj_1:summary.run", module: "summary.run", status: "running", progress: 0.5 },
          ],
        },
      ],
    },
  };
  const one = jobs.collectPipelineGroups(single);
  eq(one.length, 1, "single group");
  eq(one[0].showHead, false, "single group hides head");
  eq(one[0].steps.length, 2, "steps kept");
  eq(one[0].doneCount, 1, "done count");
  eq(one[0].title, "视频一", "group title kept");

  const multi = {
    id: "j_pipe_2",
    type: "pipeline.run",
    status: "running",
    result: {
      groups: [
        { group_key: "pj_a", title: "A", project_id: "pj_a", steps: [{ module: "transcribe", status: "succeeded" }, { module: "summary.run", status: "skipped" }] },
        { group_key: "pj_b", title: "", project_id: "pj_b", steps: [{ module: "transcribe", status: "failed" }] },
      ],
    },
  };
  const many = jobs.collectPipelineGroups(multi);
  eq(many.length, 2, "two groups");
  eq(many.map((g) => g.showHead), [true, true], "multi groups show heads");
  eq(many[0].doneCount, 2, "succeeded + skipped both count as done");
  eq(many[1].title, "pj_b", "empty title falls back to key");
  eq(many[1].doneCount, 0, "failed is not done");

  // 无 result / 无 groups
  eq(jobs.collectPipelineGroups({ id: "x", type: "pipeline.run" }), [], "no result -> empty");
  eq(jobs.collectPipelineGroups({ id: "x", type: "pipeline.run", result: { groups: [] } }), [], "empty groups");
  eq(jobs.collectPipelineGroups(null), [], "null job");
  // 脏步骤被丢掉
  const dirty = jobs.collectPipelineGroups({ id: "y", type: "pipeline.run", result: { groups: [{ group_key: "g", steps: [{}, { module: "transcribe", status: "running" }] }] } });
  eq(dirty[0].steps.length, 1, "empty step objects dropped");

  // pipelineStats
  const stats = jobs.pipelineStats(multi);
  eq([stats.total, stats.done, stats.failed], [3, 2, 1], "pipeline stats");
  eq(stats.running, null, "no running step");
  const withRunning = jobs.pipelineStats(single);
  eq(withRunning.running?.module, "summary.run", "first running step");
  eq(jobs.pipelineStats(null).total, 0, "null stats");

  // stepActionOf
  eq(jobs.stepActionOf({ status: "waiting_merge" }), "merge", "waiting_merge action");
  eq(jobs.stepActionOf({ status: "running", job_id: "j" }), "cancel", "running action");
  eq(jobs.stepActionOf({ status: "queued", job_id: "j" }), "cancel", "queued action");
  eq(jobs.stepActionOf({ status: "waiting_review" }), "review", "waiting_review action");
  eq(jobs.stepActionOf({ status: "failed", job_id: "j" }), "retry-step", "failed action");
  eq(jobs.stepActionOf({ status: "canceled", job_id: "j" }), "retry-step", "canceled action");
  eq(jobs.stepActionOf({ status: "failed" }), null, "failed without job_id has no action");
  eq(jobs.stepActionOf({ status: "succeeded", job_id: "j" }), null, "succeeded has no action");
  eq(jobs.stepActionOf(null), null, "null step");

  // pipelineActionOf
  eq(jobs.pipelineActionOf({ status: "running" }), "cancel", "pipeline cancel");
  eq(jobs.pipelineActionOf({ status: "queued" }), "cancel", "pipeline queued cancel");
  eq(jobs.pipelineActionOf({ status: "failed" }), "retry", "pipeline retry");
  eq(jobs.pipelineActionOf({ status: "canceled" }), "retry", "pipeline canceled retry");
  eq(jobs.pipelineActionOf({ status: "succeeded" }), null, "pipeline succeeded no action");

  // pendingMergeIdOf
  eq(jobs.pendingMergeIdOf({ id: "p", result: { pending_merge_id: "pm_1" } }), "pm_1", "pending id read");
  eq(jobs.pendingMergeIdOf({ id: "p", result: {} }), "", "missing pending id");
  eq(jobs.pendingMergeIdOf(null), "", "null job pending id");

  // demoVisible（真 RPC 开关）
  eq(jobs.demoVisible({ dev_tools_visible: true }), true, "demo visible");
  eq(jobs.demoVisible({ dev_tools_visible: false }), false, "demo hidden");
  eq(jobs.demoVisible({}), false, "demo default hidden");
  eq(jobs.demoVisible(null), false, "null prefs");

  // jobRowToSnapshot
  eq(jobs.jobRowToSnapshot({ id: "j", type: "transcribe", status: "running", progress: 0.3 }).type, "transcribe", "snapshot type");
  eq(jobs.jobRowToSnapshot({ id: "" }), null, "empty id -> null");
  return { detail: { cases: 33 } };
}

/* ===================================================================== *
 * 4. 契约源码级断言（类型层的键名/参数名，运行期拿不到）
 * ===================================================================== */
function runContractSource() {
  const source = readSource("shared/ipc-contract.ts");
  const code = stripCommentsToCodeLines(source).join("\n");

  const RPC_KEYS = [
    "task_mode.list",
    "task_mode.select",
    "task_mode.save",
    "task_mode.delete",
    "task_mode.pending_merges",
    "task_mode.confirm_merge",
    "task_mode.cancel_merge",
    "task_mode.run_projects",
    "task_mode.pending_reviews",
    "task_mode.confirm_review",
    "task_mode.cancel_review",
    "download.retry_failed",
  ];
  for (const key of RPC_KEYS) {
    ok(code.includes('"' + key + '":'), "WbRpcMethodMap has " + key);
  }

  const EVENT_KEYS = [
    "job.finished",
    "task_mode.progress",
    "task_mode.waiting_merge",
    "task_mode.pending_merges",
    "task_mode.waiting_review",
    "task_mode.pending_reviews",
  ];
  for (const key of EVENT_KEYS) {
    ok(code.includes('"' + key + '":'), "WbEventMap has " + key);
  }

  // 类型接口都在
  for (const typeName of ["TaskModeModule", "TaskModeStep", "TaskModeMode", "TaskModeListResult", "PendingMergeItem", "PendingMergesResult", "TaskModeRole", "TaskModeModuleParam", "PendingMergeSegment", "PipelineResumeSummary", "SavedTaskMode"]) {
    ok(new RegExp("export interface " + typeName + "\\b").test(code), "exports " + typeName);
  }

  // task_mode.save 的 mode 是 SavedTaskMode（只有 id/name/steps），不是 TaskModeMode
  ok(/\"task_mode\.save\":\s*\{\s*params:[^}]*\}\s*;\s*result:\s*TaskModeListResult\s*&\s*\{\s*mode:\s*SavedTaskMode\s*\}/.test(code.replace(/\s+/g, " ")), "task_mode.save returns SavedTaskMode");
  ok(!/mode:\s*TaskModeMode\s*\}/.test(code.replace(/\s+/g, " ")), "task_mode.save must not claim TaskModeMode");

  // job.retry 是联合返回
  ok(/\"job\.retry\":\s*\{\s*params:\s*\{\s*id:\s*string\s*\};?\s*result:\s*WbJobSnapshot\s*\|\s*PipelineResumeSummary\s*\}/.test(code), "job.retry result is a union with PipelineResumeSummary");

  // 参数名与后端 Pydantic 模型逐字一致
  for (const param of ["mode_id", "pending_id", "post_steps", "out_dir", "paths", "backend"]) {
    ok(code.includes(param + "?:"), "confirm/retry params include " + param);
  }

  // 模块参数规格抄后端 MODULE_SPECS 的三个键（kind / default / options）
  ok(code.includes('kind: "select" | "role"'), "TaskModeModuleParam kind union");
  ok(code.includes("options?: Array<{ value: string; label: string }>"), "TaskModeModuleParam options shape");

  // 事件字段严格按 D18 第 2 条
  ok(/project_id:\s*string;\s*mode_id:\s*string;\s*module:\s*string;\s*label:\s*string;\s*index:\s*number;\s*total:\s*number;\s*status:\s*string;\s*message:\s*string;/.test(code.replace(/\s+/g, " ")), "task_mode.progress field order matches D18");

  // 传输层与不变量零改动：M0 方法与版本常量保持原值
  ok(code.includes("export const WB_IPC_VERSION = 1 as const"), "WB_IPC_VERSION unchanged");
  ok(code.includes('export const WB_M0_IMPLEMENTED_RPC_METHODS = ["app.info", "app.bootstrap", "app.shutdown"] as const'), "M0 method list unchanged");
  return { detail: { rpc: RPC_KEYS.length, events: EVENT_KEYS.length, types: 10 } };
}

/* ===================================================================== *
 * 5. 静态契约：三个文件非注释代码行零裸中文 / 零硬编码颜色
 * ===================================================================== */
function runStaticHygiene() {
  const FILES = ["shared/ipc-contract.ts", "src/pages/capture-logic.ts", "src/panels/jobs-logic.ts"];
  const cjkHits = [];
  const colorHits = [];
  for (const file of FILES) {
    const lines = stripCommentsToCodeLines(readSource(file));
    lines.forEach((line, index) => {
      if (CJK_RE.test(line)) cjkHits.push(file + ":" + (index + 1) + " " + line.trim().slice(0, 90));
      if (COLOR_RE.test(line)) colorHits.push(file + ":" + (index + 1) + " " + line.trim().slice(0, 90));
    });
  }
  eq(cjkHits, [], "bare CJK in code lines of the three logic/contract files");
  eq(colorHits, [], "hardcoded colors in the three logic/contract files");

  // 三个文件都不 import React / 不发 RPC（纯逻辑层）
  for (const file of ["src/pages/capture-logic.ts", "src/panels/jobs-logic.ts"]) {
    const code = stripCommentsToCodeLines(readSource(file)).join("\n");
    ok(!/from\s+"react"/.test(code), file + " must not import react");
    ok(!/callRpc|callRawRpc|wbDesktop/.test(code), file + " must not touch the RPC layer");
    ok(!/window\./.test(code), file + " must not depend on window");
    ok(!/document\./.test(code), file + " must not depend on document");
  }

  // 聚焦 slot 只用了模块级变量（没有 sessionStorage / window 兜底）
  const captureCode = stripCommentsToCodeLines(readSource("src/pages/capture-logic.ts")).join("\n");
  ok(/let pendingFocusMergeId = ""/.test(captureCode), "focus slot is a module-level variable");
  ok(/export function setPendingFocusMergeId/.test(captureCode), "setPendingFocusMergeId exported");
  ok(/export function consumePendingFocusMergeId/.test(captureCode), "consumePendingFocusMergeId exported");
  ok(/pendingFocusMergeId = "";\s*\n\s*return value;/.test(captureCode.replace(/\r\n/g, "\n")), "consume clears before returning");

  return { detail: { files: FILES.length, cjkHits: 0, colorHits: 0 } };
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

    await check("1-capture-quality", "normalizeQuality：五档 + 历史别名 + 未知回落", () => runNormalizeQuality(logic.capture));
    await check("2-capture-steps", "canMoveStep/moveStep：依赖挡住相邻交换、越界拒绝", () => runCanMoveStep(logic.capture));
    await check("2-capture-steps", "addStep：merge.run 置顶 + 递归补齐 requires", () => runAddStep(logic.capture));
    await check("2-capture-steps", "removeStep：级联删除下游依赖", () => runRemoveStep(logic.capture));
    await check("3-capture-params", "resolveParamOptions：kind=role 用 roles 填、三态兜底", () => runResolveParamOptions(logic.capture));
    await check("3-capture-params", "segmentLabel/toMergeSegments：name||title||path 三键兜底", () => runSegmentLabel(logic.capture));
    await check("4-capture-preflight", "evaluateMergePreflight：缺失/损坏/quick 不一致阻断 + 估算", () => runEvaluateMergePreflight(logic.capture));
    await check("5-capture-focus", "待合并聚焦 slot：写一次读一次即清空", () => runPendingFocusSlot(logic.capture));
    await check("6-capture-retry", "failedItemsOf/backendReady：失败项与后端可用性", () => runFailedItems(logic.capture));

    await check("7-jobs-fold", "collectFoldedChildIds：双通道折叠 + 孤儿父 id 不折叠", () => runCollectFoldedChildIds(logic.jobs));
    await check("7-jobs-fold", "isHiddenSingleBatch/batchTotalOf：单集隐藏与四条兜底通道", () => runIsHiddenSingleBatch(logic.jobs));
    await check("8-jobs-tabs", "filterJobsByTab/countByTab：all 折叠、单项平铺、pipeline 不落格", () => runFilterJobsByTab(logic.jobs));
    await check("9-jobs-events", "mergeJobEventPatch：MERGE_KEEP 不被事件抹成 undefined", () => runMergeJobEventPatch(logic.jobs));
    await check("10-jobs-badge", "jobStatusBadge/stepStatusBadge：8 态含 waiting_merge 与 partial_ok", () => runJobStatusBadge(logic.jobs));
    await check("11-jobs-groups", "collectPipelineGroups：按 groups 分组、单组省组头", () => runCollectPipelineGroups(logic.jobs));

    await check("12-contract", "ipc-contract：8 RPC + 4 事件 + 类型接口 + job.retry 联合", () => runContractSource());
    await check("13-static", "三个文件非注释代码行零裸中文、零硬编码颜色", () => runStaticHygiene());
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
  console.log("[parity-b1] VERDICT " + record.verdict + " -> " + path.join(evidenceDir, "unit-checks.json"));
  process.exitCode = exitCode;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
