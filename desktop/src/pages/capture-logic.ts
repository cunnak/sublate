/**
 * capture-logic.ts —— 新建采集页的纯逻辑层（Sublate Parity 批次 1 · #2 / #19）。
 * ---------------------------------------------------------------------------
 * 后端零改动。这里的每一条判据都在 `video_workbench/web/js/pages/newtask.js` 与
 * `video_workbench/core/task_modes.py` 里有对应实现，**逐条对齐而不是重新发明**：
 *
 *   - `normalizeQuality` ↔ `config.normalize_quality`（`_QUALITY_ALIASES` 表）；
 *   - `canMoveStep` / `addStep` / `removeStep` ↔ `newtask.js` 的
 *     `canMoveStep` / `addModule` / `removeStep` 与 `task_modes.validate_steps`；
 *   - `resolveParamOptions` ↔ `newtask.js:paintModeEditor` 里 `kind==="role"` 那条分支；
 *   - `segmentLabel` ↔ `newtask.js:applyPending` 的 `seg.title || seg.path`；
 *   - `evaluateMergePreflight` ↔ `newtask.js:evaluateMergePreflight`。
 *
 * 为什么单独一个文件：这些是「拖拽排序会不会把依赖打乱」「预检该不该拦住提交」这类
 * 判断，混在组件里只能靠点界面验。抽成纯函数后可以对着数据直接断言。
 *
 * **本文件不含任何界面文案、不含颜色、不 import React、不发 RPC。** 返回的都是
 * 语义键（`tone` / `blocked` / `reason`），文案由页面按 i18n 字典渲染。
 */
import type {
  ClipExportPreset,
  ClipExportPresetConfig,
  JsonPrimitive,
  PendingMergeItem,
  PendingMergeSegment,
  TaskModeModule,
  TaskModeModuleGroup,
  TaskModeModuleParam,
  TaskModeRole,
  TaskModeStep,
  WbJobSnapshot,
} from "../../shared/ipc-contract";
import { builtinStyleLabelKey } from "../i18n/catalog-labels";

/* ------------------------------------------------------------------ 画质 */

/**
 * 画质规范值（后端 `config.QUALITY_VALUES` 的同一份集合，顺序即下拉顺序）。
 *
 * 顺序有讲究：从高到低，默认值 `1080P` 落在中间——这不是字母序，别重排。
 */
export const QUALITY_VALUES = ["4K", "1080P+", "1080P", "720P", "480P"] as const;
export type QualityValue = (typeof QUALITY_VALUES)[number];
export const DEFAULT_QUALITY: QualityValue = "1080P";

/**
 * 后端 `_QUALITY_ALIASES`：历史/小写写法 → 规范值。
 *
 * 除了任务书点名的五条，还抄了后端那两条历史别名（`best` / `360p`）——它们是
 * 老配置文件里真实存在的值，漏掉会让老用户的开机画质被静默改成 1080P。
 */
const QUALITY_ALIASES: Readonly<Record<string, QualityValue>> = {
  "4k": "4K",
  "1080p+": "1080P+",
  "1080p": "1080P",
  "720p": "720P",
  "480p": "480P",
  best: "1080P",
  "360p": "480P",
};

/**
 * 任意来源的画质值 → 规范值（大小写不敏感，认不出回落 `1080P`，**不抛**）。
 *
 * 先比规范值本身（后端也是这个顺序：`if text in QUALITY_VALUES: return text`），
 * 这样 `"1080P+"` 这种已经正确的值不会被小写化再查表绕一圈。
 */
export function normalizeQuality(raw: unknown): QualityValue {
  const text = String(raw ?? "").trim();
  if ((QUALITY_VALUES as readonly string[]).includes(text)) return text as QualityValue;
  return QUALITY_ALIASES[text.toLowerCase()] ?? DEFAULT_QUALITY;
}

/* -------------------------------------------------------------- 模块目录 */

/** 把后端 `modules` 数组收敛成 `module id → 模块定义` 的查表。 */
export function indexModules(modules: readonly TaskModeModule[]): Record<string, TaskModeModule> {
  const out: Record<string, TaskModeModule> = {};
  for (const module of modules ?? []) {
    if (!module || typeof module.module !== "string" || !module.module) continue;
    out[module.module] = module;
  }
  return out;
}

function requiresOf(index: Record<string, TaskModeModule>, module: string): string[] {
  const meta = index[module];
  return Array.isArray(meta?.requires) ? meta.requires : [];
}

/** `merge.run` 是唯一的合并手动确认节点，也是插入锚点（后端 `anchor` 同理）。 */
export const MERGE_MODULE = "merge.run";
/** `clip.review` 是切片人工挑片暂停节点。 */
export const CLIP_REVIEW_MODULE = "clip.review";
export const PICKED_SCOPE_VALUES = ["picked", "picked_with_highlights"] as const;

export function isPickedScope(value: unknown): boolean {
  return value === "picked" || value === "picked_with_highlights";
}

/** 判断下标 `index` 处的步骤是否严格排在 `clip.review` 之后。 */
export function isStepAfterReview(steps: readonly TaskModeStep[], index: number): boolean {
  if (!Array.isArray(steps) || index < 0 || index >= steps.length) return false;
  const reviewIdx = steps.findIndex((step) => String(step?.module ?? "") === CLIP_REVIEW_MODULE);
  return reviewIdx >= 0 && index > reviewIdx;
}

export interface SyncPickedScopesOptions {
  /** 用户在当前编辑会话中手动改过 scope 的模块 id，自动联动不得覆盖。 */
  manualScopeModules?: ReadonlySet<string>;
}

export interface SyncPickedScopesResult {
  steps: TaskModeStep[];
  changed: boolean;
  linkedModules: string[];
  revertedModules: string[];
}

/**
 * 同步 `clip.review` 与下游切片步骤的显式 `picked` 作用域（D1 + D5-1a）：
 *   - 排在 `clip.review` 之后、支持 `picked`、未被用户手动覆写、且当前 scope 缺省或仍等于模块默认值
 *     → 自动设为 `"picked"`（记入 `linkedModules`）；
 *   - 不再排在 `clip.review` 之后（删除 `clip.review` 或步骤移至其前）、且当前 scope 为
 *     `"picked"` / `"picked_with_highlights"` → 自动回退为模块默认 scope（记入 `revertedModules`）。
 */
export function syncPickedScopes(
  steps: readonly TaskModeStep[],
  modules: readonly TaskModeModule[],
  options?: SyncPickedScopesOptions,
): SyncPickedScopesResult {
  if (!Array.isArray(steps) || !steps.length) {
    return { steps: Array.isArray(steps) ? (steps as TaskModeStep[]) : [], changed: false, linkedModules: [], revertedModules: [] };
  }
  const index = indexModules(modules);
  const reviewIdx = steps.findIndex((step) => String(step?.module ?? "") === CLIP_REVIEW_MODULE);
  const manual = options?.manualScopeModules;
  const linkedModules: string[] = [];
  const revertedModules: string[] = [];
  let changed = false;

  const next = steps.map((step, at) => {
    const modId = String(step?.module ?? "");
    const scopeSpec = index[modId]?.params?.scope;
    if (!scopeSpec) return step;

    const supportsPicked = Array.isArray(scopeSpec.options)
      && scopeSpec.options.some((opt) => String(opt?.value ?? "") === "picked");
    const defaultScope = String(scopeSpec.default ?? "all");
    const rawScope = step?.params?.scope;
    const hasExplicitScope = rawScope !== undefined && rawScope !== null && String(rawScope) !== "";
    const currentScope = hasExplicitScope ? String(rawScope) : defaultScope;
    const afterReview = reviewIdx >= 0 && at > reviewIdx;

    if (afterReview) {
      if (
        supportsPicked
        && !manual?.has(modId)
        && !isPickedScope(currentScope)
        && (!hasExplicitScope || currentScope === defaultScope)
      ) {
        changed = true;
        linkedModules.push(modId);
        return {
          ...step,
          params: { ...(step.params ?? {}), scope: "picked" },
        };
      }
      return step;
    }

    if (isPickedScope(currentScope)) {
      changed = true;
      revertedModules.push(modId);
      return {
        ...step,
        params: { ...(step.params ?? {}), scope: defaultScope },
      };
    }
    return step;
  });

  return {
    steps: changed ? next : (steps as TaskModeStep[]),
    changed,
    linkedModules,
    revertedModules,
  };
}

