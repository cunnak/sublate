/**
 * style-logic.ts —— 字幕样式编辑器（#10）的纯逻辑层：字段契约、参考几何、本地校验。
 * ---------------------------------------------------------------------------
 * 为什么单独一层：这里的数（字号上下限、主副最小字号差、圆角条告警比例、参考画布）
 * 真源都在 Python 的 `video_workbench/core/styles.py`，前端只镜像一份用于**即时**
 * 反馈；真正的拒收仍由后端 `validate()` 决定。两份必须逐值对齐，否则会出现
 * 「前端说没问题、保存却被拒」或者反过来「前端拦着、后端其实接受」。
 *
 * 颜色一律不写字面量：默认色来自后端返回的 config，画布底色来自
 * `styles/tokens.css` 的 `--sub-preview-backdrop-*`（`scripts/check_colors.py`
 * 只允许 tokens.css 出现色值）。
 */
import { t, type I18nKey } from "../../../i18n";
import type {
  StyleCanvas,
  StyleFaceV2,
  StylePreviewV2,
  StyleRoundedV2,
  StyleV2,
} from "../../../../shared/ipc-contract";

/* ------------------------------------------------------------- 与后端对齐的常量 */

/** 主副字幕字号差下限（`styles.py:MIN_SIZE_GAP`）。低于它后端直接 VALIDATION 拒收。 */
export const MIN_SIZE_GAP = 4;
/** 圆角条宽度告警比例（`styles.py:BAR_WARN_RATIO`）。只告警，不拒收。 */
export const BAR_WARN_RATIO = 0.9;
export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 120;
export const MARGIN_MIN = 0;
export const MARGIN_MAX = 1000;
export const ROUNDED_PADDING_MAX = 400;
export const RADIUS_MAX = 40;

/** 字号的实际基准画布（`styles.py:REF_CANVAS`）。 */
export const REFERENCE_LANDSCAPE: StyleCanvas = { width: 1920, height: 1080 };
export const REFERENCE_PORTRAIT: StyleCanvas = { width: 1080, height: 1920 };
/** 预览示意图画布（`styles.py:canvas_size`）。比参考画布小，字号要按比例缩。 */
export const CANVAS_LANDSCAPE: StyleCanvas = { width: 1280, height: 720 };
export const CANVAS_PORTRAIT: StyleCanvas = { width: 720, height: 1280 };

/**
 * 预览示例文本的**键名**；值在 i18n 字典里（`styles.py:_SAMPLE` 是同义的默认语种文本）。
 *
 * 三档长度只影响圆角条宽度估算与画布排版。这里存键名而不是字面量：示例文本是
 * 要显示给用户看的字幕样例，属于界面文案，必须随语种切换。它此前是样式子树里
 * 唯一一处「允许存在的裸中文」，白名单因此长期非空。
 */
export const SAMPLE_TEXT: Record<StylePreviewV2["text_length"], I18nKey> = {
  short: "subtitle.style.sample.short",
  medium: "subtitle.style.sample.medium",
  long: "subtitle.style.sample.long",
};

/* ------------------------------------------------------------------ 选项集合 */

export interface ChoiceOption {
  value: string;
  labelKey: string;
}

export const MODE_OPTIONS: ChoiceOption[] = [
  { value: "ass", labelKey: "subtitle.style.mode.ass" },
  { value: "rounded", labelKey: "subtitle.style.mode.rounded" },
];

export const LAYOUT_OPTIONS: ChoiceOption[] = [
  { value: "original_top", labelKey: "subtitle.style.layout.originalTop" },
  { value: "translated_top", labelKey: "subtitle.style.layout.translatedTop" },
  { value: "original_only", labelKey: "subtitle.style.layout.originalOnly" },
  { value: "translated_only", labelKey: "subtitle.style.layout.translatedOnly" },
];

/** ASS numpad 编号 1–9（`styles.py:ALIGNMENTS`），2 = 中下，与 `_face()` 默认一致。 */
export const ALIGNMENT_OPTIONS: ChoiceOption[] = [
  { value: "1", labelKey: "subtitle.style.align.1" },
  { value: "2", labelKey: "subtitle.style.align.2" },
  { value: "3", labelKey: "subtitle.style.align.3" },
  { value: "4", labelKey: "subtitle.style.align.4" },
  { value: "5", labelKey: "subtitle.style.align.5" },
  { value: "6", labelKey: "subtitle.style.align.6" },
  { value: "7", labelKey: "subtitle.style.align.7" },
  { value: "8", labelKey: "subtitle.style.align.8" },
  { value: "9", labelKey: "subtitle.style.align.9" },
];

