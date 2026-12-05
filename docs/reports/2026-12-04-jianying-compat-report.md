# 剪映 11.5.3 只读兼容实测报告（Phase 1 · S1 / D1）

- 日期：2026-12-04（2026-12-05 补记用户真机实测结果）
- 角色：docs（A2） + 用户真机手动复核
- 依据：SPEC v1.5 §1.2 / §1.6 / §10、AC-A2 / AC-A3；`team/请完整执行-videoworkb-130031/JIANGYING-PROBE.md`（真实只读探测）
- 范围：本机剪映专业版、CapCut、Premiere Pro、DaVinci Resolve 的安装痕迹；剪映草稿箱只读结构；VideoWorkbench 5.9.0 模板草稿字段；NLE 5 通道兼容边界与真机手动导入结论
- 纪律：自动化阶段严格只读，未读取/复制/解密任何用户草稿正文，未修改用户草稿箱；真机 GUI 导入由用户手动执行并确认（见第 6 节）；报告只使用相对路径与 `<USER_HOME>`，不含盘符、用户名或本机用户环境变量名。

## 1. 本机版本与安装

| 软件 | 结论 | 只读证据 |
|---|---|---|
| 剪映专业版 | 已安装，版本 **11.5.3.14501**（用户真机实测通过） | 用户级安装目录 `<USER_HOME>\AppData\Local\JianyingPro\Apps\11.5.3.14501`；`Apps` 下只有这一个版本目录；`JianyingPro.exe` 存在（438,552 bytes，FileVersion=11.5.3.14501，ProductVersion=11.5.3.47ac1fad3a4）；2026-12-05 用户手动将测试草稿导入实测成功 |
| CapCut | **未安装** | 用户目录下 `CapCut`、`CapCut\Apps`、CapCut 草稿目录均不存在；系统级安装目录不存在；`where.exe CapCut` 无输出 |
| Premiere Pro 2026 | 已安装，FileVersion **26.2.0.65**（用户真机实测通过） | `Adobe Premiere Pro 2026\Adobe Premiere Pro.exe` 存在（7,548,424 bytes）；注册表 DisplayName=Adobe Premiere Pro 2026、DisplayVersion=26.2、Publisher=Adobe Inc.；2026-12-05 用户手动导入 `phase1_s1_premiere_xml.xml` + `.srt` 实测成功 |
| DaVinci Resolve | **未验证** | 注册表 DisplayName=DaVinci Resolve、DisplayVersion=21.0.00048、Publisher=Blackmagic Design；程序数据目录存在；标准安装目录与 `Resolve.exe` 未找到，实际可执行文件路径与可启动性未验证（可能为自定义安装路径或残留记录，本次未全盘搜索） |

代码侧对应：`video_workbench/core/nle.py` 的 `detect_apps()` 已区分 `jianying` / `capcut` edition 并读取语义版本号，新增 `find_premiere_root()` 只读探测；返回结构保留 `jianying` / `resolve` 旧键，additive 增加 `premiere: {found, root}`。版本号读取只认 `Apps` 下由非负整数段组成的语义版本目录，取最高版本；读不到时为空串，不抛错、不写盘。

## 2. 草稿箱只读探测

### 2.1 根目录结构

| 读数 | 值 |
|---|---|
| 草稿根目录存在 | 是 |
| 顶层目录 | **21** |
| 顶层文件 | **1**（`root_meta_info.json`，10,663 bytes） |
| 项目目录 | **19**（其余 2 个为空系统目录：`.cloud_cache_*`、`.recycle_bin`） |
| 观测方式 | 仅文件名 / 大小 / 属性 / 修改时间（`Get-Item` 级 stat） |

### 2.2 项目文件存在性（19 个项目目录）

| 项 | 读数 |
|---|---|
| 含 `draft_content.json` 的项目目录 | **19 / 19** |
| 含 `draft_meta_info.json` 的项目目录 | **19 / 19** |
| `draft_content.json` 大小范围 | 1,048 – 120,755 bytes，均非 0 |
| `draft_meta_info.json` 大小范围 | 1,765 – 3,456 bytes，均非 0 |
| 文件属性 | 观测文件均为 Archive；未见 Windows 文件级加密属性 |

代表目录（一个含 14 个顶层条目的项目目录）只读 stat：除两个 JSON 外，还有 `.backup`、`adjust_mask`、`common_attachment`、`deepagent`、`matting`、`qr_upload`、`Resources`、`smart_crop`、`subdraft`、`Timelines` 等子目录，以及 `draft_content.json.bak`、`template-2.tmp`、`draft_cover.jpg`、`draft_settings`、`draft_virtual_store.json`、`key_value.json`、`performance_opt_info.json`、`timeline_layout.json`、`agent_adoption_ledger.db` 等文件。以上只按文件名与大小记录，未读取正文。

