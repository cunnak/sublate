import { t } from "../i18n";
import { SublateMark } from "./SublateMark";
import { ThemeMenu } from "./ThemeMenu";

export interface TitleBarProps {
  /** 当前工作区 / 项目上下文。M2 阶段固定为设计系统陈列。 */
  context?: string;
}

/**
 * 38px 融合标题栏。
 * - 整条为窗口拖拽区（-webkit-app-region: drag）
 * - 按钮/菜单等交互元素统一 no-drag（见 titlebar.css）
 * - 右侧预留 144px 给 Windows 原生窗口按钮，避免被 titleBarOverlay 覆盖
 */
export function TitleBar({ context = t("titlebar.context.default") }: TitleBarProps) {
  return (
    <header className="wb-titlebar wb-shell-surface" data-testid="wb-titlebar">
      <div className="wb-titlebar__brand">
        <span className="wb-titlebar__mark">
          <SublateMark size={15} />
        </span>
        <span className="wb-titlebar__product">{t("app.name")}</span>
      </div>
      <span className="wb-titlebar__divider" aria-hidden="true" />
      <span className="wb-titlebar__context" data-testid="wb-titlebar-context">
        {context}
      </span>
      <span className="wb-titlebar__spacer" />
      <div className="wb-titlebar__actions">
        <ThemeMenu />
      </div>
      <div className="wb-titlebar__reserve" data-testid="wb-titlebar-reserve" aria-hidden="true" />
    </header>
  );
}
