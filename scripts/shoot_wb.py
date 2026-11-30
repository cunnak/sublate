"""按皮肤、按页面给 VideoWorkbench 界面截图（视觉验收用）。

为什么走 headless Chrome + `?mock=1` 而不是开真窗口：
桌面版窗口每截一张都要起一次 pywebview，两套皮肤 × 四五个页面就是十几次冷启动；
而这里要看的是**像素**（配色、密度、对齐），假数据完全够用。真后端那条线由
`pytest tests/wb` 与 `tests/frontend_test.js` 的契约断言守着，两边各管一段。

用法：
    python scripts/shoot_wb.py --out docs/acceptance/p1
    python scripts/shoot_wb.py --skin exhibition --out build/shots

页面清单写死在 SHOTS 里，加页面就加一行——刻意不做"自动遍历路由"：
路由表里有登录态的 settings 页，自动遍历会把它连同半截渲染一起截进来。
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import socket
import subprocess
import time
import urllib.parse
import urllib.request
from pathlib import Path

import websockets

PROJ = Path(__file__).resolve().parents[1]
INDEX = PROJ / "video_workbench" / "web" / "index.html"
CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]

# (文件名, hash 路由, 截图前要执行的界面动作)
# 路由必须写成 `#/xxx`：app.js 在 boot 时会把 hash 规范成带斜杠的形式，
# 写成 `#xxx` 会被当场纠正回默认页（踩过，五张图全一样）。
# 少数截图要固定皮肤（plan 要求浅色一张），在这里按文件名覆盖 --skin。
SHOT_SKINS: dict[str, str] = {
    "styles-global-1440-exhibition": "exhibition",
}
# 这些文件名本身就是交付名，不再加 "<skin>-" 前缀（plan 的验收清单按裸名登记）。
BARE_NAME_PREFIXES = ("styles-",)
# 这几张要按「皮肤 × 视口」分目录存：任务中心与新建任务模式面板的图都要在 2 个皮肤 × 2 个视口下各拍一遍，
# 平铺在同一个目录里文件名会互相盖掉（同名只差 skin 前缀，视口维度直接丢失），
# 分目录之后一眼看得出哪张是哪个组合。目录名在 run() 里由本次 --skin/--width/--height 现算。
# 值是该图在 <out>/ 下的父目录名；不在这张表里的图继续平铺在 <out>/ 根——
# 老图路径不许变，验收清单是按老路径登记的。
SHOT_DIRS: dict[str, str] = {
    "task-center": "task-list",
    "task-center-transcribe": "task-list",
    "task-center-empty": "task-list",
    "newtask-modes-steps": "newtask-modes",
    "newtask-modes-merge": "newtask-modes",
    "publish-local-video": "publish-video",
    # 字幕 AI（v0.4.0 阶段 3 / Wave 3B）：2 个皮肤 × 2 个视口各拍一遍，
    # 平铺会因同名只差 skin 前缀而互相盖掉，所以按 <out>/subtitle-ai-v2/<skin>-<WxH>/ 分目录。
    "settings-provider-local": "subtitle-ai-v2",
    "settings-taskmap-split": "subtitle-ai-v2",
    "settings-subtitle-ai": "subtitle-ai-v2",
    "subtitle-split-skip": "subtitle-ai-v2",
    "subtitle-split-result": "subtitle-ai-v2",
    "subtitle-extra-reflect": "subtitle-ai-v2",
    "subtitle-export-strip": "subtitle-ai-v2",
    "subtitle-thinking-warning": "subtitle-ai-v2",
    "task-list-collapsed": "task-list",
    "task-list-single-expanded": "task-list",
    "task-list-multi-expanded": "task-list",
    "task-list-waiting-merge": "task-list",
}


def _task_center_prelude() -> str:
    """任务中心折叠栏截图共用的前置动作：开弹窗、等卡片、验窄窗无横向滚动。"""
    return """
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 6000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          const fail = (msg) => { throw new Error(msg); };
          const assertNoHScroll = (label) => {
            const root = document.documentElement;
            if (root.scrollWidth > root.clientWidth + 1) {
              fail(label + '：整页出现横向滚动 ' + root.scrollWidth + ' > ' + root.clientWidth);
            }
            const body = document.querySelector('.modal .modal__body');
            if (body && body.scrollWidth > body.clientWidth + 1) {
              fail(label + '：任务中心弹窗出现横向滚动 ' + body.scrollWidth + ' > ' + body.clientWidth);
            }
          };
          await sleep(400);
          const open = document.getElementById('status-jobs');
          if (!open) fail('状态条上没有任务中心入口');
          open.click();
          if (!(await waitFor(() => document.querySelector('.jobs-chips')))) fail('任务中心没有渲染分类 Chips');
          if (!(await waitFor(() => document.querySelector('.jobs-list .card')))) fail('任务中心没有渲染任务卡片');
          assertNoHScroll('打开任务中心后');
    """


def task_center_action(body: str) -> str:
    """把任务中心前置与场景动作拼成一个浏览器里执行的 async IIFE。"""
    return "(async () => {" + _task_center_prelude() + body + "\n        })()"


SHOTS: list[tuple[str, str, str]] = [
    ("library", "#/library", ""),
    ("library-detail", "#/library?id=p_demo_1", ""),
    ("newtask", "#/newtask", ""),
    (
        "newtask-parse",
        "#/newtask",
        """
        (async () => {
          const input = document.querySelector('#newtask-url');
          input.value = 'https://www.bilibili.com/video/BV1xx411c7mD';
          input.dispatchEvent(new Event('input', {bubbles: true}));
          const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '解析');
          btn.click();
          await new Promise(r => setTimeout(r, 600));
        })()
        """,
    ),
    ("subtitles", "#/subtitles?project=p_demo_1", ""),
    (
        "clips",
        "#/clipper",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const card = document.querySelectorAll('.clip-card')[1];
          if (card) card.dispatchEvent(new MouseEvent('click', {bubbles: true}));
          await new Promise(r => setTimeout(r, 400));
        })()
        """,
    ),
    (
        "clips-export",
        "#/clipper",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const card = document.querySelectorAll('.clip-card')[0];
          if (card) card.dispatchEvent(new MouseEvent('click', {bubbles: true}));
          await new Promise(r => setTimeout(r, 300));
          const btn = [...document.querySelectorAll('.clip-inspect button')]
            .find(b => b.textContent.trim() === '+1帧');
          if (btn) btn.click();
          await new Promise(r => setTimeout(r, 400));
        })()
        """,
    ),
    (
        # 导出队列要有内容才算验过：mock 的导出任务 400ms 完成，队列轮询 800ms 一拍
        "clips-queue",
        "#/clipper",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const card = document.querySelectorAll('.clip-card')[0];
          if (card) card.dispatchEvent(new MouseEvent('click', {bubbles: true}));
          await new Promise(r => setTimeout(r, 300));
          const mode = document.querySelectorAll('.exp-form select')[1];
          if (mode) {
            mode.value = 'fast';
            mode.dispatchEvent(new Event('change', {bubbles: true}));
          }
          await new Promise(r => setTimeout(r, 200));
          const go = [...document.querySelectorAll('.exp-form button')]
            .find(b => b.textContent.indexOf('导出这一段') >= 0);
          if (go) go.click();
          await new Promise(r => setTimeout(r, 1500));
        })()
        """,
    ),
    (
        # 竖屏：切到 9:16 + 人脸跟随 + 开安全区，导出面板要能看出这三件事
        "clips-vertical",
        "#/clipper",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const card = document.querySelectorAll('.clip-card')[0];
          if (card) card.dispatchEvent(new MouseEvent('click', {bubbles: true}));
          await new Promise(r => setTimeout(r, 300));
          const aspect = [...document.querySelectorAll('.exp-form select')]
            .find(s => [...s.options].some(o => o.value === '9x16'));
          if (aspect) {
            aspect.value = '9x16';
            aspect.dispatchEvent(new Event('change', {bubbles: true}));
          }
          await new Promise(r => setTimeout(r, 300));
          const vmode = [...document.querySelectorAll('.exp-form select')]
            .find(s => [...s.options].some(o => o.value === 'follow'));
          if (vmode) {
            vmode.value = 'follow';
            vmode.dispatchEvent(new Event('change', {bubbles: true}));
          }
          await new Promise(r => setTimeout(r, 400));
          const safe = document.querySelector('.exp-form__check input');
          if (safe) {
            safe.checked = true;
            safe.dispatchEvent(new Event('change', {bubbles: true}));
          }
          await new Promise(r => setTimeout(r, 400));
        })()
        """,
    ),
    (
        # 切片文案：选第一条 → 写文案 → 抽 4 帧候选（文案与封面一起入镜）
        "clips-copy",
        "#/clipper",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const card = document.querySelectorAll('.clip-card')[0];
          if (card) card.dispatchEvent(new MouseEvent('mousedown', {bubbles: true}));
          await new Promise(r => setTimeout(r, 300));
          const write = [...document.querySelectorAll('.copy-pane button')]
            .find(b => b.textContent.indexOf('写文案') >= 0);
          if (write) write.click();
          await new Promise(r => setTimeout(r, 1500));
          const grab = [...document.querySelectorAll('.copy-pane button')]
            .find(b => b.textContent.indexOf('抽 4 帧') >= 0);
          if (grab) grab.click();
          await new Promise(r => setTimeout(r, 500));
        })()
        """,
    ),
    (
        # 批量导出：勾前两条 → 批量导出 → 等队列落地（一条故意失败，抬头写 1 失败）
        "clips-batch",
        "#/clipper",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const boxes = [...document.querySelectorAll('.clip-card__pick')];
          [0, 1].forEach(i => {
            if (!boxes[i]) return;
            boxes[i].checked = true;
            boxes[i].dispatchEvent(new Event('change', {bubbles: true}));
          });
          await new Promise(r => setTimeout(r, 150));
          const go = [...document.querySelectorAll('.clip-picks button')]
            .find(b => b.textContent.indexOf('批量导出') >= 0);
          if (go) go.click();
          await new Promise(r => setTimeout(r, 1800));
          // 不滚动：整页滚动会把播放器挤出视口、中间一列变空白。要看导出队列就加高视口拍（--height 1500）。
        })()
        """,
    ),
    (
        # 合并页：加两条同规格切片（可快速拼接），再反转一次证明顺序会变
        "merge",
        "#/merge",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const srcs = [...document.querySelectorAll('.merge-src')];
          [0, 1].forEach(i => { if (srcs[i]) srcs[i].click(); });
          await new Promise(r => setTimeout(r, 700));
          const rev = [...document.querySelectorAll('button')].find(b => b.textContent === '反转');
          if (rev) rev.click();
          await new Promise(r => setTimeout(r, 600));
        })()
        """,
    ),
    (
        # 合并页：混入一条 720p 素材 → 差异表出现、快速拼接自动禁用
        "merge-diff",
        "#/merge",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
        const pick = async (which) => {
          // 每次点击后左栏会重渲染，旧的 DOM 引用就失效了（点上去毫无反应），
          // 所以每次都要重新查询。
          const sel = which === 'lib'
            ? '.merge-src[data-origin="library"]'
            : '.merge-src[data-origin="clips"], .merge-src:not([data-origin="library"])';
          const el = document.querySelector(sel);
          if (el) el.click();
        };

          await pick('clip');   // 切片 1280×720/25fps
          await new Promise(r => setTimeout(r, 600));
          await pick('lib');    // 素材库源片 1920×1080/30fps
          await new Promise(r => setTimeout(r, 1200));
        })()
        """,
    ),
    (
        # 合并页：精确合并跑完（规格不一致时快速被禁，只剩精确这一条路）
        "merge-precise",
        "#/merge",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
        const pick = async (which) => {
          // 每次点击后左栏会重渲染，旧的 DOM 引用就失效了（点上去毫无反应），
          // 所以每次都要重新查询。
          const sel = which === 'lib'
            ? '.merge-src[data-origin="library"]'
            : '.merge-src[data-origin="clips"], .merge-src:not([data-origin="library"])';
          const el = document.querySelector(sel);
          if (el) el.click();
        };

          await pick('clip');
          await new Promise(r => setTimeout(r, 500));
          await pick('lib');
          await new Promise(r => setTimeout(r, 1200));
          const precise = [...document.querySelectorAll('input[type=radio]')]
            .find(el => (el.closest('.merge-opt') || {}).textContent?.indexOf('精确') >= 0);
          if (precise && !precise.disabled) precise.click();
          await new Promise(r => setTimeout(r, 400));
          const btn = [...document.querySelectorAll('button')].find(b => b.textContent === '开始合并');
          if (btn && !btn.disabled) btn.click();
          await new Promise(r => setTimeout(r, 2500));
        })()
        """,
    ),
    (
        # 合并页：点开始合并 → 横幅出现「合并完成」
        "merge-done",
        "#/merge",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
        const pick = async (which) => {
          // 每次点击后左栏会重渲染，旧的 DOM 引用就失效了（点上去毫无反应），
          // 所以每次都要重新查询。
          const sel = which === 'lib'
            ? '.merge-src[data-origin="library"]'
            : '.merge-src[data-origin="clips"], .merge-src:not([data-origin="library"])';
          const el = document.querySelector(sel);
          if (el) el.click();
        };

          await pick('clip');
          await new Promise(r => setTimeout(r, 400));
          await pick('clip');
          await new Promise(r => setTimeout(r, 1000));
          const btn = [...document.querySelectorAll('button')].find(b => b.textContent === '开始合并');
          if (btn) btn.click();
          await new Promise(r => setTimeout(r, 1400));
        })()
        """,
    ),
    (
        # 样式页：选中圆角预设，再点"精确预览"（mock 的 style.render 不回 PNG，
        # 图出不来也不影响截图——这里只看控件与布局，不等图）
        "styles",
        "#/styles",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 900));
          const sel = document.querySelector('#styles-preset-select');
          if (sel) {
            sel.value = 'rounded-default';
            sel.dispatchEvent(new Event('change', {bubbles: true}));
          }
          await new Promise(r => setTimeout(r, 600));
          const btn = document.querySelector('#styles-exact-preview');
          if (btn) btn.click();
          await new Promise(r => setTimeout(r, 400));
        })()
        """,
    ),
    # ---- Phase 3 验收场景（docs/plan-subtitle-style-ui.md L285-L290）----
    # 1440x900 与 1100x720 是两套窗口尺寸，脚本一次只开一个窗口，
    # 所以这两组要用 --width/--height 分两次跑（见 plan L291-L300 的命令）。
    (
        # 场景 1：全局作用域 · 1440 · ark
        "styles-global-1440",
        "#/styles",
        """
        (async () => { await new Promise(r => setTimeout(r, 900)); })()
        """,
    ),
    (
        # 场景 2：全局作用域 · 1100 · ark（两栏，不许出横向滚动条）
        "styles-global-1100",
        "#/styles",
        """
        (async () => { await new Promise(r => setTimeout(r, 900)); })()
        """,
    ),
    (
        # 场景 3：项目作用域 · 1440 · ark（必须出现"继承全局"卡片）
        "styles-project-1440",
        "#/styles?project_id=p_demo_1",
        """
        (async () => { await new Promise(r => setTimeout(r, 900)); })()
        """,
    ),
    (
        # 场景 4：项目作用域 · 1100 · ark
        "styles-project-1100",
        "#/styles?project_id=p_demo_1",
        """
        (async () => { await new Promise(r => setTimeout(r, 900)); })()
        """,
    ),
    (
        # 场景 5：圆角模式 · 1440 · ark，展开"高级设置"里的圆角分组：
        # 只读分组标题与展开态，主/副标题分组必须是收起的
        "styles-rounded-1440",
        "#/styles",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 900));
          const mode = document.querySelector('select[data-field="mode"]');
          if (mode) {
            mode.value = 'rounded';
            mode.dispatchEvent(new Event('change', {bubbles: true}));
          }
          await new Promise(r => setTimeout(r, 600));
          const box = document.querySelector('details.styles__advanced[data-advanced="rounded"]');
          if (box) {
            box.open = true;
            box.dispatchEvent(new Event('toggle', {bubbles: true}));
          }
          await new Promise(r => setTimeout(r, 500));
        })()
        """,
    ),
    (
        # 场景 6：全局作用域 · 1440 · 浅色皮肤（皮肤由 SHOT_SKINS 覆盖）
        "styles-global-1440-exhibition",
        "#/styles",
        """
        (async () => { await new Promise(r => setTimeout(r, 900)); })()
        """,
    ),
    (
        "subtitles-qc",
        "#/subtitles?project=p_demo_1",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 500));
          // 行选中挂在 mousedown 上（为了支持 shift 连选），element.click() 只发
          // click 事件，不会触发行选中——这里必须显式派发 mousedown。
          const row = document.querySelectorAll('.sub-row')[1];
          if (row) row.dispatchEvent(new MouseEvent('mousedown', {bubbles: true}));
          await new Promise(r => setTimeout(r, 200));
        })()
        """,
    ),
    (
        "subtitles-optimize",
        "#/subtitles?project=p_demo_1",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 500));
          const btn = [...document.querySelectorAll('.sub-toolbar button')]
            .find(b => b.textContent.trim() === 'AI 优化');
          if (btn) btn.click();
          await new Promise(r => setTimeout(r, 900));
        })()
        """,
    ),
    (
        "subtitles-translate",
        "#/subtitles?project=p_demo_1",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 500));
          const btn = [...document.querySelectorAll('.sub-toolbar button')]
            .find(b => b.textContent.trim() === 'AI 翻译');
          if (btn) btn.click();
          await new Promise(r => setTimeout(r, 700));
          // 顺手点「开始翻译」：空表单看不出双语版式和逐条译文长什么样
          const go = [...document.querySelectorAll('#sub-trans button')]
            .find(b => b.textContent.trim() === '开始翻译');
          if (go) go.click();
          await new Promise(r => setTimeout(r, 900));
        })()
        """,
    ),
    (
        "subtitles-export",
        "#/subtitles?project=p_demo_1",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 500));
          const btn = [...document.querySelectorAll('.sub-toolbar button')]
            .find(b => b.textContent.trim() === '导出');
          if (btn) btn.click();
          await new Promise(r => setTimeout(r, 600));
          // 勾上软字幕再导出：空表单看不出"软字幕不保留样式"这句提醒和结果行
          const mode = document.querySelector('#exp-mode');
          if (mode) {
            mode.value = 'soft';
            mode.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const go = [...document.querySelectorAll('#sub-export button')]
            .find(b => b.textContent.trim() === '开始导出');
          if (go) go.click();
          await new Promise(r => setTimeout(r, 900));
        })()
        """,
    ),
    ("summary", "#/summary", ""),
    (
        "summary-refine",
        "#/summary",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          // 换到三轮角色并把打磨要求填上：空表单看不出"版本＋改动说明"长什么样
          const role = document.querySelector('#sum-role');
          if (role) {
            const opt = [...role.options].find(o => /学术/.test(o.textContent));
            if (opt) {
              role.value = opt.value;
              role.dispatchEvent(new Event('change', {bubbles: true}));
            }
          }
          const box = document.querySelector('#sum-requirement');
          if (box) {
            const setter = Object.getOwnPropertyDescriptor(
              window.HTMLTextAreaElement.prototype, 'value').set;
            setter.call(box, '语气再口语一些，短版压到 200 字以内');
            box.dispatchEvent(new Event('input', {bubbles: true}));
          }
          await new Promise(r => setTimeout(r, 300));
        })()
        """,
    ),
    (
        "summary-collection",
        "#/summary",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 600));
          // 切到合集模式：点第二个 tab（单条视频 / 合集）
          const tabs = document.querySelectorAll('.sum-tab');
          if (tabs.length > 1) tabs[1].click();
          await new Promise(r => setTimeout(r, 900));
        })()
        """,
    ),
    (
        "publish",
        "#/summary",
        """
        (async () => {
          // 空态先看一眼（这一张就是"还没有草稿"的样子）
          await new Promise(r => setTimeout(r, 700));
        })()
        """,
    ),
    (
        "publish-draft",
        "#/summary",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 600));
          const gen = [...document.querySelectorAll('button')]
            .find(b => b.textContent.trim() === '从总结生成');
          if (gen) gen.click();
          await new Promise(r => setTimeout(r, 700));
          const save = [...document.querySelectorAll('button')]
            .find(b => b.textContent.trim() === '保存草稿');
          if (save) save.click();
          await new Promise(r => setTimeout(r, 700));
        })()
        """,
    ),
    (
        "publish-gates",
        "#/summary",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 600));
          const gen = [...document.querySelectorAll('button')]
            .find(b => b.textContent.trim() === '从总结生成');
          if (gen) gen.click();
          await new Promise(r => setTimeout(r, 900));
          // 不滚动：门禁卡就在一屏里（--height 1400）。滚了会把右栏草稿列表顶出画面，
          // 截出来左上角一大片空白，看着像页面坏了。
          await new Promise(r => setTimeout(r, 250));
        })()
        """,
    ),
    (
        "publish-records",
        "#/summary",
        """
        (async () => {
          // mock 里已经种了一条已发布、一条已撤回：记录卡一进页面就有内容
          await new Promise(r => setTimeout(r, 800));
        })()
        """,
    ),
    (
        "publish-ready",
        "#/summary",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 600));
          const gen = [...document.querySelectorAll('button')]
            .find(b => b.textContent.trim() === '从总结生成');
          if (gen) gen.click();
          await new Promise(r => setTimeout(r, 900));
          // 先存草稿：#pb-confirm 只在"库里已有这一版"时出现（发布读的是那一行）
          const save0 = [...document.querySelectorAll('button')]
            .find(b => b.textContent.trim() === '保存草稿');
          if (save0) save0.click();
          await new Promise(r => setTimeout(r, 900));
          // 勾上「我已阅读并确认」：这一张要拍出门禁三关全绿 + 发布按钮从灰变亮
          const box = document.querySelector('#pb-confirm');
          if (box && !box.checked) {
            box.checked = true;
            box.dispatchEvent(new Event('change', { bubbles: true }));
          }
          await new Promise(r => setTimeout(r, 700));
        })()
        """,
    ),
    (
        "publish-card",
        "#/summary",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const gen = [...document.querySelectorAll('button')]
            .find(b => b.textContent.trim() === '从总结生成');
          if (gen) gen.click();
          await new Promise(r => setTimeout(r, 800));
          const save = [...document.querySelectorAll('button')]
            .find(b => b.textContent.trim() === '保存草稿');
          if (save) save.click();
          await new Promise(r => setTimeout(r, 800));
          // 发布卡按 1:1 卡序排在正文卡后面，默认视口看不到，滚过去再拍
          const host = document.getElementById('publish-main');
          if (host) host.scrollIntoView({ block: 'start' });
          await new Promise(r => setTimeout(r, 500));
        })()
        """,
    ),
    (
        "publish-local-video",
        "#/summary?project=p_demo_3",
        """
        (async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 6000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          const sumSel = await waitFor(
            () => document.querySelector('#sum-project option[value="p_demo_3"]')
              ? document.getElementById('sum-project')
              : null
          );
          if (!sumSel) throw new Error('总结页项目下拉没有 p_demo_3');
          sumSel.value = 'p_demo_3';
          sumSel.dispatchEvent(new Event('change', { bubbles: true }));
          const pbSel = await waitFor(
            () => {
              const el = document.getElementById('pb-project');
              return el && el.value === 'p_demo_3' ? el : null;
            }
          );
          if (!pbSel) throw new Error('发布卡没有切到 p_demo_3');
          const gen = [...document.querySelectorAll('button')]
            .find(b => b.textContent.trim() === '从总结生成');
          if (!gen) throw new Error('找不到「从总结生成」按钮');
          gen.click();
          const input = await waitFor(() => document.getElementById('pb-video-input'));
          if (!input) throw new Error('未渲染集成视频输入栏 #pb-video-input');
          input.value = 'https://www.bilibili.com/video/BV1xx411c7mD';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          const probe = await waitFor(() => document.getElementById('pb-video-probe'));
          if (!probe) throw new Error('未渲染解析按钮 #pb-video-probe');
          probe.click();
          const metaOk = await waitFor(
            () => {
              const m = document.querySelector('#pb-video-meta.pb-video-meta--ok');
              return m && m.textContent.indexOf('已识别：BV1xx411c7mD') >= 0 ? m : null;
            }
          );
          if (!metaOk) throw new Error('#pb-video-meta 未出现解析成功回显');
          const focus = document.querySelector('.pb-card--edit') || document.querySelector('.pb-video-wrap') || document.getElementById('publish-main');
          if (focus) focus.scrollIntoView({ block: 'start' });
          await sleep(350);
        })()
        """,
    ),
    (
        "settings-glossary",
        "#/settings?section=subtitle",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 500));
          const box = document.querySelector('#settings-body textarea');
          if (box) box.scrollIntoView({ block: 'center' });
          await new Promise(r => setTimeout(r, 200));
        })()
        """,
    ),
    (
        "settings-llm",
        "#/settings?section=llm",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 400));
          // 「测试连接」在分区块底部。滚动容器不一定是 #settings-body（可能是 #view），
          // 所以不猜容器，直接把这个按钮滚进视野。
          const probe = [...document.querySelectorAll('#settings-body button')]
            .find(b => b.textContent.trim() === '测试连接');
          if (probe) probe.scrollIntoView({ block: 'center' });
          await new Promise(r => setTimeout(r, 200));
        })()
        """,
    ),
    (
        "settings-providers",
        "#/settings?section=llm",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 450));
          // 服务商卡片在分区最上面。滚动容器不统一（可能是 #view 或 #settings-body），
          // 所以不猜：直接滚到卡片本身。顺便把第二张切成当前，让「当前使用」标记落在
          // 非第一张上——截图要能看出这个状态，不然改了 active 也看不出来。
          const second = document.querySelectorAll('.provider-card')[1];
          if (second) {
            const btn = [...second.querySelectorAll('button')]
              .find(b => b.textContent.trim() === '设为当前');
            if (btn) btn.click();
          }
          await new Promise(r => setTimeout(r, 200));
          const card = document.querySelector('.provider-card');
          if (card) card.scrollIntoView({ block: 'start' });
          await new Promise(r => setTimeout(r, 250));
        })()
        """,
    ),
    (
        "settings-model-picker",
        "#/settings?section=llm",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 450));
          // 弹窗里的候选列表要能看见「已配的预勾上、没配的留空」，这才是这个功能的卖点。
          const card = document.querySelectorAll('.provider-card')[0];
          const btn = card && [...card.querySelectorAll('button')]
            .find(b => b.textContent.trim() === '获取可用模型');
          if (btn) btn.click();
          await new Promise(r => setTimeout(r, 600));
        })()
        """,
    ),
    (
        "settings-llm-adv",
        "#/settings?section=llm",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 450));
          // 折叠区默认收起（刻意的），截图要展开才看得到里面七个任务映射与三档分段
          const adv = document.querySelector('#settings-body details.adv');
          if (adv) {
            adv.open = true;
            adv.scrollIntoView({ block: 'start' });
          }
          await new Promise(r => setTimeout(r, 250));
        })()
        """,
    ),
    (
        "settings-about",
        "#/settings?section=about",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 500));
          // 点一下「导出诊断包」，让这一行有真实反馈（mock 回一个假路径）
          const btn = [...document.querySelectorAll('#settings-body button')]
            .find(b => b.textContent.trim() === '导出诊断包');
          if (btn) {
            btn.click();
            await new Promise(r => setTimeout(r, 400));
          }
        })()
        """,
    ),
    (
        "onboard",
        "#/onboard",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 600));
        })()
        """,
    ),
    ("settings", "#/settings", ""),
    # —— 任务中心：八格分类 + 前置类型标签 + 零计数可点 ——
    # 打开入口是状态条那颗按钮（#status-jobs），不是路由；列表靠 job.list 异步填，
    # 所以每段 action 都必须轮询等 .jobs-chips / .jobs-row 出现，不能只 sleep 一次。
    (
        "task-center",
        "#/library",
        """
        (async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 5000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          await sleep(400);
          const open = document.getElementById('status-jobs');
          if (open) open.click();
          await waitFor(() => document.querySelector('.jobs-chips'));
          await waitFor(() => document.querySelector('.jobs-row'));
          await sleep(250);
        })()
        """,
    ),
    (
        "task-center-transcribe",
        "#/library",
        """
        (async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 5000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          await sleep(400);
          const open = document.getElementById('status-jobs');
          if (open) open.click();
          await waitFor(() => document.querySelector('.jobs-chips'));
          await waitFor(() => document.querySelector('.jobs-row'));
          // 切到「转录」那一格：列表要重建成只剩 1 行，等它真变窄再拍
          const chip = document.querySelector('[data-job-category="transcribe"]');
          if (chip) chip.click();
          await waitFor(() => document.querySelectorAll('.jobs-list .jobs-row').length === 1);
          await sleep(250);
        })()
        """,
    ),
    (
        "task-center-empty",
        "#/library",
        """
        (async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 5000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          await sleep(400);
          const open = document.getElementById('status-jobs');
          if (open) open.click();
          await waitFor(() => document.querySelector('.jobs-chips'));
          await waitFor(() => document.querySelector('.jobs-row'));
          // 「总结」这一格计数为 0，但按钮照样可点（openJobsModal 从不设 disabled），
          // 点下去要看到空态文案——这张图就是给「零计数可点」留证据的
          const chip = document.querySelector('[data-job-category="summary"]');
          if (chip) chip.click();
          await waitFor(() => document.querySelector('.jobs-list .empty'));
          await sleep(250);
        })()
        """,
    ),
    # —— 任务中心自动化折叠栏三态 + 待合并态（Stage 3 / 任务中心折叠栏验收）——
    # 四张图都在 2 个皮肤 × 2 个视口下各拍一遍，落到 build/shots/task-list/<skin>-<WxH>/。
    # 每张图自己断言目标状态真的成立（抽屉收起/展开、分组数、待合并按钮），
    # 顺带量 1100 窄窗下整页与弹窗都无横向滚动；任何一条不成立直接抛错，不留假图。
    (
        "task-list-collapsed",
        "#/library",
        task_center_action(
            """
          const single = document.querySelector('[data-job-id="j_pipe_single"]');
          if (!single) fail('没有单集自动化父卡 j_pipe_single');
          const drawer = single.querySelector('.jobs-pipe__drawer');
          if (!drawer || !drawer.hidden) fail('默认收起态不成立：抽屉没有隐藏');
          const meta = single.querySelector('.jobs-pipe__meta');
          if (!meta || meta.textContent.indexOf('第 2/3 步') < 0) {
            fail('摘要副行文案不对：' + (meta && meta.textContent));
          }
          single.scrollIntoView({ block: 'start' });
          await sleep(250);
          assertNoHScroll('默认收起态');
            """
        ),
    ),
    (
        "task-list-single-expanded",
        "#/library",
        task_center_action(
            """
          const single = document.querySelector('[data-job-id="j_pipe_single"]');
          if (!single) fail('没有单集自动化父卡 j_pipe_single');
          const toggle = single.querySelector('.jobs-pipe__toggle');
          if (!toggle) fail('单集父卡没有展开按钮');
          toggle.click();
          const drawer = await waitFor(() => {
            const d = document.querySelector('[data-job-id="j_pipe_single"] .jobs-pipe__drawer');
            return d && !d.hidden && d.querySelectorAll('.jobs-pipe__step').length >= 3 ? d : null;
          });
          if (!drawer) fail('单集展开后没有渲染 3 个步骤');
          if (drawer.querySelectorAll('.card').length) fail('折叠抽屉里出现了 .card');
          single.scrollIntoView({ block: 'start' });
          await sleep(250);
          assertNoHScroll('单集展开态');
            """
        ),
    ),
    (
        "task-list-multi-expanded",
        "#/library",
        task_center_action(
            """
          const card = document.querySelector('[data-job-id="j_pipe_multi"]');
          if (!card) fail('没有多集自动化父卡 j_pipe_multi');
          const pill = card.querySelector('.jobs-row__head .pill:not(.jobs-row__type)');
          if (!pill || pill.textContent.trim() !== '部分完成') {
            fail('多集父卡没有「部分完成」徽章：' + (pill && pill.textContent));
          }
          card.querySelector('.jobs-pipe__toggle').click();
          const drawer = await waitFor(() => {
            const d = document.querySelector('[data-job-id="j_pipe_multi"] .jobs-pipe__drawer');
            return d && !d.hidden && d.querySelectorAll('.jobs-pipe__group').length >= 3 ? d : null;
          });
          if (!drawer) fail('多集展开后没有渲染至少 3 个分组');
          if (drawer.querySelectorAll('.card').length) fail('多集抽屉里出现了 .card');
          card.scrollIntoView({ block: 'start' });
          await sleep(250);
          assertNoHScroll('多集分组态');
            """
        ),
    ),
    (
        "task-list-waiting-merge",
        "#/library",
        task_center_action(
            """
          const card = document.querySelector('[data-job-id="j_pipe_merge"]');
          if (!card) fail('没有待合并自动化父卡 j_pipe_merge');
          const pill = card.querySelector('.jobs-row__head .pill:not(.jobs-row__type)');
          if (!pill || pill.textContent.trim() !== '待确认合并') {
            fail('待合并父卡徽章不对：' + (pill && pill.textContent));
          }
          card.querySelector('.jobs-pipe__toggle').click();
          const drawer = await waitFor(() => {
            const d = document.querySelector('[data-job-id="j_pipe_merge"] .jobs-pipe__drawer');
            if (!d || d.hidden) return null;
            const go = [...d.querySelectorAll('.jobs-pipe__step-action')]
              .some((b) => b.textContent.trim() === '去确认合并');
            return go ? d : null;
          });
          if (!drawer) fail('待合并抽屉里没有「去确认合并」按钮');
          card.scrollIntoView({ block: 'start' });
          await sleep(250);
          assertNoHScroll('待确认合并态');
            """
        ),
    ),
    # 新建任务页的「自定义处理模式」两张：编排面板展开态 + 待合并片段清单态。
    # 都在 2 个皮肤 × 2 个视口（1440x900 / 1100x720）下各拍一遍，落到 build/shots/newtask-modes/<skin>-<WxH>/。
    (
        "newtask-modes-steps",
        "#/newtask",
        """
        (async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 5000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          // 等页面真正就绪：下拉框有选项、配置按钮已解禁，否则点下去是空动作。
          const sel = await waitFor(
            () => {
              const el = document.getElementById('newtask-mode-select');
              return el && el.options.length > 1 ? el : null;
            }
          );
          if (!sel) throw new Error('处理模式下拉框一直没读到选项');
          const toggle = await waitFor(
            () => {
              const el = document.getElementById('newtask-mode-toggle');
              return el && !el.disabled ? el : null;
            }
          );
          if (!toggle) throw new Error('「配置模式」按钮一直没解禁');
          toggle.click();
          // 点过之后文案变成「收起配置」，以此确认面板真的展开了。
          await waitFor(() => toggle.textContent.trim() === '收起配置');
          const steps = await waitFor(
            () => {
              const rows = document.querySelectorAll('.nt-mode__step');
              return rows.length ? rows : null;
            }
          );
          if (!steps) throw new Error('编排面板没有渲染出任何模块行');
          if (!document.querySelector('.nt-pool__add')) {
            throw new Error('编排面板没有渲染出可添加模块的按钮');
          }
          await sleep(250);
        })()
        """,
    ),
    (
        "newtask-modes-merge",
        "#/newtask",
        """
        (async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 5000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          // 等处理模式选项加载完毕再切换为「合并片段并全套处理」（mock 已有待合并片段；切模式可让首步与摘要同步为合并模式）
          const sel = await waitFor(
            () => {
              const el = document.getElementById('newtask-mode-select');
              return el && el.options.length > 1 ? el : null;
            }
          );
          if (!sel) throw new Error('处理模式下拉框一直没读到选项');
          sel.value = 'merge_full';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          const summaryOk = await waitFor(
            () => {
              const s = document.getElementById('newtask-mode-summary');
              return s && s.textContent.trim().startsWith('执行顺序：1. 合并片段') ? s : null;
            }
          );
          if (!summaryOk) throw new Error('切到 merge_full 后步骤摘要未更新为「执行顺序：1. 合并片段…」');
          const rows = await waitFor(
            () => {
              const list = document.querySelectorAll('.nt-merge__row');
              return list.length >= 2 ? list : null;
            }
          );
          if (!rows) throw new Error('待合并片段清单渲染行数不足 2 条');
          await sleep(250);
        })()
        """,
    ),
    # ================= 字幕 AI 截图组（v0.4.0 阶段 3 · Wave 3B）=================
    # 8 张都落在 build/shots/subtitle-ai-v2/<skin>-<WxH>/（见 SHOT_DIRS）。
    # 每个动作都自带断言：选择器/面板没出来就抛错，不许静默截一张空白图交差。
    (
        # 服务商卡片：运行时档位切到「本地」，并展开该卡的高级折叠区（本地档提示要露出来）
        "settings-provider-local",
        "#/settings?section=llm",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 500));
          const card = document.querySelector('.provider-card');
          if (!card) throw new Error('没有找到第一张服务商卡片');
          const sel = [...card.querySelectorAll('select')]
            .find(s => [...s.options].some(o => o.value === 'local'));
          if (!sel) throw new Error('第一张服务商卡没有「运行时档位」下拉框');
          sel.value = 'local';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          const adv = card.querySelector('details.adv');
          if (adv) {
            adv.open = true;
            adv.dispatchEvent(new Event('toggle', { bubbles: true }));
          }
          await new Promise(r => setTimeout(r, 300));
          card.scrollIntoView({ block: 'start' });
          await new Promise(r => setTimeout(r, 250));
        })()
        """,
    ),
    (
        # 任务模型映射：展开「上下文与长素材」，把「智能断句（留空跟随字幕优化）」那一行滚进视野
        "settings-taskmap-split",
        "#/settings?section=llm",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 500));
          const advs = [...document.querySelectorAll('#settings-body details.adv')];
          const adv = advs.find(d => {
            const s = d.querySelector('summary');
            return s && s.textContent.indexOf('上下文与长素材') >= 0;
          });
          if (!adv) throw new Error('没有找到「上下文与长素材」折叠区');
          adv.open = true;
          adv.dispatchEvent(new Event('toggle', { bubbles: true }));
          await new Promise(r => setTimeout(r, 300));
          const row = [...adv.querySelectorAll('.taskmap__row')]
            .find(x => x.textContent.indexOf('智能断句（留空跟随字幕优化）') >= 0);
          if (!row) throw new Error('没有找到「智能断句（留空跟随字幕优化）」任务行');
          row.scrollIntoView({ block: 'center' });
          await new Promise(r => setTimeout(r, 250));
        })()
        """,
    ),
    (
        # 字幕设置：滚到底，字幕 AI 配置（断句上限 / 无词级时间戳）与「翻译 / 优化缓存」行都要在画面里
        "settings-subtitle-ai",
        "#/settings?section=subtitle",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 500));
          window.scrollTo(0, document.body.scrollHeight);
          await new Promise(r => setTimeout(r, 150));
          const rows = [...document.querySelectorAll('#settings-body .settings__row')];
          const last = rows[rows.length - 1];
          if (last) last.scrollIntoView({ block: 'center' });
          await new Promise(r => setTimeout(r, 250));
        })()
        """,
    ),
    (
        # 智能断句：无词级时间戳时先给跳过说明（断言 #sub-split 真的展开，不是空白）
        "subtitle-split-skip",
        "#/subtitles?project=p_demo_1",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const btn = [...document.querySelectorAll('.sub-toolbar button')]
            .find(b => b.textContent.trim() === '智能断句');
          if (!btn) throw new Error('工具栏没有「智能断句」按钮');
          btn.click();
          await new Promise(r => setTimeout(r, 800));
          const host = document.querySelector('#sub-split');
          if (!host || host.hidden) throw new Error('点击智能断句后 #sub-split 没有出现');
          if (host.querySelector('.callout--warn')) {
            // 跳过说明必须带「这次没改字幕」与「按字数估算重跑」的出口
            const text = host.textContent || '';
            if (text.indexOf('没有词级时间戳') < 0) {
              throw new Error('#sub-split 展开了但不是我预期的跳过说明：' + text.slice(0, 160));
            }
          }
        })()
        """,
    ),
    (
        # 智能断句：点「本次按字数估算切分并重跑」，等 mock 任务轮询完成，显示统计与样例
        "subtitle-split-result",
        "#/subtitles?project=p_demo_1",
        """
        (async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 3000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          await sleep(700);
          const btn = [...document.querySelectorAll('.sub-toolbar button')]
            .find(b => b.textContent.trim() === '智能断句');
          if (!btn) throw new Error('工具栏没有「智能断句」按钮');
          btn.click();
          await sleep(800);
          const estimate = await waitFor(() => {
            const b = [...document.querySelectorAll('#sub-split button')]
              .find(x => x.textContent.indexOf('本次按字数估算切分并重跑') >= 0);
            return b || null;
          }, 2500);
          if (!estimate) throw new Error('没有出现「本次按字数估算切分并重跑」按钮');
          estimate.click();
          await sleep(1200);
          const host = await waitFor(() => {
            const h = document.querySelector('#sub-split');
            if (!h || h.hidden) return null;
            const note = h.querySelector('#sub-split-note');
            return note && note.textContent.indexOf('→') >= 0 ? h : null;
          }, 3000);
          if (!host) throw new Error('估算重跑后 #sub-split 没有显示统计');
          if (!host.querySelector('.sub-opt__row')) {
            throw new Error('估算重跑后 #sub-split 没有显示样例行');
          }
        })()
        """,
    ),
    (
        # 翻译面板：展开「补充术语/背景」、填术语、勾反思精译，再滚到面板
        "subtitle-extra-reflect",
        "#/subtitles?project=p_demo_1",
        """
        (async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 3000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          await sleep(700);
          const btn = [...document.querySelectorAll('.sub-toolbar button')]
            .find(b => b.textContent.trim() === 'AI 翻译');
          if (!btn) throw new Error('工具栏没有「AI 翻译」按钮');
          btn.click();
          const host = await waitFor(() => {
            const h = document.getElementById('sub-trans');
            return h && !h.hidden && h.querySelector('#sub-trans-extra') ? h : null;
          }, 3000);
          if (!host) throw new Error('翻译面板没有渲染出 #sub-trans-extra');
          const details = host.querySelector('details.sub-opt__details');
          if (!details) throw new Error('翻译面板没有「补充术语/背景」折叠块');
          details.open = true;
          await sleep(150);
          const area = document.getElementById('sub-trans-extra');
          if (!area) throw new Error('没有找到 #sub-trans-extra');
          area.value = '术语：Transformer=变换器';
          area.dispatchEvent(new Event('input', { bubbles: true }));
          const reflect = document.getElementById('sub-trans-reflect');
          if (!reflect) throw new Error('没有找到 #sub-trans-reflect');
          if (!reflect.checked) {
            reflect.checked = true;
            reflect.dispatchEvent(new Event('change', { bubbles: true }));
          }
          await sleep(250);
          // 面板比 720 高的视口还高：滚到反思精译这一行，保证勾选状态和术语输入框同屏可见。
          const focusRow = reflect.closest('label') || reflect;
          focusRow.scrollIntoView({ block: 'center' });
          await sleep(300);
        })()
        """,
    ),
    (
        # 导出面板：勾「导出时去除行尾标点」，出片方式保持「只出字幕文件」（none）
        "subtitle-export-strip",
        "#/subtitles?project=p_demo_1",
        """
        (async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const waitFor = async (fn, ms) => {
            const end = Date.now() + (ms || 3000);
            while (Date.now() < end) {
              const v = fn();
              if (v) return v;
              await sleep(80);
            }
            return null;
          };
          await sleep(700);
          const btn = [...document.querySelectorAll('.sub-toolbar button')]
            .find(b => b.textContent.trim() === '导出');
          if (!btn) throw new Error('工具栏没有「导出」按钮');
          btn.click();
          const host = await waitFor(() => {
            const h = document.getElementById('sub-export');
            return h && !h.hidden && h.querySelector('#exp-strip-punct') ? h : null;
          }, 3000);
          if (!host) throw new Error('导出面板没有渲染出 #exp-strip-punct');
          const strip = document.getElementById('exp-strip-punct');
          strip.checked = true;
          strip.dispatchEvent(new Event('change', { bubbles: true }));
          const mode = document.getElementById('exp-mode');
          if (mode) {
            mode.value = 'none';
            mode.dispatchEvent(new Event('change', { bubbles: true }));
          }
          await sleep(250);
          host.scrollIntoView({ block: 'center' });
          await sleep(300);
        })()
        """,
    ),
    (
        # AI 优化：等 mock 优化任务完成，回填 warnings，断言黄色软告警条真的出现
        "subtitle-thinking-warning",
        "#/subtitles?project=p_demo_1",
        """
        (async () => {
          await new Promise(r => setTimeout(r, 700));
          const btn = [...document.querySelectorAll('.sub-toolbar button')]
            .find(b => b.textContent.trim() === 'AI 优化');
          if (!btn) throw new Error('工具栏没有「AI 优化」按钮');
          btn.click();
          await new Promise(r => setTimeout(r, 1500));
          const notice = document.querySelector('#sub-notice .callout--warn');
          if (!notice) throw new Error('AI 优化完成后 #sub-notice 没有出现 .callout--warn 软告警条');
          const text = notice.textContent || '';
          if (text.indexOf('思考') < 0) {
            throw new Error('黄色提示不是思考 token 告警：' + text.slice(0, 160));
          }
          notice.scrollIntoView({ block: 'center' });
          await new Promise(r => setTimeout(r, 250));
        })()
        """,
    ),
]


