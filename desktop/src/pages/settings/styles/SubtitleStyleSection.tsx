/**
 * SubtitleStyleSection.tsx —— 设置页「字幕样式」Tab 的内容（#10）。
 * ---------------------------------------------------------------------------
 * 这一层只做两件事：给 StylesEditor 补一个 Tab 级的说明，以及把作用域钉成
 * **全局**（projectId 传空串）。
 *
 * 为什么要单独一层而不是让设置页直接渲染 StylesEditor：
 * 设置页的 Tab 容器归成员 B 改（SettingsPage.tsx），这里提供的是一个
 * “塞进去就能用”的组件，避免两边同时改同一个文件、也避免设置页去猜
 * 样式编辑器要哪些 props。
 */
import { type ReactNode } from "react";

import { t } from "../../../i18n";

import { StylesEditor } from "./StylesEditor";

export function SubtitleStyleSection(): ReactNode {
  return (
    <div className="sub-style-section" data-testid="settings-styles-section">
      {/* Tab 级说明交给编辑器顶栏（barInfo）：单独占一行的 ? 只是把首屏往下推。 */}
      <StylesEditor projectId="" barInfo={t("subtitle.style.section.globalHint")} />
    </div>
  );
}
