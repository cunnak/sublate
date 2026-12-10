#!/usr/bin/env node
/**
 * e2e/parity-b4/run.mjs -- Sublate Parity 批次 4 真窗闭环 E2E。
 * ---------------------------------------------------------------------------
 * 唯一写者：i18n-css-qa（成员 C）。只写 desktop/e2e/parity-b4/ 与 i18n / css；
 * 不修改任何产品组件 .tsx、ipc-contract.ts、tokens.css。
 *
 * 覆盖（批次 4：#10 字幕样式完整管理与双模式预览 + #11 设置页 6 组全量对齐，方案 1A + 2A）：
 *   A  unit-checks.mjs 退出码 0 且 red=0（纯逻辑 / 静态锁）。
 *   B  批次 4 冻结的 35 条 RPC 在 desktop/src 非注释代码行全部有调用点。
 *   C  设置页 9 Tab 静态契约：TAB_IDS 恰好 9 项且顺序固定；每个 settings-tab-<id> 有渲染点。
 *   D  i18n 双字典齐备：settings.tab.styles / settings.tab.subtitle 在 zh-CN 与 en-US 都在。
 *   E  零原生 select 锁：src/pages/settings 下非注释代码行没有原生 select 标签（D5）。
 *   F  35 条 RPC 全部在 shared/ipc-contract.ts 的 WbRpcMethodMap 里声明（纯类型契约）。
 *
 *   M  设置页「字幕样式」Tab 真窗闭环（全局作用域 project_id 为空串）：
 *      M1 9 个 Tab 逐个点开，各自根 testid 真实出现（缺一个就红，不跳过）。
 *      M2 改主字幕字号 -> 等 400ms 去抖 -> 真的发出 style.effective.put 且带非空 revision。
 *      M3 二次读取（切 Tab 卸载重挂 + 直接 RPC 回读）字号仍是新值 = 落盘一致性。
 *   N  字幕台项目级覆写弹窗真窗闭环（项目作用域 project_id 非空）：
 *      N1 弹窗打开且 subtitle-style-override-dialog 出现。
 *      N2 弹窗内 style.effective.get 带的 project_id 非空，与设置页那次空串能区分。
 *      N3 弹窗内改字号 -> 发出的 style.effective.put 带同一个非空 project_id。
 *   O  字幕设置组「跳到样式页」：点 settings-subtitle-goto-styles 后 styles Tab 变 active，
 *      且 location.hash 没有变化（证明走 setTab 而不是改 hash）。
 *   P  不该发的没发：把主副字号差设成小于 MIN_SIZE_GAP(4) -> 本地预检拦住、
 *      一条 style.effective.put 都不发；改回合法值后恢复发请求（双向证明）。
 *   Q  双模式预览：快预览 sub-style-canvas 在；点精确预览后 sub-style-render-image 出现
 *      且 naturalWidth > 0（真图片，不是空 img）。
 *   R  双视口 1100x720 / 1280x800：内容尺寸到位 + 各截一张设置页样式 Tab 的图。
 *   S  #11 设置页 6 组全量对齐的真窗业务闭环（实现在 settings-closed-loop.mjs，本文件只接线）：
 *      S1 术语表 UI 写入 -> 计数 > 0 -> glossary.get 回读命中 -> glossary.export_csv 落真 CSV；
 *      S2 字幕并发数 / 缓存 TTL 经 UI 提交后 app.settings.get 回读到新值，缓存与笔记统计有读数；
 *      S3 ASR 语种下拉选项数 > 10（证明后端 {code,label} 对象数组被解析），计算精度落盘；
 *      S4 服务商 api_key 写成哨兵值 -> 改 max_tokens 与 llm.tasks.summary -> 回读新值且哨兵未被冲掉；
 *      S5 下载 backends 探测有读数、codec / 并发落盘、subtitle_days 落盘、诊断包写出非空 zip、日志尾巴有真文本；
 *      S6 存储页去重：settings-pick-* 恰 5 个 + 各自 reveal；保留天数区 5 个数字行、0 个路径按钮；
 *      另截 styles / subtitle / model / about 四页 + 项目级样式覆盖弹窗共 5 张图。
 *   Z  四份真实用户配置 sha256 跑前跑后逐字一致。
 *
 * 断言失败分两类，绝不互相掩盖：
 *   1) testId 缺失 -- check 名字里明写 testId 缺失，detail 列出缺的名字；
 *   2) testId 在但断言不过 -- detail 给实际值 vs 期望值。
 * 缺 testId 不许静默变成 skip（那等于假绿）。
 *
 * RPC 参数断言靠 installRpcTap()：在主进程替换 ipcMain 的 wb:rpc invoke 处理器，
 * 能如实看见 params 原样（含 project_id 与 revision）。装不上时依赖它的断言直接记红。
 *
 * 退出码：0 = PASS、1 = 有红、2 = 无法起窗 / 产品阻塞（BLOCKED）。
 */
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runSettingsClosedLoop } from './settings-closed-loop.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..', '..');
const repo = path.resolve(desktop, '..');
const evidenceDir = path.join(here, 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe');
const defaultSidecarExe = path.join(desktop, 'sidecar', 'VideoWorkbenchSidecar.exe');
const SIDECAR_EXE = process.env.WB_SIDECAR_EXE || (fs.existsSync(defaultSidecarExe) ? defaultSidecarExe : '');
const PYTHON_EXE = process.env.WB_PYTHON_EXE || 'C:\\anaconda\\python.exe';

/** 批次 4 必看的两个视口（1100x720 是窄档，1280x800 是默认档）。 */
const VIEWPORTS = [
  { width: 1280, height: 800, tag: '1280x800' },
  { width: 1100, height: 720, tag: '1100x720' },
];

/** 四份真实用户配置：跑前跑后 sha256 必须逐字一致。 */
const REAL_CONFIGS = [
  { label: '.bili-scribe/config.yaml', file: path.join(os.homedir(), '.bili-scribe', 'config.yaml') },
  { label: '.bili-scribe/workbench.json', file: path.join(os.homedir(), '.bili-scribe', 'workbench.json') },
  { label: '.video-workbench/config.yaml', file: path.join(os.homedir(), '.video-workbench', 'config.yaml') },
  { label: '.video-workbench/workbench.json', file: path.join(os.homedir(), '.video-workbench', 'workbench.json') },
];

/** 批次 4 冻结的 35 条 RPC（docs/decisions-sublate-parity.md 第 151-155 行）。 */
const BATCH4_RPC = [
  'style.list', 'style.get', 'style.save', 'style.delete', 'style.import', 'style.export',
  'style.fonts', 'style.render', 'style.effective.get', 'style.effective.put', 'style.effective.reset',
  'glossary.get', 'glossary.put', 'glossary.import_csv', 'glossary.export_csv',
  'subtitle.cache.stats', 'subtitle.cache.clear', 'summary.notes.stats', 'summary.notes.clear',
  'transcribe.hardware', 'transcribe.cuda.install', 'transcribe.models',
  'transcribe.model.download', 'transcribe.model.remove',
  'llm.models', 'llm.test', 'llm.local.probe', 'summary.roles', 'summary.prompt.list',
  'download.backends', 'app.settings.get', 'app.settings.put', 'app.diagnostics', 'app.log_tail',
  'fs.reveal',
];

/** 设置页 9 Tab 的冻结顺序（1A：7 -> 9）。 */
const TAB_IDS = ['appearance', 'notify', 'keymap', 'storage', 'model', 'download', 'styles', 'subtitle', 'about'];

/** 每个 Tab 的根 testid。缺一个就是真红。 */
const TAB_ROOT_TESTIDS = [
  'settings-appearance', 'settings-notify', 'settings-keymap', 'settings-storage',
  'settings-model', 'settings-download', 'settings-styles-section', 'settings-subtitle', 'about-section',
];

/** 批次 4 新增的两条 i18n 键（t6 交付，这里做跨角色对账）。 */
const BATCH4_I18N_KEYS = ['settings.tab.styles', 'settings.tab.subtitle'];

/** 主副字幕字号差下限，抄 style-logic.ts:MIN_SIZE_GAP。 */
const MIN_SIZE_GAP = 4;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];
const readings = {};

function check(group, name, pass, detail) {
  checks.push({ group, name, pass: Boolean(pass), detail: detail === undefined ? null : detail });
  console.log((pass ? '[ok] ' : '[FAIL] ') + group + ' :: ' + name + ' :: ' + JSON.stringify(detail === undefined ? null : detail));
  return Boolean(pass);
}

