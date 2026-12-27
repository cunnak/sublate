/**
 * ClipExportTab.tsx —— 切片台检查器「导出与交付」Tab。
 */
import type { ReactNode } from "react";
import { FolderOpen, X } from "lucide-react";

import type { ClipExportPresetConfig } from "../../../shared/ipc-contract";
import { Icon } from "../../components/ui/Icon";
import { Select } from "../../components/ui/Select";
import { t } from "../../i18n";
import { NleDeliveryPanel } from "../../panels/NleDeliveryPanel";
import { ClipBgmControls } from "./BgmControls";
import type {
  ClipExportRow,
  ClipFocusState,
  ClipHudSettings,
  ClipPayload,
} from "./clip-logic";
import { ASPECTS, EXPORT_MODES, SUBTITLE_MODES } from "./clip-page-helpers";
import { ClipExportPresetBar } from "./ClipExportPresetBar";
import { ClipFold } from "./ClipFold";
import { ClipHudSection } from "./ClipHudSection";
import { ClipExportQueue } from "./ExportQueueSection";
import { ClipVerticalSection } from "./VerticalFocusSection";

interface ClipExportTabProps {
  projectId: string;
  selectedId: string;
  title: string;
  brief: string;
  mediaReady: boolean;
  payload: ClipPayload;
  checkedIds: string[];
  hasSegments: boolean;
  deliverCandidateIds: string[];
  orderMode: "timeline" | "selection";
  currentExportConfig: ClipExportPresetConfig;
  onApplyExportPreset: (config: ClipExportPresetConfig) => void;
  aspect: string;
  onAspectChange: (value: string) => void;
  subtitleMode: string;
  onSubtitleModeChange: (value: string) => void;
  mode: string;
  onModeChange: (value: string) => void;
  preciseLocked: boolean;
  multiRangeLocked: boolean;
  hudLocked: boolean;
  hudBlocked: ReturnType<typeof import("./clip-logic").hudBlockedBySelection>;
  styleId: string;
  onStyleIdChange: (value: string) => void;
  styleOptions: Array<{ value: string; label: string }>;
  stripPunctuation: boolean;
  onStripPunctuationChange: (value: boolean) => void;
  outDir: string;
  onPickOutDir: () => void;
  onClearOutDir: () => void;
  outputName: string;
  onOutputNameChange: (value: string) => void;
  hud: ClipHudSettings;
  onHudChange: (next: ClipHudSettings) => void;
  onDetectLayout: () => void;
  layoutBusy: boolean;
  verticalMode: string;
  onVerticalModeChange: (value: string) => void;
  cropX: number;
  onCropXChange: (value: number) => void;
  safeAreaOn: boolean;
  onSafeAreaChange: (value: boolean) => void;
  currentMs: number;
  focusState: ClipFocusState;
  focusAnalyzing: boolean;
  onFocusJobSubmitted: (jobId: string) => void;
  onFocusChanged: () => void;
  bgm: string;
  onBgmChange: (value: string) => void;
  bgmVolume: number;
  onBgmVolumeChange: (value: number) => void;
  bgmDuck: boolean;
  onBgmDuckChange: (value: boolean) => void;
  fadeMs: number;
  onFadeChange: (value: number) => void;
  skipExported: boolean;
  onSkipExportedChange: (value: boolean) => void;
  onBatchExport: () => void;
  onMergedExport: () => void;
  exportRows: ClipExportRow[];
  exportsLoading: boolean;
  onReloadExports: () => void;
  pushMessage: (text: string, tone?: "info" | "success") => void;
  setError: (err: string) => void;
}