/** `styles.py:BORDER_STYLES` 只允许 1（描边+阴影）与 3（实心框）。 */
export const BORDER_OPTIONS: ChoiceOption[] = [
  { value: "1", labelKey: "subtitle.style.border.1" },
  { value: "3", labelKey: "subtitle.style.border.3" },
];

export const PREVIEW_TEXT_OPTIONS: ChoiceOption[] = [
  { value: "short", labelKey: "subtitle.style.previewText.short" },
  { value: "medium", labelKey: "subtitle.style.previewText.medium" },
  { value: "long", labelKey: "subtitle.style.previewText.long" },
];

export const PREVIEW_ORIENT_OPTIONS: ChoiceOption[] = [
  { value: "landscape", labelKey: "subtitle.style.previewOrient.landscape" },
  { value: "portrait", labelKey: "subtitle.style.previewOrient.portrait" },
];

export const PREVIEW_BACKDROP_OPTIONS: ChoiceOption[] = [
  { value: "dark", labelKey: "subtitle.style.previewBackdrop.dark" },
  { value: "light", labelKey: "subtitle.style.previewBackdrop.light" },
  { value: "image", labelKey: "subtitle.style.previewBackdrop.image" },
];

/* ---------------------------------------------------------------- 数值字段表 */

/**
 * 一个数值字段的完整契约。
 *
 * `defaultValue` 抄的是 `styles.py` 的 `_face()` / `_rounded()` 出厂值——
 * `ScrubbyNumberInput` 双击复原要用它，写错就等于「双击把我改成了别的数」。
 */
export interface NumberFieldSpec {
  key: string;
  labelKey: string;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  hintKey?: string;
}

/** 主/副字幕「基础」区的两个数值（其余走分组）。 */
export const FACE_BASIC_NUMBERS: NumberFieldSpec[] = [
  { key: "size", labelKey: "subtitle.style.field.size", min: FONT_SIZE_MIN, max: FONT_SIZE_MAX, step: 1, defaultValue: 72 },
  { key: "spacing", labelKey: "subtitle.style.field.spacing", min: -20, max: 20, step: 0.1, defaultValue: 0 },
];

export const FACE_TEXT_NUMBERS: NumberFieldSpec[] = [
  { key: "opacity", labelKey: "subtitle.style.field.opacity", min: 0, max: 1, step: 0.05, defaultValue: 1 },
  { key: "outline_opacity", labelKey: "subtitle.style.field.outlineOpacity", min: 0, max: 1, step: 0.05, defaultValue: 1 },
  { key: "blur", labelKey: "subtitle.style.field.blur", min: 0, max: 100, step: 0.1, defaultValue: 0 },
];

export const FACE_SHADOW_NUMBERS: NumberFieldSpec[] = [
  { key: "shadow_distance", labelKey: "subtitle.style.field.shadowDistance", min: 0, max: 100, step: 0.5, defaultValue: 1.5 },
  { key: "shadow_opacity", labelKey: "subtitle.style.field.shadowOpacity", min: 0, max: 1, step: 0.05, defaultValue: 1 },
];

export const FACE_BACKGROUND_NUMBERS: NumberFieldSpec[] = [
  { key: "outline_width", labelKey: "subtitle.style.field.outlineWidth", min: 0, max: 100, step: 0.5, defaultValue: 3 },
  { key: "background_opacity", labelKey: "subtitle.style.field.backgroundOpacity", min: 0, max: 1, step: 0.05, defaultValue: 0.5 },
];

export const FACE_PLACEMENT_NUMBERS: NumberFieldSpec[] = [
  { key: "margin_l", labelKey: "subtitle.style.field.marginL", min: MARGIN_MIN, max: MARGIN_MAX, step: 1, defaultValue: 60 },
  { key: "margin_r", labelKey: "subtitle.style.field.marginR", min: MARGIN_MIN, max: MARGIN_MAX, step: 1, defaultValue: 60 },
  { key: "margin_v", labelKey: "subtitle.style.field.marginV", min: MARGIN_MIN, max: MARGIN_MAX, step: 1, defaultValue: 63 },
];

export const FACE_TRANSFORM_NUMBERS: NumberFieldSpec[] = [
  { key: "scale_x", labelKey: "subtitle.style.field.scaleX", min: 10, max: 1000, step: 1, defaultValue: 100 },
  { key: "scale_y", labelKey: "subtitle.style.field.scaleY", min: 10, max: 1000, step: 1, defaultValue: 100 },
  { key: "angle", labelKey: "subtitle.style.field.angle", min: -360, max: 360, step: 0.5, defaultValue: 0, hintKey: "subtitle.style.field.angle.hint" },
];

