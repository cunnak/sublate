import type { LucideIcon, LucideProps } from "lucide-react";

export interface IconProps extends Omit<LucideProps, "size" | "strokeWidth"> {
  icon: LucideIcon;
  size?: number;
  label?: string;
}

/**
 * 统一图标入口：固定 1.5px 线宽、整数尺寸与 lucide 的整数 viewBox。
 * 图标库只允许 lucide-react（MIT），禁止 emoji 或手绘 SVG 充当图标。
 */
export function Icon({ icon: Glyph, size = 16, label, className, ...rest }: IconProps) {
  return (
    <Glyph
      size={size}
      strokeWidth={1.5}
      absoluteStrokeWidth
      className={className}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? "img" : undefined}
      focusable="false"
      {...rest}
    />
  );
}
