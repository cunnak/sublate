# 决策档案：开源竞争与增长路线图 · 阶段 0（Phase 0 技术地基与预埋定案）

> 制定日期：2026-12-01  
> 修订日期：2026-12-03（Electron `M0–M6` + Post-M6 完成后实查校准，补录 `1A` / `2A` / `3A` 收口结论与 `prepareSmokeConfig` 实查修补）  
> 协作模式：`grill` 两轮对齐（Q1–Q7 拍板）+ 换壳收官实查复核（`1A` / `2A` / `3A`）  
> 前置基线：Electron 新壳 `M0–M6` 与 Post-M6 三批修复（含 D17.1 顶栏收口 6 阶段）已完成，待工作区现存 8 个 Post-M6 热修文件验收存档后即启动本阶段。  
> 关联文档：[roadmap/00-overview.md](roadmap/00-overview.md) · [decisions-oss-roadmap-phase1.md](decisions-oss-roadmap-phase1.md) · [decisions-desktop-pro-redesign.md](decisions-desktop-pro-redesign.md) · [plan-desktop-pro-redesign.md](plan-desktop-pro-redesign.md) · [README-VideoWorkbench.md](../README-VideoWorkbench.md)

---

## D0｜定位、前置基线与既有口径修订

1. **前置准入现场与 RPC 基线校准**：
   - Electron 新壳共 **`M0–M6` 七个里程碑**（已完成），Post-M6 三批修复已将顶栏阶段从 7 阶段收口为 6 阶段（`publish` 并入总结台，见 D17.1）。开工 Phase 0 前须先将工作区现存 8 个 Post-M6 热修文件验收存档，`git status` 干净后再动工。
   - **RPC 基线**：当前基线已由 M4–M5（D15.9）冻结为 **`146` 条**（由 `tests/wb/rpc_baseline.txt` + `tests/wb/test_sidecar_pipe.py` 双向强校验）。阶段 0 新增 `app.legacy_import.run` 后基线升至 **`147` 条**，其余既有 RPC 签名与返回体保持向后兼容。
2. **M3–M6 预埋现状清点（已完成部分不重复施工）**：
   - 经 `desktop/e2e/m6/scan_preburial.py` 实测 `PREBURIAL_VIOLATIONS=0 PASS`：前端 `desktop/src/i18n/{zh-CN.ts, index.ts, error-message.ts}`（937 个 `I18nKey`、56 处 `resolveRpcError` 调用）、`desktop/shared/path-utils.ts`（5 个导出）、`desktop/electron/platform/{bounds.ts, fs-actions.ts, index.ts}`、`NleDeliveryPanel.tsx` 与 `ipc-contract.ts` 的 `NleChannelInfo` 均已落地。Phase 0 只聚焦剩余真缺口。
3. **严守仓库核心红线**：
   - 绝不修改 `bili_scribe/**` 与 6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt`（以及 vendored 锁定的 `core/summary/{roles,summarizer}.py`、`infra/notecache.py`）。
   - 保持 MIT License、零 TCP 端口监听、渲染进程严格 CSP `connect-src 'none'`（仅允许 Named Pipe / `wb-media://`）。
4. **对既有过渡期契约的升级（Supersedes）**：
   - 正式升级并覆盖 [README-VideoWorkbench.md](../README-VideoWorkbench.md) 与 [decisions-desktop-pro-redesign.md](decisions-desktop-pro-redesign.md) D4.3 中「双写共享 `config.yaml` + `SKIN_KEYS` 投影 + 共用 `~/.bili-scribe/bili-scribe.db`」的旧壳过渡期边界。
   - **边界重新切分**：阶段 0 完整承接「**彻底去 `bili-scribe` 耦合 + 单文件 `workbench.json` + 独立 `wb.db`/`key.bin`**」；后续 `Phase 2` 不再重复做目录去耦合，而是聚焦 Windows 一键安装器、LGPL FFmpeg / 模型零卡顿引导、Ollama 零 Key 体验与纯净机冷启动实测。

---

## D1｜轻量强类型 i18n 架构与后端文案语义码边界（Q1 = A + 1）

### 1.1 前端强类型 i18n（`desktop/src/i18n/` · 骨架已落地，阶段 0 做收尾清零）

