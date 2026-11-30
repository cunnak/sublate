import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Renderer build for the Electron shell. Loaded from dist/index.html over
// file:// inside BrowserWindow; assets must stay relative (base: "./").
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome120",
    sourcemap: false,
  },
});
