/**
 * M2-3 / M2-4 / M2-5 的纯逻辑层：
 *  - 汇总 job.created / job.updated / job.finished 成任务栏进度与失败优先状态；
 *  - 判定后台完成/失败时的 flashFrame / Toast / 三档提示音；
 *  - 判定是否存在需要 powerSaveBlocker 的重任务。
 *
 * 这里不接触 Electron，便于 QA 用假对象做单元测试。
 */

export type JobStatus = "queued" | "running" | "paused" | "succeeded" | "failed" | "canceled" | string;

export interface JobSnapshot {
  id: string;
  status: JobStatus;
  progress: number;
  type: string;
  projectId: string;
  title: string;
  pipelineId?: string;
}

export type TaskbarMode = "none" | "normal" | "paused" | "error";

export interface TaskbarState {
  mode: TaskbarMode;
  progress: number;
}

export type SoundMode = "all" | "background" | "muted";

export const TERMINAL_JOB_STATUSES = new Set(["succeeded", "failed", "canceled"]);

export function normalizeJobStatus(value: unknown): JobStatus {
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw === "success" || raw === "done" || raw === "complete" || raw === "completed") return "succeeded";
  if (raw === "error") return "failed";
  if (raw === "cancelled") return "canceled";
  return raw || "queued";
}

export function isActiveJobStatus(status: JobStatus): boolean {
  return status === "queued" || status === "running" || status === "paused";
}

/** 只有真正会占用 CPU/网络的状态才阻止系统睡眠；paused 不阻止。 */
export function isSleepBlockingJobStatus(status: JobStatus): boolean {
  return status === "queued" || status === "running";
}

/** 需要阻止系统休眠的重任务：转录 / 下载 / 导出 / 合并 / 总结 / 字幕优化 / 流水线。 */
export function isHeavyJobType(type: string): boolean {
  const name = String(type || "").toLowerCase();
  if (!name) return false;
  return (
    name.startsWith("transcribe") ||
    name.includes("download") ||
    name.includes("export") ||
    name.startsWith("merge") ||
    name === "summary.run" ||
    name === "summary.collection" ||
    name === "subtitle.optimize" ||
    name === "subtitle.translate" ||
    name === "clip.focus" ||
    name === "clip.deliver" ||
    name === "pipeline.run"
  );
}

function clampProgress(value: unknown): number {
  const number = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Math.max(0, Math.min(1, number));
}

function averageProgress(jobs: JobSnapshot[]): number {
  if (!jobs.length) return 0;
  const total = jobs.reduce((sum, job) => sum + clampProgress(job.progress), 0);
  return Math.round((total / jobs.length) * 1000) / 1000;
}

/**
 * 多任务聚合：
 *   1. 任一失败 -> error（失败优先）；
 *   2. 任一暂停 -> paused；
 *   3. 有 queued/running -> normal，进度取活跃任务平均；
 *   4. 无活跃任务 -> none / -1（清除）。
 */
export function aggregateTaskbarState(jobs: Iterable<JobSnapshot>): TaskbarState {
  const list = Array.from(jobs);
  const active = list.filter((job) => isActiveJobStatus(job.status));
  if (list.some((job) => job.status === "failed")) {
    return { mode: "error", progress: active.length ? averageProgress(active) : 1 };
  }
  if (list.some((job) => job.status === "paused")) {
    return { mode: "paused", progress: averageProgress(active.filter((job) => job.status === "paused")) };
  }
  if (active.length) {
    return { mode: "normal", progress: averageProgress(active) };
  }
  return { mode: "none", progress: -1 };
}

export function hasHeavyActiveJob(jobs: Iterable<JobSnapshot>): boolean {
  for (const job of jobs) {
    if (isSleepBlockingJobStatus(job.status) && isHeavyJobType(job.type)) return true;
  }
  return false;
}

export function shouldFlashFrame(status: JobStatus, isFocused: boolean): boolean {
  return !isFocused && (status === "succeeded" || status === "failed");
}

export function shouldShowJobNotification(status: JobStatus, isFocused: boolean): boolean {
  return !isFocused && (status === "succeeded" || status === "failed");
}

/** 三档提示音：all 全部提醒；background 仅后台；muted 静音。 */
export function shouldPlaySound(mode: SoundMode, isFocused: boolean): boolean {
  if (mode === "muted") return false;
  if (mode === "background") return !isFocused;
  return true;
}

