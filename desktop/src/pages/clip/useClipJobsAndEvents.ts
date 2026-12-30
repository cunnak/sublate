/**
 * useClipJobsAndEvents.ts —— 切片台任务接管/轮询、导出列表、焦点轨迹、待审列表与桥事件同步。
 */
import { useCallback, useEffect, useState, type MutableRefObject } from "react";

import type { PendingClipReviewItem } from "../../../shared/ipc-contract";
import { t } from "../../i18n";
import { localizeJobError } from "../../i18n/semantics";
import { callRawRpc, callRpc } from "../../system/rpc";
import { asRecord, asRows, pickString, type Obj } from "../business-shared";
import {
  toClipExportRows,
  toClipFocusState,
  type ClipExportRow,
  type ClipFocusState,
} from "./clip-logic";
import type { ChapterGranularity } from "./clip-longform-actions";
import { EMPTY_FOCUS, WATCHED_JOB_TYPES } from "./clip-page-helpers";

/** job.get 对已删除的 job 抛 NOT_FOUND：这类 id 要从 watchedJobs 里摘掉，不能永远占着轮询。 */
function isNotFoundError(caught: unknown): boolean {
  if (!caught || typeof caught !== "object") return false;
  const code = String((caught as { code?: unknown }).code ?? "").toUpperCase();
  if (code === "NOT_FOUND") return true;
  return String((caught as { message?: unknown }).message ?? "").includes("[NOT_FOUND]");
}

interface UseClipJobsAndEventsInput {
  projectId: string;
  projectIdRef: MutableRefObject<string>;
  reloadCandidates: () => void;
  setError: (err: string) => void;
}

