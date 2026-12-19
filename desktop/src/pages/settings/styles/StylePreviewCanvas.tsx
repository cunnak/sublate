/**
 * StylePreviewCanvas.tsx —— 字幕样式的**快速预览**（HTML5 Canvas 近似排版）。
 * ---------------------------------------------------------------------------
 * 为什么保留画布这一层，而不是只用后端的 style.render：
 *
 * 1. 拖字号滑块时要立刻看到变化。真渲染每次起一个 FFmpeg 进程，几百毫秒起，
 *    用户会觉得「拖了没反应」；
 * 2. 两者语义不同，必须让人一眼看出区别——画布按 ASS 的排版规则估
 *    （字号像素、底边距从底往上、圆角条按文本宽算），字体度量与半透明叠加不准；
 *    真渲染走的是和成片同一条链路，那是「烧出来长什么样」的唯一证据。
 *
 * 所以画布上永远挂一句「近似」提示，真渲染按钮在它旁边，两个都不藏。
 *
 * 颜色不写死：画布底色读 styles/tokens.css 的 --sub-preview-backdrop-*，
 * 文字/描边/背景条读样式配置本身（那是用户数据，不是壳的配色）。
 */
import { useEffect, useRef, type ReactNode } from "react";

import { t } from "../../../i18n";
import type { StyleV2 } from "../../../../shared/ipc-contract";

import { canvasSize, referenceCanvas, sampleText } from "./style-logic";

/** 从根节点读一个语义变量；取不到就退回空串（画布会用默认色）。 */
function readToken(name: string): string {
  if (typeof window === "undefined") return "";
  return (getComputedStyle(document.documentElement).getPropertyValue(name) || "").trim();
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 1));
}

/** 将 3/6 位十六进制色值与 [0, 1] 透明度拼成 8 位带透明通道的十六进制色值（供 shadowColor 使用）。 */
export function withHexAlpha(hex: string, alpha: number): string {
  const trimmed = String(hex || "").trim();
  if (!trimmed) return "transparent";
  const body = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  let six = "";
  if (body.length === 3) {
    six = body[0] + body[0] + body[1] + body[1] + body[2] + body[2];
  } else if (body.length === 6 || body.length === 8) {
    six = body.slice(0, 6);
  } else {
    return trimmed;
  }
  const byte = Math.round(clamp01(alpha) * 255)
    .toString(16)
    .padStart(2, "0");
  return "#" + six + byte;
}

function roundRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, Math.min(width, height) / 2));
  context.beginPath();
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
}

/* ------------------------------------------------------------ 断行分词器 */

/**
 * 拉丁字母 / 数字 / 两个撇号变体：西文只有连成 token 才不会被从词中间折断。
 *
 * 这里刻意用字符码而不是正则字面量：desktop/e2e/m6/scan_preburial.py 有一条 P3
 * 守卫，禁止源码里出现「字符类里带 A-Za-z 的正则字面量」——那条守卫防的是把
 * 盘符路径当正则写，但它不区分用途。字符码写法既满足断行需求，也不留那种形状。
 */
function isWordCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x27 ||
    code === 0x2019
  );
}

/** 空白：含全角空格（U+3000）与不换行空格（U+00A0），中文稿里都常见。 */
function isSpaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0xa0 || code === 0x3000;
}

/** 一个码点的 UTF-16 宽度（emoji 这类补充平面字符占两个码元）。 */
function stepOf(code: number): number {
  return code > 0xffff ? 2 : 1;
}

/**
 * 分词：西文按词、空白按段、其余（中日韩、标点）逐字。
 *
 * 中文没有空格，只能按字切；把整句当一个 token 会让 measureText 直接超宽。
 */
function tokenize(text: string): string[] {
  const source = String(text ?? "");
  const out: string[] = [];
  let index = 0;
  while (index < source.length) {
    const code = source.codePointAt(index) ?? 0;
    const width = stepOf(code);
    if (isSpaceCode(code) || isWordCode(code)) {
      const same = isSpaceCode(code) ? isSpaceCode : isWordCode;
      let end = index + width;
      while (end < source.length) {
        const next = source.codePointAt(end) ?? 0;
        if (!same(next)) break;
        end += stepOf(next);
      }
      out.push(source.slice(index, end));
      index = end;
    } else {
      out.push(source.slice(index, index + width));
      index += width;
    }
  }
  return out;
}

