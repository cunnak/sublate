/**
 * useSubtitleKeymap.ts —— #9 字幕台快捷键命令映射（D7 焦点隔离由 Keymap 引擎负责）。
 */
import { useEffect, useRef } from "react";

import { registerCommandRunner } from "../../keymap/store";
import type { Obj } from "../business-shared";
import type { EditableRow } from "./subtitle-page-helpers";

interface UseSubtitleKeymapInput {
  segments: EditableRow[];
  selected: Set<string>;
  /** 过滤/QC 过滤后当前可见的行（与屏幕顺序一致）——上下导航只能在这些行里走。 */
  visibleSegments: EditableRow[];
  activeSegment: EditableRow | null | undefined;
  save: () => void;
  setFindOpen: (open: boolean) => void;
  splitAtPlayhead: (segment: EditableRow) => void;
  mergeAt: (fullIndex: number) => void;
  op: (name: string, extra: Obj) => void;
  setSelected: (next: Set<string>) => void;
  seekToSegment: (segment: { id?: string; startMs: number }) => void;
}

export function useSubtitleKeymap(input: UseSubtitleKeymapInput): void {
  /**
   * 用 ref 保存最新实现，避免把 segments/selected 挂进 keymap store 的模块级
   * 注册表（那会让注册表持有整页状态）。
   */
  const subtitleCommandRef = useRef<(commandId: string) => boolean>(() => false);
  subtitleCommandRef.current = (commandId: string): boolean => {
    const { segments, selected, activeSegment } = input;
    const indexOf = (id: string): number => segments.findIndex((item) => item.id === id);
    const focused = (): EditableRow | null => {
      if (selected.size === 1) {
        const only = Array.from(selected)[0];
        return segments.find((item) => item.id === only) ?? null;
      }
      return activeSegment ?? null;
    };
    if (commandId === "subtitle.save") {
      input.save();
      return true;
    }
    if (commandId === "subtitle.findReplace") {
      input.setFindOpen(true);
      const focus = (attempt: number): void => {
        const node = document.querySelector<HTMLInputElement>('[data-testid="subtitle-find-pattern"]');
        if (node) {
          node.focus();
          node.select();
          return;
        }
        if (attempt < 20) window.setTimeout(() => focus(attempt + 1), 16);
      };
      window.setTimeout(() => focus(0), 0);
      return true;
    }
    if (commandId === "subtitle.splitAtPlayhead") {
      const target = focused();
      if (!target) return true;
      input.splitAtPlayhead(target);
      return true;
    }
    if (commandId === "subtitle.mergeSelected") {
      if (selected.size >= 2) {
        input.op("merge", { segment_ids: Array.from(selected) });
        return true;
      }
      const target = focused();
      const at = target ? indexOf(target.id) : -1;
      if (at >= 0) input.mergeAt(at);
      return true;
    }
    if (commandId === "subtitle.selectPrev" || commandId === "subtitle.selectNext") {
      const step = commandId === "subtitle.selectPrev" ? -1 : 1;
      const visibleSegments = input.visibleSegments;
      const visibleAt = (id: string): number => visibleSegments.findIndex((item) => item.id === id);
      const target = focused();
      const at = target ? visibleAt(target.id) : -1;
      const next =
        at < 0
          ? step > 0
            ? visibleSegments[0]
            : visibleSegments[visibleSegments.length - 1]
          : visibleSegments[Math.min(visibleSegments.length - 1, Math.max(0, at + step))];
      if (!next) return true;
      input.setSelected(new Set([next.id]));
      input.seekToSegment(next);
      return true;
    }
    return false;
  };

  useEffect(() => registerCommandRunner((commandId) => {
    subtitleCommandRef.current(commandId);
  }), []);
}
