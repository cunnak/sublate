/**
 * unit-checks.mjs —— 批次 6（#15 切片基础 + #16 切片 4 件套 + #20 消零 3 个 placeholder + 1A/2A）静态守卫。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..', '..');
const repo = path.resolve(desktop, '..');

let okCount = 0;
let redCount = 0;

function check(group, name, pass, detail) {
  if (pass) okCount += 1;
  else redCount += 1;
  console.log((pass ? '[ok] ' : '[FAIL] ') + group + ' :: ' + name + ' :: ' + JSON.stringify(detail ?? null));
}

function readRel(base, relPath) {
  const full = path.join(base, ...relPath.split('/'));
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
}

function stripComments(text) {
  let state = 'code';
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i += 1; continue; }
      if (ch === '/' && next === '*') { state = 'block'; i += 1; continue; }
      if (ch === '"') { state = 'dq'; out += ch; continue; }
      if (ch === "'") { state = 'sq'; out += ch; continue; }
      if (ch === '`') { state = 'tpl'; out += ch; continue; }
      out += ch;
      continue;
    }
    if (state === 'line') { if (ch === '\n') { state = 'code'; out += ch; } continue; }
    if (state === 'block') { if (ch === '*' && next === '/') { state = 'code'; i += 1; } else if (ch === '\n') out += ch; continue; }
    if (state === 'dq') { if (ch === '\\') { out += ch + (next || ''); i += 1; continue; } if (ch === '"') state = 'code'; out += ch; continue; }
    if (state === 'sq') { if (ch === '\\') { out += ch + (next || ''); i += 1; continue; } if (ch === "'") state = 'code'; out += ch; continue; }
    if (state === 'tpl') { if (ch === '\\') { out += ch + (next || ''); i += 1; continue; } if (ch === '`') state = 'code'; out += ch; continue; }
  }
  return out;
}

function listFiles(root, exts) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
    }
  };
  walk(root);
  return out;
}

/* === Group A: D23 25-RPC 消费锁 + 9 条 #16 契约声明 === */
const B6_RPCS = [
  'clip.analyze', 'clip.candidates', 'clip.create', 'clip.update', 'clip.delete',
  'clip.export', 'clip.export.batch', 'clip.exports', 'clip.deliver', 'nle.info',
  'clip.focus', 'clip.focus.save', 'clip.focus.analyze', 'clip.focus.subject',
  'clip.copy', 'clip.copy.save', 'clip.cover', 'clip.cover.frames', 'clip.cover.upload',
  'style.list', 'fs.pick', 'fs.reveal', 'job.get', 'job.list', 'job.retry',
];
const CONTRACT_9 = [
  'clip.focus', 'clip.focus.save', 'clip.focus.analyze', 'clip.focus.subject',
  'clip.copy', 'clip.copy.save', 'clip.cover', 'clip.cover.frames', 'clip.cover.upload',
];

const ipcContract = readRel(desktop, 'shared/ipc-contract.ts');
const missingDecl = CONTRACT_9.filter((m) => !ipcContract.includes('"' + m + '"'));
check('A', '9 条 #16 RPC 全部在 shared/ipc-contract.ts 声明', missingDecl.length === 0, { missingDecl });

const srcFiles = listFiles(path.join(desktop, 'src'), ['.ts', '.tsx'])
  .filter((f) => !f.includes(path.sep + 'i18n' + path.sep));
const srcCode = srcFiles.map((f) => stripComments(fs.readFileSync(f, 'utf8'))).join('\n');
const zeroRpcs = B6_RPCS.filter((m) => !srcCode.includes('"' + m + '"') && !srcCode.includes("'" + m + "'"));
check('A', 'D23 冻结 25 条 RPC 在 desktop/src 非注释代码均有消费点', zeroRpcs.length === 0, { total: B6_RPCS.length, zeroRpcs });

/* === Group B: #20 消零 3 个 placeholder === */
const stagesCode = stripComments(readRel(desktop, 'src/workspace/stages.ts'));
const placeholderHits = (stagesCode.match(/kind:\s*"placeholder"/g) || []).length;
check('B', 'stages.ts 零 kind: "placeholder" 残留', placeholderHits === 0, { placeholderHits });

const stageKeys = [];
const stageRe = /key:\s*"([a-z]+)",\s*\r?\n\s*titleKey:/g;
let m;
while ((m = stageRe.exec(stagesCode)) !== null) stageKeys.push(m[1]);
check('B', 'STAGES 保持 D17.1 冻结 6 阶段顺序',
  JSON.stringify(stageKeys) === JSON.stringify(['capture', 'library', 'subtitle', 'summary', 'clip', 'merge']),
  { stageKeys });

const dockCode = stripComments(readRel(desktop, 'src/workspace/WorkspaceDock.tsx'));
const hasDualDispatch = dockCode.includes('capture.sources') && dockCode.includes('capture.queue') && dockCode.includes('summary.outline')
  && dockCode.includes('CaptureSourcesPanel') && dockCode.includes('CaptureQueuePanel') && dockCode.includes('SummaryOutlinePanel');
check('B', 'WorkspaceDock 同时按 kind 与旧布局 api.id 派发到 3 个真实面板', hasDualDispatch, { hasDualDispatch });

