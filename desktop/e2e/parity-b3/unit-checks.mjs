/**
 * parity-b3/unit-checks.mjs —— 批次 3（#1/#7/#14 合并导出 + #4/#18 素材库）的纯逻辑与契约判据。
 *
 * 运行：cd desktop && node e2e/parity-b3/unit-checks.mjs
 *
 * 八组：
 *   A  纯逻辑：src/pages/merge-logic.ts 与 src/pages/library-logic.ts 的每个导出函数
 *      都有一条**行为**断言（不是「函数存在」）。走真实打包产物（vite 打成 ESM 再 import），
 *      不抄一份实现来断言自己。
 *   B  16 条 RPC 消费锁：desktop/src/** 里每条都有调用点（> 0），扫描域是**非注释代码行**，
 *      且排除 src/i18n/（字典里出现方法名不算消费）。
 *   C  假控件清除锁：MergePage 及 src/pages/merge/** 里 8 个假控件符号零命中。
 *   D  CSP 锁：index.html 的 img-src 带 wb-media:，connect-src 仍是 'none'，script-src 仍是 'self'。
 *   E  契约锁：ipc-contract.ts 三条纯类型条目在场，且 merge.reveal_output 只收 merge_id。
 *   F  静态契约：本批改动文件的非注释代码行零裸中文 / 零硬编码颜色 / 零原生 <select> /
 *      零反斜杠拼路径 / 零 process.platform / 零 window.addEventListener（事件必须走
 *      window.wbDesktop?.onEvent）。
 *   G  T2 交付形状锁：inline 字段标签 white-space: nowrap、wb-check 定义在场。
 *   H  i18n 文案锁：zh/en 占位符集合逐键相等、花括号成对、批次 3 的带占位符键真的被传了 vars。
 *
 * 判据为什么这么写：
 *   - A 组必须走打包产物：logic 是 TS，直接 import 源码 Node 跑不了；抄一份实现等于自证。
 *   - B/F 组必须**先剥注释再扫**，否则实现层解释「为什么这里没有旧写法」的那段中文
 *     会被判成违规（注释可以有，代码行不行）。
 *   - 模块未落地时只登记**一条红**并整组跳过，不逐条刷红：落地前后读数都可读。
 *
 * 退出码：0 = 全绿、1 = 有红、2 = 环境失败（vite 打不出包 / 读不到源码）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const evidenceDir = path.join(here, "evidence");

const BS = String.fromCharCode(92);
const NLCH = String.fromCharCode(10);
const BT = String.fromCharCode(96);
const DQ = String.fromCharCode(34);

const checks = [];

function check(group, name, fn) {
  const entry = { group, name, pass: false, detail: "" };
  try {
    const result = fn();
    if (result === undefined || result === true) {
      entry.pass = true;
    } else if (result && typeof result === "object") {
      entry.pass = result.ok === true;
      entry.detail = typeof result.detail === "string" ? result.detail : "";
    } else {
      entry.detail = "unexpected return value";
    }
  } catch (err) {
    entry.pass = false;
    entry.detail = String(err && err.message ? err.message : err);
  }
  checks.push(entry);
}

function ok(condition, message) {
  if (!condition) throw new Error(message);
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(label + ": expected " + b + ", got " + a);
}

function readSource(relative) {
  return fs.readFileSync(path.join(desktop, relative), "utf8");
}

function exists(relative) {
  try {
    return fs.statSync(path.join(desktop, relative)).isFile();
  } catch {
    return false;
  }
}

/** 剥注释，返回与原始行号对齐的代码行数组（第 0 项 = 第 1 行）。 */
function stripCommentsToCodeLines(source) {
  const out = [];
  let current = "";
  let i = 0;
  let state = "code";
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === NLCH) {
      out.push(current);
      current = "";
      if (state === "line") state = "code";
      i += 1;
      continue;
    }
    if (state === "line") {
      current += " ";
      i += 1;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        current += "  ";
        i += 2;
        state = "code";
        continue;
      }
      current += " ";
      i += 1;
      continue;
    }
    if (state === "sq" || state === "dq" || state === "tpl") {
      const quote = state === "sq" ? "'" : state === "dq" ? DQ : BT;
      if (ch === BS) {
        current += ch + (next === undefined ? "" : next);
        i += 2;
        continue;
      }
      if (ch === quote) state = "code";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      state = "line";
      current += "  ";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "block";
      current += "  ";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "sq";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === DQ) {
      state = "dq";
      current += ch;
      i += 1;
      continue;
    }
    if (ch === BT) {
      state = "tpl";
      current += ch;
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  out.push(current);
  return out;
}

/* ===================================================================== *
 * 打包：vite 把单个 TS 纯逻辑模块打成 ESM
 * ===================================================================== */
async function bundleModule(alias, relative) {
  const outDir = path.join(here, ".out", alias);
  const entryPath = path.join(here, "." + alias + "-entry.ts");
  fs.writeFileSync(entryPath, "export * as " + alias + ' from "' + relative + '";' + NLCH, "utf8");
  try {
    const vite = await import("vite");
    await vite.build({
      configFile: false,
      logLevel: "silent",
      root: desktop,
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        target: "es2022",
        lib: { entry: entryPath, formats: ["es"], fileName: () => "logic.mjs" },
        rollupOptions: {
          external: [/^node:/, "react", "react-dom", "react/jsx-runtime", "lucide-react", /^@radix-ui/],
        },
      },
    });
  } finally {
    fs.rmSync(entryPath, { force: true });
  }
  return pathToFileURL(path.join(outDir, "logic.mjs")).href;
}

/* ===================================================================== *
 * 全量源码收集（B / F 组共用）
 * ===================================================================== */
function listSourceFiles(rootRelative, extensions) {
  const root = path.join(desktop, rootRelative);
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (extensions.test(entry.name)) out.push(full);
    }
  };
  walk(root);
  return out;
}

function relOf(file) {
  return path.relative(desktop, file).split(path.sep).join("/");
}

/** 批次 3 必须被渲染层消费的 16 条 RPC。 */
const REQUIRED_RPC = [
  "merge.sources",
  "merge.preflight",
  "merge.start",
  "merge.list",
  "merge.reveal_output",
  "library.list",
  "library.get",
  "library.archive",
  "library.delete_preview",
  "library.delete_many",
  "media.proxy.status",
  "media.proxy.ensure",
  "media.proxy.clear",
  "import.local",
  "fs.media",
  "fs.reveal",
];

/** 假控件清除名单：MergePage 与 src/pages/merge/** 的非注释代码行里一个都不许出现。 */
const FAKE_CONTROL_TOKENS = [
  "SUBTITLE_OPTIONS",
  "subtitleMode",
  "merge-subtitle",
  "merge-codec",
  "enqueueExport",
  "merge-enqueue",
  "export.queue.enqueue",
  "system.hardware.summary",
];

/** 本批必须被静态扫描的改动面（F 组）。 */
const BATCH3_FILES = [
  "src/pages/merge-logic.ts",
  "src/pages/library-logic.ts",
  "src/pages/MergePage.tsx",
  "src/pages/LibraryPage.tsx",
  "src/panels/LibraryListPanel.tsx",
  "src/panels/library-menu.ts",
  "src/workspace/active-project.tsx",
  "shared/ipc-contract.ts",
];

/* ===================================================================== *
 * A. 纯逻辑
 * ===================================================================== */
/** zh-CN 字典：A 组把 logic 返回的 i18n key 解析成人话再断，避免把「返回 key」误判成「没汉化」。 */
let zhDictCache = null;
function zhDict() {
  if (!zhDictCache) zhDictCache = parseFlatDictionary(readSource("src/i18n/zh-CN.ts"));
  return zhDictCache;
}
function zhText(key) {
  const value = zhDict().get(String(key));
  return typeof value === "string" ? value : "";
}
/** 按 i18n 的插值规则（{name} → vars.name）把 key 解析成最终人话。 */
function zhFill(key, vars) {
  return zhText(key).replace(/\{(\w+)\}/g, (whole, name) => {
    const value = vars && Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined;
    return value === undefined || value === null ? whole : String(value);
  });
}

