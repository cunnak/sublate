/**
 * 前端骨架验收（任务清单 P0-04 / P0-06）。
 *
 * 为什么用 jsdom 而不是"打开看一眼"：
 *   「六个页面都能渲染」这件事有 6 条路径，人眼每次只验 1 条，还容易漏。
 *   这里把六条路径全跑一遍，并且**收集 JS 错误**——页面白屏之前通常先在控制台
 *   报一条 TypeError，能报出来的错就不该留到用户那里。
 *
 * 跑法：node tests/wb/frontend_test.js（或 npm run test:wb）
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM, VirtualConsole } = require("jsdom");

const WEB = path.resolve(__dirname, "..", "..", "video_workbench", "web");
const INDEX = path.join(WEB, "index.html");

// 每个路由的标题，与 js/pages/*.js 里的 router.define 对齐
const ROUTES = [
  ["library", "素材库"],
  ["newtask", "新建任务"],
  ["clipper", "切片台"],
  ["merge", "合并"],
  ["publish", "发布"],
  ["subtitles", "字幕"],
  ["light", "轻量总结"],
  ["settings", "设置"]
];

const problems = [];
const results = [];

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      results.push(`  ok   ${name}`);
    })
    .catch((err) => {
      problems.push(`${name}: ${err && err.message ? err.message : err}`);
      results.push(`  FAIL ${name}`);
    });
}

function tick(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms || 30));
}

/**
 * 等到 predicate 成立（默认最多 30 次 × 100ms）。
 * 发布区要先等总结页两轮 rpc、再等它自己的三轮，固定 tick 在慢机器上会假红。
 */
async function until(predicate, label, tries) {
  const limit = tries || 30;
  for (let i = 0; i < limit; i += 1) {
    if (predicate()) return true;
    // eslint-disable-next-line no-await-in-loop
    await tick(100);
  }
  assert.ok(false, `等不到：${label || "条件"}`);
  return false;
}

