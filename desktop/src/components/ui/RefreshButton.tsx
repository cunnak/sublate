import type { ButtonHTMLAttributes, MouseEvent, ReactNode } from "react";
import { RefreshCw, type LucideIcon } from "lucide-react";

import { Icon } from "./Icon";
import { useRefreshSpin } from "./useRefreshSpin";

export interface RefreshButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  /** 点击后触发并参与「至少转满一圈 + 等 Promise settle」的刷新动作。 */
  onRefresh?: () => unknown;
  /** 图标可选覆写（默认 RefreshCw；如二维码态可传 qr ? RefreshCw : QrCode）。 */
  icon?: LucideIcon;
  iconSize?: number;
  /** 是否允许图标随本次刷新旋转；非 RefreshCw 图标态可传 false 避免误转。 */
  spin?: boolean;
  minMs?: number;
  children?: ReactNode;
}

/** 刷新按钮防复发原语：内置 useRefreshSpin + 图标 + trigger(onRefresh)。 */
export function RefreshButton({
  onRefresh,
  icon = RefreshCw,
  iconSize = 16,
  spin = true,
  minMs,
  className,
  type = "button",
  onClick,
  children,
  ...buttonProps
}: RefreshButtonProps) {
  const refreshSpin = useRefreshSpin(minMs);
  const iconSpinClass = spin ? refreshSpin.spinClassName : undefined;
  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    if (spin) {
      refreshSpin.trigger(onRefresh);
    } else {
      void onRefresh?.();
    }
    onClick?.(event);
  };
  return (
    <button type={type} className={className} onClick={handleClick} data-spinning={iconSpinClass ? "true" : undefined} {...buttonProps}>
      <Icon icon={icon} size={iconSize} className={iconSpinClass} />
      {children}
    </button>
  );
}
