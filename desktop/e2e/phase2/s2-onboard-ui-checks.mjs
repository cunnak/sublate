#!/usr/bin/env node
/**
 * e2e/phase2/s2-onboard-ui-checks.mjs —— Phase 2 S2 唯一入口：首次启动向导 + 零 key 本机模型探测 +
 * 内置示例素材 + 设置页增强，全在一个真窗口里跑完。
 * ---------------------------------------------------------------------------
 * 这个文件是**三合一**：原 s2-onboard-ui-interact.mjs 与 s2-onboard-visual.mjs 已并入并删除。
 * 一条命令、一个产物目录（build/accept/phase2_s2/ui/），不再有 ui-interact/ 或 onboard-visual/ 子目录。
 *
 * 分组：
 *   A   真窗口就绪（wb-workbench 挂载 + wbDesktop 桥可用）
 *   A2  首启自动进向导（真机断言 4c-a）：ui.onboarded=false -> hash 自己变成 #/onboard，
 *       且 app.onboard.first_run === true —— 跳转的依据在服务端，不是脚本手动改 hash。
 *   V   向导页视觉合同（DESIGN.md）：扁平无渐变/发光/滤镜、字号 ≤ 4 档且 ≥ 12px、
 *       圆角最大 8px、嵌套圆角 < 外层圆角、导轨 5 步、进度分母 == 药丸数。
 *   B–F llm.local.probe 四档真探（有模型 / 无模型 / 地址被拒 / 服务没开 / 可用），
 *       断言 mock 真的被打了、读数由 mock 状态驱动而非进程内缓存。
 *   G   app.demo.import 端到端（RPC 层：imported=1 + 拷盘 + library.get 读回）。
 *   L2  素材库空态「导入示例素材」（真机断言 4c-d）：先删空库，再真指针点空态按钮，
 *       library.list 读回 demo_intro 且 asset_count > 0，空态块随之消失。
 *   J   向导第 4 步「大模型」预设卡：点一下真的落进 llm.providers（数量 +1、协议/地址/models 对）。
 *   K   「测试连接」三类失败归因（真机断言 4c-c）：401 / 404 / 超时，三条读数两两不同，
 *       且渲染出来的那句话里**不含 Electron IPC 内部串**（t15 修复的行为锁，见下）。
 *   K2  rehydrateRpcError 纯函数锁（不需要窗口）：IPC 形状的消息能还原出 code、
 *       OfflineError 不被覆盖、已带 code 的不被降级、无码时原对象原样返回。
 *       这一组的牙是往 rpc.ts 的 invoke() 里摘掉 rehydrate 那一次调用（见 t16 交付读数）。
 *   K3  error-message.ts 的 {message} 字面量锁（不需要窗口）：模板带占位符的三个码
 *       （VALIDATION / NOT_FOUND / INTERNAL）必须既不带字面量、又真的带上后端原话；
 *       外加空 message 不留空悬冒号、msg_params.message 压过后端原文、无码路径不被带坏；
 *       第七条是**另一类锁** —— 断 zh-CN.ts 的数据形状：{message} 必须都在模板末尾，
 *       因为 fill() 剥占位符时会连它前面那个冒号一起剥，那只在末尾时才正确。
 *       t17 修的就是这个缺陷，而 K/K2 一条都锁不住它（那两组的判据在 t15 就成立了）。
 *       这一组直接 import 仓库里的 i18n/*.ts（不铺镜像、不复刻实现），靠同目录的
 *       ts-resolve-loader.mjs 兜住 error-message.ts 里那个不带扩展名的 `from "./index"`。
 *   L   向导第 2 步「ASR 模型」切换（真机断言 4c-b）：点「用这个」后 transcribe.model 真的变；
 *       镜像源下拉能选且 model_mirror 真的变。
 *   M   向导第 5 步「内置示例素材」按钮可点且重复导入幂等。
 *   N   双皮肤（ark / exhibition）四张截图：向导页两张 + 设置页「模型」Tab 两张
 *       （设置页那两张必须同时有 llm-toolkit 与 asr-manager 且高度 > 0）。
 *   H   download.yt_dlp_path 写 / 读回 / 清空三次读数。
 *   I   storage.ffmpeg_dir 热重载（restart 不含 ffmpeg）+ server.port 正对照。
 *   Z   全程零 console.error / pageerror。
 *
 * 为什么 mock 必须同时会两种形状：
 *   - 探测走 Ollama 的 GET /api/tags -> {"models":[{"name":...}]}；
 *     写成 OpenAI 的 {"data":[...]} 或换 /v1/models 会拿到 HTTP 404，读数是
 *     reachable=true + error="HTTP 404" + available=false —— 长得像「服务在跑但没有模型」，
 *     会把四档探测假绿掉。
 *   - 「测试连接」走 OpenAI 的 POST /v1/chat/completions，按 state.mode 回 401 / 404 / 不回应。
 *   两者共用同一个 http 服务、同一个端口，靠路径分流。
 *
 * 隔离：与 e2e/m6/run.mjs 同一套做法 —— 复制真实 config.yaml、改写 storage 段，
 * 再显式注入 ui.onboarded=false / transcribe.model / llm.timeout_seconds=3（三处都为了
 * 让断言不依赖真实配置里「恰好没有这个键」），落在 %TEMP% 下的一次性目录里，跑完删干净。
 * 真实 ~/.video-workbench 只读不写。
 *
 * 运行（**仓库根**，不是 desktop/）：
 *   node desktop/e2e/phase2/s2-onboard-ui-checks.mjs
 * 退出码：0 = PASS；1 = 有红；2 = 环境起不来（编译失败 / 缺 playwright-core / 缺 electron.exe / 起窗失败）。
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { register } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// K3 组要 import 真实的 i18n/error-message.ts，而它内部写的是裸相对导入 `from "./index"`。
// Node 的 ESM 解析器不做 TS 风格的补扩展名，直接 import 会 ERR_MODULE_NOT_FOUND。
// loader 住在仓库里（同目录 ts-resolve-loader.mjs），由本脚本自己注册 ——
// 不靠外部 --import 参数，也不靠任何人的 %TEMP%，任何人 clone 下来就能跑。
register(new URL("./ts-resolve-loader.mjs", import.meta.url).href, import.meta.url);

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const repo = path.resolve(desktop, "..");
const outRoot = path.join(repo, "build", "accept", "phase2_s2", "ui");
const electronExe = path.join(desktop, "node_modules", "electron", "dist", "electron.exe");
const MAIN_SRC = path.join(desktop, "electron", "main.ts");
const MAIN_JS = path.join(desktop, "dist-electron", "electron", "main.js");
const TSC_BIN = path.join(desktop, "node_modules", "typescript", "bin", "tsc");

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(group, name, pass, detail) {
  checks.push({ group, name, pass: Boolean(pass), detail: detail === undefined ? null : detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + " :: " + JSON.stringify(detail === undefined ? null : detail));
  return Boolean(pass);
}

function block(group, title, evidence) {
  blocked.push({ group, title, evidence });
  console.log("[BLOCKED] " + group + " :: " + title + " :: " + JSON.stringify(evidence));
}

function scrub(text) {
  let value = String(text == null ? "" : text);
  for (const prefix of [os.homedir(), repo, desktop]) value = value.split(prefix).join("<PATH>");
  return value;
}

async function shot(page, name) {
  fs.mkdirSync(outRoot, { recursive: true });
  const file = path.join(outRoot, name);
  await page.screenshot({ path: file, animations: "disabled" });
  const bytes = fs.readFileSync(file);
  const info = { name, path: path.relative(repo, file).split(path.sep).join("/"), bytes: bytes.length };
  screenshots.push(info);
  console.log("[shot] " + name + " " + bytes.length + "B");
  return info;
}

// ---------------------------------------------------------------- 编译（两条腿）
/**
 * 编译新鲜度守卫。**两条腿，少一条就有一类假绿。**
 *
 *   腿一（电子主进程）：dist-electron/electron/main.js 对 electron/main.ts 的 mtime。
 *   腿二（渲染层）：desktop/dist/index.html 对 desktop/src 下 .ts/.tsx/.css 的最新 mtime。
 *
 * 为什么腿二必须有：electron/main.ts 的窗口是 win.loadFile(dist/index.html) —— 加载的是
 * **渲染层 bundle**，而渲染层只有 vite build 才会更新。只守主进程的话，任何人改了
 * desktop/src/** 忘了重建，E2E 就在上一版渲染层上全绿；而 dist/ 是 git-ignored 的，
 * git 里完全看不见这件事，review 也发现不了。（gate-runner 查实，不是推测。）
 *
 * 返回值只有四个读数，gate-runner 要引用它：
 *   "reused"            两条腿都新鲜，一次都没编
 *   "rebuilt:electron"  只重编了主进程
 *   "rebuilt:renderer"  只重编了渲染层
 *   "rebuilt:both"      两条腿都旧，都重编了
 */
function ensureCompiled() {
  const electronStale = !fs.existsSync(MAIN_JS) || fs.statSync(MAIN_JS).mtimeMs < fs.statSync(MAIN_SRC).mtimeMs;
  const rendererStale = rendererIsStale();
  if (!electronStale && !rendererStale) {
    console.log("[build] reused (electron fresh, renderer fresh)");
    return "reused";
  }
  if (electronStale) buildElectron();
  if (rendererStale) buildRenderer();
  const reading = electronStale && rendererStale ? "rebuilt:both" : electronStale ? "rebuilt:electron" : "rebuilt:renderer";
  console.log("[build] " + reading + " (electronStale=" + electronStale + " rendererStale=" + rendererStale + ")");
  return reading;
}

/** 渲染层落后于源码吗：比 desktop/src 下 .ts/.tsx/.css 的最新 mtime 与 dist/index.html。 */
function rendererIsStale() {
  const indexHtml = path.join(desktop, "dist", "index.html");
  if (!fs.existsSync(indexHtml)) return true;
  const indexMtime = fs.statSync(indexHtml).mtimeMs;
  let newest = 0;
  let newestFile = "";
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > newest) {
          newest = mtime;
          newestFile = full;
        }
      }
    }
  };
  walk(path.join(desktop, "src"));
  if (newest > indexMtime) {
    console.log("[build] renderer stale: " + path.relative(repo, newestFile).split(path.sep).join("/") + " newer than dist/index.html");
    return true;
  }
  return false;
}

function buildElectron() {
  if (!fs.existsSync(TSC_BIN)) throw new Error("typescript not installed: " + TSC_BIN);
  execFileSync(process.execPath, [TSC_BIN, "-p", "tsconfig.electron.json"], { cwd: desktop, stdio: "inherit" });
  if (!fs.existsSync(MAIN_JS)) throw new Error("build produced no " + MAIN_JS);
}

/**
 * 直接调 vite 的 bin，不走 `npm run build:renderer`。
 * 无 shell 环境下 npm 脚本那一层不稳（run-script 要自己找 shell），而
 * execFileSync 起 node + vite.js 是确定的。
 */
