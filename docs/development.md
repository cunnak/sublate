# 开发（Development）

> 面向要在这份代码上跑测试、过静态门禁、出安装包的人。进程模型与不变量看 [architecture.md](architecture.md)。

## 1. 环境

| 依赖 | 版本 / 说明 |
|---|---|
| Python | 3.10+（`ruff.toml` 的 `target-version = "py310"`） |
| Node.js | 24（与 CI 一致） |
| Git | 需要 Git for Windows —— 见 §3 的 `core.autocrlf` 说明 |
| FFmpeg | 开发态自备；发行包内置 LGPL 构建 |

**Python 一律用 `.venv/Scripts/python.exe`。** 裸 `python` 在 Windows 上可能是 WindowsApps 占位 alias，跑了等于没跑。

中文输出先设 `PYTHONIOENCODING=utf-8`，否则 GBK 控制台会乱码或抛 `UnicodeEncodeError`。

## 2. 装

```bash
git clone --recurse-submodules https://github.com/cunnak/videoworkbench.git
cd videoworkbench

python -m venv .venv
. .venv/Scripts/activate                                # Windows；Linux/macOS 用 .venv/bin/activate
pip install -r third_party/bili-scribe/requirements.txt  # 上游 bili-scribe 依赖（submodule 里的那份）
pip install -r requirements-wb.txt                       # 工作台依赖
pip install -r requirements-dev.txt                      # 开发与验收工具
pip install pytest                                      # 三份 requirements 里都没有 pytest，必须单独装
python -m playwright install chromium                    # 不装则浏览器验收用例 skip 或直接报错，两者都不是通过

cd desktop && npm ci
```

### 让 `import bili_scribe` 可用

`bili_scribe/` 是 submodule。开发态用联接脚本挂上，不复制代码：

```bash
python scripts/link_bili_scribe.py
```

## 3. 跑测试与静态检查

### pytest

```bash
export PATH="/c/Program Files/Git/cmd:$PATH"   # 必须前置，见下
.venv/Scripts/python.exe -m pytest tests/wb -q
```

**为什么要前置 Git for Windows 的 `cmd` 目录**：某些工具壳默认 PATH 里排第一的是它自带的 `git`（发行串带自家后缀），它的 system gitconfig 只有 `http.sslbackend=schannel`、**没有 `core.autocrlf=true`**；Git for Windows（2.54.0.windows.1）的系统级配置里有。`tests/wb/test_git_no_normalization_on_locked_paths.py` 里有一条钉的就是「`core.autocrlf=true` 与 `* text=auto eol=lf` 这个危险组合此刻在场」这条读数 —— 换到那个 git 下它会**正确地报红**，报错形如 `AssertionError: core.autocrlf=未设置、存在 '* text=auto'=True`。

判「这条红是不是产品坏了」之前，先跑这两个读数：

```bash
git --version
git config --system --get core.autocrlf
```

**全量 pytest 是独占资源：同一时刻全机只允许 1 个 pytest 进程。** 并发全量会在长任务用例上互相死锁。要跑第二条，等第一条结束。

### ruff

配置全在仓库根 `ruff.toml`。验收用显式路径，不依赖全仓扫描：

```bash
.venv/Scripts/ruff.exe check --force-exclude \
    --extend-exclude video_workbench/core/summary/roles.py \
    --extend-exclude video_workbench/core/summary/summarizer.py \
    --extend-exclude video_workbench/infra/notecache.py \
    video_workbench scripts tests/wb
```

**这两组参数都不能省，裸写 `ruff check video_workbench scripts tests/wb` 会报 5 个错。**

- `--force-exclude` 让 `ruff.toml` 的 `exclude` 对**你显式点名的路径**也生效。不带它时，显式列出的路径会绕过 `exclude`，于是 `tests/w?` 那一条失效，`tests/wb/test_asr_guardrails.py` 与 `tests/wb/test_cuda_installer.py` 里三条 `sys.path.insert` 之后的 `E402` 就冒出来了。
- 三条 `--extend-exclude` 跳过字节锁定的 vendored 文件（`core/summary/roles.py`、`core/summary/summarizer.py`、`infra/notecache.py`）。它们带着上游的 `F401` / `F402`，而你没有权限去改 —— 改了会撞字节锁。

实测四种组合（`ruff 0.17.3`，范围 `video_workbench scripts tests/wb`）：裸命令 `Found 5 errors`；只加 `--force-exclude` `Found 2 errors`；只加三条 `--extend-exclude` `Found 3 errors`；**两者都加 `All checks passed!`**。`ci.yml` 里用的就是最后这一条。

