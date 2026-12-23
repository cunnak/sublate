/**
 * pages/clip/ClipFold.tsx —— 导出参数区里的折叠块。
 * ---------------------------------------------------------------------------
 * 竖屏构图追踪与 BGM 属于「导出一条成片时才用得上」的参数：铺成常驻长墙会把
 * 导出规格挤到屏幕外，收进折叠块后默认收起、点一下平滑展开。
 */
import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";

import { Icon } from "../../components/ui/Icon";

export interface ClipFoldProps {
  title: string;
  /** 悬停说明：折叠块收起时也能在 title 里看到。 */
  hint?: string;
  testId: string;
  defaultOpen?: boolean;
  children: ReactNode;
}

export function ClipFold({ title, hint, testId, defaultOpen = false, children }: ClipFoldProps): ReactNode {
  const [open, setOpen] = useState<boolean>(defaultOpen);

  return (
    <div className="wb-clip-fold" data-testid={testId} data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="wb-clip-fold__summary"
        title={hint}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="wb-clip-fold__chevron" data-open={open ? "true" : "false"} aria-hidden="true">
          <Icon icon={ChevronRight} size={14} />
        </span>
        <span className="wb-clip-fold__title">{title}</span>
      </button>
      <div className="wb-accordion" data-open={open ? "true" : "false"} aria-hidden={!open}>
        <div className="wb-accordion__inner">
          <div className="wb-clip-fold__body">{children}</div>
        </div>
      </div>
    </div>
  );
}
