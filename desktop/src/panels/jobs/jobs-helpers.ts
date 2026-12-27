/**
 * jobs-helpers.ts —— JobsPanel 的纯投影/格式化辅助函数与 Tab 清单。
 * ---------------------------------------------------------------------------
 * 从 JobsPanel.tsx 拆出以遵守文件体积棘轮；JobsPanel.tsx 原样 re-export 既有符号。
 */
import { t, type I18nKey } from "../../i18n";
import type { JsonPrimitive } from "../../i18n/semantics";
import {
  collectFoldedChildIds,
  isActiveJobStatus,
  isFailedOrCanceledJobStatus,
  isTerminalJobStatus,
  jobKind,
  PIPELINE_JOB_TYPE,
  type JobRow,
  type PipelineStepSlot,
} from "../jobs-logic";
import type { QueueItem } from "../queue-menu";

export interface JobTab {
  id: string;
  key: I18nKey;
}

export const JOB_TABS: JobTab[] = [
  { id: "all", key: "jobs.tab.all" },
  { id: "active", key: "jobs.tab.active" },
  { id: "download", key: "jobs.tab.download" },
  { id: "transcribe", key: "jobs.tab.transcribe" },
  { id: "subtitle", key: "jobs.tab.subtitle" },
  { id: "summary", key: "jobs.tab.summary" },
  { id: "clip", key: "jobs.tab.clip" },
  { id: "merge", key: "jobs.tab.merge" },
  { id: "export", key: "jobs.tab.export" },
  { id: "system", key: "jobs.tab.system" },
];

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function pickString(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pickResultPath(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const record = result as Record<string, unknown>;
  for (const key of ["output_path", "path", "out_dir", "dir", "file"]) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  if (Array.isArray(record.files) && typeof record.files[0] === "string") return record.files[0];
  return "";
}

/** `job.list` 的一行 → 菜单/列表所需的最小形状（字段名多键兜底）。 */
export function toQueueItem(raw: unknown): QueueItem | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = pickString(record, ["id", "job_id"]);
  if (!id) return null;
  const type = pickString(record, ["type", "kind"]);
  const startedAt = parseTime(record.started_at ?? record.created_at);
  const finishedAt = parseTime(record.finished_at);
  const durationMs = startedAt !== null && finishedAt !== null ? Math.max(0, finishedAt - startedAt) : null;
  const resultRaw = record.result_json ?? record.result;
  let result: unknown = resultRaw;
  if (typeof resultRaw === "string") {
    try {
      result = JSON.parse(resultRaw);
    } catch {
      result = null;
    }
  }
  const resultPath = pickResultPath(result);
  const rawStageParams = record.stage_params;
  return {
    id,
    title: pickString(record, ["title", "name"]) || type || id,
    status: pickString(record, ["status", "state"]) || "queued",
    type: type || undefined,
    stage: pickString(record, ["stage", "step"]) || undefined,
    stageCode: pickString(record, ["stage_code"]) || undefined,
    stageParams:
      rawStageParams && typeof rawStageParams === "object"
        ? (rawStageParams as Record<string, JsonPrimitive>)
        : null,
    errorCode: pickString(record, ["error_code", "code"]) || undefined,
    errorMessage: pickString(record, ["error_message", "message"]) || undefined,
    outputPath: pickString(record, ["output_path", "output", "path"]) || resultPath || undefined,
    durationMs,
  };
}

/** 分类级任务类型 → 词条（粗粒度兜底）。 */
export function jobTypeKey(type: string): I18nKey {
  const known = new Set([
    "download",
    "transcribe",
    "subtitle",
    "summary",
    "clip",
    "merge",
    "export",
    "system",
    "proxy",
    "render",
    "publish",
  ]);
  return known.has(type) ? (`jobs.type.${type}` as I18nKey) : "jobs.type.unknown";
}

/** 普通任务行的进度百分比（0–100），按「≤1 视为比例」归一。 */
export function rowProgressPercent(row: JobRow): number {
  const raw = Number(row.progress);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw <= 1 ? raw * 100 : raw;
}

/** 毫秒 → "1 分 23 秒"；未知返回空串。 */
export function formatJobDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes <= 0) return t("jobs.duration.seconds", { seconds });
  return t("jobs.duration.minutes", { minutes, seconds });
}

/** 后端状态枚举 → i18n 键（全站零英文原始枚举）。 */
export function jobStatusKey(status: string): I18nKey {
  if (status === "running") return "jobs.status.running";
  if (status === "queued") return "jobs.status.queued";
  if (status === "failed") return "jobs.status.failed";
  if (status === "canceled") return "jobs.status.canceled";
  if (status === "paused") return "jobs.status.paused";
  if (status === "done" || status === "completed" || status === "success" || status === "succeeded") {
    return "jobs.status.done";
  }
  return "jobs.status.unknown";
}

/** 统计可清理的已结束任务标记：排除进行中流水线的子任务，包含隐藏的单集 download.batch 终态行。 */
export function summarizeTerminalFlags(
  jobs: readonly JobRow[],
): { hasTerminal: boolean; hasFailedOrCanceled: boolean } {
  const activeScoped = jobs.filter(
    (row) => row?.id && (jobKind(row) !== PIPELINE_JOB_TYPE || isActiveJobStatus(row.status)),
  );
  const activeChildren = collectFoldedChildIds(activeScoped);
  let hasTerminal = false;
  let hasFailedOrCanceled = false;
  for (const row of jobs) {
    if (!row?.id || activeChildren[String(row.id)]) continue;
    if (isTerminalJobStatus(row.status)) hasTerminal = true;
    if (isFailedOrCanceledJobStatus(row.status)) hasFailedOrCanceled = true;
    if (hasTerminal && hasFailedOrCanceled) break;
  }
  return { hasTerminal, hasFailedOrCanceled };
}

/** 流水线单步重跑统一走 `task_mode.step.rerun`，确保继承步骤也绑定到当前 `pipeline_id`。 */
export interface StepRerunRequest {
  method: "task_mode.step.rerun";
  params: { pipeline_id: string; project_id?: string; module: string };
}

export function buildStepRerunRequest(pipelineId: string, step: PipelineStepSlot): StepRerunRequest {
  const projectId = String(step.project_id ?? "").trim();
  return {
    method: "task_mode.step.rerun",
    params: {
      pipeline_id: pipelineId,
      ...(projectId ? { project_id: projectId } : {}),
      module: String(step.module ?? "").trim(),
    },
  };
}
