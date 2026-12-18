/**
 * run.mjs —— 批次 6（#15 切片基础 + #16 切片 4 件套 + #20 消零 3 个 placeholder + 1A/2A）真窗口 E2E。
 * 双视口（1280x800 + 1100x720）跑完整业务闭环 + 4 份真配置 sha256 守卫 + 8 张截图。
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
const PYTHON_EXE = process.env.WB_PYTHON_EXE || path.join(repo, '.venv', 'Scripts', 'python.exe');
const FFMPEG_DIR = process.env.WB_FFMPEG_DIR || path.join(
  repo, 'build', 'cache', 'lgpl-ffmpeg', 'extracted', 'ffmpeg-n9.1-10-g918444b930-win64-lgpl-9.1', 'bin',
);

const VIEWPORTS = [
  { width: 1280, height: 800, tag: '1280x800' },
  { width: 1100, height: 720, tag: '1100x720' },
];

const REAL_CONFIGS = [
  { label: '.bili-scribe/config.yaml', file: path.join(os.homedir(), '.bili-scribe', 'config.yaml') },
  { label: '.bili-scribe/workbench.json', file: path.join(os.homedir(), '.bili-scribe', 'workbench.json') },
  { label: '.video-workbench/config.yaml', file: path.join(os.homedir(), '.video-workbench', 'config.yaml') },
  { label: '.video-workbench/workbench.json', file: path.join(os.homedir(), '.video-workbench', 'workbench.json') },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = [];
const screenshots = [];
const consoleErrors = [];
const blocked = [];

function check(group, name, pass, detail) {
  checks.push({ group, name, pass: Boolean(pass), detail: detail ?? null });
  console.log((pass ? '[ok] ' : '[FAIL] ') + group + ' :: ' + name + ' :: ' + JSON.stringify(detail ?? null));
  return Boolean(pass);
}

function asObj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
function asArr(v) { return Array.isArray(v) ? v : []; }
function sha256(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  catch (e) { return 'missing:' + String(e && e.code ? e.code : e); }
}
function rel(file) { return path.relative(repo, file).split(path.sep).join('/'); }

function runCaptured(command, args, options) {
  const logFile = path.join(os.tmpdir(), 'wb-p6-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.log');
  const fd = fs.openSync(logFile, 'w');
  let child;
  try {
    child = spawn(command, args, { ...options, stdio: ['ignore', fd, fd] });
  } finally {
    fs.closeSync(fd);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      let text = '';
      try { text = fs.readFileSync(logFile, 'utf8'); } catch { /* ignore */ }
      resolve({ ...payload, text });
    };
    child.on('close', (code, signal) => finish({ status: code, signal, error: null }));
    child.on('error', (error) => finish({ status: null, signal: null, error }));
  });
}

