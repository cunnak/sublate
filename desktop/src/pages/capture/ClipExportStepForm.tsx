/**
 * pages/capture/ClipExportStepForm.tsx —— clip.export 步骤的检查器表单（方案 A · 1c）。
 * ---------------------------------------------------------------------------
 * 顶部是共享导出规格预设条（切片台与处理模式同源）；下面是 5 组严格条件显隐的参数。
 * 绑定预设时步骤只存 export_preset_id + 被改动的覆写键——真正动态引用，
 * 预设改了步骤跟着变；切回「自由配置」才把 18 项回填进步骤参数。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";

import type {
  ClipExportPreset,
  ClipExportPresetConfig,
  JsonPrimitive,
  TaskModeModule,
  TaskModeModuleParam,
  TaskModeRole,
  TaskModeStep,
} from "../../../shared/ipc-contract";
import { pathBasename } from "../../../shared/path-utils";
import { Select } from "../../components/ui/Select";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { resolvePickedPaths } from "../../system/pick-result";
import { callRawRpc, callRpc } from "../../system/rpc";
import {
  findClipExportPreset,
  isClipExportPreciseLocked,
  listPresetOverrideKeys,
  resolveEffectiveClipExportConfig,
  resolveParamOptions,
  withClipExportConfig,
  withClipExportField,
  withoutClipExportOverrides,
  type ClipExportPresetKey,
  type ParamCatalog,
} from "../capture-logic";
import { InspectorSection, optionLabel, ParamField } from "./param-field";

const EXPORT_MODULE = "clip.export";

interface ExportHudPreview {
  /** 破缓存用的版本戳：后端按固定文件名写 cache_root/hud/preview/，不带戳会命中旧图。 */
  stamp: number;
  path: string;
  badgePath: string;
}

/** `wb-media://local?path=…` 已经带一个 query，版本戳接 `&`。 */
function hudPreviewUrl(path: string, stamp: number): string {
  if (!path) return "";
  const bridge = window.wbDesktop;
  const base = bridge && typeof bridge.mediaUrl === "function" ? bridge.mediaUrl(path) : "";
  return base ? base + "&v=" + stamp : "";
}


export interface ClipExportStepFormProps {
  step: TaskModeStep;
  moduleMeta: TaskModeModule | undefined;
  roles: readonly TaskModeRole[];
  catalog?: ParamCatalog;
  presets: readonly ClipExportPreset[];
  afterReview?: boolean;
  /** 9:16 + 主体跟随时前置缺 clip.focus。 */
  showFocusGuard: boolean;
  onEnsureFocus: () => void;
  onParamsChange: (params: Record<string, JsonPrimitive>) => void;
  onPresetsChange: (presets: ClipExportPreset[]) => void;
  onError: (message: string) => void;
}

interface ExportFieldProps {
  paramKey: ClipExportPresetKey;
  spec: TaskModeModuleParam | undefined;
  value: JsonPrimitive;
  roles: readonly TaskModeRole[];
  catalog?: ParamCatalog;
  hint?: string;
  disabled?: boolean;
  onChange: (value: JsonPrimitive) => void;
  onError: (message: string) => void;
}

