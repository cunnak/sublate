/**
 * pages/clip/ClipHudSection.tsx —— 「导出与交付」Tab 里的 Phase 2 区块（Q7 / Q8）。
 * ---------------------------------------------------------------------------
 * 四件事：章节 HUD 开关 + 细项、音频响度均衡、写入 MP4 章节元数据、章节卡实时预览。
 *
 * 克制口径（DESIGN.md §2.3 / §4）：
 *   - 细项只在勾了「章节 HUD」之后才出现，没勾时这一块只有三行开关；
 *   - 预览区限高，不把右侧 Inspector 撑成两屏；
 *   - 任何参数都不写死颜色 / 字号，全部走 tokens.css 语义变量（样式在 clip-longform.css）。
 *
 * 预览走后端 `clip.hud.preview`（同步只读，PNG 落 cache_root/hud/preview/）。后端把
 * 文件名写成 `preview-{mode}-{style}-{position}-{aspect}.png` 的固定名，所以同一组参数
 * 反复改文案会原地覆盖同一个文件 —— 不带版本戳浏览器会一直吃旧图。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Select } from "../../components/ui/Select";
import { ScrubbyNumberInput } from "../../components/ui/ScrubbyNumberInput";
import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { asRecord, pickString } from "../business-shared";
import {
  clampHudDurationSec,
  hudPreviewAspect,
  HUD_DURATION_DEFAULT_SEC,
  HUD_DURATION_MAX_SEC,
  HUD_DURATION_MIN_SEC,
  type ClipHudMode,
  type ClipHudPosition,
  type ClipHudSettings,
  type ClipHudStyle,
} from "./clip-logic";

const HUD_MODES: Array<{ value: ClipHudMode; labelKey: I18nKey }> = [
  { value: "chapter_card", labelKey: "clip.hud.mode.chapter_card" },
  { value: "card_and_badge", labelKey: "clip.hud.mode.card_and_badge" },
];
const HUD_POSITIONS: Array<{ value: ClipHudPosition; labelKey: I18nKey }> = [
  { value: "top_left", labelKey: "clip.hud.position.top_left" },
  { value: "top_right", labelKey: "clip.hud.position.top_right" },
];
const HUD_STYLES: Array<{ value: ClipHudStyle; labelKey: I18nKey }> = [
  { value: "dark", labelKey: "clip.hud.style.dark" },
  { value: "light", labelKey: "clip.hud.style.light" },
  { value: "minimal", labelKey: "clip.hud.style.minimal" },
];

interface HudPreview {
  /** 破缓存用的版本戳：后端写的是固定文件名，不带戳会一直显示上一张。 */
  stamp: number;
  path: string;
  badgePath: string;
}

/** `wb-media://local?path=…` 已经带一个 query，版本戳只能接 `&`。 */
function previewUrl(path: string, stamp: number): string {
  if (!path) return "";
  const bridge = window.wbDesktop;
  const base = bridge && typeof bridge.mediaUrl === "function" ? bridge.mediaUrl(path) : "";
  return base ? base + "&v=" + stamp : "";
}

export interface ClipHudSectionProps {
  projectId: string;
  candidateId: string;
  /** 预览卡上的标题 / 副标题：跟着「剪辑」Tab 里那两个输入框走。 */
  candidateTitle: string;
  candidateSubtitle: string;
  /** 导出画幅（`16x9` / `9x16` / `1x1`）；预览前必须过 `hudPreviewAspect`。 */
  aspect: string;
  /** app.info 已回、媒体根已放行；否则拼出来的 wb-media 地址会 403。 */
  mediaReady: boolean;
  /** 当前选择里有非章节条目：章节卡只能挂在章节上，开关要禁用并说明原因。 */
  blocked: boolean;
  value: ClipHudSettings;
  onChange: (next: ClipHudSettings) => void;
  /** 整片版式检测结果的一句话说明（缓存自 visual_layout.json）。 */
  visualLayoutSummary?: string;
  /** 触发整片画面避让检测；不传则不渲染按钮。 */
  onDetectLayout?: () => void;
  layoutBusy?: boolean;
}