### 2.3 明文 / 加密对比

| 观测项 | 只读读数 | 能说明什么 | 不足以说明什么 |
|---|---|---|---|
| 两个 JSON 是否存在 | 19 / 19 项目均存在 | 草稿结构完整 | 不足以证明 JSON 正文可解析 |
| 文件大小 | `draft_content.json` 1,048–120,755 bytes；`draft_meta_info.json` 1,765–3,456 bytes，均非 0 | 文件非空 | 不足以判断是明文还是加密 |
| 文件属性 | Archive；无 EFS Encrypted 属性 | 未见 Windows 文件级加密 | 不足以证明剪映内部未加密 |
| `.bak` / `template-2.tmp` | 部分目录与 `draft_content.json` 同大小（如 8,756 bytes） | 存在备份/临时副本 | 不足以作为加密或明文证据 |
| 内容读取 | 未读取、未解密、未复制任何草稿正文 | — | 加密状态**未验证** |

对照：VideoWorkbench 自身生成的 5.9.0 模板草稿是**明文 JSON**（见第 4 节）；用户历史草稿未读取正文，尚不足以判断是明文还是加密。

结论：只能给出「结构存在、文件非空、文件级属性可读」这三类事实；**不应把任何用户目录标为「已加密」或「明文」**。剪映 6.0+ 草稿仅做只读探测，不解密、不逆向、不破解。

## 3. 5 通道能力表与兼容边界

真值来源：`video_workbench/core/nle.py` 的 `CHANNEL_CAPABILITIES`（唯一真源）；默认通道 `DEFAULT_CHANNEL = "fcpxml"`，通道顺序 `("fcpxml", "otio", "premiere_xml", "bundle", "jianying")`。

| 通道 key | 标签 | tier | 时间轴 | 字幕轨 | 多选拼接 | 拷贝素材 | 兼容边界 |
|---|---|---|---|---|---|---|---|
| `fcpxml`（默认） | FCPXML 工程 | recommended | 是 | 否 | 是 | 否 | FCPXML 1.10；达芬奇 / Premiere 等专业 NLE 可导入；S1 默认通道 |
| `otio` | 达芬奇 OTIO | recommended | 是 | 否 | 是 | 否 | OpenTimelineIO；达芬奇「文件 → 导入 → 时间线」等 |
| `premiere_xml` | Premiere XML | recommended | 是 | 否 | 是 | 否 | Adobe Premiere Pro XMEML v4；Premiere Pro 2026（26.2.0.65）实机导入已验证（2026-12-05） |
| `bundle` | 通用降级包 | fallback | 否 | 否 | 否 | 是 | 素材 + 字幕 + 文案 + 说明，手动拖进任意 NLE |
| `jianying` | 剪映草稿 | legacy | 是 | 是 | 否 | 否 | **仅面向剪映 5.9.x / CapCut 国际版**；剪映 6.0+ 草稿只读探测，不解密 / 不逆向 / 不破解；字幕样式不跟随草稿 |

补充边界：

- `fcpxml` / `otio` / `premiere_xml` 三个专业通道均为音视频联轨；不内嵌字幕轨，项目有可用字幕时在同目录生成同名 **0 点对齐 `.srt`**，拖入 NLE 字幕轨即可。
- `bundle` / `jianying` 不支持多选拼接（`multi_clip=false`）；多选交付会返回校验错误并提示改选专业通道。
- `jianying` 的 `compat_status` 恒为 `version_limited`，`compat_code` 为 `nle.jianying.v5_limit`。
- 表中 `verified` 指工程结构与生成逻辑的自动化验证，不等于本机 GUI 导入已验证；本报告第 6 节列出真机复核结果：Premiere Pro 2026（26.2.0.65）与剪映专业版 11.5.3.14501 已实测通过，DaVinci Resolve 未验证。

## 4. VideoWorkbench 5.9.0 模板字段说明

模板位于 `video_workbench/resources/export_templates/jianying/`，本轮未改动。模板自身声明的版本为 5.9.0；生成的测试草稿是**未加密的明文 JSON 骨架**，用于本机剪映 11.5.3 导入复核。

### 4.1 `draft_content.json`