- **已落地现状**：`desktop/src/i18n/zh-CN.ts`（`I18nKey = keyof typeof zhCN`）、`desktop/src/i18n/index.ts`（`t` / `useT`）与 `desktop/src/i18n/error-message.ts`（`resolveRpcError`）已由 M3–M6 建成，不引入 `i18next`。Phase 3 新增 `desktop/src/i18n/en-US.ts: Record<I18nKey, string>` 即可靠 `tsc --noEmit` 编译期防漏翻。
- **Phase 0 前端唯一剩余收尾**：业务页已清零，但实查仍有 **9 个 M1/M2 及公共生产文件**残留少量裸中文，须在 Phase 0 一并迁入 `zh-CN.ts`：
  - `desktop/src/theme/skin.ts`（4 处皮肤显示名）
  - `desktop/src/CleanFeed.tsx`（1 处等待主窗提示）
  - `desktop/src/components/ThemeMenu.tsx`（3 处）
  - `desktop/src/components/TitleBar.tsx`（1 处）
  - `desktop/src/components/CommandPalette.tsx`（2 处）
  - `desktop/src/components/ui/{Dialog,Toast,Toolbar}.tsx`（共 6 处）与 `desktop/src/main.tsx`（4 处根节点兜底提示）
  - （注：`Showcase.tsx` 与 `M2AcceptancePanel.tsx` 为内部陈列/验收页，可豁免不迁。）

### 1.2 后端文案与前端解耦（Additive 语义码驱动）

- **双轨保留，不破既有测试**：后端 `WBError`、`nle.info`、任务 `stage` 等保留既有中文 `message` / `label` / `note` 字段（确保 CLI 与全量 `tests/wb` 既有断言零破坏）。
- **Phase 0 后端增量落地**：在 `video_workbench/app/errors.py:WBError`（`__init__` 与 `to_payload`）additive 增加可选字段：
  - 通用错误/状态：`msg_code?: string`、`msg_params?: Record<string, JsonPrimitive>`；
  - NLE 通道说明：`note_code?: string`、`note_params?: Record<string, JsonPrimitive>`。
- **前端解析优先级**：`error-message.ts:resolveRpcError` 已按 `msg_code` → `err.${code}` → 原文 `message` 实现，后端补齐后前端零改动生效。

### 1.3 语言配置与 IPC 增量

- `AppSectionConfig.language` 保留 `"zh-CN" | "en-US"`（Phase 0 默认 `"zh-CN"`）。
- `desktop/shared/ipc-contract.ts` additive 补齐：
  - `RpcErrorPayload` 新增 `msg_code?: string`、`msg_params?: Record<string, JsonPrimitive>`；
  - `AppInfo` 与 `DesktopPrefs`（及对应 `app.desktop_prefs`）additive 新增 `language?: "zh-CN" | "en-US"`。

---

## D2｜彻底去 `bili-scribe` 耦合：单文件 `workbench.json`、独立 `wb.db`/`key.bin` 与分层只读导入（Q2 = A + 单文件, Q5 = A, Q6 = A, Q7 = A, 1A, 3A）

### 2.1 单文件 `workbench.json` 与配置层彻底自立（Q2 + Q5 = A + Q6 = A）

- **唯一配置真源**：
  - 全仓默认主配置彻底收口为 `~/.video-workbench/workbench.json`；**停止生成、更新或回写 `config.yaml` 与 `config.yaml.bak`**。
- **隔离目录不变量（结合 D15.5 与 D17.2）**：
  - 显式传入 `--config <isolated_dir>/workbench.json`（或测试夹具重定向配置）时，`wb.db`、`key.bin`、`recovery/`、`cache_root` 均须统一从该配置所在目录或配置内显式存储段解析，**严禁在隔离或测试运行时漏写真实 `~/.video-workbench/`**。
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

### 2.2 独立数据库 `wb.db`、独立凭据 `key.bin` 与分层只读导入 RPC（Q2 = A + Q7 = A + 1A）

- **全新安装零痕迹**：
  - 默认统一落盘至 `~/.video-workbench/wb.db` 与 `~/.video-workbench/key.bin`（权限收紧至 `0600`）；全新机器上**永不创建或依赖 `~/.bili-scribe/`**。
  - `DownloadConfig.cookies_from` 默认值去 `bili_scribe` 化（调整为 `"local"` / `"auto"` 等独立语义口径，旧值 `"bili_scribe"` 仅作只读兼容映射）。
- **零改动 `bili_scribe/**` 实现独立存储**：
  - `video_workbench/core/bili.py:default_gateway(db_path, key_path)` 保持参数注入模式，直接向 `bili_scribe.infra.store.Store(db_path, key_path)` 传入 `~/.video-workbench/wb.db` 与 `~/.video-workbench/key.bin`，利用 `Store._init_schema()` 在独立库内幂等建 `credential`/`kv` 等表。
