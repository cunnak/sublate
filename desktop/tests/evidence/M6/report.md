# M6 真窗 E2E 与截图报告

执行者：qa-e2e-parity-implementer（M6-3）  
生成时间（metrics）：2026-12-02T00:13:21.473Z  
判定：PASS（exit=0）

## 汇总

| 指标 | 读数 |
| --- | --- |
| checks | 74 |
| passed | 74 |
| failed | 0 |
| blocked | 0 |
| consoleErrors | 0 |
| screenshots | 15 |

## 检查明细

| 组 | 检查项 | 结果 | 读数 |
| --- | --- | --- | --- |
| A | 真窗工作台已挂载 | PASS | {"readyState": "complete", "route": "workbench", "hash": "", "rootChildren": 1, "workbenchNodes": 1, "stageTabs": 7, "skin": "studio", "stage": "capture", "hasBridge": true} |
| A | 默认路由为 capture | PASS | {"stage": "capture", "hash": ""} |
| A | 顶栏 7 个阶段 Tab 完整 | PASS | ["capture", "library", "subtitle", "summary", "clip", "merge", "publish"] |
| A | 采集 页真实业务控件全部存在 | PASS | {"capture-url": 1} |
| A | 采集 页零原生 select | PASS | 0 |
| A | 采集 页零 M3 占位文案 | PASS | [] |
| A | 采集 工具栏主按钮 <= 1 | PASS | {"toolbarPrimary": 1, "primary": 1, "legacy": 0} |
| A | 素材库 页真实业务控件全部存在 | PASS | {"library-search": 1} |
| A | 素材库 页零原生 select | PASS | 0 |
| A | 素材库 页零 M3 占位文案 | PASS | [] |
| A | 素材库 工具栏主按钮 <= 1 | PASS | {"toolbarPrimary": 1, "primary": 1, "legacy": 0} |
| A | 字幕 页真实业务控件全部存在 | PASS | {"subtitle-search": 1, "subtitle-table": 1} |
| A | 字幕 页零原生 select | PASS | 0 |
| A | 字幕 页零 M3 占位文案 | PASS | [] |
| A | 字幕 工具栏主按钮 <= 1 | PASS | {"toolbarPrimary": 1, "primary": 1, "legacy": 0} |
| A | 总结 页真实业务控件全部存在 | PASS | {"summary-refine-input": 1} |
| A | 总结 页零原生 select | PASS | 0 |
| A | 总结 页零 M3 占位文案 | PASS | [] |
| A | 总结 工具栏主按钮 <= 1 | PASS | {"toolbarPrimary": 1, "primary": 1, "legacy": 0} |
| B | 轻量总结输入行存在 | PASS | {"exists": true, "rowHeight": 54, "fieldHeight": 54, "inputHeight": 32, "buttonHeight": 32, "bottomDelta": 0, "alignItems": "flex-end", "label": "链接 / BV号", "placeholder": "粘贴B站链接 / BV号，回车解析", "pageScrollWidth": 1280, "viewportWidth": 1280} |
| B | 轻量总结输入框高 32px（±1） | PASS | 32 |
| B | 轻量总结按钮高 32px（±1） | PASS | 32 |
| B | 轻量总结输入行底边对齐（±1px） | PASS | 0 |
| B | 轻量总结 label 与 placeholder 不重复 | PASS | {"label": "链接 / BV号", "placeholder": "粘贴B站链接 / BV号，回车解析"} |
| A | 切片 页真实业务控件全部存在 | PASS | {"clip-candidates": 1, "nle-channels": 1} |
| A | 切片 页零原生 select | PASS | 0 |
| A | 切片 页零 M3 占位文案 | PASS | [] |
| A | 切片 工具栏主按钮 <= 1 | PASS | {"toolbarPrimary": 1, "primary": 2, "legacy": 0} |
| A | 合并 页真实业务控件全部存在 | PASS | {"merge-dropzone": 1, "merge-start": 1} |
| A | 合并 页零原生 select | PASS | 0 |
| A | 合并 页零 M3 占位文案 | PASS | [] |
| A | 合并 工具栏主按钮 <= 1 | PASS | {"toolbarPrimary": 1, "primary": 1, "legacy": 0} |
| A | 发布 页真实业务控件全部存在 | PASS | {"publish-title": 1, "publish-content": 1} |
| A | 发布 页零原生 select | PASS | 0 |
| A | 发布 页零 M3 占位文案 | PASS | [] |
| A | 发布 工具栏主按钮 <= 1 | PASS | {"toolbarPrimary": 1, "primary": 1, "legacy": 0} |
| B | 任务中心已渲染至少 2 条真实任务 | PASS | 3 |
| B | 任务状态全部为中文 | PASS | ["已完成", "已完成", "失败"] |
| B | 终态任务 100% 有「耗时 · 产物」摘要 | PASS | ["耗时 4 秒 · 产物 C:\\Users\\b1596\\AppDa\\…\\m6-source.mp4", "耗时 4 秒 · 产物 C:\\Users\\b1596\\AppDa\\…\\m6-summary.md", "耗时 4 秒 · 产物 无产物"] |
| B | succeeded 终态显示「已完成」 | PASS | [{"status": "succeeded", "text": "已完成"}] |
| B | 演示按钮默认隐藏 | PASS | {"demoCount": 0, "devToolsVisible": false} |
| C | NLE 根节点暴露 tier/compat_status（缺字段回落 standard/unknown） | PASS | {"tier": "standard", "compatStatus": "unknown"} |
| C | NLE 每个通道卡片暴露 data-tier/data-compat-status 渲染位（缺字段为空） | PASS | [{"channel": "otio", "tier": "", "compatStatus": ""}, {"channel": "bundle", "tier": "", "compatStatus": ""}, {"channel": "jianying", "tier": "", "compatStatus": ""}] |
| C | NLE 通道顺序 = otio -> bundle -> jianying | PASS | ["otio", "bundle", "jianying"] |
| C | 默认通道为 otio 且带默认徽章 | PASS | {"channel": "otio", "order": "0", "checked": "true", "tier": "", "compatStatus": "", "text": "1达芬奇 OTIO · otio已检测到达芬奇，用「文件 → 导入 → 时间线」打开 .otio默认通道", "hasDefaultBadge": true} |
| C | 剪映兼容槽位存在且 code = nle.jianying.v5_limit | PASS | {"code": "nle.jianying.v5_limit", "status": "unknown", "text": "兼容提示：仅支持剪映 5.9.x 或 CapCut 国际版；大陆版 6.0+ 草稿已加密，优先推荐使用达芬奇 OTIO 或降级包。", "borderLeftWidth": "3px", "borderLeftColor": "rgb(240, 136, 62)"} |
| C | 剪映兼容提示含 5.9.x 与加密说明 | PASS | "兼容提示：仅支持剪映 5.9.x 或 CapCut 国际版；大陆版 6.0+ 草稿已加密，优先推荐使用达芬奇 OTIO 或降级包。" |
| C | 剪映兼容槽位左侧 3px 且颜色来自 --ember | PASS | {"width": "3px", "color": "rgb(240, 136, 62)", "ember": "rgb(240, 136, 62)"} |
| C | 业务页正文零 bili-scribe 文案 | PASS | false |
| C | 点击通道卡片会切换选中项（bundle） | PASS | [{"channel": "otio", "checked": "false"}, {"channel": "bundle", "checked": "true"}, {"channel": "jianying", "checked": "false"}] |
| D | 设置页 styles__card 数量 >= 4 | PASS | 4 |
| D | 外观区存在且默认皮肤 studio | PASS | {"cards": 4, "appearance": true, "devChecked": false, "skin": "studio"} |
| D | 皮肤选择真实生效（ark -> studio） | PASS | {"skinArk": "ark"} |
| D | 提示音选项真实切换（muted -> all） | PASS | {"mutedChecked": "true", "allChecked": "true"} |
| D | 开发工具开关真实持久化（false -> true -> false） | PASS | {"devBefore": false, "on": true, "off": false} |
| D | 关于卡片存在且 MiSans 声明逐字一致 | PASS | {"actual": "本软件界面中文字体使用了小米 MiSans 字体，该字体归小米科技有限责任公司所有并遵循《MiSans 字体知识产权许可协议》，不适用本软件的 MIT 开源再授权。"} |
| D | 关于致谢保留 bili-scribe 且仅此一处 | PASS | " 致谢感谢所有参与测试与反馈的创作者，以及开源社区提供的组件与工具。上游致谢：bili-scribe 项目及其作者，为本工作台的采集与总结流程提供了重要参考。" |
| D | 独立关于页 MiSans 声明同样逐字一致 | PASS | {"actual": "本软件界面中文字体使用了小米 MiSans 字体，该字体归小米科技有限责任公司所有并遵循《MiSans 字体知识产权许可协议》，不适用本软件的 MIT 开源再授权。"} |
| D | 独立关于页含 bili-scribe 致谢 | PASS | " 致谢感谢所有参与测试与反馈的创作者，以及开源社区提供的组件与工具。上游致谢：bili-scribe 项目及其作者，为本工作台的采集与总结流程提供了重要参考。" |
| E | studio 1280x800 顶栏 7 Tab 零省略 | PASS | [{"key": "capture", "slack": 2.83}, {"key": "library", "slack": 3.34}, {"key": "subtitle", "slack": 3.34}, {"key": "summary", "slack": 3.34}, {"key": "clip", "slack": 3.34}, {"key": "merge", "slack": 2.83}, {"key": "publish", "slack": 4.09}] |
| E | studio 1280x800 顶栏/阶段栏零横向滚动 | PASS | {"rail": {"left": 33, "right": 484, "top": 6, "bottom": 32, "width": 451, "height": 26, "scrollWidth": 451, "clientWidth": 451}, "topbar": {"left": 0, "right": 1280, "top": 0, "bottom": 38, "width": 1280, "height": 38, "scrollWidth": 1278, "clientWidth": 1278}, "docScrollWidth": 1280, "viewport": 1280} |
| E | studio 1100x720 顶栏 7 Tab 零省略 | PASS | [{"key": "capture", "slack": 2.83}, {"key": "library", "slack": 3.34}, {"key": "subtitle", "slack": 3.34}, {"key": "summary", "slack": 3.34}, {"key": "clip", "slack": 3.34}, {"key": "merge", "slack": 2.83}, {"key": "publish", "slack": 4.09}] |
| E | studio 1100x720 顶栏/阶段栏零横向滚动 | PASS | {"rail": {"left": 33, "right": 484, "top": 6, "bottom": 32, "width": 451, "height": 26, "scrollWidth": 451, "clientWidth": 451}, "topbar": {"left": 0, "right": 1100, "top": 0, "bottom": 38, "width": 1100, "height": 38, "scrollWidth": 1098, "clientWidth": 1098}, "docScrollWidth": 1100, "viewport": 1100} |
| E | ark 1280x800 顶栏 7 Tab 零省略 | PASS | [{"key": "capture", "slack": 2.83}, {"key": "library", "slack": 3.34}, {"key": "subtitle", "slack": 3.34}, {"key": "summary", "slack": 3.34}, {"key": "clip", "slack": 3.34}, {"key": "merge", "slack": 2.83}, {"key": "publish", "slack": 4.09}] |
| E | ark 1280x800 顶栏/阶段栏零横向滚动 | PASS | {"rail": {"left": 33, "right": 484, "top": 6, "bottom": 32, "width": 451, "height": 26, "scrollWidth": 451, "clientWidth": 451}, "topbar": {"left": 0, "right": 1280, "top": 0, "bottom": 38, "width": 1280, "height": 38, "scrollWidth": 1278, "clientWidth": 1278}, "docScrollWidth": 1280, "viewport": 1280} |
| E | ark 1100x720 顶栏 7 Tab 零省略 | PASS | [{"key": "capture", "slack": 2.83}, {"key": "library", "slack": 3.34}, {"key": "subtitle", "slack": 3.34}, {"key": "summary", "slack": 3.34}, {"key": "clip", "slack": 3.34}, {"key": "merge", "slack": 2.83}, {"key": "publish", "slack": 4.09}] |
| E | ark 1100x720 顶栏/阶段栏零横向滚动 | PASS | {"rail": {"left": 33, "right": 484, "top": 6, "bottom": 32, "width": 451, "height": 26, "scrollWidth": 451, "clientWidth": 451}, "topbar": {"left": 0, "right": 1100, "top": 0, "bottom": 38, "width": 1100, "height": 38, "scrollWidth": 1098, "clientWidth": 1098}, "docScrollWidth": 1100, "viewport": 1100} |
| E | exhibition 1280x800 顶栏 7 Tab 零省略 | PASS | [{"key": "capture", "slack": 2.83}, {"key": "library", "slack": 3.34}, {"key": "subtitle", "slack": 3.34}, {"key": "summary", "slack": 3.34}, {"key": "clip", "slack": 3.34}, {"key": "merge", "slack": 2.83}, {"key": "publish", "slack": 4.09}] |
| E | exhibition 1280x800 顶栏/阶段栏零横向滚动 | PASS | {"rail": {"left": 33, "right": 484, "top": 6, "bottom": 32, "width": 451, "height": 26, "scrollWidth": 451, "clientWidth": 451}, "topbar": {"left": 0, "right": 1280, "top": 0, "bottom": 38, "width": 1280, "height": 38, "scrollWidth": 1278, "clientWidth": 1278}, "docScrollWidth": 1280, "viewport": 1280} |
| E | exhibition 1100x720 顶栏 7 Tab 零省略 | PASS | [{"key": "capture", "slack": 2.83}, {"key": "library", "slack": 3.34}, {"key": "subtitle", "slack": 3.34}, {"key": "summary", "slack": 3.34}, {"key": "clip", "slack": 3.34}, {"key": "merge", "slack": 2.83}, {"key": "publish", "slack": 4.09}] |
| E | exhibition 1100x720 顶栏/阶段栏零横向滚动 | PASS | {"rail": {"left": 33, "right": 484, "top": 6, "bottom": 32, "width": 451, "height": 26, "scrollWidth": 451, "clientWidth": 451}, "topbar": {"left": 0, "right": 1100, "top": 0, "bottom": 38, "width": 1100, "height": 38, "scrollWidth": 1098, "clientWidth": 1098}, "docScrollWidth": 1100, "viewport": 1100} |
| E | 截图矩阵共 15 张（6 皮肤视口 + 7 阶段 + 设置/关于） | PASS | 15 |
| A | 全程零控制台错误 | PASS | [] |
| F | 真实四份配置启动前后 sha256 完全一致 | PASS | {"before": {".bili-scribe/config.yaml": "619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441", ".bili-scribe/workbench.json": "0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8", ".video-workbench/config.yaml": "83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e", ".video-workbench/workbench.json": "f23cca3dd1ef1370e3061e6ea2afdf16693ef96fc3225da9befea4e012953501"}, "after": {".bili-scribe/config.yaml": "619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441", ".bili-scribe/workbench.json": "0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8", ".video-workbench/config.yaml": "83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e", ".video-workbench/workbench.json": "f23cca3dd1ef1370e3061e6ea2afdf16693ef96fc3225da9befea4e012953501"}} |

