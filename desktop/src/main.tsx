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