- **老用户一次性分层只读导入与 RPC 契约（Q7 = A + 1A）**：
  - **状态探测复用 `app.info`**：在既有 `app.info` 返回中 additive 增加：
    ```json
    "legacy_import": {
      "available": true,
      "source_dir": "...",
      "has_credential": true,
      "completed": false
    }
    ```
  - **唯一新增 RPC（`146 → 147`）**：在 `service.py` 与 `desktop/shared/ipc-contract.ts` 新增 `app.legacy_import.run`：
    - 参数：`{ include_credential?: boolean }`（默认 `false` 或由向导勾选传入）
    - 返回：`{ imported_tables: Record<string, number>, credential_imported: boolean, source_dir: string }`
    - 同步更新 `tests/wb/rpc_baseline.txt` 与 `tests/wb/test_sidecar_pipe.py` 双向断言基线为 **`147`**。
  - **执行语义**：仅当新家 `wb.db` 为空（无项目记录）且探测到 `~/.bili-scribe/bili-scribe.db` 存在、且 `workbench.json` 中 `legacy_import.completed` 不为 `true` 时，向导触发后执行：
    1. **分层表复制**：使用 SQLite 只读 URI（`file:<legacy_db_path>?mode=ro`）`ATTACH` 旧库，事务性只读拷贝全部 `wb_*` 表（完整保留原 ID、媒体路径与总结版本史；**不搬运** `bili-scribe` 自有的 `task`、`publish` 历史表）；
    2. **可选凭据迁移**：若 `include_credential === true`，只读拷贝旧库 `credential` 行并原子复制 `key.bin` 至 `~/.video-workbench/key.bin`（权限 `0600`），Fernet 密文免解密直接可用；
    3. **只读零锁承诺**：全程对 `~/.bili-scribe/` 零写入、不抢写锁；导入完成后在 `workbench.json` 写入 `legacy_import: { completed: true, imported_at, source_dir }`，后续不再重复弹窗。

### 2.3 改造范围、爆炸半径与门禁脚本切分（3A 拍板 + `prepareSmokeConfig` 实查补漏）

- **测试基线更新（`tests/wb/` 35 文件）**：
  - 业务测试夹具（含 `conftest.py`）统一切换至单文件 `workbench.json`；
  - 原双文件投影专测（`test_config_home_split.py`、`test_config_shared.py`、`test_config_migration_notice.py`）改写为「单文件 JSON + `schema_version` 迁移 + 旧 yaml 只读导入 + 旧库 `wb_*` 分层只读导入」回归套件。
- **`desktop/electron/main.ts:prepareSmokeConfig()` 必改（关键防盲区）**：
  - 实查确认当前 `prepareSmokeConfig()` 生成临时 `config.yaml`，且 `smoke-runner.ts:smokeConfigIsolated` 严格断言 `info.config_path === smokeConfigPath`。Phase 0 须将 `prepareSmokeConfig()` 改为生成临时 `workbench.json`（内部库路径同步切为 `wb.db`），确保 `npm run smoke` 与打包态 `--package-probe` 原生验证单文件 JSON 路径，而不是走旧 yaml 兼容分支。
- **现役打包验收脚本更新**：
  - 同步更新 `scripts/accept_desktop_package.py` 与 `scripts/accept_frozen_package.py` 的真实配置 sha256 守卫集（移除对 `.video-workbench/config.yaml` 必定存在的旧假设，重点校验 `.video-workbench/workbench.json` 与隔离配置未污染真实目录）。
- **历史 E2E 脚本归档边界（`3A` 拍板）**：
  - `desktop/e2e/m2..m6/run.mjs` 与 `desktop/e2e/m2/make-config-before-after.cjs` 归档为历史里程碑证据，**不在 Phase 0 批量改写**；Phase 0 的桌面验收由 `npm run smoke`、`scripts/accept_desktop_package.py` 与新增 Phase 0 专项单文件验收测试承担。
- **UI 文案去 `bili-scribe` 化**：除「从旧目录导入」与「设置 → 关于 / 开源致谢」保留历史溯源外，全部界面交互文案与默认路径提示彻底以独立产品 VideoWorkbench 呈现。

---

## D3｜NLE 通道注册表与元数据契约升级（Q3 = A · 前端已落地，阶段 0 改后端并对齐 Phase 1）

### 3.1 前端现状与后端 `nle.info` Additive 载荷

`desktop/shared/ipc-contract.ts`（`NleChannelInfo`、`nle.info.default_channel?`）与 `desktop/src/panels/NleDeliveryPanel.tsx` 已在 M6 按预埋 5 落地。Phase 0 只需升级后端 `video_workbench/core/nle.py` 与 `video_workbench/app/service.py:nle_info()`，且能力字段**直接与 [decisions-oss-roadmap-phase1.md](decisions-oss-roadmap-phase1.md) 保持一致**（避免 Phase 1 二次改表）：