/** 18 项里的单个字段：控件种类跟随后端 spec.kind，标题用后端 spec.label。 */
function ExportField({
  paramKey,
  spec,
  value,
  roles,
  catalog,
  hint,
  disabled,
  onChange,
  onError,
}: ExportFieldProps): ReactNode {
  const [pickBusy, setPickBusy] = useState<boolean>(false);
  if (!spec) return null;
  const testId = "capture-step-param-" + EXPORT_MODULE + "-" + paramKey;
  const label = spec.label || paramKey;
  const text = value === null || value === undefined ? "" : String(value);

  let control: ReactNode = null;
  if (spec.kind === "bool") {
    control = (
      <input
        type="checkbox"
        className="wb-capture-inspector__check"
        data-testid={testId}
        aria-label={label}
        checked={text === "true"}
        onChange={(event) => onChange(event.target.checked)}
      />
    );
  } else if (spec.kind === "number") {
    const numberInput = (
      <input
        type="number"
        className="wb-input wb-capture-inspector__num"
        data-testid={testId}
        aria-label={label}
        min={spec.min}
        max={spec.max}
        step={spec.step}
        value={text}
        onChange={(event) => {
          const raw = event.target.value;
          if (!raw.trim()) {
            onChange("");
            return;
          }
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) onChange(parsed);
        }}
      />
    );
    /* 数字框收敛到 96px，单位跟在右侧，不再拉满整列留白。 */
    control = spec.unit ? (
      <div className="wb-capture-inspector__num-wrap">
        {numberInput}
        <span className="wb-capture-inspector__unit">{spec.unit}</span>
      </div>
    ) : (
      numberInput
    );
  } else if (spec.kind === "range") {
    const numeric = Number(text);
    const fallback = Number(spec.default ?? 0);
    const current = Number.isFinite(numeric) ? numeric : Number.isFinite(fallback) ? fallback : 0;
    control = (
      <div className="wb-capture-inspector__range">
        <input
          type="range"
          className="wb-clip-slider"
          data-testid={testId}
          aria-label={label}
          min={spec.min ?? 0}
          max={spec.max ?? 100}
          step={spec.step ?? 1}
          value={current}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <span className="wb-capture-inspector__range-value">{current + (spec.unit ?? "")}</span>
      </div>
    );
  } else if (spec.kind === "file_audio") {
    const pick = async (): Promise<void> => {
      setPickBusy(true);
      try {
        const picked = await callRawRpc("fs.pick", { kind: "audio" });
        const [path] = resolvePickedPaths(picked);
        if (path) onChange(path);
      } catch (caught: unknown) {
        onError(resolveUnknownError(caught));
      } finally {
        setPickBusy(false);
      }
    };
    control = (
      <div className="wb-capture-inspector__file">
        <span className="wb-capture-inspector__file-name" data-testid={testId + "-name"}>
          {text ? pathBasename(text) : t("capture.exportPreset.bgmNone")}
        </span>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          data-testid={testId + "-pick"}
          disabled={pickBusy}
          onClick={() => {
            void pick();
          }}
        >
          {text ? t("capture.exportPreset.bgmReplace") : t("capture.exportPreset.bgmPick")}
        </button>
        {text ? (
          <button
            type="button"
            className="wb-button wb-button--ghost"
            data-testid={testId + "-clear"}
            disabled={pickBusy}
            onClick={() => onChange("")}
          >
            {t("capture.exportPreset.bgmClear")}
          </button>
        ) : null}
      </div>
    );
  } else {
    const options = resolveParamOptions(EXPORT_MODULE, paramKey, spec, roles, catalog);
    if (!options.length) return null;
    control = (
      <Select
        value={text}
        onValueChange={(next) => onChange(next)}
        options={options.map((option) => ({ value: option.value, label: optionLabel(option) }))}
        ariaLabel={label}
        triggerTestId={testId}
        disabled={disabled}
      />
    );
  }

  return (
    <div className="wb-capture-inspector__row" data-param={paramKey}>
      <div className="wb-capture-inspector__row-text">
        <span className="wb-capture-inspector__row-title">{label}</span>
        {hint ? <span className="wb-capture-inspector__row-hint">{hint}</span> : null}
      </div>
      <div className="wb-capture-inspector__row-control">{control}</div>
    </div>
  );
}

