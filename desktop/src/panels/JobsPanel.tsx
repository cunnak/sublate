/**
 * JobsPanel.tsx —— 任务中心（9 个分类 Tab + 条目右键菜单）。
 * ---------------------------------------------------------------------------
 * 早期只有分类 Tab 与一句空态说明；M4 补上**真实任务列表 + 条目右键菜单**
 * （M4-4 第 4 类上下文）。数据来自既有 `job.list`（sidecar 已注册），
 * 菜单由 `queue-menu.ts:buildJobsMenu` 构建。
 *
 * 分类 Tab 与后端真实 job type 对齐：download / transcribe / subtitle / summary /
 * clip / merge / export / system。每个 Tab 的正文结构完全相同，
 * 切换分类不得改变面板外框尺寸（M3 门禁，M4 不放松）。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { t, type I18nKey } from "../i18n";
import { resolveRpcError, resolveUnknownError } from "../i18n/error-message";
import { localizeJobStage, type JsonPrimitive } from "../i18n/semantics";
import { truncatePathMiddle } from "../../shared/path-utils";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { Ban, FlaskConical, RefreshCw, RotateCcw } from "lucide-react";
import { buildJobsMenu, type QueueItem } from "./queue-menu";
import { useMenuFeedback } from "./use-menu-feedback";

interface JobTab {
  id: string;
  key: I18nKey;
}

export const JOB_TABS: JobTab[] = [
  { id: "all", key: "jobs.tab.all" },
  { id: "download", key: "jobs.tab.download" },
  { id: "transcribe", key: "jobs.tab.transcribe" },
  { id: "subtitle", key: "jobs.tab.subtitle" },
  { id: "summary", key: "jobs.tab.summary" },
  { id: "clip", key: "jobs.tab.clip" },
  { id: "merge", key: "jobs.tab.merge" },
  { id: "export", key: "jobs.tab.export" },
  { id: "system", key: "jobs.tab.system" },
];

/** `job.list` 的一行 → 菜单/列表所需的最小形状（字段名多键兜底）。 */
function pickString(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

export function toQueueItem(raw: unknown): QueueItem | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = pickString(record, ["id", "job_id"]);
  if (!id) return null;
  const type = pickString(record, ["type", "kind"]);
  const startedAt = parseTime(record.started_at ?? record.created_at);
  const finishedAt = parseTime(record.finished_at);
  const durationMs = startedAt !== null && finishedAt !== null ? Math.max(0, finishedAt - startedAt) : null;
  const resultRaw = record.result_json ?? record.result;
  let result: unknown = resultRaw;
  if (typeof resultRaw === "string") {
    try {
      result = JSON.parse(resultRaw);
    } catch {
      result = null;
    }
  }
  const resultPath = pickResultPath(result);
  const rawStageParams = record.stage_params;
  return {
    id,
    title: pickString(record, ["title", "name"]) || type || id,
    status: pickString(record, ["status", "state"]) || "queued",
    type: type || undefined,
    stage: pickString(record, ["stage", "step"]) || undefined,
    stageCode: pickString(record, ["stage_code"]) || undefined,
    stageParams:
      rawStageParams && typeof rawStageParams === "object"
        ? (rawStageParams as Record<string, JsonPrimitive>)
        : null,
    errorCode: pickString(record, ["error_code", "code"]) || undefined,
    errorMessage: pickString(record, ["error_message", "message"]) || undefined,
    outputPath: pickString(record, ["output_path", "output", "path"]) || resultPath || undefined,
    durationMs,
  };
}

function normalizeJobList(raw: unknown): QueueItem[] {
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown })?.items)
      ? ((raw as { items: unknown[] }).items ?? [])
      : [];
  return items.map(toQueueItem).filter((item): item is QueueItem => item !== null);
}

export interface JobsPanelProps {
  /** 分类筛选用的 job kind；不传则只做前端 Tab 过滤。 */
  onRunCommand?: (commandId: string) => void;
}

/** 任务类型 → 中文标签（后端 type 是英文枚举，界面不得直接显示）。 */
export function jobTypeKey(type: string): I18nKey {
  const known = new Set(["download", "transcribe", "subtitle", "summary", "clip", "merge", "export", "system", "proxy", "render", "publish"]);
  return known.has(type) ? (`jobs.type.${type}` as I18nKey) : "jobs.type.unknown";
}

/** 毫秒 → "1 分 23 秒"；未知返回空串。 */
export function formatJobDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes <= 0) return t("jobs.duration.seconds", { seconds });
  return t("jobs.duration.minutes", { minutes, seconds });
}

function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pickResultPath(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const record = result as Record<string, unknown>;
  for (const key of ["output_path", "path", "out_dir", "dir", "file"]) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  if (Array.isArray(record.files) && typeof record.files[0] === "string") return record.files[0];
  return "";
}