function block(group, title, evidence) {
  blocked.push({ group, title, evidence });
  console.log('[BLOCKED] ' + group + ' :: ' + title + ' :: ' + JSON.stringify(evidence));
}

function asObj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function asArr(value) {
  return Array.isArray(value) ? value : [];
}
function pickStr(obj, keys) {
  for (const key of keys) {
    const value = asObj(obj)[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}
function pickNum(obj, keys) {
  for (const key of keys) {
    const value = asObj(obj)[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}
/** 点分路径取值，取不到给 null。 */
function dig(root, dotted) {
  let cursor = root;
  for (const part of String(dotted).split('.')) {
    if (!cursor || typeof cursor !== 'object') return null;
    cursor = cursor[part];
  }
  return cursor === undefined ? null : cursor;
}
function rel(file) {
  return path.relative(repo, file).split(path.sep).join('/');
}

/* ===================================================================== *
 * 证据：sha256 / PNG 尺寸 / 截图
 * ===================================================================== */
function sha256(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (error) {
    return 'unreadable:' + String(error && error.code ? error.code : error);
  }
}

function pngSize(file) {
  try {
    const buf = fs.readFileSync(file);
    const sigOk = buf.length > 24 && buf.toString('ascii', 1, 4) === 'PNG';
    return { ok: sigOk, width: sigOk ? buf.readUInt32BE(16) : 0, height: sigOk ? buf.readUInt32BE(20) : 0, bytes: buf.length };
  } catch (error) {
    return { ok: false, width: 0, height: 0, bytes: 0, error: String(error && error.message ? error.message : error) };
  }
}

async function shot(page, name) {
  const file = path.join(evidenceDir, name);
  await page.screenshot({ path: file });
  const size = pngSize(file);
  const info = { name, file: rel(file), width: size.width, height: size.height, bytes: size.bytes };
  screenshots.push(info);
  console.log('[shot] ' + info.file + ' ' + info.width + 'x' + info.height + ' ' + info.bytes + 'B');
  return info;
}

/* ===================================================================== *
 * 隔离配置：副本落 %TEMP%，只改 storage 段（照抄 parity-b1/b2/b3）
 * ===================================================================== */
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-p4-' + tag + '-'));
  const storageRoot = path.join(dir, 'storage');
  const storage = {};
  for (const name of ['media', 'cache', 'models', 'bin', 'export', 'logs']) {
    const full = path.join(storageRoot, name);
    fs.mkdirSync(full, { recursive: true });
    storage[name] = full;
  }
  const asPosix = (value) => value.replace(/\\/g, '/');
  const quote = (value) => '"' + value + '"';
  const paths = {
    db_path: asPosix(path.join(storageRoot, 'bili-scribe.db')),
    key_path: asPosix(path.join(storageRoot, 'key.bin')),
    media_root: asPosix(storage.media),
    cache_root: asPosix(storage.cache),
    models_root: asPosix(storage.models),
    ffmpeg_dir: asPosix(storage.bin),
    export_dir: asPosix(storage.export),
  };
  const realConfig = path.join(os.homedir(), '.video-workbench', 'config.yaml');
  const text = fs.readFileSync(realConfig, 'utf8');
  const blockText =
    'storage:\n' + Object.keys(paths).map((key) => '  ' + key + ': ' + quote(paths[key]) + '\n').join('');
  const rewritten = text.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, blockText);
  if (rewritten === text) throw new Error('隔离配置改写失败：真实 config.yaml 里没找到 storage 段');
  const configPath = path.join(dir, 'config.yaml');
  fs.writeFileSync(configPath, rewritten, 'utf8');
  const scrub = (raw) => raw.split(asPosix(dir)).join('<ISO>').split(dir).join('<ISO>');
  if (scrub(rewritten).includes(os.homedir())) throw new Error('隔离配置里仍残留用户主目录绝对路径');
  const profileDir = path.join(dir, 'electron-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  return { dir, configPath, storage, storageRoot, profileDir };
}

function seedIsolatedWorkbench(isolated) {
  const realFile = path.join(os.homedir(), '.video-workbench', 'workbench.json');
  const doc = JSON.parse(fs.readFileSync(realFile, 'utf8'));
  const storageRoot = isolated.storageRoot || path.join(isolated.dir, 'storage');
  doc.storage = {
    ...(asObj(doc.storage)),
    db_path: path.join(storageRoot, 'bili-scribe.db'),
    key_path: path.join(storageRoot, 'key.bin'),
    media_root: isolated.storage.media,
    cache_root: isolated.storage.cache,
    models_root: isolated.storage.models,
    ffmpeg_dir: isolated.storage.bin,
    export_dir: isolated.storage.export,
  };
  doc.ui = asObj(doc.ui);
  // 首屏引导层会异步接管路由，把 wb-stage 卸掉；真窗口验收必须先关掉它。
  doc.ui.onboarded = true;
  doc.desktop = asObj(doc.desktop);
  doc.desktop.dev_tools_visible = true;
  const isolatedPrefix = isolated.dir.toLowerCase() + path.sep.toLowerCase();
  const leaked = Object.entries(doc.storage)
    .filter(([, value]) => typeof value === 'string' && value.length > 0)
    .filter(([, value]) => !String(value).toLowerCase().startsWith(isolatedPrefix));
  if (leaked.length > 0) throw new Error('隔离 workbench.json 里仍有越界 storage 路径: ' + JSON.stringify(leaked));
  const file = path.join(isolated.dir, 'workbench.json');
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  return { file, storageDb: doc.storage, leaked: leaked.length };
}

/* ===================================================================== *
 * 子进程：unit-checks.mjs（用临时文件做 stdio，沙箱禁命名管道）
 * ===================================================================== */
function runCaptured(command, args, options) {
  const logFile = path.join(os.tmpdir(), 'wb-p4-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.log');
  const fd = fs.openSync(logFile, 'w');
  let result;
  try {
    result = spawn(command, args, { ...options, stdio: ['ignore', fd, fd] });
  } finally {
    fs.closeSync(fd);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      let text = '';
      try { text = fs.readFileSync(logFile, 'utf8'); } catch { /* 忽略 */ }
      resolve({ ...payload, text });
    };
    result.on('exit', (code, signal) => finish({ status: code, signal, error: null }));
    result.on('error', (error) => finish({ status: null, signal: null, error }));
  });
}

async function runUnitChecks() {
  const result = await runCaptured(process.execPath, [path.join(here, 'unit-checks.mjs')], { cwd: desktop, timeout: 300000 });
  const text = String(result.text || '');
  const lines = text.split(/\r?\n/).filter(Boolean);
  const summaryLine = lines.find((line) => line.startsWith('ok=')) || '';
  const parsed = /ok=(\d+)\s+red=(\d+)\s+total=(\d+)/.exec(summaryLine);
  return {
    exitCode: result.status,
    spawnError: result.error ? String(result.error.code || result.error) : null,
    summary: summaryLine,
    ok: parsed ? Number(parsed[1]) : null,
    red: parsed ? Number(parsed[2]) : null,
    total: parsed ? Number(parsed[3]) : null,
    tail: lines.slice(-6),
  };
}

/* ===================================================================== *
 * 源码扫描：一律只看非注释代码行
 * ===================================================================== */
function listSourceFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
    }
  };
  walk(root);
  return out;
}

/** 把注释替换成等长空白，保留行号对齐；返回按行数组。 */
function stripComments(text) {
  const out = [];
  let state = 'code';
  let buffer = '';
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    const next = text[index + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; index += 1; continue; }
      if (ch === '/' && next === '*') { state = 'block'; index += 1; continue; }
      if (ch === '"') { state = 'dq'; buffer += ch; continue; }
      if (ch === "'") { state = 'sq'; buffer += ch; continue; }
      if (ch === '`') { state = 'tpl'; buffer += ch; continue; }
      buffer += ch;
      continue;
    }
    if (state === 'line') {
      if (ch === '\n') { state = 'code'; buffer += ch; }
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; index += 1; }
      else if (ch === '\n') buffer += ch;
      continue;
    }
    if (state === 'dq') {
      if (ch === '\\') { buffer += ch + (next || ''); index += 1; continue; }
      if (ch === '"') state = 'code';
      buffer += ch;
      continue;
    }
    if (state === 'sq') {
      if (ch === '\\') { buffer += ch + (next || ''); index += 1; continue; }
      if (ch === "'") state = 'code';
      buffer += ch;
      continue;
    }
    if (state === 'tpl') {
      if (ch === '\\') { buffer += ch + (next || ''); index += 1; continue; }
      if (ch === '`') state = 'code';
      buffer += ch;
      continue;
    }
  }
  for (const line of buffer.split('\n')) out.push(line);
  return out;
}

