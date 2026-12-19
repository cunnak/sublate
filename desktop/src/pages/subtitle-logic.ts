/**
 * subtitle-logic.ts —— 字幕台的纯逻辑层（Sublate Parity 批次 2 · #3 / #5 / #6 / #8 / #9）。
 * ---------------------------------------------------------------------------
 * 后端零改动。这里的每一条判据都在后端有对应实现，**逐条对齐而不是重新发明**：
 *
 *   - toEditableSegment / serializeSegment ↔ core/subtitles.py:normalize() 的段形状
 *     （id / start_ms / end_ms / text / words）；
 *   - parseSubtitleQc ↔ core/subtitles.py:qc() 的 _issue()（kind / level /
 *     segment_ids / message），kinds 见同文件常量；
 *   - validateExportRequest / buildExportParams ↔ app/service.py 的
 *     SubtitleExportParams（EXPORT_FORMATS = ("srt", "ass", "vtt")）；
 *   - buildTranscribeStartParams ↔ app/service.py:transcribe_start()；
 *   - extractThinkingWarning ↔ infra/llm.py:thinking_warning()。
 *
 * 为什么单独一个文件：这些是「编辑后的段能不能无损回写」「拆分点该落在哪」
 * 「导出参数缺什么就不能提交」这类判断，混在组件里只能靠点界面验。抽成纯函数
 * 后可以对着数据直接断言。
 *
 * **本文件不含任何界面文案、不含颜色、不 import React、不发 RPC。** 返回的都是
 * 语义键（problems / reason / level），文案由页面按 i18n 字典渲染。
 */

import { splitHotwords } from "./asr-capabilities";

export type JsonRecord = Record<string, unknown>;

/* ------------------------------------------------------------------ 基础 */

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function toFiniteNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toStringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/* ------------------------------------------------------- 段：读入与回写 */

/**
 * 可编辑段。raw 原样保留后端段对象里的**全部**字段（words、key、以及将来后端
 * 新加的任何列），回写时再合并回去——否则一次「改个错别字」就会把词级时间戳
 * 静默丢掉。
 */
export interface SubtitleSegmentEditable {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  raw: JsonRecord;
}

export function toEditableSegment(raw: unknown): SubtitleSegmentEditable {
  const record = asRecord(raw);
  const startMs = toFiniteNumber(record.start_ms ?? record.startMs, 0);
  const endMs = toFiniteNumber(record.end_ms ?? record.endMs, startMs);
  return {
    id: toStringValue(record.id),
    startMs,
    endMs,
    text: toStringValue(record.text),
    raw: { ...record },
  };
}

/**
 * 回写：把三处可编辑字段合并回 raw。
 *
 * 只覆盖 id / start_ms / end_ms / text 四个键，其余字段按原样透传。id 为空时
 * 不写——后端 normalize() 会给空 id 补 s1..sN，这里写个空串反而会让补号逻辑
 * 失效。
 */
export function serializeSegment(editable: SubtitleSegmentEditable): JsonRecord {
  const out: JsonRecord = { ...editable.raw };
  if (editable.id) out.id = editable.id;
  out.start_ms = editable.startMs;
  out.end_ms = editable.endMs;
  out.text = editable.text;
  return out;
}

/* --------------------------------------------------------------- 合并 */

export interface MergePairResolved {
  ok: true;
  index: number;
  first: SubtitleSegmentEditable;
  second: SubtitleSegmentEditable;
  merged: SubtitleSegmentEditable;
}

export interface MergePairRejected {
  ok: false;
  reason: "index.out_of_range";
}

export type MergePairResult = MergePairResolved | MergePairRejected;

function joinText(left: string, right: string): string {
  if (!left) return right;
  if (!right) return left;
  return left + " " + right;
}

function joinWords(left: unknown, right: unknown): unknown[] | null {
  if (!Array.isArray(left) || !Array.isArray(right)) return null;
  return [...left, ...right];
}

/**
 * 合并第 index 行与它**在完整数组里**的下一行。
 *
 * index 是完整数组下标，不是「过滤后可见行」的下标——表格支持按 QC 筛选，用
 * 可见行下标去取，会把不相邻的两段合并成一段（时序直接串味）。
 */
