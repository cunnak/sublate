/**
 * pages/clip/VerticalFocusSection.tsx —— 竖屏 9:16 构图与主体跟随（#16）。
 * ---------------------------------------------------------------------------
 * 只在 aspect === "9x16" 时由 ClipPage 渲染。
 *
 * 三条链路各走各的 RPC，别混：
 *   · 构图模式 / crop_x  —— 纯前端状态，随 clip.export / clip.export.batch 一起发；
 *   · 手工关键帧 / 清除  —— clip.focus.save（写盘，后端合并检测点）；
 *   · 检测人脸 / 换主体  —— clip.focus.analyze（异步 job）/ clip.focus.subject（同步）。
 *
 * 检测是异步 job：这里只负责提交，jobId 交给 ClipPage 统一轮询，
 * 轮询到终态后 ClipPage 重拉 clip.focus 再回灌进来。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";

import { Select } from "../../components/ui/Select";
import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { asRecord, PageSection, pickString } from "../business-shared";
import type { ClipFocusState } from "./clip-logic";

const VERTICAL_MODES: Array<{ value: string; labelKey: I18nKey }> = [
  { value: "center", labelKey: "clip.vertical.mode.center" },
  { value: "blur", labelKey: "clip.vertical.mode.blur" },
  { value: "follow", labelKey: "clip.vertical.mode.follow" },
];

export interface ClipVerticalSectionProps {
  projectId: string;
  verticalMode: string;
  onVerticalModeChange: (value: string) => void;
  /** 0..1，后端吃 0..1；滑杆是 0..100 百分比。 */
  cropX: number;
  onCropXChange: (value: number) => void;
  safeAreaOn: boolean;
  onSafeAreaChange: (value: boolean) => void;
  currentMs: number;
  focusState: ClipFocusState;
  analyzing: boolean;
  onJobSubmitted: (jobId: string) => void;
  onFocusChanged: () => void;
  onMessage: (message: string) => void;
  onError: (message: string) => void;
  /** 折进 ClipFold 时为 true：标题与说明由折叠块承担，这里只留内容。 */
  bare?: boolean;
}

export function ClipVerticalSection({
  projectId,
  verticalMode,
  onVerticalModeChange,
  cropX,
  onCropXChange,
  safeAreaOn,
  onSafeAreaChange,
  currentMs,
  focusState,
  analyzing,
  onJobSubmitted,
  onFocusChanged,
  onMessage,
  onError,
  bare = false,
}: ClipVerticalSectionProps): ReactNode {
  const [enhance, setEnhance] = useState<boolean>(focusState.enhance);
  const [busy, setBusy] = useState<boolean>(false);

  /* focusState 是异步拉回来的：初值取自首次渲染的 EMPTY_FOCUS，不同步的话勾选框会一直停在默认值。 */
  useEffect(() => { setEnhance(focusState.enhance); }, [focusState.enhance]);

  const guard = useCallback(async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await task();
    } catch (caught: unknown) {
      onError(resolveUnknownError(caught));
    } finally {
      setBusy(false);
    }
  }, [onError]);

  const saveKeyframe = useCallback((): void => {
    void guard(async () => {
      await callRawRpc("clip.focus.save", {
        project_id: projectId,
        focus: [{ t_ms: Math.max(0, Math.round(currentMs)), x: cropX, manual: true }],
      });
      onMessage(t("clip.vertical.saved"));
      onFocusChanged();
    });
  }, [guard, projectId, currentMs, cropX, onMessage, onFocusChanged]);

  const clearTrack = useCallback((): void => {
    void guard(async () => {
      await callRawRpc("clip.focus.save", { project_id: projectId, clear: true });
      onMessage(t("clip.vertical.cleared"));
      onFocusChanged();
    });
  }, [guard, projectId, onMessage, onFocusChanged]);

  const detect = useCallback((): void => {
    void guard(async () => {
      const raw = asRecord(await callRawRpc("clip.focus.analyze", { project_id: projectId, enhance }));
      const jobId = pickString(asRecord(raw.job), ["id"]);
      if (jobId) onJobSubmitted(jobId);
    });
  }, [guard, projectId, enhance, onJobSubmitted]);

  const selectSubject = useCallback((subject: string): void => {
    void guard(async () => {
      await callRawRpc("clip.focus.subject", { project_id: projectId, subject });
      onMessage(t("clip.vertical.subjectDone"));
      onFocusChanged();
    });
  }, [guard, projectId, onMessage, onFocusChanged]);

  const manualCount = focusState.focus.filter((point) => point.manual).length;

  return (
    <PageSection title={t("clip.vertical.title")} testId="clip-vertical-section" bare={bare}>
      <div className="wb-clip-stack">
        <label className="wb-field wb-field--inline">
          <span className="wb-field__label">{t("clip.vertical.mode")}</span>
          <Select
            value={verticalMode}
            onValueChange={onVerticalModeChange}
            options={VERTICAL_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
            ariaLabel={t("clip.vertical.mode")}
            triggerTestId="clip-vertical-mode"
          />
        </label>
        <label className="wb-field">
          <span className="wb-field__label">{t("clip.vertical.cropX")}</span>
          <input
            type="range"
            className="wb-clip-slider"
            data-testid="clip-vertical-crop"
            min={0}
            max={100}
            step={1}
            value={Math.round(Math.max(0, Math.min(1, cropX)) * 100)}
            onChange={(event) => onCropXChange(Number(event.target.value) / 100)}
          />
        </label>
        <label className="wb-clip-row">
          <input
            type="checkbox"
            data-testid="clip-safe-area-toggle"
            checked={safeAreaOn}
            onChange={(event) => onSafeAreaChange(event.target.checked)}
          />
          <span>{t("clip.vertical.safeArea")}</span>
        </label>

        {verticalMode === "follow" ? (
          <>
            <div className="wb-clip-actions">
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="clip-focus-keyframe"
                disabled={busy}
                onClick={saveKeyframe}
              >
                {t("clip.vertical.saveKeyframe")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                data-testid="clip-focus-clear"
                disabled={busy}
                onClick={clearTrack}
              >
                {t("clip.vertical.clearTrack")}
              </button>
            </div>
            <label className="wb-clip-row">
              <input
                type="checkbox"
                data-testid="clip-focus-enhance"
                checked={enhance}
                onChange={(event) => setEnhance(event.target.checked)}
              />
              <span>{t("clip.vertical.enhance")}</span>
            </label>
            <div className="wb-clip-actions">
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="clip-focus-detect"
                disabled={busy || analyzing}
                onClick={detect}
              >
                {analyzing ? t("clip.vertical.detecting") : t("clip.vertical.detect")}
              </button>
            </div>
            {focusState.subjects.length >= 2 ? (
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("clip.vertical.subject")}</span>
                <Select
                  value={focusState.subject}
                  onValueChange={(value) => { selectSubject(value); }}
                  options={focusState.subjects.map((item) => ({ value: item.id, label: item.label || item.id }))}
                  ariaLabel={t("clip.vertical.subject")}
                  triggerTestId="clip-focus-subject"
                />
              </label>
            ) : null}
            <p className="wb-clip-summary" data-testid="clip-focus-summary">
              {t("clip.vertical.summary", {
                points: focusState.focus.length,
                manual: manualCount,
                cuts: focusState.cuts,
                detector: focusState.detector || "—",
              })}
            </p>
          </>
        ) : null}
      </div>
    </PageSection>
  );
}