function makeIsolatedConfig(tag) {
  const baseDir = path.join(repo, 'build', 'accept', 'parity-b6');
  fs.mkdirSync(baseDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(baseDir, 'run-' + tag + '-'));
  const storageRoot = path.join(dir, 'storage');
  const storage = {};
  for (const name of ['media', 'cache', 'models', 'bin', 'export', 'logs']) {
    const full = path.join(storageRoot, name);
    fs.mkdirSync(full, { recursive: true });
    storage[name] = full;
  }
  const asPosix = (v) => v.replace(/\\/g, '/');
  const quote = (v) => '"' + v + '"';
  const ffmpegTarget = fs.existsSync(FFMPEG_DIR) ? FFMPEG_DIR : storage.bin;
  const paths = {
    db_path: asPosix(path.join(storageRoot, 'bili-scribe.db')),
    key_path: asPosix(path.join(storageRoot, 'key.bin')),
    media_root: asPosix(storage.media),
    cache_root: asPosix(storage.cache),
    models_root: asPosix(storage.models),
    ffmpeg_dir: asPosix(ffmpegTarget),
    export_dir: asPosix(storage.export),
  };
  const realConfig = path.join(os.homedir(), '.video-workbench', 'config.yaml');
  const text = fs.readFileSync(realConfig, 'utf8');
  const blockText = 'storage:\n' + Object.keys(paths).map((k) => '  ' + k + ': ' + quote(paths[k]) + '\n').join('');
  const rewritten = text.replace(/(^storage:\n)(?:[ \t]+[^\n]*\n)+/m, blockText);
  if (rewritten === text) throw new Error('隔离 config.yaml 改写失败');
  const configPath = path.join(dir, 'config.yaml');
  fs.writeFileSync(configPath, rewritten, 'utf8');

  const realWb = path.join(os.homedir(), '.video-workbench', 'workbench.json');
  const doc = JSON.parse(fs.readFileSync(realWb, 'utf8'));
  doc.storage = {
    ...asObj(doc.storage),
    db_path: path.join(storageRoot, 'bili-scribe.db'),
    key_path: path.join(storageRoot, 'key.bin'),
    media_root: storage.media,
    cache_root: storage.cache,
    models_root: storage.models,
    ffmpeg_dir: ffmpegTarget,
    export_dir: storage.export,
  };
  doc.ui = { ...asObj(doc.ui), onboarded: true };
  doc.desktop = { ...asObj(doc.desktop), dev_tools_visible: true, language: 'zh-CN' };
  const wbPath = path.join(dir, 'workbench.json');
  fs.writeFileSync(wbPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');

  const profileDir = path.join(dir, 'electron-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  return { dir, configPath, wbPath, storage, storageRoot, profileDir };
}

async function seedFixture(isolated) {
  const b6Root = path.join(isolated.storage.media, 'b6-fixture');
  fs.mkdirSync(b6Root, { recursive: true });
  const res = await runCaptured(PYTHON_EXE, [path.join(here, 'seed_fixture.py')], {
    cwd: repo,
    env: {
      ...process.env,
      WB_CONFIG: isolated.wbPath,
      B6_ROOT: b6Root,
      B6_REPO: repo,
      PYTHONPATH: repo,
      PYTHONIOENCODING: 'utf-8',
    },
    timeout: 60000,
  });
  const lines = String(res.text || '').trim().split(/\r?\n/).filter(Boolean);
  let parsed = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { parsed = JSON.parse(lines[i]); break; } catch { /* continue */ }
  }
  return { exitCode: res.status, parsed, text: res.text };
}

async function shot(page, name) {
  const file = path.join(evidenceDir, name);
  await page.screenshot({ path: file });
  const buf = fs.readFileSync(file);
  const info = { name, file: rel(file), width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
  screenshots.push(info);
  console.log('[shot] ' + info.file + ' ' + info.width + 'x' + info.height + ' ' + info.bytes + 'B');
  return info;
}

async function launchWorkbench(env, userDataDir) {
  const { _electron: electron } = await import('playwright-core');
  const childEnv = { ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: electronExe,
    args: ['--user-data-dir=' + userDataDir, desktop],
    cwd: desktop,
    env: childEnv,
    timeout: 180000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(25000);
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push({ kind: 'console', text: msg.text() });
  });
  page.on('pageerror', (err) => consoleErrors.push({ kind: 'pageerror', text: err.message }));
  return { app, page, close: async () => { try { await app.close(); } catch { /* ignore */ } } };
}

async function rpc(page, method, params) {
  return page.evaluate(async ({ m, p }) => {
    try {
      const val = p === undefined ? await window.wbDesktop.rpc(m) : await window.wbDesktop.rpc(m, p);
      return { ok: true, value: val };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }, { m: method, p: params });
}

async function dismissRecovery(page) {
  for (const sel of ['[data-testid="recovery-discard"]', '[data-testid="recovery-dismiss"]', '[data-testid="recovery-close"]']) {
    const el = await page.$(sel);
    if (el) { await el.click({ timeout: 2000 }).catch(() => undefined); await delay(300); break; }
  }
}

async function waitWorkbench(page) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const ok = await page.evaluate(() => Boolean(
      document.querySelector('[data-testid="wb-workbench"]')
      && window.wbDesktop && typeof window.wbDesktop.rpc === 'function',
    )).catch(() => false);
    if (ok) { await dismissRecovery(page); return true; }
    await delay(400);
  }
  return false;
}

