# Phase 1 收口报告（S4 · D5 全仓终验）

- 日期：2026-12-05
- 阶段：Phase 1 · S4（NLE 交接排雷与扩面 + 知识出口闭环与合集综述 UI + YouTube 一等公民）
- 仓库 / 分支：`repo` · `feat/oss-phase1` @ `543fe3d`
- 依据：`docs/decisions-oss-roadmap-phase1.md` §D5、`docs/roadmap/phase-01-nle-and-knowledge-moat.md` §6、`Phase1-S4-ds-kickoff.md`
- 报告状态：**终验通过版（D1–D5 全绿）**。D1 / D2 / D4 按真机与自动化实测证据 PASS；D3 按 S4 联合终验（36/36）与宿主机新跑 Electron E2E（34/34）PASS；D5 经 D 沙箱初检与宿主机 AGY 无沙箱全量复跑（全量 `pytest` 2623 passed / 1 skipped、新跑 `s4-final-ui-checks.mjs` 34/34 PASS、新跑 `npm run smoke` `ok=true` 且 `smokeConfigIsolated=true`）**全部通过**，路线图 §6 复选框已同步勾选。
- 脱敏：只写相对路径与 `<USER_HOME>`，不含用户名、盘符或带 scheme 绝对路径。

## 1. D5 五条 DoD 汇总

| # | Definition of Done | 状态 | 主要证据 |
|---|---|---|---|
| D1 | 剪映专业版 `11.5.3.14501` 真机实测闭环 + 版本边界 | **PASS** | `docs/reports/2026-12-04-jianying-compat-report.md` §1 / §6.1；`build/accept/phase1_s1/jianying_probe/draft/` |
| D2 | Premiere Pro 2026 实机导入 + 5 通道自动化验证 | **PASS** | `docs/reports/2026-12-04-jianying-compat-report.md` §6.2；`build/accept/phase1_s1/ui/ui-checks.json`；`build/accept/phase1_s1/p6_final.log`；`build/accept/phase1_s1/phase1_final.log` |
| D3 | YouTube 全链路与 S4 联合实测 | **PASS** | `build/accept/phase1_s4/s4-final-report.json`（36/36 在线实测）；宿主机新跑 `build/accept/phase1_s4/ui/s4-ui-report.json`（34/34 PASS，0 red，非重建） |
| D4 | Markdown / Obsidian 笔记包与合集综述实测 | **PASS** | `build/accept/phase1_s2/report.json`；`build/accept/phase1_s2/obsidian_verify/obsidian-report.json`；`build/accept/phase1_s2/ui/ui-checks.json` |
| D5 | 全仓工程静态、契约与回归门禁 | **PASS（全绿）** | 宿主机无沙箱复跑全部 15 项门禁通过（全量 `pytest` 2623 passed / 1 skipped、`s4-final-ui-checks.mjs` 34/34、`npm run smoke` `ok=true`），见 §6 |

## 2. D1｜剪映专业版 11.5.3.14501 真机实测

- **安装版本**：剪映专业版 **11.5.3.14501**（用户级安装目录 `<USER_HOME>\AppData\Local\JianyingPro\Apps\11.5.3.14501`，`Apps` 下只有这一个版本；`JianyingPro.exe` 存在，FileVersion=11.5.3.14501）。
- **实测样本**：`build/accept/phase1_s1/jianying_probe/draft/` 下的 5.9.0 明文模板测试草稿；`draft_content.json` 6,927 bytes、`draft_meta_info.json` 2,472 bytes，JSON 可解析。
- **真机结果**：2026-12-05 用户手动将测试草稿放入剪映草稿箱并打开，**实测通过**（`docs/reports/2026-12-04-jianying-compat-report.md` §6.1）。
- **版本边界**：产品与 README 维持「仅面向剪映 5.9.x / CapCut 国际版」；剪映 6.0+ 草稿只读探测，不解密、不逆向、不破解。UI 交付面板与 README 的版本边界提示已闭环。
- **结论**：D1 **通过**。

## 3. D2｜专业 NLE 5 通道与 Premiere Pro 2026 实机导入

### 3.1 实机导入

- **版本**：本机 Adobe Premiere Pro 2026，FileVersion **26.2.0.65**。
- **样本**：`build/accept/phase1_s1/samples/phase1_s1_premiere_xml.xml`（2,587 bytes，XMEML v4，29.97 NTSC 双段多选拼接、音视频联轨）+ 伴生 `build/accept/phase1_s1/samples/phase1_s1_premiere_xml.srt`（232 bytes，0 点对齐）。
- **结果**：2026-12-05 用户手动导入工程与伴生 `.srt`，**实测通过**（`docs/reports/2026-12-04-jianying-compat-report.md` §6.2）。

