/**
 * bundle-logic.mjs —— 把 M4 纯函数模块打成一个临时 ESM 文件，供 verify-pure-logic 跑。
 *
 * 为什么需要这一步：Node 的 `--experimental-strip-types` 只剥类型，不会补扩展名，
 * 而本仓库源码按 bundler 语义写 `from "./keys"`（tsconfig `moduleResolution: bundler`）。
 * 用 vite 的 rolldown 打一次包，就能在不起 Electron 的前提下真实执行这些模块。
 *
 * 产物落在系统临时目录，不进仓库。
 */
import { build } from "vite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ENTRY = `
export * as keys from "./src/keymap/keys.ts";
export * as presets from "./src/keymap/presets.ts";
export * as engine from "./src/keymap/engine.ts";
export * as scrub from "./src/components/ui/ScrubbyNumberInput.tsx";
export * as selection from "./src/panels/subtitle-selection.ts";
export * as intake from "./src/components/drop-intake.ts";
export * as timeline from "./src/panels/timeline-menu.ts";
export * as queue from "./src/panels/queue-menu.ts";
export * as subtitleMenu from "./src/panels/subtitle-menu.ts";
export * as palette from "./src/components/CommandPalette.tsx";
export * as libraryMenu from "./src/panels/library-menu.ts";
export * as contextMenu from "./src/components/ui/ContextMenu.tsx";
export * as editContextMenu from "./src/components/ui/edit-context-menu.ts";
export * as i18n from "./src/i18n/index.ts";
export * as semantics from "./src/i18n/semantics.ts";
`;

export async function bundlePureLogic() {
  // 产物落 desktop/.m4-out/ 而不是 %TEMP%：被打包的模块仍 import react / lucide-react，
  // 外部化之后要能从产物位置解析到 node_modules（%TEMP% 下找不到）。
  // 该目录已在 .gitignore 里忽略，且每次构建前清空。
  const outDir = join(process.cwd(), ".m4-out");
  // 入口必须落在 desktop/ 根下：源码里用的是 `./src/...` 这样的相对路径。
  const entryPath = join(process.cwd(), ".m4-logic-entry.ts");
  const { writeFileSync, rmSync } = await import("node:fs");
  writeFileSync(entryPath, ENTRY, "utf8");

  try {
    await build({
      configFile: false,
      logLevel: "silent",
      root: process.cwd(),
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        target: "es2022",
        lib: {
          entry: entryPath,
          formats: ["es"],
          fileName: () => "logic.mjs",
        },
        rollupOptions: {
          // React/Radix 这些只在组件里用到，纯逻辑断言不需要真渲染；
          // 外部化后模块仍能加载（顶层只 import 类型/组件引用，不执行）。
          external: [
            "react",
            "react-dom",
            "react/jsx-runtime",
            "lucide-react",
            /^@radix-ui\//,
            /^dockview/,
          ],
        },
      },
    });
  } finally {
    rmSync(entryPath, { force: true });
  }

  return pathToFileURL(join(outDir, "logic.mjs")).href;
}
