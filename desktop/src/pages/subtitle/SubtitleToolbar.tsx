/**
 * SubtitleToolbar.tsx —— 字幕台单层主操作条（搜索 / 统计 / 查找替换 / 优化 / 翻译 / 更多 / 检查器 / 保存）。
 */
import type { ReactNode } from "react";
import {
  ChevronDown,
  Ellipsis,
  Languages,
  Mic,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Replace,
  Save,
  Scissors,
  Sparkles,
} from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { Popover } from "../../components/ui/Popover";
import { Select } from "../../components/ui/Select";
import { useRefreshSpin } from "../../components/ui/useRefreshSpin";
import { t } from "../../i18n";
import { pickNumber, type Obj } from "../business-shared";
import { LAYOUTS, TARGETS, TRANSLATE_MODES, type EditableRow } from "./subtitle-page-helpers";

interface SubtitleToolbarProps {
  segments: EditableRow[];
  stats: Obj;
  filter: string;
  onFilterChange: (value: string) => void;
  busy: boolean;
  dirty: boolean;
  findOpen: boolean;
  onToggleFind: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  optimizeContext: string;
  onOptimizeContextChange: (value: string) => void;
  optimizeAutoApply: boolean;
  onOptimizeAutoApplyChange: (value: boolean) => void;
  onStartOptimize: () => void;
  target: string;
  onTargetChange: (value: string) => void;
  layout: string;
  onLayoutChange: (value: string) => void;
  translateMode: string;
  onTranslateModeChange: (value: string) => void;
  translateContext: string;
  onTranslateContextChange: (value: string) => void;
  onLoadTranslationDraft: (chosenTarget: string) => void;
  onStartTranslate: () => void;
  shiftMs: number;
  onShiftMsChange: (value: number) => void;
  onApplyShift: () => void;
  onStartSplit: () => void;
  onOpenTranscribe: () => void;
  onRollback: () => void;
  state: { reload: () => void };
  onSave: () => void;
}