export function JobsPanel(_props: JobsPanelProps): ReactNode {
  const [tab, setTab] = useState<string>("all");
  const [items, setItems] = useState<QueueItem[]>([]);
  const [devTools, setDevTools] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const feedback = useMenuFeedback();

  const load = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
      // `job_list()` 在 service.py 里**不接受任何参数**（上限 100 是后端常量）。
      // 早先传了 `{ limit: 100 }`，后端按参数签名校验直接抛
      // 「got an unexpected keyword argument 'limit'」——被 catch 住没崩，
      // 但每次进面板都会在控制台刷一条 error。这里按真实签名调。
      const result = await callRawRpc("job.list");
      setItems(normalizeJobList(result));
      setError(null);
    } catch (caught) {
      setItems([]);
      setError(resolveUnknownError(caught));
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { void load(); }, 2500);
    return () => { window.clearInterval(timer); };
  }, [load]);

  useEffect(() => {
    if (!hasDesktopBridge()) return;
    void callRawRpc("app.desktop_prefs.get")
      .then((raw) => {
        const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        setDevTools(record.dev_tools_visible === true);
      })
      .catch(() => setDevTools(false));
  }, []);

  const addDemoJob = (): void => {
    setItems((current) => [
      ...current,
      { id: `demo-${Date.now()}`, title: "demo", type: "system", status: "done", durationMs: 4200, outputPath: "demo-output.mp4" },
    ]);
  };

  const filtered = useMemo(() => {
    if (tab === "all") return items;
    return items.filter((item) => (item.type ? item.type === tab : item.title.toLowerCase().includes(tab)));
  }, [items, tab]);

  const menuFor = (item: QueueItem) =>
    buildJobsMenu(
      item,
      {
        onRetry: (id) => {
          void callRawRpc("job.retry", { id })
            .then(() => load())
            .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
        },
        onRetrySoftware: (id) => {
          // 任务中心的"软解重试"直接落 export.queue.retry_software（D9 的唯一入口）。
          void callRawRpc("export.queue.retry_software", { id })
            .then(() => load())
            .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
        },
        onPause: () => undefined,
        onResume: () => undefined,
        onCancel: (id) => {
          void callRawRpc("job.cancel", { id })
            .then(() => load())
            .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
        },
        onResult: feedback.report,
      },
      // 暂停/继续需要 M5 的队列控制，`job.*` 没有对应方法 → 整项不渲染。
      { pauseSupported: false, retrySoftwareSupported: true },
    );

  return (
    <div className="wb-panel" data-panel="jobs">
      <div className="wb-tabs" role="tablist" aria-label={t("panel.jobs.title")} data-testid="jobs-tabs">
        {JOB_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            data-tab={item.id}
            className="wb-tabs__item"
            onClick={() => setTab(item.id)}
          >
            {t(item.key)}
          </button>
        ))}
        {devTools ? (
          <button type="button" className="wb-tabs__item wb-job-dev" data-testid="jobs-demo" onClick={addDemoJob}>
            <FlaskConical size={12} /> {t("jobs.demo")}
          </button>
        ) : null}
      </div>
      <div className="wb-panel__body">
        {error ? <p className="wb-muted">{error}</p> : null}
        {!filtered.length ? (
          <div className="wb-empty" data-testid="jobs-empty">
            <span className="wb-empty__title">{t("panel.empty.title")}</span>
            <span className="wb-empty__hint">{t("jobs.placeholder")}</span>
          </div>
        ) : (
          <ul className="wb-queue__list" data-testid="jobs-list">
            {filtered.map((item) => (
              <li key={item.id}>
                <ContextMenu items={menuFor(item)} contentTestId="jobs-context-menu" maxWidth={320}>
                  <div className="wb-queue__row" data-job-id={item.id} data-status={item.status} tabIndex={0}>
                    <span className="wb-queue__icon" aria-hidden="true">
                      <Icon
                        icon={
                          item.status === "failed" ? Ban : item.status === "running" ? RotateCcw : RefreshCw
                        }
                        size={13}
                      />
                    </span>
                    <span className="wb-queue__text">
                      <span className="wb-queue__title">{item.type && item.title === item.type ? t(jobTypeKey(item.type)) : item.title}</span>
                      {item.stage || item.stageCode ? (
                        <span className="wb-queue__stage wb-muted" data-testid="jobs-stage">
                          {localizeJobStage(item.stage, item.stageCode, item.stageParams)}
                        </span>
                      ) : null}
                      {item.errorMessage || item.errorCode ? (
                        <span className="wb-queue__error">{resolveRpcError({ code: item.errorCode, message: item.errorMessage })}</span>
                      ) : item.outputPath ? (
                        <span className="wb-queue__path tnum">{truncatePathMiddle(item.outputPath, 48)}</span>
                      ) : null}
                      {["done", "completed", "success", "succeeded", "failed", "canceled"].includes(item.status) ? (
                        <span className="wb-job-summary" data-testid="jobs-terminal-summary">
                          {t("jobs.summary", {
                            duration: item.durationMs ? formatJobDuration(item.durationMs) : t("jobs.durationUnknown"),
                            artifact: item.outputPath ? truncatePathMiddle(item.outputPath, 36) : t("jobs.noArtifact"),
                          })}
                        </span>
                      ) : null}
                    </span>
                    <span className="wb-queue__status">{t(jobStatusKey(item.status))}</span>
                  </div>
                </ContextMenu>
              </li>
            ))}
          </ul>
        )}
        {feedback.node}
      </div>
    </div>
  );
}

/** 后端状态枚举 → i18n 键（D5 第 3 条要求全站零英文原始枚举）。 */
export function jobStatusKey(status: string): I18nKey {
  if (status === "running") return "jobs.status.running";
  if (status === "queued") return "jobs.status.queued";
  if (status === "failed") return "jobs.status.failed";
  if (status === "canceled") return "jobs.status.canceled";
  if (status === "paused") return "jobs.status.paused";
  if (status === "done" || status === "completed" || status === "success" || status === "succeeded") return "jobs.status.done";
  return "jobs.status.unknown";
}