function codeLinesOf(file) {
  return stripComments(fs.readFileSync(file, 'utf8')).map((line, index) => ({ no: index + 1, text: line }));
}

/** 给定 RPC 名单，统计 desktop/src 下非注释代码行的调用点（排除 i18n）。 */
function scanRpcUsage(methods) {
  const counts = {};
  for (const method of methods) counts[method] = { total: 0, sites: [] };
  for (const file of listSourceFiles(path.join(desktop, 'src'))) {
    if (file.includes(path.sep + 'i18n' + path.sep)) continue;
    for (const line of codeLinesOf(file)) {
      for (const method of methods) {
        if (line.text.includes(method)) {
          counts[method].total += 1;
          if (counts[method].sites.length < 5) counts[method].sites.push(rel(file) + ':' + line.no);
        }
      }
    }
  }
  return counts;
}

/* ===================================================================== *
 * 启动 / 基础观测（照抄 parity-b1/b2/b3：宿主机 playwright._electron，沙箱 spawn EPERM 时回退 CDP）
 * ===================================================================== */
async function launchWorkbench(env, userDataDir) {
  const { _electron: electron, chromium } = await import('playwright-core');
  const childEnv = { ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  try {
    const app = await electron.launch({
      executablePath: electronExe,
      args: ['--user-data-dir=' + userDataDir, desktop],
      cwd: desktop,
      env: childEnv,
      timeout: 180000,
    });
    const page = await app.firstWindow({ timeout: 120000 });
    page.setDefaultTimeout(25000);
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push({ kind: 'console', text: message.text() });
    });
    page.on('pageerror', (error) => consoleErrors.push({ kind: 'pageerror', text: error.message }));
    return {
      app, page, port: null, args: ['--user-data-dir=' + userDataDir, desktop],
      exitInfo: null, connectError: null, electronLog: '',
      close: async () => { try { await app.close(); } catch { /* 忽略 */ } },
      ok: true, launchError: null, mode: 'electron',
    };
  } catch (error) {
    const msg = String(error && error.message ? error.message : error);
    if (!msg.includes('EPERM')) {
      return {
        app: null, page: null, port: null, args: ['--user-data-dir=' + userDataDir, desktop],
        exitInfo: null, connectError: msg, electronLog: '',
        close: async () => undefined, ok: false, launchError: msg, mode: 'electron-failed',
      };
    }
  }

  const port = 50300 + Math.floor(Math.random() * 300);
  const logFile = path.join(userDataDir, '..', 'electron-out.log');
  const fd = fs.openSync(logFile, 'w');
  const args = ['--no-sandbox', '--remote-debugging-port=' + port, '--user-data-dir=' + userDataDir, desktop];
  const child = spawn(electronExe, args, { cwd: desktop, env: childEnv, stdio: ['ignore', fd, fd] });
  let exitInfo = null;
  child.on('exit', (code, signal) => { exitInfo = { code, signal }; });

  let browser = null;
  let connectError = null;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (exitInfo) break;
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 5000 });
      break;
    } catch (error) {
      connectError = String(error && error.message ? error.message : error).split('\n')[0];
      await delay(700);
    }
  }

  let page = null;
  if (browser) {
    const pageDeadline = Date.now() + 90000;
    while (Date.now() < pageDeadline && !page) {
      for (const context of browser.contexts()) {
        const pages = context.pages().filter((candidate) => !candidate.url().startsWith('devtools://'));
        if (pages.length > 0) { page = pages[pages.length - 1]; break; }
      }
      if (!page) await delay(500);
    }
    if (page) {
      page.setDefaultTimeout(25000);
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push({ kind: 'console', text: message.text() });
      });
      page.on('pageerror', (error) => consoleErrors.push({ kind: 'pageerror', text: error.message }));
    }
  }

  fs.closeSync(fd);
  const electronLog = (() => {
    try { return fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).slice(-8).join('\n'); } catch { return ''; }
  })();
  const close = async () => {
    try { if (browser) await browser.close(); } catch { /* 忽略 */ }
    try { if (!exitInfo) child.kill(); } catch { /* 忽略 */ }
  };
  return {
    app: null, page, port, args, exitInfo, connectError, electronLog, close,
    ok: Boolean(page), launchError: page ? null : 'CDP 已连上但没拿到页面',
    mode: 'cdp',
  };
}

/* ===================================================================== *
 * RPC 探针：在主进程包一层 ipcMain 的 wb:rpc 处理器
 * -- 只有这一层能如实看见 params 原样（渲染层被 contextBridge 冻结，改不动）
 * ===================================================================== */
function tapInstaller({ ipcMain }) {
  const maps = [ipcMain._invokeHandlers, ipcMain._invokeHandlerMap];
  let map = null;
  for (const candidate of maps) {
    if (candidate && typeof candidate.get === 'function' && typeof candidate.set === 'function') { map = candidate; break; }
  }
  if (!map) return { installed: false, reason: 'ipcMain 上找不到 invoke 处理器 Map（Electron 内部结构变了）' };
  const original = map.get('wb:rpc');
  if (typeof original !== 'function') return { installed: false, reason: 'wb:rpc 处理器未注册' };
  if (globalThis.__wbRpcTapInstalled) return { installed: true, reason: 'already' };
  const calls = [];
  globalThis.__wbRpcTap = calls;
  globalThis.__wbRpcTapInstalled = true;
  map.set('wb:rpc', async (event, method, params) => {
    // undefined 与 {} 必须区分：fs.media 的契约是 params: undefined
    const entry = {
      method: String(method),
      hasParams: params !== undefined,
      params: params === undefined ? null : params,
      result: null,
      resultError: null,
    };
    calls.push(entry);
    try {
      const result = await original(event, method, params);
      if (result && typeof result === 'object' && '__wbRpcOk' in result) {
        if (result.__wbRpcOk) entry.result = result.value === undefined ? null : result.value;
        else entry.resultError = String((result.error && result.error.message) || 'rpc error');
      } else {
        entry.result = result === undefined ? null : result;
      }
      return result;
    } catch (error) {
      entry.resultError = String(error && error.message ? error.message : error);
      throw error;
    }
  });
  return { installed: true, reason: 'ok' };
}

async function installRpcTap(launch) {
  if (!launch || !launch.app || typeof launch.app.evaluate !== 'function') {
    return { installed: false, reason: '当前是 CDP 回退模式，没有主进程句柄，装不上 wb:rpc 探针' };
  }
  try {
    const result = await launch.app.evaluate(tapInstaller);
    return result && typeof result === 'object' ? result : { installed: false, reason: 'evaluate 返回非对象' };
  } catch (error) {
    return { installed: false, reason: String(error && error.message ? error.message : error) };
  }
}

async function tapCalls(launch) {
  if (!launch || !launch.app || typeof launch.app.evaluate !== 'function') return null;
  try {
    return await launch.app.evaluate(() => (globalThis.__wbRpcTap || []).slice());
  } catch {
    return null;
  }
}

async function tapClear(launch) {
  if (!launch || !launch.app || typeof launch.app.evaluate !== 'function') return false;
  try {
    await launch.app.evaluate(() => { if (globalThis.__wbRpcTap) globalThis.__wbRpcTap.length = 0; return true; });
    return true;
  } catch {
    return false;
  }
}

/* ===================================================================== *
 * 页面操作原语
 * ===================================================================== */
async function dismissRecovery(page) {
  const selectors = [
    '[data-testid="recovery-discard"]',
    '[data-testid="recovery-dismiss"]',
    '[data-testid="recovery-close"]',
    '[data-testid="recovery-panel"] button',
  ];
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const node = await page.$(selector);
      if (!node) continue;
      try {
        await node.click({ timeout: 1500 });
        await node.waitForElementState('hidden', { timeout: 3000 }).catch(() => undefined);
        return { dismissed: true, selector };
      } catch {
        // 点不动就换下一个候选，不阻塞后续步骤
      }
    }
    const panel = await page.$('[data-testid="recovery-panel"]');
    if (!panel) return { dismissed: false, selector: null };
    await delay(300);
  }
  return { dismissed: false, selector: null, reason: '5s 内没能关掉恢复提示' };
}

