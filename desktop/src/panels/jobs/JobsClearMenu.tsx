/**
 * JobsClearMenu.tsx —— 任务中心顶栏「清理已结束任务」紧凑 Popover 菜单。
 */
import { useState, type ReactNode } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Trash2 } from "lucide-react";

import type { JobClearScope } from "../../../shared/ipc-contract";
import { t } from "../../i18n";

export interface JobsClearMenuProps {
  hasTerminal: boolean;
  hasFailedOrCanceled: boolean;
  busy?: boolean;
  onClear: (scope: JobClearScope) => void;
}

export function JobsClearMenu({
  hasTerminal,
  hasFailedOrCanceled,
  busy = false,
  onClear,
}: JobsClearMenuProps): ReactNode {
  const [open, setOpen] = useState(false);
  const disabled = !hasTerminal || busy;

  const choose = (scope: JobClearScope): void => {
    setOpen(false);
    onClear(scope);
  };

  return (
    <PopoverPrimitive.Root open={disabled ? false : open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          className="wb-tabs__item wb-jobs-icon-tab wb-jobs-clear"
          data-testid="jobs-clear"
          disabled={disabled}
          aria-label={t("jobs.clear.trigger")}
          title={t("jobs.clear.trigger")}
        >
          <Trash2 size={12} />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          className="wb-popover__content wb-jobs-clear__menu"
          align="end"
          sideOffset={4}
        >
          <button
            type="button"
            className="wb-popover__item"
            data-testid="jobs-clear-terminal"
            disabled={!hasTerminal || busy}
            onClick={() => choose("terminal")}
          >
            <span className="wb-popover__item-label">{t("jobs.clear.terminal")}</span>
          </button>
          <button
            type="button"
            className="wb-popover__item"
            data-testid="jobs-clear-failed"
            disabled={!hasFailedOrCanceled || busy}
            onClick={() => choose("failed_canceled")}
          >
            <span className="wb-popover__item-label">{t("jobs.clear.failedCanceled")}</span>
          </button>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