function runMergeLogicChecks(logic) {
  check("A", "moveItem 上下移一行，首尾越界不动，且不改入参", () => {
    const source = ["a", "b", "c"];
    eq(logic.moveItem(source, 1, -1), ["b", "a", "c"], "上移一行");
    eq(logic.moveItem(source, 1, 1), ["a", "c", "b"], "下移一行");
    eq(logic.moveItem(source, 0, -1), ["a", "b", "c"], "首行再上移不动");
    eq(logic.moveItem(source, 2, 1), ["a", "b", "c"], "末行再下移不动");
    eq(logic.moveItem([], 0, 1), [], "空表不崩");
    eq(logic.moveItem(["a"], 0, 1), ["a"], "单元素不动");
    eq(source, ["a", "b", "c"], "入参未被就地修改");
  });

  check("A", "removeItem 删一行，越界不崩，且不改入参", () => {
    const source = ["a", "b", "c"];
    eq(logic.removeItem(source, 1), ["a", "c"], "删中间一行");
    eq(logic.removeItem(source, 0), ["b", "c"], "删首行");
    eq(logic.removeItem(source, 2), ["a", "b"], "删末行");
    eq(logic.removeItem(source, 9), ["a", "b", "c"], "越界索引不动");
    eq(logic.removeItem(source, -1), ["a", "b", "c"], "负索引不动");
    eq(logic.removeItem([], 0), [], "空表不崩");
    eq(source, ["a", "b", "c"], "入参未被就地修改");
  });

  check("A", "reverseList 反转顺序，单元素与空表安全，且不改入参", () => {
    const source = ["a", "b", "c"];
    eq(logic.reverseList(source), ["c", "b", "a"], "三项反转");
    eq(logic.reverseList(["a"]), ["a"], "单元素不变");
    eq(logic.reverseList([]), [], "空表不崩");
    eq(source, ["a", "b", "c"], "入参未被就地修改");
  });

  check("A", "clearList 返回空表", () => {
    eq(logic.clearList(), [], "清空返回空数组");
  });

  check("A", "decideMode 用户手选优先，其次 canQuick 与差异数决定", () => {
    const auto = logic.decideMode({ canQuick: true, differencesCount: 0, userPicked: null });
    eq(auto.mode, "quick", "能 quick 且零差异时自动 quick");
    eq(auto.byUser, false, "自动裁决不是用户手选");
    ok(typeof auto.reason === "string" && auto.reason.length > 0, "reason 必须给出，界面要解释");
    ok(zhText(auto.reason).length > 0, "reason 必须是能解析的 i18n key：" + auto.reason);
    const precise = logic.decideMode({ canQuick: false, differencesCount: 2, userPicked: null });
    eq(precise.mode, "precise", "不能 quick 且有差异时自动 precise");
    const pickedPrecise = logic.decideMode({ canQuick: true, differencesCount: 3, userPicked: "precise" });
    eq(pickedPrecise.mode, "precise", "用户手选 precise 后不被自动改回 quick");
    eq(pickedPrecise.byUser, true, "手选必须标成 byUser");
    const pickedQuick = logic.decideMode({ canQuick: false, differencesCount: 3, userPicked: "quick" });
    eq(pickedQuick.mode, "quick", "用户手选 quick 时尊重用户");
    const noDiff = logic.decideMode({ canQuick: true, differencesCount: 0, userPicked: null });
    eq(noDiff.mode, "quick", "无差异时不必降级");
    eq(logic.decideMode({}).mode, "precise", "空入参不崩，canQuick 非真回落 precise");
    eq(logic.decideMode({ canQuick: false, differencesCount: 0 }).mode, "precise", "canQuick=false 且零差异仍 precise");
  });

  check("A", "summarizePreflight 按后端真实形状抽出摘要字段", () => {
    const raw = {
      items: [
        { path: "a.mp4", ok: true, width: 1920, height: 1080, fps: 30, codec: "h264", duration: 60, bytes: 1000 },
        { path: "b.mp4", ok: true, width: 1280, height: 720, fps: 30, codec: "h264", duration: 90, bytes: 2000 },
        { path: "c.mp4", ok: false, error: "probe failed" },
      ],
      count: 3,
      missing: ["c.mp4"],
      broken: [],
      total_text: "00:02:30",
      total_bytes: 3000,
      total_bytes_text: "1.2 GB",
      consistent: false,
      can_quick: false,
      differences: [{ label: "分辨率", values: ["1920x1080", "1280x720"] }],
      target: { width: 1920, height: 1080, fps: 30 },
      warnings: ["混入不同分辨率，将精确重编码"],
      estimate: {
        quick: { bytes: 1024, bytes_text: "1.0 KB", seconds: 12 },
        precise: { bytes: 2048, bytes_text: "2.0 KB", seconds: 95 },
      },
      output: { dir: "D:/out", name: "merged.mp4" },
    };
    const summary = logic.summarizePreflight(raw);
    eq(summary.count, 3, "count");
    // 后端 missing/broken 是**路径数组**，摘要里必须折成数字计数。
    eq(summary.missing, 1, "missing 折成计数");
    eq(summary.broken, 0, "broken 折成计数");
    eq(summary.totalText, "1.2 GB", "totalText 取 total_bytes_text");
    eq(summary.totalBytes, 1000 + 2000, "totalBytes");
    eq(summary.targetText, "1920×1080 · 30 fps", "targetText 拼出目标规格");
    eq(summary.canQuick, false, "canQuick");
    eq(summary.consistent, false, "consistent");
    eq(summary.warnings.length, 1, "warnings");
    eq(summary.differencesCount, 1, "differencesCount 取 differences 数组长度");
    eq(summary.target, { width: 1920, height: 1080, fps: 30 }, "target 结构化透出");
    eq(summary.params.count, 3, "params.count 供 i18n 插值");
    eq(summary.params.missing, 1, "params.missing 供 i18n 插值");
    eq(summary.params.broken, 0, "params.broken 供 i18n 插值");
    eq(summary.params.bytes, "1.2 GB", "params.bytes 供 i18n 插值");
    const empty = logic.summarizePreflight({});
    eq([empty.count, empty.missing, empty.broken], [0, 0, 0], "空载荷不崩");
    eq([empty.totalText, empty.targetText], ["", ""], "空载荷两处文案为空串（渲染层回落兜底键）");
    eq(empty.differencesCount, 0, "空载荷 differencesCount 为 0");
    eq(empty.warnings, [], "空载荷 warnings 为空数组");
    eq(empty.canQuick, false, "缺 can_quick 一律按不可快速拼接");
    // missing/broken 是数组而不是计数时也必须折对（防把数组原样透出）。
    const arrays = logic.summarizePreflight({ missing: ["a", "b", "c"], broken: ["d"] });
    eq([arrays.missing, arrays.broken], [3, 1], "多元素数组折成计数");
  });

  check("A", "formatEstimate 按 mode 取分支，体积/耗时都进 params，缺数据回落估算中", () => {
    const both = { quick: { size_text: "1.0 KB", seconds_text: "12 秒", seconds: 12 }, precise: { size_text: "2.0 KB", seconds_text: "95 秒", seconds: 95 } };
    const quick = logic.formatEstimate("quick", both);
    eq(quick.text, "merge.preflight.estimate", "有数据时取估算键");
    eq(quick.sizeText, "1.0 KB", "quick.sizeText 走 quick 分支");
    eq(quick.secondsText, "12 秒", "quick.secondsText 走 quick 分支");
    eq(quick.seconds, 12, "quick.seconds");
    eq(quick.mode, "quick", "mode 回填");
    eq(quick.params, { size: "1.0 KB", seconds: "12 秒" }, "params 供 t(key, params) 插值");
    const precise = logic.formatEstimate("precise", both);
    eq([precise.sizeText, precise.secondsText, precise.seconds], ["2.0 KB", "95 秒", 95], "precise 分支不被 quick 串味");
    // 兼容旧形状：直接传单份 estimate。
    const flat = logic.formatEstimate("quick", { size_text: "3.0 KB", seconds_text: "7 秒", seconds: 7 });
    eq([flat.sizeText, flat.seconds], ["3.0 KB", 7], "单份 estimate 也能解析");
    // 两种都缺 → 估算中，不许吐半句。
    const pending = logic.formatEstimate("quick", {});
    eq(pending.text, "merge.preflight.estimatePending", "缺数据回落估算中");
    eq([pending.sizeText, pending.secondsText, pending.seconds], ["", "", 0], "缺数据不留脏值");
    ok(zhText(quick.text).includes("{size}"), "估算键必须带 {size} 占位：" + zhText(quick.text));
    ok(zhText(quick.text).includes("{seconds}"), "估算键必须带 {seconds} 占位：" + zhText(quick.text));
  });

  /**
   * P0-4 的牙：估算文案不许重复量词，精确档也不许自称「快速拼接」。
   *
   * 后端 merger.estimate 的 seconds_text 逐字就是「约 8 秒」（带「约」和「秒」），
   * 字典里若再补一次单位，渲染出来就是「约 约 8 秒 秒」。这条锁把**渲染结果**
   * 拿来做断言，不是只查键存在 —— 只查键存在的话，重复量词照样溜过去。
   *
   * 精确档同理：formatEstimate 收 mode，返回的文案键就必须跟着 mode 变；
   * 两档共用一个带「快速拼接」的键，精确重编码那一行会写着「快速拼接预计」。
   */
  check("A", "估算文案不重复量词（无「约 约」/「秒 秒」），精确档不自称快速拼接", () => {
    const backendSeconds = "约 8 秒";
    const both = {
      quick: { size_text: "1.2 GB", seconds_text: backendSeconds, seconds: 8 },
      precise: { size_text: "1.2 GB", seconds_text: "约 95 秒", seconds: 95 },
    };
    const quick = logic.formatEstimate("quick", both);
    const quickCopy = zhFill(quick.text, quick.params);
    ok(quickCopy.length > 0, "快速档估算文案解析不出来：" + quick.text);
    ok(quickCopy.includes("1.2 GB"), "快速档文案必须带体积：" + quickCopy);
    ok(quickCopy.includes(backendSeconds), "快速档文案必须带后端给的耗时原文：" + quickCopy);
    ok(!quickCopy.includes("约 约"), "快速档文案重复了「约」（字典又补了一次单位）：" + quickCopy);
    ok(!quickCopy.includes("秒 秒"), "快速档文案重复了「秒」：" + quickCopy);
    ok(!/约\s*约/.test(quickCopy), "快速档文案出现「约 约」变体：" + quickCopy);

    const precise = logic.formatEstimate("precise", both);
    const preciseCopy = zhFill(precise.text, precise.params);
    ok(preciseCopy.length > 0, "精确档估算文案解析不出来：" + precise.text);
    ok(preciseCopy.includes("约 95 秒"), "精确档文案必须带后端给的耗时原文：" + preciseCopy);
    ok(!preciseCopy.includes("约 约"), "精确档文案重复了「约」：" + preciseCopy);
    ok(!preciseCopy.includes("秒 秒"), "精确档文案重复了「秒」：" + preciseCopy);
    ok(!preciseCopy.includes("快速拼接"),
      "精确重编码档的估算文案里出现了「快速拼接」，与 merge.mode.precise 自相矛盾：" + preciseCopy);
    ok(precise.text !== quick.text || !zhText(quick.text).includes("快速拼接"),
      "两档共用同一个带「快速拼接」的键 —— formatEstimate 收 mode 却没用它区分文案：" + precise.text);
  });

  check("A", "summarizeMergeHistory 标出 fallback_used，且 exists=false 必须透出", () => {
    const raw = {
      items: [
        {
          id: "m1",
          created_at: "2026-12-09T10:00:00Z",
          name: "a.mp4",
          output_path: "D:/out/a.mp4",
          bytes: 1024,
          exists: true,
          mode: "quick",
          fallback_used: true,
          status: "done",
        },
        {
          id: "m2",
          created_at: "2026-12-08T09:00:00Z",
          name: "b.mp4",
          output_path: "D:/out/b.mp4",
          bytes: 2048,
          exists: false,
          mode: "precise",
          fallback_used: false,
          status: "done",
        },
      ],
    };
    const summary = logic.summarizeMergeHistory(raw);
    const rows = summary.rows;
    eq(rows.length, 2, "行数");
    eq(summary.total, 2, "total 缺省时回落到行数");
    eq(rows[0].fallbackUsed, true, "fallback_used 为真的行必须被标记");
    eq(rows[1].fallbackUsed, false, "fallback_used 为假的行不标记");
    eq(rows[0].exists, true, "exists=true 透出");
    eq(rows[1].exists, false, "exists=false 必须透出");
    eq(rows[0].name, "a.mp4", "name");
    eq(rows[0].createdAt, "2026-12-09T10:00:00Z", "createdAt 原样透出（渲染层自己格式化）");
    eq(rows[0].mode, "quick", "mode 原样透出");
    eq(rows[0].status, "done", "status 原样透出");
    eq(rows[0].outputPath, "D:/out/a.mp4", "outputPath 供「打开成片目录」用");
    eq(rows[0].bytesText, "1024", "bytesText 非空");
    eq(rows[0].items, 0, "items 缺省为 0");
    // 缺 exists 一律当"不在了"，不许给假绿灯。
    const noExists = logic.summarizeMergeHistory({ items: [{ id: "x", name: "x.mp4" }] });
    eq(noExists.rows[0].exists, false, "缺 exists 键当不存在");
    eq(noExists.rows[0].fallbackUsed, false, "缺 fallback_used 当未回落");
    eq(noExists.rows[0].bytesText, "", "bytes=0 时不留假体积");
    const empty = logic.summarizeMergeHistory({});
    eq(empty.rows, [], "空载荷 rows 为空数组");
    eq(empty.total, 0, "空载荷 total 为 0");
  });

  check("A", "jobProgressText 在 progress 缺失时不崩，failed / done 判对", () => {
    const empty = logic.jobProgressText({});
    eq(empty.active, false, "空 job 不是 active");
    eq(empty.failed, false, "空 job 不是 failed");
    eq(empty.done, false, "空 job 不是 done");
    eq(empty.percent, 0, "空 job percent 为 0");
    // 后端 progress 是 0–1 的小数，进度条要 0–100 的整数。
    const running = logic.jobProgressText({ status: "running", progress: 0.42 });
    eq(running.active, true, "running 是 active");
    eq(running.percent, 42, "0.42 → 42");
    eq(running.params.percent, 42, "params.percent 同步给 i18n 插值");
    eq(logic.jobProgressText({ status: "running", progress: 0.425 }).percent, 43, "四舍五入到整数");
    eq(logic.jobProgressText({ status: "running", progress: 1.7 }).percent, 100, "超过 1 夹到 100");
    eq(logic.jobProgressText({ status: "running", progress: -0.3 }).percent, 0, "负数夹到 0");
    // 终态与阶段码的判读口径来自 app/jobs.py：succeeded / failed / canceled。
    const failed = logic.jobProgressText({ status: "failed", error_message: "boom" });
    eq(failed.failed, true, "failed 判对");
    eq(failed.active, false, "failed 不是 active");
    eq(failed.stageText, "merge.progress.failed", "failed 落到失败文案键");
    eq(logic.jobProgressText({ status: "canceled" }).failed, true, "canceled 也算失败（后端终态之一）");
    const done = logic.jobProgressText({ status: "succeeded", progress: 0.3 });
    eq(done.done, true, "succeeded 判对");
    eq(done.percent, 100, "done 一律 100");
    eq(done.stageText, "merge.progress.done", "done 落到完成文案键");
    eq(logic.jobProgressText({ status: "queued" }).stageText, "merge.progress.queued", "queued 落到排队文案键");
    // 8 个 stage_code 全覆盖，且每个键都能在 zh-CN 里解析。
    const stageCodes = ["queued", "prepare_reencode", "concatenating", "concat_fallback", "reencoding", "verify_output", "done", "failed"];
    const seen = stageCodes.map((code) => logic.jobProgressText({ status: "running", stage_code: code }).stageText);
    for (let i = 0; i < stageCodes.length; i += 1) {
      ok(seen[i] !== "merge.progress.queued" || stageCodes[i] === "queued", stageCodes[i] + " 没被认出，回落成排队键");
      ok(zhText(seen[i]).length > 0, stageCodes[i] + " 的文案键解析不出来：" + seen[i]);
    }
    eq(new Set(seen).size, 8, "八个阶段码映射到八个不同键");
    const noProgress = logic.jobProgressText({ status: "running" });
    ok(Number.isFinite(noProgress.percent), "progress 缺失时 percent 仍是数字");
  });

  check("A", "stalePreflightKeys 覆盖七个会让预检作废的输入", () => {
    // 是常量数组（直接当 useEffect 依赖用），不是函数 —— 调函数会让依赖每次都是新引用。
    const keys = logic.stalePreflightKeys;
    ok(Array.isArray(keys), "必须是数组");
    const lowered = keys.map((key) => String(key).toLowerCase());
    for (const expected of ["paths", "size", "customwidth", "customheight", "fps", "outdir", "outname"]) {
      ok(lowered.includes(expected), "缺少 " + expected + "，实际 " + JSON.stringify(keys));
    }
    eq(keys.length, 7, "恰好七项：" + JSON.stringify(keys));
  });
}

