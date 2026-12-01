# 决策档案：开源竞争与增长路线图 · 阶段 0（Phase 0 技术地基与预埋定案）

> 日期：2026-12-01  
> 协作模式：`grill` 两轮对齐（Q1–Q7 全部拍板）  
> 前置假设：以 Electron 新壳 `M0–M6` 全部完成为基线，作为正式进入开源增长路线图 `Phase 1–5` 前的阶段 0 技术地基与收口契约。  
> 关联文档：[roadmap/00-overview.md](roadmap/00-overview.md) · [decisions-desktop-pro-redesign.md](decisions-desktop-pro-redesign.md) · [plan-desktop-pro-redesign.md](plan-desktop-pro-redesign.md) · [README-VideoWorkbench.md](../README-VideoWorkbench.md)

---

## D0｜定位、前置基线与既有口径修订

1. **前置基线修正（`M0–M6`）**：
   - 统一修正 [roadmap/00-overview.md](roadmap/00-overview.md) 与相关引用中的里程碑口径：Electron 新壳共包含 **`M0–M6` 七个里程碑**（原误写为 `M0–M7`）。阶段 0 在 `M0–M6` 交付验收完成后启动（或在 `M3–M6` 施工前按本档案预埋规范执行，避免二次返工）。
2. **严守仓库核心红线**：
   - 绝不修改 `bili_scribe/**` 与 6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt`（以及 vendored 锁定的 `core/summary/{roles,summarizer}.py`、`infra/notecache.py`）。
   - 保持 MIT License、零 TCP 端口监听、渲染进程严格 CSP `connect-src 'none'`（仅允许 Named Pipe / `wb-media://`）、以及既有 131 条 RPC 向后兼容语义。
3. **对既有过渡期契约的升级（Supersedes）**：
   - 正式升级并覆盖 [README-VideoWorkbench.md](../README-VideoWorkbench.md) 与 [decisions-desktop-pro-redesign.md](decisions-desktop-pro-redesign.md) D4.3 中「双写共享 `config.yaml` + `SKIN_KEYS` 投影 + 共用 `~/.bili-scribe/bili-scribe.db`」的旧壳过渡期边界。
   - **边界重新切分**：阶段 0 完整承接「**彻底去 `bili-scribe` 耦合 + 单文件 `workbench.json` + 独立 `wb.db`/`key.bin`**」；后续 `Phase 2` 不再重复做目录去耦合，而是聚焦 Windows 一键安装器、LGPL FFmpeg / 模型零卡顿引导、Ollama 零 Key 体验与纯净机冷启动实测。

---

## D1｜轻量强类型 i18n 架构与后端文案语义码边界（Q1 = A + 1）

### 1.1 前端强类型 i18n（`desktop/src/i18n/`）

- **选型**：零第三方重依赖自建方案（不引入 `i18next` / `react-i18next`），无额外许可或打包体积负担。
- **单一真源与类型守卫**：
  - `desktop/src/i18n/zh-CN.ts` 作为阶段 0 单一真源，导出 `export type I18nKey = keyof typeof zhCN`。
  - 封装 `t(key: I18nKey, vars?: Record<string, string | number>): string` 与 React Hook `useT()`；变量插值统一采用 `{name}` 占位符。
  - **命名规范**：采用 2–3 段小写点分（`<scope>.<module>.<item>`），例如 `stage.clip.title`、`nle.otio.detected`、`err.DISK_FULL`。
  - **Phase 3 零漏翻约束**：届时新增 `desktop/src/i18n/en-US.ts` 并标注类型 `Record<I18nKey, string>`，依赖 `tsc --noEmit` 在编译期直接拦死漏翻与键名拼写错误。

### 1.2 后端文案与前端解耦（Additive 语义码驱动）

- **双轨保留，不破既有测试**：后端 `WBError`、`nle.info`、任务 `stage` 等保留既有中文 `message` / `label` / `note` 字段（确保 CLI 与全量 `tests/wb` 既有断言零破坏）。
- **Additive 结构化字段**：载荷新增可选语义码字段：
  - 通用错误/状态：`msg_code?: string`、`msg_params?: Record<string, JsonPrimitive>`；
  - NLE 通道说明：`note_code?: string`、`note_params?: Record<string, JsonPrimitive>`。
- **前端解析优先级**：`msg_code`（或 `note_code`）命中前端字典 → 退回查 `err.${code}` → 最终 fallback 显示后端原文 `message` / `note`。

### 1.3 语言配置与 IPC 增量

- `AppSectionConfig.language` 与 `desktop/shared/ipc-contract.ts` additive 声明 `"zh-CN" | "en-US"`（阶段 0 默认值与实际界面语言为 `"zh-CN"`）。

---

## D2｜彻底去 `bili-scribe` 耦合：单文件 `workbench.json`、独立 `wb.db`/`key.bin` 与分层只读导入（Q2 = A + 单文件, Q5 = A, Q6 = A, Q7 = A）

