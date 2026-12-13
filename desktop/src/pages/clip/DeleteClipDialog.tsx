/**
 * pages/clip/DeleteClipDialog.tsx —— 删除切片的二次确认（受控 Radix Dialog）。
 * ---------------------------------------------------------------------------
 * 删除不可撤销，所以确认必须走对话框而不是 window.confirm（桌面壳禁原生弹窗）。
 * busy 期间两个键一起禁用，防连点重放。
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import type { ReactNode } from "react";

import { t } from "../../i18n";

export interface DeleteClipDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  onConfirm: () => void;
  busy?: boolean;
}

export function DeleteClipDialog({
  open,
  onOpenChange,
  title,
  onConfirm,
  busy = false,
}: DeleteClipDialogProps): ReactNode {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content className="wb-dialog__content" data-testid="clip-delete-dialog">
          <div className="wb-dialog__header">
            <DialogPrimitive.Title className="wb-dialog__title">
              {t("clip.delete.title")}
            </DialogPrimitive.Title>
            <DialogPrimitive.Description className="wb-dialog__description">
              {t("clip.delete.confirm", { title })}
            </DialogPrimitive.Description>
          </div>
          <div className="wb-clip-dialog__actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="clip-delete-cancel"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {t("dialog.close")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--danger"
              data-testid="clip-delete-confirm"
              disabled={busy}
              onClick={onConfirm}
            >
              {t("clip.delete")}
            </button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