def find_chrome() -> str:
    for path in CHROME_CANDIDATES:
        if Path(path).is_file():
            return path
    raise SystemExit("没有找到 Chrome / Edge，无法截图")


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class Cdp:
    def __init__(self, sock) -> None:
        self.ws = sock
        self.mid = 0

    async def cmd(self, method: str, **params):
        self.mid += 1
        ident = self.mid
        await self.ws.send(json.dumps({"id": ident, "method": method, "params": params}))
        while True:
            message = json.loads(await self.ws.recv())
            if message.get("id") == ident:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message.get("result", {})

    async def js(self, expression: str):
        result = await self.cmd(
            "Runtime.evaluate",
            expression=expression,
            awaitPromise=True,
            returnByValue=True,
        )
        # 页面里抛出来的异常不进 message["error"]，而是躺在 exceptionDetails 里；
        # 只取 value 的话会静默返回 None，截图脚本里的断言就退化成摆设。
        details = result.get("exceptionDetails")
        if details:
            exc = details.get("exception") or {}
            raise RuntimeError(
                "页面脚本抛错：" + (exc.get("description") or details.get("text") or "")
            )
        return result.get("result", {}).get("value")


def new_tab(port: int, url: str) -> dict:
    """开一个新的页面 target。

    为什么每张图都新开 tab：同一个文档只换 hash 或只换查询串时，Page.navigate
    在 headless 下不保证重新加载，五张截图会全变成第一张（实测踩过两次）。
    新 target 是唯一可靠的"重新开始"。
    """
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/json/new?{urllib.parse.quote(url, safe=':/?&=#')}",
        method="PUT",
    )
    with urllib.request.urlopen(request, timeout=10) as resp:
        return json.loads(resp.read())


