/**
 * useSubtitleEvents.ts —— 字幕台事件订阅（DOM 变化事件 + 桥事件 job.finished / library.changed）。
 */
import { useEffect, useRef, type MutableRefObject } from "react";

import { asRecord, pickString } from "../business-shared";
import { isSameSubtitleProject, TERMINAL_JOB_STATUSES } from "./subtitle-page-helpers";

interface UseSubtitleEventsInput {
  projectId: string;
  projectIdRef: MutableRefObject<string>;
  dirtyRef: MutableRefObject<boolean>;
  reload: () => void;
  refreshLibrary: () => void;
}

export function useSubtitleEvents({
  projectId,
  projectIdRef,
  dirtyRef,
  reload,
  refreshLibrary,
}: UseSubtitleEventsInput): void {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const refreshLibraryRef = useRef(refreshLibrary);
  refreshLibraryRef.current = refreshLibrary;

  /** 断句 / 优化 / 平移之后，撤销栈与行表要一起更新 —— 只认后端派发的那一个事件。 */
  useEffect(() => {
    const onChanged = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: unknown; project_id?: unknown }>).detail;
      const eventProjectId = detail?.projectId ?? detail?.project_id;
      if (eventProjectId !== undefined && !isSameSubtitleProject(eventProjectId, projectIdRef.current)) {
        return;
      }
      if (dirtyRef.current) return;
      reloadRef.current();
    };
    window.addEventListener("wb:subtitle:changed", onChanged as EventListener);
    return () => window.removeEventListener("wb:subtitle:changed", onChanged as EventListener);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  /**
   * 转录任务结束后自动刷新字幕表。
   * ---------------------------------------------------------------
   * job.finished 是**桥事件**（main → preload 的 wb:event → onEvent），
   * 不是 DOM CustomEvent：早先这里挂 window.addEventListener("job.finished")
   * 永远收不到，转录跑完页面停在空表上。
   */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      if (String(event.name) !== "job.finished") return;
      const payload = asRecord(event.payload);
      const nested = asRecord(payload.job);
      const job = Object.keys(nested).length ? nested : payload;
      if (pickString(job, ["type"]) !== "transcribe") return;
      const status = pickString(job, ["status"]).toLowerCase();
      if (status && !TERMINAL_JOB_STATUSES.has(status)) return;
      const jobProject = pickString(job, ["project_id", "projectId"]) || pickString(payload, ["project_id", "projectId"]);
      if (!isSameSubtitleProject(jobProject, projectIdRef.current)) return;
      if (!dirtyRef.current) reloadRef.current();
      refreshLibraryRef.current();
    });
    return () => {
      if (typeof off === "function") off();
    };
    // reload / refreshLibrary 每次渲染可能是新引用，放进依赖会把订阅反复拆装。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  /**
   * library.changed 同理走桥事件；后端在 rollback / 优化应用等路径上只发它。
   * 只认自己这个 project，别人的库变化不该刷新本页。
   */
  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      if (String(event.name) !== "library.changed") return;
      const payload = asRecord(event.payload);
      const changed = pickString(payload, ["project_id", "projectId"]);
      if (!isSameSubtitleProject(changed, projectIdRef.current)) return;
      if (!dirtyRef.current) reloadRef.current();
    });
    return () => {
      if (typeof off === "function") off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);
}
