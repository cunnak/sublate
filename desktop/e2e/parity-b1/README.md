# parity-b1 —— Sublate Parity 批次 1 纯逻辑与契约判据

> 覆盖 #2 新建采集（`task_mode` 全链路）、#19 默认画质与下载批次重试、#17 任务中心
> （事件驱动 + 父子流水线折叠 + 真 Demo）。**零后端改动**，只做 `desktop/` 渲染层
> 与纯类型契约。

## 跑法

```powershell
cd desktop
node e2e/parity-b1/unit-checks.mjs
```

退出码：`0` 全绿 / `1` 有红 / `2` 环境或模块加载失败。
证据落 `e2e/parity-b1/evidence/unit-checks.json`（含每条判据的 pass 与 detail）。

## 被判的三个文件

| 文件 | 职责 |
|---|---|
| `desktop/shared/ipc-contract.ts` | 8 条 `task_mode.*` / `download.retry_failed` RPC 类型 + 4 条事件 + `job.retry` 联合返回 |
| `desktop/src/pages/capture-logic.ts` | 画质归一、步骤增删排序、参数选项、片段标签、合并预检、待合并聚焦 slot |
| `desktop/src/panels/jobs-logic.ts` | 折叠去重、Tab 过滤、事件合并保护、状态徽章、流水线分组 |

三个文件都是**纯逻辑/纯类型**：无 React、无 RPC、无 `window`/`document`。
判据第 13 条会机械核对这一点（剥注释后扫代码行）。

## 判据分组

| 组 | 条数 | 守什么 |
|---|---|---|
| 1-capture-quality | 19 | `normalizeQuality` 五档 + `best`/`360p` 历史别名 + 未知回落 |
| 2-capture-steps | 36 | `canMoveStep` 依赖挡住相邻交换；`addStep` 置顶与递归补前置；`removeStep` 级联 |
| 3-capture-params | 32 | `kind=role` 用 roles 现填；`allow_no_words` 三态；`segmentLabel` 三键兜底 |
| 4-capture-preflight | 15 | 缺失/损坏/`quick` 不一致阻断；`auto` 降级；估算取值 |
| 5-capture-focus | 15 | 待合并聚焦 slot 写一次读一次即清空（不依赖 window） |
| 6-capture-retry | 11 | `failedItemsOf` / `backendReady` |
| 7-jobs-fold | 26 | 双通道折叠（`child_job_ids` + `payload.pipeline_id`）；单集批次隐藏 |
| 8-jobs-tabs | 20 | `all` 折叠、8 个单项 Tab 平铺、`pipeline.run` 不落任何一格 |
| 9-jobs-events | 20 | `MERGE_KEEP` 八键不被扁平心跳抹成 `undefined` |
| 10-jobs-badge | 23 | 8 态含 `waiting_merge`（橙）与 `failed && partial_ok`（橙）；步骤 7 态 |
| 11-jobs-groups | 33 | 按 `result.groups` 分组、单组省组头、步骤动作/父卡动作 |
| 12-contract | — | 8 RPC + 4 事件 + 10 接口 + `job.retry` 联合 + 传输层不变量零改动 |
| 13-static | — | 三个文件非注释代码行零裸中文、零硬编码颜色、无 React/RPC/DOM |

## 与后端/旧版**有意不同**的地方

1. **`addStep` 先把 `merge.run` 规整到首位，再算锚点**。后端 `task_mode.ensure_prerequisites`
   与旧版 `newtask.js:addModule` 都用**整张列表**判「前置是否已存在」，但
   `validate_steps` 在 `merge.run` 处会把已完成的集合重置成 `{"merge.run"}`——
   合并之前那次转录对新视频不算数。于是 `[transcribe, merge.run]` 上加
   `summary.run` 时两边都判「transcribe 已在」而不补，产出
   `[transcribe, merge.run, summary.run]`，随后自己校验失败。

   **首版实现（已推翻）**想靠「只从锚点往后数 present」绕开，产出
   `[transcribe, merge.run, transcribe, summary.run]` —— 这个形状后端同样拒收，
   只是错误从「前置不满足」变成「模块「语音转录」不能重复」。当时单测把这个
   非法形状写成了期望值，于是 17/17 全绿而保存必失败（后端 `validate_steps`
   现跑读数，见下方「结构性判据」）。

   现在的做法：输入先去重 → 把已存在的 `merge.run` 提到首位 → 锚点恒为 1 →
   `present` 只数合并之后那一段 → 缺的前置插在锚点后。`[transcribe, merge.run]`
   加 `summary.run` 得 `[merge.run, transcribe, summary.run]`，后端 `validate_steps`
   实测 OK，且与内置模式 `merge_full` 的真实顺序一致。

2. **`resolveParamOptions` 不写中文**。旧版 `newtask.js` 在页面里硬写
   「跟随设置」「按字数估算」这类标签；本模块只给 `labelKey`，文案归 i18n 字典。
   需要补的四档词条名由 `CAPTURE_LOGIC_I18N_KEYS` 导出，避免「谁记得住有哪几个 key」。

## 结构性判据（防「测试全绿但后端拒收」复发）

`unit-checks.mjs` 里的 `mirrorValidateSteps` 复刻后端 `validate_steps` 的三条硬规则
（模块不得重复 / `requires` 必须已在 done / 遇 `merge.run` 重置 done），并对
`addStep` 的**每一条**产出断言通过。它盯的是「产出的形状后端收不收」，不是
「产出等不等于我上次的产出」，所以同类退化会当场红。

牙齿实测（同一份判据、三种输入）：

```
RED     旧版 T1 产出 :: 模块「transcribe」不能重复
RED     后端 ensure_prerequisites 产出 :: 「summary.run」需要先执行「transcribe」
GREEN   修复后产出
```

## 不在这批判据里的事

- 真 Electron 窗口的点击链路（归 `npm run smoke` 与 `e2e/phase2/**`）；
- `task_mode.*` 的端到端落盘（归后续真窗验收卡）；
- 界面文案与配色（归 `ui-pages`，本批只出语义键 `tone` / `labelKey`）。
