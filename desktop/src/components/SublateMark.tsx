/**
 * SublateMark —— Sublate（扬弃 · Aufhebung）唯一矢量品牌标组件。
 * ---------------------------------------------------------------------------
 * 全部配色走 tokens.css 语义变量（currentColor / var(--accent) / var(--panel) / var(--bg)），
 * 零硬编码色值，在 studio / ark / exhibition 及自定义调色板下自动适配。
 *
 * 两种形态：
 * - mark（默认）：透明底极简双色标，用于顶栏、标题栏与关于页；
 * - tile：带圆角底板的完整应用图标形态，用于构成主义启动片头（支持逐原语动效）。
 */
import type { ReactNode } from "react";

export interface SublateMarkProps {
  size?: number;
  variant?: "mark" | "tile";
  animated?: boolean;
  className?: string;
}

export function SublateMark({
  size = 16,
  variant = "mark",
  animated = false,
  className = "",
}: SublateMarkProps): ReactNode {
  const classes = [
    "sublate-mark",
    variant === "tile" ? "sublate-mark--tile" : "sublate-mark--inline",
    animated ? "sublate-mark--animated" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  if (variant === "tile") {
    return (
      <svg
        viewBox="0 0 256 256"
        width={size}
        height={size}
        className={classes}
        aria-hidden="true"
        focusable="false"
      >
        <rect
          className="sublate-mark__tile-bg"
          x="6"
          y="6"
          width="244"
          height="244"
          rx="56"
        />
        <g className="sublate-mark__thesis">
          <path d="M44 198 L108 198 L124 152 L68 152 Z" />
        </g>
        <g className="sublate-mark__antithesis">
          <path d="M148 198 L212 198 L188 152 L132 152 Z" />
        </g>
        <rect
          className="sublate-mark__seam"
          x="56"
          y="145"
          width="144"
          height="4"
          rx="2"
        />
        <g className="sublate-mark__synthesis">
          <path d="M128 46 L192 142 L64 142 Z" />
          <polygon
            className="sublate-mark__facet"
            points="128,86 152,126 104,126"
          />
        </g>
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 256 256"
      width={size}
      height={size}
      className={classes}
      aria-hidden="true"
      focusable="false"
    >
      <polygon
        className="sublate-mark__thesis"
        points="36,196 106,196 122,148 64,148"
      />
      <polygon
        className="sublate-mark__antithesis"
        points="150,196 220,196 192,148 134,148"
      />
      <polygon
        className="sublate-mark__synthesis"
        points="128,44 192,144 64,144"
      />
    </svg>
  );
}
