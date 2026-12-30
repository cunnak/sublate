/**
 * use-panel-activity.ts —— 三大全局面板的实时活动计数（Batch C · C1）。
 * ---------------------------------------------------------------------------
 * 右侧图标轨与底栏状态组共用这一份读数，避免两处各拉一遍却显示不同数字。
 *
 * 三条数据通道：
 *   - `job.list` + `job.*` 桥事件            → 运行中 / 失败任务数
 *   - `export.queue.list` + `export.queue.updated` → 排队或运行中的导出数
 *   - `useHistory()`（前端历史栈）           → 可撤销的历史命令条数
 *
 * 只读：这里不发任何写操作，也不改面板形态。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { callRawRpc, exportQueueRpc, hasDesktopBridge } from "../system/rpc";
import { useHistory } from "../history/store";
import { collectFoldedChildIds, isHiddenSingleBatch, toJobRows } from "./jobs-logic";

/** 任务/队列里算「活跃」的状态；其余一律当终态。 */
const ACTIVE_STATUSES = new Set(["queued", "pending", "running", "paused"]);

export interface PanelActivity {
  /** 运行中（含排队 / 暂停）的任务数。 */
  jobsRunning: number;
  /** 失败终态的任务数。 */
  jobsFailed: number;
  /** 历史栈里的命令条数。 */
  historyCount: number;
  /** 排队或运行中的导出条目数。 */
  exportActive: number;
}

function pickString(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

function rowsOf(raw: unknown): Record<string, unknown>[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown })?.items)
      ? ((raw as { items: unknown[] }).items ?? [])
      : Array.isArray((raw as { jobs?: unknown })?.jobs)
        ? ((raw as { jobs: unknown[] }).jobs ?? [])
        : [];
  return list.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

function countJobs(rows: Record<string, unknown>[]): { running: number; failed: number } {
  const jobRows = toJobRows(rows);
  const folded = collectFoldedChildIds(jobRows);
  let running = 0;
  let failed = 0;
  for (const job of jobRows) {
    if (folded[job.id]) continue;
    if (isHiddenSingleBatch(job)) continue;
    const status = pickString(job as unknown as Record<string, unknown>, ["status", "state"]).toLowerCase();
    if (ACTIVE_STATUSES.has(status)) running += 1;
    else if (status === "failed" || status === "error") failed += 1;
  }
  return { running, failed };
}

function countExports(rows: Record<string, unknown>[]): number {
  let active = 0;
  for (const row of rows) {
    const status = pickString(row, ["status", "state"]).toLowerCase();
    if (ACTIVE_STATUSES.has(status)) active += 1;
  }
  return active;
}

export function usePanelActivity(): PanelActivity {
  const history = useHistory();
  const [jobCounts, setJobCounts] = useState<{ running: number; failed: number }>({ running: 0, failed: 0 });
  const [exportActive, setExportActive] = useState<number>(0);
  const jobReloadTimer = useRef<number | null>(null);
  const jobsSeqRef = useRef(0);

  const loadJobs = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    const seq = ++jobsSeqRef.current;
    try {
      const counts = countJobs(rowsOf(await callRawRpc("job.list")));
      if (seq === jobsSeqRef.current) setJobCounts(counts);
    } catch {
      // 读不到就保持上一次快照：一次失败不该把角标清零。
    }
  }, []);

  const loadExports = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
      setExportActive(countExports(rowsOf(await exportQueueRpc.list())));
    } catch {
      // 同上：保持上一份读数。
    }
  }, []);

  useEffect(() => {
    void loadJobs();
    void loadExports();
  }, [loadJobs, loadExports]);

  /** job.* / export.queue.updated 都是桥事件；payload 直接就是最新一行的投影。 */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge || typeof bridge.onEvent !== "function") return undefined;
    const off = bridge.onEvent((event) => {
      const name = String(event.name);
      if (name.startsWith("job.")) {
        if (jobReloadTimer.current !== null) window.clearTimeout(jobReloadTimer.current);
        jobReloadTimer.current = window.setTimeout(() => {
          jobReloadTimer.current = null;
          void loadJobs();
        }, 120);
        return;
      }
      if (name === "export.queue.updated") {
        setExportActive(countExports(rowsOf(event.payload)));
      }
    });
    return () => {
      if (typeof off === "function") off();
      if (jobReloadTimer.current !== null) {
        window.clearTimeout(jobReloadTimer.current);
        jobReloadTimer.current = null;
      }
    };
  }, [loadJobs]);

  return useMemo(
    () => ({
      jobsRunning: jobCounts.running,
      jobsFailed: jobCounts.failed,
      historyCount: history.entries.length,
      exportActive,
    }),
    [jobCounts, history.entries.length, exportActive],
  );
}