function buildRenderer() {
  const viteBin = path.join(desktop, "node_modules", "vite", "bin", "vite.js");
  if (!fs.existsSync(viteBin)) throw new Error("vite not installed: " + viteBin + " —— 渲染层没法重编，不许静默跳过");
  execFileSync(process.execPath, [viteBin, "build"], { cwd: desktop, stdio: "inherit" });
  if (!fs.existsSync(path.join(desktop, "dist", "index.html"))) {
    throw new Error("renderer build produced no dist/index.html");
  }
}

// ---------------------------------------------------------------- mock 服务
/**
 * 真 http 服务，不是 stub 函数。同一个端口同时扮演两个角色，靠路径分流：
 *
 *   ① 本机模型探测（Ollama 形状）  GET  /api/tags      -> {"models":[{"name":…}]}
 *      LM Studio 那一头钉在 /empty/api/tags，永远回空列表 —— 这样 count 不依赖
 *      「本机有没有人真的开着 LM Studio」，读数在任何机器上都一样。
 *      /v1/models 也按 OpenAI 形状回一份，避免有人拿它当探测地址时假绿。
 *
 *   ② 「测试连接」（OpenAI 形状）  POST /v1/chat/completions
 *      按 state.chatMode 回三种失败：401 / 404 / 永不回应。
 *      永不回应那条必须真的把连接挂着不 end()，否则客户端不会走 timeout 分支
 *      （ChatClient 的 TimeoutError 只在 socket 真超时时抛，秒回 200 会读成成功）。
 *
 * state.mode 与 state.chatMode 都由脚本在本进程里翻，所以四种探测状态 + 三种
 * 连接失败共用同一次 Electron 启动 —— 不必为每个状态再起一次窗（一次约 20-30s）。
 */
function createMockOllama() {
  const MODELS = [
    { name: "qwen2.5:7b", model: "qwen2.5:7b", modified_at: "2025-01-01T00:00:00Z", size: 4661224676, digest: "sha256:0000", details: { family: "qwen2", parameter_size: "7B", quantization_level: "Q4_K_M" } },
    { name: "llama3.2:3b", model: "llama3.2:3b", modified_at: "2025-01-02T00:00:00Z", size: 2019393189, digest: "sha256:1111", details: { family: "llama", parameter_size: "3B", quantization_level: "Q4_K_M" } },
  ];
  const state = { mode: "models", chatMode: "ok", hits: 0, chatHits: 0, paths: [], hung: [] };
  const server = http.createServer((req, res) => {
    const url = String(req.url || "");
    state.hits += 1;
    state.paths.push(url);
    res.setHeader("Content-Type", "application/json; charset=utf-8");

    if (url.indexOf("/chat/completions") >= 0) {
      state.chatHits += 1;
      if (state.chatMode === "timeout") {
        // 挂住不回：把 socket 记下来，close() 时统一销毁，避免 close 永久 pending。
        state.hung.push(res);
        return;
      }
      if (state.chatMode === "401") {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: { message: "Incorrect API key provided", type: "invalid_request_error", code: "invalid_api_key" } }));
        return;
      }
      if (state.chatMode === "404") {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { message: "The model does not exist", type: "invalid_request_error", code: "model_not_found" } }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion", created: 0, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 } }));
      return;
    }

    if (url.indexOf("/v1/models") >= 0) {
      res.statusCode = 200;
      res.end(JSON.stringify({ object: "list", data: MODELS.map((item) => ({ id: item.name, object: "model", created: 0, owned_by: "mock" })) }));
      return;
    }

    const empty = url.indexOf("/empty/api/tags") >= 0 || state.mode === "empty";
    res.statusCode = 200;
    res.end(JSON.stringify({ models: empty ? [] : MODELS }));
  });
  return {
    state,
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve(server.address().port));
    }),
    close: () => new Promise((resolve) => {
      for (const res of state.hung) {
        try { res.destroy(); } catch { /* 已断开就算了 */ }
      }
      state.hung.length = 0;
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      server.close(() => resolve());
    }),
    get port() {
      const addr = server.address();
      return addr && typeof addr === "object" ? addr.port : 0;
    },
  };
}

// ---------------------------------------------------------------- 隔离配置
/**
 * 只重定向 storage 段 + 显式注入三个断言依赖的键，其余原样照抄真实 config.yaml。
 *
 * 为什么三个键必须注入、不能"靠真实配置里恰好是什么"：
 *   ui.onboarded: false          —— 真配置里**没有**这个键（缺省即 false，但那是 dataclass 缺省，
 *                                   不是文件内容）；不写进文件，断言就变成"读的是代码缺省值"。
 *   transcribe.model             —— 真配置里**整段 transcribe 都没有**，不注入就没得切。
 *   llm.timeout_seconds: 3       —— 真配置是 900；超时归因那条要等 3 次重试 + 退避，
 *                                   900 秒会挂死整条 E2E。降到 3 秒后实测约 12.6 秒返回。
 * 每个注入都自带"注入后必须读到"的自证，注入失败当场抛，不留给后面假绿。
 */
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-s2-" + tag + "-"));
  const storage = path.join(dir, "storage");
  for (const child of ["media", "cache", "models", "bin", "export", "logs"]) fs.mkdirSync(path.join(storage, child), { recursive: true });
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
  const realYamlPath = path.join(os.homedir(), ".video-workbench", "config.yaml");
  if (!fs.existsSync(realYamlPath)) throw new Error("baseline config not found: " + realYamlPath);
  const realYaml = fs.readFileSync(realYamlPath, "utf8");

  // ---- ① storage 段整段换掉（原有的 2 个键会被这 7 个替换，多的键是给 media/cache 用的）
  const yamlBlock = "storage:\n" + Object.keys(paths).map((key) => "  " + key + ": " + quote(paths[key]) + "\n").join("");
  let isolatedYaml = realYaml.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, yamlBlock);
  if (isolatedYaml === realYaml) throw new Error("config.yaml storage block was not rewritten");

  // ---- ② ui.onboarded: false（首启重定向的开关；已存在同名键就先剔掉，避免 YAML 重复键）
  if (!/^ui:\n/m.test(isolatedYaml)) throw new Error("config.yaml has no ui section to inject onboarded into");
  isolatedYaml = isolatedYaml.replace(/^ui:\n((?:[ \t]+[^\n]*\n)*)/m, (whole, inner) => {
    const kept = inner.split("\n").filter((line) => line.trim() !== "" && !/^\s*onboarded\s*:/.test(line));
    return "ui:\n" + (kept.length ? kept.join("\n") + "\n" : "") + "  onboarded: false\n";
  });

  // ---- ③ transcribe.model：真配置没有这一段，要么改已有键，要么整段补上
  if (/^transcribe:\n/m.test(isolatedYaml)) {
    isolatedYaml = isolatedYaml.replace(/^transcribe:\n((?:[ \t]+[^\n]*\n)*)/m, (whole, inner) => {
      const kept = inner.split("\n").filter((line) => line.trim() !== "" && !/^\s*model\s*:/.test(line));
      return "transcribe:\n" + (kept.length ? kept.join("\n") + "\n" : "") + '  model: "large-v3-turbo"\n';
    });
  } else {
    if (!isolatedYaml.endsWith("\n")) isolatedYaml += "\n";
    isolatedYaml += 'transcribe:\n  model: "large-v3-turbo"\n';
  }

  // ---- ④ llm.timeout_seconds: 3（只影响超时归因那一条，别的断言不看这个键）
  if (!/^llm:\n/m.test(isolatedYaml)) throw new Error("config.yaml has no llm section to inject timeout_seconds into");
  isolatedYaml = isolatedYaml.replace(/^llm:\n((?:[ \t]+[^\n]*\n)*)/m, (whole, inner) => {
    const lines = inner.split("\n").filter((line) => line.trim() !== "");
    const index = lines.findIndex((line) => /^\s*timeout_seconds\s*:/.test(line));
    if (index >= 0) lines[index] = "  timeout_seconds: 3";
    else lines.push("  timeout_seconds: 3");
    return "llm:\n" + lines.join("\n") + "\n";
  });

  // ---- 注入自证：三处都在文件里，且各自只有一份（重复键会被 PyYAML 静默取末条，等于断言打在别的值上）
  const count = (pattern) => (isolatedYaml.match(pattern) || []).length;
  if (!/^  onboarded: false$/m.test(isolatedYaml) || count(/^\s*onboarded\s*:/gm) !== 1) throw new Error("ui.onboarded was not injected exactly once");
  if (!/^  model: "large-v3-turbo"$/m.test(isolatedYaml) || count(/^\s*model\s*:/gm) < 1) throw new Error("transcribe.model was not injected");
  if (!/^  timeout_seconds: 3$/m.test(isolatedYaml) || count(/^\s*timeout_seconds\s*:/gm) !== 1) throw new Error("llm.timeout_seconds was not injected exactly once");

  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(configPath, isolatedYaml, "utf8");
  const profileDir = path.join(dir, "electron-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  const scrubber = (text) => text.split(asPosix(dir)).join("<ISO>").split(dir).join("<ISO>");
  if (scrubber(isolatedYaml).includes(os.homedir())) throw new Error("isolated config still points at the real home directory");
  return { dir, configPath, storage, profileDir };
}

// ---------------------------------------------------------------- 起窗
async function launchWorkbench(env, userDataDir) {
  const { _electron: electron } = await import("playwright-core");
  let app = null;
  let page = null;
  let launchError = null;
  let attempts = 0;
  for (let attempt = 1; attempt <= 2 && !app; attempt += 1) {
    attempts = attempt;
    try {
      app = await electron.launch({ executablePath: electronExe, args: ["--user-data-dir=" + userDataDir, desktop], cwd: desktop, env, timeout: 180000 });
      console.log("[launch] app launched (attempt " + attempt + ")");
      page = await app.firstWindow({ timeout: 120000 });
      page.setDefaultTimeout(25000);
      page.on("console", (message) => { if (message.type() === "error") consoleErrors.push({ kind: "console", text: scrub(message.text()) }); });
      page.on("pageerror", (error) => consoleErrors.push({ kind: "pageerror", text: scrub(error.message) }));
    } catch (error) {
      launchError = scrub(error && error.message ? error.message : error);
      app = null;
      page = null;
      console.log("[launch] attempt " + attempt + " failed: " + launchError.split("\n")[0]);
      if (attempt < 2) await delay(2500);
    }
  }
  return { app, page, launchError, attempts };
}

async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  let snapshot = null;
  while (Date.now() < deadline) {
    snapshot = await page.evaluate(() => ({
      readyState: document.readyState,
      workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
      stageTabs: document.querySelectorAll("[data-stage-tab]").length,
      skin: document.documentElement.dataset.skin || null,
      hasBridge: Boolean(window.wbDesktop),
    })).catch(() => snapshot);
    if (snapshot && snapshot.workbenchNodes > 0) break;
    await delay(250);
  }
  await delay(600);
  return snapshot;
}