/** 取消不是成功：只有 succeeded / failed 才允许响提示音。 */
export function shouldPlayJobSound(mode: SoundMode, isFocused: boolean, status: JobStatus): boolean {
  return (status === "succeeded" || status === "failed") && shouldPlaySound(mode, isFocused);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function pickString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** Pipeline child jobs (non-null pipelineId and type !== "pipeline.run") stay silent. */
export function isPipelineChildJob(
  job: Pick<JobSnapshot, "pipelineId" | "type"> | null | undefined,
): boolean {
  if (!job) return false;
  return Boolean(String(job.pipelineId ?? "").trim()) && job.type !== "pipeline.run";
}

export function snapshotFromJobRecord(value: unknown, previous?: JobSnapshot): JobSnapshot | null {
  const job = asRecord(value);
  const id = pickString(job.id, job.job_id);
  if (!id) return null;
  const payload = asRecord(job.payload);
  const type = pickString(job.type, job.job_type) || previous?.type || "";
  const explicitTitle = pickString(
    job.target_title,
    job.project_title,
    payload.title,
    payload.collection_title,
    payload.name,
    job.title,
  );
  const title = explicitTitle || previous?.title || type || id;
  return {
    id,
    status: normalizeJobStatus(job.status),
    progress: clampProgress(job.progress),
    type,
    projectId: pickString(job.project_id, payload.project_id) || previous?.projectId || "",
    title,
    pipelineId: pickString(job.pipeline_id, job.pipelineId, payload.pipeline_id) || previous?.pipelineId || "",
  };
}

/** 状态机：只吃事件，不碰窗口，方便测试用同一序列回放。 */
export class JobActivityTracker {
  private jobs = new Map<string, JobSnapshot>();

  handleEvent(name: string, payload: unknown): void {
    const body = asRecord(payload);
    if (name === "job.created") {
      // A new batch starts: stale terminal rows from the previous run must not
      // keep the taskbar red or block the new aggregation.
      this.pruneTerminal();
      const job = snapshotFromJobRecord(body.job ?? body);
      if (job) this.jobs.set(job.id, job);
      return;
    }
    if (name === "job.finished") {
      // Pipeline terminal payloads can omit the full job row. Keep the last
      // known title/type/project so the completion Toast can still identify
      // the task and route clicks back to its project.
      const record = asRecord(body.job ?? body);
      const merged: Record<string, unknown> = { ...record };
      if (!pickString(merged.pipeline_id, merged.pipelineId)) merged.pipeline_id = body.pipeline_id;
      if (!pickString(merged.type)) merged.type = body.type;
      if (!pickString(merged.project_id)) merged.project_id = body.project_id;
      const id = pickString(merged.id, merged.job_id, body.id);
      const previous = id ? this.jobs.get(id) : undefined;
      const job = snapshotFromJobRecord(merged, previous);
      if (job) this.jobs.set(job.id, job);
      return;
    }
    if (name === "job.updated") {
      const nestedJob = asRecord(body.job);
      const nestedPayload = asRecord(nestedJob.payload);
      const id = pickString(body.id, body.job_id, nestedJob.id);
      if (!id) return;
      const previous = this.jobs.get(id);
      const next: JobSnapshot = {
        id,
        status: normalizeJobStatus(body.status ?? nestedJob.status ?? previous?.status ?? "running"),
        progress: body.progress === undefined || body.progress === null ? previous?.progress ?? 0 : clampProgress(body.progress),
        type: pickString(previous?.type, body.type, nestedJob.type),
        projectId: pickString(previous?.projectId, body.project_id, nestedJob.project_id, nestedPayload.project_id),
        title: previous?.title ?? pickString(body.target_title, body.title, body.type, id),
        pipelineId:
          pickString(
            body.pipeline_id,
            body.pipelineId,
            nestedJob.pipeline_id,
            nestedPayload.pipeline_id,
          ) ||
          previous?.pipelineId ||
          "",
      };
      this.jobs.set(id, next);
    }
  }

  /** 启动时从 job.list / app.bootstrap 的既有任务回填，避免看不到已在跑的任务。 */
  hydrate(value: unknown): void {
    const body = asRecord(value);
    const list = Array.isArray(value)
      ? value
      : Array.isArray(body.jobs)
        ? body.jobs
        : Array.isArray(body.items)
          ? body.items
          : [];
    for (const item of list) {
      const job = snapshotFromJobRecord(item);
      // Only live rows matter on startup; job.list is a history feed and old
      // failures must not leave the taskbar stuck in error mode.
      if (job && isActiveJobStatus(job.status)) this.jobs.set(job.id, job);
    }
  }

  private pruneTerminal(): void {
    for (const [id, job] of this.jobs) {
      if (TERMINAL_JOB_STATUSES.has(job.status)) this.jobs.delete(id);
    }
  }

  upsert(snapshot: JobSnapshot): void {
    this.jobs.set(snapshot.id, snapshot);
  }

  get(id: string): JobSnapshot | undefined {
    return this.jobs.get(id);
  }

  list(): JobSnapshot[] {
    return Array.from(this.jobs.values());
  }

  aggregate(): TaskbarState {
    return aggregateTaskbarState(this.jobs.values());
  }

  hasHeavyActive(): boolean {
    return hasHeavyActiveJob(this.jobs.values());
  }

  clear(): void {
    this.jobs.clear();
  }
}

export interface WaitingReviewAlert {
  pipelineId: string;
  projectId: string;
  projectTitle: string;
  pendingCount: number;
}

function reviewKey(item: Record<string, unknown>): string {
  const rid = pickString(item.review_id, item.reviewId);
  if (rid) return rid;
  const pid = pickString(item.project_id, item.projectId);
  return pid ? "project:" + pid : "";
}

function reviewAlertFromItem(item: Record<string, unknown>, pipelineId: string, pendingCount: number): WaitingReviewAlert {
  return {
    pipelineId,
    projectId: pickString(item.project_id, item.projectId),
    projectTitle: pickString(item.project_title, item.title),
    pendingCount: Math.max(1, pendingCount),
  };
}

/**
 * Edge detector for pipeline waiting_review notifications:
 * fires only on first entry into waiting_review or when new review items appear.
 * Subsequent job.updated progress refreshes with the same review set stay silent.
 */
export class WaitingReviewAlertTracker {
  private readonly active = new Map<string, Set<string>>();

  observeJobUpdated(payload: unknown): WaitingReviewAlert | null {
    const body = asRecord(payload);
    const bodyType = pickString(body.type, asRecord(body.job).type);
    if (bodyType && bodyType !== "pipeline.run") return null;
    const result = body.result && typeof body.result === "object" ? asRecord(body.result) : null;
    const id = pickString(body.id, body.job_id, result?.pipeline_id);
    if (!id) return null;
    const status = normalizeJobStatus(body.status);
    const waiting = result?.waiting_review === true || status === "waiting_review";
    if (!waiting) {
      if (result && "waiting_review" in result) this.active.delete(id);
      if (status === "succeeded" || status === "failed" || status === "canceled") this.active.delete(id);
      return null;
    }
    const rawItems = result && Array.isArray(result.pending_reviews) ? result.pending_reviews : [];
    const items = rawItems.map(asRecord);
    const keys = items.length
      ? items.map((item, index) => reviewKey(item) || "item:" + index)
      : ["__pending__"];
    const prev = this.active.get(id);
    this.active.set(id, new Set(keys));
    const freshKeys = prev ? keys.filter((key) => !prev.has(key)) : keys;
    if (prev && freshKeys.length === 0) return null;
    const chosen =
      items.find((item, index) => freshKeys.includes(reviewKey(item) || "item:" + index)) ??
      items[0] ??
      {};
    const alert = reviewAlertFromItem(chosen, id, items.length);
    if (!alert.projectId) {
      alert.projectId = pickString(body.project_id);
    }
    if (!alert.projectTitle) {
      alert.projectTitle = pickString(body.project_title, body.target_title);
    }
    return alert;
  }

  observeTaskModeWaitingReview(payload: unknown): WaitingReviewAlert | null {
    const body = asRecord(payload);
    const item = body.pending && typeof body.pending === "object" ? asRecord(body.pending) : body;
    const pipelineId = pickString(item.pipeline_id);
    const key = reviewKey(item);
    if (!pipelineId || !key) return null;
    const prev = this.active.get(pipelineId);
    if (prev && prev.has(key)) return null;
    const next = new Set(prev ?? []);
    next.add(key);
    this.active.set(pipelineId, next);
    return reviewAlertFromItem(item, pipelineId, next.size);
  }

  /** Record already-waiting pipelines from job.list at startup without firing alerts. */
  seedFromJobs(value: unknown): void {
    const body = asRecord(value);
    const list = Array.isArray(value)
      ? value
      : Array.isArray(body.jobs)
        ? body.jobs
        : Array.isArray(body.items)
          ? body.items
          : [];
    for (const raw of list) {
      const row = asRecord(raw);
      if (pickString(row.type) !== "pipeline.run") continue;
      const result = asRecord(row.result);
      if (result.waiting_review !== true) continue;
      const id = pickString(row.id, row.job_id);
      if (!id) continue;
      const rawItems = Array.isArray(result.pending_reviews) ? result.pending_reviews : [];
      const keys = rawItems.map((item, index) => reviewKey(asRecord(item)) || "item:" + index);
      this.active.set(id, new Set(keys.length ? keys : ["__pending__"]));
    }
  }

  clear(pipelineId: string): void {
    if (pipelineId) this.active.delete(pipelineId);
  }
}
