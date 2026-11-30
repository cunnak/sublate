/* ============================================================================
 * pages/subtitles.js —— 字幕编辑器（P2-03）
 *
 * **三条设计约束，都是被真实使用逼出来的：**
 *
 * 1. **1000 段必须不卡。** 所以列表是虚拟滚动：只渲染视口里的十几行，滚动时
 *    换数据不换 DOM 数量。编辑一句不该重排整张表。
 * 2. **编辑要走服务端。** 分割/合并/平移/替换的语义只在 `core/subtitles.py`
 *    里实现一遍，前端只发"意图"。这样导出、切片、总结拿到的和界面看到的是同一份。
 * 3. **改动必须能撤。** 撤销栈存的是"操作前的整份段表"快照——1000 段一份 JSON
 *    约 80KB，存 30 份也就 2.4MB，比实现一套逆操作安全得多。
 *
 * 键盘（焦点在列表内）：Space 播放 / S 在播放头分割 / M 合并选中 / Del 删除 /
 * Enter 编辑 / Ctrl+Z 撤销 / Ctrl+Shift+Z 重做 / Ctrl+F 批量替换 / Alt+↑↓ 上下一段。
 * ========================================================================= */

(function () {
  "use strict";

  var WB = (window.WB = window.WB || {});
  var ui = WB.ui;
  var h = ui.h;

  var ROW_HEIGHT = 38;      // 与 CSS .sub-row 高度一致
  var OVERSCAN = 6;
  var AUTOSAVE_MS = 700;
  var UNDO_LIMIT = 40;

  function call(method, params) {
    return WB.rpc(method, params || {}, { silent: true });
  }

  function ms(value) {
    var total = Math.max(0, Math.round(Number(value) || 0));
    var minutes = Math.floor(total / 60000);
    var seconds = Math.floor((total % 60000) / 1000);
    var rest = total % 1000;
    return minutes + ":" + (seconds < 10 ? "0" : "") + seconds + "." + String(rest).padStart(3, "0");
  }

  function shortMs(value) {
    var total = Math.max(0, Math.round(Number(value) || 0));
    var minutes = Math.floor(total / 60000);
    var seconds = Math.floor((total % 60000) / 1000);
    return minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
  }

  var state = {
    projectId: "",
    project: null,
    segments: [],
    qc: {},             // segment_id -> [{kind, level, message}]
    issues: 0,
    stats: null,
    selected: {},       // id -> true
    activeId: "",
    editingId: "",
    undo: [],
    redo: [],
    dirty: false,
    saving: false,
    savedAt: "",
    scrollTop: 0,
    follow: true,
    loading: false,
    error: "",
    pending: 0,
    optJob: "",         // 正在跑的优化任务
    opt: null,          // {jobId, changes, failed, model, accepted:{id:true}}
    optPending: null,   // {job_id, model, changed, applicable, stale, failed, failed_count}
    optExpanded: false,
    optPage: 0,
    optBusy: false,
    transJob: "",       // 正在跑的翻译任务
    trans: null,        // {target, layout, segments, accepted:{id:true}, overrides:{}, failed:[]}
    transBusy: false,
    translations: [],   // [{language, status}] 已有译文列表
    expOutDir: "",      // 手动选择的导出目录（会话内跨项目保留）
    expOutDirManual: false,
    // 项目条（左栏入口化之后字幕页自带项目选择；列表数据跨项目共用）
    projects: [],
    projectTotal: 0,
    projectQuery: "",
    projectLoading: false,
    // 请求代次：load/peaks/save 各一条，回调只认最新一次（规划 §4.6）
    loadSeq: 0,
    peaksSeq: 0,
    saveSeq: 0,
    // 智能断句：跑完先预览，确认后才落库（与 AI 优化同一套「跑 → 预览 → 应用」）
    splitJob: "",       // 正在跑的断句任务
    splitPending: null, // subtitle.get 的 pending_split 原样（重开页面也能恢复）
    splitSamples: [],   // 本次 split 返回的 samples；恢复出来的 pending 没有它
    splitBusy: false,
    // 面板表单值放 state：每次重绘都会重建 DOM，输入不存这里就会丢
    optExtra: "",       // 优化面板的补充术语/背景（仅本次）
    optRetry: null,     // {job_id, count} 上一轮失败批，用于「仅重跑失败批」
    transExtra: "",     // 翻译面板的补充术语/背景（仅本次）
    transReflect: false,// 反思精译开关，默认关
    expStripPunct: false, // 导出时去除行尾标点，默认关
    warnBanner: ""      // 黄色非阻断提示（THINKING_NOT_SUPPRESSED）
  };

  var nodes = {};       // 复用 DOM 引用
  var wave = null;
  var video = null;
  var saveTimer = 0;
  var rafPending = false;
  // 字幕页是一级入口后，只有"当前这一次进入"的异步回调才允许写界面。
  // pageToken 每次 render()/destroy() 自增：旧页面挂着的请求回来时，
  // 页面可能已经换了项目甚至换了路由，一律丢弃（规划 §4.6）。
  var pageToken = 0;
  var resizeHandler = null;
  var videoProjectId = "";
  var saveChain = Promise.resolve();
  var notice = null;    // {kind, text}：空态/错误卡片（带行动按钮的那类提示）
  var OPT_PAGE_SIZE = 100;
  var optPoller = null;
  var transPoller = null;
  var expPoller = null;
  var splitPoller = null;

  function stopPollers() {
    if (optPoller) { optPoller.stop(); optPoller = null; }
    if (transPoller) { transPoller.stop(); transPoller = null; }
    if (expPoller) { expPoller.stop(); expPoller = null; }
    if (splitPoller) { splitPoller.stop(); splitPoller = null; }
  }

  // ------------------------------------------------------------ 数据

  function indexQc(list) {
    var map = {};
    var issues = 0;
    (list || []).forEach(function (item) {
      var ids = item.segment_ids || (item.segment_id ? [item.segment_id] : []);
      ids.forEach(function (id) {
        (map[id] = map[id] || []).push(item);
      });
      issues += 1;
    });
    return { map: map, issues: issues };
  }

  function applyPayload(data) {
    state.segments = data.segments || [];
    var qc = indexQc(data.qc || []);
    state.qc = qc.map;
    state.issues = qc.issues;
    state.stats = data.stats || null;
    // 选中的段可能已经被合并/删除，清掉失效的
    var alive = {};
    state.segments.forEach(function (seg) {
      alive[seg.id] = true;
    });
    Object.keys(state.selected).forEach(function (id) {
      if (!alive[id]) delete state.selected[id];
    });
    if (state.activeId && !alive[state.activeId]) state.activeId = "";
  }

  function snapshot() {
    return { segments: state.segments.map(function (seg) { return Object.assign({}, seg); }) };
  }

  function pushUndo() {
    state.undo.push(snapshot());
    if (state.undo.length > UNDO_LIMIT) state.undo.shift();
    state.redo.length = 0;
    updateToolbar();
  }

  function reconcileSubJobs(pid, token) {
    if (!pid || typeof WB.syncActiveJobs !== "function") return;
    WB.syncActiveJobs(function (job) {
      if (!job) return false;
      var kind = String(job.type || job.kind || "");
      if (
        kind !== "subtitle.optimize" &&
        kind !== "subtitle.split" &&
        kind !== "subtitle.translate" &&
        kind !== "subtitle.export" &&
        kind !== "video.export"
      ) return false;
      var jobPid = job.project_id || (job.payload && job.payload.project_id) || "";
      return !jobPid || jobPid === pid;
    }).then(function (active) {
      if (!samePage(token) || pid !== state.projectId) return;
      (active || []).forEach(function (job) {
        var kind = String(job.type || job.kind || "");
        var pct = Math.round((Number(job.progress) || 0) * 100);
        var stage = job.stage ? " · " + job.stage : "";
        if (kind === "subtitle.optimize") {
          if (state.optJob === job.id && state.optBusy) return;
          state.optJob = job.id;
          state.optBusy = true;
          setStatus("AI 优化中…");
          paintOpt({ phase: "running", message: "已处理 " + pct + "%" + stage });
          pollOpt(job.id, pid, token);
        } else if (kind === "subtitle.split") {
          if (state.splitJob === job.id && state.splitBusy) return;
          state.splitJob = job.id;
          state.splitBusy = true;
          setStatus("智能断句中…");
          paintSplit({ phase: "running", message: "已处理 " + pct + "%" + stage });
          pollSplit(job.id, pid, token);
        } else if (kind === "subtitle.translate") {
          if (state.transJob === job.id && state.transBusy) return;
          state.transJob = job.id;
          state.transBusy = true;
          setStatus("翻译中…");
          paintTrans({ phase: "running", message: "已处理 " + pct + "%" + stage });
          pollTrans(job.id, pid, token);
        } else if (kind === "subtitle.export" || kind === "video.export") {
          if (state.expJob === job.id && state.expBusy) return;
          state.expJob = job.id;
          state.expBusy = true;
          setStatus("导出中…");
          paintExport({ phase: "running", message: "导出中 " + pct + "%" + stage });
          pollExport(job.id, pid, token);
        }
      });
    });
  }

  function load(token) {
    if (!state.projectId) return;
    var pid = state.projectId;
    var seq = ++state.loadSeq;
    state.loading = true;
    state.error = "";
    showNotice(null);
    paint();
    Promise.all([
      call("subtitle.get", { project_id: pid }),
      call("library.get", { id: pid })
    ])
      .then(function (results) {
        // 旧请求守护：页已销毁 / 已切项目 / 更新的一轮已发出，都不写（规划 §4.6）
        if (!samePage(token) || seq !== state.loadSeq || pid !== state.projectId) return;
        var data = results[0] || {};
        applyPayload(data);
        state.translations = Array.isArray(data.translations) ? data.translations.slice() : [];
        state.optPending = data.pending_optimize || null;
        // 断句结果同样要能跨刷新恢复：pending_split 是服务端存的待应用快照，
        // 但 samples 只在本次 split 的响应里，恢复出来的那份只能显示统计（不编样例）。
        state.splitPending = data.pending_split || null;
        state.splitSamples = [];
        state.warnBanner = thinkingWarnText(data.warnings);
        state.project = (results[1] && results[1].project) || state.project;
        state.loading = false;
        state.error = "";
        // 「没有字幕」是**空态**，不是错误：以前它被塞进 state.error，而这个字段
        // 在 paint() 里根本没有读者——于是用户看到的是一条空的段落列表，
        // 屏幕上没有任何一句话解释为什么是空的。空态走 notice 容器，带出口。
        if (data.has_transcript === false) {
          showNotice({
            kind: "no-transcript",
            text: "这条视频还没有字幕。转录之后才能在这里改字、质检、导出。"
          });
        }
        paint();
        mountMedia();
        loadPeaks(pid, token);
        reconcileSubJobs(pid, token);
        if (state.optPending && !state.optBusy && !state.opt) {
          paintOpt({ phase: "summary" });
        }
        if (state.splitPending && !state.splitBusy) {
          paintSplit({ phase: "summary" });
        }
        if (state.segments.length && !state.activeId) {
          setActive(state.segments[0].id, false);
          renderRows(true);
        }
      })
      .catch(function (err) {
        if (!samePage(token) || seq !== state.loadSeq || pid !== state.projectId) return;
        state.loading = false;
        if (err && err.code === "NOT_FOUND") {
          // URL 里带来的项目已经不在库里：给一条可行动的错误，不静默换项目
          showNotice({ kind: "project-missing", text: "项目不存在或已删除" });
        } else {
          state.error = (err && err.message) || String(err);
          // 读取失败也必须有一条看得见、点得动的出路：重试就是重发这一次 load。
          showNotice({
            kind: "load-failed",
            text: "读不到这条视频的字幕：" + state.error
          });
        }
        paint();
      });
  }

  function loadPeaks(pid, token) {
    if (!wave) return;
    var seq = ++state.peaksSeq;
    var target = pid || state.projectId;
    call("audio.peaks", { project_id: target })
      .then(function (data) {
        if (!samePage(token) || target !== state.projectId || seq !== state.peaksSeq) return;
        wave.setPeaks(data.peaks || [], data.duration_ms || 0);
        wave.setSegments(state.segments, data.duration_ms || 0);
      })
      .catch(function () {
        if (!samePage(token) || target !== state.projectId || seq !== state.peaksSeq) return;
        wave.setSegments(state.segments, 0);
      });
  }

  // ------------------------------------------------------------ 保存

  function markDirty() {
    state.dirty = true;
    updateStatus();
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(save, AUTOSAVE_MS);
  }

  function save() {
    if (!state.dirty) return;
    var pid = state.projectId;
    var token = pageToken;
    var seq = ++state.saveSeq;
    var payload = { project_id: pid, segments: snapshot().segments };
    state.saving = true;
    state.dirty = false;
    updateStatus();
    // 保存串行：同一时刻最多一个 subtitle.save 在飞，旧快照不许后到覆盖新快照（规划 §5.2.5）。
    // 响应回来时已切项目/已销毁：服务端写成功了就不动 UI；失败则 toast，用户在别的页面也要知道。
    state.savePromise = saveChain.then(function () {
      return call("subtitle.save", payload);
    });
    state.savePromise
      .then(function (data) {
        if (pid !== state.projectId || seq !== state.saveSeq || !samePage(token)) return data;
        state.saving = false;
        state.savedAt = new Date().toLocaleTimeString();
        var qc = indexQc(data.qc || []);
        state.qc = qc.map;
        state.issues = qc.issues;
        state.stats = data.stats || state.stats;
        state.error = "";
        updateStatus();
        renderRows(true);
        return data;
      })
      .catch(function (err) {
        if (pid !== state.projectId || !samePage(token)) {
          ui.toast("字幕保存失败：" + ((err && err.message) || err), "error");
          return undefined;
        }
        state.saving = false;
        state.dirty = true;
        state.error = "保存失败：" + ((err && err.message) || err);
        updateStatus();
        return undefined;
      });
    saveChain = state.savePromise.then(function () {}, function () {});
  }

  /**
   * 把当前草稿落盘再返回。切换项目 / 离开页面之前调用：
   * 有在飞的保存先等它结束；等完仍有 dirty 就立即补一次保存；
   * 保存失败（dirty 仍为真）reject，调用方负责阻断切换，绝不静默丢草稿。
   */
  function flushDraft() {
    function waitInflight() {
      var flight = state.savePromise;
      if (!flight) return Promise.resolve();
      return flight.catch(function () { /* 失败由下面的 dirty 分支接住 */ });
    }
    return waitInflight().then(function () {
      if (!state.dirty) return undefined;
      save();
      return waitInflight().then(function () {
        if (state.dirty) {
          throw new Error(String(state.error || "").replace(/^保存失败：/, "") || "字幕还没保存成功");
        }
        return undefined;
      });
    });
  }

  /** 走服务端语义操作。成功后整体替换段表与质检。 */
  function runOp(params, options) {
    var opts = options || {};
    if (!opts.skipUndo) pushUndo();
    state.pending += 1;
    updateStatus();
    var pid = state.projectId;
    var token = pageToken;
    return call("subtitle.op", Object.assign({ project_id: pid }, params))
      .then(function (data) {
        state.pending -= 1;
        // 已切项目/已销毁：数据交还调用方，但不再写当前页面（规划 §5.2.6）
        if (pid !== state.projectId || !samePage(token)) return data;
        applyPayload(data);
        if (opts.select) {
          state.selected = {};
          opts.select(state.segments);
        }
        if (opts.active) state.activeId = opts.active(state.segments) || state.activeId;
        state.error = "";
        markDirty();
        renderRows(true);
        wave && wave.setSegments(state.segments, 0);
        updateToolbar();
        if (typeof opts.toast === "string") ui.toast(opts.toast, "success");
        return data;
      })
      .catch(function (err) {
        state.pending -= 1;
        ui.toast("操作失败：" + ((err && err.message) || err), "error");
        if (pid === state.projectId && samePage(token)) updateStatus();
        throw err;
      });
  }

  // ------------------------------------------------------------ 选择与播放头

  function selectedIds() {
    return Object.keys(state.selected);
  }

  function setActive(id, seek) {
    state.activeId = id || "";
    renderRows(true);
    var seg = byId(state.activeId);
    if (seg) {
      if (wave) wave.setActive(seg.id);
      if (seek !== false) seekTo(seg.start_ms);
    }
  }

  function byId(id) {
    for (var i = 0; i < state.segments.length; i++) {
      if (state.segments[i].id === id) return state.segments[i];
    }
    return null;
  }

  function indexOfId(id) {
    for (var i = 0; i < state.segments.length; i++) {
      if (state.segments[i].id === id) return i;
    }
    return -1;
  }

  function seekTo(msValue) {
    if (video && isFinite(msValue)) {
      video.currentTime = Math.max(0, msValue / 1000);
    }
    if (wave) wave.setTime(Number(msValue) || 0);
    syncActiveToTime(Number(msValue) || 0);
  }

  function currentTimeMs() {
    return video ? Math.round((video.currentTime || 0) * 1000) : 0;
  }

  function syncActiveToTime(timeMs) {
    var found = "";
    for (var i = 0; i < state.segments.length; i++) {
      var seg = state.segments[i];
      if (timeMs >= seg.start_ms && timeMs < seg.end_ms) {
        found = seg.id;
        break;
      }
    }
    if (found && found !== state.activeId) {
      state.activeId = found;
      if (wave) wave.setActive(found);
      renderRows(true);
      if (state.follow) scrollToId(found);
    }
  }

  function scrollToId(id) {
    var index = indexOfId(id);
    if (index < 0 || !nodes.listBody) return;
    var top = index * ROW_HEIGHT;
    var view = nodes.listScroll;
    if (!view) return;
    if (top < view.scrollTop || top + ROW_HEIGHT > view.scrollTop + view.clientHeight) {
      view.scrollTop = Math.max(0, top - view.clientHeight / 2);
    }
  }

  // ------------------------------------------------ 项目条与页面生命周期（一级入口改造）

  function samePage(token) {
    return token === pageToken;
  }

  /** 项目级状态整体重置；projects/projectTotal/projectQuery 是列表数据，跨项目共用。 */
  function resetForProject() {
    stopPollers();
    state.project = null;
    state.segments = [];
    state.qc = {};
    state.issues = 0;
    state.stats = null;
    state.selected = {};
    state.activeId = "";
    state.editingId = "";
    state.undo = [];
    state.redo = [];
    state.dirty = false;
    state.saving = false;
    state.savedAt = "";
    state.scrollTop = 0;
    state.follow = true;
    state.loading = false;
    state.error = "";
    state.pending = 0;
    state.optJob = "";
    state.opt = null;
    state.optPending = null;
    state.optExpanded = false;
    state.optPage = 0;
    state.optBusy = false;
    state.transJob = "";
    state.trans = null;
    state.transBusy = false;
    state.translations = [];
    state.expJob = "";
    state.expBusy = false;
    state.expResult = null;
    state.transLayout = "";
  }

  /** 播放器与波形随页面走：离开/重进/换项目都重建，不允许出现"没有播放器"（规划 §4.7）。 */
  function disposeMedia() {
    if (video) {
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch (err) {
        /* 元素已分离时这些调用可能抛，清引用即可 */
      }
    }
    video = null;
    videoProjectId = "";
    wave = null;
  }

  function detachResize() {
    if (resizeHandler) {
      window.removeEventListener("resize", resizeHandler);
      resizeHandler = null;
    }
  }

  function showNotice(next) {
    notice = next || null;
  }

  /**
   * 把 warnings 里的 THINKING_NOT_SUPPRESSED 翻成一句人话。
   * 后端可能给字符串，也可能给 { code, reasoning_tokens, message }，两种都认。
   * 返回空串表示没有这条警告，调用方据此决定要不要画黄条。
   */
  function thinkingWarnText(warnings) {
    if (!Array.isArray(warnings)) return "";
    for (var i = 0; i < warnings.length; i++) {
      var item = warnings[i];
      if (!item || typeof item !== "object" || item.code !== "THINKING_NOT_SUPPRESSED") continue;
      var tokens = typeof item.reasoning_tokens === "number" ? item.reasoning_tokens : 0;
      var head = tokens > 0
        ? "已要求关闭思考，但服务端仍统计到 " + tokens + " 个思考 token"
        : "已要求关闭思考，但服务端仍有思考 token 计入";
      return head + "，该端点可能不识别这个参数。";
    }
    return "";
  }

  /** 空态/错误卡片：带行动按钮的三种提示；普通错误走 state.error 的纯文本分支。 */
  function paintNotice() {
    var host = document.getElementById("sub-notice");
    if (!host) return;
    host.textContent = "";
    // 思考未被抑制：这是「能跑但话费在涨」的提醒，用黄条、不挡操作，绝不走红色错误样式。
    if (state.warnBanner) {
      host.appendChild(h("div", { class: "callout callout--warn callout--soft" }, [
        h("span", { text: state.warnBanner })
      ]));
    }
    var grid = host.parentElement ? host.parentElement.querySelector(".sub-grid") : null;
    if (!notice) {
      if (grid) grid.style.display = "";
      return;
    }
    if (grid && notice.kind === "no-projects") grid.style.display = "none";
    var alertAttr = (notice.kind === "projects-failed" || notice.kind === "load-failed" || notice.kind === "switch-failed") ? "alert" : null;
    var card = h("div", { class: "callout callout--warn", role: alertAttr }, [h("span", { text: notice.text })]);
    if (notice.kind === "no-projects") {
      card.appendChild(h("button", {
        class: "btn btn--ghost", type: "button", text: "去素材库",
        onclick: function () { WB.router.go("library"); }
      }));
    } else if (notice.kind === "projects-failed") {
      card.appendChild(h("button", {
        class: "btn btn--ghost", type: "button", text: "重试",
        onclick: function () { showNotice(null); init(pageToken); }
      }));
    } else if (notice.kind === "project-missing") {
      card.appendChild(h("button", {
        class: "btn btn--ghost", type: "button", text: "回素材库",
        onclick: function () { WB.router.go("library"); }
      }));
    } else if (notice.kind === "no-transcript") {
      card.appendChild(h("button", {
        class: "btn btn--ghost", type: "button", text: "去转录",
        onclick: function () { WB.router.go("library", { project: state.projectId }); }
      }));
    } else if (notice.kind === "load-failed") {
      card.appendChild(h("button", {
        class: "btn btn--ghost", type: "button", text: "重试",
        onclick: function () { showNotice(null); load(pageToken); }
      }));
    }
    host.appendChild(card);
  }

  function projectLabel(item) {
    var label = (item && item.title) || (item && item.id) || "";
    if (item && item.has_transcript === false) label += "（无字幕）";
    return label;
  }

  function paintProjectBar() {
    var selectEl = nodes.projectSelect || document.getElementById("sub-project-select");
    var countEl = nodes.projectCount || document.getElementById("sub-project-count");
    var revealBtn = nodes.reveal || document.getElementById("sub-reveal");
    if (selectEl) {
      selectEl.textContent = "";
      var titles = {};
      state.projects.forEach(function (item) {
        var key = item.title || "";
        titles[key] = (titles[key] || 0) + 1;
      });
      state.projects.forEach(function (item) {
        var label = projectLabel(item);
        // 同名标题用 id 后 4 位消歧，用户才知道选的是哪一条
        if (titles[item.title || ""] > 1) label += " · " + String(item.id || "").slice(-4);
        selectEl.appendChild(h("option", {
          value: item.id,
          text: label,
          selected: item.id === state.projectId ? "selected" : null
        }));
      });
      if (state.projectId && !state.projects.some(function (item) { return item.id === state.projectId; })) {
        // 当前项目在搜索词/分页外：补一个占位 option 保持选中，不静默换项目
        var fallback = (state.project && state.project.title) || state.projectId;
        selectEl.appendChild(h("option", {
          value: state.projectId,
          text: fallback,
          selected: "selected"
        }));
      }
      selectEl.disabled = state.projectLoading || !state.projects.length;
    }
    if (countEl) {
      if (state.projectLoading) countEl.textContent = "读取项目列表…";
      else if (!state.projectTotal) countEl.textContent = "";
      else if (state.projectTotal > state.projects.length) {
        countEl.textContent = "共 " + state.projectTotal + " 个，输入关键词搜索";
      } else {
        countEl.textContent = "共 " + state.projectTotal + " 个项目";
      }
    }
    if (revealBtn) {
      var root = state.project && state.project.root_dir;
      revealBtn.disabled = !root;
      revealBtn.title = root ? "在资源管理器里打开这个项目的根目录" : "这个项目没有记录根目录";
    }
  }

  /** 搜索（防抖后）只重建 options，不动输入框——否则焦点会丢（规划 §4.2）。 */
  function loadProjectOptions(query, token) {
    state.projectQuery = query || "";
    state.projectLoading = true;
    paintProjectBar();
    call("library.list", { query: state.projectQuery, limit: 50, offset: 0 })
      .then(function (data) {
        if (!samePage(token)) return;
        state.projectLoading = false;
        state.projects = (data && data.items) || [];
        state.projectTotal = (data && data.total) || state.projects.length;
        paintProjectBar();
        if (state.projectId && !state.projects.some(function (item) { return item.id === state.projectId; })) {
          // 当前项目在搜索词外：单独拉它的资料插回首位，保持选中
          call("library.get", { id: state.projectId })
            .then(function (detail) {
              if (!samePage(token) || state.projectQuery !== (query || "")) return;
              var project = detail && detail.project;
              if (project && !state.projects.some(function (item) { return item.id === project.id; })) {
                state.projects.unshift(project);
                paintProjectBar();
              }
            })
            .catch(function () {
              /* 拉不回详情就靠 paintProjectBar 的占位 option 兜底，不打断搜索 */
            });
        }
      })
      .catch(function (err) {
        if (!samePage(token)) return;
        state.projectLoading = false;
        showNotice({ text: "项目列表搜索失败：" + ((err && err.message) || err) });
        paintNotice();
        paintProjectBar();
      });
  }

  function defaultProjectId(items) {
    for (var i = 0; i < items.length; i++) {
      if (items[i].has_transcript === true) return items[i].id;
    }
    return items.length ? items[0].id : "";
  }

  /** 切换项目：先落盘旧草稿，失败阻断并回弹；成功走 replace，不产生历史条目（规划 §4.5）。 */
  function switchProject(nextId) {
    var selectEl = nodes.projectSelect || document.getElementById("sub-project-select");
    if (!nextId || nextId === state.projectId) {
      if (selectEl) selectEl.value = state.projectId;
      return;
    }
    var oldId = state.projectId;
    var searchEl = nodes.projectSearch || document.getElementById("sub-project-search");
    var revealBtn = nodes.reveal || document.getElementById("sub-reveal");
    if (selectEl) selectEl.disabled = true;
    if (searchEl) searchEl.disabled = true;
    if (revealBtn) revealBtn.disabled = true;
    if (nodes.status) nodes.status.textContent = "保存中…";
    flushDraft()
      .then(function () {
        if (!samePage(pageToken)) return;
        WB.router.replace("subtitles", { project: nextId });
      })
      .catch(function (err) {
        if (!samePage(pageToken)) return;
        // 外壳里的 error 文案只在 render 时评估，paint() 不重建外壳——
        // 切换失败这种"页中途出现"的提示必须走 notice 容器（paintNotice 会重画）。
        showNotice({
          kind: "switch-failed",
          text: "切换失败：字幕还没保存成功（" + ((err && err.message) || err) + "）"
        });
        if (selectEl) {
          selectEl.disabled = false;
          selectEl.value = oldId;
        }
        if (searchEl) searchEl.disabled = false;
        paintNotice();
        paintProjectBar();
        paint();
      });
  }

  /** 「在文件夹中显示」：只传 root_dir；失败让 WB.rpc 默认 toast 后端原话（规划 §4.4）。 */
  function revealProject() {
    var root = state.project && state.project.root_dir;
    if (!root) return;
    WB.rpc("fs.reveal", { path: root }).catch(function () { /* 默认已 toast */ });
  }

  /** 进入页面后的总入口：先拿项目列表，再决定进哪个项目（规划 §4.3）。 */
  function init(token) {
    state.projectLoading = true;
    paintProjectBar();
    call("library.list", { query: state.projectQuery, limit: 50, offset: 0 })
      .then(function (data) {
        if (!samePage(token)) return;
        state.projectLoading = false;
        state.projects = (data && data.items) || [];
        state.projectTotal = (data && data.total) || state.projects.length;
        if (!state.projects.length) {
          showNotice({
            kind: "no-projects",
            text: "还没有项目。先去「新建任务」下载，或在「素材库」导入本地视频。"
          });
          paint();
          return;
        }
        if (!state.projectId) {
          var first = defaultProjectId(state.projects);
          if (first) {
            // 无参数进入：自动选默认项目并替换当前历史条目，由路由重渲染完整页面
            WB.router.replace("subtitles", { project: first });
            return;
          }
        }
        paint();
        load(token);
      })
      .catch(function (err) {
        if (!samePage(token)) return;
        state.projectLoading = false;
        showNotice({ kind: "projects-failed", text: "项目列表加载失败：" + ((err && err.message) || err) });
        paint();
      });
  }

  /** 离开页面：停定时器、补存草稿、拆播放器与 resize 监听（规划 §4.8）。 */
  function destroy() {
    pageToken += 1;
    stopPollers();
    window.clearTimeout(saveTimer);
    if (state.dirty && state.projectId) {
      var payload = { project_id: state.projectId, segments: snapshot().segments };
      state.dirty = false;
      saveChain = saveChain
        .then(function () { return call("subtitle.save", payload); })
        .then(function () {}, function (err) {
          ui.toast("字幕保存失败：" + ((err && err.message) || err), "error");
        });
    }
    disposeMedia();
    detachResize();
  }

  // ------------------------------------------------------------ 渲染：外壳

  function render(ctx) {
    pageToken += 1;
    var token = pageToken;
    showNotice(null);
    disposeMedia();
    detachResize();
    window.clearTimeout(saveTimer);
    resetForProject();
    nodes = {};
    state.projectId = (ctx && ctx.params && ctx.params.project) || "";

    var page = h("div", { class: "page page--subtitles" }, [
      h("header", { class: "page__head" }, [
        h("div", {}, [
          h("h1", { class: "page__title", text: "字幕编辑器" }),
          h("p", { class: "page__hint", text: "双击改字，S 分割，M 合并，Ctrl+Z 撤销" })
        ]),
        h("div", { class: "page__actions sub-toolbar" }, toolbar())
      ]),
      h("div", { class: "sub-projects" }, [
        h("label", { class: "sum-fld sub-projects__pick" }, [
          h("span", { class: "k", text: "项目" }),
          h("select", { id: "sub-project-select" })
        ]),
        h("label", { class: "sum-fld sub-projects__search" }, [
          h("span", { class: "k", text: "搜索" }),
          h("input", { id: "sub-project-search", type: "search", placeholder: "标题 / UP / BV 号" })
        ]),
        h("button", {
          id: "sub-reveal",
          class: "sum-ghost",
          type: "button",
          text: "在文件夹中显示",
          onclick: revealProject
        }),
        h("span", { id: "sub-project-count", class: "muted", text: "" })
      ]),
      h("div", { id: "sub-notice" }),
      h("div", { class: "sub-grid" }, [
        h("section", { class: "card card--flat sub-stage" }, [
          h("div", { class: "sub-stage__video", id: "sub-video" }),
          h("div", { class: "wave" }, [
            h("canvas", { class: "wave__canvas", id: "sub-wave" }),
            h("div", { class: "wave__legend", id: "sub-ticks" })
          ]),
          h("div", { class: "sub-stage__foot" }, [
            h("span", { class: "mono", id: "sub-time", text: "0:00.000" }),
            h("span", { class: "muted", id: "sub-note", text: "" })
          ])
        ]),
        h("section", { class: "card card--flat sub-list" }, [
          h("div", { class: "sub-list__head" }, [
            h("span", { text: "时间" }),
            h("span", { text: "文本" }),
            h("span", { class: "ta-r", text: "质检" })
          ]),
          h("div", { class: "sub-list__scroll", id: "sub-scroll", tabindex: "0" }, [
            h("div", { class: "sub-list__inner", id: "sub-inner" })
          ])
        ])
      ]),
      h("footer", { class: "sub-status" }, [
        h("span", { id: "sub-status-text", text: "就绪" }),
        h("span", { class: "sub-status__spacer" }),
        h("span", { id: "sub-stats", class: "mono", text: "" })
      ]),
      h("div", { class: "sub-opt", id: "sub-split", hidden: "hidden" }),
      h("div", { class: "sub-opt", id: "sub-opt", hidden: "hidden" }),
      h("div", { class: "sub-opt", id: "sub-trans", hidden: "hidden" }),
      h("div", { class: "sub-opt", id: "sub-export", hidden: "hidden" })
    ]);

    nodes.page = page;
    window.setTimeout(function () {
      if (!samePage(token)) return;
      nodes.listScroll = document.getElementById("sub-scroll");
      nodes.listBody = document.getElementById("sub-inner");
      nodes.status = document.getElementById("sub-status-text");
      nodes.stats = document.getElementById("sub-stats");
      nodes.time = document.getElementById("sub-time");
      nodes.note = document.getElementById("sub-note");
      nodes.projectSelect = document.getElementById("sub-project-select");
      nodes.projectSearch = document.getElementById("sub-project-search");
      nodes.projectCount = document.getElementById("sub-project-count");
      nodes.reveal = document.getElementById("sub-reveal");
      var canvas = document.getElementById("sub-wave");
      if (canvas && WB.waveform) {
        wave = WB.waveform.mount(canvas, { onSeek: function (value) { seekTo(value); } });
        // 保存 handler 引用，离开页面时拆掉；旧写法每次进入都挂一个新的，从不移除
        resizeHandler = function () { wave && wave.resize(); };
        window.addEventListener("resize", resizeHandler);
      }
      if (nodes.listScroll) {
        nodes.listScroll.addEventListener("scroll", function () {
          state.scrollTop = nodes.listScroll.scrollTop;
          renderRows(false);
        });
        nodes.listScroll.addEventListener("keydown", onKeyDown);
      }
      if (nodes.projectSelect) {
        nodes.projectSelect.addEventListener("change", function () {
          switchProject(nodes.projectSelect.value);
        });
      }
      if (nodes.projectSearch) {
        var searchTimer = 0;
        nodes.projectSearch.addEventListener("input", function () {
          window.clearTimeout(searchTimer);
          searchTimer = window.setTimeout(function () {
            loadProjectOptions(nodes.projectSearch.value.trim(), token);
          }, 250);
        });
      }
      mountTicks();
      paint();
      init(token);
    }, 0);

    return page;
  }

  function toolbar() {
    function btn(text, title, onclick, extraClass) {
      return h("button", {
        class: "btn " + (extraClass || "btn--ghost"),
        title: title,
        text: text,
        onclick: onclick
      });
    }
    return [
      btn("分割", "在播放头处把当前段切成两段（S）", doSplit),
      btn("合并", "把选中的相邻段合成一段（M）", doMerge),
      btn("删除", "删除选中的段（Del）", doDelete, "btn--ghost btn--danger"),
      btn("平移", "把选中段（不选=全部）整体前后移", doShift),
      btn("替换", "批量查找替换（Ctrl+F）", doReplace),
      btn("撤销", "Ctrl+Z", doUndo),
      btn("重做", "Ctrl+Shift+Z", doRedo),
      btn("智能断句", "长句按语义切开（先预览再应用）", doSmartSplit),
      btn("AI 优化", "用大模型补标点、合并碎句、去口头禅（先预览再应用）", doOptimize),
      btn("回滚优化", "退回上一次「应用优化」之前的版本", doRollback),
      btn("AI 翻译", "机器翻译出译文草稿，逐条确认后才写双语字幕", doTranslate),
      btn("导出", "出 SRT / ASS / VTT，或连视频一起出软字幕、硬字幕", doExport)
    ];
  }

  // ------------------------------------------------------------ AI 优化（P2-04）
  //
  // 流程刻意拆成三步：跑 → 预览 → 应用。中间那步是必须的：模型偶尔会把
  // 一句正常的话改成别的意思，没有预览就等于让用户闭眼签字。

  function optHost() {
    return document.getElementById("sub-opt");
  }

  function setStatus(text) {
    if (nodes.status) nodes.status.textContent = text;
  }

  function isOptimizeEnabled() {
    var sub = WB.state && WB.state.settings && WB.state.settings.subtitle;
    return !(sub && sub.optimize === false);
  }

  function defaultExportDir() {
    var storage = WB.state && WB.state.settings && WB.state.settings.storage;
    return String((storage && storage.export_dir) || "").trim();
  }

  function rememberTranslation(lang, status) {
    var code = String(lang || "").trim();
    if (!code) return;
    var nextStatus = status || "draft";
    for (var i = 0; i < state.translations.length; i += 1) {
      if (state.translations[i] && state.translations[i].language === code) {
        if (nextStatus === "confirmed") state.translations[i].status = "confirmed";
        return;
      }
    }
    state.translations.push({ language: code, status: nextStatus });
  }

  function formatFailedItems(failed) {
    return (failed || []).map(function (f) {
      var head = [f && f.code ? f.code : "", f && f.message ? f.message : ""].filter(Boolean).join(" ");
      var det = f && f.detail ? String(f.detail).trim().slice(0, 120) : "";
      return det ? (head ? head + "（" + det + "）" : det) : head;
    }).filter(Boolean).join("；");
  }

  function doOptimize() {
    if (!isOptimizeEnabled() || !state.projectId || state.optBusy) return;
    if (state.optPending) {
      var host = optHost();
      if (host && host.hidden) {
        paintOpt({ phase: "summary" });
        return;
      }
    }
    startFreshOptimize();
  }

  function startFreshOptimize() {
    if (!isOptimizeEnabled() || !state.projectId || state.optBusy) return;
    state.optBusy = true;
    state.opt = null;
    state.optExpanded = false;
    state.optPage = 0;
    paintOpt({ phase: "running", message: "正在让模型读字幕…" });
    setStatus("AI 优化中…");
    WB.rpc("subtitle.optimize", optimizeParams())
      .then(function (data) {
        state.optJob = (data && data.job && data.job.id) || "";
        if (!state.optJob) throw new Error("没有拿到任务编号");
        pollOpt(state.optJob, state.projectId, pageToken);
      })
      .catch(function (err) {
        state.optBusy = false;
        setStatus("就绪");
        paintOpt({ phase: "error", message: optErrorText(err) });
      });
  }

  /**
   * 优化的请求参数。
   * batch_size 传 0 = 不写死批大小，交给服务端按当前模型的画像（上下文长度）自己算；
   * 前端写死 30 会在长上下文模型上白拆成很多批，在短上下文模型上又可能超长。
   */
  function optimizeParams() {
    var params = {
      project_id: state.projectId,
      batch_size: 0
    };
    if (state.optExtra) params.extra_context = state.optExtra;
    return params;
  }

  /** 只补跑上一轮失败的批，成功的那部分不再重算，也不覆盖已有结果。 */
  function retryFailedBatches(btn, prevJobId) {
    if (!isOptimizeEnabled() || !state.projectId || state.optBusy || !prevJobId) return;
    state.optBusy = true;
    paintOpt({ phase: "running", message: "正在重跑上一轮失败的批…" });
    setStatus("AI 优化中…");
    var params = optimizeParams();
    params.retry_job_id = prevJobId;
    WB.rpc("subtitle.optimize", params)
      .then(function (data) {
        state.optJob = (data && data.job && data.job.id) || "";
        if (!state.optJob) throw new Error("没有拿到任务编号");
        pollOpt(state.optJob, state.projectId, pageToken);
      })
      .catch(function (err) {
        state.optBusy = false;
        setStatus("就绪");
        if (btn) btn.disabled = false;
        paintOpt({ phase: "error", message: optErrorText(err) });
      });
  }

  function optErrorText(err) {
    var code = (err && err.code) || "";
    if (code === "LLM_NOT_CONFIGURED") return "还没配置大模型。去 设置 → 模型 填好接口地址与 Key，再回来点「AI 优化」。";
    return (err && err.message) || "优化失败";
  }

  function buildOptState(jobId, result) {
    var changes = (result && result.changes) || [];
    var accepted = {};
    changes.forEach(function (c) { accepted[c.id] = true; });
    return {
      jobId: jobId || "",
      changes: changes,
      failed: (result && result.failed) || [],
      model: (result && result.model) || "",
      accepted: accepted
    };
  }

  /** 把一份已完整的优化结果画成预览；普通跑和「失败批重试后取回原任务」共用。 */
  function showOptimizeResult(jid, result) {
    var changes = (result && result.changes) || [];
    if (!changes.length) {
      paintOpt({
        phase: "empty",
        message: "模型没提出改动" + (result && result.failed && result.failed.length ? "（有 " + result.failed.length + " 批失败）" : ""),
        result: result
      });
      return;
    }
    state.opt = buildOptState(jid, result);
    state.optPending = {
      job_id: jid,
      model: result.model || "",
      changed: changes.length,
      applicable: changes.length,
      stale: 0,
      failed: result.failed || [],
      failed_count: (result.failed || []).length
    };
    state.optPage = 0;
    if (changes.length > OPT_PAGE_SIZE) {
      state.optExpanded = false;
      paintOpt({ phase: "summary" });
    } else {
      state.optExpanded = true;
      paintOpt({ phase: "preview" });
    }
  }

  function pollOpt(jobId, pid, token) {
    var targetJob = jobId || state.optJob;
    if (!targetJob) return;
    pid = pid || state.projectId;
    token = (token === undefined) ? pageToken : token;
    if (optPoller) { optPoller.stop(); optPoller = null; }
    optPoller = WB.poll.watchJob(targetJob, {
      fastMs: 700,
      isAlive: function () {
        var alive = samePage(token) && pid === state.projectId;
        if (!alive && state.optJob === targetJob) {
          state.optBusy = false;
          state.optJob = "";
        }
        return alive;
      },
      onProgress: function (job, meta) {
        var pct = Math.round(((job && job.progress) || 0) * 100);
        var stage = job && job.stage ? " · " + job.stage : "";
        var tail = meta && meta.slow ? " · 已跑 " + meta.elapsedMin + " 分钟" : "";
        paintOpt({ phase: "running", message: "已处理 " + pct + "%" + stage + tail });
      },
      onDetached: function (_job, meta) {
        state.optBusy = false;
        setStatus("就绪");
        paintOpt({
          phase: "detached",
          message: "任务仍在后台运行（已跑约 " + ((meta && meta.elapsedMin) || 1) +
            " 分钟，可在任务中心查看进度）。完成后回到本页即可应用结果。"
        });
      },
      onError: function (err) {
        state.optBusy = false;
        setStatus("就绪");
        paintOpt({ phase: "error", message: (err && err.message) || "查不到任务状态" });
      },
      onSettled: function (status, job) {
        optPoller = null;
        state.optBusy = false;
        setStatus("就绪");
        if (status === "failed" || status === "canceled") {
          paintOpt({
            phase: "error",
            message: (job && job.error_message) || (status === "canceled" ? "已取消" : "优化失败")
          });
          return;
        }
        var result = (job && job.result) || {};
        // 服务端说关了思考却仍在计思考 token：黄条提醒，不挡操作
        state.warnBanner = thinkingWarnText(result.warnings);
        paintNotice();
        if (result.auto_applied) {
          state.opt = null;
          state.optPending = null;
          call("subtitle.get", { project_id: pid }).then(function (data) {
            if (!samePage(token) || pid !== state.projectId) return;
            if (data) applyPayload(data);
            renderRows(true);
            wave && wave.setSegments(state.segments, 0);
            updateStatus();
            updateToolbar();
            if (result.failed && result.failed.length) {
              paintOpt({
                phase: "empty",
                message: "已自动应用 " + (result.applied || 0) + " 段改动（有 " +
                  result.failed.length + " 批失败，对应段保持原文）",
                result: result
              });
            } else {
              closeOpt();
            }
            WB.toast("AI 优化已自动应用（" + (result.applied || 0) + " 段），可随时「回滚优化」", "success");
          }).catch(function () {
            closeOpt();
            WB.toast("AI 优化已自动应用，刷新页面即可看到最新字幕", "success");
          });
          return;
        }
        var jid = (job && job.id) || targetJob;
        var mergedInto = String(result.merged_into || "");
        if (mergedInto) {
          // 失败批重试只把新改动写回原任务，重试 job 自己只带这一批。
          // 预览和「全部应用」必须回到被合并的原任务读完整草稿，否则成功批会丢。
          WB.rpc("job.get", { id: mergedInto }, { silent: true }).then(function (prev) {
            if (!samePage(token) || pid !== state.projectId) return;
            var prevResult = (prev && prev.result) || {};
            var merged = Object.assign({}, prevResult);
            merged.changes = prevResult.changes || [];
            merged.failed = prevResult.failed || [];
            merged.model = prevResult.model || result.model || "";
            merged.warnings = result.warnings || prevResult.warnings || [];
            // 应用/忽略/再次重试都针对被合并的原任务；重试子任务只用来轮询。
            showOptimizeResult(mergedInto, merged);
          }).catch(function () {
            // 原任务读不回来时，重试子任务只含这一批改动；不能把它当成完整草稿，
            // 否则 apply / dismiss 会落到子任务并丢掉原任务里已成功的改动。
            if (!samePage(token) || pid !== state.projectId) return;
            closeOpt();
            WB.toast("原任务读取失败，这批重试结果没有应用；请刷新后重试", "error");
          });
          return;
        }
        showOptimizeResult(jid, result);
      }
    });
  }

  function openOptDetails(btn) {
    if (!state.optPending || state.optBusy) return;
    var jid = state.optPending.job_id || "";
    if (state.opt && state.opt.jobId === jid && state.opt.changes && state.opt.changes.length) {
      state.optExpanded = true;
      state.optPage = 0;
      paintOpt({ phase: "preview" });
      return;
    }
    if (!jid) return;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "读取中…";
    }
    WB.rpc("job.get", { id: jid }, { silent: true })
      .then(function (data) {
        var job = (data && data.job) || data || {};
        var result = job.result || {};
        var changes = result.changes || [];
        if (!changes.length) {
          if (btn) {
            btn.disabled = false;
            btn.textContent = "查看明细";
          }
          WB.toast("这条优化任务没有可查看的改动明细", "warning");
          return;
        }
        state.opt = buildOptState(jid, result);
        state.optExpanded = true;
        state.optPage = 0;
        paintOpt({ phase: "preview" });
      })
      .catch(function (err) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = "查看明细";
        }
        WB.toast((err && err.message) || "读取优化明细失败", "error");
      });
  }

  /**
   * 「补充术语/背景」折叠块，优化与翻译两处共用。
   * 值存在 state 里（optExtra / transExtra），因为每次重画都会重建 DOM；
   * 默认折叠、默认空串 —— 不填就跟以前完全一样。
   */
  function extraContextDetails(domId, value, onInput) {
    var area = h("textarea", {
      class: "textarea",
      id: domId,
      rows: "3",
      placeholder: "例：专有名词写法、人物称谓、本次视频的领域背景"
    });
    area.value = value || "";
    area.addEventListener("input", function () {
      onInput(area.value);
    });
    return h("details", { class: "sub-opt__details" }, [
      h("summary", { text: "补充术语/背景（仅本次生效）" }),
      area
    ]);
  }

  function paintOpt(view) {
    var host = optHost();
    if (!host) return;
    host.hidden = false;
    host.textContent = "";

    var head = h("div", { class: "sub-opt__head" }, [
      h("strong", { text: "AI 字幕优化" }),
      h("span", { class: "muted", id: "sub-opt-note", text: "" })
    ]);
    host.appendChild(head);

    if (view.phase === "running" || view.phase === "detached") {
      host.appendChild(h("p", { class: "muted", text: view.message || "处理中…" }));
      host.appendChild(h("button", { class: "btn btn--ghost", text: "收起", onclick: closeOpt }));
      return;
    }
    if (view.phase === "error" || view.phase === "empty") {
      host.appendChild(h("p", { class: "callout callout--warn", text: view.message || "" }));
      if (view.result && view.result.failed && view.result.failed.length) {
        host.appendChild(
          h("p", { class: "muted", text: "失败原因（这些段保持原文）：" + formatFailedItems(view.result.failed) })
        );
      }
      host.appendChild(h("button", { class: "btn btn--ghost", text: "收起", onclick: closeOpt }));
      return;
    }

    var note = head.querySelector("#sub-opt-note");

    if (view.phase === "summary") {
      var pend = state.optPending || {};
      var applicable = Number(pend.applicable != null ? pend.applicable : pend.changed) || 0;
      var stale = Number(pend.stale) || 0;
      var failedCount = Number(pend.failed_count != null ? pend.failed_count : (pend.failed || []).length) || 0;
      if (note) {
        note.textContent = "待应用 " + applicable + " 段改动 · 模型 " + (pend.model || "未知") +
          (stale ? " · " + stale + " 段已人工修改（自动跳过）" : "") +
          (failedCount ? " · " + failedCount + " 批失败（原文保留）" : "");
      }
      if (failedCount && pend.failed && pend.failed.length) {
        host.appendChild(
          h("p", { class: "muted", text: "失败原因（这些段保持原文）：" + formatFailedItems(pend.failed) })
        );
      }
      host.appendChild(extraContextDetails("sub-opt-extra", state.optExtra, function (val) {
        state.optExtra = val;
      }));
      var detailBtn = h("button", {
        class: "btn btn--ghost",
        id: "sub-opt-details",
        text: "查看明细",
        onclick: function () { openOptDetails(detailBtn); }
      });
      var dismissBtn = h("button", {
        class: "btn btn--ghost",
        id: "sub-opt-dismiss",
        text: "忽略",
        onclick: function () { dismissOpt(dismissBtn); }
      });
      var applyAllBtn = h("button", {
        class: "btn btn--primary",
        id: "sub-opt-apply-all",
        text: "全部应用",
        onclick: function () { applyOpt(applyAllBtn, true); }
      });
      var barItems = [];
      // 上一轮有失败批时给一条「只补跑这些批」的路，省得整份重来。
      // 拿不到上一轮 job_id 就不画这个按钮 —— 编不出 job_id 的重试是假的。
      if (failedCount && pend.job_id) {
        var retryBtn = h("button", {
          class: "btn btn--ghost",
          id: "sub-opt-retry-failed",
          text: "仅重跑失败批（" + failedCount + " 批）",
          onclick: function () { retryFailedBatches(retryBtn, pend.job_id); }
        });
        barItems.push(retryBtn);
      }
      barItems.push(
        h("button", {
          class: "btn btn--ghost",
          id: "sub-opt-rerun",
          text: "重新优化",
          onclick: startFreshOptimize
        }),
        h("span", { class: "sub-status__spacer" }),
        dismissBtn,
        detailBtn,
        applyAllBtn
      );
      host.appendChild(h("div", { class: "sub-opt__bar" }, barItems));
      return;
    }

    var allChanges = (state.opt && state.opt.changes) || [];
    var totalPages = Math.max(1, Math.ceil(allChanges.length / OPT_PAGE_SIZE));
    var curPage = Math.max(0, Math.min(state.optPage || 0, totalPages - 1));
    state.optPage = curPage;
    var startIdx = curPage * OPT_PAGE_SIZE;
    var pageChanges = allChanges.slice(startIdx, startIdx + OPT_PAGE_SIZE);

    var list = h("div", { class: "sub-opt__list" });
    pageChanges.forEach(function (change) {
      var box = h("input", {
        type: "checkbox",
        checked: "checked",
        onchange: function (ev) {
          state.opt.accepted[change.id] = !!ev.target.checked;
          refreshOptCount();
        }
      });
      box.checked = !!state.opt.accepted[change.id];
      list.appendChild(
        h("div", { class: "sub-opt__row" }, [
          box,
          h("span", { class: "mono sub-opt__time", text: fmtShort(change.start_ms) }),
          h("span", { class: "sub-opt__before", text: change.before || "（空）" }),
          h("span", { class: "sub-opt__arrow", text: "→" }),
          h("span", { class: "sub-opt__after", text: change.kind === "merge" ? "（并入上一句）" : (change.after || "（清空）") })
        ])
      );
    });
    host.appendChild(list);

    if (note) {
      var optFailDetail = state.opt.failed.length ? formatFailedItems(state.opt.failed) : "";
      note.textContent = allChanges.length + " 段有改动 · 模型 " + (state.opt.model || "未知") +
        (state.opt.failed.length
          ? " · " + state.opt.failed.length + " 批失败（这些段保持原文" + (optFailDetail ? "：" + optFailDetail : "") + "）"
          : "");
    }

    var count = h("span", { class: "muted", text: "" });
    var pageToggleBtn = totalPages > 1 ? h("button", {
      class: "btn btn--ghost",
      id: "sub-opt-page-toggle",
      text: "取消本页",
      onclick: function () {
        var allChecked = pageChanges.every(function (c) { return !!state.opt.accepted[c.id]; });
        pageChanges.forEach(function (c) { state.opt.accepted[c.id] = !allChecked; });
        paintOpt({ phase: "preview" });
      }
    }) : null;
    function refreshOptCount() {
      var n = Object.keys(state.opt.accepted).filter(function (k) { return state.opt.accepted[k]; }).length;
      count.textContent = "已选 " + n + " / " + allChanges.length;
      applyBtn.disabled = n === 0;
      if (pageToggleBtn) {
        var allChecked = pageChanges.every(function (c) { return !!state.opt.accepted[c.id]; });
        pageToggleBtn.textContent = allChecked ? "取消本页" : "全选本页";
      }
    }
    var applyBtn = h("button", {
      class: "btn btn--primary",
      text: "应用所选",
      onclick: function () { applyOpt(applyBtn, false); }
    });
    var barItems = [count];
    if (totalPages > 1) {
      barItems.push(
        h("span", { class: "sub-opt__pager" }, [
          h("button", {
            class: "btn btn--ghost",
            id: "sub-opt-prev",
            text: "上一页",
            disabled: curPage <= 0 ? "disabled" : null,
            onclick: function () { state.optPage = curPage - 1; paintOpt({ phase: "preview" }); }
          }),
          h("span", {
            class: "mono",
            id: "sub-opt-page-info",
            text: "第 " + (curPage + 1) + " / " + totalPages + " 页"
          }),
          h("button", {
            class: "btn btn--ghost",
            id: "sub-opt-next",
            text: "下一页",
            disabled: curPage >= totalPages - 1 ? "disabled" : null,
            onclick: function () { state.optPage = curPage + 1; paintOpt({ phase: "preview" }); }
          }),
          pageToggleBtn
        ])
      );
    }
    barItems.push(h("span", { class: "sub-status__spacer" }));
    if (state.optPending) {
      barItems.push(
        h("button", {
          class: "btn btn--ghost",
          id: "sub-opt-collapse",
          text: "收起明细",
          onclick: function () { state.optExpanded = false; paintOpt({ phase: "summary" }); }
        })
      );
      barItems.push(
        h("button", {
          class: "btn btn--ghost",
          text: "忽略",
          onclick: function (ev) { dismissOpt(ev.target); }
        })
      );
    } else {
      barItems.push(h("button", { class: "btn btn--ghost", text: "全部取消", onclick: closeOpt }));
    }
    barItems.push(applyBtn);
    host.appendChild(h("div", { class: "sub-opt__bar" }, barItems));
    refreshOptCount();
  }

  function applyOpt(btn, applyAll) {
    if (state.optBusy) return;
    var jid = (state.opt && state.opt.jobId) || (state.optPending && state.optPending.job_id) || "";
    var payload = {
      project_id: state.projectId,
      skip_stale: !!(state.optPending && state.optPending.stale > 0)
    };
    if (jid) payload.job_id = jid;
    if (!applyAll) {
      if (!state.opt) return;
      var ids = Object.keys(state.opt.accepted).filter(function (k) { return state.opt.accepted[k]; });
      if (!ids.length) return;
      payload.changes = state.opt.changes;
      payload.accepted_ids = ids;
    } else if (state.opt && state.opt.changes) {
      // 重试子任务的 result 只带重试批；完整草稿在 state.opt 里，必须显式交给后端。
      payload.changes = state.opt.changes;
    }
    var origLabel = btn ? btn.textContent : "";
    state.optBusy = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "应用中…";
    }
    WB.rpc("subtitle.optimize.apply", payload)
      .then(function (data) {
        state.optBusy = false;
        state.opt = null;
        state.optPending = null;
        state.optExpanded = false;
        state.optPage = 0;
        state.undo.push(snapshot());
        state.segments = (data && data.segments) || state.segments;
        var qc = indexQc((data && data.qc) || []);
        state.qc = qc.map;
        state.issues = qc.issues;
        state.stats = (data && data.stats) || state.stats;
        state.redo = [];
        state.dirty = false;
        closeOpt();
        renderRows(true);
        wave && wave.setSegments(state.segments, 0);
        updateStatus();
        updateToolbar();
        var skipped = (data && data.skipped_stale) || 0;
        var extra = skipped ? "（跳过 " + skipped + " 段已手工修改）" : "";
        WB.toast("已应用 " + ((data && data.applied) || 0) + " 段改动" + extra + "，可随时「回滚优化」", "success");
      })
      .catch(function (err) {
        state.optBusy = false;
        if (btn) {
          btn.disabled = false;
          btn.textContent = origLabel || "应用所选";
        }
        WB.toast((err && err.message) || "应用失败", "error");
      });
  }

  function dismissOpt(btn) {
    if (!state.projectId || !state.optPending || state.optBusy) return;
    var jid = state.optPending.job_id || "";
    if (!jid) {
      state.optPending = null;
      closeOpt();
      return;
    }
    if (btn) btn.disabled = true;
    WB.rpc("subtitle.optimize.dismiss", { project_id: state.projectId, job_id: jid })
      .then(function () {
        state.optPending = null;
        state.optExpanded = false;
        state.optPage = 0;
        closeOpt();
        WB.toast("已忽略本次优化结果", "info");
      })
      .catch(function (err) {
        if (btn) btn.disabled = false;
        WB.toast((err && err.message) || "忽略失败", "error");
      });
  }

  function doRollback() {
    if (!isOptimizeEnabled() || !state.projectId || state.optBusy) return;
    state.optBusy = true;
    WB.rpc("subtitle.rollback", { id: state.projectId })
      .then(function (data) {
        state.optBusy = false;
        state.undo.push(snapshot());
        state.segments = (data && data.segments) || state.segments;
        var qc = indexQc((data && data.qc) || []);
        state.qc = qc.map;
        state.issues = qc.issues;
        state.stats = (data && data.stats) || state.stats;
        closeOpt();
        // 回滚是整份字幕换掉，断句的待应用快照已经对不上当前内容，一并清掉
        state.splitPending = null;
        state.splitSamples = [];
        closeSplit();
        renderRows(true);
        wave && wave.setSegments(state.segments, 0);
        updateStatus();
        updateToolbar();
        WB.toast("已回到优化前（" + ((data && data.restored_at) || "上一版") + "）", "success");
      })
      .catch(function (err) {
        state.optBusy = false;
        var code = (err && err.code) || "";
        WB.toast(code === "NOT_FOUND" ? "没有可回滚的版本" : ((err && err.message) || "回滚失败"), "warning");
      });
  }

  function closeOpt() {
    state.opt = null;
    var host = optHost();
    if (host) {
      host.hidden = true;
      host.textContent = "";
    }
  }

  // ------------------------------------------------ 智能断句（切句与优化解耦）
  //
  // 和「AI 优化」同一套纪律：跑 → 预览 → 应用，但断句**不自动落库**——
  // 切句会改行数与时间轴，误切比错标点贵得多，所以必须让人先看再点头。
  // 服务端把待应用快照存在 pending_split 里，刷新后还能接着应用。
  function splitHost() {
    return nodes.page && nodes.page.querySelector("#sub-split");
  }

  function closeSplit() {
    var host = splitHost();
    if (host) {
      host.hidden = true;
      host.textContent = "";
    }
  }

  function splitErrorText(err) {
    var code = (err && err.code) || "";
    if (code === "LLM_NOT_CONFIGURED") {
      return "还没配置大模型。去 设置 → AI 填好接口地址与 Key，再回来点「智能断句」。";
    }
    if (code === "NOT_FOUND") {
      return "这条视频还没有字幕，先转录再断句。";
    }
    return (err && err.message) || "断句失败";
  }

  function doSmartSplit() {
    if (!state.projectId || state.splitBusy) return;
    // 已有待应用结果时，按钮先把那份亮出来，别默默再跑一遍盖掉
    if (state.splitPending) {
      var host = splitHost();
      if (host && host.hidden) {
        paintSplit({ phase: "summary" });
        return;
      }
    }
    startSmartSplit();
  }

  function startSmartSplit(allowNoWords) {
    if (!state.projectId || state.splitBusy) return;
    state.splitBusy = true;
    state.splitSamples = [];
    paintSplit({ phase: "running", message: "正在让模型按语义切句…" });
    setStatus("智能断句中…");
    // 不传 = 跟随设置里的「无词级时间戳时」开关；只有用户从跳过面板点
    // 「本次按字数估算切分并重跑」才传 "estimate"，不替用户决定跳过还是估算。
    var params = { project_id: state.projectId };
    if (allowNoWords !== undefined) params.allow_no_words = allowNoWords;
    WB.rpc("subtitle.split", params).then(function (data) {
      state.splitJob = (data && data.job && data.job.id) || "";
      if (!state.splitJob) throw new Error("没有拿到任务编号");
      pollSplit(state.splitJob, state.projectId, pageToken);
    }).catch(function (err) {
      state.splitBusy = false;
      setStatus("就绪");
      paintSplit({ phase: "error", message: splitErrorText(err) });
    });
  }

  function pollSplit(jobId, pid, token) {
    var targetJob = jobId || state.splitJob;
    if (!targetJob) return;
    pid = pid || state.projectId;
    token = (token === undefined) ? pageToken : token;
    if (splitPoller) { splitPoller.stop(); splitPoller = null; }
    splitPoller = WB.poll.watchJob(targetJob, {
      fastMs: 700,
      isAlive: function () {
        var alive = samePage(token) && pid === state.projectId;
        if (!alive && state.splitJob === targetJob) {
          state.splitBusy = false;
          state.splitJob = "";
        }
        return alive;
      },
      onProgress: function (job, meta) {
        var pct = Math.round(((job && job.progress) || 0) * 100);
        var stage = job && job.stage ? " · " + job.stage : "";
        var tail = meta && meta.slow ? " · 已跑 " + meta.elapsedMin + " 分钟" : "";
        paintSplit({ phase: "running", message: "已处理 " + pct + "%" + stage + tail });
      },
      onDetached: function (meta) {
        state.splitBusy = false;
        setStatus("就绪");
        paintSplit({ phase: "detached", message: "任务仍在后台运行（已跑约 " + ((meta && meta.elapsedMin) || 1) + " 分钟，可在任务中心查看进度）。完成后回到本页即可应用结果。" });
      },
      onError: function (err) {
        state.splitBusy = false;
        setStatus("就绪");
        paintSplit({ phase: "error", message: (err && err.message) || "查不到任务状态" });
      },
      onSettled: function (status, job) {
        splitPoller = null;
        state.splitBusy = false;
        setStatus("就绪");
        if (status === "failed" || status === "canceled") {
          paintSplit({ phase: "error", message: (job && job.error_message) || (status === "canceled" ? "已取消" : "断句失败") });
          return;
        }
        var result = (job && job.result) || {};
        // 服务端说关了思考却仍在计思考 token：黄条提醒，不挡操作
        state.warnBanner = thinkingWarnText(result.warnings);
        paintNotice();
        if (result.skipped) {
          // 跳过不是失败：服务端一个字都没改，只解释原因并给一条主动估算的路
          state.splitPending = null;
          state.splitSamples = [];
          paintSplit({ phase: "skipped", message: String(result.reason || "no_word_timestamps") });
          updateToolbar();
          return;
        }
        state.splitSamples = Array.isArray(result.samples) ? result.samples.slice() : [];
        state.splitPending = {
          job_id: targetJob,
          model: result.model || "",
          before_count: result.before_count || 0,
          after_count: result.after_count || 0,
          long_before: result.long_before || 0,
          long_after: result.long_after || 0,
          estimated_timestamps: !!result.estimated_timestamps,
          failed_count: (result.failed || []).length,
          stale: 0
        };
        paintSplit({ phase: "summary" });
        updateToolbar();
      }
    });
  }

  function paintSplit(view) {
    var host = splitHost();
    if (!host) return;
    host.hidden = false;
    host.textContent = "";
    var head = h("div", { class: "sub-opt__head" }, [
      h("strong", { text: "智能断句" }),
      h("span", { class: "muted", id: "sub-split-note", text: "" })
    ]);
    host.appendChild(head);
    var note = head.querySelector("#sub-split-note");

    if (view.phase === "running" || view.phase === "detached") {
      host.appendChild(h("p", { class: "muted", text: view.message || "" }));
      host.appendChild(h("div", { class: "sub-opt__bar" }, [
        h("span", { class: "sub-status__spacer" }),
        h("button", { class: "btn btn--ghost", text: "收起", onclick: closeSplit })
      ]));
      return;
    }

    if (view.phase === "error") {
      host.appendChild(h("p", { class: "callout callout--warn", text: view.message || "断句失败" }));
      host.appendChild(h("div", { class: "sub-opt__bar" }, [
        h("span", { class: "sub-status__spacer" }),
        h("button", { class: "btn btn--ghost", text: "收起", onclick: closeSplit })
      ]));
      return;
    }

    if (view.phase === "skipped") {
      host.appendChild(h("p", { class: "callout callout--warn", text: "这批字幕没有词级时间戳。按语义切句要靠它把新句子落在准确的时间点上，所以本次没有改动任何字幕。" }));
      host.appendChild(h("p", { class: "muted", text: "服务端原因：" + (view.message || "no_word_timestamps") }));
      var estBtn = h("button", {
        class: "btn btn--primary",
        text: "本次按字数估算切分并重跑",
        title: "没有词级时间戳时按字数比例摊时间，切出来的时间轴是估算值",
        onclick: function () { startSmartSplit("estimate"); }
      });
      host.appendChild(h("div", { class: "sub-opt__bar" }, [
        estBtn,
        h("span", { class: "sub-status__spacer" }),
        h("button", { class: "btn btn--ghost", text: "收起", onclick: closeSplit })
      ]));
      return;
    }

    var pend = state.splitPending || {};
    var beforeCount = Number(pend.before_count) || 0;
    var afterCount = Number(pend.after_count) || 0;
    var longBefore = Number(pend.long_before) || 0;
    var longAfter = Number(pend.long_after) || 0;
    var failedCount = Number(pend.failed_count) || 0;
    var stale = Number(pend.stale) || 0;

    if (note) {
      note.textContent = beforeCount + " 段 → " + afterCount + " 段 · 模型 " + (pend.model || "未知");
    }
    host.appendChild(h("p", { class: "muted", text:
      "长句 " + longBefore + " → " + longAfter + " 段" +
      (pend.estimated_timestamps ? " · 含按字数估算的时间戳" : "") +
      (failedCount ? " · " + failedCount + " 段失败（这些段保持原文）" : "")
    }));

    if (stale) {
      host.appendChild(h("p", { class: "callout callout--warn", text: "这份结果对应的字幕已被改动，应用会覆盖当前内容。" }));
    }

    var samples = state.splitSamples || [];
    if (samples.length) {
      var list = h("div", { class: "sub-opt__list" });
      samples.slice(0, 10).forEach(function (sample) {
        var after = sample && sample.after;
        // after 是切出来的句子数组，不是单串——直接当文本赋进去会变成 "a,b,c"
        var afterText = Array.isArray(after) ? after.join(" / ") : String(after || "");
        list.appendChild(h("div", { class: "sub-opt__row" }, [
          h("span", { class: "sub-opt__before", text: (sample && sample.before) || "（空）" }),
          h("span", { class: "sub-opt__arrow", text: "→" }),
          h("span", { class: "sub-opt__after", text: afterText || "（未改动）" })
        ]));
      });
      host.appendChild(list);
      host.appendChild(h("p", { class: "muted", text: "上面是前 " + Math.min(samples.length, 10) + " 组样例，最多只给 10 组。" }));
    } else {
      // 恢复出来的 pending 只有统计，没有 samples —— 不编样例
      host.appendChild(h("p", { class: "muted", text: "刷新后恢复的待应用结果只带统计，不重放样例；点「应用」就按整份结果落库。" }));
    }

    var applyBtn = h("button", { class: "btn btn--primary", text: "应用", title: "把这份断句结果写进字幕，并留一份可回滚的快照", onclick: function () { applySplit(applyBtn); } });
    var splitRollbackBtn = h("button", { class: "btn btn--ghost", text: "回滚", title: "退回上一次「应用」之前的版本（与「回滚优化」同一条路）", onclick: doRollback });
    var splitDismissBtn = h("button", { class: "btn btn--ghost", text: "放弃", title: "丢掉这份待应用结果，字幕保持原样", onclick: function () { dismissSplit(splitDismissBtn); } });
    host.appendChild(h("div", { class: "sub-opt__bar" }, [
      applyBtn,
      splitRollbackBtn,
      h("span", { class: "sub-status__spacer" }),
      splitDismissBtn
    ]));
  }

  function applySplit(btn) {
    if (state.splitBusy) return;
    var pend = state.splitPending || {};
    var jid = pend.job_id || state.splitJob || "";
    if (!jid) {
      WB.toast("没有可应用的断句结果", "warning");
      return;
    }
    var origLabel = btn ? btn.textContent : "";
    state.splitBusy = true;
    if (btn) { btn.disabled = true; btn.textContent = "应用中…"; }
    WB.rpc("subtitle.split.apply", { project_id: state.projectId, job_id: jid }).then(function (data) {
      state.splitBusy = false;
      // 服务端说这份结果被跳过了：一个字都没写，别报成功
      if (data && data.skipped) {
        if (btn) { btn.disabled = false; btn.textContent = origLabel || "应用"; }
        WB.toast("这份结果没有可应用的改动（" + String((data && data.reason) || "已跳过") + "）", "warning");
        return;
      }
      state.splitPending = null;
      state.splitSamples = [];
      state.undo.push(snapshot());
      state.segments = (data && data.segments) || state.segments;
      var qc = indexQc((data && data.qc) || []);
      state.qc = qc.map;
      state.issues = qc.issues;
      state.stats = (data && data.stats) || state.stats;
      state.redo = [];
      state.dirty = false;
      closeSplit();
      renderRows(true);
      wave && wave.setSegments(state.segments, 0);
      updateStatus();
      updateToolbar();
      WB.toast("已应用断句（" + ((data && data.applied) || 0) + " 段字幕），可随时「回滚」", "success");
    }).catch(function (err) {
      state.splitBusy = false;
      if (btn) { btn.disabled = false; btn.textContent = origLabel || "应用"; }
      WB.toast((err && err.message) || "应用失败", "error");
    });
  }

  function dismissSplit(btn) {
    if (!state.projectId || !state.splitPending || state.splitBusy) return;
    var jid = state.splitPending.job_id || "";
    if (!jid) {
      state.splitPending = null;
      state.splitSamples = [];
      closeSplit();
      updateToolbar();
      return;
    }
    if (btn) btn.disabled = true;
    WB.rpc("subtitle.split.dismiss", { project_id: state.projectId, job_id: jid }).then(function () {
      state.splitPending = null;
      state.splitSamples = [];
      closeSplit();
      updateToolbar();
      WB.toast("已放弃本次断句结果", "info");
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      WB.toast((err && err.message) || "放弃失败", "error");
    });
  }

  // ------------------------------------------------ P2-05 机器翻译与双语字幕
  //
  // 和「AI 优化」同一条纪律：译文是草稿，逐条确认才落文件。
  // 界面上改过的译文走 `overrides` 回后端，和确认动作一起落盘——
  // 不然"可逐条编辑"只是句空话。
  function transHost() {
    return document.getElementById("sub-trans");
  }

  function draftView(target, segments, failed) {
    var accepted = {};
    (segments || []).forEach(function (seg) {
      if (String(seg.translated_text || "").trim()) accepted[seg.id] = true;
    });
    return {
      target: target || "en",
      layout: "",
      segments: segments || [],
      accepted: accepted,
      overrides: {},
      failed: failed || []
    };
  }

  function doTranslate() {
    if (!state.projectId || state.transBusy) return;
    state.trans = null;
    paintTrans({ phase: "loading" });
    call("subtitle.translation", { project_id: state.projectId, target: "" })
      .then(function (data) {
        if (data && data.found && (data.segments || []).length) {
          state.trans = draftView(data.target, data.segments, []);
          paintTrans({ phase: "preview", note: "这是上一次的译文草稿" });
        } else {
          paintTrans({ phase: "form" });
        }
      })
      .catch(function () { paintTrans({ phase: "form" }); });
  }

  function transErrorText(err) {
    var code = (err && err.code) || "";
    if (code === "LLM_NOT_CONFIGURED") return "还没配置大模型。去 设置 → 模型 填好接口地址与 Key，再回来点「AI 翻译」。";
    return (err && err.message) || "翻译失败";
  }

  function startTranslate(retryIds) {
    if (!state.projectId || state.transBusy) return;
    var targetSel = document.getElementById("tr-target");
    var layoutSel = document.getElementById("tr-layout");
    var target = (targetSel && targetSel.value) || (state.trans && state.trans.target) || "auto";
    var layout = (layoutSel && layoutSel.value) || (state.trans && state.trans.layout) || "";
    state.transBusy = true;
    state.transLayout = layout;
    setStatus("翻译中…");
    paintTrans({ phase: "running", message: "正在让模型逐批翻译…" });
    var transParams = {
      project_id: state.projectId, target: target, layout: layout,
      batch_size: 10, segment_ids: retryIds || [],
      // 反思精译是逐段自检再改，token 约 2.6 倍；默认走标准档
      mode: state.transReflect ? "reflect" : "standard"
    };
    if (state.transExtra) transParams.extra_context = state.transExtra;
    WB.rpc("subtitle.translate", transParams)
      .then(function (data) {
        state.transJob = (data && data.job && data.job.id) || "";
        if (!state.transJob) throw new Error("没有拿到任务编号");
        pollTrans(state.transJob, state.projectId, pageToken);
      })
      .catch(function (err) {
        state.transBusy = false;
        setStatus("就绪");
        paintTrans({ phase: "error", message: transErrorText(err) });
      });
  }

  function pollTrans(jobId, pid, token) {
    var targetJob = jobId || state.transJob;
    if (!targetJob) return;
    pid = pid || state.projectId;
    token = (token === undefined) ? pageToken : token;
    if (transPoller) { transPoller.stop(); transPoller = null; }
    transPoller = WB.poll.watchJob(targetJob, {
      fastMs: 700,
      isAlive: function () {
        var alive = samePage(token) && pid === state.projectId;
        if (!alive && state.transJob === targetJob) {
          state.transBusy = false;
          state.transJob = "";
        }
        return alive;
      },
      onProgress: function (job, meta) {
        var pct = Math.round(((job && job.progress) || 0) * 100);
        var stage = job && job.stage ? " · " + job.stage : "";
        var tail = meta && meta.slow ? " · 已跑 " + meta.elapsedMin + " 分钟" : "";
        paintTrans({ phase: "running", message: "已处理 " + pct + "%" + stage + tail });
      },
      onDetached: function (_job, meta) {
        state.transBusy = false;
        setStatus("就绪");
        paintTrans({
          phase: "detached",
          message: "任务仍在后台运行（已跑约 " + ((meta && meta.elapsedMin) || 1) +
            " 分钟，可在任务中心查看进度）。完成后点「AI 翻译」即可载入译文草稿。"
        });
      },
      onError: function (err) {
        state.transBusy = false;
        setStatus("就绪");
        paintTrans({ phase: "error", message: (err && err.message) || "查不到任务状态" });
      },
      onSettled: function (status, job) {
        transPoller = null;
        if (status === "failed" || status === "canceled") {
          state.transBusy = false;
          setStatus("就绪");
          paintTrans({
            phase: "error",
            message: (job && job.error_message) || (status === "canceled" ? "已取消" : "翻译失败")
          });
          return;
        }
        var result = (job && job.result) || {};
        call("subtitle.translation", {
          project_id: pid, target: result.target || ""
        }).then(function (data) {
          if (!samePage(token) || pid !== state.projectId) return;
          state.transBusy = false;
          setStatus("就绪");
          state.trans = draftView((data && data.target) || result.target,
                                  (data && data.segments) || [], result.failed || []);
          if (state.transLayout) state.trans.layout = state.transLayout;
          rememberTranslation(state.trans.target, (data && data.status) || "draft");
          // 服务端说关了思考却仍在计思考 token：黄条提醒，不挡操作
          state.warnBanner = thinkingWarnText(result.warnings);
          paintNotice();
          paintTrans({ phase: "preview", result: result });
        }).catch(function (err) {
          if (!samePage(token) || pid !== state.projectId) return;
          state.transBusy = false;
          setStatus("就绪");
          paintTrans({ phase: "error", message: (err && err.message) || "读取译文草稿失败" });
        });
      }
    });
  }

  var TARGETS = [["auto", "自动（中文→英文，其余→中文）"], ["zh", "中文"], ["en", "英文"], ["ja", "日文"]];
  var LAYOUTS = [["original_top", "原文在上"], ["translated_top", "译文在上"],
                 ["original_only", "仅原文"], ["translated_only", "仅译文"]];

  function select(id, options, value) {
    return h("select", { class: "select", id: id }, options.map(function (pair) {
      return h("option", { value: pair[0], text: pair[1], selected: pair[0] === value ? "selected" : null });
    }));
  }

  function field(label, node) {
    return h("label", { class: "field" }, [h("span", { class: "field__label", text: label }), node]);
  }

  function paintTrans(view) {
    var host = transHost();
    if (!host) return;
    host.hidden = false;
    host.textContent = "";
    host.appendChild(h("div", { class: "sub-opt__head" }, [
      h("strong", { text: "机器翻译" }),
      h("span", { class: "muted", text: view.note || "" })
    ]));

    if (view.phase === "loading" || view.phase === "running" || view.phase === "detached") {
      host.appendChild(h("p", { class: "muted", text: view.message || "处理中…" }));
      host.appendChild(h("button", { class: "btn btn--ghost", text: "收起", onclick: closeTrans }));
      return;
    }
    if (view.phase === "error") {
      host.appendChild(h("p", { class: "callout callout--warn", text: view.message || "翻译失败" }));
      host.appendChild(h("div", { class: "sub-opt__bar" }, [
        h("button", { class: "btn btn--ghost", text: "收起", onclick: closeTrans }),
        h("button", { class: "btn btn--primary", text: "重试", onclick: function () { paintTrans({ phase: "form" }); } })
      ]));
      return;
    }
    if (view.phase === "form") {
      var subCfg = ((WB.state && WB.state.settings) || {}).subtitle;
      var target = (subCfg && subCfg.translate && subCfg.translate.target) || "auto";
      var defaultLayout = (subCfg && subCfg.translate && subCfg.translate.layout) || "original_top";
      host.appendChild(h("p", {
        class: "muted",
        text: "译文先落成草稿，不动原字幕。逐条看过、勾过，再写 subtitle.语言.srt 与双语 ASS。"
      }));
      host.appendChild(h("div", { class: "tr-form" }, [
        field("目标语言", select("tr-target", TARGETS, target)),
        field("双语版式", select("tr-layout", LAYOUTS, defaultLayout))
      ]));
      host.appendChild(extraContextDetails("sub-trans-extra", state.transExtra, function (val) {
        state.transExtra = val;
      }));
      // 反思精译默认关：多一轮自检约 2.6 倍 token，只有难句/术语密集时才值得开。
      var reflectBox = h("input", {
        type: "checkbox",
        id: "sub-trans-reflect",
        onchange: function (ev) { state.transReflect = !!ev.target.checked; }
      });
      reflectBox.checked = !!state.transReflect;
      host.appendChild(h("label", { class: "check" }, [
        reflectBox,
        h("span", { text: "本次启用反思精译（约 2.6× token）" })
      ]));
      host.appendChild(h("div", { class: "sub-opt__bar" }, [
        h("span", { class: "muted", text: "术语表在 设置 → 字幕 里维护" }),
        h("span", { class: "sub-status__spacer" }),
        h("button", { class: "btn btn--ghost", text: "收起", onclick: closeTrans }),
        h("button", { class: "btn btn--primary", text: "开始翻译", onclick: function () { startTranslate([]); } })
      ]));
      return;
    }

    // 预览：一行一段，原文只读、译文可改，勾选＝接受
    var list = h("div", { class: "sub-opt__list" });
    var translatedCount = 0;
    state.trans.segments.forEach(function (seg) {
      var text = String(seg.translated_text || "");
      if (text.trim()) translatedCount += 1;
      var box = h("input", {
        type: "checkbox",
        disabled: text.trim() ? null : "disabled",
        onchange: function (ev) {
          state.trans.accepted[seg.id] = !!ev.target.checked;
          refreshTransCount();
        }
      });
      box.checked = !!state.trans.accepted[seg.id];
      var edit = h("input", {
        class: "input tr-edit",
        type: "text",
        value: text,
        placeholder: "（这段没译出来，可手填或重试）",
        oninput: function (ev) {
          state.trans.overrides[seg.id] = ev.target.value;
          if (ev.target.value.trim() && !state.trans.accepted[seg.id]) {
            state.trans.accepted[seg.id] = true;
            box.checked = true;
            box.disabled = false;
          }
          refreshTransCount();
        }
      });
      list.appendChild(h("div", { class: "tr-row" }, [
        box,
        h("span", { class: "mono sub-opt__time", text: fmtShort(seg.start_ms) }),
        h("span", { class: "sub-opt__before", text: seg.text || "（空）" }),
        edit
      ]));
    });
    host.appendChild(list);
    if (state.trans.failed.length) {
      var transFailDetail = formatFailedItems(state.trans.failed);
      if (transFailDetail) {
        host.appendChild(h("p", {
          class: "muted",
          text: "失败详情（可点「重试失败段」）：" + transFailDetail
        }));
      }
    }

    var count = h("span", { class: "muted", text: "" });
    function refreshTransCount() {
      var n = Object.keys(state.trans.accepted).filter(function (k) { return state.trans.accepted[k]; }).length;
      var edited = Object.keys(state.trans.overrides).length;
      count.textContent = "已接受 " + n + " / " + state.trans.segments.length +
        (edited ? " · 手改 " + edited + " 段" : "");
      applyBtn.disabled = n === 0;
    }
    var applyBtn = h("button", {
      class: "btn btn--primary",
      text: "写入双语字幕",
      onclick: function () { applyTranslation(applyBtn); }
    });
    var bar = h("div", { class: "sub-opt__bar" }, [
      count,
      h("span", { class: "muted", text: state.trans.failed.length
        ? " · " + state.trans.failed.length + " 批失败" : "" }),
      h("span", { class: "sub-status__spacer" }),
      state.trans.failed.length
        ? h("button", {
            class: "btn btn--ghost",
            text: "重试失败段",
            onclick: function () {
              var ids = [];
              state.trans.failed.forEach(function (f) { ids = ids.concat(f.ids || []); });
              startTranslate(ids);
            }
          })
        : null,
      h("button", {
        class: "btn btn--ghost",
        id: "tr-retranslate",
        text: "重新翻译 / 切换语言",
        onclick: function () { paintTrans({ phase: "form" }); }
      }),
      h("button", { class: "btn btn--ghost", text: "收起", onclick: closeTrans }),
      h("span", { class: "tr-bar__select", title: "双语版式：决定 subtitle.bilingual.ass 的行序" },
        [select("tr-layout-2", LAYOUTS, state.trans.layout || "")]),
      applyBtn
    ]);
    bar.addEventListener("change", function (ev) {
      if (ev.target && ev.target.id === "tr-layout-2") state.trans.layout = ev.target.value;
    });
    host.appendChild(bar);
    refreshTransCount();
  }

  function applyTranslation(btn) {
    if (!state.trans || state.transBusy) return;
    var ids = Object.keys(state.trans.accepted).filter(function (k) { return state.trans.accepted[k]; });
    if (!ids.length) return;
    state.transBusy = true;
    btn.disabled = true;
    btn.textContent = "写入中…";
    WB.rpc("subtitle.translation.apply", {
      project_id: state.projectId,
      target: state.trans.target,
      layout: state.trans.layout,
      accepted_ids: ids,
      overrides: state.trans.overrides
    })
      .then(function (data) {
        state.transBusy = false;
        var appliedLang = (data && data.target) || (state.trans && state.trans.target) || "";
        rememberTranslation(appliedLang, "confirmed");
        closeTrans();
        setStatus("就绪");
        var msg = (data && data.bilingual === false)
          ? "已写入 " + ((data && data.srt) || "译文 SRT")
          : "已写入 " + ((data && data.srt) || "译文 SRT") + " 与 " + ((data && data.ass) || "双语 ASS");
        WB.toast(msg, "success");
      })
      .catch(function (err) {
        state.transBusy = false;
        btn.disabled = false;
        btn.textContent = "写入双语字幕";
        WB.toast((err && err.message) || "写入失败", "error");
      });
  }

  function closeTrans() {
    state.trans = null;
    state.transJob = "";
    var host = transHost();
    if (host) {
      host.hidden = true;
      host.textContent = "";
    }
  }

  function fmtShort(ms) {
    var total = Math.max(0, Math.round((ms || 0) / 1000));
    var m = Math.floor(total / 60);
    var s = total % 60;
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  function mountTicks() {
    var host = document.getElementById("sub-ticks");
    if (!host) return;
    host.innerHTML = "";
    nodes.ticksHost = host;
  }

  // ------------------------------------------------------------ 渲染：虚拟列表

  // ------------------------------------------------------------ 导出（P2-06）
  //
  // 三个格式同步写，视频两种模式进任务队列（全片重编码几分钟很正常）。
  // 软字幕必须说清楚"样式不保留"——MP4 里只能放 mov_text，
  // 不说清楚，用户会以为导出没生效。

  var EXPORT_FORMATS = [["srt", "SRT"], ["ass", "ASS"], ["vtt", "VTT"]];
  var EXPORT_MODES = [
    ["none", "只出字幕文件"],
    ["soft", "软字幕（挂进 MP4，可开关，样式不保留）"],
    ["hard", "硬字幕（烧进画面，样式保留）"]
  ];
  var EXPORT_HEIGHTS = [["0", "跟随源视频"], ["720", "720P"], ["1080", "1080P"]];
  var LANG_DISPLAY = {
    en: "英文 (en)",
    zh: "中文 (zh)",
    ja: "日文 (ja)"
  };

  function captureExportForm() {
    var modeSel = document.getElementById("exp-mode");
    var heightSel = document.getElementById("exp-height");
    var langSel = document.getElementById("exp-lang");
    var boxes = document.querySelectorAll(".exp-fmt");
    var fmts = [];
    for (var i = 0; i < boxes.length; i += 1) {
      if (boxes[i].checked) fmts.push(boxes[i].value);
    }
    var stripBox = document.getElementById("exp-strip-punct");
    return {
      mode: (modeSel && modeSel.value) || "none",
      height: (heightSel && heightSel.value) || "0",
      language: (langSel && langSel.value) || "",
      formats: boxes.length ? fmts : null,
      // 换输出目录会整份重画表单，这个勾选必须一起带回来，否则用户的选择被静默丢掉
      stripPunctuation: !!(stripBox && stripBox.checked)
    };
  }

  function exportHost() {
    return document.getElementById("sub-export");
  }

  function closeExport() {
    var host = exportHost();
    if (!host) return;
    host.hidden = true;
    host.textContent = "";
    state.expBusy = false;
  }

  function doExport() {
    if (!state.projectId) return;
    state.expBusy = false;
    state.expJob = "";
    paintExport({ phase: "form" });
  }

  function fmtBytes(value) {
    var n = Number(value || 0);
    if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
    if (n >= 1024) return Math.round(n / 1024) + " KB";
    return n + " B";
  }

  function paintExport(view) {
    var host = exportHost();
    if (!host) return;
    host.hidden = false;
    host.textContent = "";
    host.appendChild(h("div", { class: "sub-opt__head" }, [
      h("strong", { text: "导出字幕" }),
      h("span", { class: "muted", text: view.note || "" })
    ]));

    if (view.phase === "running" || view.phase === "detached") {
      host.appendChild(h("p", { class: "muted", id: "exp-status", text: view.message || "导出中…" }));
      host.appendChild(h("button", { class: "btn btn--ghost", text: "收起", onclick: closeExport }));
      return;
    }
    if (view.phase === "error") {
      host.appendChild(h("p", { class: "callout callout--warn", id: "exp-error", text: view.message || "导出失败" }));
      host.appendChild(h("div", { class: "sub-opt__bar" }, [
        h("button", { class: "btn btn--ghost", text: "收起", onclick: closeExport }),
        h("button", { class: "btn btn--primary", text: "重来", onclick: function () { paintExport({ phase: "form" }); } })
      ]));
      return;
    }
    if (view.phase === "done") {
      return paintExportDone(view);
    }

    host.appendChild(h("p", {
      class: "muted",
      text: "字号按样式里的参考画布等比缩放（横屏 1080P / 竖屏 1920）。" +
        "样式用这个视频自己的覆盖，没覆盖就跟全局默认。"
    }));
    var boxes = h("div", { class: "tr-form" }, EXPORT_FORMATS.map(function (pair) {
      var box = h("input", { type: "checkbox", class: "exp-fmt", value: pair[0] });
      box.checked = Array.isArray(view.formats) ? view.formats.indexOf(pair[0]) >= 0 : true;
      return h("label", { class: "tr-form__item" }, [box, h("span", { text: pair[1] })]);
    }));
    host.appendChild(boxes);
    // 默认不勾：去标点会改字面，逐句核过字幕的人可能不想要
    var stripBox = h("input", {
      type: "checkbox",
      id: "exp-strip-punct",
      onchange: function (ev) { state.expStripPunct = !!ev.target.checked; }
    });
    stripBox.checked = (view.stripPunctuation === undefined)
      ? !!state.expStripPunct
      : !!view.stripPunctuation;
    host.appendChild(h("label", { class: "check" }, [
      stripBox,
      h("span", { text: "导出时去除行尾逗号/句号" })
    ]));
    var langOptions = [["", "原文字幕"]];
    (state.translations || []).forEach(function (item) {
      if (!item || !item.language) return;
      var code = String(item.language);
      langOptions.push([code, "双语 / " + (LANG_DISPLAY[code] || code)]);
    });
    host.appendChild(h("div", { class: "tr-form" }, [
      h("label", { class: "tr-form__item" }, [
        h("span", { class: "muted", text: "出片方式" }),
        select("exp-mode", EXPORT_MODES, view.mode || "none")
      ]),
      h("label", { class: "tr-form__item" }, [
        h("span", { class: "muted", text: "输出高度" }),
        select("exp-height", EXPORT_HEIGHTS, view.height || "0")
      ]),
      h("label", { class: "tr-form__item" }, [
        h("span", { class: "muted", text: "字幕来源" }),
        select("exp-lang", langOptions, view.language || "")
      ])
    ]));
    var globalDir = defaultExportDir();
    var outDirLabel = (state.expOutDirManual && state.expOutDir)
      ? state.expOutDir
      : (globalDir || "默认：项目内 export/");
    host.appendChild(h("div", { class: "tr-form exp-outdir__row" }, [
      h("span", { class: "muted", text: "输出目录" }),
      h("button", {
        class: "btn btn--ghost exp-outdir__btn",
        id: "exp-outdir-pick",
        type: "button",
        title: outDirLabel,
        text: outDirLabel,
        onclick: function () {
          var savedForm = captureExportForm();
          WB.rpc("fs.pick", { kind: "dir" }, { silent: true })
            .then(function (data) {
              var picked = data && data.path ? String(data.path).trim() : "";
              if (picked) {
                state.expOutDir = picked;
                state.expOutDirManual = true;
                paintExport(Object.assign({ phase: "form" }, savedForm));
              }
            })
            .catch(function () {
              WB.toast("当前运行方式不支持系统对话框，可在 设置 → 存储 中配置默认导出目录", "warning");
            });
        }
      }),
      h("button", {
        class: "btn btn--ghost",
        id: "exp-outdir-reset",
        type: "button",
        text: "恢复默认",
        disabled: state.expOutDirManual ? null : "disabled",
        onclick: function () {
          var savedForm = captureExportForm();
          state.expOutDir = "";
          state.expOutDirManual = false;
          paintExport(Object.assign({ phase: "form" }, savedForm));
        }
      })
    ]));
    host.appendChild(h("div", { class: "sub-opt__bar" }, [
      h("span", { class: "muted", text: "译文单独导出在「AI 翻译」里确认时完成" }),
      h("span", { class: "sub-status__spacer" }),
      // 项目作用域的样式入口：带 project_id 进去，改的是这个视频的覆盖
      h("button", {
        class: "btn btn--ghost",
        id: "exp-style",
        text: "这个视频的字幕样式",
        onclick: function () {
          if (!state.projectId) return;
          WB.router.go("styles", { project_id: state.projectId });
        }
      }),
      h("button", { class: "btn btn--ghost", text: "收起", onclick: closeExport }),
      h("button", { class: "btn btn--primary", id: "exp-start", text: "开始导出", onclick: startExport })
    ]));
  }

  function paintExportDone(view) {
    var host = exportHost();
    var result = view.result || {};
    var files = result.files || [];
    host.appendChild(h("p", {
      class: "muted",
      id: "exp-done",
      text: (result.mode === "none" ? "字幕文件已写出" : "视频导出完成") +
        " · 目标高度 " + (result.height || "?") + "p"
    }));
    var list = h("div", { class: "exp-files" });
    files.forEach(function (file) {
      list.appendChild(h("div", { class: "exp-file" }, [
        h("span", { class: "mono", text: file.format.toUpperCase() }),
        h("span", { class: "exp-file__path", text: file.path }),
        h("span", { class: "exp-file__bytes", text: fmtBytes(file.bytes) })
      ]));
    });
    if (result.output) {
      list.appendChild(h("div", { class: "exp-file" }, [
        h("span", { class: "mono", text: result.mode === "soft" ? "软字幕" : "硬字幕" }),
        h("span", { class: "exp-file__path", text: result.output }),
        h("span", { class: "exp-file__bytes", text: view.jobNote || "" })
      ]));
    }
    host.appendChild(list);
    if (result.out_dir) {
      host.appendChild(h("p", {
        class: "muted exp-outdir__done",
        text: "输出目录：" + result.out_dir
      }));
    }
    var reveal = (result.output || (files[0] && files[0].path) || result.out_dir || "");
    host.appendChild(h("div", { class: "sub-opt__bar" }, [
      h("span", { class: "muted", text: view.warn || "" }),
      h("span", { class: "sub-status__spacer" }),
      reveal ? h("button", {
        class: "btn btn--ghost",
        id: "exp-reveal",
        text: "打开文件夹",
        onclick: function () {
          WB.rpc("subtitle.reveal_export", { path: reveal }).catch(function () {});
        }
      }) : null,
      h("button", { class: "btn btn--primary", text: "完成", onclick: closeExport })
    ]));
  }

  function startExport() {
    if (!state.projectId || state.expBusy) return;
    var formats = [];
    var boxes = document.querySelectorAll(".exp-fmt");
    for (var i = 0; i < boxes.length; i += 1) {
      if (boxes[i].checked) formats.push(boxes[i].value);
    }
    var modeSel = document.getElementById("exp-mode");
    var heightSel = document.getElementById("exp-height");
    var langSel = document.getElementById("exp-lang");
    var mode = (modeSel && modeSel.value) || "none";
    var height = parseInt((heightSel && heightSel.value) || "0", 10) || 0;
    var language = (langSel && langSel.value) || "";
    var outDir = state.expOutDirManual ? state.expOutDir : "";
    if (!formats.length && mode === "none") {
      paintExport({ phase: "error", message: "至少勾一种字幕格式" });
      return;
    }
    state.expBusy = true;
    setStatus("导出中…");
    paintExport({ phase: "running", message: "正在写文件…" });
    call("subtitle.export", {
      project_id: state.projectId, formats: formats, mode: mode, height: height,
      language: language, out_dir: outDir,
      strip_punctuation: !!state.expStripPunct
    })
      .then(function (data) {
        if (!data || !data.job_id) {
          state.expBusy = false;
          setStatus("就绪");
          paintExport({ phase: "done", result: data || {} });
          return;
        }
        state.expJob = data.job_id;
        state.expResult = data;
        pollExport(state.expJob, state.projectId, pageToken);
      })
      .catch(function (err) {
        state.expBusy = false;
        setStatus("就绪");
        paintExport({ phase: "error", message: (err && err.message) || "导出失败" });
      });
  }

  function pollExport(jobId, pid, token) {
    var targetJob = jobId || state.expJob;
    if (!targetJob) return;
    pid = pid || state.projectId;
    token = (token === undefined) ? pageToken : token;
    if (expPoller) { expPoller.stop(); expPoller = null; }
    expPoller = WB.poll.watchJob(targetJob, {
      fastMs: 900,
      isAlive: function () {
        var alive = samePage(token) && pid === state.projectId;
        if (!alive && state.expJob === targetJob) {
          state.expBusy = false;
          state.expJob = "";
        }
        return alive;
      },
      onProgress: function (job, meta) {
        var pct = Math.round(((job && job.progress) || 0) * 100);
        var line = document.getElementById("exp-status");
        if (line) {
          line.textContent = "导出中 " + pct + "%" + (job && job.stage ? " · " + job.stage : "") +
            (meta && meta.slow ? " · 已跑 " + meta.elapsedMin + " 分钟" : "");
        }
      },
      onDetached: function (_job, meta) {
        state.expBusy = false;
        setStatus("就绪");
        paintExport({
          phase: "detached",
          message: "导出仍在后台运行（已跑约 " + ((meta && meta.elapsedMin) || 1) +
            " 分钟，可在任务中心查看进度）。"
        });
      },
      onError: function (err) {
        state.expBusy = false;
        setStatus("就绪");
        paintExport({ phase: "error", message: (err && err.message) || "查不到任务状态" });
      },
      onSettled: function (status, job) {
        expPoller = null;
        state.expBusy = false;
        setStatus("就绪");
        if (status === "succeeded") {
          var result = state.expResult || {};
          result.output = result.output || ((job && job.result) || {}).output;
          paintExport({
            phase: "done", result: result,
            jobNote: fmtBytes(((job && job.result) || {}).bytes || 0),
            warn: result.mode === "soft" ? "软字幕在播放器里可开关；样式不会保留。" : ""
          });
          return;
        }
        paintExport({
          phase: "error",
          message: (job && job.error_message) || (status === "canceled" ? "已取消" : "导出失败")
        });
      }
    });
  }

  function renderRows(force) {
    if (!nodes.listBody) return;
    var count = state.segments.length;
    if (state.loading && count === 0) {
      nodes.listBody.style.height = "auto";
      nodes.listBody.textContent = "";
      nodes.listBody.appendChild(ui.loading("正在读取这条视频的字幕…"));
      nodes.lastKey = "loading";
      updateStatus();
      return;
    }
    var view = nodes.listScroll;
    var height = view ? view.clientHeight : 480;
    var top = view ? view.scrollTop : 0;
    var start = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
    var visible = Math.ceil(height / ROW_HEIGHT) + OVERSCAN * 2;
    var end = Math.min(count, start + visible);

    nodes.listBody.style.height = count * ROW_HEIGHT + "px";
    // 结构没变且只是滚动：只重画窗口里的行
    var key = start + ":" + end + ":" + count + ":" + force;
    if (key === nodes.lastKey && !force) return;
    nodes.lastKey = key;

    var frag = document.createDocumentFragment();
    for (var i = start; i < end; i++) {
      frag.appendChild(rowNode(state.segments[i], i));
    }
    nodes.listBody.innerHTML = "";
    nodes.listBody.appendChild(frag);
    updateStatus();
  }

  function rowNode(seg, index) {
    var issues = state.qc[seg.id] || [];
    var level = issues.some(function (i) { return i.level === "error"; })
      ? "error"
      : issues.length
        ? "warn"
        : "";
    var classes = ["sub-row"];
    if (state.selected[seg.id]) classes.push("is-selected");
    if (seg.id === state.activeId) classes.push("is-active");
    if (level) classes.push("is-" + level);
    if (state.editingId === seg.id) classes.push("is-editing");

    var textCell;
    if (state.editingId === seg.id) {
      var input = h("input", {
        class: "sub-row__input",
        value: seg.text || "",
        onkeydown: function (event) {
          if (event.key === "Enter") {
            event.preventDefault();
            commitEdit(seg.id, event.target.value);
          } else if (event.key === "Escape") {
            event.preventDefault();
            state.editingId = "";
            renderRows(true);
          }
        },
        onblur: function (event) {
          commitEdit(seg.id, event.target.value);
        }
      });
      window.setTimeout(function () {
        input.focus();
        input.select();
      }, 0);
      textCell = input;
    } else {
      textCell = h("span", { class: "sub-row__text", text: seg.text || "" });
    }

    var row = h("div", {
      class: classes.join(" "),
      style: "top:" + index * ROW_HEIGHT + "px",
      dataset: { id: seg.id },
      onmousedown: function (event) {
        if (event.shiftKey && state.activeId) {
          selectRange(state.activeId, seg.id);
        } else if (event.ctrlKey || event.metaKey) {
          state.selected[seg.id] = !state.selected[seg.id];
        } else {
          state.selected = {};
          if (state.activeId === seg.id) {
            // 再点一次当前行 = 放行给双击编辑；此处不重建行：
            // mousedown 里同步重建会 detach 目标，真实指针序列下 Chromium 不再合成 click/dblclick
            return;
          } else {
            state.selected[seg.id] = true;
            setActive(seg.id);
          }
        }
        renderRows(true);
      },
      ondblclick: function () {
        state.editingId = seg.id;
        state.selected = {};
        state.selected[seg.id] = true;
        setActive(seg.id);
        renderRows(true);
      }
    }, [
      h("span", { class: "mono sub-row__time", text: shortMs(seg.start_ms) }),
      textCell,
      issues.length
        ? h("span", {
            class: "sub-row__flag sub-row__flag--" + (level || "warn"),
            title: issues.map(function (i) { return i.message; }).join("\n"),
            text: String(issues.length)
          })
        : h("span", { class: "sub-row__flag is-quiet", text: "" })
    ]);
    return row;
  }

  function selectRange(fromId, toId) {
    var a = indexOfId(fromId);
    var b = indexOfId(toId);
    if (a < 0 || b < 0) return;
    state.selected = {};
    for (var i = Math.min(a, b); i <= Math.max(a, b); i++) {
      state.selected[state.segments[i].id] = true;
    }
    state.activeId = toId;
  }

  // ------------------------------------------------------------ 编辑操作

  function commitEdit(id, text) {
    var seg = byId(id);
    state.editingId = "";
    if (!seg || seg.text === text) {
      renderRows(true);
      return;
    }
    runOp({ op: "update", segment_id: id, text: String(text) })
      .then(function () {
        state.activeId = id;
        renderRows(true);
        nodes.listScroll && nodes.listScroll.focus();
      })
      .catch(function () {
        renderRows(true);
      });
  }

  function doSplit() {
    var id = state.activeId;
    var seg = byId(id);
    if (!seg) {
      ui.toast("先选一段再分割", "warning");
      return;
    }
    var at = currentTimeMs();
    if (at <= seg.start_ms + 120 || at >= seg.end_ms - 120) {
      ui.toast("播放头不在这一段中间，无法分割", "warning");
      return;
    }
    runOp({ op: "split", segment_id: id, at_ms: at }, {
      active: function (list) {
        var index = list.findIndex(function (s) { return s.start_ms === at; });
        return (list[index] || list[0] || {}).id;
      }
    });
  }

  function doMerge() {
    var ids = selectedIds();
    if (ids.length < 2) {
      ui.toast("至少选两段（按住 Shift 选连续段）", "warning");
      return;
    }
    ids.sort(function (a, b) { return indexOfId(a) - indexOfId(b); });
    runOp({ op: "merge", segment_ids: ids }, {
      select: function () { return {}; },
      active: function () { return ids[0]; }
    });
  }

  function doDelete() {
    var ids = selectedIds();
    if (!ids.length) {
      ui.toast("先选要删除的段", "warning");
      return;
    }
    ui.confirm("删除字幕段", "将删除 " + ids.length + " 段，可以用 Ctrl+Z 撤回。", {
      confirmText: "删除",
      danger: true
    }).then(function (ok) {
      if (!ok) return;
      runOp({ op: "delete", segment_ids: ids }, {
        select: function () { return {}; }
      });
    });
  }

  function doShift() {
    var ids = selectedIds();
    var scope = ids.length ? "选中的 " + ids.length + " 段" : "全部段";
    ui.modal({
      title: "时间平移",
      body: h("div", { class: "form" }, [
        h("label", { class: "form__row" }, [
          h("span", { text: "偏移（毫秒，负数为提前）" }),
          h("input", { class: "input", id: "sub-shift", value: "200", type: "number" })
        ]),
        h("p", { class: "muted", text: "作用于" + scope })
      ]),
      footer: function (close) {
        return [
          h("button", { class: "btn btn--ghost", text: "取消", onclick: close }),
          h("button", {
            class: "btn btn--primary",
            text: "应用",
            onclick: function () {
              var input = document.getElementById("sub-shift");
              var offset = parseInt(input && input.value, 10);
              close();
              if (!isFinite(offset) || offset === 0) return;
              runOp({ op: "shift", offset_ms: offset,
                      segment_ids: ids.length ? ids : [] });
            }
          })
        ];
      }
    });
  }

  function doReplace() {
    var ids = selectedIds();
    ui.modal({
      title: "批量替换",
      body: h("div", { class: "form" }, [
        h("label", { class: "form__row" }, [
          h("span", { text: "查找" }),
          h("input", { class: "input", id: "sub-find", value: "" })
        ]),
        h("label", { class: "form__row" }, [
          h("span", { text: "替换为" }),
          h("input", { class: "input", id: "sub-repl", value: "" })
        ]),
        h("label", { class: "form__row form__row--inline" }, [
          h("input", { type: "checkbox", id: "sub-regex" }),
          h("span", { text: "正则（替换里可用 $1）" })
        ]),
        h("p", { class: "muted", text: ids.length ? "只替换选中的 " + ids.length + " 段" : "替换全文" })
      ]),
      footer: function (close) {
        return [
          h("button", { class: "btn btn--ghost", text: "取消", onclick: close }),
          h("button", {
            class: "btn btn--primary",
            text: "替换",
            onclick: function () {
              var find = (document.getElementById("sub-find") || {}).value || "";
              var repl = (document.getElementById("sub-repl") || {}).value || "";
              var regex = !!(document.getElementById("sub-regex") || {}).checked;
              close();
              if (!find) return;
              runOp({
                op: "replace",
                pattern: find,
                replacement: repl,
                regex: regex,
                segment_ids: ids
              }, {
                toast: null
              }).then(function (data) {
                ui.toast(data.hits ? "替换了 " + data.hits + " 段" : "没有命中", data.hits ? "success" : "warning");
              });
            }
          })
        ];
      }
    });
  }

  function doUndo() {
    if (!state.undo.length) return;
    var prev = state.undo.pop();
    state.redo.push(snapshot());
    state.segments = prev.segments;
    state.dirty = true;
    save();
    renderRows(true);
    wave && wave.setSegments(state.segments, 0);
    updateToolbar();
  }

  function doRedo() {
    if (!state.redo.length) return;
    var next = state.redo.pop();
    state.undo.push(snapshot());
    state.segments = next.segments;
    state.dirty = true;
    save();
    renderRows(true);
    wave && wave.setSegments(state.segments, 0);
    updateToolbar();
  }

  function onKeyDown(event) {
    var tag = (event.target && event.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    var meta = event.ctrlKey || event.metaKey;
    if (meta && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) doRedo();
      else doUndo();
      return;
    }
    if (meta && event.key.toLowerCase() === "y") {
      event.preventDefault();
      doRedo();
      return;
    }
    if (meta && event.key.toLowerCase() === "f") {
      event.preventDefault();
      doReplace();
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      togglePlay();
      return;
    }
    if (event.key === "Enter" && state.activeId) {
      event.preventDefault();
      state.editingId = state.activeId;
      renderRows(true);
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      doDelete();
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      var step = (event.shiftKey ? 5000 : 1000) * (event.key === "ArrowLeft" ? -1 : 1);
      seekTo(Math.max(0, currentTimeMs() + step));
      return;
    }
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      var index = indexOfId(state.activeId);
      var next = index + (event.key === "ArrowDown" ? 1 : -1);
      if (next >= 0 && next < state.segments.length) {
        state.selected = {};
        state.selected[state.segments[next].id] = true;
        setActive(state.segments[next].id);
        renderRows(true);
      }
      return;
    }
    if (event.key.toLowerCase() === "s") {
      event.preventDefault();
      doSplit();
      return;
    }
    if (event.key.toLowerCase() === "m") {
      event.preventDefault();
      doMerge();
    }
  }

  // ------------------------------------------------------------ 媒体与状态

  function mountMedia() {
    var host = document.getElementById("sub-video");
    if (!host || !state.project) return;
    host.innerHTML = "";
    var source = null;
    (state.project.assets || []).forEach(function (asset) {
      if (asset.kind === "source") source = asset;
    });
    if (!source || !source.path) {
      host.appendChild(h("p", { class: "muted", text: "找不到源文件，只能编辑文本" }));
      return;
    }
    if (video && videoProjectId === state.projectId) {
      // 同一项目同页重挂：复用播放器，保留播放位置
      host.appendChild(video);
      return;
    }
    if (video) disposeMedia();
    video = h("video", {
      class: "sub-video",
      src: WB.mediaUrl(source.path),
      controls: "controls",
      preload: "metadata",
      ontimeupdate: function () {
        var now = currentTimeMs();
        if (nodes.time) nodes.time.textContent = ms(now);
        if (wave) wave.setTime(now);
        if (!rafPending) {
          rafPending = true;
          window.requestAnimationFrame(function () {
            rafPending = false;
            syncActiveToTime(now);
          });
        }
      },
      onloadedmetadata: function () {
        if (nodes.note) {
          nodes.note.textContent = "时长 " + shortMs((video.duration || 0) * 1000) +
            " · 共 " + state.segments.length + " 段";
        }
        mountTicks();
      },
      onerror: function () {
        if (nodes.note) nodes.note.textContent = "浏览器无法直接播放这个文件（编码不支持），时间轴仍可用";
      }
    });
    videoProjectId = state.projectId;
    host.appendChild(video);
  }

  function mountTicks() {
    if (!nodes.ticksHost) return;
    var duration = video && isFinite(video.duration) ? video.duration * 1000 : 0;
    if (!duration && state.segments.length) {
      duration = state.segments[state.segments.length - 1].end_ms;
    }
    if (!duration || !WB.waveform) return;
    nodes.ticksHost.innerHTML = "";
    var ticks = WB.waveform.timeline(duration);
    while (ticks.firstChild) nodes.ticksHost.appendChild(ticks.firstChild);
  }

  function togglePlay() {
    if (!video) return;
    if (video.paused) video.play().catch(function () {});
    else video.pause();
  }

  function paint() {
    if (!nodes.page) return;
    paintProjectBar();
    paintNotice();
    updateToolbar();
    updateStatus();
    renderRows(true);
  }

  function updateToolbar() {
    var host = nodes.page && nodes.page.querySelector(".sub-toolbar");
    if (!host) return;
    // 按位置取按钮：工具栏里「智能断句」排在「AI 优化」左边，所以优化与回滚的下标各右移一位
    var undoBtn = host.children[5];
    var redoBtn = host.children[6];
    var splitBtn = host.children[7];
    var optBtn = host.children[8];
    var rollbackBtn = host.children[9];
    if (undoBtn) undoBtn.disabled = !state.undo.length;
    if (redoBtn) redoBtn.disabled = !state.redo.length;
    if (splitBtn) splitBtn.disabled = state.splitBusy || !state.projectId;
    var optEnabled = isOptimizeEnabled();
    if (optBtn) optBtn.hidden = !optEnabled;
    if (rollbackBtn) rollbackBtn.hidden = !optEnabled;
  }

  function updateStatus() {
    if (!nodes.status) return;
    var parts = [];
    if (state.loading) parts.push("载入中…");
    else if (state.saving) parts.push("保存中…");
    else if (state.dirty) parts.push("有未保存的改动");
    else if (state.savedAt) parts.push("已保存 " + state.savedAt);
    else parts.push("就绪");
    if (state.pending) parts.push("处理中 " + state.pending);
    nodes.status.textContent = parts.join(" · ");

    if (nodes.stats && state.stats) {
      var stats = state.stats;
      nodes.stats.textContent =
        stats.count + " 段 · " + stats.chars + " 字 · " +
        (stats.chars_per_minute ? stats.chars_per_minute + " 字/分" : "") +
        (state.issues ? " · 质检 " + state.issues : "");
    }
  }

  WB._subtitlesPoll = WB.poll;

  // 导出给测试用的内部把手：不改变生产行为
  WB.pages = WB.pages || {};
  WB.pages.subtitles = {
    render: render,
    state: state,
    _internals: {
      indexQc: indexQc,
      renderRows: renderRows,
      shortMs: shortMs,
      ms: ms,
      selectRange: selectRange,
      rowHeight: ROW_HEIGHT,
      doExport: doExport,
      startExport: startExport,
      flushDraft: flushDraft,
      switchProject: switchProject,
      defaultProjectId: defaultProjectId,
      disposeMedia: disposeMedia
    }
  };

  WB.router.define("subtitles", {
    title: "字幕",
    crumb: "转录文本",
    icon: "subtitles",
    nav: true,
    render: render,
    destroy: destroy
  });
})();
