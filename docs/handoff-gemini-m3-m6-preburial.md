# Gemini 施工交接规范：Electron 换壳期间（M3–M6）代码预埋指南

> **执行对象**：负责推进 [Desktop Pro Redesign 施工任务书](plan-desktop-pro-redesign.md) **M3–M6** 里程碑的 Gemini / 实现代理  
> **生效前提**：**务必等当前工作区 `M2` 验收并提交、`git status` 干净后**，自 **`M3`** 开工时起按本规范执行；严禁将本预埋混入未验收的 `M2` 提交。  
> **上游权威依据**：[decisions-oss-roadmap-phase0.md](decisions-oss-roadmap-phase0.md) · [decisions-desktop-pro-redesign.md](decisions-desktop-pro-redesign.md) · [plan-desktop-pro-redesign.md](plan-desktop-pro-redesign.md) · [AGENTS.md](../AGENTS.md)

---

## 核心原则

换壳期间（`M3–M6`）只做**「前端结构与外壳边界的零返工预埋」**，绝不提前在换壳分支里动后端去耦合重活（留给 `M6` 完成后的 **Phase 0** 专项执行）。这样既不破坏 `M0–M6` 既有测试与打包门禁，又能保证后续做 Phase 1–3 时无需从几千行 TSX 里逐行扣代码或拆墙。

---

## 一、严格禁区：M3–M6 换壳期间「绝对不要做」的 4 件事

1. **禁止提前废除 `config.yaml` 或重构 `video_workbench/config.py`**：
   - 不要在 M3–M6 取消 `bili_scribe.config` 继承或停止写入 `config.yaml`。原因：现仓有 35 个 `tests/wb/*.py` 测试文件及 `scripts/accept_frozen_package.py` 依赖当前配置契约，提前改会打断 M3–M6 主线验收；该项统一留到 Phase 0。
2. **禁止在 M3–M6 改动数据库或凭据路径**：
   - 不要改动 `video_workbench/infra/db.py`、`wb.db` 初始化或 `key.bin` 迁移逻辑，继续严守 `plan-desktop-pro-redesign.md` 的 Scope Fence。
3. **禁止在 M3–M6 改动 `video_workbench/core/nle.py` 或 `clip_deliver` 默认参数**：
   - 不要改 `nle.py` 既有的通道列表与 `service.py:clip_deliver(channel="jianying")` 后端默认值（NLE 通道增删与默认通道切换走前端数据驱动 + Phase 0/1 后端升级）。
4. **严守仓库不可变红线**：
   - 严禁修改 `bili_scribe/**`、6 份字节锁定提示词 `video_workbench/resources/prompts/*.txt`、vendored 锁定文件（`core/summary/{roles,summarizer}.py`、`infra/notecache.py`）与 `video_workbench/web/**`。
   - 严禁破坏 `desktop/shared/ipc-contract.ts` 既有签名；确需新增 IPC 字段时，必须严格采用 **additive 可选增量** 并在 `docs/decisions-desktop-pro-redesign.md` 追加记录。
   - 严守零 TCP 端口监听、CSP `connect-src 'none'` 与 `scripts/check_colors.py` 零硬编码色值。

---

## 二、M3–M6 必须预埋的 5 项代码契约

### 预埋 1（M3 开工前落）｜零依赖强类型 i18n 骨架

- **落点文件**：
  - `desktop/src/i18n/zh-CN.ts`（阶段 0/换壳期唯一字典真源）
  - `desktop/src/i18n/index.ts`（`t()` 与 `useT()` 封装）
- **技术约束**：
  - **不引入** `i18next`、`react-i18next` 等第三方库。
  - `desktop/tsconfig.json` 已开启 `"strict": true` 与 `"@/*": ["src/*"]` 路径别名（`include` 覆盖 `src` 与 `shared`），直接复用 `@/i18n`。
  - 键名采用 **2–3 段小写点分**（`<scope>.<module>.<item>`，例如 `stage.clip.title`、`nle.otio.detected`、`err.DISK_FULL`）；变量插值统一使用 `{name}` 占位符。
- **推荐实现骨架**：