function runLibraryLogicChecks(logic) {
  const STAGE_ORDER = ["new", "downloaded", "subtitle", "transcribed", "summarized", "clipped", "merged", "published"];
  const STAGE_CN = {
    new: "待转录",
    downloaded: "已下载",
    subtitle: "有字幕",
    transcribed: "已转录",
    summarized: "已总结",
    clipped: "已切片",
    merged: "已合并",
    published: "已发布",
  };

  check("A", "STAGE_KEYS 与 video_workbench/core/stages.py 的 8 阶段逐项同序", () => {
    eq(Array.from(logic.STAGE_KEYS), STAGE_ORDER, "阶段 key 顺序");
    eq(logic.STAGE_KEYS.length, 8, "恰好 8 项");
  });

  check("A", "stageLabel 8 阶段逐个解析成中文，未知值回落「未知阶段」", () => {
    // logic 层只给 i18n key（代码行零裸中文），中文由 zh-CN 字典解析 —— 两头都钉。
    for (const key of STAGE_ORDER) {
      const labelKey = logic.stageLabel(key);
      eq(labelKey, "library.stage." + key, key + " 的文案键");
      eq(zhText(labelKey), STAGE_CN[key], key + " 的中文标签");
      ok(/^[\u4e00-\u9fff]+$/.test(zhText(labelKey)), key + " 的标签必须是纯中文");
      ok(labelKey !== key, key + " 不许透出裸英文 key");
    }
    for (const bad of ["analyzed", "", null, undefined, "unknown"]) {
      eq(logic.stageLabel(bad), "library.stage.unknown", "未知值 " + JSON.stringify(bad) + " 回落");
    }
    eq(zhText(logic.stageLabel("")), "未知阶段", "空值回落文案");
    eq(logic.stageLabel("all"), "library.stage.all", "all 是独立的一档，不能混进未知");
    eq(zhText(logic.stageLabel("all")), "全部阶段", "all 档文案");
    const all = STAGE_ORDER.map((key) => zhText(logic.stageLabel(key)));
    ok(!all.includes("new"), "返回值集合里不许含裸英文 new");
    ok(!all.includes("subtitle"), "返回值集合里不许含裸英文 subtitle");
    ok(new Set(all).size === 8, "八个标签互不相同");
  });

  check("A", "STAGE_LABELS 覆盖 STAGE_KEYS 每一项", () => {
    eq(Object.keys(logic.STAGE_LABELS).sort(), STAGE_ORDER.slice().sort(), "字典键集合与 STAGE_KEYS 一致");
    for (const key of STAGE_ORDER) {
      eq(zhText(logic.STAGE_LABELS[key]), STAGE_CN[key], key + " 的字典值解析后");
    }
    eq(Object.keys(logic.STAGE_LABELS).length, 8, "字典恰好 8 键");
    ok(zhText(logic.STAGE_UNKNOWN_LABEL) === "未知阶段", "未知档文案在字典里");
    ok(zhText(logic.STAGE_ALL_LABEL) === "全部阶段", "全部档文案在字典里");
  });

  check("A", "SORT_OPTIONS 恰好后端真实的四项，禁 title_asc / duration_desc", () => {
    const options = logic.SORT_OPTIONS;
    ok(Array.isArray(options), "必须是数组");
    eq(options.length, 4, "恰好 4 项");
    const values = options.map((option) => option.value).sort();
    eq(values, ["collection_index", "created_asc", "created_desc", "title"], "排序枚举集合");
    for (const option of options) {
      ok(typeof option.label === "string" && option.label.length > 0, option.value + " 必须有 label 键");
      ok(zhText(option.label).length > 0, option.value + " 的 label 解析不出来：" + option.label);
    }
    // 只扫代码行：注释里写「title_asc 后端不存在」正是护栏，不该被判违规。
    const codeLines = stripCommentsToCodeLines(readSource("src/pages/library-logic.ts")).join(NLCH);
    ok(!codeLines.includes("title_asc"), "代码行里不许出现 title_asc");
    ok(!codeLines.includes("duration_desc"), "代码行里不许出现 duration_desc");
    eq(logic.DEFAULT_SORT, "created_desc", "默认排序是最新创建");
    eq(logic.normalizeSort("bogus"), "created_desc", "非法排序值回落默认");
    eq(logic.normalizeSort("title"), "title", "合法排序值原样保留");
  });

  check("A", "normalizeSourceFilter 让 collection 与 group 互斥", () => {
    const both = logic.normalizeSourceFilter({ collection: "c1", group: "local" });
    const filled = [both.collection, both.group].filter((value) => value !== undefined && value !== null && String(value).length > 0);
    eq(filled.length, 1, "同时给两个时只能留一个：" + JSON.stringify(both));
    eq(logic.normalizeSourceFilter({ collection: "c1" }).collection, "c1", "只给 collection");
    eq(String(logic.normalizeSourceFilter({ collection: "c1" }).group || ""), "", "只给 collection 时 group 清空");
    eq(logic.normalizeSourceFilter({ group: "local" }).group, "local", "只给 group");
    eq(String(logic.normalizeSourceFilter({ group: "local" }).collection || ""), "", "只给 group 时 collection 清空");
    const empty = logic.normalizeSourceFilter({});
    eq([String(empty.collection || ""), String(empty.group || "")], ["", ""], "空入参两项都空");
  });

  check("A", "SOURCE_GROUPS 是 local / unassigned / other 三类", () => {
    const values = Array.from(logic.SOURCE_GROUPS).map((entry) => (typeof entry === "string" ? entry : entry && entry.value));
    eq(values.slice().sort(), ["local", "other", "unassigned"], "来源分组集合");
  });

  check("A", "summarizeImportResult 三类计数都透出，且 0 导入不误报", () => {
    const onlySkipped = logic.summarizeImportResult({ imported: 0, skipped: 3, failed: 0 });
    eq([onlySkipped.imported, onlySkipped.skipped, onlySkipped.failed], [0, 3, 0], "三类计数");
    eq(onlySkipped.text, "library.import.summary.all", "有跳过时走「已导入/跳过/失败」那句");
    eq(onlySkipped.params, { imported: 0, skipped: 3, failed: 0 }, "params 三个数都给全，插值不缺变量");
    const skippedCn = zhFill(onlySkipped.text, onlySkipped.params);
    ok(!/^已导入 0 个素材$/.test(skippedCn), "skipped=3 时不许只报「已导入 0 个素材」");
    ok(skippedCn.includes("跳过") && skippedCn.includes("3"), "跳过数必须进文案：" + skippedCn);
    ok(!skippedCn.includes("{"), "插值后不许留 {占位} 残骸：" + skippedCn);
    const mixed = logic.summarizeImportResult({ imported: 2, skipped: 1, failed: 1 });
    eq([mixed.imported, mixed.skipped, mixed.failed], [2, 1, 1], "混合计数");
    eq(mixed.text, "library.import.summary.all", "混合也走完整那句");
    const pure = logic.summarizeImportResult({ imported: 4, skipped: 0, failed: 0 });
    eq(pure.text, "library.import.summary.imported", "纯导入走「已导入」单句");
    ok(zhFill(pure.text, pure.params).includes("4"), "导入数必须进文案：" + zhFill(pure.text, pure.params));
    const failedOnly = logic.summarizeImportResult({ imported: 2, skipped: 0, failed: 1 });
    eq(failedOnly.text, "library.import.summary.failedOnly", "有失败无跳过走失败那句");
    const empty = logic.summarizeImportResult({});
    eq([empty.imported, empty.skipped, empty.failed], [0, 0, 0], "空载荷不崩");
    eq(empty.text, "library.import.summary.none", "全零走「没有导入任何素材」，不许报已导入 0");
    eq(zhText(empty.text), "没有导入任何素材", "全零文案");
  });

  check("A", "pageInfo 白名单 20/50/100、offset 边界与 hasPrev/hasNext", () => {
    const first = logic.pageInfo({ total: 120, limit: 50, offset: 0 });
    eq([first.page, first.pages, first.hasPrev, first.hasNext], [1, 3, false, true], "第一页");
    eq([first.total, first.limit, first.offset], [120, 50, 0], "原样透出 total/limit/offset");
    eq(first.params, { page: 1, pages: 3, total: 120 }, "params 供 library.paging.info 插值");
    ok(zhText("library.paging.info").length > 0, "分页文案键可解析");
    const last = logic.pageInfo({ total: 120, limit: 50, offset: 100 });
    eq([last.page, last.hasNext, last.hasPrev], [3, false, true], "最后一页");
    const twenty = logic.pageInfo({ total: 120, limit: 20, offset: 0 });
    eq(twenty.pages, 6, "limit=20 时六页");
    eq(twenty.limit, 20, "白名单内 limit 原样保留");
    const hundred = logic.pageInfo({ total: 250, limit: 100, offset: 200 });
    eq([hundred.pages, hundred.page], [3, 3], "limit=100 也在白名单内");
    const offWhitelist = logic.pageInfo({ total: 120, limit: 33, offset: 0 });
    eq(offWhitelist.limit, 50, "limit 不在白名单时回落 50");
    eq(offWhitelist.pages, 3, "回落 50 之后是三页（六页说明没回落）");
    const empty = logic.pageInfo({ total: 0, limit: 50, offset: 0 });
    eq([empty.page, empty.pages], [1, 1], "空表仍有一页");
    eq([empty.hasPrev, empty.hasNext], [false, false], "空表无上下页");
    const beyond = logic.pageInfo({ total: 120, limit: 50, offset: 999 });
    eq(beyond.page, 3, "越界 offset 夹到最后一页");
    eq(logic.pageInfo({}).limit, 50, "空载荷 limit 回落 50，不崩");
    eq(logic.PAGE_LIMITS, [20, 50, 100], "白名单恰好 20/50/100");
  });

  check("A", "proxyLabel 两态文案 + PROXY_TOOLTIP 三个语义点", () => {
    eq(logic.proxyLabel(false), logic.PROXY_CREATE_LABEL, "无代理时取生成键");
    eq(logic.proxyLabel(true), logic.PROXY_CLEAR_LABEL, "有代理时取清理键");
    eq(zhText(logic.proxyLabel(false)), "生成预览代理", "无代理时是生成");
    eq(zhText(logic.proxyLabel(true)), "清理预览代理", "有代理时是清理");
    // 后端 has_proxy 可能是 bool / 1 / 字符串 "true"，三态都要判成「有」。
    eq(zhText(logic.proxyLabel(1)), "清理预览代理", "数字 1 也算有代理");
    eq(zhText(logic.proxyLabel("true")), "清理预览代理", "字符串 true 也算有代理");
    eq(zhText(logic.proxyLabel(0)), "生成预览代理", "0 不算有代理");
    const tip = zhText(String(logic.PROXY_TOOLTIP));
    ok(tip.includes("720p"), "tooltip 必须写明 720p：" + tip);
    ok(tip.includes("不影响导出画质"), "tooltip 必须写明不影响导出画质：" + tip);
    ok(tip.includes("不是网络代理"), "tooltip 必须写明不是网络代理：" + tip);
  });

  check("A", "rowFlags 归档只认 archived_at，archived 布尔键无效", () => {
    eq(logic.rowFlags({ archived_at: "2026-01-01T00:00:00Z" }).archived, true, "archived_at 有值才算归档");
    eq(logic.rowFlags({ archived: true }).archived, false, "只有 archived 布尔键时不算归档（后端没这个键）");
    eq(logic.rowFlags({ archived: true, archived_at: null }).archived, false, "archived_at 为 null 时不算归档");
    const empty = logic.rowFlags({});
    eq([empty.archived, empty.missing, empty.hasProxy], [false, 0, false], "空行全假");
    eq(empty.missingPaths, [], "空行缺失路径为空数组");
    const rich = logic.rowFlags({ missing: ["a.mp4", "b.mp4"], proxy_path: "D:/cache/p.mp4" });
    eq([rich.missing, rich.hasProxy], [2, true], "有缺失路径时计数，有 proxy_path 算有代理");
    eq(rich.missingPaths, ["a.mp4", "b.mp4"], "缺失路径原样透出，供「仅看缺失」用");
    eq(logic.rowFlags({ proxy: "D:/cache/p.mp4" }).hasProxy, true, "proxy 别名也认");
    eq(logic.rowFlags({ missing: [] }).missing, 0, "空数组不算缺失");
    // missing 不是数组（脏数据）时不许崩，按 0 处理。
    eq(logic.rowFlags({ missing: "oops" }).missing, 0, "非数组 missing 按 0 处理");
  });

  check("A", "groupTree 把行分到 local / unassigned / other 三桶并给出计数", () => {
    // 后端行字段是 collection_title / source_kind / bvid（不是 collection / kind）。
    const grouped = logic.groupTree([
      { id: "1", collection_title: "c1", stage: "downloaded", source_kind: "local", missing: [] },
      { id: "2", collection_title: "", source_kind: "local", stage: "new", missing: ["x.mp4"] },
      { id: "3", collection_title: "", source_kind: "bilibili", bvid: "BV1", stage: "subtitle", missing: [] },
      { id: "4", collection_title: "", source_kind: "other", stage: "transcribed", missing: [] },
    ]);
    ok(grouped && typeof grouped === "object", "必须是对象");
    eq(grouped.local.map((row) => row.id), ["2"], "无合集的本地产物归 local");
    eq(grouped.unassigned.map((row) => row.id), ["3"], "无合集但有 bvid 的归未归集收藏");
    eq(grouped.other.map((row) => row.id), ["1", "4"], "有合集或其它来源归 other");
    eq(grouped.counts, { local: 1, unassigned: 1, other: 2 }, "三桶计数与行数一致");
    eq(grouped.counts.local + grouped.counts.unassigned + grouped.counts.other, 4, "三桶合计等于总行数（不重不漏）");
    const emptyGrouped = logic.groupTree([]);
    eq([emptyGrouped.local, emptyGrouped.unassigned, emptyGrouped.other], [[], [], []], "空输入三桶都空");
    eq(emptyGrouped.counts, { local: 0, unassigned: 0, other: 0 }, "空输入计数全零");
    eq(logic.groupTree(undefined).counts.local, 0, "undefined 也不崩");
  });

  /**
   * P0-3 的牙：groupTree 必须同时认两种行形状。
   * 后端 RPC 行是 snake_case（collection_title / source_kind），
   * 前端 LibraryRow 是 camelCase（collection / sourceKind）。
   * 只认一种的实现在这里必红 —— 这正是缺陷当初溜过去的原因：
   * 上一版夹具只喂了 snake_case，于是「只读 snake_case」的实现看着全绿。
   */
  check("A", "groupTree 两种行形状（snake_case 与 camelCase）分桶结果一致", () => {
    const snake = [
      { id: "s1", collection_title: "", source_kind: "local", stage: "new", missing: [] },
      { id: "s2", collection_title: "", source_kind: "bilibili", bvid: "BV1", stage: "new", missing: [] },
      { id: "s3", collection_title: "c1", source_kind: "local", stage: "new", missing: [] },
    ];
    const camel = [
      { id: "c1", collection: "", sourceKind: "local", stage: "new", missing: [] },
      { id: "c2", collection: "", sourceKind: "bilibili", bvid: "BV1", stage: "new", missing: [] },
      { id: "c3", collection: "c1", sourceKind: "local", stage: "new", missing: [] },
    ];
    const a = logic.groupTree(snake);
    const b = logic.groupTree(camel);
    eq(a.counts, { local: 1, unassigned: 1, other: 1 }, "snake_case 行分桶正确");
    eq(b.counts, { local: 1, unassigned: 1, other: 1 },
      "camelCase 行（collection / sourceKind）必须同样分桶；只认 snake_case 时本地计数会恒为 0");
    eq(b.local.map((row) => row.id), ["c1"], "camelCase 无合集本地产物归 local");
    eq(b.unassigned.map((row) => row.id), ["c2"], "camelCase 无合集但有 bvid 归未归集收藏");
    eq(b.other.map((row) => row.id), ["c3"], "camelCase 有合集归 other");
    // 两种键同时在场时不许互相打架：以 snake_case（后端原样）为准。
    const both = logic.groupTree([{ id: "m1", collection_title: "c1", collection: "", source_kind: "local", sourceKind: "bilibili" }]);
    eq(both.other.map((row) => row.id), ["m1"], "两种键并存时以 collection_title 为准，落 other");
  });

  check("A", "两个 logic 模块零 React / 零 DOM 依赖", () => {
    for (const relative of ["src/pages/merge-logic.ts", "src/pages/library-logic.ts"]) {
      const codeLines = stripCommentsToCodeLines(readSource(relative));
      const hits = [];
      codeLines.forEach((line, index) => {
        if (/from\s+["']react["']/.test(line)) hits.push(index + 1 + ": react import");
        if (/\bwindow\./.test(line)) hits.push(index + 1 + ": window");
        if (/\bdocument\./.test(line)) hits.push(index + 1 + ": document");
      });
      ok(hits.length === 0, relative + " 不是纯逻辑：" + hits.join(", "));
    }
  });
}

/* ===================================================================== *
 * A2. thumbUrl 的 mediaReady 闸（首屏 wb-media:// 403 竞态）
 *
 * 这一组是 AGY 真窗实测「Failed to load resource: 403」留下的牙。
 * 竞态成因：挂载时 library.list 与 app.info 并发，前者先回时主进程
 * MediaProtocol.roots 还没登记 media_root，此刻挂 img 标签必吃 403。
 * 闸就是 thumbUrl 第一行的「if (!mediaReady) return null」。
 *
 * 为什么必须单独一组：t7 修完之后把那一行删掉，全套 120 条锁一条都不叫
 * （实测 ok=120 red=0 PASS）。没有这组，这个 P0 只靠「这次写对了」活着。
 * ===================================================================== */
async function runThumbUrlChecks() {
  const table = await loadLogic("listTable", "src/pages/library/ListTable.tsx");
  if (!table) return;

  const ready = { id: "m1", hasThumb: true, thumb: "thumb.jpg" };

  /* 关键：行为断言必须在「桥在」的桩下测。无桥时任何分支都返回 null，
     那样的断言是恒真的——删掉闸照样绿，等于没牙（本轮实测踩过）。 */
  function withBridge(fn) {
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
    const prev = globalThis.window;
    globalThis.window = { wbDesktop: { mediaUrl: (rel) => "wb-media://" + rel } };
    try {
      return fn();
    } finally {
      if (hadWindow) globalThis.window = prev;
      else delete globalThis.window;
    }
  }

  check("A2", "桥在、row 完整，但 mediaReady=false 时 thumbUrl 必须 null", () => {
    withBridge(() => {
      eq(table.thumbUrl(ready, false), null,
        "桥在 + 完整 row + mediaReady=false 仍必须 null —— 这就是 403 竞态的闸");
      eq(table.thumbUrl({ id: "m2", hasThumb: true, thumb: "other.png" }, false), null,
        "换一个 thumb 也必须 null");
      eq(table.thumbUrl(ready, undefined), null, "mediaReady 缺省/undefined 按未就绪处理，不许放行");
    });
  });

  check("A2", "mediaReady=true 但没缩略图时也不给地址", () => {
    withBridge(() => {
      eq(table.thumbUrl({ id: "m3", hasThumb: false, thumb: "x.jpg" }, true), null, "hasThumb=false 不给地址");
      eq(table.thumbUrl({ id: "m4", hasThumb: true, thumb: "" }, true), null, "thumb 为空串不给地址");
    });
  });

  check("A2", "mediaReady=true 且有桥时才给出 wb-media:// 地址", () => {
    withBridge(() => {
      const url = table.thumbUrl(ready, true);
      ok(typeof url === "string" && url.indexOf("wb-media://") === 0,
        "桥就绪时须返回 wb-media:// 地址，实得 " + JSON.stringify(url));
    });
  });

  check("A2", "mediaReady=true 但没有桥时回落 null（零破图）", () => {
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
    const prev = globalThis.window;
    delete globalThis.window;
    try {
      eq(table.thumbUrl(ready, true), null, "无桥必须回落图标占位，不许给死地址");
    } finally {
      if (hadWindow) globalThis.window = prev;
    }
  });

  check("A2", "闸在函数最前：源码里 !mediaReady 必须先于 hasThumb 判断", () => {
    const code = stripCommentsToCodeLines(readSource("src/pages/library/ListTable.tsx")).join(NLCH);
    const gateAt = code.indexOf("if (!mediaReady) return null");
    const thumbAt = code.indexOf("!row.hasThumb");
    ok(gateAt >= 0, "thumbUrl 里找不到 if (!mediaReady) return null —— 首屏 403 的闸被删了");
    ok(thumbAt >= 0, "thumbUrl 里找不到 hasThumb 判断，扫描域可能选错了函数");
    ok(gateAt < thumbAt, "mediaReady 闸不在 hasThumb 之前（闸位 " + gateAt + " vs " + thumbAt + "）—— 有分支能绕过它");
  });

}

function runSourceFilterUiChecks() {
  /* P1 交互修复的页面级锁：合集与来源分组必须双向互斥。
     normalizeSourceFilter 只在纯逻辑层保证「合集优先」，但页面里两个回调各自清对方那一半，
     才是真正让用户点得动的那一处。少任何一半，选了合集再点分组就会两个节点同时高亮而列表
     不动 —— 看着像卡死。这条锁盯的就是那两行 setState。 */
  check("A3", "LibraryPage 的 onGroup 必须清掉 collection（否则两个节点同时高亮）", () => {
    const code = stripCommentsToCodeLines(readSource("src/pages/LibraryPage.tsx")).join(NLCH);
    const at = code.indexOf("onGroup={(next) => {");
    ok(at >= 0, "LibraryPage 里找不到 onGroup={(next) => { —— 回调形状变了，扫描域要重找");
    const seg = code.slice(at, at + 400);
    const clearAt = seg.indexOf('setCollection("")');
    const setAt = seg.indexOf("setGroup(next)");
    ok(clearAt >= 0, "onGroup 里没有 setCollection 清空 —— 选了合集再点分组，collection 清不掉，看着像卡死");
    ok(setAt >= 0, "onGroup 里没有 setGroup(next) —— 分组根本没生效");
    ok(clearAt < setAt, "onGroup 里 setCollection 不在 setGroup 之前（" + clearAt + " vs " + setAt + "）");
  });

  check("A3", "LibraryPage 的 onCollection 必须清掉 group（反向同理）", () => {
    const code = stripCommentsToCodeLines(readSource("src/pages/LibraryPage.tsx")).join(NLCH);
    const at = code.indexOf("onCollection={(next) => {");
    ok(at >= 0, "LibraryPage 里找不到 onCollection={(next) => { —— 回调形状变了，扫描域要重找");
    const seg = code.slice(at, at + 400);
    const clearAt = seg.indexOf('setGroup("")');
    const setAt = seg.indexOf("setCollection(next)");
    ok(clearAt >= 0, "onCollection 里没有 setGroup 清空 —— 只清合集那一半，反方向会残留");
    ok(setAt >= 0, "onCollection 里没有 setCollection(next)");
    ok(clearAt < setAt, "onCollection 里 setGroup 不在 setCollection 之前（" + clearAt + " vs " + setAt + "）");
  });
}

/* ===================================================================== *
 * B. 16 条 RPC 消费锁
 * ===================================================================== */
function scanRpcUsage() {
  const files = listSourceFiles("src", /\.(ts|tsx)$/)
    .filter((file) => !relOf(file).startsWith("src/i18n/"))
    .map((file) => ({ rel: relOf(file), code: stripCommentsToCodeLines(fs.readFileSync(file, "utf8")).join(NLCH) }));
  const result = {};
  for (const method of REQUIRED_RPC) {
    const needle = '"' + method + '"';
    const hits = [];
    for (const file of files) {
      let count = 0;
      let index = file.code.indexOf(needle);
      while (index >= 0) {
        count += 1;
        index = file.code.indexOf(needle, index + needle.length);
      }
      if (count > 0) hits.push({ file: file.rel, count });
    }
    result[method] = { total: hits.reduce((sum, hit) => sum + hit.count, 0), files: hits };
  }
  return result;
}

function runRpcChecks() {
  const scan = scanRpcUsage();
  for (const method of REQUIRED_RPC) {
    check("B", "RPC 消费锁 " + method, () => {
      const entry = scan[method];
      ok(entry && entry.total > 0, method + " 在 desktop/src/** 里零调用点（排除 i18n 与注释）");
      return { ok: true, detail: "calls=" + entry.total + " files=" + entry.files.map((hit) => hit.file).join(",") };
    });
  }
}

/* ===================================================================== *
 * C. 假控件清除锁
 * ===================================================================== */
function runFakeControlChecks() {
  const files = [path.join(desktop, "src/pages/MergePage.tsx")]
    .concat(listSourceFiles("src/pages/merge", /\.(ts|tsx)$/))
    .filter((file) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
  ok(files.length > 0, "找不到 MergePage.tsx —— 假控件锁无法定位扫描域");
  const scanned = files.map((file) => ({
    rel: relOf(file),
    lines: stripCommentsToCodeLines(fs.readFileSync(file, "utf8")),
  }));
  for (const token of FAKE_CONTROL_TOKENS) {
    check("C", "假控件清除锁 " + token, () => {
      const hits = [];
      for (const file of scanned) {
        file.lines.forEach((line, index) => {
          if (line.includes(token)) hits.push(file.rel + ":" + (index + 1));
        });
      }
      ok(hits.length === 0, token + " 仍残留在代码行：" + hits.join(", "));
      return { ok: true, detail: "scanned " + scanned.length + " files" };
    });
  }
}

/* ===================================================================== *
 * D. CSP 锁
 * ===================================================================== */
function runCspChecks() {
  const html = readSource("index.html");
  check("D", "CSP img-src 带 wb-media:（否则缩略图整片破图）", () => {
    ok(/img-src[^;]*wb-media:/.test(html), "index.html 的 img-src 没有 wb-media:");
    ok(/img-src\s+'self'\s+data:\s+https:\s+wb-media:;/.test(html),
      "img-src 必须逐字为 \"'self' data: https: wb-media:\"，实际："
        + (/img-src[^;]*/.exec(html) || ["<缺失>"])[0]);
    return { ok: true, detail: "wb-media: present" };
  });
  check("D", "CSP connect-src 仍是 'none'，script-src 仍是 'self'", () => {
    ok(/connect-src\s+'none'/.test(html), "connect-src 'none' 被改动了");
    ok(/script-src\s+'self'/.test(html), "script-src 'self' 被改动了");
    return { ok: true, detail: "connect-src/script-src intact" };
  });
}

/* ===================================================================== *
 * E. 契约锁
 * ===================================================================== */
function rpcBlock(codeLines, key) {
  const needle = '"' + key + '":';
  const start = codeLines.findIndex((line) => line.includes(needle));
  if (start < 0) return null;
  const block = [];
  let depth = 0;
  let opened = false;
  for (let i = start; i < codeLines.length; i += 1) {
    const line = codeLines[i];
    block.push(line);
    for (const ch of line) {
      if (ch === "{") {
        depth += 1;
        opened = true;
      } else if (ch === "}") {
        depth -= 1;
      }
    }
    if (opened && depth <= 0) break;
  }
  return block.join(NLCH);
}

function runContractChecks() {
  const codeLines = stripCommentsToCodeLines(readSource("shared/ipc-contract.ts"));
  for (const key of ["merge.reveal_output", "fs.media", "fs.reveal"]) {
    check("E", "ipc-contract 声明 " + key, () => {
      const block = rpcBlock(codeLines, key);
      ok(block !== null, key + " 不在 WbRpcMethodMap 里");
      ok(block.includes("params"), key + " 缺 params 字段");
      ok(block.includes("result"), key + " 缺 result 字段");
      return { ok: true, detail: "params + result present" };
    });
  }
  check("E", "merge.reveal_output 只收 merge_id，绝不收 path", () => {
    const block = rpcBlock(codeLines, "merge.reveal_output");
    ok(block !== null, "merge.reveal_output 缺失");
    ok(/merge_id\?*\s*:\s*string/.test(block), "params 里必须有 merge_id: string");
    ok(!/\bpath\s*:/.test(block.split("result")[0]), "params 里不许出现 path（只认 merge_id）");
    return { ok: true, detail: "merge_id only" };
  });
  check("E", "fs.media / fs.reveal 的 result 带 path", () => {
    for (const key of ["fs.media", "fs.reveal"]) {
      const block = rpcBlock(codeLines, key);
      ok(block !== null, key + " 缺失");
      ok(/path\s*:\s*string/.test(block), key + " 的 result 必须含 path: string");
    }
    return { ok: true, detail: "path in result" };
  });
}

/* ===================================================================== *
 * F. 静态契约（本批改动文件）
 * ===================================================================== */
function runStaticChecks() {
  const cjkRe = new RegExp("[\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]");
  const colorRe = new RegExp(
    "(?<![0-9A-Za-z_-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\\b"
      + "|\\b(?:rgba?|hsla?)\\s*\\(",
  );
  const targets = BATCH3_FILES.filter((relative) => exists(relative));
  ok(targets.length > 0, "批次 3 的改动文件一个都不在磁盘上 —— 静态契约无从扫描");

  for (const relative of targets) {
    check("F", relative + " 非注释代码行零裸中文", () => {
      const codeLines = stripCommentsToCodeLines(readSource(relative));
      const hits = [];
      codeLines.forEach((line, index) => {
        if (cjkRe.test(line)) hits.push(index + 1);
      });
      ok(hits.length === 0, "中文出现在代码行（文案必须走 i18n）：" + hits.join(", "));
      return { ok: true, detail: "scanned " + codeLines.length + " lines" };
    });

    check("F", relative + " 非注释代码行零硬编码颜色", () => {
      const codeLines = stripCommentsToCodeLines(readSource(relative));
      const hits = [];
      codeLines.forEach((line, index) => {
        if (colorRe.test(line)) hits.push(index + 1);
      });
      ok(hits.length === 0, "颜色字面量出现在代码行（必须用 tokens.css 语义变量）：" + hits.join(", "));
      return { ok: true, detail: "scanned " + codeLines.length + " lines" };
    });

    check("F", relative + " 零原生 <select>", () => {
      const codeLines = stripCommentsToCodeLines(readSource(relative));
      const hits = [];
      codeLines.forEach((line, index) => {
        if (/<select[\s>]/.test(line)) hits.push(index + 1);
      });
      ok(hits.length === 0, "出现原生 <select>（必须用 ui/Select）：" + hits.join(", "));
      return { ok: true, detail: "no native select" };
    });

    check("F", relative + " 零反斜杠拼路径 / 零 process.platform", () => {
      const codeLines = stripCommentsToCodeLines(readSource(relative));
      const hits = [];
      codeLines.forEach((line, index) => {
        if (line.includes(".split('" + BS + "')") || line.includes('.split("' + BS + '")')) hits.push(index + 1 + ": split");
        if (line.includes("+ '" + BS + "'") || line.includes('+ "' + BS + '"')) hits.push(index + 1 + ": concat");
        if (/\bprocess\.platform\b/.test(line)) hits.push(index + 1 + ": process.platform");
      });
      ok(hits.length === 0, "路径/平台写法违规：" + hits.join(", "));
      return { ok: true, detail: "no backslash/process.platform" };
    });

    check("F", relative + " 零 window.addEventListener（事件必须走 wbDesktop.onEvent）", () => {
      const codeLines = stripCommentsToCodeLines(readSource(relative));
      const hits = [];
      codeLines.forEach((line, index) => {
        if (line.includes("window.addEventListener")) hits.push(index + 1);
      });
      ok(hits.length === 0,
        "出现 window.addEventListener（批次 3 的事件必须走 window.wbDesktop?.onEvent）：" + hits.join(", "));
      return { ok: true, detail: "no window.addEventListener" };
    });
  }
}

/* ===================================================================== *
 * F1. 零原生 <select> 目录级锁（P0-1 的牙）
 * ===================================================================== *
 * 为什么单独一组：F 组只扫 BATCH3_FILES 那八个文件，而 P0-1 的违规点
 * 住在 src/pages/library/FacetsBar.tsx —— 不在那八个里面，所以 F 组的
 * 「零原生 <select>」当时是全绿，缺陷照样在。扫描域必须按**目录**给，
 * 这样以后任何人往 merge/ 或 library/ 里新加一个文件也自动进锁。
 *
 * 反验方法：往 src/pages/library/ 里临时写一个含 <select> 的文件，
 * 这条必红；删掉后必绿。
 */
const SELECT_LOCK_ROOTS = ["src/pages/merge", "src/pages/library"];
const SELECT_LOCK_FILES = ["src/pages/MergePage.tsx", "src/pages/LibraryPage.tsx"];

function runSelectLock() {
  const files = [];
  for (const rootRelative of SELECT_LOCK_ROOTS) {
    for (const file of listSourceFiles(rootRelative, /\.(ts|tsx)$/)) files.push(relOf(file));
  }
  for (const relative of SELECT_LOCK_FILES) {
    if (exists(relative)) files.push(relative);
  }
  check("F", "零原生 <select> 锁覆盖 merge/ 与 library/ 目录（P0-1 的扫描域）", () => {
    ok(files.length >= 2,
      "扫描域为空或过窄（只找到 " + files.length + " 个文件）—— 目录级锁退化成恒真：" + files.join(", "));
    const hasFacetsBar = files.some((relative) => relative.endsWith("library/FacetsBar.tsx"));
    ok(hasFacetsBar,
      "扫描域里没有 library/FacetsBar.tsx —— 那正是 P0-1 违规点所在的文件，锁必须覆盖它：" + files.join(", "));
    return { ok: true, detail: "scanned " + files.length + " files" };
  });

  for (const relative of files) {
    check("F", relative + " 零原生 <select>（目录级锁）", () => {
      const codeLines = stripCommentsToCodeLines(readSource(relative));
      const hits = [];
      codeLines.forEach((line, index) => {
        if (/<select[\s>]/.test(line)) hits.push(index + 1);
      });
      ok(hits.length === 0,
        "出现原生 <select>（必须用 components/ui/Select，Radix 的 triggerTestId 才是 E2E 的钩子）："
          + hits.join(", "));
      return { ok: true, detail: "no native select" };
    });
  }
}

/* ===================================================================== *
 * F2. 事件与文案铁律（全 src 扫，队长三条铁律之一）
 * ===================================================================== */
const FORBIDDEN_DOM_EVENTS = ["job.finished", "job.created", "job.updated", "library.changed", "media.proxy.status"];

function runEventLocks() {
  const files = listSourceFiles("src", /\.(ts|tsx)$/).map((file) => ({
    rel: relOf(file),
    lines: stripCommentsToCodeLines(fs.readFileSync(file, "utf8")),
  }));
  for (const eventName of FORBIDDEN_DOM_EVENTS) {
    check("F", "事件铁律 " + eventName + " 只走 wbDesktop.onEvent，不走 DOM 监听", () => {
      const hits = [];
      for (const file of files) {
        file.lines.forEach((line, index) => {
          if (!line.includes("addEventListener")) return;
          const window = file.lines.slice(index, index + 3).join(" ");
          if (window.includes(eventName)) hits.push(file.rel + ":" + (index + 1));
        });
      }
      ok(hits.length === 0, eventName + " 仍挂在 window.addEventListener 上：" + hits.join(", "));
      return { ok: true, detail: "scanned " + files.length + " files" };
    });
  }
  check("F", "wbDesktop.onEvent 确实是订阅入口（至少一处消费）", () => {
    const hits = [];
    for (const file of files) {
      file.lines.forEach((line, index) => {
        if (line.includes("onEvent")) hits.push(file.rel + ":" + (index + 1));
      });
    }
    ok(hits.length > 0, "src 里找不到任何 onEvent 订阅点");
    return { ok: true, detail: "onEvent hits=" + hits.length };
  });
}

/* ===================================================================== *
 * G. T2 交付形状锁（样式）
 * ===================================================================== */
function runShapeChecks() {
  const styleFiles = listSourceFiles("src/styles", /\.css$/).map((file) => ({
    rel: relOf(file),
    text: fs.readFileSync(file, "utf8"),
  }));
  ok(styleFiles.length > 0, "src/styles 下没有 CSS 文件");

  // 判据只盯**行内表单字段标签**（.wb-field__label 与 .wb-check 这类和控件同排的标签）：
  // 它们一旦允许换行，标签会把控件挤到下一行或把表格列撑爆。整块式小标题
  // （.wb-pending__label / .wb-export__label 那种独占一行的）不在这条规则里 ——
  // 把「所有 __label」都算进来会把既有正确写法判红，判据就成了噪声。
  check("G", "行内表单标签带 white-space: nowrap（标签不许被挤断行）", () => {
    const offenders = [];
    let found = 0;
    for (const file of styleFiles) {
      for (const block of file.text.split("}")) {
        const braceIndex = block.indexOf("{");
        if (braceIndex < 0) continue;
        const selector = block.slice(0, braceIndex);
        const body = block.slice(braceIndex + 1);
        // 只认 .wb-field__label（与控件同排的表单标签）。.wb-check / .wb-check-group
        // 是复选框行与容器，换行本来就是合法布局，它们的形状由下面那条结构锁管。
        const isInlineLabel = /\.wb-field__label\b/.test(selector);
        if (!isInlineLabel) continue;
        if (/white-space\s*:\s*nowrap/.test(body)) found += 1;
        else if (/flex/.test(body)) offenders.push(file.rel + " :: " + selector.trim().slice(0, 80));
      }
    }
    ok(found > 0, "样式里没有任何 .wb-field__label / .wb-check 规则声明 white-space: nowrap");
    ok(offenders.length === 0, "这些行内标签规则缺 nowrap：" + offenders.join(" | "));
    return { ok: true, detail: "nowrap rules=" + found };
  });

  check("G", "wb-check 复选框定义在场且框在左（无 row-reverse 反向结构）", () => {
    const joined = styleFiles.map((file) => file.text).join(NLCH);
    ok(/\.wb-check\b/.test(joined), ".wb-check 类在样式里没有定义");
    const reverse = /\.wb-check[^{]*\{[^}]*row-reverse/.test(joined);
    ok(reverse === false, ".wb-check 出现 flex-direction: row-reverse —— 复选框会被推到文字后面");
    return { ok: true, detail: "wb-check defined" };
  });

  check("G", "批次 3 新增类名在 styles/** 里有定义（库页与合并页主容器）", () => {
    const joined = styleFiles.map((file) => file.text).join(NLCH);
    const required = ["wb-library", "wb-merge"];
    const missing = required.filter((name) => !joined.includes("." + name));
    ok(missing.length === 0, "样式里缺少：" + missing.join(", "));
    return { ok: true, detail: "containers defined" };
  });
}

/* ===================================================================== *
 * H. i18n 文案锁（队长铁律：占位符不许留残骸）
 * ===================================================================== */
function parseFlatDictionary(source) {
  const map = new Map();
  const re = /^\s*(?:"([^"]+)"|([A-Za-z_$][\w$]*))\s*:\s*"((?:[^"\\]|\\.)*)"/gm;
  let match = re.exec(source);
  while (match !== null) {
    const key = match[1] || match[2];
    map.set(key, match[3]);
    match = re.exec(source);
  }
  return map;
}

function placeholdersOf(value) {
  const names = [];
  const re = /\{(\w+)\}/g;
  let match = re.exec(value);
  while (match !== null) {
    names.push(match[1]);
    match = re.exec(value);
  }
  return names.sort();
}

const PLACEHOLDER_WHITELIST = [
  "count", "total", "id", "name", "n", "index", "page", "pages", "path",
  "seconds", "bytes", "from", "to", "size", "stage", "mode", "limit", "offset",
];

function runI18nChecks() {
  const zhSource = readSource("src/i18n/zh-CN.ts");
  const zh = parseFlatDictionary(zhSource);
  ok(zh.size > 0, "zh-CN.ts 里一个键都解析不出来 —— 字典形状变了，先修扫描器");

  const en = new Map();
  for (const relative of ["src/i18n/en-US-pages.ts", "src/i18n/en-US-shell.ts", "src/i18n/en-US-phase3.ts", "src/i18n/en-US.ts"]) {
    if (!exists(relative)) continue;
    for (const [key, value] of parseFlatDictionary(readSource(relative))) {
      if (!en.has(key)) en.set(key, value);
    }
  }
  ok(en.size > 0, "en-US 侧一个键都解析不出来");

  check("H", "zh/en 占位符集合逐键相等（一边漏了就是另一种语言的残骸）", () => {
    const mismatched = [];
    for (const [key, value] of zh) {
      const zhNames = placeholdersOf(value);
      if (zhNames.length === 0) continue;
      if (!en.has(key)) {
        mismatched.push(key + " :: en 缺这条键");
        continue;
      }
      const enNames = placeholdersOf(en.get(key));
      if (JSON.stringify(zhNames) !== JSON.stringify(enNames)) {
        mismatched.push(key + " :: zh=" + JSON.stringify(zhNames) + " en=" + JSON.stringify(enNames));
      }
    }
    ok(mismatched.length === 0, "占位符不对齐：" + mismatched.slice(0, 12).join(" | "));
    return { ok: true, detail: "zh keys=" + zh.size + " en keys=" + en.size };
  });

  check("H", "所有文案的花括号成对，无 {{x}} 转义残骸", () => {
    const broken = [];
    for (const [key, value] of zh) {
      const opens = (value.match(/\{/g) || []).length;
      const closes = (value.match(/\}/g) || []).length;
      if (opens !== closes) broken.push(key + " :: 花括号不配对");
      if (/\{\{|\}\}/.test(value)) broken.push(key + " :: 双花括号残骸");
    }
    ok(broken.length === 0, "文案残骸：" + broken.slice(0, 12).join(" | "));
    return { ok: true, detail: "balanced" };
  });

  check("H", "占位符变量名都是合法标识符（拼错成 {co unt} 这类会渲染成原文）", () => {
    const bad = [];
    for (const [key, value] of zh) {
      for (const name of placeholdersOf(value)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) bad.push(key + " :: {" + name + "}");
      }
    }
    ok(bad.length === 0, "非法占位符名：" + bad.slice(0, 12).join(" | "));
    return { ok: true, detail: "identifiers ok" };
  });

  check("H", "带占位符的键在 src 里真的传了对应 vars（否则渲染出 {count} 残骸）", () => {
    const src = listSourceFiles("src", /\.(ts|tsx)$/)
      .filter((file) => !relOf(file).startsWith("src/i18n/"))
      .map((file) => stripCommentsToCodeLines(fs.readFileSync(file, "utf8")).join(NLCH))
      .join(NLCH);
    const missing = [];
    for (const [key, value] of zh) {
      if (!/^(merge|library)\./.test(key)) continue;
      const names = placeholdersOf(value);
      if (names.length === 0) continue;
      const quoted = '"' + key + '"';
      if (!src.includes(quoted)) {
        missing.push(key + " :: 没有任何调用点");
        continue;
      }
      // 调用点可能写成 t(cond ? "a.done" : "b.done", { count }) —— 键与 vars 之间隔着
      // 三元表达式，所以取键之后的窗口找 vars，不用「键后紧跟 , {」那种死板正则。
      // 键与 vars 之间可能隔着三元表达式（t(cond ? "a.done" : "b.done", { count })），
      // 也可能用简写属性（{ count } 而不是 { count: n }），所以取键之后 400 字符窗口里
      // 逐个 { ... } 片段找变量名，两种写法都算传了值。
      const nameRe = (name) => new RegExp("(^|[,{\\s])" + name + "\\s*(?=[:,}\\s])");
      let index = src.indexOf(quoted);
      let wired = false;
      while (index >= 0 && !wired) {
        const windowText = src.slice(index, index + 400);
        const re = /\{[^{}]*\}/g;
        let match = re.exec(windowText);
        while (match !== null) {
          if (names.every((name) => nameRe(name).test(match[0]))) {
            wired = true;
            break;
          }
          match = re.exec(windowText);
        }
        index = src.indexOf(quoted, index + quoted.length);
      }
      if (!wired) missing.push(key + " :: 调用时没传 vars " + JSON.stringify(names));
    }
    ok(missing.length === 0, "带占位符却没人传值：" + missing.slice(0, 12).join(" | "));
    return { ok: true, detail: "vars wired" };
  });
}

/* ===================================================================== *
 * main
 * ===================================================================== */
async function loadLogic(alias, relative) {
  if (!exists(relative)) {
    check("A", relative + " 已落地（vite 可打包成 ESM）", () => {
      ok(false, relative + " 不在磁盘上 —— 批次 3 的纯逻辑模块还没落地，A 组无法执行");
    });
    return null;
  }
  try {
    const href = await bundleModule(alias, "../../" + relative);
    const namespace = (await import(href))[alias];
    ok(namespace !== undefined, "打包产物没有导出 " + alias + " 命名空间");
    return namespace;
  } catch (err) {
    check("A", relative + " 已落地（vite 可打包成 ESM）", () => {
      ok(false, "打包失败：" + String(err && err.message ? err.message : err));
    });
    return null;
  }
}

async function main() {
  let exitCode = 0;
  try {
    const mergeLogic = await loadLogic("mergeLogic", "src/pages/merge-logic.ts");
    if (mergeLogic) runMergeLogicChecks(mergeLogic);

    const libraryLogic = await loadLogic("libraryLogic", "src/pages/library-logic.ts");
    if (libraryLogic) runLibraryLogicChecks(libraryLogic);

    await runThumbUrlChecks();
    runSourceFilterUiChecks();

    runRpcChecks();
    runFakeControlChecks();
    runCspChecks();
    runContractChecks();
    runStaticChecks();
    runSelectLock();
    runEventLocks();
    runShapeChecks();
    runI18nChecks();
  } catch (err) {
    exitCode = 2;
    checks.push({
      group: "ENV",
      name: "harness",
      pass: false,
      detail: String(err && err.stack ? err.stack : err),
    });
  } finally {
    fs.rmSync(path.join(here, ".out"), { recursive: true, force: true });
  }

  const failed = checks.filter((entry) => !entry.pass);
  if (exitCode === 0) exitCode = failed.length === 0 ? 0 : 1;

  fs.mkdirSync(evidenceDir, { recursive: true });
  const reportPath = path.join(evidenceDir, "unit-checks.json");
  fs.writeFileSync(reportPath, JSON.stringify({
    generated_at: new Date().toISOString(),
    verdict: exitCode === 0 ? "PASS" : exitCode === 1 ? "FAIL" : "ENV_FAIL",
    exit_code: exitCode,
    total: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
  }, null, 2), "utf8");

  const passed = checks.length - failed.length;
  console.log("ok=" + passed + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) {
    console.log("[red] " + entry.group + " :: " + entry.name + (entry.detail ? " -> " + entry.detail : ""));
  }
  console.log("[parity-b3] VERDICT " + (exitCode === 0 ? "PASS" : exitCode === 1 ? "FAIL" : "ENV_FAIL")
    + " -> " + reportPath);
  process.exitCode = exitCode;
}

main().catch((err) => {
  console.error("[parity-b3] harness crashed:", err);
  process.exitCode = 2;
});
