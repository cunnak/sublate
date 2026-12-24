/**
 * jobs-logic.ts —— 任务中心的纯逻辑层（Sublate Parity 批次 1 · #17）。
 * ---------------------------------------------------------------------------
 * 后端零改动。这里每一条判据都在 `video_workbench/web/js/app.js` 里有对应实现，
 * 逐条对齐：
 *
 *   - `collectFoldedChildIds` ↔ `app.js:collectFoldedChildIds`（双通道折叠）；
 *   - `isHiddenSingleBatch` ↔ `app.js:isHiddenSingleBatch` + `batchTotalOf`；
 *   - `filterJobsByTab` ↔ `app.js:applyJobs` 里 `activeCategory` 那两支；
 *   - `mergeJobEventPatch` ↔ `app.js:mergeJob` 的 `MERGE_KEEP` 保护；
 *   - `jobStatusBadge` ↔ `app.js:paintPipelineBadge` + `PIPELINE_STEP_STATUS`；
 *   - `collectPipelineGroups` ↔ `app.js:syncPipelineDrawer` 的「单组省组头」。
 *
 * **本文件不含任何界面文案、不含颜色、不 import React、不发 RPC。**
 * 徽章返回的是 `tone` 语义键（`ok` / `warn` / `danger` / `muted`）与 i18n 词条 key，
 * 颜色由 CSS 按 `data-tone` 映射到 token，文案由页面查字典。
 */
import type { JsonObject, WbJobSnapshot } from "../../shared/ipc-contract";

/* --------------------------------------------------------------- 任务形状 */

/**
 * 任务中心一行需要的字段子集。
 *
 * 刻意**不直接用 `WbJobSnapshot`**：`job.updated` 推来的是扁平心跳
 * `{id,status,stage,progress}`，里面没有 `type` / `payload` / `result`；
 * 而 `job.list` 的行可能把 `result` 序列化成字符串。两种来源都要能过这层。
 */
export interface JobRow {
  id: string;
  type?: string;
  kind?: string;
  status?: string;
  progress?: number;
  stage?: string | null;
  payload?: JsonObject | Record<string, unknown> | string | null;
  result?: JsonObject | Record<string, unknown> | string | null;
  target_title?: string;
  batch_total?: number;
  project_id?: string | null;
  created_at?: string;
  started_at?: string | null;
  error_code?: string | null;
  error_message?: string | null;
}

/** 任务分类 Tab 的 id 集合（与 `JobsPanel.JOB_TABS` 一致，`all` 是聚合视图）。 */
export type JobTabId =
  | "all"
  | "download"
  | "transcribe"
  | "subtitle"
  | "summary"
  | "clip"
  | "merge"
  | "export"
  | "system";

/** 8 个单项 Tab（不含 `all`），顺序即界面顺序。 */
export const JOB_SINGLE_TABS: readonly Exclude<JobTabId, "all">[] = [
  "download",
  "transcribe",
  "subtitle",
  "summary",
  "clip",
  "merge",
  "export",
  "system",
];

/** 抽屉顶部直接展示的高频 Tab（顺序即界面顺序）。 */
export const JOB_PRIMARY_TAB_IDS: readonly JobTabId[] = ["all", "download", "clip", "export"];
/** 收进「更多」Popover 的低频分类 Tab。 */
export const JOB_MORE_TAB_IDS: readonly JobTabId[] = ["transcribe", "subtitle", "summary", "merge", "system"];

/** 判断某个 Tab 是否收在「更多」菜单里（选中态回显据此判定）。 */
export function isJobMoreTab(tab: string): boolean {
  return (JOB_MORE_TAB_IDS as readonly string[]).includes(tab);
}
/** 流水线父任务的 job type。 */
export const PIPELINE_JOB_TYPE = "pipeline.run";

/** 导出类前缀：这些前缀归「导出」，必须先于业务前缀判断。 */
const EXPORT_PREFIXES = ["clip.export", "merge", "publish", "nle", "video.export"] as const;

/* --------------------------------------------------------------- 基础读法 */

