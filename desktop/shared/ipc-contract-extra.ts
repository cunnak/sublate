/**
 * ipc-contract-extra.ts —— Batch B2a additive IPC types extracted from
 * ipc-contract.ts to keep ipc-contract.ts within the file-size ratchet.
 */

export type JobClearScope = "terminal" | "failed_canceled" | "succeeded";

export interface JobDeleteResult {
  deleted: string[];
  count: number;
}

export interface WbRpcMethodMapExtra {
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
}
