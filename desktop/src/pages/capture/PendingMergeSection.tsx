/**
 * PendingMergeSection.tsx —— 待合并片段清单（Sublate Parity 批次 1 · #2）。
 * ---------------------------------------------------------------------------
 * 真源是 `video_workbench/web/js/pages/newtask.js` 的 `paintMergeCard` +
 * `evaluateMergePreflight` + `confirmMerge`。这里只做渲染与事件回调，
 * **判定一律走 `capture-logic.evaluateMergePreflight`**（缺失/坏文件对所有模式
 * 都阻断、quick 模式下规格不一致阻断、auto 自己降级），不在组件里重写第二份。
 *
 * 显示条件由父组件给：`steps[0].module === "merge.run"`、后端真有待确认队列、
 * 或用户手里已经有本地片段——三者任一成立才长出这一块。
 */
import { useMemo, type ReactNode, type RefObject } from "react";
import { ArrowDown, ArrowUp, FolderPlus, GripVertical, Play, Trash2, XCircle } from "lucide-react";

import { truncatePathMiddle } from "../../../shared/path-utils";
import { Select } from "../../components/ui/Select";
import { Icon } from "../../components/ui/Icon";
import { useFlipReorder } from "../../components/ui/use-flip-reorder";
import { PageSection } from "../business-shared";
import { t, type I18nKey } from "../../i18n";
import {
  evaluateMergePreflight,
  type MergePreflightPayload,
  type MergeSegmentView,
  type MergePreflightVerdict,
} from "../capture-logic";

/** 拼接模式三档（后端 `merge_start` / `task_mode.confirm_merge` 只认这三个）。 */
const MODE_OPTIONS: ReadonlyArray<{ value: string; key: I18nKey }> = [
  { value: "auto", key: "capture.merge.mode.auto" },
  { value: "quick", key: "capture.merge.mode.quick" },
  { value: "precise", key: "capture.merge.mode.precise" },
];

