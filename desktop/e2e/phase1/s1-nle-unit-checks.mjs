#!/usr/bin/env node
/**
 * e2e/phase1/s1-nle-unit-checks.mjs —— Phase 1 S1 前端纯函数 + 单源扫描 + i18n 静态断言（不起 Electron）。
 * ---------------------------------------------------------------------------
 * 覆盖（SPEC AC-D2 / AC-D4；PLAN §1.3 / §1.4）：
 *   1. orderNleChannels 原样保留后端 5 通道顺序；空输入按唯一标签映射顺序兜底。
 *   2. resolveDefaultChannel 缺失 / null / 空串 / 空白一律回落 "fcpxml"。
 *   3. channelLabelKey 5 通道映射；未知 key 返回 undefined（不得回落 bundle 标签）。
 *   4. 单源：NLE_CHANNEL_ORDER 旧三通道名单 0 命中；生产代码无第二份 5 通道数组。
 *   5. clip.deliver 多选参数形状：candidate_ids + order_mode + 首段 candidate_id；单选保持旧形状。
 *   6. AC-D4 i18n：S1 生产 .ts/.tsx 零裸中文；所有 nle.* / clip.multi.* 键在 zh-CN.ts 存在；
 *      service.py nle_info 的 note_code 全部有 i18n 条目。
 *
 * 打包：沿用 e2e/m6/unit-checks.mjs 的 vite 打包模式，把 NleDeliveryPanel 纯函数打成 ESM。
 * 临时产物只写 build/accept/phase1_s1/ui/.out，跑完清理。
 * 退出码：0 = PASS；1 = 有红；2 = 打包 / 模块加载失败（没跑起来）。
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import * as path from "node:path";
import * as fs from "node:fs";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const srcRoot = path.join(desktop, "src");
const sharedRoot = path.join(desktop, "shared");
const outRoot = path.join(repo, "build", "accept", "phase1_s1", "ui");
const bundleOut = path.join(outRoot, ".out");

const CHANNEL_KEYS = ["fcpxml", "otio", "premiere_xml", "bundle", "jianying"];
const LABEL_KEYS = {
  fcpxml: "nle.fcpxml.label",
  otio: "nle.otio.label",
  premiere_xml: "nle.premiere_xml.label",
  bundle: "nle.bundle.label",
  jianying: "nle.jianying.label",
};

const REQUIRED_I18N_KEYS = [
  ...Object.values(LABEL_KEYS),
  "nle.channel.default",
  "nle.channel.error",
  "nle.channel.loading",
  "nle.channel.order.hint",
  "nle.compat.title",
  "nle.jianying.v5_limit",
  "nle.multi.selected",
  "nle.multi.order",
  "nle.multi.unsupported",
  "nle.order.timeline",
  "nle.order.selection",
  "nle.deliver",
  "nle.deliver.done",
  "nle.deliver.pickCandidate",
  "nle.cap.timeline",
  "nle.cap.subtitleTrack",
  "nle.cap.multiClip",
  "nle.cap.copyMedia",
  "nle.cap.enabled",
  "nle.cap.disabled",
  "nle.tier.recommended",
  "nle.tier.fallback",
  "nle.tier.legacy",
  "nle.status.verified",
  "nle.status.version_limited",
  "nle.status.experimental",
  "clip.nle.hint",
  "clip.candidate.select",
  "clip.multi.count",
  "clip.multi.selectAll",
  "clip.multi.clear",
  "clip.multi.order",
  "clip.multi.orderHint",
  "nle.fcpxml.detected",
  "nle.fcpxml.fallback",
  "nle.otio.detected",
  "nle.otio.fallback",
  "nle.premiere_xml.detected",
  "nle.premiere_xml.fallback",
  "nle.bundle.note",
  "nle.jianying.detected",
  "nle.jianying.fallback",
  "nle.capcut.detected",
  "nle.capcut.fallback",
  "err.NLE_ORDER_MODE_INVALID",
  "err.NLE_MULTI_CLIP_UNSUPPORTED",
];

const checks = [];
const uncovered = [];

async function check(group, name, fn) {
  let pass = false;
  let detail;
  try {
    const result = await fn();
    pass = result === undefined || result === true ? true : result && typeof result === "object" ? result.ok !== false : Boolean(result);
    detail = result && typeof result === "object" ? result.detail : undefined;
  } catch (error) {
    detail = "threw: " + String(error && error.stack ? error.stack.split("\n").slice(0, 4).join(" | ") : error);
  }
  checks.push({ group, name, pass, detail: detail === undefined ? null : detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
  return pass;
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error((label || "value") + " expected " + b + " got " + a);
  return true;
}

function ok(condition, message) {
  if (!condition) throw new Error(message || "assertion failed");
  return true;
}

/* --------------------------------------------------------------------- *
 * 打包逻辑模块：产物落 build/accept/phase1_s1/ui/.out，跑完清理
 * --------------------------------------------------------------------- */
