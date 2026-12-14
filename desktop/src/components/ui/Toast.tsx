import * as ToastPrimitive from "@radix-ui/react-toast";
import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { t } from "../../i18n";
import { Icon } from "./Icon";

export type ToastTone = "info" | "success" | "danger";

const TONE_ICONS: Record<ToastTone, LucideIcon> = {
  info: Info,
  success: CheckCircle2,
  danger: AlertTriangle,
};

export function ToastProvider({ children }: { children: ReactNode }) {
  return <ToastPrimitive.Provider duration={4000}>{children}</ToastPrimitive.Provider>;
}

export function ToastViewport() {
  return <ToastPrimitive.Viewport className="wb-toast__viewport" />;
}

export interface ToastProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  tone?: ToastTone;
  contentTestId?: string;
  duration?: number;
}

export function Toast({
  open,
  onOpenChange,
  title,
  description,
  tone = "info",
  contentTestId,
  duration = 4000,
}: ToastProps) {
  return (
    <ToastPrimitive.Root
      className="wb-toast"
      open={open}
      onOpenChange={onOpenChange}
      duration={duration}
      data-testid={contentTestId}
    >
      <div className="wb-toast__content">
        <Icon icon={TONE_ICONS[tone]} size={16} className={`wb-toast__icon wb-toast__icon--${tone}`} />
        <div className="wb-toast__text">
          <ToastPrimitive.Title className="wb-toast__title">{title}</ToastPrimitive.Title>
          {description ? (
            <ToastPrimitive.Description className="wb-toast__description">
              {description}
            </ToastPrimitive.Description>
          ) : null}
        </div>
      </div>
      <ToastPrimitive.Close asChild>
        <button type="button" className="wb-icon-button wb-toast__close" aria-label={t("toast.close.label")} title={t("toast.close.label")}>
          <Icon icon={X} size={14} />
        </button>
      </ToastPrimitive.Close>
    </ToastPrimitive.Root>
  );
}