def close_tab(port: int, target_id: str) -> None:
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{port}/json/close/{target_id}", timeout=5).read()
    except Exception:
        pass


async def shoot_one(
    sock_url: str,
    skin: str,
    route: str,
    action: str,
    target: Path,
    width: int,
    height: int,
) -> None:
    async with websockets.connect(sock_url, max_size=48 * 1024 * 1024) as sock:
        cdp = Cdp(sock)
        await cdp.cmd("Runtime.enable")
        await cdp.cmd("Page.enable")
        # --window-size 在 headless 下含窗口边框（实测 1440x900 只出 1424x805 的图），
        # 验收清单要的是视口像素，所以用 CDP 把视口钉成精确值。
        await cdp.cmd(
            "Emulation.setDeviceMetricsOverride",
            width=width,
            height=height,
            deviceScaleFactor=1,
            mobile=False,
        )
        # 界面是异步 boot 的：先等 router 与首个 .page 都出现，再动像素。
        await cdp.js(
            """
            (async () => {
              for (let i = 0; i < 80; i++) {
                if (window.WB && window.WB.router && document.querySelector('.page')) return true;
                await new Promise(r => setTimeout(r, 100));
              }
              return false;
            })()
            """
        )
        # 皮肤只落在 <html data-skin>（app.js 的 applySkin 就这一件事），
        # 而 `#skin=` 会和路由抢 hash，所以直接改属性。
        # 走应用自己的换肤函数：直接改属性会让右上角的皮肤切换器停在旧状态，
        # 截图就会出现「浅色页面 + 高亮的深色按钮」这种自相矛盾的证据。
        await cdp.js(
            f"(window.WB && WB.applySkin) ? WB.applySkin('{skin}', false)"
            f" : document.documentElement.setAttribute('data-skin', '{skin}')"
        )
        if route:
            # 走 router.go 而不是只写 hash：hash 已存在时宿主可能不派发 hashchange，
            # 截图就会停在上一页（真 app 里表现为"点了没反应"）。
            name, _, query = route.lstrip("#/").partition("?")
            params = "{}"
            if query:
                pairs = []
                for pair in query.split("&"):
                    if not pair:
                        continue
                    key, _, value = pair.partition("=")
                    pairs.append(json.dumps(key.strip()) + ": " + json.dumps(value))
                params = "{" + ", ".join(pairs) + "}"
            await cdp.js(f"window.WB.router.go({json.dumps(name)}, {params})")
            await asyncio.sleep(0.8)
        if action:
            await cdp.js(action)
            await asyncio.sleep(0.6)
        await asyncio.sleep(0.4)
        payload = await cdp.cmd("Page.captureScreenshot", format="png")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(base64.b64decode(payload["data"]))