**`ruff format --check` 不进 CI。** 现读读数（`ruff 0.17.3`，范围 `video_workbench scripts tests/wb`）：`7 files would be reformatted, 90 files already formatted`。七份是 `core/summary/roles.py`、`core/summary/summarizer.py`（这两份是字节锁，改不动）、`core/summary/__init__.py`（WB 自有的权威层）、`core/cuda_installer.py`、`core/prompt_source.py`、`scripts/link_bili_scribe.py`、`scripts/probe_frozen_mcp.py`；`infra/notecache.py` 已 formatted。只要有那两份字节锁在里面，这条命令在不改它们的前提下就永远过不去。要格式化只对显式文件列表跑，**`ruff format .` 全仓一律不许跑**。

`ruff.toml` 的 `[lint] exclude` 现读内容（见该文件）：`.venv` / `build` / `dist` / `Temp` / `docs/screenshots` / `_tmp_imgs` / `tests/w?`，加 13 条 `scripts/` 下的一次性脚本（`accept_*.py`、`bench_*.py`、`build_wb.py`、`check_colors.py`、`make_wb_icon.py`、`sync_mirror*.py`、`verify_*.py` 等）。**里面没有 vendored `.py`、没有那六份 txt、也没有 `bili_scribe`** —— 那三份 vendored 文件是靠上面的 `--extend-exclude` 挡的，不是靠 `exclude`。**不许为了让某条规则过而去改 `exclude` 或加 `# noqa`** —— 那等于用格式闸改锁定面，会撞字节锁。

唯一有意保留的例外是 `scripts/verify_cover_fix.py` 里两条 `E402`（`sys.path.insert` 之后的 import，挪了会真炸），已由 `exclude` 覆盖。

**`ruff format .` 全仓一律不许跑** —— 只对显式文件列表格式化。

### 前端与静态门禁

```bash
cd desktop && npm run typecheck        # tsc --noEmit
cd desktop && npm run smoke            # build + Electron 冒烟
node tests/wb/frontend_test.js         # 前端 jsdom 测试，无需打包
```

```bash
# 零裸中文（desktop/src，对照 baseline）
.venv/Scripts/python.exe desktop/e2e/phase2/scan_bare_cjk.py --root desktop
# 零裸中文（electron 主进程，硬断言 0，不看 baseline）
.venv/Scripts/python.exe desktop/e2e/phase2/scan_bare_cjk.py --root desktop --electron
# 预埋五面扫描（P1 i18n 强类型 / P2 RPC 错误码 / P3 跨平台路径 / P4 平台适配边界 / P5 NLE 面板）
.venv/Scripts/python.exe desktop/e2e/m6/scan_preburial.py --root desktop
# 颜色零硬编码（只允许 tokens.css 写颜色）
.venv/Scripts/python.exe scripts/check_colors.py --root desktop/src
# 隐私扫描
.venv/Scripts/python.exe scripts/scan_privacy.py --strict
```

`scan_bare_cjk.py` 与 `check_colors.py` 都收 `--root`，**不要传位置参数**。

### 验收矩阵与体检

```bash
.venv/Scripts/python.exe -m video_workbench.desktop --check   # 启动体检，一行 JSON
.venv/Scripts/python.exe scripts/accept_p5_matrix.py           # 全量验收矩阵
```

每条验收脚本用自己的隔离库（`build/accept/isolated/<script>/wb.db`），互不污染。

## 4. 起真 GUI

```bash
python -m video_workbench.desktop                              # 正常启动
python -m video_workbench.desktop --check                      # 只体检
python -m video_workbench.desktop --config D:\x\workbench.json  # 指定配置
```

窗口 1360×860（最小 1100×720）。左栏六阶段 + 底部设置，可折叠成 56px 图标条（状态记在 `ui.rail_collapsed`）。

写 UI 测试时三条硬知识：

1. **隔离夹具只重定向 `HOME` + `USERPROFILE`，必须保留真实 `APPDATA` / `LOCALAPPDATA`。** 连 `APPDATA` 一起指到 Temp，pythonnet 的 netfx 宿主会起不来。
2. **浏览器探针别用 fetch/XHR。** CSP 是 `connect-src 'none'`。正确做法是 Playwright `page.expose_binding` 把进程内 `WorkbenchService().dispatch` 挂成 `window.pywebview.api.rpc`。**不要为了让探针方便而放宽产品 CSP。**
3. **UI 截图一律落 `tmp_path`。** 不要往仓库里写图 —— 那会让每次跑测试都多出一批 `M docs/screenshots/**`，混进 diff 让 review 白读二进制块。

## 5. 打包