export function ClipExportStepForm({
  step,
  moduleMeta,
  roles,
  catalog,
  presets,
  afterReview = false,
  showFocusGuard,
  onEnsureFocus,
  onParamsChange,
  onPresetsChange,
  onError,
}: ClipExportStepFormProps): ReactNode {
  const [saveName, setSaveName] = useState<string>("");
  /** 只有点了「另存」才展开命名行，常驻空输入框会骗用户说「这里要填」。 */
  const [naming, setNaming] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [hudPreview, setHudPreview] = useState<ExportHudPreview | null>(null);
  const [hudPreviewBusy, setHudPreviewBusy] = useState<boolean>(false);
  const [hudPreviewError, setHudPreviewError] = useState<string>("");
  const hudPreviewSeqRef = useRef<number>(0);

  const params = step.params ?? {};
  const presetId = String(params.export_preset_id ?? "").trim();
  const preset = findClipExportPreset(presets, presetId);
  const config = resolveEffectiveClipExportConfig(params, presets);
  const overrideKeys = listPresetOverrideKeys(params, preset);
  const preciseLocked = isClipExportPreciseLocked(config);
  const specOf = (key: string): TaskModeModuleParam | undefined => moduleMeta?.params?.[key];
  /** 生效显示值：mode 被锁成 precise 时不再露出已被禁用的 fast。 */
  const displayValue = (key: ClipExportPresetKey): JsonPrimitive =>
    key === "mode" && preciseLocked ? "precise" : (config[key] as JsonPrimitive);

  const setField = (key: ClipExportPresetKey, value: JsonPrimitive): void => {
    onParamsChange(withClipExportField(params, key, value, preset));
  };

  const selectPreset = (nextId: string): void => {
    if (nextId === presetId) return;
    setFeedback(null);
    onParamsChange(withClipExportConfig(params, config, nextId));
  };

  const resetOverrides = (): void => {
    setFeedback(null);
    onParamsChange(withoutClipExportOverrides(params));
  };

  const savePreset = (targetId: string, name: string): void => {
    const clean = name.trim();
    if (!clean) return;
    setBusy(true);
    void (async () => {
      try {
        const result = await callRpc("clip.export_preset.save", {
          ...(targetId ? { id: targetId } : {}),
          name: clean,
          desc: targetId ? String(preset?.desc ?? "") : "",
          config: config as ClipExportPresetConfig,
        });
        onPresetsChange(result.presets);
        onParamsChange(withClipExportConfig(params, config, result.preset.id));
        setSaveName("");
        setNaming(false);
        setFeedback({ tone: "ok", text: t("capture.exportPreset.saved", { name: result.preset.name }) });
      } catch (caught: unknown) {
        const message = resolveUnknownError(caught);
        onError(message);
        setFeedback({ tone: "danger", text: t("capture.exportPreset.saveFailed", { message }) });
      } finally {
        setBusy(false);
      }
    })();
  };

  const stepField = (key: string): ReactNode => {
    const spec = specOf(key);
    if (!spec) return null;
    return (
      <ParamField
        key={key}
        moduleId={EXPORT_MODULE}
        paramKey={key}
        spec={spec}
        step={step}
        roles={roles}
        catalog={catalog}
        afterReview={afterReview}
        onChange={(value) => onParamsChange({ ...params, [key]: value })}
        onError={onError}
      />
    );
  };

  const exportField = (
    key: ClipExportPresetKey,
    hint?: string,
    disabled?: boolean,
  ): ReactNode => (
    <ExportField
      key={key}
      paramKey={key}
      spec={specOf(key)}
      value={displayValue(key)}
      roles={roles}
      catalog={catalog}
      hint={hint}
      disabled={disabled}
      onChange={(value) => setField(key, value)}
      onError={onError}
    />
  );

  const isVertical = config.aspect === "9x16";
  const hasSubtitle = config.subtitle_mode !== "none";
  const isHardSubtitle = config.subtitle_mode === "hard";
  const hudOn = config.hud_enabled === true;
  const hasBgm = Boolean(String(config.bgm ?? "").trim());
  const outputMode = String(params.output_mode ?? "batch");
  const hudAspect: "16x9" | "9x16" = isVertical ? "9x16" : "16x9";

  useEffect(() => {
    if (!hudOn) {
      hudPreviewSeqRef.current += 1;
      setHudPreview(null);
      setHudPreviewError("");
      setHudPreviewBusy(false);
      return;
    }
    const seq = hudPreviewSeqRef.current + 1;
    hudPreviewSeqRef.current = seq;
    let cancelled = false;
    setHudPreviewBusy(true);
    void (async () => {
      try {
        const res = await callRpc("clip.hud.preview", {
          index: 1,
          title: t("capture.exportPreset.hudPreviewTitle"),
          subtitle: t("capture.exportPreset.hudPreviewSubtitle"),
          hud_mode: config.hud_mode,
          hud_style: config.hud_style,
          hud_position: config.hud_position,
          aspect: hudAspect,
        });
        if (cancelled || seq !== hudPreviewSeqRef.current) return;
        setHudPreview({
          stamp: Date.now(),
          path: String(res.path ?? ""),
          badgePath: String(res.badge_path ?? ""),
        });
        setHudPreviewError("");
      } catch (caught: unknown) {
        if (cancelled || seq !== hudPreviewSeqRef.current) return;
        setHudPreview(null);
        setHudPreviewError(resolveUnknownError(caught));
      } finally {
        if (!cancelled && seq === hudPreviewSeqRef.current) setHudPreviewBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hudOn, config.hud_mode, config.hud_style, config.hud_position, hudAspect]);

  const hudCardUrl = hudPreview ? hudPreviewUrl(hudPreview.path, hudPreview.stamp) : "";
  const hudBadgeUrl = hudPreview ? hudPreviewUrl(hudPreview.badgePath, hudPreview.stamp) : "";
  const hudPositionLabel = t(
    config.hud_position === "top_right" ? "clip.hud.position.top_right" : "clip.hud.position.top_left",
  );
  const hudMetaLabel = (isVertical ? "9:16" : "16:9") + " · " + hudPositionLabel;

  return (
    <div className="wb-capture-export">
      <div className="wb-capture-inspector__box">
        <div className="wb-capture-inspector__row wb-capture-export__preset-row">
          <div className="wb-capture-inspector__row-text">
            <span className="wb-capture-inspector__row-title">{t("capture.exportPreset.label")}</span>
            <span className="wb-capture-inspector__row-hint">{t("capture.exportPreset.hint")}</span>
          </div>
          <div className="wb-capture-inspector__row-control">
            <Select
              value={presetId}
              onValueChange={selectPreset}
              options={[
                { value: "", label: t("capture.exportPreset.free") },
                ...presets.map((item) => ({ value: item.id, label: item.name })),
              ]}
              ariaLabel={t("capture.exportPreset.label")}
              triggerTestId="capture-export-preset-select"
            />
            {naming ? null : (
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="capture-export-preset-save-new"
                disabled={busy}
                onClick={() => {
                  setNaming(true);
                  setFeedback(null);
                }}
              >
                {t("capture.exportPreset.saveNew")}
              </button>
            )}
            {preset && !preset.builtin ? (
              <button
                type="button"
                className="wb-button wb-button--ghost"
                data-testid="capture-export-preset-update"
                disabled={busy}
                onClick={() => savePreset(preset.id, preset.name)}
              >
                {t("capture.exportPreset.update")}
              </button>
            ) : null}
          </div>
        </div>
        {preset && overrideKeys.length > 0 ? (
          <div className="wb-capture-export__override" data-testid="capture-export-preset-override">
            <span className="wb-capture-export__badge">
              {t("capture.exportPreset.overridden", { count: overrideKeys.length })}
            </span>
            <button
              type="button"
              className="wb-button wb-button--ghost"
              data-testid="capture-export-preset-reset"
              onClick={resetOverrides}
            >
              {t("capture.exportPreset.reset")}
            </button>
          </div>
        ) : null}
        {naming ? (
          <div className="wb-capture-export__save">
            <input
              className="wb-input"
              data-testid="capture-export-preset-name"
              aria-label={t("capture.exportPreset.nameLabel")}
              placeholder={t("capture.exportPreset.namePlaceholder")}
              value={saveName}
              maxLength={40}
              onChange={(event) => setSaveName(event.target.value)}
            />
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="capture-export-preset-save"
              disabled={busy || !saveName.trim()}
              onClick={() => savePreset("", saveName)}
            >
              {t("capture.exportPreset.confirmSave")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--ghost"
              data-testid="capture-export-preset-save-cancel"
              disabled={busy}
              onClick={() => {
                setNaming(false);
                setSaveName("");
              }}
            >
              {t("capture.exportPreset.cancel")}
            </button>
          </div>
        ) : null}
        {feedback ? (
          <div
            className="wb-capture-export__feedback"
            data-testid="capture-export-preset-feedback"
            data-tone={feedback.tone}
            role={feedback.tone === "danger" ? "alert" : "status"}
            onClick={() => setFeedback(null)}
          >
            {feedback.text}
          </div>
        ) : null}
      </div>

      <InspectorSection title={t("capture.exportPreset.group.basic")}>
        {stepField("scope")}
        {stepField("output_mode")}
        {exportField("aspect")}
        {exportField("mode", preciseLocked ? t("capture.exportPreset.preciseLocked") : undefined, preciseLocked)}
        {outputMode === "batch" ? stepField("skip_exported") : stepField("output_name")}
      </InspectorSection>

      {isVertical ? (
        <InspectorSection title={t("capture.exportPreset.group.vertical")}>
          {exportField("vertical_mode")}
          {config.vertical_mode === "center" ? exportField("crop_x", t("capture.exportPreset.cropHint")) : null}
          {showFocusGuard ? (
            <div className="wb-capture-export__guard" data-testid="capture-focus-hint">
              <span className="wb-capture-export__guard-text">{t("capture.exportPreset.focusGuard")}</span>
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="capture-focus-hint-add"
                onClick={onEnsureFocus}
              >
                {t("capture.exportPreset.focusGuardAdd")}
              </button>
            </div>
          ) : null}
        </InspectorSection>
      ) : null}

      <InspectorSection title={t("capture.exportPreset.group.subtitle")}>
        {exportField("subtitle_mode")}
        {isHardSubtitle ? exportField("style_id") : null}
        {hasSubtitle ? exportField("strip_punctuation") : null}
      </InspectorSection>

      <InspectorSection title={t("capture.exportPreset.group.hud")}>
        {exportField("hud_enabled")}
        {hudOn ? (
          <div className="wb-capture-export__hud-detail">
            {exportField("hud_mode")}
            {exportField("hud_style")}
            {exportField("hud_position")}
            {exportField("hud_duration_sec")}
            <div className="wb-capture-inspector__row wb-capture-hud-preview-row">
              <div className="wb-capture-hud-preview__head">
                <span className="wb-capture-inspector__row-title">
                  {t("capture.exportPreset.hudPreviewLabel")}
                </span>
                <span className="wb-capture-hud-preview__meta">{hudMetaLabel}</span>
              </div>
              <div
                className="wb-capture-hud-preview__stage"
                data-testid="capture-export-hud-preview"
                data-aspect={hudAspect}
                data-pos={config.hud_position}
                data-mode={config.hud_mode}
                data-style={config.hud_style}
                data-busy={hudPreviewBusy ? "true" : "false"}
              >
                {hudCardUrl ? (
                  <img
                    className="wb-capture-hud-preview__card"
                    src={hudCardUrl}
                    alt={t("clip.hud.preview")}
                    data-testid="capture-export-hud-preview-card"
                  />
                ) : null}
                {hudBadgeUrl ? (
                  <img
                    className="wb-capture-hud-preview__badge"
                    src={hudBadgeUrl}
                    alt={t("clip.hud.previewBadge")}
                    data-testid="capture-export-hud-preview-badge"
                  />
                ) : null}
                {!hudCardUrl && hudPreviewBusy ? (
                  <span className="wb-capture-hud-preview__status" data-testid="capture-export-hud-preview-loading">
                    {t("clip.hud.previewLoading")}
                  </span>
                ) : null}
                {!hudCardUrl && hudPreviewError ? (
                  <span className="wb-capture-hud-preview__status" data-testid="capture-export-hud-preview-error">
                    {t("clip.hud.previewFailed", { message: hudPreviewError })}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </InspectorSection>

      <InspectorSection title={t("capture.exportPreset.group.enhance")}>
        {exportField("loudnorm", t("capture.exportPreset.loudnormHint"))}
        {exportField("write_chapters")}
      </InspectorSection>

      <InspectorSection title={t("capture.exportPreset.group.bgm")}>
        {exportField("bgm")}
        {hasBgm ? (
          <>
            {exportField("bgm_volume")}
            {exportField("bgm_duck", t("capture.exportPreset.duckHint"))}
            {exportField("fade_ms")}
          </>
        ) : null}
      </InspectorSection>

    </div>
  );
}
