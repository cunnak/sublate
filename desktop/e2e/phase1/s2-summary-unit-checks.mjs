#!/usr/bin/env node
/**
 * e2e/phase1/s2-summary-unit-checks.mjs —— Phase 1 S2 前端静态单测（不起 Electron）。
 *
 * 覆盖：summary.export 契约、总结台原地导出条（无裸 Blob 下载）、
 * 第三模式「合集综述」、i18n 键齐全、S2 生产 .ts/.tsx 零裸中文。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const srcRoot = path.join(desktop, "src");
const outRoot = path.join(repo, "build", "accept", "phase1_s2", "ui");

const checks = [];

function check(group, name, fn) {
  let pass = false;
  let detail;
  try {
    const result = fn();
    pass = result === undefined || result === true ? true : result && typeof result === "object" ? result.ok !== false : Boolean(result);
    detail = result && typeof result === "object" ? result.detail : undefined;
  } catch (error) {
    detail = "threw: " + String(error && error.stack ? error.stack.split("\n").slice(0, 4).join(" | ") : error);
  }
  checks.push({ group, name, pass, detail: detail === undefined ? null : detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
  return pass;
}

function stripComments(text) {
  text = text.replace(/\/\*[\s\S]*?\*\//g, (m) => "\n".repeat((m.match(/\n/g) || []).length));
  text = text.replace(/\/\/[^\n]*/g, "");
  return text;
}

function read(file) {
  return fs.readFileSync(file, "utf8");
}

const summaryPage = path.join(srcRoot, "pages", "SummaryPage.tsx");
const stageWorkspace = path.join(srcRoot, "workspace", "StageWorkspace.tsx");
const summaryMode = path.join(srcRoot, "workspace", "summary-mode.tsx");
const ipcContract = path.join(desktop, "shared", "ipc-contract.ts");
const i18nFile = path.join(srcRoot, "i18n", "zh-CN.ts");
const cssFile = path.join(srcRoot, "styles", "business-pages.css");

const summarySource = read(summaryPage);
const stageSource = read(stageWorkspace);
const modeSource = read(summaryMode);
const contractSource = read(ipcContract);
const i18nSource = read(i18nFile);
const cssSource = read(cssFile);

check("1-contract", "ipc-contract 登记 4 条 RPC 且 summary.export 参数齐全", () => {
  for (const rpc of ["summary.export", "collection.list", "summary.collection.overview", "summary.collection.get"]) {
    if (!contractSource.includes('"' + rpc + '": {')) throw new Error("未登记 " + rpc);
  }
  const start = contractSource.indexOf('"summary.export": {');
  const block = contractSource.slice(start, start + 900);
  for (const token of ["project_id", "collection_id", "summary_id", "include_frames", "max_frames", "format", "out_dir"]) {
    if (!block.includes(token)) throw new Error("缺少参数 " + token);
  }
  return { detail: { rpcs: 4, bytes: block.length } };
});

check("2-no-blob", "总结台不再用 Blob/URL.createObjectURL 裸下载 .md", () => {
  const hits = [summarySource.includes("new Blob"), summarySource.includes("URL.createObjectURL")].filter(Boolean);
  if (hits.length) throw new Error("仍有裸 Blob 下载");
  return { detail: { newBlob: false, objectUrl: false } };
});

check("3-export-ui", "原地导出条控件齐全（folder/zip、含图、max_frames、目录、提交）", () => {
  for (const token of [
    "summary-export",
    "summary-export-panel",
    "summary-export-format",
    "summary-export-include-frames",
    "summary-export-max-frames",
    "summary-export-pick-dir",
    "summary-export-submit",
  ]) {
    if (!summarySource.includes(token)) throw new Error("缺少 " + token);
  }
  if ((summarySource.match(/data-testid="summary-export"/g) || []).length !== 1) throw new Error("导出按钮不唯一");
  return { detail: { controls: 7 } };
});

check("4-rpc-calls", "summary.export 同时覆盖单集与合集参数", () => {
  if (!summarySource.includes('callRawRpc("summary.export"')) throw new Error("未调用 summary.export");
  if (!summarySource.includes("project_id: projectId")) throw new Error("单集参数缺失");
  if (!summarySource.includes("collection_id:")) throw new Error("合集参数缺失");
  if (!summarySource.includes('callRawRpc("fs.pick", { kind: "dir" })')) throw new Error("未复用 fs.pick 选目录");
  return { detail: { project: true, collection: true, pick: true } };
});

