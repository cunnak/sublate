/**
 * pages/publish/confirm-dialog.tsx —— 受控的二次确认（Radix Dialog）。
 * ---------------------------------------------------------------------------
 * 发布 / 删除 / 撤回都是不可撤销动作，Toolbar 上那个按钮只负责把弹窗打开；
 * 真正发出去的是这里的确认键。busy 期间两个键一起禁用，防连点重放。
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import type { ReactNode } from "react";

import { t } from "../../i18n";

export interface PublishConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => void;
  busy?: boolean;
  contentTestId?: string;
}

export function PublishConfirmDialog({
  open,
  onOpenChange,
  title,
  body,
  confirmLabel,
  onConfirm,
  busy = false,
  contentTestId,
}: PublishConfirmDialogProps): ReactNode {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content className="wb-dialog__content" data-testid={contentTestId}>
          <div className="wb-publish-confirm">
            <DialogPrimitive.Title className="wb-publish-confirm__title">{title}</DialogPrimitive.Title>
            <DialogPrimitive.Description className="wb-publish-confirm__body">{body}</DialogPrimitive.Description>
            <div className="wb-publish-confirm__actions">
              <button type="button" className="wb-button wb-button--secondary" disabled={busy} onClick={() => onOpenChange(false)}>
                {t("dialog.close")}
              </button>
              <button type="button" className="wb-button wb-button--primary" disabled={busy} onClick={onConfirm}>
                {confirmLabel}
              </button>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
