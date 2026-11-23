/* ============================================================================
 * components/subtitle_style_form.js —— 字幕样式表单（任务 5 拆出的那一半）
 *
 * 只负责「样式对象 → 控件 → 改样式对象」，不做 RPC、不持页面状态。
 * 页面级 owner（pages/styles.js）把 draft 与 onchange 传进来，所以：
 *
 * 1. 这里没有任何 WB.rpc 调用——表单不该知道"存哪"；
 * 2. 这里不判「能不能保存」——内置预设只读是页面的规则；
 * 3. 每个字段都必须真的写进 ASS，否则就是假支持（字段清单与
 *    core/styles.py 的 FACE_* 常量一一对应，两边加字段要一起加）。
 * ========================================================================= */

(function () {
  "use strict";

  var WB = (window.WB = window.WB || {});
  var ui = WB.ui;

  // ui.h 的属性是平铺写法，没有 attrs 这一层。本组件要写的 aria-label 太多，
  // 平铺开每个控件都变成一行长调用，所以在这里包一层。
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

  var FACES = [
    { key: "primary", label: "主字幕", hint: "原文（或译文在上时的第一行）" },
    { key: "secondary", label: "副字幕", hint: "译文那行；只在双语时出现" }
  ];

  var MODES = [["ass", "普通字幕（描边）"], ["rounded", "圆角背景条"]];
  var LAYOUTS = [
    ["original_top", "原文在上"],
    ["translated_top", "译文在上"],
    ["original_only", "仅原文"],
    ["translated_only", "仅译文"]
  ];
  var PREVIEW_TEXTS = [["short", "短句"], ["medium", "中句"], ["long", "长句"]];
  var PREVIEW_ORIENTS = [["landscape", "16:9 横屏"], ["portrait", "9:16 竖屏"]];
  var PREVIEW_BACKDROPS = [["dark", "深色"], ["light", "浅色"], ["image", "图片"]];

  // 字段 → 控件。数值字段统一走 number，颜色走 color，开关走 checkbox；
  // 每一项都在 core/styles.py 的校验范围里，越界会被 validate 一次列全。
  var FACE_NUMBERS = [
    ["size", "字号", 12, 120, 1],
    ["outline_width", "描边", 0, 100, 0.5],
    ["spacing", "字间距", -20, 20, 0.1],
    ["shadow_distance", "阴影距离", 0, 100, 0.5],
    ["blur", "模糊", 0, 100, 0.1],
    ["scale_x", "横向缩放 %", 10, 1000, 1],
    ["scale_y", "纵向缩放 %", 10, 1000, 1],
    ["angle", "旋转角", -360, 360, 0.5],
    ["margin_l", "左边距", 0, 1000, 1],
    ["margin_r", "右边距", 0, 1000, 1],
    ["margin_v", "底边距", 0, 1000, 1]
  ];
  var FACE_COLORS = [
    ["color", "文字色"],
    ["outline_color", "描边色"],
    ["shadow_color", "阴影色"],
    ["background_color", "背景色"]
  ];
  var FACE_ALPHAS = [
    ["opacity", "不透明度"],
    ["outline_opacity", "描边不透明度"],
    ["shadow_opacity", "阴影不透明度"],
    ["background_opacity", "背景不透明度"]
  ];
  var FACE_TOGGLES = [
    ["bold", "加粗"],
    ["italic", "斜体"],
    ["underline", "下划线"],
    ["strikeout", "删除线"]
  ];
  var ALIGNMENTS = [
    [1, "左下"], [2, "中下"], [3, "右下"],
    [4, "左中"], [5, "正中"], [6, "右中"],
    [7, "左上"], [8, "中上"], [9, "右上"]
  ];

  var ctx = {
    draft: null,
    fonts: [],
    onChange: function () {},
    readOnly: false
  };

  function face(key) {
    return (ctx.draft && ctx.draft[key]) || {};
  }

  function touch() {
    if (ctx.onChange) ctx.onChange();
  }

  // 设置项统一成一行卡片：左标题（可带一行说明），右控件。控件宽度由 DESIGN.md 固定，
  // 不在每张卡上单独调，避免同一列控件忽宽忽窄。
  function field(label, control, hint) {
    var text = n("span", { class: "styles__card-text" }, [
      n("span", { class: "styles__card-title", text: label })
    ]);
    if (hint) text.appendChild(n("span", { class: "styles__card-hint", text: hint }));
    return n("div", { class: "styles__card" }, [
      text,
      n("span", { class: "styles__card-control" }, [control])
    ]);
  }

  function groupBlock(title, children) {
    return n("section", { class: "styles__group" }, [
      n("h3", { class: "styles__group-title", text: title }),
      n("div", { class: "styles__group-body" }, children.filter(Boolean))
    ]);
  }

  function subGroup(title, children) {
    return n("div", { class: "styles__subgroup" }, [
      n("h4", { class: "styles__subgroup-title", text: title }),
      n("div", { class: "styles__subgroup-body" }, children.filter(Boolean))
    ]);
  }

  // 高级设置默认收起；重画表单时按这张表恢复，别让用户一改值就全弹开。
  var expanded = { primary: false, secondary: false, rounded: false };

  function advancedBlock(key, children) {
    var box = n("details", {
      class: "styles__advanced",
      attrs: { "data-advanced": key }
    }, [
      n("summary", { class: "styles__advanced-summary", text: "高级设置" }),
      n("div", { class: "styles__advanced-body" }, children.filter(Boolean))
    ]);
    box.open = !!expanded[key];
    box.addEventListener("toggle", function () {
      expanded[key] = box.open;
    });
    return box;
  }

  function numberInput(faceKey, fieldName, label, min, max, step, hint) {
    var input = n("input", {
      class: "input styles__num",
      type: "number",
      value: face(faceKey)[fieldName],
      min: min, max: max, step: step || 1,
      attrs: { "aria-label": label, "data-face": faceKey, "data-field": fieldName }
    });
    if (ctx.readOnly) input.disabled = true;
    input.addEventListener("input", function () {
      var raw = Number(input.value);
      // 空串/半截输入先不写：用户清空重打时写 NaN 会让预览闪一下空白
      if (input.value === "" || !isFinite(raw)) return;
      ctx.draft[faceKey][fieldName] = raw;
      touch();
    });
    return field(label, input, hint);
  }

  function colorInput(faceKey, fieldName, label, hint) {
    var input = n("input", {
      class: "input styles__color",
      type: "color",
      value: face(faceKey)[fieldName],
      attrs: { "aria-label": label, "data-face": faceKey, "data-field": fieldName }
    });
    if (ctx.readOnly) input.disabled = true;
    input.addEventListener("input", function () {
      ctx.draft[faceKey][fieldName] = input.value;
      touch();
    });
    return field(label, input, hint);
  }

  function alphaInput(faceKey, fieldName, label) {
    var value = Number(face(faceKey)[fieldName]);
    if (!isFinite(value)) value = 1;
    var readout = n("span", { class: "styles__hint", text: Math.round(value * 100) + "%" });
    var range = n("input", {
      class: "styles__range",
      type: "range",
      min: 0, max: 1, step: 0.05,
      value: value,
      attrs: { "aria-label": label, "data-face": faceKey, "data-field": fieldName }
    });
    if (ctx.readOnly) range.disabled = true;
    range.addEventListener("input", function () {
      var next = Number(range.value);
      ctx.draft[faceKey][fieldName] = next;
      readout.textContent = Math.round(next * 100) + "%";
      touch();
    });
    return field(label, n("span", { class: "styles__range-wrap" }, [range, readout]));
  }

  function toggleInput(faceKey, fieldName, label) {
    var box = n("input", { type: "checkbox", attrs: { "aria-label": label, "data-face": faceKey, "data-field": fieldName } });
    box.checked = !!face(faceKey)[fieldName];
    if (ctx.readOnly) box.disabled = true;
    box.addEventListener("change", function () {
      ctx.draft[faceKey][fieldName] = box.checked;
      touch();
    });
    return field(label, box);
  }

  function fontSelect(faceKey, label) {
    var select = n("select", { class: "select", attrs: { "aria-label": label + "字体", "data-face": faceKey, "data-field": "font" } });
    var current = face(faceKey).font || "Microsoft YaHei";
    var fonts = (ctx.fonts || []).slice();
    // 当前字体可能已从系统里卸掉：仍要出现在下拉里，否则界面会静默显示成别的字体
    if (fonts.indexOf(current) < 0) fonts.unshift(current);
    fonts.forEach(function (name) {
      var opt = n("option", { text: name, attrs: { value: name } });
      if (name === current) opt.selected = true;
      select.appendChild(opt);
    });
    if (ctx.readOnly) select.disabled = true;
    select.addEventListener("change", function () {
      ctx.draft[faceKey].font = select.value;
      touch();
    });
    return field("字体", select);
  }

  function alignSelect(faceKey) {
    var select = n("select", { class: "select", attrs: { "aria-label": "对齐", "data-face": faceKey, "data-field": "alignment" } });
    var current = Number(face(faceKey).alignment || 2);
    ALIGNMENTS.forEach(function (pair) {
      var opt = n("option", { text: pair[1], attrs: { value: String(pair[0]) } });
      if (pair[0] === current) opt.selected = true;
      select.appendChild(opt);
    });
    if (ctx.readOnly) select.disabled = true;
    select.addEventListener("change", function () {
      ctx.draft[faceKey].alignment = Number(select.value);
      touch();
    });
    return field("对齐", select);
  }

  function borderSelect(faceKey) {
    var select = n("select", { class: "select", attrs: { "aria-label": "边框样式", "data-face": faceKey, "data-field": "border_style" } });
    [[1, "描边 + 阴影"], [3, "实心框"]].forEach(function (pair) {
      var opt = n("option", { text: pair[1], attrs: { value: String(pair[0]) } });
      if (Number(face(faceKey).border_style || 1) === pair[0]) opt.selected = true;
      select.appendChild(opt);
    });
    if (ctx.readOnly) select.disabled = true;
    select.addEventListener("change", function () {
      ctx.draft[faceKey].border_style = Number(select.value);
      touch();
    });
    return field("边框样式", select);
  }

  function faceBlock(spec) {
    var key = spec.key;
    var cards = [
      fontSelect(key, spec.label),
      numberInput(key, "size", "字号", 12, 120, 1),
      numberInput(key, "spacing", "间距", -20, 20, 0.1, "字间距（px）"),
      colorInput(key, "color", "颜色"),
      colorInput(key, "outline_color", "边框颜色"),
      numberInput(key, "outline_width", "边框大小", 0, 100, 0.5, "0 为无描边")
    ];
    var advanced = advancedBlock(key, [
      n("div", { class: "styles__advanced-inner" }, [
        subGroup("文字效果", [
          toggleInput(key, "bold", "加粗"),
          toggleInput(key, "italic", "斜体"),
          toggleInput(key, "underline", "下划线"),
          toggleInput(key, "strikeout", "删除线"),
          alphaInput(key, "opacity", "不透明度"),
          alphaInput(key, "outline_opacity", "描边不透明度"),
          numberInput(key, "blur", "模糊", 0, 100, 0.1)
        ]),
        subGroup("阴影", [
          numberInput(key, "shadow_distance", "阴影距离", 0, 100, 0.5, "0 为无阴影"),
          colorInput(key, "shadow_color", "阴影颜色"),
          alphaInput(key, "shadow_opacity", "阴影不透明度")
        ]),
        subGroup("背景", [
          borderSelect(key),
          colorInput(key, "background_color", "背景颜色", "实心框样式下生效"),
          alphaInput(key, "background_opacity", "背景不透明度")
        ]),
        subGroup("位置与对齐", [
          alignSelect(key),
          numberInput(key, "margin_l", "左边距", 0, 1000, 1),
          numberInput(key, "margin_r", "右边距", 0, 1000, 1),
          numberInput(key, "margin_v", "底边距", 0, 1000, 1)
        ]),
        subGroup("变形", [
          numberInput(key, "scale_x", "横向缩放", 10, 1000, 1),
          numberInput(key, "scale_y", "纵向缩放", 10, 1000, 1),
          numberInput(key, "angle", "旋转角", -360, 360, 0.5, "单位：度")
        ])
      ])
    ]);
    return groupBlock(spec.label, cards.concat([advanced]));
  }

  function roundedBlock() {
    var rnd = (ctx.draft && ctx.draft.rounded) || {};
    function num(fieldName, label, min, max, step, hint) {
      var input = n("input", {
        class: "input styles__num", type: "number",
        value: rnd[fieldName], min: min, max: max, step: step || 1,
        attrs: { "aria-label": label, "data-field": fieldName }
      });
      if (ctx.readOnly) input.disabled = true;
      input.addEventListener("input", function () {
        var raw = Number(input.value);
        if (input.value === "" || !isFinite(raw)) return;
        ctx.draft.rounded[fieldName] = raw;
        touch();
      });
      return field(label, input, hint);
    }
    function color(fieldName, label, hint) {
      var input = n("input", {
        class: "input styles__color", type: "color", value: rnd[fieldName],
        attrs: { "aria-label": label, "data-field": fieldName }
      });
      if (ctx.readOnly) input.disabled = true;
      input.addEventListener("input", function () {
        ctx.draft.rounded[fieldName] = input.value;
        touch();
      });
      return field(label, input, hint);
    }
    function toggle(fieldName, label) {
      var box = n("input", { type: "checkbox", attrs: { "aria-label": label, "data-field": fieldName } });
      box.checked = rnd[fieldName] !== false;
      if (ctx.readOnly) box.disabled = true;
      box.addEventListener("change", function () {
        ctx.draft.rounded[fieldName] = box.checked;
        touch();
      });
      return field(label, box);
    }
    var alpha = Number(rnd.bg_alpha);
    if (!isFinite(alpha)) alpha = 0.6;
    var alphaLabel = n("span", { class: "styles__hint", text: Math.round(alpha * 100) + "%" });
    var alphaRange = n("input", {
      class: "styles__range", type: "range", min: 0, max: 1, step: 0.05, value: alpha,
      attrs: { "aria-label": "背景不透明度", "data-field": "bg_alpha" }
    });
    if (ctx.readOnly) alphaRange.disabled = true;
    alphaRange.addEventListener("input", function () {
      ctx.draft.rounded.bg_alpha = Number(alphaRange.value);
      alphaLabel.textContent = Math.round(Number(alphaRange.value) * 100) + "%";
      touch();
    });
    var cards = [
      fontSelect("rounded", "圆角背景"),
      num("size", "字号", 12, 120, 1),
      color("text_color", "文字颜色"),
      color("bg_color", "背景颜色"),
      field("背景不透明度", n("span", { class: "styles__range-wrap" }, [alphaRange, alphaLabel])),
      num("corner_radius", "圆角半径", 0, 40, 1, "预览生效；导出 ASS 按方框近似")
    ];
    var advanced = advancedBlock("rounded", [
      subGroup("内边距与间距", [
        num("padding_h", "左右内边距", 0, 200, 1),
        num("padding_v", "上下内边距", 0, 100, 1),
        num("margin_bottom", "底边距", 0, 400, 1),
        num("line_spacing", "行距", 0, 40, 1),
        num("letter_spacing", "字间距", -20, 20, 0.1)
      ]),
      subGroup("背景范围", [
        toggle("primary_box", "主字幕带背景"),
        toggle("secondary_box", "副字幕带背景")
      ])
    ]);
    return groupBlock("圆角背景", cards.concat([advanced]));
  }

  // 组1：渲染模式 + 字幕排布。圆角模式只认 rounded 记录，排布项在该模式下不生效。
  function basicBlock() {
    var conf = ctx.draft;
    var mode = n("select", { class: "select", attrs: { "aria-label": "渲染模式", "data-field": "mode" } });
    MODES.forEach(function (pair) {
      var opt = n("option", { text: pair[1], attrs: { value: pair[0] } });
      if (pair[0] === conf.mode) opt.selected = true;
      mode.appendChild(opt);
    });
    if (ctx.readOnly) mode.disabled = true;
    mode.addEventListener("change", function () {
      if (conf.mode === mode.value) return;
      ctx.draft.mode = mode.value;
      touch();
      if (typeof ctx.onModeChange === "function") ctx.onModeChange();
    });
    var cards = [field("渲染模式", mode)];
    if (conf.mode !== "rounded") {
      var layout = n("select", { class: "select", attrs: { "aria-label": "字幕排布", "data-field": "layout" } });
      LAYOUTS.forEach(function (pair) {
        var opt = n("option", { text: pair[1], attrs: { value: pair[0] } });
        if (pair[0] === conf.layout) opt.selected = true;
        layout.appendChild(opt);
      });
      if (ctx.readOnly) layout.disabled = true;
      layout.addEventListener("change", function () {
        ctx.draft.layout = layout.value;
        touch();
      });
      cards.push(field("字幕排布", layout));
      var gap = n("input", {
        class: "input styles__num", type: "number", value: conf.vertical_gap,
        min: 0, max: 1000, step: 1,
        attrs: { "aria-label": "垂直间距", "data-field": "vertical_gap" }
      });
      if (ctx.readOnly) gap.disabled = true;
      gap.addEventListener("input", function () {
        var raw = Number(gap.value);
        if (gap.value === "" || !isFinite(raw)) return;
        ctx.draft.vertical_gap = raw;
        touch();
      });
      cards.push(field("垂直间距", gap, "主副两行之间的距离（px）"));
    }
    return groupBlock("字幕排布", cards);
  }

  // 组3：预览设置。只影响右栏预览，不写进样式记录。
  function previewBlock() {
    if (!ctx.draft.preview) ctx.draft.preview = {};
    var pv = ctx.draft.preview;
    function pick(label, fieldName, options, fallback) {
      var select = n("select", {
        class: "select",
        attrs: { "aria-label": label, "data-field": "preview." + fieldName }
      });
      options.forEach(function (pair) {
        var opt = n("option", { text: pair[1], attrs: { value: pair[0] } });
        if (pair[0] === (pv[fieldName] || fallback)) opt.selected = true;
        select.appendChild(opt);
      });
      if (ctx.readOnly) select.disabled = true;
      select.addEventListener("change", function () {
        ctx.draft.preview[fieldName] = select.value;
        touch();
      });
      return field(label, select);
    }
    return groupBlock("预览设置", [
      pick("文本长度", "text_length", PREVIEW_TEXTS, "medium"),
      pick("画幅", "orientation", PREVIEW_ORIENTS, "landscape"),
      pick("背景", "background", PREVIEW_BACKDROPS, "dark")
    ]);
  }

  /**
   * 渲染整份表单。返回的节点由调用方挂进页面；改值只改传入的 draft 对象。
   * @param {{draft: object, fonts?: string[], onChange?: Function, readOnly?: boolean,
   *          onModeChange?: Function}} options
   */
  function render(options) {
    var opts = options || {};
    ctx.draft = opts.draft || null;
    ctx.fonts = opts.fonts || [];
    ctx.onChange = opts.onChange || function () {};
    ctx.onModeChange = opts.onModeChange || null;
    ctx.readOnly = !!opts.readOnly;
    if (!ctx.draft) {
      return n("p", { class: "styles__hint", text: "还没有可编辑的样式。" });
    }
    var isRounded = ctx.draft.mode === "rounded";
    return n("div", { class: "styles__form" }, [
      basicBlock(),
      isRounded ? roundedBlock() : null,
      isRounded ? null : faceBlock(FACES[0]),
      isRounded ? null : faceBlock(FACES[1]),
      previewBlock()
    ]);
  }

  WB.components = WB.components || {};
  WB.components.subtitleStyleForm = {
    render: render,
    FACES: FACES,
    LAYOUTS: LAYOUTS,
    MODES: MODES,
    ALIGNMENTS: ALIGNMENTS
  };
})();