### 2.1 单文件 `workbench.json` 与配置层彻底自立（Q2 + Q5 = A + Q6 = A）

- **唯一配置真源**：
  - 全仓默认主配置彻底收口为 `~/.video-workbench/workbench.json`；**停止生成、更新或回写 `config.yaml` 与 `config.yaml.bak`**。
- **脱离 `bili_scribe.config` 继承**：
  - `video_workbench/config.py` 取消对 `bili_scribe.config` dataclass 的继承与 `SKIN_KEYS` 依赖，自持独立的 `WorkbenchConfig`（覆盖既有 11 段业务配置 + `desktop` 段）。
  - `desktop.skin` 直接持久化 `"studio" | "ark" | "exhibition" | "system"`，不再做兼容投影。
  - 移除历史投影与兼容包袱代码：`to_bili_config`、`project_desktop_skin`、`_rewrite_llm_comments`、`ui.migration_notice`、未知键静默炸启动等逻辑。
- **配置 Schema 版本化与容错读**：
  - `workbench.json` 顶层引入 `"schema_version": 1` 与幂等迁移链 `migrate_config(raw)`。
  - 读取未知键时由 `logger.warning` 记录键名并忽略/保留，**不再因未知键阻断启动**（严格字段校验仅在显式校验入口启用）。
- **写单读双过渡兼容（Q5 = A）**：
  - 首次启动若 `workbench.json` 不存在、但探测到旧 `~/.video-workbench/config.yaml`（或用户显式传 `--config xxx.yaml`），只读解析旧 yaml 并与同目录旧 sidecar 合并后一次性原子落盘（`.tmp` + `os.replace`）为 `workbench.json`；**永不回写旧 yaml 文件**。
  - `desktop.py --config` 与 `cli.py --config` 按扩展名识别：`.json` 直接读写；`.yaml` / `.yml` 仅作只读兼容导入源。
- **环境变量升级**：
  - API Key 环境变量优先读取 `VIDEO_WORKBENCH_API_KEY`，保留 `BILI_SCRIBE_API_KEY` 只读兼容回落。

### 2.2 独立数据库 `wb.db`、独立凭据 `key.bin` 与分层只读导入（Q2 = A + Q7 = A）

- **全新安装零痕迹**：
  - 默认统一落盘至 `~/.video-workbench/wb.db` 与 `~/.video-workbench/key.bin`（权限收紧至 `0600`）；全新机器上**永不创建或依赖 `~/.bili-scribe/`**。
  - `DownloadConfig.cookies_from` 默认值去 `bili_scribe` 化（调整为 `"local"` / `"auto"` 等独立语义口径，旧值 `"bili_scribe"` 仅作只读兼容映射）。
- **零改动 `bili_scribe/**` 实现独立存储**：
  - `video_workbench/core/bili.py:default_gateway(db_path, key_path)` 保持参数注入模式，直接向 `bili_scribe.infra.store.Store(db_path, key_path)` 传入 `~/.video-workbench/wb.db` 与 `~/.video-workbench/key.bin`，利用 `Store._init_schema()` 在独立库内幂等建 `credential`/`kv` 等表。
- **老用户一次性分层只读导入（Q7 = A）**：
  - 触发条件：新家 `wb.db` 为空（无项目记录）且探测到 `~/.bili-scribe/bili-scribe.db` 存在、且 `workbench.json` 中 `legacy_import.completed` 不为 `true` 时，在首屏或引导向导提供显式「从旧目录导入」入口：
    1. **分层表复制**：使用 SQLite 只读 URI（`file:<legacy_db_path>?mode=ro`）`ATTACH` 旧库，事务性只读拷贝全部 `wb_*` 表（完整保留原 ID、媒体路径与总结版本史；**不搬运** `bili-scribe` 自有的 `task`、`publish` 历史表）；
    2. **可选凭据迁移**：若用户勾选「同时导入 B 站登录态」，只读拷贝旧库 `credential` 行并原子复制 `key.bin` 至 `~/.video-workbench/key.bin`（权限 `0600`），Fernet 密文免解密直接可用；
    3. **只读零锁承诺**：全程对 `~/.bili-scribe/` 零写入、不抢写锁；导入完成后在 `workbench.json` 写入 `legacy_import: { completed: true, imported_at, source_dir }`，后续不再重复弹窗。

### 2.3 改造范围与测试爆炸半径清单

- **测试基线更新**：现仓 `tests/wb/` 中共有 35 个文件直接引用 `config.yaml`。实施阶段 0 时：
  - 业务测试夹具（含 `conftest.py`）统一切换至单文件 `workbench.json`；
  - 原双文件投影专测（`test_config_home_split.py`、`test_config_shared.py`、`test_config_migration_notice.py`）改写为「单文件 JSON + `schema_version` 迁移 + 旧 yaml 只读导入 + 旧库 `wb_*` 分层只读导入」回归套件。