/* ------------------------------------------------------------ 步骤排序 */

/**
 * 能不能把第 `index` 步往 `dir` 方向挪一位（`dir` 只认 -1 / +1）。
 *
 * 口径与 `newtask.js:canMoveStep` 逐字一致——**只挡一步相邻交换**：
 *   - 上移（-1）：正在移动的模块不能依赖被越过的那个模块；
 *   - 下移（+1）：被越过的模块不能依赖正在移动的模块。
 *
 * 越界（挪出列表）直接 false。注意这里**不看更远的依赖**：要挪两步就点两次，
 * 每一次都按这条判据过——那样才和后端 `validate_steps` 的逐步校验对得上。
 */
export function canMoveStep(
  steps: readonly TaskModeStep[],
  index: number,
  dir: number,
  modules: readonly TaskModeModule[],
): boolean {
  if (!Array.isArray(steps) || index < 0 || index >= steps.length) return false;
  if (dir !== -1 && dir !== 1) return false;
  const target = index + dir;
  if (target < 0 || target >= steps.length) return false;
  const index2 = indexModules(modules);
  const moving = String(steps[index]?.module ?? "");
  const other = String(steps[target]?.module ?? "");
  if (dir < 0) return !requiresOf(index2, moving).includes(other);
  return !requiresOf(index2, other).includes(moving);
}

/** 交换第 `index` 与 `index+dir` 两步；不可移动时原样返回**同一个引用**（便于调用方判等）。 */
export function moveStep(
  steps: readonly TaskModeStep[],
  index: number,
  dir: number,
  modules: readonly TaskModeModule[],
): TaskModeStep[] {
  if (!canMoveStep(steps, index, dir, modules)) return steps as TaskModeStep[];
  const next = steps.slice();
  const target = index + dir;
  const tmp = next[index];
  next[index] = next[target];
  next[target] = tmp;
  return next;
}

export type StepOrderValidation =
  | { ok: true }
  | { ok: false; reason: "mergeMustBeFirst"; module: string }
  | { ok: false; reason: "missingDependency"; module: string; requires: string };

/**
 * 整列步骤顺序与依赖校验（对齐后端 `task_modes.py:validate_steps`）：
 *   1. 若存在 `merge.run`，必须排在索引 0；
 *   2. 遍历顺序中，每个模块声明的 `requires` 必须已出现在其前面
 *      （遇到 `merge.run` 时重置已完成集合为 `{ merge.run }`）。
 */
export function validateStepOrder(
  steps: readonly TaskModeStep[],
  modules: readonly TaskModeModule[],
): StepOrderValidation {
  if (!Array.isArray(steps)) return { ok: true };
  const index = indexModules(modules);
  const mergeIdx = steps.findIndex((step) => String(step?.module ?? "") === MERGE_MODULE);
  if (mergeIdx > 0) {
    return { ok: false, reason: "mergeMustBeFirst", module: MERGE_MODULE };
  }
  let done = new Set<string>();
  for (const step of steps) {
    const mod = String(step?.module ?? "");
    if (!mod) continue;
    if (mod === MERGE_MODULE) {
      done = new Set([MERGE_MODULE]);
      continue;
    }
    for (const req of requiresOf(index, mod)) {
      if (!done.has(req)) {
        return { ok: false, reason: "missingDependency", module: mod, requires: req };
      }
    }
    done.add(mod);
  }
  return { ok: true };
}

export interface StepReorderResult {
  ok: boolean;
  changed: boolean;
  steps: TaskModeStep[];
  targetIndex: number;
  reason?: "outOfRange" | "mergeMustBeFirst" | "missingDependency";
  module?: string;
  requires?: string;
}

/**
 * 跨位重排校验：将 `fromIndex` 处步骤拖放到插入缝隙 `insertSlot`（`0 .. steps.length`）。
 * 绝不修改原数组；原地不动或非法时原样返回原数组引用。
 */
export function reorderStepToSlot(
  steps: readonly TaskModeStep[],
  fromIndex: number,
  insertSlot: number,
  modules: readonly TaskModeModule[],
): StepReorderResult {
  if (
    !Array.isArray(steps) ||
    fromIndex < 0 ||
    fromIndex >= steps.length ||
    insertSlot < 0 ||
    insertSlot > steps.length
  ) {
    return {
      ok: false,
      changed: false,
      steps: steps as TaskModeStep[],
      targetIndex: fromIndex,
      reason: "outOfRange",
    };
  }
  const targetIndex = insertSlot > fromIndex ? insertSlot - 1 : insertSlot;
  if (targetIndex === fromIndex) {
    return {
      ok: true,
      changed: false,
      steps: steps as TaskModeStep[],
      targetIndex: fromIndex,
    };
  }
  const candidate = steps.slice();
  const [moved] = candidate.splice(fromIndex, 1);
  candidate.splice(targetIndex, 0, moved);
  const check = validateStepOrder(candidate, modules);
  if (check.ok) {
    return {
      ok: true,
      changed: true,
      steps: candidate,
      targetIndex,
    };
  }
  return {
    ok: false,
    changed: false,
    steps: steps as TaskModeStep[],
    targetIndex,
    reason: check.reason,
    module: check.module,
    requires: check.reason === "missingDependency" ? check.requires : undefined,
  };
}