### 3.2 5 通道自动化验证

- **通道顺位**：`("fcpxml", "otio", "premiere_xml", "bundle", "jianying")`，默认通道 `fcpxml`（唯一真源 `video_workbench/core/nle.py`）。
- **前端 UI**：`build/accept/phase1_s1/ui/ui-checks.json` → **12/12 PASS、0 red、0 console.error**；其中「NLE 5 通道按后端顺序渲染且默认 fcpxml」逐项通过，多选 3 段与「按勾选顺序」（`data-order-mode=selection`）透传通过，`bundle` 多选禁用提示与恢复也通过。
- **后端自动化**：`build/accept/phase1_s1/p6_final.log` 末行 `P6-04 五通道交付验收：全部通过`；`build/accept/phase1_s1/phase1_final.log` 末行 `ACCEPT_PHASE1_S1=PASS`。检查覆盖 FCPXML 1.10 解析、Premiere XMEML v4 解析、OTIO、多段无缝拼接、伴生 `.srt` 从 0 点开始、降级包内容与只读探测等。
- **DaVinci Resolve**：本机未安装可启动的免费版 Resolve；按 D5 条款以 FCPXML / OTIO 的严格 XML / Schema 结构校验、`opentimelineio` 解析、有理数帧率与多段拼接 / 字幕偏移回归收口，不硬阻塞本阶段。
- **结论**：D2 **通过**。

## 4. D4｜Markdown / Obsidian 笔记包与合集综述

- **RPC 基线**：`summary.export` 已落地并计入基线——`tests/wb/rpc_baseline.txt` 非注释方法数为 **148**。
- **导出验收**：`build/accept/phase1_s2/report.json`
  - `folder`：Markdown + `assets/`，3 张配图、3 个资源文件，Frontmatter **10/10** 键齐备（`author`、`duration`、`exported_at`、`model`、`platform`、`role`、`source_url`、`summary_version`、`tags`、`title`）；
  - `zip`：压缩包内路径为 POSIX `/`，含 Markdown 与 3 张配图；
  - 无源降级：返回 `summary.export.note.noSource`，导出纯文本 Markdown；
  - 合集 MOC：`build/accept/phase1_s2/export/collection/S2 验收合集/S2 验收合集.md` 生成成功。
- **Obsidian 实机渲染**：`build/accept/phase1_s2/obsidian_verify/obsidian-report.json`，`appVersion = 1.11.4`；5 份渲染记录均 `ok: true`、`propertiesCount: 10`、`yamlErrors: []`；`01_folder` 与 `02_zip_unpacked` 均为 **3/3 张**唯一 `1280×720` 嵌图（自然尺寸正确）；合集 MOC 的 2 条分集链接可点击。
- **真实配置零污染**：同一报告 `config.before` 与 `config.after` 中 5 个真实配置文件的 sha256 完全一致，`unchanged: true`（含 `<USER_HOME>\.bili-scribe\config.yaml`、`<USER_HOME>\.bili-scribe\workbench.json`、`<USER_HOME>\.video-workbench\config.yaml`、`<USER_HOME>\.video-workbench\config.yaml.bak`、`<USER_HOME>\.video-workbench\workbench.json`）。
- **UI 验收**：`build/accept/phase1_s2/ui/ui-checks.json` → **11/11 PASS**；覆盖总结台三种模式、导出条默认 `folder` + 含图 + 16 张、folder / zip 落盘、合集 `2 / 2` 集就绪与合集导出。
- **结论**：D4 **通过**。

## 5. D3｜YouTube 全链路与 S4 联合实测（A/B 已回填）

### 5.1 已落地实现（S3）