```ts
// desktop/src/i18n/zh-CN.ts
export const zhCN = {
  "stage.capture.title": "新建采集",
  "stage.library.title": "素材库",
  "stage.subtitle.title": "字幕台",
  "stage.summary.title": "总结台",
  "stage.clip.title": "切片台",
  "stage.merge.title": "合并导出",
  "stage.publish.title": "发布",

  "nle.otio.label": "达芬奇 OTIO",
  "nle.bundle.label": "通用降级包",
  "nle.jianying.label": "剪映草稿",
  "nle.jianying.v5_limit": "仅支持剪映 5.9.x 或 CapCut 国际版；大陆版 6.0+ 草稿已加密，优先推荐使用达芬奇 OTIO 或降级包。",

  "err.UNKNOWN": "操作失败：{message}",
  "err.DISK_FULL": "目标磁盘空间不足，请清理空间或更换输出目录",
} as const;

export type I18nKey = keyof typeof zhCN;
```

```ts
// desktop/src/i18n/index.ts
import { zhCN, type I18nKey } from "./zh-CN";

export type { I18nKey };
export type LocaleCode = "zh-CN" | "en-US";
export type I18nVars = Record<string, string | number>;

// M3–M6 仅维护 zh-CN；Phase 3 新增 en-US.ts 时声明为 Record<I18nKey, string>，
// 由 tsc --noEmit 在编译期直接拦死漏翻与键名拼写错误。
const DICTS: Record<LocaleCode, Record<I18nKey, string>> = {
  "zh-CN": zhCN,
  "en-US": zhCN, // Phase 3 替换为真实 enUS 字典
};

let currentLocale: LocaleCode = "zh-CN";

export function setLocale(locale: LocaleCode): void {
  currentLocale = locale;
}

export function getLocale(): LocaleCode {
  return currentLocale;
}

export function hasI18nKey(key: string): key is I18nKey {
  return Object.prototype.hasOwnProperty.call(zhCN, key);
}

export function t(key: I18nKey, vars?: I18nVars): string {
  const template = DICTS[currentLocale][key] ?? zhCN[key];
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : `{${name}}`,
  );
}

export function useT(): typeof t {
  return t;
}
```

- **强制施工纪律**：自 `M3` 起，**所有新写的 TSX 页面、导航栏、右键菜单、命令面板、快捷键名称、状态标签、设置项与弹窗提示，一律通过 `t("...")` 输出**，禁止在组件 JSX 中裸写中文文案。

---

### 预埋 2（M3 开工前落）｜RPC 错误语义码解析器

- **落点文件**：`desktop/src/i18n/error-message.ts`
- **设计目的**：后端目前大多数 `WBError` 只吐 `code` + 中文 `message`。提前把前端消费层收口到统一函数，等 Phase 0/3 后端 additive 补齐 `msg_code` + `msg_params` 时，前端零改动自动切换多语言。
- **推荐实现骨架**：

```ts
// desktop/src/i18n/error-message.ts
import { hasI18nKey, t, type I18nVars } from "./index";

export interface RpcErrorLike {
  code?: string;
  message?: string;
  msg_code?: string;
  msg_params?: Record<string, string | number | boolean | null>;
}

function toVars(raw?: Record<string, string | number | boolean | null>): I18nVars | undefined {
  if (!raw) return undefined;
  const out: I18nVars = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== null && v !== undefined) {
      out[k] = typeof v === "boolean" ? String(v) : v;
    }
  }
  return out;
}

/**
 * 查找优先级：msg_code → err.${code} → 后端原文 message。
 */
export function resolveRpcError(err: RpcErrorLike | null | undefined): string {
  if (!err) return t("err.UNKNOWN", { message: "" });
  const vars = toVars(err.msg_params);
  if (err.msg_code && hasI18nKey(err.msg_code)) {
    return t(err.msg_code, vars);
  }
  if (err.code) {
    const codeKey = `err.${err.code}`;
    if (hasI18nKey(codeKey)) {
      return t(codeKey, vars);
    }
  }
  return err.message || t("err.UNKNOWN", { message: err.code || "" });
}
```

- **使用要求**：所有 Toast、错误横幅、导出队列失败原因、连接测试失败提示，一律经 `resolveRpcError(err)` 展示，不要直接拼 `err.message`。

