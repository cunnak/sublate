# 架构（Architecture）

> 面向要改这份代码的人。安装、跑测试、打包看 [development.md](development.md)；产品定位与上手看仓库根 [README.md](../README.md)。

## 1. 它由两个进程组成

```
┌──────────────────────────── VideoWorkbench.exe (Electron) ────────────────────────────┐
│  main process (desktop/electron/main.ts)                                             │
│    · 建窗、菜单、快捷键、Dockview 布局                                                 │
│    · 起 sidecar 子进程，建命名管道                                                    │
│    · wb-media:// 只读协议（白名单路径）                                                │
│    · preload.ts 暴露白名单 IPC                                                        │
│  renderer (desktop/src/**, React 19 + TS)                                            │
│    · CSP connect-src 'none' —— 页面自己不发任何网络请求                                │
└───────────────────────────────────┬──────────────────────────────────────────────────┘
                                    │ Windows Named Pipe (--sidecar-pipe)
                                    │ 一行一条 JSON-RPC 2.0
┌───────────────────────────────────┴──────────────────────────────────────────────────┐
│  VideoWorkbenchSidecar.exe  (video_workbench/sidecar_entry.py)                       │
│    · 零 webview / 零 .NET 桥                                                          │
│    · app/service.py  dispatch 总入口                                                  │
│    · core/** 业务：下载 / 转录 / 字幕 / 总结 / 切片 / 合并 / 导出                       │
│    · infra/** 基建：db / ffmpeg / llm / models / log / files / cookies                │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

同一份后端还有三个入口，指向同一套 `app/service.py`：

| 入口 | 用途 |
|---|---|
| `video_workbench/desktop.py` | pywebview 开发态外壳（`python -m video_workbench.desktop`），窗口 + `js_api` + `--check` |
| `video_workbench/sidecar_entry.py` | Electron 壳用命名管道拉起的那一份，打包成 `VideoWorkbenchSidecar.exe` |
| `video_workbench/mcp_server.py` | stdio MCP 服务（12 个工具），零端口 |
| `video_workbench/cli.py` | 命令行入口，`info` / `download` / `transcribe` / `summarize` / `clip` / `merge` / `run` |

## 2. 五条不变量

违反任一条的改动直接打回。

1. **零端口与严格 CSP。** 桌面壳严禁监听任何 TCP / HTTP / WS 端口。唯一通信渠道是 Windows 命名管道（`--sidecar-pipe`）与白名单只读 `wb-media://` 协议；渲染进程 `connect-src 'none'` 不可放宽。MCP 进程同样零端口，只走 stdin/stdout。
2. **颜色零硬编码。** `scripts/check_colors.py` 守卫 `desktop/src/`（`.css` / `.ts` / `.tsx`），除唯一 Token 真源 `desktop/src/styles/tokens.css` 外零硬编码颜色；图标与 Canvas 绘图必须通过 `getComputedStyle` 读语义变量。
3. **配置投影隔离。** `studio` / `system` 皮肤名、快捷键方案、Dockview 多屏布局、提示音设置一律写 `workbench.json`；回写共享 `config.yaml` 时必须把 `studio` 投影为 `ark`（`bili_scribe` 仅认 `ark` / `exhibition`），绝不写未知键。
4. **协议与字体合规。** 全仓 MIT，严禁引入 GPLv3 / AGPL 依赖与禁分发字体；`MiSans` 不可改字形或单独拆包分发，且须保留 `THIRD_PARTY_NOTICES.md` 与「关于」页小米字体声明。
5. **双轨回退基线。** 不得破坏 `video_workbench/desktop.py` 默认 pywebview 入口、`video_workbench/web/` 与 `scripts/accept_frozen_package.py`；每个阶段必须独立可构建、可测试、可回退。

## 3. 配置与数据落点

配置**只有一个文件、一个 owner**：`~/.video-workbench/workbench.json`，顶层带 `schema_version`。`save()` 只原子写这一个文件 —— **绝不生成 `config.yaml`，也绝不产生 `.bak`**。

| 内容 | 位置 |
|---|---|
| 工作台配置 | `~/.video-workbench/workbench.json` |
| 数据库 | `~/.video-workbench/wb.db` |
| B 站登录凭据 | `~/.video-workbench/key.bin` |

`config.wb.example.yaml` 是给人看的形状说明。拿它起手可以 `--config config.wb.example.yaml`：YAML 只作**只读导入源**，落盘仍是同目录的 `workbench.json`。

配置 13 段：`app` / `ui` / `desktop` / `server` / `llm` / `storage` / `collect` / `download` / `transcribe` / `subtitle` / `clip` / `publish` / `legacy_import`。逐段关键项见 `config.wb.example.yaml` 的注释。