async def run(
    skin: str, out_dir: Path, width: int, height: int, only: list[str] | None = None
) -> list[Path]:
    chrome = find_chrome()
    port = free_port()
    profile = Path(PROJ / "build" / f"cdp-wb-{port}")
    profile.mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen(
        [
            chrome,
            "--headless=new",
            f"--remote-debugging-port={port}",
            f"--user-data-dir={profile}",
            f"--window-size={width},{height}",
            "--force-device-scale-factor=1",
            "--hide-scrollbars",
            "--no-first-run",
            "--no-default-browser-check",
            "--allow-file-access-from-files",
            "about:blank",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(80):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1).read()
                break
            except Exception:
                time.sleep(0.25)
        else:
            raise SystemExit("Chrome 没能起来")

        written: list[Path] = []
        for name, route, action in SHOTS:
            if only and name not in only:
                continue
            tab = new_tab(port, INDEX.as_uri() + "?mock=1" + route)
            try:
                await asyncio.sleep(0.5)
                shot_skin = SHOT_SKINS.get(name, skin)
                # 要按皮肤 × 视口分目录的那几张（SHOT_DIRS）落到 <out>/<父目录>/<skin>-<WxH>/，
                # 其余保持原来的平铺位置不动——老图路径不许变，验收清单按老路径登记过。
                if name in SHOT_DIRS:
                    name_dir = out_dir / SHOT_DIRS[name] / f"{shot_skin}-{width}x{height}"
                else:
                    name_dir = out_dir
                if name.startswith(BARE_NAME_PREFIXES):
                    target = name_dir / f"{name}.png"
                else:
                    target = name_dir / f"{shot_skin}-{name}.png"
                await shoot_one(
                    tab["webSocketDebuggerUrl"],
                    shot_skin,
                    route,
                    action,
                    target,
                    width,
                    height,
                )
                written.append(target)
                print(f"[shot] {target.relative_to(PROJ)}")
            finally:
                close_tab(port, tab.get("id", ""))
        return written
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="VideoWorkbench 界面截图")
    parser.add_argument("--skin", default="ark", choices=["ark", "exhibition"])
    parser.add_argument("--out", default="build/shots")
    parser.add_argument("--width", type=int, default=1360)
    parser.add_argument("--height", type=int, default=860)
    parser.add_argument(
        "--only",
        default="",
        help="只拍这几张（逗号分隔的 SHOT 名），排查单页时省时间",
    )
    args = parser.parse_args(argv)
    out_dir = Path(args.out)
    if not out_dir.is_absolute():
        out_dir = PROJ / out_dir
    only = [x.strip() for x in args.only.split(",") if x.strip()]
    files = asyncio.run(run(args.skin, out_dir, args.width, args.height, only))
    print(f"共 {len(files)} 张")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
