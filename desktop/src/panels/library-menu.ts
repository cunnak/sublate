/**
 * library-menu.ts —— 素材库条目的右键菜单构建（M4-4 第 1 类上下文）。
 * ---------------------------------------------------------------------------
 * 菜单项与 D7 第 2 条第 1 项逐条对应：
 *   打开字幕 / 总结 / 切片工作区、资源管理器定位、复制绝对路径、
 *   默认播放器打开、生成 / 清理代理预览、归档、删除。
 *
 * OS 三件套（定位 / 播放器 / 复制）走 `system/os-actions.ts`：桥不在时**整项隐藏**
 * （D14 §14.2 允许「隐藏或禁用」，隐藏更干净——菜单里不该有点了没反应的项）。
 *
 * 后端能力边界（M4 阶段如实标注，绝不造空实现）：
 *   - 定位 / 复制 / 播放器 / 归档 / 代理：真实可用；
 *   - 删除：`library.delete_preview` + `library.delete_many` 且 `delete_many` 要求
 *     先看过预览、数量对得上——这条两步确认在 M6 的素材库页才接全，本轮点删除只
 *     提示"删除确认在 M6 接入"，不做半截删除（半截删除比不做更危险）。
 */
import {
  Archive,
  ArchiveRestore,
  Captions,
  Clapperboard,
  Copy,
  Film,
  FolderOpen,
  Mic,
  NotebookPen,
  Play,
  Scissors,
  Trash2,
  Wand2,
  Workflow,
} from "lucide-react";

import type { StageKey } from "../../shared/ipc-contract";
import { t } from "../i18n";
import type { ContextMenuEntry } from "../components/ui/ContextMenu";
import { bindingFor, type KeymapRow } from "../keymap/engine";
import type { PresetBindings } from "../keymap/presets";
import { callRawRpc, callRpc } from "../system/rpc";
import {
  copyTextToClipboard,
  hasCopyTextAction,
  hasOpenPathAction,
  hasRevealAction,
  openWithSystemDefault,
  revealInFileManager,
  type OsActionResult,
} from "../system/os-actions";

/** 素材库条目在菜单里需要的最小字段。 */
export interface LibraryMenuTarget {
  id: string;
  title: string;
  /** 落盘根目录（`library.list` 的 `root_dir`）。 */
  rootPath: string;
  /** 源视频绝对路径（可能为空：只有字幕、还没下载视频的项目）。 */
  sourcePath: string;
  archived?: boolean;
  /** 代理状态；`ready` 时"生成"变"清理"。 */
  proxyState?: string;
}

export interface LibraryMenuDeps {
  onOpenStage: (stage: StageKey, projectId: string) => void;
  onArchive: (projectId: string, archived: boolean) => void;
  onDelete: (projectId: string) => void;
  onProxyCreate: (projectId: string) => void;
  onProxyClear: (projectId: string) => void;
  /**
   * 转录（#3 双入口之一）。
   * 可选：素材库面板之外的挂载点（比如还没接转录的旧宿主）不传就没有这一项，
   * 而不是给一个点了没反应的菜单行。
   */
  onTranscribe?: (projectId: string) => void;
  /** 运行处理模式（D3 入口）：宿主不传就没有这一项。 */
  onRunMode?: (projectId: string) => void;
  onResult: (result: OsActionResult, successText?: string) => void;
  /** 当前方案映射，用于给「打开字幕工作区」等项配角标。 */
  bindings: PresetBindings;
}

/** 菜单里该显示的快捷键：命令存在且已绑定才给角标。 */
function shortcutFor(rows: KeymapRow[], bindings: PresetBindings, commandId: string): string {
  if (!rows.some((row) => row.command.id === commandId)) return "";
  return bindingFor(bindings, commandId);
}

