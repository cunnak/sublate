/**
 * ExportQueuePanel.tsx —— 导出渲染队列（M4-4 第 5 类上下文，M5-3 升级为实体面板）。
 * ---------------------------------------------------------------------------
 * 数据源：export.queue.list / enqueue / control / retry_software + 快照事件
 * export.queue.updated。M4 的真实右键菜单保留；M5 额外把进度、编码器、预计大小、
 * DISK_FULL 的 1.5× 空间不足与 HWENC_ 软解降级直接放进行内，避免用户只能右键猜。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Ban, Pause, Play, RefreshCw, RotateCcw, XCircle } from "lucide-react";

import type { JsonObject } from "../../shared/ipc-contract";
import { t, useLocale, type I18nKey } from "../i18n";
import { resolveRpcError, resolveUnknownError } from "../i18n/error-message";
import { truncatePathMiddle } from "../../shared/path-utils";
import { formatBytes } from "../components/StatusBar";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { exportQueueRpc, hasDesktopBridge } from "../system/rpc";
import { buildExportQueueMenu, canFallbackToSoftware, type QueueItem } from "./queue-menu";
import { useMenuFeedback } from "./use-menu-feedback";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";

export interface ExportQueueView extends QueueItem {
  projectId: string;
  progress: number;
  estimatedBytes: number | null;
  encoder: string;
  forceSoftware: boolean;
}

function pickString(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

function pickNumber(source: Record<string, unknown>, key: string): number {
  const value = source[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function toExportItem(raw: unknown): ExportQueueView | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = pickString(record, ["id", "queue_id"]);
  if (!id) return null;
  const estimated = record.estimated_bytes;
  return {
    id,
    projectId: pickString(record, ["project_id", "projectId"]),
    title: pickString(record, ["title", "name"]) || id,
    status: pickString(record, ["status", "state"]) || "queued",
    progress: Math.max(0, Math.min(100, Math.trunc(pickNumber(record, "progress")))),
    estimatedBytes: typeof estimated === "number" && Number.isFinite(estimated) ? estimated : null,
    encoder: pickString(record, ["encoder", "codec"]),
    forceSoftware: record.force_software === true,
    errorCode: pickString(record, ["error_code", "code"]) || undefined,
    errorMessage: pickString(record, ["error_message", "message"]) || undefined,
    outputPath: pickString(record, ["output_path", "output", "path"]) || undefined,
  };
}

function normalizeQueueList(raw: unknown): ExportQueueView[] {
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown })?.items)
      ? ((raw as { items: unknown[] }).items ?? [])
      : [];
  return items.map(toExportItem).filter((item): item is ExportQueueView => item !== null);
}

/** 供其他导出入口复用的 enqueue 门面；整批校验与磁盘预检由后端按 D15 处理。 */
export async function enqueueExportItems(items: JsonObject[]): Promise<string[]> {
  if (!items.length) return [];
  const result = await exportQueueRpc.enqueue(items);
  return result.queued;
}

function isHwencFailure(item: ExportQueueView): boolean {
  return Boolean(item.errorCode && item.errorCode.startsWith("HWENC_"));
}

/**
 * 行内失败原因统一出口：主文案先走 resolveRpcError（err.<code>）；
 * 后端 message 只作为可读详情，DISK_FULL 的「需 / 可用 / 还差」数字因此不丢。
 */
export function resolveQueueError(item: Pick<QueueItem, "errorCode" | "errorMessage">): {
  primary: string;
  detail: string;
} {
  const message = item.errorMessage ?? "";
  const primary = resolveRpcError({ code: item.errorCode, message });
  return {
    primary,
    detail: message && message !== primary ? message : "",
  };
}