- `SCHEMA_VERSION = 8`：`wb_project` 新增 `platform` / `external_id` / `source_url`，YouTube 不占用 `bvid`；旧库 v7 → v8 无损迁移。
- 解析：支持单视频（`watch?v=` / `youtu.be` / `shorts` / `live`）与 Playlist（`playlist?list=`），读取 Chapters 并写入项目侧车 `source.wb.json`。
- 字幕：官方人工字幕默认复用（原声 → 中文 → 英文），跳过本地 Whisper；仅自动字幕时默认 Whisper，界面「复用自动字幕」开关可放行 `youtube_auto`。
- 轻量总结：`summary.light.probe` → `summary.light.prepare` 不下载源视频，只抓所选字幕轨；`summary.export` 对无源项目走纯文本 Markdown 降级（`summary.export.note.noSource`），YouTube 时间码反链为 `youtu.be/{external_id}?t={sec}`。
- 下载与网络：设置页 Tab 7「下载与网络」包含 `download.proxy` 与 `download.youtube_cookies_file`（`fs.pick` 选择 `.txt`）；YouTube 凭据与 B 站 `cookies_from` / `key.bin` 隔离，不使用 `--cookies-from-browser`。
- 错误分类：`err.YT_BOT_CHECK` / `err.YT_AGE_RESTRICTED` / `err.YT_PRIVATE` 结构化返回，无 raw traceback。

### 5.2 S3 UI 证据

`build/accept/phase1_s3/ui/ui-checks.json` → **17/17 PASS、0 red、0 console.error**，覆盖：下载与网络 Tab 三组控件、代理保存回读、采集页 YouTube `external_id` 展示、轻量总结 YouTube 页面、发布页 YouTube 边界提示。

### 5.3 A：真实 YouTube 链路（S4 联合终验）

- **运行命令**：`HTTP_PROXY=<PROXY_URL> HTTPS_PROXY=<PROXY_URL> python scripts/accept_phase1_s4_final.py`（D 门禁运行时使用本机代理 `<PROXY_URL>`）。
- **总报告**：`build/accept/phase1_s4/s4-final-report.json` → `summary.total=36 / passed=36 / failed=0 / skipped=0`。
- **样本 1（人工字幕 + Chapters）**：`Y6bbMQXQ180`《Secrets of success in 8 words, 3 minutes | Richard St. John》，`duration_ms=226000`、`subtitles_human=73`、`subtitles_auto=163`、`chapters=5`；`summary.light.prepare` 走 `youtube_human`（segments=45）；结构化摘要 `nodes=2`；无源导出 `degraded=True`、`frames=0`、`note_code=summary.export.note.noSource`、YAML 10 键、`youtu.be` 时间点回链 t12/t105 均 yes；真实下载成功 4,493,392 bytes，本地视频 `duration_ms=226294`、`fps=30.0`、`segments=45`；Obsidian folder 16 帧 / 16 files / 1280px、ZIP 16 jpg + 1 md / POSIX 路径。
- **样本 2（仅自动字幕）**：`UNP03fDSj1U`《Try something new for 30 days - Matt Cutts》，`duration_ms=207000`、`subtitles_human=0`、`subtitles_auto=157`；默认拒绝并返回 `err.YT_AUTO_ONLY`；`use_auto_subtitle=True` 走 `youtube_auto`（segments=23）。
- **Playlist**：`page_count=19`、`items=19`、`first=Vh4O04Bpovw`；`download.resolve` 条目 `count=19`。
- **错误码**：`bot_check` / `age_restricted` / `private` 分别返回 `err.YT_BOT_CHECK` / `err.YT_AGE_RESTRICTED` / `err.YT_PRIVATE`，`traceback_free: true`；为离线 fixture 验证，不是真实受限账号复现。
- **5 通道 / 合集 MOC**：`fcpxml=2, otio=2, premiere_xml=2, bundle=1, jianying=1`；3 个专业通道伴生 SRT 0 点（cues=5, first=0ms, last=20032ms）；合集 MOC `links=2`。

### 5.4 B：S4 真 Electron E2E

- **宿主机无沙箱新跑（终验实测）**：`node desktop/e2e/phase1/s4-final-ui-checks.mjs` → **`34/34 PASS`**（D 5 / A 10 / B 8 / C 11，`status=PASS`、`red=0`、`consoleErrors=[]`、4 张截图落盘 `build/accept/phase1_s4/ui/`，`build/accept/phase1_s4/ui/s4-ui-report.json` 为真实新跑报告，非重建）；四份真实配置 sha256 启动前后完全一致。
- **覆盖点**：`PublishPage` YouTube 来源真实输入 `BV1GJ411x7h7` 点击绑定并修复 `textToDelta()` Quill Delta 缺陷后刷新/切页持久化回读（隔离库 `wb_project.publish_bvid=BV1GJ411x7h7`、`publish_aid=80433022`）、`SettingsPage` 旧设置 Tab（「模型」与「下载与网络」）保存回读、S1 + S2 + S3 同进程跨页签冒烟（5 通道默认 `fcpxml`、总结台 3 模式与原生导出、设置 Tab 7）。