/** 同名模块只留第一次出现的那条；空 module id 直接丢掉（后端也会拒）。 */
function dedupeSteps(steps: readonly TaskModeStep[]): TaskModeStep[] {
  const out: TaskModeStep[] = [];
  const seen = new Set<string>();
  for (const step of steps) {
    const id = String(step?.module ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(step);
  }
  return out;
}

/**
 * 加一个模块：返回新步骤列表与「顺手补齐的前置模块」（供页面提示用）。
 *
 * 三条与后端/旧版对齐的规矩：
 *   1. `merge.run` **必须置顶**（`steps.unshift`）——合并产出的是另一条视频，
 *      之前的转录/总结对它不算数，所以它前面不能有别的东西；
 *   2. 其它模块插在**最后一个 `merge.run` 之后**（`anchorIndex`），
 *      保证合并之前的模块不会出现在新视频的处理链里；
 *   3. 缺失的前置按**依赖递归顺序**补齐，插在锚点后、目标模块前。
 *
 * 已经存在同名模块时原样返回（后端 `ensure_prerequisites` 也是这个语义），
 * 此时 `auto_added` 为空数组。
 */
export function addStep(
  steps: readonly TaskModeStep[],
  moduleId: string,
  modules: readonly TaskModeModule[],
): { steps: TaskModeStep[]; auto_added: string[] } {
  const current = Array.isArray(steps) ? steps.slice() : [];
  const index = indexModules(modules);
  if (!moduleId || !index[moduleId]) return { steps: current, auto_added: [] };
  if (current.some((step) => String(step?.module ?? "") === moduleId)) {
    return { steps: current, auto_added: [] };
  }
  if (moduleId === MERGE_MODULE) {
    // 置顶的同时也去重：脏列表（同模块出现两次）若原样带走，后端 `validate_steps`
    // 会在保存时以「模块不能重复」拒收。
    return {
      steps: [{ module: MERGE_MODULE, params: defaultParamsFor(index, MERGE_MODULE) }, ...dedupeSteps(current)],
      auto_added: [],
    };
  }

  // ① 先去重。后端 `validate_steps` 对同名模块直接拒（「模块「X」不能重复」），
  //    所以任何输入都先收成「每个模块只留第一次出现的那条」——否则一次规整
  //    就会把脏列表原样吐回去，用户保存时才被后端打脸。
  const deduped = dedupeSteps(current);

  // ② 把已存在的 merge.run 规整到首位（本函数 docstring 第 1 条就是「必须置顶」，
  //    内置模式 `merge_full` 也是这个顺序）。这是与后端 `ensure_prerequisites`
  //    唯一的有意差别，也是「产出不被后端拒收」的前提：
  //    后端按「最后一个 merge.run 的下一位」取锚点，却用**整张列表**判依赖是否已存在，
  //    于是 `[transcribe, merge.run]` 上加 `summary.run` 会得到
  //    `[transcribe, merge.run, summary.run]` —— 合并前那次 transcribe 对新视频
  //    不算数（`validate_steps` 在 merge.run 处把 done 重置成 `{"merge.run"}`），
  //    当场拒收。规整后锚点恒为 1，`present` 只数合并之后那一段。
  const mergeAt = deduped.findIndex((step) => String(step?.module ?? "") === MERGE_MODULE);
  const normalized =
    mergeAt > 0
      ? [deduped[mergeAt], ...deduped.filter((_, at) => at !== mergeAt)]
      : deduped;
  const anchor = mergeAt >= 0 ? 1 : 0;

  // ③ 锚点之后已有的模块才算「已在」：合并前那条时间轴上的转录/总结对新视频无效。
  const present = new Set(
    normalized.slice(anchor).map((step) => String(step?.module ?? "")),
  );
  const ordered: string[] = [];
  const walk = (id: string): void => {
    for (const dep of requiresOf(index, id)) {
      walk(dep);
      if (!present.has(dep) && !ordered.includes(dep)) ordered.push(dep);
    }
  };
  walk(moduleId);

  // 插入点不能只是 anchor：已经存在的依赖可能排在 anchor 之后。
  // 例：`[transcribe]` 里加 `publish.note`，缺的只有 `summary.run`，但
  // `summary.run` 依赖的 `transcribe` 在 index 0 —— 插在 anchor(0) 就会得到
  // `[summary.run, transcribe, ...]`，后端 `validate_steps` 当场拒保存。
  // 所以取「anchor」与「所有现存依赖闭包的最后一位 + 1」的较大值。
  const closure = new Set<string>();
  const collect = (id: string): void => {
    for (const dep of requiresOf(index, id)) {
      if (closure.has(dep)) continue;
      closure.add(dep);
      collect(dep);
    }
  };
  collect(moduleId);
  for (const dep of ordered) collect(dep);
  let insertAt = anchor;
  normalized.forEach((step, at) => {
    if (closure.has(String(step?.module ?? "")) && at + 1 > insertAt) insertAt = at + 1;
  });

  const next = normalized.slice();
  for (const dep of ordered) {
    next.splice(insertAt, 0, { module: dep, params: defaultParamsFor(index, dep) });
    insertAt += 1;
  }
  next.push({ module: moduleId, params: defaultParamsFor(index, moduleId) });
  return { steps: next, auto_added: ordered };
}

/** 模块的默认参数（后端 `default_params()`：只保留带 `default` 的键）。 */
export function defaultParamsFor(
  index: Record<string, TaskModeModule>,
  moduleId: string,
): Record<string, TaskModeStep["params"][string]> {
  const spec = index[moduleId];
  const out: Record<string, TaskModeStep["params"][string]> = {};
  const defaults = spec?.default_params;
  if (defaults && typeof defaults === "object") {
    for (const key of Object.keys(defaults)) out[key] = defaults[key];
  }
  return out;
}

/**
 * 删一步，并**级联删掉依赖它的下游步骤**（`newtask.js:removeStep` 的 while 收敛）。
 *
 * 为什么必须级联：留着「总结」却没有「转录」，后端 `validate_steps` 会直接拒保存，
 * 用户只看到一句「需要先执行语音转录」，却不知道是自己刚删的那一步。
 * 级联删掉虽然多删了几个，但结果一定是个合法模式。
 *
 * 返回 `removed` 是按删除顺序排列的模块 id（第一个就是用户点的那一步），
 * 页面据此提示「已同步移除下游模块」。
 */
export function removeStep(
  steps: readonly TaskModeStep[],
  index: number,
  modules: readonly TaskModeModule[],
): { steps: TaskModeStep[]; removed: string[] } {
  const current = Array.isArray(steps) ? steps.slice() : [];
  const removedStep = current[index];
  if (!removedStep) return { steps: current, removed: [] };
  const index2 = indexModules(modules);
  const gone: string[] = [String(removedStep.module ?? "")];
  let keep = current.filter((_, at) => at !== index);
  let changed = true;
  while (changed) {
    changed = false;
    keep = keep.filter((step) => {
      const missing = requiresOf(index2, String(step?.module ?? "")).filter((dep) => gone.includes(dep));
      if (!missing.length) return true;
      gone.push(String(step.module));
      changed = true;
      return false;
    });
  }
  return { steps: keep, removed: gone };
}

/* ------------------------------------------------------------ 参数选项 */

/**
 * 一个下拉项。
 *
 * `value === ""` 表示「跟随设置」——这是后端的语义（空串 = 走全局配置），
 * 不是前端的占位技巧。
 *
 * 标签有两个来源，**这个纯逻辑层不写界面文案**：
 *   - `label`：后端 `MODULE_SPECS` / `roles_view()` 给的字面标签（已经是要显示的中文）；
 *   - `labelKey`：后端没给标签时（角色首项、三态兜底）填的 i18n 词条 key，
 *     由页面用 `t(labelKey)` 渲染。两者恰有一个非空。
 */
export interface ParamOption {
  value: string;
  label: string;
  labelKey?: string;
}

/** 「无词级时间戳时」的三态取值（后端 `subtitle.split` 的 `allow_no_words`）。 */
export const ALLOW_NO_WORDS_VALUES = ["", "skip", "estimate"] as const;

/** 角色下拉的「跟随设置默认」项：后端模块目录里没有它，前端也不该写死中文。 */
const ROLE_FOLLOW_OPTION: ParamOption = { value: "", label: "", labelKey: "capture.role.follow" };
const STYLE_FOLLOW_OPTION: ParamOption = { value: "", label: "", labelKey: "capture.style.follow" };
const MODEL_FOLLOW_OPTION: ParamOption = { value: "", label: "", labelKey: "capture.model.follow" };
const BOOL_OPTIONS: readonly ParamOption[] = [
  { value: "false", label: "", labelKey: "capture.bool.off" },
  { value: "true", label: "", labelKey: "capture.bool.on" },
];

export interface ParamCatalog {
  styles?: ReadonlyArray<{ id: string; name: string }>;
  models?: ReadonlyArray<{ id: string; label: string }>;
}

/** 三态兜底时每档对应的 i18n 词条 key（后端已给选项时不会用到）。 */
const ALLOW_NO_WORDS_KEYS: Readonly<Record<string, string>> = {
  "": "capture.allowNoWords.follow",
  skip: "capture.allowNoWords.skip",
  estimate: "capture.allowNoWords.estimate",
};

/**
 * 本模块要求 i18n 字典提供、但**后端载荷里没有**的词条 key。
 *
 * 为什么把它导出来：纯逻辑层不许写界面文案，可这几档标签确实没有后端来源
 * （后端 `MODULE_SPECS` 只给 `kind:"role"/"style"/"model"/"bool"` 不给选项；三态兜底是给老后端的）。
 * 把它做成导出常量，界面侧 `import` 后照着补齐字典，就不会出现「谁记得住有
 * 哪几个 key」的漂移。缺词条时 `t()` 会返回 undefined，那是显式红，不是静默空串。
 */
export const CAPTURE_LOGIC_I18N_KEYS = [
  "capture.role.follow",
  "capture.style.follow",
  "capture.model.follow",
  "capture.bool.off",
  "capture.bool.on",
  "capture.allowNoWords.follow",
  "capture.allowNoWords.skip",
  "capture.allowNoWords.estimate",
] as const;

/**
 * 某模块某参数的候选项。
 *
 * - `kind === "role"`：用 `task_mode.list` 的 `roles` 现填，**首项是「跟随设置」**（`""`）。
 * - `kind === "style"`：首项是「跟随设置」，其余取 `catalog.styles`。
 * - `kind === "model"`：首项是「跟随设置」，其余取 `catalog.models`。
 * - `kind === "bool"`：返回 `false` / `true` 两档词条 key。
 * - 其余（`kind === "select"`）：原样用后端的 `options`，不重排、不改写；
 * - `subtitle.split` 的 `allow_no_words` 额外兜一层三态。
 *
 * 认不出的参数返回空数组（页面据此不渲染下拉，而不是渲染一个假的）。
 */
export interface ResolveParamOptionsContext {
  /** 当前步骤是否排在 `clip.review` 之后；仅此时展示并置顶 `picked` / `picked_with_highlights`。 */
  afterReview?: boolean;
}

export function resolveParamOptions(
  module: string,
  paramKey: string,
  spec: TaskModeModuleParam | undefined,
  roles: readonly TaskModeRole[],
  catalog?: ParamCatalog,
  context?: ResolveParamOptionsContext,
): ParamOption[] {
  if (!spec) return [];
  if (spec.kind === "role") {
    const options: ParamOption[] = [{ ...ROLE_FOLLOW_OPTION }];
    for (const role of roles ?? []) {
      const key = String(role?.key ?? "");
      if (!key) continue;
      options.push({ value: key, label: String(role?.name ?? "") || key });
    }
    return options;
  }
  if (spec.kind === "style") {
    const options: ParamOption[] = [{ ...STYLE_FOLLOW_OPTION }];
    for (const style of catalog?.styles ?? []) {
      const id = String(style?.id ?? "");
      if (!id) continue;
      const labelKey = builtinStyleLabelKey(id) ?? undefined;
      options.push({ value: id, label: String(style?.name ?? "") || id, ...(labelKey ? { labelKey } : {}) });
    }
    return options;
  }
  if (spec.kind === "model") {
    const options: ParamOption[] = [{ ...MODEL_FOLLOW_OPTION }];
    for (const model of catalog?.models ?? []) {
      const id = String(model?.id ?? "");
      if (!id) continue;
      options.push({ value: id, label: String(model?.label ?? "") || id });
    }
    return options;
  }
  if (spec.kind === "bool") {
    return BOOL_OPTIONS.map((option) => ({ ...option }));
  }
  const fromSpec: ParamOption[] = (spec.options ?? []).map((option) => ({
    value: String(option?.value ?? ""),
    label: String(option?.label ?? "") || String(option?.value ?? ""),
  }));
  if (fromSpec.length) {
    if (paramKey === "scope") {
      if (context?.afterReview) {
        const pickedOpts = fromSpec.filter((opt) => isPickedScope(opt.value));
        const otherOpts = fromSpec.filter((opt) => !isPickedScope(opt.value));
        return [...pickedOpts, ...otherOpts];
      }
      return fromSpec.filter((opt) => !isPickedScope(opt.value));
    }
    return fromSpec;
  }
  if (module === "subtitle.split" && paramKey === "allow_no_words") {
    return ALLOW_NO_WORDS_VALUES.map((value) => ({
      value,
      label: "",
      labelKey: ALLOW_NO_WORDS_KEYS[value],
    }));
  }
  return [];
}

/**
 * 把模块参数分成主参数（行内常驻）与高级参数（折叠抽屉内展示）。
 * `spec.tier === "advanced"` 归 `advanced`，其余（含未标 `tier` 的老后端参数）归 `primary`。
 */
export function partitionModuleParams(
  params: Record<string, TaskModeModuleParam> | undefined,
): {
  primary: Array<[string, TaskModeModuleParam]>;
  advanced: Array<[string, TaskModeModuleParam]>;
} {
  const primary: Array<[string, TaskModeModuleParam]> = [];
  const advanced: Array<[string, TaskModeModuleParam]> = [];
  if (!params || typeof params !== "object") return { primary, advanced };
  for (const [key, spec] of Object.entries(params)) {
    if (!spec) continue;
    if (spec.tier === "advanced") advanced.push([key, spec]);
    else primary.push([key, spec]);
  }
  return { primary, advanced };
}

/** 统计某步骤的高级参数中，与默认值不同的个数（供「高级 (N)」角标计数）。 */
export function countOverriddenAdvancedParams(
  step: TaskModeStep | undefined,
  moduleMeta: TaskModeModule | undefined,
): number {
  const { advanced } = partitionModuleParams(moduleMeta?.params);
  let count = 0;
  for (const [key, spec] of advanced) {
    const current = stepParamValue(step, key, spec);
    const fallback = String(spec.default ?? "");
    if (current !== fallback) count += 1;
  }
  return count;
}

const DEFAULT_MODULE_GROUP_ORDER = ["intake", "subtitle", "summary", "clip"] as const;

export interface ModuleGroupBucket {
  key: string;
  label: string;
  modules: TaskModeModule[];
}

/**
 * 按给定分组顺序归类模块并过滤空分组；未传 `groups` 时按默认 4 分组顺序归类。
 * 未知 `group` 归入最后一个分组（若不存在声明分组则归入 `"other"`）。
 */
export function groupModules(
  modules: readonly TaskModeModule[],
  groups?: readonly TaskModeModuleGroup[],
): ModuleGroupBucket[] {
  const list = Array.isArray(modules) ? modules : [];
  if (!list.length) return [];
  const declared: Array<{ key: string; label: string }> =
    Array.isArray(groups) && groups.length
      ? groups
          .filter((g) => g && typeof g.key === "string" && g.key)
          .map((g) => ({ key: g.key, label: String(g.label ?? "") || g.key }))
      : DEFAULT_MODULE_GROUP_ORDER.map((key) => ({ key, label: key }));

  const buckets = new Map<string, ModuleGroupBucket>();
  for (const g of declared) {
    if (!buckets.has(g.key)) {
      buckets.set(g.key, { key: g.key, label: g.label, modules: [] });
    }
  }
  const fallbackKey = declared.length ? declared[declared.length - 1].key : "other";
  for (const mod of list) {
    if (!mod || !mod.module) continue;
    const key = typeof mod.group === "string" && buckets.has(mod.group) ? mod.group : fallbackKey;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { key, label: key, modules: [] };
      buckets.set(key, bucket);
    }
    bucket.modules.push(mod);
  }
  const out: ModuleGroupBucket[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.modules.length > 0) out.push(bucket);
  }
  return out;
}