export const ROUNDED_BASIC_NUMBERS: NumberFieldSpec[] = [
  { key: "size", labelKey: "subtitle.style.field.size", min: FONT_SIZE_MIN, max: FONT_SIZE_MAX, step: 1, defaultValue: 60 },
  { key: "bg_alpha", labelKey: "subtitle.style.field.bgAlpha", min: 0, max: 1, step: 0.05, defaultValue: 0.6 },
  {
    key: "corner_radius",
    labelKey: "subtitle.style.field.cornerRadius",
    min: 0,
    max: RADIUS_MAX,
    step: 1,
    defaultValue: 8,
    hintKey: "subtitle.style.field.cornerRadius.hint",
  },
];

export const ROUNDED_SPACING_NUMBERS: NumberFieldSpec[] = [
  { key: "padding_h", labelKey: "subtitle.style.field.paddingH", min: 0, max: ROUNDED_PADDING_MAX, step: 1, defaultValue: 24 },
  { key: "padding_v", labelKey: "subtitle.style.field.paddingV", min: 0, max: ROUNDED_PADDING_MAX, step: 1, defaultValue: 12 },
  { key: "margin_bottom", labelKey: "subtitle.style.field.marginBottom", min: 0, max: ROUNDED_PADDING_MAX, step: 1, defaultValue: 180 },
  { key: "line_spacing", labelKey: "subtitle.style.field.lineSpacing", min: 0, max: 40, step: 1, defaultValue: 6 },
  { key: "letter_spacing", labelKey: "subtitle.style.field.letterSpacing", min: -20, max: 20, step: 1, defaultValue: 0 },
];

/** 主副字幕间距：0–1000（`styles.py:validate` 的 MARGIN_MIN–MARGIN_MAX）。 */
export const VERTICAL_GAP_FIELD: NumberFieldSpec = {
  key: "vertical_gap",
  labelKey: "subtitle.style.field.verticalGap",
  min: MARGIN_MIN,
  max: MARGIN_MAX,
  step: 1,
  defaultValue: 12,
  hintKey: "subtitle.style.field.verticalGap.hint",
};

/* ---------------------------------------------------------------- 颜色与开关 */

export interface KeyLabel {
  key: string;
  labelKey: string;
  hintKey?: string;
}

export const FACE_COLOR_FIELDS: KeyLabel[] = [
  { key: "color", labelKey: "subtitle.style.field.color" },
  { key: "outline_color", labelKey: "subtitle.style.field.outlineColor" },
  { key: "shadow_color", labelKey: "subtitle.style.field.shadowColor" },
  { key: "background_color", labelKey: "subtitle.style.field.backgroundColor", hintKey: "subtitle.style.field.backgroundColor.hint" },
];

export const ROUNDED_COLOR_FIELDS: KeyLabel[] = [
  { key: "text_color", labelKey: "subtitle.style.field.textColor" },
  { key: "bg_color", labelKey: "subtitle.style.field.bgColor" },
];

export const FACE_TOGGLE_FIELDS: KeyLabel[] = [
  { key: "bold", labelKey: "subtitle.style.field.bold" },
  { key: "italic", labelKey: "subtitle.style.field.italic" },
  { key: "underline", labelKey: "subtitle.style.field.underline" },
  { key: "strikeout", labelKey: "subtitle.style.field.strikeout" },
];

export const ROUNDED_TOGGLE_FIELDS: KeyLabel[] = [
  { key: "primary_box", labelKey: "subtitle.style.field.primaryBox" },
  { key: "secondary_box", labelKey: "subtitle.style.field.secondaryBox" },
];

/** 后端 `_HEX_RE`：只认六位十六进制。写成三字母缩写后端会拒。 */
const HEX_PATTERN = /^#[0-9A-Fa-f]{6}$/;

export function isHexColor(value: string): boolean {
  return HEX_PATTERN.test(String(value || "").trim());
}

/* -------------------------------------------------------------------- 几何 */

export function canvasSize(orientation: StylePreviewV2["orientation"]): StyleCanvas {
  return orientation === "portrait" ? CANVAS_PORTRAIT : CANVAS_LANDSCAPE;
}

export function referenceCanvas(orientation: StylePreviewV2["orientation"]): StyleCanvas {
  return orientation === "portrait" ? REFERENCE_PORTRAIT : REFERENCE_LANDSCAPE;
}

export function sampleText(length: StylePreviewV2["text_length"]): string {
  return t(SAMPLE_TEXT[length] ?? SAMPLE_TEXT.medium);
}

/** 粗估文本像素宽：中日韩按 1 个字宽、拉丁按 0.55（抄 `styles.py:text_width`）。 */
export function textWidth(text: string, size: number): number {
  let total = 0;
  for (const char of String(text || "")) {
    total += size * ((char.codePointAt(0) ?? 0) > 0x2e80 ? 1 : 0.55);
  }
  return total;
}

