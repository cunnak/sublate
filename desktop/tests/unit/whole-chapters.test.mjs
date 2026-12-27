/**
 * tests/unit/whole-chapters.test.mjs — Defect #4 frontend unit tests:
 *   - catalog-labels.ts & param-labels.ts localization for `whole_chapters`
 *   - ClipExportStepForm rendering when `output_mode === "whole_chapters"` vs `"batch"`
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
process.chdir(DESKTOP);

let ok = 0;
let red = 0;
const fails = [];

function check(group, name, cond, detail) {
  if (cond) {
    ok += 1;
    return;
  }
  red += 1;
  fails.push("[" + group + "] " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
}

const server = await createServer({
  root: DESKTOP,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

const MOCK_CLIP_EXPORT_MODULE = {
  id: "clip.export",
  group: "clip",
  label: "切片视频导出",
  desc: "",
  requires: ["transcribe", "clip.analyze"],
  manual: false,
  params: {
    output_mode: {
      kind: "select",
      default: "batch",
      label: "输出方式",
      tier: "primary",
      options: [
        { value: "batch", label: "逐条批量" },
        { value: "merged", label: "合并为一条" },
        { value: "whole_chapters", label: "整片带章" },
      ],
    },
    scope: {
      kind: "select",
      default: "all",
      label: "作用范围",
      tier: "advanced",
      options: [
        { value: "all", label: "全部" },
        { value: "highlights", label: "仅高光" },
      ],
    },
    aspect: {
      kind: "select",
      default: "16x9",
      label: "画面比例",
      tier: "advanced",
      options: [
        { value: "16x9", label: "横屏 16:9" },
        { value: "9x16", label: "竖屏 9:16" },
      ],
    },
    mode: {
      kind: "select",
      default: "precise",
      label: "导出模式",
      tier: "advanced",
      options: [
        { value: "precise", label: "精确重编码" },
        { value: "fast", label: "快速直剪" },
      ],
    },
    subtitle_mode: {
      kind: "select",
      default: "none",
      label: "字幕嵌入",
      tier: "advanced",
      options: [{ value: "none", label: "不带字幕" }],
    },
    skip_exported: { kind: "bool", default: false, label: "跳过已导出", tier: "advanced" },
    output_name: { kind: "text", default: "", label: "合并输出文件名", tier: "advanced" },
    hud_enabled: { kind: "bool", default: false, label: "开启章节 HUD", tier: "advanced" },
    loudnorm: { kind: "bool", default: false, label: "音频响度均衡", tier: "advanced" },
    write_chapters: { kind: "bool", default: false, label: "写入 MP4 章节标记", tier: "advanced" },
    bgm: { kind: "file_audio", default: "", label: "背景音乐", tier: "advanced" },
  },
};

try {
  const catLabels = await server.ssrLoadModule("/src/i18n/catalog-labels.ts");
  const paramLabels = await server.ssrLoadModule("/src/i18n/param-labels.ts");
  const i18n = await server.ssrLoadModule("/src/i18n/index.ts");
  const zh = (await server.ssrLoadModule("/src/i18n/zh-CN.ts")).zhCN;
  const en = (await server.ssrLoadModule("/src/i18n/en-US.ts")).enUS;
  const formMod = await server.ssrLoadModule("/src/pages/capture/ClipExportStepForm.tsx");

  const prevLocale = i18n.getLocale();
  try {
    // 1. i18n dictionary + catalog-labels + param-labels in zh-CN & en-US
    i18n.setLocale("zh-CN");
    const zhCatalog = catLabels.localizeClipOutputMode("whole_chapters", "整片带章");
    const zhParam = paramLabels.localizeParamText("整片带章");
    check(
      "B3-#4",
      "zh-CN localizes whole_chapters via catalog-labels and param-labels",
      zhCatalog === "整片带章" &&
        zhParam === "整片带章" &&
        catLabels.CLIP_OUTPUT_MODE_KEYS.whole_chapters === "capture.exportPreset.outputMode.whole_chapters",
      { zhCatalog, zhParam },
    );

    i18n.setLocale("en-US");
    const enCatalog = catLabels.localizeClipOutputMode("whole_chapters", "整片带章");
    const enParam = paramLabels.localizeParamText("整片带章");
    const enFallback = catLabels.localizeClipOutputMode("batch", "Batch per item");
    check(
      "B3-#4",
      "en-US localizes whole_chapters cleanly to English with zero CJK",
      enCatalog === "Whole video with chapters" &&
        enParam === "Whole video with chapters" &&
        enFallback === "Batch per item" &&
        !/[\u4e00-\u9fff]/.test(enCatalog) &&
        !/[\u4e00-\u9fff]/.test(enParam),
      { enCatalog, enParam, enFallback },
    );

    const newKeys = [
      "capture.exportPreset.outputMode.whole_chapters",
      "capture.exportPreset.wholeChaptersScopeHint",
      "capture.exportPreset.wholeChaptersScopeBadge",
      "capture.exportPreset.wholeChaptersLocked",
    ];
    check(
      "B3-#4",
      "All new whole_chapters i18n keys exist in zh-CN and en-US with no CJK in en-US",
      newKeys.every((k) => Boolean(zh[k]) && Boolean(en[k]) && !/[\u4e00-\u9fff]/.test(en[k])),
      newKeys.map((k) => ({ k, zh: zh[k], en: en[k] })),
    );

    // 2. ClipExportStepForm SSR behavior for output_mode="whole_chapters"
    i18n.setLocale("zh-CN");
    const wholeHtml = renderToStaticMarkup(
      React.createElement(formMod.ClipExportStepForm, {
        step: {
          module: "clip.export",
          params: {
            output_mode: "whole_chapters",
            scope: "highlights",
            mode: "fast",
            write_chapters: false,
            output_name: "demo.mp4",
          },
        },
        moduleMeta: MOCK_CLIP_EXPORT_MODULE,
        roles: [],
        presets: [],
        showFocusGuard: false,
        onEnsureFocus: () => {},
        onParamsChange: () => {},
        onPresetsChange: () => {},
        onError: () => {},
      }),
    );

    const writeChaptersTagMatch = wholeHtml.match(
      /<input[^>]*data-testid="capture-step-param-clip\.export-write_chapters"[^>]*>/,
    );
    const writeChaptersTag = writeChaptersTagMatch ? writeChaptersTagMatch[0] : "";
    const modeBtnMatch = wholeHtml.match(
      /<button[^>]*data-testid="capture-step-param-clip\.export-mode"[^>]*>/,
    );
    const modeBtnTag = modeBtnMatch ? modeBtnMatch[0] : "";

    check(
      "B3-#4",
      "whole_chapters hides scope select, shows scope hint & output_name, locks precise mode and write_chapters=checked+disabled",
      wholeHtml.includes('data-testid="capture-export-whole-chapters-scope-hint"') &&
        !wholeHtml.includes('data-testid="capture-step-param-clip.export-scope"') &&
        wholeHtml.includes('data-testid="capture-step-param-clip.export-output_name"') &&
        !wholeHtml.includes('data-testid="capture-step-param-clip.export-skip_exported"') &&
        wholeHtml.includes(zh["capture.exportPreset.preciseLocked"]) &&
        wholeHtml.includes(zh["capture.exportPreset.wholeChaptersLocked"]) &&
        modeBtnTag.includes("disabled") &&
        writeChaptersTag.includes("checked") &&
        writeChaptersTag.includes("disabled"),
      { writeChaptersTag, modeBtnTag },
    );

    // 3. ClipExportStepForm SSR behavior for output_mode="batch"
    const batchHtml = renderToStaticMarkup(
      React.createElement(formMod.ClipExportStepForm, {
        step: {
          module: "clip.export",
          params: {
            output_mode: "batch",
            scope: "all",
            mode: "fast",
            write_chapters: false,
          },
        },
        moduleMeta: MOCK_CLIP_EXPORT_MODULE,
        roles: [],
        presets: [],
        showFocusGuard: false,
        onEnsureFocus: () => {},
        onParamsChange: () => {},
        onPresetsChange: () => {},
        onError: () => {},
      }),
    );
    const batchWriteTagMatch = batchHtml.match(
      /<input[^>]*data-testid="capture-step-param-clip\.export-write_chapters"[^>]*>/,
    );
    const batchWriteTag = batchWriteTagMatch ? batchWriteTagMatch[0] : "";
    check(
      "B3-#4",
      "batch mode still renders scope select, skip_exported, and unlocked write_chapters",
      !batchHtml.includes('data-testid="capture-export-whole-chapters-scope-hint"') &&
        batchHtml.includes('data-testid="capture-step-param-clip.export-scope"') &&
        batchHtml.includes('data-testid="capture-step-param-clip.export-skip_exported"') &&
        !batchWriteTag.includes("checked") &&
        !batchWriteTag.includes("disabled"),
      { batchWriteTag },
    );
  } finally {
    i18n.setLocale(prevLocale);
  }
} finally {
  await server.close();
}

console.log("ok=" + ok + " red=" + red);
if (fails.length) {
  console.log(fails.join("\n"));
  process.exitCode = 1;
}
