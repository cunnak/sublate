# 贡献指南（Contributing）

[English](#english) | [简体中文](#简体中文)

---

## English

Thanks for considering a contribution. This is a small, single-maintainer project — the fastest way to get a change merged is to keep it narrow and show evidence.

### Before you open anything

| You have | Go to |
|---|---|
| A security vulnerability | **Do not open a public issue.** Follow [SECURITY.md](SECURITY.md) — use GitHub Private Vulnerability Reporting |
| A bug with reproduction steps | [Bug report](https://github.com/cunnak/sublate/issues/new?template=bug_report.yml) |
| A feature idea | [Feature request](https://github.com/cunnak/sublate/issues/new?template=feature_request.yml) |
| A usage question | Open a thread in [Discussions](https://github.com/cunnak/sublate/discussions) |

Search existing issues first. Duplicates get closed with a link.

### Set up

```bash
git clone --recurse-submodules https://github.com/cunnak/sublate.git
cd sublate
python -m venv .venv
. .venv/Scripts/activate
pip install -r third_party/bili-scribe/requirements.txt
pip install -r requirements-wb.txt
pip install -r requirements-dev.txt
pip install pytest                     # not pinned in any requirements file
python -m playwright install chromium  # without it the browser tests skip or error out; neither is a pass
python scripts/link_bili_scribe.py     # makes 'import bili_scribe' work
cd desktop && npm ci && cd ..
```

Full detail, including the Git-for-Windows PATH requirement and every static gate: [docs/development.md](docs/development.md).

### What a good pull request looks like

1. **One concern per PR.** A bug fix does not carry a refactor. A docs fix does not touch code.
2. **Tests that fail without your change.** If you fix a bug, add a test that reproduces it. If the test passes on the unmodified tree, it is not testing your fix.
3. **Commands and their output, pasted.** Not "tests pass" — the command line and the count. See the Evidence section below.
4. **No new dependencies** unless the PR is specifically about adding one, and the PR body explains why the existing stack cannot do the job.
5. **No reformatting of untouched files.** Do not run a formatter over the whole repo.

### Hard constraints

These are load-bearing. A PR that violates one gets closed regardless of what it fixes.

- **Zero TCP listeners.** The desktop shell must not open any TCP/HTTP/WS port. The only channels are the Windows Named Pipe and the read-only `wb-media://` protocol. The MCP server is stdio-only.
- **Strict CSP.** The renderer stays at `connect-src 'none'`. Never relax it, not even for a debugging probe.
- **Zero hardcoded colors** outside `desktop/src/styles/tokens.css`.
- **No `publish.*` MCP tools.** Agents must not be able to publish anything. Publishing is a human-gated desktop flow.
- **MIT-compatible dependencies only.** No GPLv3, no AGPL. LGPL is acceptable only for the bundled FFmpeg, under the terms already recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Never write to `~/.bili-scribe/`.** That directory belongs to the upstream project.
- **Byte-locked files stay byte-identical.** `video_workbench/core/summary/roles.py`, `core/summary/summarizer.py`, `infra/notecache.py` and the six `video_workbench/resources/prompts/*.txt` are locked by tests. Do not edit them to make a check pass — and never touch `ruff.toml`'s `exclude` or add `# noqa` to route around them.
- **No decryption of CapCut/JianYing 6.0+ drafts.** Read-only probing only.

### Evidence

Every claim in a PR body must come with the command that produced it.

```text
$ .venv/Scripts/python.exe -m pytest tests/wb -q
<N> passed in <T>s

$ .venv/Scripts/ruff.exe check --force-exclude \
    --extend-exclude video_workbench/core/summary/roles.py \
    --extend-exclude video_workbench/core/summary/summarizer.py \
    --extend-exclude video_workbench/infra/notecache.py \
    video_workbench scripts tests/wb
All checks passed!

$ .venv/Scripts/python.exe scripts/scan_privacy.py --strict
PRIVACY_FILES_SCANNED=<N> PRIVACY_VIOLATIONS=0 PASS

$ cd desktop && npm run typecheck
> tsc -p tsconfig.json --noEmit
```

Both ruff flags matter, and the four measured combinations say why (`ruff 0.17.3`, scope `video_workbench scripts tests/wb`): bare `Found 2 errors`; `--force-exclude` alone `Found 2 errors`; the three `--extend-exclude` alone `All checks passed!`; both together `All checks passed!`.

- `--force-exclude` makes `ruff.toml`'s `exclude` apply to paths you named explicitly. `tests/wb` is fully in the lint scope (blanket `tests/w?` exclude removed, 227 files); the only exemption is the `tests/wb/test_summary_retired_roles.py` `E402` entry in `[lint.per-file-ignores]` (playwright conditional import followed by module-level imports).
- The three `--extend-exclude` entries skip the byte-locked vendored files (`core/summary/roles.py` carries an upstream `F401`, `core/summary/summarizer.py` an upstream `F402`). Editing them to satisfy a lint rule breaks the byte lock.

If you did not run something, say so explicitly. "Not verified: full pytest suite, because …" is a fine sentence. Silently omitting it is not.

### Commit messages

Short imperative subject, then a body explaining *why*. Reference the issue if there is one. Chinese and English are both fine.

### Review

This is a single-maintainer project, so review latency is honest but not instant. Expect comments about scope, evidence and the hard constraints above. Disagreement is fine — bring the measurement.

---

## 简体中文

感谢愿意贡献。这是一个单人维护的小项目 —— 想让改动尽快合入，最有效的办法是**把范围收窄、把证据摆出来**。

### 动手之前

| 你手上是 | 去哪 |
|---|---|
| 安全漏洞 | **不要开公开 issue。** 按 [SECURITY.md](SECURITY.md) 走 GitHub 私密漏洞报告 |
| 能复现的 bug | [Bug 报告](https://github.com/cunnak/sublate/issues/new?template=bug_report.yml) |
| 功能想法 | [功能请求](https://github.com/cunnak/sublate/issues/new?template=feature_request.yml) |
| 用法疑问 | 发到 [Discussions](https://github.com/cunnak/sublate/discussions) |

先搜一遍已有 issue。重复的会被关掉并附上原链接。

### 搭环境

```bash
git clone --recurse-submodules https://github.com/cunnak/sublate.git
cd sublate
python -m venv .venv
. .venv/Scripts/activate
pip install -r third_party/bili-scribe/requirements.txt
pip install -r requirements-wb.txt
pip install -r requirements-dev.txt
pip install pytest                     # 三份 requirements 里都没有 pytest
python -m playwright install chromium  # 不装则浏览器验收用例 skip 或直接报错，两者都不是通过
python scripts/link_bili_scribe.py     # 让 import bili_scribe 可用
cd desktop && npm ci && cd ..
```

含 Git for Windows PATH 前置要求与全部静态门禁的完整说明见 [docs/development.md](docs/development.md)。

### 什么样的 PR 算好 PR

1. **一个 PR 只做一件事。** 修 bug 不夹带重构，改文档不动代码。
2. **测试必须在没有你的改动时失败。** 修 bug 就补一条能复现它的测试；如果那条测试在未改动的树上也通过，它就没在测你的修复。
3. **把命令和输出贴出来。** 不要只写「测试通过」，要写命令行与计数 —— 见下面「证据」。
4. **不新增依赖**，除非这个 PR 的主题就是加依赖，并且正文说清现有技术栈为什么做不到。
5. **不格式化没碰过的文件。** 不要对整个仓库跑格式化。

### 硬约束

这些是承重的。违反任一条的 PR 一律关闭，不管它修好了什么。

- **零 TCP 监听。** 桌面壳不得开任何 TCP / HTTP / WS 端口。唯一通道是 Windows 命名管道与只读 `wb-media://` 协议；MCP 服务只走 stdio。
- **严格 CSP。** 渲染进程保持 `connect-src 'none'`。任何理由都不放宽，包括调试探针。
- **颜色零硬编码**（`desktop/src/styles/tokens.css` 除外）。
- **没有 `publish.*` MCP 工具。** Agent 不能有发布能力。发布是人工把关的桌面流程。
- **只允许 MIT 兼容依赖。** 不要 GPLv3、不要 AGPL。LGPL 仅限内置 FFmpeg，且按 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 已记录的条款。
- **绝不写 `~/.bili-scribe/`。** 那个目录属于上游项目。
- **字节锁定文件必须逐字节不变。** `video_workbench/core/summary/roles.py`、`core/summary/summarizer.py`、`infra/notecache.py` 与六个 `video_workbench/resources/prompts/*.txt` 由测试锁定。不要为了让某条检查通过就去改它们 —— 也不要动 `ruff.toml` 的 `exclude` 或加 `# noqa` 绕过去。
- **不解密剪映 / CapCut 6.0+ 草稿。** 只做只读探测。

### 证据

PR 正文里每一个结论都要附产生它的那条命令。

```text
$ .venv/Scripts/python.exe -m pytest tests/wb -q
<N> passed in <T>s

$ .venv/Scripts/ruff.exe check --force-exclude \
    --extend-exclude video_workbench/core/summary/roles.py \
    --extend-exclude video_workbench/core/summary/summarizer.py \
    --extend-exclude video_workbench/infra/notecache.py \
    video_workbench scripts tests/wb
All checks passed!

$ .venv/Scripts/python.exe scripts/scan_privacy.py --strict
PRIVACY_FILES_SCANNED=<N> PRIVACY_VIOLATIONS=0 PASS

$ cd desktop && npm run typecheck
> tsc -p tsconfig.json --noEmit
```

两处 ruff 参数都不能省，四种组合的实测读数说明了原因（`ruff 0.17.3`，范围 `video_workbench scripts tests/wb`）：裸命令 `Found 2 errors`；只加 `--force-exclude` `Found 2 errors`；只加三条 `--extend-exclude` `All checks passed!`；两者都加 `All checks passed!`。

- `--force-exclude` 让 `ruff.toml` 的 `exclude` 对你显式点名的路径也生效。`tests/wb` 全量在 lint 扫描域内（已删 `tests/w?` 整目录 exclude，227 个文件）；唯一豁免是 `[lint.per-file-ignores]` 里 `tests/wb/test_summary_retired_roles.py` 的 `E402`（playwright 条件导入之后的模块级 import）。
- 三条 `--extend-exclude` 跳过字节锁定的 vendored 文件（`core/summary/roles.py` 带着上游的 `F401`，`core/summary/summarizer.py` 带着上游的 `F402`）。为了让某条 lint 规则过而去改它们，就是撞字节锁。

没跑的就明说。「未验证：全量 pytest，因为……」是一句好话，悄悄省略不是。

### 提交信息

祈使句短标题，正文说清**为什么**。有对应 issue 就引用。中英文都行。

### 评审

单人维护，所以评审延迟是诚实的、但不是即时的。会针对范围、证据和上面的硬约束提意见。有不同看法很正常 —— 带上测量数据来谈。

---

## License

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE).
