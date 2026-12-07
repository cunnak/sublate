import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import { t } from "./i18n";
import { bootstrapDesktopShell, hydrateDesktopShellPrefs } from "./system/desktop-prefs";
import { initNotificationSounds } from "./system/sound";
import { bootstrapAccent } from "./theme/accent";
import { initDynamicWindowIcon } from "./theme/dynamic-icon";
import { bootstrapSkin } from "./theme/skin";
import { initTitleBarTheme } from "./theme/titlebar-theme";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/motion.css";
import "./styles/controls.css";
import "./styles/titlebar.css";
import "./styles/m2.css";
import "./styles/showcase.css";
// M4 键鼠生态：右键菜单 / Keymap 弹窗 / 命令面板 / 拖拽遮罩 / Scrubby。
import "./styles/context-menu.css";
import "./styles/m4.css";
// Dockview 结构样式在前，本项目主题映射在后：--dv-* 只允许在 dockview-theme.css 里声明。
import "dockview-react/dist/styles/dockview.css";
import "./styles/dockview-theme.css";
import "./styles/workspace.css";
import "./styles/business-pages.css";
// 首次启动向导与两个共享组件（LlmProviderToolkit / AsrModelManager）的样式。
import "./styles/onboard.css";
// Sublate 矢量品牌标、调色板与构成主义片头启动动画样式。
import "./styles/splash.css";

bootstrapSkin();
bootstrapAccent();
bootstrapDesktopShell();
initTitleBarTheme();
initDynamicWindowIcon();
initNotificationSounds();
void hydrateDesktopShellPrefs();

const container = document.getElementById("root");

if (!container) {
  throw new Error(t("app.rootMissing"));
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
