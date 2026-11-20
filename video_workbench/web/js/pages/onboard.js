/** 首次启动向导：六件事的运行环境检测（WebView2 / FFmpeg / 语音模型 / B 站登录 / 大模型 / CUDA 转录）。
 *
 * 三条约束：
 *
 * 1. **只报告，不代劳**。模型下载走已有的 `transcribe.model.download`（有进度、
 *    可取消）；FFmpeg 让用户自己装后指目录（我们不随包分发）。这里重复实现一遍
 *    下载器只会多一个"状态不同步"的来源。
 * 2. **不做成强制门**。第一次打开自动浮出来，但「先跳过」永远可点——缺 LLM 也能
 *    用规则兜底、没登录也能拖本地文件，把人挡在门外是把能用的功能一起锁掉。
 * 3. **只有「以后不再显示」才落盘**。点「开始使用」只关掉这一层，下次启动仍会出现；
 *    点「以后不再显示」才写后端 `ui.onboarded`，之后不再自动弹。
 */
(function () {
  "use strict";

  var WB = window.WB;
  var ui = WB.ui;

  var state = {
    steps: [],
    loading: false,
    error: "",
    note: "",
    ready: false,
    blocking: [],
    platform: "",
    firstRun: false,
    busyId: ""
  };

  var els = {};

  // ------------------------------------------------------------ 状态文案

  var STATUS_TEXT = { ok: "就绪", todo: "待设置", missing: "缺失" };
  var STATUS_PILL = { ok: "ok", todo: "warn", missing: "bad" };

  function stepRow(step) {
    var pill = ui.h("span", { class: "onb-pill onb-pill--" + (STATUS_PILL[step.status] || "warn") },
      [STATUS_TEXT[step.status] || step.status]);
    var body = ui.h("div", { class: "onb-row__body" }, [
      ui.h("div", { class: "onb-row__head" }, [
        ui.h("span", { class: "onb-row__title" }, [step.title]),
        pill
      ]),
      ui.h("div", { class: "onb-row__detail" }, [step.detail || ""]),
      step.hint ? ui.h("div", { class: "onb-row__hint" }, [step.hint]) : null
    ]);

    var acts = [step.action, step.secondary_action].filter(function (item) { return !!item; });
    var actionNode = null;
    if (acts.length) {
      actionNode = ui.h("div", { class: "onb-row__act" }, acts.map(function (action) {
        var label = action.label || "去处理";
        var btn = ui.h("button", {
          class: "btn btn--tiny",
          type: "button",
          "data-action": action.method || action.kind || ""
        }, [label]);
        btn.addEventListener("click", function () { return runAction(step, btn, action); });
        return btn;
      }));
    } else {
      actionNode = ui.h("div", { class: "onb-row__act" }, [
        ui.h("span", { class: "onb-row__dot", "data-ok": step.status === "ok" ? "true" : "false" }, ["✓"])
      ]);
    }
    return ui.h("div", { class: "onb-row", "data-step": step.id }, [body, actionNode]);
  }

  function pollJob(jobId, btn, label) {
    return WB.rpc("job.get", { id: jobId }, { silent: true }).then(function (data) {
      var job = (data && data.job) || data || {};
      if (job.status === "succeeded") return job;
      if (job.status === "failed" || job.status === "canceled") {
        throw new Error(job.error_message || "安装失败");
      }
      var pct = typeof job.progress === "number" ? Math.round(job.progress * 100) : null;
      btn.textContent = (label || "处理中") + (pct === null ? "…" : " " + pct + "%");
      return new Promise(function (resolve) { setTimeout(resolve, 1200); })
        .then(function () { return pollJob(jobId, btn, label); });
    });
  }

  function runAction(step, btn, actionArg) {
    var action = actionArg || step.action || {};
    if (action.kind === "url") {
      // 不给 http 链接留"点了什么都没发生"的可能：复制到剪贴板 + 提示
      WB.rpc("app.open_url", { url: action.url }, { silent: true })
        .then(function (res) {
          if (res && res.opened === false) ui.toast("地址已复制：" + action.url, "info", 6000);
        })
        .catch(function () { ui.toast("打开失败，地址：" + action.url, "warn", 8000); });
      return;
    }
    if (action.kind === "route") {
      close();
      WB.router.go(action.route || "settings", action.params || {});
      return;
    }
    if (action.kind === "rpc") {
      btn.disabled = true;
      btn.textContent = "提交中…";
      state.busyId = step.id;
      return WB.rpc(action.method, action.params || {})
        .then(function (data) {
          var job = (data && data.job) || (data && data.id && data.status ? data : null);
          if (!job || !job.id) return null;
          btn.textContent = "处理中…";
          return pollJob(job.id, btn, action.label || "处理中");
        })
        .then(function () { return refresh(); })
        .catch(function (err) {
          ui.toast("没能完成：" + ((err && err.message) || "未知原因"), "error", 8000);
          btn.disabled = false;
          btn.textContent = action.label || "重试";
        })
        .then(function () { state.busyId = ""; });
    }
    // note：只解释，不改状态
    ui.toast(step.hint || "这一步需要你在本机自己装/自己登录", "info", 6000);
  }

  // ------------------------------------------------------------ 面板

  function summaryText() {
    var ok = state.steps.filter(function (item) { return item.status === "ok"; }).length;
    var total = state.steps.length;
    if (state.ready) return "已就绪 " + ok + "/" + total + " 项，可以开始。";
    var names = state.blocking.map(function (id) {
      var found = state.steps.filter(function (item) { return item.id === id; })[0];
      return found ? found.title : id;
    });
    return "还差：" + names.join("、") + "。其余可以先跳过，用能用的部分干活。";
  }

  function panel() {
    var head = ui.h("div", { class: "onb-head" }, [
      ui.h("div", { class: "onb-head__title" }, ["开始之前，先看六件事"]),
      ui.h("div", { class: "onb-head__sub" }, [
        "这个程序不打包 FFmpeg、字体和语音模型——都放你本机（界面里能指路径）。"
      ])
    ]);

    var list = ui.h("div", { class: "onb-list" });
    if (state.loading) {
      list.appendChild(ui.h("div", { class: "onb-empty" }, ["正在检查…"]));
    } else if (state.error) {
      list.appendChild(ui.h("div", { class: "onb-empty onb-empty--bad" }, [state.error]));
    } else {
      state.steps.forEach(function (step) { list.appendChild(stepRow(step)); });
    }

    var sum = ui.h("div", { class: "onb-sum" + (state.ready ? " is-ready" : "") }, [summaryText()]);
    var meta = ui.h("div", { class: "onb-meta" }, [
      state.platform ? "运行环境：" + state.platform : "",
      state.note ? " · " + state.note : ""
    ]);

    var startBtn = ui.h("button", { class: "btn btn--primary", type: "button", id: "onb-done" },
      [state.ready ? "开始使用" : "先这样，进去试试"]);
    startBtn.addEventListener("click", function () { return done(false); });
    var skipBtn = ui.h("button", { class: "btn", type: "button", id: "onb-skip" }, ["以后不再显示"]);
    skipBtn.addEventListener("click", function () { return done(true); });
    var retry = ui.h("button", { class: "btn", type: "button" }, ["重新检查"]);
    retry.addEventListener("click", function () { return refresh(); });

    var foot = ui.h("div", { class: "onb-foot" }, [
      ui.h("div", { class: "onb-foot__hint" }, ["以后能在「设置 · 关于」里重看这份检测。"]),
      ui.h("div", { class: "onb-foot__btns" }, [retry, skipBtn, startBtn])
    ]);

    return ui.h("div", { class: "onb-panel" }, [head, list, sum, meta, foot]);
  }

  function paint() {
    if (!els.root) return;
    els.root.innerHTML = "";
    els.root.appendChild(panel());
  }

  // ------------------------------------------------------------ 打开/关闭/提交

  function open() {
    if (els.root) { paint(); return; }
    els.root = ui.h("div", { class: "onb-overlay", id: "onb-overlay" });
    els.root.addEventListener("mousedown", function (event) {
      // 点遮罩不关：这是检测报告，误触关掉会让人以为"检查过了"
      if (event.target === els.root) event.preventDefault();
    });
    document.body.appendChild(els.root);
    paint();
  }

  function close() {
    if (!els.root) return;
    if (els.root.parentNode) els.root.parentNode.removeChild(els.root);
    els.root = null;
  }

  function done(skipped) {
    if (!skipped) {
      state.firstRun = false;
      close();
      ui.toast("开始吧", "success", 4000);
      return Promise.resolve(true);
    }
    return WB.rpc("app.onboard.done", { skipped: true })
      .then(function () {
        state.firstRun = false;
        close();
        ui.toast("以后不再自动显示，可在「设置 · 关于」里重看", "success", 5000);
      })
      .catch(function (err) {
        ui.toast("没记下来：" + ((err && err.message) || "未知原因"), "error", 5000);
      });
  }

  function cudaStep(hw) {
    var hasNvidia = !!(hw && hw.has_nvidia);
    var ready = !!(hw && hw.cuda_ready);
    var gpu = (hw && hw.gpu_name) || "NVIDIA 显卡";
    if (!hw) {
      return {
        id: "cuda",
        title: "CUDA 转录",
        status: "todo",
        detail: "没能读取显卡信息，请重试。",
        hint: "也可在「设置 · 处理」里手动检查推理设备。",
        action: null,
        secondary_action: null
      };
    }
    if (!hasNvidia) {
      return {
        id: "cuda",
        title: "CUDA 转录",
        status: "ok",
        detail: "未检测到 NVIDIA 显卡，已默认使用限线程 CPU 转录",
        hint: "",
        action: null,
        secondary_action: null
      };
    }
    if (ready) {
      return {
        id: "cuda",
        title: "CUDA 转录",
        status: "ok",
        detail: "已检测到 " + gpu + "，CUDA 转录已就绪",
        hint: "",
        action: null,
        secondary_action: null
      };
    }
    return {
      id: "cuda",
      title: "CUDA 转录",
      status: "todo",
      detail: "已检测到 " + gpu + "，尚未安装 CUDA 运行库（约 500–700 MB）",
      hint: "点一键安装后自动开启 CUDA 转录；也可跳过，直接使用限线程 CPU 转录。",
      action: { kind: "rpc", method: "transcribe.cuda.install", label: "一键安装 CUDA" },
      secondary_action: {
        kind: "rpc",
        method: "app.settings.put",
        params: { values: { transcribe: { device: "cpu" } } },
        label: "跳过，使用 CPU"
      }
    };
  }

  function load() {
    state.loading = true;
    state.error = "";
    paint();
    return Promise.all([
      WB.rpc("app.onboard", null, { silent: true }),
      WB.rpc("transcribe.hardware", null, { silent: true }).catch(function () { return null; })
    ])
      .then(function (results) {
        var data = results[0] || {};
        // 后端若已带 cuda 项就不再补第二条；老后端只回 5 项时在这里补齐第 6 项。
        state.steps = ((data && data.steps) || []).filter(function (item) {
          return item.id !== "cuda";
        });
        if (!state.steps.some(function (item) { return item.id === "cuda"; })) {
          state.steps.push(cudaStep(results[1]));
        }
        state.ready = !!(data && data.ready);
        state.blocking = (data && data.blocking) || [];
        state.platform = (data && data.platform) || "";
        state.firstRun = !!(data && (data.first_run !== undefined ? data.first_run : true));
        var ok = state.steps.filter(function (item) { return item.status === "ok"; }).length;
        state.note = ok + "/" + state.steps.length + " 就绪";
      })
      .catch(function (err) {
        state.error = "检测没跑起来：" + ((err && err.message) || "未知原因");
      })
      .then(function () {
        state.loading = false;
        paint();
        return state;
      });
  }

  function refresh() {
    return load();
  }

  /** 首屏调用：只有第一次来、且不是"已经看过了"才浮出来。 */
  function maybeShow(info) {
    var onboarded = !!(info && info.onboarded);
    if (onboarded) return Promise.resolve(false);
    open();
    return load().then(function () { return true; });
  }

  // ------------------------------------------------------------ 页面（也当独立路由）

  function render() {
    state.loading = true;
    var host = ui.h("div", { class: "onb-page" }, []);
    // 走页面时不需要遮罩层，直接把 panel 挂进来
    setTimeout(function () {
      refresh().then(function () {
        host.innerHTML = "";
        host.appendChild(panel());
      });
    }, 0);
    return host;
  }

  WB.router.define("onboard", {
    title: "首次检查",
    crumb: "运行环境检测",
    icon: "settings",
    nav: false, // 不进左栏：它是"第一次打开才出现"的东西，不是日常页面
    render: render,
    _internals: { state: state, load: load, refresh: refresh, done: done, open: open, close: close, runAction: runAction }
  });

  WB.onboard = {
    open: open,
    close: close,
    load: load,
    refresh: refresh,
    maybeShow: maybeShow,
    done: done
  };
})();