export function SubtitleToolbar({
  segments,
  stats,
  filter,
  onFilterChange,
  busy,
  dirty,
  findOpen,
  onToggleFind,
  inspectorOpen,
  onToggleInspector,
  optimizeContext,
  onOptimizeContextChange,
  optimizeAutoApply,
  onOptimizeAutoApplyChange,
  onStartOptimize,
  target,
  onTargetChange,
  layout,
  onLayoutChange,
  translateMode,
  onTranslateModeChange,
  translateContext,
  onTranslateContextChange,
  onLoadTranslationDraft,
  onStartTranslate,
  shiftMs,
  onShiftMsChange,
  onApplyShift,
  onStartSplit,
  onOpenTranscribe,
  onRollback,
  state,
  onSave,
}: SubtitleToolbarProps): ReactNode {
  const refreshSpin = useRefreshSpin();
  return (
    <div className="wb-page__toolbar wb-page__toolbar--dense" role="toolbar" aria-label={t("subtitle.toolbar.label")} data-testid="subtitle-toolbar">
      <input
        className="wb-input wb-input--search"
        data-testid="subtitle-search"
        value={filter}
        placeholder={t("subtitle.search.placeholder")}
        onChange={(event) => onFilterChange(event.target.value)}
      />
      <span className="wb-page__stat" data-testid="subtitle-stats">
        {t(segments.length === 1 ? "subtitle.stats.one" : "subtitle.stats", {
          count: segments.length,
          chars:
            pickNumber(stats, ["chars"]) ||
            segments.reduce((total, segment) => total + segment.text.length, 0),
        })}
      </span>
      <span className="wb-page__spacer" />
      <button
        type="button"
        className="wb-button wb-button--ghost"
        aria-pressed={findOpen}
        disabled={busy}
        data-testid="subtitle-find-toggle"
        onClick={onToggleFind}
      >
        <Icon icon={Replace} size={15} />
        <span>{t("subtitle.findReplace.toggle")}</span>
      </button>
      <Popover
        align="end"
        triggerTestId="subtitle-optimize-trigger"
        contentTestId="subtitle-optimize-popover"
        contentClassName="wb-sub-popover"
        trigger={
          <button type="button" className="wb-button wb-button--ghost" disabled={busy}>
            <Icon icon={Sparkles} size={15} />
            <span>{t("subtitle.optimize")}</span>
            <Icon icon={ChevronDown} size={13} />
          </button>
        }
      >
        <div className="wb-sub-popover__title">{t("subtitle.popover.optimize")}</div>
        <label className="wb-field wb-field--inline wb-field--grow">
          <span className="wb-field__label">{t("subtitle.optimize.extraContext")}</span>
          <input
            className="wb-input"
            value={optimizeContext}
            placeholder={t("subtitle.optimize.extraContext.placeholder")}
            onChange={(event) => onOptimizeContextChange(event.target.value)}
            data-testid="subtitle-optimize-context"
          />
        </label>
        <label className="wb-check wb-check--inline">
          <input
            type="checkbox"
            checked={optimizeAutoApply}
            onChange={(event) => onOptimizeAutoApplyChange(event.target.checked)}
            data-testid="subtitle-optimize-auto"
          />
          <span>{t("subtitle.optimize.autoApply")}</span>
        </label>
        <div className="wb-page__actions">
          <button
            type="button"
            className="wb-button wb-button--primary"
            disabled={busy}
            onClick={onStartOptimize}
            data-testid="subtitle-optimize"
          >{t("subtitle.popover.run")}</button>
        </div>
      </Popover>
      <Popover
        align="end"
        triggerTestId="subtitle-translate-trigger"
        contentTestId="subtitle-translate-popover"
        contentClassName="wb-sub-popover"
        trigger={
          <button type="button" className="wb-button wb-button--ghost" disabled={busy}>
            <Icon icon={Languages} size={15} />
            <span>{t("subtitle.translate")}</span>
            <Icon icon={ChevronDown} size={13} />
          </button>
        }
      >
        <div className="wb-sub-popover__title">{t("subtitle.popover.translate")}</div>
        <label className="wb-field wb-field--inline">
          <span className="wb-field__label">{t("subtitle.target")}</span>
          <Select value={target} onValueChange={onTargetChange} options={TARGETS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("subtitle.target")} triggerTestId="subtitle-target" />
        </label>
        <label className="wb-field wb-field--inline">
          <span className="wb-field__label">{t("subtitle.layout")}</span>
          <Select value={layout} onValueChange={onLayoutChange} options={LAYOUTS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("subtitle.layout")} triggerTestId="subtitle-layout" />
        </label>
        <label className="wb-field wb-field--inline">
          <span className="wb-field__label">{t("subtitle.translate.mode")}</span>
          <Select
            value={translateMode}
            onValueChange={onTranslateModeChange}
            options={TRANSLATE_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
            ariaLabel={t("subtitle.translate.mode")}
            triggerTestId="subtitle-translate-mode"
          />
        </label>
        <label className="wb-field wb-field--inline wb-field--grow">
          <span className="wb-field__label">{t("subtitle.translate.extraContext")}</span>
          <input
            className="wb-input"
            value={translateContext}
            placeholder={t("subtitle.translate.extraContext.placeholder")}
            onChange={(event) => onTranslateContextChange(event.target.value)}
            data-testid="subtitle-translate-context"
          />
        </label>
        <div className="wb-page__actions">
          <button
            type="button"
            className="wb-button wb-button--ghost"
            disabled={busy}
            onClick={() => onLoadTranslationDraft(target)}
            data-testid="subtitle-translate-draft"
          >{t("subtitle.translate.loadDraft")}</button>
          <button
            type="button"
            className="wb-button wb-button--primary"
            disabled={busy}
            onClick={onStartTranslate}
            data-testid="subtitle-translate"
          >{t("subtitle.popover.run")}</button>
        </div>
      </Popover>
      <Popover
        align="end"
        triggerTestId="subtitle-more-trigger"
        contentTestId="subtitle-more-popover"
        contentClassName="wb-sub-popover"
        trigger={
          <button type="button" className="wb-button wb-button--secondary wb-button--icon" aria-label={t("subtitle.popover.more")} title={t("subtitle.popover.more")} disabled={busy}>
            <Icon icon={Ellipsis} size={16} />
          </button>
        }
      >
        <div className="wb-sub-popover__title">{t("subtitle.popover.more")}</div>
        <label className="wb-field wb-field--inline">
          <span className="wb-field__label">{t("subtitle.shift")}</span>
          <div className="wb-inline">
            <input className="wb-input wb-input--num" type="number" value={shiftMs} step={100} onChange={(event) => onShiftMsChange(Number(event.target.value))} data-testid="subtitle-shift-input" />
            <button type="button" className="wb-button wb-button--secondary" onClick={onApplyShift} data-testid="subtitle-shift-apply">{t("subtitle.shift.apply")}</button>
          </div>
        </label>
        <div className="wb-sub-popover__list">
          <button type="button" className="wb-popover__item" disabled={busy} onClick={onStartSplit} data-testid="subtitle-split-smart">
            <Icon icon={Scissors} size={14} className="wb-popover__item-icon" />
            <span className="wb-popover__item-label">{t("subtitle.split.smart")}</span>
          </button>
          <button type="button" className="wb-popover__item" disabled={busy} onClick={onOpenTranscribe} data-testid="subtitle-transcribe">
            <Icon icon={Mic} size={14} className="wb-popover__item-icon" />
            <span className="wb-popover__item-label">{t("subtitle.action.retranscribe")}</span>
          </button>
          <button type="button" className="wb-popover__item" disabled={busy} onClick={onRollback} data-testid="subtitle-rollback">
            <span className="wb-popover__item-label">{t("subtitle.rollback")}</span>
          </button>
          <button type="button" className="wb-popover__item" disabled={busy} onClick={() => refreshSpin.trigger(state.reload)} data-testid="subtitle-refresh">
            <Icon
              icon={RefreshCw}
              size={14}
              className={refreshSpin.spinClassName ? "wb-popover__item-icon " + refreshSpin.spinClassName : "wb-popover__item-icon"}
            />
            <span className="wb-popover__item-label">{t("subtitle.refresh")}</span>
          </button>
        </div>
      </Popover>
      <button
        type="button"
        className="wb-button wb-button--secondary wb-button--icon"
        aria-pressed={inspectorOpen}
        aria-label={inspectorOpen ? t("subtitle.inspector.hide") : t("subtitle.inspector.show")}
        title={inspectorOpen ? t("subtitle.inspector.hide") : t("subtitle.inspector.show")}
        data-testid="subtitle-inspector-toggle"
        onClick={onToggleInspector}
      >
        <Icon icon={inspectorOpen ? PanelRightClose : PanelRightOpen} size={15} />
      </button>
      <button
        type="button"
        className={dirty ? "wb-button wb-button--primary" : "wb-button wb-button--secondary"}
        data-testid="subtitle-save"
        data-dirty={dirty ? "true" : "false"}
        disabled={busy}
        onClick={onSave}
      >
        <Icon icon={Save} size={15} />
        <span>{t("subtitle.save")}</span>
      </button>
    </div>
  );
}
