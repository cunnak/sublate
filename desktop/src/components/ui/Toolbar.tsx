import type { LucideIcon } from "lucide-react";
import { Ellipsis } from "lucide-react";

import { t } from "../../i18n";
import { Icon } from "./Icon";
import { Popover } from "./Popover";

export interface ToolbarAction {
  id: string;
  label: string;
  icon?: LucideIcon;
  /** 图标额外类名：刷新按钮转起来时挂 `wb-refresh-spin`。 */
  iconClassName?: string;
  onSelect?: () => void;
  testId?: string;
  /** 悬停提示：动作被禁用时说明原因，或补充该动作的副作用。 */
  title?: string;
  disabled?: boolean;
  danger?: boolean;
  /** 次级动作的视觉层级：secondary（默认，带描边）/ ghost（无描边，用于更低频的那几颗）。 */
  variant?: "secondary" | "ghost";
}

export interface ToolbarProps {
  label?: string;
  /** 每个工具区最多一个 Primary（solid）按钮；类型层面只允许传入一个。 */
  primary?: ToolbarAction;
  secondary?: ToolbarAction[];
  more?: ToolbarAction[];
  moreTestId?: string;
  /**
   * Primary 被禁用时显示在它旁边的原因。禁用按钮的 title 只在悬停时可见，
   * 而用户恰恰是在「点不动」的那一刻最需要知道还差什么。
   */
  primaryNote?: string;
  /** 可选：点击禁用原因时引导并聚焦到对应待处理控件；未传时保持纯文本显示。 */
  onPrimaryNoteClick?: () => void;
  primaryNoteTestId?: string;
  primaryNoteTitle?: string;
}

function actionClass(variant: "primary" | "secondary" | "ghost" | "danger"): string {
  const base = "wb-button";
  if (variant === "primary") return `${base} wb-button--primary`;
  if (variant === "danger") return `${base} wb-button--danger`;
  if (variant === "ghost") return `${base} wb-button--ghost`;
  return `${base} wb-button--secondary`;
}

function ActionButton({ action, variant }: { action: ToolbarAction; variant: "primary" | "secondary" | "danger" }) {
  const resolved = variant === "secondary" && action.variant === "ghost" ? "ghost" : variant;
  return (
    <button
      type="button"
      className={actionClass(resolved)}
      data-testid={action.testId}
      disabled={action.disabled}
      title={action.title}
      onClick={action.onSelect}
    >
      {action.icon ? <Icon icon={action.icon} size={15} className={action.iconClassName} /> : null}
      <span>{action.label}</span>
    </button>
  );
}

export function Toolbar({
  label = t("toolbar.label"),
  primary,
  secondary = [],
  more = [],
  moreTestId,
  primaryNote,
  onPrimaryNoteClick,
  primaryNoteTestId,
  primaryNoteTitle,
}: ToolbarProps) {
  return (
    <div className="wb-toolbar" role="toolbar" aria-label={label}>
      {primary ? <ActionButton action={primary} variant="primary" /> : null}
      {secondary.length > 0 ? (
        <div className="wb-toolbar__group">
          {secondary.map((action) => (
            <ActionButton key={action.id} action={action} variant="secondary" />
          ))}
        </div>
      ) : null}
      <span className="wb-toolbar__spacer" />
      {/* 禁用原因放最右：夹在 primary 与 secondary 之间会把两颗按钮读成一句有先后的流程。 */}
      {primaryNote ? (
        onPrimaryNoteClick ? (
          <button
            type="button"
            className="wb-toolbar__note wb-toolbar__note--action"
            data-testid={primaryNoteTestId}
            title={primaryNoteTitle ?? primaryNote}
            onClick={onPrimaryNoteClick}
          >
            <span>{primaryNote}</span>
          </button>
        ) : (
          <span className="wb-toolbar__note" data-testid={primaryNoteTestId}>{primaryNote}</span>
        )
      ) : null}
      {more.length > 0 ? (
        <>
          <span className="wb-toolbar__divider" aria-hidden="true" />
          <Popover
            align="end"
            trigger={
              <button
                type="button"
                className="wb-button wb-button--secondary wb-button--icon"
                aria-label={t("toolbar.more")}
                data-testid={moreTestId}
              >
                <Icon icon={Ellipsis} size={16} />
              </button>
            }
          >
            <div role="menu" aria-label={t("toolbar.more")}>
              {more.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  role="menuitem"
                  className={action.danger ? "wb-popover__item wb-popover__item--danger" : "wb-popover__item"}
                  data-testid={action.testId}
                  disabled={action.disabled}
                  onClick={action.onSelect}
                >
                  {action.icon ? <Icon icon={action.icon} size={15} className={["wb-popover__item-icon", action.iconClassName].filter(Boolean).join(" ")} /> : null}
                  <span className="wb-popover__item-label">{action.label}</span>
                </button>
              ))}
            </div>
          </Popover>
        </>
      ) : null}
    </div>
  );
}