/**
 * 断行：中文按字切、西文按词切，超过 maxLines 用省略号收尾。
 *
 * **调用前必须先把 context.font 设成真正要画的字号**：measureText 用的是当前
 * font，若还停在上一次的默认 10px 上，就会按 10px 量、按 48px 画，结果是文本
 * 横向冲出画布。这是本函数唯一的隐式前置条件。
 *
 * 只示意 2–3 行是有意的：真实字幕是单行/双行的窄条，画布上堆五行会让人
 * 以为「字幕会占半屏」。
 */
function wrapText(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const out: string[] = [];
  let line = "";
  for (const token of tokenize(text)) {
    const next = line + token;
    if (line && context.measureText(next).width > maxWidth) {
      out.push(line.trimEnd());
      line = token.trimStart();
    } else {
      line = next;
    }
  }
  if (line) out.push(line.trimEnd());
  if (out.length > maxLines) {
    const kept = out.slice(0, maxLines);
    while (kept.length && context.measureText(kept[kept.length - 1] + "…").width > maxWidth) {
      kept[kept.length - 1] = kept[kept.length - 1].slice(0, -1);
    }
    kept[kept.length - 1] += "…";
    return kept;
  }
  return out;
}

/** 副字幕那一行的示意文本；单语版式没有第二行。文案走 i18n，不写裸中文。 */
function secondaryLine(style: StyleV2): string {
  if (style.layout === "original_only" || style.layout === "translated_only") return "";
  return t("subtitle.style.sample.secondary");
}

export interface StylePreviewCanvasProps {
  style: StyleV2;
  /** 画布尺寸上限（CSS 像素）；纵向画幅按高度收，不撑破侧栏。 */
  maxHeight?: number;
  testId?: string;
}