### 旧的 pywebview 壳（仅开发态自检）

```bash
pyinstaller video_workbench.spec --noconfirm
# → dist/VideoWorkbench/VideoWorkbench.exe（one-folder）
```

**不夹带** FFmpeg、字体、语音模型。`video_workbench.spec` 里 `_WANT` 显式列了 `yt_dlp`（动态导入，PyInstaller 扫不到）。

冻结态**没有 stdout**（`console=False`，exe `Subsystem=2`），自检结果只能落成 exe 旁边的 json：`--check` → `wb-check.json`，`--roles` → `wb-roles.json`。

> exe 的入口是 `desktop.py` 的 `main()`：只往 `cli.py` 加路由，冻结态收不到。这类开关必须挂在 `desktop.py` 的 `main()` 上，且派发要在 `create_window` **之前**。

### Electron 桌面发行包（对外发行）

```bash
.venv/Scripts/python.exe scripts/build_desktop_release.py
# → desktop/release/ 下同时产出 NSIS 安装包 .exe、便携 .zip，以及 SHA256SUMS.txt
```

它内部依次做：前置检查 → 准备并校验 LGPL FFmpeg → 构建专用 Sidecar（PyInstaller，零 `webview` / 零 `av` / 零 GPL 二进制）→ `npm run package:release` → 零 GPL 全目录扫描 → 体积报告。任何一步不合规直接失败，不会产出「看起来能用」的包。

| 开关 | 作用 |
|---|---|
| `--check` | 只跑前置条件与环境校验，几秒出结果，不执行重型构建 |
| `--ffmpeg-dir <PATH>` | 复用本机已有的 LGPL FFmpeg 目录，省掉 170 MB 下载（仍校验 SHA256 与 LGPL 合规） |
| `--skip-sidecar` | 复用已构建的 `desktop/sidecar/`（仍重跑完整性与零 GPL 校验） |
| `--dir-only` | 只出 `win-unpacked/`，用于快速验证 |

产物验收走 `scripts/accept_desktop_package.py`；加 `--no-build` 可直接验收已产出的 `desktop/release/win-unpacked`，不必重新打包。

**不要为了改一行文档或一个测试去跑重型打包** —— 它要下载并校验 170 MB FFmpeg、跑完整 PyInstaller，几分钟起步。

## 6. CI

| 工作流 | 触发 | 做什么 |
|---|---|---|
| `.github/workflows/ci.yml` | `pull_request` + `push` 到 `main` / `feat/**` | 轻量 PR CI：ruff、pytest、前端 typecheck 与静态门禁、隐私扫描 |
| `.github/workflows/build-windows.yml` | 手动 `workflow_dispatch` + 打 tag `v*` | 重型 Windows 发行包构建，产物附到 Release |

日常 PR 只跑前者。后者刻意不复用旧 sidecar：仓库里 checked-in 的 `desktop/sidecar/` 复用会让「打包态 demo 导入」这条门禁静默假绿，宁可每次多花几分钟。

## 7. 提交前自查

```bash
git status --porcelain                 # 有没有意外改动
git diff --numstat -- <你改的路径>      # 非空才算真的落盘
```

- **新建的测试文件落地后马上 `git add`（只 add，不 commit）。** 未跟踪的文件在任何一次误删 / 换机 / 快照还原里都会永久消失。
- **判「落地了没有」只读工作区路径本身。** `git diff` 对未跟踪文件恒返回空且不报错，只看 `git diff` 会把「没被跟踪」读成「没被改动」。
- **改大文件只用字面替换，不要「读全文 + 整写」。** 读取会被 token 上限截断，整写会把尾部静默删掉。

## 8. 已知问题

| 现象 | 原因 / 办法 |
|---|---|
| 窗口白屏 | WebView2 没装（仅 pywebview 开发态）；Electron 版不需要 |
| 转录报 `cublas64_12.dll is not found` | cuBLAS 缺；程序自动退回 CPU/int8，日志里有 `notes: gpu_fallback` |
| 唱歌 / 强背景音乐段落转录为空 | VAD 把音乐判成非语音；自动关 VAD 重跑一次，`notes: vad_fallback` |
| 人脸检测一直「按居中裁切」 | OpenCV 5 没有 Haar 了，改用 YuNet；下载要走代理 |
| 草稿在剪映里字幕样式不是自己设的 | 设计如此：字幕样式不跟随草稿，要样式就导出硬字幕 |
| 数据库被占用 | 只有同一个工作台被开了两个窗口才会撞，关掉多余那个 |
| 大模型只说「内部错误」 | 多半是鉴权 / 限流；设置页「测试连接」会给出具体错误码 |