async function resizeWindow(page, width, height, app) {
  await app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) win.setContentSize(size.width, size.height);
  }, { width, height });
  await page.setViewportSize({ width, height });
  await delay(400);
  const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  return { ok: actual.width === width && actual.height === height, actual };
}

async function selectRadixOption(page, triggerTestId, indexOrMatcher) {
  await page.click('[data-testid="' + triggerTestId + '"]', { timeout: 10000 });
  await delay(250);
  const picked = await page.evaluate((matcher) => {
    const opts = Array.from(document.querySelectorAll('[role="option"]'));
    let target = null;
    if (typeof matcher === 'number') target = opts[matcher] || null;
    else target = opts.find((o) => (o.textContent || '').includes(matcher)) || null;
    if (!target) return { ok: false, opts: opts.map((o) => (o.textContent || '').trim()) };
    target.click();
    return { ok: true, text: (target.textContent || '').trim() };
  }, indexOrMatcher);
  await delay(400);
  return picked;
}

async function checkNoOverflow(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const main = document.querySelector('.wb-stage, .wb-page, main');
    return {
      docScroll: doc.scrollWidth,
      docClient: doc.clientWidth,
      overflow: doc.scrollWidth - doc.clientWidth,
      mainScroll: main ? main.scrollWidth : 0,
      mainClient: main ? main.clientWidth : 0,
    };
  });
}