export function useClipJobsAndEvents({
  projectId,
  projectIdRef,
  reloadCandidates,
  setError,
}: UseClipJobsAndEventsInput) {
  const [defaultGranularity, setDefaultGranularity] = useState<ChapterGranularity>("natural");
  const [mediaReady, setMediaReady] = useState<boolean>(false);
  const [exportsTick, setExportsTick] = useState<number>(0);
  const [exportRows, setExportRows] = useState<ClipExportRow[]>([]);
  const [exportsLoading, setExportsLoading] = useState<boolean>(false);
  const [watchedJobs, setWatchedJobs] = useState<Array<{ id: string; type: string }>>([]);
  const [focusState, setFocusState] = useState<ClipFocusState>(EMPTY_FOCUS);
  const [pendingReviews, setPendingReviews] = useState<PendingClipReviewItem[]>([]);

  const reloadPendingReviews = useCallback(async (): Promise<void> => {
    try {
      const res = await callRpc("task_mode.pending_reviews");
      if (Array.isArray(res?.items)) setPendingReviews(res.items);
    } catch {
      // 异常静默保留旧值，避免老后端或未连桥时报错。
    }
  }, []);

  useEffect(() => {
    void reloadPendingReviews();
  }, [projectId, reloadPendingReviews]);

  const reloadExports = useCallback((): void => { setExportsTick((value) => value + 1); }, []);
  const watchJob = useCallback((id: string, type: string): void => {
    if (!id) return;
    setWatchedJobs((prev) => (prev.some((job) => job.id === id) ? prev : [...prev, { id, type }]));
  }, []);

  const reloadFocus = useCallback(async (): Promise<void> => {
    const ownerProjectId = projectIdRef.current;
    if (!ownerProjectId) return;
    try {
      const raw = asRecord(await callRawRpc("clip.focus", { project_id: ownerProjectId }));
      if (projectIdRef.current !== ownerProjectId) return;
      setFocusState(toClipFocusState(raw));
    } catch {
      // 轨迹读不到就保持上一份：一次读取失败不该把界面上的轨迹清空。
    }
  }, [projectIdRef]);

  const applyGranularity = useCallback((settings: Obj): void => {
    const value = pickString(asRecord(settings.clip), ["chapter_granularity"]);
    if (value === "compact" || value === "long" || value === "natural") setDefaultGranularity(value);
  }, []);

  const syncGranularity = useCallback(async (): Promise<void> => {
    try {
      applyGranularity(asRecord(await callRawRpc("app.settings.get")));
    } catch {
      // 读不到设置就保持现值。
    }
  }, [applyGranularity]);

  useEffect(() => {
    void syncGranularity();
  }, [syncGranularity]);

  const onJobSettled = useCallback((
    jobId: string,
    jobType: string,
    status: string,
    errorInfo: { message: string; code?: string; msgCode?: string },
  ): void => {
    const localized = localizeJobError({ code: errorInfo.code, message: errorInfo.message, msgCode: errorInfo.msgCode });
    if (status === "failed") setError(t("clip.job.failed", { message: localized || errorInfo.message || "—" }));
    else if (status === "canceled") setError(t("clip.job.canceled", { id: jobId }));
    reloadCandidates();
    reloadExports();
    if (jobType === "clip.focus") void reloadFocus();
  }, [reloadCandidates, reloadExports, reloadFocus, setError]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await callRawRpc("app.info", {});
        if (!cancelled) setMediaReady(true);
      } catch {
        if (!cancelled) setMediaReady(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const hasProject = Boolean(projectId);
    if (!hasProject) { setFocusState(EMPTY_FOCUS); return; }
    void reloadFocus();
  }, [projectId, reloadFocus]);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    setExportsLoading(true);
    void callRawRpc("clip.exports", { project_id: projectId })
      .then((raw) => { if (!cancelled) setExportRows(toClipExportRows(asRecord(raw).exports)); })
      .catch(() => { if (!cancelled) setExportRows([]); })
      .finally(() => { if (!cancelled) setExportsLoading(false); });
    return () => { cancelled = true; };
  }, [projectId, exportsTick]);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    void (async () => {
      try {
        const raw = await callRawRpc("job.list", {});
        const rows = Array.isArray(raw) ? asRows(raw) : asRows(asRecord(raw).jobs);
        const active = rows
          .map((row) => ({
            id: pickString(row, ["id"]),
            type: pickString(row, ["type"]),
            status: pickString(row, ["status"]),
            project: pickString(row, ["project_id"]),
          }))
          .filter((row) => (
            Boolean(row.id)
            && WATCHED_JOB_TYPES.indexOf(row.type) >= 0
            && (row.status === "queued" || row.status === "running")
            && (!row.project || row.project === projectId)
          ));
        if (!cancelled) setWatchedJobs(active.map((row) => ({ id: row.id, type: row.type })));
      } catch {
        // 列表拉不到就靠 job.finished 事件兜底。
      }
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  useEffect(() => {
    if (watchedJobs.length === 0) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void (async () => {
        for (const job of watchedJobs) {
          if (cancelled) return;
          try {
            const raw = asRecord(await callRawRpc("job.get", { id: job.id }));
            const status = pickString(raw, ["status"]);
            if (status !== "succeeded" && status !== "failed" && status !== "canceled") continue;
            setWatchedJobs((prev) => prev.filter((item) => item.id !== job.id));
            onJobSettled(job.id, job.type, status, {
              message: pickString(raw, ["error_message"]),
              code: pickString(raw, ["error_code"]),
              msgCode: pickString(raw, ["msg_code"]),
            });
          } catch (caught) {
            // 单次轮询失败不弹错：下一拍再试。NOT_FOUND 的 id 已经不在库里了，直接摘掉。
            if (isNotFoundError(caught)) setWatchedJobs((prev) => prev.filter((item) => item.id !== job.id));
          }
        }
      })();
    }, 1500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [watchedJobs, onJobSettled]);

  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge || typeof bridge.onEvent !== "function") return;
    const off = bridge.onEvent((event) => {
      if (event.name === "job.deleted") {
        const deleted = asRecord(event.payload).ids;
        if (Array.isArray(deleted)) setWatchedJobs((prev) => prev.filter((job) => !deleted.includes(job.id)));
        return;
      }
      if (event.name === "app.settings") {
        applyGranularity(asRecord(asRecord(event.payload).settings));
        return;
      }
      if (event.name === "config.changed") {
        void syncGranularity();
        return;
      }
      if (event.name === "task_mode.pending_reviews") {
        const data = asRecord(event.payload);
        if (Array.isArray(data.items)) {
          setPendingReviews(data.items as unknown as PendingClipReviewItem[]);
        } else {
          void reloadPendingReviews();
        }
        return;
      }
      if (event.name === "task_mode.waiting_review") {
        const data = asRecord(event.payload);
        const pending = data.pending as PendingClipReviewItem | undefined;
        if (pending && typeof pending.review_id === "string" && pending.review_id) {
          setPendingReviews((prev) => {
            const filtered = prev.filter((item) => item.review_id !== pending.review_id);
            return [pending, ...filtered];
          });
          if (pending.project_id === projectIdRef.current) reloadCandidates();
        } else {
          void reloadPendingReviews();
        }
        return;
      }
      if (event.name === "clip.updated") {
        const updated = asRecord(event.payload);
        const updatedProject = pickString(updated, ["project_id"]);
        if (updatedProject && updatedProject !== projectIdRef.current) return;
        reloadCandidates();
        reloadExports();
        void reloadFocus();
        return;
      }
      if (event.name !== "job.finished") return;
      const finished = asRecord(event.payload);
      const jobRow = asRecord(finished.job);
      const jobType = pickString(jobRow, ["type"]);
      const jobProject = pickString(jobRow, ["project_id"]);
      const jobId = pickString(finished, ["id"]) || pickString(jobRow, ["id"]);
      if (jobProject && jobProject !== projectIdRef.current) return;
      if (WATCHED_JOB_TYPES.indexOf(jobType) < 0) return;
      setWatchedJobs((prev) => prev.filter((item) => item.id !== jobId));
      onJobSettled(jobId, jobType, pickString(finished, ["status"]), {
        message: pickString(finished, ["error_message"]),
        code: pickString(finished, ["error_code"]),
        msgCode: pickString(finished, ["msg_code"]),
      });
    });
    return () => { off(); };
  }, [reloadCandidates, reloadExports, reloadFocus, onJobSettled, applyGranularity, syncGranularity, reloadPendingReviews, projectIdRef]);

  return {
    defaultGranularity,
    mediaReady,
    exportRows,
    setExportRows,
    exportsLoading,
    watchedJobs,
    focusState,
    pendingReviews,
    setPendingReviews,
    watchJob,
    reloadExports,
    reloadFocus,
  };
}