for (const panelFile of ['src/panels/CaptureSourcesPanel.tsx', 'src/panels/CaptureQueuePanel.tsx', 'src/panels/SummaryOutlinePanel.tsx']) {
  const code = stripComments(readRel(desktop, panelFile));
  check('B', panelFile + ' 存在且消费真实 RPC', code.length > 200 && code.includes('callRawRpc'), { bytes: code.length });
}

/* === Group C: 方案 2A（NleDeliveryPanel）与 1A（service.py 3 处修复） === */
const nleCode = stripComments(readRel(desktop, 'src/panels/NleDeliveryPanel.tsx'));
check('C', 'NleDeliveryPanel 保持 2A place_in_app: false 兼容剪映 v5',
  nleCode.includes('place_in_app: false') && nleCode.includes('job.get') && nleCode.includes('fs.reveal'),
  { placeInAppFalse: nleCode.includes('place_in_app: false'), hasJobGet: nleCode.includes('job.get'), hasReveal: nleCode.includes('fs.reveal') });

const svcPy = readRel(repo, 'video_workbench/app/service.py');
const hasRefineModel = /class SummaryRefineParams[\s\S]{0,400}model:\s*str\s*=\s*""/.test(svcPy);
const hasOverviewModel = /class CollectionOverviewParams[\s\S]{0,400}model:\s*str\s*=\s*""/.test(svcPy);
const hasStyleSource = /def _style_preview_frame[\s\S]{0,600}kind"\)\s*==\s*"source"/.test(svcPy);
check('C', '1A 三处后端修复在 service.py 全部到位', hasRefineModel && hasOverviewModel && hasStyleSource,
  { hasRefineModel, hasOverviewModel, hasStyleSource });

/* === Group D: 批次 6 前端红线守卫（零原生 select/confirm、零硬编码色、零盘符正则、关键 testId 全在场） === */
const B6_FILES = [
  'src/pages/ClipPage.tsx',
  'src/pages/clip/clip-logic.ts',
  'src/pages/clip/DeleteClipDialog.tsx',
  'src/pages/clip/ExportQueueSection.tsx',
  'src/pages/clip/VerticalFocusSection.tsx',
  'src/pages/clip/BgmControls.tsx',
  'src/pages/clip/CoverCopySection.tsx',
  'src/panels/NleDeliveryPanel.tsx',
  'src/panels/CaptureSourcesPanel.tsx',
  'src/panels/CaptureQueuePanel.tsx',
  'src/panels/SummaryOutlinePanel.tsx',
  'src/workspace/WorkspaceDock.tsx',
];
const b6Combined = B6_FILES.map((f) => stripComments(readRel(desktop, f))).join('\n');
const nativeSelect = /<select\b/.test(b6Combined);
const winConfirm = /window\.confirm\s*\(/.test(b6Combined);
const hardColorTs = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/.test(b6Combined);
const rawCjkTs = /[\u4e00-\u9fff]/.test(b6Combined);
check('D', '批次 6 TS/TSX 零原生 <select>、零 window.confirm、零硬编码颜色、零裸中文',
  !nativeSelect && !winConfirm && !hardColorTs && !rawCjkTs,
  { nativeSelect, winConfirm, hardColorTs, rawCjkTs });

const dockCss = readRel(desktop, 'src/styles/dock-panels.css').replace(/\/\*[\s\S]*?\*\//g, ' ');
const hardColorCss = (dockCss.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/g) || []).length;
check('D', 'dock-panels.css 存在且零硬编码颜色', dockCss.length > 100 && hardColorCss === 0, { bytes: dockCss.length, hardColorCss });

const REQUIRED_TESTIDS = [
  'clip-batch-export', 'clip-lock', 'clip-delete', 'clip-delete-dialog', 'clip-delete-confirm',
  'clip-frame-start-prev', 'clip-frame-start-next', 'clip-frame-end-prev', 'clip-frame-end-next',
  'clip-preroll', 'clip-seek-start', 'clip-style',
  'clip-exports-section', 'clip-exports-reveal', 'clip-exports-retry', 'clip-exports-retry-batch',
  'clip-vertical-section', 'clip-vertical-mode', 'clip-vertical-crop', 'clip-safe-area-toggle',
  'clip-focus-keyframe', 'clip-focus-clear', 'clip-focus-detect', 'clip-focus-subject', 'clip-focus-summary',
  'clip-bgm-section', 'clip-bgm-pick', 'clip-bgm-volume', 'clip-bgm-duck', 'clip-bgm-fade',
  'clip-cover-section', 'clip-cover-preview', 'clip-cover-frames', 'clip-cover-upload',
  'clip-copy-section', 'clip-copy-title', 'clip-copy-description', 'clip-copy-tags',
  'clip-copy-generate', 'clip-copy-save', 'clip-copy-copy',
  'nle-deliver-button', 'nle-deliver-path', 'nle-reveal',
  'panel-capture-sources', 'panel-capture-queue', 'panel-summary-outline', 'panel-outline-preview',
];
const missingTestIds = REQUIRED_TESTIDS.filter((id) => !b6Combined.includes(id));
check('D', '批次 6 关键 testId（48 个）全部在生产代码落地', missingTestIds.length === 0,
  { total: REQUIRED_TESTIDS.length, missingTestIds });

console.log(`ok=${okCount} red=${redCount} total=${okCount + redCount}`);
console.log(redCount === 0 ? 'PARITY_B6_UNIT_VERDICT PASS' : 'PARITY_B6_UNIT_VERDICT FAIL');
process.exit(redCount === 0 ? 0 : 1);