> 别拿仓库根的 `config.example.yaml` 当 VideoWorkbench 模板 —— 那是 **bili-scribe 那份**（文件头逐字「# bili-scribe 配置示例」）。

### 从旧家只读导入（一次性）

`workbench.json` 不存在时，`load()` 会依次探测 `~/.video-workbench/config.yaml` 与 `~/.bili-scribe/config.yaml`（含同目录的 `workbench.json` / `workbench.llm.json` sidecar），**只读**合并 + `migrate_config`，然后一次性原子落盘成 `workbench.json`。此后旧家一个字节都不再被写，连 `.bak` 都不产生。

导入来源路径记在 `cfg.migrated_from`（`ClassVar`，只活在这一轮 `load`）；持久记录在 `legacy_import` 段（`completed` / `imported_at` / `source_dir`）。

**只读入口的写盘边界**：`load()` 里除「搬家落新家」与「显式保存」外不写盘。曾经有一条 `if foreign: cfg.save(target)` 的自愈，已撤 —— 它修不了它想修的病（bili-scribe 读的是 `~/.bili-scribe/`，不是新家那一份）。现在只把键名记进 `ClassVar cfg.foreign_keys` 并 `logger.warning` 报键名。

**已知残留（有意保留，不是缺陷）**：`info` 与 `--check` 仍会建库、建 `logs/`、落 DB 备份 —— 它们的语义就是体检「配置写得进去、数据目录可写」。

## 4. 与 bili-scribe 的关系

| | bili-scribe | VideoWorkbench |
|---|---|---|
| 形态 | 命令行 + 本地 HTTP 服务 | Electron 桌面窗口（零 TCP 监听） |
| 代码位置 | `bili_scribe/` | `video_workbench/` + `desktop/` |
| 配置 | `~/.bili-scribe/config.yaml` | `~/.video-workbench/workbench.json` |
| 数据库 | `~/.bili-scribe/bili-scribe.db` | `~/.video-workbench/wb.db`（独立库） |
| B 站凭据 | `~/.bili-scribe/key.bin` | `~/.video-workbench/key.bin`（独立凭据） |

Phase 0 之后两者**不共享任何运行时状态**。VideoWorkbench **绝不创建、绝不写入** `~/.bili-scribe/`。原则：**不改 `bili_scribe/` 的任何业务代码** —— 需要的能力（下载、摘要、B 站客户端）按函数导入复用；新功能一律写在 `video_workbench/`。

`third_party/bili-scribe` 是 submodule。开发态用 `scripts/link_bili_scribe.py` 建目录联接，让 `import bili_scribe` 可用而不复制代码。

## 5. 字节锁边界

WB 的总结核心是**逐字节锁定的 vendored 副本**：`video_workbench/core/summary/roles.py`、`video_workbench/core/summary/summarizer.py` + `video_workbench/infra/notecache.py`。除 import 段外必须与 `bili_scribe` 原件逐字节一致，由 `tests/wb/test_summary_drift.py` 守着。

**`core/summary/__init__.py` 不是副本，是 WB 自有的权威层**（`RETIRED_ROLES`、`ALL_ROLES` 过滤、`_WB_ONLY` 自造角色、`role_label` 都在这里）。要删 / 藏 / 加角色，只改这里；不要去动 `roles.py`。

另外六个 `video_workbench/resources/prompts/*.txt` 是字节锁定的提示词真源，sha256 登记在 `tests/wb/test_summary_prompt_source.py`，打包期还会逐字节比对。

### 字节锁 × git 规范化

`.gitattributes` 里的 `* text=auto eol=lf` 会**静默改写**被 sha / 字节锁住的文件：工作区 CRLF 的文件入库变 LF，字节数就变了，别人 `git clone` 拿到的是 LF 版，「真源 sha 登记表」和打包期字节比对会在**别人机器上**红成「真源被人改过」。

因此任何被 sha / 字节锁住的路径必须在 `.gitattributes` 里显式 `-text`。`tests/wb/test_git_no_normalization_on_locked_paths.py` 有四道判据（J1–J4）自动守这件事，其中一条还钉着「`core.autocrlf=true` 与 `* text=auto eol=lf` 这个危险组合此刻在场」的读数，防止整套判据静默空转。

核查法三比，缺一个都可能漏：

```bash
wc -c < 工作区文件                          # ① 桌面真源
git cat-file -s ":路径"                    # ② 入库 blob
git archive HEAD | tar -x -C /tmp/xx       # ③ 模拟 clone，逐字节 cmp
```

## 6. 目录图

