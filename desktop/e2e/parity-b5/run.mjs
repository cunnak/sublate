/**
 * run.mjs —— 批次 5（Sublate Parity · #12 总结台 + #13 发布台，方案 1A + 2A / D22）真窗口 E2E。
 * ---------------------------------------------------------------------------
 * 结构照抄 parity-b4/run.mjs：静态锁 + 环境探测 + 两个视口的真窗口闭环 + 真配置 sha256。
 * 三写者切分（本文件是 C 的验收套件，不改任何被验收代码）：
 *   A = 契约 + 总结台（member-a-summary）
 *   B = 发布台（member-b-publish）
 *   C = i18n + business-pages.css + 本套件（member-c-shared，唯一写者）
 *
 * 组别：
 *   A  unit-checks.mjs 全绿（38 条静态/渲染断言）
 *   B  批次 5 冻结 RPC 与契约声明（publish.withdraw / app.open_url / summary.start.extra_prompt）
 *   C  阶段路由：6 阶段冻结顺序 + #/publish 归一到 summary 并打开发布视图 + 顶栏无 publish Tab
 *   D  i18n 双语：verify-i18n.mjs 退出 0 + zh-CN 两条既有文案逐字保留 + en-US-pages 零 CJK
 *   E  business-pages.css：css-audit.mjs 退出 0 + 36 个新类齐全 + 新段零硬编码色值
 *   F  testid 契约自检：counts 与去重后名单必须自洽（raw 40 / unique 39，重复项 publish-bind-input）
 *   G  批次 5 新增调用点真实存在（publish.withdraw / app.open_url / extra_prompt）
 *   M  真窗：工作台挂载 + wb:rpc 探针 + 视口尺寸
 *   N  真窗：导入示例并设为当前项目（后面所有项目级视图的前提）
 *   P  真窗：#/summary 与 #/publish 两条路由落在总结台，且发布视图被选中
 *   Q  真窗：总结台草稿视图的新锚点（结构化 / 差异 / 作业条 / 集合概览 / 导出 / 角色退役）
 *   R  真窗：发布视图的新锚点（状态条 / 概览 / 计数 / 复制 / 重生成 / 删除 / 撤回 / 解析视频 / 备注脱敏）
 *   S  真窗：中英双语实时切换（<html lang> 与界面文案同步翻转，切回来不留残影）
 *   T  真窗：几何 + 截图（两个视口各四张）
 *   Y  控制台：零未捕获异常 + 批次 5 模块零报错
 *   Z  真实四份用户配置启动前后 sha256 逐字一致
 *
 * 退出码：0 全绿；1 有红；2 环境阻塞（真窗起不来 / 前置文件缺失）。
 * 红不是脚本写错：A/B 尚未落地的锚点（F 新增 testid、G 新增调用点、Q/R 新锚点）在批次 5 落地前必然是红的，
 * t7 负责把它们转绿。断言名字里写清「预期红」的位置只在本注释里，check 输出不带预期。
 */
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..', '..');
const repo = path.resolve(desktop, '..');
const evidenceDir = path.join(here, 'evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

const electronExe = path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe');
const defaultSidecarExe = path.join(desktop, 'sidecar', 'VideoWorkbenchSidecar.exe');
const SIDECAR_EXE = process.env.WB_SIDECAR_EXE || (fs.existsSync(defaultSidecarExe) ? defaultSidecarExe : '');
const PYTHON_EXE = process.env.WB_PYTHON_EXE || 'C:\\anaconda\\python.exe';

/** 两个必看视口（1280x800 默认档，1100x720 窄档）。 */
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

/** 批次 5 冻结的两条新 RPC（docs/decisions-sublate-parity.md 批次 5 施工冻结）。 */
const B5_RPC = ['publish.withdraw', 'app.open_url'];

/** summary.start 的新增入参（不是新方法，只加一个可选参数）。 */
const B5_PARAM = 'extra_prompt';

/** D17.1 冻结的 6 阶段顺序（7 -> 6 收口，publish 并入 summary）。 */
const STAGE_KEYS_FROZEN = ['capture', 'library', 'subtitle', 'summary', 'clip', 'merge'];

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
 * 隔离配置：副本落 %TEMP%，只改 storage 段（照抄 parity-b1/b2/b3/b4）
 * ===================================================================== */
function makeIsolatedConfig(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-p5-' + tag + '-'));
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
  // S 组要切语言：默认从 zh-CN 起跑，免得被用户上次留下的 en-US 带偏。
  doc.desktop.language = 'zh-CN';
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
 * 子进程：unit-checks / verify-i18n / css-audit（临时文件做 stdio，沙箱禁命名管道）
 * ===================================================================== */
function runCaptured(command, args, options) {
  const logFile = path.join(os.tmpdir(), 'wb-p5-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.log');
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

function parseSummaryLine(text, prefix) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean);
  const line = lines.find((item) => item.startsWith(prefix)) || '';
  const m = /ok=(\d+)\s+red=(\d+)\s+total=(\d+)/.exec(line);
  return { line, ok: m ? Number(m[1]) : null, red: m ? Number(m[2]) : null, total: m ? Number(m[3]) : null, tail: lines.slice(-8) };
}

async function runNodeScript(scriptName) {
  const result = await runCaptured(process.execPath, [path.join(here, scriptName)], { cwd: desktop, timeout: 300000 });
  const text = String(result.text || '');
  const parsed = parseSummaryLine(text, 'ok=');
  return {
    script: scriptName,
    exitCode: result.status,
    spawnError: result.error ? String(result.error.code || result.error) : null,
    summary: parsed.line,
    ok: parsed.ok, red: parsed.red, total: parsed.total,
    verdict: (text.split(/\r?\n/).find((line) => line.includes('VERDICT')) || '').trim(),
    tail: parsed.tail,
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

function readDesktopFile(relPath) {
  const file = path.join(desktop, relPath.split('/').join(path.sep));
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}
/* ===================================================================== *
 * 启动 / 基础观测（照抄 parity-b4：宿主机 playwright._electron，沙箱 spawn EPERM 时回退 CDP）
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

async function gotoHash(page, hash) {
  await page.evaluate((target) => { window.location.hash = target; }, hash);
  await delay(700);
  await dismissRecovery(page);
  return page.evaluate(() => window.location.hash);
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

async function waitTestId(page, testId, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 30000);
  while (Date.now() < deadline) {
    if (await hasTestId(page, testId)) return true;
    await delay(200);
  }
  return false;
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

async function readText(page, testId) {
  return page.evaluate((id) => {
    const el = document.querySelector('[data-testid="' + id + '"]');
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 240) : null;
  }, testId);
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
 * 契约（parity-b5/shared-contract.json）—— F 组自检的唯一真源
 * ===================================================================== */
function loadContract() {
  const file = path.join(here, 'shared-contract.json');
  if (!fs.existsSync(file)) return { ok: false, file, error: 'shared-contract.json 不存在' };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ok: true, file, doc };
  } catch (error) {
    return { ok: false, file, error: String(error && error.message ? error.message : error) };
  }
}

function linesWith(text, prefix) {
  return String(text || '').split(/\r?\n/).filter((line) => line.trim().startsWith(prefix)).map((line) => line.trim());
}

/* ===================================================================== *
 * B 批次 5 冻结 RPC + summary.start 新参数
 * ===================================================================== */
function runRpcChecks() {
  const contract = readDesktopFile('shared/ipc-contract.ts');
  const declared = B5_RPC.filter((method) => contract.includes('"' + method + '"') || contract.includes("'" + method + "'"));
  const missingDecl = B5_RPC.filter((method) => !declared.includes(method));
  check('B', '批次 5 两条新 RPC 在 shared/ipc-contract.ts 的 WbRpcMethodMap 里声明',
    missingDecl.length === 0, { required: B5_RPC, missing: missingDecl });

  const scan = scanRpcUsage(B5_RPC);
  readings.rpcScan = scan;
  const zero = B5_RPC.filter((method) => scan[method].total === 0);
  check('B', '两条新 RPC 在 desktop/src（排除 i18n、排除注释）都有调用点（声明了没人用等于没落地）',
    zero.length === 0, {
      required: B5_RPC.length,
      zeroCalls: zero,
      counts: Object.fromEntries(B5_RPC.map((method) => [method, scan[method].total])),
      sites: Object.fromEntries(B5_RPC.map((method) => [method, scan[method].sites])),
    });

  // summary.start 不是新方法，只在入参里多一个可选 extra_prompt；三处都要有：契约、调用点、参数类型。
  const contractHasParam = new RegExp('extra_prompt').test(contract);
  const paramScan = scanRpcUsage([B5_PARAM]);
  readings.paramScan = paramScan;
  check('B', 'summary.start 的新可选入参 extra_prompt 在契约与调用点都出现（零新 RPC 方法，只加参数）',
    contractHasParam && paramScan[B5_PARAM].total > 0,
    { param: B5_PARAM, contractHasParam, callSites: paramScan[B5_PARAM].total, sites: paramScan[B5_PARAM].sites });
}

/* ===================================================================== *
 * C 阶段路由：6 阶段冻结 + #/publish 归一到 summary
 * ===================================================================== */
function runStageRouteChecks() {
  const stages = readDesktopFile('src/workspace/stages.ts');
  const code = stripComments(stages).join('\n');
  const parsed = [];
  const re = /key:\s*"([a-z]+)",\s*\n\s*titleKey:/g;
  let m;
  while ((m = re.exec(code)) !== null) parsed.push(m[1]);
  check('C', 'STAGES 恰好 6 项且顺序为 D17.1 冻结顺序（capture/library/subtitle/summary/clip/merge）',
    JSON.stringify(parsed) === JSON.stringify(STAGE_KEYS_FROZEN), { parsed, expected: STAGE_KEYS_FROZEN });
  check('C', '顶栏没有独立 publish 阶段（7 -> 6 收口）：STAGE_KEYS 里不含 publish',
    !parsed.includes('publish') && /export const STAGE_KEYS: ActiveStageKey\[\] = STAGES\.map/.test(code),
    { parsed, hasPublish: parsed.includes('publish') });
  check('C', '#/publish 路由归一到 summary 并打开发布视图（readStageRoute 返回 {stage:"summary", summaryView:"publish"}）',
    /if \(path === "publish"\) return \{ stage: "summary", summaryView: "publish" \};/.test(code),
    { routeRule: 'publish -> summary + summaryView=publish' });
  check('C', '非 publish 的已知阶段路由把 summaryView 置 null（切走时不能把发布视图带着跑）',
    /return \{ stage: path as ActiveStageKey, summaryView: null \};/.test(code),
    { routeRule: 'known stage -> summaryView null' });
  const shell = stripComments(readDesktopFile('src/workspace/WorkbenchShell.tsx')).join('\n');
  check('C', '壳层按 route.summaryView 切视图：有值就 set 过去，没有就回落 draft',
    /const route = readStageRoute\(window\.location\.hash\)/.test(shell)
      && /if \(route\.summaryView\)/.test(shell)
      && /setSummaryProjectView\(route\.summaryView\)/.test(shell)
      && /setSummaryProjectView\("draft"\)/.test(shell),
    { shellWiring: 'WorkbenchShell readStageRoute -> setSummaryProjectView' });
  const stageWs = stripComments(readDesktopFile('src/workspace/StageWorkspace.tsx')).join('\n');
  check('C', '阶段头按 STAGES 派生 Tab，且总结台三种模式（project/light/collection）都从同一处渲染',
    /data-testid="summary-mode"/.test(stageWs)
      && /\["project", "light", "collection"\] as SummaryMode\[\]/.test(stageWs)
      && /data-mode=\{mode\}/.test(stageWs),
    { summaryModes: ['project', 'light', 'collection'] });
}

/* ===================================================================== *
 * D i18n 双语（verify-i18n.mjs 是子进程，读数原样带出来）
 * ===================================================================== */
async function runI18nChecks() {
  const run = await runNodeScript('verify-i18n.mjs');
  readings.i18nRun = run;
  check('D', 'verify-i18n.mjs 退出 0：双字典键数相等、零重复、占位符对齐、en-US 零 CJK',
    run.exitCode === 0, { exitCode: run.exitCode, verdict: run.verdict, keys: linesWith(run.tail.join('\n'), 'I18N_KEYS'), tail: run.tail });

  const zh = readDesktopFile('src/i18n/zh-CN.ts');
  const hasConclusion = zh.includes('核心结论');
  const hasWatchOrder = zh.includes('推荐观看顺序');
  check('D', 'zh-CN 逐字保留两条既有文案「核心结论」「推荐观看顺序」（后端 Markdown 小节标题就是这个词）',
    hasConclusion && hasWatchOrder, { hasConclusion, hasWatchOrder });

  const enPages = readDesktopFile('src/i18n/en-US-pages.ts');
  const enCode = stripComments(enPages).filter((line) => !line.includes('"settings.language.zhCN"')).join('\n');
  const cjk = (enCode.match(/[\u4e00-\u9fff]/g) || []).length;
  readings.enCjk = { cjk, bytes: enPages.length };
  check('D', 'en-US-pages.ts 非注释代码行零 CJK 字符（豁免 settings.language.zhCN）', cjk === 0, { cjk });

  const zhCount = (zh.match(/^\s{2}"/gm) || []).length;
  const enCount = (enPages.match(/^\s{2}"/gm) || []).length;
  readings.keyCounts = { zhKeysInFile: zhCount, enKeysInFile: enCount };
  check('D', 'zh-CN.ts 与 en-US-pages.ts 顶层键行数非空（与 verify-i18n 合并口径互为交叉验证）',
    zhCount > 0 && enCount > 0, { zhKeysInFile: zhCount, enKeysInFile: enCount });
}

/* ===================================================================== *
 * E business-pages.css（css-audit.mjs 是子进程）
 * ===================================================================== */
async function runCssChecks() {
  const run = await runNodeScript('css-audit.mjs');
  readings.cssRun = run;
  check('E', 'css-audit.mjs 退出 0：36 个新类齐全、新段零硬编码色值、只用 tokens 变量',
    run.exitCode === 0, { exitCode: run.exitCode, verdict: run.verdict, tail: run.tail });

  const css = readDesktopFile('src/styles/business-pages.css');
  const anchorAt = css.indexOf('批次 5 · #12 总结台');
  check('E', 'business-pages.css 里有批次 5 锚点注释（新段可定位，audit 与人工都靠它切片）', anchorAt >= 0, { anchorAt });

  const contract = loadContract();
  if (!contract.ok) {
    check('E', 'shared-contract.json 可解析（36 个类名的真源）', false, { error: contract.error });
    return;
  }
  const names = asArr(contract.doc.cssClasses).map((item) => pickStr(asObj(item), ['name']));
  const missing = names.filter((name) => !css.includes('.' + name));
  readings.cssClasses = { total: names.length, missing };
  check('E', '契约冻结的 ' + names.length + ' 个 wb- 类在 business-pages.css 里逐名有样式', missing.length === 0, { total: names.length, missing });

  // 新段单独再查一遍硬编码色值：先剥 CSS 块注释再扫描。
  const sectionStart = css.lastIndexOf('/*', anchorAt);
  const section = sectionStart >= 0 ? css.slice(sectionStart).replace(/\/\*[\s\S]*?\*\//g, ' ') : '';
  const hardColors = (section.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/g) || []);
  readings.cssSection = { start: sectionStart, bytes: section.length, hardColors: hardColors.slice(0, 8) };
  check('E', '批次 5 新段零 #RGB / rgb() / hsl() 字面量（颜色只能来自 tokens.css 变量）',
    hardColors.length === 0, { hits: hardColors.slice(0, 8), count: hardColors.length });
}

/* ===================================================================== *
 * F testid 契约自检：counts 必须与去重后名单自洽
 * ===================================================================== */
function runTestIdContractChecks() {
  const loaded = loadContract();
  if (!loaded.ok) {
    check('F', 'shared-contract.json 可解析（testid 契约自检的前提）', false, { error: loaded.error });
    return;
  }
  const doc = loaded.doc;
  const testIds = asObj(doc.testIds);
  const counts = asObj(doc.counts);
  const fresh = asArr(testIds.new);
  const preservedRaw = asArr(testIds.preserved);
  const preservedSet = new Set(preservedRaw);
  readings.testIdContract = {
    newRaw: fresh.length, newUnique: new Set(fresh).size,
    preservedRaw: preservedRaw.length, preservedUnique: preservedSet.size,
    counts,
  };

  check('F', 'testIds.new 无重复且条数与 counts.testIdsNew 一致',
    fresh.length === new Set(fresh).size && fresh.length === Number(counts.testIdsNew),
    { raw: fresh.length, unique: new Set(fresh).size, counted: counts.testIdsNew });

  check('F', 'counts.testIdsPreserved === 去重后条数且 preservedRaw 计数不小于去重数',
    Number(counts.testIdsPreserved) === preservedSet.size
      && Number(counts.testIdsPreservedRaw) >= preservedRaw.length,
    { counted: counts.testIdsPreserved, countedRaw: counts.testIdsPreservedRaw, unique: preservedSet.size, raw: preservedRaw.length });

  const dupes = preservedRaw.filter((id, index) => preservedRaw.indexOf(id) !== index);
  check('F', 'preserved 名单已去重（无重复项，且 publish-bind-input 在场）',
    dupes.length === 0 && preservedSet.has('publish-bind-input'),
    { dupes: Array.from(new Set(dupes)), hasBindInput: preservedSet.has('publish-bind-input') });

  const corpus = listSourceFiles(path.join(desktop, 'src'))
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
  const missingPreserved = preservedRaw.filter((id) => !corpus.includes(id));
  check('F', preservedSet.size + ' 个保留锚点全部仍在 desktop/src 源码里（批次 5 不许弄丢既有 data-testid）',
    missingPreserved.length === 0, { total: preservedSet.size, missing: missingPreserved });

  const missingNew = fresh.filter((id) => !corpus.includes(id));
  check('F', '批次 5 新增的 ' + fresh.length + ' 个锚点已全部落地在 desktop/src',
    missingNew.length === 0, { total: fresh.length, missingCount: missingNew.length, missing: missingNew });
}

/* ===================================================================== *
 * G 批次 5 新增调用点（B 侧 publish.withdraw / app.open_url 与 A/B 模块锚点）
 * ===================================================================== */
function runNewCallSiteChecks() {
  const scan = scanRpcUsage(['publish.withdraw', 'app.open_url']);
  readings.newCallSites = scan;
  for (const method of ['publish.withdraw', 'app.open_url']) {
    check('G', method + ' 在 desktop/src 有真实调用点（契约声明之外，界面必须真的发）',
      scan[method].total > 0, { method, total: scan[method].total, sites: scan[method].sites });
  }
  const publishCorpus = [
    readDesktopFile('src/pages/PublishPage.tsx'),
    ...listSourceFiles(path.join(desktop, 'src', 'pages', 'publish')).map((f) => fs.readFileSync(f, 'utf8')),
  ].join('\n');
  check('G', '发布台撤回链路齐全：publish-withdraw 按钮 + publish-withdraw-confirm 二次确认',
    publishCorpus.includes('"publish-withdraw"') && publishCorpus.includes('"publish-withdraw-confirm"'),
    { scope: 'src/pages/PublishPage.tsx + src/pages/publish/**' });
  check('G', '发布台删除链路齐全：publish-delete + publish-delete-confirm（不可逆动作必须二次确认）',
    publishCorpus.includes('"publish-delete"') && publishCorpus.includes('"publish-delete-confirm"'),
    { scope: 'src/pages/PublishPage.tsx + src/pages/publish/**' });
  const summaryCorpus = [
    readDesktopFile('src/pages/SummaryPage.tsx'),
    ...listSourceFiles(path.join(desktop, 'src', 'pages', 'summary')).map((f) => fs.readFileSync(f, 'utf8')),
  ].join('\n');
  check('G', '总结台侧新链路：summary-role-retired 与 summary-job-reconnect 均在场',
    summaryCorpus.includes('summary-role-retired') && summaryCorpus.includes('summary-job-reconnect'),
    { scope: 'src/pages/SummaryPage.tsx + src/pages/summary/**' });
}
/* ===================================================================== *
 * 环境探测：本机能不能起 Electron（沙箱禁命名管道时真窗必然 FATAL，不是产品缺陷）
 * ===================================================================== */
function spawnProbe(args, stdioMode, timeoutMs) {
  const logFile = path.join(os.tmpdir(), 'wb-p5-probe-' + stdioMode.replace(/[^a-z]/gi, '') + '-' + Date.now() + '.log');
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
  if (!fs.existsSync(electronExe)) {
    return { electronExe, missing: true, usable: false, versionOk: false, pipeBlocked: false, versionPipe: null, versionIgnore: null, versionFile: null };
  }
  const versionPipe = await spawnProbe(['--version'], 'pipe', 12000);
  const versionIgnore = await spawnProbe(['--version'], 'ignore', 12000);
  const versionFile = await spawnProbe(['--version'], 'file', 12000);
  const versionOk = versionIgnore.exitCode === 0 || versionFile.exitCode === 0;
  const pipeBlocked = Boolean(versionPipe.spawnError);
  return {
    electronExe, missing: false,
    versionPipe, versionIgnore, versionFile,
    versionOk, pipeBlocked,
    usable: versionOk && !pipeBlocked,
  };
}

/* ===================================================================== *
 * 真窗口：页面级组合动作
 * ===================================================================== */
async function openSummaryStage(page) {
  return gotoStage(page, 'summary', 'summary-page');
}

/** 切总结台三种模式（阶段头 segmented，data-mode 定位）。 */
async function setSummaryMode(page, mode) {
  const selector = '[data-testid="summary-mode"] button[data-mode="' + mode + '"]';
  const node = await page.$(selector);
  if (!node) return { ok: false, reason: '模式按钮不存在: ' + selector };
  try {
    await node.click({ timeout: 8000 });
    await delay(700);
    const pressed = await page.evaluate((value) => {
      const el = document.querySelector('[data-testid="summary-mode"] button[data-mode="' + value + '"]');
      return el ? el.getAttribute('aria-pressed') : null;
    }, mode);
    return { ok: pressed === 'true', pressed };
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error) };
  }
}

/* ===================================================================== *
 * 隔离夹具写入：用 WorkbenchService + repo 往 %TEMP% 库写真实项目/总结/合集/发布草稿
 * ===================================================================== */
async function runSeedFixture(isolated, configFile) {
  const seedScript = path.join(here, 'seed_fixture.py');
  const seedRoot = path.join(isolated.storage.media, 'b5-fixtures');
  const res = await runCaptured(PYTHON_EXE, [seedScript], {
    cwd: repo,
    env: {
      ...process.env,
      WB_CONFIG: configFile,
      B5_ROOT: seedRoot,
      PYTHONPATH: repo,
      PYTHONUTF8: '1',
    },
    timeout: 60000,
  });
  const lines = String(res.text || '').trim().split(/\r?\n/).filter(Boolean);
  let parsed = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { parsed = JSON.parse(lines[i]); break; } catch { /* 继续 */ }
  }
  return { ok: res.status === 0 && Boolean(parsed && parsed.ok), status: res.status, parsed, tail: lines.slice(-6) };
}

/* ===================================================================== *
 * 真窗口：一个视口的完整业务闭环
 * ===================================================================== */
async function runRealWindow(viewport) {
  const tag = viewport.tag;
  const isolated = makeIsolatedConfig('b5-' + tag);
  const seeded = seedIsolatedWorkbench(isolated);
  const fixture = await runSeedFixture(isolated, seeded.file);
  readings['fixture-' + tag] = fixture;
  check('M', '[' + tag + '] 隔离 SQLite 夹具写入成功（2 版结构化总结 + 2 集合集总览 + 富文本草稿 + 发布/撤回记录）',
    fixture.ok, { tag, status: fixture.status, parsed: fixture.parsed, tail: fixture.tail });
  if (!fixture.ok) {
    block('fixture', '[' + tag + '] 夹具写入失败，跳过真窗验收', { tag, fixture });
    return { launched: false };
  }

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
    block('launch', '[' + tag + '] 真窗起不来，M/N/P/Q/R/S/T 断言全部未执行（环境阻塞，非代码缺陷）', {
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
      block('launch', '[' + tag + '] 工作台没挂起来，N/P/Q/R/S/T 无法执行', { tag, ready });
      return { launched: false };
    }

    const tap = await installRpcTap(launch);
    readings['rpcTap-' + tag] = tap;
    check('M', '[' + tag + '] wb:rpc 主进程探针已装', Boolean(tap && tap.installed), { tag, tap });

    const resized = await resizeWindow(page, viewport.width, viewport.height, launch.app);
    readings['resize-' + tag] = resized;
    await dismissRecovery(page);
    check('M', '[' + tag + '] 视口尺寸到位（window.innerWidth/innerHeight 与目标一致）',
      Boolean(resized && resized.ok), { tag, resized });

    await runGroup('N', async () => {
      const lib = await gotoStage(page, 'library', 'library-page');
      check('N', '[' + tag + '] 素材库阶段可进入（选择夹具主项目的前提）', lib, { tag });
      const rowSel = '[data-testid="library-row-proj_b5_main"]';
      const hasRow = await page.waitForSelector(rowSel, { state: 'visible', timeout: 20000 }).then(() => true).catch(() => false);
      if (hasRow) {
        await page.click(rowSel);
        await delay(400);
      } else {
        // 回落：按标题文字点击主项目行
        await page.locator('text=批次5验收主项目').first().click({ timeout: 10000 }).catch(() => undefined);
        await delay(400);
      }
      const hasSetActive = await waitTestId(page, 'library-set-active', 15000);
      check('N', '[' + tag + '] 选中主项目后出现「设为当前项目」按钮', hasSetActive, { tag, hasRow });
      if (!hasSetActive) return null;
      await clickTestId(page, 'library-set-active');
      await delay(600);
      const list = await rpc(page, 'library.list', { limit: 10, offset: 0, sort: 'created_desc' });
      const rows = list.ok ? asArr(asObj(list.value).items) : [];
      const foundMain = rows.some((r) => pickStr(asObj(r), ['id']) === 'proj_b5_main');
      readings['project-' + tag] = { rows: rows.length, foundMain, listOk: list.ok };
      check('N', '[' + tag + '] 隔离库存在夹具主项目 proj_b5_main', foundMain, { tag, rows: rows.length });
    });

    await runGroup('P', async () => {
      const tabs = await page.evaluate(() => Array.from(document.querySelectorAll('[data-stage-tab]')).map((el) => el.getAttribute('data-stage-tab')));
      readings['stageTabs-' + tag] = tabs;
      check('P', '[' + tag + '] 顶栏恰好 6 个阶段 Tab 且不含 publish（7 -> 6 收口）',
        tabs.length === STAGE_KEYS_FROZEN.length && !tabs.includes('publish') && JSON.stringify(tabs) === JSON.stringify(STAGE_KEYS_FROZEN),
        { tag, tabs, expected: STAGE_KEYS_FROZEN });

      const summaryOk = await openSummaryStage(page);
      check('P', '[' + tag + '] 点阶段 Tab 能进总结台且 summary-page 挂载', summaryOk, { tag });

      const hashAfter = await gotoHash(page, '#/publish');
      await delay(900);
      const publishView = await page.evaluate(() => {
        const pageEl = document.querySelector('[data-testid="summary-page"]');
        const btn = document.querySelector('[data-testid="summary-view-publish"]');
        const draftBtn = document.querySelector('[data-testid="summary-view-draft"]');
        return {
          summaryPage: Boolean(pageEl),
          publishPressed: btn ? btn.getAttribute('aria-pressed') : null,
          draftPressed: draftBtn ? draftBtn.getAttribute('aria-pressed') : null,
          panel: Boolean(document.querySelector('[data-testid="summary-publish-panel"]')),
        };
      });
      readings['publishRoute-' + tag] = { hashAfter, publishView };
      check('P', '[' + tag + '] #/publish 落在总结台且自动选中「发布到 B 站」视图',
        hashAfter === '#/publish' && publishView.summaryPage && publishView.publishPressed === 'true' && publishView.draftPressed === 'false',
        { tag, hashAfter, publishView });

      // 离开总结台再回来，视图应自动回落 draft（WorkbenchShell 约定：route.stage !== "summary" 时重置）
      await gotoHash(page, '#/library');
      await delay(400);
      const back = await gotoHash(page, '#/summary');
      await delay(800);
      const draftPressed = await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="summary-view-draft"]');
        return btn ? btn.getAttribute('aria-pressed') : null;
      });
      readings['draftRoute-' + tag] = { back, draftPressed };
      check('P', '[' + tag + '] 离开总结台再回到 #/summary 时视图回落 draft', draftPressed === 'true', { tag, back, draftPressed });
    });

    await runGroup('Q', async () => {
      const onSummary = await openSummaryStage(page);
      check('Q', '[' + tag + '] 总结台草稿视图可进入', onSummary, { tag });
      await clickTestId(page, 'summary-view-draft');
      await waitTestId(page, 'summary-structured', 15000);

      const modes = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="summary-mode"] button')).map((el) => el.getAttribute('data-mode')));
      check('Q', '[' + tag + '] 总结台三模式（project/light/collection）都在阶段头',
        JSON.stringify(modes) === JSON.stringify(['project', 'light', 'collection']), { tag, modes });

      const structuredIds = [
        'summary-structured', 'summary-structured-core-conclusion', 'summary-structured-watch-order',
        'summary-structured-key-points', 'summary-structured-chapters', 'summary-structured-questions',
        'summary-content', 'summary-export-reveal', 'summary-role-retired',
        'summary-editor-section', 'summary-export', 'summary-versions',
      ];
      const probe = await probeTestIds(page, structuredIds);
      // 无弹幕源时自动弹幕折叠成单行说明（summary-danmaku-none），不再渲染状态条与开关。
      const danmakuAnchor = await page.evaluate(() => Boolean(
        document.querySelector('[data-testid="summary-danmaku-status"]')
        || document.querySelector('[data-testid="summary-danmaku-none"]'),
      ));
      const summaryText = await page.evaluate(() => (document.querySelector('[data-testid="summary-editor-section"]') || {}).textContent || '');
      const retiredCount = await page.evaluate(() => document.querySelectorAll('[data-testid="summary-role-retired"]').length);
      const emptyPills = await page.evaluate(() => Array.from(document.querySelectorAll('.wb-role-badge')).filter((el) => !(el.textContent || '').trim()).length);
      readings['summaryStructured-' + tag] = { missing: probe.missing, hasObjObj: summaryText.includes('[object Object]'), retiredCount, emptyPills };
      check('Q', '[' + tag + '] 总结台 5 节结构化视图 + 导出定位 + 退役角色徽标全部渲染且零 [object Object] / 零空药丸',
        probe.missing.length === 0 && !summaryText.includes('[object Object]') && retiredCount === 1 && emptyPills === 0 && danmakuAnchor,
        { tag, missing: probe.missing, retiredCount, emptyPills, danmakuAnchor });

      await shot(page, 'parity-b5-summary-' + tag + '.png');

      // 历史版本切换 → Diff 面板 + 恢复按钮闭环
      await clickTestId(page, 'summary-version-1');
      const hasDiff = await waitTestId(page, 'summary-diff', 15000);
      const diffStats = await page.evaluate(() => ({
        banner: Boolean(document.querySelector('[data-testid="summary-history-banner"]')),
        restore: Boolean(document.querySelector('[data-testid="summary-restore"]')),
        diffRows: document.querySelectorAll('[data-testid="summary-diff-rows"] .wb-summary-diff__row').length,
      }));
      readings['summaryDiff-' + tag] = { hasDiff, ...diffStats };
      check('Q', '[' + tag + '] 切到历史版本 v1 后弹出历史条、恢复按钮与逐行对比（>0 条差异行）',
        hasDiff && diffStats.banner && diffStats.restore && diffStats.diffRows > 0, { tag, hasDiff, ...diffStats });

      await shot(page, 'parity-b5-summary-diff-' + tag + '.png');

      // 真实执行 summary.restore：后端移动当前指针回 v1（不新增重复版本），历史横幅收起
      await clickTestId(page, 'summary-restore');
      await delay(1000);
      const afterRestore = await page.evaluate(() => ({
        v1Current: document.querySelector('[data-testid="summary-version-1"]')?.getAttribute('data-current'),
        bannerGone: !document.querySelector('[data-testid="summary-history-banner"]'),
      }));
      const sumAfterRestore = await rpc(page, 'summary.get', { id: 'proj_b5_main' });
      const curId = pickStr(asObj(sumAfterRestore.value), ['current_id']);
      const v1Id = pickStr(asObj(fixture.parsed), ['v1_id']);
      readings['summaryRestore-' + tag] = { afterRestore, curId, v1Id };
      check('Q', '[' + tag + '] 点击恢复版本把当前指针切回 v1（库中 current_id === v1_id）且历史横幅收起',
        afterRestore.v1Current === 'true' && afterRestore.bannerGone && curId === v1Id,
        { tag, afterRestore, curId, v1Id });

      // 校验模型下拉第一位为「跟随设置」
      await clickTestId(page, 'summary-model');
      await delay(300);
      const hasFollowOpt = await page.evaluate(() => {
        const opts = Array.from(document.querySelectorAll('[role="option"]')).map((el) => (el.textContent || '').trim());
        return { first: opts[0] || '', count: opts.length };
      });
      await page.keyboard.press('Escape');
      await delay(200);
      check('Q', '[' + tag + '] 模型下拉首位提供「跟随设置」选项',
        hasFollowOpt.count >= 1 && (hasFollowOpt.first.includes('跟随') || hasFollowOpt.first.toLowerCase().includes('follow')),
        { tag, hasFollowOpt });

      // 合集模式闭环：结构化总览 + 元信息 + overlap 明细 + 版本历史 + 零 [object Object]
      const toCollection = await setSummaryMode(page, 'collection');
      const collPage = await waitTestId(page, 'summary-collection-page', 20000);
      await waitTestId(page, 'summary-collection-overview-meta', 15000);
      const colProbe = await probeTestIds(page, [
        'summary-collection-overview-meta', 'summary-collection-overview-overlap',
        'summary-collection-versions', 'summary-structured', 'summary-export-reveal',
      ]);
      const colState = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="summary-collection-page"]');
        const text = root ? (root.textContent || '') : '';
        return {
          hasObjObj: text.includes('[object Object]'),
          overlapItems: document.querySelectorAll('[data-testid="summary-collection-overview-overlap"] li').length,
          versionItems: document.querySelectorAll('[data-testid="summary-collection-versions"] li').length,
        };
      });
      readings['collection-' + tag] = { toCollection, collPage, missing: colProbe.missing, ...colState };
      check('Q', '[' + tag + '] 合集模式完整渲染总览/元信息/覆盖明细/版本历史且零 [object Object]',
        toCollection.ok && collPage && colProbe.missing.length === 0 && !colState.hasObjObj && colState.overlapItems >= 2 && colState.versionItems >= 2,
        { tag, missing: colProbe.missing, ...colState });

      await shot(page, 'parity-b5-collection-' + tag + '.png');

      // 轻量模式可切换并切回项目模式
      const toLight = await setSummaryMode(page, 'light');
      const lightView = await waitTestId(page, 'summary-light-view', 20000);
      check('Q', '[' + tag + '] 切到轻量模式后 summary-light-view 挂载', toLight.ok && lightView, { tag, toLight, lightView });
      const toProject = await setSummaryMode(page, 'project');
      const backProject = await waitTestId(page, 'summary-project-view', 20000);
      check('Q', '[' + tag + '] 切回项目模式后 summary-project-view 挂载', toProject.ok && backProject, { tag, toProject, backProject });
    });

    await runGroup('R', async () => {
      await tapClear(launch);
      const route = await gotoHash(page, '#/publish');
      const panel = await waitTestId(page, 'summary-publish-panel', 25000);
      await waitTestId(page, 'publish-overview', 15000);
      await delay(700);
      check('R', '[' + tag + '] #/publish 后发布面板挂载', panel, { tag, route });

      // 1) 2A 撤假概览 + 新锚点在场 + 富文本安全提取 + 不覆盖已保存草稿
      const initial = await page.evaluate(() => {
        const titleEl = document.querySelector('[data-testid="publish-title"]');
        const contentEl = document.querySelector('[data-testid="publish-content"]');
        const overviewEl = document.querySelector('[data-testid="publish-overview"]');
        const recordsEl = document.querySelector('[data-testid="publish-records"]');
        const withdrawnPill = recordsEl ? recordsEl.querySelector('[data-tone="muted"]') : null;
        return {
          hasLegacyFakeSummary: Boolean(document.querySelector('[data-testid="publish-summary"]')),
          hasStatusBar: Boolean(document.querySelector('[data-testid="publish-statusbar"]')),
          hasOverview: Boolean(overviewEl),
          overviewText: overviewEl ? (overviewEl.textContent || '').replace(/\s+/g, ' ').trim() : '',
          titleVal: titleEl ? titleEl.value : '',
          contentVal: contentEl ? contentEl.value : '',
          sanitizedVisible: Boolean(document.querySelector('[data-testid="publish-note-sanitized"]')),
          recordsText: recordsEl ? (recordsEl.textContent || '') : '',
          hasWithdrawnMutedPill: Boolean(withdrawnPill),
        };
      });
      readings['publishInitial-' + tag] = initial;
      check('R', '[' + tag + '] 2A 假概览已撤除，替换为真实 publish-statusbar + publish-overview（含 BV/av 与版本）',
        !initial.hasLegacyFakeSummary && initial.hasStatusBar && initial.hasOverview && initial.overviewText.includes('BV1xx411c7mD'),
        { tag, hasLegacyFakeSummary: initial.hasLegacyFakeSummary, overviewText: initial.overviewText });
      check('R', '[' + tag + '] 已保存草稿不被新鲜预览覆盖，且富文本 Delta 安全提取不吐原始 JSON 并提示 sanitized',
        initial.titleVal === '批次5已保存草稿标题'
          && initial.contentVal.includes('已落库的富文本草稿正文')
          && !initial.contentVal.includes('[{"insert"')
          && initial.sanitizedVisible,
        { tag, titleVal: initial.titleVal, sanitizedVisible: initial.sanitizedVisible, snippet: initial.contentVal.slice(0, 60) });
      check('R', '[' + tag + '] 发布记录展示 note_id（987654321）且已撤回行使用 muted 语义徽标',
        initial.recordsText.includes('987654321') && initial.hasWithdrawnMutedPill,
        { tag, hasNoteId: initial.recordsText.includes('987654321'), hasWithdrawnMutedPill: initial.hasWithdrawnMutedPill });

      const titleCount = await readText(page, 'publish-title-count');
      const contentCount = await readText(page, 'publish-content-count');
      check('R', '[' + tag + '] 标题/正文计数锚点渲染真数字',
        Boolean(titleCount && /[0-9]/.test(titleCount) && contentCount && /[0-9]/.test(contentCount)),
        { tag, titleCount, contentCount });

      await shot(page, 'parity-b5-publish-' + tag + '.png');

      // 2) 只改标题 → dirty 状态条亮起 + 发布按钮锁定 → 保存草稿 → 回读 DB 校验新标题落盘且富文本 Delta 完整保留
      const newTitle = '批次5已保存草稿标题·已改';
      await page.fill('[data-testid="publish-title"]', newTitle);
      await delay(300);
      const dirtyState = await page.evaluate(() => ({
        dirtyVisible: Boolean(document.querySelector('[data-testid="publish-statusbar-dirty"]')),
        submitDisabled: Boolean(document.querySelector('[data-testid="publish-submit"]')?.disabled),
      }));
      check('R', '[' + tag + '] 编辑标题后 dirty 提示亮起且锁定发布按钮',
        dirtyState.dirtyVisible && dirtyState.submitDisabled, { tag, dirtyState });

      await clickTestId(page, 'publish-save');
      await delay(900);
      const afterSave = await page.evaluate(() => ({
        dirtyGone: !document.querySelector('[data-testid="publish-statusbar-dirty"]'),
      }));
      const draftId = pickStr(asObj(fixture.parsed), ['draft_id']);
      const getAfterSave = await rpc(page, 'publish.get', { id: draftId, confirmed: false });
      const savedNote = asObj(asObj(getAfterSave.value).note);
      const savedContentStr = String(savedNote.content || '');
      readings['publishSaveRoundtrip-' + tag] = { afterSave, savedTitle: savedNote.title, preservedBold: savedContentStr.includes('"bold":true') || savedContentStr.includes('"bold": true') };
      check('R', '[' + tag + '] 保存草稿落盘新标题、清空 dirty 且未拍扁未修改的富文本 Delta（保留 bold 属性）',
        afterSave.dirtyGone && savedNote.title === newTitle && (savedContentStr.includes('"bold":true') || savedContentStr.includes('"bold": true')),
        { tag, afterSave, savedTitle: savedNote.title, contentHead: savedContentStr.slice(0, 120) });

      // 3) 勾选确认后点击「重生成标题」（现收进 publish-actions-more 菜单）：验证重置 confirmed 且标记 dirty
      await clickTestId(page, 'publish-confirm');
      await delay(300);
      await clickTestId(page, 'publish-actions-more');
      await delay(200);
      await clickTestId(page, 'publish-regenerate-title');
      await delay(900);
      const afterRegen = await page.evaluate(() => ({
        dirtyVisible: Boolean(document.querySelector('[data-testid="publish-statusbar-dirty"]')),
        confirmChecked: Boolean(document.querySelector('[data-testid="publish-confirm"]')?.checked),
      }));
      check('R', '[' + tag + '] 重新生成标题后标 dirty 且自动重置 publish-confirm 勾选',
        afterRegen.dirtyVisible && !afterRegen.confirmChecked, { tag, afterRegen });

      // 4) 复制正文按钮反馈
      await clickTestId(page, 'publish-copy');
      await delay(400);
      const copyMsg = await readText(page, 'publish-message');
      check('R', '[' + tag + '] 点击复制正文产生明确提示反馈', Boolean(copyMsg && copyMsg.length > 0), { tag, copyMsg });

      // 5) 解析视频按钮真实发出 publish.resolve_video RPC（通过主进程 tapCalls 核实）
      await page.fill('[data-testid="publish-bind-input"]', 'BV1xx411c7mD');
      await delay(200);
      await clickTestId(page, 'publish-resolve-video');
      await delay(800);
      const resolveCalls = asArr(await tapCalls(launch)).filter((c) => c && c.method === 'publish.resolve_video');
      check('R', '[' + tag + '] 点击解析视频真实调用 publish.resolve_video RPC',
        resolveCalls.length >= 1 && pickStr(asObj(resolveCalls[resolveCalls.length - 1].params), ['video']) === 'BV1xx411c7mD',
        { tag, count: resolveCalls.length, params: resolveCalls.map((c) => c.params) });

      // 6) 撤回按钮弹出 publish-withdraw-confirm 二次确认弹层
      const withdrawRow = await page.$('[data-testid="publish-withdraw-row"]:not([disabled])');
      if (withdrawRow) await withdrawRow.click();
      const withdrawDlg = await waitTestId(page, 'publish-withdraw-confirm', 8000);
      check('R', '[' + tag + '] 点击已发布记录撤回弹出 publish-withdraw-confirm 二次确认框', withdrawDlg, { tag });
      if (withdrawDlg) {
        await page.keyboard.press('Escape');
        await delay(300);
      }

      // 7) 删除草稿按钮弹出 publish-delete-confirm 并真正从库中删掉草稿
      await clickTestId(page, 'publish-delete');
      const deleteDlg = await waitTestId(page, 'publish-delete-confirm', 8000);
      check('R', '[' + tag + '] 点击删除草稿弹出 publish-delete-confirm 二次确认框', deleteDlg, { tag });
      if (deleteDlg) {
        await page.locator('[data-testid="publish-delete-confirm"] .wb-button--primary').click();
        await delay(900);
      }
      const listAfterDel = await rpc(page, 'publish.list', { project_id: 'proj_b5_main' });
      const remainingDrafts = listAfterDel.ok ? asArr(asObj(listAfterDel.value).notes).length : -1;
      check('R', '[' + tag + '] 确认删除草稿后库中该草稿真实清除（publish.list 归零）',
        remainingDrafts === 0, { tag, remainingDrafts });
    });

    await runGroup('S', async () => {
      await tapClear(launch);
      await gotoHash(page, '#/settings?tab=appearance');
      const langCard = await waitTestId(page, 'settings-language', 45000);
      check('S', '[' + tag + '] 外观 Tab 的语言卡片挂载（切换入口）', langCard, { tag });
      if (!langCard) return null;

      const readLang = () => page.evaluate(() => ({
        lang: document.documentElement.lang,
        stageTitle: ((document.querySelector('.settings__title') || document.querySelector('[data-testid="settings-language"]') || {}).textContent || '').trim(),
        zhActive: (document.querySelector('[data-testid="settings-language-zh"]') || { getAttribute: () => null }).getAttribute('aria-checked'),
        enActive: (document.querySelector('[data-testid="settings-language-en"]') || { getAttribute: () => null }).getAttribute('aria-checked'),
      }));

      const before = await readLang();
      readings['langBefore-' + tag] = before;
      check('S', '[' + tag + '] 起跑语言是 zh-CN（<html lang> 与选中态一致）',
        before.lang === 'zh-CN' && before.zhActive === 'true', { tag, before });

      const toEn = await clickTestId(page, 'settings-language-en');
      await delay(900);
      const en = await readLang();
      readings['langEn-' + tag] = en;
      check('S', '[' + tag + '] 切到 en-US 后 <html lang> 翻转且选中态落到英文按钮',
        toEn.ok && en.lang === 'en-US' && en.enActive === 'true', { tag, toEn, en });
      check('S', '[' + tag + '] 切到 en-US 后阶段标题真的变成英文',
        en.stageTitle.length > 0 && en.stageTitle !== before.stageTitle && !/[\u4e00-\u9fff]/.test(en.stageTitle),
        { tag, zhTitle: before.stageTitle, enTitle: en.stageTitle });

      const toZh = await clickTestId(page, 'settings-language-zh');
      await delay(900);
      const zh = await readLang();
      readings['langZh-' + tag] = zh;
      check('S', '[' + tag + '] 切回 zh-CN 后 <html lang> 与阶段标题同步回中文',
        toZh.ok && zh.lang === 'zh-CN' && zh.zhActive === 'true' && /[\u4e00-\u9fff]/.test(zh.stageTitle),
        { tag, toZh, zh });

      const calls = asArr(await tapCalls(launch));
      const puts = calls.filter((item) => item && item.method === 'app.desktop_prefs.put');
      readings['langPuts-' + tag] = puts.map((item) => item.params);
      check('S', '[' + tag + '] 两次切语言各发一次 app.desktop_prefs.put（落盘）',
        puts.length >= 2, { tag, count: puts.length, params: readings['langPuts-' + tag] });
    });

    await runGroup('T', async () => {
      await gotoHash(page, '#/summary');
      await waitTestId(page, 'summary-page', 30000);
      await delay(400);
      const geometry = await page.evaluate(() => {
        const frame = document.querySelector('[data-testid="summary-page"]');
        const subviews = document.querySelector('[data-testid="summary-project-view"]');
        const rect = subviews ? subviews.getBoundingClientRect() : null;
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          subviewsVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
          subviewCount: document.querySelectorAll('[data-testid="summary-project-view"] button').length,
          overflowX: frame ? frame.scrollWidth - frame.clientWidth : null,
        };
      });
      await gotoHash(page, '#/publish');
      await waitTestId(page, 'summary-publish-panel', 20000);
      await delay(300);
      const pubOverflow = await page.evaluate(() => {
        const frame = document.querySelector('[data-testid="summary-page"]');
        return frame ? frame.scrollWidth - frame.clientWidth : null;
      });
      readings['geometry-' + tag] = { viewport, geometry, pubOverflow };
      check('T', '[' + tag + '] 总结台与发布台几何：视图切换器可见、两档按钮、双页零横向溢出',
        geometry.subviewsVisible && geometry.subviewCount === 2
          && (geometry.overflowX === null || geometry.overflowX <= 0)
          && (pubOverflow === null || pubOverflow <= 0),
        { tag, geometry, pubOverflow });
    });

    return { launched: true, tapped: Boolean(tap && tap.installed) };
  } finally {
    await launch.close();
  }
}
/* ===================================================================== *
 * 主流程
 * ===================================================================== */