/** 圆角条占画面宽度比例（抄 `styles.py:bar_ratio`）。 */
export function barRatio(style: StyleV2, canvasWidth = 0): number {
  const width = canvasWidth || referenceCanvas(style.preview.orientation).width;
  const measured = textWidth(sampleText(style.preview.text_length), style.rounded.size) + 2 * style.rounded.padding_h;
  return measured / (width || REFERENCE_LANDSCAPE.width);
}

/* -------------------------------------------------------------------- 校验 */

/**
 * 一条本地问题。
 *
 * `fieldKey` 单独放：`{field}` 这个占位符要先翻译成字段名再插值，
 * 在纯逻辑层翻译会把 i18n 依赖拖进来（这一层要能在 Node 里跑）。
 */
export interface StyleProblem {
  key: string;
  vars?: Record<string, string | number>;
  fieldKey?: string;
}

export interface DraftCheck {
  problems: StyleProblem[];
  warnings: StyleProblem[];
}

function checkRange(
  list: StyleProblem[],
  value: number,
  min: number,
  max: number,
  labelKey: string,
): void {
  if (!Number.isFinite(value) || value < min || value > max) {
    list.push({ key: "subtitle.style.problem.range", vars: { min, max, value }, fieldKey: labelKey });
  }
}

function checkColors(list: StyleProblem[], source: Record<string, unknown>, fields: KeyLabel[]): void {
  for (const field of fields) {
    const value = String(source[field.key] ?? "");
    if (!isHexColor(value)) {
      list.push({ key: "subtitle.style.problem.badColor", vars: { value: value || "—" }, fieldKey: field.labelKey });
    }
  }
}

/**
 * 本地预检：**只报后端一定会拒的那几条 + 后端只告警的那一条**。
 *
 * 不做全量镜像校验，理由：字段上下限已由 `ScrubbyNumberInput` 夹紧，
 * 这里再抄一遍只会多一处会漂的副本；真正兜底的是 `validate()`。
 * 但字号差与圆角条宽度必须在这里算——前者后端会整份拒收（不先说清，
 * 用户改完只看到一条红字），后者后端只给 warning，越早说越好。
 */
export function validateDraft(style: StyleV2): DraftCheck {
  const problems: StyleProblem[] = [];
  const warnings: StyleProblem[] = [];

  const gap = Math.abs(Math.round(style.secondary.size) - Math.round(style.primary.size));
  if (gap < MIN_SIZE_GAP) {
    problems.push({ key: "subtitle.style.problem.sizeGap", vars: { min: MIN_SIZE_GAP, gap } });
  }
  checkRange(problems, style.vertical_gap, MARGIN_MIN, MARGIN_MAX, VERTICAL_GAP_FIELD.labelKey);
  checkRange(problems, style.primary.size, FONT_SIZE_MIN, FONT_SIZE_MAX, "subtitle.style.field.size");
  checkRange(problems, style.secondary.size, FONT_SIZE_MIN, FONT_SIZE_MAX, "subtitle.style.field.size");
  checkRange(problems, style.rounded.size, FONT_SIZE_MIN, FONT_SIZE_MAX, "subtitle.style.field.size");
  checkRange(problems, style.rounded.corner_radius, 0, RADIUS_MAX, "subtitle.style.field.cornerRadius");
  checkRange(problems, style.rounded.bg_alpha, 0, 1, "subtitle.style.field.bgAlpha");
  for (const spec of ROUNDED_SPACING_NUMBERS) {
    if (spec.key === "line_spacing" || spec.key === "letter_spacing") continue;
    checkRange(problems, Number(style.rounded[spec.key as keyof StyleRoundedV2] ?? 0), spec.min, spec.max, spec.labelKey);
  }
  checkColors(problems, style.primary as unknown as Record<string, unknown>, FACE_COLOR_FIELDS);
  checkColors(problems, style.secondary as unknown as Record<string, unknown>, FACE_COLOR_FIELDS);
  checkColors(problems, style.rounded as unknown as Record<string, unknown>, ROUNDED_COLOR_FIELDS);

  if (style.mode === "rounded") {
    const ratio = barRatio(style);
    if (ratio > BAR_WARN_RATIO) {
      warnings.push({
        key: "subtitle.style.warn.barTooWide",
        vars: { percent: Math.round(ratio * 100), limit: Math.round(BAR_WARN_RATIO * 100) },
      });
    }
  }
  return { problems, warnings };
}

/** 只读投影：把一份 `StyleV2` 变成「字段名 → 值」的松散表，给通用控件用。 */
export function faceAsRecord(face: StyleFaceV2): Record<string, unknown> {
  return face as unknown as Record<string, unknown>;
}