const ENTRY_SOURCE = [
  'export * as nle from "../../src/panels/NleDeliveryPanel.tsx";',
  'export * as i18n from "../../src/i18n/index.ts";',
].join("\n");

async function bundleLogic() {
  const { build } = await import("vite");
  const entryPath = path.join(here, ".entry.ts");
  fs.rmSync(bundleOut, { recursive: true, force: true });
  fs.mkdirSync(outRoot, { recursive: true });
  fs.writeFileSync(entryPath, ENTRY_SOURCE, "utf8");
  try {
    await build({
      configFile: false,
      logLevel: "silent",
      root: repo,
      build: {
        outDir: bundleOut,
        emptyOutDir: true,
        minify: false,
        target: "es2022",
        lib: {
          entry: entryPath,
          formats: ["es"],
          fileName: () => "logic.mjs",
        },
        // 产物落在 desktop 之外的 build/accept 下，Node 无法回找 desktop/node_modules，
        // 因此这里不 external：把 React 一并打进 logic.mjs，保证临时产物独立可加载。
      },
    });
  } finally {
    fs.rmSync(entryPath, { force: true });
  }
  return pathToFileURL(path.join(bundleOut, "logic.mjs")).href;
}

/* --------------------------------------------------------------------- *
 * 静态扫描工具：只扫代码行；注释不参与（仓库既有口径）
 * --------------------------------------------------------------------- */
const CODE_EXTS = new Set([".ts", ".tsx"]);
const CSS_EXTS = new Set([".css"]);

