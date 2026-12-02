/**
 * e2e/m6/unit-checks.mjs —— M6 收官阶段的纯函数单测 + 静态扫描（不起 Electron）。
 * ---------------------------------------------------------------------------
 * 唯一写者：qa-e2e-parity-implementer。只落 desktop/e2e/m6/**，绝不改产品源码。
 *
 * 覆盖（M6-ds-kickoff.md §2 M6-3 / 任务书交付一）：
 *   1. NLE 通道排序 otio → bundle → jianying（后端物理顺序 jianying/otio/bundle 反转）
 *   2. 默认通道缺失/空串回落 otio；通道标签 i18n key 映射
 *   3. 剪映兼容提示条件与文案槽位（compat_code ?? nle.jianying.v5_limit）
 *   4. clip.deliver 显式传当前 channel（源码契约，纯函数层无法发 RPC）
 *   5. 图 1-6：任务中心状态全中文映射（含终态 100% 文案）
 *   6. 100% 终态文案：耗时 · 产物摘要（formatJobDuration + jobs.summary）
 *   7. 调试（演示）按钮默认隐藏
 *   8. 静态扫描：desktop/src/** 零原生 <select>
 *   9. 静态扫描：零 M3 遗留占位文案（在 M6 迁移 / M3 只落 / 占位）
 *  10. 静态扫描：零 bili-scribe 配置或库耦合文案（仅「关于 → 致谢」一处）
 *  11. 静态扫描：零 split 反斜杠与盘符正则
 *  12. 静态扫描：新增 TSX 零裸中文（页面组件面）
 *  13. 静态扫描：零散落 process.platform（渲染层）
 *
 * 打包：沿用 M4/M5 的做法，用 vite 把 TSX 里导出的纯函数打成一个 ESM，
 * 外部化 react / lucide / radix，产物落 e2e/m6/.out（本目录内，跑完清理）。
 *
 * 退出码：0 = 全绿；1 = 有红；2 = 模块加载/环境失败（rc 不在 (0,1) 一律按“没跑起来”报）。
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import * as path from "node:path";
import * as fs from "node:fs";

// 必须用 fileURLToPath：仓库路径里有全角括号（videoworkbench（dsh））。
const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const srcRoot = path.join(desktop, "src");

const checks = [];
const uncovered = [];

async function check(group, name, fn) {
  let pass = false;
  let detail;
  try {
    const result = await fn();
    if (result === undefined || result === true) pass = true;
    else if (result && typeof result === "object") pass = result.ok === undefined ? true : Boolean(result.ok);
    else pass = Boolean(result);
    detail = result && typeof result === "object" ? result.detail : undefined;
  } catch (error) {
    pass = false;
    detail = "threw: " + String(error && error.stack ? error.stack.split("\n").slice(0, 4).join(" | ") : error);
  }
  checks.push({ group, name, pass, detail });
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

/* ===================================================================== *
 * 打包：把 M6 纯逻辑模块打成一个 ESM（产物与入口都在 e2e/m6 内，跑完清理）
 * ===================================================================== */
const ENTRY_SOURCE = [
  'export * as nle from "../../src/panels/NleDeliveryPanel.tsx";',
  'export * as jobs from "../../src/panels/JobsPanel.tsx";',
  'export * as i18n from "../../src/i18n/index.ts";',
].join("\n");

async function bundleLogic() {
  const { build } = await import("vite");
  const outDir = path.join(here, ".out");
  const entryPath = path.join(here, ".entry.ts");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.writeFileSync(entryPath, ENTRY_SOURCE, "utf8");
  try {
    await build({
      configFile: false,
      logLevel: "silent",
      root: desktop,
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
          external: ["react", "react-dom", "react/jsx-runtime", "lucide-react", /^@radix-ui\//, /^dockview/],
        },
      },
    });
  } finally {
    fs.rmSync(entryPath, { force: true });
  }
  return pathToFileURL(path.join(outDir, "logic.mjs")).href;
}

/* ===================================================================== *
 * 静态扫描工具：只扫代码行，注释不参与（本仓库的既有口径）
 * ===================================================================== */
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".css"]);