export function ClipExportTab(props: ClipExportTabProps): ReactNode {
  const {
    projectId,
    selectedId,
    title,
    brief,
    mediaReady,
    payload,
    checkedIds,
    hasSegments,
    deliverCandidateIds,
    orderMode,
    currentExportConfig,
    onApplyExportPreset,
    aspect,
    onAspectChange,
    subtitleMode,
    onSubtitleModeChange,
    mode,
    onModeChange,
    preciseLocked,
    multiRangeLocked,
    hudLocked,
    hudBlocked,
    styleId,
    onStyleIdChange,
    styleOptions,
    stripPunctuation,
    onStripPunctuationChange,
    outDir,
    onPickOutDir,
    onClearOutDir,
    outputName,
    onOutputNameChange,
    hud,
    onHudChange,
    onDetectLayout,
    layoutBusy,
    verticalMode,
    onVerticalModeChange,
    cropX,
    onCropXChange,
    safeAreaOn,
    onSafeAreaChange,
    currentMs,
    focusState,
    focusAnalyzing,
    onFocusJobSubmitted,
    onFocusChanged,
    bgm,
    onBgmChange,
    bgmVolume,
    onBgmVolumeChange,
    bgmDuck,
    onBgmDuckChange,
    fadeMs,
    onFadeChange,
    skipExported,
    onSkipExportedChange,
    onBatchExport,
    onMergedExport,
    exportRows,
    exportsLoading,
    onReloadExports,
    pushMessage,
    setError,
  } = props;

  return (
    <div className="wb-inspector__panel" data-testid="clip-export-section">
      <ClipExportPresetBar
        value={currentExportConfig}
        onApply={onApplyExportPreset}
        onMessage={(text) => pushMessage(text)}
        onError={setError}
      />
      <div className="wb-clip-options">
        <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("clip.field.aspect")}</span><Select value={aspect} onValueChange={onAspectChange} options={ASPECTS.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("clip.field.aspect")} triggerTestId="clip-aspect" /></label>
        <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("clip.field.subtitle")}</span><Select value={subtitleMode} onValueChange={onSubtitleModeChange} options={SUBTITLE_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))} ariaLabel={t("clip.field.subtitle")} triggerTestId="clip-subtitle" /></label>
        <label className="wb-field wb-field--inline"><span className="wb-field__label">{t("clip.field.mode")}</span><Select value={mode} onValueChange={onModeChange} options={EXPORT_MODES.map((item) => ({ value: item.value, label: t(item.labelKey), disabled: preciseLocked && item.value === "fast" }))} ariaLabel={t("clip.field.mode")} triggerTestId="clip-mode" /></label>
        {multiRangeLocked ? <p className="wb-clip-hint" data-testid="clip-mode-multi-hint">{t("clip.export.multiRangeLocked")}</p> : null}
        {hudLocked ? <p className="wb-clip-hint" data-testid="clip-mode-hud-hint">{t("clip.export.hudLocked")}</p> : null}
        {subtitleMode === "hard" ? (
          <label className="wb-field wb-field--inline">
            <span className="wb-field__label">{t("clip.style.label")}</span>
            <Select value={styleId} onValueChange={onStyleIdChange} options={styleOptions} ariaLabel={t("clip.style.label")} triggerTestId="clip-style" />
          </label>
        ) : null}
        {subtitleMode !== "none" ? (
          <label className="wb-clip-select__label wb-clip-option-check">
            <input
              type="checkbox"
              data-testid="clip-strip-punctuation"
              checked={stripPunctuation}
              onChange={(event) => onStripPunctuationChange(event.target.checked)}
            />
            {t("clip.export.stripPunctuation")}
          </label>
        ) : null}
        {subtitleMode === "hard" && payload.subtitleHealth.longCount > 0 ? (
          <div className="wb-clip-warn-bar" data-testid="clip-long-sub-warn" role="status">
            <span className="wb-clip-warn-bar__text">
              {t("clip.export.longSubWarn", { count: payload.subtitleHealth.longCount })}
            </span>
            <button
              type="button"
              className="wb-clip-warn-bar__action"
              data-testid="clip-long-sub-goto"
              onClick={() => { window.location.hash = "#/subtitle"; }}
            >
              {t("clip.export.goSplitSubtitles")}
            </button>
          </div>
        ) : null}
        <div className="wb-field wb-field--inline" title={outDir || t("clip.field.outDirHint")}>
          <span className="wb-field__label">{t("clip.field.outDir")}</span>
          <div className="wb-clip-outdir">
            <input
              className="wb-input"
              data-testid="clip-out-dir"
              aria-label={t("clip.field.outDir")}
              placeholder={t("clip.field.outDirPlaceholder")}
              value={outDir}
              readOnly
              onClick={onPickOutDir}
            />
            <button
              type="button"
              className="wb-button wb-button--secondary wb-button--icon"
              data-testid="clip-pick-outdir"
              aria-label={t("clip.field.outDirPick")}
              title={t("clip.field.outDirPick")}
              onClick={onPickOutDir}
            >
              <Icon icon={FolderOpen} size={14} />
            </button>
            {outDir ? (
              <button
                type="button"
                className="wb-button wb-button--ghost wb-button--icon"
                data-testid="clip-clear-outdir"
                aria-label={t("clip.field.outDirReset")}
                title={t("clip.field.outDirReset")}
                onClick={onClearOutDir}
              >
                <Icon icon={X} size={14} />
              </button>
            ) : null}
          </div>
        </div>
        <label className="wb-field wb-field--inline" title={t("clip.field.outputNameHint")}>
          <span className="wb-field__label">{t("clip.field.outputName")}</span>
          <input
            className="wb-input"
            data-testid="clip-output-name"
            aria-label={t("clip.field.outputName")}
            placeholder={t("clip.field.outputNamePlaceholder")}
            value={outputName}
            maxLength={120}
            onChange={(event) => onOutputNameChange(event.target.value)}
          />
        </label>
      </div>
      <ClipHudSection
        projectId={projectId}
        candidateId={selectedId}
        candidateTitle={title}
        candidateSubtitle={brief}
        aspect={aspect}
        mediaReady={mediaReady}
        blocked={hudBlocked}
        value={hud}
        onChange={onHudChange}
        visualLayoutSummary={payload.visualLayout?.summary ?? ""}
        onDetectLayout={onDetectLayout}
        layoutBusy={layoutBusy}
      />
      {aspect === "9x16" ? (
        <ClipFold title={t("clip.vertical.title")} hint={t("clip.vertical.hint")} testId="clip-fold-vertical">
          <ClipVerticalSection
            projectId={projectId}
            verticalMode={verticalMode}
            onVerticalModeChange={onVerticalModeChange}
            cropX={cropX}
            onCropXChange={onCropXChange}
            safeAreaOn={safeAreaOn}
            onSafeAreaChange={onSafeAreaChange}
            currentMs={currentMs}
            focusState={focusState}
            analyzing={focusAnalyzing}
            onJobSubmitted={onFocusJobSubmitted}
            onFocusChanged={onFocusChanged}
            onMessage={pushMessage}
            onError={setError}
            bare
          />
        </ClipFold>
      ) : (
        <div className="wb-clip-fold wb-clip-fold--compact" data-testid="clip-fold-vertical" data-open="false">
          <div className="wb-clip-fold__compact-row">
            <span className="wb-clip-fold__title">{t("clip.vertical.title")}</span>
            <span className="wb-clip-hint" data-testid="clip-vertical-fold-empty">{t("clip.vertical.foldHint")}</span>
          </div>
        </div>
      )}
      <ClipFold title={t("clip.bgm.title")} hint={t("clip.bgm.hint")} testId="clip-fold-bgm">
        <ClipBgmControls
          bgm={bgm}
          onBgmChange={onBgmChange}
          volume={bgmVolume}
          onVolumeChange={onBgmVolumeChange}
          duck={bgmDuck}
          onDuckChange={onBgmDuckChange}
          fadeMs={fadeMs}
          onFadeChange={onFadeChange}
          onError={setError}
          bare
        />
      </ClipFold>
      <div className="wb-clip-export-sticky">
        <div className="wb-inspector__panel-head">
          <span className="wb-clip-select__count" data-testid="clip-export-selected-count">
            {t("clip.multi.count", { count: checkedIds.length })}
          </span>
          <label className="wb-clip-select__label">
            <input
              type="checkbox"
              data-testid="clip-batch-skip"
              checked={skipExported}
              onChange={(event) => onSkipExportedChange(event.target.checked)}
            />
            {t("clip.batch.skipExported")}
          </label>
        </div>
        <div className="wb-clip-actions">
          {checkedIds.length > 0 ? (
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="clip-batch-export"
              onClick={onBatchExport}
            >
              {t("clip.batch.export", { count: checkedIds.length })}
            </button>
          ) : null}
          {hasSegments ? (
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="clip-merged-export"
              onClick={onMergedExport}
            >
              {checkedIds.length > 0
                ? t("clip.merged.export", { count: checkedIds.length })
                : t("clip.merged.exportAll")}
            </button>
          ) : null}
        </div>
      </div>
      <ClipExportQueue rows={exportRows} loading={exportsLoading} onChanged={onReloadExports} />
      <div data-testid="clip-nle-section">
        <NleDeliveryPanel projectId={projectId} candidateId={selectedId} candidateIds={deliverCandidateIds} orderMode={orderMode} />
      </div>
    </div>
  );
}