/**
 * D7 联动护栏：取最后一个 `merge.run` 之后的有效区间（无 `merge.run` 则从下标 0 起），
 * 若存在 `clip.export` 且 `aspect === "9x16"` 且 `vertical_mode === "follow"`，
 * 仅当该区间内存在 `clip.focus` 且严格排在该 `clip.export` 之前时返回 `false`，否则返回 `true`。
 */
export function needsFocusHint(steps: readonly TaskModeStep[]): boolean {
  if (!Array.isArray(steps) || !steps.length) return false;
  let start = 0;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (String(steps[i]?.module ?? "") === MERGE_MODULE) {
      start = i + 1;
      break;
    }
  }
  const active = steps.slice(start);
  const exportIdx = active.findIndex((step) => {
    if (String(step?.module ?? "") !== "clip.export") return false;
    const aspect = String(step?.params?.aspect ?? "16x9");
    const verticalMode = String(step?.params?.vertical_mode ?? "");
    return aspect === "9x16" && verticalMode === "follow";
  });
  if (exportIdx < 0) return false;
  const focusIdx = active.findIndex((step) => String(step?.module ?? "") === "clip.focus");
  return !(focusIdx >= 0 && focusIdx < exportIdx);
}

/**
 * D7 一键补齐主体检测：确保 `clip.focus` 存在且在有效区间内排在第一个 `clip.export` 之前。
 * - 若 `clip.focus` 不存在，先调 `addStep(steps, "clip.focus", modules)` 补齐它及其前置；
 * - 再检查有效区间内 `focusIdx` 与 `exportIdx`（第一个 `clip.export`），若 `focusIdx > exportIdx`
 *   则把 `clip.focus` 节点原地挪到 `exportIdx` 之前。
 */
export function ensureFocusBeforeExport(
  steps: readonly TaskModeStep[],
  modules: readonly TaskModeModule[],
): { steps: TaskModeStep[]; auto_added: string[] } {
  const current = Array.isArray(steps) ? steps.slice() : [];
  const hasFocus = current.some((step) => String(step?.module ?? "") === "clip.focus");
  const base = hasFocus
    ? { steps: current, auto_added: [] as string[] }
    : addStep(current, "clip.focus", modules);
  const next = base.steps.slice();
  let start = 0;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (String(next[i]?.module ?? "") === MERGE_MODULE) {
      start = i + 1;
      break;
    }
  }
  const active = next.slice(start);
  const focusRel = active.findIndex((step) => String(step?.module ?? "") === "clip.focus");
  const exportRel = active.findIndex((step) => String(step?.module ?? "") === "clip.export");
  if (focusRel >= 0 && exportRel >= 0 && focusRel > exportRel) {
    const focusIdx = start + focusRel;
    const exportIdx = start + exportRel;
    const [focusStep] = next.splice(focusIdx, 1);
    next.splice(exportIdx, 0, focusStep);
  }
  return { steps: next, auto_added: base.auto_added };
}

