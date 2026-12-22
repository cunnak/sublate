# Sublate 体验优化与自动化补全 v3 · 决策记录

> 状态：**已全部确认封板（D0–D9）**
> 拷打强度：4 档（深挖：主动寻找风险、遗漏和边界情况，三轮对齐）
> 记录方式：结论 + 理由
> 日期：2026-12-22
> 配套施工方案：[plan-sublate-ux-polish-v3.md](./plan-sublate-ux-polish-v3.md)
> 关联既有决策：[decisions-task-modes-v2.md](./decisions-task-modes-v2.md)、[decisions-sublate-polish-hud.md](./decisions-sublate-polish-hud.md)、[decisions-sublate-ux-clip-v2.md](./decisions-sublate-ux-clip-v2.md)

---

## 一、已确认决策（D0–D9）

| 编号 | 领域 | 议题 | 结论 | 理由 |
|---|---|---|---|---|
| **D0** | 协作节奏 | 拷打强度与留档方式 | **4 档（深挖）+ 落盘决策记录（本文件）** | 覆盖更新分发、采集自动解析、P0 断链修复与核心编排器重构，涉及跨端契约与发布门禁，需深挖风险并留可追溯决策记录。 |
| **D1** | 更新机制 | 检查更新与自动更新技术路线 | **选 A：Electron 主进程轻量自研更新器（零新增 npm 运行时依赖）** | 守住 `desktop/electron-builder.yml` 的 `dependencies: {}` / `!node_modules/**` 瘦身护栏；避免无签名下 `electron-updater` 签名坑；可复用应用代理直连 GitHub Releases + `SHA256SUMS.txt` 强校验，同时兼容 NSIS 安装版与便携 ZIP 版。 |
| **D2** | 采集自动解析 | 链接粘贴与输入自动解析策略 | **粘贴（`onPaste`）立即触发 + 键盘输入防抖 500ms（仅匹配有效链接特征时自动触发）+ 请求代际号 `reqId` 防乱序 + 改输入清空旧结果 + 修复无协议头 YouTube 链接识别 + 保留「解析链接」按钮用于手动刷新** | 消除“粘完链接还要再点解析”的重复动作，同时避免敲一半报错和“新 URL + 旧解析表”错配提交的隐患。 |
| **D3** | 下载接续流水线 | P0 断链修复与已下载项目续跑入口 | **① 修复 `batch_worker.py` 回退读取子任务 `result.project_id` 并过滤失败项、补齐 `download.retry_failed` 接续原处理模式；② 在「最近下载」卡片显示关联流水线状态并提供「运行处理模式」入口，在「素材库」右键菜单与详情面板补齐「运行处理模式」入口** | 实测 `batch_worker.py` 轮询只读 `job.get("project_id")`（恒 `None`）导致所有链接下载发起的处理模式 100% 静默跳过并误判 `succeeded`；补齐入口打通已下载视频的续跑闭环。 |
| **D4** | 切片参数边界 | 处理模式自动化中 `clip.*` 参数覆盖范围 | **1b 选 A：与切片台 100% 后端已支持项对齐**（HUD 4 项、BGM 4 项、竖屏 `blur`+`crop_x`、`clip.focus.enhance`、`clip.highlights.count/refine`、`clip.analyze.count/refine`、`clip.compact` 底层微调折叠、`clip.copy.regenerate`、`clip.export.skip_exported/output_name`） | 先补齐所有「后端能干、切片台能调、模式里缺」的真缺口，不发散到后端尚无实现的编码器/提示词等新需求。 |
| **D5** | 编排器布局与复用 | `ModeConfigDialog` 形态与共享导出预设（1a + 1c） | **1a 选方案 A（左右分栏 Master-Detail + `+ 添加步骤` 分类弹出菜单 + 条件显隐）；1c 选 A（切片台与处理模式 `clip.export` 共用命名导出规格预设）** | 经交互 Demo 实测，左右分栏让 10+ 步长流程全貌与 15+ 项切片导出细调互不挤压；共享导出规格预设消除「录播 / 切片 / 切片台」三处重复配置。 |
| **D6** | 更新交互与网络 | 检查时机、安装行为与网络策略（5a + 5b + 5c） | **5a 选 A（启动延迟静默检查 + 24h 节流 + 顶栏微提示点 + 关于页完整更新卡，零启动弹窗）；5b 选 A（下载校验后优雅退出等待 sidecar 退出再拉起标准 NSIS 安装向导；便携版定位 ZIP）；5c 复用现有应用代理 + 失败时提供「浏览器打开 Release」兜底（不硬编码第三方镜像）** | 与 `oneClick: false` 与 `installer.nsh` 进程护栏天然契合，过程透明可控且无静默黑盒/镜像失效风险。 |
| **D7** | 契约与采集边界 | `1x1` 假选项、重复下载与单次输出目录（6a + 6b + 6c） | **6a 删除 `1x1` 假选项（切片台与处理模式统一收敛至后端真实支持的 `16x9` / `9x16`）；6b 重复视频下载（`reused=True`）接续处理模式时默认 `skip_existing=True` 保护已有字幕/切片成果；6c 采集页自定义输出目录仅对本次提交生效，提交成功后自动恢复默认** | 消除必报错的假选项、避免重下覆盖手调成果、防止忘清自定义路径导致不同视频串目录。 |
| **D8** | 共享导出规格预设契约 | 绑定语义、存储与字段边界（7a + 7b） | **7a 选 A（动态引用 `export_preset_id` + 允许单步局部覆写，删除被引用预设时自动把快照值回填原模式防损坏；持久化落 `workbench.json` 零 DB 迁移，新增 3 条 RPC `clip.export_preset.list / save / delete` 同步 `rpc_baseline.txt` 171→174，含 2 套只读内置预设）；7b 按 18 项跨视频规格进预设（画幅/竖屏/编码模式/字幕/HUD/响度/章节标记/BGM），`output_mode / scope / skip_exported / output_name / out_dir` 留在单步/任务层；引用被删 `style_id` 时回落默认样式并提示，BGM 文件缺失时明确报错拦截** | 改一次预设三处同步生效，同时保留单步微调自由度，切片台与处理模式 100% 同源无冲突。 |
| **D9** | 更新安全与交付节奏 | 活跃任务护栏与四批施工分工（8a + 8b） | **8a 确认（检测到活跃长任务时点「退出并安装」弹二次确认；开发态 `!app.isPackaged` 可测检查更新但禁用原地自覆盖安装）；8b 选 A（拆为 4 批独立可验收交付，按 `~/.agents/team.md` 由新 AGY 会话统筹 + 独立审查打回，DSH `trae-cn/deepseek-v4.1-flash-max` 写后端 / `trae-cn/minimax-m4` 写前端与空白上下文三皮肤盲审，每批经用户确认后再本地 `git commit`）** | 防止更新误杀长任务，保持每批小步闭环、异构审查与干净 Git 历史。 |

