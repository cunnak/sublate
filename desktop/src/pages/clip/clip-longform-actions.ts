/**
 * pages/clip/clip-longform-actions.ts —— 长录播 B+C 改造的 RPC 动作层（Batch 5）。
 * ---------------------------------------------------------------------------
 * 只做两件事：**按后端契约拼参数** + **发出去并把 job id 拿回来**。
 * 不持状态、不写文案、不碰 React——UI 由 AnalyzePopover / TopicCompileDialog /
 * ChapterTreeList / SubRangesPanel 各自渲染，这里保证「参数名一个都不错」。
 *
 * 契约真源：video_workbench/app/service.py 的 ClipAnalyzeParams / ClipHighlightsParams /
 * ClipCompactParams / ClipCompactRestoreParams / ClipTopicCompileParams /
 * ClipRefineParams / ClipUpdateParams；类型面同步在 desktop/shared/ipc-contract.ts，
 * 所以这里一律走类型化 callRpc —— 参数名拼错在编译期就红，不靠人眼。
 *
 * 纯函数部分（build*Params）不依赖 window，desktop/e2e/clip-longform-bc/unit-checks.mjs
 * 直接对它们做形状断言。
 */
import type { WbRpcParams, WbRpcResult } from "../../../shared/ipc-contract";
import { callRpc } from "../../system/rpc";
import { toRpcRanges, type ClipRange } from "../../timeline/multi-range";

/** 处理模式："" | "auto" | "single" | "chunked"（后端空串等同 auto）。 */
export type AnalyzeMode = "auto" | "chunked" | "single";

/** 执行范围：chapters = 只分章；full = 分章 + 章内高光。 */
export type AnalyzeStage = "chapters" | "full";

/** 去水档位（后端 compact_level；空串回退配置）。 */
export type CompactLevel = "light" | "standard" | "aggressive";

/** 期望大章粒度（后端 chapter_granularity；空串回退配置）。 */
export type ChapterGranularity = "compact" | "long" | "natural";

export const ANALYZE_MODES: readonly AnalyzeMode[] = ["auto", "chunked", "single"];
export const ANALYZE_STAGES: readonly AnalyzeStage[] = ["chapters", "full"];
export const COMPACT_LEVELS: readonly CompactLevel[] = ["light", "standard", "aggressive"];
export const CHAPTER_GRANULARITIES: readonly ChapterGranularity[] = ["compact", "long", "natural"];

export interface AnalyzeRequest {
  projectId: string;
  mode: AnalyzeMode;
  stage: AnalyzeStage;
  /** 只在 stage === "full" 时可开；后端对 chapters + compact 会直接报 VALIDATION。 */
  compact: boolean;
  compactLevel: CompactLevel;
  /** 期望大章粒度；不填（undefined）= 不发这个键，由后端走配置 clip.chapter_granularity。 */
  chapterGranularity?: ChapterGranularity | "";
  /** 不填（undefined）= 走后端配置 clip.candidate_count。 */
  count?: number;
  kinds?: string[];
  refine?: boolean | null;
  requireSummary?: boolean;
}

/** 拼 clip.analyze 的参数；compact 在 chapters 阶段强制关掉，避免后端 VALIDATION 报错。 */
export function buildAnalyzeParams(request: AnalyzeRequest): WbRpcParams<"clip.analyze"> {
  const compact = request.stage === "full" && request.compact;
  const params: WbRpcParams<"clip.analyze"> = {
    project_id: request.projectId,
    mode: request.mode,
    stage: request.stage,
    compact,
    compact_level: request.compactLevel,
    require_summary: Boolean(request.requireSummary),
  };
  if (request.kinds && request.kinds.length > 0) params.kinds = request.kinds.slice();
  if (typeof request.count === "number" && Number.isFinite(request.count) && request.count > 0) {
    params.count = Math.round(request.count);
  }
  if (request.refine !== undefined) params.refine = request.refine;
  if (request.chapterGranularity !== undefined) {
    params.chapter_granularity = request.chapterGranularity;
  }
  return params;
}

/**
 * 拼 clip.chapter.merge 的参数：至少 2 条同项目 segment 小节；
 * title 留空时不发这个键，由后端自动命名。
 */
export function buildChapterMergeParams(
  projectId: string,
  sectionIds: readonly string[],
  title?: string,
): WbRpcParams<"clip.chapter.merge"> {
  const params: WbRpcParams<"clip.chapter.merge"> = { section_ids: sectionIds.slice() };
  if (projectId) params.project_id = projectId;
  const cleanTitle = (title ?? "").trim();
  if (cleanTitle) params.title = cleanTitle;
  return params;
}

/** 拼 clip.delete 的参数；cascade=false 只删当前节点（子节点上浮），true 级联删未锁定后代。 */
export function buildDeleteCandidateParams(
  id: string,
  cascade: boolean,
): WbRpcParams<"clip.delete"> {
  return { id, cascade };
}