function walk(dir, exts, out = []) {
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

/** 扫 code 行；返回 [{file, line, text}]。 */
function grepCode(pattern, files) {
  const rx = new RegExp(pattern);
  const hits = [];
  for (const file of files) {
    const rel = path.relative(srcRoot, file).split(path.sep).join("/");
    const code = stripComments(fs.readFileSync(file, "utf8"));
    code.split("\n").forEach((line, index) => {
      if (rx.test(line)) hits.push({ file: rel, line: index + 1, text: line.trim().slice(0, 200) });
    });
  }
  return hits;
}

function grepRaw(pattern, files) {
  const rx = new RegExp(pattern);
  const hits = [];
  for (const file of files) {
    const rel = path.relative(srcRoot, file).split(path.sep).join("/");
    const text = fs.readFileSync(file, "utf8");
    text.split("\n").forEach((line, index) => {
      if (rx.test(line)) hits.push({ file: rel, line: index + 1, text: line.trim().slice(0, 220) });
    });
  }
  return hits;
}

const ALL_SRC_FILES = walk(srcRoot, CODE_EXTS);
const TSX_FILES = ALL_SRC_FILES.filter((file) => file.endsWith(".tsx"));
const NEW_TSX_FILES = [
  ...walk(path.join(srcRoot, "pages"), new Set([".tsx"])),
  ...walk(path.join(srcRoot, "workspace"), new Set([".tsx"])),
  ...walk(path.join(srcRoot, "panels"), new Set([".tsx"])),
].filter((file) => fs.existsSync(file));

/* ===================================================================== *
 * 1. NLE 通道排序：otio → bundle → jianying
 * ===================================================================== */
async function runNleOrder(nle) {
  await check("1-nle-order", "后端物理顺序 jianying,otio,bundle → 前端固定 otio,bundle,jianying", () => {
    const backend = [
      { key: "jianying", label: "剪映草稿", note: "", ready: true },
      { key: "otio", label: "达芬奇 OTIO", note: "", ready: true },
      { key: "bundle", label: "通用降级包", note: "", ready: true },
    ];
    const out = nle.orderNleChannels(backend).map((item) => item.key);
    eq(out, ["otio", "bundle", "jianying"]);
    eq([...nle.NLE_CHANNEL_ORDER], ["otio", "bundle", "jianying"]);
    return { detail: { input: backend.map((item) => item.key), output: out } };
  });

  await check("1-nle-order", "未知通道排在已知三个之后并保持后端相对顺序", () => {
    const backend = [
      { key: "jianying", label: "", note: "", ready: true },
      { key: "custom_a", label: "", note: "", ready: true },
      { key: "otio", label: "", note: "", ready: true },
      { key: "bundle", label: "", note: "", ready: true },
      { key: "custom_b", label: "", note: "", ready: true },
    ];
    const out = nle.orderNleChannels(backend).map((item) => item.key);
    eq(out, ["otio", "bundle", "jianying", "custom_a", "custom_b"]);
    return { detail: out };
  });

  await check("1-nle-order", "乱序输入与缺通道输入都不改相对语义", () => {
    const out = nle.orderNleChannels([
      { key: "bundle", label: "", note: "", ready: true },
      { key: "jianying", label: "", note: "", ready: true },
      { key: "otio", label: "", note: "", ready: true },
    ]).map((item) => item.key);
    eq(out, ["otio", "bundle", "jianying"]);
    const only = nle.orderNleChannels([{ key: "jianying", label: "", note: "", ready: true }]).map((item) => item.key);
    eq(only, ["jianying"]);
    return { detail: { out, only } };
  });
}

/* ===================================================================== *
 * 2. 默认通道：缺失 / 空串 / 空白 → otio
 * ===================================================================== */
async function runNleDefault(nle, i18n) {
  await check("2-nle-default", "default_channel 缺失、空串、空白一律回落 otio", () => {
    eq(nle.resolveDefaultChannel(undefined), "otio");
    eq(nle.resolveDefaultChannel(null), "otio");
    eq(nle.resolveDefaultChannel(""), "otio");
    eq(nle.resolveDefaultChannel("   "), "otio");
    eq(nle.resolveDefaultChannel("jianying"), "jianying");
    eq(nle.resolveDefaultChannel("otio"), "otio");
    return { detail: { missing: nle.resolveDefaultChannel(undefined), explicit: nle.resolveDefaultChannel("jianying") } };
  });

  await check("2-nle-default", "通道标签 key 映射与中文文案完整", () => {
    eq(nle.channelLabelKey("otio"), "nle.otio.label");
    eq(nle.channelLabelKey("bundle"), "nle.bundle.label");
    eq(nle.channelLabelKey("jianying"), "nle.jianying.label");
    eq(nle.channelLabelKey("unknown"), "nle.bundle.label");
    const labels = ["otio", "bundle", "jianying"].map((key) => i18n.t(nle.channelLabelKey(key)));
    eq(labels, ["达芬奇 OTIO", "通用降级包", "剪映草稿"]);
    return { detail: labels };
  });
}

/* ===================================================================== *
 * 3. 剪映兼容提示条件与文案槽位
 * ===================================================================== */
async function runNleCompat(nle, i18n) {
  await check("3-nle-compat", "剪映 5.9.x 兼容提示文案逐字存在且含加密说明", () => {
    const text = i18n.t("nle.jianying.v5_limit");
    ok(text.includes("剪映 5.9.x"), "文案必须点名剪映 5.9.x：" + text);
    ok(text.includes("加密"), "文案必须说明 6.0+ 草稿已加密：" + text);
    ok(text.includes("OTIO") || text.includes("降级包"), "文案必须给出替代通道：" + text);
    return { detail: { text } };
  });

  await check("3-nle-compat", "兼容提示槽位条件：compat_code 优先，缺省回落 nle.jianying.v5_limit", () => {
    const file = path.join(srcRoot, "panels", "NleDeliveryPanel.tsx");
    const code = stripComments(fs.readFileSync(file, "utf8"));
    ok(code.includes('compat.compat_code ?? "nle.jianying.v5_limit"'), "compat_code 缺省回落表达式缺失");
    ok(code.includes('data-testid="nle-jianying-compat"'), "兼容槽位 data-testid 缺失");
    ok(code.includes("data-code={compatCode}"), "兼容槽位 data-code 缺失");
    ok(code.includes("showJianyingCompat ? ("), "兼容槽位必须按 version_limited / 旧后端条件渲染");
    ok(code.includes('data-status={compat.compat_status ?? "unknown"}'), "compat_status 未知态兜底缺失");
    ok(code.includes('jianyingCompat.compat_status === "version_limited"'), "version_limited 条件缺失");
    ok(code.includes("!jianyingCompat.compat_status"), "旧后端缺省兜底条件缺失");
    return { detail: { compatCodeFallback: true, guardedByJianying: true } };
  });

  await check("3-nle-compat", "单通道可选字段：通道覆盖顶层，capabilities 为布尔对象", () => {
    const fixture = [
      { key: "otio", label: "达芬奇 OTIO", note: "", ready: true, tier: "fallback" },
      {
        key: "jianying",
        label: "剪映草稿",
        note: "",
        ready: true,
        tier: "legacy",
        compat_status: "version_limited",
        compat_code: "nle.jianying.v5_limit",
        note_code: "nle.jianying.v5_limit",
        note_params: { version: "5.9.x" },
        capabilities: { timeline: true, subtitle_track: false, multi_clip: true, copy_media: false },
      },
    ];
    const info = nle.readCompat(
      { default_channel: "otio", tier: "recommended", compat_status: "verified", capabilities: ["legacy"] },
      fixture,
      "jianying",
    );
    eq(info.default_channel, "otio");
    eq(info.tier, "legacy");
    eq(info.compat_status, "version_limited");
    eq(info.compat_code, "nle.jianying.v5_limit");
    eq(info.note_code, "nle.jianying.v5_limit");
    eq(info.note_params, { version: "5.9.x" });
    eq(info.capabilities, { timeline: true, subtitle_track: false, multi_clip: true, copy_media: false });
    const fallback = nle.readCompat(
      { tier: "recommended", compat_status: "verified", capabilities: ["old-shape"] },
      [{ key: "otio", label: "达芬奇 OTIO", note: "", ready: true }],
      "otio",
    );
    eq(fallback.tier, "recommended");
    eq(fallback.compat_status, "verified");
    eq(fallback.capabilities, undefined);
    const code = stripComments(fs.readFileSync(path.join(srcRoot, "panels", "NleDeliveryPanel.tsx"), "utf8"));
    ok(code.includes("data-capability={key}"), "能力项必须按对象字段渲染 data-capability");
    ok(code.includes("data-enabled={enabled ? \"true\" : \"false\"}"), "能力项必须显示布尔值");
    ok(code.includes("data-tier={channel.tier ?? \"\"}"), "通道卡片必须读取单通道 tier");
    return { detail: { perChannel: true, topLevelFallback: true, capabilitiesObject: true, capabilityRows: true } };
  });

  await check("3-nle-compat", "能力项标签覆盖 timeline/subtitle_track/multi_clip/copy_media 四个布尔字段", () => {
    eq(nle.NLE_CAPABILITY_LABELS.map((item) => item.key), ["timeline", "subtitle_track", "multi_clip", "copy_media"]);
    const labels = nle.NLE_CAPABILITY_LABELS.map((item) => i18n.t(item.labelKey));
    eq(labels, ["时间线", "字幕轨", "多片段", "复制素材"]);
    const topFallback = nle.readCompat(
      {
        tier: "recommended",
        compat_status: "verified",
        compat_code: "nle.jianying.v5_limit",
        note_code: "nle.jianying.v5_limit",
        note_params: { version: "5.9.x" },
        capabilities: { timeline: true, subtitle_track: true, multi_clip: false, copy_media: true },
      },
      [{ key: "otio", label: "达芬奇 OTIO", note: "", ready: true }],
      "otio",
    );
    eq(topFallback.tier, "recommended");
    eq(topFallback.compat_status, "verified");
    eq(topFallback.compat_code, "nle.jianying.v5_limit");
    eq(topFallback.note_code, "nle.jianying.v5_limit");
    eq(topFallback.note_params, { version: "5.9.x" });
    eq(topFallback.capabilities, { timeline: true, subtitle_track: true, multi_clip: false, copy_media: true });
    return { detail: { labels, topLevelFallbackAllFields: true } };
  });
}

/* ===================================================================== *
 * 4. clip.deliver 显式传当前 channel
 * ===================================================================== */
async function runNleChannelParam(nle) {
  await check("4-nle-channel-param", "交付调用显式传当前选中 channel（不是默认 jianying）", () => {
    const file = path.join(srcRoot, "panels", "NleDeliveryPanel.tsx");
    const code = stripComments(fs.readFileSync(file, "utf8"));
    ok(code.includes('callRawRpc("clip.deliver"'), "clip.deliver 调用缺失");
    ok(/channel:\s*selected/.test(code), "clip.deliver 必须显式传 channel: selected");
    ok(/candidate_id:\s*candidateId/.test(code), "clip.deliver 必须传 candidate_id");
    ok(code.includes('const [selected, setSelected] = useState<string>("otio")'), "初始选中必须是 otio");
    return { detail: { explicitChannel: "selected" } };
  });

  await check("4-nle-channel-param", "选中通道由卡片点击驱动（data-channel + aria-checked）", () => {
    const file = path.join(srcRoot, "panels", "NleDeliveryPanel.tsx");
    const code = stripComments(fs.readFileSync(file, "utf8"));
    ok(code.includes("data-channel={channel.key}"), "通道卡片 data-channel 缺失");
    ok(code.includes("aria-checked={active}"), "通道卡片 aria-checked 缺失");
    ok(code.includes("onClick={() => setSelected(channel.key)}"), "通道点击选择缺失");
    return { detail: { clickDriven: true } };
  });
}

/* ===================================================================== *
 * 5. 图 1-6：任务中心状态全中文映射
 * ===================================================================== */
async function runJobsStatus(jobs, i18n) {
  await check("5-jobs-status", "全部任务状态映射到中文（零英文原始枚举）", () => {
    const table = {
      running: "进行中",
      queued: "排队中",
      failed: "失败",
      canceled: "已取消",
      paused: "已暂停",
      done: "已完成",
      completed: "已完成",
      success: "已完成",
      succeeded: "已完成",
      strange: "未知状态",
    };
    const rows = [];
    for (const [raw, expected] of Object.entries(table)) {
      const key = jobs.jobStatusKey(raw);
      const label = i18n.t(key);
      eq(label, expected, "状态 " + raw);
      ok(!/[A-Za-z]/.test(label), "状态文案不得含英文：" + label);
      rows.push({ raw, key, label });
    }
    return { detail: rows };
  });

  await check("5-jobs-status", "9 个任务分类 Tab 全部中文化，未知类型回落「任务」", () => {
    eq(jobs.JOB_TABS.length, 9);
    const labels = jobs.JOB_TABS.map((tab) => i18n.t(tab.key));
    ok(labels.every((label) => label && !/[A-Za-z]/.test(label)), "分类标签不得含英文：" + JSON.stringify(labels));
    const known = ["download", "transcribe", "subtitle", "summary", "clip", "merge", "export", "system", "proxy", "render", "publish"];
    for (const type of known) {
      const label = i18n.t(jobs.jobTypeKey(type));
      ok(label && !/[A-Za-z]/.test(label), "类型 " + type + " 未中文化：" + label);
    }
    eq(i18n.t(jobs.jobTypeKey("mystery")), "任务");
    return { detail: { tabs: labels } };
  });
}

/* ===================================================================== *
 * 6. 100% 终态文案：耗时 · 产物
 * ===================================================================== */
async function runJobsTerminal(jobs, i18n) {
  await check("6-jobs-terminal", "formatJobDuration 覆盖秒 / 分秒 / 未知", () => {
    eq(jobs.formatJobDuration(4200), "4 秒");
    eq(jobs.formatJobDuration(65000), "1 分 5 秒");
    eq(jobs.formatJobDuration(0), "");
    eq(jobs.formatJobDuration(-1), "");
    return { detail: { s: jobs.formatJobDuration(4200), ms: jobs.formatJobDuration(65000) } };
  });

  await check("6-jobs-terminal", "终态摘要模板 = 「耗时 · 产物」且 100% 终态都挂载", () => {
    const summary = i18n.t("jobs.summary", { duration: "4 秒", artifact: "无产物" });
    eq(summary, "耗时 4 秒 · 产物 无产物");
    const file = path.join(srcRoot, "panels", "JobsPanel.tsx");
    const code = stripComments(fs.readFileSync(file, "utf8"));
    ok(code.includes('data-testid="jobs-terminal-summary"'), "终态摘要 testid 缺失");
    ok(code.includes('t("jobs.summary"'), "终态摘要未走 jobs.summary");
    const terminal = '["done", "completed", "success", "succeeded", "failed", "canceled"].includes(item.status)';
    ok(code.includes(terminal), "终态集合必须覆盖 done/completed/success/succeeded/failed/canceled");
    return { detail: { summary } };
  });

  await check("6-jobs-terminal", "toQueueItem 从 started_at/finished_at 与 result_json 算出耗时和产物", () => {
    const item = jobs.toQueueItem({
      id: "job_m6_done",
      type: "download",
      title: "M6 终态任务",
      status: "success",
      started_at: "2026-01-01T00:00:00.000Z",
      finished_at: "2026-01-01T00:00:04.200Z",
      result_json: JSON.stringify({ output_path: "C:/temp/m6-out.mp4" }),
    });
    ok(item, "toQueueItem 返回 null");
    eq(item.durationMs, 4200);
    eq(item.outputPath, "C:/temp/m6-out.mp4");
    eq(item.status, "success");
    return { detail: { durationMs: item.durationMs, outputPath: item.outputPath } };
  });
}

/* ===================================================================== *
 * 7. 调试（演示）按钮默认隐藏
 * ===================================================================== */
async function runJobsDemo(jobs, i18n) {
  await check("7-jobs-demo", "演示按钮只在 dev_tools_visible === true 时渲染", () => {
    const file = path.join(srcRoot, "panels", "JobsPanel.tsx");
    const code = stripComments(fs.readFileSync(file, "utf8"));
    ok(code.includes("record.dev_tools_visible === true"), "dev_tools_visible 严格 true 判定缺失");
    const occurrences = (code.match(/data-testid="jobs-demo"/g) || []).length;
    eq(occurrences, 1, "jobs-demo 只允许出现一次");
    ok(/devTools\s*\?\s*\(\s*<button[^>]*data-testid="jobs-demo"/s.test(code), "jobs-demo 必须包在 devTools 三元条件内");
    eq(i18n.t("jobs.demo"), "演示任务");
    return { detail: { occurrences, strictTrue: true } };
  });

  await check("7-jobs-demo", "默认预置 dev_tools_visible 为 false（不靠界面碰运气）", () => {
    const file = path.join(srcRoot, "panels", "JobsPanel.tsx");
    const code = stripComments(fs.readFileSync(file, "utf8"));
    ok(code.includes("useState<boolean>(false)"), "devTools 初值必须 false");
    return { detail: { initial: false } };
  });
}

/* ===================================================================== *
 * 8~13. 静态扫描
 * ===================================================================== */
async function runStaticScans() {
  await check("8-static-select", "desktop/src/** 零原生 <select>", () => {
    const hits = grepCode("<select[\\s>]", TSX_FILES.concat(ALL_SRC_FILES.filter((f) => f.endsWith(".js") || f.endsWith(".jsx"))));
    eq(hits.length, 0, "原生 select 命中");
    return { detail: { filesScanned: ALL_SRC_FILES.length, hits: hits.length } };
  });

  await check("9-static-placeholder", "desktop/src/** 零 M3 遗留占位文案", () => {
    const hits = grepCode("在 M6 迁移|M3 只落|占位", ALL_SRC_FILES);
    eq(hits.length, 0, "M3 占位文案命中");
    return { detail: { filesScanned: ALL_SRC_FILES.length, hits: hits.length } };
  });

  await check("10-static-bili", "desktop/src/** 零 bili-scribe 配置或库耦合文案（仅关于致谢一处）", () => {
    const hits = grepRaw("bili[-_]scribe", ALL_SRC_FILES);
    const allowed = hits.filter((hit) => hit.file === "i18n/zh-CN.ts" && hit.text.includes('"about.thanks.upstream"'));
    const violations = hits.filter((hit) => !allowed.includes(hit));
    eq(violations.length, 0, "bili-scribe 违规命中");
    eq(allowed.length, 1, "关于致谢必须保留且只有一处");
    return { detail: { total: hits.length, allowed: allowed.length, violations: violations.length, allowedLine: allowed[0] ? allowed[0].line : null } };
  });

  await check("11-static-paths", "desktop/src/** 零 split 反斜杠与盘符正则", () => {
    const patterns = ['\\.split\("\\\\"\)', "\\.split\('\\\\'\)", '\\+ "\\\\"', "\\+ '\\\\'"];
    const hits = [];
    for (const pattern of patterns) hits.push(...grepCode(pattern, ALL_SRC_FILES));
    const drive = grepCode("/[^/\\n]*\\[[^\\]]*A-Za-z[^\\]]*\\][^/\\n]*/", ALL_SRC_FILES).filter((hit) => hit.text.includes(":"));
    eq(hits.length, 0, "反斜杠 split/拼接命中");
    eq(drive.length, 0, "盘符正则命中");
    return { detail: { filesScanned: ALL_SRC_FILES.length, splitHits: hits.length, driveHits: drive.length } };
  });

  await check("12-static-cjk", "新增 TSX（页面组件面）零裸中文", () => {
    const hits = grepCode("[\u4e00-\u9fff]", NEW_TSX_FILES);
    eq(hits.length, 0, "裸中文命中");
    return { detail: { files: NEW_TSX_FILES.map((file) => path.relative(srcRoot, file).split(path.sep).join("/")), hits: hits.length } };
  });

  await check("13-static-process-platform", "渲染层零散落 process.platform（平台判断只在 electron/platform）", () => {
    const hits = grepCode("process\\.platform", ALL_SRC_FILES);
    eq(hits.length, 0, "process.platform 命中");
    return { detail: { filesScanned: ALL_SRC_FILES.length, hits: hits.length } };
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
    console.log("[bundle] " + href);
    logic = await import(href);
  } catch (error) {
    console.error("[fatal] 无法打包/加载 M6 纯逻辑模块：" + String(error && error.stack ? error.stack : error));
    process.exitCode = 2;
    return;
  }

  const { nle, jobs, i18n } = logic;
  if (!nle || !jobs || !i18n) {
    console.error("[fatal] 打包产物缺少必要命名空间: " + JSON.stringify(Object.keys(logic)));
    process.exitCode = 2;
    return;
  }

  await runNleOrder(nle);
  await runNleDefault(nle, i18n);
  await runNleCompat(nle, i18n);
  await runNleChannelParam(nle);
  await runJobsStatus(jobs, i18n);
  await runJobsTerminal(jobs, i18n);
  await runJobsDemo(jobs, i18n);
  await runStaticScans();

  uncovered.push("三皮肤 × 双视口真窗截图、轻量总结输入行 32px 实测、任务中心真实任务渲染：由 e2e/m6/run.mjs B/E 组覆盖。");
  uncovered.push("剪映兼容槽位的真实 computed color 来自 --ember token：由 e2e/m6/run.mjs C 组覆盖。");
  uncovered.push("设置页 styles__card / 外观 / 提示音 / 开发开关与关于卡片逐字 MiSans 声明：由 e2e/m6/run.mjs D 组覆盖。");

  const failed = checks.filter((entry) => !entry.pass);
  console.log("");
  console.log("未覆盖（纯函数/静态层覆盖不到，需真窗 E2E）：");
  for (const line of uncovered) console.log("  - " + line);
  console.log("");
  console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  console.log("[m6-unit] VERDICT " + (failed.length === 0 ? "PASS" : "FAIL"));

  try {
    fs.rmSync(path.join(here, ".out"), { recursive: true, force: true });
  } catch (error) {
    console.log("[warn] 清理 .out 失败：" + String(error && error.message ? error.message : error));
  }

  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
