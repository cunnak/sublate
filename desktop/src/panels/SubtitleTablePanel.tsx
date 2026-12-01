/**
 * SubtitleTablePanel.tsx —— 字幕逐行表（M4-4 第 2 类上下文的真实挂载点）。
 * ---------------------------------------------------------------------------
 * 三件事：
 *   1. 真实读 `subtitle.get`（按当前激活项目），有字幕就列出来，没有就给空态；
 *   2. 行的点击语义走 `subtitle-selection.ts`（普通 / Ctrl 切换 / Shift 连选）；
 *   3. 右键挂 `ContextMenu`，菜单由 `subtitle-menu.ts` 构建——批量时顶部显示
 *      「已选 N 行」，可用性按选中集合现算。
 *
 * 只在需要时调后端：AG 优化走 `subtitle.optimize`，分割走 `subtitle.split`。
 * 本轮不做本地乐观更新（M5 的历史栈会接管撤销语义），成功后重拉一次列表。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, Captions, Check } from "lucide-react";

import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { DropZone } from "../components/DropZone";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { useActiveProject } from "../workspace/active-project";
import { buildSubtitleMenu, splitPointOf, type SubtitleMenuRow } from "./subtitle-menu";
import {
  applySelection,
  emptySelection,
  gestureFromModifiers,
  selectionForContextMenu,
  type SelectionState,
} from "./subtitle-selection";
import { useMenuFeedback } from "./use-menu-feedback";

/** 后端字幕段的一个可渲染形状（`subtitle.get` 的 items）。 */
interface RawSegment {
  id?: unknown;
  start?: unknown;
  end?: unknown;
  text?: unknown;
  key?: unknown;
}

function toNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** `subtitle.get` 的返回形状在不同版本里是 `{items}` 或裸数组，两种都认。 */
export function normalizeSegments(raw: unknown): SubtitleMenuRow[] {
  const items: RawSegment[] = Array.isArray(raw)
    ? (raw as RawSegment[])
    : Array.isArray((raw as { items?: unknown })?.items)
      ? ((raw as { items: RawSegment[] }).items ?? [])
      : [];
  return items.map((item, index) => ({
    id: String(item.id ?? "seg-" + index),
    index,
    start: toNumber(item.start),
    end: toNumber(item.end),
    text: typeof item.text === "string" ? item.text : "",
    keyMarked: Boolean(item.key),
  }));
}

/** 毫秒 → `MM:SS.mmm`（表格里显示时间码，不引第三方）。 */
export function formatTimecode(seconds: number): string {
  const total = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  const secs = Math.floor(rest);
  const millis = Math.round((rest - secs) * 1000);
  const pad = (value: number, width: number): string => String(value).padStart(width, "0");
  return pad(minutes, 2) + ":" + pad(secs, 2) + "." + pad(millis, 3);
}

