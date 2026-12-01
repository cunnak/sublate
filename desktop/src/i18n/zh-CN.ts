/**
 * zh-CN.ts —— 换壳期唯一字典真源（零依赖强类型 i18n）。
 * ---------------------------------------------------------------------------
 * 键名统一 2–3 段小写点分 <scope>.<module>.<item>；变量插值统一 {name}。
 * 自 M3 起所有新写界面文案一律走 t("...")，禁止在组件 JSX 里裸写中文。
 */
export const zhCN = {
  /* ------------------------------------------------------------------ 应用 */
  "app.name": "VideoWorkbench",
  "app.offline": "后端未连接，界面处于离线占位状态",

  /* ----------------------------------------------------------------- 顶栏 */
  "topbar.stage.rail": "工作区阶段",
  "topbar.project.label": "当前激活项目",
  "topbar.project.none": "未选择项目",
  "topbar.project.empty": "项目库为空",
  "topbar.project.loading": "读取项目…",
  "topbar.project.error": "项目读取失败",
  "topbar.project.switch": "切换项目",
  "topbar.project.refresh": "刷新项目列表",
  "topbar.project.badge.duration": "时长",
  "topbar.project.badge.resolution": "分辨率",
  "topbar.search.placeholder": "搜索项目与命令",
  "topbar.search.hint": "全局搜索（命令面板在 M4 接入）",

  /* --------------------------------------------------------- 7 阶段工作区 */
  "stage.capture.title": "新建采集",
  "stage.library.title": "素材库",
  "stage.subtitle.title": "字幕台",
  "stage.summary.title": "总结台",
  "stage.clip.title": "切片台",
  "stage.merge.title": "合并导出",
  "stage.publish.title": "发布",

  "stage.summary.mode.label": "总结模式",
  "stage.summary.mode.project": "项目总结",
  "stage.summary.mode.light": "轻量总结",
  "stage.summary.mode.project.hint": "读项目字幕，走完整三轮打磨",
  "stage.summary.mode.light.hint": "只取 B站字幕或本地 srt，不下载视频",

  /* ------------------------------------------------------------- 工作区面板 */
  "workspace.dock.hint": "拖动面板标题可分割、合并与重排；比例会记进当前布局预设",
  "workspace.panel.empty.title": "该面板等待业务页接入",
  "workspace.panel.empty.hint": "M3 只落工作区拓扑与面板容器，业务明细在 M6 迁移。",
  "workspace.panel.capture.sources": "采集源",
  "workspace.panel.capture.queue": "解析队列",
  "workspace.panel.library.list": "素材列表",
  "workspace.panel.library.detail": "素材详情",
  "workspace.panel.subtitle.table": "字幕逐行",
  "workspace.panel.subtitle.preview": "画面预览",
  "workspace.panel.summary.editor": "总结正文",
  "workspace.panel.summary.outline": "结构大纲",
  "workspace.panel.clip.candidates": "候选切片",
  "workspace.panel.clip.player": "片段预览",
  "workspace.panel.merge.sequence": "合并序列",
  "workspace.panel.merge.delivery": "NLE 交付",
  "workspace.panel.publish.checklist": "发布清单",
  "workspace.panel.publish.status": "发布状态",

  /* -------------------------------------------------------------- NLE 通道 */
  "nle.otio.label": "达芬奇 OTIO",
  "nle.bundle.label": "通用降级包",
  "nle.jianying.label": "剪映草稿",
  "nle.jianying.v5_limit":
    "仅支持剪映 5.9.x 或 CapCut 国际版；大陆版 6.0+ 草稿已加密，优先推荐使用达芬奇 OTIO 或降级包。",
  "nle.compat.title": "兼容提示",
  "nle.channel.loading": "读取交付通道…",
  "nle.channel.error": "交付通道读取失败",
  "nle.channel.default": "默认通道",
  "nle.channel.ready": "可用",
  "nle.channel.order.hint": "交付顺序固定为 OTIO → 降级包 → 剪映，避免默认落到加密格式",

  /* ------------------------------------------------------------ 三大活面板 */
  "panel.jobs.title": "任务中心",
  "panel.history.title": "历史记录栈",
  "panel.exportQueue.title": "导出渲染队列",
  "panel.mode.label": "面板形态",
  "panel.mode.docked": "区内停靠",
  "panel.mode.floating": "主窗内浮动",
  "panel.mode.popout": "独立副窗",
  "panel.mode.popout.unavailable": "独立副窗不可用：外壳未提供 Popout 桥",
  "panel.action.dock": "停靠到工作区",
  "panel.action.float": "在主窗内浮动",
  "panel.action.popout": "弹出为独立窗口",
  "panel.action.recall": "合回主窗",
  "panel.action.close": "关闭面板",
  "panel.action.drag": "拖动面板",
  "panel.empty.title": "暂无内容",
  "panel.empty.hint": "面板容器已就绪，明细在 M5/M6 接入。",
  "panel.floating.min": "浮动面板最小 560×440，切分类不改变外框尺寸",

  "jobs.tab.all": "全部",
  "jobs.tab.download": "下载",
  "jobs.tab.transcribe": "转录",
  "jobs.tab.subtitle": "字幕",
  "jobs.tab.summary": "总结",
  "jobs.tab.clip": "切片",
  "jobs.tab.merge": "合并",
  "jobs.tab.export": "导出",
  "jobs.tab.system": "系统",
  "jobs.placeholder": "该分类下的任务明细在 M5 接入；此处只验证面板形态与尺寸稳定性。",

  "history.empty": "还没有可撤销的操作",
  "history.placeholder": "历史记录栈实体在 M5 落地（Command Pattern，上限 100 步）。",
  "exportQueue.empty": "导出队列为空",
  "exportQueue.placeholder": "导出队列实体在 M5 落地（含 1.5× 空间预检与软解降级）。",

  /* -------------------------------------------------------------- 布局预设 */
  "layout.preset.label": "布局预设",
  "layout.preset.default": "单屏标准",
  "layout.preset.dual": "双屏精剪",
  "layout.preset.review": "审片专注",
  "layout.preset.custom": "自定义",
  "layout.preset.readonly": "出厂预设只读",
  "layout.action.save": "保存当前布局",
  "layout.action.overwrite": "覆盖此布局",
  "layout.action.rename": "重命名",
  "layout.action.delete": "删除布局",
  "layout.action.reset": "恢复默认布局",
  "layout.save.prompt": "布局名称",
  "layout.save.placeholder": "例如：双屏精剪（自用）",
  "layout.error.load": "布局读取失败",
  "layout.error.save": "布局保存失败",
  "layout.error.readonly": "出厂预设不可覆盖或删除",
  "layout.error.duplicate": "已存在同名布局",
  "layout.error.empty": "布局名称不能为空",
  "layout.saved": "布局已保存",
  "layout.deleted": "布局已删除",
  "layout.clamped": "检测到显示器变化，窗口已回笼到主屏可见区域",

  /* ---------------------------------------------------------------- 错误码 */
  "err.UNKNOWN": "操作失败：{message}",
  "err.VALIDATION": "参数不合法：{message}",
  "err.NOT_FOUND": "找不到目标：{message}",
  "err.DISK_FULL": "目标磁盘空间不足，请清理空间或更换输出目录",
  "err.TIMEOUT": "操作超时，请稍后重试",
  "err.OFFLINE": "后端未连接，请确认 sidecar 已启动",
  "err.FORBIDDEN": "该操作不被允许",
  "err.INTERNAL": "内部错误：{message}",
} as const;

export type I18nKey = keyof typeof zhCN;
