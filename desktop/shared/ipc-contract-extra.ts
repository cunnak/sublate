/**
 * ipc-contract-extra.ts —— Batch B2a additive IPC types extracted from
 * ipc-contract.ts to keep ipc-contract.ts within the file-size ratchet.
 */
import type { JsonObject, UpdaterState } from "./ipc-contract";

export type JobClearScope = "terminal" | "failed_canceled" | "succeeded";

export interface JobDeleteResult {
  deleted: string[];
  count: number;
}

export interface WbRpcMethodMapExtra {
  /** 旧前端兼容的搬家提示（恒为空态）；无参数。 */
  "app.migration_notice": { params: undefined; result: { notice: JsonObject | null; dismissed: boolean } };
  "app.migration_notice.dismiss": { params: undefined; result: { notice: JsonObject | null; dismissed: boolean } };
  /** 持久化左侧导航栏折叠状态。 */
  "app.rail.set": { params: { collapsed: boolean }; result: { collapsed: boolean } };
  /** 按 id 删除素材库记录（只删记录不删磁盘）。 */
  "library.delete": { params: { id: string }; result: { id: string; removed: boolean } };
  /** 取消一条转录任务。 */
  "transcribe.cancel": { params: { id: string }; result: JsonObject };
  /** Delete a single terminal job (and its child rows for pipeline.run). */
  "job.delete": { params: { id: string }; result: JobDeleteResult };
  /** Bulk-clear finished jobs by terminal scope; active jobs are never deleted. */
  "job.clear": { params?: { scope?: JobClearScope }; result: JobDeleteResult };
  /** Force-rerun an executable single pipeline step without auto-resuming downstream. */
  "task_mode.step.rerun": {
    params: { pipeline_id: string; project_id?: string; module: string };
    result: Record<string, unknown>;
  };
}

export interface WbEventMapExtra {
  /** Broadcast after job.delete / job.clear removes records from storage. */
  "job.deleted": { ids: string[] };
  /** BBDown 等下载后端探测结果变化（装好/换路径后）。 */
  "download.backends.changed": { found: boolean; version: string; path: string };
  /** Electron 主进程更新器状态快照广播。 */
  "updater.state": UpdaterState;
}