| 字段组 | 生成值 / 含义 |
|---|---|
| `id` | 大写带连字符的草稿 GUID |
| `name` | 草稿名（与文件夹名保持一致） |
| `fps` / `duration` | 帧率 / 时长（微秒） |
| `canvas_config` | `{width, height, ratio: "original"}` |
| `materials.videos[]` | 指向源文件的视频素材：`path`、`name`、`width`、`height`、`duration` |
| `materials.speeds[]` | 1.0 倍速占位，供视频片段引用 |
| `materials.texts[]` | 字幕文本素材；`content` 是「JSON 字符串里的 JSON」，含文本与样式 |
| `tracks[]` | 视频轨（`type: "video"`）、可选音频轨（`type: "audio"`）、可选字幕轨（`type: "text"`）；片段用 `source_timerange` 卡 `start_ms` / `end_ms` |
| `platform` / `last_modified_platform` | `app_version: "5.9.0"`、`os: "windows"` |
| `version` / `new_version` | `360000` / `"110.0.0"`（模板标记，不代表剪映 6.0+ 可写） |

### 4.2 `draft_meta_info.json`

| 字段组 | 生成值 / 含义 |
|---|---|
| `draft_name` | 草稿名 |
| `draft_fold_path` | 草稿所在文件夹（正斜杠形式） |
| `draft_root_path` | 草稿根目录（正斜杠形式） |
| `draft_id` | 大写带连字符的草稿 GUID |
| `draft_cover` | 固定为 `draft_cover.jpg` |
| `tm_draft_create` / `tm_draft_modified` | 创建/修改时间（秒） |
| `draft_materials[]` | 空素材分组占位（type 0/1/2/3/6/7/8） |

### 4.3 写入语义

- 只写两个 JSON 文件到测试草稿目录；不写、不改用户草稿箱。
- 视频素材只记录源文件路径，不复制源视频母版。
- 字幕按所选片段区间相对化后写入文本轨，短于 100ms 的碎片跳过。
- 剪映认文件夹名，生成目录名与 `draft_name` 必须一致。

## 5. 实机样本路径

样本已生成，根目录：`build/accept/phase1_s1/`。

| 样本 | 相对路径 | 状态 |
|---|---|---|
| 真实 2 段素材（29.97 NTSC 彩条 + 音轨 + 中文字幕） | `build/accept/phase1_s1/media/phase1_s1_ntsc.mp4`（148,960 bytes） | 已生成 |
| FCPXML 工程 + 伴生 SRT | `build/accept/phase1_s1/samples/phase1_s1_fcpxml.fcpxml`（1,006 bytes）、`build/accept/phase1_s1/samples/phase1_s1_fcpxml.srt`（232 bytes） | 已生成，XML 可解析；asset 使用 FCPXML 1.10 media-rep |
| OTIO 工程 + 伴生 SRT | `build/accept/phase1_s1/samples/phase1_s1_otio.otio`（5,957 bytes）、`build/accept/phase1_s1/samples/phase1_s1_otio.srt`（232 bytes） | 已生成 |
| Premiere XML 工程 + 伴生 SRT | `build/accept/phase1_s1/samples/phase1_s1_premiere_xml.xml`（2,587 bytes）、`build/accept/phase1_s1/samples/phase1_s1_premiere_xml.srt`（232 bytes） | 已生成，XMEML 可解析；file 节点含 audio 采样信息 |
| 按勾选顺序拼接的 FCPXML | `build/accept/phase1_s1/samples/phase1_s1_selection.fcpxml`（1,005 bytes） | 已生成 |
| 剪映 5.9.0 模板测试草稿 | `build/accept/phase1_s1/jianying_probe/draft/draft_content.json`（6,927 bytes）、`build/accept/phase1_s1/jianying_probe/draft/draft_meta_info.json`（2,472 bytes） | 已生成，JSON 可解析 |
| 剪映检测只读结果 | `build/accept/phase1_s1/jianying_probe/probe.json` | 已生成 |
| 五通道交付验收日志 | `build/accept/phase1_s1/p6_final.log` | 末行 `P6-04 五通道交付验收：全部通过` |
| 阶段验收日志 | `build/accept/phase1_s1/phase1_final.log` | 末行 `ACCEPT_PHASE1_S1=PASS` |
| 用户草稿目录只读逐文件 sha256 清单 | `build/accept/phase1_s1/user_draft_hashes.json` | 已生成；225 个文件前后原始字节 sha256 一致 |

`build/accept/phase1_s1/premiere_ntsc_sample/` 为同一批样本的并行输出目录。以上文件均为 E1/E2 已落地产物；本报告引用其相对路径与只读元数据，不复制样例内容。E2 真窗口 UI 验收：`build/accept/phase1_s1/ui/ui-checks.json` 记录 12/12 PASS，截图见 `build/accept/phase1_s1/ui/01-clip-initial.png` 等 5 张。

