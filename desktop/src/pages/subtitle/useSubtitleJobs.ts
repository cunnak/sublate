/**
 * useSubtitleJobs.ts —— 字幕台异步复核任务（优化 / 翻译 / 断句 / 待审恢复 / 回滚）。
 */
import { useCallback, useState, type MutableRefObject } from "react";

import { t } from "../../i18n";
import { callRawRpc } from "../../system/rpc";
import { asRecord, pickNumber, pickString, type Obj } from "../business-shared";
import {
  OPTIMIZE_AFTER_KEYS,
  readCount,
  readReviewRows,
  readWarnings,
} from "./OptimizeReviewPanel";
import { readTranslateRows } from "./TranslateReviewPanel";
import { readSplitOutcome, type SplitOutcome } from "./SplitReviewPanel";
import { TERMINAL_JOB_STATUSES } from "./subtitle-page-helpers";

export interface OptimizeOutcomeState {
  jobId: string;
  rows: ReturnType<typeof readReviewRows>;
  failed: number;
  warnings: string[];
  autoApplied: number;
  mergedInto: number;
}

export interface TranslateOutcomeState {
  rows: ReturnType<typeof readTranslateRows>;
  target: string;
  layout: string;
}

interface UseSubtitleJobsInput {
  projectId: string;
  projectIdRef: MutableRefObject<string>;
  aliveRef: MutableRefObject<boolean>;
  selected: Set<string>;
  target: string;
  layout: string;
  run: (task: () => Promise<string>, options?: { reload?: boolean }) => Promise<void>;
}