export interface PendingMergeSectionProps {
  visible: boolean;
  segments: MergeSegmentView[];
  mode: string;
  title: string;
  /** `merge.preflight` 的载荷；没请求过 / 失败时为 null。 */
  preflight: MergePreflightPayload | null;
  preflightBusy: boolean;
  preflightError: string;
  busy: boolean;
  /** 是否有后端待确认记录（有才能走 `task_mode.cancel_merge`）。 */
  hasPendingId: boolean;
  /** 跨页「去确认合并」带来的聚焦 id 与高亮态。 */
  focusPendingId: string;
  highlighted: boolean;
  sectionRef: RefObject<HTMLDivElement | null>;
  onAddLocal: () => void;
  onMove: (index: number, dir: number) => void;
  onReorder?: (nextSegments: MergeSegmentView[]) => void;
  onRemove: (index: number) => void;
  onModeChange: (mode: string) => void;
  onTitleChange: (title: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

interface PreflightLine {
  text: string;
  tone: "pending" | "ok" | "warn";
}

/** 预检结论 → 一句界面文案（语义码 → 字典，不在组件里拼中文）。 */
function preflightLine(
  verdict: MergePreflightVerdict,
  mode: string,
  payload: MergePreflightPayload | null,
  busy: boolean,
  error: string,
): PreflightLine | null {
  if (verdict.reason === "tooFew") return null;
  if (busy) return { text: t("capture.merge.preflight.busy"), tone: "pending" };
  if (error) return { text: error, tone: "warn" };
  if (!payload) return null;

  const estimate = verdict.estimate
    ? t("capture.merge.preflight.estimate", {
        size: verdict.estimate.size_text,
        seconds: verdict.estimate.seconds_text,
      })
    : "";
  const fields = verdict.differenceLabels.join(t("common.enumSep")) || t("capture.merge.preflight.diffFallback");

  if (verdict.reason === "badFiles") {
    return { text: t("capture.merge.preflight.badFiles", { count: verdict.badCount }), tone: "warn" };
  }
  if (verdict.reason === "quickMismatch") {
    return { text: t("capture.merge.preflight.quickBlocked", { fields }), tone: "warn" };
  }
  if (mode === "quick") return { text: t("capture.merge.preflight.quickOk", { estimate }), tone: verdict.tone };
  if (mode === "precise") return { text: t("capture.merge.preflight.precise", { estimate }), tone: verdict.tone };
  return {
    text:
      verdict.resolvedMode === "quick"
        ? t("capture.merge.preflight.autoQuick", { estimate })
        : t("capture.merge.preflight.autoPrecise", { fields, estimate }),
    tone: verdict.tone,
  };
}

export function PendingMergeSection({
  visible,
  segments,
  mode,
  title,
  preflight,
  preflightBusy,
  preflightError,
  busy,
  hasPendingId,
  focusPendingId,
  highlighted,
  sectionRef,
  onAddLocal,
  onMove,
  onReorder,
  onRemove,
  onModeChange,
  onTitleChange,
  onConfirm,
  onCancel,
}: PendingMergeSectionProps): ReactNode {
  const rowIds = useMemo(() => {
    const counts = new Map<string, number>();
    return segments.map((seg) => {
      const seen = counts.get(seg.path) ?? 0;
      counts.set(seg.path, seen + 1);
      return seen === 0 ? seg.path : `${seg.path}#${seen}`;
    });
  }, [segments]);

  const { registerItem, onItemPointerDown, prepareFlip, drag } = useFlipReorder<MergeSegmentView>({
    items: segments,
    getId: (_seg, idx) => rowIds[idx] ?? String(idx),
    onReorder: (nextItems) => {
      onReorder?.(nextItems);
    },
    handleSelector: ".wb-capture-merge__handle",
    ignoreSelector: "button, input, a",
    disabled: !onReorder || segments.length <= 1,
  });

  if (!visible) return null;

  const verdict = evaluateMergePreflight(preflight, {
    mode,
    segmentCount: segments.length,
    busy: preflightBusy,
    error: preflightError,
  });
  const line = preflightLine(verdict, mode, preflight, preflightBusy, preflightError);
  const items = Array.isArray(preflight?.items) ? preflight?.items ?? [] : [];

  return (
    <div
      ref={sectionRef}
      tabIndex={-1}
      className={["wb-capture-merge", highlighted ? "wb-capture-merge--focus" : ""].filter(Boolean).join(" ")}
      data-testid="capture-merge-section"
      data-focus-pending={focusPendingId || undefined}
    >
      <PageSection
        title={t("capture.merge.title")}
        hint={focusPendingId ? t("capture.merge.focus") : undefined}
        actions={
          <span className="wb-status-pill" data-tone="muted" data-testid="capture-merge-count">
            {t("capture.merge.count", { count: segments.length })}
          </span>
        }
      >
        <div className="wb-capture-merge__tools">
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="capture-merge-add-local"
            disabled={busy}
            onClick={onAddLocal}
          >
            <Icon icon={FolderPlus} size={15} />
            <span>{t("capture.merge.addLocal")}</span>
          </button>
          <label className="wb-field wb-field--inline wb-capture-merge__title">
            <span className="wb-field__label">{t("capture.merge.titleLabel")}</span>
            <input
              className="wb-input"
              data-testid="capture-merge-title"
              value={title}
              placeholder={t("capture.merge.titlePlaceholder")}
              onChange={(event) => onTitleChange(event.target.value)}
            />
          </label>
          <label className="wb-field wb-field--inline">
            <span className="wb-field__label">{t("capture.merge.modeLabel")}</span>
            <Select
              value={mode}
              onValueChange={onModeChange}
              options={MODE_OPTIONS.map((option) => ({ value: option.value, label: t(option.key) }))}
              ariaLabel={t("capture.merge.modeLabel")}
              triggerTestId="capture-merge-mode"
            />
          </label>
        </div>

        <ul className="wb-capture-merge__list" data-testid="capture-merge-list">
          {segments.map((segment, index) => {
            const rowId = rowIds[index] ?? String(index);
            const item = items[index] as Record<string, unknown> | undefined;
            const bad = item?.ok === false;
            return (
              <li
                key={rowId}
                ref={(el) => registerItem(rowId, el)}
                className="wb-capture-merge__row"
                data-flip-placeholder={drag?.id === rowId ? "true" : undefined}
                onPointerDown={(event) => onItemPointerDown(event, index, rowId)}
              >
                <span className="wb-capture-merge__handle" aria-hidden="true">
                  <Icon icon={GripVertical} size={13} />
                </span>
                <span className="wb-capture-merge__no">{index + 1}</span>
                <span className="wb-capture-merge__name">
                  <span className="wb-mono" title={segment.path}>
                    {segment.label || truncatePathMiddle(segment.path, 64)}
                  </span>
                  {bad ? (
                    <span className="wb-status-pill" data-tone="danger">
                      {String(item?.error ?? "") || t("merge.bad")}
                    </span>
                  ) : null}
                </span>
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid={"capture-merge-up-" + index}
                  disabled={index === 0}
                  onClick={() => {
                    prepareFlip();
                    onMove(index, -1);
                  }}
                >
                  <Icon icon={ArrowUp} size={14} />
                  <span>{t("merge.up")}</span>
                </button>
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid={"capture-merge-down-" + index}
                  disabled={index >= segments.length - 1}
                  onClick={() => {
                    prepareFlip();
                    onMove(index, 1);
                  }}
                >
                  <Icon icon={ArrowDown} size={14} />
                  <span>{t("merge.down")}</span>
                </button>
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid={"capture-merge-remove-" + index}
                  onClick={() => {
                    prepareFlip();
                    onRemove(index);
                  }}
                >
                  <Icon icon={Trash2} size={14} />
                  <span>{t("merge.remove")}</span>
                </button>
              </li>
            );
          })}
          {segments.length === 0 ? (
            <li className="wb-page__empty-inline">{t("capture.merge.empty")}</li>
          ) : null}
        </ul>

        {line ? (
          <div
            className="wb-capture-merge__preflight"
            data-tone={line.tone}
            data-testid="capture-merge-preflight"
            role="status"
          >
            {line.text}
          </div>
        ) : null}

        <div className="wb-page__actions">
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid="capture-merge-cancel"
            disabled={busy || (!hasPendingId && segments.length === 0)}
            onClick={onCancel}
          >
            <Icon icon={XCircle} size={15} />
            <span>{t("capture.merge.cancel")}</span>
          </button>
          <button
            type="button"
            className="wb-button wb-button--primary"
            data-testid="capture-merge-confirm"
            disabled={busy || segments.length < 2 || verdict.blocked}
            onClick={onConfirm}
          >
            <Icon icon={Play} size={15} />
            <span>{t("capture.merge.confirm", { count: segments.length })}</span>
          </button>
        </div>
      </PageSection>
    </div>
  );
}
