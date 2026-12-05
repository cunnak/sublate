#!/usr/bin/env node
/**
 * e2e/phase1/s3-youtube-unit-checks.mjs —— Phase 1 S3 前端静态单测（不起 Electron）。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const srcRoot = path.join(desktop, "src");
const outRoot = path.join(repo, "build", "accept", "phase1_s3", "ui");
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
function read(file) { return fs.readFileSync(file, "utf8"); }
function codeLines(file) { return stripComments(read(file)).split("\n"); }

const capturePage = path.join(srcRoot, "pages", "CapturePage.tsx");
const summaryPage = path.join(srcRoot, "pages", "SummaryPage.tsx");
const publishPage = path.join(srcRoot, "pages", "PublishPage.tsx");
const settingsPage = path.join(srcRoot, "pages", "settings", "SettingsPage.tsx");
const summaryDrop = path.join(srcRoot, "pages", "summary-drop.ts");
const ipcContract = path.join(desktop, "shared", "ipc-contract.ts");
const i18nFile = path.join(srcRoot, "i18n", "zh-CN.ts");

const captureSource = read(capturePage);
const summarySource = read(summaryPage);
const publishSource = read(publishPage);
const settingsSource = read(settingsPage);
const dropSource = read(summaryDrop);
const contractSource = read(ipcContract);
const i18nSource = read(i18nFile);
const QUALITY = '["4K", "1080P+", "1080P", "720P", "480P"]';

check("1-contract", "ipc-contract 增加 YouTube 身份与字幕字段", () => {
  for (const token of ["interface DownloadSubtitleTrack", "platform?:", "external_id?:", "source_url?:", "chapters?:", "subtitles_auto_only?:", "use_auto_subtitle?:"]) {
    if (!contractSource.includes(token)) throw new Error("缺少 " + token);
  }
  return { detail: { fields: 7 } };
});

check("2-quality-enum", "设置页与采集页画质枚举完全一致", () => {
  if (!settingsSource.includes(QUALITY)) throw new Error("SettingsPage 缺少统一枚举");
  if (!captureSource.includes(QUALITY)) throw new Error("CapturePage 缺少统一枚举");
  return { detail: { canonical: QUALITY } };
});

check("3-settings-tab", "设置页第 7 个 Tab「下载与网络」齐全", () => {
  for (const token of ['"download"', "settings.tab.download", "values: { download", "settings.download.quality", "settings.download.proxy", "settings.download.youtubeCookies", "settings.download.browse", "settings.download.clear", "pickYoutubeCookies", "resolvePickedPaths", "saveDownload"]) {
    if (!settingsSource.includes(token)) throw new Error("缺少 " + token);
  }
  return { detail: { tab: "download" } };
});

check("4-capture-youtube", "采集页兼容 external_id / platform 与自动字幕开关", () => {
  for (const token of ["externalId", "sourceUrl", "subtitlesAutoOnly", "capture-youtube-auto-hint", "capture-youtube-use-auto", "use_auto_subtitle", "capture.col.bvid"]) {
    if (!captureSource.includes(token)) throw new Error("缺少 " + token);
  }
  return { detail: { tokens: 7 } };
});

check("5-summary-light", "轻量总结支持 YouTube 平台、字幕轨与自动字幕开关", () => {
  for (const token of ["isYoutube", "summary-light-use-auto", "summary.light.youtube.autoOnly", "summary.light.youtube.useAuto", "use_auto_subtitle", "trackValue"]) {
    if (!summarySource.includes(token)) throw new Error("缺少 " + token);
  }
  if (!dropSource.includes("use_auto_subtitle")) throw new Error("summary-drop 未透传 use_auto_subtitle");
  return { detail: { tokens: 6 } };
});

check("6-publish-boundary", "发布页对 YouTube 项目显示平台边界并能绑定 B站视频号", () => {
  for (const token of ["publish-youtube-boundary", "publish.youtube.title", "publish.youtube.boundary", "publish-bind-input", "publish-bind", "publish.binding.label", "publish.binding.action", "video,"]) {
    if (!publishSource.includes(token)) throw new Error("缺少 " + token);
  }
  return { detail: { tokens: 8 } };
});

check("7-i18n", "S3 新增 i18n 键与 err.YT_* 全部存在", () => {
  const required = ["err.YT_BOT_CHECK", "err.YT_AGE_RESTRICTED", "err.YT_PRIVATE", "err.YT_AUTO_ONLY", "publish.binding.label", "publish.binding.action", "publish.binding.done", "publish.binding.current", "capture.link.placeholder", "capture.youtube.autoOnly", "capture.youtube.useAuto", "capture.col.bvid", "summary.light.youtube.autoOnly", "summary.light.youtube.useAuto", "settings.tab.download", "settings.download.title", "settings.download.hint", "settings.download.quality", "settings.download.proxy", "settings.download.youtubeCookies", "settings.download.browse", "settings.download.clear", "settings.download.unset", "settings.download.save", "publish.youtube.title", "publish.youtube.boundary"];
  const missing = required.filter((key) => !i18nSource.includes('"' + key + '"'));
  if (missing.length) throw new Error("缺少 " + missing.join(", "));
  const dup = required.filter((key) => (i18nSource.split('"' + key + '"').length - 1) > 1);
  if (dup.length) throw new Error("重复 " + dup.join(", "));
  return { detail: { count: required.length } };
});

check("8-zero-raw-chinese", "S3 生产 .ts/.tsx 代码行零裸中文（注释除外）", () => {
  const files = [capturePage, summaryPage, publishPage, settingsPage, summaryDrop, ipcContract];
  const hits = [];
  for (const file of files) {
    codeLines(file).forEach((line, index) => {
      if (/[\u4e00-\u9fff]/.test(line)) hits.push({ file: path.relative(repo, file), line: index + 1, text: line.trim().slice(0, 120) });
    });
  }
  if (hits.length) throw new Error("裸中文 " + JSON.stringify(hits.slice(0, 5)));
  return { detail: { files: files.length, hits: 0 } };
});

check("9-zero-colors", "S3 前端改动零硬编码颜色", () => {
  const files = [capturePage, summaryPage, publishPage, settingsPage, summaryDrop];
  const hits = [];
  for (const file of files) {
    codeLines(file).forEach((line, index) => {
      const color = line.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
      if (color) hits.push({ file: path.relative(repo, file), line: index + 1, token: color[0] });
    });
  }
  if (hits.length) throw new Error("硬编码颜色 " + JSON.stringify(hits.slice(0, 5)));
  return { detail: { files: files.length, hits: 0 } };
});

check("10-credentials", "生产代码绝不出现 --cookies-from-browser", () => {
  const roots = [path.join(desktop, "src"), ipcContract];
  const hits = [];
  function scan(target) {
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(target)) {
        if (name === "__pycache__" || name === "node_modules") continue;
        scan(path.join(target, name));
      }
      return;
    }
    if (!/\.(py|ts|tsx|mjs|js)$/.test(target)) return;
    if (read(target).includes("cookies-from-browser")) hits.push(path.relative(repo, target));
  }
  roots.forEach(scan);
  if (hits.length) throw new Error("命中 " + hits.join(", "));
  return { detail: { hits: 0 } };
});

check("11-capture-copy", "采集页文案已从 B站专用泛化到 B站 + YouTube", () => {
  const stale = ['"capture.link.title": "B站链接"', '"capture.result.empty": "解析后在这里勾选要下载的分 P。"', '"capture.link.hint": "支持 BV/av/链接；解析后可按分 P 勾选。"'];
  const hits = stale.filter((line) => i18nSource.includes(line));
  if (hits.length) throw new Error("残留 " + JSON.stringify(hits));
  if (!i18nSource.includes("B站 / YouTube 链接")) throw new Error("缺少泛化标题");
  if (!i18nSource.includes("视频条目")) throw new Error("缺少泛化条目文案");
  return { detail: { stale: 0 } };
});

const failed = checks.filter((entry) => !entry.pass);
console.log("");
console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
fs.mkdirSync(outRoot, { recursive: true });
fs.writeFileSync(path.join(outRoot, "unit-checks.json"), JSON.stringify({ status: failed.length ? "FAIL" : "PASS", ok: checks.length - failed.length, red: failed.length, total: checks.length, checks }, null, 2), "utf8");
console.log("S3_UNIT_CHECKS=" + (failed.length ? "FAIL" : "PASS"));
process.exitCode = failed.length ? 1 : 0;