export function buildLibraryMenu(
  target: LibraryMenuTarget,
  deps: LibraryMenuDeps,
  rows: KeymapRow[] = [],
): ContextMenuEntry[] {
  const hasPath = Boolean(target.sourcePath || target.rootPath);
  const revealPath = target.sourcePath || target.rootPath;
  const proxyReady = target.proxyState === "ready" || target.proxyState === "building";

  const items: ContextMenuEntry[] = [];
  // 转录项只在宿主真的接了回调时出现：菜单里不该有点了没反应的行。
  const transcribe = deps.onTranscribe;
  if (transcribe) {
    items.push({
      id: "library.transcribe",
      label: t("menu.library.transcribe"),
      icon: Mic,
      onSelect: () => transcribe(target.id),
    });
  }
  const runMode = deps.onRunMode;
  if (runMode) {
    items.push({
      id: "library.runMode",
      label: t("library.runMode"),
      icon: Workflow,
      onSelect: () => runMode(target.id),
    });
  }
  items.push(
    {
      id: "library.openSubtitle",
      label: t("menu.library.openSubtitle"),
      icon: Captions,
      onSelect: () => deps.onOpenStage("subtitle", target.id),
    },
    {
      id: "library.openSummary",
      label: t("menu.library.openSummary"),
      icon: NotebookPen,
      onSelect: () => deps.onOpenStage("summary", target.id),
    },
    {
      id: "library.openClip",
      label: t("menu.library.openClip"),
      icon: Scissors,
      onSelect: () => deps.onOpenStage("clip", target.id),
    },
    "separator",
  );

  // OS 三件套：桥不在时整项不出现，而不是留一个永远灰着的项。
  if (hasPath && hasRevealAction()) {
    items.push({
      id: "library.reveal",
      label: t("menu.library.reveal"),
      icon: FolderOpen,
      shortcut: shortcutFor(rows, deps.bindings, "global.search"),
      onSelect: () => {
        void revealInFileManager(revealPath).then((result) => deps.onResult(result));
      },
    });
  }
  if (hasPath && hasCopyTextAction()) {
    items.push({
      id: "library.copyPath",
      label: t("menu.library.copyPath"),
      icon: Copy,
      onSelect: () => {
        void copyTextToClipboard(revealPath).then((result) => deps.onResult(result, t("menu.copied")));
      },
    });
  }
  if (target.sourcePath && hasOpenPathAction()) {
    items.push({
      id: "library.openPlayer",
      label: t("menu.library.openPlayer"),
      icon: Play,
      onSelect: () => {
        void openWithSystemDefault(target.sourcePath).then((result) => deps.onResult(result));
      },
    });
  }
  if (items[items.length - 1] !== "separator") items.push("separator");

  // 代理预览：已有就变成"清理"，否则是"生成"。任务书要求两项都在菜单里，
  // 这里用同一位置的状态切换，避免出现两个永远有一项灰着的按钮。
  if (proxyReady) {
    items.push({
      id: "library.proxyClear",
      label: t("menu.library.proxyClear"),
      icon: Wand2,
      onSelect: () => deps.onProxyClear(target.id),
    });
  } else {
    items.push({
      id: "library.proxyCreate",
      label: t("menu.library.proxyCreate"),
      icon: Wand2,
      onSelect: () => deps.onProxyCreate(target.id),
    });
  }

  items.push(
    {
      id: "library.archive",
      label: target.archived ? t("menu.library.unarchive") : t("menu.library.archive"),
      icon: target.archived ? ArchiveRestore : Archive,
      onSelect: () => deps.onArchive(target.id, !target.archived),
    },
    "separator",
    {
      id: "library.delete",
      label: t("menu.library.delete"),
      icon: Trash2,
      danger: true,
      onSelect: () => deps.onDelete(target.id),
    },
  );

  return items;
}

/**
 * 归档 / 取消归档：真实调用 `library.archive`。
 * 失败时把后端错误交给调用方展示，不静默。
 *
 * 走 `callRawRpc`（`system/rpc.ts` 的未命名空间出口）：`library.archive` 是 sidecar
 * 已注册的既有 RPC，但不在 `WbRpcMethodMap` 的冻结面里（D12/D14 只追加本轮真正需要
 * 的条目）。这里不新开通道、不改契约，也不给它补类型条目——补了等于私自扩冻结面。
 */
export async function archiveLibraryItem(projectId: string, archived: boolean): Promise<void> {
  await callRawRpc("library.archive", { ids: [projectId], archived });
}

/** 代理预览状态（`media.proxy.status`）；M5 前该 RPC 未注册时返回 null 并静默。 */
export async function fetchProxyState(projectId: string): Promise<string | null> {
  try {
    const status = await callRpc("media.proxy.status", { project_id: projectId });
    return typeof status?.status === "string" ? status.status : null;
  } catch {
    return null;
  }
}

/** 素材库空态/图标常量的集中出口，供面板渲染复用。 */
export const LIBRARY_ICONS = {
  video: Film,
  subtitle: Captions,
  clip: Clapperboard,
};
