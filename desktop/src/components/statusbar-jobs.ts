/**
 * statusbar-jobs.ts —— 底栏实时任务投影、事件合并与批次去重聚合（B2b · #3 / #8）。
 * ---------------------------------------------------------------------------
 * 纯逻辑模块，不含 React、不发 RPC，便于无头单测覆盖：
 *   1. `toJobEntry` / `mergeJobEntry`：保留 `type`、`targetTitle`、`payload`、
 *      `result`、`batchTotal`（`MERGE_KEEP` 语义，扁平心跳不抹关键字段），并按
 *      0..1 / 0..100 双向归一 `progress`；
 *   2. `resolveJobStepLabel`：优先 `localizeJobStage`，空或原始英文枚举时回落
 *      `t(jobKindKey(type))`，绝不向底栏吐出裸 `"clip.export"` / `"pipeline.run"`；
 *   3. `summarizeStatusBarJobs`：复用 `collectFoldedChildIds` + `isHiddenSingleBatch`
 *      折叠流水线子任务与单集批次；对共享 `payload.batch_id` 的独立批次按
 *      `(terminalCount + sum(activeProgress)) / totalInBatch` 聚合成 1 个逻辑任务，
 *      优先选 `running` 任务作为底栏主展示项。
 */
import { t } from "../i18n";
import { localizeJobStage, type JsonPrimitive } from "../i18n/semantics";
import {
  collectFoldedChildIds,
  isHiddenSingleBatch,
  isTerminalJobStatus,
  PIPELINE_JOB_TYPE,
  type JobRow,
} from "../panels/jobs-logic";
import { isKnownJobKind, jobKindKey } from "../panels/jobs/job-labels";

/** `job.list` / `job.updated` 投影后的底栏任务形状。 */
export interface JobEntry {
  id: string;
  type: string;
  title: string;
  targetTitle: string;
  status: string;
  stage: string;
  stageCode: string;
  stageParams: Record<string, JsonPrimitive> | null;
  progress: number;
  speed: string;
  eta: string;
  payload: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  batchTotal: number;
}

/** 底栏进度条消费的聚合摘要。 */
export interface StatusBarJobSummary {
  count: number;
  step: string;
  percent: number;
  speed: string;
  eta: string;
}

/** 后端任务状态里算"活跃"的那几个。 */
const ACTIVE_STATUSES = new Set(["queued", "pending", "running", "paused"]);

/** 裸英文点分任务枚举（如 `clip.export`、`pipeline.run`、`subtitle.split`）。 */
const RAW_DOTTED_TOKEN_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]*$/i;

function isActiveStatus(status: string): boolean {
  return ACTIVE_STATUSES.has(String(status ?? "").trim().toLowerCase());
}

function isRunningStatus(status: string): boolean {
  return String(status ?? "").trim().toLowerCase() === "running";
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function pickString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function parseRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function parseStageParams(value: unknown): Record<string, JsonPrimitive> | null {
  const record = parseRecord(value);
  if (!record) return null;
  const out: Record<string, JsonPrimitive> = {};
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

function parsePositiveInt(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return 0;
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** 进度值统一归一到 [0, 1]，兼容后端 0..1 比例与 0..100 百分比两种口径。 */
export function normalizeProgress(raw: unknown): number {
  const value = readFiniteNumber(raw);
  if (value === null || value <= 0) return 0;
  const ratio = value <= 1 ? value : value / 100;
  return Math.max(0, Math.min(1, ratio));
}

function pickRawProgress(record: Record<string, unknown>): number | null {
  for (const key of ["progress", "percent"]) {
    if (!hasOwn(record, key)) continue;
    const value = readFiniteNumber(record[key]);
    if (value !== null) return value;
  }
  return null;
}

/** 把后端任务行投影为底栏状态形状；没有 id 的行直接丢弃。 */
export function toJobEntry(raw: unknown): JobEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = pickString(record, ["id", "job_id"]);
  if (!id) return null;
  const type = pickString(record, ["type", "kind"]);
  const targetTitle = pickString(record, ["target_title", "targetTitle"]);
  const title = pickString(record, ["title", "name", "target_title", "targetTitle"]);
  const rawProgress = pickRawProgress(record);
  const payload = parseRecord(record.payload ?? record.payload_json);
  const result = parseRecord(record.result ?? record.result_json);
  const batchTotal = parsePositiveInt(record.batch_total ?? record.batchTotal);
  return {
    id,
    type,
    title,
    targetTitle,
    status: pickString(record, ["status", "state"]) || "queued",
    stage: pickString(record, ["stage", "step"]),
    stageCode: pickString(record, ["stage_code", "stageCode"]),
    stageParams: parseStageParams(record.stage_params ?? record.stageParams),
    progress: rawProgress === null ? 0 : normalizeProgress(rawProgress),
    speed: pickString(record, ["speed", "rate"]),
    eta: pickString(record, ["eta", "remaining"]),
    payload,
    result,
    batchTotal,
  };
}

/** 列表载荷归一（数组或 `{ items }` 两种形状都收）。 */
export function normalizeJobList(raw: unknown): JobEntry[] {
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown })?.items)
      ? ((raw as { items: unknown[] }).items ?? [])
      : [];
  const out: JobEntry[] = [];
  for (const item of items) {
    const entry = toJobEntry(item);
    if (entry) out.push(entry);
  }
  return out;
}