/**
 * 真 IPC：渲染层 window.wbDesktop.rpc -> preload -> ipcMain("wb:rpc") -> Named Pipe -> Python。
 * sidecar 只把 envelope.data 回给渲染层（app/sidecar.py 的 "result": envelope.get("data")），
 * 所以这里拿到的就是 llm.local.probe 的 {"probed":[...],"count":N}，没有 ok/data 外壳。
 */
async function rpc(page, method, params) {
  return page.evaluate(([name, payload]) => window.wbDesktop.rpc(name, payload), [method, params === undefined ? null : params]);
}

function byName(probed, name) {
  return (probed || []).find((item) => item && item.name === name) || null;
}

/** 轮询到 hash 变成目标值；返回最后一次读到的 hash（超时也返回，由调用方断言）。 */
async function waitHash(page, want, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 30000);
  let seen = null;
  while (Date.now() < deadline) {
    seen = await page.evaluate(() => window.location.hash).catch(() => seen);
    if (seen === want) return seen;
    await delay(200);
  }
  return seen;
}

/** 轮询到选择器出现且高度 > 0；返回 {found, height}。 */
async function waitBox(page, selector, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);
  let last = { found: false, height: 0 };
  while (Date.now() < deadline) {
    last = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false, height: 0 };
      const box = el.getBoundingClientRect();
      return { found: true, height: Math.round(box.height), width: Math.round(box.width) };
    }, selector).catch(() => last);
    if (last.found && last.height > 0) return last;
    await delay(250);
  }
  return last;
}

/** 读一个元素的文本（读不到回空串），用来轮询「页面上的报错变了没有」。 */
async function readText(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return el ? String(el.textContent || "").trim() : "";
  }, selector).catch(() => "");
}

/** 轮询到 selector 指向的元素不再是 disabled（测试按钮在跑的时候会 disabled）。 */
async function waitEnabled(page, selector, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 60000);
  let last = null;
  while (Date.now() < deadline) {
    last = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false, disabled: null };
      return { found: true, disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true" };
    }, selector).catch(() => last);
    if (last && last.found && last.disabled === false) return last;
    await delay(300);
  }
  return last;
}

/**
 * 拿一个「刚被关掉、没人监听」的回环端口。
 * 为什么要真占再放：写死一个数字（比如 11434）时，本机真开着 Ollama 就会把
 * 「服务没开」那一档探成绿的 —— 这一档的全部意义就是「连得上但连不通」，
 * 端口必须是这一次运行里确定没人在听的那个。
 */
