import type { LucideIcon } from "lucide-react";
import { Ellipsis } from "lucide-react";

import { t } from "../../i18n";
import { Icon } from "./Icon";
import { Popover } from "./Popover";

export interface ToolbarAction {
  id: string;
  label: string;
  icon?: LucideIcon;
  onSelect?: () => void;
  testId?: string;
  /** 悬停提示：动作被禁用时说明原因，或补充该动作的副作用。 */
  title?: string;
  disabled?: boolean;
  danger?: boolean;
}

export interface ToolbarProps {
  label?: string;
  /** 每个工具区最多一个 Primary（solid）按钮；类型层面只允许传入一个。 */
  primary?: ToolbarAction;
  secondary?: ToolbarAction[];
  more?: ToolbarAction[];
  moreTestId?: string;
}

function actionClass(variant: "primary" | "secondary" | "danger"): string {
  const base = "wb-button";
  if (variant === "primary") return `${base} wb-button--primary`;
  if (variant === "danger") return `${base} wb-button--danger`;
  return `${base} wb-button--secondary`;
}

function ActionButton({ action, variant }: { action: ToolbarAction; variant: "primary" | "secondary" | "danger" }) {
  return (
    <button
      type="button"
      className={actionClass(variant)}
      data-testid={action.testId}
      disabled={action.disabled}
      title={action.title}
      onClick={action.onSelect}
    >
      {action.icon ? <Icon icon={action.icon} size={15} /> : null}
      <span>{action.label}</span>
    </button>
  );
}

export function Toolbar({ label = t("toolbar.label"), primary, secondary = [], more = [], moreTestId }: ToolbarProps) {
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
                  className="wb-popover__item"
                  data-testid={action.testId}
                  disabled={action.disabled}
                  onClick={action.onSelect}
                >
                  {action.icon ? <Icon icon={action.icon} size={15} className="wb-popover__item-icon" /> : null}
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