function asRecord(value: unknown): Record<string, unknown> {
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

/** 任务类型：以 `type` 为准，`kind` 只是历史别名（早期代码按 kind 读，永远拿到空串）。 */
export function jobKind(job: JobRow | null | undefined): string {
  return String(job?.type ?? job?.kind ?? "");
}

/** `job.list` / `job.updated` 的载荷 → 行数组（数组或 `{items}` 两种形状都收）。 */
export function toJobRows(raw: unknown): JobRow[] {
  const items = Array.isArray(raw) ? raw : Array.isArray((raw as { items?: unknown })?.items) ? ((raw as { items: unknown[] }).items ?? []) : [];
  const out: JobRow[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = String(record.id ?? record.job_id ?? "");
    if (!id) continue;
    out.push({ ...(record as unknown as JobRow), id });
  }
  return out;
}

/**
 * 任务归属哪个分类 Tab（`app.js:jobBucket` 的等价物）。
 *
 * 次序有讲究，与旧版逐条对齐：
 *   - `pipeline.run` 不属于任何单项分类（返回 `null`）——父卡不是业务子任务；
 *   - `subtitle.export` 必须先于 `subtitle` 前缀落到「导出」；
 *   - 底座安装 / 旧 CUDA 安装类与 `dev.demo` 归「系统」；
 *   - 其余按前缀归业务环节。
 */
export function jobBucket(job: JobRow | null | undefined): Exclude<JobTabId, "all"> | null {
  const kind = jobKind(job);
  if (!kind) return null;
  if (kind === PIPELINE_JOB_TYPE) return null;
  if (kind === "subtitle.export") return "export";
  if (kind === "model.download") return "system";
  if (kind === "runtime.install") return "system";
  if (kind === "bbdown.install") return "download";
  if (kind === "cuda.install") return "system";
  if (kind === "transcribe.cuda.install") return "system";
  if (kind === "dev.demo") return "system";
  if (kind.startsWith("download")) return "download";
  if (kind.startsWith("transcribe")) return "transcribe";
  if (kind.startsWith("subtitle")) return "subtitle";
  if (kind.startsWith("summary")) return "summary";
  if (kind.startsWith("clip")) return "clip";
  if (kind.startsWith("merge")) return "merge";
  for (const prefix of EXPORT_PREFIXES) {
    if (kind.startsWith(prefix)) return "export";
  }
  return null;
}

/**
 * 批次总集数。
 *
 * 后端会写 `batch_total`，但事件推送与历史行里未必带，所以按
 * `payload.items` / `payload.page_count` / `result.total` / `result.items`
 * 再兜一遍。取不到返回 `0`（未知）——**不能当 1**：当成 1 会把「总集数不明
 * 的批次」误判成单集而藏起来。
 */
export function batchTotalOf(job: JobRow | null | undefined): number {
  if (!job) return 0;
  if (typeof job.batch_total === "number" && job.batch_total > 0) return job.batch_total;
  const payload = asRecord(job.payload);
  const items = payload.items;
  if (Array.isArray(items) && items.length > 0) return items.length;
  const pageCount = payload.page_count;
  if (typeof pageCount === "number" && pageCount > 0) return pageCount;
  const result = asRecord(job.result);
  const total = result.total;
  if (typeof total === "number" && total > 0) return total;
  const resultItems = result.items;
  if (Array.isArray(resultItems) && resultItems.length > 0) return resultItems.length;
  return 0;
}

/**
 * 只下一集的父批次要不要在列表里藏起来。
 *
 * 为什么藏：子任务已经逐集列着，父任务再来一行就是同一集出现两次；底栏更糟，
 * 会显示「下载 2」而用户只点了 1 集。多集批次相反——父任务是唯一能看整批
 * 总进度的那个行，必须留。
 */
export function isHiddenSingleBatch(job: JobRow | null | undefined): boolean {
  return jobKind(job) === "download.batch" && batchTotalOf(job) === 1;
}

/* ------------------------------------------------------------ 折叠去重 */

/**
 * 「全部」视图里该被折叠的子任务 id 集合。**双通道缺一不可**：
 *
 *   ① 父任务快照里的 `result.child_job_ids`；
 *   ② 任意任务的 `payload.pipeline_id` 指回一条现存父任务。
 *
 * 只认 ① 时，单步重试产生的新 `job_id` 在父快照更新前会漏成孤立卡片；
 * 只认 ② 时，历史父快照没带 `payload` 的子任务会漏。两条合起来才闭合。
 */
export function collectFoldedChildIds(jobs: readonly JobRow[] | null | undefined): Record<string, true> {
  const folded: Record<string, true> = {};
  const rows = Array.isArray(jobs) ? jobs : [];
  const pipelines: Record<string, true> = {};
  for (const job of rows) {
    if (!job || !job.id) continue;
    if (jobKind(job) !== PIPELINE_JOB_TYPE) continue;
    pipelines[String(job.id)] = true;
    const result = asRecord(job.result);
    const ids = Array.isArray(result.child_job_ids) ? result.child_job_ids : [];
    for (const id of ids) {
      if (id === undefined || id === null) continue;
      const text = String(id);
      if (text) folded[text] = true;
    }
  }
  for (const job of rows) {
    if (!job || !job.id) continue;
    const payload = asRecord(job.payload);
    const pid = payload.pipeline_id;
    if (!pid) continue;
    if (pipelines[String(pid)]) folded[String(job.id)] = true;
  }
  return folded;
}

/**
 * 子任务属于哪条流水线（事件里没有 `payload` 时从父快照的 `child_job_ids` 反查）。
 *
 * 先看子任务自己的 `payload.pipeline_id`（且那条父任务确实还在），再遍历父快照。
 * 两条都查不到返回 `""`。
 */
export function findPipelineParentId(jobs: readonly JobRow[] | null | undefined, childId: string): string {
  const id = String(childId ?? "");
  if (!id) return "";
  const rows = Array.isArray(jobs) ? jobs : [];
  const child = rows.find((job) => String(job?.id ?? "") === id) ?? null;
  const direct = String(asRecord(child?.payload).pipeline_id ?? "");
  if (direct) {
    const parent = rows.find((job) => String(job?.id ?? "") === direct && jobKind(job) === PIPELINE_JOB_TYPE);
    if (parent) return direct;
  }
  for (const parent of rows) {
    if (jobKind(parent) !== PIPELINE_JOB_TYPE) continue;
    const result = asRecord(parent?.result);
    const ids = Array.isArray(result.child_job_ids) ? result.child_job_ids.map(String) : [];
    if (ids.includes(id)) return String(parent.id);
  }
  return "";
}

/* --------------------------------------------------------------- Tab 过滤 */

/**
 * 按 Tab 过滤任务列表。
 *
 * `all`：隐藏已归属流水线的子任务（折叠进父卡）与单集 `download.batch`（纯噪音）。
 * 单项 Tab：**按 `jobBucket` 平铺真实子任务**，不做折叠——用户点「转录」就是想
 * 看所有转录任务明细，包括流水线里的那些。`pipeline.run` 的 `jobBucket` 是
 * `null`，所以它不会落进任何单项 Tab。
 *
 * 认不出的 tab id 返回空数组（而不是全量）：静默给全量会让人以为筛选没生效。
 */
export function filterJobsByTab(jobs: readonly JobRow[] | null | undefined, tab: string): JobRow[] {
  const rows = Array.isArray(jobs) ? jobs : [];
  if (tab === "all") {
    const folded = collectFoldedChildIds(rows);
    return rows.filter((job) => {
      if (!job || !job.id) return false;
      if (folded[String(job.id)]) return false;
      if (isHiddenSingleBatch(job)) return false;
      return true;
    });
  }
  if (!(JOB_SINGLE_TABS as readonly string[]).includes(tab)) return [];
  return rows.filter((job) => jobBucket(job) === tab);
}

/** 每个 Tab 的角标数：`all` 数顶层卡片，单项按 `jobBucket` 平铺计数。 */
export function countByTab(jobs: readonly JobRow[] | null | undefined): Record<JobTabId, number> {
  const rows = Array.isArray(jobs) ? jobs : [];
  const counts: Record<JobTabId, number> = {
    all: 0,
    download: 0,
    transcribe: 0,
    subtitle: 0,
    summary: 0,
    clip: 0,
    merge: 0,
    export: 0,
    system: 0,
  };
  const folded = collectFoldedChildIds(rows);
  for (const job of rows) {
    if (!job || !job.id) continue;
    if (!folded[String(job.id)] && !isHiddenSingleBatch(job)) counts.all += 1;
    const bucket = jobBucket(job);
    if (bucket) counts[bucket] += 1;
  }
  return counts;
}

/* ---------------------------------------------------------- 事件合并保护 */

/**
 * `job.updated` 事件不许抹掉的字段。
 *
 * 事件推来的是扁平心跳 `{id,status,stage,progress}`，里面没有这些键。直接
 * `Object.assign` 会让旧值被覆盖成 `undefined`：任务行标题当场从「某视频」退化成
 * 裸 id，单集批次判断失效，折叠栏的步骤快照整块消失。
 *
 * 与 `app.js:MERGE_KEEP` 同一份名单，另加 `created_at` / `started_at`
 * （耗时列要用，事件也不带）。
 */
export const MERGE_KEEP = [
  "target_title",
  "batch_total",
  "type",
  "payload",
  "result",
  "project_id",
  "created_at",
  "started_at",
] as const;

function lost(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/**
 * 把一条事件补丁合并进旧行，**保住 `MERGE_KEEP` 里那些事件不带的字段**。
 *
 * `result` 单独特判：父任务的 `job.updated` 才带 `result`，子任务的扁平心跳不带；
 * 补丁里没有合法对象时保留旧值（不能因为「补丁里 result 是字符串」就抹成空）。
 *
 * 返回新对象，不改入参。`prev` 为空时直接返回补丁（新任务第一次出现）。
 */
export function mergeJobEventPatch(
  prev: JobRow | null | undefined,
  patch: JobRow | null | undefined,
): JobRow | null {
  if (!patch || !patch.id) return prev ?? null;
  if (!prev || !prev.id) return patch;
  const merged: JobRow = { ...prev, ...patch };
  for (const key of MERGE_KEEP) {
    if (!lost(patch[key]) || lost(prev[key])) continue;
    // 补丁里这个键是空的、旧值是有的 → 留旧值。
    (merged as unknown as Record<string, unknown>)[key] = prev[key];
  }
  const patchResult = asRecord(patch.result);
  if (Object.keys(patchResult).length) {
    merged.result = patch.result;
  } else if (!lost(prev.result)) {
    merged.result = prev.result;
  }
  return merged;
}

/* ------------------------------------------------------------- 状态徽章 */

/** 徽章的语义色（CSS 按 `data-tone` 映射到 token，**这里不写颜色**）。 */
export type BadgeTone = "ok" | "warn" | "danger" | "muted";

/** 徽章结论：`key` 是 i18n 词条 key，`tone` 是语义色。 */
export interface JobStatusBadge {
  key: string;
  tone: BadgeTone;
  /** 8 态里的语义 id，供 `data-status` 等属性使用（不是文案）。 */
  state: string;
}

/**
 * 本模块要求 i18n 字典提供、但**既有字典里还没有**的词条 key。
 *
 * 纯逻辑层不许写界面文案，所以徽章只给词条 key；这份清单是给界面/i18n 侧的
 * 接口合同——补字典时照抄这四个 + 八个 `jobs.step.*`，别自己改名。缺词条时
 * `t()` 会返回 undefined，那是显式红，不是静默空串。
 *
 * 已有的 `jobs.status.running/queued/failed/canceled/paused/done/unknown`
 * 不在此列（它们本来就在字典里）。
 */
export const JOBS_LOGIC_I18N_KEYS = [
  "jobs.status.waitingMerge",
  "jobs.status.waitingReview",
  "jobs.status.partialOk",
  "jobs.step.pending",
  "jobs.step.queued",
  "jobs.step.skipped",
  "jobs.step.waitingMerge",
  "jobs.step.waitingReview",
  "jobs.step.running",
  "jobs.step.succeeded",
  "jobs.step.failed",
  "jobs.step.canceled",
] as const;

/**
 * 8 态徽章映射。
 *
 * 优先级（与 `app.js:paintPipelineBadge` 一致）：
 *   1. `running` 且 `result.waiting_merge` → 「待确认合并」（橙）——这条要在
 *      「进行中」之前，否则用户只看到「进行中」而不知道该自己去点确认；
 *   2. `failed` 且 `result.partial_ok` → 「部分完成」（橙）——有步骤成功过，
 *      说「失败」会让用户以为白跑了；
 *   3. `succeeded` → 「完成」（绿）；
 *   4. 其余按原始状态：`running` / `queued` / `failed` / `canceled` / 未知。
 *
 * `paused` 只在导出队列里出现，任务中心不会给；仍给它一条映射，
 * 免得将来队列复用时退化成「未知状态」。
 */
export function jobStatusBadge(job: JobRow | null | undefined): JobStatusBadge {
  const status = String(job?.status ?? "");
  const result = asRecord(job?.result);
  if (status === "running" && result.waiting_merge === true) {
    return { key: "jobs.status.waitingMerge", tone: "warn", state: "waiting_merge" };
  }
  if (status === "running" && result.waiting_review === true) {
    return { key: "jobs.status.waitingReview", tone: "warn", state: "waiting_review" };
  }
  if (status === "failed" && result.partial_ok === true) {
    return { key: "jobs.status.partialOk", tone: "warn", state: "partial_ok" };
  }
  if (status === "succeeded" || status === "done" || status === "completed" || status === "success") {
    return { key: "jobs.status.done", tone: "ok", state: "succeeded" };
  }
  if (status === "running") return { key: "jobs.status.running", tone: "ok", state: "running" };
  if (status === "queued") return { key: "jobs.status.queued", tone: "muted", state: "queued" };
  if (status === "failed") return { key: "jobs.status.failed", tone: "danger", state: "failed" };
  if (status === "canceled") return { key: "jobs.status.canceled", tone: "muted", state: "canceled" };
  if (status === "paused") return { key: "jobs.status.paused", tone: "muted", state: "paused" };
  return { key: "jobs.status.unknown", tone: "muted", state: "unknown" };
}

/**
 * 流水线步骤的 7 态徽章（`app.js:PIPELINE_STEP_STATUS` 的等价物）。
 *
 * 比任务 8 态多一个 `skipped`、少 `paused`：步骤可以是「这一步不必做」，
 * 那和「失败」完全不同，不能共用文案。
 */
export function stepStatusBadge(status: string | null | undefined): JobStatusBadge {
  const value = String(status ?? "pending");
  if (value === "waiting_merge") return { key: "jobs.step.waitingMerge", tone: "warn", state: "waiting_merge" };
  if (value === "waiting_review") return { key: "jobs.step.waitingReview", tone: "warn", state: "waiting_review" };
  if (value === "succeeded") return { key: "jobs.step.succeeded", tone: "ok", state: "succeeded" };
  if (value === "running") return { key: "jobs.step.running", tone: "ok", state: "running" };
  if (value === "failed") return { key: "jobs.step.failed", tone: "danger", state: "failed" };
  if (value === "canceled") return { key: "jobs.step.canceled", tone: "muted", state: "canceled" };
  if (value === "skipped") return { key: "jobs.step.skipped", tone: "muted", state: "skipped" };
  if (value === "queued") return { key: "jobs.step.queued", tone: "muted", state: "queued" };
  return { key: "jobs.step.pending", tone: "muted", state: "pending" };
}

/* ------------------------------------------------------------ 流水线折叠 */

/** 流水线快照里的一个步骤槽（`PipelineRunTracker._slot` 去掉内部 `_key`）。 */
export interface PipelineStepSlot {
  step_key: string;
  module: string;
  label: string;
  kind: string;
  status: string;
  progress: number;
  stage: string;
  error_message: string;
  job_id: string;
  project_id: string;
  can_retry: boolean;
  can_cancel: boolean;
  retried_standalone: boolean;
  step_index: number;
  step_total: number;
}

/** 流水线快照里的一个分组（`snapshot().groups`）。 */
export interface PipelineGroup {
  group_key: string;
  title: string;
  project_id: string;
  steps: PipelineStepSlot[];
}

/** 折叠抽屉要渲染的一份数据。 */
export interface PipelineGroupView {
  key: string;
  title: string;
  /** 单组时**省掉组头**（`showHead=false`），组标题不重复出现。 */
  showHead: boolean;
  steps: PipelineStepSlot[];
  /** 已完成（含跳过）的步数，供组头 `2/5` 那个读数。 */
  doneCount: number;
}

/**
 * 按 `result.groups` 摊平流水线步骤，单组时省掉组头。
 *
 * 为什么要省组头：单条视频的流水线只有一个组，组头会和父卡标题说同一件事；
 * 多视频（合集下载）时组头才是必要的分隔——它标明这一摞步骤属于哪个项目。
 *
 * 组内步骤按后端给的顺序原样保留（顺序即执行顺序，不重排）。
 */
export function collectPipelineGroups(job: JobRow | null | undefined): PipelineGroupView[] {
  const result = asRecord(job?.result);
  const groups = Array.isArray(result.groups) ? (result.groups as unknown[]) : [];
  const rows: PipelineGroupView[] = [];
  for (const raw of groups) {
    const group = asRecord(raw);
    const key = String(group.group_key ?? "");
    const stepsRaw = Array.isArray(group.steps) ? (group.steps as unknown[]) : [];
    const steps: PipelineStepSlot[] = [];
    for (const stepRaw of stepsRaw) {
      const step = asRecord(stepRaw);
      if (!Object.keys(step).length) continue;
      steps.push(step as unknown as PipelineStepSlot);
    }
    let doneCount = 0;
    for (const step of steps) {
      if (step.status === "succeeded" || step.status === "skipped") doneCount += 1;
    }
    rows.push({
      key,
      title: String(group.title ?? "") || key,
      showHead: false,
      steps,
      doneCount,
    });
  }
  // 单组省组头：所有组共用一个步进区，组标题不再重复出现。
  if (rows.length === 1) rows[0].showHead = false;
  else for (const row of rows) row.showHead = true;
  return rows;
}

/** 多项目/多集流水线：存在多个分组或 pj_* 组、多 project_ids 或 batch_total>1。 */
export function isMultiProjectPipeline(job: JobRow | null | undefined): boolean {
  if (!job) return false;
  const groups = collectPipelineGroups(job);
  if (groups.length > 1) return true;
  if (groups.filter((g) => g.key.startsWith("pj_")).length > 1) return true;
  const payload = asRecord(job.payload);
  if (Array.isArray(payload.project_ids) && payload.project_ids.length > 1) return true;
  return Number(job.batch_total) > 1;
}

/** 流水线覆盖的项目/集数规模（多项目时 >1，未知时兜底 1）。 */
export function pipelineProjectCount(job: JobRow | null | undefined): number {
  const groups = collectPipelineGroups(job);
  if (groups.length > 1) return groups.length;
  const payload = asRecord(job?.payload);
  if (Array.isArray(payload.project_ids) && payload.project_ids.length > 1) return payload.project_ids.length;
  if (Number(job?.batch_total) > 1) return Number(job?.batch_total);
  return groups.length || 1;
}

/** 父卡头主标题：多项目流水线去掉拼接的单个项目名后缀，只留模式名；单项目保留完整标题。 */
export function pipelineParentTitle(job: JobRow | null | undefined, fallbackLabel = ""): string {
  const rawTitle = String(job?.target_title ?? "").trim();
  if (!isMultiProjectPipeline(job)) return rawTitle || fallbackLabel;
  const payload = asRecord(job?.payload);
  const result = asRecord(job?.result);
  const modeName = String(payload.mode_name ?? result.mode_name ?? "").trim();
  if (modeName) return modeName;
  if (rawTitle.includes(" · ")) return rawTitle.split(" · ")[0].trim() || fallbackLabel;
  return rawTitle || fallbackLabel;
}
/** 流水线整体进度读数（`app.js:pipelineStats` 的等价物）。 */
export interface PipelineStats {
  total: number;
  done: number;
  failed: number;
  /** 第一个进行中的步骤；没有就 `null`。 */
  running: PipelineStepSlot | null;
}

export function pipelineStats(job: JobRow | null | undefined): PipelineStats {
  const steps = collectPipelineGroups(job).flatMap((group) => group.steps);
  let done = 0;
  let failed = 0;
  let running: PipelineStepSlot | null = null;
  for (const step of steps) {
    const status = String(step.status ?? "pending");
    if (status === "succeeded" || status === "skipped") done += 1;
    else if (status === "failed" || status === "canceled") failed += 1;
    else if (status === "running" && !running) running = step;
  }
  return { total: steps.length, done, failed, running };
}

/**
 * 步骤行该给哪个操作按钮（`app.js:paintStepAction` 的等价物）。
 *
 * 返回 `null` 表示不给按钮。语义 id 而不是文案：
 *   - `waiting_merge` → `merge`（去确认合并，需要待合并 id）；
 *   - `running` / `queued` 且有 `job_id` → `cancel`；
 *   - `failed` / `canceled` 且有 `job_id` → `retry-step`（只重跑这一步，不续跑下游）。
 *
 * 为什么 `waiting_merge` 不需要 `job_id`：那一步是手动确认节点，本来就没有子任务。
 */
export function stepActionOf(
  step: PipelineStepSlot | null | undefined,
): "merge" | "review" | "cancel" | "retry-step" | null {
  if (!step) return null;
  const status = String(step.status ?? "pending");
  if (status === "waiting_merge") return "merge";
  if (status === "waiting_review") return "review";
  const hasJob = Boolean(step.job_id);
  if ((status === "running" || status === "queued") && hasJob) return "cancel";
  if ((status === "failed" || status === "canceled") && hasJob) return "retry-step";
  return null;
}

/** 父卡该给哪个主操作（`app.js:paintPipelineAction` 的等价物）。 */
export function pipelineActionOf(job: JobRow | null | undefined): "cancel" | "retry" | null {
  const status = String(job?.status ?? "");
  if (status === "running" || status === "queued") return "cancel";
  if (status === "failed" || status === "canceled") return "retry";
  return null;
}

/**
 * 待合并项 id（`waiting_merge` 步骤上「去确认合并」要带过去的那个）。
 *
 * 后端把 `pending_merge_id` 放在父任务 `result` 顶层；取不到时返回 `""`
 * （页面据此退回「打开采集页但不聚焦」而不是编一个假 id）。
 */
export function pendingMergeIdOf(job: JobRow | null | undefined): string {
  const result = asRecord(job?.result);
  const value = result.pending_merge_id;
  return typeof value === "string" ? value : "";
}

/* ------------------------------------------------------------ 演示任务 */

/**
 * 任务中心的「演示」按钮要不要渲染。
 *
 * 旧版用 `devTools` 开关控制；新版按 `app.desktop_prefs.get` 的
 * `dev_tools_visible` 走同一条判据。`job.demo.submit` 是**真实 RPC**
 * （`service.job_demo_submit`），不是本地伪造的 demo 对象。
 */
export function demoVisible(prefs: unknown): boolean {
  const record = asRecord(prefs);
  return record.dev_tools_visible === true;
}

/** 一行任务 → `QueueItem` 需要的最小字段（`JobsPanel.toQueueItem` 的纯函数版）。 */
export function jobRowToSnapshot(job: JobRow): WbJobSnapshot | null {
  if (!job || !job.id) return null;
  return {
    id: job.id,
    type: jobKind(job),
    status: (job.status ?? "queued") as WbJobSnapshot["status"],
    progress: typeof job.progress === "number" ? job.progress : 0,
    stage: typeof job.stage === "string" ? job.stage : null,
    project_id: job.project_id ?? null,
  };
}

/**
 * 任务行左侧图标的语义分类。
 *
 * 已完成必须给一枚「对勾」而不是一枚静止的刷新箭头 —— 原来四种终态共用一个
 * `RefreshCw`，一行跑完的任务看上去还像在转。
 */
export type JobRowIconKind = "failed" | "running" | "done" | "other";

export function jobRowIconKind(status: string | null | undefined): JobRowIconKind {
  if (status === "failed") return "failed";
  if (status === "running" || status === "queued") return "running";
  if (status === "done" || status === "completed" || status === "success" || status === "succeeded") return "done";
  return "other";
}