async function main() {
  const startedAt = new Date();
  console.log('[p5-e2e] parity-b5 开始：' + startedAt.toISOString());
  console.log('[p5-e2e] electron=' + electronExe);
  console.log('[p5-e2e] sidecar=' + (SIDECAR_EXE || '(python)'));
  console.log('[p5-e2e] python=' + PYTHON_EXE);

  const beforeHashes = Object.fromEntries(REAL_CONFIGS.map((cfg) => [cfg.label, sha256(cfg.file)]));
  readings.realConfigBefore = beforeHashes;

  /* ---- 静态组：不需要窗口，先跑，红了也照样往下走 ---- */
  await runGroup('A', async () => {
    const loaded = loadContract();
    check('A', 'shared-contract.json 可解析且 contractVersion = parity-b5.1',
      loaded.ok && pickStr(loaded.doc, ['contractVersion']) === 'parity-b5.1',
      { file: rel(loaded.file), version: loaded.ok ? pickStr(loaded.doc, ['contractVersion']) : null, error: loaded.error });
    if (!loaded.ok) return null;
    const doc = loaded.doc;
    check('A', '契约声明批次 5 且方案为 1A + 2A（与 D22 一致）',
      Number(pickNum(doc, ['batch'], -1)) === 5 && String(pickStr(doc, ['scheme'])).indexOf('1A') >= 0 && String(pickStr(doc, ['scheme'])).indexOf('2A') >= 0,
      { batch: pickNum(doc, ['batch']), scheme: pickStr(doc, ['scheme']) });
    const consumers = asArr(doc.consumers);
    check('A', '契约消费方写明 A/B 两位写者（三写者零冲突切分可核）',
      consumers.length === 2 && consumers.includes('member-a-summary') && consumers.includes('member-b-publish'),
      { consumers });
    const guards = asArr(doc.hardGuards);
    check('A', '契约硬约束 5 条齐全', guards.length === 5, { count: guards.length });
    return null;
  });

  await runGroup('B', async () => { runRpcChecks(); return null; });
  await runGroup('C', async () => { runStageRouteChecks(); return null; });
  await runGroup('D', async () => { await runI18nChecks(); return null; });
  await runGroup('E', async () => { await runCssChecks(); return null; });
  await runGroup('F', async () => { runTestIdContractChecks(); return null; });
  await runGroup('G', async () => { runNewCallSiteChecks(); return null; });

  /* ---- 环境探测：能不能起真窗 ---- */
  const probe = await probeElectron();
  readings.probe = probe;
  check('M', 'Electron 可执行文件存在且 --version 能退出 0',
    !probe.missing && probe.versionOk, { electronExe, versionOk: probe.versionOk, missing: probe.missing });

  if (!probe.usable) {
    block('launch', '本机 Electron 不可用（spawn 被沙箱拦或二进制缺失），M/N/P/Q/R/S/T 全部未执行', { probe });
    return finish(startedAt);
  }

  /* ---- 真窗口：两个视口各跑一遍 ---- */
  for (const viewport of VIEWPORTS) {
    await runRealWindow(viewport);
  }

  /* ---- Y 控制台零异常 + Z 四份真实用户配置零改写 ---- */
  check('Y', '真窗全流程零 console error / pageerror',
    consoleErrors.length === 0, { count: consoleErrors.length, sample: consoleErrors.slice(0, 5) });

  const afterHashes = Object.fromEntries(REAL_CONFIGS.map((cfg) => [cfg.label, sha256(cfg.file)]));
  readings.realConfigAfter = afterHashes;
  const drifted = REAL_CONFIGS.filter((cfg) => beforeHashes[cfg.label] !== afterHashes[cfg.label]).map((cfg) => cfg.label);
  check('Z', '四份真实用户配置启动前后 sha256 逐字一致（隔离配置零泄漏）',
    drifted.length === 0, { drifted, checked: REAL_CONFIGS.length });

  return finish(startedAt);
}

