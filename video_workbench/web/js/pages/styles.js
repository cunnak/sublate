/* ============================================================================
 * pages/styles.js —— 字幕样式页（任务 5 重写）
 *
 * 这一页现在是**唯一**的样式状态 owner，只做四件事：
 *
 * 1. 作用域：设置页进来是全局，字幕页带 project_id 进来是项目；
 * 2. 自动保存：改动 400ms 后落盘，请求串行 + revision 防旧响应覆盖；
 * 3. 预设操作：选择＝复制到当前配置，覆盖/另存/重命名/删除/复制都是显式动作；
 * 4. 两种预览：快速（画布近似）与精确（FFmpeg 真图）。
 *
 * 表单与预览的画法分别住在 components/subtitle_style_form.js 与
 * subtitle_style_preview.js。它们不知道 RPC 存在，页面也不重复实现画布——
 * 两边各画一次必然漂移。
 * ========================================================================= */

(function () {
  "use strict";

  var WB = (window.WB = window.WB || {});
  var ui = WB.ui;

  function n(tag, attrs, children) {
    var bag = attrs || {};
    var flat = {};
    Object.keys(bag).forEach(function (key) {
      if (key === "attrs" && bag.attrs) {
        Object.keys(bag.attrs).forEach(function (name) { flat[name] = bag.attrs[name]; });
      } else {
        flat[key] = bag[key];
      }
    });
    return ui.h(tag, flat, children);
  }

  //: 自动保存的静默期。太短会在拖 range 时连发十几个请求，太长会让人以为没存。
  var AUTOSAVE_MS = 400;

  var state = {
    projectId: "",
    list: [],
    listLoading: false,
    listError: "",
    fonts: [],
    draft: null,
    scope: "global",
    inherited: true,
    revision: "",
    warnings: [],
    actualFonts: null,
    dirty: false,
    saving: false,
    note: "",
    error: "",
    errors: [],
    renderPath: "",
    renderNote: "",
    renderBusy: false,
    // 串行化：同一时刻只有一个 put 在飞，排队中的只保留最后一次
    inFlight: false,
    queued: false,
    timer: 0,
    // 每次落盘成功自增；响应回来时序号不符＝旧响应，直接丢
    seq: 0,
    appliedSeq: 0
  };

  function copy(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function form() {
    return WB.components && WB.components.subtitleStyleForm;
  }

  function previewComp() {
    return WB.components && WB.components.subtitleStylePreview;
  }

  function scopeLabel() {
    if (!state.projectId) return "全局默认";
    return state.inherited ? "正在继承全局" : "项目覆盖";
  }

  // ------------------------------------------------------------ 自动保存

  function scheduleSave() {
    state.dirty = true;
    state.renderPath = "";
    state.renderNote = "";
    paintBar();
    drawFast();
    if (state.timer) window.clearTimeout(state.timer);
    state.timer = window.setTimeout(function () {
      state.timer = 0;
      flush();
    }, AUTOSAVE_MS);
  }

  /** 立刻落盘。离页、切作用域、点保存按钮都走这里。 */
  function flush() {
    if (state.timer) {
      window.clearTimeout(state.timer);
      state.timer = 0;
    }
    if (!state.draft || !state.dirty) return Promise.resolve();
    if (state.inFlight) {
      // 在飞的时候不并发第二个请求：等它回来再发最新的一份
      state.queued = true;
      return Promise.resolve();
    }
    state.inFlight = true;
    state.saving = true;
    state.seq += 1;
    var mine = state.seq;
    var payload = {
      project_id: state.projectId,
      config: state.draft,
      base_preset_id: state.draft.base_preset_id || "",
      revision: state.revision
    };
    state.dirty = false;
    paintBar();
    return WB.rpc("style.effective.put", payload).then(function (data) {
      state.inFlight = false;
      state.saving = false;
      // 旧响应失效：期间又改过，这份结果已经不是用户眼前的样子
      if (mine < state.seq) {
        if (state.queued) { state.queued = false; return flush(); }
        return null;
      }
      state.appliedSeq = mine;
      state.revision = data.revision || "";
      state.scope = data.scope || state.scope;
      state.inherited = state.scope !== "project" && !!state.projectId;
      state.warnings = data.warnings || [];
      state.errors = [];
      state.error = "";
      state.note = "已保存";
      // 保存成功只刷新状态与提示，绝不重建表单：重建会把高级区收起、把用户正在输入的焦点抢走。
      paintBar();
      paintScope();
      paintErrors();
      if (state.queued) {
        state.queued = false;
        return flush();
      }
      return null;
    }).catch(function (error) {
      state.inFlight = false;
      state.saving = false;
      // 失败保留草稿：清掉草稿等于把用户刚打的字扔掉，比不保存更糟
      state.dirty = true;
      var fields = (error && error.fields) || [];
      state.errors = fields.length ? fields : [];
      state.error = (error && error.message) || "保存失败";
      state.note = "";
      paintBar();
      paintScope();
      paintErrors();
    });
  }

  // ------------------------------------------------------------ 读

  function loadFonts() {
    return WB.rpc("style.fonts").then(function (data) {
      state.fonts = (data && data.fonts) || [];
    }).catch(function () {
      state.fonts = [];
    });
  }

  function loadList() {
    state.listLoading = true;
    state.listError = "";
    paintList();
    return WB.rpc("style.list").then(function (rows) {
      state.listLoading = false;
      state.list = rows || [];
      paintList();
    }).catch(function (error) {
      state.listLoading = false;
      state.listError = (error && error.message) || "读不到样式列表";
      paintList();
    });
  }

  /** 读当前作用域的有效样式。作用域是这一页的输入，不是它自己猜出来的。 */
  function loadEffective() {
    return WB.rpc("style.effective.get", { project_id: state.projectId })
      .then(function (data) {
        state.draft = copy(data.config);
        state.scope = data.scope || "global";
        state.inherited = !!data.inherited;
        state.revision = data.revision || "";
        state.warnings = data.warnings || [];
        state.actualFonts = data.actual_fonts || null;
        state.errors = [];
        state.error = "";
        state.dirty = false;
        paintAll();
      })
      .catch(function (error) {
        state.error = (error && error.message) || "读不到样式";
        paintAll();
      });
  }

  // ------------------------------------------------------------ 预设操作

  function pickPreset(id) {
    if (!id) return Promise.resolve();
    // 切预设前先把在途改动落地，否则"改了没存就切走"会静默丢改动
    return flush().then(function () {
      return WB.rpc("style.get", { id: id });
    }).then(function (data) {
      if (!data) return null;
      // 预设只当模板：整份复制进当前作用域，不建立"跟随某个预设"的引用
      state.draft = copy(data.style);
      state.draft.base_preset_id = data.style.id || id;
      state.warnings = data.warnings || [];
      state.dirty = true;
      state.note = "已套用预设：" + (data.style.name || id) + "（还没保存）";
      paintAll();
      return flush();
    }).catch(function (error) {
      state.error = (error && error.message) || "套用预设失败";
      paintAll();
    });
  }

  // 另存为同样当场问名字：默认带一个可用的建议值，用户直接回车就行。
  // 原来直接拿 draft.name 提交，另存出来的名字与当前预设一模一样（后端去重加成「 2」），
  // 用户看着像「多了一份莫名其妙的副本」，而不是「我另存了一个」。
  function saveAsPreset() {
    if (!state.draft) return Promise.resolve();
    var base = (state.draft.name || "新样式").replace(/\s+\d+$/, "");
    var suggested = base + " 副本";
    return WB.ui.prompt({
      title: "另存为新预设",
      label: "预设名",
      value: suggested,
      confirmText: "保存",
      hint: "保存的是当前这份配置的整份拷贝",
      validate: function (next) {
        return next ? "" : "名字不能为空";
      }
    }).then(function (name) {
      if (!name) return null;
      return flush().then(function () {
        return WB.rpc("style.save", { name: name, config: state.draft });
      }).then(function (data) {
        if (!data) return null;
        // 内存里选中刚建好的这份：下拉框、更多菜单（重命名/删除/导出）立刻指向它。
        // 只改 draft，不触发 style.effective.put —— 另存是「存一份预设」，
        // 不该顺手把当前作用域从「继承全局」改成「项目覆盖」。
        state.draft.id = data.style.id;
        state.draft.base_preset_id = data.style.id;
        state.draft.name = data.style.name;
        state.note = "已另存为预设：" + data.style.name;
        state.error = "";
        return loadList().then(function () { paintAll(); });
      }).catch(function (error) {
        state.error = (error && error.message) || "另存失败";
        paintAll();
      });
    });
  }

  // 重命名必须**主动问**新名字。
  //
  // 原来这里直接拿 state.draft.name 提交：用户没先去「基本」区块改那个输入框，
  // 提交的就是原名，后端保存成功、列表一字未变 —— 用户看到的是「点了重命名没反应」。
  // 重命名这个动作的语义就是「给一个新名字」，所以当场问，不指望用户先去别处改。
  function renamePreset() {
    if (!state.draft || !state.draft.id) {
      state.error = "当前这份还不是已保存的预设，先另存为新预设";
      paintAll();
      return Promise.resolve();
    }
    // 内置预设后端会拒（"内置样式不可修改，请先复制一份"）。在这里当场问，
    // 比让用户点完重命名再读一行红字强：他要的结果（有一份自己名字的预设）就在下一步。
    var row = state.list.filter(function (r) { return r.id === state.draft.id; })[0] || {};
    if (row.builtin) {
      return WB.ui.confirm(
        "内置预设不能改名",
        "「" + (row.name || state.draft.id) + "」是内置预设，后端不许改它。复制一份出来就能随便改名，配置会一起带过去。",
        { confirmText: "复制一份再改" }
      ).then(function (yes) {
        return yes ? saveAsPreset() : null;
      });
    }
    var current = state.draft.name || "";
    return WB.ui.prompt({
      title: "重命名预设",
      label: "新名字",
      value: current,
      confirmText: "重命名",
      hint: "名字重复时会自动加「 2」「 3」",
      validate: function (next) {
        if (!next) return "名字不能为空";
        if (next === current) return "名字没变，改一个再确定";
        return "";
      }
    }).then(function (next) {
      if (!next) return null;
      return WB.rpc("style.save", { id: state.draft.id, name: next, config: state.draft })
        .then(function (data) {
          if (!data) return null;
          state.draft.name = data.style.name;
          state.note = "预设已重命名为：" + data.style.name;
          state.error = "";
          return loadList().then(function () { paintAll(); });
        }).catch(function (error) {
          state.error = (error && error.message) || "重命名失败";
          paintAll();
        });
    });
  }

  function duplicatePreset() {
    if (!state.draft) return Promise.resolve();
    var draft = copy(state.draft);
    draft.name = (draft.name || "样式") + " 副本";
    return WB.rpc("style.save", { name: draft.name, config: draft }).then(function (data) {
      if (!data) return null;
      state.note = "已复制为：" + data.style.name;
      return loadList();
    }).catch(function (error) {
      state.error = (error && error.message) || "复制失败";
      paintAll();
    });
  }

  function removePreset() {
    var id = (state.draft && state.draft.id) || "";
    if (!id) {
      state.error = "当前这份还不是已保存的预设，没有可删的东西";
      paintAll();
      return Promise.resolve();
    }
    var row = state.list.filter(function (r) { return r.id === id; })[0] || {};
    if (row.builtin) {
      state.error = "内置预设不能删除，点「复制」或「另存为新预设」可以建自己的副本";
      paintAll();
      return Promise.resolve();
    }
    return WB.ui.confirm(
      "删除这个预设？",
      "预设「" + (row.name || (state.draft && state.draft.name) || id) + "」删除后不可恢复。",
      { confirmText: "删除", danger: true }
    ).then(function (yes) {
      if (!yes) return null;
      return WB.rpc("style.delete", { id: id }).then(function () {
        // 清干净两处引用：id 还留着，下次「保存」会拿一个已删的 id 去写；
        // base_preset_id 悬空则下拉框会指着一个不存在的预设。
        if (state.draft && state.draft.id === id) state.draft.id = "";
        if (state.draft && state.draft.base_preset_id === id) state.draft.base_preset_id = "";
        state.note = "已删除预设";
        return loadList();
      }).catch(function (error) {
        state.error = (error && error.message) || "删除失败";
        paintAll();
      });
    });
  }

  function revealStyles() {
    WB.rpc("fs.reveal", { path: "" }, { silent: true }).then(function (data) {
      state.note = "已打开样式目录：" + ((data && data.path) || "");
      paintBar();
    }).catch(function (error) {
      state.error = (error && error.message) || "打不开样式目录";
      paintAll();
    });
  }

  function resetScope() {
    if (!state.projectId) {
      state.error = "全局作用域没有「继承」可恢复；要回内置默认请点「恢复内置默认」";
      paintAll();
      return Promise.resolve();
    }
    return flush().then(function () {
      return WB.rpc("style.effective.reset", { project_id: state.projectId });
    }).then(function (data) {
      if (!data) return null;
      state.draft = copy(data.config);
      state.scope = data.scope || "global";
      state.inherited = true;
      state.revision = data.revision || "";
      state.warnings = data.warnings || [];
      state.dirty = false;
      state.note = "已恢复继承全局默认";
      paintAll();
    }).catch(function (error) {
      state.error = (error && error.message) || "恢复继承失败";
      paintAll();
    });
  }

  function resetGlobal() {
    if (state.projectId) {
      state.error = "这一页是项目作用域；要回内置默认请到设置页，或在项目里点「恢复继承」";
      paintAll();
      return Promise.resolve();
    }
    return flush().then(function () {
      return WB.rpc("style.effective.reset", {});
    }).then(function (data) {
      if (!data) return null;
      state.draft = copy(data.config);
      state.revision = data.revision || "";
      state.dirty = false;
      state.note = "全局已回到内置默认";
      paintAll();
    }).catch(function (error) {
      state.error = (error && error.message) || "恢复失败";
      paintAll();
    });
  }

  // JSON 导入导出：规划书 §2 明确「保留 JSON 导入导出」——
  // 这是跨机器搬样式的唯一通道，不能因为界面上更常点预设就砍掉。
  function importJson() {
    // 走产品既有的 fs.pick 通道。以前这里调 WB.fs.pickFile —— 全仓没有 WB.fs
    // 这个对象，于是「导入」在任何环境下都只弹一句"这个环境没有文件选择器"，
    // 用户以为是自己机器缺东西。桌面层的选择器一直都在，只是没被接上。
    WB.rpc("fs.pick", { kind: "file" }, { silent: true }).then(function (picked) {
      var path = (picked && picked.path) || "";
      if (!path) return null;
      return WB.rpc("style.import", { path: path });
    }).then(function (data) {
      if (!data) return null;
      state.note = "已导入：" + data.style.name;
      return loadList();
    }).catch(function (error) {
      state.error = (error && error.message) || "导入失败";
      paintAll();
    });
  }

  function exportJson() {
    var id = (state.draft && state.draft.id) || "";
    if (!id) {
      state.error = "先把这个样式存成预设，再导出 JSON";
      paintAll();
      return;
    }
    WB.rpc("style.export", { id: id }).then(function (data) {
      state.note = "已导出：" + data.path;
      paintBar();
    }).catch(function (error) {
      state.error = (error && error.message) || "导出失败";
      paintAll();
    });
  }

  // ------------------------------------------------------------ 精确预览

  function exactPreview() {
    if (!state.draft) return;
    state.renderBusy = true;
    state.renderPath = "";
    state.renderNote = "渲染中…（要起 FFmpeg，稍等）";
    paintRender();
    WB.rpc("style.render", {
      id: state.draft.id || "",
      config: state.draft,
      project_id: state.projectId,
      time_ms: state.previewTimeMs || -1
    }).then(function (data) {
      state.renderBusy = false;
      state.renderPath = data.path || "";
      state.renderNote = data.path
        ? "精确预览：" + data.width + "×" + data.height + (data.real_frame ? "（真实帧）" : "（演示背景）")
        : (data.note || "渲染完成但没有图片");
      if ((data.warnings || []).length) state.warnings = data.warnings;
      if (data.actual_fonts) state.actualFonts = data.actual_fonts;
      paintRender();
    }).catch(function (error) {
      state.renderBusy = false;
      state.renderPath = "";
      // 失败就说失败：不退回"画布看着也行"当成功，那是假报告
      state.renderNote = "精确预览失败（" + ((error && error.message) || "未知原因") + "），上面是画布近似预览";
      paintRender();
    });
  }

  // ------------------------------------------------------------ 渲染

  function drawFast() {
    var comp = previewComp();
    if (!comp || !state.draft) return;
    comp.drawFast(document.getElementById("styles-canvas-host"), state.draft);
  }

  // 菜单的全局监听只挂一次，destroy 时摘掉；不摘会留下指向已卸载 DOM 的野监听。
  var menuDocHandler = null;
  var menuKeyHandler = null;

  function paintBar() {
    var host = document.getElementById("styles-state");
    if (!host) return;
    var bits = [];
    if (state.saving) bits.push("保存中…");
    else if (state.dirty) bits.push("有改动未保存");
    else if (state.note) bits.push(state.note);
    else bits.push("改动会自动保存");
    host.textContent = bits.join(" · ");
  }

  // 作用域药丸单独刷：它跟着 projectId/inherited 变，不跟着保存状态变。
  function paintScope() {
    var pill = document.getElementById("styles-scope-pill");
    if (!pill) return;
    pill.textContent = scopeLabel();
    pill.setAttribute("data-scope", state.projectId ? (state.inherited ? "inherited" : "project") : "global");
    var hint = document.getElementById("styles-scope-hint");
    if (hint) hint.textContent = scopeHint();
    // 已经是继承态就没有可恢复的东西；每次重绘都同步，不能只在建点时算一次。
    var reset = document.getElementById("styles-reset-scope");
    if (reset) reset.disabled = !!state.inherited;
  }

  function paintErrors() {
    var errHost = document.getElementById("styles-error");
    if (errHost) {
      errHost.textContent = state.error || "";
      errHost.hidden = !state.error;
    }
    var listHost = document.getElementById("styles-errors");
    if (!listHost) return;
    while (listHost.firstChild) listHost.removeChild(listHost.firstChild);
    var list = state.errors || [];
    list.forEach(function (text) {
      listHost.appendChild(n("p", { class: "callout callout--warn", text: text }));
    });
    listHost.hidden = !list.length;
  }

  function paintRender() {
    var comp = previewComp();
    if (!comp) return;
    comp.paintExact(document.getElementById("styles-render"), {
      path: state.renderPath,
      note: state.renderNote,
      fonts: state.actualFonts
    });
  }

  function btn(text, title, handler, opts) {
    var options = opts || {};
    var attrs = { type: "button", title: title || text };
    // 给按钮一个稳定的 id：判据要按「用户点的那个按钮」定位，
    // 靠中文文案匹配会在改一句提示语时静默失效。
    if (options.id) attrs.id = options.id;
    var node = n("button", {
      class: "btn btn--ghost" + (options.primary ? " btn--primary" : "") +
        (options.danger ? " btn--danger" : ""),
      text: text,
      attrs: attrs
    });
    if (options.disabled) node.disabled = true;
    else node.addEventListener("click", handler);
    return node;
  }

  function presetSelect() {
    var current = (state.draft && state.draft.base_preset_id) || "";
    var matched = state.list.filter(function (row) { return row.id === current; })[0];
    var options = [];
    if (!matched) {
      options.push(n("option", { text: "未选择预设（自定义）", attrs: { value: "" } }));
    }
    state.list.forEach(function (row) {
      var opt = n("option", { text: row.name, attrs: { value: row.id, "data-preset-id": row.id } });
      if (row.id === current) opt.selected = true;
      options.push(opt);
    });
    var sel = n("select", { class: "select", attrs: { id: "styles-preset-select" } }, options);
    sel.addEventListener("change", function () {
      if (sel.value) pickPreset(sel.value);
    });
    return sel;
  }

  // 菜单开合只在这里接线：点「更多」开，点外面或按 Esc 关。
  // 监听挂 document，所以重绘前由 bindMenu 顶部先摘旧的，避免野监听叠加。
  function bindMenu(menu, trigger, wrap) {
    function close() {
      menu.hidden = true;
      if (menuDocHandler) document.removeEventListener("click", menuDocHandler);
      if (menuKeyHandler) document.removeEventListener("keydown", menuKeyHandler);
      menuDocHandler = null;
      menuKeyHandler = null;
    }
    function onDoc(ev) {
      if (menu.hidden) return;
      if (wrap.contains(ev.target)) return;
      close();
    }
    function onKey(ev) {
      if (ev.key === "Escape") close();
    }
    if (menuDocHandler) document.removeEventListener("click", menuDocHandler);
    if (menuKeyHandler) document.removeEventListener("keydown", menuKeyHandler);
    menuDocHandler = null;
    menuKeyHandler = null;
    trigger.addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (!menu.hidden) { close(); return; }
      menu.hidden = false;
      if (!menuDocHandler) {
        menuDocHandler = onDoc;
        document.addEventListener("click", onDoc);
      }
      if (!menuKeyHandler) {
        menuKeyHandler = onKey;
        document.addEventListener("keydown", onKey);
      }
    });
    Array.prototype.forEach.call(menu.querySelectorAll("button"), function (item) {
      item.addEventListener("click", function () { close(); });
    });
  }

  function listPane() {
    if (state.listLoading) {
      return n("div", { class: "styles__presets" }, [ui.loading("正在读取样式列表…")]);
    }
    if (state.listError) {
      return n("div", { class: "styles__presets" }, [
        ui.errorBlock({
          title: "读不到样式列表",
          message: state.listError,
          onRetry: function () { loadList(); }
        })
      ]);
    }
    var curId = (state.draft && state.draft.id) || "";
    var curPreset = curId ? state.list.filter(function (row) { return row.id === curId; })[0] : null;
    var isBuiltin = !!(curPreset && curPreset.builtin);
    var menu = n("div", { class: "styles__menu", attrs: { id: "styles-more-menu", hidden: "hidden" } }, [
      menuItem("重命名", renamePreset, { id: "styles-rename" }),
      menuItem("复制", duplicatePreset, { id: "styles-duplicate" }),
      menuItem("删除", removePreset, { id: "styles-delete", danger: true, disabled: !curId || isBuiltin }),
      n("div", { class: "styles__menu-sep" }),
      menuItem("导入 JSON", importJson, { id: "styles-import" }),
      menuItem("导出 JSON", exportJson, { id: "styles-export" })
    ]);
    var trigger = n("button", {
      class: "btn btn--ghost", text: "更多",
      attrs: { type: "button", id: "styles-more-btn" }
    });
    var menuWrap = n("div", { class: "styles__menu-wrap" }, [trigger, menu]);
    bindMenu(menu, trigger, menuWrap);
    return n("div", { class: "styles__presets" }, [
      n("div", { class: "styles__preset" }, [
        n("div", { class: "styles__card-text" }, [
          n("span", { class: "styles__card-title", text: "选择样式" }),
          n("span", { class: "styles__card-hint", text: "选中后复制到当前配置，不反写预设" })
        ]),
        n("div", { class: "styles__card-control" }, [presetSelect(), menuWrap])
      ]),
      n("div", { class: "styles__preset" }, [
        n("div", { class: "styles__card-text" }, [
          n("span", { class: "styles__card-title", text: "新建样式" }),
          n("span", { class: "styles__card-hint", text: "基于当前配置另存为新预设" })
        ]),
        n("div", { class: "styles__card-control" }, [
          btn("另存为新预设", "把当前配置存成一个新预设", saveAsPreset, { id: "styles-save-as" })
        ])
      ]),
      n("div", { class: "styles__preset" }, [
        n("div", { class: "styles__card-text" }, [
          n("span", { class: "styles__card-title", text: "打开样式文件夹" }),
          n("span", { class: "styles__card-hint", text: "在文件管理器中打开样式目录" })
        ]),
        n("div", { class: "styles__card-control" }, [
          btn("打开目录", "打开样式 JSON 所在目录", revealStyles, { id: "styles-reveal" })
        ])
      ])
    ]);
  }

  function scopeHint() {
    return state.projectId
      ? (state.inherited
         ? "这个视频还没有自己的样式，正在跟随全局默认。改任何一项就会建立独立覆盖。"
         : "这个视频用的是自己的一份样式，全局改了不影响它。")
      : "这里改的是全局默认，所有没有独立覆盖的视频都会跟着变。";
  }

  function scopeCard() {
    var actions = [];
    if (state.projectId) {
      // 不按 state.inherited 决定挂不挂监听：render() 复用模块级 state，首帧读到的
      // inherited 可能是上一页的残值；按残值禁用会导致 click 监听永远挂不上，
      // 之后 paintScope() 点亮按钮也点不动（实测：项目页从全局切回来按了没反应）。
      // 禁用状态统一由 paintScope() 同步。
      actions.push(btn("恢复继承全局", "删掉这个视频的样式覆盖，回到全局默认", resetScope, {
        id: "styles-reset-scope"
      }));
    } else {
      actions.push(btn("恢复内置默认", "把全局样式清回内置 default", resetGlobal, {
        id: "styles-reset-global"
      }));
    }
    return n("div", { class: "styles__block styles__scope-card" }, [
      n("div", { class: "styles__scope-left" }, [
        n("div", { class: "styles__scope-row" }, [
          n("span", { class: "pill styles__scope-pill", text: scopeLabel(),
                     attrs: { id: "styles-scope-pill" } }),
          n("span", { class: "styles__hint", attrs: { id: "styles-state" }, text: "" })
        ]),
        n("p", { class: "styles__hint", attrs: { id: "styles-scope-hint" }, text: scopeHint() }),
        n("p", { class: "styles__error", attrs: { id: "styles-error", hidden: "hidden" } }),
        n("div", { class: "styles__warnings", attrs: { id: "styles-errors", hidden: "hidden" } })
      ]),
      n("div", { class: "styles__row" }, actions)
    ]);
  }

  function menuItem(text, handler, opts) {
    var options = opts || {};
    var node = n("button", {
      class: "styles__menu-item" + (options.danger ? " styles__menu-item--danger" : ""),
      text: text,
      attrs: { type: "button" }
    });
    if (options.id) node.id = options.id;
    if (options.disabled) node.disabled = true;
    else node.addEventListener("click", handler);
    return node;
  }

  function formPane() {
    var comp = form();
    if (!comp || !state.draft) {
      return n("div", { class: "styles__pane styles__pane--edit" }, [
        n("p", { class: "styles__hint", text: "还没有读到样式。" })
      ]);
    }
    var builtin = !!(state.list.filter(function (row) {
      return row.id === state.draft.id;
    })[0] || {}).builtin;
    // 名字输入框**不再禁用**。原来内置预设时把它 disabled，用户看得见却改不动，
    // 而「重命名」按钮又直接提交 draft.name —— 两处一起导致「预设无法重命名」。
    // 内置预设的改名在后端本来就会被拒（「内置样式不可修改，请先复制一份」），
    // 那种情况由 renamePreset 当场问「要不要复制一份再改」，而不是让输入框装死。
    return n("div", { class: "styles__pane styles__pane--edit" }, [
      comp.render({
        draft: state.draft,
        fonts: state.fonts,
        onChange: scheduleSave,
        nameLocked: false,
        // 切换渲染模式要立刻换一份表单：rounded 只有一组参数，ass 有两组；不重画就会继续显示旧模式的控件。
        onModeChange: function () { scheduleSave(); paintForm(); },
        // 这句话只讲**实测过**的行为：点重命名会先问「复制一份再改」（renamePreset 里的分支）。
        // 原来那句「内置预设只读」不成立——draft 是副本，配置项本来就能改。
        headHint: builtin ? "内置预设：点「重命名」会先复制一份再改" : ""
      })
    ]);
  }

  function previewPane() {
    var comp = previewComp();
    if (!comp || !state.draft) return null;
    return comp.render({
      draft: state.draft,
      busy: state.renderBusy,
      onChange: scheduleSave,
      onExact: exactPreview
    });
  }

  function paintForm() {
    var host = document.getElementById("styles-edit");
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    host.appendChild(formPane());
    drawFast();
    paintRender();
  }

  function paintList() {
    var host = document.getElementById("styles-list");
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    host.appendChild(listPane());
  }

  function paintAll() {
    paintBar();
    paintScope();
    paintErrors();
    paintList();
    // **先挂预览容器再画表单**：表单末尾会调 drawFast 去 canvas 上画，
    // 而 canvas 由预览组件创建。顺序反了画布根本不存在，表现为
    // "改了字号没反应"——很容易被当成预览坏了。
    var host = document.getElementById("styles-preview");
    if (host) {
      while (host.firstChild) host.removeChild(host.firstChild);
      var node = previewPane();
      if (node) host.appendChild(node);
    }
    paintForm();
  }

  function render(ctx) {
    var params = (ctx && ctx.params) || {};
    // 作用域从路由参数来：设置页不带 project_id（全局），字幕页带（项目）
    state.projectId = String(params.project_id || "");
    state.draft = null;
    state.errors = [];
    state.error = "";
    state.note = "";
    // 壳体三段式（右栏自上而下）：作用域与保存状态卡 → 预览 → 预设三卡。
    // 左栏只有表单，自身滚动；右栏也滚动，两边互不拉扯。
    var root = n("div", { class: "styles" }, [
      n("div", { class: "styles__grid2" }, [
        n("div", { id: "styles-edit" }),
        n("div", { class: "styles__col" }, [
          scopeCard(),
          n("div", { id: "styles-preview" }),
          n("div", { id: "styles-list" })
        ])
      ])
    ]);
    window.setTimeout(function () {
      loadFonts();
      loadList();
      loadEffective();
    }, 0);
    return root;
  }

  /** 离页前把在途改动落地：不 flush 就是"切走就丢"，而且丢得没有提示。
   *
   * 钩子名必须是 destroy —— router.renderRoute 调的是 definition.destroy，
   * 写成 teardown 会静默不执行（名字对不上不报错），表现成"切走就丢改动"。 */
  function destroy() {
    flush();
    if (menuDocHandler) document.removeEventListener("click", menuDocHandler);
    if (menuKeyHandler) document.removeEventListener("keydown", menuKeyHandler);
    menuDocHandler = null;
    menuKeyHandler = null;
  }

  WB.pages = WB.pages || {};
  WB.pages.styles = {
    render: render,
    destroy: destroy,
    _internals: {
      state: state,
      flush: flush,
      scheduleSave: scheduleSave,
      loadEffective: loadEffective,
      loadList: loadList,
      pickPreset: pickPreset,
      saveAsPreset: saveAsPreset,
      renamePreset: renamePreset,
      duplicatePreset: duplicatePreset,
      removePreset: removePreset,
      importJson: importJson,
      exportJson: exportJson,
      resetScope: resetScope,
      resetGlobal: resetGlobal,
      exactPreview: exactPreview,
      drawFast: drawFast,
      scopeLabel: scopeLabel
    }
  };

  WB.router.define("styles", {
    title: "字幕样式",
    render: render,
    destroy: destroy
  });
})();