export function SubtitleTablePanel(): ReactNode {
  const { project, offline, error: projectError } = useActiveProject();
  const feedback = useMenuFeedback();
  const [rows, setRows] = useState<SubtitleMenuRow[]>([]);
  const [selection, setSelection] = useState<SelectionState>(emptySelection);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const projectId = project?.id ?? "";

  const load = useCallback(async (): Promise<void> => {
    if (!projectId || !hasDesktopBridge()) {
      setRows([]);
      return;
    }
    setLoading(true);
    try {
      const result = await callRawRpc("subtitle.get", { id: projectId });
      setRows(normalizeSegments(result));
      setError(null);
    } catch (caught) {
      setRows([]);
      setError(resolveUnknownError(caught));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    // 换项目即清选择：否则会把上一个项目的行 id 带进新项目的批量操作。
    setSelection(emptySelection());
  }, [projectId]);

  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);

  const handleRowClick = (event: React.MouseEvent<HTMLDivElement>, rowId: string): void => {
    const gesture = gestureFromModifiers({
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
    });
    setSelection((current) => applySelection(current, rowIds, rowId, gesture));
  };

  // 右键前先收敛选择，菜单里的"已选 N 行"与批量作用范围才与用户预期一致。
  const prepareContext = (rowId: string): void => {
    const next = selectionForContextMenu(selection, rowId);
    if (next.selection !== selection) setSelection(next.selection);
  };

  const onSplit = (rowId: string): void => {
    const row = rows.find((item) => item.id === rowId);
    if (!row || !projectId) return;
    void callRawRpc("subtitle.split", { id: projectId, at: splitPointOf(row) })
      .then(() => load())
      .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
  };

  const onOptimize = (ids: string[]): void => {
    if (!projectId || !ids.length) return;
    void Promise.allSettled(ids.map((id) => callRawRpc("subtitle.optimize", { id: projectId, seg_id: id })))
      .then((results) => {
        const failed = results.filter((item) => item.status === "rejected").length;
        if (failed) feedback.reportText(resolveUnknownError((results.find((item) => item.status === "rejected") as PromiseRejectedResult | undefined)?.reason), "danger");
        else feedback.reportText(t("menu.action.unavailable"), "ok");
        return load();
      })
      .catch((caught: unknown) => feedback.reportText(resolveUnknownError(caught), "danger"));
  };

  const menuGroups = (rowId: string) =>
    buildSubtitleMenu({
      selected: selection.selected.includes(rowId) ? selection.selected : [rowId],
      rows,
      onSplit,
      onOptimize,
      // 重点标记 / 合并 / 插入 / 删除都依赖 M5 的 subtitle.op + 历史栈；
      // 传 null 让菜单如实禁用而不是"点了没反应"。
      onToggleKey: null,
      onMergeNext: null,
      onInsert: null,
      onDelete: null,
    });

  if (offline || projectError) {
    return (
      <div className="wb-panel" data-panel="subtitle.table">
        <div className="wb-panel__body">
          <div className="wb-empty" data-testid="subtitle-offline">
            <span className="wb-empty__title">
              <Icon icon={AlertTriangle} size={13} /> {t(offline ? "app.offline" : "topbar.project.error")}
            </span>
            {projectError ? <span className="wb-empty__hint">{projectError}</span> : null}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="wb-panel" data-panel="subtitle.table">
      <DropZone stage="subtitle" className="wb-panel__body wb-subtitle">
        {selection.selected.length > 1 ? (
          <div className="wb-subtitle__bulk" data-testid="subtitle-bulk-bar">
            {t("menu.subtitle.selected", { count: selection.selected.length })}
          </div>
        ) : null}
        {loading && !rows.length ? (
          <p className="wb-muted">{t("topbar.project.loading")}</p>
        ) : null}
        {!loading && !rows.length ? (
          <div className="wb-empty" data-testid="subtitle-empty">
            <span className="wb-empty__title">
              <Icon icon={Captions} size={13} /> {t("drop.stageHint.subtitle")}
            </span>
          </div>
        ) : null}
        {rows.length ? (
          <div className="wb-subtitle__list" role="listbox" aria-multiselectable="true" data-testid="subtitle-rows">
            {rows.map((row) => {
              const selected = selection.selected.includes(row.id);
              return (
                <ContextMenu
                  key={row.id}
                  items={menuGroups(row.id)}
                  contentTestId="subtitle-context-menu"
                  maxWidth={300}
                  triggerTestId={"subtitle-row-" + row.id}
                >
                  <div
                    className="wb-subtitle__row"
                    data-seg-id={row.id}
                    data-selected={selected ? "true" : undefined}
                    role="option"
                    aria-selected={selected}
                    tabIndex={0}
                    onMouseDown={(event) => {
                      // 右键（button 2）走这里的收敛；左键走标准手势。
                      if (event.button === 2) {
                        prepareContext(row.id);
                        return;
                      }
                      if (event.button === 0) handleRowClick(event, row.id);
                    }}
                    onContextMenu={() => prepareContext(row.id)}
                    onKeyDown={(event) => {
                      if (event.key === " " || event.key === "Enter") {
                        event.preventDefault();
                        setSelection((current) => applySelection(current, rowIds, row.id, "toggle"));
                      }
                    }}
                  >
                    <span className="wb-subtitle__tc tnum">{formatTimecode(row.start)}</span>
                    <span className="wb-subtitle__text">{row.text}</span>
                    {row.keyMarked ? (
                      <span className="wb-subtitle__key" aria-hidden="true">
                        <Icon icon={Check} size={11} />
                      </span>
                    ) : null}
                  </div>
                </ContextMenu>
              );
            })}
          </div>
        ) : null}
        {error ? <p className="wb-muted">{error}</p> : null}
        {feedback.node}
      </DropZone>
    </div>
  );
}