export function ExportQueuePanel(): ReactNode {
  const [items, setItems] = useState<ExportQueueView[]>([]);
  /** 全站共享的刷新旋转：点一下至少转满一圈，load 没回来就继续转。 */
  const refreshSpin = useRefreshSpin();
  const [unsupported, setUnsupported] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [changeTarget, setChangeTarget] = useState<ExportQueueView | null>(null);
  const [changePath, setChangePath] = useState<string>("");
  const [changeBusy, setChangeBusy] = useState<boolean>(false);
  const feedback = useMenuFeedback();

  const load = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      setUnsupported(true);
      return;
    }
    try {
      const result = await exportQueueRpc.list();
      setItems(normalizeQueueList(result));
      setUnsupported(false);
      setError(null);
    } catch (caught: unknown) {
      setUnsupported(false);
      setError(resolveUnknownError(caught));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!hasDesktopBridge() || typeof window.wbDesktop.onEvent !== "function") return;
    return window.wbDesktop.onEvent((event) => {
      if (event.name === "export.queue.updated") {
        setItems(normalizeQueueList(event.payload));
        setUnsupported(false);
        setError(null);
      }
    });
  }, []);

  const control = useCallback(
    (id: string, action: "pause" | "resume" | "cancel" | "up" | "down" | "clear_done"): void => {
      void exportQueueRpc
        .control(id, action)
        .then(() => load())
        .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
    },
    [feedback, load],
  );

  const retrySoftware = useCallback(
    (id: string, applyAllPending = false): void => {
      void exportQueueRpc
        .retrySoftware(id, applyAllPending)
        .then(() => load())
        .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
    },
    [feedback, load],
  );

  /** failed/canceled 的普通重试：优先软解；其余走 change_output 重建条目（保留后端 params）。 */
  const retryItem = useCallback(
    (item: ExportQueueView): void => {
      if (canFallbackToSoftware(item.errorCode)) {
        retrySoftware(item.id);
        return;
      }
      if (!item.outputPath) {
        feedback.reportText(t("err.VALIDATION", { message: t("exportQueue.enqueueEmpty") }), "danger");
        return;
      }
      void exportQueueRpc
        .changeOutput(item.id, item.outputPath)
        .then(() => load())
        .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
    },
    [feedback, load, retrySoftware],
  );

  const openChangeOutput = useCallback(
    (item: ExportQueueView): void => {
      if (!item.projectId) {
        feedback.reportText(t("err.VALIDATION", { message: t("exportQueue.enqueueEmpty") }), "danger");
        return;
      }
      setChangePath(item.outputPath ?? "");
      setChangeTarget(item);
    },
    [feedback],
  );

  const closeChangeOutput = useCallback((): void => {
    if (changeBusy) return;
    setChangeTarget(null);
  }, [changeBusy]);

  const submitChangeOutput = useCallback((): void => {
    const item = changeTarget;
    const nextPath = changePath.trim();
    if (!item || !nextPath || changeBusy) return;
    setChangeBusy(true);
    void exportQueueRpc
      .changeOutput(item.id, nextPath)
      .then(async () => {
        await load();
        setChangeTarget(null);
      })
      .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"))
      .finally(() => setChangeBusy(false));
  }, [changeBusy, changePath, changeTarget, feedback, load]);

  // 菜单项文案由 buildExportQueueMenu 内部 t() 现取：语言变了要重建。
  const locale = useLocale();
  const menuFor = useMemo(
    () => (item: ExportQueueView) =>
      buildExportQueueMenu(item, {
        onRetry: (id) => {
          const target = items.find((candidate) => candidate.id === id);
          if (target) retryItem(target);
        },
        onRetrySoftware: (id) => retrySoftware(id),
        onPause: (id) => control(id, "pause"),
        onResume: (id) => control(id, "resume"),
        onCancel: (id) => control(id, "cancel"),
        onResult: feedback.report,
      }),
    [control, feedback.report, items, locale, retryItem, retrySoftware],
  );

  const hasDone = items.some((item) => item.status === "done" || item.status === "canceled");
  const hasHwencFailure = items.some(isHwencFailure);

  const toolbar = (
    <div className="wb-queue__toolbar">
      <button
        type="button"
        className="wb-button wb-button--secondary wb-button--icon"
        data-testid="export-queue-refresh"
        aria-label={t("exportQueue.refresh")}
       title={t("exportQueue.refresh")}
        onClick={() => refreshSpin.trigger(load)}
     >
        <Icon icon={RefreshCw} size={13} className={refreshSpin.spinClassName} />
     </button>
      <button
        type="button"
        className="wb-button wb-button--secondary"
        data-testid="export-queue-clear-done"
        disabled={!hasDone || items.length === 0}
        onClick={() => control("", "clear_done")}
      >
        {t("exportQueue.clearDone")}
      </button>
      <button
        type="button"
        className="wb-button wb-button--secondary"
        data-testid="export-queue-retry-all"
        disabled={!hasHwencFailure || items.length === 0}
        onClick={() => retrySoftware("", true)}
      >
        {t("exportQueue.retryAll")}
      </button>
      <span className="wb-queue__spacer" />
      {unsupported ? <span className="wb-queue__hint">{t("exportQueue.placeholder")}</span> : null}
    </div>
  );

  if (!items.length) {
    return (
      <div className="wb-panel" data-panel="exportQueue">
        <div className="wb-panel__body">
          {toolbar}
          <div className="wb-empty" data-testid="export-queue-empty">
            <span className="wb-empty__title">{t("exportQueue.empty")}</span>
            <span className="wb-empty__hint">{t("exportQueue.placeholder")}</span>
          </div>
          {error ? <p className="wb-muted">{error}</p> : null}
          {feedback.node}
        </div>
      </div>
    );
  }

  return (
    <div className="wb-panel" data-panel="exportQueue">
      <div className="wb-panel__body">
        {toolbar}
        <ul className="wb-queue__list" data-testid="export-queue-list" data-unsupported={unsupported ? "true" : undefined}>
          {items.map((item) => {
            const diskShort = item.errorCode === "DISK_FULL";
            const errorView = item.errorMessage || item.errorCode ? resolveQueueError(item) : null;
            return (
              <li key={item.id}>
                <ContextMenu items={menuFor(item)} contentTestId="export-queue-context-menu" maxWidth={320}>
                  <div
                    className="wb-queue__row"
                    data-queue-id={item.id}
                    data-status={item.status}
                    data-error-code={item.errorCode}
                    data-disk-short={diskShort ? "true" : undefined}
                    tabIndex={0}
                  >
                    <span className="wb-queue__icon" aria-hidden="true">
                      <Icon
                        icon={
                          item.status === "failed"
                            ? XCircle
                            : item.status === "paused"
                              ? Pause
                              : item.status === "done"
                                ? Play
                                : item.status === "canceled"
                                  ? Ban
                                  : RotateCcw
                        }
                        size={13}
                      />
                    </span>
                    <span className="wb-queue__text">
                      <span className="wb-queue__title">{item.title}</span>
                      {item.outputPath ? (
                        <span className="wb-queue__path tnum">{truncatePathMiddle(item.outputPath, 48)}</span>
                      ) : null}
                      <span className="wb-queue__meta">
                        {item.encoder ? <span>{t("exportQueue.encoder", { encoder: item.encoder })}</span> : null}
                        {item.estimatedBytes !== null ? (
                          <span className="tnum">{t("exportQueue.estimated", { bytes: formatBytes(item.estimatedBytes) })}</span>
                        ) : null}
                        {item.forceSoftware ? <span>{t("exportQueue.forceSoftware")}</span> : null}
                      </span>
                      {errorView ? (
                        <span className="wb-queue__error">
                          {item.errorCode ? t("exportQueue.errorCode", { code: item.errorCode }) + " · " : ""}
                          {errorView.primary}
                          {errorView.detail ? (
                            <span className="wb-queue__error-detail" data-testid="export-queue-error-detail">
                              {errorView.detail}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </span>
                    {item.status === "running" ? (
                      <span className="wb-queue__progress">
                        <span className="wb-queue__progress-track">
                          <span className="wb-queue__progress-fill" style={{ width: item.progress + "%" }} />
                        </span>
                        <span className="wb-queue__progress-text tnum">
                          {t("exportQueue.progress", { percent: item.progress })}
                        </span>
                      </span>
                    ) : null}
                    <span className="wb-queue__status">{t(queueStatusKey(item.status))}</span>
                    {diskShort ? (
                      <button
                        type="button"
                        className="wb-button wb-button--secondary wb-queue__change"
                        data-testid="export-queue-change-output"
                        onClick={() => openChangeOutput(item)}
                      >
                        {t("exportQueue.changeOutput")}
                      </button>
                    ) : null}
                    {isHwencFailure(item) ? (
                      <span className="wb-queue__actions">
                        <button
                          type="button"
                          className="wb-button wb-button--secondary"
                          data-testid="export-queue-retry-software"
                          onClick={() => retrySoftware(item.id)}
                        >
                          {t("exportQueue.retrySoftware")}
                        </button>
                        <button
                          type="button"
                          className="wb-button wb-button--secondary"
                          data-testid="export-queue-retry-software-all"
                    disabled={items.length === 0}
                          onClick={() => retrySoftware("", true)}
                        >
                          {t("exportQueue.retrySoftwareAll")}
                        </button>
                      </span>
                    ) : null}
                  </div>
                </ContextMenu>
              </li>
            );
          })}
        </ul>
        {error ? <p className="wb-muted">{error}</p> : null}
        {feedback.node}
      </div>
      {changeTarget
        ? createPortal(
            <div className="wb-dialog__overlay" data-testid="export-queue-change-dialog">
              <div
                className="wb-dialog__content wb-queue__change-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="wb-queue-change-title"
              >
                <div className="wb-dialog__header">
                  <span className="wb-dialog__title" id="wb-queue-change-title">
                    {t("exportQueue.changeOutputTitle")}
                  </span>
                  <span className="wb-dialog__description">{t("exportQueue.changeOutputDescription")}</span>
                </div>
                <div className="wb-dialog__body">
                  <input
                    className="input wb-queue__change-input"
                    data-testid="export-queue-change-input"
                    aria-label={t("exportQueue.changeOutputPrompt")}
                    placeholder={t("exportQueue.changeOutputPrompt")}
                    value={changePath}
                    onChange={(event) => setChangePath(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        submitChangeOutput();
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        closeChangeOutput();
                      }
                    }}
                  />
                </div>
                <div className="wb-dialog__footer">
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    data-testid="export-queue-change-cancel"
                    disabled={changeBusy}
                    onClick={closeChangeOutput}
                  >
                    {t("exportQueue.changeOutputCancel")}
                  </button>
                  <button
                    type="button"
                    className="wb-button wb-button--primary"
                    data-testid="export-queue-change-confirm"
                    disabled={changeBusy || !changePath.trim()}
                    onClick={submitChangeOutput}
                  >
                    {t("exportQueue.changeOutputConfirm")}
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

/** 队列状态枚举 → i18n 键（全站零英文原始枚举）。 */
export function queueStatusKey(status: string): I18nKey {
  if (status === "running") return "jobs.status.running";
  if (status === "queued") return "jobs.status.queued";
  if (status === "failed") return "jobs.status.failed";
  if (status === "canceled") return "jobs.status.canceled";
  if (status === "paused") return "jobs.status.paused";
  return "jobs.status.done";
}