export function resolveMergePair(
  rows: readonly SubtitleSegmentEditable[],
  index: number,
): MergePairResult {
  const list = Array.isArray(rows) ? rows : [];
  const at = Number.isInteger(index) ? index : -1;
  if (at < 0 || at + 1 >= list.length) {
    return { ok: false, reason: "index.out_of_range" };
  }
  const first = list[at];
  const second = list[at + 1];
  const words = joinWords(first.raw.words, second.raw.words);
  const merged: SubtitleSegmentEditable = {
    id: first.id,
    startMs: first.startMs,
    endMs: Math.max(first.endMs, second.endMs),
    text: joinText(first.text, second.text),
    raw: words ? { ...first.raw, words } : { ...first.raw },
  };
  return { ok: true, index: at, first, second, merged };
}

/* --------------------------------------------------------------- QC */

export type QcLevel = "error" | "warn" | "info";

export interface QcIssue {
  kind: string;
  level: QcLevel;
  segmentIds: string[];
  message: string;
}

const QC_LEVELS: readonly QcLevel[] = ["error", "warn", "info"];

function toQcLevel(value: unknown): QcLevel {
  return typeof value === "string" && (QC_LEVELS as readonly string[]).includes(value)
    ? (value as QcLevel)
    : "warn";
}

/**
 * 把 subtitle.get 的 qc 归一成可渲染列表。
 *
 * 后端 qc() 返回的是**数组**，每项 {kind, level, segment_ids, message}；但老
 * 数据/空项目可能是 null、也可能是 {issues: [...]}。缺字段一律给默认值而不是
 * 抛——QC 面板挂了不该把整张字幕表带崩。
 */
export function parseSubtitleQc(payload: unknown): QcIssue[] {
  const record = asRecord(payload);
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(record.issues)
      ? record.issues
      : [];
  return list.map((entry) => {
    const item = asRecord(entry);
    return {
      kind: toStringValue(item.kind, "unknown"),
      level: toQcLevel(item.level),
      segmentIds: toStringArray(item.segment_ids ?? item.segmentIds),
      message: toStringValue(item.message),
    };
  });
}

/**
 * 后端 `core/subtitles.py:qc()` 会产出的 kind，顺序即筛选下拉的顺序。
 * 前七种是 Phase 4B 之前就有的，第八种 `unaligned_words` 由 Phase 3 的 qa_flags 引入。
 * 这里只登记「有哪些」，**判定真源仍在后端** —— 后端加 kind 时这里会漏，但不会错报。
 */
export const QC_KINDS: readonly string[] = [
  "empty",
  "negative",
  "overlap",
  "too_short",
  "too_long",
  "too_many_chars",
  "unaligned_words",
  "big_gap",
];

/** 词级时间戳是线性插值补出来的（对齐器缺失 / 单切片对齐失败 / 显式关掉词级时间戳）。 */
export const UNALIGNED_WORDS_KIND = "unaligned_words";

export interface QcKindMeta {
  /** 本地化名称的字典键；未知 kind 走通用键，界面不会空着。 */
  labelKey: string;
  /** 一行本地化说明。 */
  hintKey: string;
}

/**
 * kind → 本地化名称 / 说明的字典键。
 *
 * 后端 `message` 是中文原文（带具体数字），英文界面直接显示会漏中文。
 * 名称与说明走字典，`message` 作为明细行保留 —— 那七条既有 kind 的显示行为因此只增不减。
 */
export function qcKindMeta(kind: string): QcKindMeta {
  const name = (kind || "").trim();
  const known = QC_KINDS.includes(name);
  const base = known ? `subtitle.qc.kind.${name}` : "subtitle.qc.kind.unknown";
  return { labelKey: `${base}.label`, hintKey: `${base}.hint` };
}

/** level → 状态药丸的语气。warn 就是那条黄标。 */
export function qcLevelTone(level: QcLevel): "danger" | "warn" | "muted" {
  return level === "error" ? "danger" : level === "warn" ? "warn" : "muted";
}

/** 只认 `kind === unaligned_words` 且 `level === warn`（后端就是这么发的）。 */
export function isUnalignedWordsIssue(issue: { kind?: unknown; level?: unknown }): boolean {
  return toStringValue(issue.kind) === UNALIGNED_WORDS_KIND && toQcLevel(issue.level) === "warn";
}

