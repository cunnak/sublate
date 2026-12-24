/**
 * pages/clip/BgmControls.tsx —— 切片成片的 BGM 与闪避（#16）。
 * ---------------------------------------------------------------------------
 * 选文件只走 fs.pick({ kind: "audio" })（主进程按音频扩展名过滤）；
 * 音量 / 闪避 / 淡入淡出是纯前端状态，随 clip.export / clip.export.batch 一起发。
 * 音量滑杆是 0..100 的百分比，发 RPC 前由 ClipPage 折成 0..1。
 */
import { useCallback, useState, type ReactNode } from "react";

import { pathBasename } from "../../../shared/path-utils";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { resolvePickedPaths } from "../../system/pick-result";
import { callRawRpc } from "../../system/rpc";
import { PageSection } from "../business-shared";

export interface ClipBgmControlsProps {
  bgm: string;
  onBgmChange: (path: string) => void;
  /** 0..100 百分比。 */
  volume: number;
  onVolumeChange: (value: number) => void;
  duck: boolean;
  onDuckChange: (value: boolean) => void;
  fadeMs: number;
  onFadeChange: (value: number) => void;
  onError: (message: string) => void;
  /** 折进 ClipFold 时为 true：标题与说明由折叠块承担，这里只留内容。 */
  bare?: boolean;
}

export function ClipBgmControls({
  bgm,
  onBgmChange,
  volume,
  onVolumeChange,
  duck,
  onDuckChange,
  fadeMs,
  onFadeChange,
  onError,
  bare = false,
}: ClipBgmControlsProps): ReactNode {
  const [busy, setBusy] = useState<boolean>(false);

  const pick = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const raw = await callRawRpc("fs.pick", { kind: "audio" });
      const [path] = resolvePickedPaths(raw);
      // 用户取消 -> 路径为空：什么都不改，别把已有 BGM 清掉。
      if (path) onBgmChange(path);
    } catch (caught: unknown) {
      onError(resolveUnknownError(caught));
    } finally {
      setBusy(false);
    }
  }, [onBgmChange, onError]);

  return (
    <PageSection title={t("clip.bgm.title")} info={t("clip.bgm.hint")} testId="clip-bgm-section" bare={bare}>
      <div className="wb-clip-stack">
        <div className="wb-clip-row">
          <span className="wb-clip-file" data-testid="clip-bgm-name">
            {bgm ? pathBasename(bgm) : t("clip.bgm.none")}
          </span>
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="clip-bgm-pick"
            disabled={busy}
            onClick={() => { void pick(); }}
          >
            {t("clip.bgm.pick")}
          </button>
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="clip-bgm-clear"
            disabled={busy || !bgm}
            onClick={() => onBgmChange("")}
          >
            {t("clip.bgm.clear")}
          </button>
        </div>
        <label className="wb-field">
          <span className="wb-field__label">{t("clip.bgm.volume")}</span>
          <input
            type="range"
            className="wb-clip-slider"
            data-testid="clip-bgm-volume"
            min={0}
            max={100}
            step={1}
            value={Math.round(Math.max(0, Math.min(100, volume)))}
            onChange={(event) => onVolumeChange(Number(event.target.value))}
          />
        </label>
        <label className="wb-clip-row">
          <input
            type="checkbox"
            data-testid="clip-bgm-duck"
            checked={duck}
            onChange={(event) => onDuckChange(event.target.checked)}
          />
          <span>{t("clip.bgm.duck")}</span>
        </label>
        <label className="wb-field">
          <span className="wb-field__label">{t("clip.bgm.fade")}</span>
          <input
            type="number"
            className="wb-input"
            data-testid="clip-bgm-fade"
            min={0}
            max={3000}
            step={50}
            value={fadeMs}
            onChange={(event) => {
              const next = Number(event.target.value);
              onFadeChange(Number.isFinite(next) ? Math.max(0, Math.min(3000, Math.round(next))) : 0);
            }}
          />
        </label>
      </div>
    </PageSection>
  );
}
