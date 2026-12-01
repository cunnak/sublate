import { fileURLToPath, URL } from "node:url";

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Renderer build for the Electron shell. Loaded from dist/index.html over
// file:// inside BrowserWindow; assets must stay relative (base: "./").
// "@" mirrors tsconfig.json paths so renderer imports stay short and stable.
export default defineConfig({
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome120",
    sourcemap: false,
  },
});