## 6. 真机手动导入复核结果（2026-12-05 用户实测）

> 状态：自动样本与交付验收已完成（`build/accept/phase1_s1/p6_final.log` 末行 `P6-04 五通道交付验收：全部通过`；自动探测阶段用户配置/草稿箱 225 个文件前后原始字节 sha256 一致）。**2026-12-05 用户已在本机完成 Premiere Pro 2026 与剪映专业版 11.5.3.14501 的真机手动导入实测，两项均确认成功**；DaVinci Resolve 仍为未验证。

### 6.1 剪映专业版 11.5.3.14501（实测通过）

1. 用户手动将 `build/accept/phase1_s1/jianying_probe/draft/` 下的 5.9.0 明文模板测试草稿放入剪映草稿箱。
2. 启动剪映专业版 `11.5.3.14501` 打开并核对草稿：**实测通过**（可识别并打开）。
3. 兼容策略维持不变：剪映 6.0+/11.x 后续版本仍可能变更草稿存储格式或加密策略，故产品文档与 UI 仍保守声明「仅面向剪映 5.9.x / CapCut 国际版」，不承诺对抗未来加密，主推 FCPXML / OTIO / Premiere XML 专业通道。

### 6.2 Premiere Pro 2026（实测通过）

1. 启动 Premiere Pro 2026（`26.2.0.65`），导入 `build/accept/phase1_s1/samples/phase1_s1_premiere_xml.xml`（29.97 NTSC 双段多选拼接，音视频联轨）及伴生 `build/accept/phase1_s1/samples/phase1_s1_premiere_xml.srt`。
2. **实测通过**：XMEML v4 工程与伴生 0 点对齐 `.srt` 正常导入。

### 6.3 DaVinci Resolve（可选，未验证）

1. 若本机 Resolve 可启动，导入 `build/accept/phase1_s1/samples/phase1_s1_fcpxml.fcpxml` 与 `build/accept/phase1_s1/samples/phase1_s1_otio.otio`。
2. 检查时间轴、音视频轨与字幕（伴生 `.srt`）。
3. 当前结论：**未验证**（可执行文件路径与启动性未确认）。

## 7. 限制与未验证

- **DaVinci 未验证**：注册表与程序数据目录有安装痕迹，但标准安装目录 / `Resolve.exe` 未找到，实际可执行文件路径与可启动性未验证；FCPXML / OTIO 的实机导入待具备 Resolve 环境时补测。
- **用户历史草稿加密状态未读取**：自动探测未读取任何用户草稿正文；虽然 5.9.0 明文测试草稿在 11.5.3.14501 中可打开，但仍不代表剪映所有新版本或云端草稿均保持明文。
- **版本边界**：产品口径仍保守维持「剪映草稿仅面向 5.9.x / CapCut 国际版；剪映 6.0+ 草稿只读探测，不解密、不逆向、不破解」。
- **自动化验证范围**：5 通道 `verified` 表示工程结构与生成逻辑的自动化验证；Premiere Pro 2026 与剪映 11.5.3.14501 已由用户于 2026-12-05 完成真机手动验证。

## 8. 验收对照与脱敏说明

| 验收项 | 本报告对应 |
|---|---|
| AC-A2 本机版本 | 第 1 节 |
| AC-A2 草稿箱只读结构观测（明文 / 加密对比） | 第 2 节 |
| AC-A2 5.9.0 模板字段说明 | 第 4 节 |
| AC-A2 测试草稿路径 | 第 5 节（已生成） |
| AC-A2 真机手动导入复核结果（Premiere Pro 2026 / 剪映 11.5.3.14501 实测通过；Resolve 未验证） | 第 6 节 |
| AC-A3 README 边界 | `README-VideoWorkbench.md` 已收窄为剪映 5.9.x / CapCut 国际版，并补 5 通道与 FCPXML / OTIO / Premiere XML 表述 |

脱敏：本报告只使用相对路径与 `<USER_HOME>` 占位，不含盘符、用户名或本机用户环境变量名；未写入任何用户草稿正文、草稿项目名或绝对路径。

## 附录 A：用户草稿目录只读哈希记录（已生成）

`build/accept/phase1_s1/user_draft_hashes.json` 已记录探测与样本生成前后的用户草稿目录逐文件原始字节 sha256；`p6_final.log` 记录 225 个文件前后一致（225 -> 225）。本报告只引用相对路径与汇总结果，不复制哈希明细中的任何用户路径或草稿内容。
