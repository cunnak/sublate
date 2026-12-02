import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import { bootstrapDesktopShell, hydrateDesktopShellPrefs } from "./system/desktop-prefs";
import { initNotificationSounds } from "./system/sound";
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

bootstrapSkin();
bootstrapDesktopShell();
initTitleBarTheme();
initNotificationSounds();
void hydrateDesktopShellPrefs();

const container = document.getElementById("root");

if (!container) {
  throw new Error("未找到根节点：请检查 index.html 是否提供 #root 容器");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