async function createDeadPort() {
  const server = http.createServer((req, res) => {
    res.statusCode = 500;
    res.end("");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * 从 PATH 里找 ffmpeg.exe 所在目录 —— 不 shell out。
 * 沙箱下 spawnSync 带管道 stdio 会 EPERM（phase1 的 s1-nle-ui-checks.mjs 因此绕道
 * fs.openSync），这里干脆纯 fs 扫描，零子进程。
 */
function findFfmpegDir() {
  const exts = String(process.env.PATHEXT || ".EXE").split(";").filter(Boolean);
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, "ffmpeg" + ext);
      try {
        if (fs.statSync(candidate).isFile()) return dir;
      } catch (error) {
        /* 这个目录没有，看下一个 */
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- 主流程
async function main() {
  const generatedAt = new Date().toISOString();
  let build = "skipped";
  let isolated = null;
  let mock = null;
  let app = null;
  let probeFirst = null;
  let mockPort = 0;

  try {
    build = ensureCompiled();
  } catch (error) {
    block("build", "electron 主进程编译失败", { error: scrub(error && error.message ? error.message : error) });
    writeResult(generatedAt, "BLOCKED", "build failed", [], build, 0, null);
    console.log("S2_ONBOARD_CHECKS=BLOCKED");
    process.exitCode = 2;
    return;
  }

  if (!fs.existsSync(electronExe)) {
    block("env", "electron.exe 不存在", { electronExe: scrub(electronExe) });
    writeResult(generatedAt, "BLOCKED", "electron.exe missing", [], build, 0, null);
    console.log("S2_ONBOARD_CHECKS=BLOCKED");
    process.exitCode = 2;
    return;
  }
  try {
    await import("playwright-core");
  } catch (error) {
    block("env", "playwright-core 不可解析（应在 desktop/e2e/node_modules 下）", { error: scrub(error && error.message ? error.message : error) });
    writeResult(generatedAt, "BLOCKED", "playwright-core missing", [], build, 0, null);
    console.log("S2_ONBOARD_CHECKS=BLOCKED");
    process.exitCode = 2;
    return;
  }

  try {
    mock = createMockOllama();
    mockPort = await mock.listen();
    const ollamaUrl = "http://127.0.0.1:" + mockPort + "/api/tags";
    const lmstudioUrl = "http://127.0.0.1:" + mockPort + "/empty/api/tags";
    console.log("[mock] listening on 127.0.0.1:" + mockPort + " ollama=" + ollamaUrl + " lmstudio=" + lmstudioUrl);

    isolated = makeIsolatedConfig("onboard");
    const env = { ...process.env, WB_CONFIG: isolated.configPath, WB_OLLAMA_PROBE_URL: ollamaUrl, WB_LMSTUDIO_PROBE_URL: lmstudioUrl };
    delete env.ELECTRON_RUN_AS_NODE;

    const launched = await launchWorkbench(env, isolated.profileDir);
    app = launched.app;
    const page = launched.page;
    if (!page) {
      block("launch", "真 Electron 窗口没起来", { attempts: launched.attempts, error: launched.launchError });
      writeResult(generatedAt, "BLOCKED", "launch failed: " + String(launched.launchError || ""), [], build, mockPort, null);
      console.log("S2_ONBOARD_CHECKS=BLOCKED");
      process.exitCode = 2;
      return;
    }

    // ================================================================ A2：首启自动进向导（真机断言 4c-a）
    // 依据在服务端：App.tsx 的 effect 只在工作台路由上调 app.onboard，
    // 拿到 first_run === true 才把 hash 改成 #/onboard。
    // 所以「窗口自己停在 #/onboard」这件事本身就证明：
    //   ① 隔离配置里的 ui.onboarded: false 真被后端读到了；
    //   ② 那条 effect 真的跑了（不是脚本手改 hash 假装）。
    // 顺序有讲究：必须先断 first_run，再 app.onboard.done，否则读数已经翻成 false 就无从判别。
    const firstRunHash = await waitHash(page, "#/onboard", 45000);
    const firstRunBox = await waitBox(page, '[data-testid="onboard-page"]', 15000);
    const firstRunReport = await rpc(page, "app.onboard", { runtime: "electron" }).catch(() => null);
    check("A2", "首启自动跳转：没被脚本碰过，hash 自己变成 #/onboard",
      firstRunHash === "#/onboard", { hash: firstRunHash, bootHash: "#/" });
    check("A2", "首启自动跳转：向导页真的挂上了（不是只改了地址栏）",
      firstRunBox.found === true && firstRunBox.height > 0, firstRunBox);
    check("A2", "首启自动跳转的依据是后端 first_run === true（ui.onboarded 读到了 false）",
      Boolean(firstRunReport) && firstRunReport.first_run === true,
      { first_run: firstRunReport && firstRunReport.first_run, ready: firstRunReport && firstRunReport.ready, done: firstRunReport && firstRunReport.done });

    // 收尾：写 onboarded=true，再复探一次 —— 这条是上一条的正对照（证明 first_run 不是恒 true）。
    const doneRaw = await rpc(page, "app.onboard.done", { skipped: true });
    const afterDoneReport = await rpc(page, "app.onboard", { runtime: "electron" }).catch(() => null);
    check("A2", "走完向导后 onboarded 落盘、first_run 翻成 false（正对照：不是恒 true）",
      Boolean(doneRaw) && doneRaw.onboarded === true
      && Boolean(afterDoneReport) && afterDoneReport.first_run === false,
      { done: doneRaw, first_run_after: afterDoneReport && afterDoneReport.first_run });

    await page.evaluate(() => { window.location.hash = "#/"; });
    const ready = await waitWorkbench(page);
    check("A", "真窗口就绪：wb-workbench 节点存在且 wbDesktop 桥可用",
      Boolean(ready) && ready.workbenchNodes > 0 && ready.hasBridge === true, ready);
    await shot(page, "00-workbench.png");

    // ---- 状态 1：mock 有 2 个模型
    mock.state.mode = "models";
    const hitsBefore = mock.state.hits;
    const raw = await rpc(page, "llm.local.probe", {});
    probeFirst = raw;
    const hitsAfter = mock.state.hits;

    check("B", "llm.local.probe 返回 {probed,count} 且不抛", Boolean(raw) && Array.isArray(raw.probed) && typeof raw.count === "number", { count: raw && raw.count, probed: raw && raw.probed && raw.probed.length });
    check("B", "mock 真的被打了（探测链路是发请求，不是读缓存）", hitsAfter > hitsBefore && mock.state.paths.some((item) => item.indexOf("/api/tags") >= 0), { hitsBefore, hitsAfter, paths: mock.state.paths.slice(-4) });
    check("B", "count === 1（只有 Ollama 有模型，LM Studio 那一头是空的）", raw && raw.count === 1, { count: raw && raw.count });

    const ollama = byName(raw && raw.probed, "Ollama");
    const lmstudio = byName(raw && raw.probed, "LM Studio");
    check("C", "Ollama：reachable=true / available=true / models 2 条", Boolean(ollama) && ollama.reachable === true && ollama.available === true && Array.isArray(ollama.models) && ollama.models.length === 2, ollama);
    check("C", "Ollama：模型 id 与 label 就是 /api/tags 里那两个", Boolean(ollama) && JSON.stringify((ollama.models || []).map((item) => item.id)) === JSON.stringify(["qwen2.5:7b", "llama3.2:3b"]) && (ollama.models || []).every((item) => item.label === item.id), ollama && ollama.models);
    check("C", "Ollama：注入只换探测地址，base_url 仍是产品默认 /v1（前端建卡用的那个）", Boolean(ollama) && ollama.base_url === "http://127.0.0.1:11434/v1" && ollama.protocol === "openai" && ollama.error === "", ollama && { base_url: ollama.base_url, protocol: ollama.protocol, error: ollama.error });
    check("C", "LM Studio：可达但 0 模型 -> available=false 且文案是那一句",
      Boolean(lmstudio) && lmstudio.reachable === true && lmstudio.available === false && Array.isArray(lmstudio.models) && lmstudio.models.length === 0 && lmstudio.error === "服务在跑，但没有已下载的模型", lmstudio);

    // ---- 状态 2：mock 翻成「服务在跑，但没有已下载的模型」
    mock.state.mode = "empty";
    const emptyRaw = await rpc(page, "llm.local.probe", {});
    const ollamaEmpty = byName(emptyRaw && emptyRaw.probed, "Ollama");
    check("D", "无模型态：count === 0 且 Ollama available=false", Boolean(emptyRaw) && emptyRaw.count === 0 && Boolean(ollamaEmpty) && ollamaEmpty.available === false, { count: emptyRaw && emptyRaw.count, ollama: ollamaEmpty });
    check("D", "无模型态：reachable 仍为 true、error 指明是「没有模型」而不是连不上",
      Boolean(ollamaEmpty) && ollamaEmpty.reachable === true && ollamaEmpty.error === "服务在跑，但没有已下载的模型", ollamaEmpty && { reachable: ollamaEmpty.reachable, error: ollamaEmpty.error });

    // ---- 状态 3：翻回来，证明读数是 mock 状态驱动
    mock.state.mode = "models";
    const backRaw = await rpc(page, "llm.local.probe", {});
    const ollamaBack = byName(backRaw && backRaw.probed, "Ollama");
    check("E", "翻回有模型后再次 count === 1、models 2 条（不是进程内缓存）", Boolean(backRaw) && backRaw.count === 1 && Boolean(ollamaBack) && (ollamaBack.models || []).length === 2, { count: backRaw && backRaw.count, models: ollamaBack && ollamaBack.models });

// ================================================================ F：四档探测状态
    // 四档的真源是 video_workbench/infra/llm.py 的 _probe_one：
    //   ① 非回环地址 -> 直接拒绝，一次网络动作都不发（所以 latency_ms 恒 0）
    //   ② 回环但没人监听 -> 真连一次，失败（所以 latency_ms > 0）
    //   ③ 服务在跑但 0 模型 -> reachable=true / available=false
    //   ④ 有模型 -> available=true
    // 判据只断这四个布尔与延迟，**不匹配 error 里的中文文案**（文案会随人改）。
    const deadPortA = await createDeadPort();
    const deadPortB = await createDeadPort();

    // ---- 档 1：地址被拒（两个目标都给非回环地址 -> mock 一次都不该被碰）
    // 判据为什么是 `<= 1` 而不是 `=== 0`：拒绝路径确实一次网络动作都不发，但
    // _probe_one 里给 latency_ms 赋值的地方是 _fail 的
    // int((time.monotonic() - started) * 1000) —— 取整不是「恒 0」的保证，
    // 机器被抢占时理论上能算出 1。实测本机恒 0，档 2 是 ~650 ms，
    // 两者差三个量级，所以 `<= 1` 既不损失判别力，也不会哪天假红一次。
    // 真正结构性的是下一条「mock 零命中」：拒绝发生在建连之前，所以对端收不到请求。
    const hitsBeforeGuard = mock.state.hits;
    const guardRaw = await rpc(page, "llm.local.probe", {
      ollama_url: "http://93.184.216.34:11434/api/tags",
      lmstudio_url: "http://93.184.216.34:1234/v1/models",
    });
    const guardOllama = byName(guardRaw && guardRaw.probed, "Ollama");
    const guardLm = byName(guardRaw && guardRaw.probed, "LM Studio");
    check("F", "档1 地址被拒：reachable=false 且 latency_ms <= 1（约等于零耗时，请求根本没发出去）",
      Boolean(guardOllama) && guardOllama.reachable === false && guardOllama.latency_ms <= 1
      && Boolean(guardLm) && guardLm.reachable === false && guardLm.latency_ms <= 1,
      { ollama: guardOllama && { reachable: guardOllama.reachable, latency_ms: guardOllama.latency_ms, models: (guardOllama.models || []).length, available: guardOllama.available },
        lmstudio: guardLm && { reachable: guardLm.reachable, latency_ms: guardLm.latency_ms, available: guardLm.available },
        count: guardRaw && guardRaw.count });
    check("F", "档1 地址被拒：mock 零命中（拒绝发生在建连之前，不是「连了再判」）",
      mock.state.hits === hitsBeforeGuard, { hitsBefore: hitsBeforeGuard, hitsAfter: mock.state.hits });
    check("F", "档1 地址被拒：count === 0 且 error 非空（拒绝必须留话说）",
      Boolean(guardRaw) && guardRaw.count === 0 && String(guardOllama && guardOllama.error || "").length > 0,
      { count: guardRaw && guardRaw.count, errorLen: String(guardOllama && guardOllama.error || "").length });

    // ---- 档 2：服务没开（回环 + 本次运行里确定没人监听的端口）
    // 与档 1 的分界就在延迟量级：这里真的去连了，实测 ~620-660 ms（= LOCAL_PROBE_TIMEOUT 0.6s）。
    const deadRaw = await rpc(page, "llm.local.probe", {
      ollama_url: "http://127.0.0.1:" + deadPortA + "/api/tags",
      lmstudio_url: "http://127.0.0.1:" + deadPortB + "/v1/models",
    });
    const deadOllama = byName(deadRaw && deadRaw.probed, "Ollama");
    const deadLm = byName(deadRaw && deadRaw.probed, "LM Studio");
    check("F", "档2 服务没开：reachable=false 且 latency_ms > 0（真的去连过，耗时记在延迟里）",
      Boolean(deadOllama) && deadOllama.reachable === false && deadOllama.latency_ms > 0
      && Boolean(deadLm) && deadLm.reachable === false && deadLm.latency_ms > 0,
      { deadPorts: [deadPortA, deadPortB],
        ollama: deadOllama && { reachable: deadOllama.reachable, latency_ms: deadOllama.latency_ms, models: (deadOllama.models || []).length, available: deadOllama.available },
        lmstudio: deadLm && { reachable: deadLm.reachable, latency_ms: deadLm.latency_ms, available: deadLm.available },
        count: deadRaw && deadRaw.count });
    check("F", "档2 服务没开：count === 0（连不上不算「找到一套能用的模型」）",
      Boolean(deadRaw) && deadRaw.count === 0, { count: deadRaw && deadRaw.count });

    // ---- 档 3：有服务没模型（mock 翻 empty）
    mock.state.mode = "empty";
    const noModelRaw = await rpc(page, "llm.local.probe", {
      ollama_url: "http://127.0.0.1:" + mockPort + "/api/tags",
      lmstudio_url: "http://127.0.0.1:" + mockPort + "/empty/api/tags",
    });
    const noModelOllama = byName(noModelRaw && noModelRaw.probed, "Ollama");
    check("F", "档3 有服务没模型：reachable=true / available=false / models 空",
      Boolean(noModelOllama) && noModelOllama.reachable === true && noModelOllama.available === false && (noModelOllama.models || []).length === 0,
      { reachable: noModelOllama && noModelOllama.reachable, available: noModelOllama && noModelOllama.available, models: noModelOllama && (noModelOllama.models || []).length, latency_ms: noModelOllama && noModelOllama.latency_ms, count: noModelRaw && noModelRaw.count });
    check("F", "档3 有服务没模型：count === 0（服务在跑 ≠ 有模型可用）",
      Boolean(noModelRaw) && noModelRaw.count === 0, { count: noModelRaw && noModelRaw.count });

    // ---- 档 4：可用（mock 翻回 models）
    mock.state.mode = "models";
    const okRaw = await rpc(page, "llm.local.probe", {
      ollama_url: "http://127.0.0.1:" + mockPort + "/api/tags",
      lmstudio_url: "http://127.0.0.1:" + mockPort + "/empty/api/tags",
    });
    const okOllama = byName(okRaw && okRaw.probed, "Ollama");
    check("F", "档4 可用：available=true / reachable=true / models 2 条 / count === 1",
      Boolean(okOllama) && okOllama.available === true && okOllama.reachable === true && (okOllama.models || []).length === 2 && Boolean(okRaw) && okRaw.count === 1,
      { reachable: okOllama && okOllama.reachable, available: okOllama && okOllama.available, models: okOllama && (okOllama.models || []).length, latency_ms: okOllama && okOllama.latency_ms, count: okRaw && okRaw.count });

    // ================================================================ G：内置示例素材端到端
    // app.demo.import 一次做完：拷 resources/demo/demo_intro.mp4 进 media_root -> 真导入建项目。
    // 只断「返回 ok」是自证；必须再用 library.get 按 project_id 读回来，证明库里真有这一行。
    const demoRaw = await rpc(page, "app.demo.import", {});
    const demoId = String(demoRaw && demoRaw.project_id || "");
    check("G", "app.demo.import：ok/imported=1/project_id 非空",
      Boolean(demoRaw) && demoRaw.imported === 1 && demoId.length > 0,
      { project_id: demoId, name: demoRaw && demoRaw.name, imported: demoRaw && demoRaw.imported, skipped_reason: demoRaw && demoRaw.skipped_reason, path: demoRaw && demoRaw.path });
    check("G", "app.demo.import：项目名就是 demo_intro（Path(path).stem，不是硬编码的另一份）",
      Boolean(demoRaw) && demoRaw.name === "demo_intro", { name: demoRaw && demoRaw.name });
    check("G", "app.demo.import：拷进 media_root 的文件真的落盘了",
      Boolean(demoRaw) && fs.existsSync(String(demoRaw.path || "")) && fs.statSync(String(demoRaw.path || "")).size > 0,
      { path: demoRaw && demoRaw.path, bytes: demoRaw && demoRaw.path && fs.existsSync(demoRaw.path) ? fs.statSync(demoRaw.path).size : 0 });

    let demoProject = null;
    try {
      const got = await rpc(page, "library.get", { id: demoId });
      demoProject = got && got.project ? got.project : null;
    } catch (error) {
      demoProject = null;
      console.log("[warn] library.get failed: " + scrub(error && error.message ? error.message : error));
    }
    check("G", "library.get 按 project_id 读回：项目真实存在、name === demo_intro、source 资产在册",
      Boolean(demoProject) && demoProject.id === demoId && demoProject.title === "demo_intro"
      && Array.isArray(demoProject.assets) && demoProject.assets.some((item) => item && item.kind === "source"),
      { id: demoProject && demoProject.id, title: demoProject && demoProject.title, source_kind: demoProject && demoProject.source_kind, kinds: demoProject && demoProject.kinds, asset_count: demoProject && demoProject.asset_count, missing: demoProject && demoProject.missing });

    // ================================================================ H：settings.put 的 yt_dlp_path 三次读回
    // 断「没抛」是最松的一条；这里断三次读回的实际值，证明写进去的真的是那一串。
    const ytdlpPath = isolated.storage.split(path.sep).join("/") + "/bin/yt-dlp.exe";
    const putYtdlp = await rpc(page, "app.settings.put", { values: { download: { yt_dlp_path: ytdlpPath } } });
    const getYtdlp1 = await rpc(page, "app.settings.get", {});
    check("H", "yt_dlp_path 写入：put 返回体里就是那一串",
      Boolean(putYtdlp) && Boolean(putYtdlp.settings) && putYtdlp.settings.download && putYtdlp.settings.download.yt_dlp_path === ytdlpPath,
      { wrote: ytdlpPath, putReadback: putYtdlp && putYtdlp.settings && putYtdlp.settings.download && putYtdlp.settings.download.yt_dlp_path, saved: putYtdlp && putYtdlp.saved, restart: putYtdlp && putYtdlp.restart });
    check("H", "yt_dlp_path 读回：settings.get 与 put 同值（不是只在响应里回显）",
      Boolean(getYtdlp1) && getYtdlp1.download && getYtdlp1.download.yt_dlp_path === ytdlpPath,
      { expected: ytdlpPath, got: getYtdlp1 && getYtdlp1.download && getYtdlp1.download.yt_dlp_path });

    const putEmpty = await rpc(page, "app.settings.put", { values: { download: { yt_dlp_path: "" } } });
    const getYtdlp2 = await rpc(page, "app.settings.get", {});
    check("H", "yt_dlp_path 清空：再写空串后读回是空串（归一化没把空值变成别的）",
      Boolean(putEmpty) && Boolean(putEmpty.settings) && putEmpty.settings.download && putEmpty.settings.download.yt_dlp_path === ""
      && Boolean(getYtdlp2) && getYtdlp2.download && getYtdlp2.download.yt_dlp_path === "",
      { putReadback: putEmpty && putEmpty.settings && putEmpty.settings.download && putEmpty.settings.download.yt_dlp_path, got: getYtdlp2 && getYtdlp2.download && getYtdlp2.download.yt_dlp_path });

    // ================================================================ I：FFmpeg 目录热重载
    // 产品承诺是「改 ffmpeg 目录不用重启」。config.NEEDS_RESTART 只有 ("server",)，
    // 所以 storage.ffmpeg_dir 的写必须不进 restart 列表；再拿 server 当正对照，
    // 证明 restart 不是恒空（否则这条判据就是永真）。
    const ffmpegDir = findFfmpegDir() || path.join(isolated.storage, "bin");
    const putFfmpeg = await rpc(page, "app.settings.put", { values: { storage: { ffmpeg_dir: ffmpegDir } } });
    check("I", "storage.ffmpeg_dir 写入：restart 里不含 ffmpeg（改目录不用重启）",
      Boolean(putFfmpeg) && Array.isArray(putFfmpeg.restart) && putFfmpeg.restart.indexOf("ffmpeg") < 0 && putFfmpeg.restart.length === 0,
      { wrote: ffmpegDir, restart: putFfmpeg && putFfmpeg.restart, readback: putFfmpeg && putFfmpeg.settings && putFfmpeg.settings.storage && putFfmpeg.settings.storage.ffmpeg_dir });
    check("I", "storage.ffmpeg_dir 写入：读回值就是刚写的那一条路径",
      Boolean(putFfmpeg) && Boolean(putFfmpeg.settings) && putFfmpeg.settings.storage && putFfmpeg.settings.storage.ffmpeg_dir === ffmpegDir,
      { expected: ffmpegDir, got: putFfmpeg && putFfmpeg.settings && putFfmpeg.settings.storage && putFfmpeg.settings.storage.ffmpeg_dir });

    const putServer = await rpc(page, "app.settings.put", { values: { server: { port: 8819 } } });
    check("I", "正对照：写 server.port 时 restart === [\"server\"]（证明上一条不是恒空）",
      Boolean(putServer) && Array.isArray(putServer.restart) && putServer.restart.length === 1 && putServer.restart[0] === "server",
      { restart: putServer && putServer.restart, readbackPort: putServer && putServer.settings && putServer.settings.server && putServer.settings.server.port });
    const putServerBack = await rpc(page, "app.settings.put", { values: { server: { port: 8818 } } });
    check("I", "正对照复位：server.port 写回 8818",
      Boolean(putServerBack) && putServerBack.settings && putServerBack.settings.server && putServerBack.settings.server.port === 8818,
      { readbackPort: putServerBack && putServerBack.settings && putServerBack.settings.server && putServerBack.settings.server.port, restart: putServerBack && putServerBack.restart });

    // ================================================================ J：向导第 4 步「大模型」预设卡
    // 只断「按钮存在」是自证；这里断点了之后 llm.providers 真的多了一张卡，
    // 且卡上的协议 / 地址 / 模型是预设自己带的那一份（不是空壳）。
    await page.evaluate(() => { window.location.hash = "#/onboard"; });
    await waitBox(page, '[data-testid="onboard-page"]', 20000);
    await page.click('[data-testid="onboard-step-llm"]');
    const llmBox = await waitBox(page, '[data-testid="llm-toolkit"]', 20000);
    check("J", "向导第 4 步挂上了 llm-toolkit", llmBox.found === true && llmBox.height > 0, llmBox);

    const beforeLlm = await rpc(page, "app.settings.get", {});
    const beforeCount = ((beforeLlm && beforeLlm.llm && beforeLlm.llm.providers) || []).length;
    const addVisible = await page.evaluate(() => Boolean(document.querySelector('[data-testid="llm-add-deepseek"]')));
    if (!addVisible) {
      await page.click('[data-testid="llm-add-toggle"]');
      await delay(500);
    }
    const addReady = await waitBox(page, '[data-testid="llm-add-deepseek"]', 10000);
    check("J", "「添加服务商」里能点到 deepseek 预设", addReady.found === true && addReady.height > 0, addReady);
    await page.click('[data-testid="llm-add-deepseek"]');
    await delay(2500);

    const afterLlm = await rpc(page, "app.settings.get", {});
    const afterProviders = (afterLlm && afterLlm.llm && afterLlm.llm.providers) || [];
    const deepseekCard = afterProviders.find((item) => String(item && item.base_url || "").indexOf("deepseek") >= 0) || null;
    check("J", "点预设后 llm.providers 真的多了一张卡（不是只弹了个提示）",
      afterProviders.length === beforeCount + 1 && Boolean(deepseekCard),
      { before: beforeCount, after: afterProviders.length, ids: afterProviders.map((item) => item && item.id) });
    check("J", "预设卡带的是它自己的协议 / 地址 / 模型，api_key 留空等用户填",
      Boolean(deepseekCard) && deepseekCard.protocol === "openai"
      && String(deepseekCard.base_url).endsWith("/v1")
      && Array.isArray(deepseekCard.models) && deepseekCard.models.length >= 1 && Boolean(deepseekCard.models[0])
      && deepseekCard.api_key === "",
      deepseekCard && { protocol: deepseekCard.protocol, base_url: deepseekCard.base_url, models: deepseekCard.models, api_key: deepseekCard.api_key });

    // ================================================================ K：「测试连接」三类失败归因（真机断言 4c-c）
    // 这条断言的对象是**渲染出来的那句话**，不是 err.code。
    // 历史：err.code 曾经在 ipcRenderer.invoke 这一跳丢掉（sidecar-client 设的 .code/.detail
    // 不被 shell-ipc 重新序列化，Electron 只保留 message），于是界面直接把
    //   连接失败：Error invoking remote method 'wb:rpc': Error: [LLM_AUTH] 大模型鉴权失败…
    // 摆给用户 —— Electron 内部方法名 + Python 码，两个都是实现细节。
    // t15 在 system/rpc.ts 里补了 rehydrateRpcError，从消息串把 [CODE] 还原回 err.code，
    // 归因键才走得到。所以这里的判据升级成「用户看得见的那句话里不许出现那两样东西」，
    // 仍然不是「文案等于某句中文」（不硬编码中文，扫描器也不会因此多一条基线）。
    const mockCardBaseUrl = "http://127.0.0.1:" + mockPort + "/v1";
    const putCard = await rpc(page, "app.settings.put", {
      values: {
        llm: {
          ...(afterLlm && afterLlm.llm ? afterLlm.llm : {}),
          providers: afterProviders.concat([{
            id: "",
            name: "Mock Local",
            protocol: "openai",
            base_url: mockCardBaseUrl,
            api_key: "k",
            models: ["mock-chat"],
            profile: "cloud_standard",
            thinking_protocol: "auto",
            concurrency: 0,
            optimize_batch_size: 0,
            translate_batch_size: 0,
            json_mode: false,
            local_gpu: null,
          }]),
        },
      },
    });
    const savedCards = (putCard && putCard.settings && putCard.settings.llm && putCard.settings.llm.providers) || [];
    const mockSaved = savedCards.find((item) => String(item && item.base_url || "") === mockCardBaseUrl) || null;
    check("K", "先把 mock 服务商存进配置（测试连接打的是卡片自己的地址与密钥）",
      Boolean(mockSaved) && Boolean(mockSaved.id) && mockSaved.api_key === "k",
      mockSaved && { id: mockSaved.id, base_url: mockSaved.base_url, models: mockSaved.models, api_key: mockSaved.api_key });
    const mockSlug = String(mockSaved && mockSaved.id || "");
    const testSel = '[data-testid="llm-provider-test-' + mockSlug + '"]';

    // 重挂一次 toolkit，让卡片列表读到刚写进去的那张卡
    await page.click('[data-testid="onboard-step-ffmpeg"]');
    await delay(400);
    await page.click('[data-testid="onboard-step-llm"]');
    const testBox = await waitBox(page, testSel, 20000);
    check("K", "mock 服务商的「测试连接」按钮在 DOM 里且可点", testBox.found === true && testBox.height > 0, { selector: testSel, box: testBox });

    /** 点一次测试连接，等页面上的报错换成本次那一句，返回读到的文本。 */
    async function runTestConnection(chatMode) {
      mock.state.chatMode = chatMode;
      const before = await readText(page, '[role="alert"]');
      await waitEnabled(page, testSel, 90000);
      await page.click(testSel);
      const deadline = Date.now() + 120000;
      let text = before;
      while (Date.now() < deadline) {
        await delay(400);
        text = await readText(page, '[role="alert"]');
        const state = await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          return el ? { found: true, disabled: el.disabled === true } : { found: false, disabled: null };
        }, testSel).catch(() => ({ found: false, disabled: null }));
        if (text && text !== before && state.disabled === false) break;
      }
      return text;
    }

    const text401 = await runTestConnection("401");
    const text404 = await runTestConnection("404");
    const textTimeout = await runTestConnection("timeout");
    mock.state.chatMode = "ok";

    // 三条行为锁，断的都是「用户看得见的那句话」里不许出现什么，不是某个中文字面量。
    // ① 是这次修复的核心：修复前渲染出来的是
    //    「连接失败：Error invoking remote method 'wb:rpc': Error: [LLM_AUTH] …」——
    //    Electron 内部方法名 + Python 码直接摆给用户。① 红了就说明 IPC 内部串又漏到界面上了。
    // ② 是同一件事的另一半：后端码也不许出现在界面上（它只该在 err.code 里，用来选归因键）。
    // ③ 保留原来的「两两不同」：三个归因键渲染成三句不同的话，不是同一句兜底文案套三种尾巴。
    const IPC_LEAK = "Error invoking remote method";
    const CODE_LEAK = "[LLM_";
    const allTexts = { auth: text401, bad: text404, timeout: textTimeout };
    for (const [tag, text] of Object.entries(allTexts)) {
      check("K", tag + " 那句话里不含 Electron IPC 内部串（修复前泄漏的就是它）",
        text.length > 0 && text.indexOf(IPC_LEAK) < 0, { tag, text });
    }
    for (const [tag, text] of Object.entries(allTexts)) {
      check("K", tag + " 那句话里不含后端错误码字面量（码只该在 err.code 里选归因键）",
        text.indexOf(CODE_LEAK) < 0, { tag, text });
    }
    check("K", "三类失败在界面上两两不同（三个归因键各渲染成一句话，不是同一句兜底文案）",
      text401 !== text404 && text404 !== textTimeout && text401 !== textTimeout,
      { len401: text401.length, len404: text404.length, lenTimeout: textTimeout.length });
    check("K", "三类失败都没落成「成功」提示（llm-notice 只在成功时出现）",
      (await page.evaluate(() => Boolean(document.querySelector('[data-testid="llm-notice"]')))) === false,
      { notice: await readText(page, '[data-testid="llm-notice"]') });

    // ================================================================ K2：rehydrateRpcError 纯函数锁
    // 上面那三条是「端到端看得见」的锁，红了不知道是渲染层没还原、还是归因键没接上。
    // 这一组直接把 system/rpc.ts 的函数拿进来单测（不需要窗口，node 24 直接 import .ts）：
    // 谁把还原逻辑删了/改坏了，这里会先红，而且红得指名道姓。
    const rpcModule = await import("file:///" + path.join(desktop, "src", "system", "rpc.ts").split(path.sep).join("/"));
    const rehydrate = rpcModule.rehydrateRpcError;
    const OfflineErrorClass = rpcModule.OfflineError;
    const OFFLINE_CODE = rpcModule.OFFLINE_CODE;

    // IPC 跨进程之后渲染层真正拿到的东西：一个普通 Error，只有 message。
    const ipcShaped = () => new Error(IPC_LEAK + " 'wb:rpc': Error: [LLM_AUTH] backend text");
    const restored = rehydrate(ipcShaped());
    check("K2", "IPC 形状的消息能还原出 code（LLM_AUTH）",
      restored && restored.code === "LLM_AUTH", { code: restored && restored.code, message: restored && restored.message });

    const restoredTimeout = rehydrate(new Error("[LLM_TIMEOUT] backend text"));
    check("K2", "还原的是消息里那个码本身，不是写死的某个值",
      restoredTimeout && restoredTimeout.code === "LLM_TIMEOUT", { code: restoredTimeout && restoredTimeout.code });

    const offline = new OfflineErrorClass();
    const offlineAfter = rehydrate(offline);
    check("K2", "OfflineError 不被覆盖（同一对象返回，code 仍是 OFFLINE）",
      offlineAfter === offline && offlineAfter.code === OFFLINE_CODE, { same: offlineAfter === offline, code: offlineAfter && offlineAfter.code });

    const alreadyCoded = Object.assign(new Error("[LLM_AUTH] backend text"), { code: "NETWORK" });
    const alreadyAfter = rehydrate(alreadyCoded);
    check("K2", "已经带非空 code 的不被降级成正则命中的那个（NETWORK 不该变成 LLM_AUTH）",
      alreadyAfter === alreadyCoded && alreadyAfter.code === "NETWORK", { same: alreadyAfter === alreadyCoded, code: alreadyAfter && alreadyAfter.code });

    const noCode = new Error("plain failure without a code");
    check("K2", "消息里没有码时原对象原样返回（不凭空造 code）",
      rehydrate(noCode) === noCode && rehydrate(noCode).code === undefined, { same: rehydrate(noCode) === noCode });

    // 牙齿不在这里伪造。这一组的牙是**真的**：把 system/rpc.ts 里 rehydrateRpcError 的
    // 那次调用去掉（或把正则改坏），上面四条会立刻红——实测记录见 t16 交付正文。
    // 在脚本里再写一个「换成永不匹配的正则」的副本，测的只是副本，是自证式假牙，所以不写。

    // ================================================================ K3：error-message.ts 的 {message} 字面量锁
    // t17 修的是一个真缺陷：err.<code> 命中带 {message} 的模板时，后端真实原因被替换成
    // 字面量 {message}，用户看到「参数不合法：{message}」。修法在 i18n/error-message.ts。
    //
    // 为什么 K/K2 锁不住它：K 组断的是「不含 'Error invoking remote method'」「不含 '[LLM_'」，
    // 那两件事 t15 落地时就成立了；K2 断的是 system/rpc.ts 的 rehydrateRpcError。
    // 三个非 LLM_* 的码（VALIDATION / NOT_FOUND / INTERNAL）喂给 K 组那两条形状，noIPC 与
    // noLLMcode 全是 true —— 也就是说 t17 回滚了，K 组一条都不会红。所以必须单独有这一组。
    //
    // 零裸中文：下面那几个「后端原文」在 i18n 里不存在（它们是测试输入，不是模板），
    // 所以用码点拼。注释可以写中文（scan_bare_cjk 先剥注释），字符串里不许有。
    const cp = (...codes) => String.fromCharCode(...codes);
    const MSG_ABS_PATH = cp(36755, 20986, 30446, 24405, 24517, 39035, 26159, 32477, 23545, 36335, 24452);
    const MSG_PROJECT_MISSING = cp(39033, 30446, 32, 112, 106, 95, 97, 98, 99, 32, 19981, 23384, 22312);
    const MSG_KEY_ERROR = cp(75, 101, 121, 69, 114, 114, 111, 114, 58, 32, 116, 105, 116, 108, 101);
    const MSG_BACKEND_RAW = cp(21518, 31471, 21407, 25991);
    const MSG_FROM_PARAMS = cp(26469, 33258, 21442, 25968);
    const LITERAL_PLACEHOLDER = "{message}";

    // 直接 import 仓库里的真实现（不是镜像、不是复刻）。裸相对导入由脚本顶部注册的
    // ts-resolve-loader.mjs 兜住，所以这里拿到的就是 desktop/src/i18n/error-message.ts 本体。
    const i18nDir = path.join(desktop, "src", "i18n");
    const emModule = await import("file:///" + path.join(i18nDir, "error-message.ts").split(path.sep).join("/"));
    const resolveRpcError = emModule.resolveRpcError;
    const brief = (value) => {
      const text = String(value === undefined || value === null ? value : value);
      return text.length > 80 ? text.slice(0, 80) + "…" : text;
    };
    /** 三个「模板带占位符的码」共用同一套两半断言：不许漏字面量 + 必须带上后端原话。 */
    const templateCases = [
      { tag: "VALIDATION", code: "VALIDATION", message: MSG_ABS_PATH },
      { tag: "NOT_FOUND", code: "NOT_FOUND", message: MSG_PROJECT_MISSING },
      { tag: "INTERNAL", code: "INTERNAL", message: MSG_KEY_ERROR },
    ];
    for (const item of templateCases) {
      const rendered = resolveRpcError({ code: item.code, message: item.message });
      // 两半都要断：只断「不含 {message}」会被「把整句模板删成空串」骗过；
      // 只断「含后端原文」会被「干脆只回后端原文、丢掉归因前缀」骗过。
      check("K3", item.tag + " 渲染结果既不带 {message} 字面量、又真的带上了后端原话",
        typeof rendered === "string"
        && rendered.indexOf(LITERAL_PLACEHOLDER) < 0
        && rendered.indexOf(item.message) >= 0,
        { tag: item.tag, rendered: brief(rendered), expectContains: brief(item.message) });
    }

    // t17 的 DANGLING_MESSAGE 是「连冒号一起剥」：message 为空时宁可只剩「参数不合法」，
    // 也不留「参数不合法：」这种空悬冒号。
    const emptyRendered = resolveRpcError({ code: "VALIDATION", message: "" });
    check("K3", "message 为空时不漏 {message}、也不留空悬冒号",
      typeof emptyRendered === "string"
      && emptyRendered.indexOf(LITERAL_PLACEHOLDER) < 0
      && !/[：:]$/.test(emptyRendered.trim())
      && emptyRendered.trim().length > 0,
      { rendered: brief(emptyRendered), tailChar: emptyRendered.trim().slice(-1) });

    // 优先级锁：msg_params.message 是后端结构化给的多语言参数，必须压过后端原文。
    // 反过来也能红 —— 如果哪天有人把 varsFor 的优先顺序调反，这条立刻红。
    const paramRendered = resolveRpcError({
      code: "VALIDATION",
      message: MSG_BACKEND_RAW,
      msg_params: { message: MSG_FROM_PARAMS },
    });
    check("K3", "msg_params.message 压过后端原文（优先顺序反了这条就红）",
      typeof paramRendered === "string"
      && paramRendered.indexOf(MSG_FROM_PARAMS) >= 0
      && paramRendered.indexOf(MSG_BACKEND_RAW) < 0,
      { rendered: brief(paramRendered), usedParams: paramRendered.indexOf(MSG_FROM_PARAMS) >= 0, leakedRaw: paramRendered.indexOf(MSG_BACKEND_RAW) >= 0 });

    // 回归锁：没有码的普通异常不许被这条修复带坏（原样返回，不套模板、不加前缀）。
    const plainMessage = "plain failure no code";
    const plainRendered = resolveRpcError(new Error(plainMessage));
    check("K3", "无码的普通异常原样返回（t17 没把无码路径带坏）",
      plainRendered === plainMessage, { rendered: brief(plainRendered), exact: plainRendered === plainMessage });

    // K3-7：位置前提锁。上面六条断的是 error-message.ts 的**行为**；这一条断的是
    // zh-CN.ts 的**数据形状**，两类锁不能合并。
    //
    // 为什么需要它：fill() 剥未填值占位符用的是
    //   /\s*[：:]\s*\{message\}|\{message\}/g
    // 「连 {message} 前面那个冒号一起剥掉」这个做法**只在 {message} 位于模板末尾时才正确**。
    // 谁把 {message} 挪到中间（比如「{message}：参数不合法」），剥掉冒号会把后面的内容一起吃掉，
    // 而上面六条一条都不会红 —— 它们喂的是带 message 的输入，走的是「有值就不剥」那一支。
    // 现读 9 个键全都在末尾，所以今天无影响；但那是巧合，不是契约，此前没有任何断言守着它。
    const zhModule = await import("file:///" + path.join(i18nDir, "zh-CN.ts").split(path.sep).join("/"));
    const PLACEHOLDER = "{message}";
    const misplaced = [];
    let placeholderKeys = 0;
    for (const [key, value] of Object.entries(zhModule.zhCN)) {
      if (typeof value !== "string" || value.indexOf(PLACEHOLDER) < 0) continue;
      placeholderKeys += 1;
      const tail = value.slice(value.indexOf(PLACEHOLDER) + PLACEHOLDER.length).trim();
      if (tail !== "") misplaced.push({ key, tail: tail.length > 40 ? tail.slice(0, 40) + "…" : tail });
    }
    check("K3", "{message} 在每个模板里都位于末尾（fill 的「连冒号一起剥」只在这个前提下正确）",
      placeholderKeys > 0 && misplaced.length === 0,
      { placeholderKeys, misplaced });

    // 这一组的牙是真的，而且**分工可以逐个量出来**（做法：%TEMP% 下复制一份 i18n，改完用
    // 一个只重定向 error-message.ts / zh-CN.ts 解析的 loader 跑本脚本；仓库里那份一个字节不动）。
    // 实测读数，三次各只动一处：
    //   ① fill() 退回 HEAD 形状（直接 t(key, vars)，不剥占位符）→ 只红 K3-4 一条；
    //      因为 K3-1..3 喂的是「有 message」的输入，走的是 fill() 里「有值就原样返回」那一支。
    //   ② varsFor() 退回 HEAD 形状（不把 err.message 兜进 vars）→ 红 K3-1..K3-3 三条，
    //      K3-4 仍绿（它本来就该渲染成没有冒号的短句）。
    //   ③ 整份 error-message.ts 退回 HEAD → 红 4 条（K3-1..K3-4）。
    //   K3-7 断的是 zh-CN.ts 的数据形状，上面三种改法都不动它 —— 预期如此，不是没牙。
    //   它的牙是把某个模板里的 {message} 挪到中间：实测把 err.VALIDATION 改成
    //   「{message}：参数不合法（请检查输入）」后，K3-7 红且 K3-1..K3-6 全绿 ——
    //   正是这条位置锁存在的理由（渲染成「输出目录必须是绝对路径：参数不合法（请检查输入）」，
    //   肉眼很难看出错，而没有任何别的断言会红）。
    // 脚本里不复制一份坏实现来自证，那是假牙。

    // ================================================================ L：向导第 2 步「ASR 模型」切换（真机断言 4c-b）
    // 判据是「点了之后 transcribe.model 真的变了」，不是「按钮存在」。
    // 起点由隔离配置钉成 large-v3-turbo（真配置里整段 transcribe 都没有），
    // 所以 after !== before 这一半才不是自证。
    await page.click('[data-testid="onboard-step-asr"]');
    const asrBox = await waitBox(page, '[data-testid="asr-manager"]', 20000);
    check("L", "向导第 2 步挂上了 asr-manager", asrBox.found === true && asrBox.height > 0, asrBox);
    await delay(1500);

    const asrFacts = await page.evaluate(() => {
      const useIds = Array.from(document.querySelectorAll('[data-testid^="asr-use-"]'))
        .map((el) => String(el.getAttribute("data-testid")).replace("asr-use-", ""));
      const cardIds = Array.from(document.querySelectorAll('[data-testid^="asr-model-"]'))
        .map((el) => String(el.getAttribute("data-testid")).replace("asr-model-", ""));
      return {
        useIds,
        cardIds,
        removeCount: document.querySelectorAll('[data-testid^="asr-remove-"]').length,
        downloadCount: document.querySelectorAll('[data-testid^="asr-download-"]').length,
        primaryCount: document.querySelectorAll('[data-testid^="asr-download-"]').length,
        pillCount: document.querySelectorAll(".asr-manager .wb-status-pill").length,
      };
    });
    check("L", "三档推荐模型都在（large-v3-turbo / small / base）",
      JSON.stringify(asrFacts.cardIds.slice().sort()) === JSON.stringify(["base", "large-v3-turbo", "small"]), asrFacts);
    check("L", "当前生效那一档渲染成药丸、其余两档才有「用这个」按钮",
      asrFacts.useIds.length === 2 && asrFacts.pillCount === 1 && asrFacts.useIds.indexOf("small") >= 0,
      { useIds: asrFacts.useIds, pillCount: asrFacts.pillCount });
    check("L", "隔离环境里一个模型都没下载 -> 没有删除按钮、三个下载按钮都在",
      asrFacts.removeCount === 0 && asrFacts.downloadCount === 3, asrFacts);

    const modelBefore = await rpc(page, "app.settings.get", {}).then((cfg) => cfg && cfg.transcribe && cfg.transcribe.model).catch(() => null);
    await page.click('[data-testid="asr-use-small"]');
    const deadlineModel = Date.now() + 30000;
    let modelAfter = modelBefore;
    while (Date.now() < deadlineModel) {
      await delay(400);
      modelAfter = await rpc(page, "app.settings.get", {}).then((cfg) => cfg && cfg.transcribe && cfg.transcribe.model).catch(() => modelAfter);
      if (modelAfter === "small") break;
    }
    check("L", "点「用这个」后 transcribe.model 真的变成 small（写盘读回，不是只改本地 state）",
      modelBefore === "large-v3-turbo" && modelAfter === "small", { before: modelBefore, after: modelAfter });

    const asrAfter = await page.evaluate(() => ({
      useIds: Array.from(document.querySelectorAll('[data-testid^="asr-use-"]'))
        .map((el) => String(el.getAttribute("data-testid")).replace("asr-use-", "")),
      pillCount: document.querySelectorAll(".asr-manager .wb-status-pill").length,
      pillTexts: Array.from(document.querySelectorAll(".asr-manager .wb-status-pill")).map((el) => String(el.textContent || "").trim()),
    }));
    // 三张卡里当前那张渲染成药丸、另两张各留一个「用这个」——所以药丸 1 个、「用这个」2 个。
    check("L", "切换后药丸只剩一个、且 small 从「用这个」里消失（界面跟着配置走）",
      asrAfter.pillCount === 1 && asrAfter.useIds.indexOf("small") < 0 && asrAfter.useIds.length === 2,
      asrAfter);

    // ---- 镜像源下拉：Radix 选项没有 data-testid，按 role=option 的句柄点
    const mirrorBefore = await rpc(page, "app.settings.get", {}).then((cfg) => cfg && cfg.transcribe && cfg.transcribe.model_mirror).catch(() => null);
    await page.click('[data-testid="asr-mirror"]');
    await delay(800);
    const optionInfo = await page.evaluate(() => Array.from(document.querySelectorAll('[role="option"]'))
      .map((el) => ({ text: String(el.textContent || "").trim(), state: String(el.getAttribute("data-state") || "") })));
    const otherIndex = optionInfo.findIndex((item) => item.state !== "checked");
    check("L", "镜像源下拉能展开且至少有一个未选中项", optionInfo.length >= 2 && otherIndex >= 0, optionInfo);
    let mirrorAfter = mirrorBefore;
    if (otherIndex >= 0) {
      const handles = await page.$$('[role="option"]');
      await handles[otherIndex].click();
      const deadlineMirror = Date.now() + 30000;
      while (Date.now() < deadlineMirror) {
        await delay(400);
        mirrorAfter = await rpc(page, "app.settings.get", {}).then((cfg) => cfg && cfg.transcribe && cfg.transcribe.model_mirror).catch(() => mirrorAfter);
        if (mirrorAfter !== mirrorBefore) break;
      }
    }
    await page.keyboard.press("Escape");
    await delay(400);
    check("L", "换镜像源后 transcribe.model_mirror 真的变了",
      Boolean(mirrorBefore) && Boolean(mirrorAfter) && mirrorAfter !== mirrorBefore, { before: mirrorBefore, after: mirrorAfter });
    await shot(page, "l-asr-step.png");

    // ================================================================ L2：素材库空态的「导入示例素材」（真机断言 4c-d）
    // 空态块只在库真的空着时渲染（LibraryPage 的 libraryIsBlank 还要求无搜索/无筛选），
    // 所以先把前面 G 建出来的项目删干净，否则断的是「有内容时的列表」而不是空态按钮。
    const existing = await rpc(page, "library.list", { limit: 200 });
    const existingItems = (existing && existing.items) || [];
    for (const item of existingItems) {
      if (item && item.id) await rpc(page, "library.delete", { id: item.id }).catch(() => null);
    }
    const emptied = await rpc(page, "library.list", { limit: 200 });
    check("L2", "把库删空（空态块的出现条件之一）", Boolean(emptied) && (emptied.items || []).length === 0,
      { before: existingItems.length, after: emptied && (emptied.items || []).length });

    await page.evaluate(() => { window.location.hash = "#/library"; });
    const emptyBox = await waitBox(page, '[data-testid="library-empty"]', 25000);
    const demoBtnBox = await waitBox(page, '[data-testid="library-import-demo"]', 15000);
    check("L2", "空态块真的渲染了（library-empty 在且高度 > 0）", emptyBox.found === true && emptyBox.height > 0, emptyBox);
    check("L2", "空态里有「导入示例素材」按钮且可点（不是被 CSS 藏起来）",
      demoBtnBox.found === true && demoBtnBox.height > 0 && demoBtnBox.width > 0, demoBtnBox);

    await page.click('[data-testid="library-import-demo"]');
    const deadlineDemo = Date.now() + 60000;
    let libraryAfter = null;
    let demoRow = null;
    while (Date.now() < deadlineDemo) {
      await delay(600);
      libraryAfter = await rpc(page, "library.list", { limit: 200 }).catch(() => libraryAfter);
      const rows = (libraryAfter && libraryAfter.items) || [];
      demoRow = rows.find((item) => String(item && item.title || "").indexOf("demo_intro") >= 0) || null;
      if (demoRow) break;
    }
    check("L2", "点空态按钮后 library.list 读回 demo_intro 那一行（真导入，不是只弹提示）",
      Boolean(demoRow) && String(demoRow.title).indexOf("demo_intro") >= 0,
      demoRow && { id: demoRow.id, title: demoRow.title, asset_count: demoRow.asset_count, kinds: demoRow.kinds });
    check("L2", "那一行有真素材（asset_count > 0 且 kinds 含 source）",
      Boolean(demoRow) && Number(demoRow.asset_count) > 0 && Array.isArray(demoRow.kinds) && demoRow.kinds.indexOf("source") >= 0,
      demoRow && { asset_count: demoRow.asset_count, kinds: demoRow.kinds });
    const emptyGone = await page.evaluate(() => Boolean(document.querySelector('[data-testid="library-empty"]')));
    check("L2", "导入后空态块消失（列表顶掉了空态，不是两块同时挂着）", emptyGone === false, { emptyStillThere: emptyGone });

    // ================================================================ M：向导第 5 步的示例素材按钮
    // 这里不断「能导入」（L2 已经断过同一条 RPC），断的是**重复点不会多出一个项目**：
    // 后端第二次回 imported=0 + skipped_reason，前端不该把它当失败，也不该建第二份。
    await page.evaluate(() => { window.location.hash = "#/onboard"; });
    await waitBox(page, '[data-testid="onboard-page"]', 20000);
    await page.click('[data-testid="onboard-step-done"]');
    const demoStepBox = await waitBox(page, '[data-testid="onboard-demo-import"]', 20000);
    check("M", "第 5 步的「导入示例素材」按钮在且可点", demoStepBox.found === true && demoStepBox.height > 0, demoStepBox);
    await page.click('[data-testid="onboard-demo-import"]');
    await delay(4000);
    const afterRepeat = await rpc(page, "library.list", { limit: 200 });
    const demoRows = ((afterRepeat && afterRepeat.items) || []).filter((item) => String(item && item.title || "").indexOf("demo_intro") >= 0);
    check("M", "重复导入不多建项目（幂等：demo_intro 仍然只有一行）", demoRows.length === 1, { count: demoRows.length, ids: demoRows.map((item) => item.id) });
    const demoStepAlert = await readText(page, '[role="alert"]');
    check("M", "重复导入没落成报错（skipped_reason 是「已导入」，不是失败）", demoStepAlert === "", { alert: demoStepAlert });

    // ================================================================ N：双皮肤四张截图
    // 设置页那两张必须停在「模型」Tab：只有那一页同时挂着 llm-toolkit 与 asr-manager，
    // 而这两个正是本切片改的两块。截图前断高度 > 0，避免拍到空白页。
    const skinLog = [];
    for (const skin of ["ark", "exhibition"]) {
      await page.evaluate(() => { window.location.hash = "#/settings"; });
      await waitBox(page, '[data-testid="settings-tab-appearance"]', 25000);
      await page.click('[data-testid="settings-tab-appearance"]');
      const skinBtnBox = await waitBox(page, '[data-testid="settings-skin-' + skin + '"]', 15000);
      if (!skinBtnBox.found) {
        check("N", "皮肤按钮 " + skin + " 在 DOM 里", false, { skin, box: skinBtnBox });
        continue;
      }
      await page.click('[data-testid="settings-skin-' + skin + '"]');
      const deadlineSkin = Date.now() + 20000;
      let applied = null;
      while (Date.now() < deadlineSkin) {
        await delay(300);
        applied = await page.evaluate(() => document.documentElement.dataset.skin || null).catch(() => applied);
        if (applied === skin) break;
      }
      check("N", "切到 " + skin + " 皮肤后 documentElement.dataset.skin 就是它", applied === skin, { skin, applied });

      // 向导页
      await page.evaluate(() => { window.location.hash = "#/onboard"; });
      const onboardBox = await waitBox(page, '[data-testid="onboard-page"]', 20000);
      check("N", skin + " 皮肤下向导页仍挂载（切皮肤没把路由弄丢）", onboardBox.found === true && onboardBox.height > 0, onboardBox);
      await shot(page, "onboard-" + skin + ".png");

      // 设置页「模型」Tab：两块都要在场且高度 > 0
      await page.evaluate(() => { window.location.hash = "#/settings"; });
      await waitBox(page, '[data-testid="settings-tab-model"]', 25000);
      await page.click('[data-testid="settings-tab-model"]');
      const llmPanel = await waitBox(page, '[data-testid="llm-toolkit"]', 25000);
      // asr-manager 先渲染镜像选择器、模型卡是 transcribe.models 回来后才有的，
      // 所以只等容器会拍到空壳（实测高度 70）。等一张模型卡出现才算真的加载完。
      const asrCard = await waitBox(page, '[data-testid="asr-model-base"]', 25000);
      const asrPanel = await waitBox(page, '[data-testid="asr-manager"]', 25000);
      check("N", skin + " 皮肤下设置页「模型」Tab 同时挂着 llm-toolkit 与 asr-manager（模型卡已加载）",
        llmPanel.found === true && llmPanel.height > 0
        && asrPanel.found === true && asrPanel.height > 0
        && asrCard.found === true && asrCard.height > 0,
        { llm: llmPanel, asr: asrPanel, asrCard });
      await shot(page, "settings-" + skin + ".png");
      skinLog.push({ skin, applied, llmHeight: llmPanel.height, asrHeight: asrPanel.height });
    }
    console.log("[skin] " + JSON.stringify(skinLog));
    check("N", "四张双皮肤截图都落盘了", ["onboard-ark.png", "onboard-exhibition.png", "settings-ark.png", "settings-exhibition.png"]
      .every((name) => screenshots.some((item) => item.name === name && item.bytes > 0)),
      screenshots.map((item) => item.name));

    // ================================================================ V：向导页视觉合同（DESIGN.md）
    // 断的是计算样式，不是类名：扁平无渐变/发光/滤镜、字号 ≤ 4 档且 ≥ 12px、
    // 圆角最大 8px、嵌套圆角 < 外层圆角、导轨 5 步、进度分母 == 有状态药丸的检查项数。
    await page.evaluate(() => { window.location.hash = "#/onboard"; });
    await waitBox(page, '[data-testid="onboard-page"]', 20000);
    await delay(1200);
    const facts = await page.evaluate(() => {
      const pick = (sel) => document.querySelector(sel);
      const cs = (el, prop) => (el ? getComputedStyle(el)[prop] : null);
      const rail = pick(".onboard__rail");
      const body = pick(".onboard__body");
      const item = pick('.onboard__rail-item[data-active="true"]');
      const prog = pick(".onboard__progress");
      const fact = pick(".onboard__fact");
      const radii = Array.from(document.querySelectorAll(".onboard *"))
        .map((el) => parseFloat(getComputedStyle(el).borderRadius) || 0)
        .filter((value) => value < 999);
      const sizes = new Set();
      for (const el of document.querySelectorAll(".onboard *")) {
        if (el.textContent && el.textContent.trim()) sizes.add(getComputedStyle(el).fontSize);
      }
      const decorated = Array.from(document.querySelectorAll(".onboard *")).filter((el) => {
        const s = getComputedStyle(el);
        return (s.backgroundImage && s.backgroundImage !== "none") || (s.boxShadow && s.boxShadow !== "none") || (s.filter && s.filter !== "none");
      }).length;
      return {
        route: window.location.hash,
        hasPage: Boolean(pick('[data-testid="onboard-page"]')),
        railWidth: cs(rail, "width"),
        railBg: cs(rail, "backgroundColor"),
        railRadius: cs(rail, "borderRadius"),
        bodyBg: cs(body, "backgroundColor"),
        progBg: cs(prog, "backgroundColor"),
        activeItemBg: cs(item, "backgroundColor"),
        activeItemRadius: cs(item, "borderRadius"),
        railDisplay: cs(rail, "display"),
        fontSizes: Array.from(sizes).sort(),
        maxRadius: Math.max(0, ...radii),
        gradientOrShadowOrFilter: decorated,
        stepButtons: document.querySelectorAll(".onboard__rail-item").length,
        pillCount: document.querySelectorAll(".onboard__rail-item .wb-status-pill").length,
        bodyStep: (pick('[data-testid="onboard-body"]') || { getAttribute: () => null }).getAttribute("data-step"),
        progressText: (pick(".onboard__progress-text") || {}).textContent || null,
      };
    });
    check("V", "向导页停在自己的路由上", facts.route === "#/onboard" && facts.hasPage === true, { route: facts.route, hasPage: facts.hasPage });
    check("V", "导轨是 flex 列（onboard.css 真的生效）", facts.railDisplay === "flex", facts.railDisplay);
    check("V", "导轨宽度 200px", facts.railWidth === "200px", facts.railWidth);
    check("V", "导轨 / 内容区 / 进度条背景取的是语义变量（非 transparent）",
      facts.railBg !== "rgba(0, 0, 0, 0)" && facts.bodyBg !== "rgba(0, 0, 0, 0)" && facts.progBg !== "rgba(0, 0, 0, 0)",
      { railBg: facts.railBg, bodyBg: facts.bodyBg, progBg: facts.progBg });
    check("V", "当前步高亮有底色", facts.activeItemBg !== "rgba(0, 0, 0, 0)", facts.activeItemBg);
    check("V", "字号 ≤ 4 档", facts.fontSizes.length <= 4, facts.fontSizes);
    check("V", "最小字号 ≥ 12px", facts.fontSizes.every((size) => parseFloat(size) >= 12), facts.fontSizes);
    check("V", "无渐变 / 发光 / 滤镜", facts.gradientOrShadowOrFilter === 0, facts.gradientOrShadowOrFilter);
    check("V", "圆角最大 8px（--radius）", facts.maxRadius <= 8, facts.maxRadius);
    check("V", "嵌套圆角 < 外层圆角", parseFloat(facts.activeItemRadius) < parseFloat(facts.railRadius),
      { inner: facts.activeItemRadius, outer: facts.railRadius });
    check("V", "导轨 5 步", facts.stepButtons === 5, facts.stepButtons);
    check("V", "进度分母 == 有状态药丸的检查项数（「完成」那步不算）",
      new RegExp("\\d+ / " + facts.pillCount + " ").test(String(facts.progressText)) && facts.pillCount === 4,
      { progressText: facts.progressText, pillCount: facts.pillCount });

    // 五步都点一遍，确认每步都有内容且没把页面点崩（后面 N/V 的截图已经在不同步上取过）
    for (const key of ["asr", "cuda", "llm", "done"]) {
      await page.click('[data-testid="onboard-step-' + key + '"]');
      await delay(500);
      const state = await page.evaluate(() => {
        const body = document.querySelector('[data-testid="onboard-body"]');
        const alert = document.querySelector('[role="alert"]');
        return {
          step: body ? body.getAttribute("data-step") : null,
          textLen: body ? (body.textContent || "").trim().length : 0,
          alert: alert ? (alert.textContent || "").trim().slice(0, 120) : null,
        };
      });
      check("V", "第 " + key + " 步有内容且不报错", state.step === key && state.textLen > 20 && !state.alert, state);
    }

    check("Z", "全程零 console.error / pageerror", consoleErrors.length === 0, { consoleErrors });
  } catch (error) {
    const reason = scrub(error && error.stack ? error.stack : error);
    block("exception", "E2E 走查异常", { error: reason.split("\n").slice(0, 6).join(" | ") });
    writeResult(generatedAt, "BLOCKED", reason, [], build, mockPort, probeFirst);
    console.log("S2_ONBOARD_CHECKS=BLOCKED");
    console.log("REASON=" + reason.split("\n")[0]);
    process.exitCode = 2;
    return;
  } finally {
    if (app) await app.close().catch(() => {});
    if (mock) await mock.close().catch(() => {});
    if (isolated) {
      try { fs.rmSync(isolated.dir, { recursive: true, force: true }); } catch (error) { console.log("[warn] cleanup failed: " + scrub(error && error.message ? error.message : error)); }
    }
  }

  const failed = checks.filter((entry) => !entry.pass);
  console.log("");
  console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  writeResult(generatedAt, failed.length === 0 ? "PASS" : "FAIL", null, failed, build, mockPort, probeFirst);
  console.log("S2_ONBOARD_CHECKS=" + (failed.length === 0 ? "PASS" : "FAIL"));
  process.exitCode = failed.length === 0 ? 0 : 1;
}

function writeResult(generatedAt, status, reason, failed, build, mockPort, probe) {
  const summary = {
    status,
    generatedAt,
    reason: reason ? scrub(reason) : null,
    build,
    mockPort,
    probe,
    ok: checks.filter((entry) => entry.pass).length,
    red: failed.length,
    total: checks.length,
    failedNames: failed.map((entry) => entry.group + " :: " + entry.name),
    checks,
    screenshots,
    consoleErrors,
    blocked,
  };
  console.log(JSON.stringify({ ok: status === "PASS", build, mockPort, total: checks.length, passed: summary.ok, failed: failed.length, failedNames: summary.failedNames, probe: probe || null }, null, 2));
  try {
    fs.mkdirSync(outRoot, { recursive: true });
    const file = path.join(outRoot, "ui-checks.json");
    fs.writeFileSync(file, JSON.stringify(summary, null, 2), "utf8");
    console.log("[result] " + path.relative(repo, file).split(path.sep).join("/") + " " + fs.statSync(file).size + "B");
  } catch (error) {
    console.log("[warn] write ui-checks.json failed: " + scrub(error && error.message ? error.message : error));
  }
}

main().catch((error) => {
  console.error("[fatal] " + scrub(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