/** 事件载荷提取（兼容 `job.created` 的嵌套 `payload.job` 与 `job.finished` / `job.updated` 扁平包）。 */
export function extractJobEventPatch(
  name: string,
  payload: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object") return null;
  if (name === "job.created") {
    const job = parseRecord(payload.job);
    return job && pickString(job, ["id", "job_id"]) ? job : null;
  }
  if (name === "job.finished") {
    const base: Record<string, unknown> = { ...payload };
    const job = parseRecord(payload.job);
    if (job && Object.keys(job).length) Object.assign(base, job);
    return pickString(base, ["id", "job_id"]) ? base : null;
  }
  return pickString(payload, ["id", "job_id"]) ? payload : null;
}

/**
 * 合并一条事件补丁进已有 `JobEntry`（`MERGE_KEEP` 语义）：
 * 扁平心跳不带 `type` / `targetTitle` / `payload` / `result` / `batchTotal` 时保留旧值，
 * 避免心跳一到就把类型、批次归属或流水线 `child_job_ids` 抹掉。
 */
export function mergeJobEntry(
  prev: JobEntry | null | undefined,
  patchRaw: Record<string, unknown> | null | undefined,
): JobEntry | null {
  if (!patchRaw || typeof patchRaw !== "object") return prev ?? null;
  const id = pickString(patchRaw, ["id", "job_id"]) || prev?.id || "";
  if (!id) return prev ?? null;
  const parsed = toJobEntry({ ...patchRaw, id });
  if (!parsed) return prev ?? null;
  if (!prev) return parsed;

  const hasStatus = Boolean(pickString(patchRaw, ["status", "state"]));
  const rawProgress = pickRawProgress(patchRaw);
  const hasStageCode = hasOwn(patchRaw, "stage_code") || hasOwn(patchRaw, "stageCode");
  const hasStageText = hasOwn(patchRaw, "stage") || hasOwn(patchRaw, "step");
  const hasStageParams = hasOwn(patchRaw, "stage_params") || hasOwn(patchRaw, "stageParams");
  const hasSpeed = hasOwn(patchRaw, "speed") || hasOwn(patchRaw, "rate");
  const hasEta = hasOwn(patchRaw, "eta") || hasOwn(patchRaw, "remaining");

  let stage = prev.stage;
  let stageCode = prev.stageCode;
  let stageParams = prev.stageParams;
  if (hasStageCode && parsed.stageCode) {
    stageCode = parsed.stageCode;
    stage = hasStageText ? parsed.stage : prev.stage;
    stageParams = hasStageParams ? parsed.stageParams : null;
  } else if (hasStageText && parsed.stage) {
    stage = parsed.stage;
    stageCode = "";
    stageParams = hasStageParams ? parsed.stageParams : null;
  }

  return {
    id,
    type: parsed.type || prev.type,
    title: parsed.title || prev.title,
    targetTitle: parsed.targetTitle || prev.targetTitle,
    status: hasStatus && !(isTerminalJobStatus(prev.status) && !isTerminalJobStatus(parsed.status)) ? parsed.status : prev.status,
    stage,
    stageCode,
    stageParams,
    progress: rawProgress !== null ? normalizeProgress(rawProgress) : prev.progress,
    speed: hasSpeed ? parsed.speed : prev.speed,
    eta: hasEta ? parsed.eta : prev.eta,
    payload: parsed.payload && Object.keys(parsed.payload).length ? parsed.payload : prev.payload,
    result: parsed.result && Object.keys(parsed.result).length ? parsed.result : prev.result,
    batchTotal: parsed.batchTotal > 0 ? parsed.batchTotal : prev.batchTotal,
  };
}