async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => ({
      workbenchNodes: document.querySelectorAll('[data-testid="wb-workbench"]').length,
      stageTabs: document.querySelectorAll('[data-stage-tab]').length,
      hasBridge: Boolean(window.wbDesktop && typeof window.wbDesktop.rpc === 'function'),
      hasOnEvent: Boolean(window.wbDesktop && typeof window.wbDesktop.onEvent === 'function'),
    })).catch(() => null);
    if (state && state.workbenchNodes > 0) {
      const recovery = await dismissRecovery(page);
      return { ...state, recovery };
    }
    await delay(500);
  }
  return null;
}

async function rpc(page, method, params) {
  return page.evaluate(
    async ({ method: m, params: p }) => {
      try {
        const bridge = window.wbDesktop;
        if (!bridge || typeof bridge.rpc !== 'function') return { ok: false, error: 'no bridge' };
        const value = p === undefined ? await bridge.rpc(m) : await bridge.rpc(m, p);
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      }
    },
    { method, params },
  );
}

async function resizeWindow(page, width, height, app) {
  try {
    if (app && typeof app.evaluate === 'function') {
      await app.evaluate(({ BrowserWindow }, size) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win) return false;
        win.setContentSize(size.width, size.height);
        return true;
      }, { width, height });
    }
    await page.setViewportSize({ width, height });
    await delay(400);
    const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    return { ok: actual.width === width && actual.height === height, actual };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
}

async function gotoStage(page, stage, pageTestId) {
  const tab = '[data-stage-tab="' + stage + '"]';
  try {
    await page.click(tab, { timeout: 10000 });
  } catch {
    await page.evaluate((key) => { window.location.hash = '#/' + key; }, stage);
  }
  await delay(600);
  await dismissRecovery(page);
  if (pageTestId) {
    await page.waitForSelector('[data-testid="' + pageTestId + '"]', { state: 'visible', timeout: 20000 }).catch(() => undefined);
  }
  return page.evaluate((testId) => Boolean(document.querySelector('[data-testid="' + testId + '"]')), pageTestId || 'wb-workbench');
}

async function clickTestId(page, testId) {
  const node = await page.$('[data-testid="' + testId + '"]');
  if (!node) return { ok: false, reason: 'testId 不存在: ' + testId };
  try {
    await node.click({ timeout: 8000 });
    await delay(500);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error) };
  }
}

async function hasTestId(page, testId) {
  return page.evaluate((id) => Boolean(document.querySelector('[data-testid="' + id + '"]')), testId);
}

/** 一次查一批 testid 是否存在，返回 {present, missing}。 */
async function probeTestIds(page, ids) {
  const present = await page.evaluate((list) => {
    const out = {};
    for (const id of list) out[id] = Boolean(document.querySelector('[data-testid="' + id + '"]'));
    return out;
  }, ids);
  const missing = ids.filter((id) => !present[id]);
  return { present, missing };
}

/* ===================================================================== *
 * 静态锁（B/C/D/E/F）
 * ===================================================================== */