---

### 预埋 3（M3 / M4 前落）｜渲染层跨平台路径工具

- **落点文件**：`desktop/shared/path-utils.ts`（已被 `desktop/tsconfig.json` 的 `include: ["src", "shared"]` 覆盖）
- **必须导出的纯函数**：
  - `pathBasename(input: string): string`
  - `pathDirname(input: string): string`
  - `pathExtname(input: string): string`
  - `truncatePathMiddle(input: string, maxLen?: number): string`
  - `normalizeDisplayPath(input: string): string`
- **实现要求**：
  - 同时识别 `/` 与 `\`（支持 UNC 路径 `\\server\share` 与 POSIX `/Users/...`），不依赖 Node `path` 模块以便浏览器沙箱渲染端安全调用。
- **强制施工纪律**：`desktop/src/**` 中处理拖拽文件（M4）、素材路径展示（M3/M6）、导出目录裁剪（M5/M6）时，**禁止手写 `.split("\\")`、手拼 `dir + "\\" + name` 或硬编码 `/^[A-Za-z]:\\/`**，一律调用 `desktop/shared/path-utils.ts`。

---

### 预埋 4（M3–M6 新增 OS 能力时遵守）｜Electron 主进程平台适配边界

- **目录落点**：`desktop/electron/platform/`
- **边界规则**：
  - **不动旧文件**：`M0–M2` 已稳定的 `desktop/electron/job-object.ts`、`titlebar-theme.ts`、`sidecar-client.ts`、`clean-feed.ts`、`power-save.ts` 暂不搬迁，避免无意义改写已验收代码。
  - **新能力一律走适配器**：`M3–M6` 新增的所有 OS 专属交互，例如：
    - `M3` 断屏/多屏窗口坐标安全回笼；
    - `M4` 资源管理器定位（`showItemInFolder`）、系统默认播放器打开（`openPath`）、文件拖拽本地路径提取封装；
    - `M5/M6` 长路径兼容处理、磁盘空间探测补充等；
    一律封装在 `desktop/electron/platform/` 下并导出**平台无关语义接口**（如 `revealInFileManager(absPath)`、`openWithSystemDefault(absPath)`、`clampBoundsToWorkArea(bounds)`）。
  - **禁止散落**：不要在 React 渲染层或业务逻辑里直接散写 `process.platform === "win32"` 分支。

---

### 预埋 5（M6 迁移业务页时一步到位）｜UI 去 `bili-scribe` 化 & 数据驱动 NLE 交付面板

1. **界面与文案去 `bili-scribe` 化**：
   - 新建采集、素材库、引导向导、设置页（含存储目录提示、B 站登录状态提示）全部以独立产品 **`VideoWorkbench`** 口径表达，**不要**在 UI 文案里写「复用 bili-scribe 数据库 / 共享 `~/.bili-scribe/config.yaml`」。
   - **唯一保留位置**：「设置 → 关于」卡片按 `decisions-desktop-pro-redesign.md` D2 展示 `MiSans` 字体许可声明，以及保留简洁的上游 `bili-scribe` 开源溯源致谢位。
2. **NLE 交付面板数据驱动（兼容 Phase 0/1 后端增量）**：
   - 前端切片台交付组件读取 `nle.info` 时，按如下可选增量字段做**前向兼容解析**（这些字段当前后端尚未下发，Phase 0/1 会 additive 补齐）：
     - 顶层可选：`default_channel?: string`
     - 单通道可选：`tier?: "recommended" | "fallback" | "legacy"`、`compat_status?: "verified" | "version_limited" | "experimental"`、`compat_code?: string`、`note_code?: string`、`note_params?: Record<string, string | number>`、`capabilities?: { timeline: boolean; subtitle_track: boolean; multi_clip: boolean; copy_media: boolean }`
   - **当后端尚未返回上述扩展字段时的 M6 前端默认行为**：
     - 展示排序强制按 **`otio → bundle → jianying`**（不要按后端当前原始顺序把 `jianying` 放第一）；
     - 初始默认选中 **`default_channel ?? "otio"`**；
     - 当 `compat_status === "version_limited"` **或**（旧后端兼容兜底）`channel.key === "jianying"` 时，在通道卡片/选中区渲染醒目的兼容提示槽位（使用 `tokens.css` 语义变量 `--ember` / `--line`，严禁硬编码颜色），文案读取 `t(compat_code ?? "nle.jianying.v5_limit")`；
     - 点击导出/交付调用 `clip.deliver` 时，**显式传入当前选中通道 `channel`**（不要依赖后端默认值）。
   - 这样 M6 做完后，Phase 0 改后端 `nle.info`、Phase 1 新增 `fcpxml` / `premiere_xml` 时，前端交付页无需改布局即可直接生效。

---

## 三、按里程碑接入对照表（M3–M6）

| 里程碑 | 本里程碑开/收工时必须落地的预埋动作 | 注意事项 |
|---|---|---|
| **`M3`（Dockview & 7 阶段框架）** | ① 建好 `desktop/src/i18n/{zh-CN.ts,index.ts,error-message.ts}` 与 `desktop/shared/path-utils.ts`；<br>② 7 阶段顶栏、Dockview 面板标题、3 大浮窗与布局预设名全部走 `t(...)`；<br>③ 断屏坐标回笼逻辑放入 `desktop/electron/platform/` | 顺手把 `M1/M2` 顶栏或面板组件中新增到 M3 的文案也切到 `t(...)` |
| **`M4`（键鼠生态 & 拖拽 & 命令面板）** | ① 3 套快捷键动作中文名、右键菜单项、命令面板条目全部走 `t(...)`；<br>② 资源管理器定位 / 默认播放器打开封装入 `desktop/electron/platform/`；<br>③ 拖拽路径显示与折叠全部走 `path-utils.ts` | 保持 Keymap 配置文件 schema 与 `plan-desktop-pro-redesign.md` 一致 |
| **`M5`（专业时间轴 & 恢复 & 导出队列）** | ① 时间轴/历史栈/恢复弹窗/导出队列错误码走 `t(...)` + `resolveRpcError(...)`；<br>② 输出路径展示走 `path-utils.ts` | 错误归因（`HWENC_*` / `DISK_FULL`）键名与 `err.<CODE>` 对齐 |
| **`M6`（7 大业务页迁移 & 双轨打包）** | ① 全量业务页 & 设置页文案走 `t(...)`，彻底清除界面上 `bili-scribe` 配置/库说明；<br>② 切片台交付面板实现**预埋 5** 的 `otio` 优先排序、剪映版本提示槽位与显式 `channel` 传参；<br>③ 「设置 → 关于」落齐 `MiSans` 声明与致谢 | 禁止在此阶段顺手改 `config.py` / `db.py` / `nle.py` |

---

## 四、每次里程碑交差必跑的机械检查单

在 `M3`–`M6` 任一里程碑提交审查前，除 `plan-desktop-pro-redesign.md` 原有门禁外，必须附带以下 4 项检查结果原文：

1. **TypeScript 类型门禁**（`desktop/` 下）：
   ```powershell
   npm run typecheck
   ```
   （要求 0 error，保证所有 `t("...")` 键名受 `I18nKey` 校验）
2. **颜色零硬编码门禁**（仓库根下）：
   ```powershell
   C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe scripts/check_colors.py --root desktop/src
   ```
   （要求返回 0）
3. **跨平台路径与裸文案自检**（检查 `desktop/src/`）：
   - 确认 `desktop/src/` 中无 `.split("\\")`、`+ "\\"` 或盘符硬编码正则；
   - 确认新增 `.tsx` 组件中无绕过 `t(...)` 的大段裸写中文界面文本，且无新增「共用 `bili-scribe` 数据库/配置」文案。
4. **禁区零越界核查**：
   ```powershell
   git status --porcelain -- bili_scribe video_workbench/resources/prompts video_workbench/config.py video_workbench/infra/db.py video_workbench/core/nle.py
   ```
   （要求以上路径在 M3–M6 期间均无未授权改动；注意若 `M3` 需新增 `desktopPrefs` 等字段，仍遵守 `ipc-contract.ts` 仅允许 additive 扩展并记录于 `decisions-desktop-pro-redesign.md`）
