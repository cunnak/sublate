/**
 * e2e/m5/run.mjs —— M5 专业剪辑核心真窗 E2E（真 Electron + playwright-core _electron）。
 * ---------------------------------------------------------------------------
 * 唯一写者：qa-e2e-parity-implementer-m2。只落 e2e/m5/**、tests/evidence/M5/**、
 * docs/screenshots/desktop-pro-m5/**，绝不改产品源码。
 *
 * 六组场景（M5-4）：
 *   A 时间轴：Proxy 4px 缓存色条就绪变绿、Alt+wheel 指针锚定 <=1px、Shift+Z 适配、
 *     时间码直输、J K L 飞梭与 I O 入出点
 *   B 历史栈：多步真实入出点操作 -> 中文条目+时间戳 -> 点击中间节点跨步回退 -> 前进恢复
 *   C 崩溃恢复：预置 dirty:true 的 session-recovery.json -> 首屏恢复卡 -> 一键恢复清 dirty
 *     -> 再验丢弃草稿分支
 *   F7 字幕编辑历史：右键字幕行插入 -> 历史面板中文条目 -> Ctrl+Z 撤销 / Ctrl+Shift+Z 重做
 *   D 导出队列：真实 RPC 构造 1.5x 空间不足拦截 + HWENC_SESSION_LIMIT 失败 ->
 *     行内两个软解按钮 -> retry_software 后 force_software=true ->
 *     真实 build_args(force_software=True) 产出可被 ffprobe 读取的 libx264 文件
 *   E 底栏：real system.hardware.summary 编码器徽章 / CUDA / 磁盘 -> 点徽章开诊断弹层
 *   F 三皮肤 studio/ark/exhibition x 1280x800 / 1100x720 六截图 + 1100 顶栏 6 Tab 零省略（D17.1）
 *
 * 隔离：配置复制到 %TEMP% 并只改写 storage 段；真实四份配置启动前/退出后逐字 sha256 比对。
 * 退出码：0 = PASS；1 = 有红；2 = 无法起窗 / 产品阻塞（BLOCKED）。
 */
import { _electron as electron } from "playwright-core";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const outDir = path.resolve(repo, "docs", "screenshots", "desktop-pro-m5");
const evidenceDir = path.resolve(desktop, "tests", "evidence", "M5");
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const ELECTRON_VERSION_FILE = path.join(desktop, "node_modules", "electron", "package.json");
const PYTHON_EXE =
  process.env.WB_PYTHON_EXE || "<VENV>\\Scripts\\python.exe";

const SKINS = ["studio", "ark", "exhibition"];
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 1100, height: 720 },
];
const PROJECT_ID = "pj_m5_e2e";
const PROJECT_TITLE = "M5 E2E 专业剪辑项目";
const RECOVERY_TITLE = "M5 E2E 崩溃恢复项目";

const REAL_CONFIGS = [
  { label: ".bili-scribe/config.yaml", file: path.join(os.homedir(), ".bili-scribe", "config.yaml") },
  { label: ".bili-scribe/workbench.json", file: path.join(os.homedir(), ".bili-scribe", "workbench.json") },
  { label: ".video-workbench/config.yaml", file: path.join(os.homedir(), ".video-workbench", "config.yaml") },
  { label: ".video-workbench/workbench.json", file: path.join(os.homedir(), ".video-workbench", "workbench.json") },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (value) => Number(Number(value).toFixed(2));
const norm = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = {
  launch: null,
  recovery: null,
  proxy: null,
  timeline: null,
  history: null,
  subtitleHistory: null,
  exportQueue: null,
  hardware: null,
  matrix: [],
};

function check(group, name, pass, detail) {
  checks.push({ group, name, pass: Boolean(pass), detail });
  console.log(
    (pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + " :: " +
      JSON.stringify(detail === undefined ? null : detail),
  );
  return Boolean(pass);
}

function block(group, title, evidence) {
  blocked.push({ group, title, evidence });
  console.log("[BLOCKED] " + group + " :: " + title + " :: " + JSON.stringify(evidence));
}

function sha256(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (error) {
    return "unreadable:" + String(error && error.code ? error.code : error);
  }
}

function pngSize(file) {
  const bytes = fs.readFileSync(file);
  if (bytes.toString("ascii", 1, 4) !== "PNG") throw new Error("not a PNG: " + file);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.length };
}

async function shot(page, name) {
  const file = path.join(outDir, name);
  await page.screenshot({ path: file, animations: "disabled" });
  const info = pngSize(file);
  screenshots.push({ name, file: path.relative(repo, file).split(path.sep).join("/"), ...info });
  console.log("[shot] " + name + " " + info.width + "x" + info.height + " " + info.bytes + "B");
  return info;
}

/**
 * 把真实配置复制到 %TEMP% 并只改写 storage 段；断言副本不再出现真实 home 路径。
 */
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-m5-" + tag + "-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export", "logs"]) {
    fs.mkdirSync(path.join(storage, child), { recursive: true });
  }
  const asPosix = (value) => value.replace(/\\/g, "/");
  const quote = (value) => '"' + value + '"';
  const paths = {
    db_path: asPosix(path.join(storage, "bili-scribe.db")),
    key_path: asPosix(path.join(storage, "key.bin")),
    media_root: asPosix(path.join(storage, "media")),
    cache_root: asPosix(path.join(storage, "cache")),
    models_root: asPosix(path.join(storage, "models")),
    ffmpeg_dir: asPosix(path.join(storage, "bin")),
    export_dir: asPosix(path.join(storage, "export")),
  };
  const realYaml = fs.readFileSync(path.join(os.homedir(), ".video-workbench", "config.yaml"), "utf8");
  const yamlBlock =
    "storage:\n" + Object.keys(paths).map((key) => "  " + key + ": " + quote(paths[key]) + "\n").join("");
  const isolatedYaml = realYaml.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, yamlBlock);
  if (isolatedYaml === realYaml) throw new Error("config.yaml storage block was not rewritten");
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(configPath, isolatedYaml, "utf8");
  const scrub = (text) => text.split(asPosix(dir)).join("<ISO>").split(dir).join("<ISO>");
  if (scrub(isolatedYaml).includes(os.homedir())) {
    throw new Error("isolated config still points at the real home directory");
  }
  return { dir, configPath, storage };
}

/** 生成 8 秒 640x360 H.264 + AAC 的真实源视频。 */
function makeSourceMedia(isolated) {
  const root = path.join(isolated.dir, "fixture", "project");
  fs.mkdirSync(root, { recursive: true });
  const source = path.join(root, "m5-source.mp4");
  const result = spawnSync(
    "ffmpeg",
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=0x202a36:s=640x360:d=8:r=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=8",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "128k", "-shortest",
      source,
    ],
    { encoding: "utf8", timeout: 120000 },
  );
  if (result.status !== 0 || !fs.existsSync(source) || fs.statSync(source).size <= 0) {
    throw new Error("ffmpeg source generation failed: " + (result.stderr || result.stdout || "no output"));
  }
  return { root, source, bytes: fs.statSync(source).size };
}

/** 调用同目录 seed_fixture.py，用产品自己的 WorkbenchService + repo 写真实项目。 */
function seedDatabase(isolated, media) {
  const scriptPath = path.join(here, "seed_fixture.py");
  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONPATH: repo,
    WB_CONFIG: isolated.configPath,
    M5_PROJECT_ID: PROJECT_ID,
    M5_PROJECT_TITLE: PROJECT_TITLE,
    M5_SOURCE: media.source,
    M5_ROOT: media.root,
  };
  const result = spawnSync(PYTHON_EXE, ["-u", scriptPath], {
    cwd: repo,
    env,
    encoding: "utf8",
    timeout: 180000,
  });
  if (result.status !== 0) {
    throw new Error("seed failed: " + (result.stderr || result.stdout || "no output"));
  }
  const line = String(result.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
  return JSON.parse(line);
}

function prewriteRecovery(isolated, stage = "subtitle", clipDraftCount = 0) {
  const recoveryDir = path.join(isolated.storage, "recovery");
  fs.mkdirSync(recoveryDir, { recursive: true });
  const savedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const snapshot = {
    schema_version: 1,
    project_id: PROJECT_ID,
    project_title: RECOVERY_TITLE,
    stage,
    playhead_sec: 5.5,
    in_point_sec: 1.25,
    out_point_sec: 6.5,
    subtitle_draft: "E2E 恢复草稿",
    clip_draft: { projectId: PROJECT_ID, count: Math.max(0, Math.trunc(clipDraftCount)), updatedAt: Date.now() - 5000 },
    history: [
      { id: "recover-1", label: "设入点", summary: "00:01.250 -> --:--.---", scope: "timeline", timestamp: Date.now() - 3000 },
      { id: "recover-2", label: "设出点", summary: "00:01.250 -> 00:06.500", scope: "timeline", timestamp: Date.now() - 2000 },
    ],
    layout: {},
    dirty: true,
    saved_at: savedAt,
  };
  const envelope = { dirty: true, snapshot, saved_at: savedAt };
  const file = path.join(recoveryDir, "session-recovery.json");
  fs.writeFileSync(file, JSON.stringify(envelope, null, 2), "utf8");
  return { file, envelope };
}

/**
 * D 组真实软解夹具：首次调用按产品同一条 WBError 归因链注入 HWENC 失败，
 * 第二次调用用产品自己的 build_args(force_software=True) 真正跑 ffmpeg。
 * 本机 NVENC 探测可用，无法制造真实 GPU 会话耗尽，因此首跑失败是受控注入；
 * 第二次产出是真实的 libx264 文件（ffprobe 可读），不是只验 fake args。
 */
function makeExportFallbackHarness(isolated, media) {
  const dir = path.join(isolated.dir, "fixtures");
  fs.mkdirSync(dir, { recursive: true });
  const wrapper = path.join(dir, "m5-export-fallback.py");
  const marker = path.join(dir, "m5-export-first-run.marker");
  const argsLog = path.join(dir, "m5-export-libx264-argv.json");
  const output = path.join(isolated.storage, "export", "hwenc-software.mp4");
  fs.rmSync(marker, { force: true });
  fs.rmSync(argsLog, { force: true });
  fs.rmSync(output, { force: true });
  const script = [
    "# -*- coding: utf-8 -*-",
    "import json",
    "import os",
    "import subprocess",
    "import sys",
    "from pathlib import Path",
    "sys.path.insert(0, os.getcwd())",
    "from video_workbench.core.exporter import build_args",
    "",
    "source, output, marker, args_log = sys.argv[1:5]",
    "if not Path(marker).exists():",
    "    Path(marker).write_text('failed-once', encoding='utf-8')",
    "    print('h264_nvenc no capable devices', file=sys.stderr)",
    "    raise SystemExit(1)",
    "cmd = build_args('ffmpeg', src=source, dest=output, start_ms=0, end_ms=1000, mode='precise', encoder='h264_nvenc', force_software=True)",
    "Path(args_log).write_text(json.dumps(cmd, ensure_ascii=False), encoding='utf-8')",
    "proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)",
    "if proc.returncode != 0:",
    "    print((proc.stderr or '')[-2000:], file=sys.stderr)",
    "    raise SystemExit(proc.returncode)",
  ].join("\n") + "\n";
  fs.writeFileSync(wrapper, script, "utf8");
  return { wrapper, marker, argsLog, output };
}