/** 将一条事件补丁更新/插入底栏任务列表。 */
export function upsertJobEntry(
  current: readonly JobEntry[],
  patch: Record<string, unknown>,
): JobEntry[] {
  const id = pickString(patch, ["id", "job_id"]);
  if (!id) return current.slice();
  const index = current.findIndex((item) => item.id === id);
  const previous = index >= 0 ? current[index] : null;
  const merged = mergeJobEntry(previous, { ...patch, id });
  if (!merged) return current.slice();
  const next = current.slice();
  if (index >= 0) next[index] = merged;
  else next.unshift(merged);
  return next;
}

/** 全量 `job.list` 回填：终态单调，迟到的旧快照不能把终态行翻回 running。 */
export function mergeStatusBarList(
  current: readonly JobEntry[],
  loaded: readonly JobEntry[],
): JobEntry[] {
  const prevById = new Map(current.map((entry) => [entry.id, entry] as const));
  return loaded.map((entry) => {
    const prev = prevById.get(entry.id);
    return prev && isTerminalJobStatus(prev.status) && !isTerminalJobStatus(entry.status) ? prev : entry;
  });
}

/** 响应 `job.deleted` 立即移除底栏里对应的任务。 */
export function removeJobEntries(
  current: readonly JobEntry[],
  ids: readonly unknown[] | null | undefined,
): JobEntry[] {
  if (!Array.isArray(ids) || !ids.length) return current.slice();
  const drop = new Set(ids.map((v) => String(v ?? "").trim()).filter(Boolean));
  if (!drop.size) return current.slice();
  return current.filter((item) => !drop.has(item.id));
}

function isRawJobTypeToken(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return isKnownJobKind(trimmed) || RAW_DOTTED_TOKEN_RE.test(trimmed);
}

/**
 * 计算底栏当前步骤文案：
 *   1. `localizeJobStage(stage, stageCode, stageParams)`（非空且非裸英文任务类型枚举）；
 *   2. 流水线等待态兜底；
 *   3. 已知 `type` 走 `t(jobKindKey(type))`；
 *   4. 非枚举 `targetTitle` / `title`；
 *   5. 最终回落 `t(jobKindKey(type))`（「任务」/ "Task"），永不裸露 `clip.export`。
 */
export function resolveJobStepLabel(job: JobEntry): string {
  const localizedStage = localizeJobStage(job.stage, job.stageCode, job.stageParams).trim();
  if (localizedStage && !isRawJobTypeToken(localizedStage)) {
    return localizedStage;
  }
  if (job.type === PIPELINE_JOB_TYPE && job.result) {
    if (job.result.waiting_merge === true) return t("job.stage.waiting_merge");
    if (job.result.waiting_review === true) return t("job.stage.waiting_review");
  }
  if (job.type && isKnownJobKind(job.type)) {
    return t(jobKindKey(job.type));
  }
  if (job.targetTitle && !isRawJobTypeToken(job.targetTitle)) {
    return job.targetTitle;
  }
  if (job.title && !isRawJobTypeToken(job.title)) {
    return job.title;
  }
  return t(jobKindKey(job.type));
}

function toJobRow(entry: JobEntry): JobRow {
  return {
    id: entry.id,
    type: entry.type,
    status: entry.status,
    progress: entry.progress,
    stage: entry.stage,
    payload: entry.payload,
    result: entry.result,
    target_title: entry.targetTitle,
    batch_total: entry.batchTotal,
  };
}

