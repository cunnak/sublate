import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import { t } from "../../i18n";
import { Icon } from "./Icon";

export interface DialogProps {
  /** 触发元素；受控用法（open 由外部决定）可以不给。 */
  trigger?: ReactElement;
  /** 受控开合；两个都不给时保持既有的非受控行为。 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  triggerTestId?: string;
  contentTestId?: string;
}

export function Dialog({
  trigger,
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  triggerTestId,
  contentTestId,
}: DialogProps) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      {trigger ? (
        <DialogPrimitive.Trigger asChild data-testid={triggerTestId}>
          {trigger}
        </DialogPrimitive.Trigger>
      ) : null}
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content className="wb-dialog__content" data-testid={contentTestId}>
          <div className="wb-dialog__header">
            <DialogPrimitive.Title className="wb-dialog__title">{title}</DialogPrimitive.Title>
            {description ? (
              <DialogPrimitive.Description className="wb-dialog__description">
                {description}
              </DialogPrimitive.Description>
            ) : null}
          </div>
          {children ? <div className="wb-dialog__body">{children}</div> : null}
          <div className="wb-dialog__footer">
            {footer ?? (
              <DialogPrimitive.Close asChild>
                <button type="button" className="wb-button wb-button--secondary">
                  {t("dialog.close")}
                </button>
              </DialogPrimitive.Close>
            )}
          </div>
          <DialogPrimitive.Close asChild>
            <button type="button" className="wb-icon-button wb-dialog__close" aria-label={t("dialog.close.label")} title={t("dialog.close.label")}>
              <Icon icon={X} size={16} />
            </button>
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