/** D 组 change_output / failed-retry 的进程内夹具：阻塞队列 + 参数探针。 */
function makeQueueInteractionFixtures(isolated) {
  const dir = path.join(isolated.dir, "fixtures");
  fs.mkdirSync(dir, { recursive: true });
  const blocker = path.join(dir, "m5-queue-blocker.py");
  const blockerScript = [
    "# -*- coding: utf-8 -*-",
    "import sys",
    "import time",
    "time.sleep(float(sys.argv[1] if len(sys.argv) > 1 else '8'))",
  ].join("\n") + "\n";
  fs.writeFileSync(blocker, blockerScript, "utf8");
  const paramProbe = path.join(dir, "m5-param-probe.py");
  const paramLog = path.join(dir, "m5-changed-params.json");
  fs.rmSync(paramLog, { force: true });
  const paramScript = [
    "# -*- coding: utf-8 -*-",
    "import json",
    "import sys",
    "from pathlib import Path",
    "Path(sys.argv[1]).write_text(json.dumps(sys.argv[1:], ensure_ascii=False), encoding='utf-8')",
  ].join("\n") + "\n";
  fs.writeFileSync(paramProbe, paramScript, "utf8");
  return {
    blocker,
    paramProbe,
    paramLog,
    originalOutput: path.join(isolated.storage, "export", "m5-change-original.mp4"),
    changedOutput: path.join(isolated.storage, "export", "m5-change-new.mp4"),
  };
}

function ffprobeInfo(file) {
  const result = spawnSync(
    process.env.WB_FFPROBE_EXE || "ffprobe",
    ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name", "-of", "json", file],
    { encoding: "utf8", timeout: 30000 },
  );
  let parsed = null;
  try {
    parsed = JSON.parse(String(result.stdout || "{}"));
  } catch {
    parsed = null;
  }
  const streams = parsed && Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((stream) => stream && stream.codec_type === "video");
  return {
    status: result.status,
    stderr: String(result.stderr || "").slice(0, 300),
    formatDuration: parsed && parsed.format ? parsed.format.duration : null,
    videoCodec: video ? video.codec_name : null,
    streams,
  };
}

async function waitQueueItem(page, title, terminalStatuses, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let latest = null;
  while (Date.now() < deadline) {
    const list = await rpc(page, "export.queue.list", {});
    const items = Array.isArray(list) ? list : [];
    latest = items.find((item) => item && item.title === title) || null;
    if (latest && terminalStatuses.includes(latest.status)) return latest;
    await delay(350);
  }
  return latest;
}

async function waitQueueMatch(page, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let latest = null;
  while (Date.now() < deadline) {
    const list = await rpc(page, "export.queue.list", {});
    const items = Array.isArray(list) ? list : [];
    latest = items.find((item) => item && predicate(item)) || null;
    if (latest) return latest;
    await delay(250);
  }
  return latest;
}

async function launchWorkbench(env, tag) {
  let app = null;
  let page = null;
  let launchError = null;
  let attempts = 0;
  for (let attempt = 1; attempt <= 2 && !app; attempt += 1) {
    attempts = attempt;
    try {
      app = await electron.launch({ executablePath: electronExe, args: [desktop], cwd: desktop, env, timeout: 180000 });
      console.log("[" + tag + "] app launched (attempt " + attempt + ")");
      page = await app.firstWindow({ timeout: 120000 });
      page.setDefaultTimeout(25000);
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push({ kind: "console", text: message.text() });
      });
      page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: error.message }));
    } catch (error) {
      launchError = String(error && error.message ? error.message : error);
      app = null;
      page = null;
      console.log("[" + tag + "] launch attempt " + attempt + " failed: " + launchError.split("\n")[0]);
      if (attempt < 2) await delay(2500);
    }
  }
  return { app, page, launchError, attempts };
}

async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  let snapshot = null;
  while (Date.now() < deadline) {
    snapshot = await page
      .evaluate(() => ({
        readyState: document.readyState,
        route: document.documentElement.dataset.route ?? null,
        hash: window.location.hash,
        rootChildren: document.getElementById("root") ? document.getElementById("root").children.length : null,
        workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
        stageTabs: document.querySelectorAll("[data-stage-tab]").length,
        skin: document.documentElement.dataset.skin ?? null,
        hasBridge: Boolean(window.wbDesktop),
      }))
      .catch(() => snapshot);
    if (snapshot && snapshot.workbenchNodes > 0) break;
    await delay(250);
  }
  await delay(600);
  return snapshot;
}

async function rpc(page, method, params) {
  return page.evaluate(
    ([name, payload]) => window.wbDesktop.rpc(name, payload),
    [method, params === undefined ? null : params],
  );
}

async function selectSkin(page, skin) {
  await page.click('[data-testid="theme-menu-trigger"]');
  await page.waitForSelector('[data-testid="theme-menu-content"]', { state: "visible", timeout: 8000 });
  await page.click('[data-testid="theme-menu-item-' + skin + '"]');
  await page.waitForFunction((expected) => document.documentElement.dataset.skin === expected, skin, { timeout: 8000 });
  await page.keyboard.press("Escape");
  await delay(320);
}

async function resizeWindow(app, page, width, height) {
  const info = await app.evaluate(
    ({ BrowserWindow }, size) => {
      const windows = BrowserWindow.getAllWindows();
      const main = windows[0];
      main.setContentSize(size.width, size.height);
      return { windowCount: windows.length, content: main.getContentSize(), id: main.id };
    },
    { width, height },
  );
  await delay(450);
  const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  return { requested: { width, height }, actual, ...info };
}

function measureTopbar(page) {
  return page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const box = (element) => {
      const rect = element.getBoundingClientRect();
      return {
        left: round(rect.left), right: round(rect.right), top: round(rect.top), bottom: round(rect.bottom),
        width: round(rect.width), height: round(rect.height),
        scrollWidth: element.scrollWidth, clientWidth: element.clientWidth,
      };
    };
    const topbar = document.querySelector('[data-testid="wb-topbar"]');
    const rail = document.querySelector('[data-testid="wb-stage-tabs"]');
    const project = document.querySelector('[data-testid="wb-project-trigger"]');
    const projectTitle = document.querySelector('.wb-project__title');
    const tabs = [...document.querySelectorAll("[data-stage-tab]")].map((element) => {
      const label = element.querySelector(".wb-stage-tab__label");
      return {
        key: element.getAttribute("data-stage-tab"),
        ...box(element),
        label: label
          ? (() => {
              const range = document.createRange();
              range.selectNodeContents(label);
              const textWidth = range.getBoundingClientRect().width;
              const boxWidth = label.getBoundingClientRect().width;
              return {
                text: (label.textContent || "").trim(),
                scrollWidth: label.scrollWidth,
                clientWidth: label.clientWidth,
                textWidth: round(textWidth),
                boxWidth: round(boxWidth),
                slack: round(boxWidth - textWidth),
              };
            })()
          : null,
      };
    });
    return {
      topbar: topbar ? box(topbar) : null,
      rail: rail ? box(rail) : null,
      project: project
        ? { ...box(project), title: projectTitle ? (projectTitle.textContent || "").trim() : "", titleWidth: projectTitle ? round(projectTitle.getBoundingClientRect().width) : null }
        : null,
      titlebarH: getComputedStyle(document.documentElement).getPropertyValue("--titlebar-h").trim(),
      tabs,
    };
  });
}

async function readTimeline(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-panel="timeline"]');
    const bar = document.querySelector('[data-testid="timeline-cache-bar"]');
    const track = document.querySelector('[data-testid="timeline-track"]');
    return {
      spp: Number(panel && panel.getAttribute("data-zoom-spp")),
      start: Number(panel && panel.getAttribute("data-zoom-start")),
      shuttle: Number(panel && panel.getAttribute("data-shuttle-rate")),
      cacheState: bar ? bar.getAttribute("data-state") : null,
      cacheHeight: bar ? getComputedStyle(bar).height : null,
      cacheColor: bar ? getComputedStyle(bar).backgroundColor : null,
      cacheSegments: bar
        ? [...bar.querySelectorAll('.wb-timeline__cachebar-seg')].map((segment) => ({
            state: segment.getAttribute("data-state"),
            color: getComputedStyle(segment).backgroundColor,
            width: Math.round(segment.getBoundingClientRect().width * 100) / 100,
          }))
        : [],
      io: (document.querySelector('[data-testid="timeline-io"]') || {}).textContent || "",
      playhead: (document.querySelector('[data-testid="timeline-playhead"]') || {}).textContent || "",
      aria: track ? Number(track.getAttribute("aria-valuenow")) : null,
      shuttleText: (document.querySelector('[data-testid="timeline-shuttle"]') || {}).textContent || "",
    };
  });
}

async function readClipDom(page) {
  return page.evaluate(() => {
    const track = document.querySelector('[data-testid="timeline-track"]');
    const splitRanges = (value) => String(value || "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => part.split("-").map((edge) => Number(edge.trim())));
    return {
      count: track ? Number(track.getAttribute("data-clip-count") || 0) : 0,
      ranges: splitRanges(track ? track.getAttribute("data-clip-ranges") : ""),
      candidateIds: String((track && track.getAttribute("data-candidate-ids")) || "").split(",").map((id) => id.trim()).filter(Boolean),
      exportJob: track ? track.getAttribute("data-export-job") : null,
    };
  });
}

/** 把界面上的 HH:MM:SS:FF（默认 30fps）换算成秒，用于恢复后的播放头断言。 */
function parseTimecodeSeconds(text) {
  const match = /^(\d{2}):(\d{2}):(\d{2}):(\d{2})$/.exec(String(text || "").trim());
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 30;
}

async function setPlayhead(page, text) {
  await page.click('[data-testid="timeline-playhead"]');
  await page.waitForSelector('[data-testid="timeline-timecode-input"]', { state: "visible", timeout: 5000 });
  await page.fill('[data-testid="timeline-timecode-input"]', text);
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="timeline-timecode-input"]'),
    null,
    { timeout: 5000 },
  );
  await delay(120);
}

