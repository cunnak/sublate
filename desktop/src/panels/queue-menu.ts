/**
 * queue-menu.ts —— 任务中心与导出队列条目右键菜单构建（M4-4 第 4、5 类上下文）。
 * ---------------------------------------------------------------------------
 * D7 第 2 条第 4 项：重试、软解重试、暂停/继续、取消、打开输出目录、复制错误详情。
 *
 * 两类上下文共用一套菜单项定义，差异只在**可用的 RPC 与方法签名**：
 *   - 任务中心：`job.retry` / `job.cancel`，暂停/继续在 M5 队列控制前不可用；
 *   - 导出队列：`export.queue.control`（pause/resume/cancel）与
 *     `export.queue.retry_software`（强制 libx264）。
 * 「软解重试」只在硬编失败归因（`HWENC_*`）时才该出现——这是 D9 的降级入口，
 * 不是每个失败任务都适用，所以按 `error_code` 判可用性。
 */
import { Ban, Copy, FolderOpen, Pause, Play, RefreshCw, RotateCcw, Trash2 } from "lucide-react";

import { t } from "../i18n";
import type { ContextMenuEntry } from "../components/ui/ContextMenu";
import { copyTextToClipboard, hasCopyTextAction, hasOpenOutputFolderAction, openOutputFolder, type OsActionResult } from "../system/os-actions";

/** 硬编失败归因码（D9 表格）：这些才允许「改用 CPU 软解重试」。 */
export const SOFTWARE_FALLBACK_CODES = [
  "HWENC_OOM",
  "HWENC_DRIVER_UNSUPPORTED",
  "HWENC_SESSION_LIMIT",
  "HWENC_FAILED",
] as const;

/** 磁盘满不是硬编问题，软解也救不了（D9 明确标「否（先清空间）」）。 */
export function canFallbackToSoftware(errorCode: string | undefined): boolean {
  if (!errorCode) return false;
  return (SOFTWARE_FALLBACK_CODES as readonly string[]).includes(errorCode);
}

export interface QueueItem {
  id: string;
  title: string;
  status: string;
  /** 后端 job type（中文标签见 JobsPanel.jobTypeKey）。 */
  type?: string;
  /** 后端阶段原文（后端没给 *_code 时直接显示）。 */
  stage?: string;
  /** S2 阶段语义码：界面优先查字典，英文下不再漏后端中文阶段名。 */
  stageCode?: string;
  stageParams?: Record<string, string | number | boolean | null> | null;
  /** 终态耗时（毫秒）；运行中为空。 */
  durationMs?: number | null;
  errorCode?: string;
  errorMessage?: string;
  outputPath?: string;
}

export interface QueueMenuDeps {
  onRetry: (id: string) => void;
  onRetrySoftware: (id: string) => void;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onDelete?: (id: string) => void;
  onResult: (result: OsActionResult, successText?: string) => void;
}

