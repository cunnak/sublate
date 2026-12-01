/**
 * timeline-menu.ts —— 时间轴 / 片段右键菜单构建（M4-4 第 3 类上下文）。
 * ---------------------------------------------------------------------------
 * D7 第 2 条第 3 项逐条对应：在播放头分割、设入点/出点、吸附当前句边界、
 * 删除片段、导出此片段、在资源管理器中定位源文件。
 *
 * 每个菜单项都挂当前方案的组合键角标（`mark.in` → I、`edit.splitAtPlayhead` → Ctrl+K
 * 等），让"右键菜单"同时充当"这个键是干什么的"的可发现性入口——这也是 D7 把
 * 快捷键提示放进右键菜单的原因。
 */
import {
  ArrowDownToLine,
  ArrowUpToLine,
  FolderOpen,
  Scissors,
  Send,
  Split,
  Trash2,
  Magnet,
} from "lucide-react";

import { t } from "../i18n";
import type { ContextMenuEntry, ContextMenuGroup } from "../components/ui/ContextMenu";
import { bindingFor } from "../keymap/engine";
import type { PresetBindings } from "../keymap/presets";
import { copyTextToClipboard, hasRevealAction, revealInFileManager, type OsActionResult } from "../system/os-actions";

export interface TimelineMenuDeps {
  /** 播放头毫秒位置。 */
  playheadMs: number;
  /** 当前选中片段 id（无选中时删除/导出禁用）。 */
  clipId: string | null;
  /** 该片段的源文件绝对路径（定位源文件用）。 */
  sourcePath: string;
  /** 是否具备真实导出源；没有源文件时导出项禁用（不能生成必然失败的队列条目）。 */
  canExport?: boolean;
  /** 导出目标路径（导出此片段后打开/定位用）。 */
  exportPath?: string;
  bindings: PresetBindings;
  onSplitAtPlayhead: () => void;
  onSetIn: () => void;
  onSetOut: () => void;
  onSnapToSentence: () => void;
  onDeleteClip: () => void;
  onExportClip: () => void;
  onResult: (result: OsActionResult, successText?: string) => void;
}

function chord(bindings: PresetBindings, commandId: string): string {
  return bindingFor(bindings, commandId);
}

export function buildTimelineMenu(deps: TimelineMenuDeps): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = [
    {
      id: "timeline.split",
      label: t("menu.timeline.split"),
      icon: Split,
      shortcut: chord(deps.bindings, "edit.splitAtPlayhead"),
      onSelect: deps.onSplitAtPlayhead,
    },
    "separator",
    {
      id: "timeline.setIn",
      label: t("menu.timeline.setIn"),
      icon: ArrowDownToLine,
      shortcut: chord(deps.bindings, "mark.in"),
      onSelect: deps.onSetIn,
    },
    {
      id: "timeline.setOut",
      label: t("menu.timeline.setOut"),
      icon: ArrowUpToLine,
      shortcut: chord(deps.bindings, "mark.out"),
      onSelect: deps.onSetOut,
    },
    {
      id: "timeline.snap",
      label: t("menu.timeline.snapToSentence"),
      icon: Magnet,
      shortcut: chord(deps.bindings, "timeline.toggleSnap"),
      onSelect: deps.onSnapToSentence,
    },
    "separator",
    {
      id: "timeline.export",
      label: t("menu.timeline.export"),
      icon: Send,
      disabled: !(deps.canExport ?? deps.clipId),
      onSelect: deps.onExportClip,
    },
  ];

  // 定位源文件：桥不在时整项不出现（D14 §14.2 的静默降级）。
  if (deps.sourcePath && hasRevealAction()) {
    items.push({
      id: "timeline.revealSource",
      label: t("menu.timeline.revealSource"),
      icon: FolderOpen,
      onSelect: () => {
        void revealInFileManager(deps.sourcePath).then((result) => deps.onResult(result));
      },
    });
  }

  items.push("separator", {
    id: "timeline.delete",
    label: t("menu.timeline.delete"),
    icon: Trash2,
    danger: true,
    shortcut: chord(deps.bindings, "edit.rippleDelete"),
    disabled: !deps.clipId,
    onSelect: deps.onDeleteClip,
  });

  return items;
}

/** 时间轴空白处右键（没有选中片段时的精简菜单）。 */
export function buildTimelineCanvasMenu(deps: TimelineMenuDeps): ContextMenuGroup[] {
  const items: ContextMenuEntry[] = [
    {
      id: "timeline.split",
      label: t("menu.timeline.split"),
      icon: Scissors,
      shortcut: chord(deps.bindings, "edit.splitAtPlayhead"),
      onSelect: deps.onSplitAtPlayhead,
    },
    {
      id: "timeline.setIn",
      label: t("menu.timeline.setIn"),
      icon: ArrowDownToLine,
      shortcut: chord(deps.bindings, "mark.in"),
      onSelect: deps.onSetIn,
    },
    {
      id: "timeline.setOut",
      label: t("menu.timeline.setOut"),
      icon: ArrowUpToLine,
      shortcut: chord(deps.bindings, "mark.out"),
      onSelect: deps.onSetOut,
    },
    {
      id: "timeline.snap",
      label: t("menu.timeline.snapToSentence"),
      icon: Magnet,
      shortcut: chord(deps.bindings, "timeline.toggleSnap"),
      onSelect: deps.onSnapToSentence,
    },
  ];
  if (deps.sourcePath && hasRevealAction()) {
    items.push("separator", {
      id: "timeline.revealSource",
      label: t("menu.timeline.revealSource"),
      icon: FolderOpen,
      onSelect: () => {
        void revealInFileManager(deps.sourcePath).then((result) => deps.onResult(result));
      },
    });
  }
  return [{ id: "timeline.canvas", items }];
}

/**
 * 「吸附当前句边界」的目标时间：取离播放头最近的一条句边界。
 * 纯函数，e2e 可直接断言（任务书 M4-6 明确要求覆盖时间轴吸附）。
 */
export function snapToNearestBoundary(playheadMs: number, boundariesMs: number[]): number {
  if (!boundariesMs.length) return playheadMs;
  let best = boundariesMs[0];
  let bestDistance = Math.abs(best - playheadMs);
  for (const candidate of boundariesMs) {
    const distance = Math.abs(candidate - playheadMs);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** 复制时间码（右键"复制"类动作在时间轴上常用），失败静默。 */
export async function copyTimecode(text: string): Promise<OsActionResult> {
  return copyTextToClipboard(text);
}
