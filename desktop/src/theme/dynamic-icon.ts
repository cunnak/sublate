/**
 * dynamic-icon.ts —— 主题 & 调色板自适应运行期窗口/任务栏图标同步。
 * ---------------------------------------------------------------------------
 * 每次皮肤切换、系统深浅变化或用户调整调色板颜色时，读取 :root 的实时计算色值，
 * 在离屏 128×128 Canvas 上重绘 Sublate 图标并经 wb:shell:set-window-icon 推给主进程
 * BrowserWindow.setIcon，实现任务栏 / Alt-Tab / 窗口图标实时变色。
 *
 * 本文件零硬编码颜色字面量（全走 getComputedStyle），直接通过 check_colors.py 门禁。
 */
import { getDesktopShell } from "../system/shell-bridge";
import { parseCssColorToRgb, subscribeAccent } from "./accent";
import { subscribeSkin } from "./skin";

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawPolygon(ctx: CanvasRenderingContext2D, pts: ReadonlyArray<[number, number]>, scale: number): void {
  ctx.beginPath();
  pts.forEach(([x, y], index) => {
    if (index === 0) ctx.moveTo(x * scale, y * scale);
    else ctx.lineTo(x * scale, y * scale);
  });
  ctx.closePath();
}

export function renderDynamicSublateIconDataUrl(size = 128): string | null {
  if (typeof document === "undefined" || !document.documentElement) return null;
  const styles = getComputedStyle(document.documentElement);
  const bgColor = styles.getPropertyValue("--bg").trim();
  const panelColor = styles.getPropertyValue("--panel").trim();
  const lineColor = styles.getPropertyValue("--line").trim();
  const mutedColor = styles.getPropertyValue("--muted").trim();
  const textColor = styles.getPropertyValue("--text").trim();
  const accentColor = styles.getPropertyValue("--accent").trim();
  const accentHoverColor = styles.getPropertyValue("--accent-hover").trim() || accentColor;

  if (!bgColor || !accentColor || !textColor) return null;

  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const s = size / 256;
  const pad = 6 * s;
  const tileSide = 244 * s;
  const radius = 56 * s;

  // 1. 圆角底板渐变（上 --panel 下 --bg）
  ctx.save();
  drawRoundedRect(ctx, pad, pad, tileSide, tileSide, radius);
  ctx.clip();

  const bgGrad = ctx.createLinearGradient(0, pad, 0, pad + tileSide);
  bgGrad.addColorStop(0, panelColor || bgColor);
  bgGrad.addColorStop(1, bgColor);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, size, size);

  // 2. 柔和径向强调光晕（color-mix + transparent，无硬边圆圈、无颜色字面量）
  ctx.save();
  const glow = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, 114 * s);
  glow.addColorStop(0, `color-mix(in srgb, ${accentColor} 16%, transparent)`);
  glow.addColorStop(0.6, `color-mix(in srgb, ${accentColor} 6%, transparent)`);
  glow.addColorStop(1, "transparent");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, size, size);
  ctx.restore();

  ctx.restore();

  // 3. 外缘细描边
  if (lineColor) {
    ctx.save();
    drawRoundedRect(ctx, pad, pad, tileSide, tileSide, radius);
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = Math.max(1.5, 4 * s);
    ctx.stroke();
    ctx.restore();
  }

  // 4. 正题左楔（--muted）与反题右楔（--text）
  ctx.fillStyle = mutedColor || textColor;
  drawPolygon(
    ctx,
    [
      [44, 198],
      [108, 198],
      [124, 152],
      [68, 152],
    ],
    s,
  );
  ctx.fill();

  ctx.save();
  ctx.globalAlpha = 0.92;
  ctx.fillStyle = textColor;
  drawPolygon(
    ctx,
    [
      [148, 198],
      [212, 198],
      [188, 152],
      [132, 152],
    ],
    s,
  );
  ctx.fill();
  ctx.restore();

  // 5. 升维合题棱尖（--accent-hover -> --accent）
  const synthGrad = ctx.createLinearGradient(64 * s, 46 * s, 192 * s, 142 * s);
  const hoverRgb = parseCssColorToRgb(accentHoverColor);
  synthGrad.addColorStop(0, hoverRgb ? accentHoverColor : accentColor);
  synthGrad.addColorStop(1, accentColor);
  ctx.fillStyle = synthGrad;
  drawPolygon(
    ctx,
    [
      [128, 46],
      [192, 142],
      [64, 142],
    ],
    s,
  );
  ctx.fill();

  // 6. 内切几何暗面（--bg 叠加低透明）
  ctx.save();
  ctx.globalAlpha = 0.28;
  ctx.fillStyle = bgColor;
  drawPolygon(
    ctx,
    [
      [128, 86],
      [152, 126],
      [104, 126],
    ],
    s,
  );
  ctx.fill();
  ctx.restore();

  try {
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

let lastSentIconUrl = "";

export function syncDynamicWindowIcon(): void {
  const shell = getDesktopShell();
  if (!shell?.setWindowIcon) return;
  const dataUrl = renderDynamicSublateIconDataUrl(256);
  if (!dataUrl || dataUrl === lastSentIconUrl) return;
  lastSentIconUrl = dataUrl;
  try {
    void shell.setWindowIcon(dataUrl).catch(() => undefined);
  } catch {
    /* 旧 preload 缺 setWindowIcon 时静默保持默认 .ico */
  }
}

export function initDynamicWindowIcon(): () => void {
  const cleanups: Array<() => void> = [];
  const scheduleSync = (): void => {
    // 下一帧读 computed style，确保 data-skin 与 inline CSS 变量均已完成重算。
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => syncDynamicWindowIcon());
    } else {
      syncDynamicWindowIcon();
    }
  };

  cleanups.push(subscribeSkin(() => scheduleSync()));
  cleanups.push(subscribeAccent(() => scheduleSync()));

  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (): void => scheduleSync();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      cleanups.push(() => media.removeEventListener("change", onChange));
    }
  }

  const shell = getDesktopShell();
  if (shell?.onNativeThemeUpdated) {
    try {
      const off = shell.onNativeThemeUpdated(() => scheduleSync());
      if (typeof off === "function") cleanups.push(off);
    } catch {
      /* ignore */
    }
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const onLoad = (): void => scheduleSync();
    window.addEventListener("load", onLoad, { once: true });
    cleanups.push(() => window.removeEventListener("load", onLoad));
  }

  scheduleSync();

  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        /* ignore */
      }
    }
  };
}