async function runViewport(viewport) {
  const tag = viewport.tag;
  const isolated = makeIsolatedConfig(tag);
  const fixture = await seedFixture(isolated);
  // 清理夹具进程留下的日志文件，避免 sidecar 启动瞬间撞到同日日志句柄
  try {
    for (const f of fs.readdirSync(isolated.storage.logs)) {
      fs.rmSync(path.join(isolated.storage.logs, f), { force: true });
    }
  } catch { /* ignore */ }
  await delay(400);
  check('M', '[' + tag + '] 隔离夹具写入成功', fixture.exitCode === 0 && Boolean(fixture.parsed && fixture.parsed.ok),
    { tag, exitCode: fixture.exitCode, projectId: fixture.parsed?.project_id });
  if (!fixture.parsed?.ok) {
    blocked.push({ tag, reason: 'seed_fixture failed', tail: String(fixture.text || '').slice(-400) });
    return;
  }

  const preloadPath = path.join(here, '..', 'post-m6-b3', 'electron-userdata-preload.cjs');
  const nodeOptions = [process.env.NODE_OPTIONS, fs.existsSync(preloadPath) ? '--require ' + preloadPath : ''].filter(Boolean).join(' ');
  const env = {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
    WB_CONFIG: isolated.wbPath,
    WB_E2E_USER_DATA: isolated.profileDir,
    WB_SIDECAR_EXE: SIDECAR_EXE,
  };
  const launch = await launchWorkbench(env, isolated.profileDir);
  const { page, app } = launch;
  try {
    const mounted = await waitWorkbench(page);
    check('M', '[' + tag + '] 真窗工作台挂载且桥可用', mounted, { tag });
    const resized = await resizeWindow(page, viewport.width, viewport.height, app);
    check('M', '[' + tag + '] 视口尺寸精确到位', resized.ok, { tag, resized });

    // N: 选中主项目并设为当前项目
    const infoRes = await rpc(page, 'app.info', {});
    const libRes = await rpc(page, 'library.list', { limit: 20, offset: 0, sort: 'created_desc' });
    console.log('[diag] fixture.db=' + fixture.parsed.db + ' app.info=' + JSON.stringify(asObj(infoRes.value).config_path || infoRes) + ' libCount=' + asArr(asObj(libRes.value).items).length);
    await page.click('[data-stage-tab="library"]', { timeout: 10000 });
    await page.waitForSelector('[data-testid="library-page"]', { state: 'visible', timeout: 20000 });
    await delay(800);
    const hasRowId = await page.waitForSelector('[data-testid="library-row-proj_b6_main"]', { state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
    if (hasRowId) {
      await page.click('[data-testid="library-row-proj_b6_main"]');
    } else {
      const libText = await page.evaluate(() => (document.querySelector('[data-testid="library-page"]')?.textContent || '').replace(/\s+/g, ' ').slice(0, 300));
      console.log('[diag] library-page text=' + libText);
      await page.locator('text=批次6切片验收主项目').first().click({ timeout: 15000 });
    }
    await page.waitForSelector('[data-testid="library-set-active"]', { state: 'visible', timeout: 15000 });
    await page.click('[data-testid="library-set-active"]');
    await delay(600);
    check('N', '[' + tag + '] 素材库已选中并激活 proj_b6_main', true, { tag });

    // P: 1A 后端修复直验（通过新编译的 sidecar exe！）
    const styleRender = await rpc(page, 'style.render', { project_id: 'proj_b6_main', style: 'clean' });
    const realFrame = Boolean(styleRender.ok && asObj(styleRender.value).real_frame === true);
    check('P', '[' + tag + '] 1A 编译版 sidecar style.render 对 source 资产返回 real_frame: true',
      realFrame, { tag, ok: styleRender.ok, real_frame: asObj(styleRender.value).real_frame, error: styleRender.error });

    const styleList = await rpc(page, 'style.list', {});
    const styleItems = styleList.ok ? (Array.isArray(styleList.value) ? styleList.value : asArr(asObj(styleList.value).items)) : [];
    check('P', '[' + tag + '] style.list 返回非空数组', styleItems.length > 0, { tag, count: styleItems.length });

    // Q: #15 切片基础全闭环
    await page.click('[data-stage-tab="clip"]', { timeout: 10000 });
    await page.waitForSelector('[data-testid="clip-page"]', { state: 'visible', timeout: 20000 });
    // C3：编辑 / 导出·NLE / 成片套件都收进右侧 Inspector，窄窗默认收起；先展开再断言。
    const ensureClipInspector = async (tab) => {
      if (!(await page.$('[data-testid="clip-inspector"]'))) {
        await page.click('[data-testid="clip-inspector-toggle"]');
        await page.waitForSelector('[data-testid="clip-inspector"]', { state: 'visible', timeout: 10000 });
      }
      if (tab) {
        await page.click('[data-testid="clip-inspector-tab-' + tab + '"]');
        await delay(300);
      }
    };
    // 竖屏构图与 BGM 收进了 <details> 折叠块（默认收起）：断言前先把 summary 点开，
    // 否则 clip-vertical-section / clip-bgm-section 在 DOM 里但不可见。
    const openClipFold = async (testId) => {
      const summary = await page.$('[data-testid="' + testId + '"] summary');
      if (summary) await summary.click();
      await delay(300);
    };
    await ensureClipInspector('export');
    await page.waitForSelector('[data-testid="clip-exports-section"]', { state: 'visible', timeout: 15000 });
    await delay(800);

    // 验证候选列表 + 徽标 + 批量导出按钮 + 导出历史分组（成功 reveal + 失败 retry）
    // 导出队列在 export Tab、锁定/删除在 edit Tab，两批不能同时在 DOM 里，分两次读。
    const qExport = await page.evaluate(() => ({
      batchBtn: Boolean(document.querySelector('[data-testid="clip-batch-export"]')),
      revealBtn: Boolean(document.querySelector('[data-testid="clip-exports-reveal"]')),
      retryBtn: Boolean(document.querySelector('[data-testid="clip-exports-retry"]')),
      retryBatchBtn: Boolean(document.querySelector('[data-testid="clip-exports-retry-batch"]')),
      exportError: Boolean(document.querySelector('[data-testid="clip-exports-error"]')),
    }));
    await ensureClipInspector('edit');
    const qEdit = await page.evaluate(() => ({
      badges: document.querySelectorAll('[data-testid="clip-candidates"] .wb-clip-badge').length,
      lockBtn: Boolean(document.querySelector('[data-testid="clip-lock"]')),
      deleteBtn: Boolean(document.querySelector('[data-testid="clip-delete"]')),
    }));
    check('Q', '[' + tag + '] #15 切片主屏徽标 / 批量导出 / 分组导出队列(reveal+retry+retryBatch) / 锁定删除全在场',
      qEdit.badges >= 2 && qExport.batchBtn && qExport.revealBtn && qExport.retryBtn && qExport.retryBatchBtn && qExport.exportError && qEdit.lockBtn && qEdit.deleteBtn,
      { tag, qExport, qEdit });

    // 帧级微调：点击 clip-frame-start-next → 验证 start_ms 持久化递增
    const beforeCand = await rpc(page, 'clip.candidates', { id: 'proj_b6_main' });
    const cand1Before = asArr(asObj(beforeCand.value).candidates).find((c) => c.id === fixture.parsed.cand1_id);
    await page.click('[data-testid="clip-frame-start-next"]');
    await delay(800);
    const afterNudge = await rpc(page, 'clip.candidates', { id: 'proj_b6_main' });
    const cand1Nudged = asArr(asObj(afterNudge.value).candidates).find((c) => c.id === fixture.parsed.cand1_id);
    check('Q', '[' + tag + '] #15 帧级微调(+1帧)调用 clip.update(align=frame) 并持久化到 DB',
      Boolean(cand1Before && cand1Nudged && cand1Nudged.start_ms > cand1Before.start_ms),
      { tag, before: cand1Before?.start_ms, after: cand1Nudged?.start_ms });

    // 锁定/解锁闭环
    await page.click('[data-testid="clip-lock"]');
    await delay(700);
    const afterLock = await rpc(page, 'clip.candidates', { id: 'proj_b6_main' });
    const cand1Locked = asArr(asObj(afterLock.value).candidates).find((c) => c.id === fixture.parsed.cand1_id);
    check('Q', '[' + tag + '] #15 锁定按钮持久化 status === "locked"',
      cand1Locked?.status === 'locked', { tag, status: cand1Locked?.status });

    // 切硬字幕 → clip-style 出现且有真实风格项
    await ensureClipInspector('export');
    await selectRadixOption(page, 'clip-subtitle', 2);
    const hasStyleSelect = await page.waitForSelector('[data-testid="clip-style"]', { state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
    check('Q', '[' + tag + '] #15 烧录硬字幕时出现字幕风格下拉(clip-style)', hasStyleSelect, { tag });

    // NLE 异步交付闭环（2A place_in_app:false → 真实 job 轮询至终态 → 显示 nle-deliver-path + nle-reveal）
    await page.click('[data-testid="nle-deliver-button"]');
    const nleDone = await page.waitForSelector('[data-testid="nle-reveal"]', { state: 'visible', timeout: 25000 }).then(() => true).catch(() => false);
    const nleResultText = await page.evaluate(() => (document.querySelector('[data-testid="nle-deliver-path"]')?.textContent || '').trim());
    check('Q', '[' + tag + '] #15 + 2A NLE 交付异步轮询到终态并展示输出路径与定位按钮',
      nleDone && nleResultText.length > 0, { tag, nleDone, sample: nleResultText.slice(0, 120) });

    // 截图 1：切片主屏
    await page.evaluate(() => { const p = document.querySelector('.wb-page--clip'); if (p) p.scrollTop = 0; });
    await delay(300);
    await shot(page, 'parity-b6-clip-main-' + tag + '.png');

    // 删除 cand_2（Radix Dialog 二次确认 → 真实从 DB 删除）
    await page.locator('[data-testid="clip-candidates"] button.wb-candidate').nth(1).click();
    await delay(400);
    await ensureClipInspector('edit');
    await page.click('[data-testid="clip-delete"]');
    const dlgOpen = await page.waitForSelector('[data-testid="clip-delete-dialog"]', { state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);
    if (dlgOpen) {
      await page.click('[data-testid="clip-delete-confirm"]');
      await delay(800);
    }
    const afterDel = await rpc(page, 'clip.candidates', { id: 'proj_b6_main' });
    const remainingIds = asArr(asObj(afterDel.value).candidates).map((c) => c.id);
    check('Q', '[' + tag + '] #15 删除切片走 Radix Dialog 确认并真实从 DB 删除 cand_2',
      dlgOpen && !remainingIds.includes(fixture.parsed.cand2_id) && remainingIds.includes(fixture.parsed.cand1_id),
      { tag, dlgOpen, remainingIds });

    // R: #16 切片 4 件套全闭环（竖屏安全区 + 多主体跟随 + BGM + 封面 + 文案）
    // 1) 切 9:16 → 竖屏面板出现
    await ensureClipInspector('export');
    await selectRadixOption(page, 'clip-aspect', 1);
    await openClipFold('clip-fold-vertical');
    const hasVertical = await page.waitForSelector('[data-testid="clip-vertical-section"]', { state: 'visible', timeout: 10000 }).then(() => true).catch(() => false);
    // 2) 开安全区参考线 → VideoPlayer 上出现 top & bottom 参考线
    if (hasVertical) await page.click('[data-testid="clip-safe-area-toggle"]');
    await delay(300);
    const safeLines = await page.evaluate(() => ({
      top: Boolean(document.querySelector('[data-testid="wb-player-safe-top"]')),
      bottom: Boolean(document.querySelector('[data-testid="wb-player-safe-bottom"]')),
    }));
    check('R', '[' + tag + '] #16 切 9:16 挂载竖屏面板且安全区参考线绘制在 VideoPlayer 上',
      hasVertical && safeLines.top && safeLines.bottom, { tag, hasVertical, safeLines });

    // 3) 切构图模式为 follow → 多主体下拉与摘要可见 → 切换主体 subj_right → 加手动关键帧
    await selectRadixOption(page, 'clip-vertical-mode', 2);
    const hasSubject = await page.waitForSelector('[data-testid="clip-focus-subject"]', { state: 'visible', timeout: 10000 }).then(() => true).catch(() => false);
    let subjectSwitched = false;
    if (hasSubject) {
      await selectRadixOption(page, 'clip-focus-subject', '右侧嘉宾');
      await delay(600);
      const focusAfterSubj = await rpc(page, 'clip.focus', { project_id: 'proj_b6_main' });
      subjectSwitched = asObj(focusAfterSubj.value).subject === 'subj_right';
    }
    await page.click('[data-testid="clip-focus-keyframe"]');
    await delay(700);
    const focusAfterKf = await rpc(page, 'clip.focus', { project_id: 'proj_b6_main' });
    const manualCount = asArr(asObj(focusAfterKf.value).focus).filter((pt) => pt.manual === true).length;
    check('R', '[' + tag + '] #16 多主体切换(clip.focus.subject)与手动关键帧(clip.focus.save)真实落盘',
      hasSubject && subjectSwitched && manualCount >= 1,
      { tag, hasSubject, subjectSwitched, manualCount });

    // 4) BGM 控件齐全
    await openClipFold('clip-fold-bgm');
    const bgmPresent = await page.evaluate(() => Boolean(
      document.querySelector('[data-testid="clip-bgm-section"]')
      && document.querySelector('[data-testid="clip-bgm-pick"]')
      && document.querySelector('[data-testid="clip-bgm-volume"]')
      && document.querySelector('[data-testid="clip-bgm-duck"]')
      && document.querySelector('[data-testid="clip-bgm-fade"]'),
    ));
    check('R', '[' + tag + '] #16 BGM 选择/音量/闪避/淡入淡出控件齐全', bgmPresent, { tag });

    // 5) 封面预览（wb-media:// naturalWidth > 0，证明 mediaReady 修复生效！）+ 真实抽帧
    // 封面与文案已从原「成片套件」Tab 挪到独立的 publish Tab。
    await ensureClipInspector('publish');
    await delay(500);
    const coverImg = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="clip-cover-preview"]');
      return el ? { complete: el.complete, naturalWidth: el.naturalWidth, naturalHeight: el.naturalHeight } : null;
    });
    await page.click('[data-testid="clip-cover-frames"]');
    const framesLoaded = await page.waitForSelector('[data-testid="clip-cover-frame"]', { state: 'visible', timeout: 20000 }).then(() => true).catch(() => false);
    const frameCount = await page.evaluate(() => document.querySelectorAll('[data-testid="clip-cover-frame"]').length);
    check('R', '[' + tag + '] #16 封面预览经 wb-media:// 真实加载(naturalWidth>0)且 clip.cover.frames 抽出真实帧',
      Boolean(coverImg && coverImg.complete && coverImg.naturalWidth > 0 && framesLoaded && frameCount > 0),
      { tag, coverImg, framesLoaded, frameCount });

    // 6) 发布文案编辑 + 保存落盘 + 复制
    const newCopyTitle = '批次6实测更新后的切片标题-' + tag;
    await page.fill('[data-testid="clip-copy-title"]', newCopyTitle);
    await page.click('[data-testid="clip-copy-save"]');
    await delay(800);
    const afterCopy = await rpc(page, 'clip.candidates', { id: 'proj_b6_main' });
    const savedCopyTitle = asArr(asObj(afterCopy.value).candidates).find((c) => c.id === fixture.parsed.cand1_id)?.copy?.title;
    await page.click('[data-testid="clip-copy-copy"]');
    await delay(400);
    check('R', '[' + tag + '] #16 发布文案保存(clip.copy.save)真实落盘且复制按钮可触发',
      savedCopyTitle === newCopyTitle, { tag, expected: newCopyTitle, actual: savedCopyTitle });

    // 截图 2：竖屏构图与背景音乐
    await ensureClipInspector('export');
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="clip-vertical-section"]');
      if (el) el.scrollIntoView({ block: 'start' });
    });
    await delay(400);
    await shot(page, 'parity-b6-clip-vertical-cover-copy-' + tag + '.png');

    // 截图 3：封面抽帧与发布文案
    await ensureClipInspector('publish');
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="clip-cover-section"]');
      if (el) el.scrollIntoView({ block: 'start' });
    });
    await delay(400);
    await shot(page, 'parity-b6-clip-cover-copy-' + tag + '.png');

    const clipOverflow = await checkNoOverflow(page);
    check('T', '[' + tag + '] 切片台无横向溢出', clipOverflow.overflow <= 1, { tag, clipOverflow });

    // S: #20 消零 3 个 placeholder 面板真窗闭环（自定义布局模式）
    await page.click('[data-stage-tab="capture"]');
    await delay(500);
    // 自定义布局入口已并入顶栏布局菜单：先开菜单，再点「自由分屏」开关。
    await page.click('[data-testid="layout-menu-trigger"]');
    await page.click('[data-testid="layout-toggle-custom-view"]');
    await delay(900);
    const capDock = await page.evaluate(() => ({
      placeholders: document.querySelectorAll('[data-testid^="placeholder-"]').length,
      sources: Boolean(document.querySelector('[data-testid="panel-capture-sources"]')),
      queue: Boolean(document.querySelector('[data-testid="panel-capture-queue"]')),
      queueText: (document.querySelector('[data-testid="panel-capture-queue"]')?.textContent || '').trim().slice(0, 120),
    }));
    check('S', '[' + tag + '] #20 采集阶段自定义布局挂载 capture.sources 与 capture.queue 且零 placeholder',
      capDock.placeholders === 0 && capDock.sources && capDock.queue, { tag, capDock });
    await shot(page, 'parity-b6-dock-capture-' + tag + '.png');

    await page.click('[data-stage-tab="summary"]');
    await delay(900);
    const sumDock = await page.evaluate(() => ({
      placeholders: document.querySelectorAll('[data-testid^="placeholder-"]').length,
      outline: Boolean(document.querySelector('[data-testid="panel-summary-outline"]')),
      items: document.querySelectorAll('[data-testid="panel-summary-outline"] button.wb-dock-panel__item').length,
    }));
    let previewText = '';
    if (sumDock.items > 0) {
      await page.locator('[data-testid="panel-summary-outline"] button.wb-dock-panel__item').first().click();
      await delay(300);
      previewText = await page.evaluate(() => (document.querySelector('[data-testid="panel-outline-preview"]')?.textContent || '').trim());
    }
    check('S', '[' + tag + '] #20 总结阶段自定义布局挂载 summary.outline、零 placeholder 且点击大纲更新预览',
      sumDock.placeholders === 0 && sumDock.outline && sumDock.items >= 3 && previewText.length > 0,
      { tag, sumDock, previewSample: previewText.slice(0, 80) });
    await shot(page, 'parity-b6-dock-summary-outline-' + tag + '.png');

    // 切回业务页面并测试 en-US 实时翻转（走真实设置页语言切换按钮，与 parity-b5 一致）
    await page.click('[data-testid="topbar-return-page"]');
    await delay(400);
    await page.evaluate(() => { window.location.hash = '#/settings?tab=appearance'; });
    await page.waitForSelector('[data-testid="settings-language-en"]', { state: 'visible', timeout: 20000 });
    await page.click('[data-testid="settings-language-en"]');
    await delay(800);
    await page.evaluate(() => { window.location.hash = '#/clip'; });
    await page.waitForSelector('[data-testid="clip-page"]', { state: 'visible', timeout: 15000 });
    await delay(600);
    // 批量导出按钮在 Inspector 的 export Tab 里：先展开再读英文文案。
    await ensureClipInspector('export');
    const enState = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      batchLabel: (document.querySelector('[data-testid="clip-batch-export"]')?.textContent || '').trim(),
    }));
    check('T', '[' + tag + '] 切换 en-US 后 <html lang> 与切片台按钮文案同步翻转无中文残留',
      enState.lang === 'en-US' && enState.batchLabel.length > 0 && !/[\u4e00-\u9fff]/.test(enState.batchLabel),
      { tag, enState });
    // 切回 zh-CN
    await page.evaluate(() => { window.location.hash = '#/settings?tab=appearance'; });
    await page.waitForSelector('[data-testid="settings-language-zh"]', { state: 'visible', timeout: 15000 });
    await page.click('[data-testid="settings-language-zh"]');
    await delay(500);
    await page.evaluate(() => { window.location.hash = '#/clip'; });
    await delay(300);
  } finally {
    await launch.close();
  }
}