- **顶层新增**：`default_channel: "otio"`（Phase 1 上线 `fcpxml` 后再升为 `"fcpxml"`）。
- **通道顺序固定**：`channels` 数组返回顺序调整为 **`otio → bundle → jianying`**（取代原 `jianying → otio → bundle`）。
- **三通道能力真值表（对齐 Phase 1）**：

| `key` | `tier` | `compat_status` | `compat_code` | `timeline` | `subtitle_track` | `multi_clip` | `copy_media` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `otio` | `"recommended"` | `"verified"` | `""` | `true` | `false` | `true` | `false` |
| `bundle` | `"fallback"` | `"verified"` | `""` | `false` | `false` | `false` | `true` |
| `jianying` | `"legacy"` | `"version_limited"` | `"nle.jianying.v5_limit"` | `true` | `true` | `false` | `false` |

- 每条通道同步保留既有 `key` / `label` / `note` / `ready`，并补充 `note_code`、`note_params`（如 `nle.otio.detected` 等）。

### 3.2 `clip_deliver` 默认参数与基线守旧

- **后端守旧兼容（Q3 = A）**：`service.py:clip_deliver` 的 Python 默认参数 `channel: str = "jianying"` 保持不变，守住既有 `146`（阶段 0 后 `147`）条 RPC 与旧测试用例语义；Electron 前端与 CLI 默认读取 `nle.info.default_channel`（`"otio"`）并显式传入 `channel` 参数。

---

## D4｜跨平台接口隔离护栏（Q4 = 是 + 2A 拍板）

阶段 0 **不实现** macOS 打包与运行适配，且确认已有护栏落地边界如下：

1. **主进程平台适配器边界（2A 拍板）**：`M3–M6` 新增 OS 能力已统一收口在 `desktop/electron/platform/{bounds.ts, fs-actions.ts, index.ts}`；M0/M2 已验收稳定的 `desktop/electron/job-object.ts`、`sidecar-client.ts`、`titlebar-theme.ts` **在 Phase 0 保持原位不动**（零回归风险，留待 Phase 5 真启动 macOS 移植时再抽离适配器）。Phase 0 及后续新增 OS 专属实现继续严守 `desktop/electron/platform/` 单出口。
2. **渲染层路径零反斜杠硬编码**：`desktop/shared/path-utils.ts` 已落地，继续保持 `desktop/src/**` 禁手拼 `\` 分隔符或盘符正则。

---

## D5｜阶段 0 验收门禁（Definition of Done）

实施阶段 0 并交付进入 `Phase 1` 前，必须满足以下全部可机检门禁：

1. **类型、静态与预埋扫描**：
   - `desktop/` 下 `npm run typecheck`（`tsc -p tsconfig.json --noEmit`）0 报错；
   - `desktop/e2e/m6/scan_preburial.py --root desktop` 返回 `PREBURIAL_VIOLATIONS=0 PASS`，且上述 9 个 M1/M2/UI 基础生产文件中裸中文已迁入 `zh-CN.ts`；
   - `ruff check .` 与 `ruff format --check --diff .` 通过；
   - `scripts/check_colors.py --root desktop/src` 返回 0。
2. **全量后端回归**：
   - `pytest tests/wb -q` 全绿（含单文件 `workbench.json`、`schema_version` 迁移、旧 `config.yaml` 只读导入、`app.legacy_import.run` 分层只读导入、`nle.info` 新增元数据、`clip_deliver` 向后兼容及 `rpc_baseline.txt` = `147` 双向断言）。
3. **单文件冒烟与双轨打包验收**：
   - `desktop/` 下 `npm run smoke` 全绿且 `smokeConfigIsolated === true`（确认 `prepareSmokeConfig()` 已使用 `workbench.json`）；
   - `scripts/accept_desktop_package.py` 全绿且真实配置文件 sha256 前后一致。
4. **纯净环境冷启动断言**：
   - 在空 `HOME` / `USERPROFILE` 夹具中冷启动并走完初始化，断言：
     - `~/.bili-scribe/` 目录**未创建**；
     - `~/.video-workbench/config.yaml` **未创建**；
     - 配置、数据库与凭据唯一落盘在 `~/.video-workbench/workbench.json`、`wb.db`、`key.bin`。
5. **不可变资产零改动**：
   - `git diff` 确认 `bili_scribe/**` 与 6 份 `video_workbench/resources/prompts/*.txt`（以及 vendored 锁定文件）字节哈希零变动。