check("5-third-mode", "总结模式第三项 collection 已接入", () => {
  if (!modeSource.includes('"project" | "light" | "collection"')) throw new Error("SummaryMode 未扩第三项");
  if (!stageSource.includes('"project", "light", "collection"')) throw new Error("StageWorkspace 分段控件未扩第三项");
  if (!summarySource.includes('mode === "collection"')) throw new Error("SummaryPage 未渲染 CollectionSummary");
  if (!summarySource.includes("function CollectionSummary")) throw new Error("缺少 CollectionSummary 组件");
  return { detail: { union: true, segmented: true, component: true } };
});

check("6-i18n", "S2 新增 i18n 键全部存在", () => {
  const required = [
    "stage.summary.mode.collection",
    "stage.summary.mode.collection.hint",
    "summary.export.format",
    "summary.export.format.folder",
    "summary.export.format.zip",
    "summary.export.includeFrames",
    "summary.export.maxFrames",
    "summary.export.pickDir",
    "summary.export.outDirHint",
    "summary.export.submit",
    "summary.export.working",
    "summary.export.cancel",
    "summary.export.done",
    "summary.export.doneWithNote",
    "summary.export.note.cache",
    "summary.export.note.partialFrames",
    "summary.export.note.noSource",
    "summary.export.note.noFrames",
    "summary.export.note.noTimeline",
    "summary.collection.select",
    "summary.collection.progress",
    "summary.collection.generate",
    "summary.collection.export",
    "summary.collection.export.done",
    "summary.collection.children.title",
    "summary.collection.overview.title",
    "err.SUMMARY_EXPORT_TARGET",
    "err.SUMMARY_EXPORT_OUT_DIR",
    "err.SUMMARY_EXPORT_NOT_FOUND",
    "err.SUMMARY_EXPORT_NO_SUMMARY",
    "err.SUMMARY_EXPORT_NO_COLLECTION",
  ];
  const missing = required.filter((key) => !i18nSource.includes('"' + key + '"'));
  if (missing.length) throw new Error("缺少 " + missing.join(", "));
  return { detail: { count: required.length } };
});

check("7-zero-raw-chinese", "S2 生产 .ts/.tsx 代码行零裸中文（注释除外）", () => {
  const files = [summaryPage, stageWorkspace, summaryMode, ipcContract];
  const hits = [];
  for (const file of files) {
    stripComments(read(file)).split("\n").forEach((line, index) => {
      if (/[\u4e00-\u9fff]/.test(line)) hits.push({ file: path.relative(repo, file), line: index + 1, text: line.trim().slice(0, 120) });
    });
  }
  if (hits.length) throw new Error("裸中文 " + JSON.stringify(hits.slice(0, 5)));
  return { detail: { files: files.length, hits: 0 } };
});

check("8-zero-colors", "S2 前端改动零硬编码颜色", () => {
  const files = [summaryPage, stageWorkspace, summaryMode, cssFile];
  const hits = [];
  for (const file of files) {
    stripComments(read(file)).split("\n").forEach((line, index) => {
      const color = line.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
      if (color) hits.push({ file: path.relative(repo, file), line: index + 1, token: color[0] });
    });
  }
  if (hits.length) throw new Error("硬编码颜色 " + JSON.stringify(hits.slice(0, 5)));
  const start = cssSource.indexOf(".wb-note-export");
  if (start < 0) throw new Error("缺少 .wb-note-export 样式");
  return { detail: { files: files.length, hits: 0, block: cssSource.slice(start, start + 80) } };
});

check("9-export-result-notes", "导出默认 16、上限 64，并展示 note/degraded 原因", () => {
  for (const token of [
    "useState(16)",
    "max={64}",
    "Math.min(64",
    "exportNoteText(raw)",
    "raw.degraded",
    "summary.export.doneWithNote",
    "summary.export.note.cache",
  ]) {
    if (!summarySource.includes(token)) throw new Error("缺少 " + token);
  }
  return { detail: { tokens: 7 } };
});

check("10-collection-event", "job.finished 同时设置合集完成与失败提示", () => {
  const marker = 'String(event.name) !== "job.finished"';
  const start = summarySource.indexOf(marker);
  if (start < 0) throw new Error("缺少 job.finished 监听");
  const block = summarySource.slice(start, start + 1200);
  for (const token of ["summary.collection.done", "summary.collection.failed", "error_message", "setJob(null)"]) {
    if (!block.includes(token)) throw new Error("事件块缺少 " + token);
  }
  return { detail: { fields: 4 } };
});

const failed = checks.filter((entry) => !entry.pass);
console.log("");
console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
fs.mkdirSync(outRoot, { recursive: true });
fs.writeFileSync(path.join(outRoot, "unit-checks.json"), JSON.stringify({ status: failed.length ? "FAIL" : "PASS", ok: checks.length - failed.length, red: failed.length, total: checks.length, checks }, null, 2), "utf8");
console.log("S2_UNIT_CHECKS=" + (failed.length ? "FAIL" : "PASS"));
process.exitCode = failed.length ? 1 : 0;