async function main() {
  const beforeHashes = Object.fromEntries(REAL_CONFIGS.map((c) => [c.label, sha256(c.file)]));

  // A: unit-checks
  const unitRes = await runCaptured(process.execPath, [path.join(here, 'unit-checks.mjs')], { cwd: desktop, timeout: 60000 });
  check('A', 'parity-b6/unit-checks.mjs 全部通过', unitRes.status === 0, { exitCode: unitRes.status });

  check('M', 'Sidecar EXE 与 Electron EXE 就绪', fs.existsSync(SIDECAR_EXE) && fs.existsSync(electronExe),
    { sidecar: SIDECAR_EXE, exists: fs.existsSync(SIDECAR_EXE) });
  if (!fs.existsSync(SIDECAR_EXE) || !fs.existsSync(electronExe)) process.exit(2);

  for (const vp of VIEWPORTS) {
    await runViewport(vp);
  }

  // Y: 零控制台错误
  check('Y', '全流程零控制台错误与未捕获异常', consoleErrors.length === 0,
    { count: consoleErrors.length, sample: consoleErrors.slice(0, 5) });

  // Z: 四份真实用户配置 sha256 不变
  const afterHashes = Object.fromEntries(REAL_CONFIGS.map((c) => [c.label, sha256(c.file)]));
  const changed = REAL_CONFIGS.filter((c) => beforeHashes[c.label] !== afterHashes[c.label]).map((c) => c.label);
  check('Z', '四份真实用户配置启动前后 sha256 逐字一致', changed.length === 0, { changed });

  const ok = checks.filter((c) => c.pass).length;
  const red = checks.filter((c) => !c.pass).length;
  const summary = { ok, red, total: checks.length, blocked: blocked.length, consoleErrors: consoleErrors.length, screenshots };
  fs.writeFileSync(path.join(evidenceDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  console.log(`ok=${ok} red=${red} total=${checks.length} blocked=${blocked.length} console_errors=${consoleErrors.length}`);
  console.log(red === 0 && blocked.length === 0 ? 'PARITY_B6_VERDICT PASS' : 'PARITY_B6_VERDICT FAIL');
  process.exit(red === 0 && blocked.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