export function ClipHudSection({
  projectId,
  candidateId,
  candidateTitle,
  candidateSubtitle,
  aspect,
  mediaReady,
  blocked,
  value,
  visualLayoutSummary,
  onDetectLayout,
  layoutBusy = false,
  onChange,
}: ClipHudSectionProps): ReactNode {
  const [preview, setPreview] = useState<HudPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<string>("");
  /** 预览请求代际号：连点样式时先发的慢请求可能后到，把新图覆盖回旧图。 */
  const previewSeqRef = useRef(0);

  const patch = (next: Partial<ClipHudSettings>): void => onChange({ ...value, ...next });

  useEffect(() => {
    if (!value.enabled) {
      previewSeqRef.current += 1;
      setPreview(null);
      setPreviewError("");
      setPreviewBusy(false);
      return;
    }
    const seq = previewSeqRef.current + 1;
    previewSeqRef.current = seq;
    let cancelled = false;
    setPreviewBusy(true);
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("clip.hud.preview", {
          project_id: projectId,
          candidate_id: candidateId,
          title: candidateTitle,
          subtitle: candidateSubtitle,
          hud_mode: value.mode,
          hud_style: value.style,
          hud_position: value.position,
          aspect: hudPreviewAspect(aspect),
        }));
        if (cancelled || seq !== previewSeqRef.current) return;
        setPreview({
          stamp: Date.now(),
          path: pickString(raw, ["path"]),
          badgePath: pickString(raw, ["badge_path"]),
        });
        setPreviewError("");
      } catch (caught: unknown) {
        if (cancelled || seq !== previewSeqRef.current) return;
        setPreview(null);
        setPreviewError(resolveUnknownError(caught));
      } finally {
        if (!cancelled && seq === previewSeqRef.current) setPreviewBusy(false);
      }
    })();
    return () => { cancelled = true; };
  }, [
    value.enabled,
    value.mode,
    value.style,
    value.position,
    projectId,
    candidateId,
    candidateTitle,
    candidateSubtitle,
    aspect,
  ]);

  const cardUrl = preview && mediaReady ? previewUrl(preview.path, preview.stamp) : "";
  const badgeUrl = preview && mediaReady ? previewUrl(preview.badgePath, preview.stamp) : "";

  return (
    <div className="wb-clip-hud" data-testid="clip-hud-section">
      <label className="wb-clip-row">
        <input
          type="checkbox"
          data-testid="clip-hud-enabled"
          checked={value.enabled}
          disabled={blocked}
          onChange={(event) => patch({ enabled: event.target.checked })}
        />
        <span>{t("clip.hud.toggle")}</span>
      </label>
      {blocked ? (
        <p className="wb-clip-hint" data-testid="clip-hud-blocked">{t("clip.hud.segmentOnly")}</p>
      ) : null}

      <label className="wb-clip-row">
        <input
          type="checkbox"
          data-testid="clip-loudnorm"
          checked={value.loudnorm}
          onChange={(event) => patch({ loudnorm: event.target.checked })}
        />
        <span>{t("clip.audio.loudnorm")}</span>
      </label>
      <label className="wb-clip-row">
        <input
          type="checkbox"
          data-testid="clip-write-chapters"
          checked={value.writeChapters}
          onChange={(event) => patch({ writeChapters: event.target.checked })}
        />
        <span>{t("clip.chapters.write")}</span>
      </label>

      {value.enabled ? (
        <>
          <div className="wb-clip-options">
            <label className="wb-field wb-field--inline">
              <span className="wb-field__label">{t("clip.hud.mode")}</span>
              <Select
                value={value.mode}
                onValueChange={(next) => patch({ mode: next as ClipHudMode })}
                options={HUD_MODES.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
                ariaLabel={t("clip.hud.mode")}
                triggerTestId="clip-hud-mode"
              />
            </label>
            <label className="wb-field wb-field--inline">
              <span className="wb-field__label">{t("clip.hud.position")}</span>
              <Select
                value={value.position}
                onValueChange={(next) => patch({ position: next as ClipHudPosition })}
                options={HUD_POSITIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
                ariaLabel={t("clip.hud.position")}
                triggerTestId="clip-hud-position"
              />
            </label>
            {onDetectLayout ? (
              <div className="wb-field wb-field--inline" data-testid="clip-hud-layout-block">
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  data-testid="clip-hud-detect-layout"
                  disabled={layoutBusy}
                  onClick={onDetectLayout}
                >
                  {layoutBusy ? t("clip.hud.detectingLayout") : t("clip.hud.detectLayout")}
                </button>
                {visualLayoutSummary ? (
                  <span className="wb-clip-hint" data-testid="clip-hud-layout-summary">{visualLayoutSummary}</span>
                ) : null}
              </div>
            ) : null}
            <label className="wb-field wb-field--inline">
              <span className="wb-field__label">{t("clip.hud.style")}</span>
              <Select
                value={value.style}
                onValueChange={(next) => patch({ style: next as ClipHudStyle })}
                options={HUD_STYLES.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
                ariaLabel={t("clip.hud.style")}
                triggerTestId="clip-hud-style"
              />
            </label>
            {/* 行首已经有标签：这里 showLabel=false，拖拽 / 双击复原整体挪到数值框上。 */}
            <div className="wb-field wb-field--inline">
              <span className="wb-field__label">{t("clip.hud.duration")}</span>
              <ScrubbyNumberInput
                label={t("clip.hud.duration")}
                showLabel={false}
                value={value.durationSec}
                defaultValue={HUD_DURATION_DEFAULT_SEC}
                min={HUD_DURATION_MIN_SEC}
                max={HUD_DURATION_MAX_SEC}
                step={0.5}
                unit={t("clip.hud.durationUnit")}
                onChange={(next) => patch({ durationSec: clampHudDurationSec(next) })}
                testId="clip-hud-duration"
              />
            </div>
          </div>

          {previewBusy ? <p className="wb-clip-hint" data-testid="clip-hud-preview-loading">{t("clip.hud.previewLoading")}</p> : null}
          {previewError ? (
            <p className="wb-clip-hint" data-testid="clip-hud-preview-error">
              {t("clip.hud.previewFailed", { message: previewError })}
            </p>
          ) : null}
          {cardUrl || badgeUrl ? (
            <div className="wb-clip-hud__preview" data-testid="clip-hud-preview">
              {/* 明说这是「叠加到成片上的渲染样张」：不加标签时一排图片会被读成可点的按钮。 */}
              <span className="wb-clip-hud__preview-label" data-testid="clip-hud-preview-label">{t("clip.hud.previewLabel")}</span>
              {cardUrl ? (
                <img
                  className="wb-clip-hud__card"
                  src={cardUrl}
                  alt={t("clip.hud.preview")}
                  data-testid="clip-hud-preview-card"
                />
              ) : null}
              {badgeUrl ? (
                <img
                  className="wb-clip-hud__badge"
                  src={badgeUrl}
                  alt={t("clip.hud.previewBadge")}
                  data-testid="clip-hud-preview-badge"
                />
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}