- **UI 文案去 `bili-scribe` 化**：除「从旧目录导入」与「设置 → 关于 / 开源致谢」保留历史溯源外，全部界面交互文案与默认路径提示彻底以独立产品 VideoWorkbench 呈现。

---

## D3｜NLE 通道注册表与元数据契约升级（Q3 = A）

### 3.1 `nle.info` Additive 载荷结构

`video_workbench/core/nle.py` 与 `video_workbench/app/service.py:nle_info()` 在保留既有字段的前提下，做如下 additive 升级：

- **顶层新增**：`default_channel: "otio"`。
- **通道顺序固定**：`channels` 数组返回顺序调整为 **`otio → bundle → jianying`**（取代原 `jianying → otio → bundle`）。
- **单通道结构**：
  ```json
  {
    "key": "otio",
    "label": "达芬奇 OTIO",
    "note": "已检测到达芬奇，用「文件 → 导入 → 时间线」打开 .otio",
    "note_code": "nle.otio.detected",
    "note_params": {},
    "ready": true,
    "tier": "recommended",
    "compat_status": "verified",
    "compat_code": "",
    "capabilities": {
      "timeline": true,
      "subtitle_track": false,
      "multi_clip": true,
      "copy_media": false
    }
  }
  ```
- **枚举约定**：
  - `tier`: `"recommended" | "fallback" | "legacy"`
  - `compat_status`: `"verified" | "version_limited" | "experimental"`
  - 剪映通道阶段 0 预挂：`tier: "legacy"`、`compat_status: "version_limited"`、`compat_code: "nle.jianying.v5_limit"`，供前端直接渲染主推标签与版本兼容警告位。Phase 1 接入 `fcpxml` / `premiere_xml` 或补全剪映 6.x+ 真机实测结论时，前端零布局返工。

### 3.2 `clip_deliver` 默认参数与 IPC 契约冻结

- **后端守旧兼容（Q3 = A）**：`service.py:clip_deliver` 的 Python 默认参数 `channel: str = "jianying"` 保持不变，守住既有 131 条 RPC 与旧测试用例语义；Electron 前端与 CLI 默认读取 `nle.info.default_channel`（`"otio"`）并显式传入 `channel` 参数。
- **IPC 冻结**：`desktop/shared/ipc-contract.ts` additive 新增 `NleCapabilities`、`NleChannelInfo`、`NleInfoResult` 类型定义并登记至决策契约。

---

## D4｜跨平台接口隔离护栏（Q4 = 是）

阶段 0 **不实现** macOS 打包与运行适配，仅在代码组织上立两道低成本防耦合护栏，避免 Phase 5 移植时大拆墙：

1. **主进程平台适配器边界**：Electron 主进程中所有 Win32 专属实现（Named Pipe 传输层封装、Win32 Job Object 防孤儿绑定、DWM Mica / `titleBarOverlay` 同步、Windows 注册表深浅主题读取）统一收口在 `desktop/electron/platform/` 适配器接口之后，业务调度层不直接裸调平台分支或拼装 `\\.\pipe\...` 细节。
2. **渲染层路径零反斜杠硬编码**：React 渲染层禁止手拼 `\` 分隔符或正则解析 Windows 盘符；路径裁剪、连接与展示统一走 `desktop/shared/path-utils.ts` 或通过主进程桥接处理。

---

## D5｜阶段 0 验收门禁（Definition of Done）

实施阶段 0 并交付进入 `Phase 1` 前，必须满足以下全部可机检门禁：

1. **类型与静态检查**：
   - `desktop/` 下 `npm run typecheck`（`tsc -p tsconfig.json --noEmit`）0 报错，验证 `I18nKey` 与 `NleInfoResult` 契约一致；
   - `ruff check .` 与 `ruff format --check --diff .` 通过；
   - `scripts/check_colors.py --root desktop/src` 返回 0。
2. **全量后端回归**：
   - `pytest tests/wb -q` 全绿（含单文件 `workbench.json`、`schema_version` 迁移、旧 `config.yaml` 只读导入、旧 `bili-scribe.db` 分层只读导入、`nle.info` 新增元数据与 `clip_deliver` 向后兼容测试）。
3. **纯净环境冷启动断言**：
   - 在空 `HOME` / `USERPROFILE` 夹具中冷启动并走完初始化，断言：
     - `~/.bili-scribe/` 目录**未创建**；
     - `~/.video-workbench/config.yaml` **未创建**；
     - 配置、数据库与凭据唯一落盘在 `~/.video-workbench/workbench.json`、`wb.db`、`key.bin`。
4. **不可变资产零改动**：
   - `git diff` 确认 `bili_scribe/**` 与 6 份 `video_workbench/resources/prompts/*.txt`（以及 vendored 锁定文件）字节哈希零变动。