export function useSubtitleJobs({
  projectId,
  projectIdRef,
  aliveRef,
  selected,
  target,
  layout,
  run,
}: UseSubtitleJobsInput) {
  const [busy, setBusy] = useState<boolean>(false);
  const [optimizeOutcome, setOptimizeOutcome] = useState<OptimizeOutcomeState | null>(null);
  const [translateOutcome, setTranslateOutcome] = useState<TranslateOutcomeState | null>(null);
  const [splitOutcome, setSplitOutcome] = useState<SplitOutcome | null>(null);
  const [optimizeAutoApply, setOptimizeAutoApply] = useState<boolean>(false);
  const [optimizeContext, setOptimizeContext] = useState<string>("");
  const [translateMode, setTranslateMode] = useState<string>("standard");
  const [translateContext, setTranslateContext] = useState<string>("");
  const [pendingOptimize, setPendingOptimize] = useState<Obj | null>(null);
  const [pendingSplit, setPendingSplit] = useState<Obj | null>(null);

  const resetOutcomes = useCallback((): void => {
    setOptimizeOutcome(null);
    setTranslateOutcome(null);
    setSplitOutcome(null);
    setPendingOptimize(null);
    setPendingSplit(null);
  }, []);

  /** 轮询到终态；超时不算成功，返回空对象由调用方按「没有结果」处理。 */
  const waitJob = useCallback(async (jobId: string, ownerProjectId = projectIdRef.current): Promise<Obj> => {
    if (!jobId) return {};
    for (let attempt = 0; attempt < 240; attempt += 1) {
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return {};
      const raw = asRecord(await callRawRpc("job.get", { id: jobId }));
      if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return {};
      const status = pickString(raw, ["status"]).toLowerCase();
      if (TERMINAL_JOB_STATUSES.has(status)) {
        const result = asRecord(raw.result);
        return Object.keys(result).length ? result : raw;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return {};
  }, [aliveRef, projectIdRef]);

  const startOptimize = (retryJobId?: string): void => {
    const ownerProjectId = projectId;
    const selectedIds = Array.from(selected);
    void run(async () => {
      setBusy(true);
      try {
        const payload: Obj = {
          project_id: ownerProjectId,
          batch_size: 0,
          segment_ids: selectedIds,
          auto_apply: optimizeAutoApply,
        };
        if (optimizeContext.trim()) payload.extra_context = optimizeContext.trim();
        if (typeof retryJobId === "string" && retryJobId.trim()) payload.retry_job_id = retryJobId.trim();
        const raw = asRecord(await callRawRpc("subtitle.optimize", payload));
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        const jobId = pickString(asRecord(raw.job), ["id"]);
        const result = await waitJob(jobId, ownerProjectId);
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        setOptimizeOutcome({
          jobId,
          rows: readReviewRows(result.changes, OPTIMIZE_AFTER_KEYS),
          failed: readCount(result, ["failed"]),
          warnings: readWarnings(result),
          autoApplied: readCount(result, ["auto_applied"]),
          mergedInto: readCount(result, ["merged_into"]),
        });
        return t("subtitle.optimize.started", { id: jobId });
      } finally {
        if (aliveRef.current && projectIdRef.current === ownerProjectId) setBusy(false);
      }
    });
  };

  const applyOptimize = (acceptedIds: string[], skipStale: boolean): void => {
    if (!optimizeOutcome) return;
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.optimize.apply", {
            project_id: projectId,
            job_id: optimizeOutcome.jobId,
            accepted_ids: acceptedIds,
            skip_stale: skipStale,
          }),
        );
        setOptimizeOutcome(null);
        return t("subtitle.optimize.applied", {
          count: pickNumber(raw, ["applied", "count"]) ?? acceptedIds.length,
        });
      } finally {
        setBusy(false);
      }
    });
  };

  const dismissOptimize = (): void => {
    if (!optimizeOutcome) return;
    void run(async () => {
      await callRawRpc("subtitle.optimize.dismiss", {
        project_id: projectId,
        job_id: optimizeOutcome.jobId,
      });
      setOptimizeOutcome(null);
      return t("subtitle.review.dismissed");
    });
  };

  const loadTranslationDraft = (chosenTarget: string): void => {
    const ownerProjectId = projectId;
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.translation", { project_id: ownerProjectId, target: chosenTarget }),
        );
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        const rows = readTranslateRows(raw);
        if (rows.length) {
          setTranslateOutcome({ rows, target: chosenTarget, layout });
          return t("subtitle.translate.draft", { count: rows.length });
        }
        return t("subtitle.translate.noDraft");
      } finally {
        setBusy(false);
      }
    });
  };

  const startTranslate = (): void => {
    const ownerProjectId = projectId;
    const chosenTarget = target;
    const chosenLayout = layout;
    void run(async () => {
      setBusy(true);
      try {
        const payload: Obj = {
          project_id: ownerProjectId,
          target: chosenTarget,
          layout: chosenLayout,
          batch_size: 0,
          segment_ids: Array.from(selected),
          mode: translateMode,
        };
        if (translateContext.trim()) payload.extra_context = translateContext.trim();
        const raw = asRecord(await callRawRpc("subtitle.translate", payload));
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        const jobId = pickString(asRecord(raw.job), ["id"]);
        await waitJob(jobId, ownerProjectId);
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        const rows = readTranslateRows(
          await callRawRpc("subtitle.translation", {
            project_id: ownerProjectId,
            target: chosenTarget,
          }),
        );
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        setTranslateOutcome({ rows, target: chosenTarget, layout: chosenLayout });
        return t("subtitle.translate.started", { id: jobId });
      } finally {
        if (aliveRef.current && projectIdRef.current === ownerProjectId) setBusy(false);
      }
    });
  };

  const applyTranslate = (
    acceptedIds: string[],
    overrides: Record<string, string>,
    chosenLayout: string,
  ): void => {
    const outcome = translateOutcome;
    if (!outcome) return;
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.translation.apply", {
            project_id: projectId,
            target: outcome.target,
            layout: chosenLayout,
            accepted_ids: acceptedIds,
            overrides,
          }),
        );
        setTranslateOutcome(null);
        return t("subtitle.translate.applied", {
          count: pickNumber(raw, ["translated", "count"]) ?? acceptedIds.length,
        });
      } finally {
        setBusy(false);
      }
    });
  };

  const startSplit = (allowNoWords?: string): void => {
    const ownerProjectId = projectId;
    void run(async () => {
      setBusy(true);
      try {
        const payload: Obj = {
          project_id: ownerProjectId,
          segment_ids: Array.from(selected),
        };
        if (allowNoWords) payload.allow_no_words = allowNoWords;
        const raw = asRecord(await callRawRpc("subtitle.split", payload));
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        const jobId = pickString(asRecord(raw.job), ["id"]);
        const result = await waitJob(jobId, ownerProjectId);
        if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";
        setSplitOutcome(readSplitOutcome({ ...result, job_id: jobId || pickString(result, ["job_id"]) }));
        return t("subtitle.split.started", { id: jobId });
      } finally {
        if (aliveRef.current && projectIdRef.current === ownerProjectId) setBusy(false);
      }
    });
  };

  const applySplit = (acceptedIds: string[]): void => {
    if (!splitOutcome) return;
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.split.apply", {
            project_id: projectId,
            job_id: splitOutcome.jobId,
            accepted_ids: acceptedIds,
          }),
        );
        setSplitOutcome(null);
        setPendingSplit(null);
        return t("subtitle.split.applied", {
          count: pickNumber(raw, ["applied", "count"]) ?? acceptedIds.length,
        });
      } finally {
        setBusy(false);
      }
    });
  };

  const dismissSplit = (): void => {
    if (!splitOutcome) return;
    void run(async () => {
      await callRawRpc("subtitle.split.dismiss", {
        project_id: projectId,
        job_id: splitOutcome.jobId,
      });
      setSplitOutcome(null);
      setPendingSplit(null);
      return t("subtitle.review.dismissed");
    });
  };

  const loadOptimizeJob = (jobId: string): void => {
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(await callRawRpc("job.get", { id: jobId }));
        const result = asRecord(raw.result);
        const payload = Object.keys(result).length ? result : raw;
        setOptimizeOutcome({
          jobId,
          rows: readReviewRows(payload.changes, OPTIMIZE_AFTER_KEYS),
          failed: readCount(payload, ["failed"]),
          warnings: readWarnings(payload),
          autoApplied: readCount(payload, ["auto_applied"]),
          mergedInto: readCount(payload, ["merged_into"]),
        });
        return t("subtitle.pending.loaded");
      } finally {
        setBusy(false);
      }
    });
  };

  const applyPendingOptimize = (jobId: string): void => {
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.optimize.apply", {
            project_id: projectId,
            job_id: jobId,
            accepted_ids: [],
            skip_stale: true,
          }),
        );
        setPendingOptimize(null);
        setOptimizeOutcome((current) => (current?.jobId === jobId ? null : current));
        return t("subtitle.optimize.applied", { count: pickNumber(raw, ["applied", "count"]) ?? 0 });
      } finally {
        setBusy(false);
      }
    });
  };

  const applyPendingSplit = (jobId: string): void => {
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(
          await callRawRpc("subtitle.split.apply", {
            project_id: projectId,
            job_id: jobId,
          }),
        );
        setPendingSplit(null);
        setSplitOutcome((current) => (current?.jobId === jobId ? null : current));
        return t("subtitle.split.applied", { count: pickNumber(raw, ["applied", "count"]) ?? 0 });
      } finally {
        setBusy(false);
      }
    });
  };

  const loadSplitJob = (jobId: string): void => {
    void run(async () => {
      setBusy(true);
      try {
        const raw = asRecord(await callRawRpc("job.get", { id: jobId }));
        const result = asRecord(raw.result);
        const payload = Object.keys(result).length ? result : raw;
        setSplitOutcome(readSplitOutcome({ ...payload, job_id: jobId }));
        return t("subtitle.pending.loaded");
      } finally {
        setBusy(false);
      }
    });
  };

  const discardPending = (kind: "optimize" | "split", jobId: string): void => {
    void run(async () => {
      await callRawRpc(kind === "optimize" ? "subtitle.optimize.dismiss" : "subtitle.split.dismiss", {
        project_id: projectId,
        job_id: jobId,
      });
      if (kind === "optimize") {
        setPendingOptimize(null);
        setOptimizeOutcome((current) => (current?.jobId === jobId ? null : current));
      } else {
        setPendingSplit(null);
        setSplitOutcome((current) => (current?.jobId === jobId ? null : current));
      }
      return t("subtitle.review.dismissed");
    });
  };

  /** subtitle.rollback 的唯一参数叫 id，但后端要的是 projectId。 */
  const rollback = (): void => {
    if (!projectId) return;
    void run(async () => {
      await callRawRpc("subtitle.rollback", { id: projectId });
      return t("subtitle.rollback.done");
    });
  };

  return {
    busy,
    optimizeOutcome,
    translateOutcome,
    setTranslateOutcome,
    splitOutcome,
    optimizeAutoApply,
    setOptimizeAutoApply,
    optimizeContext,
    setOptimizeContext,
    translateMode,
    setTranslateMode,
    translateContext,
    setTranslateContext,
    pendingOptimize,
    setPendingOptimize,
    pendingSplit,
    setPendingSplit,
    resetOutcomes,
    startOptimize,
    applyOptimize,
    dismissOptimize,
    loadTranslationDraft,
    startTranslate,
    applyTranslate,
    startSplit,
    applySplit,
    dismissSplit,
    loadOptimizeJob,
    applyPendingOptimize,
    applyPendingSplit,
    loadSplitJob,
    discardPending,
    rollback,
  };
}