/**
 * 一个步骤参数的当前值（`newtask.js:stepParam` 的等价物）。
 *
 * 取不到时回落参数的 `default`，再回落空串——**不是 `undefined`**，
 * 因为受控 `<select>` 的 value 不能是 undefined。
 */
export function stepParamValue(
  step: TaskModeStep | undefined,
  paramKey: string,
  spec: TaskModeModuleParam | undefined,
): string {
  const raw = step?.params ? step.params[paramKey] : undefined;
  if (raw !== undefined && raw !== null) return String(raw);
  const fallback = spec?.default;
  if (fallback !== undefined && fallback !== null) return String(fallback);
  return "";
}

/* ------------------------------------------------------------ 待合并片段 */

/** 待合并片段的展示形状（页面只关心这三样）。 */
export interface MergeSegmentView {
  path: string;
  label: string;
  projectId: string;
}

/**
 * 片段的显示名：`name || title || path` 三键兜底。
 *
 * 为什么要三个键：后端 `_register_pending` 写的是 `name`，而历史待合并记录
 * 与手工拼的队列项里有 `title`，事件通道里的 `_public_pending` 又原样透传。
 * 只认一个键时，另外两种来源的片段会显示成空标题（列表里一片空白）。
 */
export function segmentLabel(seg: PendingMergeSegment | Record<string, unknown> | null | undefined): string {
  if (!seg || typeof seg !== "object") return "";
  const record = seg as Record<string, unknown>;
  for (const key of ["name", "title", "path"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

/** 待合并队列一条 → 页面用的片段视图（丢掉空路径；后端也只认有 path 的）。 */
export function toMergeSegments(pending: PendingMergeItem | null | undefined): MergeSegmentView[] {
  const rows = Array.isArray(pending?.segments) ? pending.segments : [];
  const out: MergeSegmentView[] = [];
  for (const seg of rows) {
    const path = String(seg?.path ?? "").trim();
    if (!path) continue;
    out.push({ path, label: segmentLabel(seg), projectId: String(seg?.project_id ?? "") });
  }
  return out;
}

/* -------------------------------------------------------------- 预检判定 */

/** `merge.preflight` 返回的一条差异（`merger.differences`）。 */
export interface PreflightDifference {
  field: string;
  label: string;
  values: Array<{ name: string; value: string }>;
}

/** `merger.estimate(result, mode)` 的返回。 */
export interface PreflightEstimate {
  mode: string;
  size_bytes: number;
  size_text: string;
  seconds: number;
  seconds_text: string;
}

/**
 * `merge.preflight` 的载荷子集（`service.merge_preflight` 的返回）。
 *
 * 全部字段可选：预检失败、载荷来自事件、或后端是老版本时都可能缺键，
 * 判定函数必须能在缺键下给出结论而不是崩。
 */
export interface MergePreflightPayload {
  items?: Array<Record<string, unknown>>;
  count?: number;
  missing?: Array<{ path: string; name: string }>;
  broken?: Array<{ path: string; name: string; error?: string }>;
  total_ms?: number;
  total_text?: string;
  total_bytes?: number;
  total_bytes_text?: string;
  consistent?: boolean;
  can_quick?: boolean;
  differences?: PreflightDifference[];
  target?: Record<string, unknown>;
  warnings?: string[];
  estimate?: { quick?: PreflightEstimate; precise?: PreflightEstimate };
  output?: { dir?: string; name?: string };
}

/** 预检结论的语义类型（**不是文案**，页面按它查字典）。 */
export type MergePreflightTone = "pending" | "ok" | "warn";

/**
 * 预检该不该拦住「确认合并」。
 *
 * 逐条对齐 `newtask.js:evaluateMergePreflight`：
 *   - 片段不足两段 → 阻断（后端 `confirm_merge` 同样抛 `VALIDATION`）；
 *   - 有缺失/读不出视频流 → 阻断，**且对所有模式都阻断**（`block_reason` 里
 *     missing/broken 在 quick/precise 两支之前就返回）；
 *   - `quick` 模式下规格不一致 → 阻断（后端 `merge.start` 会直接 `CONFLICT`）；
 *   - `auto` / `precise` → 放行（auto 会自己降级到精确重编码）。
 *
 * 正在检测（`busy`）与检测报错**不阻断**：那是「还不知道」，不是「不行」——
 * 拦在这里等于让用户在等待期间点不动按钮，而报错时又没有任何可做的事。
 */
export interface MergePreflightVerdict {
  blocked: boolean;
  tone: MergePreflightTone;
  /** 阻断原因的语义码；`""` 表示不阻断。 */
  reason: "" | "tooFew" | "badFiles" | "quickMismatch";
  /** 缺失 + 读不出的总条数（`badFiles` 时的数字来源）。 */
  badCount: number;
  /** 差异字段的中文标签列表（来自后端 `differences[].label`，不是前端拼的）。 */
  differenceLabels: string[];
  /** 实际会用的模式：`auto` 按 `can_quick` 解析成 `quick` / `precise`。 */
  resolvedMode: "quick" | "precise";
  /** 该模式下的体积/耗时估算；拿不到就是 `null`。 */
  estimate: PreflightEstimate | null;
}

/**
 * 按当前模式判预检结论。
 *
 * `mode` 三值：`auto` / `quick` / `precise`（认不出的值按 `auto` 处理——后端
 * `merge_start` 也接受这三种，别的值它自己会抛）。
 *
 * `segmentCount` 显式传入而不是从 payload 推：用户刚拖进来的路径还没进预检时，
 * payload 可能整份是 `null`，而「两段以下」这条必须当场生效。
 */
export function evaluateMergePreflight(
  payload: MergePreflightPayload | null | undefined,
  options: { mode?: string; segmentCount?: number; busy?: boolean; error?: string } = {},
): MergePreflightVerdict {
  const segmentCount = Number.isFinite(options.segmentCount) ? Number(options.segmentCount) : 0;
  const rawMode = String(options.mode ?? "auto");
  const mode = rawMode === "quick" || rawMode === "precise" ? rawMode : "auto";
  const empty: MergePreflightVerdict = {
    blocked: true,
    tone: "pending",
    reason: "tooFew",
    badCount: 0,
    differenceLabels: [],
    resolvedMode: "precise",
    estimate: null,
  };
  if (segmentCount < 2) return empty;

  const pf = payload && typeof payload === "object" ? payload : null;
  if (options.busy === true) {
    // 检测中：手上那份结果可能已经过期，先把 tone 压回 pending，但仍不阻断。
    return {
      blocked: false,
      tone: "pending",
      reason: "",
      badCount: 0,
      differenceLabels: [],
      resolvedMode: mode === "quick" ? "quick" : "precise",
      estimate: null,
    };
  }
  if (!pf) {
    // 没有预检结果（还没请求 / 请求失败）：不阻断，但也没有估算。
    return {
      blocked: false,
      tone: options.error ? "warn" : "pending",
      reason: "",
      badCount: 0,
      differenceLabels: [],
      resolvedMode: mode === "quick" ? "quick" : "precise",
      estimate: null,
    };
  }

  const missing = Array.isArray(pf.missing) ? pf.missing.length : 0;
  const broken = Array.isArray(pf.broken) ? pf.broken.length : 0;
  const badCount = missing + broken;
  const differences = Array.isArray(pf.differences) ? pf.differences : [];
  const differenceLabels = differences.map((row) => String(row?.label ?? "")).filter(Boolean);
  const canQuick = pf.can_quick === true;
  const resolvedMode: "quick" | "precise" = mode === "auto" ? (canQuick ? "quick" : "precise") : mode;
  const estimate = pf.estimate?.[resolvedMode] ?? null;

  if (badCount > 0) {
    return { blocked: true, tone: "warn", reason: "badFiles", badCount, differenceLabels, resolvedMode, estimate };
  }
  if (mode === "quick" && !canQuick) {
    return {
      blocked: true,
      tone: "warn",
      reason: "quickMismatch",
      badCount: 0,
      differenceLabels,
      resolvedMode,
      estimate,
    };
  }
  return {
    blocked: false,
    tone: differences.length ? "warn" : "ok",
    reason: "",
    badCount: 0,
    differenceLabels,
    resolvedMode,
    estimate,
  };
}

/* ------------------------------------------- 跨阶段「去确认合并」聚焦兜底 */

/**
 * 待合并聚焦 slot（模块级，**无 window、无 React 依赖**）。
 *
 * 为什么需要它：任务中心的「去确认合并」要先关抽屉、再切到采集阶段，而
 * `CapturePage` 是切过去之后才挂载的。路由参数在这一跳上会漏——抽屉关闭与阶段
 * 切换是两次独立的状态变更，谁先谁后取决于 React 的批处理时机。
 *
 * 做法：任务中心把 pending id 塞进这个 slot，采集页挂载时**读一次即清空**。
 * 只读一次是刻意的——否则用户之后每次切回采集页都会重新聚焦到那条旧记录。
 */
let pendingFocusMergeId = "";

/** 记下要聚焦的待合并项 id（空串等于清空）。 */
export function setPendingFocusMergeId(id: string): void {
  pendingFocusMergeId = String(id ?? "");
}

/**
 * 取走待聚焦的 pending id，**读一次即清空**。
 *
 * 返回 `""` 表示没有待聚焦项。清空与读取在同一步完成，两次调用不会拿到同一个 id。
 */
export function consumePendingFocusMergeId(): string {
  const value = pendingFocusMergeId;
  pendingFocusMergeId = "";
  return value;
}

/**
 * 从整份待合并队列里挑出要聚焦的那一条。
 *
 * 优先命中 `focusId`；没命中（记录已被确认/取消）就退到队列第一条——那正是
 * `newtask.js:applyPending` 的行为，用户点「去确认合并」时最可能想处理的就是它。
 * 空队列返回 `null`。
 */
export function pickPendingMerge(
  items: readonly PendingMergeItem[],
  focusId: string,
): PendingMergeItem | null {
  const rows = Array.isArray(items) ? items : [];
  if (!rows.length) return null;
  const wanted = String(focusId ?? "");
  if (wanted) {
    const hit = rows.find((item) => String(item?.id ?? "") === wanted);
    if (hit) return hit;
  }
  return rows[0] ?? null;
}

/* ------------------------------------------------------- 下载批次重试 */

/**
 * 一批下载里还没成功的条目（`batch_worker.failed_items` 的同口径）。
 *
 * `status !== "succeeded"` 就算失败——后端就是这么判的（`row.get("status") != "succeeded"`）。
 * 返回条数供页面决定按钮文案与是否可用；**不在这里决定要不要换后端**：
 * `backend="bbdown"` 是用户手动点出来的兜底，不是自动降级。
 */
export function failedItemsOf(result: unknown): Array<{ bvid: string; title: string; page: number }> {
  const record = result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : {};
  const rows = Array.isArray(record.items) ? record.items : [];
  const out: Array<{ bvid: string; title: string; page: number }> = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    if (String(item.status ?? "") === "succeeded") continue;
    out.push({
      bvid: String(item.bvid ?? ""),
      title: String(item.title ?? ""),
      page: Number(item.page ?? 1) || 1,
    });
  }
  return out;
}

/** `download.backends` 载荷里某个后端是否可用（页面据此决定是否给 BBDown 重试按钮）。 */
export function backendReady(backends: unknown, name: string): boolean {
  const record = backends && typeof backends === "object" ? (backends as Record<string, unknown>) : {};
  const entry = record[name];
  if (!entry || typeof entry !== "object") return false;
  return (entry as Record<string, unknown>).found === true;
}

/* --------------------------------------------------- 最近下载 → 流水线 */

/** 老任务把 result/payload 存成 JSON 串，阅读前统一折成对象。 */
function objectRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

/** 下载批次里真正成功且带 project_id 的条目（去重保序）。 */
export function succeededProjectIdsOf(result: unknown): string[] {
  const record = objectRecord(result);
  const rows = Array.isArray(record.items) ? record.items : [];
  const out: string[] = [];
  for (const row of rows) {
    const item = objectRecord(row);
    if (String(item.status ?? "") !== "succeeded") continue;
    const pid = String(item.project_id ?? "").trim();
    if (pid && !out.includes(pid)) out.push(pid);
  }
  return out;
}

/**
 * 在 job.list 里找某条 download.batch 关联的 pipeline.run（没有就 null）。
 *
 * 关联有三条路，都是只读快照：child_job_ids 含批号、快照某步的 job_id
 * 等于批号、批次的 payload.pipeline_id 就是流水线 id。
 */
export function pipelineForBatch(jobs: unknown, downloadJobId: string): WbJobSnapshot | null {
  const rows = Array.isArray(jobs) ? (jobs as WbJobSnapshot[]) : [];
  const wanted = String(downloadJobId ?? "");
  if (!wanted) return null;
  const batch = rows.find((job) => String(job?.id ?? "") === wanted);
  const batchPipelineId = String(objectRecord(batch?.payload).pipeline_id ?? "");
  for (const job of rows) {
    if (!job || String(job?.type ?? "") !== "pipeline.run") continue;
    const result = objectRecord(job.result);
    const childIds = Array.isArray(result.child_job_ids) ? result.child_job_ids.map((id) => String(id)) : [];
    if (childIds.includes(wanted)) return job;
    const groups = Array.isArray(result.groups) ? result.groups : [];
    for (const rawGroup of groups) {
      const group = objectRecord(rawGroup);
      const steps = Array.isArray(group.steps) ? group.steps : [];
      for (const rawStep of steps) {
        if (String(objectRecord(rawStep).job_id ?? "") === wanted) return job;
      }
    }
    if (batchPipelineId && String(job.id ?? "") === batchPipelineId) return job;
    if (String(objectRecord(job.payload).download_job_id ?? "") === wanted) return job;
  }
  return null;
}

export type PipelineSummaryState =
  | "queued"
  | "running"
  | "waiting_review"
  | "waiting_merge"
  | "succeeded"
  | "failed"
  | "canceled"
  | "unknown";

export interface PipelineSummary {
  state: PipelineSummaryState;
  modeName: string;
  stepIndex: number;
  stepTotal: number;
  stepLabel: string;
  percent: number;
}

/** 从 pipeline.run 快照抽一份能直接渲染的摘要状态（只吐语义，不拼界面文案）。 */
export function pipelineSummaryOf(job: WbJobSnapshot | null | undefined): PipelineSummary | null {
  if (!job) return null;
  const result = objectRecord(job.result);
  const modeName = String(result.mode_name ?? objectRecord(job.payload).mode_name ?? "").trim();
  const groups = Array.isArray(result.groups) ? result.groups : [];
  let active: Record<string, unknown> | null = null;
  for (const rawGroup of groups) {
    const group = objectRecord(rawGroup);
    const steps = Array.isArray(group.steps) ? group.steps : [];
    for (const rawStep of steps) {
      const step = objectRecord(rawStep);
      if (!active && String(step.status ?? "") === "running") active = step;
    }
  }
  if (!active) {
    for (const rawGroup of groups) {
      const group = objectRecord(rawGroup);
      const steps = Array.isArray(group.steps) ? group.steps : [];
      for (const rawStep of steps) {
        const step = objectRecord(rawStep);
        const stepStatus = String(step.status ?? "");
        if (!active && (stepStatus === "queued" || stepStatus === "pending")) active = step;
      }
    }
  }
  const stepIndex = Number(active?.step_index ?? 0) || 0;
  const stepTotal = Number(active?.step_total ?? 0) || 0;
  const stepLabel = String(active?.label ?? active?.module ?? "").trim();
  const activeProgress = Number(active?.progress ?? 0);
  const jobProgress = Number(job.progress ?? 0);
  const rawPercent =
    Number.isFinite(activeProgress) && activeProgress > 0
      ? activeProgress
      : Number.isFinite(jobProgress) && jobProgress > 0
        ? jobProgress
        : 0;
  const percent = Math.max(0, Math.min(100, Math.round(rawPercent * 100)));
  const status = String(job.status ?? "");
  let state: PipelineSummaryState = "unknown";
  if (result.waiting_review === true) state = "waiting_review";
  else if (result.waiting_merge === true) state = "waiting_merge";
  else if (status === "queued" || status === "pending") state = "queued";
  else if (status === "running") state = "running";
  else if (status === "succeeded" || status === "success" || status === "done") state = "succeeded";
  else if (status === "failed" || status === "error") state = "failed";
  else if (status === "canceled" || status === "cancelled") state = "canceled";
  return { state, modeName, stepIndex, stepTotal, stepLabel, percent };
}

/* --------------------------------------------------- 链接识别 / 粘贴拼接 */

const RESOLVABLE_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const BILIBILI_RESOLVABLE_PATTERNS: readonly RegExp[] = [
  /BV[0-9a-z]{10}/i,
  /(?<![0-9a-z])av\d+/i,
  /(?<![0-9a-z])ep\d+/i,
  /(?<![0-9a-z])ss\d+/i,
  /(?<![0-9a-z])md\d+/i,
  /(?<![0-9a-z.-])(?:https?:\/\/)?b23\.tv\/[0-9a-z]{4,}/i,
];

const YOUTUBE_RESOLVABLE_RE =
  /^(?:(?:www\.|m\.|music\.)?youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=[0-9a-z_-]{11}|(?:shorts|live|embed)\/[0-9a-z_-]{11}|playlist\?(?:[^#\s]*&)?list=[0-9a-z_-]{10,64})|(?:www\.)?youtube-nocookie\.com\/embed\/[0-9a-z_-]{11}|(?:www\.)?youtu\.be\/[0-9a-z_-]{11})/i;

/**
 * 这段文本看起来是不是一个可直接交给 download.resolve 的链接？
 *
 * 口径与后端 resolver.py（BV/av/ep/ss/md/b23.tv）与 youtube.py（11 位视频 ID、
 * 10..64 位 playlist ID）对齐；半截输入、空串、含空白文本与非 http(s) 协议一律
 * 返回 false，保证自动解析只在「确实像有效链接」时触发。
 */
export function looksLikeResolvableUrl(raw: string): boolean {
  const text = String(raw ?? "").trim();
  if (!text) return false;
  if (/\s/.test(text)) return false;
  if (RESOLVABLE_SCHEME_RE.test(text) && !/^https?:/i.test(text)) return false;
  if (BILIBILI_RESOLVABLE_PATTERNS.some((pattern) => pattern.test(text))) return true;
  const withoutScheme = text.startsWith("//")
    ? text.slice(2)
    : text.replace(/^https?:\/\//i, "");
  return YOUTUBE_RESOLVABLE_RE.test(withoutScheme);
}

/**
 * 计算把 pasted 粘贴进 current 的 [selectionStart, selectionEnd) 之后的新值。
 *
 * 选区缺失时默认追加到末尾；越界或被反转的选区按字符串长度收敛，不抛错。
 */
export function applyPastedText(
  current: string,
  pasted: string,
  selectionStart: number | null,
  selectionEnd: number | null,
): string {
  const base = String(current ?? "");
  const clip = String(pasted ?? "");
  const start =
    typeof selectionStart === "number" && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(base.length, Math.trunc(selectionStart)))
      : base.length;
  const rawEnd =
    typeof selectionEnd === "number" && Number.isFinite(selectionEnd)
      ? Math.trunc(selectionEnd)
      : start;
  const end = Math.max(start, Math.min(base.length, rawEnd));
  return base.slice(0, start) + clip + base.slice(end);
}

/* ------------------------------------------- 共享导出规格预设（纯逻辑） */

/**
 * 切片导出规格的 18 项字段（真源 `video_workbench/core/clip_presets.py` 的
 * `CLIP_EXPORT_PRESET_FIELDS`，顺序与后端逐字一致）。
 *
 * 单位口径：`crop_x` / `bgm_volume` 是 0..100 的百分比数值，`hud_duration_sec`
 * 是秒（0.5 步进），`fade_ms` 是毫秒（50 步进）。**这里不做任何 100 倍换算**。
 */
export const CLIP_EXPORT_PRESET_KEYS = [
  "aspect",
  "vertical_mode",
  "crop_x",
  "mode",
  "subtitle_mode",
  "style_id",
  "strip_punctuation",
  "hud_enabled",
  "hud_mode",
  "hud_style",
  "hud_position",
  "hud_duration_sec",
  "loudnorm",
  "write_chapters",
  "bgm",
  "bgm_volume",
  "bgm_duck",
  "fade_ms",
] as const;

export type ClipExportPresetKey = (typeof CLIP_EXPORT_PRESET_KEYS)[number];

/** 18 项的默认基线（后端 `CLIP_EXPORT_DEFAULTS` 的同一份）。 */
export const DEFAULT_CLIP_EXPORT_CONFIG: ClipExportPresetConfig = {
  aspect: "16x9",
  vertical_mode: "center",
  crop_x: 50,
  mode: "precise",
  subtitle_mode: "none",
  style_id: "",
  strip_punctuation: false,
  hud_enabled: false,
  hud_mode: "chapter_card",
  hud_style: "dark",
  hud_position: "top_left",
  hud_duration_sec: 4,
  loudnorm: false,
  write_chapters: false,
  bgm: "",
  bgm_volume: 25,
  bgm_duck: true,
  fade_ms: 200,
};

const CLIP_EXPORT_SELECT_OPTIONS: Readonly<Partial<Record<ClipExportPresetKey, readonly string[]>>> = {
  aspect: ["16x9", "9x16"],
  vertical_mode: ["", "center", "follow", "blur"],
  mode: ["precise", "fast"],
  subtitle_mode: ["none", "soft", "hard"],
  hud_mode: ["chapter_card", "card_and_badge"],
  hud_style: ["dark", "light", "minimal"],
  hud_position: ["top_left", "top_right"],
};

const CLIP_EXPORT_BOOL_KEYS: readonly ClipExportPresetKey[] = [
  "strip_punctuation",
  "hud_enabled",
  "loudnorm",
  "write_chapters",
  "bgm_duck",
];

const CLIP_EXPORT_TEXT_KEYS: readonly ClipExportPresetKey[] = ["style_id", "bgm"];

const CLIP_EXPORT_PERCENT_KEYS: readonly ClipExportPresetKey[] = ["crop_x", "bgm_volume"];

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return null;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asLooseBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    const raw = value.trim().toLowerCase();
    if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
    if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
    return fallback;
  }
  return Boolean(value);
}

function clampNumber(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * 画幅安全归一化：`1x1` / `1:1` 已下线，一律回落 `16x9`（后端 `_ASPECT_ALIASES`
 * 的同一口径），其余认不出的值同样回落 `16x9`，**永不抛**。
 */
export function normalizeClipExportAspect(raw: unknown): "16x9" | "9x16" {
  const text = String(raw ?? "").trim().toLowerCase();
  if (text === "9x16" || text === "9:16") return "9x16";
  return "16x9";
}

/**
 * 把单个字段值收敛到规范形态（后端 `_coerce_field(strict=False)` 的同一口径）：
 * 非法值回落默认、越界值夹回区间，**永不抛**。
 */
export function coerceClipExportField(key: ClipExportPresetKey, value: unknown): JsonPrimitive {
  const fallback = DEFAULT_CLIP_EXPORT_CONFIG[key];
  if (key === "aspect") return normalizeClipExportAspect(value);
  const options = CLIP_EXPORT_SELECT_OPTIONS[key];
  if (options) {
    if (value === null || value === undefined) return fallback;
    const text = String(value).trim();
    return options.includes(text) ? text : fallback;
  }
  if (CLIP_EXPORT_BOOL_KEYS.includes(key)) return asLooseBool(value, Boolean(fallback));
  if (CLIP_EXPORT_TEXT_KEYS.includes(key)) {
    return value === null || value === undefined ? "" : String(value).trim();
  }
  if (CLIP_EXPORT_PERCENT_KEYS.includes(key)) {
    const number = asFiniteNumber(value);
    if (number === null) return fallback;
    return Math.round(clampNumber(number, 0, 100));
  }
  if (key === "hud_duration_sec") {
    const number = asFiniteNumber(value);
    if (number === null) return fallback;
    const rounded = Math.round(clampNumber(number, 3, 10) * 2) / 2;
    return clampNumber(rounded, 3, 10);
  }
  if (key === "fade_ms") {
    const number = asFiniteNumber(value);
    if (number === null) return fallback;
    const rounded = Math.round(clampNumber(number, 0, 3000) / 50) * 50;
    return clampNumber(rounded, 0, 3000);
  }
  return fallback;
}

/** 按 id 找预设；空 id 一律 undefined。 */
export function findClipExportPreset(
  presets: readonly ClipExportPreset[] | null | undefined,
  presetId: string,
): ClipExportPreset | undefined {
  const wanted = String(presetId ?? "").trim();
  if (!wanted) return undefined;
  return (presets ?? []).find((item) => Boolean(item) && String(item.id ?? "") === wanted);
}

/** 步骤相对默认基线的显式覆写（`preset_overrides` 与直接参数键都算，后端口径）。 */
function stepExportOverrides(
  params: Record<string, JsonPrimitive>,
): Partial<Record<ClipExportPresetKey, unknown>> {
  const out: Partial<Record<ClipExportPresetKey, unknown>> = {};
  const raw = params.preset_overrides;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    for (const key of CLIP_EXPORT_PRESET_KEYS) {
      const value = record[key];
      if (value !== undefined && value !== null) out[key] = value;
    }
  }
  for (const key of CLIP_EXPORT_PRESET_KEYS) {
    const value = params[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

/**
 * 步骤的 18 项生效值：默认基线 < 命中的 `export_preset_id` 预设 < 步骤显式覆写。
 * 命中预设里的 `1x1` 走 `normalizeClipExportAspect` 安全归一化。
 */
export function resolveEffectiveClipExportConfig(
  stepParams: Record<string, JsonPrimitive> | null | undefined,
  presets: readonly ClipExportPreset[] | null | undefined,
): ClipExportPresetConfig {
  const params = stepParams && typeof stepParams === "object" ? stepParams : {};
  const out: Record<string, JsonPrimitive> = {};
  for (const key of CLIP_EXPORT_PRESET_KEYS) out[key] = DEFAULT_CLIP_EXPORT_CONFIG[key];
  const hit = findClipExportPreset(presets, String(params.export_preset_id ?? ""));
  if (hit && hit.config) {
    const config = hit.config as unknown as Record<string, unknown>;
    for (const key of CLIP_EXPORT_PRESET_KEYS) out[key] = coerceClipExportField(key, config[key]);
  }
  const overrides = stepExportOverrides(params);
  for (const key of CLIP_EXPORT_PRESET_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(overrides, key)) continue;
    out[key] = coerceClipExportField(key, overrides[key]);
  }
  return out as unknown as ClipExportPresetConfig;
}

/**
 * 导出模式是否被锁成 `precise`（后端 `resolve_clip_export_params` 末尾那条判据）：
 * HUD / 响度 / 章节标记 / 硬字幕 / 9:16 / 挂了 BGM 任一成立即锁定。
 */
export function isClipExportPreciseLocked(config: ClipExportPresetConfig | null | undefined): boolean {
  if (!config) return false;
  return (
    config.hud_enabled === true ||
    config.loudnorm === true ||
    config.write_chapters === true ||
    config.subtitle_mode === "hard" ||
    config.aspect === "9x16" ||
    Boolean(String(config.bgm ?? "").trim())
  );
}

/**
 * 步骤相对所选预设的局部覆写键（按 18 项字段顺序）。
 * 只统计「步骤显式给了值、且归一后与预设不同」的键；没绑预设时恒为空数组。
 */
export function listPresetOverrideKeys(
  stepParams: Record<string, JsonPrimitive> | null | undefined,
  preset: ClipExportPreset | null | undefined,
): ClipExportPresetKey[] {
  if (!preset || !preset.config) return [];
  const params = stepParams && typeof stepParams === "object" ? stepParams : {};
  const overrides = stepExportOverrides(params);
  const config = preset.config as unknown as Record<string, unknown>;
  const out: ClipExportPresetKey[] = [];
  for (const key of CLIP_EXPORT_PRESET_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(overrides, key)) continue;
    const current = coerceClipExportField(key, overrides[key]);
    const base = coerceClipExportField(key, config[key]);
    if (current !== base) out.push(key);
  }
  return out;
}

/** 去掉 18 项覆写键与 `preset_overrides`（绑定预设时用，保持真正动态引用）。 */
export function withoutClipExportOverrides(
  params: Record<string, JsonPrimitive> | null | undefined,
): Record<string, JsonPrimitive> {
  const source = params && typeof params === "object" ? params : {};
  const out: Record<string, JsonPrimitive> = {};
  for (const [key, value] of Object.entries(source)) {
    if ((CLIP_EXPORT_PRESET_KEYS as readonly string[]).includes(key)) continue;
    if (key === "preset_overrides") continue;
    out[key] = value;
  }
  return out;
}

/** 把 18 项回填进步骤参数（切回「自由配置」时用），并写好 `export_preset_id`。 */
export function withClipExportConfig(
  params: Record<string, JsonPrimitive> | null | undefined,
  config: ClipExportPresetConfig,
  presetId: string,
): Record<string, JsonPrimitive> {
  const out = withoutClipExportOverrides(params);
  out.export_preset_id = String(presetId ?? "");
  if (!presetId) {
    for (const key of CLIP_EXPORT_PRESET_KEYS) {
      out[key] = config[key] as JsonPrimitive;
    }
  }
  return out;
}

/**
 * D7 联动护栏（按**生效** 18 项判）：`9x16` + 主体跟随，且有效区间内 `clip.focus`
 * 没有严格排在 `clip.export` 之前。绑定预设时步骤参数里可能根本没有 `aspect` /
 * `vertical_mode` 这两个键，所以不能只看原始 params。
 */
export function needsFocusHintWithConfig(
  steps: readonly TaskModeStep[],
  config: ClipExportPresetConfig | null | undefined,
): boolean {
  if (!Array.isArray(steps) || !steps.length) return false;
  if (!config) return false;
  if (config.aspect !== "9x16" || config.vertical_mode !== "follow") return false;
  let start = 0;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (String(steps[i]?.module ?? "") === MERGE_MODULE) {
      start = i + 1;
      break;
    }
  }
  const active = steps.slice(start);
  const exportIdx = active.findIndex((step) => String(step?.module ?? "") === "clip.export");
  if (exportIdx < 0) return false;
  const focusIdx = active.findIndex((step) => String(step?.module ?? "") === "clip.focus");
  return !(focusIdx >= 0 && focusIdx < exportIdx);
}

/**
 * 单字段写入：绑了预设时，若归一后的值与预设原值一致，就把该键从步骤里删掉
 * （`preset_overrides` 里的同名键一并清掉），否则正常写入。
 * 这样「改偏 → 改回原值」不会留下残留覆写键，预设后续改动仍能穿透到步骤。
 */
export function withClipExportField(
  params: Record<string, JsonPrimitive> | null | undefined,
  key: ClipExportPresetKey,
  value: unknown,
  preset: ClipExportPreset | null | undefined,
): Record<string, JsonPrimitive> {
  const source = params && typeof params === "object" ? params : {};
  const out: Record<string, JsonPrimitive> = { ...source };
  const bagRaw = out.preset_overrides;
  const bag: Record<string, unknown> | null =
    bagRaw !== null && typeof bagRaw === "object" && !Array.isArray(bagRaw)
      ? { ...(bagRaw as unknown as Record<string, unknown>) }
      : null;

  const matchesPreset =
    Boolean(preset && preset.config) &&
    coerceClipExportField(key, value) ===
      coerceClipExportField(key, (preset as ClipExportPreset).config[key]);

  if (matchesPreset) {
    delete out[key];
    if (bag) {
      delete bag[key];
      if (Object.keys(bag).length) {
        out.preset_overrides = bag as unknown as JsonPrimitive;
      } else {
        delete out.preset_overrides;
      }
    }
    return out;
  }

  out[key] = value as JsonPrimitive;
  return out;
}

export function isModeNameDirty(isCreate: boolean, name: string, initialName: string): boolean {
  const current = String(name ?? "");
  const initial = String(initialName ?? "");
  return isCreate ? current.trim().length > 0 && current !== initial : current !== initial;
}

/** 模式配置弹窗关闭是否需要轻量二次确认：名称草稿或步骤草稿有改动均需确认。 */
export function shouldConfirmModeClose(
  isCreate: boolean,
  dirty: boolean,
  createDraftStepCount = 0,
  nameDraftDirty = false,
): boolean {
  if (isCreate) return createDraftStepCount > 0 || nameDraftDirty;
  return dirty || nameDraftDirty;
}