```text
video_workbench/
  desktop.py            # pywebview 开发态外壳：窗口、js_api、--check
  sidecar_entry.py      # Sidecar 入口：Electron 壳用 Named Pipe 起的那一份
  config.py             # 单文件 workbench.json 的装载、校验与原子回写（唯一真源）
  mcp_server.py         # stdio MCP 服务（12 工具，零端口，零 publish.*）
  cli.py                # 命令行入口
  app/                  # service.py（RPC 总入口）、rpc.py、jobs.py、events.py、errors.py
  core/                 # resolver/downloader/transcriber/subtitles/summarizer/clipper/
                        # exporter/reframe/merger/publisher/styles/copywriter/cover/
                        # audio_mix/nle/note_export/overview/recovery/subtitle_llm/
                        # translator/youtube
  infra/                # db/schema、repo、ffmpeg、llm、models、log、files、cookies
  workers/              # 子进程 worker：asr_worker、download_worker、batch_worker
  resources/prompts/    # 提示词（字节锁定的 6 篇 .txt）
  resources/export_templates/jianying/   # 剪映 5.9.0 草稿骨架
  web/                  # pywebview 开发态前端：index.html、css/、js/
desktop/                # Electron 壳
  electron/             # 主进程、sidecar-client.ts（命名管道客户端）、media-protocol.ts、
                        # preload.ts、smoke-runner.ts、job-object.ps1
  src/                  # React + TS 渲染进程（pages/ components/ panels/ workspace/
                        # timeline/ layout/ i18n/ styles/tokens.css）
  e2e/                  # Playwright 端到端与静态扫描（含 scan_bare_cjk.py、scan_preburial.py）
tests/wb/               # pytest 与前端 jsdom 测试
scripts/                # 验收脚本、截图、矩阵、色值检查、打包入口
docs/                   # 架构、开发、决策记录、路线图、报告、调研
skills/videoworkbench/  # 给 Agent 看的 MCP 用法说明
```

## 7. 关键机制

### RPC 面

所有前端能力都走 `app/service.py` 的 `dispatch`。RPC 基线共 **150 条**，登记在 `tests/wb/rpc_baseline.txt`，由测试守住不漂移。加一条 RPC 就要同步那份基线。

### LLM 调用

`llm.providers[]` 存多家服务商，`llm.tasks.<任务>` 指定每个任务用哪家哪个模型。解析只有一个入口 `config.resolve_task_model`；模型 id 自带斜杠时（如 `qwen/qwen3-vl-plus`）不会被拆开 —— 前缀不是已知服务商就整串当模型名。环回地址的服务商 id 统一是 `local`。

模型输出不是严格 JSON 时，`video_workbench/infra/jsonfix.py` 会先 `repair_json()` 修（`strict=False` + 去尾逗号 + 剥围栏），修不了就**把上次输出回灌重问一次**；两次都不行才抛 `LLM_BAD_RESPONSE`，并在 detail 里提示是「截断」还是「格式」。

`llm.user_agent` 留空用**内置浏览器 UA**。原因：Cloudflare 的 1010 规则按客户端指纹判机器人，把自己程序的名字当 UA 发出去等于自报脚本。

### NLE 导出

`core/nle.py` 的 `CHANNELS = ("fcpxml", "otio", "premiere_xml", "bundle", "jianying")`，`DEFAULT_CHANNEL = "fcpxml"`。专业通道不内嵌字幕轨，项目有字幕时生成同目录同名 `.srt`（按片段 0 点对齐）。剪映草稿骨架来自 `resources/export_templates/jianying/`，仅面向剪映 5.9.x / CapCut 国际版；剪映 6.0+ 草稿只做只读探测。

### 任务与并发

长任务（下载、转录、总结、切片、合并）走 `app/jobs.py` 的任务表，前端通过事件流拿进度。失败原因不只到「生成失败」为止：拼接 owner 是 `app/jobs.py` 的 `error_message_for_row`（`ERROR_DETAIL_JOINER` 值为「 —— 」、`ERROR_MESSAGE_MAX_CHARS` 为 600），在 `to_payload()` 里写进 `error_message` 列。

## 8. 前端

`desktop/src/` 是 React 19 + TypeScript + Dockview 的多面板工作区。

- **六阶段工作区**：`Capture` / `Library` / `Subtitles` / `Summary` / `Clips` / `Merge`，文案在 `i18n/zh-CN.ts` 与 `i18n/en-US-shell.ts` 的 `stage.*.title`。
- **颜色**：唯一真源 `styles/tokens.css`，其余一律引用 CSS 变量。
- **零裸中文**：`desktop/e2e/phase2/scan_bare_cjk.py` 静态扫描，文案必须走 i18n 表。
- **pywebview 开发态前端**（`video_workbench/web/`）是另一套原生 ES Modules + CSS 变量实现，没有 Node 构建链，第三方库放 `web/vendor/`。两条前端轨道都要保持可用。
