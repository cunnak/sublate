/**
 * jobs-status.ts —— 任务状态分类、步骤动作与行图标判据（从 jobs-logic.ts 拆分）。
 * ---------------------------------------------------------------------------
 * 纯函数模块：不含界面文案、不含颜色、不 import React、不发 RPC。
 */
import type { JobRow, PipelineStepSlot } from "../jobs-logic";

const SUCCEEDED_STATUSES = new Set(["succeeded", "done", "completed", "success"]);
const ACTIVE_STATUSES = new Set(["running", "queued"]);
const FAILED_OR_CANCELED_STATUSES = new Set(["failed", "canceled"]);

/** 进行中状态（running / queued；waiting_merge 与 waiting_review 均挂在 running 下）。 */
export function isActiveJobStatus(status: string | null | undefined): boolean {
  return ACTIVE_STATUSES.has(String(status ?? ""));
}

/** 已成功终态家族（兼容历史别名 done / completed / success）。 */
export function isSucceededJobStatus(status: string | null | undefined): boolean {
  return SUCCEEDED_STATUSES.has(String(status ?? ""));
}

/** 全部终态（可删除 / 可清理）：成功、失败、已取消。进行中与排队中永不算终态。 */
export function isTerminalJobStatus(status: string | null | undefined): boolean {
  const s = String(status ?? "");
  return SUCCEEDED_STATUSES.has(s) || FAILED_OR_CANCELED_STATUSES.has(s);
}

/** 失败或已取消终态（供「仅清理失败与已取消」作用域与重试入口判断）。 */
export function isFailedOrCanceledJobStatus(status: string | null | undefined): boolean {
  return FAILED_OR_CANCELED_STATUSES.has(String(status ?? ""));
}

/** 步骤行可执行的操作语义 id。 */
export type StepAction = "merge" | "review" | "cancel" | "retry-step" | "rerun-step" | null;

/** 不支持单步强制重跑（task_mode.step.rerun）的手动门禁或批次模块。 */
export const NON_RERUNNABLE_STEP_MODULES = new Set([
  "clip.review",
  "merge.run",
  "download.batch",
]);

/** 判断无 job_id 的步骤是否具备调用 task_mode.step.rerun 的资格。 */
export function canForceRerunStep(step: PipelineStepSlot | null | undefined): boolean {
  if (!step) return false;
  const mod = String(step.module ?? "").trim();
  if (!mod || NON_RERUNNABLE_STEP_MODULES.has(mod)) return false;
  return Boolean(String(step.project_id ?? "").trim());
}

/**
 * 步骤行该给哪个操作按钮：
 *   - `waiting_merge` → `merge`
 *   - `waiting_review` → `review`
 *   - `running` / `queued` 且有 `job_id` → `cancel`
 *   - `failed` / `canceled` 且有 `job_id` → `retry-step`
 *   - `succeeded` 且有 `job_id` → `rerun-step`（走 `job.retry`）
 *   - `skipped` / `succeeded` 无 `job_id` 且模块可执行且有 `project_id` → `rerun-step`（走 `task_mode.step.rerun`）
 */
export function stepActionOf(step: PipelineStepSlot | null | undefined): StepAction {
  if (!step) return null;
  const status = String(step.status ?? "pending");
  if (status === "waiting_merge") return "merge";
  if (status === "waiting_review") return "review";
  const hasJob = Boolean(String(step.job_id ?? "").trim());
  if ((status === "running" || status === "queued") && hasJob) return "cancel";
  if ((status === "failed" || status === "canceled") && hasJob) return "retry-step";
  const mod = String(step.module ?? "").trim();
  if (status === "succeeded" && hasJob && mod && !NON_RERUNNABLE_STEP_MODULES.has(mod)) {
    return "rerun-step";
  }
  if ((status === "skipped" || status === "succeeded") && !hasJob && canForceRerunStep(step)) {
    return "rerun-step";
  }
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
 * 任务行左侧图标的语义分类。
 * 已完成给对勾而非静止刷新箭头。
 */
export type JobRowIconKind = "failed" | "running" | "done" | "other";

export function jobRowIconKind(status: string | null | undefined): JobRowIconKind {
  if (status === "failed") return "failed";
  if (isActiveJobStatus(status)) return "running";
  if (isSucceededJobStatus(status)) return "done";
  return "other";
}
