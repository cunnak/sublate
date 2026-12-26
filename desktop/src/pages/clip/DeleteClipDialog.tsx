/**
 * pages/clip/DeleteClipDialog.tsx —— 删除切片的二次确认（受控 Radix Dialog）。
 * ---------------------------------------------------------------------------
 * 删除不可撤销，所以确认必须走对话框而不是 window.confirm（桌面壳禁原生弹窗）。
 * busy 期间所有键一起禁用，防连点重放。
 *
 * 两种形态：
 *   - 叶子节点：原来的「取消 / 删除」两步确认（clip-delete-confirm）；
 *   - 有子节点：大章 / 含高光的小节必须二选一——仅删当前章节（子节点上浮）或
 *     连同未锁定子节点一起删（clip-delete-keep-children / clip-delete-cascade）。
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import type { ReactNode } from "react";

import { t } from "../../i18n";

export interface DeleteClipDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** 叶子节点的确认回调（等价于 cascade=false）。 */
  onConfirm: () => void;
  /** 直接子节点数；> 0 时走二选一形态。 */
  childCount?: number;
  /** 仅删当前节点，直接子节点 parent_id 置空上浮。 */
  onDeleteKeepChildren?: () => void;
  /** 级联删除未锁定后代（已锁定子节点保留并上浮）。 */
  onDeleteCascade?: () => void;
  busy?: boolean;
}

export function DeleteClipDialog({
  open,
  onOpenChange,
  title,
  onConfirm,
  childCount = 0,
  onDeleteKeepChildren,
  onDeleteCascade,
  busy = false,
}: DeleteClipDialogProps): ReactNode {
  const hasChildren = childCount > 0 && Boolean(onDeleteKeepChildren) && Boolean(onDeleteCascade);
  const handleOpenChange = (next: boolean): void => {
    if (!next && busy) return;
    onOpenChange(next);
  };
  return (
    <DialogPrimitive.Root open={open} onOpenChange={handleOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content className="wb-dialog__content" data-testid="clip-delete-dialog" onEscapeKeyDown={(event) => { if (busy) event.preventDefault(); }} onPointerDownOutside={(event) => { if (busy) event.preventDefault(); }}>
          <div className="wb-dialog__header">
            <DialogPrimitive.Title className="wb-dialog__title">
              {hasChildren ? t("clip.delete.children.title") : t("clip.delete.title")}
            </DialogPrimitive.Title>
            <DialogPrimitive.Description className="wb-dialog__description">
              {hasChildren
                ? t("clip.delete.children.desc", { title, count: childCount })
                : t("clip.delete.confirm", { title })}
            </DialogPrimitive.Description>
          </div>
          {hasChildren ? (
            <div className="wb-clip-dialog__actions wb-clip-dialog__actions--stack">
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="clip-delete-keep-children"
                disabled={busy}
                onClick={() => onDeleteKeepChildren?.()}
              >
                {t("clip.delete.keepChildren")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--danger"
                data-testid="clip-delete-cascade"
                disabled={busy}
                onClick={() => onDeleteCascade?.()}
              >
                {t("clip.delete.cascade")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="clip-delete-cancel"
                disabled={busy}
                onClick={() => handleOpenChange(false)}
              >
                {t("dialog.close")}
              </button>
            </div>
          ) : (
            <div className="wb-clip-dialog__actions">
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="clip-delete-cancel"
                disabled={busy}
                onClick={() => handleOpenChange(false)}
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
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
