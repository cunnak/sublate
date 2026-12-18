/**
 * pages/clip/ClipFold.tsx —— 导出参数区里的折叠块。
 * ---------------------------------------------------------------------------
 * 竖屏构图追踪与 BGM 属于「导出一条成片时才用得上」的参数：铺成常驻长墙会把
 * 导出规格挤到屏幕外，收进折叠块后默认收起、点一下就开。
 *
 * 故意用原生 `<details>`：开合状态不需要进 React 状态，也就不会在父组件重渲染时
 * 被意外重置；标题只留一行，说明走 `title` 悬停。
 */
import { type ReactNode } from "react";

export interface ClipFoldProps {
  title: string;
  /** 悬停说明：折叠块收起时也能在 title 里看到。 */
  hint?: string;
  testId: string;
  defaultOpen?: boolean;
  children: ReactNode;
}

export function ClipFold({ title, hint, testId, defaultOpen = false, children }: ClipFoldProps): ReactNode {
  return (
    <details className="wb-clip-fold" data-testid={testId} open={defaultOpen}>
      <summary className="wb-clip-fold__summary" title={hint}>
        <span className="wb-clip-fold__title">{title}</span>
      </summary>
      <div className="wb-clip-fold__body">{children}</div>
    </details>
  );
}