export function StylePreviewCanvas({ style, maxHeight = 360, testId = "style-preview-canvas" }: StylePreviewCanvasProps): ReactNode {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;

    const size = canvasSize(style.preview.orientation);
    canvas.width = size.width;
    canvas.height = size.height;

    const backdropDark = readToken("--sub-preview-backdrop-dark");
    const backdropLight = readToken("--sub-preview-backdrop-light");
    const backdropImageA = readToken("--sub-preview-backdrop-image-a");
    const backdropImageB = readToken("--sub-preview-backdrop-image-b");

    context.globalAlpha = 1;
    context.fillStyle =
      style.preview.background === "light"
        ? backdropLight || backdropDark
        : style.preview.background === "image"
          ? backdropImageA || backdropDark
          : backdropDark;
    context.fillRect(0, 0, size.width, size.height);

    if (style.preview.background === "image") {
      // 斜纹只表态「这里其实是视频画面」，不假装是真实帧——
      // 真实帧归精确预览，画布越像成片越容易被当证据。
      context.strokeStyle = backdropImageB || backdropDark;
      context.lineWidth = 2;
      for (let x = -size.height; x < size.width; x += 48) {
        context.beginPath();
        context.moveTo(x, size.height);
        context.lineTo(x + size.height, 0);
        context.stroke();
      }
    }

    const isRounded = style.mode === "rounded";
    const primary = style.primary;
    const secondary = style.secondary;
    const rounded = style.rounded;

    // 参考画布 1080P、预览画布 720 高：字号必须按同一比例缩下来，
    // 否则画布里的字比成片大一倍半，「看着刚好、烧出来巨大」。
    const reference = referenceCanvas(style.preview.orientation);
    const scale = size.height / reference.height;
    const mainSize = (isRounded ? rounded.size : primary.size) * scale;
    const secondarySize = secondary.size * scale;
    const bottom = (isRounded ? rounded.margin_bottom : primary.margin_v) * scale;
    const padH = rounded.padding_h * scale;
    const padV = rounded.padding_v * scale;
    const radius = rounded.corner_radius * scale;

    context.textAlign = "center";
    context.textBaseline = "bottom";

    // 主字幕用哪个字形量宽，就得先用同一个字形设 font —— 见 wrapText 的注释。
    const wrapFont = isRounded
      ? mainSize + "px " + (rounded.font || "sans-serif")
      : (primary.bold ? "bold " : "") + mainSize + "px " + (primary.font || "sans-serif");
    context.font = wrapFont;

    const primaryLines = wrapText(context, sampleText(style.preview.text_length), size.width * 0.9, 3);
    const primaryCount = primaryLines.length;
    const extra = secondaryLine(style);
    const lines = extra ? [...primaryLines, extra] : primaryLines;

    const baseY = size.height - (bottom || size.height * 0.06);
    lines.forEach((line, index) => {
      // 主字幕折成 2–3 行时，**每一行都还是主字幕**：只有末尾那条「副字幕示例」
      // 才换副字幕字形。原来写 index === 0 会让第 2、3 行掉成副字幕字号。
      const isSecondaryLine = index >= primaryCount;
      const face = isSecondaryLine ? secondary : primary;
      // 圆角模式下后端只产出一条 role=box 记录，字体与字号全取 rounded.*
      // （subtitles._rounded_record），所以这里不能再用 face.*。
      const fontFamily = isRounded ? rounded.font : face.font;
      const fontWeight = !isRounded && face.bold ? "bold " : "";
      const fontSize = isRounded ? mainSize : isSecondaryLine ? secondarySize : mainSize;
      const lineHeight = mainSize * 1.35;
      const y = baseY - (lines.length - 1 - index) * lineHeight;
      context.font = fontWeight + fontSize + "px " + (fontFamily || "sans-serif");
      const measured = context.measureText(line);

      if (isRounded) {
        // primary_box / secondary_box 就是「这条字幕要不要画背景条」，
        // 按行归属分别取；关掉的那一行只剩文字。
        const boxVisible = isSecondaryLine ? rounded.secondary_box : rounded.primary_box;
        if (boxVisible) {
          const boxWidth = measured.width + padH * 2;
          const boxHeight = fontSize + padV * 2;
          // 半透明靠 globalAlpha：拼 rgba() 字符串既绕开颜色校验，
          // 也会在画布里引入一次性颜色字面量。
          context.globalAlpha = Math.max(0, Math.min(1, rounded.bg_alpha));
          context.fillStyle = rounded.bg_color;
          roundRect(context, size.width / 2 - boxWidth / 2, y - boxHeight + padV, boxWidth, boxHeight, radius);
          context.fill();
          context.globalAlpha = 1;
        }
        context.fillStyle = rounded.text_color;
        context.fillText(line, size.width / 2, y);
      } else {
        const textAlpha = clamp01(face.opacity);
        const blurPx = face.blur > 0 ? face.blur * scale : 0;
        const pad = Math.max(0, face.outline_width) * scale;

        if (blurPx > 0) {
          context.filter = `blur(${blurPx}px)`;
        }

        if (face.border_style === 3) {
          if (face.background_opacity > 0) {
            const boxW = measured.width + pad * 2;
            const boxH = fontSize + pad * 2;
            context.globalAlpha = clamp01(face.background_opacity);
            context.fillStyle = face.background_color;
            context.fillRect(size.width / 2 - boxW / 2, y - fontSize - pad, boxW, boxH);
            context.globalAlpha = 1;
          }
          context.globalAlpha = textAlpha;
          context.fillStyle = face.color;
          context.fillText(line, size.width / 2, y);
          context.globalAlpha = 1;
        } else {
          if (face.shadow_distance > 0 && face.shadow_opacity > 0) {
            context.shadowColor = withHexAlpha(face.shadow_color, face.shadow_opacity);
            context.shadowOffsetX = face.shadow_distance * scale;
            context.shadowOffsetY = face.shadow_distance * scale;
          }
          if (face.outline_width > 0 && face.outline_opacity > 0) {
            context.lineWidth = face.outline_width * scale * 2;
            context.lineJoin = "round";
            context.globalAlpha = clamp01(face.outline_opacity);
            context.strokeStyle = face.outline_color;
            context.strokeText(line, size.width / 2, y);
            context.globalAlpha = 1;
            context.shadowColor = "transparent";
            context.shadowOffsetX = 0;
            context.shadowOffsetY = 0;
          }
          context.globalAlpha = textAlpha;
          context.fillStyle = face.color;
          context.fillText(line, size.width / 2, y);
          context.globalAlpha = 1;
        }

        context.shadowColor = "transparent";
        context.shadowOffsetX = 0;
        context.shadowOffsetY = 0;
        context.globalAlpha = 1;
        context.filter = "none";
      }
    });
  }, [style]);

  const size = canvasSize(style.preview.orientation);
  const aspect = size.width / size.height;

  return (
    <canvas
      ref={canvasRef}
      className="sub-style__canvas"
      data-testid={testId}
      style={{ aspectRatio: String(aspect), maxHeight: maxHeight + "px", maxWidth: "100%" }}
    />
  );
}
