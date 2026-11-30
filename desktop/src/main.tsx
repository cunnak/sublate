import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import "./styles/base.css";

const container = document.getElementById("root");

if (!container) {
  throw new Error("未找到根节点：请检查 index.html 是否提供 #root 容器");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