async function readHistory(page) {
  return page.evaluate(() => ({
    total: document.querySelectorAll('[data-testid="history-entry"]').length,
    position: (document.querySelector('[data-testid="history-position"]') || {}).textContent || "",
    entries: [...document.querySelectorAll('[data-testid="history-entry"]')].map((entry) => ({
      step: Number(entry.getAttribute("data-step")),
      label: (entry.querySelector(".wb-history__label") || {}).textContent || "",
      summary: (entry.querySelector(".wb-history__summary") || {}).textContent || "",
      time: (entry.querySelector(".wb-history__time") || {}).textContent || "",
      scope: (entry.querySelector(".wb-history__scope") || {}).textContent || "",
      current: entry.getAttribute("data-current") === "true",
    })),
  }));
}

async function readRecoveryEnvelope(page) {
  return rpc(page, "workspace.recovery.get", {});
}

async function main() {
  const startedAt = Date.now();
  const before = REAL_CONFIGS.map((item) => ({ label: item.label, file: item.file, sha256: sha256(item.file) }));
  console.log("[sha256 before] " + JSON.stringify(before, null, 2));

  const electronVersion = JSON.parse(fs.readFileSync(ELECTRON_VERSION_FILE, "utf8")).version;
  readings.launch = {
    electronExe,
    electronVersion,
    node: process.version,
    startedAt: new Date().toISOString(),
    python: PYTHON_EXE,
  };
  console.log("[env] electron=" + electronVersion + " node=" + process.version + " exe=" + electronExe);

  const isolated = makeIsolatedConfig("e2e");
  console.log("[isolated] " + isolated.dir);

  let media = null;
  let seed = null;
  let recoveryFixture = null;
  try {
    media = makeSourceMedia(isolated);
    seed = seedDatabase(isolated, media);
    recoveryFixture = prewriteRecovery(isolated, "subtitle", Number(seed.candidate_count || 0));
    console.log("[fixture] " + JSON.stringify({ media, seed, recovery: recoveryFixture.file }));
  } catch (error) {
    block("0-fixture", "隔离夹具（源视频 / 数据库 / 恢复快照）生成失败", {
      error: String(error && error.message ? error.message : error),
      isolated: isolated.dir,
    });
  }

  const env = { ...process.env, WB_CONFIG: isolated.configPath };
  delete env.ELECTRON_RUN_AS_NODE;

  let app = null;
  let page = null;
  let exitCode = 2;
  let genReportOk = true;
  try {
    if (!media || !seed || !recoveryFixture) {
      // fixture 已 BLOCKED，直接落最终判定。
    } else {
      const launched = await launchWorkbench(env, "m5");
      app = launched.app;
      page = launched.page;
      readings.launch.launchAttempts = launched.attempts;
      if (!app || !page) {
        block("0-launch", "Electron 无法启动或拿不到窗口", { launchError: launched.launchError });
      } else {
        const domSnapshot = await waitWorkbench(page);
        readings.launch.domSnapshot = domSnapshot;
        const pageErrors = consoleErrors.filter((item) => item.kind === "pageerror").map((item) => item.text);
        const mounted = Boolean(domSnapshot && domSnapshot.workbenchNodes > 0);
        check("0-launch", "渲染端挂载出工作台根节点 [data-testid=wb-workbench]", mounted, {
          ...domSnapshot,
          pageErrors,
        });
        if (!mounted) {
          block("0-launch", "工作台 React 树首次渲染即抛错，根容器为空", { domSnapshot, pageErrors });
        } else {
          await page.evaluate(() => document.fonts.ready);
          await delay(700);

          /* ================================================== C 崩溃恢复 */
          try {
            await page.waitForSelector('[data-testid="recovery-modal"]', { state: "visible", timeout: 20000 });
            const modalText = norm(await page.textContent('[data-testid="recovery-modal"]'));
            const beforeEnvelope = await readRecoveryEnvelope(page);
            const modalVisible = await page.isVisible('[data-testid="recovery-modal"]');
            check("C", "预置 dirty:true session-recovery.json 后首屏弹出恢复卡", modalVisible && Boolean(beforeEnvelope && beforeEnvelope.dirty), {
              modalVisible,
              dirty: beforeEnvelope ? beforeEnvelope.dirty : null,
              text: modalText.slice(0, 180),
            });
            check("C", "恢复卡展示上次保存时间与摘要", /\d{1,2}:\d{2}/.test(modalText) && modalText.includes(RECOVERY_TITLE), {
              hasTime: /\d{1,2}:\d{2}/.test(modalText),
              hasTitle: modalText.includes(RECOVERY_TITLE),
            });
            const clipPayload = await rpc(page, "clip.candidates", { id: PROJECT_ID });
            const actualCandidateCount = Array.isArray(clipPayload && clipPayload.candidates) ? clipPayload.candidates.length : -1;
            check("C", "恢复摘要 clip_draft 段数与真实 clip.candidates 数一致", actualCandidateCount === 1 && modalText.includes("剪辑草稿：" + actualCandidateCount + " 段"), {
              actualCandidateCount, modalClipText: (modalText.match(/剪辑草稿：\d+ 段/) || [null])[0],
            });
            await page.click('[data-testid="recovery-restore"]');
            await page.waitForSelector('[data-testid="recovery-modal"]', { state: "detached", timeout: 15000 });
            await page.waitForFunction(() => window.location.hash === "#/subtitle", null, { timeout: 15000 });
            await page.waitForSelector('[data-testid="wb-workbench"][data-stage="subtitle"]', { timeout: 15000 });
            await delay(500);
            const afterRestoreEnvelope = await readRecoveryEnvelope(page);
            check("C", "一键恢复上次全部现场：进入 snapshot.stage=subtitle 且 dirty 清除", afterRestoreEnvelope && afterRestoreEnvelope.dirty === false, {
              hash: await page.evaluate(() => window.location.hash),
              dirty: afterRestoreEnvelope ? afterRestoreEnvelope.dirty : null,
              snapshot: afterRestoreEnvelope ? afterRestoreEnvelope.snapshot : null,
            });
            await page.waitForSelector('[data-testid="timeline-playhead"]', { state: "visible", timeout: 10000 });
            const restoredTimeline = await readTimeline(page);
            const restoredPlayhead = norm(restoredTimeline.playhead);
            const restoredIo = norm(restoredTimeline.io);
            const restoredPlayheadSec = parseTimecodeSeconds(restoredPlayhead);
            check("C", "恢复后时间轴播放头文本约 5.5s", restoredPlayheadSec !== null && Math.abs(restoredPlayheadSec - 5.5) <= 0.05, {
              text: restoredPlayhead, seconds: restoredPlayheadSec, expected: 5.5,
            });
            check("C", "恢复后入出点显示 00:01.250 与 00:06.500", restoredIo.includes("00:01.250") && restoredIo.includes("00:06.500"), {
              text: restoredIo,
            });
            readings.recovery = { modalText: modalText.slice(0, 240), before: beforeEnvelope, afterRestore: afterRestoreEnvelope, timeline: { playhead: restoredPlayhead, playheadSec: restoredPlayheadSec, io: restoredIo } };

            // 丢弃草稿分支：重新写 dirty 恢复信封后，经 App 路由卸载/重挂 Workbench（不是整窗刷新），
            // 让 HistoryPanel 像下次启动一样重新读取 workspace.recovery.get。
            const savedAt = new Date().toISOString();
            const discardSnapshot = {
              ...recoveryFixture.envelope.snapshot,
              stage: "subtitle",
              subtitle_draft: "E2E 丢弃分支草稿",
              saved_at: savedAt,
            };
            await rpc(page, "workspace.recovery.save", { dirty: true, snapshot: discardSnapshot });
            await page.evaluate(() => { window.location.hash = "#/clean-feed"; });
            await page.waitForFunction(() => document.documentElement.dataset.route === "clean-feed", null, { timeout: 10000 });
            await delay(350);
            await page.evaluate(() => { window.location.hash = "#/subtitle"; });
            await page.waitForSelector('[data-testid="wb-workbench"]', { timeout: 20000 });
            await page.waitForSelector('[data-testid="recovery-modal"]', { state: "visible", timeout: 20000 });
            const discardText = norm(await page.textContent('[data-testid="recovery-modal"]'));
            await page.click('[data-testid="recovery-discard"]');
            await page.waitForSelector('[data-testid="recovery-modal"]', { state: "detached", timeout: 15000 });
            await delay(350);
            const afterDiscardEnvelope = await readRecoveryEnvelope(page);
            check("C", "丢弃草稿全新进入：恢复卡关闭且 dirty 清除", afterDiscardEnvelope && afterDiscardEnvelope.dirty === false, {
              modalSeen: Boolean(discardText),
              dirty: afterDiscardEnvelope ? afterDiscardEnvelope.dirty : null,
            });
            readings.recovery.discardText = discardText.slice(0, 180);
            readings.recovery.afterDiscard = afterDiscardEnvelope;
          } catch (error) {
            block("C", "崩溃恢复场景执行失败", { error: String(error && error.message ? error.message : error) });
          }

          /* ================================================== F7 字幕编辑历史 */
          try {
            const beforeSubtitle = await rpc(page, "subtitle.get", { project_id: PROJECT_ID });
            const beforeSubtitleCount = Array.isArray(beforeSubtitle && beforeSubtitle.segments) ? beforeSubtitle.segments.length : 0;
            const beforeF7History = await readHistory(page);
            await page.waitForSelector('[data-testid="subtitle-rows"]', { state: "visible", timeout: 10000 });
            await page.click('[data-testid="subtitle-row-seg-1"]', { button: "right" });
            await page.waitForSelector('[data-testid="subtitle-context-menu"]', { state: "visible", timeout: 5000 });
            await page.click('[data-menu-item="subtitle.insertBelow"]');
            await page.waitForFunction(
              (expected) => document.querySelectorAll('[data-testid="history-entry"]').length >= expected,
              beforeF7History.total + 1,
              { timeout: 10000 },
            );
            const afterEdit = await readHistory(page);
            const subtitleEntry = afterEdit.entries.find((entry) => entry.label.includes("插入字幕"));
            const afterSubtitle = await rpc(page, "subtitle.get", { project_id: PROJECT_ID });
            const afterSubtitleCount = Array.isArray(afterSubtitle && afterSubtitle.segments) ? afterSubtitle.segments.length : 0;
            check("F7", "字幕编辑产生历史面板中文条目（scope=字幕，summary=4 段 → 5 段）", Boolean(subtitleEntry) && subtitleEntry.scope === "字幕" && /4 段\s*→\s*5 段/.test(subtitleEntry.summary) && afterSubtitleCount === beforeSubtitleCount + 1, {
              beforeCount: beforeSubtitleCount,
              afterCount: afterSubtitleCount,
              entry: subtitleEntry || null,
              beforeHistory: beforeF7History.total,
              afterHistory: afterEdit.total,
            });
            await page.keyboard.press("Control+z");
            await delay(700);
            const afterUndo = await rpc(page, "subtitle.get", { project_id: PROJECT_ID });
            const afterUndoCount = Array.isArray(afterUndo && afterUndo.segments) ? afterUndo.segments.length : 0;
            const afterUndoHistory = await readHistory(page);
            check("F7", "Ctrl+Z 撤销真实字幕编辑：subtitle.get 回到编辑前段数", afterUndoCount === beforeSubtitleCount && Boolean(afterUndoHistory.entries.find((entry) => entry.label.includes("插入字幕"))), {
              beforeCount: beforeSubtitleCount,
              undoCount: afterUndoCount,
              historyPosition: afterUndoHistory.position,
              entry: afterUndoHistory.entries.find((entry) => entry.label.includes("插入字幕")) || null,
            });
            await page.keyboard.press("Control+Shift+z");
            await delay(700);
            const afterRedo = await rpc(page, "subtitle.get", { project_id: PROJECT_ID });
            const afterRedoCount = Array.isArray(afterRedo && afterRedo.segments) ? afterRedo.segments.length : 0;
            const afterRedoHistory = await readHistory(page);
            check("F7", "Ctrl+Shift+Z 重做真实字幕编辑：subtitle.get 恢复插入段且历史条目仍在", afterRedoCount === beforeSubtitleCount + 1 && Boolean(afterRedoHistory.entries.find((entry) => entry.label.includes("插入字幕"))), {
              expectedCount: beforeSubtitleCount + 1,
              redoCount: afterRedoCount,
              historyPosition: afterRedoHistory.position,
              entry: afterRedoHistory.entries.find((entry) => entry.label.includes("插入字幕")) || null,
            });
            await shot(page, "m5-f7-subtitle-history-1280.png");
            readings.subtitleHistory = { beforeCount: beforeSubtitleCount, afterCount: afterSubtitleCount, undoCount: afterUndoCount, redoCount: afterRedoCount, entry: subtitleEntry || null, history: afterRedoHistory };
          } catch (error) {
            block("F7", "字幕编辑历史场景执行失败", { error: String(error && error.message ? error.message : error) });
          }

          /* ================================================== A 时间轴 */
          try {
            await page.click('[data-stage-tab="subtitle"]');
            await page.waitForSelector('[data-testid="wb-workbench"][data-stage="subtitle"]', { timeout: 15000 });
            await page.waitForSelector('[data-panel="timeline"]', { state: "visible", timeout: 15000 });
            await page.waitForSelector('[data-testid="timeline-cache-bar"]', { state: "visible", timeout: 15000 });

            const initial = await readTimeline(page);
            check("A", "缓存色条固定在 4px 高（初始态可读）", initial.cacheHeight === "4px", {
              height: initial.cacheHeight, state: initial.cacheState, color: initial.cacheColor,
            });

            const ensure = await rpc(page, "media.proxy.ensure", { project_id: PROJECT_ID, force: true });
            readings.proxy = { ensure };
            let proxyStatus = null;
            const proxyDeadline = Date.now() + 180000;
            while (Date.now() < proxyDeadline) {
              proxyStatus = await rpc(page, "media.proxy.status", { project_id: PROJECT_ID });
              if (proxyStatus && proxyStatus.status === "ready") break;
              await delay(750);
            }
            readings.proxy.status = proxyStatus;
            const cacheReady = await page
              .waitForFunction(
                () => document.querySelector('[data-testid="timeline-cache-bar"]')?.getAttribute("data-state") === "ready",
                null,
                { timeout: 180000 },
              )
              .then(() => true)
              .catch(() => false);
            await delay(300);
            const readyReading = await readTimeline(page);
            const tokenColor = await page.evaluate(() => {
              const probe = document.createElement("span");
              probe.style.background = "var(--ok)";
              document.body.appendChild(probe);
              const color = getComputedStyle(probe).backgroundColor;
              probe.remove();
              return color;
            });
            const readySegments = readyReading.cacheSegments.filter((segment) => segment.state === "ready");
            check("A", "Proxy 就绪后 4px 缓存色条变绿（--ok）", cacheReady && readyReading.cacheState === "ready" && readySegments.length > 0 && readySegments.every((segment) => segment.color === tokenColor), {
              cacheReady, state: readyReading.cacheState, height: readyReading.cacheHeight,
              color: readyReading.cacheColor, tokenColor, segments: readyReading.cacheSegments, proxy: proxyStatus,
            });
            readings.proxy.cache = { cacheReady, readyReading, tokenColor };

            // Alt+wheel 指针锚定：用 DOM 的精确 clientX 派发 wheel，排除 CDP 鼠标坐标取整带来的假误差。
            const beforeZoom = await readTimeline(page);
            const anchorInfo = await page.evaluate(() => {
              const track = document.querySelector('[data-testid="timeline-track"]');
              if (!track) throw new Error("timeline-track missing");
              const rect = track.getBoundingClientRect();
              // MouseEvent.clientX 是整数：按浏览器实际收到的坐标反算指针偏移，误差才不会算在测试自己头上。
              const clientX = Math.round(rect.left + rect.width * 0.37);
              track.dispatchEvent(
                new WheelEvent("wheel", {
                  deltaY: -600,
                  altKey: true,
                  clientX,
                  clientY: Math.round(rect.top + rect.height / 2),
                  bubbles: true,
                  cancelable: true,
                }),
              );
              return { left: rect.left, width: rect.width, offset: clientX - rect.left };
            });
            await delay(450);
            const afterZoom = await readTimeline(page);
            const anchorOffset = anchorInfo.offset;
            const timeBefore = beforeZoom.start + anchorOffset * beforeZoom.spp;
            const timeAfter = afterZoom.start + anchorOffset * afterZoom.spp;
            const anchorErrorPx = Math.abs(timeAfter - timeBefore) / afterZoom.spp;
            check("A", "Alt+wheel 无极缩放：时间比例变小", afterZoom.spp < beforeZoom.spp * 0.95, {
              beforeSpp: beforeZoom.spp, afterSpp: afterZoom.spp,
            });
            check("A", "Alt+wheel 缩放锚定指针误差 <=1px", anchorErrorPx <= 1, {
              anchorErrorPx: round2(anchorErrorPx), anchorOffset: round2(anchorOffset),
              before: { start: beforeZoom.start, spp: beforeZoom.spp },
              after: { start: afterZoom.start, spp: afterZoom.spp },
            });
            readings.timeline = { beforeZoom, afterZoom, anchorErrorPx: round2(anchorErrorPx) };

            // Shift+Z 适配
            await page.keyboard.press("Shift+Z");
            await delay(500);
            const afterFit = await readTimeline(page);
            check("A", "Shift+Z 一键适配：回到全片可视范围", Math.abs(afterFit.spp - beforeZoom.spp) <= Math.max(1e-6, beforeZoom.spp * 0.05), {
              beforeSpp: beforeZoom.spp, afterSpp: afterFit.spp, start: afterFit.start,
            });

            // 时间码直输
            await setPlayhead(page, "00:00:05:15");
            const afterTimecode = await readTimeline(page);
            check("A", "时间码直输 00:00:05:15 -> 播放头 5.5s（30fps）", Math.abs((afterTimecode.aria ?? 0) - 5.5) <= 0.05, {
              aria: afterTimecode.aria, playhead: afterTimecode.playhead,
            });

            // I / O 入出点
            await page.keyboard.press("i");
            await setPlayhead(page, "00:00:06:08");
            await page.keyboard.press("o");
            const afterIo = await readTimeline(page);
            check("A", "I / O 设置入出点生效", norm(afterIo.io).includes("00:05.500") && norm(afterIo.io).includes("00:06.267"), {
              io: norm(afterIo.io),
            });
            await page.click('[data-testid="timeline-clear-range"]');
            await delay(250);
            const afterClear = await readTimeline(page);
            check("A", "清空入出点生效（显示占位）", norm(afterClear.io).includes("--:--.---"), { io: norm(afterClear.io) });

            // J K L 飞梭
            await page.focus('[data-testid="timeline-track"]');
            await page.keyboard.press("l");
            await page.keyboard.press("l");
            await page.keyboard.press("l");
            await delay(200);
            const fwd = await readTimeline(page);
            await page.keyboard.press("k");
            await delay(150);
            const stopped = await readTimeline(page);
            await page.keyboard.press("j");
            await page.keyboard.press("j");
            await delay(200);
            const back = await readTimeline(page);
            await page.keyboard.press("k");
            await delay(150);
            const stopped2 = await readTimeline(page);
            check("A", "J K L 飞梭：L x3=4x / K=0 / J x2=-2x / K=0", fwd.shuttle === 4 && stopped.shuttle === 0 && back.shuttle === -2 && stopped2.shuttle === 0, {
              forward: fwd.shuttle, stop: stopped.shuttle, back: back.shuttle, stop2: stopped2.shuttle,
              shuttleText: fwd.shuttleText,
            });
            readings.timeline.states = { initial, afterTimecode, afterIo, afterClear, fwd, stopped, back, stopped2 };
          } catch (error) {
            block("A", "时间轴场景执行失败", { error: String(error && error.message ? error.message : error) });
          }

          /* ================================================== B 历史栈 */
          try {
            const beforeB = await readHistory(page);
            const stateRows = [];
            const actions = [
              { text: "00:00:01:00", key: "i", label: "设入点" },
              { text: "00:00:02:00", key: "o", label: "设出点" },
              { text: "00:00:03:00", key: "o", label: "设出点" },
              { text: "00:00:04:00", key: "o", label: "设出点" },
            ];
            for (const action of actions) {
              await setPlayhead(page, action.text);
              await page.keyboard.press(action.key);
              await delay(220);
              const state = await readTimeline(page);
              stateRows.push({ label: action.label, io: norm(state.io), aria: state.aria });
            }
            await page.waitForFunction(
              (expected) => document.querySelectorAll('[data-testid="history-entry"]').length >= expected,
              beforeB.total + actions.length,
              { timeout: 10000 },
            );
            const afterB = await readHistory(page);
            const newEntries = afterB.entries.slice(beforeB.total);
            const labelsOk = newEntries.length === actions.length && newEntries.every((entry) => /设入点|设出点/.test(entry.label));
            const timesOk = newEntries.every((entry) => /^\d{1,2}:\d{2}:\d{2}$/.test(entry.time.trim()));
            check("B", "时间轴多步真实操作进入历史栈（中文条目 + 时间戳）", labelsOk && timesOk, {
              newEntries,
              position: afterB.position,
            });

            const targetStep = beforeB.total + 3;
            const nextStep = beforeB.total + 4;
            await page.click('[data-testid="history-entry"][data-step="' + targetStep + '"]');
            await delay(600);
            const jumpedBack = await readTimeline(page);
            const backEntry = await readHistory(page);
            check("B", "点击中间节点跨步回退：时间轴入出点精确回到该步", norm(jumpedBack.io) === stateRows[2].io && backEntry.entries[targetStep - 1].current, {
              expected: stateRows[2].io, actual: norm(jumpedBack.io), current: backEntry.entries[targetStep - 1].current,
            });
            await page.click('[data-testid="history-entry"][data-step="' + nextStep + '"]');
            await delay(600);
            const jumpedForward = await readTimeline(page);
            const forwardEntry = await readHistory(page);
            check("B", "再点击下一步前进恢复：时间轴入出点精确回到后一步", norm(jumpedForward.io) === stateRows[3].io && forwardEntry.entries[nextStep - 1].current, {
              expected: stateRows[3].io, actual: norm(jumpedForward.io), current: forwardEntry.entries[nextStep - 1].current,
            });
            await page.click('[data-testid="history-entry"][data-step="' + targetStep + '"]');
            await delay(500);
            const backAgain = await readTimeline(page);
            check("B", "跨步链非破坏保留：可再次回退到中间节点", norm(backAgain.io) === stateRows[2].io, {
              expected: stateRows[2].io, actual: norm(backAgain.io),
            });

            /* ---- R2-F1：真实候选切片台（加载 / 播放头分割 / 历史回退 / 前进） ---- */
            const clipInitial = await readClipDom(page);
            const rangeEquals = (range, start, end) => Array.isArray(range) && Math.abs(range[0] - start) <= 0.001 && Math.abs(range[1] - end) <= 0.001;
            check("B", "切片台加载真实 clip.candidates：初态 1 段 0.000-8.000", clipInitial.count === 1 && clipInitial.ranges.length === 1 && rangeEquals(clipInitial.ranges[0], 0, 8) && clipInitial.candidateIds.length === 1, {
              clip: clipInitial,
            });
            const clipHistoryBefore = await readHistory(page);
            await setPlayhead(page, "00:00:04:00");
            await page.click('[data-testid="timeline-track"]', { button: "right", position: { x: 320, y: 60 } });
            await page.waitForSelector('[data-testid="timeline-context-menu"]', { state: "visible", timeout: 5000 });
            await page.click('[data-menu-item="timeline.split"]');
            await page.waitForFunction(() => {
              const track = document.querySelector('[data-testid="timeline-track"]');
              return track && track.getAttribute("data-clip-count") === "2";
            }, null, { timeout: 15000 });
            const clipSplit = await readClipDom(page);
            check("B", "播放头 4s 右键 timeline.split：候选数 +1 且两段边界衔接 0-4 / 4-8", clipSplit.count === 2 && clipSplit.ranges.length === 2 && rangeEquals(clipSplit.ranges[0], 0, 4) && rangeEquals(clipSplit.ranges[1], 4, 8), {
              clip: clipSplit,
            });
            check("B", "分割后两个 candidate id 均写入 data-candidate-ids", clipSplit.candidateIds.length === 2 && clipSplit.candidateIds.every((id) => typeof id === "string" && id.length > 0), {
              ids: clipSplit.candidateIds,
            });
            const clipHistoryAfter = await readHistory(page);
            const splitEntry = clipHistoryAfter.entries.find((entry) => entry.label.includes("在播放头分割片段"));
            check("B", "分割操作写入历史面板中文条目「在播放头分割片段」", Boolean(splitEntry) && splitEntry.scope === "剪辑", {
              before: clipHistoryBefore.total, after: clipHistoryAfter.total, entry: splitEntry || null,
            });
            let clipKeyboardUndo = null;
            let clipKeyboardRedo = null;
            if (splitEntry) {
              await page.click('[data-testid="history-entry"][data-step="' + (splitEntry.step - 1) + '"]');
              await page.waitForFunction(() => {
                const track = document.querySelector('[data-testid="timeline-track"]');
                return track && track.getAttribute("data-clip-count") === "1";
              }, null, { timeout: 15000 });
              const clipUndone = await readClipDom(page);
              check("B", "历史回退分割：候选数回到 1 且范围回到 0.000-8.000", clipUndone.count === 1 && clipUndone.ranges.length === 1 && rangeEquals(clipUndone.ranges[0], 0, 8), {
                clip: clipUndone,
              });
              await page.click('[data-testid="history-entry"][data-step="' + splitEntry.step + '"]');
              await page.waitForFunction(() => {
                const track = document.querySelector('[data-testid="timeline-track"]');
                return track && track.getAttribute("data-clip-count") === "2";
              }, null, { timeout: 15000 });
              const clipRedone = await readClipDom(page);
              check("B", "历史前进分割：候选数重新变为 2 且范围保持 0-4 / 4-8", clipRedone.count === 2 && clipRedone.ranges.length === 2 && rangeEquals(clipRedone.ranges[0], 0, 4) && rangeEquals(clipRedone.ranges[1], 4, 8), {
                clip: clipRedone,
              });
              await page.keyboard.press("Control+z");
              await page.waitForFunction(() => {
                const track = document.querySelector('[data-testid="timeline-track"]');
                return track && track.getAttribute("data-clip-count") === "1";
              }, null, { timeout: 15000 });
              clipKeyboardUndo = await readClipDom(page);
              check("B", "Ctrl+Z 恢复原候选数 1 且范围回到 0.000-8.000", clipKeyboardUndo.count === 1 && clipKeyboardUndo.ranges.length === 1 && rangeEquals(clipKeyboardUndo.ranges[0], 0, 8), {
                clip: clipKeyboardUndo,
              });
              await page.keyboard.press("Control+Shift+z");
              await page.waitForFunction(() => {
                const track = document.querySelector('[data-testid="timeline-track"]');
                return track && track.getAttribute("data-clip-count") === "2";
              }, null, { timeout: 15000 });
              clipKeyboardRedo = await readClipDom(page);
              check("B", "Ctrl+Shift+Z 再 +1 且范围回到 0-4 / 4-8", clipKeyboardRedo.count === 2 && clipKeyboardRedo.ranges.length === 2 && rangeEquals(clipKeyboardRedo.ranges[0], 0, 4) && rangeEquals(clipKeyboardRedo.ranges[1], 4, 8), {
                clip: clipKeyboardRedo,
              });
            } else {
              check("B", "历史回退分割：候选数回到 1 且范围回到 0.000-8.000", false, { reason: "分割历史条目不存在" });
              check("B", "历史前进分割：候选数重新变为 2 且范围保持 0-4 / 4-8", false, { reason: "分割历史条目不存在" });
            }

            /* ---- R2-F1-EXPORT：右键导出此片段 -> 真实 clip.export 任务终态 ---- */
            const exportBefore = await readClipDom(page);
            await page.click('[data-testid="timeline-track"]', { button: "right", position: { x: 320, y: 60 } });
            await page.waitForSelector('[data-testid="timeline-context-menu"]', { state: "visible", timeout: 5000 });
            const exportMenuVisible = await page.isVisible('[data-menu-item="timeline.export"]');
            await page.click('[data-menu-item="timeline.export"]');
            await page.waitForFunction((previous) => {
              const track = document.querySelector('[data-testid="timeline-track"]');
              const current = track ? track.getAttribute("data-export-job") : "";
              return Boolean(current) && current !== previous;
            }, exportBefore.exportJob || "", { timeout: 15000 });
            const exportJobId = (await readClipDom(page)).exportJob;
            let exportJob = null;
            for (let attempt = 0; attempt < 80; attempt += 1) {
              exportJob = await rpc(page, "job.get", { id: exportJobId });
              if (exportJob && ["succeeded", "failed", "canceled"].includes(exportJob.status)) break;
              await delay(500);
            }
            const exportPayload = (exportJob && exportJob.payload) || {};
            const exportResult = (exportJob && exportJob.result) || {};
            const exportOutput = String(exportPayload.output || exportResult.path || "");
            const exportSource = String(exportPayload.source || "");
            const exportSucceeded = Boolean(exportJob) && exportJob.status === "succeeded" && exportJob.type === "clip.export";
            const sourceMatches = path.resolve(exportSource).toLowerCase() === path.resolve(media.source).toLowerCase();
            const projectExportDir = path.resolve(seed.root, "export") + path.sep;
            const outputInExportDir = path.resolve(exportOutput).toLowerCase().startsWith(projectExportDir.toLowerCase());
            const resultExists = Boolean(exportResult.path) && fs.existsSync(String(exportResult.path));
            check("B", "导出此片段真窗：clip.export succeeded 且 payload.source 是真实源视频", exportSucceeded && sourceMatches, {
              jobId: exportJobId, status: exportJob ? exportJob.status : null, type: exportJob ? exportJob.type : null,
              source: exportSource, expectedSource: media.source,
            });
            check("B", "导出此片段真窗：payload.output 在项目 root/export 下且 job.result.bytes > 0、文件存在", outputInExportDir && Number(exportResult.bytes) > 0 && resultExists, {
              output: exportOutput, exportDir: projectExportDir, bytes: exportResult.bytes, exists: resultExists,
            });
            readings.history = { before: beforeB, after: afterB, stateRows, targetStep, nextStep, jumpedBack: norm(jumpedBack.io), jumpedForward: norm(jumpedForward.io), clip: { initial: clipInitial, split: clipSplit, historyEntry: splitEntry || null, keyboardUndo: clipKeyboardUndo, keyboardRedo: clipKeyboardRedo, export: { jobId: exportJobId, job: exportJob, output: exportOutput, source: exportSource, bytes: exportResult.bytes } } };
          } catch (error) {
            block("B", "历史栈场景执行失败", { error: String(error && error.message ? error.message : error) });
          }

          /* ================================================== D 导出队列 */
          try {
            const fallback = makeExportFallbackHarness(isolated, media);
            const queueFixtures = makeQueueInteractionFixtures(isolated);
            const enqueue = await rpc(page, "export.queue.enqueue", {
              items: [
                {
                  project_id: PROJECT_ID,
                  title: "M5 磁盘 1.5x 预检拦截",
                  output_path: path.join(isolated.storage, "export", "space-blocked.mp4"),
                  duration_sec: 1e12,
                  bitrate_bps: 8000000,
                },
                {
                  project_id: PROJECT_ID,
                  title: "M5 更换目录参数夹具",
                  output_path: queueFixtures.originalOutput,
                  duration_sec: 1e12,
                  bitrate_bps: 800000,
                  params: {
                    source: media.source,
                    start_ms: 0,
                    end_ms: 1000,
                    mode: "precise",
                    duration_ms: 1000,
                    args: [PYTHON_EXE, queueFixtures.paramProbe, queueFixtures.paramLog],
                  },
                },
                {
                  project_id: PROJECT_ID,
                  title: "M5 HWENC 会话上限失败",
                  output_path: fallback.output,
                  duration_sec: 1,
                  bitrate_bps: 800000,
                  params: {
                    source: media.source,
                    start_ms: 0,
                    end_ms: 1000,
                    mode: "precise",
                    duration_ms: 1000,
                    args: [PYTHON_EXE, fallback.wrapper, media.source, fallback.output, fallback.marker, fallback.argsLog],
                  },
                },
              ],
            });
            readings.exportQueue = { enqueue };

            const diskRow = page.locator('[data-queue-id]').filter({ hasText: "M5 磁盘 1.5x 预检拦截" });
            await diskRow.waitFor({ state: "visible", timeout: 15000 });
            await page.waitForSelector('[data-error-code="DISK_FULL"]', { timeout: 20000 });
            const diskText = norm(await diskRow.innerText());
            const diskHasRetry = (await diskRow.locator('[data-testid="export-queue-retry-software"]').count()) > 0;
            const diskHasChange = (await diskRow.locator('[data-testid="export-queue-change-output"]').count()) > 0;
            check("D", "1.5x 磁盘空间预检拦截显示 DISK_FULL 且不显示软解按钮", diskText.includes("DISK_FULL") && !diskHasRetry, {
              text: diskText.slice(0, 220), diskHasRetry, diskHasChange,
            });

            const hwRow = page.locator('[data-queue-id]').filter({ hasText: "M5 HWENC 会话上限失败" });
            await hwRow.waitFor({ state: "visible", timeout: 15000 });
            await page.waitForFunction(
              () => {
                const row = [...document.querySelectorAll('[data-queue-id]')].find((el) => (el.textContent || "").includes("M5 HWENC 会话上限失败"));
                return Boolean(row && /^HWENC_/.test(row.getAttribute("data-error-code") || ""));
              },
              null,
              { timeout: 30000 },
            );
            const hwText = norm(await hwRow.innerText());
            const retryText = norm(await hwRow.locator('[data-testid="export-queue-retry-software"]').innerText());
            const retryAllText = norm(await hwRow.locator('[data-testid="export-queue-retry-software-all"]').innerText());
            const hwCode = await hwRow.getAttribute("data-error-code");
            check("D", "HWENC_SESSION_LIMIT 失败行展示两个软解按钮且文案精确", hwCode === "HWENC_SESSION_LIMIT" && retryText === "改用 CPU 软解（libx264）重试此项" && retryAllText === "后续全部降级软解", {
              code: hwCode, text: hwText.slice(0, 240), retryText, retryAllText,
            });

            await hwRow.locator('[data-testid="export-queue-retry-software"]').click();
            const hwItem = await waitQueueItem(page, "M5 HWENC 会话上限失败", ["done", "failed", "canceled"], 90000);
            const queueList = await rpc(page, "export.queue.list", {});
            check("D", "点击软解重试后 retry_software 生效（force_software=true）", Boolean(hwItem && hwItem.force_software === true), {
              item: hwItem || null,
            });
            const forceTextSeen = (await hwRow.innerText()).includes("已强制软解");
            check("D", "行内出现「已强制软解」状态", forceTextSeen, { text: norm(await hwRow.innerText()).slice(0, 240) });
            const outputExists = fs.existsSync(fallback.output);
            check("D", "软解重试真实产出文件且队列状态 done", Boolean(hwItem && hwItem.status === "done") && outputExists, {
              status: hwItem ? hwItem.status : null,
              output: fallback.output,
              bytes: outputExists ? fs.statSync(fallback.output).size : 0,
            });
            const probe = ffprobeInfo(fallback.output);
            check("D", "ffprobe 可读软解产物：时长>0且视频编码 h264", probe.status === 0 && Number(probe.formatDuration) > 0 && probe.videoCodec === "h264", {
              probe: { status: probe.status, duration: probe.formatDuration, codec: probe.videoCodec, stderr: probe.stderr },
            });
            const argsJson = fs.existsSync(fallback.argsLog) ? fs.readFileSync(fallback.argsLog, "utf8") : "";
            let actualArgv = [];
            try {
              actualArgv = JSON.parse(argsJson);
            } catch {
              actualArgv = [];
            }
            const hasLibx264InRealArgv = Array.isArray(actualArgv) && actualArgv.some((token, index) => token === "-c:v" && actualArgv[index + 1] === "libx264");
            check("D", "真实 build_args(force_software=True) 命令行含 -c:v libx264", hasLibx264InRealArgv, {
              argv: Array.isArray(actualArgv) ? actualArgv.slice(-14) : [],
              argsLog: fallback.argsLog,
            });

            const builder = spawnSync(
              PYTHON_EXE,
              [
                "-c",
                "from video_workbench.core.exporter import build_args; a=build_args('ffmpeg',src=r'" + media.source.replace(/'/g, "''") + "',dest=r'" + path.join(isolated.storage, "export", "builder.mp4").replace(/'/g, "''") + "',start_ms=0,end_ms=1000,encoder='h264_nvenc',force_software=True); print(' '.join(a))",
              ],
              { cwd: repo, env: { ...process.env, PYTHONIOENCODING: "utf-8" }, encoding: "utf8", timeout: 60000 },
            );
            const builderArgs = String(builder.stdout || "").trim();
            check("D", "软解路径 build_args 独立复核 -c:v libx264", builder.status === 0 && builderArgs.includes("-c:v libx264"), {
              status: builder.status, hasLibx264: builderArgs.includes("-c:v libx264"), stderr: String(builder.stderr || "").slice(0, 200),
            });

            /* ---- R2-F4：更换输出目录（真实点击/输入/确认）+ params 行为复核 ---- */
            const paramTitle = "M5 更换目录参数夹具";
            const sourceParamItem = await waitQueueMatch(
              page,
              (item) => item.title === paramTitle && item.status === "failed" && item.output_path === queueFixtures.originalOutput,
              15000,
            );
            const paramRow = page.locator('[data-queue-id="' + sourceParamItem.id + '"]');
            await paramRow.waitFor({ state: "visible", timeout: 15000 });
            check("D", "更换输出目录夹具先落为 DISK_FULL failed（params 已存）", Boolean(sourceParamItem) && sourceParamItem.error_code === "DISK_FULL", {
              item: sourceParamItem || null,
            });

            const blockerTitle = "M5 队列阻塞夹具";
            await rpc(page, "export.queue.enqueue", {
              items: [{
                project_id: PROJECT_ID,
                title: blockerTitle,
                output_path: path.join(isolated.storage, "export", "m5-queue-blocker.mp4"),
                duration_sec: 8,
                bitrate_bps: 800000,
                params: { args: [PYTHON_EXE, queueFixtures.blocker, "8"], duration_ms: 8000 },
              }],
            });
            const blockerItem = await waitQueueMatch(
              page,
              (item) => item.title === blockerTitle && item.status === "running",
              15000,
            );
            check("D", "队列阻塞夹具进入 running（建立串行 queued 观察窗）", Boolean(blockerItem), { item: blockerItem || null });

            await paramRow.locator('[data-testid="export-queue-change-output"]').click();
            await page.waitForSelector('[data-testid="export-queue-change-dialog"]', { state: "visible", timeout: 5000 });
            const changeInput = page.locator('[data-testid="export-queue-change-input"]');
            const prefilledChangePath = await changeInput.inputValue();
            await changeInput.fill(queueFixtures.changedOutput);
            await page.click('[data-testid="export-queue-change-confirm"]');
            await page.waitForSelector('[data-testid="export-queue-change-dialog"]', { state: "detached", timeout: 10000 });
            const changedItem = await waitQueueMatch(
              page,
              (item) => item.title === paramTitle && item.output_path === queueFixtures.changedOutput,
              10000,
            );
            check("D", "点击更换输出目录→填新路径→确认：新条目 estimated_bytes > 0", Boolean(changedItem) && Number(changedItem.estimated_bytes) > 0, {
              prefilledChangePath,
              newPath: queueFixtures.changedOutput,
              item: changedItem || null,
            });
            check("D", "更换输出目录新条目在串行队列里为 queued", Boolean(changedItem) && changedItem.status === "queued", {
              status: changedItem ? changedItem.status : null, blocker: blockerItem ? blockerItem.status : null,
            });

            /* ---- R2-F4：failed 条目右键重试 -> queued + estimated_bytes ---- */
            await paramRow.click({ button: "right" });
            await page.waitForSelector('[data-testid="export-queue-context-menu"]', { state: "visible", timeout: 5000 });
            const retryMenuVisible = await page.isVisible('[data-menu-item="queue.retry"]');
            await page.click('[data-menu-item="queue.retry"]');
            const retriedItem = await waitQueueMatch(
              page,
              (item) => item.title === paramTitle && item.id !== sourceParamItem.id && item.id !== changedItem.id && item.output_path === sourceParamItem.output_path,
              10000,
            );
            check("D", "failed 条目右键重试后状态变 queued 且 estimated_bytes > 0", retryMenuVisible && Boolean(retriedItem) && retriedItem.status === "queued" && Number(retriedItem.estimated_bytes) > 0, {
              retryMenuVisible,
              item: retriedItem || null,
            });

            const changedTerminal = await waitQueueMatch(
              page,
              (item) => item.title === paramTitle && item.output_path === queueFixtures.changedOutput && ["done", "failed", "canceled"].includes(item.status),
              25000,
            );
            const paramLogExists = fs.existsSync(queueFixtures.paramLog);
            let changedParamArgs = [];
            try {
              changedParamArgs = paramLogExists ? JSON.parse(fs.readFileSync(queueFixtures.paramLog, "utf8")) : [];
            } catch {
              changedParamArgs = [];
            }
            const paramsPreserved = paramLogExists && JSON.stringify(changedParamArgs) === JSON.stringify([queueFixtures.paramLog]);
            check("D", "更换输出目录后 params.args 原样保留（参数探针实测）", paramsPreserved, {
              paramLog: queueFixtures.paramLog,
              exists: paramLogExists,
              args: changedParamArgs,
              expected: [queueFixtures.paramLog],
              changedTerminal: changedTerminal || null,
            });
            await shot(page, "m5-d-change-output-1280.png");
            await shot(page, "m5-d-real-libx264-1280.png");
            readings.exportQueue.final = { queueList, hwItem, builderArgs: builderArgs.slice(0, 500), realArgv: Array.isArray(actualArgv) ? actualArgv.slice(-20) : [], probe, fallback: { output: fallback.output, argsLog: fallback.argsLog } };
            readings.exportQueue.realSoftPath = { output: fallback.output, exists: outputExists, bytes: outputExists ? fs.statSync(fallback.output).size : 0, probe, hasLibx264InRealArgv };
            readings.exportQueue.changeOutput = {
              prefilledChangePath,
              newPath: queueFixtures.changedOutput,
              sourceItem: sourceParamItem || null,
              changedItem: changedItem || null,
              blockerItem: blockerItem || null,
              changedTerminal: changedTerminal || null,
              paramsPreserved,
              paramArgs: changedParamArgs,
            };
            readings.exportQueue.failedRetry = { retryMenuVisible, item: retriedItem || null };
          } catch (error) {
            block("D", "导出队列场景执行失败", { error: String(error && error.message ? error.message : error) });
          }

          /* ================================================== E 底栏硬件 */
          try {
            await page.waitForSelector('[data-testid="wb-status"][data-hardware="ready"]', { timeout: 20000 });
            const summary = await rpc(page, "system.hardware.summary", {});
            const encoderKey = summary && summary.encoder_active ? summary.encoder_active : "";
            /* 硬件区改成纯文本一句话：视频编码与语音转录各报各的，不再并排 4 枚编码器徽章。 */
            const hwText = norm(await page.locator('[data-testid="status-hardware-text"]').innerText());
            const badgeCount = await page.locator('[data-testid^="status-encoder-"]').count();
            const diskText = norm(await page.locator('[data-testid="status-disk"]').innerText());
            const expectEncode = encoderKey === "cpu" ? "软编 CPU" : "硬编 " + String(encoderKey).toUpperCase();
            const expectTranscribe = summary && summary.cuda_ready === true ? "转录 CUDA" : "转录 CPU";
            check("E", "底栏硬件区是纯文本一句话且不再并排编码器徽章", badgeCount === 0 && hwText === expectEncode + " · " + expectTranscribe, {
              hwText, badgeCount, encoderActive: summary && summary.encoder_active, cuda_ready: summary && summary.cuda_ready,
            });
            check("E", "底栏渲染磁盘剩余空间", /[\d.]+ (B|KB|MB|GB|TB|PB)/.test(diskText), {
              diskText, diskFreeBytes: summary && summary.disk_free_bytes,
            });
            await page.click('[data-testid="status-hardware-trigger"]');
            await page.waitForSelector('[data-testid="status-hardware-dialog"]', { state: "visible", timeout: 10000 });
            const dialogText = norm(await page.textContent('[data-testid="status-hardware-dialog"]'));
            const dialogEncoder = norm(await page.textContent('[data-testid="status-dialog-encoder"]'));
            const cuda = page.locator('[data-testid="status-cuda"]');
            const cudaState = await cuda.getAttribute("data-state");
            const cudaText = norm(await cuda.innerText());
            const expectCuda = summary && summary.cuda_ready === true ? "ready" : summary && summary.cuda_ready === false ? "missing" : "unknown";
            check("E", "弹层内 CUDA 状态与摘要一致", cudaState === expectCuda, {
              state: cudaState, text: cudaText, cuda_ready: summary && summary.cuda_ready, cuda_reason: summary && summary.cuda_reason,
            });
            check("E", "点击硬件区打开诊断弹层并显示编码器/CUDA/磁盘", dialogText.length > 0 && dialogEncoder === String(encoderKey).toUpperCase() && dialogText.includes(cudaText), {
              dialogEncoder, text: dialogText.slice(0, 300),
            });
            await page.click('[data-testid="status-hardware-close"]');
            await page.waitForSelector('[data-testid="status-hardware-dialog"]', { state: "detached", timeout: 10000 });
            readings.hardware = { summary, encoderKey, hwText, badgeCount, cudaState, cudaText, diskText, dialogText: dialogText.slice(0, 360) };
          } catch (error) {
            block("E", "底栏硬件场景执行失败", { error: String(error && error.message ? error.message : error) });
          }

          /* ================================================== F 三皮肤双视口 */
          try {
            await page.click('[data-stage-tab="subtitle"]');
            await page.waitForSelector('[data-testid="wb-workbench"][data-stage="subtitle"]', { timeout: 15000 });
            const fClippedCombos = [];
            for (const skin of SKINS) {
              await selectSkin(page, skin);
              for (const viewport of VIEWPORTS) {
                const resized = await resizeWindow(app, page, viewport.width, viewport.height);
                const layout = await measureTopbar(page);
                const timeline = await readTimeline(page);
                const combo = skin + " " + viewport.width + "x" + viewport.height;
                const clipped = layout.tabs.filter((tab) => !tab.label || tab.label.slack < 0 || tab.label.textWidth > tab.label.boxWidth || tab.label.scrollWidth > tab.label.clientWidth + 1);
                const railOverflow = layout.rail ? layout.rail.scrollWidth > layout.rail.clientWidth + 1 : true;
                check("F", combo + "：6 个阶段 Tab 全部存在且零省略", layout.tabs.length === 6 && clipped.length === 0 && !railOverflow, {
                  count: layout.tabs.length,
                  clipped: clipped.map((tab) => tab.key),
                  rail: layout.rail ? { scrollWidth: layout.rail.scrollWidth, clientWidth: layout.rail.clientWidth } : null,
                  tabs: layout.tabs.map((tab) => tab.label && tab.label.text + ":text" + tab.label.textWidth + "/box" + tab.label.boxWidth + "/slack" + tab.label.slack + "/client" + tab.label.clientWidth + "/scroll" + tab.label.scrollWidth),
                  project: layout.project,
                  actual: resized.actual,
                });
                if (layout.tabs.length !== 6 || clipped.length > 0 || railOverflow) {
                  fClippedCombos.push({
                    combo,
                    clipped: clipped.map((tab) => tab.key),
                    tabs: layout.tabs.map((tab) => tab.label && tab.label.text + ":text" + tab.label.textWidth + "/box" + tab.label.boxWidth + "/slack" + tab.label.slack + "/client" + tab.label.clientWidth + "/scroll" + tab.label.scrollWidth),
                    rail: layout.rail ? { scrollWidth: layout.rail.scrollWidth, clientWidth: layout.rail.clientWidth } : null,
                    project: layout.project,
                  });
                }
                check("F", combo + "：顶栏单行 38px", layout.topbar ? Math.abs(layout.topbar.height - 38) <= 1.5 : false, {
                  height: layout.topbar ? layout.topbar.height : null, titlebarH: layout.titlebarH,
                });
                check("F", combo + "：缓存色条仍为 4px", timeline.cacheHeight === "4px", {
                  height: timeline.cacheHeight, state: timeline.cacheState,
                });
                await shot(page, "m5-F-" + skin + "-" + viewport.width + "x" + viewport.height + "-workbench.png");
                readings.matrix.push({ skin, viewport, resized, layout, timeline: { cacheHeight: timeline.cacheHeight, cacheState: timeline.cacheState } });
              }
            }
            if (fClippedCombos.length > 0) {
              block("F", "真实项目下顶栏 6 个阶段 Tab 零省略失败（M4 继承断言回归，产品缺陷）", { combos: fClippedCombos });
            }
            await resizeWindow(app, page, 1280, 800);
          } catch (error) {
            block("F", "三皮肤双视口场景执行失败", { error: String(error && error.message ? error.message : error) });
          }
        }
      }
    }
  } finally {
    if (app) {
      try {
        await app.close();
      } catch (error) {
        console.log("[close] " + String(error && error.message ? error.message : error));
      }
    }
  }

  /* ==================================================== 配置隔离后验 */
  const after = REAL_CONFIGS.map((item) => ({ label: item.label, file: item.file, sha256: sha256(item.file) }));
  console.log("[sha256 after] " + JSON.stringify(after, null, 2));
  const sha = before.map((entry, index) => ({
    label: entry.label,
    file: entry.file,
    before: entry.sha256,
    after: after[index].sha256,
    equal: entry.sha256 === after[index].sha256,
  }));
  for (const entry of sha) {
    check("S", "真实配置未被改动：" + entry.label, entry.equal, { before: entry.before, after: entry.after });
  }

  const failed = checks.filter((entry) => !entry.pass);
  const verdict = failed.length === 0 && blocked.length === 0 && consoleErrors.length === 0 ? "pass" : blocked.length > 0 ? "blocked" : "fail";
  const result = {
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    verdict,
    totals: {
      checks: checks.length,
      failed: failed.length,
      consoleErrors: consoleErrors.length,
      blocked: blocked.length,
      screenshots: screenshots.length,
    },
    sha256: sha,
    launch: readings.launch,
    checks,
    readings,
    screenshots,
    consoleErrors,
    blocked,
    isolated: { dir: isolated.dir, configPath: isolated.configPath, source: media ? media.source : null, seed },
  };
  const metricsPath = path.join(evidenceDir, "e2e-metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log("[metrics] " + metricsPath);

  const groupNames = {
    "0-launch": "0 起窗",
    "0-fixture": "0 夹具",
    A: "A 时间轴（Proxy / 缩放 / 时间码 / 飞梭）",
    B: "B 历史栈跨步",
    F7: "F7 字幕编辑历史",
    C: "C 崩溃恢复",
    D: "D 导出队列（1.5x / HWENC 软解 / 更换目录 / 重试）",
    E: "E 底栏硬件与诊断弹层",
    F: "F 三皮肤双视口",
    S: "S 真实配置隔离",
  };
  const groups = [...new Set(checks.map((entry) => entry.group))];
  const groupRows = groups.map((group) => {
    const list = checks.filter((entry) => entry.group === group);
    return "| " + (groupNames[group] || group) + " | " + list.length + " | " + list.filter((entry) => entry.pass).length + " | " + list.filter((entry) => !entry.pass).length + " |";
  });
  const report = [
    "# M5 真窗 E2E 证据包",
    "",
    "- 生成时间：" + result.generatedAt,
    "- 耗时：" + Math.round(result.durationMs / 1000) + "s",
    "- 判定：" + (verdict === "pass" ? "PASS" : blocked.length > 0 ? "BLOCKED（产品缺陷，待写者修复）" : "FAIL"),
    "- 环境：Electron " + electronVersion + " / Node " + process.version + " / Python " + PYTHON_EXE,
    "- 隔离目录：" + isolated.dir,
    "- 复现命令：cd desktop; node e2e/m5/run.mjs",
    "",
    "## 断言汇总",
    "",
    "| 组 | 总数 | 通过 | 失败 |",
    "|---|---:|---:|---:|",
    ...groupRows,
    "",
    "合计：" + checks.length + " 项，失败 " + failed.length + "，console error " + consoleErrors.length + "，BLOCKED " + blocked.length + "，截图 " + screenshots.length + " 张。",
    "",
    ...(blocked.length > 0
      ? [
          "## BLOCKED 产品缺陷",
          "",
          ...blocked.flatMap((entry) => [
            "### " + entry.group + "｜" + entry.title,
            "",
            "```json",
            JSON.stringify(entry.evidence, null, 2),
            "```",
            "",
          ]),
        ]
      : []),
    "## 关键读数",
    "",
    "- 真实四份配置 sha256 前后逐字一致：" + (sha.every((entry) => entry.equal) ? "是" : "否") + "。",
    "- Proxy：media.proxy.ensure -> status=" + (readings.proxy && readings.proxy.status ? readings.proxy.status.status : "n/a") + "；缓存色条 data-state=" + (readings.proxy && readings.proxy.cache ? readings.proxy.cache.readyReading.cacheState : "n/a") + "，高度=" + (readings.proxy && readings.proxy.cache ? readings.proxy.cache.readyReading.cacheHeight : "n/a") + "。",
    "- Alt+wheel 指针锚定误差：" + (readings.timeline ? readings.timeline.anchorErrorPx : "n/a") + "px。",
    "- 历史栈：操作前 " + (readings.history ? readings.history.before.total : "n/a") + " 条 -> 操作后 " + (readings.history ? readings.history.after.total : "n/a") + " 条；跨步回退=" + (readings.history ? readings.history.jumpedBack : "n/a") + "；前进=" + (readings.history ? readings.history.jumpedForward : "n/a") + "。",
    "- 切片：初态 count=" + (readings.history && readings.history.clip ? readings.history.clip.initial.count : "n/a") + "，ranges=" + (readings.history && readings.history.clip ? JSON.stringify(readings.history.clip.initial.ranges) : "n/a") + "；分割后 count=" + (readings.history && readings.history.clip ? readings.history.clip.split.count : "n/a") + "，ranges=" + (readings.history && readings.history.clip ? JSON.stringify(readings.history.clip.split.ranges) : "n/a") + "；历史条目=" + (readings.history && readings.history.clip && readings.history.clip.historyEntry ? readings.history.clip.historyEntry.label : "n/a") + "；Ctrl+Z/Shift+Z=" + (readings.history && readings.history.clip && readings.history.clip.keyboardUndo ? readings.history.clip.keyboardUndo.count + "→" + (readings.history.clip.keyboardRedo || {}).count : "n/a") + "；clip.export job=" + (readings.history && readings.history.clip && readings.history.clip.export ? readings.history.clip.export.jobId : "n/a") + " status=" + (readings.history && readings.history.clip && readings.history.clip.export && readings.history.clip.export.job ? readings.history.clip.export.job.status : "n/a") + " bytes=" + (readings.history && readings.history.clip && readings.history.clip.export ? readings.history.clip.export.bytes : "n/a") + "。",
    "- 恢复卡：dirty true -> restore 后 " + (readings.recovery && readings.recovery.afterRestore ? readings.recovery.afterRestore.dirty : "n/a") + "；discard 后 " + (readings.recovery && readings.recovery.afterDiscard ? readings.recovery.afterDiscard.dirty : "n/a") + "；恢复后 playhead=" + (readings.recovery && readings.recovery.timeline ? readings.recovery.timeline.playhead : "n/a") + "（" + (readings.recovery && readings.recovery.timeline ? readings.recovery.timeline.playheadSec : "n/a") + "s），io=" + (readings.recovery && readings.recovery.timeline ? readings.recovery.timeline.io : "n/a") + "。",
    "- 导出队列：enqueue queued=" + (readings.exportQueue && readings.exportQueue.enqueue ? JSON.stringify(readings.exportQueue.enqueue.queued) : "n/a") + "；软解 force_software=" + (readings.exportQueue && readings.exportQueue.final && readings.exportQueue.final.hwItem ? String(readings.exportQueue.final.hwItem.force_software) : "n/a") + "；真实软解产物 status=" + (readings.exportQueue && readings.exportQueue.final && readings.exportQueue.final.hwItem ? readings.exportQueue.final.hwItem.status : "n/a") + "，bytes=" + (readings.exportQueue && readings.exportQueue.realSoftPath ? readings.exportQueue.realSoftPath.bytes : "n/a") + "，ffprobe duration=" + (readings.exportQueue && readings.exportQueue.realSoftPath && readings.exportQueue.realSoftPath.probe ? readings.exportQueue.realSoftPath.probe.formatDuration : "n/a") + "，codec=" + (readings.exportQueue && readings.exportQueue.realSoftPath && readings.exportQueue.realSoftPath.probe ? readings.exportQueue.realSoftPath.probe.videoCodec : "n/a") + "；build_args 含 -c:v libx264=" + (readings.exportQueue && readings.exportQueue.final ? String(readings.exportQueue.final.builderArgs.includes("-c:v libx264")) : "n/a") + "；更换目录新条目 status=" + (readings.exportQueue && readings.exportQueue.changeOutput && readings.exportQueue.changeOutput.changedItem ? readings.exportQueue.changeOutput.changedItem.status : "n/a") + "，estimated_bytes=" + (readings.exportQueue && readings.exportQueue.changeOutput && readings.exportQueue.changeOutput.changedItem ? readings.exportQueue.changeOutput.changedItem.estimated_bytes : "n/a") + "，params 探针=" + (readings.exportQueue && readings.exportQueue.changeOutput ? String(readings.exportQueue.changeOutput.paramsPreserved) : "n/a") + "；failed 重试 status=" + (readings.exportQueue && readings.exportQueue.failedRetry && readings.exportQueue.failedRetry.item ? readings.exportQueue.failedRetry.item.status : "n/a") + "。",
    "- F7 字幕编辑历史：编辑前 " + (readings.subtitleHistory ? readings.subtitleHistory.beforeCount : "n/a") + " 段 -> 编辑后 " + (readings.subtitleHistory ? readings.subtitleHistory.afterCount : "n/a") + " 段；Ctrl+Z 后 " + (readings.subtitleHistory ? readings.subtitleHistory.undoCount : "n/a") + " 段；Ctrl+Shift+Z 后 " + (readings.subtitleHistory ? readings.subtitleHistory.redoCount : "n/a") + " 段；条目=" + (readings.subtitleHistory && readings.subtitleHistory.entry ? readings.subtitleHistory.entry.label + " / " + readings.subtitleHistory.entry.summary + " / " + readings.subtitleHistory.entry.scope : "n/a") + "。",
    "- 底栏：encoder=" + (readings.hardware ? readings.hardware.badgeKey : "n/a") + " / cuda=" + (readings.hardware ? readings.hardware.cudaState : "n/a") + " / disk=" + (readings.hardware ? readings.hardware.diskText : "n/a") + "。",
    "",
    "## 截图",
    "",
    ...screenshots.map((entry) => "- " + entry.file + "（" + entry.width + "x" + entry.height + "，" + entry.bytes + "B）"),
    "",
    "## 未验证 / 环境边界",
    "",
    "- 色条绿色要求 proxy 与 audio.peaks 波形两条腿都 ready；本机源视频带音轨，实测两条腿均就绪。换无音轨素材时该断言会落回 non-ready，这是产品定义而非测试豁免。",
    "- 硬件徽章按 system.hardware.summary 的实际值动态匹配；本机实际 encoder_active=" + (readings.hardware ? readings.hardware.badgeKey : "unknown") + "。不同 GPU 机器上徽章 key 会不同，断言不写死 nvenc。",
    "- 软解重试链路：首跑由受控 Python 夹具经产品同一条 ffmpeg 归因链注入 h264_nvenc no capable devices，页面显示 HWENC_SESSION_LIMIT；点击行内按钮后，第二次由产品自己的 build_args(force_software=True) 真正执行 ffmpeg，产出 libx264 文件（ffprobe 可读，编码 " + (readings.exportQueue && readings.exportQueue.realSoftPath && readings.exportQueue.realSoftPath.probe ? readings.exportQueue.realSoftPath.probe.videoCodec : "n/a") + "，时长 " + (readings.exportQueue && readings.exportQueue.realSoftPath && readings.exportQueue.realSoftPath.probe ? readings.exportQueue.realSoftPath.probe.formatDuration : "n/a") + "s，" + (readings.exportQueue && readings.exportQueue.realSoftPath ? readings.exportQueue.realSoftPath.bytes : "n/a") + "B）。",
    "- 环境边界：本机 detect_encoder 实测 h264_nvenc 可用且真实 nvenc 编码 exit 0，无法自然制造 GPU 会话耗尽；因此首跑失败为受控注入，不是真实 GPU 会话失败。第二次真实软解文件、命令行参数与队列终态均为实测。",
    "",
  ].join("\n");
  const reportPath = path.join(evidenceDir, "report.md");
  fs.writeFileSync(reportPath, report + "\n", "utf8");
  console.log("[report] " + reportPath);
  const genReport = spawnSync(PYTHON_EXE, [path.join(here, "gen_report.py")], {
    cwd: repo,
    encoding: "utf8",
  });
  if (genReport.status !== 0) {
    genReportOk = false;
    console.error("[gen-report] " + String(genReport.stderr || genReport.stdout || "failed"));
  } else {
    console.log("[gen-report] " + String(genReport.stdout || "").trim());
  }
  console.log(
    "[m5-e2e] VERDICT " + (verdict === "pass" ? "PASS" : blocked.length > 0 ? "BLOCKED" : "FAIL") +
      " checks=" + checks.length + " failed=" + failed.length +
      " blocked=" + blocked.length + " consoleErrors=" + consoleErrors.length +
      " screenshots=" + screenshots.length,
  );
  for (const entry of failed) console.log("[failed] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  for (const entry of consoleErrors) console.log("[console-error] " + entry.kind + " :: " + entry.text);
  for (const entry of blocked) console.log("[blocked] " + entry.group + " :: " + entry.title + " :: " + JSON.stringify(entry.evidence));

  if (!genReportOk) exitCode = 2;
  else if (verdict === "pass") exitCode = 0;
  else if (blocked.length > 0) exitCode = 2;
  else exitCode = 1;
  process.exitCode = exitCode;
  return exitCode;
}
main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exit(2);
});