/** 拼 clip.compact 的参数；level 留空时后端回退配置 clip.compact_level。 */
export function buildCompactParams(
  candidateId: string,
  level: CompactLevel | "",
  minKeepMs?: number | null,
  minCutGapMs?: number | null,
): WbRpcParams<"clip.compact"> {
  const params: WbRpcParams<"clip.compact"> = { candidate_id: candidateId, level };
  if (typeof minKeepMs === "number" && Number.isFinite(minKeepMs)) params.min_keep_ms = Math.round(minKeepMs);
  if (typeof minCutGapMs === "number" && Number.isFinite(minCutGapMs)) {
    params.min_cut_gap_ms = Math.round(minCutGapMs);
  }
  return params;
}

/** 拼 clip.highlights 的参数；count 后端会夹到 1–10。 */
export function buildHighlightsParams(
  candidateId: string,
  count: number,
  refine?: boolean | null,
): WbRpcParams<"clip.highlights"> {
  const params: WbRpcParams<"clip.highlights"> = {
    candidate_id: candidateId,
    count: Math.max(1, Math.min(10, Math.round(count))),
  };
  if (refine !== undefined) params.refine = refine;
  return params;
}

/** 拼 clip.topic.compile 的参数；chapter_ids 为空表示全片检索。 */
export function buildTopicCompileParams(
  projectId: string,
  topic: string,
  maxDurationSec: number,
  chapterIds?: string[] | null,
): WbRpcParams<"clip.topic.compile"> {
  const params: WbRpcParams<"clip.topic.compile"> = {
    project_id: projectId,
    topic: topic.trim(),
    // 后端要求 max_duration_sec >= 15；这里夹住，别把必填校验交给用户去撞。
    max_duration_sec: Math.max(15, Math.round(maxDurationSec)),
  };
  if (chapterIds && chapterIds.length > 0) params.chapter_ids = chapterIds.slice();
  return params;
}

/** 拼 clip.update 的多段写回参数。ranges 是权威坐标，后端会用外包络回写 start/end。 */
export function buildRangesUpdateParams(
  candidateId: string,
  ranges: readonly ClipRange[],
  align: "" | "frame" = "",
): WbRpcParams<"clip.update"> {
  const params: WbRpcParams<"clip.update"> = { id: candidateId, ranges: toRpcRanges(ranges) };
  if (align) params.align = align;
  return params;
}

/** 从 `{ job: { id } }` 里取 job id；形状不对回空串，绝不抛。 */
export function readJobId(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const job = (raw as { job?: unknown }).job;
  if (!job || typeof job !== "object") return "";
  const id = (job as { id?: unknown }).id;
  return typeof id === "string" ? id : "";
}

/* ------------------------------------------------------------------ 提交 */

export async function submitAnalyze(request: AnalyzeRequest): Promise<string> {
  const result = await callRpc("clip.analyze", buildAnalyzeParams(request));
  return readJobId(result);
}

export async function submitCompact(
  candidateId: string,
  level: CompactLevel | "",
  minKeepMs?: number | null,
  minCutGapMs?: number | null,
): Promise<string> {
  const result = await callRpc("clip.compact", buildCompactParams(candidateId, level, minKeepMs, minCutGapMs));
  return readJobId(result);
}

export async function submitHighlights(
  candidateId: string,
  count: number,
  refine?: boolean | null,
): Promise<string> {
  const result = await callRpc("clip.highlights", buildHighlightsParams(candidateId, count, refine));
  return readJobId(result);
}

export async function submitRefine(candidateId: string): Promise<string> {
  const result = await callRpc("clip.refine", { candidate_id: candidateId });
  return readJobId(result);
}

/** 手工合章（同步 RPC）：把 ≥ 2 条小节合并成一个大章，返回后端原文。 */
export async function submitChapterMerge(
  projectId: string,
  sectionIds: readonly string[],
  title?: string,
): Promise<WbRpcResult<"clip.chapter.merge">> {
  return callRpc("clip.chapter.merge", buildChapterMergeParams(projectId, sectionIds, title));
}

/** 删候选（同步 RPC）：cascade 决定子节点是上浮还是一起删。 */
export async function submitDeleteCandidate(
  id: string,
  cascade: boolean,
): Promise<WbRpcResult<"clip.delete">> {
  return callRpc("clip.delete", buildDeleteCandidateParams(id, cascade));
}

export async function submitTopicCompile(
  projectId: string,
  topic: string,
  maxDurationSec: number,
  chapterIds?: string[] | null,
): Promise<string> {
  const result = await callRpc(
    "clip.topic.compile",
    buildTopicCompileParams(projectId, topic, maxDurationSec, chapterIds),
  );
  return readJobId(result);
}

/** 还原整章未去水（同步 RPC，没有 job）。 */
export async function restoreCompact(candidateId: string): Promise<WbRpcResult<"clip.compact.restore">> {
  return callRpc("clip.compact.restore", { candidate_id: candidateId });
}

/** 多段写回（同步 RPC）。撤销 / 重做也走这一条，保证「改了界面 = 真的落了库」。 */
export async function commitRanges(
  candidateId: string,
  ranges: readonly ClipRange[],
  align: "" | "frame" = "",
): Promise<WbRpcResult<"clip.update">> {
  return callRpc("clip.update", buildRangesUpdateParams(candidateId, ranges, align));
}