/** 任务中心：暂停/继续依赖 M5 队列控制，`job.*` 没有对应方法时不渲染。 */
export function buildJobsMenu(
  item: QueueItem,
  deps: QueueMenuDeps,
  options: { pauseSupported: boolean; retrySoftwareSupported: boolean },
): ContextMenuEntry[] {
  const failed = item.status === "failed";
  const running = item.status === "running";
  const paused = item.status === "paused";
  const succeeded =
    item.status === "done" ||
    item.status === "completed" ||
    item.status === "success" ||
    item.status === "succeeded";
  const failedOrCanceled = failed || item.status === "canceled";
  const terminal = succeeded || failedOrCanceled;
  const isPipeline = item.type === "pipeline.run";

  const items: ContextMenuEntry[] = [];

  if (succeeded && !isPipeline) {
    items.push({
      id: "jobs.rerun",
      label: t("menu.jobs.rerun"),
      icon: RotateCcw,
      onSelect: () => deps.onRetry(item.id),
    });
  } else {
    items.push({
      id: "jobs.retry",
      label: t("menu.jobs.retry"),
      icon: RefreshCw,
      disabled: !failedOrCanceled,
      onSelect: () => deps.onRetry(item.id),
    });
  }

  if (options.retrySoftwareSupported && canFallbackToSoftware(item.errorCode)) {
    items.push({
      id: "jobs.retrySoftware",
      label: t("menu.jobs.retrySoftware"),
      icon: RotateCcw,
      onSelect: () => deps.onRetrySoftware(item.id),
    });
  }

  if (options.pauseSupported && (running || paused)) {
    items.push(
      paused
        ? {
            id: "jobs.resume",
            label: t("menu.jobs.resume"),
            icon: Play,
            onSelect: () => deps.onResume(item.id),
          }
        : {
            id: "jobs.pause",
            label: t("menu.jobs.pause"),
            icon: Pause,
            onSelect: () => deps.onPause(item.id),
          },
    );
  }

  items.push("separator", {
    id: "jobs.cancel",
    label: t("menu.jobs.cancel"),
    icon: Ban,
    danger: true,
    disabled: terminal,
    onSelect: () => deps.onCancel(item.id),
  });

  if (terminal && deps.onDelete) {
    items.push({
      id: "jobs.delete",
      label: t("menu.jobs.delete"),
      icon: Trash2,
      danger: true,
      onSelect: () => deps.onDelete?.(item.id),
    });
  }

  // 打开输出目录：路径来自任务产物；桥不在或没有路径时整项隐藏。
  if (item.outputPath && hasOpenOutputFolderAction()) {
    items.push({
      id: "jobs.openOutput",
      label: t("menu.jobs.openOutput"),
      icon: FolderOpen,
      onSelect: () => {
        void openOutputFolder(item.outputPath ?? "").then((result) => deps.onResult(result));
      },
    });
  }

  // 复制错误详情：只对失败项有意义，但仍然给"复制任务 ID"作为后备。
  if (hasCopyTextAction()) {
    if (item.errorMessage) {
      items.push({
        id: "jobs.copyError",
        label: t("menu.jobs.copyError"),
        icon: Copy,
        onSelect: () => {
          void copyTextToClipboard(item.errorMessage ?? "").then((result) =>
            deps.onResult(result, t("menu.copied")),
          );
        },
      });
    }
    items.push({
      id: "jobs.copyId",
      label: t("menu.jobs.copyId"),
      icon: Copy,
      onSelect: () => {
        void copyTextToClipboard(item.id).then((result) => deps.onResult(result, t("menu.copied")));
      },
    });
  }

  return items;
}

/** 导出队列：`export.queue.*` 全套（M4 已冻结契约，后端 M5 注册）。 */
export function buildExportQueueMenu(item: QueueItem, deps: QueueMenuDeps): ContextMenuEntry[] {
  const paused = item.status === "paused";
  const running = item.status === "running";
  const terminal = item.status === "done" || item.status === "canceled";
  const failed = item.status === "failed";

  const items: ContextMenuEntry[] = [
    {
      id: "queue.retry",
      label: t("menu.queue.retry"),
      icon: RefreshCw,
      disabled: !(failed || item.status === "canceled"),
      onSelect: () => deps.onRetry(item.id),
    },
  ];

  if (canFallbackToSoftware(item.errorCode)) {
    items.push({
      id: "queue.retrySoftware",
      label: t("menu.queue.retrySoftware"),
      icon: RotateCcw,
      onSelect: () => deps.onRetrySoftware(item.id),
    });
  }

  items.push(
    paused
      ? {
          id: "queue.resume",
          label: t("menu.queue.resume"),
          icon: Play,
          disabled: !paused,
          onSelect: () => deps.onResume(item.id),
        }
      : {
          id: "queue.pause",
          label: t("menu.queue.pause"),
          icon: Pause,
          disabled: !running,
          onSelect: () => deps.onPause(item.id),
        },
    "separator",
    {
      id: "queue.cancel",
      label: t("menu.queue.cancel"),
      icon: Ban,
      danger: true,
      disabled: terminal,
      onSelect: () => deps.onCancel(item.id),
    },
  );

  if (hasOpenOutputFolderAction()) {
    items.push({
      id: "queue.openOutput",
      label: t("menu.queue.openOutput"),
      icon: FolderOpen,
      disabled: !item.outputPath,
      onSelect: () => {
        if (!item.outputPath) return;
        void openOutputFolder(item.outputPath).then((result) => deps.onResult(result));
      },
    });
  }

  if (item.errorMessage && hasCopyTextAction()) {
    items.push({
      id: "queue.copyError",
      label: t("menu.queue.copyError"),
      icon: Copy,
      onSelect: () => {
        void copyTextToClipboard(item.errorMessage ?? "").then((result) => deps.onResult(result, t("menu.copied")));
      },
    });
  }

  return items;
}

/** 队列错误的可读摘要：结构化码 + 原文，供「复制错误详情」使用。 */
export function formatQueueError(item: QueueItem): string {
  const parts = [item.title, item.id];
  if (item.errorCode) parts.push("[" + item.errorCode + "]");
  if (item.errorMessage) parts.push(item.errorMessage);
  return parts.filter(Boolean).join("\n");
}

/** 清除已完成（队列级动作，不针对单条）。 */
export const QUEUE_TERMINAL_STATUSES = ["done", "canceled"] as const;
export const QUEUE_ICONS = { Trash2 };
