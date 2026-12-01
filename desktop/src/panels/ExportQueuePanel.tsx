/**
 * ExportQueuePanel.tsx —— 导出渲染队列（M4-4 第 5 类上下文）。
 * ---------------------------------------------------------------------------
 * 数据源是 `export.queue.list`（M4 已冻结契约 §3.3，后端 M5 注册）。本轮的处理方式：
 *   - RPC 可用 → 列出条目并挂真实右键菜单（重试 / 软解重试 / 暂停继续 / 取消 /
 *     打开输出目录 / 复制错误详情）；
 *   - RPC 未注册（M5 前） → 保持 M3 的空态文案，**不伪造假条目**。
 *
 * 空态与占位文案完全沿用 M3 那两个键，所以 M3 的尺寸稳定性门禁不受影响。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Ban, Pause, Play, RotateCcw, XCircle } from "lucide-react";

import { t, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { truncatePathMiddle } from "../../shared/path-utils";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { buildExportQueueMenu, type QueueItem } from "./queue-menu";
import { useMenuFeedback } from "./use-menu-feedback";

function pickString(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

export function toExportItem(raw: unknown): QueueItem | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const id = pickString(record, ["id", "queue_id"]);
  if (!id) return null;
  return {
    id,
    title: pickString(record, ["title", "name"]) || id,
    status: pickString(record, ["status", "state"]) || "queued",
    errorCode: pickString(record, ["error_code", "code"]) || undefined,
    errorMessage: pickString(record, ["error_message", "message"]) || undefined,
    outputPath: pickString(record, ["output_path", "output", "path"]) || undefined,
  };
}

function normalizeQueueList(raw: unknown): QueueItem[] {
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown })?.items)
      ? ((raw as { items: unknown[] }).items ?? [])
      : [];
  return items.map(toExportItem).filter((item): item is QueueItem => item !== null);
}

export function ExportQueuePanel(): ReactNode {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [unsupported, setUnsupported] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const feedback = useMenuFeedback();

  const load = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      setUnsupported(true);
      return;
    }
    try {
      const result = await callRawRpc("export.queue.list", {});
      setItems(normalizeQueueList(result));
      setUnsupported(false);
      setError(null);
    } catch (caught) {
      // M5 前该 RPC 未注册（后端回「未知接口：export.queue.list」）：这不是产品错误，
      // 保持 M3 空态即可。`unsupported` 置 true 后 UI 不再显示红字，也不再重试，
      // 避免每次进面板都往控制台刷一条 error 把真正的故障淹掉。
      setItems([]);
      setUnsupported(true);
      setError(null);
      void caught;
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const control = useCallback(
    (id: string, action: "pause" | "resume" | "cancel" | "up" | "down" | "clear_done"): void => {
      void callRawRpc("export.queue.control", { id, action })
        .then(() => load())
        .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
    },
    [feedback, load],
  );

  const menuFor = useMemo(
    () => (item: QueueItem) =>
      buildExportQueueMenu(item, {
        onRetry: (id) => {
          void callRawRpc("export.queue.control", { id, action: "resume" })
            .then(() => load())
            .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
        },
        onRetrySoftware: (id) => {
          void callRawRpc("export.queue.retry_software", { id })
            .then(() => load())
            .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
        },
        onPause: (id) => control(id, "pause"),
        onResume: (id) => control(id, "resume"),
        onCancel: (id) => control(id, "cancel"),
        onResult: feedback.report,
      }),
    [control, feedback, load],
  );

  if (!items.length) {
    return (
      <div className="wb-panel" data-panel="exportQueue">
        <div className="wb-panel__body">
          <div className="wb-empty" data-testid="export-queue-empty">
            <span className="wb-empty__title">{t("exportQueue.empty")}</span>
            <span className="wb-empty__hint">{t("exportQueue.placeholder")}</span>
          </div>
          {feedback.node}
        </div>
      </div>
    );
  }

  return (
    <div className="wb-panel" data-panel="exportQueue">
      <div className="wb-panel__body">
        <ul className="wb-queue__list" data-testid="export-queue-list" data-unsupported={unsupported ? "true" : undefined}>
          {items.map((item) => (
            <li key={item.id}>
              <ContextMenu items={menuFor(item)} contentTestId="export-queue-context-menu" maxWidth={320}>
                <div className="wb-queue__row" data-queue-id={item.id} data-status={item.status} tabIndex={0}>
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
                    {item.errorMessage ? (
                      <span className="wb-queue__error">{item.errorMessage}</span>
                    ) : item.outputPath ? (
                      <span className="wb-queue__path tnum">{truncatePathMiddle(item.outputPath, 48)}</span>
                    ) : null}
                  </span>
                  <span className="wb-queue__status">{t(queueStatusKey(item.status))}</span>
                </div>
              </ContextMenu>
            </li>
          ))}
        </ul>
        {error ? <p className="wb-muted">{error}</p> : null}
        {feedback.node}
      </div>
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