function extractBatchId(entry: JobEntry): string {
  if (entry.type === PIPELINE_JOB_TYPE) return "";
  const raw = entry.payload?.batch_id;
  return typeof raw === "string" ? raw.trim() : "";
}

interface LogicalActiveTask {
  status: string;
  progress: number;
  step: string;
  speed: string;
  eta: string;
}

/**
 * 汇总底栏进度读数：
 *   - 通过 `collectFoldedChildIds` 隐藏已归属 `pipeline.run` 的子任务，避免双计数与稀释百分比；
 *   - 通过 `isHiddenSingleBatch` 隐藏单集 `download.batch`；
 *   - 对独立批量导出（共享 `payload.batch_id` 且批内至少 1 条活跃），聚合成 1 个逻辑任务，
 *     进度为 `(terminalCount + sum(activeProgress)) / totalInBatch`，单条完成后不回落 0%；
 *   - 主展示项优先选 `running` 任务而非盲取 `activeJobs[0]`。
 */
export function summarizeStatusBarJobs(jobs: readonly JobEntry[]): StatusBarJobSummary | null {
  if (!Array.isArray(jobs) || jobs.length === 0) return null;
  const rows = jobs.map(toJobRow);
  const folded = collectFoldedChildIds(rows);
  const visible: JobEntry[] = [];
  for (let i = 0; i < jobs.length; i += 1) {
    const entry = jobs[i];
    if (!entry || !entry.id) continue;
    if (folded[entry.id]) continue;
    if (isHiddenSingleBatch(rows[i])) continue;
    visible.push(entry);
  }
  if (visible.length === 0) return null;

  const batchGroups = new Map<string, JobEntry[]>();
  for (const entry of visible) {
    const batchId = extractBatchId(entry);
    if (!batchId) continue;
    const list = batchGroups.get(batchId);
    if (list) list.push(entry);
    else batchGroups.set(batchId, [entry]);
  }

  const logicalActive: LogicalActiveTask[] = [];
  const handledBatches = new Set<string>();

  for (const entry of visible) {
    const batchId = extractBatchId(entry);
    const group = batchId ? batchGroups.get(batchId) : undefined;
    if (batchId && group && group.length > 1) {
      if (handledBatches.has(batchId)) continue;
      handledBatches.add(batchId);
      const activeInBatch = group.filter((item) => isActiveStatus(item.status));
      if (activeInBatch.length === 0) continue;
      const batchTotal = Math.max(group.length, ...group.map((item) => (item.batchTotal > 0 ? item.batchTotal : 0)));
      const terminalCount = Math.max(0, batchTotal - activeInBatch.length);
      const activeProgress = activeInBatch.reduce((sum, item) => sum + item.progress, 0);
      const batchProgress = Math.max(0, Math.min(1, (terminalCount + activeProgress) / batchTotal));
      const batchLead = activeInBatch.find((item) => isRunningStatus(item.status)) ?? activeInBatch[0];
      const current = Math.min(batchTotal, terminalCount + 1);
      const baseLabel = resolveJobStepLabel(batchLead);
      const ratioToken = `${current}/${batchTotal}`;
      const step = baseLabel.includes(ratioToken)
        ? baseLabel
        : t("job.stage.batch_item", { label: baseLabel, current, total: batchTotal });
      logicalActive.push({
        status: batchLead.status,
        progress: batchProgress,
        step,
        speed: batchLead.speed,
        eta: batchLead.eta,
      });
      continue;
    }

    if (!isActiveStatus(entry.status)) continue;
    logicalActive.push({
      status: entry.status,
      progress: entry.progress,
      step: resolveJobStepLabel(entry),
      speed: entry.speed,
      eta: entry.eta,
    });
  }

  if (logicalActive.length === 0) return null;
  const total = logicalActive.reduce((sum, item) => sum + item.progress, 0);
  const percent = Math.round((total / logicalActive.length) * 1000) / 10;
  const lead = logicalActive.find((item) => isRunningStatus(item.status)) ?? logicalActive[0];
  return {
    count: logicalActive.length,
    step: lead.step,
    percent,
    speed: lead.speed,
    eta: lead.eta,
  };
}