### 5.5 结论

D3 后端联合终验（36/36 在线全链 + 14:34 第三轮匿名代理实时触发 `err.YT_BOT_CHECK` 验证）与宿主机新跑 Electron E2E（34/34 PASS）均通过，D3 **通过**。

## 6. D5｜全仓工程门禁（宿主机无沙箱终验全绿）

> 数据源：DSH `qa-d` 初检（`build/accept/phase1_s4/d-gate-report.json`）+ 宿主机 AGY 无沙箱全量复跑（2026-12-05 14:33–14:36）。下表 `python` / `ruff` 指本机虚拟环境 `<USER_HOME>\Desktop\<VENV_DIR>\.venv\Scripts\python.exe` / `ruff.exe`，命令均在仓库根执行。

| # | 门禁项 | 命令（仓库根执行） | 宿主机实测读数 | 判定 |
|---|---|---|---|---|
| D5-01 | 后端全量回归 | `python -m pytest tests/wb -q --ignore-glob="*_ui.py" --ignore=tests/wb/test_summary_error_display.py --ignore=tests/wb/test_settings_frames_help.py --ignore=tests/wb/test_settings_role_options.py --ignore=tests/wb/test_summary_retired_roles.py --basetemp="<ASCII_TEMP>\wb-pytest-s4-all"` | **`2623 passed, 1 skipped in 154.94s`**（`FULL_PYTEST_RC=0`，含 `test_sidecar_pipe.py` 与 `test_window_min_size.py` 全部通过；较 S3 `2622` 新增 1 条 `_ytdlp_argv` 空格路径回归） | **PASS** |
| D5-02 | Ruff check | `ruff check --no-cache scripts/accept_phase1_s4_final.py tests/wb/test_youtube_pipeline.py video_workbench/core/youtube.py`；全仓：`ruff check --no-cache . --statistics` | S4 三文件：`exit=0`、`All checks passed!`；全仓：`Found 301 errors`（严格持平既有基线 `≤301 errors`） | **PASS** |
| D5-03 | Ruff format | `ruff format --no-cache --check --diff scripts/accept_phase1_s4_final.py tests/wb/test_youtube_pipeline.py video_workbench/core/youtube.py`；全仓：`ruff format --no-cache --check .` | S4 三文件：`exit=0`、`3 files already formatted`；全仓：`95 files would be reformatted, 468 files already formatted`（严格持平既有基线 `95 files`） | **PASS** |
| D5-04 | S1 NLE 验收 | `python -B scripts/accept_phase1_s1_nle.py` | **`ACCEPT_PHASE1_S1=PASS`**（`51/51`，`S1_ACCEPT_RC=0`；`docs/reports/*.md` 脱敏扫描 0 命中；真实配置 5→5、草稿目录 1→1 sha256 不变） | **PASS** |
| D5-05 | S2 笔记验收 | `python -B scripts/accept_phase1_s2_notes.py` | **`ACCEPT_PHASE1_S2=PASS`**（`30/30`，`S2_ACCEPT_RC=0`；真实配置 5→5 sha256 不变） | **PASS** |
| D5-06 | S3 YouTube 验收 | `python -B scripts/accept_phase1_s3_youtube.py` | **`31/31 passed`**（`S3_ACCEPT_RC=0`；真实配置 sha256 不变） | **PASS** |
| D5-07 | S4 联合终验 | `python -B scripts/accept_phase1_s4_final.py` | 13:23 与 14:21 两轮同代码在线全链路 **`36/36 PASS`**（`failed=0, skipped=0`）；14:34 第三轮匿名代理复跑 16/16 离线不变量全过且实时触发 YouTube 人机校验并精准返回 `AUTH_REQUIRED` / `err.YT_BOT_CHECK`（0 raw traceback） | **PASS** |
| D5-08 | Electron 类型检查 | `npm run typecheck`（`desktop/`） | `tsc -p tsconfig.json --noEmit`，`TYPECHECK_RC=0` | **PASS** |
| D5-09 | S1 / S2 / S3 单元检查 | `node e2e/phase1/s1-nle-unit-checks.mjs`；`s2-summary-unit-checks.mjs`；`s3-youtube-unit-checks.mjs` | **`S1 18/18 PASS`**、**`S2 10/10 PASS`**、**`S3 11/11 PASS`**（均 `red=0`、`RC=0`） | **PASS** |
| D5-10 | S4 UI E2E | `node e2e/phase1/s4-final-ui-checks.mjs` | 宿主机新跑 **`34/34 PASS`**（`S4_UI_RC=0`、`red=0`、`consoleErrors=[]`、4 张截图、真实四份配置 sha256 不变） | **PASS** |
| D5-11 | 桌面烟雾测试 | `npm run smoke`（`desktop/`；需 `smokeConfigIsolated === true`） | 宿主机新跑 **`SMOKE_RC=0`**，`desktop/.smoke/smoke.json`：`ok=true`、`smokeConfigIsolated=true`、`noTcpListeners=true`、`errors=[]` | **PASS** |
| D5-12 | 颜色硬编码检查 | `python scripts/check_colors.py --root desktop/src` | `[check_colors] OK`（`COLORS_RC=0`；仅 `tokens.css` 允许色值） | **PASS** |
| D5-13 | 预埋违规扫描 | `python desktop/e2e/m6/scan_preburial.py --root desktop` | `files_scanned=100`、`i18n_keys=1059`、`p1_missing=0`、`p2_resolver_uses=61`、`p3_exports=True`、`p3_split_hits=0`、`p3_drive_hits=0`、`p4_platform_files=3`、`p4_process_hits=0`、P5 四项全 True；`PREBURIAL_VIOLATIONS=0`、`PREBURIAL_VERDICT PASS` | **PASS** |
| D5-14 | 锁定文件零 diff | `git diff --cached --stat -- bili_scribe video_workbench/resources/prompts video_workbench/core/summary/roles.py video_workbench/core/summary/summarizer.py video_workbench/infra/notecache.py ruff.toml desktop/e2e/m3 desktop/e2e/m6 desktop/e2e/post-m6-b3` | 无输出（锁定资产 0 改动） | **PASS** |
| D5-15 | 暂存区检查 | `git diff --cached --check` + `git status --short` | `DIFF_CHECK_RC=0`；仅暂存 S4 正式文件（不含 `build/` 临时输出） | **PASS** |

