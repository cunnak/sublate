/* ============================================================================
 * pages/newtask.js —— 新建任务（P1-01 解析 → P1-02 下载）
 *
 * 交互只做一件事：**先把"要下哪几集"摆清楚，再让用户按开始。**
 *
 * 为什么不做"粘贴即下载"：一个合集链接可能带 40 集、几十 GB。用户粘错了链接
 * （把收藏夹当单稿）、或者只想下其中 3 集，自动开跑就是浪费带宽和磁盘。
 * 所以中间一定有一步"你看，就是这些，要不要挑一下"。
 *
 * 状态刻意只放在这个模块里（不挂 WB.state）：离开页面再回来等于重新开始，
 * 避免"上次那个下载还在等我点开始吗"的疑问。
 * ========================================================================= */

(function () {
  "use strict";

  var WB = (window.WB = window.WB || {});
  var ui = WB.ui;

  var QUALITIES = [
    { value: "720P", text: "720P（省空间）" },
    { value: "1080P", text: "1080P（推荐，H.264）" },
    { value: "1080P+", text: "1080P 高码率" },
    { value: "4K", text: "4K（需大会员）" }
  ];

  var state = {
    url: "",
    quality: "1080P",
    resolution: null,
    picked: {},
    busy: false,
    error: "",

    // —— 处理模式（P2-01）——
    // modes / modules / roles 全部来自 task_mode.list 的载荷，不在前端抄第二份
    // MODULE_SPECS：抄一份就一定会两边漂（后端加个模块，前端静默看不见）。
    modeId: "",
    modes: [],
    modules: [],
    roles: [],
    styles: [],
    models: [],
    exportPresets: [],
    steps: [],
    editorOpen: false,
    modeDirty: false,
    modesLoading: false,
    // 待合并片段清单：只存 path + 展示名，真正的合并由后端做。
    mergeSegments: [],
    mergeTitle: "",
    mergeMode: "auto",
    mergePendingId: "",
    pendingMerges: [],
    mergePreflight: null,
    mergePreflightBusy: false,
    mergePreflightError: "",
    mergePreflightReqId: 0,
    outDir: ""
  };

  // render() 里建出来的宿主节点。页面没挂到 document 之前 getElementById 找不到，
  // 所以刷新区一律先认这里的引用，再退回 id。
  var refs = { modeField: null, modeEditor: null, mergeCard: null, resultBox: null, outDirInput: null, outDirReset: null };
  var preflightTimer = null;
  // 从任务中心「去确认合并」跳过来时带的待合并项 id；只在本次挂载内生效一次。
  var pendingFocusId = "";
  var pendingFocusDone = false;

  function render(ctx) {
    var routeParams = (ctx && ctx.params) || {};
    pendingFocusId = String(routeParams.focusPending || "");
    pendingFocusDone = false;
    var page = ui.h("section", { class: "page" });
    page.appendChild(
      ui.h("div", { class: "page__head" }, [
        ui.h("h2", { class: "page__title", text: "新建任务" }),
        ui.h("p", { class: "page__hint", text: "粘贴 B站 链接 → 解析 → 挑选要下载的集数" })
      ])
    );

    var input = ui.h("input", {
      class: "input",
      id: "newtask-url",
      placeholder: "BV / av / ep / ss / md 号、合集链接，或本地视频路径",
      autocomplete: "off",
      spellcheck: "false",
      value: state.url
    });
    input.addEventListener("input", function () {
      state.url = input.value;
    });
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter") resolve();
    });

    var quality = ui.h(
      "select",
      { class: "select", id: "newtask-quality" },
      QUALITIES.map(function (item) {
        return ui.h("option", { value: item.value, text: item.text, selected: item.value === state.quality ? "selected" : null });
      })
    );
    quality.addEventListener("change", function () {
      state.quality = quality.value;
    });

    // 处理模式是这块页面里唯一会长出子结构的地方：主行三件套 + 可折叠的编排面板。
    // 两个宿主都先建出来交给下面 refreshModeUI 填，避免 render 里写一大坨条件分支。
    var modeField = ui.h("div", { class: "field", id: "newtask-mode-field" });
    var modeEditor = ui.h("div", { class: "nt-mode-editor", id: "newtask-mode-editor" });

    var outDirInput = ui.h("input", {
      class: "input",
      id: "newtask-outdir",
      readonly: "readonly",
      value: state.outDir || "",
      title: state.outDir || "",
      placeholder: "留空沿用默认（导出跟随设置，合并落源目录 merge/）"
    });
    var outDirPickBtn = ui.h("button", {
      class: "btn",
      type: "button",
      id: "newtask-outdir-pick",
      text: "选择文件夹",
      onclick: function () {
        WB.rpc("fs.pick", { kind: "dir" }, { silent: true }).then(function (data) {
          var picked = String((data && data.path) || "").trim();
          if (!picked) return;
          state.outDir = picked;
          paintOutDir();
        }).catch(function (err) {
          ui.toast((err && err.message) || "选择文件夹失败", "error");
        });
      }
    });
    var outDirResetBtn = ui.h("button", {
      class: "btn btn--ghost",
      type: "button",
      id: "newtask-outdir-reset",
      text: "恢复默认",
      disabled: state.outDir ? null : "disabled",
      onclick: function () {
        state.outDir = "";
        paintOutDir();
      }
    });

    page.appendChild(
      ui.h("div", { class: "card" }, [
        ui.h("div", { class: "card__head" }, [ui.h("h3", { class: "card__title", text: "链接" })]),
        ui.h("div", { class: "card__body col", style: "gap:16px" }, [
          ui.h("div", { class: "field" }, [
            ui.h("label", { class: "field__label", for: "newtask-url", text: "视频 / 合集地址" }),
            ui.h("div", { class: "field__row" }, [
              input,
              ui.h("button", { class: "btn btn--primary", text: "解析", onclick: resolve }),
              ui.h("button", { class: "btn", text: "选本地文件", onclick: importLocal })
            ]),
            ui.h("span", {
              class: "field__help",
              text: "支持单稿、分P、番剧与合集。解析只读取信息，不会开始下载。"
            })
          ]),
          ui.h("div", { class: "grid-2" }, [
            ui.h("div", { class: "field" }, [
              ui.h("label", { class: "field__label", text: "画质" }),
              quality,
              ui.h("span", { class: "field__help", text: "1080P 默认锁 H.264：剪辑软件对 HEVC 支持参差。" })
            ]),
            modeField
          ]),
          ui.h("div", { class: "field", id: "newtask-outdir-field" }, [
            ui.h("label", { class: "field__label", for: "newtask-outdir", text: "输出文件夹" }),
            ui.h("div", { class: "field__row" }, [outDirInput, outDirPickBtn, outDirResetBtn]),
            ui.h("span", {
              class: "field__help",
              text: "仅作用于本次任务的合并成片与字幕/视频导出，不改变全局设置。"
            })
          ]),
          modeEditor
        ])
      ])
    );

    // 待合并片段清单：只有第 1 步是「合并片段」或后端真有 pending 时才长出来，
    // 所以先建宿主、由 paintMergeCard 决定里面有没有东西。
    var mergeCardHost = ui.h("div", { id: "newtask-merge-card" });
    page.appendChild(mergeCardHost);

    var resultBox = ui.h("div", { id: "newtask-result" });
    page.appendChild(resultBox);

    refs.modeField = modeField;
    refs.modeEditor = modeEditor;
    refs.mergeCard = mergeCardHost;
    refs.resultBox = resultBox;
    refs.outDirInput = outDirInput;
    refs.outDirReset = outDirResetBtn;

    paintResult(resultBox);
    refreshModeUI();
    loadModes();

    // P1-08：最近的下载批次。放这里而不是素材库，是因为"下载失败"这件事
    // 发生在新任务页——用户刚点完开始，回头就能看见哪一集挂了、怎么换后端重试。
    page.appendChild(recentCard());
    bindJobRefresh();
    return page;
  }

  function paintOutDir() {
    var inputEl = refs.outDirInput || document.getElementById("newtask-outdir");
    var resetEl = refs.outDirReset || document.getElementById("newtask-outdir-reset");
    if (inputEl) {
      inputEl.value = state.outDir || "";
      inputEl.title = state.outDir || "";
    }
    if (resetEl) {
      resetEl.disabled = !state.outDir;
    }
  }

  var eventUnsubs = [];

  function clearEventUnsubs() {
    eventUnsubs.forEach(function (off) {
      if (typeof off === "function") off();
    });
    eventUnsubs = [];
  }

  function bindJobRefresh() {
    clearEventUnsubs();
    if (!WB.events || typeof WB.events.on !== "function") return;
    eventUnsubs.push(WB.events.on("job.finished", function (ev) {
      var kind = String((ev && ((ev.job && ev.job.type) || ev.type)) || "");
      if (kind.indexOf("download") === 0) {
        loadRecent();
      }
    }));
    eventUnsubs.push(WB.events.on("task_mode.pending_merges", function (ev) {
      applyPending(ev);
      paintMergeCard();
    }));
    eventUnsubs.push(WB.events.on("task_mode.waiting_merge", function (ev) {
      if (ev && ev.pending) {
        applyPending({ items: [ev.pending] });
        paintMergeCard();
      }
    }));
  }

  function destroy() {
    if (preflightTimer) {
      clearTimeout(preflightTimer);
      preflightTimer = null;
    }
    clearEventUnsubs();
    state.outDir = "";
    state.mergePreflight = null;
    state.mergePreflightBusy = false;
    state.mergePreflightError = "";
    pendingFocusId = "";
    pendingFocusDone = false;
    refs.modeField = refs.modeEditor = refs.mergeCard = refs.resultBox = refs.outDirInput = refs.outDirReset = null;
  }

  // -------------------------------------------------------------- 处理模式（P2-01）

  // 模块目录 / 模式清单全部来自 task_mode.list 的载荷，前端不抄第二份 MODULE_SPECS。
  // 抄一份就一定会两边漂：后端加个模块，前端静默看不见。
  var modeError = "";

  var STEP_HINTS = {
    "merge.run": "先导入/确认待合成片段，合并成片作为下一步依据",
    "subtitle.split": "无词级时间戳按所选策略处理；切分后自动应用并保留回滚快照",
    "subtitle.optimize": "跑完自动应用落库并保留回滚快照",
    "clip.analyze": "依赖内容总结，自动结合总结大纲挑切片"
  };

  function moduleMeta(name) {
    var list = state.modules || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].module === name) return list[i];
    }
    return null;
  }

  function moduleLabel(name) {
    var meta = moduleMeta(name);
    return (meta && meta.label) || String(name || "");
  }

  function currentMode() {
    var list = state.modes || [];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].id || "") === String(state.modeId || "")) return list[i];
    }
    return null;
  }

  function cloneSteps(steps) {
    return (steps || []).map(function (step) {
      var params = {};
      var src = (step && step.params) || {};
      Object.keys(src).forEach(function (key) { params[key] = src[key]; });
      return { module: String((step && step.module) || ""), params: params };
    });
  }

  function defaultParams(name) {
    var meta = moduleMeta(name) || {};
    var params = meta.params || {};
    var out = {};
    Object.keys(params).forEach(function (key) {
      var spec = params[key] || {};
      out[key] = spec.default == null ? "" : spec.default;
    });
    return out;
  }

  function stepParam(step, key, spec) {
    var value = step && step.params ? step.params[key] : null;
    if (value == null) value = spec && spec.default != null ? spec.default : "";
    return String(value);
  }

  function applyModePayload(data, fallbackId) {
    data = data || {};
    if (Array.isArray(data.modes)) state.modes = data.modes;
    if (Array.isArray(data.modules)) state.modules = data.modules;
    if (Array.isArray(data.roles)) state.roles = data.roles;
    if (Array.isArray(data.styles)) state.styles = data.styles;
    if (Array.isArray(data.models)) state.models = data.models;
    if (Array.isArray(data.export_presets)) state.exportPresets = data.export_presets;
    var wanted = String(data.active_id || fallbackId || state.modeId || "");
    var mode = null;
    (state.modes || []).forEach(function (item) {
      if (!mode && String(item.id || "") === wanted) mode = item;
    });
    if (!mode) mode = state.modes[0] || null;
    state.modeId = mode ? String(mode.id || "") : "";
    state.steps = mode ? cloneSteps(mode.steps) : [];
    state.modeDirty = false;
    modeError = "";
  }

  function applyPending(data) {
    var items = (data && (data.items || data.pending)) || [];
    state.pendingMerges = items;
    if (!items.length) return;
    var target = null;
    if (pendingFocusId) {
      for (var i = 0; i < items.length; i++) {
        if (String((items[i] && items[i].id) || "") === pendingFocusId) {
          target = items[i];
          break;
        }
      }
    }
    if (!target) target = items[0] || {};
    var pid = String(target.id || "");
    if (!pid || pid === state.mergePendingId) return;
    state.mergePendingId = pid;
    state.mergeSegments = (target.segments || []).map(function (seg) {
      return { path: String(seg.path || ""), title: String(seg.title || seg.path || "") };
    }).filter(function (seg) { return seg.path; });
    state.mergeMode = target.mode ? String(target.mode) : "auto";
    if (target.out_dir && !state.outDir) {
      state.outDir = String(target.out_dir);
      paintOutDir();
    }
    if (state.mergeSegments.length >= 2) {
      refreshMergePreflight(true);
    } else {
      state.mergePreflight = null;
      state.mergePreflightBusy = false;
      state.mergePreflightError = "";
    }
  }

  function loadModes() {
    state.modesLoading = true;
    refreshModeUI();
    var listP = WB.rpc("task_mode.list", {}, { silent: true });
    var pendingP = WB.rpc("task_mode.pending_merges", {}, { silent: true }).catch(function () { return null; });
    return Promise.all([listP, pendingP]).then(function (out) {
      state.modesLoading = false;
      applyModePayload(out[0] || {});
      applyPending(out[1]);
      refreshModeUI();
      paintMergeCard();
    }).catch(function (err) {
      state.modesLoading = false;
      state.modes = [];
      state.modules = [];
      state.roles = [];
      state.styles = [];
      state.models = [];
      state.steps = [];
      modeError = (err && err.message) || "处理模式读取失败";
      refreshModeUI();
    });
  }

  function refreshModeUI() {
    paintModeField();
    paintModeEditor();
    paintMergeCard();
    paintResult();
  }

  function modeSummary() {
    if (!state.steps.length) return "仅获取源视频入库，不自动执行后续模块。";
    var parts = state.steps.map(function (step, index) {
      var label = moduleLabel(step.module);
      if (step.module === "merge.run") label += "（手动确认）";
      return (index + 1) + ". " + label;
    });
    return "执行顺序：" + parts.join(" → ");
  }

  function paintModeField() {
    var host = refs.modeField || document.getElementById("newtask-mode-field");
    if (!host) return;
    host.textContent = "";
    host.appendChild(ui.h("label", { class: "field__label", for: "newtask-mode-select", text: "处理模式" }));

    var row = ui.h("div", { class: "field__row" });
    var select = ui.h("select", { class: "select", id: "newtask-mode-select" });
    if (state.modesLoading) {
      select.appendChild(ui.h("option", { value: "", text: "正在读取处理模式…" }));
      select.disabled = true;
    } else if (!state.modes.length) {
      select.appendChild(ui.h("option", { value: "", text: modeError ? "处理模式读取失败" : "没有可用的处理模式" }));
      select.disabled = true;
    } else {
      state.modes.forEach(function (mode) {
        select.appendChild(ui.h("option", {
          value: String(mode.id || ""),
          text: String(mode.name || mode.id || "") + (mode.builtin ? "（内置）" : ""),
          selected: String(mode.id || "") === String(state.modeId || "") ? "selected" : null
        }));
      });
      select.addEventListener("change", function () { selectMode(select.value); });
    }
    row.appendChild(select);

    row.appendChild(ui.h("button", {
      class: "btn",
      type: "button",
      id: "newtask-mode-toggle",
      text: state.editorOpen ? "收起配置" : "配置模式",
      disabled: state.modes.length ? null : "disabled",
      onclick: function () {
        state.editorOpen = !state.editorOpen;
        refreshModeUI();
      }
    }));
    row.appendChild(ui.h("button", {
      class: "btn btn--ghost",
      type: "button",
      id: "newtask-mode-saveas",
      text: "另存为",
      disabled: state.steps.length ? null : "disabled",
      onclick: saveAsMode
    }));
    var mode = currentMode();
    row.appendChild(ui.h("button", {
      class: "btn btn--ghost",
      type: "button",
      id: "newtask-mode-delete",
      text: "删除",
      disabled: mode && !mode.builtin ? null : "disabled",
      onclick: deleteMode
    }));
    host.appendChild(row);
    host.appendChild(ui.h("span", { class: "field__help", id: "newtask-mode-summary", text: modeSummary() }));
    if (modeError) {
      host.appendChild(ui.h("span", {
        class: "field__help",
        text: modeError + "（点此重试）",
        style: "cursor:pointer",
        onclick: loadModes
      }));
    }
  }

  function paintModeEditor() {
    var host = refs.modeEditor || document.getElementById("newtask-mode-editor");
    if (!host) return;
    host.textContent = "";
    if (!state.editorOpen) return;

    var upper = ui.h("div", { class: "nt-mode__steps" });
    upper.appendChild(ui.h("strong", { text: "已启用模块（按自上而下顺序执行）" }));
    upper.appendChild(ui.h("span", { class: "field__help", text: "切片候选依赖内容总结；字幕/总结模块依赖语音转录" }));
    if (!state.steps.length) {
      upper.appendChild(ui.h("p", { class: "field__help", text: "当前未启用后续模块（仅下载或导入源视频）。可从下方点击添加模块。" }));
    }
    state.steps.forEach(function (step, index) {
      var meta = moduleMeta(step.module) || {};
      var control = ui.h("span", { class: "styles__card-control row" });
      var params = meta.params || {};
      Object.keys(params).forEach(function (key) {
        var spec = params[key] || {};
        if (spec.tier === "advanced") return;
        var kind = String(spec.kind || "");
        // 数字 / 文本 / 音频文件路径：模块目录里只给 kind 与范围，不抄第二份控件表。
        if (kind === "number" || kind === "range" || kind === "text" || kind === "file_audio") {
          var input = ui.h("input", {
            class: "input",
            type: kind === "number" || kind === "range" ? "number" : "text",
            value: stepParam(step, key, spec),
            placeholder: String(spec.placeholder || spec.label || "")
          });
          if (spec.min != null) input.min = String(spec.min);
          if (spec.max != null) input.max = String(spec.max);
          if (spec.step != null) input.step = String(spec.step);
          input.addEventListener("change", function () {
            step.params = step.params || {};
            var raw = String(input.value || "").trim();
            if (kind === "number" || kind === "range") {
              var num = raw === "" ? NaN : Number(raw);
              step.params[key] = raw === "" || isNaN(num) ? "" : num;
            } else {
              // text / file_audio：路径与标题原样存字符串，不能过 Number。
              step.params[key] = raw;
            }
            state.modeDirty = true;
          });
          control.appendChild(input);
          return;
        }
        var sel = ui.h("select", { class: "select" });
        // 角色型参数的真源是 task_mode.list 的 roles（后端 rolesPayload），
        // 模块目录里只给 kind:"role" 不给 options —— 照 spec.options 渲染会得到一个空下拉。
        var options = spec.options || [];
        // 智能断句的「无词级时间戳时」是三态：空值跟随设置、skip 跳过、estimate 估算。
        // 页面用更短的说法，值仍是后端 allow_no_words 的值，不做第二份模块目录。
        if (step.module === "subtitle.split" && key === "allow_no_words") {
          if (!options.length) {
            options = [
              { value: "", label: "跟随设置" },
              { value: "skip", label: "跳过" },
              { value: "estimate", label: "按字数估算" }
            ];
          } else {
            options = options.map(function (pair) {
              var val = String(pair.value || "");
              var label = val === "estimate" ? "按字数估算" : (val === "skip" ? "跳过" : "跟随设置");
              return { value: val, label: label };
            });
          }
        }
        if (spec.kind === "role") {
          options = [{ value: "", label: "角色：跟随设置默认" }].concat((state.roles || []).map(function (role) {
            return { value: String(role.key || ""), label: String(role.name || role.key || "") };
          }));
        } else if (spec.kind === "style") {
          options = [{ value: "", label: "样式：跟随默认" }].concat((state.styles || []).map(function (style) {
            return { value: String(style.id || ""), label: String(style.name || style.id || "") };
          }));
        } else if (spec.kind === "model") {
          options = [{ value: "", label: "模型：跟随默认" }].concat((state.models || []).map(function (model) {
            return { value: String(model.id || ""), label: String(model.label || model.id || "") };
          }));
        } else if (spec.kind === "export_preset") {
          options = [{ value: "", label: "导出规格：跟随步骤参数" }].concat((state.exportPresets || []).map(function (preset) {
            return { value: String(preset.id || ""), label: String(preset.name || preset.id || "") };
          }));
        } else if (spec.kind === "bool") {
          options = [
            { value: "false", label: "否" },
            { value: "true", label: "是" }
          ];
        }
        if (!options.length) return;
        options.forEach(function (opt) {
          var value = String(opt.value == null ? "" : opt.value);
          sel.appendChild(ui.h("option", {
            value: value,
            text: String(opt.label || opt.value || ""),
            selected: value === stepParam(step, key, spec) ? "selected" : null
          }));
        });
        sel.addEventListener("change", function () {
          step.params = step.params || {};
          step.params[key] = spec.kind === "bool" ? (sel.value === "true") : sel.value;
          state.modeDirty = true;
          if (step.module === "merge.run" && key === "mode") {
            state.mergeMode = sel.value;
            paintMergeCard();
          }
        });
        control.appendChild(sel);
      });
      control.appendChild(ui.h("button", {
        class: "btn btn--ghost nt-step__up",
        type: "button",
        text: "上移",
        disabled: canMoveStep(state.steps, index, -1) ? null : "disabled",
        onclick: function () { moveStep(index, -1); }
      }));
      control.appendChild(ui.h("button", {
        class: "btn btn--ghost nt-step__down",
        type: "button",
        text: "下移",
        disabled: canMoveStep(state.steps, index, 1) ? null : "disabled",
        onclick: function () { moveStep(index, 1); }
      }));
      control.appendChild(ui.h("button", {
        class: "btn btn--ghost nt-step__remove",
        type: "button",
        text: "移除",
        onclick: function () { removeStep(index); }
      }));

      var card = ui.h("div", { class: "styles__card nt-mode__step" }, [
        ui.h("span", { class: "styles__card-text" }, [
          ui.h("span", {
            class: "styles__card-title",
            text: (index + 1) + ". " + moduleLabel(step.module) + (step.module === "merge.run" ? "（手动确认节点）" : "")
          }),
          ui.h("span", { class: "styles__card-hint", text: STEP_HINTS[step.module] || "" })
        ]),
        control
      ]);
      card.setAttribute("data-step-module", step.module);
      upper.appendChild(card);
    });
    host.appendChild(upper);

    var pool = ui.h("div", { class: "nt-mode__pool" });
    pool.appendChild(ui.h("strong", { text: "点击添加模块" }));
    (state.modules || []).forEach(function (item) {
      var name = String(item.module || "");
      var used = state.steps.some(function (step) { return step.module === name; });
      if (used) return;
      pool.appendChild(ui.h("button", {
        class: "btn btn--ghost nt-pool__add",
        type: "button",
        "data-add-module": name,
        text: "+ " + moduleLabel(name),
        onclick: function () { addModule(name); }
      }));
    });
    host.appendChild(pool);

    var foot = ui.h("div", { class: "nt-mode__foot row" });
    var mode = currentMode();
    if (mode && !mode.builtin) {
      foot.appendChild(ui.h("button", {
        class: "btn btn--primary",
        type: "button",
        id: "newtask-mode-save",
        text: "保存当前模式",
        onclick: function () { saveMode(state.modeId, mode.name || ""); }
      }));
      foot.appendChild(ui.h("button", {
        class: "btn",
        type: "button",
        id: "newtask-mode-rename",
        text: "重命名",
        onclick: renameMode
      }));
    }
    foot.appendChild(ui.h("button", {
      class: "btn",
      type: "button",
      id: "newtask-mode-saveas-inline",
      text: "另存为新模式",
      disabled: state.steps.length ? null : "disabled",
      onclick: saveAsMode
    }));
    foot.appendChild(ui.h("button", {
      class: "btn btn--ghost",
      type: "button",
      id: "newtask-mode-reset",
      text: "恢复当前模式默认",
      disabled: mode ? null : "disabled",
      onclick: resetMode
    }));
    if (state.modeDirty) foot.appendChild(ui.h("span", { class: "field__help", text: "有未保存的改动" }));
    host.appendChild(foot);
  }

  // 与后端 validate_steps 的硬依赖同一份口径（只挡一步相邻交换，必要时靠上/下移多次）。
  function canMoveStep(steps, idx, dir) {
    if (!steps || idx < 0 || idx >= steps.length) return false;
    var target = idx + dir;
    if (target < 0 || target >= steps.length) return false;
    var moving = steps[idx] || {};
    var other = steps[target] || {};
    var movingMeta = moduleMeta(moving.module) || {};
    var otherMeta = moduleMeta(other.module) || {};
    if (dir < 0) {
      // 上移：正在移动的模块不能依赖被越过的模块
      return (movingMeta.requires || []).indexOf(other.module) < 0;
    }
    // 下移：被越过的模块不能依赖正在移动的模块
    return (otherMeta.requires || []).indexOf(moving.module) < 0;
  }

  function moveStep(index, dir) {
    var target = index + dir;
    if (!canMoveStep(state.steps, index, dir)) return;
    var steps = state.steps.slice();
    var tmp = steps[index];
    steps[index] = steps[target];
    steps[target] = tmp;
    state.steps = steps;
    state.modeDirty = true;
    refreshModeUI();
  }

  function anchorIndex(steps) {
    var at = 0;
    (steps || []).forEach(function (step, index) {
      if (step.module === "merge.run") at = index + 1;
    });
    return at;
  }

  function missingRequires(steps, name) {
    var out = [];
    function walk(mod) {
      var meta = moduleMeta(mod) || {};
      (meta.requires || []).forEach(function (dep) {
        walk(dep);
        var present = (steps || []).some(function (step) { return step.module === dep; });
        if (!present && out.indexOf(dep) < 0) out.push(dep);
      });
    }
    walk(name);
    return out;
  }

  function addModule(name) {
    if (!name) return;
    if (state.steps.some(function (step) { return step.module === name; })) return;
    var steps = cloneSteps(state.steps);
    var added = [];
    if (name === "merge.run") {
      steps.unshift({ module: "merge.run", params: { mode: state.mergeMode || "auto" } });
    } else {
      var insertAt = anchorIndex(steps);
      missingRequires(steps, name).forEach(function (dep) {
        steps.splice(insertAt, 0, { module: dep, params: defaultParams(dep) });
        insertAt += 1;
        added.push(dep);
      });
      steps.push({ module: name, params: defaultParams(name) });
    }
    state.steps = steps;
    state.modeDirty = true;
    refreshModeUI();
    if (added.length) {
      ui.toast("已自动补齐前置模块：" + added.map(function (dep) { return moduleLabel(dep); }).join(" → "), "info");
    }
  }

  function removeStep(index) {
    var removed = state.steps[index];
    if (!removed) return;
    var gone = [removed.module];
    var keep = state.steps.filter(function (_, i) { return i !== index; });
    var changed = true;
    while (changed) {
      changed = false;
      keep = keep.filter(function (step) {
        var meta = moduleMeta(step.module) || {};
        var missing = (meta.requires || []).filter(function (dep) { return gone.indexOf(dep) >= 0; });
        if (!missing.length) return true;
        gone.push(step.module);
        changed = true;
        return false;
      });
    }
    state.steps = keep;
    state.modeDirty = true;
    refreshModeUI();
    if (gone.length > 1) {
      ui.toast("已同步移除依赖它的下游模块：" + gone.slice(1).map(function (name) { return moduleLabel(name); }).join("、"), "info");
    }
  }

  function selectMode(id) {
    var wanted = String(id || "");
    state.modeId = wanted;
    return WB.rpc("task_mode.select", { mode_id: wanted }, { silent: true })
      .then(function (data) { applyModePayload(data || {}, wanted); refreshModeUI(); })
      .catch(function (err) {
        ui.toast((err && err.message) || "切换处理模式失败", "error");
        refreshModeUI();
      });
  }

  function saveMode(id, name) {
    return WB.rpc("task_mode.save", {
      id: String(id || ""),
      name: String(name || ""),
      steps: cloneSteps(state.steps)
    }, { silent: true }).then(function (data) {
      applyModePayload(data || {});
      refreshModeUI();
      var saved = (data && data.mode) || null;
      ui.toast("已保存处理模式：" + ((saved && saved.name) || name || ""), "success");
      return data;
    }).catch(function (err) {
      ui.toast((err && err.message) || "保存处理模式失败", "error");
      return null;
    });
  }

  function saveAsMode() {
    if (!state.steps.length) return;
    var mode = currentMode();
    ui.prompt({
      title: "另存为处理模式",
      label: "模式名称",
      value: (mode && mode.name) || "",
      placeholder: "例如：我的口播精修流程",
      confirmText: "保存"
    }).then(function (name) {
      if (name === null) return null;
      return saveMode("", name);
    });
  }

  function renameMode() {
    var mode = currentMode();
    if (!mode) return;
    ui.prompt({
      title: "重命名处理模式",
      label: "新名称",
      value: mode.name || "",
      confirmText: "保存"
    }).then(function (name) {
      if (name === null) return null;
      return saveMode(mode.id, name);
    });
  }

  function deleteMode() {
    var mode = currentMode();
    if (!mode || mode.builtin) return;
    ui.confirm("删除处理模式", "删除「" + (mode.name || mode.id) + "」？已提交的任务不受影响，但之后不能再选它。", {
      confirmText: "删除",
      danger: true
    }).then(function (yes) {
      if (!yes) return null;
      return WB.rpc("task_mode.delete", { id: mode.id }, { silent: true }).then(function (data) {
        applyModePayload(data || {});
        refreshModeUI();
        ui.toast("已删除处理模式：" + (mode.name || mode.id), "success");
      }).catch(function (err) {
        ui.toast((err && err.message) || "删除处理模式失败", "error");
      });
    });
  }

  function resetMode() {
    var mode = currentMode();
    if (!mode) return;
    state.steps = cloneSteps(mode.steps);
    state.modeDirty = false;
    refreshModeUI();
    ui.toast("已恢复「" + (mode.name || "") + "」的默认步骤", "info");
  }

  // ---------------------------------------------------------- 待合并片段清单

  function basename(path) {
    var text = String(path || "");
    var parts = text.split(/[\\/]/);
    return parts[parts.length - 1] || text;
  }

  function addMergePaths(paths) {
    var added = 0;
    (paths || []).forEach(function (path) {
      var clean = String(path || "").trim();
      if (!clean) return;
      var exists = state.mergeSegments.some(function (seg) { return seg.path === clean; });
      if (exists) return;
      state.mergeSegments.push({ path: clean, title: basename(clean) });
      added += 1;
    });
    return added;
  }

  function moveSegment(index, dir) {
    var target = index + dir;
    if (target < 0 || target >= state.mergeSegments.length) return;
    var segs = state.mergeSegments.slice();
    var tmp = segs[index];
    segs[index] = segs[target];
    segs[target] = tmp;
    state.mergeSegments = segs;
    refreshMergePreflight();
  }

  function refreshMergePreflight(immediate) {
    if (preflightTimer) {
      clearTimeout(preflightTimer);
      preflightTimer = null;
    }
    var reqId = ++state.mergePreflightReqId;
    if (state.mergeSegments.length < 2) {
      state.mergePreflight = null;
      state.mergePreflightBusy = false;
      state.mergePreflightError = "";
      paintMergeCard();
      return;
    }
    state.mergePreflightBusy = true;
    state.mergePreflightError = "";
    paintMergeCard();
    var paths = state.mergeSegments.map(function (seg) { return seg.path; });
    var run = function () {
      preflightTimer = null;
      WB.rpc("merge.preflight", { paths: paths }, { silent: true }).then(function (data) {
        if (reqId !== state.mergePreflightReqId) return;
        state.mergePreflightBusy = false;
        state.mergePreflightError = "";
        state.mergePreflight = data || null;
        paintMergeCard();
      }).catch(function (err) {
        if (reqId !== state.mergePreflightReqId) return;
        state.mergePreflightBusy = false;
        state.mergePreflight = null;
        state.mergePreflightError = (err && err.message) || "预检失败";
        paintMergeCard();
      });
    };
    if (immediate) {
      run();
    } else {
      preflightTimer = setTimeout(run, 200);
    }
  }

  function evaluateMergePreflight() {
    if (state.mergeSegments.length < 2) {
      return { node: null, blocked: true };
    }
    if (state.mergePreflightBusy) {
      return {
        node: ui.h("div", { class: "nt-merge__preflight", id: "newtask-merge-preflight", text: "正在检测片段规格…" }),
        blocked: false
      };
    }
    if (state.mergePreflightError) {
      return {
        node: ui.h("div", {
          class: "nt-merge__preflight nt-merge__preflight--warn",
          id: "newtask-merge-preflight",
          text: state.mergePreflightError
        }),
        blocked: false
      };
    }
    var pf = state.mergePreflight;
    if (!pf) {
      return { node: null, blocked: false };
    }
    var missingLen = (pf.missing && pf.missing.length) || 0;
    var brokenLen = (pf.broken && pf.broken.length) || 0;
    var badCount = missingLen + brokenLen;
    if (badCount > 0) {
      return {
        node: ui.h("div", {
          class: "nt-merge__preflight nt-merge__preflight--warn",
          id: "newtask-merge-preflight",
          text: "有 " + badCount + " 个文件缺失或读不出视频流，请先移出列表"
        }),
        blocked: true
      };
    }
    var mode = state.mergeMode || "auto";
    var diffText = (pf.differences || []).map(function (d) { return d.label; }).join("、");
    var modeForEst = mode === "auto" ? (pf.can_quick ? "quick" : "precise") : mode;
    var est = pf.estimate && (modeForEst === "quick" ? pf.estimate.quick : pf.estimate.precise);
    var estText = est ? ("，预计 " + est.size_text + " · " + est.seconds_text) : "";
    if (mode === "auto") {
      return {
        node: ui.h("div", {
          class: "nt-merge__preflight",
          id: "newtask-merge-preflight",
          text: pf.can_quick
            ? ("参数一致，将自动快速拼接" + estText)
            : ("规格不一致（" + (diffText || "参数不同") + "），将自动精确重编码" + estText)
        }),
        blocked: false
      };
    }
    if (mode === "quick") {
      if (pf.can_quick) {
        return {
          node: ui.h("div", {
            class: "nt-merge__preflight",
            id: "newtask-merge-preflight",
            text: "参数一致，将快速拼接" + estText
          }),
          blocked: false
        };
      }
      return {
        node: ui.h("div", {
          class: "nt-merge__preflight nt-merge__preflight--warn",
          id: "newtask-merge-preflight",
          text: "规格不一致（" + (diffText || "参数不同") + "），无法快速拼接，请改选「自动识别」或「精确重编码」"
        }),
        blocked: true
      };
    }
    return {
      node: ui.h("div", {
        class: "nt-merge__preflight",
        id: "newtask-merge-preflight",
        text: "将强制精确重编码" + estText
      }),
      blocked: false
    };
  }

  function paintMergeCard() {
    var host = refs.mergeCard || document.getElementById("newtask-merge-card");
    if (!host) return;
    // 预检结果回来会重画整张卡；先把"正亮着"的状态记下来，重画后再补回去，
    // 否则从任务中心跳过来时那一下描边会被第二次 paint 吃掉。
    var keepFocus = !!(pendingFocusId && host.querySelector(".card.nt-merge__focus"));
    host.textContent = "";
    var step1 = state.steps[0];
    var isMerge = !!(step1 && step1.module === "merge.run");
    if (!isMerge && !state.pendingMerges.length) return;
    if (isMerge && step1.params && step1.params.mode) state.mergeMode = String(step1.params.mode);

    var head = ui.h("div", { class: "card__head" }, [
      ui.h("h3", { class: "card__title", text: "待合并片段清单（手动确认后合并，成片作为下一步执行依据）" }),
      ui.h("span", { class: "pill", text: "已选 " + state.mergeSegments.length + " 段" })
    ]);

    var titleInput = ui.h("input", {
      class: "input",
      id: "newtask-merge-title",
      placeholder: "合并后的新项目标题（可选，留空自动生成）",
      value: state.mergeTitle || ""
    });
    titleInput.addEventListener("input", function () { state.mergeTitle = titleInput.value; });

    var curMode = state.mergeMode || "auto";
    var modeSel = ui.h("select", { class: "select", id: "newtask-merge-mode" }, [
      { value: "auto", text: "自动识别" },
      { value: "quick", text: "快速拼接" },
      { value: "precise", text: "精确重编码" }
    ].map(function (opt) {
      return ui.h("option", { value: opt.value, text: opt.text, selected: curMode === opt.value ? "selected" : null });
    }));

    var tools = ui.h("div", { class: "row", style: "gap:8px;align-items:center" }, [
      ui.h("button", {
        class: "btn",
        type: "button",
        id: "newtask-merge-add-local",
        text: "添加本地片段",
        onclick: function () {
          WB.rpc("fs.pick", { kind: "files" }, { silent: true }).then(function (data) {
            var picked = (data && data.path) || "";
            if (!picked) return;
            var count = addMergePaths(String(picked).split("|"));
            if (count) {
              refreshMergePreflight();
              ui.toast("已加入待合并片段：" + count + " 段", "info");
            } else {
              paintMergeCard();
            }
          }).catch(function (err) {
            ui.toast((err && err.message) || "选择文件失败", "error");
          });
        }
      }),
      titleInput,
      modeSel
    ]);

    var pfItems = (state.mergePreflight && state.mergePreflight.items) || [];
    var list = ui.h("div", { class: "nt-merge__list" });
    state.mergeSegments.forEach(function (seg, index) {
      var pfItem = pfItems[index];
      var nameChildren = [ui.h("span", { class: "truncate", text: seg.title || seg.path, title: seg.path })];
      if (pfItem && pfItem.ok === false) {
        nameChildren.push(ui.h("span", { class: "pill pill--warn", text: pfItem.error || "不可用" }));
      }
      list.appendChild(ui.h("div", { class: "nt-merge__row" }, [
        ui.h("span", { class: "nt-merge__no", text: String(index + 1) }),
        ui.h("div", { class: "nt-merge__name" }, nameChildren),
        ui.h("button", { class: "btn btn--ghost", type: "button", text: "上移", disabled: index ? null : "disabled", onclick: function () { moveSegment(index, -1); } }),
        ui.h("button", { class: "btn btn--ghost", type: "button", text: "下移", disabled: index < state.mergeSegments.length - 1 ? null : "disabled", onclick: function () { moveSegment(index, 1); } }),
        ui.h("button", { class: "btn btn--ghost", type: "button", text: "移除", onclick: function () {
          state.mergeSegments.splice(index, 1);
          refreshMergePreflight();
        } })
      ]));
    });
    if (!state.mergeSegments.length) {
      list.appendChild(ui.h("p", { class: "field__help", text: "还没有片段。点「添加本地片段」挑几段视频，或在上面导入/下载后回到这里确认。" }));
    }

    var pfState = evaluateMergePreflight();
    var pfNode = pfState.node;
    var confirmBtn = ui.h("button", {
      class: "btn btn--primary",
      type: "button",
      id: "newtask-merge-confirm",
      text: "开始合并并执行后续任务（" + state.mergeSegments.length + " 段）",
      disabled: (state.mergeSegments.length >= 2 && !pfState.blocked) ? null : "disabled",
      onclick: confirmMerge
    });
    var confirmRow = ui.h("div", { class: "row" }, [confirmBtn]);

    modeSel.addEventListener("change", function () {
      state.mergeMode = modeSel.value;
      if (isMerge) {
        step1.params = step1.params || {};
        step1.params.mode = modeSel.value;
        state.modeDirty = true;
        paintModeEditor();
      }
      var nextState = evaluateMergePreflight();
      var oldPf = pfNode || document.getElementById("newtask-merge-preflight");
      if (oldPf && oldPf.parentNode) {
        if (nextState.node) {
          oldPf.parentNode.replaceChild(nextState.node, oldPf);
          pfNode = nextState.node;
        } else {
          oldPf.parentNode.removeChild(oldPf);
          pfNode = null;
        }
      } else if (nextState.node && confirmRow && confirmRow.parentNode) {
        confirmRow.parentNode.insertBefore(nextState.node, confirmRow);
        pfNode = nextState.node;
      }
      confirmBtn.disabled = state.mergeSegments.length < 2 || nextState.blocked;
    });

    var bodyChildren = [tools, list];
    if (pfNode) bodyChildren.push(pfNode);
    bodyChildren.push(confirmRow);

    host.appendChild(ui.h("div", { class: "card" }, [
      head,
      ui.h("div", { class: "card__body col", style: "gap:12px" }, bodyChildren)
    ]));
    if (pendingFocusId && (!pendingFocusDone || keepFocus)) {
      pendingFocusDone = true;
      focusMergeCard(pendingFocusId);
    }
  }

  // 任务中心「去确认合并」的落点：滚到待合并卡片并聚焦，短暂描边提示。
  // 只认已渲染的卡片；没渲染就不抢动作，等下一次 paintMergeCard 再试。
  function focusMergeCard(pendingId) {
    var host = refs.mergeCard || document.getElementById("newtask-merge-card");
    if (!host) return false;
    var card = host.querySelector(".card");
    if (!card) return false;
    try {
      card.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (_err) {
      try { card.scrollIntoView(); } catch (_err2) { /* 老 WebView 不支持就只聚焦 */ }
    }
    card.setAttribute("tabindex", "-1");
    try {
      card.focus({ preventScroll: true });
    } catch (_err3) {
      try { card.focus(); } catch (_err4) { /* 容器不可聚焦时保留高亮提示 */ }
    }
    card.classList.add("nt-merge__focus");
    setTimeout(function () {
      card.classList.remove("nt-merge__focus");
    }, 1600);
    if (pendingId) card.setAttribute("data-focus-pending", String(pendingId));
    return true;
  }

  function confirmMerge() {
    if (state.mergeSegments.length < 2) return;
    var mergeIdx = -1;
    for (var si = 0; si < state.steps.length; si++) {
      if (state.steps[si] && state.steps[si].module === "merge.run") {
        mergeIdx = si;
        break;
      }
    }
    var post = mergeIdx >= 0 ? state.steps.slice(mergeIdx + 1) : [];
    var payload = {
      pending_id: state.mergePendingId || "",
      paths: state.mergeSegments.map(function (seg) { return seg.path; }),
      mode: state.mergeMode || "auto",
      title: state.mergeTitle || ""
    };
    if (!state.mergePendingId || post.length) {
      payload.post_steps = cloneSteps(post);
    }
    if (state.outDir) {
      payload.out_dir = state.outDir;
    }
    WB.rpc("task_mode.confirm_merge", payload, { silent: true }).then(function (data) {
      var jobId = (data && data.job && data.job.id) || "";
      if (preflightTimer) {
        clearTimeout(preflightTimer);
        preflightTimer = null;
      }
      state.mergePreflightReqId += 1;
      state.mergeSegments = [];
      state.mergeTitle = "";
      state.mergePendingId = "";
      state.pendingMerges = [];
      state.mergePreflight = null;
      state.mergePreflightBusy = false;
      state.mergePreflightError = "";
      paintMergeCard();
      ui.toast("已开始合并" + (jobId ? "：" + jobId : "") + "，完成后会自动执行后续模块", "success");
    }).catch(function (err) {
      ui.toast((err && err.message) || "合并启动失败", "error");
    });
  }

  // -------------------------------------------------------------- 最近下载（P1-08）

  var recent = { rows: [], backends: null, loading: false, busy: "" };

  function loadRecent() {
    recent.loading = true;
    var jobsP = WB.rpc("job.list", {}, { silent: true }).catch(function () { return []; });
    var backP = recent.backends
      ? Promise.resolve(recent.backends)
      : WB.rpc("download.backends", {}, { silent: true }).catch(function () { return null; });
    return Promise.all([jobsP, backP]).then(function (out) {
      var jobs = out[0] || [];
      recent.backends = out[1] || recent.backends;
      recent.rows = jobs
        .filter(function (job) { return String(job.type || "") === "download.batch"; })
        .slice(0, 4);
      recent.loading = false;
      paintRecent();
    });
  }

  function failedOf(job) {
    var result = job && job.result;
    if (typeof result === "string") {
      try {
        result = JSON.parse(result);
      } catch (e) {
        result = null;
      }
    }
    if (!result || !Array.isArray(result.items)) return [];
    return result.items.filter(function (row) {
      return row && row.status && row.status !== "succeeded";
    });
  }

  function retryWith(job, backend) {
    recent.busy = String(job.id || "");
    paintRecent();
    WB.rpc("download.retry_failed", { id: job.id, backend: backend || "" }, { silent: true })
      .then(function (data) {
        var started = (data && data.job) || {};
        ui.toast(
          (backend === "bbdown" ? "已用 BBDown 重新提交失败项" : "已重新提交失败项") +
            (started.id ? "（" + started.id + "）" : ""),
          "success"
        );
        return loadRecent();
      })
      .catch(function (err) {
        ui.toast((err && err.message) || "重试失败", "error");
        recent.busy = "";
        paintRecent();
      });
  }

  function paintRecent() {
    var host = document.getElementById("newtask-recent");
    if (!host) return;
    host.textContent = "";
    var bbdownReady = !!(recent.backends && recent.backends.bbdown && recent.backends.bbdown.found);

    if (recent.loading) {
      host.appendChild(ui.h("p", { class: "muted", text: "读取中…" }));
      return;
    }
    if (!recent.rows.length) {
      host.appendChild(ui.h("p", { class: "muted", text: "还没有下载记录。提交一次下载后这里会显示每一批的结果。" }));
      return;
    }

    recent.rows.forEach(function (job) {
      var failed = failedOf(job);
      var status = String(job.status || "");
      var busy = recent.busy === String(job.id || "");
      // 批次标题来自后端 _decorate_jobs 的 target_title；拿不到就退回批次 id，
      // 至少比只显示一串 UUID 好认。
      var batchTitle = String(job.target_title || "").trim() || String(job.id || "");
      var actions = [];
      if (failed.length) {
        actions.push(
          ui.h("button", {
            class: "btn btn--ghost nt-recent__retry",
            type: "button",
            text: "重试失败项（" + failed.length + "）",
            disabled: busy ? "disabled" : null,
            onclick: function () { retryWith(job, ""); }
          })
        );
        if (bbdownReady) {
          actions.push(
            ui.h("button", {
              class: "btn nt-recent__bbdown",
              type: "button",
              text: "用 BBDown 重试",
              disabled: busy ? "disabled" : null,
              onclick: function () { retryWith(job, "bbdown"); }
            })
          );
        }
      }

      host.appendChild(
        ui.h("div", { class: "nt-recent__row" }, [
          ui.h("div", { class: "col", style: "gap:4px" }, [
            ui.h("div", { class: "row", style: "gap:8px;align-items:center" }, [
              ui.h("span", {
                class: "nt-recent__id truncate",
                text: batchTitle,
                title: job.id ? (batchTitle + " (" + job.id + ")") : batchTitle
              }),
              ui.h("span", {
                class: "pill" + (status === "failed" ? " pill--danger" : ""),
                text: { queued: "排队中", running: "进行中", succeeded: "已完成", failed: "有失败项", canceled: "已取消" }[status] || status
              })
            ]),
            ui.h("p", {
              class: "muted truncate",
              text: failed.length
                ? "失败 " + failed.length + " 集：" + failed.slice(0, 2).map(function (row) { return row.title || row.bvid || ""; }).join("、")
                : "批次完整结束"
            })
          ]),
          ui.h("div", { class: "row", style: "gap:8px" }, actions)
        ])
      );
    });

    if (recent.rows.some(function (job) { return failedOf(job).length > 0; }) && !bbdownReady) {
      host.appendChild(
        ui.h("p", {
          class: "field__help",
          text: "有失败项，但没检测到 BBDown。放一个 BBDown.exe 进 tools/ 目录后点「刷新」，这里会多出「用 BBDown 重试」。"
        })
      );
    }
  }

  function recentCard() {
    var host = ui.h("div", { id: "newtask-recent", class: "col", style: "gap:10px" });
    loadRecent();
    return ui.h("div", { class: "card" }, [
      ui.h("div", { class: "card__head" }, [
        ui.h("h3", { class: "card__title", text: "最近下载" }),
        ui.h("button", { class: "btn btn--ghost", type: "button", text: "刷新", onclick: loadRecent })
      ]),
      ui.h("div", { class: "card__body col", style: "gap:10px" }, [
        host,
        ui.h("span", {
          class: "field__help",
          text: "yt-dlp 失败时，若本机装了 BBDown，可以直接换后端重试失败的那几集；不会自动切换。"
        })
      ])
    ]);
  }


  // ------------------------------------------------------------------ 解析

  function resolve() {
    var url = String(state.url || "").trim();
    if (!url) {
      ui.toast("先粘贴一个链接", "warning");
      return;
    }
    state.busy = true;
    state.error = "";
    paintResult();
    WB.rpc("download.resolve", { url: url }, { silent: true })
      .then(function (data) {
        state.busy = false;
        state.resolution = data || null;
        state.picked = {};
        (data.items || []).forEach(function (item, index) {
          state.picked[keyOf(item, index)] = true; // 默认全选：绝大多数人就是要全部
        });
        paintResult();
      })
      .catch(function (err) {
        state.busy = false;
        state.resolution = null;
        state.error = (err && err.message) || "解析失败";
        paintResult();
      });
  }

  function keyOf(item, index) {
    return (item.bvid || "") + "#" + String(item.cid || item.page || index);
  }

  function paintResult(box) {
    var host = box || document.getElementById("newtask-result");
    if (!host) return;
    host.textContent = "";

    if (state.busy) {
      // 与其他页同一块 loading：转圈 + 一句机制文案，不再是"正在解析…"的纯文本。
      host.appendChild(ui.loading("正在解析这个链接…"));
      return;
    }
    if (state.error) {
      // 重试按钮走 ui.errorBlock 的统一出口，与素材库、合并页一致。
      host.appendChild(
        ui.errorBlock({ title: "解析不出来", message: state.error, onRetry: resolve })
      );
      return;
    }
    if (!state.resolution) {
      host.appendChild(
        ui.empty("还没有解析结果", "粘一个链接点「解析」，这里会列出封面、UP、时长与每一集。")
      );
      return;
    }

    var res = state.resolution;
    var items = res.items || [];
    var keys = items.map(keyOf);
    var chosen = keys.filter(function (key) { return state.picked[key]; });

    var coverBox = ui.h("div", { class: "thumb thumb--empty", html: ui.svg("film") });
    if (res.cover) {
      // 远程地址仍可能加载失败（断网、图床抽风、UP 换了封面后旧地址失效）。
      // 没有这个兜底，界面就留一个破图图标——那是本次 bug 被发现的直接原因。
      var coverImg = ui.h("img", { class: "thumb__img", alt: "", src: res.cover, referrerpolicy: "no-referrer" });
      coverImg.addEventListener("error", function () {
        coverBox.className = "thumb thumb--empty";
        coverBox.innerHTML = ui.svg("film");
      });
      coverBox = ui.h("div", { class: "thumb" }, [coverImg]);
    }

    var head = ui.h("div", { class: "nt-head" }, [
      coverBox,
      ui.h("div", { class: "col", style: "gap:8px" }, [
        ui.h("div", { class: "row", style: "gap:8px;align-items:center" }, [
          ui.h("span", { class: "pill", text: kindText(res.kind) }),
          ui.h("strong", { class: "truncate", text: res.title || "" })
        ]),
        ui.h("p", { class: "muted", text: (res.up_name || "未知UP") + " · " + items.length + " 集" + (res.note ? " · " + res.note : "") }),
        // 合集名有时候和标题是同一串（合集内单个视频），重复显示只添噪点。
        res.collection_title && res.collection_title !== res.title
          ? ui.h("p", { class: "muted", text: "合集：" + res.collection_title })
          : null
      ])
    ]);

    var list = ui.h("div", { class: "nt-items" });
    items.forEach(function (item, index) {
      var key = keyOf(item, index);
      var box = ui.h("input", {
        type: "checkbox",
        checked: state.picked[key] ? "checked" : null,
        onchange: function (event) {
          state.picked[key] = event.target.checked;
          paintResult();
        }
      });
      list.appendChild(
        ui.h("label", { class: "nt-item" }, [
          box,
          ui.h("span", { class: "nt-item__no", text: "P" + (item.page || index + 1) }),
          ui.h("span", { class: "truncate", text: item.part_title || item.title || item.bvid }),
          ui.h("span", { class: "muted mono", text: ui.formatDuration((item.duration_ms || 0) / 1000) })
        ])
      );
    });

    var bar = ui.h("div", { class: "nt-bar" }, [
      ui.h("button", {
        class: "btn btn--primary",
        text: state.steps.length
          ? "开始下载并按模式处理" + (chosen.length ? "（" + chosen.length + " 集）" : "")
          : "开始下载" + (chosen.length ? "（" + chosen.length + " 集）" : ""),
        disabled: chosen.length ? null : "disabled",
        onclick: function () { start(items, keys); }
      }),
      ui.h("button", {
        class: "btn",
        text: chosen.length === keys.length ? "全不选" : "全选",
        onclick: function () {
          var all = chosen.length === keys.length;
          keys.forEach(function (key) { state.picked[key] = !all; });
          paintResult();
        }
      }),
      ui.h("span", { class: "field__help", text: "下载在后台跑，进度看右下角状态条。" })
    ]);

    host.appendChild(
      ui.h("div", { class: "card" }, [
        ui.h("div", { class: "card__head" }, [
          ui.h("h3", { class: "card__title", text: res.is_batch || items.length > 1 ? "这一批共 " + items.length + " 集" : "将要下载" }),
          ui.h("span", { class: "pill", text: "已选 " + chosen.length })
        ]),
        ui.h("div", { class: "card__body col nt-result", style: "gap:14px" }, [head, list, bar])
      ])
    );
  }

  function kindText(kind) {
    return { single: "单稿", parts: "分P", collection: "合集", season: "番剧", playlist: "列表" }[kind] || kind || "视频";
  }

  // ------------------------------------------------------------------ 启动

  function start(items, keys) {
    var chosen = items.filter(function (item, index) {
      return state.picked[keys[index]];
    });
    if (!chosen.length) return;
    state.busy = true;
    paintResult();
    var payload = {
      url: String(state.url || "").trim(),
      quality: state.quality,
      items: chosen,
      up_name: (state.resolution && state.resolution.up_name) || "",
      collection_title: (state.resolution && state.resolution.collection_title) || ""
    };
    // 只有用户真的在模式里排了后续模块，才把 mode_id/steps 传下去。
    // 空 steps 还传 mode_id 会让后端回落到"当前模式默认步骤"，等于偷偷替用户勾了一整条流水线。
    if (state.steps.length) {
      payload.mode_id = state.modeId;
      payload.steps = cloneSteps(state.steps);
    }
    if (state.outDir) {
      payload.out_dir = state.outDir;
    }
    WB.rpc("download.start", payload, { silent: true })
      .then(function (data) {
        state.busy = false;
        ui.toast("已提交下载：" + (data.count || chosen.length) + " 集", "success");
        state.resolution = null;
        state.picked = {};
        paintResult();
        WB.router.go("library");
      })
      .catch(function (err) {
        state.busy = false;
        paintResult();
        ui.toast((err && err.message) || "提交失败", "error");
      });
  }

  function importLocal() {
    WB.rpc("fs.pick", { kind: "files" }, { silent: true })
      .then(function (data) {
        var picked = (data && data.path) || "";
        if (!picked) return null;
        var paths = String(picked).split("|").filter(function (path) {
          return String(path || "").trim();
        });
        if (!paths.length) return null;
        // 第一步是"合并片段"时，本地文件只是待合并的素材，不能直接入库自动跑后续模块：
        // 先落进卡片，等用户确认顺序和标题，再一起交给 merge_start。
        var step1 = state.steps[0];
        if (step1 && step1.module === "merge.run") {
          var count = addMergePaths(paths);
          if (count) {
            refreshMergePreflight();
            ui.toast("已加入待合并片段：" + count + " 段，确认后开始合并", "info");
          } else {
            paintMergeCard();
          }
          return null;
        }
        var payload = { paths: paths, recursive: true };
        if (state.steps.length) {
          payload.mode_id = state.modeId;
          payload.steps = cloneSteps(state.steps);
        }
        if (state.outDir) {
          payload.out_dir = state.outDir;
        }
        return WB.rpc("import.local", payload, { silent: true });
      })
      .then(function (result) {
        if (!result) return;
        ui.toast("已导入 " + result.total + " 个视频", "success");
        WB.router.go("library");
      })
      .catch(function (err) {
        ui.toast((err && err.message) || "导入失败", "error");
      });
  }

  WB.pages = WB.pages || {};
  WB.pages.newtask = {
    render: render,
    destroy: destroy,
    state: state,
    // 测试用：清掉"后端探测"的缓存，好证明每次进页面都会重新探。
    _resetRecent: function () {
      recent.backends = null;
      recent.rows = [];
      recent.busy = "";
    }
  };

  WB.router.define("newtask", {
    title: "新建任务",
    crumb: "粘贴链接开始",
    icon: "plus",
    nav: true,
    render: render,
    destroy: destroy
  });
})();