function finish(startedAt) {
  const ok = checks.filter((item) => item.pass).length;
  const red = checks.length - ok;
  const total = checks.length;
  const blockedCount = blocked.length;
  const verdict = red === 0 && blockedCount === 0 ? 'PASS' : 'FAIL';
  const exitCode = red === 0 && blockedCount === 0 ? 0 : 1;
  const report = {
    generated_at: new Date().toISOString(),
    started_at: startedAt.toISOString(),
    batch: 5,
    suite: 'parity-b5',
    verdict,
    exit_code: exitCode,
    summary: {
      ok, red, total, blocked: blockedCount,
      console_errors: consoleErrors.length,
      screenshots: screenshots.length,
    },
    checks,
    screenshots,
    console_errors: consoleErrors,
    blocked,
    readings,
  };
  const reportPath = path.join(evidenceDir, 'run-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');

  // 逐组读数：每组绿了几条、红了几条、跑没跑。报告里这张表就是它。
  const groups = Array.from(new Set(checks.map((item) => item.group))).sort();
  const groupRows = groups.map((group) => {
    const rows = checks.filter((item) => item.group === group);
    return { group, ok: rows.filter((item) => item.pass).length, red: rows.filter((item) => !item.pass).length, total: rows.length };
  });
  for (const row of groupRows) {
    console.log('[p5-e2e] GROUP ' + row.group + ' ok=' + row.ok + ' red=' + row.red + ' total=' + row.total);
  }
  for (const item of checks.filter((row) => !row.pass)) {
    console.log('[p5-e2e] RED [' + item.group + '] ' + item.name);
  }
  for (const item of blocked) {
    console.log('[p5-e2e] BLOCKED [' + item.group + '] ' + item.title);
  }
  for (const err of consoleErrors.slice(0, 20)) {
    console.log('[p5-e2e] CONSOLE ' + String(err).slice(0, 300));
  }
  console.log('[p5-e2e] report=' + rel(reportPath));
  console.log('B5 ok=' + ok + ' red=' + red + ' total=' + total + ' blocked=' + blockedCount
    + ' console_errors=' + consoleErrors.length + ' screenshots=' + screenshots.length);
  console.log('[p5-e2e] VERDICT ' + verdict + ' exit=' + exitCode);
  process.exitCode = exitCode;
  return report;
}

main().catch((error) => {
  console.error('[p5-e2e] ENV_FAIL ' + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
