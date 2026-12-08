# 决策档案：GitHub 正式公开前仓库修饰与品牌收口（Sublate `v1.0.0`）

> 制定日期：2026-12-08  
> 协作模式：`grill` 两轮对齐（Q1–Q6 全部拍板）+ 仓内与远端实查校准  
> 关联文档：[decisions-oss-roadmap-phase4.md](decisions-oss-roadmap-phase4.md) · [../README.md](../README.md) · [../README.zh-CN.md](../README.zh-CN.md)

---

## 已定决策

| 编号 | 议题 | 结论 | 理由 |
|---|---|---|---|
| Q1 | 公开前视觉与门面投入 | **C — 全套展示型门面**（品牌/链接/MIT 纠偏 + Hero 头区 + 1280×640 Social Preview + 实机高清截图 + 15s 首屏 GIF + 正式 Release Notes） | 桌面应用在 GitHub 首页需要直观的界面与工作流证据；基于本地隔离环境与脱敏演示数据可零污染录制 |
| Q2 | 本地 `main` 领先 `v1.0.0` 的 2 笔修复收口 | **A — 合并全部改动后重打 `v1.0.0` 标签**，由 GitHub Actions 重编安装包/便携包/`SHA256SUMS.txt` | 公开前 `downloadCount == 0`，移动 `v1.0.0` 无外部破坏，保证首个公开二进制自带最新右键菜单与 Win32 动态图标修复 |
| Q3 | `Sublate` 与旧名 `VideoWorkbench` 的口径边界 | **A — 全文统一称 Sublate**，仅在标题副注保留 `formerly VideoWorkbench`；真实技术路径与文件名（`~/.video-workbench/`、`VideoWorkbenchSidecar.exe`、`videoworkbench-mcp.cmd`）按代码实情如实标注并说明 | 统一对外品牌心智，同时保证文档中每条路径、命令与进程名 100% 真实可执行 |
| Q4 | GitHub 仓库侧配置与转 `PUBLIC` 授权 | **全权执行**（改英文 Description、设 Topics、开 Discussions、关空 Projects、删 `origin/feat/oss-phase4`、拆离 `LICENSE` 末尾字体附注以恢复 MIT 识别、待全部本地与远端门禁全绿后更新 Release Notes 并切换 `PUBLIC`） | 一次性收口所有远端配置与门禁，避免半成品暴露；Social Preview 图生成于 `docs/assets/social-preview.png`（GitHub 未开放 API 上传接口，交付后可一步上传） |
| Q5 | 截图与 15s GIF 语言策略 | **B — 中英全双套图**（`README.md` 用全英文 UI 截图与英文 GIF，`README.zh-CN.md` 用全中文 UI 截图与中文 GIF） | 两边首屏观感各自原生一致，均在隔离临时配置下用脱敏演示项目录制，零个人隐私与版权风险 |
| Q6 | 社区件与历史研发文档处理 | 新增根目录 `CHANGELOG.md`、`.github/PULL_REQUEST_TEMPLATE.md` 与本决策记录；保留 `AGENTS.md` 与历史 `docs/decisions-*.md` / `docs/plan-*.md` 原路径不动 | 延续 Phase 4 D1.2 决议，不破坏既有文档引用与工程透明度 |

---

## 不可破红线

- 不修改任何字节锁定文件（`bili_scribe/**`、`video_workbench/resources/prompts/*.txt`、`video_workbench/core/summary/{roles,summarizer}.py`、`video_workbench/infra/notecache.py`）；
- `scripts/scan_privacy.py --strict` 保持 `PRIVACY_VIOLATIONS=0 PASS`；
- 本地测试、静态门禁与远端 GitHub Actions（`ci.yml` + `build-windows.yml`）全绿后再将仓库切换为 `PUBLIC`。