async function main() {
  assert.ok(fs.existsSync(INDEX), `找不到 ${INDEX}`);

  const virtualConsole = new VirtualConsole();
  const notes = [];
  virtualConsole.on("jsdomError", (err) => {
    const message = String(err && err.message ? err.message : err);
    // jsdom 默认不带 canvas 实现，getContext() 会抛 "Not implemented"。
    // 这是测试环境缺件、不是应用缺陷：波形组件在拿不到上下文时会降级成空白画布
    // （见 js/components/waveform.js 的 degraded 分支），而字幕列表/跳转/质检照常。
    if (message.indexOf("Not implemented: HTMLCanvasElement") >= 0) {
      if (notes.indexOf("canvas") < 0) notes.push("canvas");
      return;
    }
    // jsdom 也没有媒体实现：<video>.load()/play()/pause() 都是 "Not implemented"。
    // 这不是应用缺陷——切片台只依赖"能挂载、能 seek、能报进度"，那些在 jsdom 里
    // 本来就跑不了；真实播放靠桌面窗口验收（scripts/accept_p3_clips.py 里断言 DOM 与
    // 数据流，播放本身由样张与手工验收覆盖）。
    if (message.indexOf("Not implemented: HTMLMediaElement") >= 0) {
      if (notes.indexOf("media") < 0) notes.push("media");
      return;
    }
    problems.push(`jsdomError: ${message}`);
  });
  virtualConsole.on("error", (msg) => problems.push(`console.error: ${msg}`));
  virtualConsole.on("warn", () => {}); // rpc 的 warn 是设计内的，不算噪声

  // `?mock=1`：没有 pywebview 时用 mock.js 顶上（见 js/rpc.js 头注）
  const url = "file://" + INDEX.replace(/\\/g, "/") + "?mock=1";
  const dom = new JSDOM(fs.readFileSync(INDEX, "utf8"), {
    url,
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
    virtualConsole
  });

  const { window } = dom;
  window.addEventListener("error", (event) => {
    problems.push(`window.onerror: ${event.message}`);
  });
  window.addEventListener("unhandledrejection", (event) => {
    problems.push(`unhandledrejection: ${event.reason && event.reason.message}`);
  });

  await new Promise((resolve) => window.addEventListener("load", resolve, { once: true }));
  await tick(80); // 等 boot() 里的第一轮渲染落定

  const $ = (sel) => window.document.querySelector(sel);
  const WB = window.WB;

  await check("脚本装载完成（WB 命名空间齐备）", () => {
    assert.ok(WB, "window.WB 不存在：app.js 没跑起来");
    for (const key of ["rpc", "raw", "router", "ui", "mock", "pages", "applySkin"]) {
      assert.ok(WB[key], `WB.${key} 缺失`);
    }
    assert.ok(WB.isMock(), "没进 mock 模式：mock=1 的检测逻辑失效了");
  });

  await check("左栏渲染出 7 个主入口与底部固定设置且顺序稳定", () => {
    const items = [...window.document.querySelectorAll("#rail-nav .rail__item, #rail-nav button, #rail-nav a")];
    assert.strictEqual(items.length, 7, `左栏主区条目 ${items.length} 个，应为 7`);
    // 顺序也是契约：用户靠肌肉记忆点左栏，插一个入口不该把别的挤走。
    // 「发布」2026-11-02 并进总结页：路由还在（nav:false，兼容老链接），入口不再有。
    // 「字幕」2026-11-07 升成一级入口（plan-subtitles-entry §2 决策 1）：不必再从素材库点进。
    // 「设置」2026-11-30 去重：只保留左下角 `.rail__foot` 固定入口（settings.js nav:false）。
    const labels = items.map((item) => item.textContent.trim().replace(/\s+/g, ""));
    const order = ["新建任务", "素材库", "字幕", "总结", "轻量总结", "切片台", "合并"];
    order.forEach((name, index) => {
      assert.ok(labels[index] && labels[index].indexOf(name) >= 0,
        `第 ${index + 1} 个入口应该是「${name}」，实际是「${labels[index]}」`);
    });
    const footSettings = window.document.querySelector('.rail__foot [data-route="settings"]');
    assert.ok(footSettings && footSettings.textContent.indexOf("设置") >= 0, "左栏底部缺少固定「设置」入口");
  });

  await check("默认落在素材库，标题与面包屑一致", () => {
    assert.strictEqual(WB.router.current().route, "library");
    assert.strictEqual($("#page-title").textContent.trim(), "素材库");
    assert.ok($("#page-crumb").textContent.trim().length > 0, "面包屑是空的");
  });

  await check("演示模式也把状态条填上（版本/依赖不再是占位符）", async () => {
    await tick(200);
    const ver = window.document.getElementById("status-version").textContent;
    const deps = window.document.getElementById("status-deps").textContent;
    assert.ok(/^v\d/.test(ver), "版本号还是占位符：" + ver);
    assert.notStrictEqual(deps, "依赖检查中…", "依赖状态没刷新（app.bootstrap 没跑）");
  });

  await check("素材库用 mock 数据渲染出列表", () => {
    const view = $("#view");
    assert.ok(view.innerHTML.length > 200, "视图几乎是空的");
    const rows = view.querySelectorAll("tbody tr, .card, .row");
    assert.ok(rows.length >= 1, "列表一条都没渲染出来");
  });

  await check("素材库：点合集只显示合集内素材，点全部项目恢复", async () => {
    WB.router.go("library");
    await tick(300);
    const groups = [...window.document.querySelectorAll(".lib-tree__group")];
    const group = groups.find((node) => node.getAttribute("data-collection"));
    assert.ok(group, "mock 素材库里没有合集组");
    const title = group.getAttribute("data-collection");
    group.click();
    await until(
      () => WB.pages.library.state.collection === title && !WB.pages.library.state.loading,
      "点合集组后进入来源筛选"
    );
    const scopedRows = window.document.querySelectorAll(".lib-row");
    assert.strictEqual(scopedRows.length, 3, "mock 合集应有 3 条素材，实际 " + scopedRows.length);
    const all = [...window.document.querySelectorAll(".tree__row")]
      .find((node) => (node.textContent || "").indexOf("全部项目") >= 0);
    assert.ok(all, "没有「全部项目」入口");
    all.click();
    await until(
      () => WB.pages.library.state.collection === "" && !WB.pages.library.state.loading,
      "点全部项目后清空来源"
    );
    assert.ok(window.document.querySelectorAll(".lib-row").length >= 4, "清来源后没有恢复全部素材");
  });

  // ---------------------------------------------------------------- 源语言

  // 以前点转录按钮直接发 RPC，源语言只能靠自动探测——探测只看开头一段，
  // 中英混排或开头没说话的素材经常判错，用户既改不了也看不出来。

  // Promise 挂死时 await 会一直等下去，整个测试变成"卡住"而不是"失败"，
  // 所以所有等待都套一层超时——超时就是可读的失败信息。
  function within(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error(label + " 超过 " + ms + "ms 没结果：Promise 悬着")), ms);
      })
    ]);
  }

  function langModal() {
    return window.document.querySelector(".langpick");
  }

  function langBtn(label) {
    return [...window.document.querySelectorAll(".modal__foot button")]
      .find((b) => b.textContent.trim() === label);
  }

  async function openLangPick() {
    // 转录/字幕/移除这些按钮在详情卡里，列表行上只有标题和状态，
    // 所以要先把项目选中（路由参数 project）才看得到。
    WB.router.go("library", { project: "p_demo_1" });
    await tick(500);
    // mock 里的项目都转过，所以这里是「重新转录」；两条按钮走同一段逻辑，
    // 文案只差在标题和确认键上。
    const all = [...window.document.querySelectorAll("#view button")].map((b) => b.textContent.trim());
    const btn = [...window.document.querySelectorAll("#view button")]
      .find((b) => ["开始转录", "重新转录"].indexOf(b.textContent.trim()) >= 0);
    assert.ok(btn, "素材库里没有任何转录入口：" + all.join(" | "));
    btn.click();
    await tick(150);
    assert.ok(langModal(), "点了转录按钮没弹源语言选择");
    return btn;
  }

  await check("ui.pick：选中、取消、ESC 三条路都一定给结果", async () => {
    const one = [{ code: "", label: "自动检测" }];

    const escP = WB.ui.pick({ title: "选语言", options: one });
    await tick(40);
    assert.ok(langModal(), "弹窗没开");
    window.document.body.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    assert.strictEqual(await within(escP, 1200, "ESC 关闭"), null,
      "ESC 关掉时调用方拿不到结果，用户看到的就是「点了没反应」");

    const cancelP = WB.ui.pick({ title: "选语言", options: one });
    await tick(40);
    langBtn("取消").click();
    assert.strictEqual(await within(cancelP, 1200, "取消关闭"), null);

    const pickP = WB.ui.pick({ title: "选语言", options: [{ code: "zh", label: "中文" }] });
    await tick(40);
    langModal().querySelector(".langpick__item input").click();
    await tick(20);
    langBtn("确定").click();
    assert.strictEqual(await within(pickP, 1200, "选中后确认"), "zh", "选中的值要原样交回");
  });

  await check("转录前先弹源语言选择：不预选、确认灰着、取消不发请求", async () => {
    const before = (await WB.rpc("job.list", {}, { silent: true })).length;
    await openLangPick();

    const items = [...langModal().querySelectorAll(".langpick__item")];
    assert.ok(items.length >= 8, "常用语言没渲染全：" + items.length);
    assert.ok(items[0].textContent.indexOf("自动检测") >= 0, "自动检测要保留，排在第一位");
    assert.strictEqual(items[0].querySelector("input").checked, false, "不该预选任何一项");

    const confirm = langBtn("重新转录") || langBtn("开始转录");
    assert.ok(confirm, "弹窗上没有确认键");
    assert.strictEqual(confirm.disabled, true, "没选就点得动，等于让用户空手提交");

    langBtn("取消").click();
    await tick(120);
    assert.ok(!langModal(), "取消没关掉弹窗");
    const after = (await WB.rpc("job.list", {}, { silent: true })).length;
    assert.strictEqual(after, before, "取消之后还是把任务发出去了");
  });

  await check("选了中文再确认：language=zh 真的传到 transcribe.start", async () => {
    const before = (await WB.rpc("job.list", {}, { silent: true })).length;
    await openLangPick();

    const zh = [...langModal().querySelectorAll(".langpick__item")]
      .find((el) => el.textContent.indexOf("中文") >= 0);
    assert.ok(zh, "常用组里没有中文");
    zh.querySelector("input").click();
    await tick(30);

    const confirm = langBtn("重新转录") || langBtn("开始转录");
    assert.strictEqual(confirm.disabled, false, "选了之后确认键还是灰的");
    confirm.click();
    await tick(250);

    const jobs = await WB.rpc("job.list", {}, { silent: true });
    assert.strictEqual(jobs.length, before + 1, "没提交转录任务");
    assert.strictEqual(jobs[0].project_id, "p_demo_1", "任务挂错了项目");
    assert.strictEqual(jobs[0].language, "zh", "用户选的语言没传下去");

    // 这条 queued 任务留着会污染后面「状态条只数 running/queued」的断言。
    await WB.rpc("job.cancel", { id: jobs[0].id }, { silent: true });
  });

  await check("按 ESC 关掉弹窗 = 放弃，不发请求（以前 Promise 会一直悬着）", async () => {
    const before = (await WB.rpc("job.list", {}, { silent: true })).length;
    await openLangPick();

    window.document.body.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    await tick(150);

    assert.ok(!langModal(), "ESC 没关掉弹窗");
    const after = (await WB.rpc("job.list", {}, { silent: true })).length;
    assert.strictEqual(after, before, "ESC 取消之后还是把任务发出去了");
  });

  for (const [route, title] of ROUTES) {
    // eslint-disable-next-line no-await-in-loop
    await check(`切到 ${route} 能渲染且标题正确`, async () => {
      WB.router.go(route);
      await tick(60);
      assert.strictEqual(WB.router.current().route, route);
      assert.strictEqual($("#page-title").textContent.trim(), title);
      assert.ok($("#view").innerHTML.length > 120, `${route} 页渲染内容过少`);
      assert.ok(!$("#view").classList.contains("view--error"), `${route} 落到了错误态`);
    });
  }

  await check("字幕编辑器：带项目进页面会渲染出段落与波形画布", async () => {
    WB.router.go("subtitles", { project: "p_demo_1" });
    await tick(120);
    const view = $("#view");
    assert.ok(view.querySelector("canvas"), "没有波形画布");
    const rows = view.querySelectorAll(".sub-row");
    assert.ok(rows.length >= 1, "一段都没渲染出来");
    assert.ok(rows.length <= 30, `虚拟列表渲染了 ${rows.length} 行，说明没做窗口化`);
    assert.ok(view.innerHTML.indexOf("strangers") >= 0, "段落文本没进 DOM");
  });

  await check("字幕编辑器：1000 段时只渲染视口内的行（虚拟滚动）", async () => {
    const page = WB.pages.subtitles;
    const before = page.state.segments;
    page.state.segments = [];
    for (let i = 0; i < 1000; i += 1) {
      page.state.segments.push({ id: "big" + i, start_ms: i * 1000, end_ms: i * 1000 + 900,
                                 text: "第 " + i + " 句", words: [] });
    }
    page.state.qc = {};
    // 直接调渲染：和滚动时走的是同一条路径
    const internals = page._internals;
    assert.strictEqual(internals.rowHeight > 0, true, "行高未定义");
    const view = $("#view");
    WB.router.go("subtitles", { project: "p_demo_1" });
    await tick(120);
    const rows = view.querySelectorAll(".sub-row");
    assert.ok(rows.length <= 40, `1000 段渲染了 ${rows.length} 行，窗口化失效`);
    page.state.segments = before;
  });

  await check("质检汇总按段聚合：一个段能挂多条问题", () => {
    const fn = WB.pages.subtitles._internals.indexQc;
    const out = fn([
      { kind: "empty", level: "error", segment_ids: ["a"], message: "空" },
      { kind: "overlap", level: "error", segment_ids: ["a", "b"], message: "重叠" }
    ]);
    assert.strictEqual(out.map.a.length, 2, "a 段应挂 2 条");
    assert.strictEqual(out.map.b.length, 1, "b 段应挂 1 条");
    assert.strictEqual(out.issues, 2);
  });

  await check("双击编辑→Enter 提交→撤销→重做，文本能来回", async () => {
    WB.router.go("subtitles", { project: "p_demo_1" });
    await tick(150);
    const first = window.document.querySelectorAll(".sub-row")[0];
    assert.ok(first, "一行都没有");
    const original = first.querySelector(".sub-row__text").textContent;

    first.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
    await tick(30);
    const input = window.document.querySelector(".sub-row__input");
    assert.ok(input, "双击没进入编辑态");
    input.value = "改过的第一句";
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick(200);
    assert.ok($("#view").textContent.indexOf("改过的第一句") >= 0, "编辑没写回列表");

    const buttons = Array.from(window.document.querySelectorAll("#view button"));
    const findBtn = (label) => buttons.find((b) => b.textContent.trim() === label);
    const undoBtn = findBtn("撤销");
    const redoBtn = findBtn("重做");
    assert.ok(undoBtn && redoBtn, "工具栏上没有撤销/重做");
    assert.strictEqual(undoBtn.disabled, false, "改完之后撤销按钮还是灰的");

    undoBtn.click();
    await tick(250);
    assert.ok($("#view").textContent.indexOf("改过的第一句") < 0, "撤销没生效");
    assert.ok($("#view").textContent.indexOf(original) >= 0, "撤销后没回到原文");

    redoBtn.click();
    await tick(250);
    assert.ok($("#view").textContent.indexOf("改过的第一句") >= 0, "重做没生效");
  });

  await check("质检徽标：长句标黄、负时长标红（规则与后端一致）", async () => {
    const before = await WB.rpc("subtitle.get", { project_id: "p_demo_1" });
    const probe = [
      { id: "q1", start_ms: 0, end_ms: 3000, text: "正常的句子", words: [] },
      { id: "q2", start_ms: 3000, end_ms: 6000, text: "x".repeat(60), words: [] },
      { id: "q3", start_ms: 6000, end_ms: 5000, text: "倒着走", words: [] }
    ];
    const saved = await WB.rpc("subtitle.save", { project_id: "p_demo_1", segments: probe });
    assert.strictEqual(saved.qc.length, 2, `质检条数 ${saved.qc.length}，应为 2`);
    assert.strictEqual(saved.qc[0].level, "warn", "长句应是 warn");
    assert.strictEqual(saved.qc[1].kind, "negative", "倒序段应报 negative");
    assert.strictEqual(saved.qc[1].level, "error", "负时长必须是 error");

    WB.router.go("subtitles", { project: "p_demo_1" });
    await tick(200);
    const rows = window.document.querySelectorAll(".sub-row");
    assert.strictEqual(rows.length, 3, `渲染了 ${rows.length} 行`);
    assert.ok(rows[1].classList.contains("is-warn"), "长句那行没标黄");
    assert.ok(rows[2].classList.contains("is-error"), "负时长那行没标红");

    // 复位，后面的用例还要用这份演示数据
    await WB.rpc("subtitle.save", { project_id: "p_demo_1", segments: before.segments });
  });

  // ---- 字幕页一级入口（plan-subtitles-entry §5.5）----

  await check("字幕一级入口：无参数进入自动选默认项目", async () => {
    WB.router.go("subtitles");
    await until(() => {
      const params = WB.router.current().params || {};
      return params.project === "p_demo_1";
    }, "无参数进入后默认项目落位（应为第一个有字幕的项目）");
    await tick(200);
    const select = window.document.getElementById("sub-project-select");
    assert.ok(select, "字幕页没有项目下拉（#sub-project-select 缺失）");
    assert.strictEqual(select.value, "p_demo_1", "项目下拉没选中 p_demo_1");
    // 不钉第一行原文：前序编辑用例会改 p_demo_1 第一行，这里只验"行真的渲染出来了"
    assert.ok(window.document.querySelectorAll(".sub-row").length > 0,
      "行列表没渲染出 p_demo_1 的字幕行");
  });

  await check("项目条切换项目用 replace：地址更新但历史不增长", async () => {
    WB.router.go("subtitles", { project: "p_demo_1" });
    await until(() => (WB.router.current().params || {}).project === "p_demo_1", "进入 p_demo_1");
    await tick(150);
    const before = window.history.length;
    const select = window.document.getElementById("sub-project-select");
    assert.ok(select, "没有项目下拉");
    select.value = "p_demo_2";
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => (WB.router.current().params || {}).project === "p_demo_2", "切换到 p_demo_2");
    await tick(150);
    assert.ok(window.location.hash.indexOf("project=p_demo_2") >= 0,
      "hash 没带上 project=p_demo_2");
    assert.strictEqual(window.history.length, before,
      "项目切换不该产生历史条目（后退应回进入字幕页之前的页面）");
  });

  await check("切换项目会先保存旧项目的未保存草稿", async () => {
    const before = await WB.rpc("subtitle.get", { project_id: "p_demo_1" });
    WB.router.go("subtitles", { project: "p_demo_1" });
    await until(() => window.document.querySelectorAll(".sub-row").length > 0
      && (WB.router.current().params || {}).project === "p_demo_1", "进入 p_demo_1 并渲染行");
    await tick(150);
    const first = window.document.querySelectorAll(".sub-row")[0];
    first.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
    await tick(30);
    const input = window.document.querySelector(".sub-row__input");
    assert.ok(input, "双击没进入编辑态");
    input.value = "切换前保存测试";
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick(50);
    const select = window.document.getElementById("sub-project-select");
    select.value = "p_demo_2";
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
    await tick(500);
    const saved = await WB.rpc("subtitle.get", { project_id: "p_demo_1" });
    const texts = (saved.segments || []).map((s) => s.text);
    assert.ok(texts.indexOf("切换前保存测试") >= 0, "切走之后旧项目的草稿丢了（flush 没生效）");
    // 切回 p_demo_1，列表里要真的出现这句
    const back = window.document.getElementById("sub-project-select");
    back.value = "p_demo_1";
    back.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => (WB.router.current().params || {}).project === "p_demo_1"
      && window.document.querySelectorAll(".sub-row").length > 0, "切回 p_demo_1");
    await tick(150);
    assert.ok($("#view").textContent.indexOf("切换前保存测试") >= 0, "切回后列表没显示保存过的文本");
    await WB.rpc("subtitle.save", { project_id: "p_demo_1", segments: before.segments });
  });

  await check("保存失败时阻断切换：留在原项目、下拉回弹、给出提示", async () => {
    const before = await WB.rpc("subtitle.get", { project_id: "p_demo_1" });
    WB.router.go("subtitles", { project: "p_demo_1" });
    await until(() => window.document.querySelectorAll(".sub-row").length > 0
      && (WB.router.current().params || {}).project === "p_demo_1", "进入 p_demo_1");
    await tick(150);
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, options) {
      if (method === "subtitle.save") {
        return Promise.reject(new WB.RpcError("PROCESS_FAILED", "模拟保存失败"));
      }
      return realRpc(method, params, options);
    };
    try {
      const first = window.document.querySelectorAll(".sub-row")[0];
      first.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
      await tick(30);
      const input = window.document.querySelector(".sub-row__input");
      input.value = "阻断切换测试";
      input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await tick(50);
      const select = window.document.getElementById("sub-project-select");
      select.value = "p_demo_2";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await tick(400);
      assert.strictEqual((WB.router.current().params || {}).project, "p_demo_1",
        "保存失败还把项目切走了");
      assert.strictEqual(select.value, "p_demo_1", "下拉没回弹到 p_demo_1");
      assert.ok(window.document.getElementById("sub-notice").textContent.indexOf("切换失败") >= 0,
        "页面上没有「切换失败」提示");
    } finally {
      WB.rpc = realRpc;
      await WB.rpc("subtitle.save", { project_id: "p_demo_1", segments: before.segments });
    }
  });

  await check("离开字幕页会先把未保存草稿落盘", async () => {
    const before = await WB.rpc("subtitle.get", { project_id: "p_demo_1" });
    WB.router.go("subtitles", { project: "p_demo_1" });
    await until(() => window.document.querySelectorAll(".sub-row").length > 0, "进入 p_demo_1");
    await tick(150);
    const first = window.document.querySelectorAll(".sub-row")[0];
    first.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true }));
    await tick(30);
    const input = window.document.querySelector(".sub-row__input");
    input.value = "离页保存测试";
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick(50);
    WB.router.go("library");
    await tick(300);
    assert.strictEqual(WB.router.current().route, "library");
    const saved = await WB.rpc("subtitle.get", { project_id: "p_demo_1" });
    const texts = (saved.segments || []).map((s) => s.text);
    assert.ok(texts.indexOf("离页保存测试") >= 0, "离开字幕页时草稿丢了");
    await WB.rpc("subtitle.save", { project_id: "p_demo_1", segments: before.segments });
  });

  await check("重复进入字幕页播放器不消失", async () => {
    WB.router.go("subtitles", { project: "p_demo_1" });
    await until(() => (WB.router.current().params || {}).project === "p_demo_1", "进入 p_demo_1");
    await tick(250);
    assert.strictEqual(window.document.querySelectorAll("#sub-video video").length, 1,
      "首次进入没挂上播放器");
    WB.router.go("library");
    await tick(150);
    WB.router.go("subtitles", { project: "p_demo_1" });
    await until(() => (WB.router.current().params || {}).project === "p_demo_1", "再次进入 p_demo_1");
    await tick(250);
    assert.strictEqual(window.document.querySelectorAll("#sub-video video").length, 1,
      "离开再回来播放器消失了（旧实现 video 非空直接 return）");
  });

  await check("「在文件夹中显示」传 root_dir，不带 project_id", async () => {
    const list = await WB.rpc("library.list", { query: "", limit: 50, offset: 0 });
    const demo = (list.items || []).find((row) => row.id === "p_demo_1");
    assert.ok(demo && demo.root_dir, "mock 里 p_demo_1 没有 root_dir");
    WB.router.go("subtitles", { project: "p_demo_1" });
    await until(() => (WB.router.current().params || {}).project === "p_demo_1", "进入 p_demo_1");
    await tick(200);
    const calls = [];
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, options) {
      if (method === "fs.reveal") calls.push(params);
      return realRpc(method, params, options);
    };
    try {
      const btn = window.document.getElementById("sub-reveal");
      assert.ok(btn, "字幕页没有「在文件夹中显示」按钮");
      assert.strictEqual(btn.disabled, false, "有 root_dir 时按钮不该是灰的");
      btn.click();
      await tick(80);
      assert.strictEqual(calls.length, 1, "fs.reveal 应该恰好被调一次");
      assert.strictEqual(calls[0].path, demo.root_dir, "fs.reveal 的 path 不是 root_dir");
      assert.strictEqual(Object.prototype.hasOwnProperty.call(calls[0], "project_id"), false,
        "fs.reveal 不该带 project_id");
    } finally {
      WB.rpc = realRpc;
    }
  });

  await check("未知路由回落到素材库而不是白屏", async () => {
    WB.router.go("no-such-page");
    await tick(60);
    assert.ok($("#view").innerHTML.length > 120, "未知路由把视图清空了");
  });

  await check("换皮肤只改 data-skin，不动 DOM 结构", async () => {
    const chip = window.document.querySelector('[data-skin-chip="exhibition"]');
    assert.ok(chip, "没有 exhibition 皮肤按钮");
    chip.click();
    await tick(30);
    assert.strictEqual(window.document.documentElement.getAttribute("data-skin"), "exhibition");
    assert.strictEqual(chip.getAttribute("aria-pressed"), "true");
    const arkChip = window.document.querySelector('[data-skin-chip="ark"]');
    assert.strictEqual(arkChip.getAttribute("aria-pressed"), "false");
  });

  await check("rpc 成功返回 data，失败抛出带码的错误", async () => {
    const data = await WB.rpc("library.list", { query: "", limit: 5, offset: 0 });
    assert.ok(data && Array.isArray(data.items), "library.list 没回 items");
    assert.ok(typeof data.total === "number");

    let caught = null;
    try {
      await WB.rpc("no.such.method", {}, { silent: true });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "未知接口居然没抛错");
    assert.ok(caught.code, "错误里没有 code");
  });

  await check("没有桥时不能默认当 mock（回归：桌面版显示假数据）", async () => {
    // rpc.js 里 isMock 曾经写成"看不到 pywebview 就算 mock"。pywebview 是文档
    // 解析后才注入 api 的，于是桌面版真的跑起来也显示 mock 的示例列表。
    const fs2 = require("fs");
    const path2 = require("path");
    const src = fs2.readFileSync(path2.join(__dirname, "../../video_workbench/web/js/rpc.js"), "utf8");
    const fakeWindow = { WB: {} };
    const fakeLocation = { search: "", hash: "" };
    new Function("window", "location", "document", "setTimeout", src)(
      fakeWindow, fakeLocation, { addEventListener() {} }, () => {}
    );
    const WB2 = fakeWindow.WB;
    assert.strictEqual(WB2.isMock(), false, "没显式要求就不能算 mock");
    WB2.setMock(true);
    assert.strictEqual(WB2.isMock(), true, "降级后要能切到 mock");
  });

  await check("在素材库页回车 = 就地过滤，不跳路由", async () => {
    WB.router.go("library");
    await tick(60);
    const input = $("#global-search");
    assert.ok(input, "没有搜索框");
    input.value = "某期";
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick(120);
    assert.strictEqual(WB.router.current().route, "library");
    assert.strictEqual(WB.pages.library.state.query, "某期");
    assert.strictEqual(WB.router.current().params.q, undefined, "就地过滤不该改地址");
  });

  await check("在别的页回车 = 带 q 跳回素材库", async () => {
    WB.router.go("settings");
    await tick(60);
    const input = $("#global-search");
    input.value = "关键词";
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await tick(80);
    assert.strictEqual(WB.router.current().route, "library");
    assert.strictEqual(WB.router.current().params.q, "关键词");
    assert.strictEqual(WB.pages.library.state.query, "关键词");
  });

  await check("设置页「模型」分区有测试连接按钮，点了会回报延迟", async () => {
    WB.router.go("settings", { section: "llm" });
    await tick(80);
    const btn = [...window.document.querySelectorAll("#settings-body button")]
      .find((b) => b.textContent.trim() === "测试连接");
    assert.ok(btn, "模型分区没有「测试连接」");
    btn.click();
    await tick(120);
    const note = [...window.document.querySelectorAll("#settings-body span")]
      .map((s) => s.textContent).join(" ");
    assert.ok(note.indexOf("连上了") >= 0, "测试结果没显示出来：" + note.slice(0, 80));
  });

  await check("服务商卡片：增删、设为当前、折叠区与保存", async () => {
    WB.router.go("settings", { section: "llm" });
    await tick(80);
    const body = window.document.querySelector("#settings-body");
    const cards = () => [...body.querySelectorAll(".provider-card")];
    assert.ok(body.querySelector(".providers"), "没有服务商容器");
    assert.strictEqual(cards().length, 3, "mock 里应该有三张卡");
    const secondId = WB.mock.settings().llm.providers[1].id;

    // 「当前使用」只能有一个，另一张必须是「设为当前」按钮
    const on = cards().filter((c) => c.querySelector(".chip--on"));
    assert.strictEqual(on.length, 1, "当前使用标记不止一个：" + on.length);
    assert.strictEqual(cards().filter((c) => c.classList.contains("is-active")).length, 1);

    // 添加 → 删除
    const add = [...body.querySelectorAll("button")].find((b) => b.textContent.trim() === "添加服务商");
    assert.ok(add, "没有「添加服务商」按钮");
    add.click();
    await tick(40);
    assert.strictEqual(cards().length, 4, "添加后没多一张卡");
    const del = cards()[3].querySelector(".icon-btn");
    assert.ok(del, "新加的卡没有删除按钮");
    assert.ok(del.querySelector("svg path"), "删除按钮没有图形（点了个隐形按钮）");
    del.click();
    await tick(40);
    assert.strictEqual(cards().length, 3, "删除后卡片没少");

    // 就地改名称：不动数组引用，只标脏
    const nameInput = cards()[0].querySelector(".provider-card__name");
    assert.ok(nameInput, "卡头没有名称输入");
    nameInput.value = "DeepSeek 官方（改）";
    nameInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    await tick(30);

    // 设为当前：标记换人 + active_provider 进 dirty
    const setBtn = [...cards()[1].querySelectorAll("button")].find((b) => b.textContent.trim() === "设为当前");
    assert.ok(setBtn, "第二张卡没有「设为当前」");
    setBtn.click();
    await tick(40);
    assert.ok(cards()[1].querySelector(".chip--on"), "切换后没有当前使用标记");
    assert.strictEqual(cards().filter((c) => c.querySelector(".chip--on")).length, 1, "切完出现两个当前");

    // 折叠区「上下文与长素材」：默认收起，展开后有分段控件与八行任务映射（含智能断句）。
    // settings.js 现在有两个 details.adv（每张服务商卡里的「高级」+ 这个），而服务商卡
    // 先于「上下文与长素材」进 DOM ⇒ 必须按标题筛，裸 querySelector 拿到的是第一张卡的
    // 「高级」（它默认收起、里面有 local_gpu 的三段控件），断言会全错在别的元素上。
    const adv = [...body.querySelectorAll("details.adv")]
      .find((el) => el.querySelector(".adv__title").textContent.trim() === "上下文与长素材");
    assert.ok(adv, "没有折叠区");
    assert.strictEqual(adv.open, false, "折叠区默认就该收起");
    assert.strictEqual(adv.querySelector(".adv__title").textContent.trim(), "上下文与长素材");
    adv.open = true;
    await tick(30);
    // 「深度思考」三档分段控件已在 task-26 删除（WB 自己不发送 enable_thinking，
    // 留着按钮等于假承诺；理由逐字写在 settings.js 的字段表里）。这里改成反向锁：
    // 它不许回来。原来那条 >= 3 的断言在控件删掉当天就该跟着删，留着的结果是
    // 整个套件在 HEAD 上常年红一条，谁也不敢把它当闸用。
    assert.strictEqual(adv.querySelectorAll(".seg__item").length, 0,
                       "「深度思考」分段控件不该回来（WB 不发这个参数）");
    assert.strictEqual(adv.querySelectorAll(".taskmap__row").length, 8, "任务模型该有八行（含智能断句）");

    // 保存：providers 整个数组 + active_provider 一起发出去（mock 的 merge 对数组是整体替换）
    const save = [...body.querySelectorAll("button")].find((b) => b.textContent.trim() === "保存");
    assert.ok(save, "没有保存按钮");
    save.click();
    await tick(160);
    const saved = WB.mock.settings().llm;
    assert.strictEqual(saved.active_provider, secondId, "保存后当前服务商没切过去");
    assert.strictEqual(saved.providers.length, 3, "保存后服务商条数不对");
    assert.strictEqual(saved.providers[0].name, "DeepSeek 官方（改）", "就地改的名称没提交");
  });

  await check("服务商卡片：获取可用模型 → 勾选后加进 chips", async () => {
    WB.router.go("settings", { section: "llm" });
    await tick(80);
    const body = window.document.querySelector("#settings-body");
    const card = body.querySelectorAll(".provider-card")[0];
    const chipTexts = () => [...card.querySelectorAll(".chip .mono")].map((el) => el.textContent);
    const before = chipTexts();

    const btn = [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === "获取可用模型");
    assert.ok(btn, "卡片上没有「获取可用模型」按钮");
    btn.click();
    await tick(200);

    const rows = () => [...window.document.querySelectorAll(".model-pick__row")];
    assert.ok(rows().length >= 3, "候选模型没列出来，实际 " + rows().length + " 行");
    const boxes = rows().map((r) => r.querySelector("input[type=checkbox]"));
    assert.ok(boxes.every(Boolean), "每一行都要有勾选框");
    const checkedIds = boxes.filter((b) => b.checked).map((b) => b.value);
    assert.ok(
      before.every((m) => checkedIds.indexOf(m) >= 0),
      "已配置的模型没有预勾上：" + before.join(",") + " vs " + checkedIds.join(",")
    );

    const all = [...window.document.querySelectorAll(".model-pick__bar button")].find(
      (b) => b.textContent.trim() === "全选"
    );
    assert.ok(all, "弹窗里没有「全选」");
    all.click();
    await tick(30);

    const addBtn = [...window.document.querySelectorAll(".modal__foot button")].find(
      (b) => b.textContent.trim() === "保存所选"
    );
    assert.ok(addBtn, "弹窗里没有「保存所选」");
    assert.strictEqual(addBtn.disabled, false, "列出候选后「保存所选」该可用");
    const total = rows().length;
    addBtn.click();
    await tick(80);
    assert.strictEqual(rows().length, 0, "确认后弹窗没关");
    assert.strictEqual(chipTexts().length, total, "加完之后 chips 数应等于候选数");

    const save = [...body.querySelectorAll("button")].find((b) => b.textContent.trim() === "保存");
    assert.ok(save, "没有保存按钮");
    save.click();
    await tick(200);
    const saved = WB.mock.settings().llm.providers[0].models;
    assert.strictEqual(saved.length, total, "保存后这家卡的模型数不对：" + saved.length + " vs " + total);
    assert.ok(
      chipTexts().length === saved.length,
      "保存回填后 chips 与库里的模型数不一致"
    );
  });

  await check("服务商卡片：弹窗里取消勾选，卡片里的模型也跟着少一个", async () => {
    // 之前弹窗只能"加"：勾选框看起来是「已选」，可取消勾选完全不生效，
    // 卡片与弹窗各说一套。现在勾选集合就是这家的模型列表。
    WB.router.go("settings", { section: "llm" });
    await tick(100);
    const body = window.document.querySelector("#settings-body");
    const card = () => body.querySelectorAll(".provider-card")[0];
    const chips = () => [...card().querySelectorAll(".chip .mono")].map((el) => el.textContent);
    const before = chips();
    assert.ok(before.length >= 2, "这张卡初始应有多个模型，实际 " + before.join(","));

    [...card().querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "获取可用模型")
      .click();
    await tick(200);

    const rows = [...window.document.querySelectorAll(".model-pick__row")];
    const target = rows.find((r) => {
      const cb = r.querySelector("input[type=checkbox]");
      return cb && cb.value === before[0];
    });
    assert.ok(target, "弹窗里找不到已在卡片上的模型：" + before[0]);
    const box = target.querySelector("input[type=checkbox]");
    box.checked = false;
    box.dispatchEvent(new window.Event("change", { bubbles: true }));
    await tick(30);

    [...window.document.querySelectorAll(".modal__foot button")]
      .find((b) => b.textContent.trim() === "保存所选")
      .click();
    await tick(100);

    const after = chips();
    assert.strictEqual(after.indexOf(before[0]), -1, "取消勾选后卡片里还留着 " + before[0]);
    assert.strictEqual(after.length, before.length - 1, "卡片模型数应减一");
    assert.strictEqual(
      [...body.querySelectorAll("button")].find((b) => b.textContent.trim() === "保存").disabled,
      false,
      "取消勾选后没有标脏，保存按钮是灰的"
    );
  });

  await check("设置页：保存过一次之后，再改模型列表仍然能保存", async () => {
    // 回归：current 若与 base 共享引用（浅拷），就地改数组后 JSON 相等 → 永远标不出脏，
    // 症状是「保存过一次，之后再改模型列表，保存按钮一直是灰的，得先去动一下别的开关」。
    WB.router.go("settings", { section: "llm" });
    await tick(80);
    const body = window.document.querySelector("#settings-body");
    const card = () => body.querySelectorAll(".provider-card")[0];
    const nameInput = () =>
      [...card().querySelectorAll("input")].find((el) => el.placeholder === "模型名，回车添加");
    const saveBtn = () =>
      [...body.querySelectorAll("button")].find((b) => b.textContent.trim() === "保存");

    function addModel(text) {
      const input = nameInput();
      assert.ok(input, "没找到「模型名，回车添加」输入框");
      input.value = text;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }

    addModel("probe-a");
    await tick(30);
    assert.strictEqual(saveBtn().disabled, false, "第一次改模型后保存按钮就该亮");
    saveBtn().click();
    await tick(200);
    assert.ok(
      WB.mock.settings().llm.providers[0].models.indexOf("probe-a") >= 0,
      "第一次改的模型没存进去"
    );

    // 第二次改：这里就是那条回归
    addModel("probe-b");
    await tick(40);
    assert.strictEqual(
      saveBtn().disabled,
      false,
      "保存过一次再改模型列表，保存按钮还是灰的（脏检测失效）"
    );
    saveBtn().click();
    await tick(200);
    const saved = WB.mock.settings().llm.providers[0].models;
    assert.ok(saved.indexOf("probe-b") >= 0, "第二次改的模型没存进去");
    assert.ok(saved.indexOf("probe-a") >= 0, "第二次保存把第一次的模型弄丢了");
    assert.strictEqual(saveBtn().disabled, true, "存完没有新改动时保存按钮该回到禁用");
  });

  await check("设置页：数字输入框边打边标脏，不用先点别处", async () => {
    // 回归：数字框原本只绑 onchange（失焦才触发）。用户改完数字直接点保存——按钮此时
    // 还是禁用态，点不动，只能先去点一下别的控件「选中」才生效。
    WB.router.go("settings", { section: "general" });
    await tick(100);
    const body = window.document.querySelector("#settings-body");
    const portInput = [...body.querySelectorAll("input[type=number]")][0];
    assert.ok(portInput, "常规分区没有数字输入框");
    const saveBtn = () =>
      [...body.querySelectorAll("button")].find((b) => b.textContent.trim() === "保存");

    portInput.value = "9123";
    portInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    await tick(40);
    assert.strictEqual(
      saveBtn().disabled,
      false,
      "改了数字、光标还在框里，保存按钮却是灰的（检测要等失焦才发生）"
    );
    saveBtn().click();
    await tick(200);
    assert.strictEqual(
      window.WB.mock.settings().server.port,
      9123,
      "数字改动没保存进去"
    );
  });

  await check("左栏底部的「设置」也能打开设置页", async () => {
    // 底部那个「设置」是 index.html 里的静态按钮（不在 navItems 里），
    // 之前点了没反应：renderRail 只给 #rail-nav 挂点击。
    WB.router.go("library");
    await tick(100);
    const foot = window.document.querySelector(".rail .rail__foot .rail__item[data-route=settings]");
    assert.ok(foot, "左栏底部没找到设置按钮");
    foot.click();
    await tick(120);
    assert.strictEqual(WB.router.current().route, "settings", "点了底部设置没进设置页");
    const body = window.document.querySelector("#settings-body");
    assert.ok(body && body.textContent.trim().length > 0, "设置页没渲染内容");
  });

  await check("模型分区：还没保存就能测连接、取可用模型", async () => {
    // 用户的实际动作：新填地址和密钥 → 直接点「测试连接」/「获取可用模型」。
    // 之前后端只认磁盘配置，于是明明填了却说「缺 api_key」。
    WB.router.go("settings", { section: "llm" });
    await tick(100);
    const body = window.document.querySelector("#settings-body");
    const card = body.querySelector(".provider-card");
    assert.ok(card, "没有服务商卡片");
    // 按 type/class 精确取：第一张卡里还有一个「名称」输入框（input.provider-card__name）
    const base = card.querySelector("input.mono");
    const key = card.querySelector('input[type="password"]');
    base.value = "https://typed.example/v1";
    base.dispatchEvent(new window.Event("input", { bubbles: true }));
    key.value = "sk-typed";
    key.dispatchEvent(new window.Event("input", { bubbles: true }));
    await tick(40);

    const btn = (text) =>
      [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === text);

    // 盯住参数本身：mock 里第一张卡本来就带密钥，只看"成功"分不出
    // 到底用的是卡片里现填的值还是磁盘上的旧值。
    const llmCalls = [];
    const origRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (String(method).indexOf("llm.") === 0) llmCalls.push({ method: method, params: params || {} });
      return origRpc.call(WB, method, params, opts);
    };

    // 测试连接：不该再报「缺 api_key」
    btn("测试连接").click();
    await tick(150);
    const probeText = [...card.querySelectorAll("span")].map((s) => s.textContent).join(" | ");
    assert.ok(
      probeText.indexOf("连上了") >= 0,
      "没保存就测试连接失败了，卡片上的回报是：" + probeText.slice(0, 80)
    );

    // 获取可用模型：弹窗里应该真列出候选
    btn("获取可用模型").click();
    await tick(150);
    const rows = [...window.document.querySelectorAll(".model-pick__row")];
    assert.ok(rows.length >= 3, "没保存就取模型，弹窗里没有候选，实际 " + rows.length);
    const cancel = [...window.document.querySelectorAll(".modal__foot button")].find(
      (b) => b.textContent.trim() === "取消"
    );
    if (cancel) cancel.click();
    await tick(40);
    WB.rpc = origRpc;

    const probeCall = llmCalls.find((c) => c.method === "llm.test");
    const modelsCall = llmCalls.find((c) => c.method === "llm.models");
    assert.ok(probeCall && modelsCall, "没发 llm.test / llm.models 请求");
    [probeCall, modelsCall].forEach((c) => {
      assert.strictEqual(
        c.params.base_url,
        "https://typed.example/v1",
        c.method + " 没把界面上刚填的地址传上去"
      );
      assert.strictEqual(
        c.params.api_key,
        "sk-typed",
        c.method + " 没把界面上刚填的密钥传上去"
      );
    });
  });

  await check("模型分区：一键接入本机 magpie，自动带地址密钥并设为当前", async () => {
    WB.router.go("settings", { section: "llm" });
    await tick(80);
    const body = window.document.querySelector("#settings-body");
    const cards = () => [...body.querySelectorAll(".provider-card")];

    const btn = [...body.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "接入本机 magpie"
    );
    assert.ok(btn, "模型分区里没有「接入本机 magpie」按钮");

    const before = cards().length;
    btn.click();
    await tick(160);

    const after = cards();
    assert.strictEqual(after.length, before + 1, "点完没有多出一张卡");

    const card = after[after.length - 1];
    const inputs = [...card.querySelectorAll("input")].filter(
      (i) => i.type !== "checkbox" && i.type !== "radio"
    );
    const url = inputs.find((i) => String(i.value).indexOf("127.0.0.1:3425") >= 0);
    assert.ok(url, "新卡里没有 magpie 的地址，实际 " + inputs.map((i) => i.value).join(" | "));
    assert.ok(card.classList.contains("is-active"), "接进来的卡没有设为当前使用");

    const chips = [...card.querySelectorAll(".chip .mono")].map((n) => n.textContent.trim());
    assert.ok(chips.length >= 3, "模型列表没拉回来，实际 " + chips.length + " 个");

    // 再点一次不该重复建卡（只认地址里带 3425 的那张）
    btn.click();
    await tick(120);
    assert.strictEqual(cards().length, before + 1, "重复点会重复建卡");

    // 存下去，卡片要真的进了配置
    const saveBtn = [...body.querySelectorAll("button")].find((b) => b.textContent.trim() === "保存");
    assert.ok(saveBtn, "找不到保存按钮");
    assert.strictEqual(saveBtn.disabled, false, "接入之后保存按钮还是灰的（没标脏）");
    saveBtn.click();
    await tick(140);
    const provs = WB.mock.settings().llm.providers || [];
    const saved = provs.find((x) => String(x.base_url || "").indexOf("127.0.0.1:3425") >= 0);
    assert.ok(saved, "保存后配置里没有 magpie 这张卡");
    assert.ok((saved.models || []).length >= 3, "保存后模型列表是空的");
    assert.strictEqual(WB.mock.settings().llm.active_provider, saved.id, "保存后当前服务商不是它");
  });

  await check("模型分区只剩一张卡时不给删除按钮（不能删空）", async () => {
    WB.router.go("settings", { section: "llm" });
    await tick(80);
    const body = window.document.querySelector("#settings-body");
    const cards = () => [...body.querySelectorAll(".provider-card")];
    let guard = 0;
    while (cards().length > 1 && guard < 6) {
      const del = cards()[cards().length - 1].querySelector(".icon-btn");
      assert.ok(del, "多卡时该有删除按钮");
      del.click();
      await tick(30);
      guard += 1;
    }
    assert.strictEqual(cards().length, 1, "删到一张就停");
    assert.strictEqual(cards()[0].querySelector(".icon-btn"), null, "最后一张还能删，会被删空");
    assert.ok(cards()[0].querySelector(".chip--on"), "唯一一张该标成当前使用");
  });

  await check("字幕编辑器：AI 优化出预览清单，勾选后能应用", async () => {
    WB.router.go("subtitles", { project: "p_demo_1" });
    await tick(120);
    const page = WB.pages.subtitles;
    const view = $("#view");
    const btn = [...view.querySelectorAll(".sub-toolbar button")]
      .find((b) => b.textContent.trim() === "AI 优化");
    assert.ok(btn, "工具栏没有 AI 优化");
    const before = page.state.segments.map((s) => s.text).join("|");
    btn.click();
    await tick(400);
    const rows = view.querySelectorAll(".sub-opt__row");
    assert.ok(rows.length >= 1, "预览列表是空的");
    assert.ok(view.querySelector("#sub-opt").hidden === false, "优化面板没展开");
    const apply = [...view.querySelectorAll(".sub-opt__bar button")]
      .find((b) => b.textContent.trim() === "应用所选");
    assert.ok(apply, "没有应用按钮");
    apply.click();
    await tick(400);
    const after = page.state.segments.map((s) => s.text).join("|");
    assert.notStrictEqual(after, before, "应用后文本没变化");
    assert.ok(view.querySelector("#sub-opt").hidden === true, "应用后面板没收起");
  });

  await check("字幕编辑器：AI 翻译出双语草稿，手改译文能落回草稿", async () => {
    WB.router.go("subtitles", { project: "p_demo_1" });
    await tick(120);
    const view = $("#view");
    const btn = [...view.querySelectorAll(".sub-toolbar button")]
      .find((b) => b.textContent.trim() === "AI 翻译");
    assert.ok(btn, "工具栏没有 AI 翻译");
    btn.click();
    await tick(300);
    const panel = view.querySelector("#sub-trans");
    assert.ok(panel && panel.hidden === false, "翻译面板没展开");
    assert.ok(view.querySelector("#tr-target"), "表单没有目标语言选择");
    assert.ok(view.querySelector("#tr-layout"), "表单没有双语版式选择");
    const start = [...panel.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "开始翻译");
    assert.ok(start, "没有开始翻译按钮");
    start.click();
    await tick(500);
    const rows = panel.querySelectorAll(".tr-row");
    assert.ok(rows.length >= 4, "草稿行数太少：" + rows.length);
    assert.ok([...panel.querySelectorAll("button")].some((b) => b.textContent.trim() === "重试失败段"),
      "mock 里有失败批，界面却没给重试入口");
    const edit = rows[0].querySelector(".tr-edit");
    assert.ok(edit, "译文没有可编辑的输入框");
    const edited = "手改过的译文";
    edit.value = edited;
    edit.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick(60);
    assert.ok(/手改 1/.test(panel.querySelector(".sub-opt__bar .muted").textContent),
      "改动没进计数：" + panel.querySelector(".sub-opt__bar .muted").textContent);
    const apply = [...panel.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "写入双语字幕");
    assert.ok(apply, "没有写入双语字幕按钮");
    apply.click();
    await tick(400);
    assert.ok(panel.hidden === true, "确认后没收起面板");
    // 重开面板：mock 草稿里应还是改过的那句，等于验证 overrides 真的回了后端
    WB.router.go("library", {});
    await tick(80);
    WB.router.go("subtitles", { project: "p_demo_1" });
    await tick(150);
    const again = [...$("#view").querySelectorAll(".sub-toolbar button")]
      .find((b) => b.textContent.trim() === "AI 翻译");
    again.click();
    await tick(400);
    const back = $("#view").querySelector(".tr-row .tr-edit");
    assert.strictEqual(back.value, edited, "手改的译文没回写到草稿");
  });

  await check("字幕编辑器：导出面板能出字幕文件，软字幕走任务并回报成片", async () => {
    WB.router.go("subtitles", { project: "p_demo_1" });
    await tick(150);
    const view = $("#view");
    const open = [...view.querySelectorAll(".sub-toolbar button")]
      .find((b) => b.textContent.trim() === "导出");
    assert.ok(open, "工具栏没有导出");
    open.click();
    await tick(200);
    const panel = view.querySelector("#sub-export");
    assert.ok(panel && panel.hidden === false, "导出面板没展开");
    const boxes = [...panel.querySelectorAll(".exp-fmt")];
    assert.strictEqual(boxes.length, 3, "格式勾选项不是三个：" + boxes.length);
    assert.ok(boxes.every((b) => b.checked), "默认应该三个格式全勾");
    const mode = panel.querySelector("#exp-mode");
    assert.ok(mode, "没有出片方式选择");
    assert.strictEqual(mode.options.length, 3, "出片方式应该三选一");
    const height = panel.querySelector("#exp-height");
    assert.ok(height && height.options.length === 3, "输出高度选项不对");

    // ① 只出字幕文件：同步返回，不该起任务
    const start = [...panel.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "开始导出");
    assert.ok(start, "没有开始导出按钮");
    start.click();
    await tick(300);
    const files = [...panel.querySelectorAll(".exp-file")];
    assert.strictEqual(files.length, 3, "字幕文件行数不对：" + files.length);
    assert.ok(/SRT|ASS|VTT/.test(files.map((f) => f.textContent).join("")), "没列出格式名");
    assert.ok(files[0].querySelector(".exp-file__path").textContent.indexOf("subtitle.") > 0,
      "没列出落盘路径：" + files[0].textContent);

    // ② 软字幕：走任务队列，轮询到 succeeded 后把成片路径显示出来
    const again = [...view.querySelectorAll(".sub-toolbar button")]
      .find((b) => b.textContent.trim() === "导出");
    again.click();
    await tick(150);
    const panel2 = view.querySelector("#sub-export");
    const mode2 = panel2.querySelector("#exp-mode");
    mode2.value = "soft";
    const start2 = [...panel2.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "开始导出");
    start2.click();
    await tick(700);
    const done = panel2.querySelector("#exp-done");
    assert.ok(done, "软字幕没走到完成态：" + panel2.textContent.slice(0, 80));
    const all = panel2.textContent;
    assert.ok(all.indexOf("软字幕") >= 0, "成片行没标软字幕");
    assert.ok(/\.mp4/.test(all), "成片路径不是 mp4：" + all.slice(0, 120));
    assert.ok(all.indexOf("MB") > 0, "没显示成片大小");
  });

  await check("总结页：换角色重出、按一句话打磨、恢复旧版都走通", async () => {
    WB.router.go("summary", {});
    await tick(260);
    const view = $("#view");
    const picker = view.querySelector("#sum-project");
    assert.ok(picker, "没有项目选择");
    assert.ok(picker.options.length >= 1, "项目列表是空的");
    const role = view.querySelector("#sum-role");
    assert.ok(role, "没有角色选择");
    assert.ok(role.options.length >= 6, "角色太少：" + role.options.length);
    // mock 里 p_demo_1 已有两版总结，默认项目应能读到
    const host = view.querySelector("#summary-host");
    assert.ok(host, "没有正文容器");
    assert.ok(host.querySelector("#sum-body"), "没渲染正文卡");
    // mock 的正文跟着项目标题走（写死一段文案会在截图里跟左边项目对不上），
    // 所以这里断言的是"有正文结构"，不是某句话。
    assert.ok(host.querySelectorAll("#sum-body .md__h").length >= 2,
              "正文没渲染：" + host.textContent.slice(0, 60));
    assert.ok(host.querySelectorAll(".sum-time__row").length >= 1, "没有时间线");
    const versionNoteLabel = host.querySelector(".ver-row__note b");
    assert.ok(versionNoteLabel, "版本行没有说明标签");
    assert.strictEqual(versionNoteLabel.textContent, "它说", "模型自述被标成了实际改动");

    // ① 换角色重新生成 → 版本数涨到 3
    const before = host.querySelectorAll(".ver-row").length;
    role.value = "xueshu";
    role.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    const start = view.querySelector("#sum-start");
    assert.ok(start, "没有生成按钮");
    start.click();
    await tick(1200);
    const after = view.querySelectorAll(".ver-row").length;
    assert.ok(after > before, "重新生成没有加版本：" + before + " → " + after);

    // ② 打磨：输入一句要求，回到新版本且带修改说明
    const need = view.querySelector("#sum-requirement");
    assert.ok(need, "没有打磨输入框");
    need.value = "要点压到三条";
    need.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const go = view.querySelector("#sum-refine");
    assert.ok(go, "没有按这个改按钮");
    go.click();
    await tick(1200);
    assert.ok(/压到三条/.test(view.querySelector("#summary-host").textContent),
      "修改说明没显示：" + view.querySelector("#summary-host").textContent.slice(0, 120));

    // ③ 恢复旧版：版本总数不变，当前标记落到被恢复的那一版。
    const rows = [...view.querySelectorAll(".ver-row")];
    const oldest = rows[rows.length - 1];
    assert.ok(rows[0].classList.contains("is-active"), "当前版本没标出来");
    const restoreBtn = [...oldest.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "恢复");
    assert.ok(restoreBtn, "非当前版本没有恢复按钮");
    const counted = rows.length;
    restoreBtn.click();
    await tick(700);
    const rows2 = [...view.querySelectorAll(".ver-row")];
    assert.strictEqual(rows2.length, counted, "恢复不应该新增版本：" + counted + " → " + rows2.length);
    assert.ok(rows2[rows2.length - 1].classList.contains("is-active"), "恢复后当前版没落到目标版本");
    assert.ok(!/恢复自第/.test(view.querySelector("#summary-host").textContent), "恢复不应再写恢复说明");
  });

  await check("总结页：用量卡给出这一版开销与这条视频累计", async () => {
    WB.router.go("summary", {});
    await tick(260);
    const view = $("#view");
    const card = view.querySelector("#sum-cost");
    assert.ok(card, "没有用量卡（#sum-cost）");
    const text = card.textContent;
    assert.ok(/这一版开销/.test(text), "没标出这一版：" + text.slice(0, 80));
    assert.ok(/这条视频累计/.test(text), "没有累计段：" + text.slice(0, 160));
    assert.ok(/输入 tokens/.test(text) && /输出 tokens/.test(text), "缺输入/输出：" + text.slice(0, 160));
    assert.ok(/总 tokens/.test(text), "缺总量行：" + text.slice(0, 160));
    // 数字必须是人能读的分组格式，不是 241242 一坨
    const values = [...card.querySelectorAll(".sum-cost__value")].map((n) => n.textContent.trim());
    assert.ok(values.some((v) => /^\d{1,3}(,\d{3})+$/.test(v)), "没有分组数字：" + JSON.stringify(values));

    const inst = WB.pages.summary._internals;
    assert.strictEqual(inst.groupNum(241242), "241,242", "分组函数不对");
    assert.strictEqual(inst.groupNum(0), "—", "0 应显示为占位而不是 0");
    assert.strictEqual(inst.groupSeconds(1092), "18m12s", "耗时格式不对");
    assert.strictEqual(inst.groupSeconds(84.6), "84.6s", "短耗时格式不对");

    // 累计必须 ≥ 单版（求和，而不是拿最新一版顶替）
    const nums = (label) => {
      const row = [...card.querySelectorAll(".sum-cost__row")]
        .find((r) => r.textContent.indexOf(label) === 0);
      const raw = row ? row.querySelector(".sum-cost__value").textContent.replace(/,/g, "") : "";
      return parseInt(raw, 10);
    };
    const single = nums("调用次数");
    const total = nums("模型调用");
    assert.ok(total >= single, "累计比单版还少：" + total + " < " + single);
  });


  await check("总结页：长任务不会在 12 分钟假装失败", async () => {
    // 现场 bug：轮询到 900 次（12 分钟）就 reject「等太久了，先停在这里」，
    // 界面看着像失败，其实后台还在跑（两小时视频三轮回要 20 分钟）。
    const poll = WB._summaryPoll;
    assert.ok(poll, "没暴露轮询策略（WB._summaryPoll）");
    assert.ok(poll.limit > 0 && poll.hard > poll.limit, "阈值不合理");
    assert.equal(poll.gaveUp(poll.limit + 1), false, "刚到 12 分钟就放弃了");
    assert.equal(poll.gaveUp(poll.limit + 200), false, "还在正常区间就放弃了");
    assert.equal(poll.gaveUp(poll.hard + 1), true, "到了硬上限也不放手");
    assert.ok(poll.delay(1) < poll.slow, "正常阶段不该已经是慢速");
    assert.equal(poll.delay(poll.limit + 1), poll.slow, "过了 12 分钟没有放慢节奏");
  });

  await check("总结页：换模型后，生成请求带的就是那个模型", async () => {
    WB.router.go("summary", {});
    await tick(260);
    const view = $("#view");
    const pick = view.querySelector("#sum-model");
    assert.ok(pick, "工具栏没有模型下拉");
    assert.ok(pick.options.length >= 2, "模型下拉只有一个选项：" + pick.options.length);
    // 第一项是「跟随设置」，其余是具体模型；选一个不等于默认的
    const target = [...pick.options].map((o) => o.value).filter((v) => v)[0];
    assert.ok(target, "没有可选的模型 spec");
    pick.value = target;
    pick.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(60);

    // 抓 summary.start 的参数：模型必须原样带上去
    const seen = [];
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "summary.start") seen.push(params || {});
      return realRpc.call(WB, method, params, opts);
    };
    try {
      view.querySelector("#sum-start").click();
      await tick(600);
    } finally {
      WB.rpc = realRpc;
    }
    assert.strictEqual(seen.length, 1, "没发出 summary.start");
    assert.strictEqual(seen[0].model, target, "带上去的模型不对：" + JSON.stringify(seen[0]));
  });
  await check("总结页：模型输出里的 HTML 不会被执行", async () => {
    const md = window.WB.pages.summary._internals.markdown;
    const node = md("## 标题\n正文里有 <img src=x onerror=alert(1)> 和 <script>bad()</script>");
    assert.strictEqual(node.querySelectorAll("img").length, 0, "把模型的 HTML 当真渲染了");
    assert.strictEqual(node.querySelectorAll("script").length, 0, "把模型的 script 插进 DOM 了");
    assert.ok(node.textContent.indexOf("onerror") > 0, "原始文本应该原样显示");
  });

  await check("总结页：切到合集能看子项、生成总览、版本增长", async () => {
    // 上一段测完后 state.mode 可能停在 video，这里从头进：先进单条，再切合集。
    window.WB.pages.summary._internals.switchMode("video");
    WB.router.go("summary", {});
    await tick(260);
    // 首屏按钮不能是灰的：head() 建在数据之前，靠 paint() 里的 swapHead() 纠正。
    // 这条曾经真的坏过——用户第一眼看到「生成总结」点不动。
    const firstStart = $("#view").querySelector("#sum-start");
    assert.ok(firstStart, "单条模式没有生成按钮");
    assert.strictEqual(firstStart.disabled, false, "首屏「生成总结」是灰的（head 没跟着数据刷新）");
    assert.ok($("#view").querySelector("#sum-project").value, "首屏项目下拉是空的");
    const tabs = $("#view").querySelectorAll(".sum-tab");
    assert.strictEqual(tabs.length, 2, "没有「单条视频 / 合集」切换：" + tabs.length);
    tabs[1].click();
    await tick(420);

    const view = $("#view");
    const picker = view.querySelector("#sum-collection");
    assert.ok(picker, "合集模式没有合集选择");
    const host = view.querySelector("#summary-host");
    assert.ok(host, "合集模式没有正文容器");
    const rows = host.querySelectorAll(".coll-row");
    assert.ok(rows.length >= 2, "子项没渲染：" + rows.length);
    assert.strictEqual(host.querySelectorAll("#sum-body").length, 0,
                       "合集模式不该出现单条正文卡");
    const text = host.textContent;
    assert.ok(text.indexOf("核心结论") >= 0, "总览没渲染核心结论：" + text.slice(0, 60));
    assert.ok(text.indexOf("推荐观看顺序") >= 0, "总览没渲染观看顺序");

    // 生成/重新生成都要新增一版（真后端每次 submit 都 insert）
    const before = view.querySelectorAll(".ver-row").length;
    const go = view.querySelector("#sum-coll-start");
    assert.ok(go, "没有生成总览按钮");
    assert.strictEqual(go.disabled, false, "「生成总览」是灰的（合集列表到了但按钮没刷新）");
    go.click();
    await tick(1400);
    const after = $("#view").querySelectorAll(".ver-row").length;
    assert.ok(after > before, "生成总览没有加版本：" + before + " → " + after);
  });

  await check("总结页与轻量总结是两条独立路由", async () => {
    if (WB.pages.summary.state.mode !== "video") {
      WB.pages.summary._internals.switchMode("video");
      await tick(300);
    }
    WB.router.go("summary", {});
    await tick(300);
    let view = $("#view");
    assert.strictEqual(view.querySelectorAll(".sum-src").length, 0, "本地项目页不该再有来源切换");
    assert.ok(view.querySelector("#sum-project"), "本地项目页没有项目下拉");
    assert.ok(view.querySelector("#sum-role"), "本地项目页没有角色下拉");
    assert.ok(view.querySelector("#sum-model"), "本地项目页没有模型下拉");
    assert.strictEqual(view.querySelectorAll(".sum-tab").length, 2, "本地项目页的标签条不对");

    WB.router.go("light", {});
    await tick(300);
    view = $("#view");
    assert.ok(WB.pages.summaryLight, "没有注册轻量总结页面");
    assert.notStrictEqual(WB.pages.summary.state, WB.pages.summaryLight.state, "两个页面共用了同一份 state");
    assert.strictEqual(view.querySelectorAll(".sum-tab").length, 0, "轻量页不该有单条/合集标签");
    assert.ok(!view.querySelector("#sum-project"), "轻量页不该有本地项目下拉");
    assert.ok(!view.querySelector("#sum-title"), "轻量空态不该出现本地正文的项目标题");
    assert.strictEqual(view.querySelectorAll(".sum-side .card").length, 0, "轻量空态不该挂本地总结的版本/打磨/用量侧栏");
    assert.strictEqual(view.querySelector("#sum-light-title").textContent.trim(), "轻量总结");
    const url = view.querySelector("#sum-light-url");
    const role = view.querySelector("#sum-light-role");
    const model = view.querySelector("#sum-light-model");
    const probeBtn = view.querySelector("#sum-light-probe");
    const fileBtn = view.querySelector("#sum-light-file");
    const go = view.querySelector("#sum-light-go");
    assert.ok(url && role && model && probeBtn && fileBtn && go, "轻量面板字段不全");
    assert.strictEqual(go.disabled, false, "「提取字幕并总结」是灰的");
  });

  await check("轻量页：角色/模型随开始一起提交", async () => {
    const view = $("#view");
    await until(() => view.querySelectorAll("#sum-light-role option").length >= 2, "轻量角色选项");
    await until(() => view.querySelectorAll("#sum-light-model option").length >= 2, "轻量模型选项");
    const role = view.querySelector("#sum-light-role");
    const roleTarget = [...role.options].map((o) => o.value).filter((v) => v)[0];
    assert.ok(roleTarget, "没有可选角色");
    role.value = roleTarget;
    role.dispatchEvent(new window.Event("change", { bubbles: true }));
    const model = view.querySelector("#sum-light-model");
    const modelTarget = [...model.options].map((o) => o.value).filter((v) => v)[0];
    assert.ok(modelTarget, "没有可选模型");
    model.value = modelTarget;
    model.dispatchEvent(new window.Event("change", { bubbles: true }));
    await tick(60);

    const input = view.querySelector("#sum-light-url");
    input.value = "BV1xx411c7mD";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    const seen = [];
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "summary.start") seen.push(params || {});
      return realRpc.call(WB, method, params, opts);
    };
    try {
      view.querySelector("#sum-light-go").click();
      await until(() => seen.length === 1, "轻量页发出 summary.start", 40);
      await tick(500);
    } finally {
      WB.rpc = realRpc;
    }
    assert.strictEqual(seen[0].role, roleTarget, "轻量页带上去的角色不对：" + JSON.stringify(seen[0]));
    assert.strictEqual(seen[0].model, modelTarget, "轻量页带上去的模型不对：" + JSON.stringify(seen[0]));
    const lightProject = WB.pages.summaryLight.state.projectId;
    assert.ok(lightProject, "轻量页没有拿到自己的项目");
    assert.strictEqual(WB.pages.publish.state.filterProjectId, lightProject, "发布卡没有按轻量页的项目过滤");
  });

  await check("轻量页：空输入提示、解析字幕、选文件", async () => {
    const view = $("#view");
    const input = view.querySelector("#sum-light-url");
    input.value = "";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    view.querySelector("#sum-light-go").click();
    await tick(120);
    const note = view.querySelector("#sum-light-note") || view.querySelector("#sum-light-error");
    assert.ok(note && note.textContent.trim().length > 0, "空输入点下去没有任何提示");

    input.value = "BV1yy411c7mD";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    view.querySelector("#sum-light-probe").click();
    await tick(400);
    const picker2 = $("#view").querySelector("#sum-light-subs");
    assert.ok(picker2, "解析完没有字幕轨下拉");
    assert.strictEqual(picker2.options.length, 2, "字幕轨数量不对：" + picker2.options.length);
    assert.ok(picker2.textContent.indexOf("AI") >= 0, "AI 字幕没标出来：" + picker2.textContent);

    $("#view").querySelector("#sum-light-file").click();
    await tick(300);
    const srt = $("#view").querySelector("#sum-light-srt");
    assert.ok(srt, "选了文件但界面上看不到文件名");
  });

  await check("本地项目与轻量页的 state 互不覆盖", async () => {
    WB.router.go("summary", {});
    await tick(300);
    let view = $("#view");
    const pick = view.querySelector("#sum-project");
    const projects = WB.pages.summary.state.projects;
    const current = WB.pages.summary.state.projectId;
    const other = projects.find((item) => item.id !== current);
    if (other) {
      pick.value = other.id;
      pick.dispatchEvent(new window.Event("change", { bubbles: true }));
      await tick(300);
      view = $("#view");
    }
    const localId = WB.pages.summary.state.projectId;
    const localTitle = view.querySelector("#sum-title").textContent;
    WB.router.go("light", {});
    await tick(300);
    const lightUrl = $("#view").querySelector("#sum-light-url");
    lightUrl.value = "BV1isolation";
    lightUrl.dispatchEvent(new window.Event("input", { bubbles: true }));
    WB.router.go("summary", {});
    await tick(300);
    assert.strictEqual(WB.pages.summary.state.projectId, localId, "本地项目被轻量页改写");
    assert.strictEqual($("#view").querySelector("#sum-title").textContent, localTitle, "本地正文标题被轻量页改写");
    WB.router.go("light", {});
    await tick(300);
    assert.strictEqual($("#view").querySelector("#sum-light-url").value, "BV1isolation", "轻量输入被本地页改写");
  });
  await check("设置页：字幕分区带术语表，能保存", async () => {
    WB.router.go("settings", { section: "subtitle" });
    await tick(200);
    const box = window.document.querySelector("#settings-body textarea");
    assert.ok(box, "字幕分区没有术语表输入框");
    await tick(120);
    assert.ok(String(box.value).indexOf("=") > 0, "术语表没 load 出内容：" + box.value.slice(0, 40));
    box.value = "GPU=显卡\r\nCPU=处理器";
    const save = [...window.document.querySelectorAll("#settings-body button")]
      .find((b) => b.textContent.trim() === "保存");
    assert.ok(save, "没有保存按钮");
    save.click();
    await tick(300);
    const glossary = await WB.rpc("glossary.get", {});
    assert.strictEqual(JSON.stringify(glossary.entries), JSON.stringify(["GPU=显卡", "CPU=处理器"]),
      "术语表没存进去：" + JSON.stringify(glossary.entries));
  });

  await check("切片台：候选渲染、选中同步、改切点写库、生成候选", async () => {
    WB.router.go("clipper", {});
    await tick(360);
    const view = $("#view");
    const grid = view.querySelector(".clip-grid");
    assert.ok(grid, "切片台没有三栏布局");

    const cards = [...view.querySelectorAll(".clip-card")];
    assert.strictEqual(cards.length, 4, `候选卡片 ${cards.length} 张，应为 4`);
    // 兜底候选必须挂标：规则结果不能冒充模型判断
    const pills = cards.map((card) => card.textContent);
    assert.ok(pills.some((text) => text.indexOf("兜底") >= 0), "没有「兜底」标记");
    assert.ok(pills.some((text) => text.indexOf("已锁定") >= 0), "没有「已锁定」标记");
    assert.ok(cards.some((card) => card.classList.contains("is-active")), "首屏没选中任何候选");

    // 选第二条：检查器里的时间码要跟着换
    cards[1].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await tick(80);
    const startInput = view.querySelector('.clip-inspect input[aria-label="起点"]');
    const endInput = view.querySelector('.clip-inspect input[aria-label="终点"]');
    assert.ok(startInput && endInput, "检查器里没有切点输入框");
    assert.strictEqual(startInput.value, "00:41.200", "起点时间码不对：" + startInput.value);
    assert.strictEqual(endInput.value, "00:58.900", "终点时间码不对：" + endInput.value);
    // 锁定候选的输入框只读
    assert.ok(startInput.disabled, "锁定候选的切点输入框还能改");

    // 回到第一条，用组件的 moveHandle + 提交走一遍「拖动 → 写库」
    cards[0].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    await tick(80);
    const internals = WB.pages.clips._internals;
    const timeline = internals.timeline();
    assert.ok(timeline, "时间轴没挂上");
    // 16.5s 离最近的句边界（12.4s / 34.8s）超过 2s 容差，不会被磁吸拽回，
    // 否则这条断言测的就变成"吸附生效"，而不是"改切点能落库"。
    const moved = timeline.moveHandle("start", 16_500);
    assert.ok(moved && moved.start_ms === 16_500, "起点没被搬动：" + JSON.stringify(moved));
    timeline.commit();
    await tick(220);

    // 落库时按帧栅格对齐（P3-04）：25fps → 一帧 40ms，16.500s 落在两帧之间会被吸到 16.520，
    // 这样"切点误差 ≤ 1 帧"才是后端保证的，不是靠界面凑巧。
    const cardText = [...$("#view").querySelectorAll(".clip-card")][0].textContent;
    assert.ok(cardText.indexOf("00:16.520") >= 0,
      "卡片上的时间码没跟着改：" + cardText.slice(0, 60));

    // 磁吸上限与后端同口径（2000ms）：离边界 500ms 会吸附，离 4s 不吸。
    // 半小时的视频在 600px 画布上 6px ≈ 18s，只按像素判会让微调形同虚设。
    const nearSnap = timeline.moveHandle("start", 12_900);
    assert.strictEqual(nearSnap.start_ms, 12_400, "离边界 500ms 应该吸附：" + JSON.stringify(nearSnap));
    assert.ok(nearSnap.snapped, "500ms 内应标 snapped");
    const farSnap = timeline.moveHandle("start", 16_500);
    assert.strictEqual(farSnap.start_ms, 16_500, "离边界 4.1s 不该吸附：" + JSON.stringify(farSnap));
    assert.ok(!farSnap.snapped, "4s 外不该标 snapped");

    // 帧微调：+1 帧 = 40ms，且必须落库后回读一致
    const state = internals.state();
    const before = state.data.candidates[0].start_ms;
    const plusFrame = [...$("#view").querySelectorAll(".clip-inspect button")]
      .filter((b) => b.textContent.trim() === "+1帧")[0];
    assert.ok(plusFrame, "检查器里没有 +1帧");
    plusFrame.click();
    await tick(220);
    assert.strictEqual(state.data.candidates[0].start_ms, before + 40,
      "帧微调没生效：" + before + " → " + state.data.candidates[0].start_ms);

    // 预卷开关：默认开着，播放起点要提前 3 秒，但不能改候选的 start_ms
    const preRoll = [...$("#view").querySelectorAll(".clip-transport__check input")][0];
    assert.ok(preRoll, "运输条上没有「3 秒预卷」开关");
    assert.strictEqual(preRoll.checked, true, "预卷默认应该是开的");
    const keepStart = state.data.candidates[0].start_ms;
    const playBtn = [...$("#view").querySelectorAll("button")]
      .filter((b) => b.textContent.trim() === "播放这一段")[0];
    playBtn.click();
    await tick(60);
    assert.strictEqual(state.data.candidates[0].start_ms, keepStart,
      "预卷把候选起点改了：" + keepStart + " → " + state.data.candidates[0].start_ms);
    // 检查器要写明一帧多长，否则用户不知道"±1帧"是 33ms 还是 40ms
    assert.ok($("#view").textContent.indexOf("一帧 40ms") >= 0, "检查器没写帧长");

    // 生成候选：走任务 → 轮询 → 重新加载，卡片数不变（mock 幂等）
    const genBtn = [...$("#view").querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "生成候选");
    assert.ok(genBtn, "没有「生成候选」按钮");
    genBtn.click();
    await tick(120);
    assert.ok(state.jobId, "没拿到任务 id");
    assert.ok(genBtn.disabled, "生成中按钮应该禁用");
  });

  await check("切片台精析：生成候选完成后，提示条说清画面精析改了几条", async () => {
    WB.router.go("clipper", {});
    await tick(400);
    // 上一项点过「生成候选」，`state.busy` 要等上一条任务轮询完才清；等按钮回到可点状态
    let genBtn = null;
    for (let i = 0; i < 20; i++) {
      genBtn = [...$("#view").querySelectorAll("button")]
        .find((b) => b.textContent.trim() === "生成候选");
      if (genBtn) break;
      await tick(200);
    }
    assert.ok(genBtn, "没有「生成候选」按钮");
    genBtn.click();
    // mock 的候选任务 1 拍就完成，之后走 load() 重画
    await tick(900);
    const note = $("#view").querySelector(".clip-transport__note");
    assert.ok(note, "提示条节点没渲染");
    const text = note.textContent || "";
    assert.ok(
      text.indexOf("画面精析改了 2 条") >= 0,
      "提示条没写精析结果（不能被\"候选已更新\"盖掉）：" + text
    );
  });

  await check("切片台导出：选模式、提交任务、队列落一条带偏移的成片", async () => {
    WB.router.go("clipper", {});
    await tick(400);
    const view = $("#view");
    const form = view.querySelector(".exp-form");
    assert.ok(form, "右栏没有导出面板");
    const selects = [...form.querySelectorAll("select")];
    // 字幕 / 模式 / 画幅 —— 竖屏下拉只在选 9:16 时出现，所以默认三个
    assert.strictEqual(selects.length, 3, "导出面板应有字幕/模式/画幅三个下拉");
    // 默认精确模式：那段说明要讲清"准但慢"
    assert.ok(form.textContent.indexOf("切点准到 1 帧") >= 0, "没写精确模式的特点");

    // 切到快速：说明必须变，因为切点会前移
    const modeSelect = selects[1];
    modeSelect.value = "fast";
    modeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(60);
    assert.ok(
      $("#view").querySelector(".exp-form").textContent.indexOf("切点可能前移") >= 0,
      "切到快速模式后没更新说明"
    );

    const go = [...$("#view").querySelectorAll(".exp-form button")]
      .find((b) => b.textContent.indexOf("导出这一段") >= 0);
    assert.ok(go, "没有「导出这一段」按钮");
    assert.ok(!go.disabled, "有选中候选时导出按钮不该禁用");
    go.click();
    // mock 的导出任务 400ms 完成，队列轮询 800ms 一拍
    await tick(1300);

    const rows = [...$("#view").querySelectorAll(".exp-row")];
    assert.strictEqual(rows.length, 1, `导出队列 ${rows.length} 条，应为 1`);
    const text = rows[0].textContent;
    assert.ok(text.indexOf("完成") >= 0, "队列状态不是完成：" + text.slice(0, 40));
    assert.ok(text.indexOf("快速") >= 0, "队列没标快速模式：" + text.slice(0, 40));
    // 快速模式的偏移必须写出来，否则用户以为切点准
    assert.ok(text.indexOf("480 ms") >= 0, "队列没写切点偏移：" + text.slice(0, 80));
    assert.ok(
      [...rows[0].querySelectorAll("button")].some((b) => b.textContent.trim() === "打开文件"),
      "完成的成片没有「打开文件」"
    );
  });

  await check("切片台竖屏：切 9:16 出现竖屏选项，导出带竖屏标记、安全区可开", async () => {
    WB.router.go("clipper", {});
    await tick(400);
    const form = () => $("#view").querySelector(".exp-form");
    assert.ok(form(), "右栏没有导出面板");

    // 切画幅到 9:16
    const aspect = [...form().querySelectorAll("select")].find(
      (s) => [...s.options].some((o) => o.value === "9x16")
    );
    assert.ok(aspect, "没有画幅下拉");
    aspect.value = "9x16";
    aspect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(60);

    // 竖屏模式下拉 + 取景滑块 + 安全区开关
    const vsel = [...form().querySelectorAll("select")].find(
      (s) => [...s.options].some((o) => o.value === "follow")
    );
    assert.ok(vsel, "选了 9:16 却没出现竖屏模式下拉");
    assert.ok(form().querySelector(".exp-form__range"), "没有取景位置滑块");
    const safe = form().querySelector(".exp-form__check input");
    assert.ok(safe, "没有安全区开关");
    assert.strictEqual(
      $("#view").querySelector(".wb-player__safe").style.display,
      "none",
      "没勾安全区时遮罩不该显示"
    );
    safe.checked = true;
    safe.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(40);
    assert.notStrictEqual(
      $("#view").querySelector(".wb-player__safe").style.display,
      "none",
      "勾了安全区遮罩还不显示"
    );

    // 切到人脸跟随：出现「检测人脸」，且轨迹说明里能看见手工点数
    vsel.value = "follow";
    vsel.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(80);
    const focusBtn = [...form().querySelectorAll("button")].find(
      (b) => b.textContent.indexOf("检测人脸") >= 0
    );
    assert.ok(focusBtn, "跟随模式没有「检测人脸」按钮");
    assert.ok(
      form().textContent.indexOf("3 个点") >= 0,
      "没显示轨迹点数：" + form().textContent.slice(0, 120)
    );
    assert.ok(form().textContent.indexOf("1 个手工点") >= 0, "没显示手工点数");

    // 导出：队列行要写清竖屏与模式
    const go = [...form().querySelectorAll("button")].find(
      (b) => b.textContent.indexOf("导出这一段") >= 0
    );
    go.click();
    await tick(1300);
    const rows = [...$("#view").querySelectorAll(".exp-row")];
    const last = rows[rows.length - 1];
    assert.ok(last.textContent.indexOf("竖屏·人脸跟随") >= 0, "队列没标竖屏模式：" + last.textContent);
  });

  await check("切片台跟随增强：多人主体可选、换人立刻换轨迹、关掉增强回退单脸", async () => {
    WB.router.go("clipper", {});
    await tick(400);
    const form = () => $("#view").querySelector(".exp-form");
    assert.ok(form(), "右栏没有导出面板");

    const aspect = [...form().querySelectorAll("select")].find(
      (s) => [...s.options].some((o) => o.value === "9x16")
    );
    aspect.value = "9x16";
    aspect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(60);
    const vsel = [...form().querySelectorAll("select")].find(
      (s) => [...s.options].some((o) => o.value === "follow")
    );
    vsel.value = "follow";
    vsel.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(120);

    // 两个主体 → 出现「跟谁」下拉，选项带分数；切点要写出来
    const picker = form().querySelector(".exp-form__subject");
    assert.ok(picker, "多人画面没出现主体选择器");
    const labels = [...picker.options].map((o) => o.textContent);
    assert.ok(labels.length === 2, "主体选项数不对：" + labels.join("/"));
    assert.ok(labels[0].indexOf("左边那位") >= 0 && labels[0].indexOf("78 分") >= 0,
      "选项没写主体名与分数：" + labels[0]);
    assert.ok(form().textContent.indexOf("1 处镜头切换不插值") >= 0,
      "没提示镜头切换处不插值：" + form().textContent.slice(0, 160));

    // 换人：只换轨迹，不重跑检测
    picker.value = "sub_b";
    picker.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(160);
    assert.ok(form().textContent.indexOf("跟右边那位") >= 0,
      "换主体后没更新跟随对象：" + form().textContent.slice(0, 160));
    const internals = WB.pages.clips._internals;
    const x = internals.state().focus[0].x;
    assert.ok(Math.abs(x - 0.74) < 0.001, "换主体后轨迹没换成 sub_b：" + x);

    // 关掉增强：选择器消失，说明改成"只跟最大那张脸"
    const enhance = form().querySelector(".exp-form__enhance");
    assert.ok(enhance, "没有「增强跟随」开关");
    assert.strictEqual(enhance.checked, true, "增强默认该是开的");
    enhance.checked = false;
    enhance.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(120);
    assert.ok(!form().querySelector(".exp-form__subject"), "关掉增强后主体选择器还在");
    assert.ok(form().textContent.indexOf("增强关闭") >= 0,
      "关掉增强后没提示：" + form().textContent.slice(0, 160));
  });

  await check("切片台文案：写文案出标题简介标签，抽帧能换封面", async () => {
    WB.router.go("clipper", {});
    await tick(400);
    const pane = () => $("#view").querySelector(".copy-pane");
    assert.ok(pane(), "右栏没有文案面板");

    // 默认选中的第一条还没文案：先说清楚，别给空输入框
    const first = $("#view").querySelector(".clip-card");
    first.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
    await tick(120);
    assert.ok(
      pane().textContent.indexOf("还没写文案") >= 0,
      "没写文案时应有提示：" + pane().textContent.slice(0, 80)
    );

    // 点「写文案」→ 任务跑完 → 三个字段都填上
    const writeBtn = [...pane().querySelectorAll("button")].find(
      (b) => b.textContent.indexOf("写文案") >= 0
    );
    assert.ok(writeBtn, "没有「写文案」按钮");
    writeBtn.click();
    await tick(1400);
    const title = pane().querySelector('input[aria-label="标题"]');
    const desc = pane().querySelector('textarea[aria-label="简介"]');
    const tags = pane().querySelector('input[aria-label="标签"]');
    assert.ok(title && title.value, "标题没填上：" + (title && title.value));
    assert.ok(desc && desc.value.length > 10, "简介太短：" + (desc && desc.value));
    assert.ok(tags && tags.value.split(/\s+/).length >= 3, "标签不够：" + (tags && tags.value));

    // 抽帧：出 4 个候选帧，点第 2 个换封面
    const grab = [...pane().querySelectorAll("button")].find(
      (b) => b.textContent.indexOf("抽 4 帧") >= 0
    );
    assert.ok(grab, "没有「抽 4 帧」按钮");
    grab.click();
    await tick(300);
    const frames = [...pane().querySelectorAll(".cover-frame")];
    assert.strictEqual(frames.length, 4, "候选帧应有 4 个，实际 " + frames.length);
    frames[1].click();
    await tick(200);
    assert.ok(
      pane().querySelector(".cover-meta").textContent.indexOf("取自") >= 0,
      "换完封面没写清取自哪一帧：" + pane().querySelector(".cover-meta").textContent
    );

    // 手改标题再保存：保存后字段值就是改过的那个
    title.value = "自己改过的标题文案";
    const saveBtn = [...pane().querySelectorAll("button")].find(
      (b) => b.textContent.indexOf("保存修改") >= 0
    );
    saveBtn.click();
    await tick(250);
    assert.ok(
      pane().textContent.indexOf("已保存") >= 0,
      "保存后没回执：" + pane().textContent.slice(-60)
    );
  });

  await check("总结页发布卡：从总结生成草稿、改标题、保存后列表出现", async () => {
    // 发布已并入总结页（bili_scribe 的卡序：正文卡 → 发布卡 → 发布记录卡）
    // 合集用例把 state.mode 停在 collection；合集里不出发布区（发布挂单条正文下）
    window.WB.pages.summary._internals.switchMode("video");
    WB.router.go("summary", {});
    await until(() => $("#view").querySelector(".pb-stack"), "总结页里的发布区");
    const view = $("#view");
    assert.ok(view.querySelector(".pb-stack"), "总结页里没有发布区");
    assert.ok(view.querySelector(".sum-main #publish-main"), "发布区不在正文那一列");
    assert.ok(view.querySelector(".sum-side #publish-rail"), "草稿列表没进右栏");
    assert.strictEqual(view.querySelectorAll(".pb-row").length, 0, "一开始不该有草稿");

    const picker = view.querySelector("#pb-project");
    assert.ok(picker, "没有项目下拉");
    assert.ok(picker.options.length > 0, "项目下拉是空的");

    const gen = [...view.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "从总结生成");
    assert.ok(gen, "没有「从总结生成」按钮");
    gen.click();
    await tick(360);

    const titleInput = view.querySelector("#pb-title");
    assert.ok(titleInput, "生成后没有标题输入框");
    assert.ok(titleInput.value.trim().length > 0, "标题是空的");
    const body = view.querySelector("#pb-body");
    assert.ok(body && body.textContent.trim().length > 10, "正文预览是空的");
    assert.ok(body.textContent.indexOf("要点") >= 0 || body.textContent.indexOf("时间轴") >= 0,
      "正文里没有总结的分节：" + body.textContent.slice(0, 60));

    // 字数跟着输入走（码点数，和后端一致）
    titleInput.value = "我自己改的标题";
    titleInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const counts = [...view.querySelectorAll(".pb-count")].map((n) => n.textContent);
    assert.ok(counts.some((c) => c.indexOf("7 / 80") === 0), "标题计数没更新：" + JSON.stringify(counts));

    const save = [...view.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "保存草稿");
    assert.ok(save, "没有保存按钮");
    save.click();
    await tick(420);

    const rows = $("#view").querySelectorAll(".pb-row");
    assert.strictEqual(rows.length, 1, "保存后列表里应该只有一份草稿：" + rows.length);
    assert.ok(rows[0].textContent.indexOf("我自己改的标题") >= 0,
      "列表里的标题不是刚改的那个：" + rows[0].textContent.slice(0, 40));
    const chars = $("#view").querySelector(".pb-count");
    assert.ok(chars, "保存后详情卡不见了");
  });

  await check("总结页发布卡：列表带 UP 与更新时间，详情亮三道门禁，重新生成只换标题", async () => {
    // 上一条用例已经存了一份草稿，这里接着用同一份
    const view = $("#view");
    const row = view.querySelector(".pb-row");
    assert.ok(row, "没有草稿行");
    assert.ok(row.querySelector(".pb-status"), "列表行没有状态徽标");
    assert.ok(row.textContent.indexOf("UP") >= 0 || row.textContent.indexOf("测试") >= 0,
      "列表行没有 UP 名：" + row.textContent.slice(0, 60));

    // 门禁卡：三关都要在，且各自的结论要能读出来
    const card = view.querySelector(".pb-gate");
    assert.ok(card, "详情里没有门禁卡");
    const gateRows = [...card.querySelectorAll(".pb-gate__row")];
    assert.strictEqual(gateRows.length, 3, "门禁应该是三关：" + gateRows.length);
    const labels = gateRows.map((n) => n.querySelector(".pb-gate__label").textContent.trim());
    assert.deepStrictEqual(labels, ["内容确认", "账号与视频", "频率与重复"]);
    assert.strictEqual(card.getAttribute("data-ready"), "0", "还没勾确认，不该显示三关都过");
    assert.ok(card.textContent.indexOf("还不能发") >= 0, "门禁卡抬头没说清现在不能发");

    // 摘要字段已下线（2026-11-07）：界面上不该再有摘要输入框
    assert.strictEqual(view.querySelector("#pb-summary"), null,
      "摘要字段已经下线，不该还有输入框");
    assert.ok(view.textContent.indexOf("摘要") < 0,
      "界面上还有「摘要」字样：" + view.textContent.slice(0, 120));

    // 重新生成标题：正文是用户可能改过的东西，不能被冲掉
    const beforeBody = view.querySelector("#pb-body").textContent;
    const regen = [...view.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "重新生成标题");
    assert.ok(regen, "没有「重新生成标题」按钮");
    regen.click();
    await tick(420);
    const after = $("#view");
    assert.ok(after.querySelector("#pb-title").value.length > 0, "标题被清空了");
    assert.strictEqual(after.querySelector("#pb-body").textContent, beforeBody,
      "只重算标题时正文被打回原样了");
  });

  await check("总结页发布卡：没勾确认发布按钮点不动，勾了能发出去、也能撤回", async () => {
    // 接上一项：库里已经有一份草稿，详情卡在右栏
    const view = $("#view");

    // 上一步刚重新生成过标题 → 屏幕上是还没落库的预览，发布会用库里旧的那一版，
    // 所以这里必须先拦住并说清原因（S1：双真相源）。
    assert.ok(view.textContent.indexOf("先点「保存草稿」") >= 0,
      "没提示「先保存」：" + view.textContent.slice(-90));
    const saveBtn = [...view.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "保存草稿");
    assert.ok(saveBtn, "没有保存按钮");
    saveBtn.click();
    await tick(450);

    const checkBox = $("#view").querySelector("#pb-confirm");
    assert.ok(checkBox, "没有「我已阅读并确认」勾选框");
    assert.strictEqual(checkBox.checked, false, "一开始就该是没勾的");

    const publishBtn = () =>
      [...$("#view").querySelectorAll("button")].find((b) => b.textContent.trim().startsWith("发布笔记"));
    assert.ok(publishBtn(), "没有「发布笔记」按钮");
    assert.strictEqual(publishBtn().disabled, true, "没勾确认时按钮该是禁用的");
    assert.ok($("#view").textContent.indexOf("还不能发") >= 0, "门禁卡该说清现在不能发");

    // 勾上 → 门禁重算 → 按钮可用
    checkBox.checked = true;
    checkBox.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(400);
    assert.strictEqual(publishBtn().disabled, false, "勾了确认之后按钮该能点");
    assert.strictEqual($("#view").querySelector(".pb-gate").getAttribute("data-ready"), "1",
      "勾确认后门禁卡该显示三关都过");

    // S3：确认只对「勾过的那一份草稿」有效。把 confirmedFor 指到别的 id，
    // 勾不该留、按钮要回到灰的——以前 confirmed 是个全局布尔，换草稿能一路带过去。
    const st = WB.pages.publish.state;
    const mine = st.current.id;
    st.confirmedFor = "draft_not_this_one";
    WB.pages.publish._internals.paint();
    const otherBox = $("#view").querySelector("#pb-confirm");
    assert.strictEqual(otherBox.checked, false, "确认绑在别的草稿上时，勾不该还亮着");
    const otherBtn = [...$("#view").querySelectorAll("button")]
      .find((b) => b.textContent.trim().startsWith("发布笔记"));
    assert.ok(otherBtn && otherBtn.disabled, "确认失效时发布按钮该是灰的");
    // 还原，后面的用例还要用这一份
    st.confirmedFor = mine;
    WB.pages.publish._internals.paint();
    assert.strictEqual($("#view").querySelector("#pb-confirm").checked, true, "还原后勾该回来");

    // 事故现场（2026-11-07）：确认框只给两个按钮 resolve，用户按 ESC 或点遮罩关掉时
    // Promise 永远悬着 ⇒ state.publishing 停在 true ⇒ 按钮永久显示「发布中…」且点不动，
    // 后端日志里连一条发布请求都没有。onClose 兜底之后，ESC 必须等价于「再想想」。
    publishBtn().click();
    await tick(60);
    assert.ok(window.document.getElementById("modal-root").querySelector(".modal"),
      "点发布没有弹出确认框");
    window.document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    await tick(300);
    assert.strictEqual(window.document.querySelector(".modal"), null, "ESC 没关掉确认框");
    const afterEsc = $("#view");
    const stillBtn = [...afterEsc.querySelectorAll("button")]
      .find((b) => b.textContent.trim().startsWith("发布"));
    assert.ok(stillBtn, "ESC 之后发布按钮不见了");
    assert.ok(stillBtn.textContent.indexOf("发布中") < 0,
      "ESC 关掉确认框之后按钮卡在「发布中…」：" + stillBtn.textContent);
    assert.strictEqual(stillBtn.disabled, false, "ESC 之后按钮该还能再点");
    assert.strictEqual(WB.pages.publish.state.publishing, false, "ESC 之后 publishing 该复位");

    // 点发布 → 弹确认框 → 确认
    publishBtn().click();
    await tick(60);
    const root = window.document.getElementById("modal-root");
    const confirmBtn = [...root.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "发布");
    assert.ok(confirmBtn, "点发布没有弹出确认框");
    confirmBtn.click();
    await tick(500);

    const after = $("#view");
    const pill = after.querySelector(".pb-status");
    assert.ok(pill && pill.textContent.indexOf("已发布") >= 0,
      "发布后状态徽标该是「已发布」：" + (pill && pill.textContent));
    const withdrawBtn = [...after.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "撤回笔记");
    assert.ok(withdrawBtn, "发布之后该出现「撤回笔记」");
    assert.ok(after.textContent.indexOf("note_id note_mock_") >= 0, "没显示 note_id");

    // 撤回
    withdrawBtn.click();
    await tick(60);
    const root2 = window.document.getElementById("modal-root");
    const confirmWithdraw = [...root2.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "撤回");
    assert.ok(confirmWithdraw, "撤回没有确认框");
    confirmWithdraw.click();
    await tick(500);

    const pill2 = $("#view").querySelector(".pb-status");
    assert.ok(pill2 && pill2.textContent.indexOf("已撤回") >= 0,
      "撤回后状态该是「已撤回」：" + (pill2 && pill2.textContent));
  });

  await check("总结页发布卡：记录卡留下已发与已撤回，能打开视频链接", async () => {
    // 接上一项：那条笔记已经发出去又撤回了，记录卡该有它的痕迹
    window.WB.pages.summary._internals.switchMode("video");
    WB.router.go("summary", {});
    await until(() => $("#view").querySelector(".pb-record"), "发布记录行");
    const view = $("#view");
    const card = [...view.querySelectorAll(".pb-card")].find(
      (n) => n.textContent.indexOf("发布记录") >= 0
    );
    assert.ok(card, "总结页没有「发布记录」卡");
    // 抬头写「已发 N · 已撤 M」：mock 里本来就种了历史记录，别硬编码成 1
    const head = card.querySelector(".pb-card__count") || card;
    const headText = head.textContent || "";
    const withdrawnCount = Number((headText.match(/已撤\s*(\d+)/) || [])[1] || 0);
    assert.ok(withdrawnCount >= 1, "记录抬头该数出撤回数：" + headText);

    const rows = [...card.querySelectorAll(".pb-record")];
    assert.ok(rows.length >= 1, "记录卡是空的，撤回过的笔记该留在里面");
    const row = rows[0];
    assert.ok(row.querySelector(".pb-status").textContent.indexOf("已撤回") >= 0,
      "记录行状态该是已撤回");
    assert.ok(row.textContent.indexOf("note_id note_mock_") >= 0, "记录行没写 note_id");

    // 打开视频：走 app.open_url，mock 把 URL 记在 window.__wbOpenedUrls
    window.__wbOpenedUrls = [];
    const openBtn = [...row.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "打开视频"
    );
    assert.ok(openBtn, "记录行没有「打开视频」");
    openBtn.click();
    await tick(120);
    assert.ok(
      (window.__wbOpenedUrls || []).some((u) => u.indexOf("bilibili.com/video/") >= 0),
      "点「打开视频」没有把链接交给系统：" + JSON.stringify(window.__wbOpenedUrls)
    );

    // 查看详情：右栏该载入这一条记录（已发布的那条不在草稿列表里，
    // 所以这里断言的是详情卡的内容，而不是"草稿列表有一行高亮"）
    const backBtn = [...row.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "查看详情"
    );
    assert.ok(backBtn, "记录行没有「查看详情」");
    backBtn.click();
    await tick(500);
    const titleBox = $("#view").querySelector("#pb-title");
    assert.ok(titleBox, "详情卡没有标题输入框");
    assert.strictEqual(titleBox.value, row.querySelector(".pb-record__title").textContent,
      "点「查看详情」之后右栏该是这条记录的内容");
  });



  await check("总结页发布卡：标题改了没保存，发布按钮不该能点（发出去的会是旧标题）", async () => {
    // 自造一份"能发"的状态，不去碰 mock 里的草稿（后面的用例还要用它）：
    // 这条判的是 publishReady() 的第五个条件，与数据来源无关。
    const st = WB.pages.publish.state;
    const keep = {
      current: st.current, editTitle: st.editTitle, confirmedFor: st.confirmedFor,
      gates: st.gates, draft: st.draft
    };
    st.current = { id: "draft_probe_title", title: "库里的标题", status: "draft",
      project_id: "pj_probe", content: '[{"insert":"x\\n"}]', content_text: "x" };
    st.editTitle = "库里的标题";
    st.draft = null;
    st.confirmedFor = "draft_probe_title";
    st.gates = { ready: true, gates: [] };
    assert.strictEqual(WB.pages.publish._internals.publishReady(), true,
      "前提没成立：这份草稿本来就该能发");

    // 改标题但不保存：发布读的是库里那一行，发出去的会是旧标题，
    // 而勾选框写的正是「确认标题与正文都要发出去」（2026-11-07 补）
    st.editTitle = "库里的标题（改了没存）";
    assert.strictEqual(WB.pages.publish._internals.publishReady(), false,
      "标题改过还没保存，发布按钮不该能点");
    assert.ok(WB.pages.publish._internals.gateBlockedText().indexOf("标题改过还没保存") >= 0,
      "没告诉用户为什么不能发：" + WB.pages.publish._internals.gateBlockedText());
    st.editTitle = "库里的标题";
    assert.strictEqual(WB.pages.publish._internals.publishReady(), true,
      "把标题改回去之后按钮该恢复");

    st.current = keep.current;
    st.editTitle = keep.editTitle;
    st.confirmedFor = keep.confirmedFor;
    st.gates = keep.gates;
    st.draft = keep.draft;
  });

  await check("总结页发布卡：发布收尾那一步失败，按钮也要复位（不能卡在「发布中…」）", async () => {
    const st = WB.pages.publish.state;
    const keep = {
      current: st.current, editTitle: st.editTitle, confirmedFor: st.confirmedFor,
      gates: st.gates, draft: st.draft, notes: st.notes, records: st.records
    };
    st.current = { id: "draft_probe_reset", title: "探针草稿", status: "draft",
      project_id: "pj_probe", content: '[{"insert":"x\\n"}]', content_text: "x" };
    st.editTitle = "探针草稿";
    st.draft = null;
    st.confirmedFor = "draft_probe_reset";
    st.gates = { ready: true, gates: [] };
    assert.strictEqual(WB.pages.publish._internals.publishReady(), true, "前提没成立");

    // 事故现场：发布成功后要 Promise.all([loadNotes, loadRecords]) 收尾，
    // 以前复位写在那个 all 的 .then 里 ⇒ 只要列表接口失败，复位整段被跳过，
    // 按钮永久「发布中…」且点不动，而后端其实已经发出去了。
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "publish.list") return Promise.reject(new Error("列表接口挂了"));
      if (method === "publish.publish") {
        return Promise.resolve({ note: { id: "draft_probe_reset", status: "published",
          title: "探针草稿", note_id: "note_probe", project_id: "pj_probe",
          content: '[{"insert":"x\\n"}]', content_text: "x" } });
      }
      return realRpc.call(WB, method, params, opts);
    };
    const run = WB.pages.publish._internals.publishNow();
    await tick(80);
    const root = window.document.getElementById("modal-root");
    const confirmBtn = [...root.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "发布");
    assert.ok(confirmBtn, "点发布没有弹出确认框");
    confirmBtn.click();
    await tick(600);
    WB.rpc = realRpc;
    await run;

    assert.strictEqual(st.publishing, false,
      "收尾那步失败之后 publishing 没复位 ⇒ 按钮永久「发布中…」");

    st.current = keep.current;
    st.editTitle = keep.editTitle;
    st.confirmedFor = keep.confirmedFor;
    st.gates = keep.gates;
    st.draft = keep.draft;
    st.notes = keep.notes;
    st.records = keep.records;
  });
  await check("总结页发布卡：弹窗挂载点缺失时也不许把 Promise 悬住", async () => {
    // 和 ESC 那条同一个形状：ui.modal 在没有 #modal-root 时返回一个空 close()，
    // 谁拿它兜底（ui.confirm / 发布确认框）就永远等不到 resolve。
    // 这里把挂载点临时摘掉，走完一次「点发布」，按钮必须自己复位。
    const st = WB.pages.publish.state;
    const keep = {
      current: st.current, editTitle: st.editTitle, confirmedFor: st.confirmedFor,
      gates: st.gates, draft: st.draft
    };
    st.current = { id: "draft_probe_noroot", title: "探针草稿", status: "draft",
      project_id: "pj_probe", content: '[{"insert":"x\\n"}]', content_text: "x" };
    st.editTitle = "探针草稿";
    st.draft = null;
    st.confirmedFor = "draft_probe_noroot";
    st.gates = { ready: true, gates: [] };

    const mount = window.document.getElementById("modal-root");
    const holder = window.document.createElement("div");
    mount.parentNode.replaceChild(holder, mount);
    try {
      const run = WB.pages.publish._internals.publishNow();
      await tick(200);
      assert.strictEqual(st.publishing, false,
        "挂载点缺失时 publishing 卡在 true ⇒ 按钮永久「发布中…」");
      await run;
    } finally {
      holder.parentNode.replaceChild(mount, holder);
      st.current = keep.current;
      st.editTitle = keep.editTitle;
      st.confirmedFor = keep.confirmedFor;
      st.gates = keep.gates;
      st.draft = keep.draft;
    }
  });
  await check("全局提示：后端发的 app.toast 能真的弹出来（名字与字段都要对）", async () => {
    // 后端两处都在发 app.toast（events.toast 与发布重试回调），而 app.js 以前只认
    // toast ⇒ 所有后端提示从来没显示过。名字与字段各收两种。
    const host = window.document.getElementById("toasts");
    assert.ok(host, "页面没有 toast 容器");
    host.textContent = "";
    window.__wbEvent("app.toast", JSON.stringify({ level: "info", message: "后端提示·message" }));
    await tick(80);
    assert.ok(host.textContent.indexOf("后端提示·message") >= 0,
      "app.toast 没弹出来：" + host.textContent);
    host.textContent = "";
    window.__wbEvent("app.toast", JSON.stringify({ level: "info", text: "后端提示·text" }));
    await tick(80);
    assert.ok(host.textContent.indexOf("后端提示·text") >= 0,
      "app.toast 的 text 字段没被认：" + host.textContent);
  });

  await check("事件总线：页面订阅走的是 WB.events.on，别再让它静默失效", async () => {
    assert.strictEqual(typeof window.WB.events, "object", "WB.events 不存在");
    assert.strictEqual(window.WB.events.on, window.WB.on,
      "WB.events.on 与 WB.on 必须是同一根总线，不能是第二份监听表");
    let hit = 0;
    const off = window.WB.events.on("probe.events", function () { hit += 1; });
    window.__wbEvent("probe.events", JSON.stringify({}));
    await tick(60);
    off();
    assert.strictEqual(hit, 1, "通过 WB.events.on 订阅收不到事件");
  });
  await check("样式页：作用域可见、改字号自动保存、精确预览失败说清楚", async () => {
    // 全局作用域：不带 project_id 进样式页
    WB.router.go("styles", {});
    await tick(520);
    const view = $("#view");
    assert.ok(view.querySelector(".styles__grid2"), "样式页没有两栏布局");

    // 预设从卡片列表改成下拉选择：存在性查 option，仍要求至少两个且含圆角预设
    const presets = [...view.querySelectorAll("#styles-preset-select option[data-preset-id]")];
    assert.ok(presets.length >= 2, "预设选项少于两个：" + presets.length);
    assert.ok(presets.some((o) => o.textContent.indexOf("圆角") >= 0), "没有圆角预设");

    // 渲染模式排他：rounded 只留「圆角背景」组，ass 才显示主/副字幕组
    const groupTitles = () => [...$("#view").querySelectorAll(".styles__group-title")]
      .map((g) => g.textContent.trim());
    const modeSelect = view.querySelector('[data-field="mode"]');
    assert.ok(modeSelect, "没有渲染模式选择");
    assert.equal(groupTitles().indexOf("圆角背景"), -1, "ass 模式下不该出现圆角背景组");
    modeSelect.value = "rounded";
    modeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(260);
    let titles = groupTitles();
    assert.ok(titles.indexOf("圆角背景") >= 0, "rounded 模式没有显示圆角背景组：" + titles.join("/"));
    assert.equal(titles.indexOf("主字幕"), -1, "rounded 模式还在显示主字幕组：" + titles.join("/"));
    assert.equal(titles.indexOf("副字幕"), -1, "rounded 模式还在显示副字幕组：" + titles.join("/"));
    const backToAss = $("#view").querySelector('[data-field="mode"]');
    backToAss.value = "ass";
    backToAss.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(260);
    titles = groupTitles();
    assert.ok(titles.indexOf("主字幕") >= 0, "切回 ass 后主字幕组没回来：" + titles.join("/"));
    assert.ok(titles.indexOf("副字幕") >= 0, "切回 ass 后副字幕组没回来：" + titles.join("/"));
    assert.equal(titles.indexOf("圆角背景"), -1, "切回 ass 后圆角背景组还在：" + titles.join("/"));

    // 作用域条：全局页必须说清「改的是全局」
    const pill = view.querySelector("#styles-scope-pill");
    assert.ok(pill, "没有作用域标记");
    assert.equal(pill.textContent.trim(), "全局默认", "全局页作用域写错了：" + pill.textContent);

    const host = view.querySelector("#styles-canvas-host");
    assert.ok(host, "没有预览画布容器");
    assert.ok(host.querySelector("canvas"), "画布没建出来");

    // 改主字幕字号 → 400ms 后自动落盘（不再要求手动点保存）
    const sizeInput = [...view.querySelectorAll(".styles__num")].find(
      (n) => n.getAttribute("aria-label") === "字号" && n.getAttribute("data-face") === "primary"
    );
    assert.ok(sizeInput, "主字幕字号输入框没找到");
    const before = Number(sizeInput.value);
    sizeInput.value = String(before + 6);
    sizeInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick(80);
    assert.ok($("#view").textContent.indexOf("有改动未保存") >= 0, "改了值却没提示未保存");
    await tick(700);
    assert.ok($("#view").textContent.indexOf("有改动未保存") < 0, "自动保存没生效：还挂着未保存");
    const live = WB.pages.styles._internals.state;
    assert.equal(live.draft.primary.size, before + 6, "自动保存后的字号不对");
    assert.equal(live.dirty, false, "自动保存后 dirty 没清");

    // 精确预览：mock 不产真 PNG，页面必须给一句说明而不是破图
    const exact = [...$("#view").querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "精确预览"
    );
    assert.ok(exact, "没有精确预览按钮");
    exact.click();
    await tick(360);
    const renderBox = $("#view").querySelector("#styles-render");
    assert.ok(renderBox.textContent.trim().length > 0, "精确预览完没有任何说明");
    assert.equal($("#view").querySelectorAll(".styles__render-img").length, 0,
      "mock 下不该出现读不到的图片");
  });

  await check("样式页：项目作用域显示继承、改动建立独立覆盖、恢复继承回全局", async () => {
    const pid = "p_demo_1";
    WB.router.go("styles", { project_id: pid });
    await tick(520);
    let view = $("#view");
    let pill = view.querySelector("#styles-scope-pill");
    assert.ok(pill, "项目作用域没有标记");
    assert.equal(pill.textContent.trim(), "正在继承全局",
      "还没覆盖时该显示继承：" + pill.textContent);

    const sizeInput = [...view.querySelectorAll(".styles__num")].find(
      (n) => n.getAttribute("aria-label") === "字号" && n.getAttribute("data-face") === "primary"
    );
    assert.ok(sizeInput, "项目作用域没有主字幕字号输入框");
    sizeInput.value = "88";
    sizeInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick(800);
    view = $("#view");
    pill = view.querySelector("#styles-scope-pill");
    assert.equal(pill.textContent.trim(), "项目覆盖", "改动后没变成项目覆盖：" + pill.textContent);

    // 全局页不该被项目覆盖带跑
    WB.router.go("styles", {});
    await tick(520);
    const globalSize = WB.pages.styles._internals.state.draft.primary.size;
    assert.notEqual(globalSize, 88, "项目覆盖把全局改掉了");

    WB.router.go("styles", { project_id: pid });
    await tick(520);
    view = $("#view");
    const reset = [...view.querySelectorAll("button")].find(
      (b) => b.textContent.indexOf("恢复继承") >= 0
    );
    assert.ok(reset, "没有恢复继承按钮");
    reset.click();
    await tick(500);
    pill = $("#view").querySelector("#styles-scope-pill");
    assert.equal(pill.textContent.trim(), "正在继承全局",
      "恢复继承后没回到继承：" + pill.textContent);
  });

  await check("切片台批量导出：勾两条一起导、一条失败不挡另一条、重试能补上", async () => {
    WB.router.go("clipper", {});
    await tick(400);

    const picks = () => $("#view").querySelector(".clip-picks");
    assert.ok(picks(), "候选栏没有批量导出条");
    assert.ok(picks().textContent.indexOf("已选 0 条") >= 0, "初始不该有勾选");

    // 勾前两条
    const boxes = [...$("#view").querySelectorAll(".clip-card__pick")];
    assert.ok(boxes.length >= 2, "候选卡片上没有勾选框");
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    boxes[1].checked = true;
    boxes[1].dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(60);
    assert.ok(picks().textContent.indexOf("已选 2 条") >= 0, "勾了两条却没更新计数");

    const go = [...picks().querySelectorAll("button")].find(
      (b) => b.textContent.indexOf("批量导出") >= 0
    );
    assert.ok(go, "没有批量导出按钮");
    assert.ok(!go.disabled, "有勾选时批量导出不该禁用");
    go.click();
    // mock 批量任务 400/520ms 落地，队列轮询 900ms 一拍——等够两拍
    await tick(1700);

    // 这批两条：抬头写清条数，第二条故意失败
    const head = $("#view").querySelector(".exp-batch");
    assert.ok(head, "批量导出没有批次抬头");
    assert.ok(head.textContent.indexOf("这批 2 条") >= 0, "抬头条数不对：" + head.textContent);
    assert.ok(head.textContent.indexOf("1 失败") >= 0, "抬头没写失败数：" + head.textContent);

    const rows = [...$("#view").querySelectorAll(".exp-row")];
    const states = rows.map((r) => r.textContent);
    assert.ok(states.some((t) => t.indexOf("完成") >= 0), "没有成功的行：" + states.join(" | "));
    assert.ok(states.some((t) => t.indexOf("失败") >= 0), "没有失败的行：" + states.join(" | "));

    // 重试失败项：只有一条失败，重试后该行变成完成、抬头不再有"失败"
    const again = [...head.querySelectorAll("button")].find(
      (b) => b.textContent.indexOf("重试失败项") >= 0
    );
    assert.ok(again, "批次抬头没有重试失败项");
    again.click();
    await tick(1400);
    const after = [...$("#view").querySelectorAll(".exp-row")].map((r) => r.textContent);
    assert.ok(!after.some((t) => t.indexOf("失败") >= 0), "重试后仍有失败行：" + after.join(" | "));
    const head2 = $("#view").querySelector(".exp-batch");
    assert.ok(head2.textContent.indexOf("失败") < 0, "重试后抬头还写着失败：" + head2.textContent);
  });

  await check("合并页：加三个片段、上移下移反转、删除清空、预检表能读", async () => {
    WB.router.go("merge");
    await tick(400);
    const view = $("#view");

    // 空态：列表空、开始按钮禁用、预检写「加片段后自动预检」
    assert.ok(view.querySelector(".merge-empty"), "空列表没有空态文案");
    const startBtn = [...view.querySelectorAll("button")].find((b) => b.textContent === "开始合并");
    assert.ok(startBtn && startBtn.disabled, "空列表时开始合并应该是禁用的");

    // 加两条切片 + 一条素材库源片（规格不同，应出现差异表）
    const srcs = [...view.querySelectorAll(".merge-src")];
    assert.ok(srcs.length >= 3, "来源列表少于 3 条：" + srcs.length);
    srcs[0].click();
    srcs[1].click();
    await tick(600);
    let rows = [...view.querySelectorAll(".merge-row")];
    assert.equal(rows.length, 2, "加两条后顺序列表长度不对");
    assert.ok(rows[0].textContent.indexOf("1") === 0, "序号没从 1 开始：" + rows[0].textContent);

    // 预检：两条同规格 → 可以快速拼接
    let pfText = view.querySelector(".merge-table").textContent;
    assert.ok(pfText.indexOf("可以：参数一致") >= 0, "两条同规格却没说可以快速拼接：" + pfText);

    // 上移/下移/反转
    const actsOf = (i) => [...view.querySelectorAll(".merge-row")[i].querySelectorAll("button")];
    const names0 = [...view.querySelectorAll(".merge-row__name")].map((n) => n.textContent);
    actsOf(1)[0].click();
    await tick(200);
    const names1 = [...view.querySelectorAll(".merge-row__name")].map((n) => n.textContent);
    assert.equal(names1[0], names0[1], "上移后第一条应该是原来的第二条");
    assert.equal(names1[1], names0[0], "上移后第二条应该是原来的第一条");
    // 再下移回来，后面按原顺序断言
    actsOf(0)[1].click();
    await tick(200);

    const libRow = [...view.querySelectorAll(".merge-src")].find((b) => b.textContent.indexOf("source.mp4") >= 0);
    if (libRow) {
      libRow.click();
      await tick(600);
      pfText = view.querySelector(".merge-table").textContent;
      assert.ok(pfText.indexOf("规格差异") >= 0, "混入不同规格没出现差异表：" + pfText);
      assert.ok(pfText.indexOf("帧率") >= 0 || pfText.indexOf("高度") >= 0, "差异表没写具体项：" + pfText);
      // 规格不一致 → 快速拼接被禁、模式自动切精确
      const quick = view.querySelector('input[name="merge-mode"]');
      assert.ok(quick.disabled, "规格不一致时快速拼接应禁用");
      // 删掉这条，回到一致状态
      const last = [...view.querySelectorAll(".merge-row")].pop();
      [...last.querySelectorAll("button")].pop().click();
      await tick(600);
    }

    // 反转：顺序倒过来
    const before = [...view.querySelectorAll(".merge-row__name")].map((n) => n.textContent);
    [...view.querySelectorAll("button")].find((b) => b.textContent === "反转").click();
    await tick(600);
    const after = [...view.querySelectorAll(".merge-row__name")].map((n) => n.textContent);
    assert.equal(after.join("|"), before.slice().reverse().join("|"), "反转没生效");

    // 清空
    [...view.querySelectorAll("button")].find((b) => b.textContent === "清空").click();
    await tick(200);
    assert.equal(view.querySelectorAll(".merge-row").length, 0, "清空后还有行");
    assert.ok(view.querySelector(".merge-empty"), "清空后没有空态");
  });

  await check("合并页：点开始合并会提交任务并回报成片", async () => {
    WB.router.go("merge");
    await tick(400);
    const view = $("#view");

    const srcs = [...view.querySelectorAll(".merge-src")];
    srcs[0].click();
    srcs[1].click();
    await tick(700);

    const btn = [...view.querySelectorAll("button")].find((b) => b.textContent === "开始合并");
    assert.ok(btn && !btn.disabled, "两条片段都到位了，开始合并还是禁用");

    btn.click();
    await tick(80);
    // 提交后按钮立刻锁住，避免连点提交两份
    const busy = [...view.querySelectorAll("button")].find((b) => b.textContent.indexOf("合并中") === 0);
    assert.ok(busy && busy.disabled, "开始合并后按钮应该变成「合并中…」并禁用");

    await tick(900);
    const note = view.querySelector(".merge-flash:not(.merge-flash--error)");
    assert.ok(note && note.textContent.indexOf("合并完成") === 0, "没提示合并完成：" + (note && note.textContent));
    assert.ok(note.textContent.indexOf("2 段") >= 0, "完成提示里没写段数：" + note.textContent);
    const done = [...view.querySelectorAll("button")].find((b) => b.textContent === "开始合并");
    assert.ok(done && !done.disabled, "合并完成后按钮应该恢复可点");
  });

  await check("合并页：规格不一致时快速拼接禁用，精确重编码照样能合并", async () => {
    WB.router.go("merge");
    await tick(400);
    const view = $("#view");

    const srcs = [...view.querySelectorAll(".merge-src")];
    srcs[0].click();
    const lib = [...view.querySelectorAll(".merge-src")].find((b) => b.textContent.indexOf("source.mp4") >= 0);
    assert.ok(lib, "没有素材库源片可用");
    lib.click();
    await tick(700);

    const pf = view.querySelector(".merge-table").textContent;
    assert.ok(pf.indexOf("规格差异") >= 0, "差异没显示");
    // 规格不一致时这条只能叫"目标规格"：叫"统一规格"等于宣称它们已经统一了
    assert.ok(pf.indexOf("目标规格") >= 0, "不一致时规格行应写目标规格：" + pf.slice(0, 120));
    const quick = view.querySelector('input[name="merge-mode"]');
    assert.ok(quick.disabled, "快速拼接应禁用");

    const btn = [...view.querySelectorAll("button")].find((b) => b.textContent === "开始合并");
    assert.ok(btn && !btn.disabled, "有两条片段时按钮应可点");
    btn.click();
    await tick(1800);
    // 成功提示是第二个 .merge-flash（第一个是错误提示，平时 display:none）
    const note = view.querySelector(".merge-flash:not(.merge-flash--error)");
    assert.ok(note && note.textContent.indexOf("合并完成") >= 0, "精确模式没有报成功：" + (note && note.textContent));
  });

  await check("合并页：只有一条时不谎称规格不一致，手选模式不被预检改回去", async () => {
    WB.router.go("merge");
    await tick(400);
    const view = $("#view");

    // 页面 state 是模块级的，上一个用例留下的两条还在列表里——先清空再验"只有一条"
    const clear = [...view.querySelectorAll("button")].find((b) => b.textContent === "清空");
    if (clear) { clear.click(); await tick(300); }
    [...view.querySelectorAll(".merge-src")][0].click();
    await tick(600);
    // 只有一条时 can_quick 也是 false，但那不是"规格不一致"
    const flash = view.querySelector(".merge-flash:not(.merge-flash--error)");
    assert.ok(!flash || flash.textContent.indexOf("规格不一致") < 0,
      "只有一条时说成规格不一致：" + (flash && flash.textContent));
    const pf = view.querySelector(".merge-table").textContent;
    assert.ok(pf.indexOf("至少要两个片段") >= 0, "没有说清为什么不能拼接：" + pf.slice(0, 160));

    // 手动选精确后，再加一条一致规格的片段，预检不能替用户改回快速
    const precise = [...view.querySelectorAll('input[name="merge-mode"]')][1];
    precise.checked = true;
    precise.dispatchEvent(new dom.window.Event("change"));
    await tick(200);
    const srcs = [...view.querySelectorAll(".merge-src")];
    srcs[1].click();   // 换一条没加过的：点已加入的只会提示"已经在列表里了"
    await tick(700);
    const again = [...view.querySelectorAll('input[name="merge-mode"]')][1];
    assert.ok(again.checked, "预检把用户手选的精确模式改回去了");

    // 输出文件名要跟着段数走，不能勾了两段还挂着"合并_1段"
    const nameInput = [...view.querySelectorAll("input")].find((i) => (i.value || "").indexOf("合并_") === 0);
    assert.ok(nameInput && nameInput.value.indexOf("2段") >= 0, "文件名没跟上段数：" + (nameInput && nameInput.value));
  });

  await check("合并页：添加本地文件支持一次多选，按 | 拆开后全部进顺序表", async () => {
    WB.router.go("merge");
    await tick(400);
    const view = $("#view");
    const clear = [...view.querySelectorAll("button")].find((b) => b.textContent === "清空");
    if (clear) { clear.click(); await tick(200); }

    const realRpc = WB.rpc;
    const calls = [];
    WB.rpc = function (method, params, opts) {
      if (method === "fs.pick") {
        calls.push(params || {});
        return Promise.resolve({ path: "C:/local/a.mp4|C:/local/b.mp4" });
      }
      return realRpc.call(WB, method, params, opts);
    };
    [...view.querySelectorAll("button")].find((b) => b.textContent === "添加本地文件").click();
    await tick(800);
    WB.rpc = realRpc;

    assert.equal(calls.length, 1, "没有发起 fs.pick");
    assert.equal(calls[0].kind, "files", "合并页应该按多文件语义要路径：" + JSON.stringify(calls[0]));
    const names = [...view.querySelectorAll(".merge-row__name")].map((n) => n.textContent);
    assert.deepStrictEqual(names, ["a.mp4", "b.mp4"], "多选回来的路径没有全部进顺序表：" + names.join("|"));
  });

  await check("合并页：选过的分辨率和帧率会随提交传给后端", async () => {
    WB.router.go("merge");
    await tick(400);
    const view = $("#view");
    const clear = [...view.querySelectorAll("button")].find((b) => b.textContent === "清空");
    if (clear) { clear.click(); await tick(200); }

    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "fs.pick") return Promise.resolve({ path: "C:/local/a.mp4|C:/local/b.mp4" });
      return realRpc.call(WB, method, params, opts);
    };
    [...view.querySelectorAll("button")].find((b) => b.textContent === "添加本地文件").click();
    await tick(800);
    WB.rpc = realRpc;

    const selects = [...view.querySelectorAll("select")];
    assert.ok(selects.length >= 2, "没有分辨率和帧率下拉");
    selects[0].value = "1080";
    selects[0].dispatchEvent(new dom.window.Event("change"));
    selects[1].value = "30";
    selects[1].dispatchEvent(new dom.window.Event("change"));
    await tick(800);

    let started = null;
    const beforeStart = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "merge.start") { started = params || {}; }
      return beforeStart.call(WB, method, params, opts);
    };
    [...view.querySelectorAll("button")].find((b) => b.textContent === "开始合并").click();
    await tick(80);
    WB.rpc = beforeStart;

    assert.ok(started, "没有提交 merge.start");
    assert.equal(started.width, 1080, "宽度没传：" + JSON.stringify(started));
    assert.equal(started.height, 608, "高度没按 16:9 推：" + JSON.stringify(started));
    assert.equal(started.fps, 30, "帧率没传：" + JSON.stringify(started));
  });

  await check("合并页：有缺失文件时开始按钮禁用并提示先移出列表", async () => {
    WB.router.go("merge");
    await tick(400);
    const view = $("#view");
    const clear = [...view.querySelectorAll("button")].find((b) => b.textContent === "清空");
    if (clear) { clear.click(); await tick(200); }

    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "fs.pick") return Promise.resolve({ path: "C:/local/a.mp4|C:/local/b.mp4" });
      if (method === "merge.preflight") {
        return realRpc.call(WB, method, params, opts).then(function (data) {
          data.missing = [{ path: "C:/local/gone.mp4", name: "gone.mp4" }];
          return data;
        });
      }
      return realRpc.call(WB, method, params, opts);
    };
    [...view.querySelectorAll("button")].find((b) => b.textContent === "添加本地文件").click();
    await tick(900);
    WB.rpc = realRpc;

    const table = view.querySelector(".merge-table").textContent;
    assert.ok(table.indexOf("1 个不在") >= 0, "预检没显示缺失数：" + table.slice(0, 160));
    const start = [...view.querySelectorAll("button")].find((b) => b.textContent === "开始合并");
    assert.ok(start && start.disabled, "有缺失文件时开始按钮应该禁用");
    assert.ok((start.title || "").indexOf("标红") >= 0, "禁用原因没写在 title：" + start.title);
  });

  await check("合并页：输出目录路径按钮能选文件夹，预检不再把手选目录盖回默认", async () => {
    WB.router.go("merge");
    await tick(400);
    const view = $("#view");
    const st = WB.pages.merge._internals.state;
    // 模块级 state 跨用例保留：显式清干净，别让上一个用例的目录漏进来
    st.order = []; st.preflight = null; st.outDir = ""; st.outDirManual = false;
    st.lastMergeId = ""; st.lastOutput = "";
    WB.router.go("merge");
    await tick(300);

    const pathBtn = () => view.querySelector(".merge-outdir-path");
    assert.ok(pathBtn(), "输出目录没有做成按钮");
    assert.equal(pathBtn().tagName, "BUTTON", "输出目录应该是按钮而不是只读输入框");
    assert.ok(pathBtn().textContent.indexOf("选择输出目录") >= 0,
      "空态没有可点的占位文案：" + pathBtn().textContent);

    // 加两段，预检给出默认目录
    const srcs = [...view.querySelectorAll(".merge-src")];
    srcs[0].click();
    srcs[1].click();
    await tick(700);
    assert.ok(pathBtn().textContent.indexOf("merge") >= 0,
      "预检后没显示默认输出目录：" + pathBtn().textContent);

    // 点路径按钮：走 fs.pick 的 dir 语义
    const calls = [];
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "fs.pick") {
        calls.push(params || {});
        return Promise.resolve({ path: "D:/chosen/out" });
      }
      return realRpc.call(WB, method, params, opts);
    };
    pathBtn().click();
    await tick(300);
    WB.rpc = realRpc;

    assert.equal(calls.length, 1, "没有发起 fs.pick");
    assert.equal(calls[0].kind, "dir", "选输出目录要按 dir 语义要路径：" + JSON.stringify(calls[0]));
    assert.equal(pathBtn().textContent, "D:/chosen/out", "选完路径没显示出来");
    assert.equal(pathBtn().title, "D:/chosen/out", "完整路径没放进 title");

    // 再加一段触发预检：手选目录不能被默认值盖回去
    [...view.querySelectorAll(".merge-src")][2].click();
    await tick(800);
    assert.equal(pathBtn().textContent, "D:/chosen/out", "预检把手选的输出目录盖回去了");

    // 提交时传的就是手选目录
    let started = null;
    const beforeStart = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "merge.start") started = params || {};
      return beforeStart.call(WB, method, params, opts);
    };
    [...view.querySelectorAll("button")].find((b) => b.textContent === "开始合并").click();
    await tick(120);
    WB.rpc = beforeStart;
    assert.ok(started, "没有提交 merge.start");
    assert.equal(started.out_dir, "D:/chosen/out", "提交的 out_dir 不是手选目录：" + JSON.stringify(started));
    await tick(1400);
  });

  await check("合并页：取消选择输出目录不改原值，也不报错", async () => {
    WB.router.go("merge");
    await tick(300);
    const view = $("#view");
    const st = WB.pages.merge._internals.state;
    st.order = []; st.preflight = null; st.outDir = "D:/keep/me"; st.outDirManual = true;
    st.lastMergeId = ""; st.lastOutput = "";
    WB.router.go("merge");
    await tick(300);

    const pathBtn = view.querySelector(".merge-outdir-path");
    assert.equal(pathBtn.textContent, "D:/keep/me");

    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "fs.pick") return Promise.resolve({ path: null });
      return realRpc.call(WB, method, params, opts);
    };
    pathBtn.click();
    await tick(300);
    WB.rpc = realRpc;

    assert.equal(pathBtn.textContent, "D:/keep/me", "取消选择把已选目录清掉了");
    const err = view.querySelector(".merge-flash--error");
    assert.ok(!err || err.style.display === "none" || !err.textContent,
      "取消选择不该报错：" + (err && err.textContent));
  });

  await check("合并页：合并成功后才能打开输出目录，且按 merge_id 打开", async () => {
    WB.router.go("merge");
    await tick(300);
    const view = $("#view");
    const st = WB.pages.merge._internals.state;
    st.order = []; st.preflight = null; st.outDir = ""; st.outDirManual = false;
    st.lastMergeId = ""; st.lastOutput = "";
    WB.router.go("merge");
    await tick(300);

    const openBtn = () => [...view.querySelectorAll("button")]
      .find((b) => b.textContent === "打开输出目录");
    assert.ok(openBtn(), "没有「打开输出目录」按钮");
    assert.ok(openBtn().disabled, "还没合并，打开按钮不该可点");

    const srcs = [...view.querySelectorAll(".merge-src")];
    srcs[0].click();
    srcs[1].click();
    await tick(700);
    [...view.querySelectorAll("button")].find((b) => b.textContent === "开始合并").click();
    await tick(1600);

    assert.ok(!openBtn().disabled, "合并成功了，打开按钮还是禁用");

    const opened = [];
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "merge.reveal_output") {
        opened.push(params || {});
        return Promise.resolve({ path: "C:/mock/export/merge" });
      }
      return realRpc.call(WB, method, params, opts);
    };
    openBtn().click();
    await tick(200);
    WB.rpc = realRpc;

    assert.equal(opened.length, 1, "没有调用 merge.reveal_output");
    assert.ok(opened[0].merge_id, "打开时没带 merge_id：" + JSON.stringify(opened[0]));
    assert.ok(!("path" in opened[0]), "不该把路径递给后端：" + JSON.stringify(opened[0]));
  });

  await check("合并页：打开输出目录失败时错误可见，不静默吞掉", async () => {
    WB.router.go("merge");
    await tick(300);
    const view = $("#view");
    const st = WB.pages.merge._internals.state;
    st.order = []; st.preflight = null; st.lastMergeId = "mg_mock_999"; st.lastOutput = "";
    WB.router.go("merge");
    await tick(300);

    const openBtn = [...view.querySelectorAll("button")]
      .find((b) => b.textContent === "打开输出目录");
    assert.ok(openBtn && !openBtn.disabled, "有上次合并记录时打开按钮应可点");

    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "merge.reveal_output") {
        const err = new Error("成片和它所在的目录都不在了");
        err.code = "NOT_FOUND";
        return Promise.reject(err);
      }
      return realRpc.call(WB, method, params, opts);
    };
    openBtn.click();
    await tick(200);
    WB.rpc = realRpc;

    const flash = view.querySelector(".merge-flash--error");
    assert.ok(flash && flash.style.display !== "none" && flash.textContent.indexOf("不在了") >= 0,
      "打开失败没有可见错误：" + (flash && flash.textContent));
  });

  await check("合并页：清空列表把输出目录和打开按钮一起复位", async () => {
    WB.router.go("merge");
    await tick(300);
    const view = $("#view");
    const st = WB.pages.merge._internals.state;
    st.order = []; st.preflight = null; st.outDir = ""; st.outDirManual = false;
    st.lastMergeId = ""; st.lastOutput = "";
    WB.router.go("merge");
    await tick(300);

    const srcs = [...view.querySelectorAll(".merge-src")];
    srcs[0].click();
    await tick(600);
    const st2 = WB.pages.merge._internals.state;
    st2.outDir = "D:/hand/picked";
    st2.outDirManual = true;
    st2.lastMergeId = "mg_mock_1";
    WB.pages.merge._internals.refreshPreflight();
    await tick(600);

    const pathBtn = view.querySelector(".merge-outdir-path");
    assert.equal(pathBtn.textContent, "D:/hand/picked");

    [...view.querySelectorAll("button")].find((b) => b.textContent === "清空").click();
    await tick(300);

    assert.ok(pathBtn.textContent.indexOf("选择输出目录") >= 0,
      "清空后输出目录没复位：" + pathBtn.textContent);
    assert.equal(WB.pages.merge._internals.state.outDirManual, false, "清空后手选标记没复位");
    assert.equal(WB.pages.merge._internals.state.lastMergeId, "", "清空后还留着上次合并 id");
    const openBtn = [...view.querySelectorAll("button")]
      .find((b) => b.textContent === "打开输出目录");
    assert.ok(openBtn && openBtn.disabled, "清空后打开按钮应该禁用");
  });

  await check("合并页：切到别的页再回来，手选输出目录还在", async () => {
    WB.router.go("merge");
    await tick(300);
    const st = WB.pages.merge._internals.state;
    st.order = []; st.preflight = null; st.outDir = ""; st.outDirManual = false;
    st.lastMergeId = ""; st.lastOutput = "";
    WB.router.go("merge");
    await tick(300);

    const view = $("#view");
    [...view.querySelectorAll(".merge-src")][0].click();
    await tick(500);
    const st2 = WB.pages.merge._internals.state;
    st2.outDir = "E:/keep/across-pages";
    st2.outDirManual = true;

    WB.router.go("library");
    await tick(300);
    WB.router.go("merge");
    await tick(400);

    const pathBtn = $("#view").querySelector(".merge-outdir-path");
    assert.equal(pathBtn.textContent, "E:/keep/across-pages",
      "切页回来手选目录丢了：" + pathBtn.textContent);
  });

  await check("合并页：长任务不会在 12 分钟假装失败", async () => {
    // 现场 bug：轮询到 900 次（12 分钟）就静默停下，按钮永远显示「合并中…」，
    // 而那次合并实际跑了 20 分钟才成功。
    const poll = WB._mergePoll;
    assert.ok(poll, "没暴露轮询策略（WB._mergePoll）");
    assert.ok(poll.limit > 0 && poll.hard > poll.limit, "阈值不合理");
    assert.equal(poll.gaveUp(poll.limit + 1), false, "刚到 12 分钟就放弃了");
    assert.equal(poll.gaveUp(poll.limit + 200), false, "还在正常区间就放弃了");
    assert.equal(poll.gaveUp(poll.hard + 1), true, "到了硬上限也不放手");
    assert.ok(poll.delay(1) < poll.slow, "正常阶段不该已经是慢速");
    assert.equal(poll.delay(poll.limit + 1), poll.slow, "过了 12 分钟没有放慢节奏");
  });

  await check("合并页：任务结束事件能把界面收尾（轮询兜底）", async () => {
    WB.router.go("merge");
    await tick(300);
    const view = $("#view");
    const st = WB.pages.merge._internals.state;
    const api = WB.pages.merge._internals;

    st.order = []; st.preflight = null;
    st.lastMergeId = ""; st.lastOutput = "";
    st.running = true; st.jobId = "job_merge_event"; st.progress = 0.4;
    api.watchJob("job_merge_event");

    window.__wbEvent("job.finished", JSON.stringify({
      id: "job_merge_event",
      status: "succeeded",
      result: { merge_id: "mg_event", path: "C:/mock/out/x.mp4", name: "x.mp4", count: 2 },
      error: null,
      job: { id: "job_merge_event", type: "merge.run", status: "succeeded", progress: 1 }
    }));
    await tick(120);

    assert.equal(st.running, false, "任务结束了页面还在「合并中」");
    assert.equal(st.jobId, "", "任务结束后还留着 jobId");
    assert.equal(st.lastMergeId, "mg_event", "事件里的 merge_id 没写进页面");
    assert.ok(view.textContent.indexOf("合并完成：x.mp4（2 段）") >= 0,
      "完成提示没出现：" + view.textContent);
    const openBtn = [...view.querySelectorAll("button")]
      .find((b) => b.textContent === "打开输出目录");
    assert.ok(openBtn && !openBtn.disabled, "事件收尾后打开按钮仍禁用");
    api.unwatchJob();
  });

  // 44/45 号之后：关于页的日志与诊断包
  await check("设置页关于分区：显示日志目录、导出诊断包、复制最近日志", async () => {
    WB.router.go("settings", { section: "about" });
    await tick(100);
    const view = window.document.querySelector("#settings-body");
    const about = view.querySelector(".settings__about");
    assert.ok(about, "没有关于分区");
    const labels = [...about.querySelectorAll(".field__label")].map((n) => n.textContent);
    assert.deepStrictEqual(
      labels,
      ["版本", "日志目录", "排障"],
      "关于分区字段不对：" + labels.join("/")
    );
    await tick(60);
    const version = about.querySelector(".settings__row-actions .muted").textContent;
    assert.ok(/VideoWorkbench 0\.1\.0/.test(version), "版本没显示出来：" + version);
    const dirText = [...about.querySelectorAll(".muted")].map((n) => n.textContent).join(" | ");
    assert.ok(dirText.indexOf("logs") >= 0, "日志目录没显示：" + dirText);

    const buttons = [...about.querySelectorAll("button")];
    const exportBtn = buttons.find((b) => b.textContent === "导出诊断包");
    assert.ok(exportBtn, "没有导出诊断包按钮");
    exportBtn.click();
    await tick(120);
    const notes = about.textContent;
    assert.ok(notes.indexOf("diagnostics") >= 0 && notes.indexOf("KB") >= 0, "导出后没有落点提示：" + notes);
  });


  await check("切片台音轨：选 BGM、改音量、关闪避、淡入淡出都随导出一起发出去", async () => {
    const calls = [];
    const realRpc = window.WB.rpc;
    window.WB.rpc = function (method, params, opts) {
      calls.push({ method: method, params: params });
      if (method === "fs.pick") {
        return Promise.resolve({ path: "D:/music/lofi.mp3" });
      }
      return realRpc.call(window.WB, method, params, opts);
    };
    try {
      WB.router.go("clipper", {});
      await tick(400);
      const view = $("#view");
      const box = () => view.querySelector(".exp-form__audio");
      assert.ok(box(), "导出面板没有音轨区");

      // 默认值：25% 音量、开闪避、淡入淡出 200ms（0.2 秒可配的默认档）
      assert.ok(box().querySelector(".exp-form__audio-hint").textContent.indexOf("音量 25%") >= 0,
        "默认音量不是 25%：" + box().textContent);
      assert.ok(box().querySelector(".exp-form__audio-hint").textContent.indexOf("200 ms") >= 0,
        "默认没带淡入淡出 200ms：" + box().textContent);
      assert.strictEqual(box().querySelector(".exp-form__bgm-duck").checked, true,
        "人声闪避默认应该是开着的");

      // 选一首：走 fs.pick(kind=audio)，选完要显示文件名而不是整条路径
      const pick = [...box().querySelectorAll("button")].find(
        (b) => b.textContent.indexOf("选一首") >= 0
      );
      assert.ok(pick, "没有选背景音乐按钮");
      pick.click();
      await tick(150);
      assert.ok(calls.some((c) => c.method === "fs.pick" && c.params.kind === "audio"),
        "选文件没按音频类型调 fs.pick");
      assert.ok(view.querySelector(".exp-form__bgm-name").textContent.indexOf("lofi.mp3") >= 0,
        "选完没显示文件名：" + view.querySelector(".exp-form__bgm-name").textContent);

      // 改音量到 40%、关掉闪避
      const volume = view.querySelector(".exp-form__bgm-volume");
      volume.value = "40";
      volume.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      const duck = view.querySelector(".exp-form__bgm-duck");
      duck.checked = false;
      duck.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await tick(60);
      const hint = view.querySelector(".exp-form__audio-hint").textContent;
      assert.ok(hint.indexOf("音量 40%") >= 0, "音量改了但文案没跟上：" + hint);
      assert.ok(hint.indexOf("不闪避") >= 0, "关掉闪避后文案没说明：" + hint);

      // 导出：四个参数必须原样发出去（少一个后端就按配置静默替换）
      const go = [...view.querySelectorAll(".exp-form button")].find(
        (b) => b.textContent.indexOf("导出这一段") >= 0
      );
      go.click();
      await tick(200);
      const sent = calls.filter((c) => c.method === "clip.export").pop();
      assert.ok(sent, "没有发出 clip.export");
      assert.strictEqual(sent.params.bgm, "D:/music/lofi.mp3", "bgm 没带上：" + JSON.stringify(sent.params));
      assert.strictEqual(sent.params.bgm_volume, 40, "音量没带上：" + sent.params.bgm_volume);
      assert.strictEqual(sent.params.bgm_duck, false, "闪避开关没带上：" + sent.params.bgm_duck);
      assert.strictEqual(sent.params.fade_ms, 200, "淡入淡出没带上：" + sent.params.fade_ms);
    } finally {
      window.WB.rpc = realRpc;
    }
  });

  await check("切片台交付：三个通道都能点、进剪映草稿箱要显式勾、结果给路径与说明", async () => {
    const calls = [];
    const realRpc = window.WB.rpc;
    window.WB.rpc = function (method, params, opts) {
      calls.push({ method: method, params: params });
      return realRpc.call(window.WB, method, params, opts);
    };
    try {
      // 前面的用例进过切片台，通道信息可能已经缓存过；清掉才能证明是这一页自己取的
      const internals = WB.pages.clips._internals;
      if (internals && internals.state) internals.state().nle = null;
      WB.router.go("clipper", {});
      await tick(500);
      const view = $("#view");
      const box = () => view.querySelector(".exp-form__deliver");
      assert.ok(box(), "导出面板没有交付区");

      // 通道信息必须真取一次：写死文案的话，没装剪映的机器也会显示"放进草稿箱"
      assert.ok(
        calls.some((c) => c.method === "nle.info"),
        "没调过 nle.info，通道与是否装剪映都无从得知"
      );
      const btns = () => [...box().querySelectorAll(".exp-form__deliver-btn")];
      assert.strictEqual(btns().length, 3, "通道数不对：" + btns().map((b) => b.textContent).join("/"));
      assert.strictEqual(
        btns().map((b) => b.dataset.channel).join(","),
        "jianying,otio,bundle",
        "三个通道的身份/顺序不对"
      );
      assert.ok(box().querySelector(".exp-form__place"), "检测到剪映却没给「放进草稿箱」的勾");
      assert.ok(
        box().textContent.indexOf("字幕样式不跟随") >= 0,
        "没写清字幕样式不跟随：" + box().textContent.slice(0, 200)
      );

      // 默认不勾：点剪映只写项目目录，不许动人家的草稿箱
      btns()[0].click();
      await tick(1000);
      const first = calls.filter((c) => c.method === "clip.deliver").pop();
      assert.ok(first, "没发出 clip.deliver");
      assert.strictEqual(first.params.channel, "jianying");
      assert.strictEqual(first.params.place_in_app, false, "默认就去改别人的草稿箱了");
      const shown = box().querySelector(".exp-form__deliver-path");
      assert.ok(shown, "交付完成没给路径");
      assert.ok(shown.textContent.indexOf("export") >= 0, "路径不像落到了项目 export：" + shown.textContent);

      // 勾上再交付 → place_in_app 必须为真，并且提示改成"已放进草稿箱"
      const place = box().querySelector(".exp-form__place");
      place.checked = true;
      place.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await tick(80);
      btns()[0].click();
      await tick(1000);
      const second = calls.filter((c) => c.method === "clip.deliver").pop();
      assert.strictEqual(second.params.place_in_app, true, "勾了却没把 place_in_app 带上");
      assert.ok(
        box().textContent.indexOf("已放进剪映草稿箱") >= 0,
        "勾了之后提示没变：" + box().textContent.slice(0, 200)
      );

      // 达芬奇 OTIO：通道名要对，路径后缀要是 .otio
      btns()[1].click();
      await tick(1000);
      const third = calls.filter((c) => c.method === "clip.deliver").pop();
      assert.strictEqual(third.params.channel, "otio");
      assert.ok(
        box().querySelector(".exp-form__deliver-path").textContent.indexOf(".otio") >= 0,
        "OTIO 通道没给 .otio 路径"
      );

      // 降级包：必须说清包里放的是整段源视频还是成片
      btns()[2].click();
      await tick(1000);
      const fourth = calls.filter((c) => c.method === "clip.deliver").pop();
      assert.strictEqual(fourth.params.channel, "bundle");
      assert.ok(
        box().textContent.indexOf("整段源视频") >= 0,
        "降级包没说明用的是源视频：" + box().textContent.slice(0, 240)
      );
    } finally {
      window.WB.rpc = realRpc;
    }
  });

  await check("首次检查页：六件事三态齐全，跳过之后不再弹", async () => {
    const calls = [];
    const realRpc = window.WB.rpc;
    // 记下这一步真正发了什么：跳过必须真的告诉后端，只在界面上关掉等于没记
    window.WB.rpc = function (method, params, opts) {
      calls.push({ method: method, params: params });
      return realRpc.call(window.WB, method, params, opts);
    };
    try {
      WB.router.go("onboard");
      await tick(150);
      const view = $("#view");
      const panel = view.querySelector(".onb-panel");
      assert.ok(panel, "向导面板没渲染");

      const rows = [...panel.querySelectorAll(".onb-row")];
      assert.strictEqual(rows.length, 6, `应该是六件事，实际 ${rows.length}`);
      assert.strictEqual(rows.map((row) => row.dataset.step).join(","),
        "webview2,ffmpeg,model,bili,llm,cuda", "六件事的顺序/身份不对");
      // 第六项是 CUDA 转录：默认演示机没有 N 卡，应显示 CPU 兜底而不是空白
      assert.ok(rows[5].textContent.indexOf("CUDA 转录") >= 0, "第六项不是 CUDA 转录：" + rows[5].textContent);
      assert.ok(rows[5].textContent.indexOf("未检测到 NVIDIA 显卡") >= 0, "CUDA 项没说明 CPU 兜底：" + rows[5].textContent);

      // 三态都要出现：少一种说明 status→文案映射断了（截图里会看不出差别）
      const pills = rows.map((row) => row.querySelector(".onb-pill").textContent);
      assert.ok(pills.indexOf("就绪") >= 0, "没有 ok 态：" + pills.join("/"));
      assert.ok(pills.indexOf("待设置") >= 0, "没有 todo 态：" + pills.join("/"));
      assert.ok(pills.indexOf("缺失") >= 0, "没有 missing 态：" + pills.join("/"));

      // 有待处理项时汇总必须点名缺什么，只说"未就绪"等于没说
      const sum = panel.querySelector(".onb-sum");
      assert.ok(sum.textContent.indexOf("还差") >= 0, "汇总没说缺什么：" + sum.textContent);
      assert.strictEqual(sum.classList.contains("is-ready"), false);

      // 「先这样，进去试试」永远可点：缺模型/缺 key 也拦人，是把能用的功能一起锁掉
      const startBtn = window.document.getElementById("onb-done");
      assert.ok(startBtn && !startBtn.disabled, "主按钮被禁用了");

      const skipBtn = window.document.getElementById("onb-skip");
      assert.ok(skipBtn, "没有跳过按钮");
      skipBtn.click();
      await tick(150);
      assert.ok(
        calls.some((c) => c.method === "app.onboard.done" && c.params && c.params.skipped === true),
        "跳过没调 app.onboard.done(skipped=true)，下次还会弹"
      );

      // 已看过的机器不该再弹（否则每次启动都骚扰）
      const shown = await window.WB.onboard.maybeShow({ onboarded: true });
      assert.strictEqual(shown, false, "onboarded=true 时仍然弹了向导");
    } finally {
      window.WB.rpc = realRpc;
    }
  });

  await check("下载兜底：失败批次能看见、装了 BBDown 才有「用 BBDown 重试」、点了把 backend 传下去", async () => {
    const calls = [];
    const realRpc = window.WB.rpc;
    window.WB.rpc = function (method, params, opts) {
      calls.push({ method: method, params: params });
      return realRpc.call(window.WB, method, params, opts);
    };
    try {
      window.__wbRetried = null;
      WB.pages.newtask._resetRecent();
      WB.router.go("newtask", {});
      await tick(600);
      const view = $("#view");

      // 后端体检必须真取一次：写死"已装 BBDown"会让没装的机器点出一个假按钮
      assert.ok(
        calls.some((c) => c.method === "download.backends"),
        "没调过 download.backends"
      );

      const rows = [...view.querySelectorAll(".nt-recent__row")];
      assert.ok(rows.length >= 1, "没有最近下载记录");

      // 每行左侧那一格要写人认得的批次名（target_title），不是一串 job id。
      // 对照物取 job.list 的原文：渲染值必须等于载荷里的 target_title，且不许退回裸 id。
      const batchJobs = (await window.WB.rpc("job.list", {}, { silent: true })).filter(
        (job) => String(job.type || "") === "download.batch"
      );
      assert.ok(batchJobs.length >= 1, "job.list 里没有 download.batch，用例前提不成立");
      const wantTitle = String(batchJobs[0].target_title || "").trim();
      assert.ok(wantTitle, "夹具里的批次没有 target_title，用例前提不成立");

      const idNodes = [...view.querySelectorAll(".nt-recent__id")];
      assert.strictEqual(
        idNodes.length,
        rows.length,
        "每行都该有一个 .nt-recent__id，实际 " + idNodes.length + " 个 / " + rows.length + " 行"
      );
      assert.strictEqual(
        idNodes[0].textContent,
        wantTitle,
        "最近下载那行显示的不是批次名：" + idNodes[0].textContent
      );
      assert.ok(
        idNodes[0].textContent.indexOf(String(batchJobs[0].id)) < 0,
        "批次名那一格退回了裸 id：" + idNodes[0].textContent
      );
      assert.strictEqual(
        idNodes[0].getAttribute("title"),
        wantTitle + " (" + batchJobs[0].id + ")",
        "悬停提示该是「批次名 (id)」，实际 " + idNodes[0].getAttribute("title")
      );

      const failedRow = rows.filter((row) => row.textContent.indexOf("失败") >= 0)[0];
      assert.ok(failedRow, "失败批次没显示出来：" + rows.map((r) => r.textContent).join(" | "));

      const bbBtn = failedRow.querySelector(".nt-recent__bbdown");
      assert.ok(bbBtn, "装了 BBDown 却没给「用 BBDown 重试」");
      assert.ok(bbBtn.textContent.indexOf("BBDown") >= 0, "按钮文案不对：" + bbBtn.textContent);

      bbBtn.click();
      await tick(400);
      const retried = window.__wbRetried;
      assert.ok(retried, "点了按钮却没发 download.retry_failed");
      assert.strictEqual(retried.backend, "bbdown", "重试时没带 backend=bbdown");
      assert.ok(retried.id, "重试没带任务 id");

      // 设置页也要能看见后端状态（P1-08 验收第①条）
      WB.router.go("settings", { section: "process" });
      await tick(500);
      const dots = [...$("#view").querySelectorAll(".settings__backend")];
      assert.ok(dots.length >= 2, "设置页没有后端体检两行：" + dots.length);
      assert.ok(
        $("#view").textContent.indexOf("默认后端") >= 0,
        "设置页没说默认走哪个后端"
      );
    } finally {
      window.WB.rpc = realRpc;
    }
  });

  await check("设置页：额外请求头按「名字: 值」填，存成对象", async () => {
    // 有些网关要私有请求头（opencode 的 x-opencode-session、Azure 的 api-version）。
    // 界面上是一行一个，配置里必须是对象——两边都要转对。
    WB.router.go("settings", { section: "llm" });
    await tick(100);
    const body = window.document.querySelector("#settings-body");
    const labels = [...body.querySelectorAll(".field__label")].map((n) => n.textContent.trim());
    assert.ok(labels.indexOf("额外请求头") >= 0, "模型分区里没有「额外请求头」，现有字段：" + labels.join("/"));

    const field = [...body.querySelectorAll(".field")].find((f) => {
      const l = f.querySelector(".field__label");
      return l && l.textContent.trim() === "额外请求头";
    });
    const area = field.querySelector("textarea");
    assert.ok(area, "额外请求头不是一个多行输入框");

    area.value = "x-opencode-session: wb-test{0}api-version: 2024-02-01".replace("{0}", String.fromCharCode(10));
    area.dispatchEvent(new window.Event("input", { bubbles: true }));
    await tick(40);

    const bar = window.document.querySelector(".settings__bar");
    assert.ok(bar && bar.textContent.indexOf("待保存") >= 0, "填了请求头却没标脏");

    const puts = [];
    const realRpc = window.WB.rpc;
    window.WB.rpc = function (method, params, opts) {
      if (method === "app.settings.put") puts.push(params || {});
      return realRpc.call(window.WB, method, params, opts);
    };
    try {
      const saveBtn = [...window.document.querySelectorAll("button")].find(
        (b) => b.textContent.trim() === "保存"
      );
      saveBtn.click();
      await tick(150);
    } finally {
      window.WB.rpc = realRpc;
    }
    const patch = puts.length ? puts[puts.length - 1].values || {} : {};
    const headers = (patch.llm || {}).extra_headers;
    assert.ok(headers && typeof headers === "object", "提交里没有 llm.extra_headers 对象：" + JSON.stringify(patch).slice(0, 120));
    assert.strictEqual(Object.keys(headers).length, 2, "应解析出两个头，实际 " + JSON.stringify(headers));
    assert.strictEqual(headers["api-version"], "2024-02-01");
  });

  // 状态条曾经恒为 0，两处都错：任务行的类型列叫 type（前端按 kind 读，永远是空串），
  // 而且统计发生在合并事件之前（新任务那一刻永远是 0）。这两条钉住映射与统计本身。
  // 分类从三格扩到八格（app.js 的 JOB_CATEGORIES / jobBucket）：八格每一格都得有真实
  // 类型落进去，否则底栏与 Chips 里那一格永远是 0，等于摆了一个死格子。
  // 次序也钉住两条：subtitle.export 必须先于 subtitle 前缀落「导出」，
  // transcribe.cuda.install 必须先于 transcribe 前缀落「系统」——反了就静默错格。
  await check("状态条：把任务行按 type 分到八格里", () => {
    assert.strictEqual(WB._jobBucket({ type: "download.item" }), "download");
    assert.strictEqual(WB._jobBucket({ type: "download.batch" }), "download");
    assert.strictEqual(WB._jobBucket({ type: "transcribe.run" }), "transcribe");
    assert.strictEqual(WB._jobBucket({ type: "subtitle.optimize" }), "subtitle");
    assert.strictEqual(WB._jobBucket({ type: "summary.run" }), "summary");
    assert.strictEqual(WB._jobBucket({ type: "clip.analyze" }), "clip");
    // clip.export 落「切片」不落「导出」：jobBucket 里 clip 前缀那一条排在 EXPORT_PREFIXES
    // 之前，所以前缀表里的 "clip.export" 这一项永远轮不到它。现状如此，钉住它 —— 免得哪天
    // 有人以为改前缀表就能把「导出切片」挪到导出格。
    assert.strictEqual(
      WB._jobBucket({ type: "clip.export" }),
      "clip",
      "clip.export 该落「切片」（clip 前缀先于 EXPORT_PREFIXES），实际 " + WB._jobBucket({ type: "clip.export" })
    );
    assert.strictEqual(WB._jobBucket({ type: "merge.run" }), "merge");
    assert.strictEqual(WB._jobBucket({ type: "dev.demo" }), "system");
    assert.strictEqual(WB._jobBucket({ type: "model.download" }), "system");
    assert.strictEqual(WB._jobBucket({ type: "cuda.install" }), "system");
    assert.strictEqual(WB._jobBucket({ type: "transcribe.cuda.install" }), "system");

    // 两条优先级：先命中特例，不能被前缀抢走
    assert.strictEqual(
      WB._jobBucket({ type: "subtitle.export" }),
      "export",
      "subtitle.export 被 subtitle 前缀抢走了"
    );
    assert.strictEqual(
      WB._jobBucket({ type: "transcribe.cuda.install" }),
      "system",
      "transcribe.cuda.install 被 transcribe 前缀抢走了"
    );
    // EXPORT_PREFIXES 里的视频导出：前缀表里没有 video，只能靠这张表落「导出」
    assert.strictEqual(
      WB._jobBucket({ type: "video.export" }),
      "export",
      "video.export 没落进导出（EXPORT_PREFIXES 漏了？）"
    );

    assert.strictEqual(WB._jobBucket({ kind: "download.item" }), "download", "老字段 kind 也该认");
    assert.strictEqual(WB._jobBucket(null), null, "空行不该炸");
    assert.strictEqual(WB._jobBucket({ type: "" }), null, "空 type 不该算进任何一格");
    // 认不出来的类型不进任何一格，但 Chips 的「全部」照样看得到它
    assert.strictEqual(WB._jobBucket({ type: "unknown.thing" }), null);
  });

  await check("状态条：只数 running/queued，八格各算各的，单集批次整行不占格", async () => {
    const counts = WB._countJobs([
      { id: "a", type: "download.item", status: "running" },
      // 多集批次：父任务是这一批唯一能看总进度的行，算进「下载」
      { id: "b", type: "download.batch", status: "queued", batch_total: 3 },
      // 单集批次：子任务已经逐集列着，父任务再来一行就是同一集数两次，整行不算
      { id: "c", type: "download.batch", status: "running", batch_total: 1 },
      { id: "d", type: "download.item", status: "succeeded" },
      { id: "e", type: "transcribe.run", status: "running" },
      { id: "f", type: "merge.run", status: "running" },
      { id: "g", type: "clip.export", status: "failed" },
      { id: "h", type: "dev.demo", status: "queued" },
      { id: "i", type: "summary.run", status: "canceled" },
    ]);

    // 八格必须一key不差。多出个 all 就会让底栏把「全部」也拼进文案里
    assert.deepStrictEqual(
      Object.keys(counts).sort(),
      ["clip", "download", "export", "merge", "subtitle", "summary", "system", "transcribe"],
      "统计键集不是那八格：" + Object.keys(counts).join(",")
    );
    assert.ok(!Object.prototype.hasOwnProperty.call(counts, "all"), "统计里不该有 all 这一格");

    assert.strictEqual(counts.download, 2, "下载应是 2（单集批次整行不算），实际 " + counts.download);
    assert.strictEqual(counts.transcribe, 1, "转录应是 1，实际 " + counts.transcribe);
    assert.strictEqual(
      counts.merge,
      1,
      "merge.run 该落「合并」这格，实际 " + counts.merge
    );
    assert.strictEqual(
      counts.export,
      0,
      "合并不再算导出：counts.export 应为 0，实际 " + counts.export
    );
    assert.strictEqual(counts.system, 1, "演示任务该落「系统」，实际 " + counts.system);
    // succeeded / failed / canceled 一条都不许算
    assert.strictEqual(counts.summary, 0, "已取消的任务不该计数，实际 " + counts.summary);
    assert.strictEqual(counts.clip, 0, "失败的任务不该计数，实际 " + counts.clip);
    assert.strictEqual(counts.subtitle, 0, "没有字幕任务，实际 " + counts.subtitle);
    assert.strictEqual(
      counts.download + counts.transcribe + counts.subtitle + counts.summary + counts.clip + counts.export + counts.merge + counts.system,
      5,
      "在跑的总数应是 5（a/b/e/f/h），实际 " + JSON.stringify(counts)
    );

    // 底栏文案：全 0 时不写一排零，有数时只拼非零那几格、用「 · 」连
    const textNode = window.document.getElementById("status-jobs-text");
    const dotNode = window.document.getElementById("status-dot");
    const savedJobs = WB.state.jobs;
    try {
      WB.state.jobs = [];
      // 空载荷走 job.* 这条路：jobRowOf 返回 null，mergeJob 是 no-op，
      // 于是这一步只重算文案、不往 state.jobs 里塞行
      window.__wbEvent("job.finished", "{}");
      await tick(20);
      assert.strictEqual(textNode.textContent, "无进行中任务", "全 0 时底栏文案不对：" + textNode.textContent);
      assert.strictEqual(dotNode.getAttribute("data-active"), "false", "全 0 时状态点却亮着");

      WB.state.jobs = [
        { id: "t1", type: "download.item", status: "running" },
        { id: "t2", type: "merge.run", status: "queued" },
        { id: "t3", type: "download.item", status: "succeeded" },
      ];
      window.__wbEvent("job.finished", "{}");
      await tick(20);
      assert.strictEqual(
        textNode.textContent,
        "下载 1 · 合并 1",
        "底栏只该拼非零那几格（次序按 下载/转录/字幕/总结/切片/导出/合并/系统），实际：" + textNode.textContent
      );
      assert.strictEqual(dotNode.getAttribute("data-active"), "true", "有任务在跑，状态点却是暗的");
    } finally {
      WB.state.jobs = savedJobs;
      window.__wbEvent("job.finished", "{}");
      await tick(20);
    }
  });

  await check("状态条：job.created 之后状态点亮起来", async () => {
    window.__wbEvent("job.created", JSON.stringify({
      job: { id: "job_status_ui", type: "download.item", status: "running", progress: 0.2 },
    }));
    await tick(40);
    const dot = window.document.getElementById("status-dot");
    assert.strictEqual(dot.getAttribute("data-active"), "true", "有任务在跑，状态点却是暗的");
    const text = window.document.getElementById("status-jobs-text").textContent;
    assert.ok(/下载 [1-9]/.test(text), "跑着的下载没进状态条：" + text);
    window.__wbEvent("job.finished", JSON.stringify({ id: "job_status_ui", status: "succeeded" }));
  });

  // 下载时任务中心会闪：旧实现每来一条进度就 body.textContent="" + 重发 job.list + 重建全部卡片，
  // 每秒 4 次。这里钉住「同一个任务行节点在进度事件之后还是同一个节点」（就地更新）。
  await check("任务中心：进度事件只改这一行，不整块重画", async () => {
    // 先关掉前面几项检查留下的弹窗：它们的 .card 也会被 querySelectorAll 选中
    Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
    await tick(80);
    window.document.getElementById("status-jobs").click();
    await tick(150);
    const body = window.document.querySelector(".modal .modal__body");
    assert.ok(body, "任务中心没打开");
    const listed = await WB.rpc("job.list", {}, { silent: true, fallback: [] });
    const jobs = Array.isArray(listed) ? listed : (listed && listed.items) || [];
    assert.ok(jobs.length > 0, "job.list 里没有任务");
    const id = jobs[0].id;
    const row = body.querySelector('[data-job-id="' + id + '"]');
    assert.ok(row, "任务中心里找不到 " + id + " 这一行");
    const bar = row.querySelector(".progress__bar");
    assert.ok(bar, "任务行里没有进度条");
    window.__wbEvent("job.updated", JSON.stringify({ id: id, status: "running", progress: 0.42 }));
    // 等到值真的写进那一行再断言：事件是异步落到 DOM 的，固定 tick 在慢机器上会抢跑
    await until(
      () => {
        const now = body.querySelector('[data-job-id="' + id + '"]');
        const bar2 = now && now.querySelector(".progress__bar");
        return !!bar2 && bar2.style.width === "42%";
      },
      `job.updated 把进度写进 ${id} 那一行`,
      10
    );
    const after = body.querySelector('[data-job-id="' + id + '"]');
    assert.strictEqual(after, row, "任务行被重建了（节点换了），这就是下载时闪的原因");
    assert.strictEqual(after.querySelector(".progress__bar"), bar, "进度条节点也被重建了");
    assert.strictEqual(after.querySelector(".progress__bar").style.width, "42%", "进度没写进那一行");
  });
  // 事件会丢（实测：长任务跑完那一刻 job.finished 没送到前端，界面永久停在 97%/写入字幕）。
  // 所以还有在跑的任务时，前端每 3 秒拿 job.list 对一次账。这里钉住两件事：
  // 该对账时才对账；对完账，卡住的那一行必须变成真状态，而且不换节点。
  await check("任务中心：事件丢了也能靠对账纠正过来", async () => {
    const realRpc = WB.rpc;
    let jobs = [{ id: "job_stuck_ui", type: "transcribe", status: "running", progress: 0.97, stage: "写入字幕" }];
    WB.rpc = function (method, params, opts) {
      if (method === "job.list") return Promise.resolve(JSON.parse(JSON.stringify(jobs)));
      return realRpc.call(WB, method, params, opts);
    };
    try {
      // 关掉之前几项检查留下的弹窗，免得读到旧 body
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(80);
      window.document.getElementById("status-jobs").click();
      await tick(150);
      const body = window.document.querySelector(".modal .modal__body");
      const row = body.querySelectorAll(".card")[0];
      assert.ok(row, "没渲染出任务行");
      assert.ok(WB._hasActiveJobs(), "有 running 任务，hasActiveJobs 却是 false");
      assert.ok(/9[0-9]%/.test(row.textContent), "初始进度不对：" + row.textContent);

      // 后端其实已经跑完，但那条事件丢了：只有 job.list 知道真状态
      jobs = [{ id: "job_stuck_ui", type: "transcribe", status: "succeeded", progress: 1, stage: "完成" }];
      await WB._reconcileJobs();
      await tick(120);
      const after = body.querySelectorAll(".card")[0];
      assert.strictEqual(after, row, "对账把节点重建了");
      assert.ok(/100%/.test(after.textContent), "对账后进度没变 100%：" + after.textContent);
      assert.ok(/成功|已完成|succeeded/.test(after.textContent), "对账后状态没变成成功：" + after.textContent);
      assert.notStrictEqual(WB._hasActiveJobs(), true, "任务已经结束，hasActiveJobs 还是 true");
    } finally {
      WB.rpc = realRpc;
    }
  });


  // 任务中心走「格式 B」：一行先给中文任务名（.jobs-row__type），再给视频名（.jobs-row__title），
  // 不再把英文 type 拼在标题后面。顶上那 9 个分类 Chips 是筛子，计数按「所有任务」算
  // （注意：这跟底栏那 8 格只数 running/queued 是两个口径，别混在一条断言里）；
  // 而且计数为 0 的分类照样能点——点进去看到的是空态，不是被禁用的按钮。
  // mock 的 job.list 只有 3 条，覆盖不到 9 个分类，所以这一项自己喂一份夹具。
  await check("任务中心：格式 B 显示前置类型标签与视频名称，9 个分类 Chips 可切换且零计数可点", async () => {
    const realRpc = WB.rpc;
    const savedJobs = WB.state.jobs;
    const VIDEO_TITLE = "注意力机制入门 · 第 3 讲";
    // 7 条任务铺满 8 个分类里的 7 个，故意留「总结」为 0——零计数可点那条腿靠它。
    const fixture = [
      { id: "jc_dl", type: "download.item", status: "running", progress: 0.4, stage: "解析直链", target_title: VIDEO_TITLE },
      { id: "jc_tr", type: "transcribe", status: "queued", progress: 0, stage: "排队中", target_title: VIDEO_TITLE },
      { id: "jc_sub", type: "subtitle.translate", status: "succeeded", progress: 1, stage: "完成", target_title: VIDEO_TITLE },
      { id: "jc_clip", type: "clip.candidates", status: "succeeded", progress: 1, stage: "完成", target_title: VIDEO_TITLE },
      { id: "jc_exp", type: "video.export", status: "failed", progress: 0.2, stage: "编码失败", target_title: VIDEO_TITLE },
      { id: "jc_mrg", type: "merge.run", status: "succeeded", progress: 1, stage: "完成", target_title: VIDEO_TITLE },
      // cuda.install 在生产里没有 target_title 这个键（infra/repo.py 的 _job_target_title
      // 对它显式返回空串，调用方据此不挂键），夹具必须同形，不许比生产"更富"。
      { id: "jc_sys", type: "cuda.install", status: "succeeded", progress: 1, stage: "完成" }
    ];
    WB.rpc = function (method, params, opts) {
      if (method === "job.list") return Promise.resolve(JSON.parse(JSON.stringify(fixture)));
      return realRpc.call(WB, method, params, opts);
    };
    try {
      // 前面几项检查会留下弹窗；连关两次再开，免得读到旧 body。
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(60);
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(80);
      window.document.getElementById("status-jobs").click();
      const dialogs = [...window.document.querySelectorAll(".modal")];
      const target = dialogs.find((d) => {
        const head = d.querySelector(".modal__head");
        return head && head.textContent.indexOf("任务中心") >= 0;
      });
      assert.ok(target, "任务中心没打开（现存弹窗 " + dialogs.length + " 个）");
      const body = target.querySelector(".modal__body");
      await until(() => body.querySelectorAll(".card").length >= fixture.length, "任务中心把 " + fixture.length + " 条任务都画出来");

      // ① 前置那一格是中文任务名，不是裸 type。
      const rows = [...body.querySelectorAll(".card")];
      assert.strictEqual(rows.length, fixture.length, "任务行数不对：" + rows.length + " / " + fixture.length);
      const dlRow = rows.find((r) => r.getAttribute("data-job-id") === "jc_dl");
      assert.ok(dlRow, "没找到 jc_dl 那一行");
      const typeCell = dlRow.querySelector(".jobs-row__type");
      assert.ok(typeCell, "任务行没有 .jobs-row__type 这一格");
      assert.ok(!typeCell.hidden, "前置标签被藏了");
      assert.ok(typeCell.textContent.indexOf("单条下载") >= 0, "前置标签该是中文任务名「单条下载」，实际：" + typeCell.textContent);
      assert.notStrictEqual(typeCell.textContent.trim(), "download.item", "前置标签退回了裸 type：" + typeCell.textContent);

      // ② 视频名那一格写 target_title，行里不再拼「· download.item」。
      const titleCell = dlRow.querySelector(".jobs-row__title");
      assert.ok(titleCell, "任务行没有 .jobs-row__title 这一格");
      assert.strictEqual(titleCell.textContent, VIDEO_TITLE, "视频名那一格不对：" + titleCell.textContent);
      assert.ok(dlRow.textContent.indexOf("download.item") < 0, "行里还在拼裸 type：" + dlRow.textContent);

      // ②b 没有 target_title 的任务（cuda.install 就是这种，后端根本不挂这个键）
      // 必须回落到中文任务名，而不是空着或掉到 id 上。这条腿守的是
      // fillJobRow 里 displayTitle 的 `|| label` 那一跳，别的夹具都带 target_title，覆盖不到。
      const sysRow = rows.find((r) => r.getAttribute("data-job-id") === "jc_sys");
      assert.ok(sysRow, "没找到 jc_sys 那一行");
      assert.strictEqual(sysRow.querySelector(".jobs-row__title").textContent, "安装 CUDA", "没有 target_title 的任务该回落到类型名，实际：" + sysRow.querySelector(".jobs-row__title").textContent);

      // ③ 9 个分类 Chips；「全部」的计数等于行数。
      const chips = [...body.querySelectorAll("[data-job-category]")];
      const keys = chips.map((c) => c.getAttribute("data-job-category"));
      assert.strictEqual(chips.length, 9, "分类 Chips 该有 9 个，实际 " + chips.length + " 个：" + keys.join(","));
      assert.deepStrictEqual(keys, ["all", "download", "transcribe", "subtitle", "summary", "clip", "export", "merge", "system"], "分类 Chips 的键或次序不对：" + keys.join(","));
      const chipOf = (key) => chips.find((c) => c.getAttribute("data-job-category") === key);
      const countOf = (chip) => String(((chip && chip.querySelector(".lib-chip__count")) || {}).textContent || "").trim();
      assert.strictEqual(countOf(chipOf("all")), String(fixture.length), "「全部」的计数该是 " + fixture.length + "，实际 " + countOf(chipOf("all")));
      // 分类计数按「所有任务」算：导出那条是 failed，照样算进「导出」。
      assert.strictEqual(countOf(chipOf("export")), "1", "「导出」的计数不对（failed 也该算进去）：" + countOf(chipOf("export")));
      assert.strictEqual(countOf(chipOf("system")), "1", "「系统」的计数不对：" + countOf(chipOf("system")));
      assert.strictEqual(countOf(chipOf("summary")), "0", "夹具里没有总结任务，「总结」该是 0，实际 " + countOf(chipOf("summary")));

      // ④ 点「转录」只剩转录那一行。
      chipOf("transcribe").click();
      await tick(120);
      const onlyTranscribe = [...body.querySelectorAll(".card")];
      assert.strictEqual(onlyTranscribe.length, 1, "点「转录」后该只剩 1 行，实际 " + onlyTranscribe.length + " 行");
      assert.strictEqual(onlyTranscribe[0].getAttribute("data-job-id"), "jc_tr", "点「转录」后剩下的不是那条转录任务");

      // ⑤ 零计数分类也能点，点进去是空态而不是禁用。
      const summaryChip = chipOf("summary");
      assert.ok(summaryChip, "没有「总结」这一格");
      assert.notStrictEqual(summaryChip.disabled, true, "零计数的分类被禁用了，点不动");
      summaryChip.click();
      await tick(120);
      assert.strictEqual(body.querySelectorAll(".card").length, 0, "点零计数的「总结」后不该还有任务行");
      assert.ok(/还没有任务（总结）/.test(body.textContent), "零计数分类的空态文案不对：" + body.textContent.trim());
    } finally {
      WB.rpc = realRpc;
      WB.state.jobs = savedJobs;
      window.__wbEvent("job.finished", "{}");
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(60);
    }
  });

  // ---------------------------------------------------------------- 自动化折叠栏契约
  //
  // Stage 3 新增：任务中心「全部」视图的自动化父任务折叠栏。这里守四类东西：
  // ① 底栏/Chips 不把父任务算两次；② 双通道去重与 C1 角标；
  // ③ 默认收起、摘要副行、展开后的步骤/同步步/跳过原因；
  // ④ job.updated 与 3 秒对账的就地更新（节点不换、抽屉不折）。
  // 夹具一律自己喂 job.list，不依赖 mock 的全局 JOBS —— 后者是截图演示数据，
  // 测试改坏它会影响后面几十条用例。

  function cloneJobFixture(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function installJobFixtureRpc(realRpc, jobsRef, calls) {
    WB.rpc = function (method, params, opts) {
      if (method === "job.list") return Promise.resolve(cloneJobFixture(jobsRef.list));
      if (method === "job.cancel" || method === "job.retry") {
        if (calls) calls.push({ method: method, params: JSON.parse(JSON.stringify(params || {})) });
        return Promise.resolve({ ok: true });
      }
      return realRpc.call(WB, method, params, opts);
    };
  }

  async function closeAnyTaskModal() {
    Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
    await tick(80);
  }

  async function openTaskCenter() {
    await closeAnyTaskModal();
    window.document.getElementById("status-jobs").click();
    const dialogs = [...window.document.querySelectorAll(".modal")];
    const target = dialogs.find((d) => {
      const head = d.querySelector(".modal__head");
      return head && head.textContent.indexOf("任务中心") >= 0;
    });
    assert.ok(target, "任务中心没打开（现存弹窗 " + dialogs.length + " 个）");
    const body = target.querySelector(".modal__body");
    await until(() => body.querySelector(".jobs-chips"), "任务中心渲染出分类 Chips");
    await until(
      () => body.querySelector(".jobs-list") && (body.querySelector(".jobs-list .card") || body.querySelector(".jobs-list .empty")),
      "任务中心完成首轮填充"
    );
    return { target: target, body: body };
  }

  function taskChipCount(body, key) {
    const chip = body.querySelector('[data-job-category="' + key + '"]');
    if (!chip) return "";
    const count = chip.querySelector(".lib-chip__count");
    return String((count && count.textContent) || "").trim();
  }

  function pipelineCard(body, id) {
    return body.querySelector('[data-job-id="' + id + '"]');
  }

  async function expandPipeline(body, id) {
    const card = pipelineCard(body, id);
    assert.ok(card, "找不到自动化父卡 " + id);
    const toggle = card.querySelector(".jobs-pipe__toggle");
    assert.ok(toggle, "父卡没有展开按钮：" + id);
    toggle.click();
    await until(() => {
      const now = pipelineCard(body, id);
      const drawer = now && now.querySelector(".jobs-pipe__drawer");
      return !!drawer && drawer.hidden === false;
    }, "展开 " + id + " 的步骤抽屉");
    return card;
  }

  await check("自动化折叠：底栏防双算，pipeline.run 不进八格", () => {
    assert.strictEqual(WB._jobBucket({ type: "pipeline.run" }), null, "pipeline.run 被分进了业务格");
    const counts = WB._countJobs([
      { id: "p1", type: "pipeline.run", status: "running", progress: 0.5 },
      { id: "c1", type: "transcribe.run", status: "running" }
    ]);
    assert.deepStrictEqual(
      Object.assign({}, counts),
      { download: 0, transcribe: 1, subtitle: 0, summary: 0, clip: 0, export: 0, merge: 0, system: 0 },
      "底栏统计把 pipeline.run 算进去了：" + JSON.stringify(counts)
    );
    const total = counts.download + counts.transcribe + counts.subtitle + counts.summary +
      counts.clip + counts.export + counts.merge + counts.system;
    assert.strictEqual(total, 1, "底栏在跑任务总数应只数子任务 1 条，实际 " + total);
  });

  await check("自动化折叠：「全部」双通道去重，C1 角标等于顶层卡片数", async () => {
    const parent = {
      id: "pipe_1",
      type: "pipeline.run",
      status: "running",
      progress: 0.5,
      target_title: "双通道去重 · 父任务",
      result: {
        summary: { total: 2, succeeded: 1, running: 1 },
        child_job_ids: ["child_a"],
        groups: [{
          group_key: "single",
          title: "单集",
          steps: [
            { step_key: "s1", module: "transcribe", label: "语音转录", status: "running", progress: 0.5, job_id: "child_a" },
            { step_key: "s2", module: "summary.run", label: "内容总结", status: "pending", progress: 0, job_id: "" }
          ]
        }]
      }
    };
    const childA = { id: "child_a", type: "transcribe", status: "running", progress: 0.5, target_title: "双通道去重 · 父任务" };
    const childB = {
      id: "child_b", type: "transcribe", status: "running", progress: 0.2,
      target_title: "双通道去重 · 父任务", payload: { pipeline_id: "pipe_1" }
    };
    const solo = { id: "child_solo", type: "summary.run", status: "succeeded", progress: 1, target_title: "独立任务" };
    const fixture = [parent, childA, childB, solo];

    const folded = WB._collectFoldedChildIds(fixture);
    assert.strictEqual(folded["child_a"], true, "child_job_ids 通道没折掉 child_a");
    assert.strictEqual(folded["child_b"], true, "payload.pipeline_id 通道没折掉 child_b");
    assert.strictEqual(folded["child_solo"], undefined, "独立任务被误折进了父卡");

    const savedJobs = WB.state.jobs.slice();
    const realRpc = WB.rpc;
    const jobsRef = { list: cloneJobFixture(fixture) };
    installJobFixtureRpc(realRpc, jobsRef, []);
    try {
      const ctx = await openTaskCenter();
      const cards = [...ctx.body.querySelectorAll(".jobs-list .card")];
      assert.strictEqual(
        cards.length, 2,
        "「全部」顶层应只有父卡+独立任务 2 张，实际 " + cards.length + "：" +
          cards.map((c) => c.getAttribute("data-job-id")).join(",")
      );
      assert.ok(!pipelineCard(ctx.body, "child_a"), "child_job_ids 关联的子任务漏到了顶层");
      assert.ok(!pipelineCard(ctx.body, "child_b"), "payload.pipeline_id 关联的子任务漏到了顶层");
      assert.strictEqual(taskChipCount(ctx.body, "all"), "2", "C1 角标不等于顶层卡片数：" + taskChipCount(ctx.body, "all"));
      assert.strictEqual(taskChipCount(ctx.body, "transcribe"), "2", "「转录」计数不对：" + taskChipCount(ctx.body, "transcribe"));
      assert.strictEqual(taskChipCount(ctx.body, "summary"), "1", "「总结」计数不对：" + taskChipCount(ctx.body, "summary"));

      // 切单项 Chip：不过滤 foldedIds，子任务照常平铺，计数准确。
      ctx.body.querySelector('[data-job-category="transcribe"]').click();
      await until(() => ctx.body.querySelectorAll(".jobs-list .card").length === 2, "转录 Chip 平铺两条子任务");
      const ids = [...ctx.body.querySelectorAll(".jobs-list .card")]
        .map((c) => c.getAttribute("data-job-id")).sort();
      assert.deepStrictEqual(ids, ["child_a", "child_b"], "单项 Chip 没有平铺子任务：" + ids.join(","));
      assert.strictEqual(taskChipCount(ctx.body, "transcribe"), "2", "单项 Chip 计数在切换后变了：" + taskChipCount(ctx.body, "transcribe"));
    } finally {
      WB.rpc = realRpc;
      await closeAnyTaskModal();
      WB.state.jobs = savedJobs;
      window.__wbEvent("job.finished", "{}");
    }
  });

  await check("自动化折叠：摘要副行文案契约", () => {
    const stepsOf = (n, status) => {
      const list = [];
      for (let i = 0; i < n; i += 1) {
        list.push({ step_key: "s" + i, module: "transcribe", label: "步骤" + (i + 1), status: status, progress: 1 });
      }
      return list;
    };
    const runningJob = {
      status: "running",
      result: {
        summary: { total: 3 },
        groups: [{
          group_key: "single",
          steps: [
            { step_key: "a", module: "download.item", label: "下载", status: "succeeded", progress: 1, step_index: 1, step_total: 3 },
            { step_key: "b", module: "transcribe", label: "语音转录", status: "running", progress: 0.64, step_index: 2, step_total: 3 },
            { step_key: "c", module: "summary.run", label: "内容总结", status: "pending", progress: 0, step_index: 3, step_total: 3 }
          ]
        }]
      }
    };
    assert.strictEqual(
      WB._pipelineSummaryText(runningJob), "第 2/3 步 · 语音转录 64%",
      "进行中摘要不对：" + WB._pipelineSummaryText(runningJob)
    );
    assert.strictEqual(
      WB._pipelineSummaryText({ status: "running", result: { waiting_merge: true, summary: { total: 3 }, groups: [] } }),
      "待确认合并 · 点击展开处理", "待合并摘要不对"
    );
    assert.strictEqual(
      WB._pipelineSummaryText({ status: "succeeded", result: { summary: { total: 3 }, groups: [{ group_key: "single", steps: stepsOf(3, "succeeded") }] } }),
      "已完成 3/3 步", "完成摘要不对"
    );
    const partialSteps = stepsOf(5, "succeeded");
    partialSteps[4].status = "failed";
    assert.strictEqual(
      WB._pipelineSummaryText({ status: "failed", result: { partial_ok: true, summary: { total: 5, succeeded: 4, failed: 1 }, groups: [{ group_key: "single", steps: partialSteps }] } }),
      "已完成 4/5 步，1 步失败", "部分完成摘要不对"
    );
    assert.strictEqual(
      WB._pipelineSummaryText({ status: "canceled", result: { summary: { total: 5, succeeded: 2 }, groups: [{ group_key: "single", steps: stepsOf(5, "pending") }] } }),
      "已取消（已完成 2/5 步）", "取消摘要不对"
    );
    assert.strictEqual(
      WB._pipelineSummaryText({ status: "queued", result: { summary: { total: 3 }, groups: [] } }),
      "排队中 · 共 3 步", "排队摘要不对"
    );
  });

  await check("自动化折叠：默认收起 + 完成徽章 + 展开见步骤进度/同步步/跳过原因", async () => {
    const fixture = [{
      id: "pipe_done",
      type: "pipeline.run",
      status: "succeeded",
      progress: 1,
      target_title: "单集完成 · 测试",
      result: {
        summary: { total: 2, succeeded: 2 },
        child_job_ids: [],
        groups: [{
          group_key: "single",
          title: "单集",
          steps: [
            { step_key: "done:publish", module: "publish.note", label: "生成发布草稿", status: "succeeded", progress: 1, stage: "草稿已保存" },
            { step_key: "done:summary", module: "summary.run", label: "内容总结", status: "skipped", progress: 1, stage: "前置步骤失败，已跳过" }
          ]
        }]
      }
    }];
    const savedJobs = WB.state.jobs.slice();
    const realRpc = WB.rpc;
    const jobsRef = { list: cloneJobFixture(fixture) };
    installJobFixtureRpc(realRpc, jobsRef, []);
    try {
      const ctx = await openTaskCenter();
      const card = pipelineCard(ctx.body, "pipe_done");
      assert.ok(card, "没有渲染成功的自动化父卡");
      const drawer = card.querySelector(".jobs-pipe__drawer");
      assert.ok(drawer, "父卡没有折叠抽屉");
      assert.strictEqual(drawer.hidden, true, "折叠栏默认不是收起的");
      const toggle = card.querySelector(".jobs-pipe__toggle");
      assert.strictEqual(toggle.getAttribute("aria-expanded"), "false", "默认收起时 aria-expanded 不是 false");
      assert.strictEqual(toggle.textContent.trim(), "展开步骤 (2/2)", "收起态按钮文案不对：" + toggle.textContent);
      const meta = card.querySelector(".jobs-pipe__meta");
      assert.ok(meta, "父卡没有摘要副行");
      assert.strictEqual(meta.textContent, "已完成 2/2 步", "摘要副行文案不对：" + meta.textContent);
      const pill = card.querySelector(".jobs-row__head .pill:not(.jobs-row__type)");
      assert.strictEqual(pill.textContent, "完成", "succeeded 父卡没有显示中文「完成」：" + pill.textContent);
      assert.ok(pill.className.indexOf("pill--acid") >= 0, "完成徽章没有用 acid 语义色：" + pill.className);

      toggle.click();
      await until(() => {
        const now = pipelineCard(ctx.body, "pipe_done");
        const d = now && now.querySelector(".jobs-pipe__drawer");
        return !!d && d.hidden === false && d.querySelectorAll(".jobs-pipe__step").length === 2;
      }, "展开后渲染出两个步骤行");
      const after = pipelineCard(ctx.body, "pipe_done");
      assert.strictEqual(after.querySelector(".jobs-pipe__toggle").textContent.trim(), "收起步骤 (2/2)", "展开态按钮文案不对");
      assert.strictEqual(after.querySelector(".jobs-pipe__toggle").getAttribute("aria-expanded"), "true", "展开态 aria-expanded 不是 true");
      assert.strictEqual(after.querySelectorAll(".jobs-pipe__drawer .card").length, 0, "折叠抽屉里出现了 .card（违反顶层卡片契约）");
      const publishStep = after.querySelector('[data-step-key="done:publish"]');
      assert.ok(publishStep, "同步步 publish.note 没出现在折叠栏");
      assert.strictEqual(publishStep.getAttribute("data-status"), "succeeded", "publish.note 步状态不对");
      assert.strictEqual(publishStep.querySelector(".jobs-pipe__step-pct").textContent, "100%", "publish.note 步进度不对");
      assert.strictEqual(publishStep.querySelector(".jobs-pipe__step-bar-fill").style.width, "100%", "publish.note 步进度条宽度不对");
      const skipped = after.querySelector('[data-step-key="done:summary"]');
      assert.ok(skipped, "skipped 步骤没出现在折叠栏");
      assert.strictEqual(skipped.getAttribute("data-status"), "skipped", "skipped 步状态不对");
      assert.ok(
        skipped.querySelector(".jobs-pipe__step-note").textContent.indexOf("前置步骤失败，已跳过") >= 0,
        "skipped 原因没显示：" + skipped.querySelector(".jobs-pipe__step-note").textContent
      );
      assert.strictEqual(skipped.querySelector(".pill").textContent, "已跳过", "skipped 徽章文案不对");
    } finally {
      WB.rpc = realRpc;
      await closeAnyTaskModal();
      WB.state.jobs = savedJobs;
      window.__wbEvent("job.finished", "{}");
    }
  });

  await check("自动化折叠：父/子 job.updated 与对账都就地更新，抽屉不折起", async () => {
    const liveParent = {
      id: "pipe_live",
      type: "pipeline.run",
      status: "running",
      progress: 0.6,
      target_title: "单集直播 · 就地更新",
      batch_total: 1,
      result: {
        summary: { total: 2, succeeded: 1, running: 1 },
        child_job_ids: ["live_child"],
        groups: [{
          group_key: "single",
          title: "单集",
          steps: [
            { step_key: "live:download", module: "download.item", label: "下载", status: "succeeded", progress: 1, job_id: "live_dl", stage: "下载完成" },
            { step_key: "live:transcribe", module: "transcribe", label: "语音转录", status: "running", progress: 0.2, job_id: "live_child", stage: "识别中 20%" }
          ]
        }]
      }
    };
    const liveChild = {
      id: "live_child", type: "transcribe", status: "running", progress: 0.2,
      stage: "识别中 20%", target_title: "单集直播 · 就地更新", payload: { pipeline_id: "pipe_live" }
    };
    const savedJobs = WB.state.jobs.slice();
    const realRpc = WB.rpc;
    const jobsRef = { list: cloneJobFixture([liveParent, liveChild]) };
    installJobFixtureRpc(realRpc, jobsRef, []);
    try {
      const ctx = await openTaskCenter();
      const row = await expandPipeline(ctx.body, "pipe_live");
      const drawer = row.querySelector(".jobs-pipe__drawer");
      const step = row.querySelector('[data-step-key="live:transcribe"]');
      assert.ok(step, "展开后找不到转录步骤行");
      assert.strictEqual(step.querySelector(".jobs-pipe__step-pct").textContent, "20%", "初始步骤进度不对");

      // 父任务 job.updated：进度从 60% → 75%，步骤从 20% → 50%
      const updated = cloneJobFixture(liveParent);
      updated.progress = 0.75;
      updated.result.groups[0].steps[1].progress = 0.5;
      updated.result.groups[0].steps[1].stage = "识别中 50%";
      window.__wbEvent("job.updated", JSON.stringify(updated));
      await until(() => step.querySelector(".jobs-pipe__step-pct").textContent === "50%", "父任务事件把步骤进度刷到 50%");
      assert.strictEqual(pipelineCard(ctx.body, "pipe_live"), row, "父任务 job.updated 把顶层 .card 节点重建了");
      assert.strictEqual(row.querySelector(".jobs-pipe__drawer"), drawer, "父任务 job.updated 把抽屉节点换了");
      assert.strictEqual(drawer.hidden, false, "父任务 job.updated 把已展开抽屉折起了");
      assert.strictEqual(row.querySelector('[data-step-key="live:transcribe"]'), step, "父任务事件把步骤行重建了");
      assert.ok(row.textContent.indexOf("75%") >= 0, "父卡总进度没刷到 75%：" + row.textContent);

      // 子任务扁平心跳：只带 id/progress/stage，不带 payload；靠父快照反查归属。
      window.__wbEvent("job.updated", JSON.stringify({ id: "live_child", status: "running", progress: 0.8, stage: "识别中 80%" }));
      await until(() => step.querySelector(".jobs-pipe__step-pct").textContent === "80%", "子任务事件把步骤进度刷到 80%");
      assert.strictEqual(pipelineCard(ctx.body, "pipe_live"), row, "子任务 job.updated 把父卡节点重建了");
      assert.strictEqual(drawer.hidden, false, "子任务 job.updated 把已展开抽屉折起了");

      // 3 秒对账：槽位从 1 个扩容到 3 个，总进度从 0.95 回落到 0.33 —— 新快照必须被采用。
      const expanded = {
        id: "pipe_live",
        type: "pipeline.run",
        status: "running",
        progress: 0.33,
        target_title: "单集直播 · 就地更新",
        batch_total: 1,
        result: {
          summary: { total: 3, succeeded: 1, running: 2 },
          child_job_ids: ["live_child"],
          groups: [
            { group_key: "shared_download", title: "素材获取", steps: [
              { step_key: "live:download", module: "download.item", label: "下载", status: "succeeded", progress: 1, job_id: "live_dl", stage: "下载完成" }
            ] },
            { group_key: "pj_1", title: "第 1 集", steps: [
              { step_key: "pj_1:transcribe", module: "transcribe", label: "语音转录", status: "running", progress: 0.1, job_id: "live_child", stage: "识别中 10%" }
            ] },
            { group_key: "pj_2", title: "第 2 集", steps: [
              { step_key: "pj_2:transcribe", module: "transcribe", label: "语音转录", status: "pending", progress: 0, job_id: "" }
            ] }
          ]
        }
      };
      jobsRef.list = [expanded];
      await WB._reconcileJobs();
      await until(() => {
        const now = pipelineCard(ctx.body, "pipe_live");
        return !!now && now.textContent.indexOf("33%") >= 0;
      }, "对账后采用 33% 的新快照");
      const after = pipelineCard(ctx.body, "pipe_live");
      assert.strictEqual(after, row, "3 秒对账把顶层 .card 节点重建了");
      assert.strictEqual(after.querySelector(".jobs-pipe__drawer"), drawer, "3 秒对账把抽屉节点换了");
      assert.strictEqual(drawer.hidden, false, "3 秒对账把已展开抽屉折起了");
      assert.strictEqual(after.querySelectorAll(".jobs-pipe__group").length, 3, "扩容后没有渲染出 3 个分组");
      assert.strictEqual(after.querySelectorAll(".jobs-pipe__drawer .card").length, 0, "对账后抽屉里出现了 .card");
    } finally {
      WB.rpc = realRpc;
      await closeAnyTaskModal();
      WB.state.jobs = savedJobs;
      window.__wbEvent("job.finished", "{}");
    }
  });

  await check("自动化折叠：preferFresher 采用扩容后的新快照，不被旧进度挡住", async () => {
    const oldSnap = {
      id: "pipe_grow", type: "pipeline.run", status: "running", progress: 0.95,
      result: { summary: { total: 1 }, groups: [{ group_key: "single", steps: [
        { step_key: "g:dl", module: "download.item", status: "succeeded", progress: 1 }
      ] }] }
    };
    const newSnap = {
      id: "pipe_grow", type: "pipeline.run", status: "running", progress: 0.33,
      result: { summary: { total: 3 }, groups: [
        { group_key: "shared_download", steps: [{ step_key: "g:dl", module: "download.item", status: "succeeded", progress: 1 }] },
        { group_key: "pj_1", steps: [{ step_key: "g:t1", module: "transcribe", status: "running", progress: 0 }] },
        { group_key: "pj_2", steps: [{ step_key: "g:t2", module: "transcribe", status: "pending", progress: 0 }] }
      ] }
    };
    const savedJobs = WB.state.jobs.slice();
    const realRpc = WB.rpc;
    const jobsRef = { list: [cloneJobFixture(newSnap)] };
    installJobFixtureRpc(realRpc, jobsRef, []);
    try {
      WB.state.jobs = [cloneJobFixture(oldSnap)];
      await WB.syncActiveJobs();
      let current = WB.state.jobs.find((job) => job.id === "pipe_grow");
      assert.ok(current, "syncActiveJobs 后找不到父任务");
      assert.strictEqual(current.progress, 0.33, "扩容后总进度回落的真快照被旧 0.95 顶掉了");
      assert.strictEqual(current.result.summary.total, 3, "槽位总数没采用新快照：" + current.result.summary.total);
      assert.strictEqual(current.result.groups.length, 3, "分组数没采用新快照：" + current.result.groups.length);

      // 反向对照：槽位不变时，对账拿回的落后进度不许把进度条往回拽。
      const stale = cloneJobFixture(newSnap);
      stale.progress = 0.2;
      jobsRef.list = [stale];
      await WB.syncActiveJobs();
      current = WB.state.jobs.find((job) => job.id === "pipe_grow");
      assert.strictEqual(current.progress, 0.33, "槽位不变时对账把进度回拖到了 " + current.progress);
    } finally {
      WB.rpc = realRpc;
      WB.state.jobs = savedJobs;
      window.__wbEvent("job.finished", "{}");
    }
  });

  await check("自动化折叠：多集轻分组 + 部分完成徽章，抽屉内零 .card", async () => {
    const fixture = [{
      id: "pipe_multi_ui",
      type: "pipeline.run",
      status: "failed",
      progress: 0.8,
      target_title: "多集部分完成 · 测试",
      batch_total: 2,
      error_message: "部分步骤失败",
      result: {
        partial_ok: true,
        summary: { total: 5, succeeded: 4, failed: 1 },
        child_job_ids: [],
        groups: [
          { group_key: "shared_download", title: "素材获取", steps: [
            { step_key: "m:dl", module: "download.batch", label: "批量下载", status: "succeeded", progress: 1, job_id: "m_child_dl" }
          ] },
          { group_key: "pj_1", title: "01 · 第一集", steps: [
            { step_key: "m:t1", module: "transcribe", label: "语音转录", status: "succeeded", progress: 1, job_id: "m_child_t1" },
            { step_key: "m:o1", module: "subtitle.optimize", label: "字幕优化", status: "failed", progress: 0.6, error_message: "模型返回空批", job_id: "m_child_fail" }
          ] },
          { group_key: "pj_2", title: "02 · 第二集", steps: [
            { step_key: "m:t2", module: "transcribe", label: "语音转录", status: "succeeded", progress: 1, job_id: "m_child_t2" },
            { step_key: "m:s2", module: "summary.run", label: "内容总结", status: "skipped", progress: 1, stage: "前置步骤失败，已跳过" }
          ] }
        ]
      }
    }];
    const savedJobs = WB.state.jobs.slice();
    const realRpc = WB.rpc;
    const jobsRef = { list: cloneJobFixture(fixture) };
    installJobFixtureRpc(realRpc, jobsRef, []);
    try {
      const ctx = await openTaskCenter();
      const card = pipelineCard(ctx.body, "pipe_multi_ui");
      assert.ok(card, "没有渲染多集自动化父卡");
      const pill = card.querySelector(".jobs-row__head .pill:not(.jobs-row__type)");
      assert.strictEqual(pill.textContent, "部分完成", "partial_ok 父卡徽章不对：" + pill.textContent);
      assert.ok(pill.className.indexOf("pill--warn") >= 0, "部分完成徽章没有用 warn 语义色：" + pill.className);
      assert.strictEqual(card.querySelector(".jobs-pipe__meta").textContent, "已完成 4/5 步，1 步失败", "部分完成摘要不对");
      const act = [...card.querySelectorAll(".jobs-pipe__controls button")].find((b) => b.textContent.trim() === "从失败处续跑");
      assert.ok(act, "失败父卡没有「从失败处续跑」按钮");

      await expandPipeline(ctx.body, "pipe_multi_ui");
      const after = pipelineCard(ctx.body, "pipe_multi_ui");
      assert.strictEqual(after.querySelectorAll(".jobs-pipe__group").length, 3, "多集分组数量不对：" + after.querySelectorAll(".jobs-pipe__group").length);
      assert.strictEqual(after.querySelectorAll(".jobs-pipe__drawer .card").length, 0, "多集抽屉里出现了 .card");
      assert.strictEqual(after.querySelectorAll(".jobs-pipe__step").length, 5, "多集步骤数量不对：" + after.querySelectorAll(".jobs-pipe__step").length);
      const groupHeads = [...after.querySelectorAll(".jobs-pipe__group-head")].map((n) => n.textContent.trim());
      assert.ok(groupHeads.some((t) => t.indexOf("素材获取") >= 0 && t.indexOf("1/1") >= 0), "共享下载组头不对：" + groupHeads.join(" | "));
      assert.ok(groupHeads.some((t) => t.indexOf("01 · 第一集") >= 0 && t.indexOf("1/2") >= 0), "第一集组头不对：" + groupHeads.join(" | "));
      const failedStep = after.querySelector('[data-step-key="m:o1"]');
      assert.strictEqual(failedStep.getAttribute("data-status"), "failed", "失败步骤状态不对");
      const retry = [...failedStep.querySelectorAll("button")].find((b) => b.textContent.trim() === "重试单步");
      assert.ok(retry, "失败步骤没有「重试单步」按钮");
      const skipped = after.querySelector('[data-step-key="m:s2"]');
      assert.strictEqual(skipped.getAttribute("data-status"), "skipped", "跳过步骤状态不对");
      assert.ok(skipped.querySelector(".jobs-pipe__step-note").textContent.indexOf("前置步骤失败，已跳过") >= 0, "跳过原因没显示");
    } finally {
      WB.rpc = realRpc;
      await closeAnyTaskModal();
      WB.state.jobs = savedJobs;
      window.__wbEvent("job.finished", "{}");
    }
  });

  await check("自动化折叠：待确认合并徽章与「去确认合并」跳转 newtask 定位 focusPending", async () => {
    const fixture = [{
      id: "pipe_wait",
      type: "pipeline.run",
      status: "running",
      progress: 0.4,
      target_title: "多集待合并 · 测试",
      batch_total: 3,
      result: {
        waiting_merge: true,
        pending_merge_id: "pm_mock_1",
        summary: { total: 3, succeeded: 1, waiting_merge: 1, pending: 1 },
        child_job_ids: [],
        groups: [
          { group_key: "shared_download", title: "素材获取", steps: [
            { step_key: "w:dl", module: "download.batch", label: "批量下载", status: "succeeded", progress: 1, job_id: "w_child_dl" }
          ] },
          { group_key: "shared_merge", title: "合并成片", steps: [
            { step_key: "w:merge", module: "merge.run", label: "确认合并", status: "waiting_merge", progress: 0, job_id: "" }
          ] },
          { group_key: "shared_post", title: "合并后续", steps: [
            { step_key: "w:sum", module: "summary.run", label: "内容总结", status: "pending", progress: 0, job_id: "" }
          ] }
        ]
      }
    }];
    const savedJobs = WB.state.jobs.slice();
    const realRpc = WB.rpc;
    const jobsRef = { list: cloneJobFixture(fixture) };
    installJobFixtureRpc(realRpc, jobsRef, []);
    try {
      const ctx = await openTaskCenter();
      const card = pipelineCard(ctx.body, "pipe_wait");
      assert.ok(card, "没有渲染待合并父卡");
      assert.strictEqual(card.querySelector(".jobs-row__head .pill:not(.jobs-row__type)").textContent, "待确认合并", "waiting_merge 徽章不对");
      assert.strictEqual(card.querySelector(".jobs-pipe__meta").textContent, "待确认合并 · 点击展开处理", "待合并摘要不对");

      await expandPipeline(ctx.body, "pipe_wait");
      const step = ctx.body.querySelector('[data-job-id="pipe_wait"] [data-step-key="w:merge"]');
      assert.ok(step, "展开后找不到待合并步骤");
      const action = [...step.querySelectorAll("button")].find((b) => b.textContent.trim() === "去确认合并");
      assert.ok(action, "待合并步骤没有「去确认合并」按钮");
      action.click();
      await until(() => !ctx.target.isConnected, "点「去确认合并」后任务中心没有关窗");
      await until(
        () => WB.router.current() && WB.router.current().route === "newtask",
        "点「去确认合并」后没有跳转 newtask"
      );
      await until(
        () => window.document.querySelector('[data-focus-pending="pm_mock_1"]'),
        "newtask 没有定位到 focusPending=pm_mock_1 的待合并卡片"
      );
      const focused = window.document.querySelector('[data-focus-pending="pm_mock_1"]');
      assert.ok(focused.classList.contains("card"), "定位命中的不是待合并卡片：" + focused.className);
    } finally {
      WB.rpc = realRpc;
      await closeAnyTaskModal();
      WB.state.jobs = savedJobs;
      window.__wbEvent("job.finished", "{}");
      WB.router.go("library");
      await tick(120);
    }
  });

  await check("自动化折叠：父卡取消/续跑与子步重试单步的 RPC 载荷，单步重试不复活终态父卡", async () => {
    const cancelParent = {
      id: "pipe_cancel",
      type: "pipeline.run",
      status: "running",
      progress: 0.4,
      target_title: "父卡取消 · 测试",
      result: {
        summary: { total: 2, succeeded: 0, running: 1, pending: 1 },
        child_job_ids: ["child_run"],
        groups: [{ group_key: "single", title: "单集", steps: [
          { step_key: "c:run", module: "transcribe", label: "语音转录", status: "running", progress: 0.4, job_id: "child_run" },
          { step_key: "c:sum", module: "summary.run", label: "内容总结", status: "pending", progress: 0, job_id: "" }
        ] }]
      }
    };
    const resumeParent = {
      id: "pipe_resume",
      type: "pipeline.run",
      status: "failed",
      progress: 0.6,
      stage: "1 步失败",
      target_title: "失败续跑 · 测试",
      error_message: "部分步骤失败",
      result: {
        partial_ok: true,
        summary: { total: 2, succeeded: 1, failed: 1 },
        child_job_ids: ["child_opt"],
        groups: [{ group_key: "single", title: "单集", steps: [
          { step_key: "r:opt", module: "subtitle.optimize", label: "字幕优化", status: "failed", progress: 0.6, stage: "优化失败", error_message: "模型返回空批", job_id: "child_opt" },
          { step_key: "r:sum", module: "summary.run", label: "内容总结", status: "skipped", progress: 1, stage: "前置步骤失败，已跳过" }
        ] }]
      }
    };
    const childOpt = {
      id: "child_opt", type: "subtitle.optimize", status: "failed", progress: 0.6,
      stage: "优化失败", error_message: "模型返回空批", target_title: "失败续跑 · 测试",
      payload: { pipeline_id: "pipe_resume" }
    };
    const savedJobs = WB.state.jobs.slice();
    const realRpc = WB.rpc;
    const calls = [];
    const jobsRef = { list: cloneJobFixture([cancelParent, resumeParent, childOpt]) };
    installJobFixtureRpc(realRpc, jobsRef, calls);
    try {
      const ctx = await openTaskCenter();

      const cancelRow = pipelineCard(ctx.body, "pipe_cancel");
      const cancelAct = [...cancelRow.querySelectorAll(".jobs-pipe__controls button")].find((b) => b.textContent.trim() === "取消");
      assert.ok(cancelAct, "运行中的父卡没有「取消」按钮");
      cancelAct.click();
      await until(() => calls.length >= 1, "父卡取消没有发出 RPC");
      assert.deepStrictEqual(calls[0], { method: "job.cancel", params: { id: "pipe_cancel" } }, "父卡取消的 RPC 载荷不对");

      const resumeRow = pipelineCard(ctx.body, "pipe_resume");
      const resumeAct = [...resumeRow.querySelectorAll(".jobs-pipe__controls button")].find((b) => b.textContent.trim() === "从失败处续跑");
      assert.ok(resumeAct, "失败父卡没有「从失败处续跑」按钮");
      resumeAct.click();
      await until(() => calls.length >= 2, "父卡续跑没有发出 RPC");
      assert.deepStrictEqual(calls[1], { method: "job.retry", params: { id: "pipe_resume" } }, "父卡续跑的 RPC 载荷不对");

      await expandPipeline(ctx.body, "pipe_resume");
      const failedStep = ctx.body.querySelector('[data-job-id="pipe_resume"] [data-step-key="r:opt"]');
      const retryBtn = [...failedStep.querySelectorAll("button")].find((b) => b.textContent.trim() === "重试单步");
      assert.ok(retryBtn, "失败步骤没有「重试单步」按钮");
      assert.strictEqual(retryBtn.title, "仅重跑该单步，不自动续跑后续步骤", "重试单步的 title 不对");
      retryBtn.click();
      await until(() => calls.length >= 3, "单步重试没有发出 RPC");
      assert.deepStrictEqual(calls[2], { method: "job.retry", params: { id: "child_opt" } }, "单步重试的 RPC 载荷不对");

      // 模拟真实后端 attach_retried_child：终态父卡保持原 status/stage/partial_ok，
      // 只把命中的步骤槽接到新任务上并标 running。
      await tick(100);
      const retried = cloneJobFixture(resumeParent);
      retried.result.groups[0].steps[0].job_id = "child_opt_retry";
      retried.result.groups[0].steps[0].status = "running";
      retried.result.groups[0].steps[0].progress = 0;
      retried.result.groups[0].steps[0].stage = "排队中（单步重试）";
      retried.result.groups[0].steps[0].error_message = "";
      window.__wbEvent("job.updated", JSON.stringify(retried));
      await tick(80);
      const after = pipelineCard(ctx.body, "pipe_resume");
      assert.strictEqual(after.querySelector(".jobs-row__head .pill:not(.jobs-row__type)").textContent, "部分完成", "单步重试把父卡徽章复活成了别的状态");
      assert.strictEqual(
        after.querySelector(".jobs-pipe__meta").textContent,
        "第 2/2 步 · 字幕优化 0%",
        "单步重试后的摘要应显示重试步进度，而不是停在旧的失败摘要：" + after.querySelector(".jobs-pipe__meta").textContent
      );
      const afterAct = [...after.querySelectorAll(".jobs-pipe__controls button")].find((b) => b.textContent.trim() === "从失败处续跑");
      assert.ok(afterAct, "单步重试后父卡不再提供「从失败处续跑」");
      const retriedStep = after.querySelector('[data-step-key="r:opt"]');
      assert.strictEqual(retriedStep.getAttribute("data-status"), "running", "单步重试后步骤状态没变成 running");
      const stepAct = [...retriedStep.querySelectorAll("button")].find((b) => !b.hidden && b.textContent.trim() === "取消");
      assert.ok(stepAct, "单步重试后步骤行没有「取消」按钮");
      const stateRow = WB.state.jobs.find((job) => job.id === "pipe_resume");
      assert.ok(stateRow, "state.jobs 里找不到父任务");
      assert.strictEqual(stateRow.status, "failed", "单步重试把父任务 status 改活了：" + stateRow.status);
      assert.strictEqual(stateRow.stage, "1 步失败", "单步重试把父任务 stage 改活了：" + stateRow.stage);
      assert.strictEqual(stateRow.result.partial_ok, true, "单步重试把 partial_ok 改掉了");
    } finally {
      WB.rpc = realRpc;
      await closeAnyTaskModal();
      WB.state.jobs = savedJobs;
      window.__wbEvent("job.finished", "{}");
    }
  });



  // ---------------------------------------------------------------- 三态与交互规格
  //
  // 上面那批用例钉的是"功能对不对"，这一段钉的是"状态说没说真话"。
  // 三态改造最容易犯的错是：加载中先画一句"还没有 X"——数据一到又变，
  // 但那一瞬间用户已经去点「重新生成」了。

  await check("状态条：磁盘那一格从载荷读，三种状态三种字", async () => {
    const disk = window.document.getElementById("status-disk");
    assert.ok(disk, "状态条没有 #status-disk");
    // mock 的 INFO.disk 是具体值 → 必须画成「磁盘 <大小>」
    assert.ok(/^磁盘\s/.test(disk.textContent), "磁盘槽没有画成「磁盘 …」：" + disk.textContent);
    assert.ok(/\d/.test(disk.textContent), "磁盘槽没有数字：" + disk.textContent);
    assert.ok(disk.getAttribute("title").indexOf("素材盘剩余空间") >= 0,
      "磁盘槽的 title 没说清这是什么：" + disk.getAttribute("title"));
    assert.notStrictEqual(disk.textContent.trim(), "磁盘 —", "磁盘槽还是占位符（没人给数）");
  });

  await check("状态条：后端未连接是独立一格，不写进依赖槽", async () => {
    const conn = window.document.getElementById("status-conn");
    assert.ok(conn, "状态条没有 #status-conn（连接状态没地方放）");
    // 演示态：连接正常 ⇒ 这一格收起来，不占位置
    assert.strictEqual(conn.hidden, true, "演示态下连接状态那一格不该露出来");
    const deps = window.document.getElementById("status-deps").textContent;
    assert.notStrictEqual(deps, "后端未连接", "「后端未连接」又写进依赖槽了（用户会去重装 ffmpeg）");
  });

  await check("加载态：转圈带 role=status，不是一句「正在加载」", async () => {
    const host = window.document.createElement("div");
    host.appendChild(WB.ui.loading("正在读取素材库…"));
    const box = host.querySelector(".empty--loading");
    assert.ok(box, "ui.loading 没有 .empty--loading");
    assert.strictEqual(box.getAttribute("role"), "status", "加载态没有 role=status（读屏用户听不到）");
    assert.strictEqual(box.getAttribute("aria-live"), "polite", "加载态没有 aria-live");
    assert.ok(box.textContent.indexOf("正在读取素材库") >= 0, "加载文案丢了");
    assert.strictEqual(box.querySelectorAll(".empty__title").length, 0,
      "加载态不该有标题——它是「还没有结论」，不是「结论是空的」");
  });

  await check("错误态：可重试才给按钮，不可重试就不给", async () => {
    // 可重试：有按钮，点了会回调
    let hits = 0;
    const retryable = WB.ui.errorFrom(
      { message: "网络断了", retryable: true },
      () => { hits += 1; },
      "读不到任务"
    );
    assert.strictEqual(retryable.getAttribute("role"), "alert", "错误块没有 role=alert");
    const btn = retryable.querySelector("button");
    assert.ok(btn, "可重试的错误没有重试按钮");
    btn.click();
    assert.strictEqual(hits, 1, "重试按钮没触发回调");
    assert.ok(retryable.textContent.indexOf("网络断了") >= 0, "错误原文丢了");

    // 不可重试：不给按钮（点了也白点，还会让人以为是网络问题）
    const fatal = WB.ui.errorFrom(
      { message: "接口地址没填", retryable: false },
      () => { hits += 1; },
      "读不到任务"
    );
    assert.strictEqual(fatal.querySelectorAll("button").length, 0,
      "不可重试的错误也长了重试按钮");
    assert.ok(fatal.textContent.indexOf("接口地址没填") >= 0, "不可重试的错误文案丢了");
  });

  await check("任务中心空态：给按钮，不让人去点右下角", async () => {
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "job.list") return Promise.resolve([]);
      return realRpc.call(WB, method, params, opts);
    };
    try {
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(60);
      // 先把前面检查可能留下的弹窗全关掉，否则拿到的是旧的那个。
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(80);
      window.document.getElementById("status-jobs").click();
      // 按标题挑，不按位置挑：前面几项检查可能还留着别的弹窗，
      // `.modal .modal__body` 拿到的是 DOM 里第一个，未必是刚开的这个。
      const dialogs = [...window.document.querySelectorAll(".modal")];
      const target = dialogs.find((d) => {
        const head = d.querySelector(".modal__head");
        return head && head.textContent.indexOf("任务中心") >= 0;
      });
      assert.ok(target, "任务中心没打开（现存弹窗 " + dialogs.length + " 个）");
      const body = target.querySelector(".modal__body");
      // 等的是"填充完成"，不是"有子节点"：.modal__body 里一创建就有一个空的
      // div.col（那是 openJobsModal 传进去的容器本身），children.length > 0
      // 在 job.list 回来之前就已经成立，判据会抢跑读到空容器。
      await until(() => body.textContent.trim().length > 0, "任务中心填充完成");
      const text = body.textContent;
      assert.ok(text.indexOf("还没有任务") >= 0,
        "空态文案不对：[" + text.slice(0, 120) + "] html=" + body.innerHTML.slice(0, 400));
      assert.ok(text.indexOf("右下角") < 0, "空态还在让人去点右下角（那里没有按钮）");
      const demo = [...body.querySelectorAll("button")].find((b) => b.textContent.indexOf("演示任务") >= 0);
      assert.ok(demo, "空态里没有「跑一个演示任务」按钮");
    } finally {
      WB.rpc = realRpc;
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(60);
    }
  });

  await check("弹窗：Tab 在内部循环，关闭后焦点还给原处", async () => {
    const opener = window.document.getElementById("status-jobs");
    opener.focus();
    await tick(40);
    const dlg = WB.ui.modal({
      title: "焦点陷阱自检",
      body: WB.ui.h("p", { text: "两个按钮之间循环" }),
      footer: [
        WB.ui.h("button", { class: "btn", type: "button", text: "甲" }),
        WB.ui.h("button", { class: "btn btn--primary", type: "button", text: "乙" })
      ]
    });
    await tick(60);
    const panel = window.document.querySelector(".modal__panel");
    assert.ok(panel, "弹窗没挂出来");
    assert.strictEqual(panel.getAttribute("tabindex"), "-1", "panel 没有 tabindex=-1，焦点落不进去");
    assert.ok(panel.contains(window.document.activeElement) || window.document.activeElement === panel,
      "打开弹窗后焦点还在页面别处");

    // 焦点落在最后一个可聚焦控件上再按 Tab，必须回到第一个。
    //
    // jsdom 里 offsetParent 恒为 null，而 focusables() 用 offsetParent 过滤
    // "看得见"的控件（那条规则在真浏览器里是对的：display:none 的控件不该进循环）。
    // 所以在 jsdom 里它会过滤掉全部控件、走"没有可聚焦控件"那一支，把焦点留在 panel。
    // 这不是缺陷，是 jsdom 没有布局。判据因此断**不变量**：焦点必须还在 panel 里，
    // 而且绝不能跑到遮罩后面 —— 那才是这一条真正要守的东西。
    const focusables = [...panel.querySelectorAll("button")];
    assert.ok(focusables.length >= 3, "弹窗里的可聚焦控件太少：" + focusables.length);
    focusables[focusables.length - 1].focus();
    const ev = new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    window.document.dispatchEvent(ev);
    await tick(40);
    const active = window.document.activeElement;
    assert.ok(active === panel || panel.contains(active),
      "按 Tab 后焦点跑到弹窗外面了（role=dialog aria-modal 是空承诺）");

    dlg.close();
    await tick(60);
    assert.strictEqual(window.document.activeElement, opener,
      "关闭弹窗后焦点没有还给打开它的那个按钮");
  });

  await check("三态：切页时上一页的 destroy 真的跑了", async () => {
    // 用一个临时路由验证机制本身：注册 → 进入 → 离开，destroy 必须被调用一次
    let destroyed = 0;
    WB.router.define("_tristate_probe", {
      title: "探针",
      render: function () { return WB.ui.h("div", { class: "page", text: "探针" }); },
      destroy: function () { destroyed += 1; }
    });
    WB.router.go("_tristate_probe");
    await tick(120);
    WB.router.go("library");
    await tick(120);
    assert.strictEqual(destroyed, 1, "离开页面时 destroy 没被调用（或调用了多次）：" + destroyed);
  });

  await check("三态：destroy 抛异常不阻断路由", async () => {
    WB.router.define("_tristate_boom", {
      title: "炸的探针",
      render: function () { return WB.ui.h("div", { class: "page", text: "炸的探针" }); },
      destroy: function () { throw new Error("清理失败"); }
    });
    WB.router.go("_tristate_boom");
    await tick(120);
    WB.router.go("library");
    await tick(160);
    assert.strictEqual(WB.router.current().route, "library",
      "上一页 destroy 抛异常把路由卡住了（用户点左栏没反应）");
    assert.strictEqual($("#page-title").textContent.trim(), "素材库", "没落到素材库");
  });

  await check("字幕页：Ctrl+F 开的是批量替换，不是全局搜索", async () => {
    WB.router.go("subtitles");
    await tick(400);
    const search = window.document.getElementById("global-search");
    search.blur();
    const view = $("#view");
    assert.ok(view, "字幕页没渲染");
    // 字幕页的 Ctrl+F 监听挂在列表滚动容器上（onKeyDown 是列表的 handler），
    // 事件从那里冒泡到 document —— 这正是真实路径：焦点在列表里，按 Ctrl+F。
    const listScroll = window.document.getElementById("sub-scroll");
    assert.ok(listScroll, "字幕页没有列表容器，没法复现键盘路径");
    const ev = new window.KeyboardEvent("keydown", {
      key: "f", ctrlKey: true, bubbles: true, cancelable: true
    });
    listScroll.dispatchEvent(ev);
    await tick(120);
    assert.strictEqual(ev.defaultPrevented, true,
      "字幕页的 Ctrl+F 没有被页面自己拦下（全局搜索会把它吃掉）");
    assert.notStrictEqual(window.document.activeElement, search,
      "在字幕页按 Ctrl+F，焦点被全局搜索抢走了（替换框根本没开）");
  });

  await check("提醒设计：启动恢复有中断任务或回退项目时弹出明确提醒", async () => {
    const host = window.document.getElementById("toasts");
    host.textContent = "";
    assert.strictEqual(typeof WB._notifyRecovery, "function", "没有暴露 WB._notifyRecovery");
    WB._notifyRecovery({ recovery: { jobs: 2, merges: 0, projects: 1 } });
    await tick(40);
    const toast = host.querySelector(".toast--warning");
    assert.ok(toast, "启动恢复没有弹出 warning 提醒");
    const txt = toast.textContent;
    assert.ok(txt.indexOf("2 个未完成任务") >= 0, "提醒里没写中断任务数：" + txt);
    assert.ok(txt.indexOf("1 个项目") >= 0, "提醒里没写回退项目数：" + txt);
    host.textContent = "";
  });

  await check("提醒设计：任务中心显示中文任务名与失败原因（error_message）", async () => {
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "job.list") {
        return Promise.resolve([{
          id: "job_fail_reason",
          type: "clip.export",
          status: "failed",
          progress: 0.4,
          stage: "",
          error_message: "编码器初始化失败"
        }]);
      }
      return realRpc.call(WB, method, params, opts);
    };
    try {
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(60);
      window.document.getElementById("status-jobs").click();
      await until(() => {
        const body = window.document.querySelector(".modal .modal__body");
        return body && body.querySelector('[data-job-id="job_fail_reason"]');
      }, "任务中心渲染失败行");
      const row = window.document.querySelector('[data-job-id="job_fail_reason"]');
      assert.ok(row.textContent.indexOf("导出切片") >= 0, "任务标题没有中文名：" + row.textContent);
      assert.ok(row.textContent.indexOf("编码器初始化失败") >= 0, "任务中心没显示 error_message：" + row.textContent);
    } finally {
      WB.rpc = realRpc;
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(60);
    }
  });

  await check("提醒设计：Toast 支持 ok 等级归一与手动点 × 关闭", async () => {
    const host = window.document.getElementById("toasts");
    host.textContent = "";
    const node = WB.ui.toast("测一下关闭", "ok", 10000);
    assert.ok(node, "ui.toast 没返回节点");
    assert.ok(node.classList.contains("toast--success"), "ok 等级没有归一为 toast--success：" + node.className);
    const closeBtn = node.querySelector(".toast__close");
    assert.ok(closeBtn, "toast 没有手动关闭按钮 .toast__close");
    closeBtn.click();
    assert.strictEqual(node.parentNode, null, "点关闭按钮后 toast 没移除");
  });

  await check("防呆设计：样式页内置预设禁用删除，自定义预设删除前必弹确认框", async () => {
    WB.router.go("styles", {});
    await tick(500);
    // 预设改成下拉选择：内置项是 option，delete 位于「更多」菜单里
    const selectBuiltin = window.document.getElementById("styles-preset-select");
    const defaultOpt = selectBuiltin.querySelector('option[data-preset-id="default"]');
    assert.ok(defaultOpt, "样式下拉找不到 default 内置预设");
    selectBuiltin.value = "default";
    selectBuiltin.dispatchEvent(new window.Event("change", { bubbles: true }));
    await tick(200);
    window.document.getElementById("styles-more-btn").click();
    const delBuiltin = window.document.getElementById("styles-delete");
    assert.ok(delBuiltin && delBuiltin.disabled, "选中内置预设时删除按钮应该禁用");

    // 另存一个自定义预设，再选中它测删除确认框
    window.document.getElementById("styles-save-as").click();
    await tick(100);
    const saveOk = [...window.document.querySelectorAll(".modal__foot button")].find(
      (b) => b.textContent.trim() === "保存"
    );
    assert.ok(saveOk, "另存弹窗找不到保存按钮");
    saveOk.click();
    await tick(250);

    const selectCustom = window.document.getElementById("styles-preset-select");
    const customOptions = [...selectCustom.querySelectorAll("option[data-preset-id]")].filter(
      (opt) => opt.textContent.indexOf("内置") < 0
    );
    assert.ok(customOptions.length >= 1, "另存后没出现自定义预设");
    selectCustom.value = customOptions[customOptions.length - 1].value;
    selectCustom.dispatchEvent(new window.Event("change", { bubbles: true }));
    await tick(250);

    window.document.getElementById("styles-more-btn").click();
    const delCustom = window.document.getElementById("styles-delete");
    assert.ok(delCustom && !delCustom.disabled, "选中自定义预设后删除按钮应当可用");

    let deleteCalls = 0;
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "style.delete") deleteCalls += 1;
      return realRpc.call(WB, method, params, opts);
    };
    try {
      delCustom.click();
      await tick(100);
      const confirmModal = [...window.document.querySelectorAll(".modal")].find(
        (m) => m.textContent.indexOf("删除这个预设") >= 0
      );
      assert.ok(confirmModal, "删除自定义预设前没有弹出确认框");
      const cancelBtn = [...confirmModal.querySelectorAll(".modal__foot button")].find(
        (b) => b.textContent.trim() === "取消"
      );
      assert.ok(cancelBtn, "确认框找不到取消按钮");
      cancelBtn.click();
      await tick(100);
      assert.strictEqual(deleteCalls, 0, "点取消却发起了 style.delete");

      window.document.getElementById("styles-more-btn").click();
      window.document.getElementById("styles-delete").click();
      await tick(100);
      const confirmModal2 = [...window.document.querySelectorAll(".modal")].find(
        (m) => m.textContent.indexOf("删除这个预设") >= 0
      );
      const confirmDel = [...confirmModal2.querySelectorAll(".modal__foot button")].find(
        (b) => b.textContent.trim() === "删除"
      );
      assert.ok(confirmDel, "确认框找不到删除按钮");
      confirmDel.click();
      await tick(200);
      assert.strictEqual(deleteCalls, 1, "点确认删除后没有发 style.delete");
    } finally {
      WB.rpc = realRpc;
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(40);
    }
  });

  await check("视觉与Token：切片台时间轴读取真实存在的波形颜色变量", () => {
    const tlSrc = fs.readFileSync(path.join(WEB, "js", "components", "timeline.js"), "utf8");
    assert.ok(tlSrc.indexOf('pick("--wave")') >= 0, "timeline.js 没有读取 tokens.css 的 --wave");
    assert.strictEqual(tlSrc.indexOf("--wave-line"), -1, "timeline.js 还在引用不存在的 --wave-line");
    assert.strictEqual(tlSrc.indexOf("--wave-bg"), -1, "timeline.js 还在引用不存在的 --wave-bg");
    const appCss = fs.readFileSync(path.join(WEB, "css", "app.css"), "utf8");
    assert.ok(appCss.indexOf('.statusbar__dot[data-active="true"]') >= 0, "app.css 缺少状态点亮起样式");
    assert.strictEqual(/--(?:sp|fs)-/.test(appCss), false, "app.css 还残留未定义的 --sp- / --fs- 变量");
  });

  // ------------------------------------------------------------------
  // 自定义处理模式（新建任务页编排面板 / 手动合并清单 / 模式透传）
  // ------------------------------------------------------------------

  async function ntGo(modeId) {
    WB.router.go("newtask", {});
    await tick(500);
    const sel = $("#newtask-mode-select");
    assert.ok(sel, "新建任务页没有渲染处理模式下拉 #newtask-mode-select");
    sel.value = modeId;
    sel.dispatchEvent(new window.Event("change", { bubbles: true }));
    await tick(400);
    return sel;
  }

  async function ntEditor(open) {
    const btn = $("#newtask-mode-toggle");
    assert.ok(btn, "找不到「配置模式」按钮 #newtask-mode-toggle");
    const isOpen = $("#newtask-mode-editor").textContent !== "";
    if (open !== isOpen) {
      btn.click();
      await tick(80);
    }
    return $("#newtask-mode-editor");
  }

  function ntModules() {
    return Array.prototype.slice
      .call(window.document.querySelectorAll(".nt-mode__step"))
      .map((node) => node.getAttribute("data-step-module"));
  }

  await check("自定义处理模式：默认选中内置模式并渲染顺序摘要", async () => {
    const sel = await ntGo("transcribe_summary");
    assert.strictEqual(sel.value, "transcribe_summary", "下拉没有选中 task_mode.list 的 active_id");
    const texts = Array.prototype.slice.call(sel.options).map((o) => o.textContent.trim());
    assert.strictEqual(texts.length, 6, "处理模式选项应该有 6 个，实际 " + texts.length);
    assert.strictEqual(texts[0], "仅下载 / 导入（内置）", "第一个选项不是内置的「仅下载 / 导入」");
    assert.ok(texts.indexOf("我的口播精修流程") >= 0, "自定义处理模式没有出现在下拉里");
    assert.strictEqual(
      $("#newtask-mode-summary").textContent.trim(),
      "执行顺序：1. 语音转录 → 2. 内容总结",
      "顺序摘要文案不对"
    );
    assert.strictEqual($("#newtask-mode-delete").disabled, true, "内置处理模式居然可以删除");
    assert.strictEqual($("#newtask-mode-saveas").disabled, false, "有步骤时「另存为」不该禁用");

    await ntGo("download_only");
    assert.strictEqual(
      $("#newtask-mode-summary").textContent.trim(),
      "仅获取源视频入库，不自动执行后续模块。",
      "空步骤的摘要文案不对"
    );
    assert.strictEqual($("#newtask-mode-saveas").disabled, true, "没有步骤时「另存为」应该禁用");

    await ntGo("tm_mock_saved");
    assert.strictEqual($("#newtask-mode-delete").disabled, false, "自定义处理模式应该可以删除");
    assert.strictEqual(
      $("#newtask-mode-summary").textContent.trim(),
      "执行顺序：1. 语音转录 → 2. 字幕优化 → 3. 字幕 / 视频导出",
      "自定义处理模式的顺序摘要不对"
    );
  });

  await check("自定义处理模式：编排面板渲染、依赖守卫与上下移动", async () => {
    await ntGo("transcribe_summary");
    const editor = await ntEditor(true);
    assert.ok(editor.textContent.indexOf("已启用模块（按自上而下顺序执行）") >= 0, "编排面板缺少步骤区标题");
    assert.ok(
      editor.textContent.indexOf("切片候选依赖内容总结；字幕/总结模块依赖语音转录") >= 0,
      "编排面板缺少依赖说明"
    );
    assert.deepStrictEqual(ntModules(), ["transcribe", "summary.run"], "初始步骤顺序不对");
    const titles = Array.prototype.slice
      .call(editor.querySelectorAll(".nt-mode__step .styles__card-title"))
      .map((n) => n.textContent.trim());
    assert.deepStrictEqual(titles, ["1. 语音转录", "2. 内容总结"], "步骤标题没有按顺序编号");

    const guard = Array.prototype.slice.call(editor.querySelectorAll(".nt-step__up, .nt-step__down"));
    assert.strictEqual(guard.length, 4, "两步应该各有两个移动按钮，实际 " + guard.length);
    guard.forEach((btn) => {
      assert.strictEqual(
        btn.disabled,
        true,
        "违反硬依赖的「" + btn.textContent.trim() + "」按钮没有被禁用"
      );
    });

    assert.ok(editor.querySelector('[data-add-module="clip.focus"]'), "未使用的模块没有出现在候选池");
    assert.strictEqual(
      editor.querySelector('[data-add-module="transcribe"]'),
      null,
      "已启用的模块不该再出现在候选池"
    );

    editor.querySelector('[data-add-module="clip.focus"]').click();
    await tick(120);
    assert.deepStrictEqual(
      ntModules(),
      ["transcribe", "summary.run", "clip.focus"],
      "添加模块后顺序不对"
    );
    assert.ok(
      window.document.getElementById("toasts").textContent.indexOf("已自动补齐前置模块") < 0,
      "clip.focus 没有前置依赖，不该弹补齐提示"
    );
    assert.ok(editor.textContent.indexOf("有未保存的改动") >= 0, "改过步骤却没有未保存提示");

    const upButtons = Array.prototype.slice.call(editor.querySelectorAll(".nt-step__up"));
    assert.strictEqual(upButtons[2].disabled, false, "clip.focus 没有前置约束，应该能上移");
    upButtons[2].click();
    await tick(120);
    assert.deepStrictEqual(
      ntModules(),
      ["transcribe", "clip.focus", "summary.run"],
      "上移没有生效"
    );
  });

  await check("自定义处理模式：智能断句的缺词策略三态不丢跟随设置", async () => {
    await ntGo("transcribe_summary");
    const editor = await ntEditor(true);
    const add = editor.querySelector('[data-add-module="subtitle.split"]');
    assert.ok(add, "候选池没有智能断句模块");
    add.click();
    await tick(150);
    const step = Array.prototype.slice
      .call(editor.querySelectorAll(".nt-mode__step"))
      .find((node) => node.textContent.indexOf("智能断句") >= 0);
    assert.ok(step, "加入智能断句后没有渲染步骤卡");
    const sel = step.querySelector("select");
    assert.ok(sel, "智能断句步骤没有「缺词时间戳时」下拉");
    assert.strictEqual(sel.value, "", "智能断句默认应该跟随设置，实际 " + sel.value);
    const options = Array.prototype.slice.call(sel.options).map((o) => [o.value, o.textContent.trim()]);
    assert.deepStrictEqual(
      options,
      [["", "跟随设置"], ["skip", "跳过"], ["estimate", "按字数估算"]],
      "智能断句缺词策略不是三态：" + JSON.stringify(options)
    );
  });

  await check("自定义处理模式：前置补齐、依赖级联移除、另存为与删除确认", async () => {
    await ntGo("download_only");
    const editor = await ntEditor(true);
    const toasts = window.document.getElementById("toasts");
    assert.ok(
      editor.textContent.indexOf("当前未启用后续模块（仅下载或导入源视频）。可从下方点击添加模块。") >= 0,
      "空步骤时没有空态提示"
    );

    editor.querySelector('[data-add-module="summary.run"]').click();
    await tick(150);
    assert.deepStrictEqual(ntModules(), ["transcribe", "summary.run"], "加内容总结没有自动补上语音转录");
    assert.ok(toasts.textContent.indexOf("已自动补齐前置模块：语音转录") >= 0, "自动补齐没有点名补了哪个模块");

    editor.querySelector('[data-add-module="subtitle.optimize"]').click();
    await tick(150);
    assert.deepStrictEqual(
      ntModules(),
      ["transcribe", "summary.run", "subtitle.optimize"],
      "追加模块的顺序不对"
    );

    editor.querySelectorAll(".nt-step__remove")[0].click();
    await tick(150);
    assert.deepStrictEqual(ntModules(), [], "移除语音转录没有级联移除下游模块");
    assert.ok(
      toasts.textContent.indexOf("已同步移除依赖它的下游模块：内容总结、字幕优化") >= 0,
      "级联移除的提示不对"
    );

    editor.querySelector('[data-add-module="summary.run"]').click();
    await tick(150);
    assert.deepStrictEqual(ntModules(), ["transcribe", "summary.run"], "第二次补前置失败");

    const calls = [];
    const realRpc = window.WB.rpc;
    window.WB.rpc = function (method, params, opts) {
      calls.push({ method: method, params: params });
      return realRpc.call(window.WB, method, params, opts);
    };
    try {
      $("#newtask-mode-saveas-inline").click();
      await tick(150);
      const nameInput = window.document.querySelector('.modal input.input[data-field="prompt"]');
      assert.ok(nameInput, "「另存为新模式」没有弹出命名输入框");
      assert.strictEqual(nameInput.value, "仅下载 / 导入", "命名框没有预填当前处理模式名");
      nameInput.value = "我的测试流程";
      const saveBtn = [...window.document.querySelectorAll(".modal__foot button")].find(
        (b) => b.textContent.trim() === "保存"
      );
      assert.ok(saveBtn, "命名框找不到「保存」按钮");
      saveBtn.click();
      await tick(250);
      const saveCall = calls.filter((c) => c.method === "task_mode.save").pop();
      assert.ok(saveCall, "点保存没有发 task_mode.save");
      assert.strictEqual(saveCall.params.name, "我的测试流程", "保存的名字不对");
      // 页面侧数组带的是 jsdom 那个 realm 的 Array.prototype，deepStrictEqual 连原型一起比，
      // 内容一样也判不等。Array.from 在测试这个 realm 里重建一份，比的才是内容。
      assert.deepStrictEqual(
        Array.from(saveCall.params.steps, (s) => String(s.module)),
        ["transcribe", "summary.run"],
        "保存的步骤不对"
      );
      assert.ok(toasts.textContent.indexOf("已保存处理模式：我的测试流程") >= 0, "保存后没有成功提示");
      assert.strictEqual($("#newtask-mode-delete").disabled, false, "新存的处理模式应该可以删除");

      $("#newtask-mode-delete").click();
      await tick(150);
      const cancelModal = [...window.document.querySelectorAll(".modal")].find(
        (m) => m.textContent.indexOf("删除「我的测试流程」") >= 0
      );
      assert.ok(cancelModal, "删除处理模式前没有弹出确认框");
      const cancelBtn = [...cancelModal.querySelectorAll(".modal__foot button")].find(
        (b) => b.textContent.trim() === "取消"
      );
      assert.ok(cancelBtn, "确认框找不到「取消」按钮");
      cancelBtn.click();
      await tick(150);
      assert.strictEqual(
        calls.filter((c) => c.method === "task_mode.delete").length,
        0,
        "点取消却发起了 task_mode.delete"
      );

      $("#newtask-mode-delete").click();
      await tick(150);
      const okModal = [...window.document.querySelectorAll(".modal")].find(
        (m) => m.textContent.indexOf("删除「我的测试流程」") >= 0
      );
      assert.ok(okModal, "第二次点删除没有弹出确认框");
      const okBtn = [...okModal.querySelectorAll(".modal__foot button")].find(
        (b) => b.textContent.trim() === "删除"
      );
      assert.ok(okBtn, "确认框找不到「删除」按钮");
      okBtn.click();
      await tick(300);
      assert.strictEqual(
        calls.filter((c) => c.method === "task_mode.delete").length,
        1,
        "点确认删除后没有发 task_mode.delete"
      );
      assert.ok(toasts.textContent.indexOf("已删除处理模式：我的测试流程") >= 0, "删除后没有成功提示");
      const left = Array.prototype.slice
        .call($("#newtask-mode-select").options)
        .map((o) => o.textContent.trim());
      assert.strictEqual(left.length, 6, "删除自定义模式后选项数没有回到 6，实际 " + left.length);
    } finally {
      window.WB.rpc = realRpc;
      Array.prototype.slice.call(window.document.querySelectorAll(".modal__x")).forEach((b) => b.click());
      await tick(40);
    }
  });

  await check("自定义处理模式：手动合并清单的多段排序与确认合并参数", async () => {
    await ntGo("merge_full");
    const editor = await ntEditor(true);
    assert.deepStrictEqual(
      ntModules(),
      ["merge.run", "transcribe", "summary.run", "clip.analyze"],
      "merge_full 的步骤不对"
    );
    assert.strictEqual(
      editor.querySelector(".nt-mode__step .styles__card-title").textContent.trim(),
      "1. 合并片段（手动确认节点）",
      "手动确认节点没有在标题里标注"
    );

    const card = $("#newtask-merge-card");
    assert.ok(
      card.textContent.indexOf("待合并片段清单（手动确认后合并，成片作为下一步执行依据）") >= 0,
      "缺少待合并片段清单"
    );

    // 每点一次「移除」都会整卡重绘，旧节点随即脱离文档；必须每轮现取第一行，不能拿开局那份快照。
    for (let guard = 0; guard < 20; guard += 1) {
      const rows = card.querySelectorAll(".nt-merge__row");
      if (!rows.length) break;
      const btns = rows[0].querySelectorAll(".btn");
      btns[btns.length - 1].click();
      await tick(80);
    }
    assert.strictEqual(card.querySelectorAll(".nt-merge__row").length, 0, "清空待合并片段失败");
    assert.ok(
      card.textContent.indexOf("还没有片段。点「添加本地片段」挑几段视频，或在上面导入/下载后回到这里确认。") >= 0,
      "空清单没有提示文案"
    );
    assert.strictEqual($("#newtask-merge-confirm").disabled, true, "0 段时不该能开始合并");

    const realRpc = window.WB.rpc;
    const calls = [];
    window.WB.rpc = function (method, params, opts) {
      calls.push({ method: method, params: params });
      if (method === "fs.pick") {
        return Promise.resolve({ path: "C:/local/a.mp4|C:/local/b.mp4|C:/local/c.mp4" });
      }
      return realRpc.call(window.WB, method, params, opts);
    };
    try {
      $("#newtask-merge-add-local").click();
      await tick(250);
      const titles = Array.prototype.slice
        .call(card.querySelectorAll(".nt-merge__row .truncate"))
        .map((n) => n.textContent.trim());
      assert.deepStrictEqual(titles, ["a.mp4", "b.mp4", "c.mp4"], "多选加入的片段顺序或命名不对");
      assert.ok(card.textContent.indexOf("已选 3 段") >= 0, "已选段数没有更新");
      assert.strictEqual($("#newtask-merge-confirm").disabled, false, "3 段时应该能开始合并");
      assert.strictEqual(
        $("#newtask-merge-confirm").textContent.trim(),
        "开始合并并执行后续任务（3 段）",
        "合并按钮文案没有带段数"
      );
      assert.ok(
        window.document.getElementById("toasts").textContent.indexOf("已加入待合并片段：3 段") >= 0,
        "加入片段没有提示"
      );

      const thirdRow = card.querySelectorAll(".nt-merge__row")[2];
      thirdRow.querySelectorAll(".btn")[0].click();
      await tick(100);
      const after = Array.prototype.slice
        .call(card.querySelectorAll(".nt-merge__row .truncate"))
        .map((n) => n.textContent.trim());
      assert.deepStrictEqual(after, ["a.mp4", "c.mp4", "b.mp4"], "片段上移没有生效");

      const titleInput = $("#newtask-merge-title");
      titleInput.value = "合并测试";
      titleInput.dispatchEvent(new window.Event("input", { bubbles: true }));
      const modeSel = $("#newtask-merge-mode");
      modeSel.value = "precise";
      modeSel.dispatchEvent(new window.Event("change", { bubbles: true }));
      await tick(100);

      $("#newtask-merge-confirm").click();
      await tick(350);
      const confirmCall = calls.filter((c) => c.method === "task_mode.confirm_merge").pop();
      assert.ok(confirmCall, "点「开始合并」没有发 task_mode.confirm_merge");
      assert.strictEqual(confirmCall.params.pending_id, "pm_mock_1", "待合并任务 id 没有带上");
      assert.deepStrictEqual(
        Array.from(confirmCall.params.paths, String),
        ["C:/local/a.mp4", "C:/local/c.mp4", "C:/local/b.mp4"],
        "提交的片段顺序不对"
      );
      assert.strictEqual(confirmCall.params.mode, "precise", "合并模式没有传下去");
      assert.strictEqual(confirmCall.params.title, "合并测试", "合并标题没有传下去");
      assert.deepStrictEqual(
        Array.from(confirmCall.params.post_steps, (s) => String(s.module)),
        ["transcribe", "summary.run", "clip.analyze"],
        "后续步骤没有按 merge.run 之后的顺序提交"
      );
      assert.ok(
        window.document.getElementById("toasts").textContent.indexOf(
          "已开始合并：j_mock_merge，完成后会自动执行后续模块"
        ) >= 0,
        "开始合并没有成功提示"
      );
      assert.ok(card.textContent.indexOf("已选 0 段") >= 0, "合并后清单没有清空");
    } finally {
      window.WB.rpc = realRpc;
    }
  });

  await check("自定义处理模式：下载与导入都把模式与步骤传给后端", async () => {
    await ntGo("transcribe_summary");
    await ntEditor(false);

    const realRpc = window.WB.rpc;
    const calls = [];
    window.WB.rpc = function (method, params, opts) {
      calls.push({ method: method, params: params });
      if (method === "fs.pick") {
        return Promise.resolve({ path: "C:/local/one.mp4|C:/local/two.mp4" });
      }
      return realRpc.call(window.WB, method, params, opts);
    };
    try {
      const url = $("#newtask-url");
      url.value = "https://www.bilibili.com/video/BV1aa411c7m1";
      url.dispatchEvent(new window.Event("input", { bubbles: true }));
      const parseBtn = [...window.document.querySelectorAll("#view button")].find(
        (b) => b.textContent.trim() === "解析"
      );
      assert.ok(parseBtn, "找不到「解析」按钮");
      parseBtn.click();
      await tick(450);

      const primary = $("#view .nt-bar .btn--primary");
      assert.ok(primary, "解析后没有出现开始下载按钮");
      assert.strictEqual(
        primary.textContent.trim(),
        "开始下载并按模式处理（3 集）",
        "开始按钮没有体现处理模式"
      );
      primary.click();
      await tick(450);

      const startCall = calls.filter((c) => c.method === "download.start").pop();
      assert.ok(startCall, "点开始下载没有发 download.start");
      assert.strictEqual(startCall.params.mode_id, "transcribe_summary", "download.start 没带 mode_id");
      assert.deepStrictEqual(
        Array.from(startCall.params.steps, (s) => String(s.module)),
        ["transcribe", "summary.run"],
        "download.start 没带步骤"
      );
      assert.strictEqual(startCall.params.items.length, 3, "下载的集数不对");

      const jobs = await WB.rpc("job.list", {});
      const stepJobs = (jobs || []).filter((j) => String(j.id || "").indexOf("j_mock_step_") === 0);
      assert.strictEqual(stepJobs.length, 2, "按模式执行没有排进任务队列，实际 " + stepJobs.length + " 个");
      assert.deepStrictEqual(
        Array.from(stepJobs, (j) => String(j.type)).sort(),
        ["summary.run", "transcribe"],
        "排队任务的模块不对"
      );
      assert.strictEqual(stepJobs[0].status, "queued", "新排的步骤任务不是排队态");
      assert.strictEqual(stepJobs[0].project_id, "p_demo_1", "步骤任务没有挂到下载出来的项目上");

      await ntGo("transcribe_summary");
      const pickBtn = [...window.document.querySelectorAll("#view button")].find(
        (b) => b.textContent.trim() === "选本地文件"
      );
      assert.ok(pickBtn, "找不到「选本地文件」按钮");
      pickBtn.click();
      await tick(450);

      const importCall = calls.filter((c) => c.method === "import.local").pop();
      assert.ok(importCall, "选本地文件没有发 import.local");
      assert.deepStrictEqual(
        Array.from(importCall.params.paths, String),
        ["C:/local/one.mp4", "C:/local/two.mp4"],
        "导入的路径不对"
      );
      assert.strictEqual(importCall.params.mode_id, "transcribe_summary", "import.local 没带 mode_id");
      assert.deepStrictEqual(
        Array.from(importCall.params.steps, (s) => String(s.module)),
        ["transcribe", "summary.run"],
        "import.local 没带步骤"
      );
    } finally {
      window.WB.rpc = realRpc;
    }
  });

  await check("总结页发布卡集成栏：本地项目支持输入视频链接/BV/av 点「解析」回显标题且不冲掉草稿标题，也支持不点解析直接保存草稿绑定", async () => {
    WB.pages.summary.state.mode = "video";
    WB.router.go("summary", {});
    await until(
      () => $("#view").querySelector("#sum-project option[value='p_demo_3']"),
      "总结页项目下拉包含本地项目 p_demo_3"
    );
    const sumProject = $("#view").querySelector("#sum-project");
    sumProject.value = "p_demo_3";
    sumProject.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await until(
      () => WB.pages.publish.state.filterProjectId === "p_demo_3" &&
        $("#view").querySelector("#pb-project") &&
        $("#view").querySelector("#pb-project").value === "p_demo_3",
      "发布卡切换到本地项目 p_demo_3"
    );

    const genBtn = [...$("#view").querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "从总结生成"
    );
    assert.ok(genBtn, "找不到「从总结生成」按钮");
    genBtn.click();
    await until(() => $("#view").querySelector("#pb-video-input"), "发布卡渲染集成视频输入栏");
    assert.ok($("#view").querySelector("#pb-video-probe"), "缺少「解析」按钮 #pb-video-probe");
    assert.strictEqual($("#view").querySelector("#pb-bvid"), null, "旧 #pb-bvid 不应再出现");
    assert.strictEqual($("#view").querySelector("#pb-aid"), null, "旧 #pb-aid 不应再出现");

    const titleBox = $("#view").querySelector("#pb-title");
    titleBox.value = "用户手写笔记标题（不被解析覆盖）";
    titleBox.dispatchEvent(new dom.window.Event("input", { bubbles: true }));

    const videoInput = $("#view").querySelector("#pb-video-input");
    videoInput.value = "https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.788";
    videoInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    $("#view").querySelector("#pb-video-probe").click();
    await until(
      () => $("#view").querySelector("#pb-video-meta.pb-video-meta--ok"),
      "点解析后回显视频信息"
    );

    const metaText = $("#view").querySelector("#pb-video-meta").textContent;
    assert.ok(metaText.indexOf("已识别：BV1xx411c7mD") >= 0, "回显缺 BV：" + metaText);
    assert.ok(metaText.indexOf("av778899") >= 0, "回显缺 av：" + metaText);
    assert.ok(/《[^》]+》/.test(metaText), "回显缺线上视频标题：" + metaText);
    assert.ok(metaText.indexOf("UP ") >= 0, "回显缺 UP 名：" + metaText);
    assert.strictEqual(
      $("#view").querySelector("#pb-video-input").value,
      "BV1xx411c7mD",
      "解析后输入框应归一为标准 BV 号"
    );
    assert.strictEqual(
      $("#view").querySelector("#pb-title").value,
      "用户手写笔记标题（不被解析覆盖）",
      "点解析回显视频标题时不能覆盖笔记草稿标题"
    );

    // 不点解析，直接填 av 号并保存草稿绑定
    const inputAv = $("#view").querySelector("#pb-video-input");
    inputAv.value = "av889900";
    inputAv.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const saveBtn1 = [...$("#view").querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "保存草稿"
    );
    saveBtn1.click();
    await until(
      () => WB.pages.publish.state.current &&
        WB.pages.publish.state.video &&
        WB.pages.publish.state.video.aid === 889900 &&
        !WB.pages.publish.state.busy,
      "不点解析直接填 av 号保存草稿绑定"
    );
    assert.strictEqual(WB.pages.publish.state.video.aid, 889900);
    assert.ok(WB.pages.publish.state.video.bvid, "av 号直存绑定后应补齐 bvid");
    assert.strictEqual(
      $("#view").querySelector("#pb-title").value,
      "用户手写笔记标题（不被解析覆盖）",
      "保存草稿后用户修改的笔记标题仍应保留"
    );
    assert.ok(
      $("#view").querySelector(".pb-gate").textContent.indexOf("这个项目没有 BV 号") < 0,
      "绑定后门禁不应再提示缺少 BV 号"
    );

    // 不点解析，直接填完整视频链接保存草稿换绑
    const inputUrl = $("#view").querySelector("#pb-video-input");
    inputUrl.value = "https://www.bilibili.com/video/BV1yy411c7mE/?p=2";
    inputUrl.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const saveBtn2 = [...$("#view").querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "保存草稿"
    );
    saveBtn2.click();
    await until(
      () => WB.pages.publish.state.video &&
        WB.pages.publish.state.video.bvid === "BV1yy411c7mE" &&
        !WB.pages.publish.state.busy,
      "不点解析直接填视频链接保存草稿绑定"
    );
    assert.strictEqual(
      $("#view").querySelector("#pb-video-input").value,
      "BV1yy411c7mE",
      "保存后输入框应回显标准 BV 号"
    );
  });

  await check("总结页发布卡集成栏：视频号修改后未保存时 videoDirty 拦住发布，非法输入与番剧链接报错拦截", async () => {
    const confirmBox = $("#view").querySelector("#pb-confirm");
    assert.ok(confirmBox, "保存草稿后应出现确认勾选框 #pb-confirm");
    confirmBox.checked = true;
    confirmBox.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await until(
      () => WB.pages.publish._internals.publishReady() === true,
      "勾选确认后应可发布"
    );
    const pubBtn0 = [...$("#view").querySelectorAll("button")].find(
      (b) => b.textContent.trim().startsWith("发布笔记")
    );
    assert.ok(pubBtn0 && !pubBtn0.disabled, "未改视频号时发布按钮应可用");

    // 修改视频号但未保存草稿：videoDirty 必须拦住发布
    const vIn = $("#view").querySelector("#pb-video-input");
    vIn.value = "https://www.bilibili.com/video/BV1zz411c7mF";
    vIn.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    vIn.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert.strictEqual(
      WB.pages.publish._internals.videoDirty(),
      true,
      "修改视频号未保存时 videoDirty 应为 true"
    );
    assert.strictEqual(
      WB.pages.publish._internals.publishReady(),
      false,
      "videoDirty 为 true 时 publishReady 必须返回 false"
    );
    assert.ok(
      WB.pages.publish._internals.gateBlockedText().indexOf("视频号改过还没保存") >= 0,
      "gateBlockedText 应提示视频号改过还没保存"
    );
    const pubBtnBlocked = [...$("#view").querySelectorAll("button")].find(
      (b) => b.textContent.trim().startsWith("发布笔记")
    );
    assert.ok(pubBtnBlocked && pubBtnBlocked.disabled, "videoDirty 时发布按钮必须禁用");
    assert.ok(
      $("#view").querySelector(".pb-publish__blocked").textContent.indexOf("视频号改过还没保存") >= 0,
      "界面门禁提示未显示「视频号改过还没保存」"
    );

    // 点解析换成一个新短链视频但仍不保存：依然被 videoDirty 拦住
    const shortIn = $("#view").querySelector("#pb-video-input");
    shortIn.value = "https://b23.tv/AbCdEfG";
    shortIn.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    $("#view").querySelector("#pb-video-probe").click();
    await until(
      () => $("#view").querySelector("#pb-video-meta.pb-video-meta--ok") &&
        $("#view").querySelector("#pb-video-meta").textContent.indexOf("BV1b23411c7m") >= 0,
      "短链解析回显"
    );
    assert.strictEqual(WB.pages.publish._internals.videoDirty(), true, "解析换了新视频未保存仍应拦住");
    assert.strictEqual(WB.pages.publish._internals.publishReady(), false);

    // 改回已保存的 BV 号后应解除拦截
    const restoreIn = $("#view").querySelector("#pb-video-input");
    restoreIn.value = "BV1yy411c7mE";
    restoreIn.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    restoreIn.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert.strictEqual(WB.pages.publish._internals.videoDirty(), false);
    assert.strictEqual(WB.pages.publish._internals.publishReady(), true);

    // 非法输入与番剧链接：点解析与点保存草稿均报错拦截，不覆盖已绑定视频号
    for (const [badVal, expectHint] of [
      ["not-a-video", "请输入普通视频的 BV 号、av 号或 B站视频链接"],
      ["https://www.bilibili.com/bangumi/play/ep12345", "番剧或影视链接不支持绑定发布笔记"],
      ["ep12345", "番剧或影视链接不支持绑定发布笔记"]
    ]) {
      const badIn = $("#view").querySelector("#pb-video-input");
      badIn.value = badVal;
      badIn.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      $("#view").querySelector("#pb-video-probe").click();
      await until(
        () => $("#view").querySelector("#pb-video-meta.pb-video-meta--err"),
        `非法或番剧输入 ${badVal} 解析报错`
      );
      const errText = $("#view").querySelector("#pb-video-meta").textContent;
      assert.ok(errText.indexOf(expectHint) >= 0, `解析报错文案不对 (${badVal}): ${errText}`);

      const saveBad = [...$("#view").querySelectorAll("button")].find(
        (b) => b.textContent.trim() === "保存草稿"
      );
      saveBad.click();
      await until(() => $("#view").querySelector("#publish-error"), `保存拦截报错 ${badVal}`);
      const saveErr = $("#view").querySelector("#publish-error").textContent;
      assert.ok(saveErr.indexOf(expectHint) >= 0, `保存报错文案不对 (${badVal}): ${saveErr}`);
      assert.strictEqual(
        WB.pages.publish.state.video.bvid,
        "BV1yy411c7mE",
        "非法输入不应覆盖已绑定视频号"
      );
    }
  });

  await check("页面切换进度恢复：总结页切到字幕页再切回，进度条与轮询保持恢复且完成收尾", async () => {
    const pid = "p_demo_1";
    const activeJob = {
      id: "j_route_sum_keep",
      type: "summary.run",
      status: "running",
      progress: 0.42,
      stage: "生成初稿",
      project_id: pid,
      payload: { project_id: pid, kind: "fresh" }
    };
    const realRpc = WB.rpc;
    const realToast = WB.toast;
    const toasts = [];
    let currentJobs = [];

    WB.toast = function (message, level, timeoutMs) {
      toasts.push(String(message || ""));
      return realToast.call(WB, message, level, timeoutMs);
    };
    WB.rpc = function (method, params, opts) {
      if (method === "summary.start") {
        currentJobs = [activeJob];
        return Promise.resolve({ job: Object.assign({}, activeJob), role: "wengao", model: "deepseek-chat" });
      }
      if (method === "job.get" && params && params.id === activeJob.id) {
        return Promise.resolve(Object.assign({}, activeJob));
      }
      if (method === "job.list") {
        return Promise.resolve(currentJobs.map((j) => Object.assign({}, j)));
      }
      return realRpc.call(WB, method, params, opts);
    };

    try {
      WB.state.jobs = (WB.state.jobs || []).filter((j) => j && j.type !== "summary.run");
      WB.pages.summary.state.mode = "video";
      WB.pages.summary.state.projectId = pid;
      WB.pages.summary.state.busy = false;
      WB.pages.summary.state.jobId = "";
      WB.router.go("summary", {});
      await until(() => {
        const btn = $("#view").querySelector("#sum-start");
        return !WB.pages.summary.state.loading && btn && !btn.disabled;
      }, "总结页就绪");

      const startBtn = $("#view").querySelector("#sum-start");
      assert.ok(startBtn, "缺少开始总结按钮");
      startBtn.click();

      await until(() => {
        const prog = $("#view").querySelector("#sum-prog");
        const pct = $("#view").querySelector("#sum-pct");
        return prog && prog.style.display !== "none" && pct && pct.textContent === "42%";
      }, "总结启动后应显示 42% 进度条");

      // 切到字幕页并等待，验证不会误判结束或误弹完成提示
      WB.router.go("subtitles", {});
      await tick(350);
      assert.ok(
        !toasts.some((t) => t.indexOf("总结好了") >= 0),
        "离开总结页时不应误弹总结完成 toast：" + JSON.stringify(toasts)
      );

      // 切回总结页：进度条必须立即/同步恢复，且开始按钮保持禁用「生成中…」
      WB.router.go("summary", {});
      await until(() => {
        const prog = $("#view").querySelector("#sum-prog");
        const pct = $("#view").querySelector("#sum-pct");
        const stage = $("#view").querySelector("#sum-stage");
        const btn = $("#view").querySelector("#sum-start");
        return prog && prog.style.display !== "none" &&
          pct && pct.textContent === "42%" &&
          stage && stage.textContent === "生成初稿" &&
          btn && btn.disabled && btn.textContent.trim() === "生成中…";
      }, "切回总结页后应恢复进度条与生成中状态");

      // 切换到其他项目再切回原项目：非当前项目不显示别人进度，切回原项目恢复
      const sel = $("#view").querySelector("#sum-project");
      if (sel && sel.options.length >= 2) {
        const otherId = [...sel.options].map((o) => o.value).find((v) => v && v !== pid);
        if (otherId) {
          sel.value = otherId;
          sel.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
          await until(() => {
            const prog = $("#view").querySelector("#sum-prog");
            return !prog || prog.style.display === "none";
          }, "切到无任务的视频时应隐藏进度条");

          sel.value = pid;
          sel.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
          await until(() => {
            const prog = $("#view").querySelector("#sum-prog");
            const pct = $("#view").querySelector("#sum-pct");
            return prog && prog.style.display !== "none" && pct && pct.textContent === "42%";
          }, "切回原视频时应再次恢复进度条");
        }
      }

      // 任务在后端推进到 succeeded 后，切回的总结页应能正常完成收尾
      activeJob.status = "succeeded";
      activeJob.progress = 1;
      activeJob.stage = "完成";
      currentJobs = [];

      await until(() => {
        const prog = $("#view").querySelector("#sum-prog");
        const btn = $("#view").querySelector("#sum-start");
        return (!prog || prog.style.display === "none") && btn && !btn.disabled;
      }, "任务完成后应隐藏进度条并恢复按钮");
      assert.ok(
        toasts.some((t) => t.indexOf("总结好了") >= 0),
        "任务完成后应提示总结好了：" + JSON.stringify(toasts)
      );
    } finally {
      WB.rpc = realRpc;
      WB.toast = realToast;
      WB.state.jobs = (WB.state.jobs || []).filter((j) => j && j.id !== activeJob.id);
    }
  });

  await check("页面切换进度恢复：合并页与字幕页切走再切回均能恢复在跑任务进度", async () => {
    const mergeJob = {
      id: "j_route_merge_keep",
      type: "merge.run",
      status: "running",
      progress: 0.55,
      stage: "正在拼接"
    };
    const optJob = {
      id: "j_route_opt_keep",
      type: "subtitle.optimize",
      status: "running",
      progress: 0.64,
      stage: "第 2/3 批",
      project_id: "p_demo_1"
    };
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "job.list") {
        return Promise.resolve([Object.assign({}, mergeJob), Object.assign({}, optJob)]);
      }
      if (method === "job.get" && params && params.id === mergeJob.id) {
        return Promise.resolve(Object.assign({}, mergeJob));
      }
      if (method === "job.get" && params && params.id === optJob.id) {
        return Promise.resolve(Object.assign({}, optJob));
      }
      return realRpc.call(WB, method, params, opts);
    };
    try {
      WB.router.go("merge", {});
      await until(() => {
        const st = WB.pages.merge._internals.state;
        return st.running === true && st.jobId === mergeJob.id && Math.round((st.progress || 0) * 100) === 55;
      }, "合并页进入时应恢复在跑合并任务进度");
      WB.router.go("library", {});
      await tick(120);
      WB.router.go("merge", {});
      await until(() => {
        const st = WB.pages.merge._internals.state;
        return st.running === true && st.jobId === mergeJob.id && Math.round((st.progress || 0) * 100) === 55;
      }, "合并页切走再切回后应恢复合并任务进度");

      WB.router.go("subtitles", { project: "p_demo_1" });
      await until(() => {
        const host = $("#view").querySelector("#sub-opt");
        return host && !host.hidden && host.textContent.indexOf("64%") >= 0;
      }, "字幕页切回后应恢复 AI 优化进度面板");
    } finally {
      WB.rpc = realRpc;
      WB.router.go("library", {});
      await tick(100);
      WB.state.jobs = (WB.state.jobs || []).filter(
        (j) => j && j.id !== mergeJob.id && j.id !== optJob.id
      );
    }
  });

  await check("共享轮询：subtitles 与 clips 共用 WB.poll 且 job.any 事件可收尾", async () => {
    assert.ok(WB.poll && typeof WB.poll.watchJob === "function", "缺少 WB.poll.watchJob");
    assert.strictEqual(WB._subtitlesPoll, WB.poll, "subtitles 未使用 WB.poll");
    assert.strictEqual(WB._clipsPoll, WB.poll, "clips 未使用 WB.poll");
    assert.strictEqual(WB.poll.delay(1, 700), 700, "正常阶段间隔不对");
    assert.strictEqual(WB.poll.delay(WB.poll.limit + 1, 700), WB.poll.slow, "超 12 分钟未降频");
    assert.strictEqual(WB.poll.gaveUp(WB.poll.limit + 1), false, "过早放弃");
    assert.strictEqual(WB.poll.gaveUp(WB.poll.hard + 1), true, "超硬上限未脱手");
    assert.ok(WB.poll.elapsedMinutes(WB.poll.limit + 200, 700) >= 15, "已跑分钟数估算不对");

    const realRpc = WB.rpc;
    let settledJob = null;
    WB.rpc = function (method, params, opts) {
      if (method === "job.get" && params && params.id === "j_poll_ev_test") {
        return Promise.resolve({ id: "j_poll_ev_test", status: "running", progress: 0.3 });
      }
      return realRpc.call(WB, method, params, opts);
    };
    let handle = null;
    try {
      handle = WB.poll.watchJob("j_poll_ev_test", {
        fastMs: 5000,
        onSettled: function (status, job) { settledJob = { status, job }; }
      });
      await tick(40);
      assert.strictEqual(settledJob, null, "running 时不应提前收尾");
      dom.window.__wbEvent("job.any", JSON.stringify({
        id: "j_poll_ev_test",
        status: "succeeded",
        result: { changed: 2 }
      }));
      await tick(20);
      assert.ok(settledJob && settledJob.status === "succeeded", "job.any 未能收尾");
      assert.strictEqual(settledJob.job.result.changed, 2);
    } finally {
      if (handle) handle.stop();
      WB.rpc = realRpc;
    }
  });

  await check("字幕页优化恢复：250 段走摘要条 + 100 行分页明细 + 忽略接口", async () => {
    const bigChanges = Array.from({ length: 250 }, (_, idx) => ({
      id: "s" + (idx + 1),
      start_ms: idx * 1000,
      end_ms: idx * 1000 + 800,
      before: "原文 " + (idx + 1),
      after: "优化 " + (idx + 1),
      kind: "text"
    }));
    const dismissed = [];
    const realRpc = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.get" && params && params.project_id === "p_demo_1") {
        return realRpc.call(WB, method, params, opts).then((data) => {
          data.pending_optimize = {
            job_id: "j_big_opt",
            model: "stub-model",
            changed: 250,
            applicable: 250,
            stale: 0,
            failed: [],
            failed_count: 0
          };
          return data;
        });
      }
      if (method === "job.get" && params && params.id === "j_big_opt") {
        return Promise.resolve({
          id: "j_big_opt",
          type: "subtitle.optimize",
          status: "succeeded",
          result: { changes: bigChanges, failed: [], model: "stub-model", changed: 250 }
        });
      }
      if (method === "subtitle.optimize.dismiss") {
        dismissed.push(params);
        return Promise.resolve({ project_id: params.project_id, job_id: params.job_id, dismissed_at: "2026-11-26" });
      }
      return realRpc.call(WB, method, params, opts);
    };
    try {
      WB.router.go("subtitles", { project: "p_demo_1" });
      await until(() => Boolean($("#view").querySelector("#sub-opt-apply-all")), "应展示待应用优化摘要条");
      assert.ok($("#view").querySelector("#sub-opt-details"), "缺少查看明细按钮");
      assert.ok($("#view").querySelector("#sub-opt-dismiss"), "缺少忽略按钮");
      assert.strictEqual($("#view").querySelectorAll("#sub-opt .sub-opt__row").length, 0, "摘要态不应渲染全量行");

      $("#view").querySelector("#sub-opt-details").click();
      await until(() => Boolean($("#view").querySelector("#sub-opt-page-info")), "未打开分页明细");
      assert.strictEqual($("#view").querySelectorAll("#sub-opt .sub-opt__row").length, 100, "每页应只渲染 100 行");
      assert.ok($("#view").querySelector("#sub-opt-page-info").textContent.indexOf("1 / 3") >= 0);

      $("#view").querySelector("#sub-opt-next").click();
      await tick(30);
      assert.ok($("#view").querySelector("#sub-opt-page-info").textContent.indexOf("2 / 3") >= 0);
      assert.ok($("#view").querySelector("#sub-opt .sub-opt__after").textContent.indexOf("101") >= 0);

      $("#view").querySelector("#sub-opt .sub-opt__bar").querySelectorAll("button").forEach((b) => {
        if (b.textContent.trim() === "忽略") b.click();
      });
      await until(() => $("#view").querySelector("#sub-opt").hidden === true, "忽略后应收起面板");
      assert.strictEqual(dismissed.length, 1);
      assert.strictEqual(dismissed[0].job_id, "j_big_opt");
    } finally {
      WB.rpc = realRpc;
      WB.router.go("library", {});
      await tick(100);
    }
  });

  await check("字幕页自动应用：开启 optimize_auto_apply 后跑完直接更新字幕不留预览", async () => {
    const prevAuto = !!(WB.state.settings && WB.state.settings.subtitle && WB.state.settings.subtitle.optimize_auto_apply);
    await WB.rpc("app.settings.put", { values: { subtitle: { optimize_auto_apply: true } } });
    WB.state.settings.subtitle.optimize_auto_apply = true;
    try {
      await WB.rpc("subtitle.save", {
        project_id: "p_demo_1",
        segments: [{ id: "s1", start_ms: 0, end_ms: 1000, text: "嗯那个这是未优化的新句子" }]
      });
      WB.router.go("subtitles", { project: "p_demo_1" });
      await until(() => WB.pages.subtitles.state.segments.length === 1, "未载入刚保存的字幕");
      const before = WB.pages.subtitles.state.segments.map((s) => s.text).join("|");
      const btn = [...$("#view").querySelectorAll(".sub-toolbar button")]
        .find((b) => b.textContent.trim() === "AI 优化");
      btn.click();
      await until(
        () => WB.pages.subtitles.state.segments.map((s) => s.text).join("|") !== before,
        "开启自动应用后字幕应直接更新"
      );
      await tick(50);
      assert.strictEqual($("#view").querySelector("#sub-opt").hidden, true, "无失败批时面板应收起");
    } finally {
      await WB.rpc("app.settings.put", { values: { subtitle: { optimize_auto_apply: prevAuto } } });
      WB.state.settings.subtitle.optimize_auto_apply = prevAuto;
    }
  });

  await check("字幕设置：AI 分区新增 6 个字段（专名表 / 缓存 / 断句上限 / 无词级时间戳）都渲染出来", async () => {
    await WB.rpc("app.settings.put", { values: { subtitle: { split_allow_no_words: false } } });
    WB.router.go("settings", { section: "subtitle" });
    await tick(200);
    const body = window.document.querySelector("#settings-body");
    assert.ok(body, "设置页没有 #settings-body");
    const labels = [...body.querySelectorAll(".field__label")].map((n) => n.textContent.trim());
    const want = ["自动生成专名表", "启用翻译/优化缓存", "缓存保留天数", "断句单行上限（中日韩）", "断句单行上限（其它语言）", "无词级时间戳时"];
    for (const name of want) {
      assert.ok(labels.indexOf(name) >= 0, "设置里没有「" + name + "」这一项，现有：" + labels.join(" / "));
    }
    const noWordsField = [...body.querySelectorAll(".field")].find((f) => {
      const l = f.querySelector(".field__label");
      return l && l.textContent.trim() === "无词级时间戳时";
    });
    assert.ok(noWordsField, "没有「无词级时间戳时」这一项");
    const switchBtn = noWordsField.querySelector("button.switch");
    assert.ok(switchBtn, "「无词级时间戳时」不是开关（button.switch）");
    assert.strictEqual(switchBtn.getAttribute("role"), "switch", "「无词级时间戳时」缺少 role=switch");
    const switchCaption = switchBtn.nextElementSibling;
    assert.ok(switchCaption, "「无词级时间戳时」开关旁边没有状态文字");
    assert.strictEqual(switchBtn.getAttribute("aria-checked"), "false", "「无词级时间戳时」初始应该是关的");
    assert.strictEqual(switchCaption.textContent.trim(), "关闭", "「无词级时间戳时」初始状态文案不对：" + switchCaption.textContent);
    switchBtn.click();
    await tick(30);
    assert.strictEqual(switchBtn.getAttribute("aria-checked"), "true", "点一下后 aria-checked 应该是 true");
    assert.strictEqual(switchCaption.textContent.trim(), "开启", "点一下后状态文案不对：" + switchCaption.textContent);
    const saveBtn = [...body.querySelectorAll(".settings__bar button")].find((b) => b.textContent.trim() === "保存");
    assert.ok(saveBtn, "设置页没有保存按钮");
    saveBtn.click();
    await until(() => saveBtn.textContent.trim() === "保存" && saveBtn.disabled === true, "保存没有完成");
    assert.strictEqual(WB.mock.settings().subtitle.split_allow_no_words, true, "保存后 subtitle.split_allow_no_words 没变成 true");
    switchBtn.click();
    await tick(30);
    saveBtn.click();
    await until(() => saveBtn.textContent.trim() === "保存" && saveBtn.disabled === true, "第二次保存没有完成");
    assert.strictEqual(WB.mock.settings().subtitle.split_allow_no_words, false, "再点一次后 subtitle.split_allow_no_words 没恢复 false");
  });

  await check("服务商卡片：高级折叠区里有 6 个控件（关思考协议 / 三个数字 / JSON 开关 / GPU 三态）", async () => {
    WB.router.go("settings", { section: "llm" });
    await tick(200);
    const body = window.document.querySelector("#settings-body");
    const card = body.querySelector(".provider-card");
    assert.ok(card, "没有服务商卡片");
    const adv = card.querySelector("details.adv");
    assert.ok(adv, "服务商卡片里没有高级折叠区");
    const title = adv.querySelector(".adv__title");
    assert.ok(title, "高级折叠区没有标题");
    assert.strictEqual(title.textContent.trim(), "高级", "服务商卡片里的折叠区标题不对：" + title.textContent);
    assert.strictEqual(adv.open, false, "高级折叠区默认应该是收着的");
    adv.open = true;
    await tick(30);
    const advBody = adv.querySelector(".adv__body");
    assert.ok(advBody, "高级折叠区没有内容体");
    const advLabels = [...advBody.querySelectorAll(".field__label")].map((n) => n.textContent.trim());
    const advWant = ["关思考协议", "并发数", "优化批量条数", "翻译批量条数", "要求 JSON 输出", "本地跑用 GPU"];
    for (const name of advWant) {
      assert.ok(advLabels.indexOf(name) >= 0, "高级区里没有「" + name + "」，现有：" + advLabels.join(" / "));
    }
    const protoField = [...advBody.querySelectorAll(".field")].find((f) => {
      const l = f.querySelector(".field__label");
      return l && l.textContent.trim() === "关思考协议";
    });
    assert.ok(protoField, "没有「关思考协议」");
    const protoSel = protoField.querySelector("select");
    assert.ok(protoSel, "「关思考协议」不是下拉框");
    const protoOpts = [...protoSel.querySelectorAll("option")].map((o) => o.textContent.trim());
    assert.strictEqual(protoOpts.length, 5, "关思考协议应该有 5 个选项，实际：" + protoOpts.join(" / "));
    assert.ok(protoOpts[0].indexOf("自动") === 0, "关思考协议第一个选项不是自动：" + protoOpts[0]);
    const gpuField = [...advBody.querySelectorAll(".field")].find((f) => {
      const l = f.querySelector(".field__label");
      return l && l.textContent.trim() === "本地跑用 GPU";
    });
    assert.ok(gpuField, "没有「本地跑用 GPU」");
    const segs = [...gpuField.querySelectorAll(".seg__item")];
    assert.strictEqual(segs.length, 3, "本地跑用 GPU 应该是三态，实际 " + segs.length + " 个");
    assert.deepStrictEqual(segs.map((b) => b.textContent.trim()), ["跟随", "是", "否"], "GPU 三态文案不对：" + segs.map((b) => b.textContent.trim()).join(" / "));
  });

  await check("设置页缓存行：统计文件数 / 大小 / 过期数，清空按钮真的发 subtitle.cache.clear", async () => {
    WB.router.go("settings", { section: "subtitle" });
    await tick(200);
    const body = window.document.querySelector("#settings-body");
    const rowEl = [...body.querySelectorAll(".settings__row")].find((r) => {
      const l = r.querySelector(".field__label");
      return l && l.textContent.trim() === "翻译 / 优化缓存";
    });
    assert.ok(rowEl, "设置页没有「翻译 / 优化缓存」这一行");
    const stat = rowEl.querySelector("span.muted");
    assert.ok(stat, "缓存行没有统计文字");
    const statText = stat.textContent || "";
    assert.ok(statText.indexOf(" 个文件 · ") >= 0, "缓存统计缺文件数：" + statText);
    assert.ok(statText.indexOf(" KB") >= 0, "缓存统计缺体积：" + statText);
    assert.ok(statText.indexOf("其中过期") >= 0, "缓存统计缺过期数：" + statText);
    const clearBtn = [...rowEl.querySelectorAll("button")].find((b) => b.textContent.trim() === "清空缓存");
    assert.ok(clearBtn, "缓存行没有「清空缓存」按钮");
    const realRpcC = WB.rpc;
    const callsC = [];
    WB.rpc = function (method, params, opts) {
      if (String(method).indexOf("subtitle.cache.") === 0) callsC.push({ method: String(method), params: params || {} });
      return realRpcC.call(WB, method, params, opts);
    };
    try {
      clearBtn.click();
      await tick(80);
      const modal = window.document.getElementById("modal-root");
      const modalBtns = [...modal.querySelectorAll("button")];
      const okBtn = modalBtns.find((b) => b.textContent.trim() === "清空");
      assert.ok(okBtn, "确认弹窗里没有「清空」按钮，现有：" + modalBtns.map((b) => b.textContent.trim()).join(" / "));
      assert.ok(okBtn.className.indexOf("btn--danger") >= 0, "清空是破坏性操作，确认按钮应该是 btn--danger：" + okBtn.className);
      okBtn.click();
      await until(() => callsC.some((c) => c.method === "subtitle.cache.clear"), "点清空后没有发出 subtitle.cache.clear");
      await tick(150);
      const afterText = [...rowEl.querySelectorAll("span")].map((n) => n.textContent).join(" | ");
      assert.ok(afterText.indexOf("清掉 ") >= 0, "清空后没有回执文案：" + afterText);
      assert.ok(afterText.indexOf("腾出 ") >= 0, "清空回执里没有腾出的体积：" + afterText);
    } finally {
      WB.rpc = realRpcC;
    }
  });

  await check("字幕页：pending_split 恢复时 #sub-split 只给统计，不重放样例", async () => {
    const realRpcS = WB.rpc;
    let pendS = {
      job_id: "j_parity_split", model: "stub-split-model", before_count: 6, after_count: 11,
      long_before: 3, long_after: 0, estimated_timestamps: false, failed_count: 0, stale: false,
      finished_at: "2026-10-29T21:58:00"
    };
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.get") {
        return Promise.resolve(realRpcS.call(WB, method, params, opts)).then(function (data) {
          if (data && typeof data === "object") data.pending_split = JSON.parse(JSON.stringify(pendS));
          return data;
        });
      }
      return realRpcS.call(WB, method, params, opts);
    };
    try {
      WB.router.go("subtitles", { project: "p_demo_1" });
      await until(() => {
        const h = $("#view") && $("#view").querySelector("#sub-split");
        return Boolean(h) && h.hidden === false;
      }, "pending_split 没有渲染出 #sub-split");
      const host = $("#view").querySelector("#sub-split");
      const note = host.querySelector("#sub-split-note");
      assert.ok(note, "断句面板没有统计文字位");
      assert.ok(note.textContent.indexOf("6 段 → 11 段") >= 0, "断句统计不对：" + note.textContent);
      assert.ok(note.textContent.indexOf("stub-split-model") >= 0, "断句统计里没有模型名：" + note.textContent);
      assert.strictEqual(host.querySelectorAll(".sub-opt__row").length, 0, "刷新恢复的结果不该重放样例");
      assert.ok(host.textContent.indexOf("不重放样例") >= 0, "缺少「不重放样例」的说明：" + host.textContent.slice(0, 200));
      const btns = [...host.querySelectorAll("button")].map((b) => b.textContent.trim());
      assert.ok(btns.indexOf("应用") >= 0, "断句面板没有「应用」：" + btns.join(" / "));
      assert.ok(btns.indexOf("放弃") >= 0, "断句面板没有「放弃」：" + btns.join(" / "));
    } finally {
      WB.rpc = realRpcS;
    }
  });

  await check("字幕页：断句结果过期时给黄色提醒（应用会覆盖当前内容）", async () => {
    const realRpcSt = WB.rpc;
    const pendSt = {
      job_id: "j_parity_split", model: "stub-split-model", before_count: 6, after_count: 11,
      long_before: 3, long_after: 0, estimated_timestamps: false, failed_count: 0, stale: true,
      finished_at: "2026-10-29T21:58:00"
    };
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.get") {
        return Promise.resolve(realRpcSt.call(WB, method, params, opts)).then(function (data) {
          if (data && typeof data === "object") data.pending_split = JSON.parse(JSON.stringify(pendSt));
          return data;
        });
      }
      return realRpcSt.call(WB, method, params, opts);
    };
    try {
      WB.router.go("library", {});
      await tick(120);
      WB.router.go("subtitles", { project: "p_demo_1" });
      await until(() => {
        const h = $("#view") && $("#view").querySelector("#sub-split");
        return Boolean(h) && h.hidden === false;
      }, "过期结果没有渲染出断句面板");
      const host = $("#view").querySelector("#sub-split");
      const warnTexts = [...host.querySelectorAll("p.callout")].map((p) => p.textContent).join(" | ");
      assert.ok(warnTexts.indexOf("这份结果对应的字幕已被改动，应用会覆盖当前内容。") >= 0, "没有过期提醒：" + warnTexts);
    } finally {
      WB.rpc = realRpcSt;
    }
  });

  await check("字幕页：应用断句发 subtitle.split.apply（带 project_id + job_id），放弃发 subtitle.split.dismiss", async () => {
    const realRpcAp = WB.rpc;
    const splitCalls = [];
    const pendBase = {
      job_id: "j_parity_split", model: "stub-split-model", before_count: 6, after_count: 11,
      long_before: 3, long_after: 0, estimated_timestamps: false, failed_count: 0, stale: false,
      finished_at: "2026-10-29T21:58:00"
    };
    let pendingForGet = pendBase;
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.split.apply" || method === "subtitle.split.dismiss") {
        splitCalls.push({ method: String(method), params: params || {} });
      }
      if (method === "subtitle.get") {
        return Promise.resolve(realRpcAp.call(WB, method, params, opts)).then(function (data) {
          if (data && typeof data === "object") data.pending_split = pendingForGet ? JSON.parse(JSON.stringify(pendingForGet)) : null;
          return data;
        });
      }
      return realRpcAp.call(WB, method, params, opts);
    };
    const reopen = async (label) => {
      WB.router.go("library", {});
      await tick(120);
      WB.router.go("subtitles", { project: "p_demo_1" });
      await until(() => {
        const h = $("#view") && $("#view").querySelector("#sub-split");
        return Boolean(h) && h.hidden === false;
      }, label);
      return $("#view").querySelector("#sub-split");
    };
    try {
      let host = await reopen("放弃那一步没有恢复出断句面板");
      const dismissBtn = [...host.querySelectorAll("button")].find((b) => b.textContent.trim() === "放弃");
      assert.ok(dismissBtn, "断句面板没有「放弃」，现有：" + [...host.querySelectorAll("button")].map((b) => b.textContent.trim()).join(" / "));
      dismissBtn.click();
      await until(() => splitCalls.some((c) => c.method === "subtitle.split.dismiss"), "点放弃后没有发出 subtitle.split.dismiss");
      const dc = splitCalls.filter((c) => c.method === "subtitle.split.dismiss")[0];
      assert.strictEqual(dc.params.project_id, "p_demo_1", "dismiss 少了 project_id：" + JSON.stringify(dc.params));
      assert.strictEqual(dc.params.job_id, "j_parity_split", "dismiss 的 job_id 不对：" + String(dc.params.job_id));
      await until(() => $("#view").querySelector("#sub-split").hidden === true, "放弃后面板应该收起");

      splitCalls.length = 0;
      pendingForGet = pendBase;
      host = await reopen("应用那一步没有恢复出断句面板");
      const applyBtn = [...host.querySelectorAll("button")].find((b) => b.textContent.trim() === "应用");
      assert.ok(applyBtn, "断句面板没有「应用」，现有：" + [...host.querySelectorAll("button")].map((b) => b.textContent.trim()).join(" / "));
      applyBtn.click();
      await until(() => splitCalls.some((c) => c.method === "subtitle.split.apply"), "点应用后没有发出 subtitle.split.apply");
      const ac = splitCalls.filter((c) => c.method === "subtitle.split.apply")[0];
      assert.strictEqual(ac.params.project_id, "p_demo_1", "apply 少了 project_id：" + JSON.stringify(ac.params));
      assert.strictEqual(ac.params.job_id, "j_parity_split", "apply 的 job_id 不对：" + String(ac.params.job_id));
      await until(() => $("#view").querySelector("#sub-split").hidden === true, "应用后面板应该收起");
    } finally {
      WB.rpc = realRpcAp;
    }
  });

  await check("字幕页：没有词级时间戳时先跳过，「本次按字数估算切分并重跑」带 allow_no_words=estimate", async () => {
    const realRpcSp = WB.rpc;
    const splitParams = [];
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.split") {
        splitParams.push(params || {});
        return Promise.resolve({ job: { id: "j_parity_split_run" } });
      }
      if (method === "job.get" && params && params.id === "j_parity_split_run") {
        return Promise.resolve({ job: {
          id: "j_parity_split_run", type: "subtitle.split", status: "succeeded", progress: 1,
          result: { skipped: true, reason: "no_word_timestamps", segments: 0, before_count: 6, after_count: 6,
            long_before: 3, long_after: 3, estimated_timestamps: false, samples: [], failed: [],
            model: "stub-split-model", usage: null, warnings: [] }
        } });
      }
      return realRpcSp.call(WB, method, params, opts);
    };
    try {
      WB.router.go("library", {});
      await tick(120);
      WB.router.go("subtitles", { project: "p_demo_1" });
      await tick(150);
      const host0 = $("#view").querySelector("#sub-split");
      assert.ok(host0, "字幕页没有 #sub-split 容器");
      assert.strictEqual(host0.hidden, true, "还没点智能断句，断句面板不该展开");
      const toolbarBtns = [...$("#view").querySelectorAll(".sub-toolbar button")];
      const splitBtn = toolbarBtns.find((b) => b.textContent.trim() === "智能断句");
      assert.ok(splitBtn, "工具栏没有「智能断句」，现有：" + toolbarBtns.map((b) => b.textContent.trim()).join(" / "));
      splitBtn.click();
      await until(() => splitParams.length >= 1, "点智能断句后没有发出 subtitle.split");
      assert.strictEqual(splitParams[0].project_id, "p_demo_1", "split 少了 project_id：" + JSON.stringify(splitParams[0]));
      assert.strictEqual(Object.prototype.hasOwnProperty.call(splitParams[0], "allow_no_words"), false, "首次断句应跟随设置，不该显式传 allow_no_words，实际：" + JSON.stringify(splitParams[0]));
      await until(() => {
        const h = $("#view") && $("#view").querySelector("#sub-split");
        return Boolean(h) && h.hidden === false;
      }, "断句没有给出任何面板");
      const host1 = $("#view").querySelector("#sub-split");
      const bodyText = host1.textContent || "";
      assert.ok(bodyText.indexOf("这批字幕没有词级时间戳") >= 0, "跳过分支的正文不对：" + bodyText.slice(0, 240));
      assert.ok(bodyText.indexOf("服务端原因：") >= 0, "跳过分支没有给出服务端原因：" + bodyText.slice(0, 240));
      const estBtn = [...host1.querySelectorAll("button")].find((b) => b.textContent.trim() === "本次按字数估算切分并重跑");
      assert.ok(estBtn, "跳过分支没有「本次按字数估算切分并重跑」，现有：" + [...host1.querySelectorAll("button")].map((b) => b.textContent.trim()).join(" / "));
      estBtn.click();
      await until(() => splitParams.length >= 2, "点估算重跑后没有再次发出 subtitle.split");
      assert.strictEqual(splitParams[1].allow_no_words, "estimate", "估算重跑应该带 allow_no_words=estimate，实际：" + String(splitParams[1].allow_no_words));
    } finally {
      WB.rpc = realRpcSp;
    }
  });

  await check("字幕页 mock：英文断句按词数判断，不按字符数切", async () => {
    const started = await WB.rpc("subtitle.split", {
      project_id: "p_demo_1", segment_ids: ["s1"], allow_no_words: "estimate"
    });
    const job = await WB.rpc("job.get", { id: started.job.id });
    assert.strictEqual(job.result.long_before, 0, "5 个英文词不该超过 split_max_en=16：" + JSON.stringify(job.result));
    assert.strictEqual(job.result.after_count, job.result.before_count, "短英文句不该被切分：" + JSON.stringify(job.result));
  });

  await check("字幕页 mock：断句默认跟随设置里的无词级时间戳开关", async () => {
    const before = WB.mock.settings().subtitle.split_allow_no_words;
    try {
      await WB.rpc("app.settings.put", { values: { subtitle: { split_allow_no_words: true } } });
      const started = await WB.rpc("subtitle.split", { project_id: "p_demo_1" });
      const job = await WB.rpc("job.get", { id: started.job.id });
      assert.strictEqual(job.result.skipped, false, "设置开着时不该跳过：" + JSON.stringify(job.result));
      assert.strictEqual(job.result.estimated_timestamps, true, "设置开着时应该走按字数估算：" + JSON.stringify(job.result));
    } finally {
      await WB.rpc("app.settings.put", { values: { subtitle: { split_allow_no_words: before } } });
    }
  });

  await check("字幕页：思考未被抑制的对象告警走黄色软条（callout--soft），不渲染成错误卡片", async () => {
    // 本套件前面已经跑过 subtitle.translate，mock 的 TRANS 是模块级状态，
    // subtitle.translation 会回 found:true，让面板走「上次译文草稿」分支（那里没有「开始翻译」）。
    // 这里把草稿查询强制回空，才落在表单分支。
    const realRpcSoft = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.translation") {
        return Promise.resolve({ found: false, target: "", status: "", segments: [] });
      }
      return realRpcSoft.call(WB, method, params, opts);
    };
    try {
      WB.router.go("library", {});
      await tick(120);
      WB.router.go("subtitles", { project: "p_demo_1" });
      await tick(150);
      const view = $("#view");
      const transBtn = [...view.querySelectorAll(".sub-toolbar button")].find((b) => b.textContent.trim() === "AI 翻译");
      assert.ok(transBtn, "工具栏没有「AI 翻译」");
      transBtn.click();
      const panel = view.querySelector("#sub-trans");
      await until(
        () => panel && panel.hidden === false && [...panel.querySelectorAll("button")].some((b) => b.textContent.trim() === "开始翻译"),
        "翻译面板没渲染出表单（没有「开始翻译」）"
      );
      const start = [...panel.querySelectorAll("button")].find((b) => b.textContent.trim() === "开始翻译");
      assert.ok(start, "翻译面板没有「开始翻译」");
      start.click();
      await until(() => {
        const n = $("#view") && $("#view").querySelector("#sub-notice");
        return Boolean(n) && Boolean(n.querySelector(".callout--soft"));
      }, "翻译结束后没有出现黄色软条");
      const notice = $("#view").querySelector("#sub-notice");
      const soft = notice.querySelector(".callout--soft");
      assert.ok(soft.className.indexOf("callout--warn") >= 0, "软条应该是警告色，实际 class：" + soft.className);
      assert.ok(soft.className.indexOf("callout--error") < 0, "软条不该用错误样式：" + soft.className);
      const softText = soft.textContent || "";
      assert.ok(softText.indexOf("已要求关闭思考，但服务端仍统计到 ") >= 0, "软条没有解码出思考 token：" + softText);
      assert.ok(softText.indexOf(" 个思考 token") >= 0, "软条缺思考 token 数：" + softText);
      assert.ok(softText.indexOf("该端点可能不识别这个参数") >= 0, "软条缺后半句：" + softText);
      assert.ok(softText.indexOf("没译出来") < 0, "普通字符串告警不该被塞进思考软条：" + softText);
    } finally {
      WB.rpc = realRpcSoft;
    }
  });

  await check("字幕页：勾选反思精译后 subtitle.translate 带 mode=reflect，不勾是 standard", async () => {
    // 同前一条：TRANS 是本套件前面留下的模块级状态，必须把草稿查询压成空才走表单分支。
    const realRpcTr = WB.rpc;
    const trCalls = [];
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.translation") {
        return Promise.resolve({ found: false, target: "", status: "", segments: [] });
      }
      if (method === "subtitle.translate") trCalls.push(params || {});
      return realRpcTr.call(WB, method, params, opts);
    };
    const openPanel = async () => {
      WB.router.go("library", {});
      await tick(120);
      WB.router.go("subtitles", { project: "p_demo_1" });
      await tick(150);
      const v = $("#view");
      const b = [...v.querySelectorAll(".sub-toolbar button")].find((x) => x.textContent.trim() === "AI 翻译");
      assert.ok(b, "工具栏没有「AI 翻译」");
      b.click();
      const p = v.querySelector("#sub-trans");
      await until(
        () => p && p.hidden === false && Boolean(p.querySelector("#sub-trans-reflect")),
        "翻译面板没渲染出表单（没有反思精译勾选框）"
      );
      return p;
    };
    try {
      let panel = await openPanel();
      const box = panel.querySelector("#sub-trans-reflect");
      assert.ok(box, "翻译面板没有反思精译的勾选框");
      assert.strictEqual(box.checked, false, "反思精译默认不该勾上");
      let start = [...panel.querySelectorAll("button")].find((b) => b.textContent.trim() === "开始翻译");
      assert.ok(start, "翻译面板没有「开始翻译」");
      start.click();
      await until(() => trCalls.length >= 1, "没发出 subtitle.translate");
      assert.strictEqual(trCalls[0].mode, "standard", "不勾反思精译时 mode 应该是 standard，实际：" + String(trCalls[0].mode));
      await tick(600);

      panel = await openPanel();
      const box2 = panel.querySelector("#sub-trans-reflect");
      assert.ok(box2, "第二次打开翻译面板没有勾选框");
      box2.checked = true;
      box2.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await tick(60);
      start = [...panel.querySelectorAll("button")].find((b) => b.textContent.trim() === "开始翻译");
      start.click();
      await until(() => trCalls.length >= 2, "勾选反思精译后没有再次发出 subtitle.translate");
      assert.strictEqual(trCalls[1].mode, "reflect", "勾选反思精译后 mode 应该是 reflect，实际：" + String(trCalls[1].mode));
    } finally {
      WB.rpc = realRpcTr;
      if (WB.pages.subtitles && WB.pages.subtitles.state) WB.pages.subtitles.state.transReflect = false;
    }
  });

  await check("字幕导出：去除行尾标点默认不勾，勾上后 subtitle.export 带 strip_punctuation=true", async () => {
    const realRpcEx = WB.rpc;
    const exCalls = [];
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.export") exCalls.push(params || {});
      return realRpcEx.call(WB, method, params, opts);
    };
    const openExport = async () => {
      WB.router.go("library", {});
      await tick(120);
      WB.router.go("subtitles", { project: "p_demo_1" });
      await tick(150);
      const v = $("#view");
      const b = [...v.querySelectorAll(".sub-toolbar button")].find((x) => x.textContent.trim() === "导出");
      assert.ok(b, "工具栏没有「导出」");
      b.click();
      await tick(250);
      const p = v.querySelector("#sub-export");
      assert.ok(p && p.hidden === false, "导出面板没展开");
      return p;
    };
    try {
      let panel = await openExport();
      const stripBox = panel.querySelector("#exp-strip-punct");
      assert.ok(stripBox, "导出面板没有「导出时去除行尾逗号/句号」勾选框");
      assert.strictEqual(stripBox.checked, false, "去除行尾标点默认不该勾上");
      const labelText = [...panel.querySelectorAll("label")].map((l) => l.textContent.trim()).join(" | ");
      assert.ok(labelText.indexOf("导出时去除行尾逗号/句号") >= 0, "勾选框旁边没有说明文字：" + labelText);
      let start = panel.querySelector("#exp-start");
      assert.ok(start, "导出面板没有「开始导出」");
      start.click();
      await until(() => exCalls.length >= 1, "点开始导出后没有发出 subtitle.export");
      assert.strictEqual(exCalls[0].strip_punctuation, false, "默认应该带 strip_punctuation=false，实际：" + String(exCalls[0].strip_punctuation));
      await tick(600);

      panel = await openExport();
      const stripBox2 = panel.querySelector("#exp-strip-punct");
      assert.ok(stripBox2, "第二次打开导出面板没有勾选框");
      stripBox2.checked = true;
      stripBox2.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await tick(60);
      start = panel.querySelector("#exp-start");
      start.click();
      await until(() => exCalls.length >= 2, "勾上标点后没有再次发出 subtitle.export");
      assert.strictEqual(exCalls[1].strip_punctuation, true, "勾上后应该带 strip_punctuation=true，实际：" + String(exCalls[1].strip_punctuation));
    } finally {
      WB.rpc = realRpcEx;
      if (WB.pages.subtitles && WB.pages.subtitles.state) WB.pages.subtitles.state.expStripPunct = false;
    }
  });

  await check("测试连接：三种回报分支（思考兜底 / 正常 / 没配置）在卡片上都读得出来", async () => {
    WB.router.go("settings", { section: "llm" });
    await tick(200);
    const body = window.document.querySelector("#settings-body");
    const card = body.querySelector(".provider-card");
    assert.ok(card, "没有服务商卡片");
    const rowNode = [...card.querySelectorAll(".row")].find((r) => [...r.querySelectorAll("button")].some((b) => b.textContent.trim() === "测试连接"));
    assert.ok(rowNode, "卡片里没有「测试连接」那一行");
    const notes = rowNode.nextElementSibling;
    assert.ok(notes && String(notes.className).indexOf("field__help") >= 0, "测试连接下面没有回报说明位：" + (notes ? notes.className : "null"));
    const probeBtn = [...rowNode.querySelectorAll("button")].find((b) => b.textContent.trim() === "测试连接");
    assert.ok(probeBtn, "没有「测试连接」按钮");
    const thinkingMessage = "这家服务商没有关思考的开关，只能限制思考预算，本次思考占用 412 tokens";
    const seq = [
      { kind: "ok", data: {
        ok: true, model: "local-model", base_url: "http://127.0.0.1:8000/v1", provider: "local",
        latency_ms: 218, reply: "OK", reasoning_tokens: 412, thinking_protocol: "reasoning_budget",
        thinking_fallback: true,
        thinking_warning: { code: "THINKING_NOT_SUPPRESSED", reasoning_tokens: 412, message: thinkingMessage },
        warning: "思考会占用输出预算，长任务建议调大 max_tokens 或换一家服务商"
      } },
      { kind: "ok", data: {
        ok: true, model: "deepseek-chat", base_url: "https://api.deepseek.com/v1", provider: "deepseek",
        latency_ms: 190, reply: "OK", reasoning_tokens: 0, thinking_protocol: "enable_thinking",
        thinking_fallback: false, thinking_warning: null, warning: ""
      } },
      { kind: "err", thinking_warning: null }
    ];
    const realRpcL = WB.rpc;
    WB.rpc = function (method, params, opts) {
      if (method === "llm.test") {
        const step = seq.shift();
        if (!step || step.kind === "ok") return Promise.resolve(step ? step.data : {});
        const err = new Error("这家还没填完地址 / 密钥 / 模型");
        err.code = "LLM_NOT_CONFIGURED";
        return Promise.reject(err);
      }
      return realRpcL.call(WB, method, params, opts);
    };
    const rowText = () => [...rowNode.querySelectorAll("span")].map((s) => s.textContent).join(" | ");
    try {
      probeBtn.click();
      await until(() => notes.textContent.indexOf("只能限制思考预算") >= 0, "思考兜底那一路没有把 thinking_warning.message 写出来");
      const t1 = notes.textContent || "";
      assert.ok(t1.indexOf(thinkingMessage) >= 0, "缺 thinking_warning.message 原文：" + t1);
      assert.ok(t1.indexOf("思考 token：412") >= 0, "缺「思考 token：412」这一句：" + t1);
      assert.ok(t1.indexOf("[object Object]") < 0, "thinking_warning 对象被拼成了 [object Object]：" + t1);
      assert.ok(t1.indexOf("max_tokens") >= 0, "缺普通 warning 那一句：" + t1);
      assert.notStrictEqual(notes.style.display, "none", "有告警时说明位应该显示出来");
      assert.ok(rowText().indexOf("连上了") >= 0, "成功那一路没有回「连上了」：" + rowText());
      await tick(150);

      probeBtn.click();
      await until(() => notes.style.display === "none", "正常那一路说明位应该收起来");
      assert.strictEqual((notes.textContent || "").trim(), "", "正常那一路不该有告警文字：" + notes.textContent);
      assert.ok(rowText().indexOf("连上了") >= 0, "正常那一路没有回「连上了」：" + rowText());
      await tick(150);

      probeBtn.click();
      await until(() => rowText().indexOf("这家还没填完地址") >= 0, "没配置那一路没有给出可操作的提示");
      assert.ok((notes.textContent || "").indexOf("reasoning_budget") < 0, "没配置时不该还留着上一次的告警：" + notes.textContent);
    } finally {
      WB.rpc = realRpcL;
    }
  });

  await check("设置页：llm.tasks.split 下拉可保存为指定模型", async () => {
    WB.router.go("settings", { section: "llm" });
    await tick(200);
    const body = window.document.querySelector("#settings-body");
    assert.ok(body, "设置页没有 #settings-body");
    const taskmap = body.querySelector(".taskmap");
    assert.ok(taskmap, "设置页没有任务模型表");
    const row = [...taskmap.querySelectorAll(".taskmap__row")].find((r) => {
      const label = r.querySelector(".taskmap__label");
      return label && label.textContent.trim() === "智能断句（留空跟随字幕优化）";
    });
    assert.ok(row, "任务模型表里没有「智能断句（留空跟随字幕优化）」这一行，现有：" +
      [...taskmap.querySelectorAll(".taskmap__label")].map((n) => n.textContent.trim()).join(" / "));
    const sel = row.querySelector("select");
    assert.ok(sel, "智能断句这一行没有下拉框");
    const values = [...sel.querySelectorAll("option")].map((o) => o.value).filter(Boolean);
    assert.ok(values.length > 0, "智能断句下拉里没有可选的服务商/模型");
    const wanted = values.indexOf("deepseek/deepseek-chat") >= 0 ? "deepseek/deepseek-chat" : values[0];
    const original = WB.mock.settings().llm.tasks.split || "";
    const saveBtn = [...body.querySelectorAll(".settings__bar button")].find((b) => b.textContent.trim() === "保存");
    assert.ok(saveBtn, "设置页没有保存按钮");
    sel.value = wanted;
    sel.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(40);
    assert.strictEqual(saveBtn.disabled, false, "改了任务模型后保存按钮应该可用");
    saveBtn.click();
    await until(() => saveBtn.textContent.trim() === "保存" && saveBtn.disabled === true, "保存没有完成");
    assert.strictEqual(WB.mock.settings().llm.tasks.split, wanted, "保存后 llm.tasks.split 没写进设置");
    // 还原，避免把模块级 mock 设置带给后面的用例
    sel.value = original;
    sel.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(40);
    saveBtn.click();
    await until(() => saveBtn.textContent.trim() === "保存" && saveBtn.disabled === true, "第二次保存没有完成");
    assert.strictEqual(WB.mock.settings().llm.tasks.split, original, "还原 llm.tasks.split 失败");
  });

  await check("字幕页：优化与翻译的「补充术语/背景」都通过 extra_context 透传", async () => {
    const realRpc = WB.rpc;
    const optCalls = [];
    const transCalls = [];
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.optimize") optCalls.push(params || {});
      if (method === "subtitle.translate") transCalls.push(params || {});
      if (method === "subtitle.translation") {
        return Promise.resolve({ found: false, target: "", status: "", segments: [] });
      }
      return realRpc.call(WB, method, params, opts);
    };
    const openSubtitles = async () => {
      WB.router.go("library", {});
      await tick(120);
      WB.router.go("subtitles", { project: "p_demo_1" });
      await tick(150);
    };
    const clickToolbar = (text) => {
      const btn = [...$("#view").querySelectorAll(".sub-toolbar button")]
        .find((b) => b.textContent.trim() === text);
      assert.ok(btn, "工具栏没有「" + text + "」");
      btn.click();
      return btn;
    };
    try {
      // 优化路径：mock 跑完一轮优化后落在预览态，点「收起明细」回到摘要态才看得到「补充术语/背景」。
      await openSubtitles();
      WB.pages.subtitles.state.optExtra = "";
      clickToolbar("AI 优化");
      const optHost = $("#view").querySelector("#sub-opt");
      await until(() => {
        if (!optHost || optHost.hidden !== false) return false;
        return Boolean(optHost.querySelector("#sub-opt-extra") || optHost.querySelector("#sub-opt-collapse"));
      }, "AI 优化没有渲染出面板");
      const collapse = optHost.querySelector("#sub-opt-collapse");
      if (collapse) {
        collapse.click();
        await until(() => Boolean(optHost.querySelector("#sub-opt-extra")), "收起明细后没有回到摘要态");
      }
      const optDetails = optHost.querySelector("details.sub-opt__details");
      assert.ok(optDetails, "优化摘要面板没有「补充术语/背景」折叠块");
      assert.strictEqual(optDetails.querySelector("summary").textContent.trim(), "补充术语/背景（仅本次生效）",
        "优化面板的折叠块标题不对：" + optDetails.querySelector("summary").textContent);
      optDetails.open = true;
      const optArea = optHost.querySelector("#sub-opt-extra");
      assert.ok(optArea, "优化面板没有 #sub-opt-extra 输入框");
      optArea.value = "术语X=译名X";
      optArea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await tick(30);
      const rerun = optHost.querySelector("#sub-opt-rerun");
      assert.ok(rerun, "优化摘要面板没有「重新优化」");
      rerun.click();
      await until(() => optCalls.length >= 2, "点「重新优化」后没有再次发出 subtitle.optimize");
      assert.strictEqual(optCalls[optCalls.length - 1].extra_context, "术语X=译名X",
        "优化没有把 extra_context 透传：" + String(optCalls[optCalls.length - 1].extra_context));
      await tick(200);

      // 翻译路径：subtitle.translation 强制回空，面板才落在表单分支（带「开始翻译」）。
      await openSubtitles();
      WB.pages.subtitles.state.transExtra = "";
      clickToolbar("AI 翻译");
      const transHost = $("#view").querySelector("#sub-trans");
      await until(() => transHost && transHost.hidden === false && Boolean(transHost.querySelector("#sub-trans-extra")),
        "翻译面板没有渲染出「补充术语/背景」");
      const transDetails = transHost.querySelector("details.sub-opt__details");
      assert.ok(transDetails, "翻译面板没有「补充术语/背景」折叠块");
      assert.strictEqual(transDetails.querySelector("summary").textContent.trim(), "补充术语/背景（仅本次生效）",
        "翻译面板的折叠块标题不对：" + transDetails.querySelector("summary").textContent);
      transDetails.open = true;
      const transArea = transHost.querySelector("#sub-trans-extra");
      transArea.value = "背景Y";
      transArea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await tick(30);
      const startTrans = [...transHost.querySelectorAll("button")].find((b) => b.textContent.trim() === "开始翻译");
      assert.ok(startTrans, "翻译面板没有「开始翻译」");
      startTrans.click();
      await until(() => transCalls.length >= 1, "点「开始翻译」后没有发出 subtitle.translate");
      assert.strictEqual(transCalls[0].extra_context, "背景Y",
        "翻译没有把 extra_context 透传：" + String(transCalls[0].extra_context));
    } finally {
      WB.rpc = realRpc;
      if (WB.pages.subtitles && WB.pages.subtitles.state) {
        WB.pages.subtitles.state.optExtra = "";
        WB.pages.subtitles.state.transExtra = "";
      }
    }
  });

  await check("字幕页：优化失败批给「仅重跑失败批（2 批）」并带 retry_job_id", async () => {
    const realRpc = WB.rpc;
    const optCalls = [];
    WB.rpc = function (method, params, opts) {
      if (method === "subtitle.optimize") optCalls.push(params || {});
      if (method === "subtitle.get") {
        return Promise.resolve(realRpc.call(WB, method, params, opts)).then(function (data) {
          if (data && typeof data === "object") {
            data.pending_optimize = {
              job_id: "j_parity_opt_failed",
              model: "deepseek-chat",
              changed: 6,
              applicable: 4,
              stale: 0,
              failed: [
                { code: "LLM_TIMEOUT", message: "第 2 批超时", detail: "请求超过 120s" },
                { code: "BAD_JSON", message: "第 5 批返回坏 JSON", detail: "unexpected token" }
              ],
              failed_count: 2,
              finished_at: "2026-11-20T10:00:00"
            };
          }
          return data;
        });
      }
      return realRpc.call(WB, method, params, opts);
    };
    try {
      WB.router.go("subtitles", { project: "p_demo_1" });
      const host = $("#view").querySelector("#sub-opt");
      await until(() => Boolean(host.querySelector("#sub-opt-retry-failed")), "优化摘要里没有「仅重跑失败批」按钮");
      const retry = host.querySelector("#sub-opt-retry-failed");
      assert.ok(retry.textContent.indexOf("仅重跑失败批（2 批）") >= 0, "按钮文案不对：" + retry.textContent);
      retry.click();
      await until(() => optCalls.length >= 1, "点「仅重跑失败批」后没有发出 subtitle.optimize");
      assert.strictEqual(optCalls[0].retry_job_id, "j_parity_opt_failed",
        "没有带上 retry_job_id：" + String(optCalls[0].retry_job_id));
    } finally {
      WB.rpc = realRpc;
    }
  });

  dom.window.close();
  console.log("\n前端骨架验收");
  console.log(results.join("\n"));
  if (problems.length) {
    console.error(`\n${problems.length} 项失败：`);
    for (const line of problems) console.error(`  - ${line}`);
    process.exit(1);
  }
  console.log(`\n全部通过（${results.length} 项）`);
}

main().catch((err) => {
  console.error("测试自身崩了：", err);
  process.exit(1);
});