---

## 二、硬边界（施工期不可逾越）

1. **零数据库 schema 迁移**：严禁修改 `video_workbench/infra/db.py`。导出规格预设落 `WorkbenchConfig.clip.export_presets`（落盘 `workbench.json`，绝不污染共享 `config.yaml`）；更新偏好（自动检查开关、上次检查时间戳、忽略版本号等）落 `desktop_prefs` 或 `app` 偏好键。
2. **零 `app.asar` 第三方运行时依赖膨胀**：`desktop/package.json` 的 `dependencies` 保持 `{}`，`desktop/electron-builder.yml` 的 `!node_modules/**` 护栏不可破坏；更新器仅使用 Electron 内置 `net` / `app` / `shell` 与 Node 内置模块（`node:crypto`、`node:fs`、`node:child_process` 等）。
3. **RPC 基线与 IPC 契约同步**：新增 3 条后端 RPC（`clip.export_preset.list`、`clip.export_preset.save`、`clip.export_preset.delete`）必须在同一批同步追加至 `tests/wb/rpc_baseline.txt`（171 → 174）与 `desktop/shared/ipc-contract.ts`；主进程更新器走 Electron Shell IPC（`desktop/electron/updater.ts` + `shell-ipc.ts` + `preload.ts`），不占用 sidecar RPC 名额，且严禁违反主进程零裸中文门禁（`scan_bare_cjk.py --electron`）。
4. **视觉、双语与仓库铁律**：严守 `DESIGN.md`（纯 `tokens.css` 语义变量零硬编码色、`studio / ark / exhibition` 三皮肤全覆盖、最小 12px、零原生 `<select>`、双语 `zh-CN` + `en-US` 零新增裸中文、`check_colors.py` 0 违规）；严守 `AGENTS.md`（不碰 `bili_scribe/**` 与 6 份字节锁 `resources/prompts/*.txt`；单机同时仅 1 个 `pytest` 进程；UI 截图一律落 `tmp_path`；所有 `git commit` 必须带显式 `-- <pathspec>`）。
5. **老配置兼容与真实业务闭环验收**：既有自定义 `task_modes`（含老 `clip.export` 步骤与已保存 `aspect="1x1"` 的极端旧数据）加载时必须安全归一化不抛错；每批禁止仅凭 typecheck/编译/截图交差，必须跑通「前端操作 → 真实后端/主进程状态变更 → 落盘与界面回显」端到端闭环。
