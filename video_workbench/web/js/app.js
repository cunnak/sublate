/* ============================================================================
 * app.js —— 外壳：启动、皮肤、左栏、搜索、任务中心、状态条
 *
 * 这个文件是**最后一个**加载的，它负责把前面几块拼起来：
 *   boot() 等桥 → 拉 bootstrap → 装皮肤 → 渲染左栏 → 起路由 → 告诉 Python「我好了」
 *
 * 三处刻意的设计：
 * 1. **`mark_ready()` 由前端发**，不是后端猜。pywebview 的 evaluate_js 在文档
 *    就绪前调用会静默丢失事件，只有页面自己说"我好了"才可靠（desktop.py 里
 *    `__wbEvent` 的缓冲队列就是等这个信号）。
 * 2. **皮肤是 HTML 上的一个属性**（`<html data-skin>`），不是 JS 里的一堆分支。
 *    换肤只改一个属性，CSS 变量整份跟着换，中间不会有"半深半浅"的帧。
 * 3. **状态条的每个数字都来自真实事件**。没数据的写 "—"，不编。
 * ========================================================================= */

(function () {
  "use strict";

  var WB = (window.WB = window.WB || {});
  var ui = WB.ui;

  // 便利别名：后续页面统一用 WB.toast，不必到处 ui.toast
  WB.toast = function (message, level, timeoutMs) {
    return ui.toast(message, level, timeoutMs);
  };

  var state = {
    info: null,
    settings: null,
    jobs: [],
    connected: false
  };
  WB.state = state;

  // ------------------------------------------------------------ 事件总线
  //
  // Python 侧通过 `window.__wbEvent(name, json)` 推事件。这里转成本地订阅，
  // 顺带处理三件"所有页面都关心"的事：toast、任务计数、皮肤变更。

  var listeners = {};
  WB.on = function (name, fn) {
    (listeners[name] = listeners[name] || []).push(fn);
    return function () {
      listeners[name] = listeners[name].filter(function (item) {
        return item !== fn;
      });
    };
  };
  // 页面里写的是 WB.events.on(...)，而总线一直只叫 WB.on —— 于是所有订阅
  // 都静默失效（素材库不会自己刷新、发布页收不到 publish.updated）。
  // 这里给同一根总线补一个别名，不另造第二份监听表。
  WB.events = { on: WB.on };

  function emit(name, payload) {
    (listeners[name] || []).forEach(function (fn) {
      try {
        fn(payload);
      } catch (err) {
        if (window.console) console.error("[event]", name, err);
      }
    });
    (listeners["*"] || []).forEach(function (fn) {
      try {
        fn(name, payload);
      } catch (err) {
        if (window.console) console.error("[event*]", name, err);
      }
    });
  }
  WB.emit = emit;

  window.__wbEvent = function (name, payloadJson) {
    var payload = payloadJson;
    if (typeof payloadJson === "string") {
      try {
        payload = JSON.parse(payloadJson);
      } catch (_err) {
        payload = { raw: payloadJson };
      }
    }
    handleBuiltin(name, payload);
    emit(name, payload);
  };

  function handleBuiltin(name, payload) {
    // 后端两处都在发 `app.toast`（events.toast 与发布重试回调），这里却只认
    // `toast` ⇒ 后端所有全局提示从来没显示过。名字两种都收；字段也两种都收
    // （events.toast 发 message，发布重试那处发 text）。
    if (name === "toast" || name === "app.toast") {
      var msg = (payload && (payload.message || payload.text)) || "";
      ui.toast(msg, (payload && payload.level) || "info");
      return;
    }
    if (name === "app.skin" && payload && payload.skin) {
      applySkin(payload.skin, false);
      return;
    }
    if (name === "app.settings" && payload && payload.settings) {
      state.settings = payload.settings;
      return;
    }
    if (name.indexOf("job.") === 0) {
      refreshJobText(payload);
      // 任务事件种类多（queued/progress/log/done/cancelled），订阅方只关心"有变化"
      emit("job.any", payload);
    }
  }

  // ------------------------------------------------------------ 皮肤

  function applySkin(skin, persist) {
    var next = skin === "exhibition" ? "exhibition" : "ark";
    document.documentElement.setAttribute("data-skin", next);
    var chips = document.querySelectorAll("[data-skin-chip]");
    for (var i = 0; i < chips.length; i++) {
      chips[i].setAttribute("aria-pressed", chips[i].dataset.skinChip === next ? "true" : "false");
    }
    if (persist && !WB.isMock()) {
      WB.rpc("app.skin.set", { skin: next }, { silent: true }).catch(function () {
        /* 落盘失败不拦着换肤：视觉已经变了，下次启动再说 */
      });
    }
  }
  WB.applySkin = applySkin;

  // ------------------------------------------------------------ 左栏

  function applyRail(collapsed) {
    document.documentElement.setAttribute("data-rail", collapsed ? "collapsed" : "expanded");
    var toggle = document.getElementById("rail-toggle");
    if (toggle) toggle.setAttribute("title", collapsed ? "展开左栏" : "折叠左栏");
  }
  WB.applyRail = applyRail;

  function wireRailToggle() {
    var toggle = document.getElementById("rail-toggle");
    if (!toggle) return;
    toggle.addEventListener("click", function () {
      var collapsed = document.documentElement.getAttribute("data-rail") !== "collapsed";
      applyRail(collapsed);
      if (!WB.isMock()) {
        WB.rpc("app.rail.set", { collapsed: collapsed }, { silent: true }).catch(function () {});
      }
    });
  }

  // ------------------------------------------------------------ 搜索

  function wireSearch() {
    var input = document.getElementById("global-search");
    if (!input) return;
    var timer = null;

    function submit(value) {
      var query = String(value || "").trim();
      if (WB.router.current() && WB.router.current().route === "library") {
        if (WB.pages.library && WB.pages.library.search) WB.pages.library.search(query);
      } else {
        WB.router.go("library", query ? { q: query } : undefined);
      }
    }

    input.addEventListener("input", function () {
      clearTimeout(timer);
      var value = input.value;
      timer = setTimeout(function () {
        submit(value);
      }, 220);
    });
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        clearTimeout(timer);
        submit(input.value);
      }
      if (event.key === "Escape") {
        input.value = "";
        submit("");
        input.blur();
      }
    });

    document.addEventListener("keydown", function (event) {
      // 页面自己先处理过的组合键不再抢：字幕页把 Ctrl+F 定义成「批量替换」，
      // 两边都监听 document，谁后注册谁生效——结果是在字幕页按 Ctrl+F，
      // 焦点跳到左上角全局搜索，替换框根本没开。
      if (event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        input.focus();
        input.select();
      }
    });
  }

  // ------------------------------------------------------------ 任务中心

  // 任务事件有两种形状：job.created 带 {job:{...}}，job.updated 是扁平的一层
  // （后端 jobs._report 发的就是 {id,status,stage,progress}）。两种都要能合并，
  // 否则状态条只在「新建」那一刻记得住，之后每条进度都白丢——用户看到的一直是 0。
  function jobRowOf(payload) {
    if (!payload) return null;
    if (payload.job && payload.job.id) return payload.job;
    if (payload.id) return payload;
    return null;
  }

  // job.updated 推来的是扁平进度对象 {id,status,stage,progress}，里面没有
  // target_title / batch_total / type / payload。直接 Object.assign 会让旧值被
  // 覆盖成 undefined —— 任务行标题当场从「某视频」退化成裸 id，单集批次的
  // 判断也随之失效（batchTotalOf 读不到 batch_total 就当 0）。缺的键一律留旧值。
  var MERGE_KEEP = ["target_title", "batch_total", "type", "payload", "result", "project_id"];

  function mergeJob(incoming) {
    if (!incoming || !incoming.id) return;
    var found = false;
    state.jobs = (state.jobs || []).map(function (job) {
      if (job.id === incoming.id) {
        found = true;
        var merged = Object.assign({}, job, incoming);
        for (var i = 0; i < MERGE_KEEP.length; i++) {
          var key = MERGE_KEEP[i];
          var next = incoming[key];
          var lost = next === undefined || next === null || next === "";
          if (lost && job[key] !== undefined && job[key] !== null && job[key] !== "") merged[key] = job[key];
        }
        return merged;
      }
      return job;
    });
    if (!found) state.jobs.unshift(incoming);
  }

  // 任务的类型列在数据库里叫 type（wb_job.type）；早期代码按 kind 读，永远拿到空串，
  // 于是下载中的任务一个都不计进「下载」。两个都认，但以 type 为准。
  function jobKind(job) {
    return String((job && (job.type || job.kind)) || "");
  }

  // 权威映射表：16 种任务类型 + 历史别名（老 mock / 老测试里用过的键）。
  // 别名不是冗余 —— mock.js 与 frontend_test.js 里既有 clip.candidates 也有
  // clip.analyze，少一个键那些行的类型标签就退化成裸 type 字符串。
  var JOB_TYPE_LABELS = {
    "download.item": "单条下载",
    "download.batch": "批量下载",
    "transcribe": "语音转录",
    "transcribe.run": "语音转录",
    "subtitle.optimize": "字幕优化",
    "subtitle.split": "智能断句",
    "subtitle.translate": "字幕翻译",
    "subtitle.export": "字幕导出",
    "summary.run": "内容总结",
    "summary.collection": "合集总结",
    "clip.analyze": "生成切片候选",
    "clip.candidates": "生成切片候选",
    "clip.focus": "主体检测",
    "clip.copy": "切片文案",
    "clip.export": "导出切片",
    "clip.deliver": "交付剪辑",
    "video.export": "视频导出",
    "merge.run": "合并片段",
    "model.download": "模型下载",
    "cuda.install": "安装 CUDA",
    "transcribe.cuda.install": "安装 CUDA",
    "dev.demo": "演示任务"
  };

  function jobTypeLabel(kind) {
    return JOB_TYPE_LABELS[kind] || kind;
  }

  // 9 个分类 Chips 的固定顺序：任务中心的按钮条与底栏文案都从这一份取，不写第二份。
  var JOB_CATEGORIES = [
    { key: "all", label: "全部" },
    { key: "download", label: "下载" },
    { key: "transcribe", label: "转录" },
    { key: "subtitle", label: "字幕" },
    { key: "summary", label: "总结" },
    { key: "clip", label: "切片" },
    { key: "export", label: "导出" },
    { key: "merge", label: "合并" },
    { key: "system", label: "系统" }
  ];

  // 底栏文案只拼这 8 个（没有「全部」），次序与 Chips 一致。
  var JOB_CATEGORY_TEXT = [
    ["download", "下载"],
    ["transcribe", "转录"],
    ["subtitle", "字幕"],
    ["summary", "总结"],
    ["clip", "切片"],
    ["export", "导出"],
    ["merge", "合并"],
    ["system", "系统"]
  ];

  function categoryLabel(key) {
    for (var i = 0; i < JOB_CATEGORIES.length; i++) {
      if (JOB_CATEGORIES[i].key === key) return JOB_CATEGORIES[i].label;
    }
    return key;
  }

  var EXPORT_PREFIXES = ["clip.export", "merge", "publish", "nle", "video.export"];

  // 分类归并。次序有讲究：subtitle.export 必须先于 subtitle 前缀落到「导出」，
  // transcribe.cuda.install 必须先于 transcribe 前缀落到「系统」。
  function jobBucket(job) {
    var kind = jobKind(job);
    if (!kind) return null;
    if (kind === "subtitle.export") return "export";
    if (kind === "model.download") return "system";
    if (kind === "cuda.install") return "system";
    if (kind === "transcribe.cuda.install") return "system";
    if (kind === "dev.demo") return "system";
    if (kind.indexOf("download") === 0) return "download";
    if (kind.indexOf("transcribe") === 0) return "transcribe";
    if (kind.indexOf("subtitle") === 0) return "subtitle";
    if (kind.indexOf("summary") === 0) return "summary";
    if (kind.indexOf("clip") === 0) return "clip";
    if (kind.indexOf("merge") === 0) return "merge";
    for (var i = 0; i < EXPORT_PREFIXES.length; i++) {
      if (kind.indexOf(EXPORT_PREFIXES[i]) === 0) return "export";
    }
    return null; // 认不出来的类型不进任何一格，但在 Chips 的「全部」里照样看得到
  }

  // 批次总集数。后端会写 batch_total，但 mock 与事件推送里未必带，所以按
  // payload / result 再兜一遍；取不到就是 0（未知），不能当成 1 —— 当成 1
  // 会把「总集数不明的批次」误判成单集而藏起来。
  function batchTotalOf(job) {
    if (!job) return 0;
    if (typeof job.batch_total === "number" && job.batch_total > 0) return job.batch_total;
    var p = job.payload;
    if (p && Array.isArray(p.items) && p.items.length > 0) return p.items.length;
    if (p && typeof p.page_count === "number" && p.page_count > 0) return p.page_count;
    var r = job.result;
    if (r && typeof r.total === "number" && r.total > 0) return r.total;
    if (r && Array.isArray(r.items) && r.items.length > 0) return r.items.length;
    return 0;
  }

  // 只下一集的父批次在任务中心里是纯噪音：子任务已经逐集列着，父任务再来一行
  // 就是同一集出现两次；底栏更糟，会显示「下载 2」而用户只点了 1 集。
  // 多集批次相反 —— 父任务是唯一能看整批总进度的那个行。
  function isHiddenSingleBatch(job) {
    return jobKind(job) === "download.batch" && batchTotalOf(job) === 1;
  }

  // 给测试留的纯函数 seams：状态条的两个坑（type/kind、先合并再统计）都在这里，
  // 直接对着数据断言比在 jsdom 里跟 mock 的模拟任务抢时序可靠得多。
  WB._jobBucket = jobBucket;
  WB._batchTotalOf = batchTotalOf;
  WB._isHiddenSingleBatch = isHiddenSingleBatch;
  WB._categoryLabel = categoryLabel;
  WB._countJobs = function (rows) {
    var counts = { download: 0, transcribe: 0, subtitle: 0, summary: 0, clip: 0, export: 0, merge: 0, system: 0 };
    (rows || []).forEach(function (job) {
      if (!job || (job.status !== "running" && job.status !== "queued")) return;
      if (isHiddenSingleBatch(job)) return;
      var bucket = jobBucket(job);
      if (bucket && counts.hasOwnProperty(bucket)) counts[bucket]++;
    });
    return counts;
  };
  function refreshJobText(payload) {
    // 先合并再统计：反过来的话，新任务的那一刻永远是 0，要等下一个事件才补上
    mergeJob(jobRowOf(payload));
    var counts = WB._countJobs(state.jobs);
    // 只报非零的分类。全 0 时不写「下载 0 · 转录 0 · …」—— 一排零既占地方
    // 又让人以为有活儿在排队，实际是什么都没跑。
    var parts = [];
    var total = 0;
    JOB_CATEGORY_TEXT.forEach(function (pair) {
      var n = counts[pair[0]] || 0;
      if (n > 0) {
        parts.push(pair[1] + " " + n);
        total += n;
      }
    });
    var text = parts.length ? parts.join(" · ") : "无进行中任务";
    var node = document.getElementById("status-jobs-text");
    if (node) node.textContent = text;
    var dot = document.getElementById("status-dot");
    if (dot) dot.setAttribute("data-active", total > 0 ? "true" : "false");
    var jobsBtn = document.getElementById("btn-jobs");
    if (jobsBtn) jobsBtn.classList.toggle("is-active", total > 0);
    var jobsBadge = document.getElementById("topbar-jobs-badge");
    if (jobsBadge) {
      jobsBadge.textContent = String(total);
      jobsBadge.hidden = total <= 0;
    }
  }

  /** 演示任务：footer 的按钮与空态里的按钮走同一个函数，不写两份回调。 */
  function submitDemo() {
    return WB.rpc("job.demo.submit", { seconds: 6 }, { silent: true })
      .then(function () {
        ui.toast("演示任务已提交，进度会出现在状态条与这里", "success");
      })
      .catch(function (err) {
        ui.toast((err && err.message) || "提交失败", "error");
      });
  }

  // 任务中心的视图状态：Chips 与列表容器由 openJobsModal 建立一次，
  // applyJobs / syncJobEvent 靠这三个引用就地刷新，不重新查 DOM。
  var listHost = null;
  var chipRefs = {};
  var activeCategory = "all";

  /** 分类计数就地写进 Chips：只改文本和选中态，不重建按钮，点击态才不闪。 */
  function updateCategoryChips(allJobs) {
    var counts = { all: allJobs.length };
    JOB_CATEGORIES.forEach(function (cat) {
      if (cat.key !== "all") counts[cat.key] = 0;
    });
    allJobs.forEach(function (job) {
      var key = jobBucket(job);
      if (key && counts[key] !== undefined) counts[key] += 1;
    });
    JOB_CATEGORIES.forEach(function (cat) {
      var ref = chipRefs[cat.key];
      if (!ref) return;
      ref.countEl.textContent = String(counts[cat.key] || 0);
      ref.btn.classList.toggle("is-active", activeCategory === cat.key);
    });
  }

  function openJobsModal() {
    var rows = {};
    var body = ui.h("div", { class: "col jobs-modal", style: "gap:12px" });
    var chipsBar = ui.h("div", { class: "lib-chips jobs-chips" });
    listHost = ui.h("div", { class: "col jobs-list", style: "gap:10px" });
    chipRefs = {};
    activeCategory = "all";
    JOB_CATEGORIES.forEach(function (cat) {
      var countEl = ui.h("span", { class: "lib-chip__count", text: "0" });
      var btn = ui.h("button", {
        class: "lib-chip",
        type: "button",
        dataset: { jobCategory: cat.key },
        onclick: function () {
          activeCategory = cat.key;
          applyJobs(body, rows, state.jobs);
        }
      }, [ui.h("span", { text: cat.label }), countEl]);
      chipRefs[cat.key] = { btn: btn, countEl: countEl };
      chipsBar.appendChild(btn);
    });
    body.appendChild(chipsBar);
    body.appendChild(listHost);
    var dialog = ui.modal({
      title: "任务中心",
      body: body,
      footer: [
        ui.h("button", {
          class: "btn",
          text: "跑一个演示任务",
          title: "验证进度 / 取消 / 重试三条链路（Phase 0 自检）",
          onclick: function () {
            submitDemo().then(function () { paintJobs(body, rows, function () {}); });
          }
        }),
        ui.h("button", {
          class: "btn",
          text: "刷新",
          onclick: function () {
            paintJobs(body, rows);
          }
        }),
        ui.h("button", { class: "btn btn--primary", text: "关闭", onclick: function () { dialog.close(); } })
      ]
    });
    paintJobs(body, rows);

    // 弹窗关掉就把订阅摘掉，否则每次开窗都留一个往已卸载节点里写的回调
    var off = WB.on("job.any", function (payload) {
      if (!body.isConnected) {
        off();
        return;
      }
      syncJobEvent(body, rows, payload);
    });
    var offSync = WB.on("jobs.synced", function (list) {
      if (!body.isConnected) {
        offSync();
        return;
      }
      applyJobs(body, rows, toJobArray(list));
    });
    return dialog;
  }

  /** 把一行任务的易变部分写进 DOM（不重建节点）。 */
  function fillJobRow(refs, job) {
    var percent = Math.round((Number(job.progress) || 0) * 100);
    var kind = jobKind(job);
    var label = jobTypeLabel(kind);
    if (refs.type) {
      refs.type.textContent = label;
      refs.type.hidden = !kind;
    }
    var displayTitle = String(job.target_title || "").trim() || label || String(job.id || "");
    refs.title.textContent = displayTitle;
    refs.title.title = displayTitle;
    refs.percent.textContent = percent + "%";
    refs.bar.style.width = percent + "%";
    var failedState = job.status === "failed" || job.status === "canceled";
    var errText = failedState && job.error_message ? String(job.error_message) : "";
    var stageText = errText || job.stage || job.message || "";
    refs.stage.className = errText ? "warn-line truncate" : "muted truncate";
    refs.stage.textContent = stageText;
    refs.stage.title = stageText;
    refs.pill.className = ("pill " + ui.statusClass(job.status)).trim();
    refs.pill.textContent = ui.statusText(job.status);
    var running = job.status === "running" || job.status === "queued";
    refs.act.textContent = running ? "取消" : "重试";
    refs.act.setAttribute("data-act", running ? "cancel" : "retry");
    refs.job = job;
  }


  function jobRow(job, repaint) {
    var refs = {};
    var typeBadge = ui.h("span", { class: "pill jobs-row__type" });
    var title = ui.h("span", { class: "jobs-row__title truncate" });
    var pill = ui.statusPill(job.status);
    var percent = ui.h("span", { class: "mono muted" });
    var bar = ui.h("div", { class: "progress__bar" });
    var stage = ui.h("span", { class: "muted truncate" });
    var act = ui.h("button", { class: "btn btn--ghost", text: "取消" });
    act.addEventListener("click", function () {
      var current = refs.job || job;
      var running = current.status === "running" || current.status === "queued";
      var method = running ? "job.cancel" : "job.retry";
      WB.rpc(method, { id: current.id }, { silent: true })
        .then(function () { repaint(); })
        .catch(function (err) {
          ui.toast((err && err.message) || (running ? "取消失败" : "重试失败"), "error");
        });
    });
    var row = ui.h("div", {
      class: "card",
      style: "background:transparent",
      dataset: { jobId: String(job.id || "") }
    }, [
      ui.h("div", { class: "card__body col", style: "gap:8px" }, [
        ui.h("div", { class: "row", style: "justify-content:space-between" }, [
          ui.h("div", { class: "row jobs-row__head" }, [typeBadge, title, pill]),
          percent
        ]),
        ui.h("div", { class: "progress" }, [bar]),
        ui.h("div", { class: "row", style: "justify-content:space-between" }, [stage, act])
      ])
    ]);
    refs.row = row;
    refs.type = typeBadge;
    refs.title = title;
    refs.pill = pill;
    refs.percent = percent;
    refs.bar = bar;
    refs.stage = stage;
    refs.act = act;
    fillJobRow(refs, job);
    return refs;
  }

  /**
   * `rows` 是「任务 id → 那几行节点的引用」，跨事件复用。
   * `force` 为真时整块重建（任务集合变了、或用户点了刷新）。
   */
  function paintJobs(body, rows, done) {
    var settled = false;
    var loadTimer = null;
    // 列表容器单独一层：Chips 常驻在它上面，清空只清列表，别把按钮条一起抹了。
    var host = listHost || body;
    if (!host.children.length) {
      loadTimer = setTimeout(function () {
        if (settled || host.children.length || !host.isConnected) return;
        host.appendChild(ui.loading("正在读取任务…"));
      }, 120);
    }
    WB.rpc("job.list", {}, { silent: true, fallback: [] })
      .then(function (data) {
        settled = true;
        if (loadTimer) clearTimeout(loadTimer);
        applyJobs(body, rows, toJobArray(data), done);
      })
      .catch(function (err) {
        settled = true;
        if (loadTimer) clearTimeout(loadTimer);
        host.textContent = "";
        // 失败必须带出口：任务中心是「任务卡住了」时唯一能看的地方，
        // 它自己读不到时再让人去别处点刷新，等于把人赶出这扇门。
        host.appendChild(
          ui.errorFrom(err, function () { paintJobs(body, rows); }, "读不到任务")
        );
      });
  }

  /**
   * 对账拿回来的是磁盘上的状态，可能比界面刚收到的进度**旧**半拍。
   * 两边都在跑时取进度大的那个，别让对账把进度条往回拽。
   */
  function preferFresher(list) {
    var byId = {};
    state.jobs.forEach(function (job) {
      if (job && job.id) byId[job.id] = job;
    });
    return list.map(function (job) {
      var old = job && job.id ? byId[job.id] : null;
      if (!old) return job;
      var sameRunning = old.status === "running" && job.status === "running";
      if (!sameRunning) return job;
      var a = Number(old.progress) || 0;
      var b = Number(job.progress) || 0;
      return b >= a ? job : old;
    });
  }
  /** 已有一份任务列表时走这里：集合没变就只刷数值，变了才重建。 */
  function applyJobs(body, rows, list, done) {
    var host = listHost || body;
    var allJobs = preferFresher(list)
      .filter(function (job) { return !isHiddenSingleBatch(job); })
      .slice(0, 100);
    state.jobs = allJobs;
    refreshJobText(null);
    updateCategoryChips(allJobs);
    var jobs = activeCategory === "all"
      ? allJobs
      : allJobs.filter(function (job) { return jobBucket(job) === activeCategory; });
    // 「集合没变」不能只看计数相等：任务数为 0 且 rows 为空时两边都是 0，
    // 判成"没变"就直接返回，于是**首次打开任务中心（一个任务都没有）是一整块空白** ——
    // 用户以为面板坏了，而空态文案与按钮都在下面那段永远不会执行到的分支里。
    // 空集合只有在屏幕上已经画着同一分类的空态时才算"没变"。
    var showingEmpty = !jobs.length && !!host.querySelector(".empty:not(.empty--loading)");
    var sameSet =
      (showingEmpty && host.getAttribute("data-empty-cat") === activeCategory) ||
      (jobs.length > 0 &&
        jobs.length === Object.keys(rows).length &&
        jobs.every(function (job) { return !!rows[job.id]; }));

    if (sameSet) {
      // 同一批任务：只刷数值，不碰节点结构，也就不会闪
      jobs.forEach(function (job) { fillJobRow(rows[job.id], job); });
      if (done) done();
      return;
    }

    var frag = document.createDocumentFragment();
    var next = {};
    if (!jobs.length) {
      // 空态直接给按钮：以前那句把位置指到屏幕角落，那里其实是 toast 区、
      // 按钮在这个弹窗的 footer 里 —— 按提示去找必然扑空。
      var emptyTitle = activeCategory === "all"
        ? "还没有任务"
        : "还没有任务（" + categoryLabel(activeCategory) + "）";
      frag.appendChild(
        ui.empty(
          emptyTitle,
          "下载 / 转录 / 导出跑起来之后会出现在这里，可以取消、重试、看进度。",
          ui.h("button", {
            class: "btn",
            type: "button",
            text: "跑一个演示任务",
            title: "验证进度 / 取消 / 重试三条链路（Phase 0 自检）",
            onclick: function () { submitDemo(); }
          })
        )
      );
      host.setAttribute("data-empty-cat", activeCategory);
    } else {
      host.removeAttribute("data-empty-cat");
      jobs.forEach(function (job) {
        var repaint = function () { paintJobs(body, next); };
        var refs = jobRow(job, repaint);
        next[job.id] = refs;
        frag.appendChild(refs.row);
      });
    }
    Object.keys(rows).forEach(function (id) { delete rows[id]; });
    Object.keys(next).forEach(function (id) { rows[id] = next[id]; });
    host.textContent = "";
    host.appendChild(frag);
    if (done) done();
  }

  /** 事件来了只动一行：新建 / 进度 / 结束都走这里。 */
  function syncJobEvent(body, rows, payload) {
    var job = jobRowOf(payload);
    if (!job || !job.id) return;
    mergeJob(job);
    refreshJobText(null);
    var refs = rows[job.id];
    if (!refs) {
      paintJobs(body, rows); // 新任务：这时候才需要重建（一次）
      return;
    }
    fillJobRow(refs, job);
  }
  /** job.list 可能返回数组，也可能是 {items:[…]}；两处都收，省得以后再改。 */
  function toJobArray(data) {
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.items)) return data.items;
    return [];
  }

  // ------------------------------------------------------------ 对账

  /**
   * 事件可能丢（尤其一条长任务跑完那一刻）。只要内存里还有在跑的任务，就定期拿
   * `job.list` 覆盖一次真实状态——丢一条事件最多让界面晚 3 秒，而不是永久停在旧快照。
   */
  var RECONCILE_MS = 3000;

  function hasActiveJobs() {
    for (var i = 0; i < state.jobs.length; i++) {
      var s = state.jobs[i] && state.jobs[i].status;
      if (s === "running" || s === "queued") return true;
    }
    return false;
  }

  function reconcileJobs() {
    if (state.reconciling) return;
    if (!hasActiveJobs()) return;
    state.reconciling = true;
    WB.rpc("job.list", {}, { silent: true, fallback: [] })
      .then(function (data) {
        var jobs = toJobArray(data);
        state.jobs = jobs;
        refreshJobText(null);
        emit("jobs.synced", jobs);
      })
      .catch(function () {})
      .then(function () {
        state.reconciling = false;
      });
  }

  function startReconcile() {
    setInterval(reconcileJobs, RECONCILE_MS);
    window.addEventListener("focus", reconcileJobs);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) reconcileJobs();
    });
  }

  WB._reconcileJobs = reconcileJobs;
  WB._hasActiveJobs = hasActiveJobs;

  function isActiveJob(job) {
    return !!(job && (job.status === "running" || job.status === "queued"));
  }

  WB.activeJobs = function (predicate) {
    var list = (state.jobs || []).filter(isActiveJob);
    if (typeof predicate === "function") return list.filter(predicate);
    return list;
  };

  WB.syncActiveJobs = function (predicate) {
    return WB.rpc("job.list", {}, { silent: true })
      .then(function (data) {
        var valid = Array.isArray(data) || (data && Array.isArray(data.items));
        if (valid) {
          state.jobs = preferFresher(toJobArray(data));
          refreshJobText(null);
        }
        return WB.activeJobs(predicate);
      })
      .catch(function () {
        return WB.activeJobs(predicate);
      });
  };

  // ------------------------------------------------------------ 状态条

  function paintInfo(info) {
    if (!info) return;
    state.info = info;
    var version = document.getElementById("status-version");
    if (version) version.textContent = "v" + (info.version || "—");

    paintDisk(info.disk);

    var deps = info.deps || {};
    var missing = [];
    if (!deps.ffmpeg) missing.push("ffmpeg");
    if (!deps.yt_dlp) missing.push("yt-dlp");
    if (!deps.faster_whisper) missing.push("faster-whisper");
    var depsNode = document.getElementById("status-deps");
    if (depsNode) {
      depsNode.textContent = missing.length ? "缺少 " + missing.join(" / ") : "依赖齐全";
      depsNode.setAttribute("title", missing.length ? "缺这些跑不了对应环节，设置页有说明" : "ffmpeg / yt-dlp / faster-whisper 都已就绪");
    }
    document.title = (info.name || "VideoWorkbench") + " · " + (WB.router.current() ? WB.router.current().route : "");
  }

  /**
   * 磁盘槽：素材盘剩余空间。
   *
   * 三种输入各画各的，**不许混成一句**：
   * - 有数 → 「磁盘 480 GB」
   * - `null`（后端探测失败：盘拔了 / 网络盘断线 / 目录权限被改）→ 「磁盘 ?」，
   *   并把原因写进 title。这和「磁盘 —」不同：破折号读起来像"还没算"，
   *   问号读起来像"读不到"，后者才是实情。
   * - 信息还没到（首屏还没回来）→ 「磁盘 …」。
   */
  function paintDisk(disk) {
    var node = document.getElementById("status-disk");
    if (!node) return;
    if (disk && typeof disk.free_bytes === "number") {
      node.textContent = "磁盘 " + ui.formatBytes(disk.free_bytes);
      var total = typeof disk.total_bytes === "number" && disk.total_bytes > 0
        ? " / " + ui.formatBytes(disk.total_bytes)
        : "";
      node.setAttribute("title", "素材盘剩余空间" + total);
      return;
    }
    if (disk === null) {
      node.textContent = "磁盘 ?";
      node.setAttribute("title", "读不到素材盘剩余空间：盘符不存在、网络盘断线或没有访问权限");
      return;
    }
    node.textContent = "磁盘 …";
    node.setAttribute("title", "素材盘剩余空间（正在读取）");
  }

  // ------------------------------------------------------------ 启动

  // ------------------------------------------------------------ 搬家一次性提示

  /**
   * 首启一次弹窗：告诉用户「配置搬到新家了 / 旧家那份我没动 / 旧家里这几个键会让
   * bili-scribe 起不来，得你自己去清」。
   *
   * 为什么值得弹一次：搬家之前 ``load()`` 会顺手把共享的 ``~/.bili-scribe/config.yaml``
   * 里 bili 不认识的脏键重写干净，老用户其实靠这个才打得开 bili-scribe。搬家之后
   * 重写只作用于新家（「不许写对方文件」的合同要求），旧家那份就再没人清了 ——
   * 用户的 bili-scribe 照样起不来，而且完全猜不到原因。代价落在他身上，至少让他
   * 看得见代价落在哪几个键上。
   *
   * 三条纪律写在这里而不是靠后端保证：
   * 1) **演示态绝不弹**：mock 里没有真实搬家发生过，弹它等于凭空造一条假事实；
   * 2) **键名只当文本**：那份清单来自用户配置文件 = 外部数据，一律 textContent
   *    （``h()`` 的 ``text``），不许走 ``html``；含尖括号也只当字面显示；
   * 3) **不写「已清理/已同步」**：WB 没替任何人删过东西，措辞只能说他要做的事。
   * 关闭的四条路径（知道了 / ESC / 点遮罩 / ×）都由 ``onClose`` 收敛成一次 dismiss。
   */
  function maybeMigrationNotice() {
    if (WB.isMock()) return Promise.resolve(false);   // 演示态：没有真搬家这回事
    return WB.rpc("app.migration_notice", null, { silent: true })
      .then(function (res) {
        var notice = res && res.notice;
        if (!notice) return false;                     // 没搬过家 / 旧家干净 / 已确认
        var keys = Array.isArray(notice.keys) ? notice.keys : [];
        if (!keys.length) return false;
        var body = [
          ui.h("p", {
            text: "Workbench 的设置已经搬到新家：" + (notice.to || "（后端没给路径）") + "。"
          }),
          ui.h("p", {
            text: "旧家那份文件（" + (notice.from || "（后端没给路径）") + "）我没有改动 —— 一个字节都没动，"
              + "它归 bili-scribe。"
          }),
          ui.h("p", { text: "但它里面有 " + keys.length + " 个键是 bili-scribe 不认识的：" }),
          ui.h("ul", { style: "margin:6px 0 6px 18px" }, keys.map(function (k) {
            // 只列键名。值里可能有 api_key，印到屏幕上就是泄露。
            return ui.h("li", { class: "mono", text: String(k) });
          })),
          ui.h("p", {
            text: "这些键会让 bili-scribe 报「未知配置项」而起不来。要清得你自己在 bili-scribe 那边删掉它们："
              + "WB 不会替你删，也不会去改对方的文件。"
          }),
          ui.h("p", { class: "muted", text: "（这里只列键名，不列它们的值。看过点「知道了」，以后不再提示。）" })
        ];
        var dialog = null;
        dialog = ui.modal({
          title: "配置搬家了，旧家还留着会让 bili-scribe 起不来的键",
          body: body,
          footer: ui.h("button", {
            class: "btn btn--primary",
            type: "button",
            text: "知道了",
            onclick: function () { if (dialog) dialog.close(); }
          }),
          onClose: function () {
            // 四种关法都走到这里一次：确认只需记一次，失败也不打扰用户。
            WB.rpc("app.migration_notice.dismiss", null, { silent: true }).catch(function () {});
          }
        });
        return true;
      })
      .catch(function () { return false; });   // 读不到就当没提示：不能挡住首屏
  }

  function boot() {
    // 1) 皮肤：URL 参数（`#skin=ark`）优先，其次后端配置，最后默认。
    var skinFromHash = (function () {
      var match = /[#&]skin=([a-z]+)/.exec(String(location.hash || ""));
      return match ? match[1] : "";
    })();
    applySkin(skinFromHash || "ark", false);
    startReconcile();
    applyRail(false);

    // 2) 左栏与交互
    WB.router.renderRail(document.getElementById("rail-nav"));
    // 左栏底部的「设置」是静态 HTML（不在 navItems 里，renderRail 管不到），
    // 之前点了没反应。这里统一接管左栏内所有带 data-route 的按钮。
    var railEl = document.querySelector(".rail"); // aside.rail 没有 id
    if (railEl) {
      railEl.addEventListener("click", function (event) {
        var node = event.target;
        var item = node && node.closest ? node.closest(".rail__item[data-route]") : null;
        if (!item) return;
        if (item.closest("#rail-nav")) return; // 上面那批已自带 onclick
        WB.router.go(item.dataset.route);
      });
    }
    wireRailToggle();
    wireSearch();

    var chips = document.querySelectorAll("[data-skin-chip]");
    for (var i = 0; i < chips.length; i++) {
      chips[i].addEventListener("click", function () {
        applySkin(this.dataset.skinChip, true);
      });
    }

    var jobsBtn = document.getElementById("btn-jobs");
    if (jobsBtn) jobsBtn.addEventListener("click", openJobsModal);
    var statusJobs = document.getElementById("status-jobs");
    if (statusJobs) statusJobs.addEventListener("click", openJobsModal);

    // 3) 路由：切页时同步标题与面包屑
    WB.router.onChange(function (current, definition) {
      var title = document.getElementById("page-title");
      if (title) title.textContent = (definition && definition.title) || "";
      var crumb = document.getElementById("page-crumb");
      if (crumb) crumb.textContent = (definition && definition.crumb) || "";
      document.title = "VideoWorkbench · " + ((definition && definition.title) || "");
      // 搜索框只在素材库页有意义；别的页清空，免得看到不生效的旧关键词
      if (current.route !== "library") {
        var input = document.getElementById("global-search");
        if (input) input.value = "";
      }
    });

    // 4) 数据
    // 已经明确是演示模式（?mock=1）就别等了；否则先等桥，等不到再降级。
    if (WB.isMock()) {
      // 演示模式也要把状态条填上：否则版本号停在"—"、依赖卡在"检查中…"，
      // 截图和录屏里看的人会以为真机就是这样。（假信息和没信息一样糟。）
      state.connected = false;
      WB.rpc("app.bootstrap", null, { silent: true })
        .then(function (data) {
          if (!data) return;
          state.settings = data.settings || null;
          state.jobs = toJobArray(data.jobs);
          paintInfo(data.info);
        })
        .catch(function () { /* 演示模式拿不到就保持占位，不打断渲染 */ })
        .then(function () { finishBoot(null); });
      return;
    }

    WB.waitBridge(8000)
      .then(function (ready) {
        if (!ready) {
          // 桥没等来：画面照画（空白窗口更难判断问题），但必须说清楚是假数据。
          WB.setMock(true);
          state.connected = false;
          ui.toast("没连上本地服务，当前显示的是演示数据", "warn", 8000);
          finishBoot(null);
          return null;
        }
        state.connected = true;
        return WB.rpc("app.bootstrap", null, { silent: true });
      })
      .then(function (data) {
        if (data) {
          state.settings = data.settings || null;
          state.jobs = toJobArray(data.jobs);
          paintInfo(data.info);
          if (data.settings && data.settings.ui) {
            if (!skinFromHash) applySkin(data.settings.ui.skin, false);
            applyRail(!!data.settings.ui.rail_collapsed);
          }
          if (state.jobs.length) refreshJobText(null);
        }
        finishBoot(data);
      })
      .catch(function (err) {
        // 桥没起来也要把界面画出来：空白窗口比"能看但没数据"更难判断问题
        ui.toast("与后端的连接没有建立：" + ((err && err.message) || "未知原因"), "error", 8000);
        finishBoot(null);
      });
  }

  function notifyRecovery(info) {
    var rec = info && info.recovery;
    if (!rec) return;
    var interrupted = (Number(rec.jobs) || 0) + (Number(rec.merges) || 0);
    var rolledCount = Number(rec.projects) || 0;
    if (!interrupted && !rolledCount) return;
    var parts = [];
    if (interrupted > 0) parts.push("上次退出有 " + interrupted + " 个未完成任务已标为中断");
    if (rolledCount > 0) parts.push(rolledCount + " 个项目因产物缺失已回退阶段");
    ui.toast(parts.join("，") + "，可在任务中心或素材库查看", "warning", 6000);
  }
  WB._notifyRecovery = notifyRecovery;

  function finishBoot(data) {
    WB.router.start("library");
    // 告诉 Python：可以开始推事件了（desktop.py 会重放缓冲里的事件）
    if (state.connected && window.pywebview && window.pywebview.api && window.pywebview.api.mark_ready) {
      try {
        window.pywebview.api.mark_ready();
      } catch (_err) {
        /* 早期版本没有这个方法，不影响主流程 */
      }
    }
    // 连接状态与依赖状态是**两根轴**：以前「后端未连接」被写进依赖槽，
    // 于是用户读到的是「依赖没装」，而真实原因是桥没起来 —— 修的东西完全不同。
    // 现在连接状态独占一格，依赖槽只谈依赖。
    var connNode = document.getElementById("status-conn");
    if (connNode) {
      var down = !data && !WB.isMock();
      connNode.hidden = !down;
      connNode.textContent = down ? "未连上后端" : "";
      connNode.setAttribute("title", down ? "界面跑在演示数据上：桥没建立，所有操作都不会真的执行" : "");
    }
    if (!data && !WB.isMock()) {
      var depsNode = document.getElementById("status-deps");
      if (depsNode) {
        depsNode.textContent = "依赖未知";
        depsNode.setAttribute("title", "后端没连上，查不到 ffmpeg / yt-dlp / faster-whisper 装没装");
      }
    }
    if (data && data.info && !WB.isMock()) {
      notifyRecovery(data.info);
    }
    // 首次启动的"五件事体检"：只在没看过时浮出来，跳过一次就不再弹。
    // 放在 finishBoot 之后：先让用户看见界面，再叠一层说明，而不是先白屏再出东西。
    if (WB.onboard && data && data.info) {
      WB.onboard.maybeShow(data.info).catch(function () { /* 体检失败不挡启动 */ });
    }
    // 搬家提示排在体检之后：两者都只在"没看过"时出现，而且体检是浮卡、这条是模态，
    // 叠着也不挡路。真后端才打这个接口（maybeMigrationNotice 内部还有一道 isMock 闸）。
    if (data && !WB.isMock()) {
      maybeMigrationNotice().catch(function () { /* 读不到不挡启动 */ });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