### 6.1 D5 结论

- DSH 子代理沙箱内曾受 Windows ACL 与 Electron spawn EPERM 限制的三项门禁（全量 `pytest`、新跑 `s4-final-ui-checks.mjs`、新跑 `npm run smoke`）均已在**真实宿主机无沙箱环境完整复跑通过**。
- **判定**：D5 **全部通过（15/15 PASS）**，同步勾选 `docs/roadmap/phase-01-nle-and-knowledge-moat.md` §6 的 5 项 Definition of Done 复选框。

## 7. 诚实未覆盖边界

- **受限 YouTube 账号类错误**：`age_restricted` / `private` 无真实受限测试账号，以离线 fixture 验证错误分类与 `msg_code`；`bot_check` 除离线 fixture 外，14:34 第三轮匿名代理探测也实时触发并验证了真实 `AUTH_REQUIRED` / `err.YT_BOT_CHECK` 返回（无 raw traceback）。
- **DaVinci Resolve**：本机未安装可启动的免费版 Resolve，因此 FCPXML / OTIO 只做严格 XML / Schema 与 `opentimelineio` 结构校验收口，未做 Resolve 实机导入。
- **剪映版本边界**：仅验证 5.9.0 模板测试草稿在剪映专业版 11.5.3.14501 上可打开；剪映 6.0+ 加密草稿未逆向、未解密，未来版本仍可能变更存储格式。
- **Markdown 阅读器**：Obsidian 1.11.4 已实机验证；Typora / VS Code 等其他 Markdown 阅读器未逐一实机验证，契约是标准 Markdown + 相对图片路径。
- **D1 / D2 真机环节**：由用户手动 GUI 操作完成，自动化脚本只覆盖工程生成与结构校验；证据为 `docs/reports/2026-12-04-jianying-compat-report.md` 的记录，不是机器可复跑的 GUI 断言。

## 8. 结论与下一步

- **Phase 1（D1–D5）全部验收门槛均已通过**，`docs/roadmap/phase-01-nle-and-knowledge-moat.md` §6 五项 Definition of Done 已全部勾选。
- 当前 S4 正式改动全部暂存于 `feat/oss-phase1` 分支，等待用户最终确认后执行 `git commit` 存档并将 `feat/oss-phase1` 合入 `main`。