function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, exts, out);
    else if (exts.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

function stripComments(text) {
  text = text.replace(/\/\*[\s\S]*?\*\//g, (m) => "\n".repeat((m.match(/\n/g) || []).length));
  text = text.replace(/\/\/[^\n]*/g, "");
  return text;
}

function rel(file) {
  return path.relative(repo, file).split(path.sep).join("/");
}

function grepCode(pattern, files) {
  const rx = new RegExp(pattern);
  const hits = [];
  for (const file of files) {
    const code = stripComments(fs.readFileSync(file, "utf8"));
    code.split("\n").forEach((line, index) => {
      if (rx.test(line)) hits.push({ file: rel(file), line: index + 1, text: line.trim().slice(0, 200) });
    });
  }
  return hits;
}

const ALL_PROD_FILES = [...walk(srcRoot, CODE_EXTS), ...walk(sharedRoot, CODE_EXTS)];
const S1_FRONTEND_FILES = [
  path.join(sharedRoot, "ipc-contract.ts"),
  path.join(srcRoot, "panels", "NleDeliveryPanel.tsx"),
  path.join(srcRoot, "pages", "ClipPage.tsx"),
];
const I18N_FILE = path.join(srcRoot, "i18n", "zh-CN.ts");
const CSS_FILE = path.join(srcRoot, "styles", "nle-multi-select.css");

function readSource(file) {
  return fs.readFileSync(file, "utf8");
}

/* ===================================================================== *
 * 1. 通道顺序：原样保留后端数组；空输入按唯一标签映射顺序兜底
 * ===================================================================== */
async function runNleOrder(nle) {
  await check("1-order", "orderNleChannels 原样保留后端 5 通道顺序（不重排）", () => {
    const keys = ["jianying", "premiere_xml", "fcpxml", "bundle", "otio"];
    const backend = keys.map((key) => ({ key, label: key, note: "", ready: true }));
    const out = nle.orderNleChannels(backend).map((item) => item.key);
    eq(out, keys);
    return { detail: { input: keys, output: out } };
  });

  await check("1-order", "空输入按 NLE_LABEL_KEYS 唯一映射顺序兜底", () => {
    eq(Object.keys(nle.NLE_LABEL_KEYS), CHANNEL_KEYS);
    const out = nle.orderNleChannels([]).map((item) => item.key);
    eq(out, CHANNEL_KEYS);
    return { detail: { output: out } };
  });

  await check("1-order", "未知通道保持后端相对位置，不重排", () => {
    const keys = ["custom_a", "fcpxml", "custom_b", "jianying"];
    const backend = keys.map((key) => ({ key, label: "", note: "", ready: true }));
    const out = nle.orderNleChannels(backend).map((item) => item.key);
    eq(out, keys);
    return { detail: { output: out } };
  });

  await check("1-order", "离线兜底带 capabilities；缺失 capabilities 时多选按不支持处理", () => {
    const fallback = nle.orderNleChannels([]);
    const byKey = Object.fromEntries(fallback.map((item) => [item.key, item]));
    eq(byKey.bundle.capabilities.multi_clip, false);
    ok(nle.isMultiBlocked(true, { capabilities: undefined }) === true, "缺失 capabilities 未阻止多选");
    ok(nle.isMultiBlocked(true, { capabilities: { multi_clip: false } }) === true, "false 未阻止多选");
    ok(nle.isMultiBlocked(true, { capabilities: { multi_clip: true } }) === false, "true 被误阻止");
    ok(nle.isMultiBlocked(false, { capabilities: undefined }) === false, "单选被误阻止");
    return { detail: { fallbackCapabilities: true, missingBlocks: true } };
  });
}

/* ===================================================================== *
 * 2. 默认通道与标签映射
 * ===================================================================== */
async function runNleDefault(nle) {
  await check("2-default", "default_channel 缺失 / null / 空串 / 空白一律回落 fcpxml", () => {
    eq(nle.resolveDefaultChannel(undefined), "fcpxml");
    eq(nle.resolveDefaultChannel(null), "fcpxml");
    eq(nle.resolveDefaultChannel(""), "fcpxml");
    eq(nle.resolveDefaultChannel("   "), "fcpxml");
    eq(nle.resolveDefaultChannel("jianying"), "jianying");
    eq(nle.resolveDefaultChannel("weird"), "weird");
    return { detail: { fallback: "fcpxml", explicit: nle.resolveDefaultChannel("jianying") } };
  });

  await check("2-default", "channelLabelKey 5 通道映射完整，未知 key 返回 undefined", () => {
    for (const key of CHANNEL_KEYS) eq(nle.channelLabelKey(key), LABEL_KEYS[key], "label key " + key);
    eq(nle.channelLabelKey("unknown"), undefined);
    ok(nle.channelLabelKey("unknown") !== "nle.bundle.label", "未知 key 不得回落 bundle 标签");
    return { detail: { mapped: CHANNEL_KEYS.length, unknown: String(nle.channelLabelKey("unknown")) } };
  });
}

/* ===================================================================== *
 * 3. 单源：旧三通道名单 0 命中；无第二份 5 通道数组
 * ===================================================================== */
async function runSingleSource() {
  await check("3-single-source", "NLE_CHANNEL_ORDER 旧三通道名单 0 命中", () => {
    const hits = grepCode("NLE_CHANNEL_ORDER", ALL_PROD_FILES);
    eq(hits.length, 0, "NLE_CHANNEL_ORDER 命中");
    return { detail: { filesScanned: ALL_PROD_FILES.length, hits: 0 } };
  });

  await check("3-single-source", "生产代码无第二份 5 通道数组字面量", () => {
    const channelRx = /["'](fcpxml|otio|premiere_xml|bundle|jianying)["']/g;
    const hits = [];
    for (const file of ALL_PROD_FILES) {
      const code = stripComments(readSource(file));
      const arrays = code.match(/\[[^\[\]]*\]/g) || [];
      for (const block of arrays) {
        const found = block.match(channelRx) || [];
        if (found.length >= 3) hits.push({ file: rel(file), size: found.length, text: block.trim().slice(0, 200) });
      }
    }
    eq(hits.length, 0, "5 通道数组命中");
    return { detail: { filesScanned: ALL_PROD_FILES.length, multiKeyArrays: hits } };
  });

  await check("3-single-source", "通道标签映射只有 NLE_LABEL_KEYS 一处 5 通道来源", () => {
    const panel = stripComments(readSource(path.join(srcRoot, "panels", "NleDeliveryPanel.tsx")));
    const matches = panel.match(/fcpxml:\s*"nle\.fcpxml\.label"/g) || [];
    eq(matches.length, 1, "NLE_LABEL_KEYS 定义次数");
    return { detail: { definitions: matches.length } };
  });
}

/* ===================================================================== *
 * 4. clip.deliver 多选参数形状
 * ===================================================================== */
async function runDeliverParams() {
  await check("4-deliver", "ipc-contract：clip.deliver 增加 candidate_ids / order_mode，nle.info 5 通道联合", () => {
    const contract = readSource(path.join(sharedRoot, "ipc-contract.ts"));
    ok(/candidate_ids\?:\s*string\[\]/.test(contract), "缺少 candidate_ids?: string[]");
    ok(/order_mode\?:\s*"timeline"\s*\|\s*"selection"/.test(contract), "缺少 order_mode 联合类型");
    ok(/default_channel\?:[^;]*"fcpxml"[^;]*"otio"[^;]*"premiere_xml"[^;]*"bundle"[^;]*"jianying"/s.test(contract), "default_channel 不是 5 通道联合");
    return { detail: { candidateIds: true, orderMode: true, defaultChannel5: true } };
  });

  await check("4-deliver", "NleDeliveryPanel：多选传 candidate_ids + order_mode + 首段 candidate_id，单选只传 candidate_id", () => {
    const panel = stripComments(readSource(path.join(srcRoot, "panels", "NleDeliveryPanel.tsx")));
    ok(panel.includes("params.candidate_ids = ids;"), "缺少 params.candidate_ids");
    ok(panel.includes("params.order_mode = orderMode;"), "缺少 params.order_mode");
    ok(panel.includes("params.candidate_id = ids[0];"), "缺少 params.candidate_id");
    ok(/place_in_app:\s*false/.test(panel), "place_in_app 必须 false");
    ok(/channel:\s*selected/.test(panel), "channel 必须取当前选择");
    ok(/if\s*\(isMulti\)\s*\{[\s\S]*?candidate_ids[\s\S]*?order_mode[\s\S]*?\}\s*else\s*\{[\s\S]*?candidate_id\s*=\s*ids\[0\][\s\S]*?\}/.test(panel), "多选 / 单选分支形状不符");
    return { detail: { multiBranch: true, singleBranch: true } };
  });

  await check("4-deliver", "ClipPage：candidateIds 由 checkedIds 派生，勾选不改 selectedId", () => {
    const clip = stripComments(readSource(path.join(srcRoot, "pages", "ClipPage.tsx")));
    ok(clip.includes("const deliverCandidateIds = checkedIds.length > 0 ? checkedIds : selected ? [selected.id] : [];"), "deliverCandidateIds 派生式不符");
    ok(clip.includes("candidateIds={deliverCandidateIds}"), "未把 candidateIds 传给面板");
    ok(clip.includes("orderMode={orderMode}"), "未把 orderMode 传给面板");
    const toggle = clip.match(/const toggleChecked = \([^)]*\): void => \{([\s\S]*?)\n  \};/);
    ok(Boolean(toggle), "找不到 toggleChecked 函数体");
    ok(!/setSelectedId/.test(toggle[1]), "toggleChecked 不得改 selectedId");
    return { detail: { derivation: true, toggleKeepsSelected: true } };
  });
}

/* ===================================================================== *
 * 5. AC-D4 i18n：零裸中文 + 键清单 + note_code 全量
 * ===================================================================== */
async function runI18n(i18n) {
  await check("5-i18n", "S1 生产 .ts/.tsx 注释外零裸中文", () => {
    const cjk = /[\u3400-\u4dbf\u4e00-\u9fff]/;
    const hits = [];
    for (const file of S1_FRONTEND_FILES) {
      const code = stripComments(readSource(file));
      code.split("\n").forEach((line, index) => {
        if (cjk.test(line)) hits.push({ file: rel(file), line: index + 1, text: line.trim().slice(0, 160) });
      });
    }
    eq(hits.length, 0, "裸中文命中");
    return { detail: { filesScanned: S1_FRONTEND_FILES.length, hits: 0 } };
  });

  await check("5-i18n", "必需 i18n 键全部存在且非空", () => {
    const missing = [];
    const empty = [];
    for (const key of REQUIRED_I18N_KEYS) {
      if (!i18n.hasI18nKey(key)) missing.push(key);
      else {
        const value = i18n.t(key);
        if (typeof value !== "string" || !value.trim()) empty.push(key);
      }
    }
    eq(missing, [], "缺少 key");
    eq(empty, [], "空文案 key");
    return { detail: { keys: REQUIRED_I18N_KEYS.length } };
  });

  await check("5-i18n", "service.py nle_info 的 note_code 全部有 i18n 条目", () => {
    const service = readSource(path.join(repo, "video_workbench", "app", "service.py"));
    const start = service.indexOf("def nle_info");
    const end = service.indexOf("def clip_deliver", start);
    ok(start >= 0 && end > start, "找不到 nle_info 函数区域");
    const region = service.slice(start, end);
    const keys = new Set();
    for (const match of region.matchAll(/"((?:nle)\.[a-z0-9_.]+)"/g)) {
      if (match[1].split(".").length >= 3) keys.add(match[1]);
    }
    const missing = [...keys].filter((key) => !i18n.hasI18nKey(key));
    eq(missing, [], "note_code 缺 i18n");
    return { detail: { noteCodes: [...keys].sort() } };
  });

  await check("5-i18n", "NLE 多选错误 msg_code 均有 i18n 条目", () => {
    const keys = ["err.NLE_ORDER_MODE_INVALID", "err.NLE_MULTI_CLIP_UNSUPPORTED"];
    const missing = keys.filter((key) => !i18n.hasI18nKey(key));
    eq(missing, [], "缺少错误词条");
    return { detail: { errorKeys: keys.length } };
  });

  await check("5-i18n", "zh-CN.ts 无重复键（重复键会静默覆盖前一条文案）", () => {
    const dict = readSource(I18N_FILE);
    const seen = new Map();
    const duplicates = [];
    for (const match of dict.matchAll(/"((?:nle|clip)\.[A-Za-z0-9_.]+)"\s*:/g)) {
      const key = match[1];
      seen.set(key, (seen.get(key) || 0) + 1);
      if (seen.get(key) === 2) duplicates.push(key);
    }
    eq(duplicates, [], "重复 i18n 键");
    return { detail: { duplicateKeys: duplicates.length } };
  });
}

/* ===================================================================== *
 * 6. CSS 不硬编码颜色
 * ===================================================================== */
async function runCss() {
  await check("6-css", "nle-multi-select.css 零硬编码颜色（只用 token 变量）", () => {
    const css = stripComments(readSource(CSS_FILE));
    const hits = css.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g) || [];
    eq(hits.length, 0, "硬编码颜色命中");
    return { detail: { colorLiterals: hits.length } };
  });
}

/* ===================================================================== *
 * 汇总
 * ===================================================================== */
async function main() {
  console.log("[info] node " + process.version + " | desktop=" + desktop);
  let logic;
  try {
    const href = await bundleLogic();
    console.log("[bundle] " + href.replace(repo, "<REPO>"));
    logic = await import(href);
  } catch (error) {
    console.error("[fatal] 无法打包/加载 S1 纯逻辑模块：" + String(error && error.stack ? error.stack : error));
    process.exitCode = 2;
    return;
  }
  const { nle, i18n } = logic;
  if (!nle || !i18n) {
    console.error("[fatal] 打包产物缺少命名空间: " + JSON.stringify(Object.keys(logic)));
    process.exitCode = 2;
    return;
  }

  await runNleOrder(nle);
  await runNleDefault(nle);
  await runSingleSource();
  await runDeliverParams();
  await runI18n(i18n);
  await runCss();

  uncovered.push("AC-D3 真实 Electron 点击（勾选 / 排序 / 通道切换 / 禁用提示）由 s1-nle-ui-checks.mjs 覆盖。");
  uncovered.push("AC-D4 的真实 DOM 文案长度 / 是否渲染可见，由 s1-nle-ui-checks.mjs 与 G 门人工截图覆盖；本脚本只做字符串表存在性。");

  const failed = checks.filter((entry) => !entry.pass);
  console.log("");
  console.log("未覆盖（纯函数/静态层覆盖不到）：");
  for (const line of uncovered) console.log("  - " + line);
  console.log("");
  console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  console.log("S1_UNIT_CHECKS=" + (failed.length === 0 ? "PASS" : "FAIL"));

  try {
    fs.mkdirSync(outRoot, { recursive: true });
    fs.writeFileSync(
      path.join(outRoot, "unit-checks.json"),
      JSON.stringify({ ok: checks.length - failed.length, red: failed.length, total: checks.length, checks }, null, 2),
      "utf8",
    );
  } catch (error) {
    console.log("[warn] 写 unit-checks.json 失败：" + String(error && error.message ? error.message : error));
  }
  try {
    fs.rmSync(bundleOut, { recursive: true, force: true });
  } catch (error) {
    console.log("[warn] 清理 .out 失败：" + String(error && error.message ? error.message : error));
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