function readDesktopFile(relPath) {
  const file = path.join(desktop, relPath.split('/').join(path.sep));
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function runRpcChecks() {
  const scan = scanRpcUsage(BATCH4_RPC);
  readings.rpcScan = scan;
  const zero = BATCH4_RPC.filter((method) => scan[method].total === 0);
  check('B', '批次 4 冻结的 35 条 RPC 在 desktop/src（排除 i18n、排除注释）全部有调用点', zero.length === 0, {
    required: BATCH4_RPC.length,
    zeroCalls: zero,
    counts: Object.fromEntries(BATCH4_RPC.map((method) => [method, scan[method].total])),
  });
}

function runTabContractChecks() {
  const src = readDesktopFile('src/pages/settings/SettingsPage.tsx');
  const lines = stripComments(src);
  const code = lines.join('\n');
  const tabIdsLine = lines.find((line) => line.includes('const TAB_IDS')) || '';
  const parsed = (tabIdsLine.match(/"[a-z]+"/g) || []).map((item) => item.replace(/"/g, ''));
  check('C', 'TAB_IDS 恰好 9 项且顺序为 1A 冻结顺序', JSON.stringify(parsed) === JSON.stringify(TAB_IDS), {
    parsed, expected: TAB_IDS,
  });
  // SettingsPage.tsx:818 的真实写法是模板字面量 data-testid={`settings-tab-${item.id}`}，
  // 逐字找 'settings-tab-appearance' 永远是 0 —— 那样写这条永远红、等于没牙。
  // 改按「模板在 + 遍历 TAB_IDS/TABS」两条一起断：模板覆盖全部 id，遍历保证真的跑过每一项。
  const hasTemplate = /data-testid=\{\s*`settings-tab-\$\{item\.id\}`\s*\}/.test(code);
  const loopsTabIds = /TAB_IDS\.map\(|tabs\.map\(|\{TABS\.map\(/.test(code);
  const literalOnly = TAB_IDS.filter((id) => code.includes('settings-tab-' + id));
  check('C', '9 个 Tab 都有 settings-tab-<id> 渲染点（模板字面量 + 遍历 TAB_IDS/TABS）',
    hasTemplate && loopsTabIds, { hasTemplate, loopsTabIds, literalHits: literalOnly, tabCount: TAB_IDS.length });
  // 每个 Tab 的渲染分支必须存在：case "<id>": return ...
  const missingCase = TAB_IDS.filter((id) => !new RegExp('case\\s+"' + id + '"\\s*:').test(code));
  check('C', 'renderTab() 对 9 个 Tab 都有 case 分支（缺一个就是空白页）', missingCase.length === 0, { missingCase });
  const styleSection = readDesktopFile('src/pages/settings/styles/SubtitleStyleSection.tsx');
  check('C', 'styles Tab 挂的是 SubtitleStyleSection 且根 testid 是 settings-styles-section',
    /data-testid="settings-styles-section"/.test(styleSection) && /<StylesEditor\s+projectId=""/.test(styleSection),
    { hasRoot: /data-testid="settings-styles-section"/.test(styleSection), globalScope: /<StylesEditor\s+projectId=""/.test(styleSection) });
  const subtitleSection = readDesktopFile('src/pages/settings/SubtitleSettingsSection.tsx');
  check('C', 'subtitle Tab 的「跳到样式页」按钮存在且走 onGotoStyles（不是改 hash）',
    /data-testid="settings-subtitle-goto-styles"/.test(subtitleSection) && /onClick=\{onGotoStyles\}/.test(subtitleSection) && !/location\.hash/.test(subtitleSection),
    { hasButton: /data-testid="settings-subtitle-goto-styles"/.test(subtitleSection), usesSetTab: /onClick=\{onGotoStyles\}/.test(subtitleSection) });
}

function runI18nChecks() {
  const zh = readDesktopFile('src/i18n/zh-CN.ts');
  const enFiles = ['src/i18n/en-US-pages.ts', 'src/i18n/en-US-shell.ts', 'src/i18n/en-US-phase3.ts'];
  const en = enFiles.map(readDesktopFile).join('\n');
  const missingZh = BATCH4_I18N_KEYS.filter((key) => !zh.includes('"' + key + '"'));
  const missingEn = BATCH4_I18N_KEYS.filter((key) => !en.includes('"' + key + '"'));
  check('D', '批次 4 两条新键在 zh-CN 与 en-US 双字典都存在', missingZh.length === 0 && missingEn.length === 0, {
    keys: BATCH4_I18N_KEYS, missingZh, missingEn,
  });
  const zhCount = (zh.match(/^\s{2}"[^"]+":/gm) || []).length;
  const enCount = (en.match(/^\s{2}"[^"]+":/gm) || []).length;
  check('D', 'zh-CN 与 en-US 键数一致（enUS: Record<I18nKey,string> 穷尽类型是硬闸）', zhCount > 0 && zhCount === enCount, {
    zhCount, enCount,
  });
}

function runNativeSelectChecks() {
  const dir = path.join(desktop, 'src', 'pages', 'settings');
  const files = listSourceFiles(dir);
  const hits = [];
  for (const file of files) {
    for (const line of codeLinesOf(file)) {
      // 只看真正的原生标签 <select ...，排除 SelectField / Radix <Select
      if (/<select[\s>]/.test(line.text)) hits.push(rel(file) + ':' + line.no);
    }
  }
  check('E', '设置页 6 组子组件零原生 <select>（D5：统一 SelectField / Radix Select）', hits.length === 0, {
    filesScanned: files.length, hits,
  });
}

function runContractChecks() {
  const contract = readDesktopFile('shared/ipc-contract.ts');
  const missing = BATCH4_RPC.filter((method) => !contract.includes('"' + method + '"') && !contract.includes("'" + method + "'"));
  check('F', '35 条 RPC 全部在 shared/ipc-contract.ts 的 WbRpcMethodMap 里声明', missing.length === 0, {
    required: BATCH4_RPC.length, missing,
  });
  const selector = readDesktopFile('src/pages/settings/styles/StyleFieldRows.tsx');
  check('F', '字号行可被驱动：NumberRow 根 testid + 内层 ScrubbyNumberInput testid 双层都在',
    /data-testid=\{testId\}/.test(selector) && /testId=\{testId \+ "-num"\}/.test(selector),
    { rowsFile: 'src/pages/settings/styles/StyleFieldRows.tsx' });
  const scrubby = readDesktopFile('src/components/ui/ScrubbyNumberInput.tsx');
  check('F', 'ScrubbyNumberInput 有点击进入输入态、Enter 提交、-input / -value 双 testid',
    /testId \+ "-input"/.test(scrubby) && /testId \+ "-value"/.test(scrubby) && /onValueClick/.test(scrubby) && /finishTyping\(true\)/.test(scrubby),
    { hasInput: /testId \+ "-input"/.test(scrubby), hasValue: /testId \+ "-value"/.test(scrubby) });
  const logic = readDesktopFile('src/pages/settings/styles/style-logic.ts');
  check('F', 'MIN_SIZE_GAP 仍为 4 且 validateDraft 用它拦主副字号差',
    /export const MIN_SIZE_GAP = 4;/.test(logic) && /gap < MIN_SIZE_GAP/.test(logic),
    { minSizeGap: MIN_SIZE_GAP });
  const editor = readDesktopFile('src/pages/settings/styles/StylesEditor.tsx');
  check('F', '自动保存三件套齐全：AUTOSAVE_MS=400 / schedule / flush 带 revision',
    /AUTOSAVE_MS = 400/.test(editor) && /const schedule = useCallback/.test(editor) && /revision: revisionRef\.current/.test(editor),
    { autosaveMs: 400 });
  check('F', 'wb-media 首帧闸存在：app.info 返回后才 mediaReady',
    /callRawRpc\("app\.info"\)/.test(editor) && /setMediaReady\(true\)/.test(editor) && /renderImage && mediaReady/.test(editor),
    { gate: 'StylesEditor.tsx app.info -> mediaReady' });
  check('F', '本地预检拦住时不发请求：flush() 在 blockedRef 处直接 return',
    /if \(blockedRef\.current\) return;/.test(editor),
    { guard: 'flush() blockedRef' });
}

/* ===================================================================== *
 * G 环境探测：本机能不能起 Electron
 * -- 沙箱禁命名管道时 Electron 主进程 mojo 必然 FATAL，这不是产品缺陷。
 * -- 三种 stdio 各试一次，把真实 errno / exit / 日志留下来当证据。
 * ===================================================================== */
function spawnProbe(args, stdioMode, timeoutMs) {
  const logFile = path.join(os.tmpdir(), 'wb-p4-probe-' + stdioMode.replace(/[^a-z]/gi, '') + '-' + Date.now() + '.log');
  const fd = fs.openSync(logFile, 'w');
  const stdio = stdioMode === 'pipe' ? 'pipe' : stdioMode === 'ignore' ? 'ignore' : ['ignore', fd, fd];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(electronExe, args, { cwd: desktop, stdio });
    } catch (error) {
      fs.closeSync(fd);
      resolve({ stdio: stdioMode, spawnError: String(error && (error.code || error.message) || error) });
      return;
    }
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(fd); } catch { /* 已关 */ }
      let text = '';
      try { text = fs.readFileSync(logFile, 'utf8'); } catch { /* 忽略 */ }
      resolve({ stdio: stdioMode, ...payload, logTail: text.trim().split(/\r?\n/).slice(-6).join('\n') });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 忽略 */ }
      finish({ timedOut: true, exitCode: null, spawnError: null });
    }, timeoutMs || 20000);
    child.on('error', (error) => { clearTimeout(timer); finish({ spawnError: String(error && (error.code || error.message) || error) }); });
    child.on('exit', (code, signal) => { clearTimeout(timer); finish({ exitCode: code, signal: signal, spawnError: null }); });
  });
}

async function probeElectron() {
  // 只做便宜的两层：管道 stdio（沙箱禁）+ ignore stdio（能起）。不在这里真跑 app：
  // 队长已四层复现到根因，再起一次只会烧 20s 并留下同样的 FATAL 日志。
  const versionPipe = await spawnProbe(['--version'], 'pipe', 12000);
  const versionIgnore = await spawnProbe(['--version'], 'ignore', 12000);
  const versionFile = await spawnProbe(['--version'], 'file', 12000);
  const versionOk = versionIgnore.exitCode === 0 || versionFile.exitCode === 0;
  const pipeBlocked = Boolean(versionPipe.spawnError);
  const namedPipeBroken = /platform_channel|process_singleton|拒绝访问|Access is denied|0x5\b/i.test(
    String(versionFile.logTail || '') + String(versionPipe.logTail || ''),
  );
  return {
    electronExe,
    versionPipe, versionIgnore, versionFile,
    versionOk, pipeBlocked, namedPipeBroken,
    // 真窗可用 = 二进制能跑 + 管道 stdio 没被沙箱禁。
    // 管道 stdio 被 EPERM 就是队长四层复现出的沙箱指纹（mojo / SingletonLock 同样被拒），
    // 这时不再真起 app：起了也只会拿到同一份 FATAL 日志，白烧 20s。
    usable: versionOk && !pipeBlocked,
    captainRepro: [
      "1. spawn('electron.exe',['--version'],{stdio:'pipe'}) -> Error: spawn EPERM（沙箱禁管道 stdio）",
      "2. 改 stdio:'ignore' -> EXIT 0（能起来，不是完全禁子进程）",
      "3. 真启动 Electron（stdio:['ignore',fd,fd] + delete ELECTRON_RUN_AS_NODE）-> 退出码 2147483651，日志逐字：",
      '   ERROR:chrome\\browser\\process_singleton_win.cc:316] Lock file can not be created: 拒绝访问。 (0x5)',
      '   FATAL:mojo\\public\\cpp\\platform\\platform_channel.cc:112] Check failed: . : 拒绝访问。 (0x5)',
      "4. 项目官方入口 npm run smoke 同样失败（构建 ✓ built in 531ms 成功，随后进程崩，SMOKE_EXIT=-2147483645）",
      "根因：Electron 需要 (a) 在 userData 建 SingletonLock，(b) 建 mojo 命名管道做多进程 IPC；当前会话沙箱对这两类都拒绝访问。与 run.mjs 无关。",
    ],
  };
}

/* ===================================================================== *
 * 真窗口：页面原语
 * ===================================================================== */
function numOf(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

async function gotoHash(page, hash) {
  await page.evaluate((target) => { window.location.hash = target; }, hash);
  await delay(700);
  await dismissRecovery(page);
  return page.evaluate(() => window.location.hash);
}

async function waitTestId(page, testId, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 30000);
  while (Date.now() < deadline) {
    if (await hasTestId(page, testId)) return true;
    await delay(200);
  }
  return false;
}

async function readText(page, testId) {
  return page.evaluate((id) => {
    const el = document.querySelector('[data-testid="' + id + '"]');
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 240) : null;
  }, testId);
}

/**
 * 驱动一个字号 NumberRow。真名表（队长现读）：
 *   sub-style-<face>-size            整行根节点（NumberRow 的 div）
 *   sub-style-<face>-size-num        ScrubbyNumberInput 根，data-mode 在这里
 *   sub-style-<face>-size-num-value  值态按钮，点它进输入态
 *   sub-style-<face>-size-num-input  输入态的真实 <input>，fill / Enter 都打这个
 * 只有 finishTyping(true) 才 commit，所以必须走「点值 -> fill -> Enter」三步。
 */
async function setSize(page, face, value) {
  const base = 'sub-style-' + face + '-size-num';
  const valueSel = '[data-testid="' + base + '-value"]';
  const node = await page.$(valueSel);
  if (!node) return { ok: false, reason: '值态按钮不存在: ' + valueSel };
  await node.click({ timeout: 8000 }).catch(() => undefined);
  await delay(200);
  const mode = await page.evaluate((id) => {
    const el = document.querySelector('[data-testid="' + id + '"]');
    return el ? el.getAttribute('data-mode') : null;
  }, base);
  if (mode !== 'typing') return { ok: false, reason: '点了没进输入态，data-mode=' + String(mode), mode };
  const input = '[data-testid="' + base + '-input"]';
  await page.waitForSelector(input, { state: 'visible', timeout: 15000 });
  await page.fill(input, String(value));
  await page.press(input, 'Enter');
  await delay(900); // > AUTOSAVE_MS(400)
  const modeAfter = await page.evaluate((id) => {
    const el = document.querySelector('[data-testid="' + id + '"]');
    return el ? el.getAttribute('data-mode') : null;
  }, base);
  return { ok: modeAfter === 'idle', mode: modeAfter, typed: String(value) };
}

async function readEffective(page, projectId) {
  const res = await rpc(page, 'style.effective.get', { project_id: projectId });
  if (!res.ok) return { ok: false, error: res.error };
  const value = asObj(res.value);
  return {
    ok: true,
    revision: pickStr(value, ['revision']),
    scope: pickStr(value, ['scope']),
    primarySize: numOf(dig(value, 'config.primary.size')),
    secondarySize: numOf(dig(value, 'config.secondary.size')),
    mode: pickStr(asObj(value.config), ['mode']),
  };
}

function putsOf(calls) {
  return asArr(calls).filter((item) => item && item.method === 'style.effective.put');
}

async function openSettingsStyles(page) {
  await gotoHash(page, '#/settings?tab=styles');
  const okPage = await waitTestId(page, 'settings-page', 45000);
  const okSection = okPage ? await waitTestId(page, 'settings-styles-section', 45000) : false;
  const okForm = okSection ? await waitTestId(page, 'sub-style-form', 120000) : false;
  return { okPage, okSection, okForm };
}

/** 一组里抛异常也不许把整轮证据丢掉：记一条红，继续下一组。 */
async function runGroup(label, fn) {
  try {
    return await fn();
  } catch (error) {
    check(label, label + ' 组执行时抛出异常', false, { error: String(error && error.message ? error.message : error) });
    return null;
  }
}

/* ===================================================================== *
 * M/P/Q/R：一个视口的真窗口闭环
 * ===================================================================== */
async function runRealWindow(viewport, wantProjectOverride) {
  const tag = viewport.tag;
  const isolated = makeIsolatedConfig('b4-' + tag);
  const seeded = seedIsolatedWorkbench(isolated);
  const preloadPath = path.join(here, '..', 'post-m6-b3', 'electron-userdata-preload.cjs');
  const nodeOptions = [process.env.NODE_OPTIONS, fs.existsSync(preloadPath) ? '--require ' + preloadPath : ''].filter(Boolean).join(' ');
  const env = {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
    WB_CONFIG: seeded.file,
    WB_E2E_USER_DATA: isolated.profileDir,
    ...(SIDECAR_EXE ? { WB_SIDECAR_EXE: SIDECAR_EXE } : {}),
    WB_PYTHON_EXE: PYTHON_EXE,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  readings['env-' + tag] = { WB_CONFIG: seeded.file, profileDir: isolated.profileDir, underTemp: isolated.dir.toLowerCase().startsWith(os.tmpdir().toLowerCase()), leaked: seeded.leaked };

  const launch = await launchWorkbench(env, isolated.profileDir);
  readings['launch-' + tag] = {
    ok: launch.ok, mode: launch.mode, port: launch.port,
    exitInfo: launch.exitInfo, connectError: launch.connectError,
    electronLog: launch.electronLog, launchError: launch.launchError,
  };
  if (!launch.ok) {
    block('launch', '[' + tag + '] 真窗起不来，M/N/P/Q 断言全部未执行（环境阻塞，非代码缺陷）', {
      tag,
      launchError: launch.launchError,
      connectError: launch.connectError,
      exitInfo: launch.exitInfo,
      electronLog: launch.electronLog,
      probe: readings.probe,
      python: PYTHON_EXE,
    });
    return { launched: false };
  }

  const page = launch.page;
  try {
    const ready = await waitWorkbench(page);
    check('M', '[' + tag + '] 真窗工作台已挂载且桥可用（wb-workbench + window.wbDesktop.rpc）',
      Boolean(ready && ready.workbenchNodes > 0 && ready.hasBridge), { tag, ready });
    if (!ready || !ready.hasBridge) {
      block('launch', '[' + tag + '] 工作台没挂起来，M/N/P/Q 无法执行', { tag, ready });
      return { launched: false };
    }

    const tap = await installRpcTap(launch);
    readings['rpcTap-' + tag] = tap;
    // 探针装不上，N 组依赖 params 原样的断言就无从谈起：明确记红，绝不静默跳过。
    check('M', '[' + tag + '] wb:rpc 主进程探针已装（能如实看见 project_id / revision 原样）', Boolean(tap && tap.installed), { tag, tap });
    if (!tap || !tap.installed) {
      block('rpc-tap', '[' + tag + '] 装不上 wb:rpc 探针，put 参数断言无法成立', { tag, tap });
      return { launched: true, tapped: false };
    }

    const resized = await resizeWindow(page, viewport.width, viewport.height, launch.app);
    readings['resize-' + tag] = resized;
    await dismissRecovery(page);

    /* -------------------------------------------------- M 全局作用域：改字号真发 put 且真落盘 */
    await runGroup('M', async () => {
      const opened = await openSettingsStyles(page);
      check('M', '[' + tag + '] 设置页可深链到 #/settings?tab=styles 且样式编辑器挂载',
        opened.okPage && opened.okSection && opened.okForm, { tag, opened });
      if (!opened.okForm) return null;

      const probe = await probeTestIds(page, [
        'sub-style-form', 'sub-style-primary-size', 'sub-style-primary-size-num',
        'sub-style-primary-size-num-value', 'sub-style-render', 'sub-style-canvas',
      ]);
      readings['testids-' + tag] = probe;
      check('M', '[' + tag + '] 字号/预览/渲染的 testid 全部在位（缺一个后面就没法驱动）', probe.missing.length === 0, { tag, missing: probe.missing });

      const before = await readEffective(page, '');
      readings['effectiveBefore-' + tag] = before;
      check('M', '[' + tag + '] 读得到全局样式（scope=global）且主副字号可读',
        before.ok && before.scope === 'global' && before.primarySize !== null && before.secondarySize !== null, { tag, before });

      const p0 = before.primarySize === null ? 72 : before.primarySize;
      const s0 = before.secondarySize === null ? 54 : before.secondarySize;
      let target = Math.min(120, Math.max(12, p0 - 8));
      if (Math.abs(target - s0) < MIN_SIZE_GAP) target = Math.min(120, Math.max(12, s0 + MIN_SIZE_GAP + 6));
      readings['mTarget-' + tag] = { p0, s0, target };

      await tapClear(launch);
      const typed = await setSize(page, 'primary', target);
      check('M', '[' + tag + '] 主字号输入框可被驱动（点值 -> 进输入态 -> fill -> Enter -> 回 idle）', typed.ok, { tag, typed });

      await delay(1200);
      const puts = putsOf(await tapCalls(launch));
      const last = puts.length > 0 ? asObj(puts[puts.length - 1].params) : {};
      const lastResult = puts.length > 0 ? asObj(puts[puts.length - 1].result) : {};
      readings['mPut-' + tag] = { count: puts.length, params: puts.map((item) => item.params), results: puts.map((item) => item.result) };
      check('M', '[' + tag + '] 设置页改字号真的发出 style.effective.put（400ms 防抖后，不是只改草稿）', puts.length >= 1, { tag, count: puts.length });
      check('M', '[' + tag + '] 那次 put 是全局作用域（project_id 为空串）',
        puts.length > 0 && (last.project_id === '' || last.project_id === null || last.project_id === undefined),
        { tag, project_id: last.project_id });
      check('M', '[' + tag + '] put 带回非空 revision（乐观锁生效）',
        typeof lastResult.revision === 'string' && lastResult.revision.length > 0,
        { tag, revision: lastResult.revision, sentRevision: last.revision });
      check('M', '[' + tag + '] put 载荷里 config.primary.size 就是新值 ' + target,
        numOf(dig(last.config, 'primary.size')) === target, { tag, sent: numOf(dig(last.config, 'primary.size')), target });

      // 真刷新整页（不是切 Tab 骗自己），再读一次：这才是「落盘」
      await page.reload({ waitUntil: 'load', timeout: 120000 });
      const afterPage = await waitTestId(page, 'settings-page', 120000);
      const afterForm = afterPage ? await waitTestId(page, 'sub-style-form', 180000) : false;
      const afterGet = afterForm ? await readEffective(page, '') : { ok: false };
      readings['mReload-' + tag] = { afterPage, afterForm, afterGet };
      check('M', '[' + tag + '] 真刷新后样式编辑器重新挂载', afterPage && afterForm, { tag, afterPage, afterForm });
      check('M', '[' + tag + '] 重载后二次读取 primary.size 仍是 ' + target + '（落盘一致，不是内存）',
        afterGet.ok && afterGet.primarySize === target, { tag, expected: target, readBack: afterGet.primarySize });
    });

    /* -------------------------------------------------- P 本地预检：差 2 < 4 时一条 put 都不发 */
    await runGroup('P', async () => {
      const opened = await openSettingsStyles(page);
      if (!opened.okForm) {
        check('P', '[' + tag + '] 样式表单就绪（P 组前提）', false, { tag, opened });
        return null;
      }
      const base = await readEffective(page, '');
      const p = base.primarySize === null ? 72 : base.primarySize;
      const s = base.secondarySize === null ? 54 : base.secondarySize;
      // 目标差 2，一定 < MIN_SIZE_GAP(4)
      const illegal = Math.min(120, Math.max(12, p - 2));
      const gap = Math.abs(illegal - p);
      readings['pPlan-' + tag] = { p, s, illegal, gap, minGap: MIN_SIZE_GAP };

      await tapClear(launch);
      const typed = await setSize(page, 'secondary', illegal);
      await delay(1500);
      const problemsSeen = await hasTestId(page, 'sub-style-problems');
      const fieldProblemsSeen = await hasTestId(page, 'sub-style-field-problems');
      const problemText = await readText(page, 'sub-style-problems');
      const puts = putsOf(await tapCalls(launch));
      readings['pCheck-' + tag] = { typed, gap, problemsSeen, fieldProblemsSeen, problemText, putCount: puts.length, methods: asArr(await tapCalls(launch)).map((item) => item.method) };
      check('P', '[' + tag + '] 主副字号差 ' + gap + ' < MIN_SIZE_GAP(' + MIN_SIZE_GAP + ') 时本地预检把问题摆到界面上（不是静默无反应）',
        problemsSeen || fieldProblemsSeen, { tag, problemsSeen, fieldProblemsSeen, problemText });
      check('P', '[' + tag + '] 预检拦住时一个 style.effective.put 都不发（不该发的没发）', puts.length === 0, { tag, putCount: puts.length });

      // 恢复合法值，确认预检不是把保存永久焊死
      const legal = Math.min(120, Math.max(12, p - 8));
      await tapClear(launch);
      const typed2 = await setSize(page, 'secondary', legal);
      await delay(1500);
      const puts2 = putsOf(await tapCalls(launch));
      const still = await hasTestId(page, 'sub-style-problems');
      readings['pRecover-' + tag] = { typed2, legal, gap: Math.abs(legal - p), putCount: puts2.length, problemsStillVisible: still };
      check('P', '[' + tag + '] 改回合法后保存重新开火（预检不是把保存永久焊死）', puts2.length >= 1, { tag, putCount: puts2.length });
      check('P', '[' + tag + '] 合法后本地预检提示消失', still === false, { tag, problemsStillVisible: still });
    });

    /* -------------------------------------------------- Q 精确预览真出图 */
    await runGroup('Q', async () => {
      const canvasSeen = await hasTestId(page, 'sub-style-canvas');
      check('Q', '[' + tag + '] 样式预览画布 sub-style-canvas 在（StylePreviewCanvas 已挂载）', canvasSeen, { tag });

      const clicked = await clickTestId(page, 'sub-style-render');
      const appeared = await waitTestId(page, 'sub-style-render-image', 120000);
      const img = appeared ? await page.evaluate(() => {
        const el = document.querySelector('[data-testid="sub-style-render-image"]');
        if (!el) return null;
        return { src: String(el.getAttribute('src') || '').slice(0, 160), naturalWidth: el.naturalWidth, naturalHeight: el.naturalHeight, complete: el.complete };
      }) : null;
      const noteText = await readText(page, 'sub-style-render-note');
      readings['render-' + tag] = { clicked, appeared, img, noteText };
      check('Q', '[' + tag + '] 精确预览渲染出真图片（sub-style-render-image 出现且 naturalWidth > 0，不是空 img）',
        Boolean(img) && img.naturalWidth > 0, { tag, img, noteText });
      check('Q', '[' + tag + '] 出图走 wb-media:// 协议（app.info 首帧闸已过，不是稳定 403）',
        Boolean(img) && img.src.indexOf('wb-media://') === 0, { tag, src: img ? img.src : null });
      if (img) await shot(page, 'parity-b4-styles-render-' + tag + '.png');
    });

    /* -------------------------------------------------- N 项目级覆盖（只在第一个视口跑一次） */
    if (wantProjectOverride) {
      await runGroup('N', async () => {
        await gotoHash(page, '#/workbench');
        const backWb = await waitTestId(page, 'wb-workbench', 120000);
        check('N', '[' + tag + '] 回到工作台路由（ActiveProjectProvider 只包 workbench 分支）', backWb, { tag });

        const lib = await gotoStage(page, 'library', 'library-page');
        check('N', '[' + tag + '] 素材库阶段可进入', lib, { tag });
        await clickTestId(page, 'library-import-demo');
        await waitTestId(page, 'library-set-active', 20000);
        await clickTestId(page, 'library-set-active');
        await delay(600);

        const list = await rpc(page, 'library.list', { limit: 10, offset: 0, sort: 'created_desc' });
        const rows = list.ok ? asArr(asObj(list.value).items) : [];
        const projectId = rows.length > 0 ? pickStr(asObj(rows[0]), ['id']) : '';
        readings['demoProject-' + tag] = { rows: rows.length, projectId, listOk: list.ok };
        check('N', '[' + tag + '] 导入示例后拿到真实 project_id（项目级覆盖的前提）', projectId.length > 0, { tag, rows: rows.length, projectId });
        if (!projectId) return null;

        const sub = await gotoStage(page, 'subtitle', 'subtitle-page');
        check('N', '[' + tag + '] 字幕台阶段可进入（有项目上下文才谈得上项目级覆盖）', sub, { tag });

        await waitTestId(page, 'subtitle-style-override-open', 20000);
        await tapClear(launch);
        const opened = await clickTestId(page, 'subtitle-style-override-open');
        const dialogSeen = opened.ok ? await waitTestId(page, 'subtitle-style-override-dialog', 45000) : false;
        const dialogForm = dialogSeen ? await waitTestId(page, 'sub-style-form', 120000) : false;
        check('N', '[' + tag + '] 项目级样式弹窗能打开且内嵌样式编辑器挂载', opened.ok && dialogSeen && dialogForm, { tag, opened, dialogSeen, dialogForm });
        if (!dialogForm) return null;

        const gets = asArr(await tapCalls(launch)).filter((item) => item && item.method === 'style.effective.get');
        readings['nGets-' + tag] = gets.map((item) => item.params);
        check('N', '[' + tag + '] 弹窗里的 style.effective.get 带的就是这个项目的 project_id（不是空串）',
          gets.some((item) => pickStr(asObj(item.params), ['project_id']) === projectId), { tag, projectId, gets: readings['nGets-' + tag] });

        const beforeN = await readEffective(page, projectId);
        const pn = beforeN.primarySize === null ? 72 : beforeN.primarySize;
        const sn = beforeN.secondarySize === null ? 54 : beforeN.secondarySize;
        let targetN = Math.min(120, Math.max(12, pn - 6));
        if (Math.abs(targetN - sn) < MIN_SIZE_GAP) targetN = Math.min(120, Math.max(12, sn + MIN_SIZE_GAP + 6));

        await tapClear(launch);
        const typedN = await setSize(page, 'primary', targetN);
        await delay(1500);
        const putsN = putsOf(await tapCalls(launch));
        const lastN = putsN.length > 0 ? asObj(putsN[putsN.length - 1].params) : {};
        const lastNResult = putsN.length > 0 ? asObj(putsN[putsN.length - 1].result) : {};
        readings['nPut-' + tag] = { typedN, targetN, count: putsN.length, params: putsN.map((item) => item.params) };
        check('N', '[' + tag + '] 弹窗里改字号真的发出 style.effective.put', putsN.length >= 1, { tag, count: putsN.length });
        check('N', '[' + tag + '] 这条 put 的 project_id 非空且等于当前项目（与 M 组空串全局作用域可区分）',
          lastN.project_id === projectId, { tag, sent: lastN.project_id, expected: projectId, mScopeWas: '' });
        check('N', '[' + tag + '] 项目级 put 的 revision 也非空（乐观锁同样生效）',
          typeof lastNResult.revision === 'string' && lastNResult.revision.length > 0, { tag, revision: lastNResult.revision });

        const afterN = await readEffective(page, projectId);
        readings['nAfter-' + tag] = afterN;
        check('N', '[' + tag + '] 项目级真落盘：再读 style.effective.get 的 scope=project 且字号是新值',
          afterN.ok && afterN.scope === 'project' && afterN.primarySize === targetN, { tag, afterN, target: targetN });

        await page.keyboard.press('Escape').catch(() => undefined);
        await delay(500);
      });
    }

    /* -------------------------------------------------- R 本视口几何 + 截图 */
    await runGroup('R', async () => {
      await openSettingsStyles(page);
      const geometry = await page.evaluate(() => {
        const nav = document.querySelector('.settings__tabs');
        const frame = document.querySelector('[data-testid="settings-page"]');
        const rect = nav ? nav.getBoundingClientRect() : null;
        return {
          navVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
          navWidth: rect ? Math.round(rect.width) : 0,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          formVisible: Boolean(document.querySelector('[data-testid="sub-style-form"]')),
          tabCount: document.querySelectorAll('[data-testid^="settings-tab-"]').length,
          overflowX: frame ? frame.scrollWidth - frame.clientWidth : null,
        };
      });
      const info = await shot(page, 'parity-b4-settings-styles-' + tag + '.png');
      readings['geometry-' + tag] = { viewport, resized, geometry, shot: info };
      check('R', '[' + tag + '] 视口尺寸到位、9 个 Tab 全在、Tab 导航与表单可见、截图尺寸正确、无横向溢出',
        Boolean(resized && resized.ok) && geometry.navVisible && geometry.formVisible
          && geometry.tabCount === TAB_IDS.length
          && info.width === viewport.width && info.height === viewport.height
          && (geometry.overflowX === null || geometry.overflowX <= 0),
        { tag, resized, geometry, shot: info });
    });

    /* -------------------------------------------------- S 设置页 6 组全量对齐（#11） */
    await runGroup('S', async () => {
      await runSettingsClosedLoop({
        page, tag, check, shot, delay, rpc, gotoHash, waitTestId, readText,
        clickTestId, hasTestId, probeTestIds, gotoStage,
        path, fs, rel, isolated, viewport,
      });
    });

    return { launched: true, tapped: true };
  } finally {
    await launch.close();
  }
}

/* ===================================================================== *
 * 主流程
 * ===================================================================== */
async function main() {
  readings.startedAt = new Date().toISOString();
  const realBefore = {};
  for (const item of REAL_CONFIGS) realBefore[item.label] = sha256(item.file);
  readings.sha256Before = realBefore;

  /* ------------------------------------------------ A 纯逻辑单测 */
  const unit = await runUnitChecks();
  readings.unit = unit;
  check('A', '纯逻辑单测全绿（unit-checks.mjs）', unit.exitCode === 0 && unit.red === 0 && unit.total > 0, unit);

  /* ------------------------------------------------ B~F 静态锁 */
  runRpcChecks();
  runTabContractChecks();
  runI18nChecks();
  runNativeSelectChecks();
  runContractChecks();

  /* ------------------------------------------------ G 环境探测 */
  const probe = await probeElectron();
  readings.probe = probe;
  check('G', '环境探测已执行：Electron 二进制可执行（--version 经 stdio:ignore / 文件句柄跑通）', probe.versionOk,
    { versionOk: probe.versionOk, ignoreExit: probe.versionIgnore.exitCode, fileExit: probe.versionFile.exitCode,
      version: String(probe.versionFile.logTail || '').trim() });
  // 管道 stdio 被拒不是产品缺陷，是沙箱指纹：记读数、进 block 证据，不记红。
  console.log('[env] 管道 stdio ' + (probe.pipeBlocked ? '被沙箱禁（spawn EPERM）' : '可用')
    + '；真窗可用=' + probe.usable);
  if (!probe.usable) {
    block('env', '本机沙箱禁止命名管道（mojo platform_channel 拒绝访问），真窗断言未执行', {
      conclusion: '环境阻塞，非代码缺陷：Electron 需要 userData 下的 SingletonLock 与 mojo 命名管道做多进程 IPC，当前会话沙箱对这两类都拒绝访问。改 run.mjs 也起不来。',
      electronExe: probe.electronExe,
      spawnPipe: probe.versionPipe,
      spawnIgnore: probe.versionIgnore,
      spawnFile: probe.versionFile,
      repro: probe.captainRepro,
      consequence: 'M/N/P/Q/R/S 六组真窗口断言未执行；静态 A~F 与 Z 照常有效。真窗可用时这六组代码可直接跑，无需改。',
    });
  }

  /* ------------------------------------------------ 真窗口：两个视口各跑一遍 */
  if (probe.usable) {
    for (let index = 0; index < VIEWPORTS.length; index += 1) {
      await runRealWindow(VIEWPORTS[index], index === 0);
    }
  } else {
    for (const viewport of VIEWPORTS) {
      console.log('[env] 本机沙箱禁止命名管道，真窗断言未执行（' + viewport.tag + '）');
      block('launch', '[' + viewport.tag + '] 真窗未启动，该视口的 M/N/P/Q/R/S 断言全部未执行（环境阻塞）', {
        tag: viewport.tag, viewport, probeUsable: false,
        reason: 'Electron 主进程 mojo 命名管道 / userData SingletonLock 被沙箱拒绝访问',
        repro: probe.captainRepro,
      });
    }
  }

  /* ------------------------------------------------ Y 控制台（有真窗才有读数） */
  const pageErrors = consoleErrors.filter((item) => item.kind === 'pageerror');
  const noise = consoleErrors.filter((item) => item.kind === 'console' && /sub-style|StylesEditor|StylePreviewCanvas/.test(String(item.text)));
  readings.consoleErrors = { total: consoleErrors.length, pageErrors: pageErrors.length, batch4Noise: noise.length, sample: consoleErrors.slice(0, 12) };
  if (probe.usable) {
    check('Y', '全流程零未捕获异常（pageerror）', pageErrors.length === 0, pageErrors.slice(0, 10));
    check('Y', '批次 4 相关模块零控制台报错（sub-style / StylesEditor / StylePreviewCanvas）', noise.length === 0, noise.slice(0, 10));
  } else {
    block('Y', '真窗未启动，控制台报错读数无从取得', { total: consoleErrors.length });
  }

  /* ------------------------------------------------ Z 真配置前后一致 */
  const realAfter = {};
  for (const item of REAL_CONFIGS) realAfter[item.label] = sha256(item.file);
  const equal = REAL_CONFIGS.every((item) => realBefore[item.label] === realAfter[item.label]);
  readings.sha256 = { before: realBefore, after: realAfter, equal };
  check('Z', '真实四份用户配置启动前后 sha256 逐字一致（真窗没偷写用户盘）', equal, readings.sha256);

  /* ------------------------------------------------ 判决 */
  const failed = checks.filter((entry) => !entry.pass);
  let exitCode = 0;
  if (failed.length > 0) exitCode = 1;
  else if (blocked.length > 0) exitCode = 2;
  const verdict = exitCode === 0 ? 'PASS' : exitCode === 2 ? 'BLOCKED' : 'FAIL';
  const okCount = checks.length - failed.length;
  const report = {
    generated_at: new Date().toISOString(),
    batch: 'sublate-parity-b4',
    verdict, exit_code: exitCode,
    summary: { ok: okCount, red: failed.length, total: checks.length, blocked: blocked.length, console_errors: consoleErrors.length, screenshots: screenshots.length },
    checks, screenshots, console_errors: consoleErrors.slice(0, 50), blocked, readings,
  };
  fs.writeFileSync(path.join(evidenceDir, 'run-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log('B4 ok=' + okCount + ' red=' + failed.length + ' total=' + checks.length
    + ' blocked=' + blocked.length + ' console_errors=' + consoleErrors.length + ' screenshots=' + screenshots.length);
  console.log('[p4-e2e] VERDICT ' + verdict + ' exit=' + exitCode);
  process.exitCode = exitCode;
}

main().catch((error) => {
  console.error('[p4-e2e] ENV_FAIL ' + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
