/**
 * job-events.ts —— 任务中心的事件合并（Sublate Parity 批次 1 · #17）。
 * ---------------------------------------------------------------------------
 * 这里只做「事件 → 行数组」的三件纯事，不含 React、不发 RPC：
 *
 *   1. `upsertJob`：一条任务补丁并进列表（新任务插到最前，已有任务按
 *      `jobs-logic.mergeJobEventPatch` 合并，**MERGE_KEEP 八键不被扁平心跳抹掉**）；
 *   2. `applyChildToParent`：子任务的事件写进父任务 `result.groups` 里对应那一步
 *      （旧版 `app.js:applyChildToPipeline`）——父卡不重建、抽屉不折起；
 *   3. `applyPipelineProgress`：`task_mode.progress` 只带 `project_id` + `module`
 *      + `status` + `message`，按这两个键找到那一步就地改。
 *
 * 折叠去重、Tab 过滤、徽章、步骤动作全部走 `jobs-logic.ts`，这里不重写第二份。
 */
import type { JobRow } from "../jobs-logic";
import { findPipelineParentId, isTerminalJobStatus, mergeJobEventPatch } from "../jobs-logic";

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

/** `task_mode.progress` 的载荷（八个字段，顺序与后端 `_progress()` 一致）。 */
export interface PipelineProgressPayload {
  project_id: string;
  mode_id: string;
  module: string;
  label: string;
  index: number;
  total: number;
  status: string;
  message: string;
}

/** 一条任务补丁并进列表；新任务插到最前（与后端「最近的在前」一致）。 */
export function upsertJob(rows: readonly JobRow[], patch: JobRow | null | undefined): JobRow[] {
  const next = Array.isArray(rows) ? rows.slice() : [];
  if (!patch || !patch.id) return next;
  const index = next.findIndex((row) => String(row?.id ?? "") === String(patch.id));
  if (index < 0) return [patch, ...next];
  // 终态是单调的：迟到的进度心跳（running）不能把已 succeeded/failed/canceled 的行翻回去。
  if (isStaleJobStatusPatch(next[index], patch)) return next;
  next[index] = mergeJobEventPatch(next[index], patch) ?? patch;
  return next;
}

/** True when a patch would demote an already-terminal row back to an active status. */
export function isStaleJobStatusPatch(prev: JobRow | undefined, patch: JobRow | null | undefined): boolean {
  if (!prev || !patch) return false;
  const before = String(prev.status ?? "");
  const after = String(patch.status ?? "");
  if (!before || !after || before === after) return false;
  return isTerminalJobStatus(before) && !isTerminalJobStatus(after);
}

/** 事件载荷 → 一条任务补丁（三种事件形状都收）。 */
export function eventPatch(name: string, payload: Record<string, unknown>): JobRow | null {
  if (name === "job.created") {
    const job = asRecord(payload.job);
    return job.id ? (job as unknown as JobRow) : null;
  }
  if (name === "job.finished") {
    // 收尾事件同时带扁平字段与重读回来的整行快照；整行更权威，覆盖在后面。
    const base: Record<string, unknown> = { ...payload };
    const job = asRecord(payload.job);
    if (Object.keys(job).length) Object.assign(base, job);
    return base.id ? (base as unknown as JobRow) : null;
  }
  return payload.id ? (payload as unknown as JobRow) : null;
}

/** 把父任务 `result.groups` 里每一步过一遍 `mutate`；命中才返回新行。 */
function patchParentSteps(
  row: JobRow,
  mutate: (step: Record<string, unknown>) => Record<string, unknown> | null,
): JobRow | null {
  const result = asRecord(row.result);
  const groups = Array.isArray(result.groups) ? (result.groups as unknown[]) : [];
  if (!groups.length) return null;
  let hit = false;
  const nextGroups = groups.map((groupRaw) => {
    const group = asRecord(groupRaw);
    const steps = Array.isArray(group.steps) ? (group.steps as unknown[]) : [];
    return {
      ...group,
      steps: steps.map((stepRaw) => {
        const step = asRecord(stepRaw);
        const next = mutate(step);
        if (!next) return step;
        hit = true;
        return next;
      }),
    };
  });
  if (!hit) return null;
  return { ...row, result: { ...result, groups: nextGroups } };
}

/** 子任务事件写进父卡对应步骤（`job_id` 对得上才算命中）。 */
export function applyChildToParent(rows: readonly JobRow[], child: JobRow | null | undefined): JobRow[] {
  const list = Array.isArray(rows) ? rows : [];
  if (!child || !child.id) return list.slice();
  const parentId = findPipelineParentId(list, String(child.id));
  if (!parentId) return list.slice();
  return list.map((row) => {
    if (String(row?.id ?? "") !== parentId) return row;
    const next = patchParentSteps(row, (step) => {
      if (String(step.job_id ?? "") !== String(child.id)) return null;
      const failed = String(child.status ?? "") === "failed";
      // 批次步骤（batch_total > 1）由父任务 job.updated 聚合进度权威驱动；
      // 单个子任务心跳不覆盖 step.progress / step.status / step.stage。
      if (Number(step.batch_total) > 1) {
        if (failed && child.error_message && !step.error_message) {
          return { ...step, error_message: child.error_message };
        }
        return null;
      }
      return {
        ...step,
        status: child.status ?? step.status,
        progress: typeof child.progress === "number" ? child.progress : step.progress,
        stage: child.stage || step.stage,
        error_message: failed ? child.error_message || step.error_message || "" : step.error_message,
      };
    });
    return next ?? row;
  });
}

/** 流水线单步进度（`task_mode.progress`）就地写进对应步骤。 */
export function applyPipelineProgress(
  rows: readonly JobRow[],
  payload: PipelineProgressPayload | null | undefined,
): JobRow[] {
  const list = Array.isArray(rows) ? rows : [];
  if (!payload) return list.slice();
  const projectId = String(payload.project_id ?? "");
  const moduleId = String(payload.module ?? "");
  if (!moduleId) return list.slice();
  return list.map((row) => {
    const next = patchParentSteps(row, (step) => {
      if (String(step.module ?? "") !== moduleId) return null;
      if (projectId && String(step.project_id ?? "") !== projectId) return null;
      return {
        ...step,
        status: payload.status || step.status,
        stage: payload.message || step.stage,
        label: payload.label || step.label,
        step_index: payload.index || step.step_index,
        step_total: payload.total || step.step_total,
      };
    });
    return next ?? row;
  });
}

/** 从本地列表中立即移除已删除的任务行（响应 `job.deleted` 事件与删/清 RPC 返回）。 */
export function removeDeletedJobs(
  rows: readonly JobRow[],
  ids: readonly unknown[] | null | undefined,
): JobRow[] {
  const list = Array.isArray(rows) ? rows : [];
  if (!Array.isArray(ids) || !ids.length) return list.slice();
  const drop = new Set(ids.map((item) => String(item ?? "").trim()).filter(Boolean));
  if (!drop.size) return list.slice();
  return list.filter((row) => !drop.has(String(row?.id ?? "")));
}

/** Full-list reconcile: never let a late snapshot demote a terminal row back to active. */
export function mergeLoadedJobs(prev: readonly JobRow[], loaded: readonly JobRow[]): JobRow[] {
  const byId = new Map(prev.map((row) => [String(row?.id ?? ""), row] as const));
  return loaded.map((row) => {
    const old = byId.get(String(row?.id ?? ""));
    return old && isStaleJobStatusPatch(old, row) ? old : row;
  });
}