## 截图

| 文件名 | 路径 | 宽高 | 字节 |
| --- | --- | --- | --- |
| m6-E-studio-1280x800-workbench.png | docs/screenshots/desktop-pro-m6/m6-E-studio-1280x800-workbench.png | 1280x800 | 131697 |
| m6-E-studio-1100x720-workbench.png | docs/screenshots/desktop-pro-m6/m6-E-studio-1100x720-workbench.png | 1100x720 | 122588 |
| m6-E-ark-1280x800-workbench.png | docs/screenshots/desktop-pro-m6/m6-E-ark-1280x800-workbench.png | 1280x800 | 129359 |
| m6-E-ark-1100x720-workbench.png | docs/screenshots/desktop-pro-m6/m6-E-ark-1100x720-workbench.png | 1100x720 | 122135 |
| m6-E-exhibition-1280x800-workbench.png | docs/screenshots/desktop-pro-m6/m6-E-exhibition-1280x800-workbench.png | 1280x800 | 130591 |
| m6-E-exhibition-1100x720-workbench.png | docs/screenshots/desktop-pro-m6/m6-E-exhibition-1100x720-workbench.png | 1100x720 | 123332 |
| m6-E-stage-capture.png | docs/screenshots/desktop-pro-m6/m6-E-stage-capture.png | 1280x800 | 129766 |
| m6-E-stage-library.png | docs/screenshots/desktop-pro-m6/m6-E-stage-library.png | 1280x800 | 172875 |
| m6-E-stage-subtitle.png | docs/screenshots/desktop-pro-m6/m6-E-stage-subtitle.png | 1280x800 | 168976 |
| m6-E-stage-summary.png | docs/screenshots/desktop-pro-m6/m6-E-stage-summary.png | 1280x800 | 159880 |
| m6-E-stage-clip.png | docs/screenshots/desktop-pro-m6/m6-E-stage-clip.png | 1280x800 | 168005 |
| m6-E-stage-merge.png | docs/screenshots/desktop-pro-m6/m6-E-stage-merge.png | 1280x800 | 150053 |
| m6-E-stage-publish.png | docs/screenshots/desktop-pro-m6/m6-E-stage-publish.png | 1280x800 | 210381 |
| m6-E-settings.png | docs/screenshots/desktop-pro-m6/m6-E-settings.png | 1280x800 | 75415 |
| m6-E-about.png | docs/screenshots/desktop-pro-m6/m6-E-about.png | 1280x800 | 92542 |

## 真实配置 sha256（启动前 / 退出后）

| 配置 | 启动前 | 退出后 | 一致 |
| --- | --- | --- | --- |
| .bili-scribe/config.yaml | 619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441 | 619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441 | YES |
| .bili-scribe/workbench.json | 0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8 | 0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8 | YES |
| .video-workbench/config.yaml | 83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e | 83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e | YES |
| .video-workbench/workbench.json | f23cca3dd1ef1370e3061e6ea2afdf16693ef96fc3225da9befea4e012953501 | f23cca3dd1ef1370e3061e6ea2afdf16693ef96fc3225da9befea4e012953501 | YES |

## BLOCKED

无

## 控制台错误

无
