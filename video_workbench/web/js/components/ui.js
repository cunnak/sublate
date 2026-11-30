/* ============================================================================
 * components/ui.js —— 基础件：DOM 构造、图标、toast、弹窗、格式化
 *
 * **一律不用 innerHTML 拼业务数据。** 项目标题、UP 名、错误信息都来自外部
 * （B站 接口 / LLM 输出 / 本地文件名），拼进 innerHTML 等于把注入面直接交给它们。
 * 需要 HTML 的地方（图标、固定文案）单独走 `WB.ui.svg()`，那里不接受变量。
 * ========================================================================= */

(function () {
  "use strict";

  var WB = (window.WB = window.WB || {});
  var ui = (WB.ui = WB.ui || {});

  // ---------------------------------------------------------------- DOM

  /**
   * 建节点。
   * @param {string} tag
   * @param {object} [attrs]  class / text / html(仅固定文案) / on* / 其余走 setAttribute
   * @param {Array|Node|string} [children]
   */
  function h(tag, attrs, children) {
    var node = document.createElement(tag);
    var a = attrs || {};
    Object.keys(a).forEach(function (key) {
      var value = a[key];
      if (value === null || value === undefined || value === false) return;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = String(value);
      else if (key === "html") node.innerHTML = value; // 只给固定文案用
      else if (key === "dataset") {
        Object.keys(value).forEach(function (d) {
          node.dataset[d] = String(value[d]);
        });
      } else if (key.slice(0, 2) === "on" && typeof value === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === "checked" || key === "selected" || key === "disabled" || key === "value") {
        node[key] = value;
      } else {
        node.setAttribute(key, String(value));
      }
    });
    append(node, children);
    return node;
  }

  function append(parent, children) {
    if (children === null || children === undefined || children === false) return parent;
    if (Array.isArray(children)) {
      children.forEach(function (child) {
        append(parent, child);
      });
      return parent;
    }
    parent.appendChild(children instanceof Node ? children : document.createTextNode(String(children)));
    return parent;
  }

  ui.h = h;
  ui.append = append;

  // ---------------------------------------------------------------- 图标（Phosphor 1.5px 等线宽内联矢量集）

  var ICONS = {
    plus: '<path d="M8 2.8v10.4M2.8 8h10.4"/>',
    library: '<path d="M3 2.8v10.4M6.5 2.8v10.4M9.5 3.2l3.3 9.6"/>',
    scissors:
      '<circle cx="4.3" cy="4.8" r="1.8"/><circle cx="4.3" cy="11.2" r="1.8"/><path d="M5.7 5.8 13.5 11.8M5.7 10.2 13.5 4.2"/>',
    merge:
      '<path d="M2.5 4.5h3.2l4.6 7h3.2M2.5 11.5h3.2l4.6-7h3.2M11.8 3l1.7 1.5-1.7 1.5M11.8 10l1.7 1.5-1.7 1.5"/>',
    send: '<path d="M13.8 2.2 7.2 8.8M13.8 2.2 9.5 13.8l-2.3-5-5-2.3z"/>',
    gear:
      '<circle cx="8" cy="8" r="2.3"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"/>',
    folder:
      '<path d="M2.2 4.8A1.2 1.2 0 0 1 3.4 3.6h2.9l1.3 1.5h5a1.2 1.2 0 0 1 1.2 1.2v5.9a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2z"/>',
    folderOpen:
      '<path d="M2.2 11.8V4.6a1.2 1.2 0 0 1 1.2-1.2h2.8l1.2 1.4h4.4a1 1 0 0 1 1 1v1.2M2.2 12l1.6-4.5a1 1 0 0 1 1-.7h9.2a.7.7 0 0 1 .7.9L13.2 12a1 1 0 0 1-1 .7H3a.8.8 0 0 1-.8-.7z"/>',
    spinner: '<path d="M8 2.2A5.8 5.8 0 1 1 2.2 8"/>',
    check: '<path d="M3 8.4 6.3 11.6 13 4.8"/>',
    alert: '<path d="M8 2.6 13.8 13H2.2zM8 6.6v3M8 11.3h.01"/>',
    film: '<rect x="2" y="3.2" width="12" height="9.6" rx="1.2"/><path d="M5 3.2v9.6M11 3.2v9.6M2 6.4h3M2 9.6h3M11 6.4h3M11 9.6h3"/>',
    subtitles: '<rect x="2" y="3.2" width="12" height="9.6" rx="1.2"/><path d="M4.5 7.2h2.5M8.5 7.2h3M4.5 9.8h4.5M10.5 9.8h1"/>',
    note: '<path d="M4 2.4h5.2L12.8 6v7.6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.4a1 1 0 0 1 1-1z"/><path d="M9.2 2.4V6h3.6M5.4 8.8h5.2M5.4 11.3h3.4"/>',
    light: '<path d="M9.2 2 3.8 9h4l-.8 5 5.4-7h-4z"/>',
    tasks: '<path d="M2.6 4.6 3.8 5.8 6 3.6M8 4.8h5.4M2.6 8.2l1.2 1.2L6 7.2M8 8.4h5.4M2.6 11.8l1.2 1.2 2.2-2.2M8 12h5.4"/>',
    external: '<path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12.5 9.2v3.3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1h3.3"/>',
    sun: '<circle cx="8" cy="8" r="2.8"/><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"/>',
    moon: '<path d="M13 9.7A5.4 5.4 0 0 1 6.3 3a5.5 5.5 0 1 0 6.7 6.7z"/>',
    trash:
      '<path d="M3 4.5h10M6.2 4.5V3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.5M4.5 4.5l.5 8.2a1 1 0 0 0 1 .9h4a1 1 0 0 0 1-.9l.5-8.2M6.8 7.2v3.8M9.2 7.2v3.8"/>'
  };

  /** 固定图标。**不接受变量**，所以这里的 HTML 拼接是安全的。 */
  ui.svg = function (name, extraClass) {
    var body = ICONS[name] || "";
    return (
      '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="' +
      (extraClass || "") +
      '">' +
      body +
      "</svg>"
    );
  };

  // ---------------------------------------------------------------- toast

  ui.toast = function (message, level, timeoutMs) {
    var host = document.getElementById("toasts");
    if (!host) return null;
    // 等级名归一：调用点里 "warn"/"warning"、"ok"/"success" 并存，CSS 只认 warning/success。
    // 治本放在这里，不改 30 个调用点。
    var levelName = level || "info";
    if (levelName === "warn") levelName = "warning";
    else if (levelName === "ok") levelName = "success";

    var timer = null;
    var closed = false;
    var node = null;
    // 错误留在屏幕上久一点：读者往往正在看别处，一闪而过等于没提示。
    var ttl = timeoutMs || (levelName === "error" ? 6000 : 3000);

    function dismiss() {
      if (closed) return;
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }

    function schedule() {
      if (closed) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(dismiss, ttl);
    }

    node = h("div", { class: "toast toast--" + levelName, role: "status" }, [
      h("span", { class: "toast__text", text: String(message) }),
      h("button", {
        class: "toast__close",
        type: "button",
        "aria-label": "关闭提示",
        title: "关闭",
        text: "×",
        onclick: dismiss
      })
    ]);
    node.addEventListener("mouseenter", function () {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    });
    node.addEventListener("mouseleave", schedule);
    host.appendChild(node);
    schedule();
    return node;
  };

  // ---------------------------------------------------------------- 弹窗

  /** 弹窗内可聚焦控件（Tab 陷阱与"打开时聚焦"共用一份选择器）。 */
  var FOCUSABLE = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])'
  ].join(",");

  function focusables(root) {
    if (!root || typeof root.querySelectorAll !== "function") return [];
    var list = root.querySelectorAll(FOCUSABLE);
    var out = [];
    for (var i = 0; i < list.length; i++) {
      // offsetParent 为 null 的（display:none / hidden）不该进循环：
      // 焦点落到看不见的控件上等于焦点消失。
      if (list[i].offsetParent !== null) out.push(list[i]);
    }
    return out;
  }

  /**
   * 打开一个弹窗，返回 { close, body }。ESC 与点遮罩都能关。
   * ``onClose`` 在任何一种关闭方式下都会跑一次——需要"关闭即结束"的调用方
   * （比如 ui.pick）靠它兜底，否则 ES​C 一按 Promise 就永远悬着。
   */
  ui.modal = function (options) {
    var opts = options || {};
    var root = document.getElementById("modal-root");
    if (!root) {
      // 没有挂载点（页面结构被改坏、或某个用例少铺了容器）时，弹窗根本弹不出来。
      // 这时**必须**把 onClose 跑一次：靠它兜底的调用方（ui.confirm / 发布确认框）
      // 否则会等一个永远不会来的 resolve —— 和 ESC 那条事故是同一个形状。
      if (typeof opts.onClose === "function") opts.onClose();
      return { close: function () {}, body: null };
    }
    var body = h("div", { class: "modal__body" }, opts.body || null);
    var foot = opts.footer || null;
    var closed = false;
    // 打开前谁拿着焦点：关闭时要还回去，否则焦点落回 <body>，
    // 键盘用户得从页首重新 Tab 一遍才能回到刚才那个按钮。
    var opener = document.activeElement;

    var close = function () {
      // panel 的父节点是 overlay，不是 #modal-root —— 之前写 root.removeChild(panel)
      // 会抛 NotFoundError（node to be removed is not a child of this node），
      // 弹窗关不掉、后面的 resolve(true) 也永远走不到，用户看到的是「点了发布没反应」。
      if (closed) return;
      closed = true;
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      document.removeEventListener("keydown", onKey, true);
      // 焦点还回去：只在原节点仍挂在文档里时才还，否则焦点会落到一个已卸载的节点上。
      if (opener && opener.isConnected && typeof opener.focus === "function") {
        try {
          opener.focus();
        } catch (_err) {
          /* 老 WebView 对已隐藏节点 focus() 会抛，不阻断关闭 */
        }
      }
      if (typeof opts.onClose === "function") opts.onClose();
    };
    var onKey = function (event) {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
        return;
      }
      // 焦点陷阱：Tab / Shift+Tab 在 panel 内循环，不许跑到遮罩后面的页面上。
      // 没有这一条时 role="dialog" aria-modal="true" 只是一句声明——Tab 照样能出去。
      if (event.key === "Tab") trapTab(event);
    };
    /** 把 Tab 的落点收回 panel：可聚焦控件为空时留在 panel 自己身上。 */
    var trapTab = function (event) {
      var nodes = focusables(panel);
      if (!nodes.length) {
        event.preventDefault();
        panel.focus();
        return;
      }
      var first = nodes[0];
      var last = nodes[nodes.length - 1];
      var active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || active === panel || !panel.contains(active)) {
          event.preventDefault();
          last.focus();
        }
        return;
      }
      if (active === last || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    var panel = h("div", { class: "modal__panel", role: "dialog", "aria-modal": "true", tabindex: "-1" }, [
      h("div", { class: "modal__head" }, [
        h("span", { text: opts.title || "" }),
        h("span", { class: "topbar__spacer" }),
        h("button", {
          class: "btn btn--ghost btn--icon modal__x",
          title: "关闭",
          "aria-label": "关闭",
          text: "×",
          onclick: close
        })
      ]),
      body,
      foot ? h("div", { class: "modal__foot" }, foot) : null
    ]);
    var overlay = h("div", { class: "modal", onclick: function (event) {
      if (event.target === overlay) close();
    } }, [panel]);

    root.appendChild(overlay);
    document.addEventListener("keydown", onKey, true);
    // 打开即把焦点移进弹窗：否则读屏与键盘用户还在页面原处，弹窗对他们是隐形的。
    // 落在 panel 自己身上（tabindex="-1"）而不是首个控件：自动聚焦到单选/输入框
    // 会顺手选中或弹出软键盘，那不是"打开弹窗"该有的副作用；panel 拿到焦点后
    // 第一次 Tab 自然落到第一个可聚焦子节点上。
    try {
      panel.focus();
    } catch (_err) {
      /* 老 WebView 对未布局节点 focus() 会抛，不阻断弹窗 */
    }
    return { close: close, body: body };
  };


  /**
   * 要一个字符串。返回 Promise：确定 resolve(新值)，任何方式关闭 resolve(null)。
   *
   * 为什么不复用 ui.confirm 再让调用方自己读输入框：`ui.modal` 有四条关闭路径
   * （确定 / 取消 / ESC / 点遮罩），只有把「结束」挂进 close 本身 Promise 才不会挂死。
   * 同一族坑在 ui.pick 上已经踩过一次。
   *
   * opts = { title, label, value, placeholder, confirmText, hint, validate }
   * `validate(next)` 返回错误文案就不允许提交（比如「名字不能为空」）。
   */
  ui.prompt = function (opts) {
    var o = opts || {};
    var settled = false;
    var resolvePromise = null;
    var dialog = null;
    // ui.h 的属性是**平铺**写法，没有 attrs 这一层（那是 subtitle_style_form 里
    // 自己包的一层 n()）。这里写成嵌套对象会被 setAttribute 成 attrs="[object Object]"，
    // aria-label 与 data-field 一起丢失——无障碍名没了，判据也定位不到这个框。
    var input = h("input", {
      class: "input",
      type: "text",
      value: o.value == null ? "" : String(o.value),
      placeholder: o.placeholder || "",
      "aria-label": o.label || o.title || "输入",
      "data-field": "prompt"
    });
    var hint = h("div", { class: "field__help", text: o.hint || "" });
    var errorLine = h("div", { class: "field__help field__help--danger", text: "" });
    errorLine.hidden = true;

    function finish(value) {
      if (settled) return;
      settled = true;
      if (resolvePromise) resolvePromise(value);
    }

    function submit() {
      var next = input.value.trim();
      var bad = "";
      if (typeof o.validate === "function") bad = o.validate(next) || "";
      if (bad) {
        errorLine.textContent = bad;
        errorLine.hidden = false;
        input.focus();
        return;
      }
      finish(next);
      if (dialog) dialog.close();
    }

    return new Promise(function (resolve) {
      resolvePromise = resolve;
      input.addEventListener("keydown", function (event) {
        if (event.key === "Enter") {
          event.preventDefault();
          submit();
        }
      });
      dialog = ui.modal({
        title: o.title || "输入",
        body: h("label", { class: "field" }, [
          h("span", { class: "field__label", text: o.label || "" }),
          input,
          hint,
          errorLine
        ]),
        footer: [
          h("button", {
            class: "btn",
            type: "button",
            text: "取消",
            onclick: function () {
              finish(null);
              dialog.close();
            }
          }),
          h("button", {
            class: "btn btn--primary",
            type: "button",
            text: o.confirmText || "确定",
            onclick: submit
          })
        ],
        // ESC / 点遮罩 / × 关掉时两个按钮都没被点：onClose 兜底成「放弃」
        onClose: function () {
          finish(null);
        }
      });
      try {
        input.focus();
        input.select();
      } catch (_err) {
        /* 老 WebView 对未布局节点 focus() 会抛，不阻断弹窗 */
      }
    });
  };

  ui.confirm = function (title, message, options) {
    var opts = options || {};
    var label = opts.confirmText || "确认";
    return new Promise(function (resolve) {
      var settled = false;
      var dialog = ui.modal({
        title: title,
        body: h("p", { class: "page__hint", text: message }),
        footer: [
          h("button", {
            class: "btn",
            text: "取消",
            onclick: function () {
              if (!settled) {
                settled = true;
                resolve(false);
              }
              dialog.close();
            }
          }),
          h("button", {
            class: "btn " + (opts.danger ? "btn--danger" : "btn--primary"),
            text: label,
            onclick: function () {
              if (!settled) {
                settled = true;
                resolve(true);
              }
              dialog.close();
            }
          })
        ],
        // 以前 ESC 关掉时两个按钮都没被点，Promise 永远悬着。onClose 兜底成交。
        onClose: function () {
          if (!settled) {
            settled = true;
            resolve(false);
          }
        }
      });
    });
  };

  /**
   * 选一个值，**一定**给结果。返回 Promise：选中 resolve(值)，任何方式关闭 resolve(null)。
   *
   * 为什么不拿 ui.modal 自己拼：它有关闭四条路径（× / ESC / 点遮罩 / 代码 close），
   * 只有把"结束"挂进 close 本身，Promise 才不会挂死。没有结果就关掉的语义是
   * 「用户放弃了」，调用方必须能区分它和「选了自动检测」——后者是空字符串。
   *
   * opts = { title, hint, options: [{code,label}], more: [...], moreLabel, confirmText }
   */
  var pickSeq = 0;

  ui.pick = function (opts) {
    var o = opts || {};
    var settled = false;
    var chosen = null;
    var hasChoice = false;
    var dialog = null;
    var confirmBtn = null;
    var resolvePromise = null;
    var radioName = "wb-pick-" + ++pickSeq;

    function finish(value) {
      if (settled) return;
      settled = true;
      if (resolvePromise) resolvePromise(value);
    }

    function rows(items) {
      var list = h("div", { class: "langpick__list" });
      (items || []).forEach(function (item) {
        var input = h("input", { type: "radio", name: radioName, value: item.code });
        input.addEventListener("change", function () {
          chosen = item.code;
          hasChoice = true;
          if (confirmBtn) confirmBtn.disabled = false;
        });
        list.appendChild(
          h("label", { class: "langpick__item" }, [
            input,
            h("span", { class: "langpick__name", text: item.label || item.code || "自动检测" }),
            item.code ? h("span", { class: "langpick__code", text: item.code }) : null
          ])
        );
      });
      return list;
    }

    var body = h("div", { class: "langpick" }, [
      o.hint ? h("p", { class: "langpick__hint", text: o.hint }) : null,
      rows(o.options),
      o.more && o.more.length
        ? h("details", { class: "langpick__more" }, [
            h("summary", { text: o.moreLabel || "更多语言" }),
            rows(o.more)
          ])
        : null
    ]);

    return new Promise(function (resolve) {
      resolvePromise = resolve;
      confirmBtn = h("button", {
        class: "btn btn--primary",
        text: o.confirmText || "确定",
        disabled: true,
        onclick: function () {
          if (!hasChoice) return;
          finish(chosen);
          if (dialog) dialog.close();
        }
      });
      dialog = ui.modal({
        title: o.title || "",
        body: body,
        footer: [
          h("button", {
            class: "btn",
            text: "取消",
            onclick: function () {
              finish(null);
              if (dialog) dialog.close();
            }
          }),
          confirmBtn
        ],
        onClose: function () {
          finish(null);
        }
      });
    });
  };

  // ---------------------------------------------------------------- 空态

  ui.empty = function (title, hint, action) {
    return h("div", { class: "empty" }, [
      h("div", { html: ui.svg("folder") }),
      h("div", { class: "empty__title", text: title }),
      hint ? h("div", { class: "empty__hint", text: hint }) : null,
      action || null
    ]);
  };

  /**
   * 加载态：图标 + 一句**机制**文案（"读取素材库…"），不写"请稍候"这类空话。
   *
   * 为什么复用 `.empty` 而不新开一个类：三态在视觉上应当是同一块区域换内容，
   * 换类名会让每个页面各自长出一个「加载中的样子」。`.empty--loading` 只挂动画。
   *
   * **只用于首次加载。** 已有内容时的刷新走「按钮禁用 + 文案变更」
   * （summary.js 的 progressBlock()、clips.js 的 renderActions() 已是这个范式）——
   * 整块替换成 loading 会把键盘焦点吞掉。
   */
  ui.loading = function (text) {
    return h("div", { class: "empty empty--loading", role: "status", "aria-live": "polite" }, [
      h("div", { html: ui.svg("spinner") }),
      h("div", { class: "empty__hint", text: text || "读取中…" })
    ]);
  };

  /**
   * 错误态：**必须带出口**。opts = { title, message, retryText, onRetry }。
   *
   * `onRetry` 为空时才允许没有按钮，且那时 `message` 必须写清下一步
   * （例如"去 设置 → 模型 填好接口地址与 Key"）——报错后唯一出路是
   * "再点一次原动作、而原动作可能已不在视野里"的那批页面，就是这么来的。
   */
  ui.errorBlock = function (opts) {
    var o = opts || {};
    var kids = [h("div", { html: ui.svg("alert") })];
    kids.push(h("div", { class: "empty__title", text: o.title || "读取失败" }));
    if (o.message) kids.push(h("div", { class: "empty__hint", text: o.message }));
    if (o.onRetry) {
      kids.push(
        h("button", {
          class: "btn",
          type: "button",
          text: o.retryText || "重试",
          onclick: o.onRetry
        })
      );
    }
    return h("div", { class: "empty", role: "alert" }, kids);
  };

  /**
   * 从 RpcError 直接产出错误块——**全仓唯一消费 `retryable` 的地方**。
   *
   * 后端 errors.py 的 RETRYABLE_CODES 已经判定过"重试有没有意义"，前端不重新猜：
   * 说可重试才给按钮；不可重试的（VALIDATION / NOT_FOUND / LLM_NOT_CONFIGURED…）
   * 给了按钮只会让人白点一次，改为在 message 里写清该改哪儿。
   */
  ui.errorFrom = function (err, onRetry, title) {
    return ui.errorBlock({
      title: title || "读取失败",
      message: (err && err.message) || "未知原因",
      onRetry: (err && err.retryable && onRetry) ? onRetry : null
    });
  };

  // ---------------------------------------------------------------- 格式化

  ui.formatDuration = function (seconds) {
    var total = Math.max(0, Math.round(Number(seconds) || 0));
    var hh = Math.floor(total / 3600);
    var mm = Math.floor((total % 3600) / 60);
    var ss = total % 60;
    var pad = function (n) {
      return n < 10 ? "0" + n : String(n);
    };
    return hh > 0 ? hh + ":" + pad(mm) + ":" + pad(ss) : mm + ":" + pad(ss);
  };

  ui.formatBytes = function (bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    var units = ["KB", "MB", "GB", "TB"];
    var index = -1;
    do {
      n /= 1024;
      index++;
    } while (n >= 1024 && index < units.length - 1);
    return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + " " + units[index];
  };

  ui.formatPercent = function (value) {
    return Math.round(Math.max(0, Math.min(1, Number(value) || 0)) * 100) + "%";
  };

  // 状态 → 语义色/文案。集中一处，避免每个页面各写一套中文。
  var STATUS = {
    ready: { text: "就绪", cls: "pill--acid" },
    done: { text: "完成", cls: "pill--acid" },
    running: { text: "进行中", cls: "pill--acid" },
    queued: { text: "排队", cls: "" },
    pending: { text: "待处理", cls: "" },
    failed: { text: "失败", cls: "pill--ember" },
    canceled: { text: "已取消", cls: "" },
    paused: { text: "暂停", cls: "" }
  };

  // 项目阶段 → 中文。与后端 stage 字段一一对应（download_worker / importer 写入）。
  var STAGES = {
    new: { text: "待转录", cls: "" },
    downloaded: { text: "已下载", cls: "pill--acid" },
    subtitle: { text: "有字幕", cls: "pill--acid" },
    transcribed: { text: "已转录", cls: "pill--acid" },
    summarized: { text: "已总结", cls: "pill--acid" },
    clipped: { text: "已切片", cls: "pill--acid" },
    merged: { text: "已合并", cls: "pill--acid" },
    published: { text: "已发布", cls: "pill--acid" }
  };
  ui.STAGES = STAGES;

  ui.stageText = function (stage) {
    return (STAGES[stage] || {}).text || stage || "未知";
  };

  ui.stagePill = function (stage) {
    var meta = STAGES[stage] || { text: stage || "未知", cls: "" };
    return h("span", { class: "pill " + meta.cls, "data-stage": stage || "", text: meta.text });
  };

  ui.statusPill = function (status) {
    var meta = STATUS[status] || { text: status || "未知", cls: "" };
    return h("span", { class: "pill " + meta.cls, text: meta.text });
  };

  ui.statusText = function (status) {
    return (STATUS[status] || {}).text || status || "未知";
  };

  /** 徽标要就地改状态时用它取类名，省得重建整个 pill 节点。 */
  ui.statusClass = function (status) {
    return (STATUS[status] || {}).cls || "";
  };

  // 资产类型 → 中文。与后端 wb_asset.kind 一一对应（download_worker / importer / transcriber / service 写入）。
  var ASSET_KINDS = {
    source: "源文件",
    thumb: "封面",
    audio: "音频",
    subtitle: "字幕",
    transcript: "转录稿",
    summary: "总结",
    export: "导出"
  };
  ui.ASSET_KINDS = ASSET_KINDS;

  ui.assetKindText = function (kind) {
    return ASSET_KINDS[kind] || kind || "未知";
  };

  // 项目来源类型 → 中文（覆盖实库 bilibili / local / bili_light 等）。
  var SOURCE_KINDS = {
    bilibili: "B站",
    local: "本地导入",
    bili_light: "轻量总结",
    subtitle_ai: "AI 字幕",
    merge: "合并成片"
  };
  ui.SOURCE_KINDS = SOURCE_KINDS;

  ui.sourceKindText = function (kind) {
    return SOURCE_KINDS[kind] || kind || "";
  };

  ui.formatTime = function (iso) {
    if (!iso) return "—";
    return String(iso).replace("T", " ").slice(0, 16);
  };

  // ---------------------------------------------------------------- 长任务轮询
  //
  // 统一所有页面（subtitles / clips 等）的任务跟踪策略：
  // 前 12 分钟密集跟随，超时后转 3 秒慢速跟随，直到 ~2h40m 才温和脱手为
  // "后台仍在运行"（不当成失败），同时挂 job.any 事件兜底，避免长任务假死报错。
  var POLL_MS = 800;
  var SLOW_MS = 3000;
  var POLL_LIMIT = 900;
  var HARD_LIMIT = 3600;

  function pollDelay(attempts, fastMs) {
    return attempts > POLL_LIMIT ? SLOW_MS : (Number(fastMs) || POLL_MS);
  }

  function pollGaveUp(attempts) {
    return attempts > HARD_LIMIT;
  }

  function pollElapsedMinutes(attempts, fastMs) {
    var f = Number(fastMs) || POLL_MS;
    var fastCount = Math.min(attempts, POLL_LIMIT);
    var slowCount = Math.max(0, attempts - POLL_LIMIT);
    return Math.max(1, Math.round((fastCount * f + slowCount * SLOW_MS) / 60000));
  }

  function watchJob(jobId, opts) {
    var o = opts || {};
    var fastMs = Number(o.fastMs) || POLL_MS;
    var maxRpcErrors = Number(o.maxRpcErrors) || 3;
    var attempts = 0;
    var rpcErrors = 0;
    var stopped = false;
    var settled = false;
    var timer = null;
    var offEvent = null;

    function alive() {
      return typeof o.isAlive !== "function" || !!o.isAlive();
    }

    function cleanup() {
      stopped = true;
      if (timer) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (offEvent) {
        try { offEvent(); } catch (_err) { /* ignore */ }
        offEvent = null;
      }
    }

    function finish(status, job) {
      if (settled || stopped) return;
      settled = true;
      cleanup();
      if (alive() && typeof o.onSettled === "function") {
        o.onSettled(status, job || {});
      }
    }

    if (typeof WB.on === "function") {
      offEvent = WB.on("job.any", function (payload) {
        if (stopped || settled) return;
        if (!alive()) {
          cleanup();
          return;
        }
        if (!payload || String(payload.id || "") !== String(jobId)) return;
        var st = String(payload.status || "");
        if (st !== "succeeded" && st !== "failed" && st !== "canceled") return;
        var candidate = payload.job || payload;
        if (st === "succeeded" && !candidate.result) {
          WB.rpc("job.get", { id: jobId }, { silent: true })
            .then(function (data) {
              var full = (data && data.job) || data || candidate;
              finish(st, full);
            })
            .catch(function () {
              finish(st, candidate);
            });
          return;
        }
        finish(st, candidate);
      });
    }

    function tick() {
      if (stopped || settled) return;
      if (!alive()) {
        cleanup();
        return;
      }
      attempts += 1;
      WB.rpc("job.get", { id: jobId }, { silent: true })
        .then(function (data) {
          if (stopped || settled) return;
          if (!alive()) {
            cleanup();
            return;
          }
          rpcErrors = 0;
          var job = (data && data.job) || data || {};
          var st = String(job.status || "");
          if (st === "succeeded" || st === "failed" || st === "canceled") {
            finish(st, job);
            return;
          }
          if (pollGaveUp(attempts)) {
            if (timer) {
              window.clearTimeout(timer);
              timer = null;
            }
            if (typeof o.onDetached === "function") {
              o.onDetached(job, {
                attempts: attempts,
                elapsedMin: pollElapsedMinutes(attempts, fastMs)
              });
            }
            return;
          }
          if (typeof o.onProgress === "function") {
            o.onProgress(job, {
              attempts: attempts,
              slow: attempts > POLL_LIMIT,
              elapsedMin: pollElapsedMinutes(attempts, fastMs)
            });
          }
          timer = window.setTimeout(tick, pollDelay(attempts, fastMs));
        })
        .catch(function (err) {
          if (stopped || settled) return;
          if (!alive()) {
            cleanup();
            return;
          }
          rpcErrors += 1;
          if (rpcErrors < maxRpcErrors) {
            timer = window.setTimeout(tick, Math.max(1200, pollDelay(attempts, fastMs)));
            return;
          }
          cleanup();
          if (typeof o.onError === "function") {
            o.onError(err);
          }
        });
    }

    if (Number(o.initialDelayMs) > 0) {
      timer = window.setTimeout(tick, Number(o.initialDelayMs));
    } else {
      tick();
    }
    return { stop: cleanup };
  }

  WB.poll = {
    fast: POLL_MS,
    slow: SLOW_MS,
    limit: POLL_LIMIT,
    hard: HARD_LIMIT,
    delay: pollDelay,
    gaveUp: pollGaveUp,
    elapsedMinutes: pollElapsedMinutes,
    watchJob: watchJob
  };
})();
