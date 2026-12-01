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
      const record = body.job ?? body;
      const id = pickString(asRecord(record).id, asRecord(record).job_id, body.id);
      const previous = id ? this.jobs.get(id) : undefined;
      const job = snapshotFromJobRecord(record, previous);
      if (job) this.jobs.set(job.id, job);
      return;
    }
    if (name === "job.updated") {
      const id = pickString(body.id, body.job_id);
      if (!id) return;
      const previous = this.jobs.get(id);
      const next: JobSnapshot = {
        id,
        status: normalizeJobStatus(body.status ?? previous?.status ?? "running"),
        progress: body.progress === undefined || body.progress === null ? previous?.progress ?? 0 : clampProgress(body.progress),
        type: previous?.type ?? pickString(body.type),
        projectId: previous?.projectId ?? pickString(body.project_id),
        title: previous?.title ?? pickString(body.target_title, body.title, body.type, id),
      };
      this.jobs.set(id, next);
    }
  }

  /** 启动时从 job.list / app.bootstrap 的既有任务回填，避免看不到已在跑的任务。 */
  hydrate(value: unknown): void {
    const body = asRecord(value);
    const list = Array.isArray(value) ? value : Array.isArray(body.jobs) ? body.jobs : [];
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