/** 实际出现过哪些 kind：先按 QC_KINDS 的顺序排，未知 kind 追加在后面（后端加新 kind 时不会被吞掉）。 */
export function collectQcKinds(issues: readonly QcIssue[]): string[] {
  const seen = new Set<string>();
  for (const issue of issues) seen.add(issue.kind);
  const ordered: string[] = [];
  for (const kind of QC_KINDS) if (seen.has(kind)) ordered.push(kind);
  for (const kind of seen) if (!ordered.includes(kind)) ordered.push(kind);
  return ordered;
}

/** 按 kind 筛（空串 / "all" = 不过滤）。 */
export function filterQcIssues(issues: readonly QcIssue[], kind: string): QcIssue[] {
  const wanted = (kind || "").trim();
  if (!wanted || wanted === "all") return [...issues];
  return issues.filter((issue) => issue.kind === wanted);
}

/** 某个 kind 命中了哪些段 id（保序去重），给表格按 QC 筛选用。 */
export function qcSegmentIdsForKind(issues: readonly QcIssue[], kind: string): string[] {
  const wanted = (kind || "").trim();
  if (!wanted || wanted === "all") return [];
  const out: string[] = [];
  for (const issue of issues) {
    if (issue.kind !== wanted) continue;
    for (const id of issue.segmentIds) {
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

function hasFlag(raw: unknown, target: string): boolean {
  if (typeof raw === "string") return raw.trim() === target;
  if (Array.isArray(raw)) {
    return raw.some((item) => typeof item === "string" && item.trim() === target);
  }
  return false;
}

/**
 * 段级或词级 `qa_flags` 含 `unaligned_words`。
 * 与后端 `_has_unaligned_words` 逐字同源：老项目没有这个字段时返回 false，不误标。
 */
export function hasUnalignedWordsFlag(raw: unknown): boolean {
  const record = asRecord(raw);
  if (hasFlag(record.qa_flags, UNALIGNED_WORDS_KIND)) return true;
  const words = record.words;
  if (!Array.isArray(words)) return false;
  return words.some((word) => hasFlag(asRecord(word).qa_flags, UNALIGNED_WORDS_KIND));
}

/* --------------------------------------------------------------- 拆分 */

/**
 * 播放头落在哪就切哪，但必须离两端各留 minGapMs。
 *
 * 夹取而不是拒绝：拆分是个高频动作，落在边界外（播放头停在段首/段尾、或者段
 * 本身比两倍间隙还短）时给一个**确定可用**的切点，比弹一句「位置不合法」更好
 * 用。段太短放不下间隙时退回中点。
 */
export function resolveSplitAtMs(
  startMs: number,
  endMs: number,
  playheadMs: number,
  minGapMs: number,
): number {
  const rawStart = toFiniteNumber(startMs, 0);
  const rawEnd = toFiniteNumber(endMs, rawStart);
  const start = Math.min(rawStart, rawEnd);
  const end = Math.max(rawStart, rawEnd);
  const gap = Math.max(0, Math.round(toFiniteNumber(minGapMs, 0)));
  const lower = start + gap;
  const upper = end - gap;
  if (upper <= lower) return Math.round((start + end) / 2);
  const playhead = toFiniteNumber(playheadMs, (start + end) / 2);
  return Math.round(Math.min(Math.max(playhead, lower), upper));
}

/* --------------------------------------------------------------- 导出 */

/** 后端 SubtitleExportParams 的同一份格式集合（顺序即下拉顺序）。 */
export const EXPORT_FORMATS: readonly string[] = ["srt", "ass", "vtt"];
/** 后端 subtitle_export() 校验的三种模式。 */
export const EXPORT_MODES: readonly string[] = ["none", "soft", "hard"];

export interface ExportRequestInput {
  formats?: readonly string[];
  outDir?: string;
  mode?: string;
  height?: number;
  styleId?: string;
}

export interface ExportValidation {
  ok: boolean;
  problems: string[];
}

/**
 * 提交前校验。problems 是**语义键**（formats.empty 等），文案由页面查表。
 *
 * 空格式列表必须拦住：后端在 mode === "none" 且 formats 为空时会抛「至少选一种
 * 字幕格式」，前端提前拦一次，用户就不用看后端报错。
 */
export function validateExportRequest(input: ExportRequestInput): ExportValidation {
  const problems: string[] = [];
  const formats = Array.isArray(input.formats) ? input.formats : [];
  if (formats.length === 0) {
    problems.push("formats.empty");
  } else if (formats.some((item) => !EXPORT_FORMATS.includes(item))) {
    problems.push("formats.unknown");
  }
  const mode = typeof input.mode === "string" && input.mode ? input.mode : "none";
  if (!EXPORT_MODES.includes(mode)) problems.push("mode.invalid");
  /**
   * height = 0 是**合法值**，不是「没填」：后端 subtitle_export 对它没有任何校验，
   * 语义是「跟着源视频高度走」。软字幕与硬字幕都一样（软字幕靠 ass 的 PlayResY，
   * 硬字幕靠烧录时的实际画布），所以只有**负数**才是真错。
   * 早先这里写成 mode === "hard" && height <= 0，把默认的硬字幕导出全拦了。
   */
  if (toFiniteNumber(input.height, 0) < 0) {
    problems.push("height.negative");
  }
  if (typeof input.outDir === "string" && input.outDir !== "" && input.outDir.trim() === "") {
    problems.push("out_dir.blank");
  }
  if (typeof input.styleId === "string" && input.styleId !== "" && input.styleId.trim() === "") {
    problems.push("style_id.blank");
  }
  return { ok: problems.length === 0, problems };
}

export interface ExportParamsInput extends ExportRequestInput {
  projectId?: string;
  language?: string;
  stripPunctuation?: boolean;
}

/**
 * 组 subtitle.export 的 params。键名与后端 SubtitleExportParams 逐字一致。
 *
 * 默认值也照抄后端（mode="none" / height=0 / 三个空串 / strip=false），这样
 * 「用户什么都没改」时发出去的载荷与后端默认等价，不制造第二种默认。
 */
export function buildExportParams(input: ExportParamsInput): JsonRecord {
  const formats = Array.isArray(input.formats)
    ? input.formats.filter((item) => typeof item === "string" && item !== "")
    : [];
  const params: JsonRecord = {};
  const projectId = toStringValue(input.projectId);
  if (projectId) params.project_id = projectId;
  params.formats = Array.from(new Set(formats));
  params.mode = typeof input.mode === "string" && input.mode ? input.mode : "none";
  params.height = Math.max(0, Math.round(toFiniteNumber(input.height, 0)));
  params.style_id = toStringValue(input.styleId);
  params.language = toStringValue(input.language);
  params.out_dir = toStringValue(input.outDir);
  params.strip_punctuation = input.stripPunctuation === true;
  return params;
}

/* --------------------------------------------------------------- 转录 */

export interface TranscribeStartInput {
  projectIds?: readonly string[];
  model?: string;
  language?: string;
  device?: string;
  computeType?: string;
  vad?: boolean | null;
  wordTimestamps?: boolean | null;
  /** 本次任务的引擎；空串 / 缺省 = 跟随全局设置（后端 TranscribeStartParams.engine 默认就是空串）。 */
  engine?: string;
  /**
   * 本次任务的热词覆盖。三态与后端 `hotwords: list[str] | str | None` 一一对应：
   *   · 缺省 / null → 不覆盖，用配置里那份；
   *   · []         → 显式清空（用户临时关掉热词，不该被配置又补回来）；
   *   · string[]   → 覆盖成这一份。
   * 传进来的值会再过一遍 `splitHotwords`，与后端 `check_hotwords` 的切法同源。
   */
  hotwords?: readonly string[] | null;
  /** 显式忽略已有转录缓存、强制重跑 ASR（缺省 false）。 */
  force?: boolean;
}

export interface TranscribeStartParams {
  project_ids: string[];
  model: string;
  language: string;
  device: string;
  compute_type: string;
  vad: boolean | null;
  word_timestamps: boolean | null;
  engine: string;
  hotwords: string[] | null;
  force: boolean;
}

/**
 * 组 transcribe.start 的 params。
 *
 * 「跟随全局」= 空串，而且**键必须在场**：后端 transcribe_start() 的形参默认值
 * 就是空串，靠「键缺省」和「传空串」在后端是同一结果，但键在场能让前端只组一次
 * 载荷、不必区分「没选」和「选了默认」。这里也**绝不**顺手写 app.settings.put ——
 * 跟随全局不等于把全局改掉。
 */
export function buildTranscribeStartParams(input: TranscribeStartInput): TranscribeStartParams {
  const ids = Array.isArray(input.projectIds)
    ? input.projectIds
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter((id) => id !== "")
    : [];
  /**
   * 热词的三态必须保住：`null` 与 `[]` 在后端是两件事（用配置里的 / 显式清空）。
   * 只有「调用方真的给了数组」才发数组；给了 undefined 或 null 都发 null。
   */
  const hotwords = Array.isArray(input.hotwords) ? splitHotwords(input.hotwords) : null;
  return {
    project_ids: Array.from(new Set(ids)),
    model: toStringValue(input.model),
    language: toStringValue(input.language),
    device: toStringValue(input.device),
    compute_type: toStringValue(input.computeType),
    vad: typeof input.vad === "boolean" ? input.vad : null,
    word_timestamps: typeof input.wordTimestamps === "boolean" ? input.wordTimestamps : null,
    /** 空串 = 跟随全局。键必须在场：与 model / language 同一口径，不制造第二种默认。 */
    engine: toStringValue(input.engine).trim().toLowerCase(),
    hotwords,
    force: input.force === true,
  };
}

/**
 * 已经带字幕的项目数 —— 也就是「开跑会覆盖掉几条已有结果」。
 *
 * 两种键名都认：subtitle.get 的载荷是 has_transcript（下划线，来自后端字典），
 * 而列表页的行对象走 camelCase。
 */
export function countOverwriteTargets(rows: readonly unknown[]): number {
  if (!Array.isArray(rows)) return 0;
  let count = 0;
  for (const row of rows) {
    const record = asRecord(row);
    if ((record.has_transcript ?? record.hasTranscript) === true) count += 1;
  }
  return count;
}

/* --------------------------------------------------------------- 复核 */

/**
 * 勾选/取消一行，返回**新 Set**。
 *
 * 不原地改：复核列表是受控组件，原地 add 会让 React 拿到同一个引用而跳过重渲染，
 * 用户点一下没反应。
 */
export function toggleReviewChecked(
  current: ReadonlySet<string>,
  id: string,
  next?: boolean,
): Set<string> {
  const out = new Set<string>(current);
  const desired = typeof next === "boolean" ? next : !out.has(id);
  if (desired) out.add(id);
  else out.delete(id);
  return out;
}

export interface ReviewPage<T> {
  rows: T[];
  page: number;
  pageCount: number;
}

/**
 * 复核分页。页号越界夹回区间内（删完最后一页的行时不该白屏），pageSize 非法按 1
 * 处理，空列表也永远至少一页。
 */
export function paginateReviewRows<T>(
  rows: readonly T[],
  page: number,
  pageSize: number,
): ReviewPage<T> {
  const list = Array.isArray(rows) ? rows : [];
  const size = Math.max(1, Math.round(toFiniteNumber(pageSize, 1)));
  const pageCount = Math.max(1, Math.ceil(list.length / size));
  const requested = Math.round(toFiniteNumber(page, 1));
  const current = Math.min(Math.max(1, requested), pageCount);
  const offset = (current - 1) * size;
  return { rows: list.slice(offset, offset + size), page: current, pageCount };
}

/* --------------------------------------------------------- 思考未关告警 */

/** 后端 infra/llm.py:thinking_warning() 用的同一个 code。 */
export const THINKING_WARNING_CODE = "THINKING_NOT_SUPPRESSED";

/**
 * 从作业结果里挑出「思考没被关掉」那条告警的正文。
 *
 * 推理型端点会无视 enable_thinking:false 照样思考，把输出预算烧在
 * reasoning_tokens 上，最后以 finish_reason=length 失败。后端把这条写成告警挂
 * 在 job.result.warnings 里；这里取出来给页面显示，取不到就返回空串（页面据此
 * 不显示告警条，而不是显示一条空告警）。
 */
export function extractThinkingWarning(jobResult: unknown): string {
  const record = asRecord(jobResult);
  const nested = asRecord(record.result);
  const warnings = Array.isArray(record.warnings)
    ? record.warnings
    : Array.isArray(nested.warnings)
      ? nested.warnings
      : [];
  for (const entry of warnings) {
    const item = asRecord(entry);
    if (item.code === THINKING_WARNING_CODE) return toStringValue(item.message);
  }
  for (const entry of warnings) {
    const item = asRecord(entry);
    if (typeof item.reasoning_tokens === "number") return toStringValue(item.message);
  }
  return "";
}
