# 总结页发布卡「本地视频绑定 B站视频号集成输入栏」· 执行计划书（交 DeepSeek 智能体团队执行）

> 版本：v1.0（2026-11-23 · 智能体团队协作版）
> 执行者：DeepSeek（由主控代理 `lead` 统筹，开启智能体团队协作 / 子代理分派模式执行；无前序对话上下文亦可直接按本文逐阶段派工执行）
> 执行顺位约束：**本计划书是第四个任务，排在前三个任务——①「字幕样式界面重塑」（`docs/plan-subtitle-style-ui.md`）、②「任务列表优化」（`docs/plan-task-list.md`）、③「新建任务自定义处理模式」（`docs/plan-newtask-modes.md`）——全部执行完毕并 commit 入库之后执行**。
> 权威决策依据：`docs/decisions-publish-video-input.md`（D0–D5，已全部逐项确认）
> 协作方法论依据：`subagent-driven-development` + `AGENTS.md`（第六、七节多成员协作纪律）
> 界面规范依据：`DESIGN.md`（纯 token、单层平铺、无图标/emoji、双皮肤、`de-slop` 减法清单）

---

## 一、目标、架构与改动边界

### 1.1 目标
将总结模块（`#/summary` 与 `#/light`）下方发布卡（`video_workbench/web/js/pages/publish.js`）中，针对本地导入/无原生视频号项目的**「BV 号 (`#pb-bvid`) + AV 号 (`#pb-aid`)」双填写栏**，改造为与轻量总结模式一致的**单个集成输入栏**（D1–D5）：

1. **单框集成输入 + 「解析」按钮/回车即时核验回显 + 「保存草稿」直存双通（D1、D3）**：
   - 将原有的两个输入框合并为一个集成栏：`input#pb-video-input`（占位符：`BV / av 号或 B站视频链接，回车解析`）+ 右侧 `button#pb-video-probe`（文案：`解析` / `解析中…`）+ 下方状态与回显行 `div#pb-video-meta`。
   - 用户输入后按回车或点「解析」，调用只读 RPC `publish.resolve_video`（**不写数据库**），立即在下方回显目标线上视频信息：`已识别：BV1xx411c7mD · av778899 · 《线上视频标题》 · UP xxx`，并将输入框文本归一为标准 `BV` 号，方便用户在不可撤销的发布动作前确认没有绑错视频。
   - **不自动覆盖笔记草稿标题**：解析出的线上视频标题仅在 `#pb-video-meta` 回显核对，绝不覆盖下方「标题 (`#pb-title`)」输入框里用户已有的笔记标题。
   - **不强制先点「解析」**：用户把 BV 号、av 号或视频链接粘贴进输入框后直接点击「保存草稿」，后端 `publish.note` 同样自动解析出 `bvid` 与 `aid` 并落库绑定。
2. **4 类输入格式全支持 + 非普通稿件（番剧/非法字符）前置拦截（D2）**：
   - 支持：① 标准 `BV` 号（如 `BV1xx411c7mD` / `bv1xx411c7mD`，大小写不敏感）；② `av` 号（如 `av123456` / `AV123456`）及纯数字 `aid`（如 `123456`，须 `> 0`）；③ B站普通视频完整链接 / 分 P 链接 / 移动端链接（如 `https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=...`、`https://www.bilibili.com/video/av123456`、`https://m.bilibili.com/video/BV...`）；④ `b23.tv` 短链及带标题的分享口令文本（如手机端复制的 `【视频标题】 https://b23.tv/xxxxxx` 或 `【视频标题】 https://www.bilibili.com/video/BV...`）。
   - 拦截：若输入为番剧/影视链接（`ep` / `ss` / `md`）或无法识别的字符串，在本地格式预检阶段直接抛 `WBError("VALIDATION", ...)` 拦截，不写数据库。
3. **双字段同步落库（`publish_bvid` + `publish_aid`）与未保存脏值门禁 `videoDirty`（D4）**：
   - 修复旧代码只填 `BV` 号保存草稿时 `wb_project.publish_aid` 留 `None` 的不对称问题：只要解析器能查到该视频的 `bvid` 和 `aid`，保存草稿时**同时将 `publish_bvid` 和 `publish_aid` 写入 `wb_project` 与 `wb_publish_note`**（若离线/测试桩未配 resolver 但输入本身是合法 `BV` 号，则保底写入 `publish_bvid`）。
   - 已绑定后输入框统一回显标准 `BV` 号（若仅有 `aid` 则回显 `av{aid}`）；当用户改动了输入框内容（或点「解析」换了另一个视频）但尚未点「保存草稿」时，`videoDirty()` 为 `true`，禁用「发布笔记」按钮并提示 `"视频号改过还没保存：先点「保存草稿」"`。
4. **后端 RPC 向后兼容与前端/UI 测试同步升级（D5）**：
   - 后端 `publish.note` 新增统一参数 `video: str = ""`，同时保留 `bvid: str = ""` 与 `aid: str = ""` 兼容入口，保证 `tests/wb/test_publish_local_video.py` 原有 8 条单测 100% 不破并扩展新单测；
   - 同步更新 `tests/wb/test_publish_local_video_ui.py`、`tests/wb/frontend_test.js` 与 `scripts/shoot_wb.py`。

### 1.2 改动范围围栏（Scope Fence）与子代理所有权映射

**允许改动清单（每个文件有且仅有 1 个写入责任人，严禁跨界写）**：

| 文件 | 动作 | 唯一写入所有者（Owner） | 职责 |
|---|---|---|---|
| `video_workbench/core/resolver.py` | 修改 | 子代理 `backend-publish-video-implementer` | 增强 `b23.tv` 短链提取：支持从带标题的分享口令文本（如 `【标题】 https://b23.tv/xxx`）中提取短链 URL 展开 |
| `video_workbench/app/service.py` | 修改 | 子代理 `backend-publish-video-implementer` | ① 新增 `PublishResolveVideoParams` 与 `publish.resolve_video` 只读核验 RPC；② `PublishNoteParams` / `publish_note` 新增 `video: str = ""` 并兼容 `bvid`/`aid`；③ 升级 `_bind_publish_video` 支持 4 类输入、拦截番剧/非法输入、同步落齐 `publish_bvid` 与 `publish_aid` |
| `tests/wb/test_publish_local_video.py` | 修改 | 子代理 `backend-publish-video-implementer` | 保留原有 8 条单测全绿，新增 `publish.resolve_video` 与 `publish.note(video=...)` 对视频链接、短链、分享口令、纯数字 aid、番剧拦截及 `publish_bvid`+`publish_aid` 双落库的单元测试 |
| `video_workbench/web/js/pages/publish.js` | 修改 | 子代理 `frontend-publish-video-implementer` | 将 `videoField()` 双框改造为单个集成栏（`#pb-video-input` + `#pb-video-probe` + `#pb-video-meta`），实现 `probeVideo()`、`syncVideo()` 归一与 `videoDirty()` 门禁 |
| `video_workbench/web/js/mock.js` | 修改 | 子代理 `frontend-publish-video-implementer` | 新增 `publish.resolve_video` mock 分支，升级 `publish.note` mock 分支支持 `p.video`（解析 BV/av/纯数字/链接/短链/分享口令，拦截 `ep/ss/md` 与非法串） |
| `video_workbench/web/css/publish.css` | 修改 | 子代理 `frontend-publish-video-implementer` | 将 `.pb-video` 双列网格升级为 `.pb-video-bar` 集成单行栏与 `.pb-video-meta` 状态回显样式（100% 纯 token） |
| `tests/wb/test_publish_local_video_ui.py` | 修改 | 子代理 `parity-test-implementer` | 适配集成栏 `#pb-video-input`、`#pb-video-probe`、`#pb-video-meta`，验证真后端 + 真 Chromium 下输入视频链接/BV/av 解析回显与保存草稿解封门禁全流程 |
| `tests/wb/frontend_test.js` | 修改 | 子代理 `parity-test-implementer` | 新增总结页发布卡集成栏解析回显（不覆盖笔记标题）、视频链接/av/BV 直存、`videoDirty` 未保存阻断发布、非法/番剧链接报错的契约测试 |
| `scripts/shoot_wb.py` | 修改 | 子代理 `parity-test-implementer` | 新增总结页发布卡「本地项目集成栏解析回显态」在 1440×900 / 1100×720 × `ark` / `exhibition` 下的截图场景 |
| `video_workbench/__init__.py` | 阶段 4 抬版本 | 主控 `lead` | 仅在阶段 3 获用户验收确认后，将当前版本号 patch + 1 |

**严禁改动清单（所有智能体共守的硬红线）**：
- `video_workbench/infra/db.py` 与 `video_workbench/infra/repo.py`（**零数据库 schema 迁移**：复用现有 `wb_project.publish_bvid / publish_aid` 与 `wb_publish_note.bvid / aid`）。
- `video_workbench/web/js/pages/summary.js`（总结页与轻量总结页本体逻辑不改动；发布卡通过 `WB.pages.publish.mount` 挂载）。
- `video_workbench/web/css/tokens.css`（严禁新增颜色变量，严禁在 `publish.css` 中写 `#RRGGBB` / `rgb()` / `rgba()`）。
- `bili_scribe/` 与全部字节锁定路径（`resources/prompts/*.txt`、`core/summary/roles.py`、`core/summary/summarizer.py`、`infra/notecache.py`）。

### 1.3 必须遵守的既有测试兼容性契约
1. **与 `tests/wb/test_publish_local_video.py` 既有 8 条用例的兼容契约**：
   - 原有 8 条用例通过 `{"project_id": ..., "bvid": "..."}` 或 `{"project_id": ..., "aid": "..."}` 调用 `publish.note`。
   - 特别是 `test_invalid_bv_or_av_is_rejected_without_writing`（`:159`）在**未注入 `FakeResolver`** 的情况下测试 `{"bvid": "not-a-bv"}` 和 `{"aid": "avabc"}`，要求直接返回 `error["code"] == "VALIDATION"` 且不写库。
   - 因此：**本地格式预检必须在调用 `self._resolver.resolve()` 之前完成**！当传入无效字符串或番剧 `ep/ss/md` 时，无需调用 `self._resolver.resolve()` 即直接抛 `WBError("VALIDATION", ...)`。
   - 同时，在 `test_saving_bv_binds_project_and_note`（`:129`）中，测试注入了 `FakeResolver(bvid="BV1av411c7mD", aid=778899)`（且对 `"BV1xx411c7mD"` 返回 `FakeResolution("BV1xx411c7mD", 778899)`）。当只传 `bvid="bv1xx411c7mD"` 时，`_bind_publish_video` 调 `self._resolver.resolve("BV1xx411c7mD")` 拿到 `aid=778899` 后同时写入 `publish_bvid="BV1xx411c7mD"` 和 `publish_aid=778899`，原有断言 `assert row["publish_bvid"] == "BV1xx411c7mD"`、`assert data["note"]["aid"] == 778899`、`assert row["bvid"] is None` 100% 成立！
2. **与 `tests/wb/test_service_publish.py` / `test_publish_gates.py` / `test_publish_do.py` 的兼容契约**：
   - 已下载的 B站项目（`project.bvid` 非空且 `source_kind == "bilibili"`）不显示该输入栏（`videoVisible(video)` 为 `false`），保存草稿时不传 `video` / `bvid` / `aid`，继续使用源项目自带的 `bvid` 与 `aid`。

### 1.4 TDD Route
- `mode`: `auto` → `decision`: `light`
- 理由：零 DB schema 迁移，核心改动为 `resolver.py` 短链提取、`service.py` 视频号解析绑定与 `publish.js` 集成输入栏 UI，由 `test_publish_local_video.py`、`test_publish_local_video_ui.py`、`frontend_test.js` 及多尺寸双皮肤截图全覆盖。

---

## 二、智能体团队协作架构与子代理分工规范

> **硬性执行要求**：DeepSeek 主控代理（`lead`）**必须**启用智能体团队协作（Agent Team / Subagents），将编码、测试与审查拆派给下述 4 个专职子代理角色，**严禁 `lead` 单线程包办所有代码读写**。

### 2.1 团队角色编制与职责矩阵

| 角色代号 | 角色定位 | 独占可写文件（Write Scope） | 禁区（Hard Non-Goals） | 交付物与停止条件（Stop Condition） |
|---|---|---|---|---|
| **`lead`**（主代理） | 团队协调者 & 唯一 Git/用户接口 Owner | 仅阶段 4 的 `video_workbench/__init__.py` | 阶段 1–3 不直接手改业务/测试代码；不跳过审查或用户确认闸门 | 阶段 0 核查前序三单入库基线 → 派发子代理 → 派发审查子代理 → 向用户汇报并等待确认 → 显式 `-- <paths>` 提交 Git → 阶段 4 抬版本发 Release |
| **`backend-publish-video-implementer`** | 后端视频号集成解析与绑定子代理（阶段 1） | `video_workbench/core/resolver.py`<br>`video_workbench/app/service.py`<br>`tests/wb/test_publish_local_video.py` | 严禁碰 `db.py`、`repo.py`、`publisher.py` 或任何前端文件；**严禁执行 `git commit / checkout / reset`** | 完成 §3.1–§3.2 全部后端实现与 `test_publish_local_video.py` 扩展；跑通 `test_publish_local_video.py` 及全部 `test_*publish*.py` 全绿；`ruff check` 与 `ruff format --check --diff` 0 报错 |
| **`frontend-publish-video-implementer`** | 前端发布卡集成栏、解析回显与未保存门禁子代理（阶段 2） | `video_workbench/web/js/pages/publish.js`<br>`video_workbench/web/js/mock.js`<br>`video_workbench/web/css/publish.css` | 严禁碰任何 `.py` 文件、严禁碰 `summary.js` / `tokens.css` / `tests/**`；**严禁 `git commit`** | 完成 §3.3–§3.4 全部前端与 mock/CSS 改动；`node -c` 0 错；`check_colors.py` 全绿；`pytest tests/wb/test_web_tristate.py` 全绿 |
| **`parity-test-implementer`** | 前端契约测试、真浏览器 UI 测试与视觉截图子代理（阶段 3） | `tests/wb/test_publish_local_video_ui.py`<br>`tests/wb/frontend_test.js`<br>`scripts/shoot_wb.py` | **严禁修改 `video_workbench/**` 下任何产品代码**（若发现产品 bug 报 `BLOCKED` 交 `lead` 派回实现子代理）；牙齿只准在 `%TEMP%` 副本做；**严禁 `git commit`** | 完成 `test_publish_local_video_ui.py` 与 `frontend_test.js` 升级；在 `%TEMP%` 验红证明新判据有牙；跑通 `shoot_wb.py` 产出双皮肤双尺寸截图；`npm run test:wb` 与 `pytest tests/wb` 全绿 |
| **`spec-and-quality-reviewer`** | 独立规格合规与代码质量审查子代理（阶段 1/2/3 各调一次） | **无（纯只读 Read-Only）** | 严禁修改任何文件、严禁运行写盘命令 | 对当前阶段 `git diff` 与测试回显依次执行：① **Spec Compliance 审查**（对照 D0–D5 与第 3 节逐项勾稽）；② **Code Quality & De-Slop 审查**（对照 `AGENTS.md` 与 `DESIGN.md`）。全部通过才签发 `APPROVED` |

### 2.2 团队协作五条铁律
1. **Git 写操作唯一 Owner 为 `lead`**：子代理严禁执行 `git commit`、`git reset`、`git checkout`、`git restore`。每阶段获用户确认后，由 `lead` 使用 `git commit -m "消息" -- <显式 pathspec>` 提交并 `git log --oneline -1` 现读。
2. **自包含指令投递（`SubagentContextPacket`）**：子代理无主会话记忆，`lead` 派工时必须把本文第四节对应阶段的完整指令包原样投递给子代理。
3. **双阶段审查闭环**：每阶段实现子代理报 `DONE` 后，必调 `spec-and-quality-reviewer` 审查通过后才向用户汇报。
4. **大文件局部编辑纪律**：改 `service.py`、`publish.js`、`mock.js`、`publish.css`、`frontend_test.js` 时，**严禁「read 全文 + write 整写」**，只准用 `edit` 局部替换，改完必核 `git diff --numstat`。
5. **牙齿隔离**：牙齿（故意改坏验红）只准在 `%TEMP%` 临时副本中运行，工作区零覆盖回写。

---

## 三、后端与前端详细技术规格

### 3.1 `video_workbench/core/resolver.py`：分享口令中的 `b23.tv` 短链提取增强（D2）

1. **现状问题**：
   - `resolver.py:39` 定义了 `_SHORT = re.compile(r"^https?://b23\.tv/[0-9A-Za-z]+", re.IGNORECASE)`，且 `Resolver.resolve()`（`:362`）使用 `if _SHORT.match(text):`。
   - 当用户粘贴手机 B站分享口令（如 `【某视频标题】 https://b23.tv/AbCdEfG`）时，因行首是 `【某视频标题】 `，`_SHORT.match(text)` 无法命中，随后 `identify(text)` 也找不到 `BV/av`，导致合法分享口令解析失败。
2. **修改规格**：
   - 在 `resolver.py` 中新增无行首锚点的短链搜索正则：
     ```python
     _SHORT_IN_TEXT = re.compile(r"https?://b23\.tv/[0-9A-Za-z]+", re.IGNORECASE)
     ```
   - 在 `Resolver.resolve(self, raw: str)` 中：
     ```python
     text = _norm(raw)
     short_hit = _SHORT_IN_TEXT.search(text)
     if short_hit:
         short_url = short_hit.group(0)
         try:
             text = self.gw.client().expand_short_link(short_url)
         except Exception as exc:  # noqa: BLE001
             raise WBError(
                 "BILI_ERROR", f"b23.tv 短链展开失败：{exc}", str(exc), retryable=True
             ) from exc
     ```
   - 这样无论是裸短链 `https://b23.tv/AbCdEfG` 还是带标题的分享口令 `【视频标题】 https://b23.tv/AbCdEfG`，都能先提取出短链并展开为真实视频 URL，再进入后续缓存与 `identify(text)` 解析。

### 3.2 `video_workbench/app/service.py`：视频号集成解析与绑定规格（D1–D5）

1. **Pydantic 参数模型（`service.py`）**：
   - 新增 `PublishResolveVideoParams`：
     ```python
     class PublishResolveVideoParams(BaseModel):
         """发布卡集成栏只读解析：接受 BV 号、av 号、纯数字 aid、视频链接、b23.tv 短链或分享口令。"""

         video: str = ""
     ```
   - 扩展 `PublishNoteParams`（新增 `video: str = ""`，保留 `bvid` 与 `aid` 向后兼容）：
     ```python
     class PublishNoteParams(BaseModel):
         project_id: str
         note_pk: str = ""
         summary_id: str = ""
         title: str = ""
         summary: str = ""
         content: str = ""
         # 集成输入栏统一传 video（支持 BV / av / 纯数字 / 视频链接 / 短链 / 分享口令）；
         # bvid 与 aid 保留以兼容既有调用方与历史测试。
         video: str = ""
         bvid: str = ""
         aid: str = ""
     ```
   - 在 `_register_rpc`（`service.py:1173` 附近）注册：
     ```python
     r.add("publish.resolve_video", self.publish_resolve_video, PublishResolveVideoParams)
     ```

2. **前置格式识别与非普通稿件拦截辅助方法 `_identify_publish_video_token(self, raw: str) -> tuple[str, str]`**：
   - 输入 `text = str(raw or "").strip()`：
     1. 若 `not text`：抛 `WBError("VALIDATION", "请先输入 BV 号、av 号或 B站视频链接")`。
     2. **纯数字识别**：若 `text.isdigit()`：
        - `av_num = int(text)`
        - 若 `av_num <= 0`：抛 `WBError("VALIDATION", "AV 号必须大于 0")`
        - 返回 `("av", str(av_num))`
     3. **`b23.tv` 短链识别**：若 `resolver_mod._SHORT_IN_TEXT.search(text)` 命中且 `text` 中尚未直接包含 `BV`/`av`：
        - 返回 `("short", text)`（交由下一步 `self._resolver.resolve(text)` 展开并复核类型）。
     4. **通用标识与链接识别**：调用 `kind, value, _ = resolver_mod.identify(text)`：
        - 若 `identify` 抛 `WBError`：转抛 `WBError("VALIDATION", "请输入普通视频的 BV 号、av 号或 B站视频链接", detail=text[:200])`。
        - 若 `kind in ("ep", "ss", "md")`（番剧/影视链接）：**直接抛** `WBError("VALIDATION", "番剧或影视链接不支持绑定发布笔记，请输入普通视频的 BV 号、av 号或视频链接", detail=text[:200])`！
        - 若 `kind == "av"`：
          - `av_num = int(value)`
          - 若 `av_num <= 0`：抛 `WBError("VALIDATION", "AV 号必须大于 0")`
          - 返回 `("av", str(av_num))`
        - 若 `kind == "bv"`：返回 `("bv", value)`（`identify` 已将前缀规范化为 `"BV" + 10位字符`）。

3. **从 `Resolution` 中精准挑选目标稿件 `_select_resolved_video_item(resolution: Any, wanted_kind: str, wanted_value: str) -> dict[str, Any]`**：
   - 与 `_light_probe`（`service.py:3702-3730`）同口径：当目标视频属于某个合集（`ugc_season`）时，`resolution.items` 会返回合集内全部剧集，绝不能盲取 `items[0]`：
     - 将 `items` 转为字典或读取属性（兼容真实 `Item` 与单测里的 `FakeItem`，注意 `FakeItem` 只有 `.bvid` 和 `.aid` 属性，没有 `.to_payload()` 方法，所以用 `getattr(item, "bvid", "")`、`getattr(item, "aid", None)`、`getattr(item, "title", "")` 读取！）；
     - 若 `wanted_kind == "bv"` 且 `wanted_value`：优先找 `str(getattr(item, "bvid", "") or "").lower() == wanted_value.lower()` 的项；
     - 若 `wanted_kind == "av"` 且 `wanted_value`：优先找 `str(getattr(item, "aid", "") or "") == str(wanted_value)` 的项；
     - 未命中特定项时回退 `items[0]`。

4. **只读解析 RPC `publish_resolve_video(self, video: str = "") -> dict[str, Any]`（D1、D3）**：
   - 调用 `kind, value = self._identify_publish_video_token(video)`；
   - 根据 `kind` 构造传给 `self._resolver.resolve(query)` 的 `query`：
     - `kind == "bv"` → `query = value`
     - `kind == "av"` → `query = f"av{value}"`
     - `kind == "short"` → `query = str(video or "").strip()`
   - 调用 `resolution = self._resolver.resolve(query)`（若抛 `WBError` 则转抛 `WBError("BILI_ERROR", f"核对视频号失败：{exc.message}", detail=exc.detail)`）；
   - 若 `getattr(resolution, "kind", "") == resolver_mod.KIND_BANGUMI`（例如 `b23.tv` 短链展开后是番剧）：抛 `WBError("VALIDATION", "番剧或影视链接不支持绑定发布笔记，请输入普通视频的 BV 号、av 号或视频链接")`；
   - 用 `_select_resolved_video_item(resolution, kind, value)` 取出目标项，提取：
     - `resolved_bvid = str(getattr(item, "bvid", "") or (value if kind == "bv" else ""))`
     - `raw_aid = getattr(item, "aid", None) or (int(value) if kind == "av" else 0)`
     - `resolved_aid = int(raw_aid) if raw_aid else 0`
     - `title = str(getattr(item, "title", "") or getattr(resolution, "title", "") or "")`
     - `up_name = str(getattr(resolution, "up_name", "") or "")`
   - 若 `not resolved_bvid`：抛 `WBError("BILI_ERROR", "没查到这条视频的 BV 号，检查输入是否正确")`；
   - 返回：
     ```python
     {
         "raw": str(video or "").strip(),
         "bvid": resolved_bvid,
         "aid": resolved_aid,
         "title": title,
         "up_name": up_name,
     }
     ```

5. **升级 `_bind_publish_video(self, project: dict[str, Any], *, video: str = "", bvid: str = "", aid: str = "") -> dict[str, Any]`（D2、D4、D5）**：
   - `raw_video = str(video or "").strip()`
   - `raw_bv = str(bvid or "").strip()`
   - `raw_av = str(aid or "").strip()`
   - 若 `not raw_video and not raw_bv and not raw_av`：直接 `return project`（空输入不清空已有绑定，守住 `test_blank_video_fields_do_not_clear_binding`）。
   - **分支 1：`raw_video` 非空（前端集成输入栏或新调用方）**：
     1. 先调 `kind, value = self._identify_publish_video_token(raw_video)`（非法格式或番剧在此处立刻抛 `VALIDATION`，不调 resolver、不写库）；
     2. 若 `kind in ("av", "short")`：
        - 必须通过 `info = self.publish_resolve_video(raw_video)` 解析出 `bv = info["bvid"]` 与 `av = info["aid"] or None`；
     3. 若 `kind == "bv"`：
        - `bv = value`
        - 尝试调 `info = self.publish_resolve_video(bv)` 获取 `av = info["aid"] or None`（**D4：同时落齐 `publish_bvid` 与 `publish_aid`**）；
        - 若 `_resolver.resolve` 因离线或测试桩未覆盖该 BV 抛错，则降级 `av = None`（保底写入 `publish_bvid = bv`）。
   - **分支 2：`raw_video` 为空，走 legacy `bvid` / `aid` 参数（100% 兼容既有单测）**：
     1. 若 `raw_bv`：
        - 调 `kind, value = self._identify_publish_video_token(raw_bv)`（若抛 `WBError` 或 `kind != "bv"`，抛 `WBError("VALIDATION", "BV 号格式不对：应形如 BV1xx411c7mD")`）；
        - `bv = value`
     2. 若 `raw_av`：
        - 调 `kind, value = self._identify_publish_video_token(raw_av)`（若抛 `WBError` 或 `kind != "av"`，抛 `WBError("VALIDATION", "AV 号格式不对：应形如 av123456")`）；
        - `av = int(value)`
     3. 若 `bv and av`（同时传了 `bvid` 和 `aid`）：
        - 与原逻辑一致：调 `self._resolver.resolve(bv)` 核对 `av in found`，不匹配则抛 `WBError("VALIDATION", "BV 号与 AV 号不是同一个视频")`。
     4. 若 `av is not None and not bv`（只传了 `aid`）：
        - 与原逻辑一致：调 `self._resolver.resolve(f"av{av}")` 查出 `bv`。
     5. 若 `bv and av is None`（只传了 `bvid`）：
        - 尝试调 `self._resolver.resolve(bv)` 提取 `items[0].aid` 赋给 `av`（若成功则 `publish_bvid` 与 `publish_aid` 同时落库；若 resolver 抛错则 `av = None` 降级保留 `old_aid`）。
   - 最后写库并返回：
     ```python
     old_bv = str(project.get("publish_bvid") or "")
     old_aid = project.get("publish_aid")
     keep_aid = av
     if bv and keep_aid is None and old_bv == bv and old_aid:
         try:
             keep_aid = int(old_aid)
         except (TypeError, ValueError):
             keep_aid = None
     self.repo.project_set_publish_video(
         str(project.get("id") or ""), bvid=bv or None, aid=keep_aid
     )
     return self._publish_project(str(project.get("id") or ""))
     ```
   - 在 `publish_note`（`service.py:4550`）中：
     - 签名增加 `video: str = ""`，并在 `:4569` 改为：
       ```python
       if str(video).strip() or str(bvid).strip() or str(aid).strip():
           project = self._bind_publish_video(project, video=video, bvid=bvid, aid=aid)
       ```

### 3.3 `video_workbench/web/js/pages/publish.js`：前端集成栏、解析回显与未保存门禁规格（D1、D3、D4、D5）

1. **状态字段扩展（`publish.js:24` `state`）**：
   - 新增：
     ```javascript
     editVideo: "",       // 集成栏输入框当前值（BV / av / 视频链接）
     probingVideo: false, // 是否正在请求 publish.resolve_video
     videoInfo: null,     // 最近一次解析核验结果 {bvid, aid, title, up_name}
     videoError: "",      // 集成栏行内解析报错文案
     ```
   - 保留 `editBvid` 与 `editAid`（在 `syncVideo` 中同步更新，防外部旧引用报错）。

2. **`syncVideo(video)` 归一与回显规则（D4）**：
   ```javascript
   function syncVideo(video) {
     state.video = video || null;
     var bvid = String((video && video.bvid) || "");
     var aid = video && video.aid ? "av" + video.aid : "";
     state.editBvid = bvid;
     state.editAid = aid;
     // 已绑定时输入框统一回显标准 BV 号；若仅有 aid 则回显 av 号
     state.editVideo = bvid || aid || "";
     state.videoError = "";
     if (state.videoInfo && bvid && normBv(state.videoInfo.bvid) !== normBv(bvid)) {
       state.videoInfo = null;
     }
     if (!bvid && !aid) {
       state.videoInfo = null;
     }
   }
   ```

3. **前端标识提取与 `videoDirty()` 未保存门禁判据（D4）**：
   - 从任意输入串中提取本地可判定的 `bv` 或 `aid`：
     ```javascript
     function parseVideoToken(raw) {
       var text = String(raw || "").trim();
       if (!text) return { kind: "", value: "" };
       var bvHit = /[Bb][Vv]([0-9A-Za-z]{10})/.exec(text);
       if (bvHit) return { kind: "bv", value: "BV" + bvHit[1].toUpperCase() };
       var avUrlHit = /\/video\/[Aa][Vv](\d+)/.exec(text);
       if (avUrlHit) return { kind: "av", value: avUrlHit[1].replace(/^0+(?=\d)/, "") };
       var avHit = /^(?:[Aa][Vv])?(\d+)$/.exec(text);
       if (avHit) return { kind: "av", value: avHit[1].replace(/^0+(?=\d)/, "") };
       return { kind: "unknown", value: text };
     }
     ```
   - `videoDirty()` 判定：
     ```javascript
     function videoDirty() {
       if (!state.current) return false;
       if (!videoVisible(state.video)) return false;
       var view = state.video || {};
       var savedBv = normBv(view.bvid);
       var savedAid = normAid(view.aid);
       var raw = String(state.editVideo || "").trim();
       if (!savedBv && !savedAid) {
         return raw.length > 0;
       }
       if (!raw) return false;
       var tok = parseVideoToken(raw);
       if (tok.kind === "bv") return tok.value !== savedBv;
       if (tok.kind === "av") return !savedAid || tok.value !== savedAid;
       return true;
     }
     ```
   - 当 `videoDirty() === true` 时，`publishReady()` 返回 `false`，`gateBlockedText()` 返回 `"视频号改过还没保存：先点「保存草稿」"`（与原有门禁文案逐字一致）。

4. **只读解析动作 `probeVideo()`（D1、D3）**：
   ```javascript
   function probeVideo() {
     if (state.probingVideo) return Promise.resolve();
     var raw = String(state.editVideo || "").trim();
     if (!raw) {
       state.videoError = "先输入 BV 号、av 号或 B站视频链接";
       paint();
       return Promise.resolve();
     }
     state.probingVideo = true;
     state.videoError = "";
     paint();
     return call("publish.resolve_video", { video: raw })
       .then(function (data) {
         state.probingVideo = false;
         state.videoInfo = data || null;
         if (data && data.bvid) {
           state.editVideo = String(data.bvid);
           state.editBvid = String(data.bvid);
         }
         if (data && data.aid) {
           state.editAid = "av" + data.aid;
         }
         state.videoError = "";
         // D3：绝不覆盖 state.editTitle（保护用户已写的笔记草稿标题）
         paint();
         return data;
       })
       .catch(function (err) {
         state.probingVideo = false;
         state.videoInfo = null;
         state.videoError = (err && err.message) || "解析失败";
         paint();
         return null;
       });
   }
   ```

5. **`save()` 提交通道升级（D1、D5）**：
   - 在 `save()`（`publish.js:311`）中：
     ```javascript
     if (videoVisible(state.video)) {
       payload.video = String(state.editVideo || "").trim();
     }
     ```
   - 保存成功后，`syncVideo(data.video || state.video)` 会把 `state.editVideo` 同步为后端落库后的标准 `bvid`，若此前 `state.videoInfo` 存在且 `bvid` 一致则保留其标题回显。

6. **`videoField()` 单个集成栏 DOM 结构（`publish.js:763`，严格遵循 `DESIGN.md`）**：
   - 当 `videoVisible(state.video)` 为真时，渲染：
     ```javascript
     function videoField() {
       if (!videoVisible(state.video)) return null;
       var input = h("input", {
         class: "pb-input",
         id: "pb-video-input",
         type: "text",
         value: state.editVideo,
         placeholder: "BV / av 号或 B站视频链接，回车解析"
       });
       input.addEventListener("input", function () {
         state.editVideo = input.value;
         state.videoError = "";
       });
       input.addEventListener("keydown", function (event) {
         if (event.key === "Enter") {
           event.preventDefault();
           state.editVideo = input.value;
           probeVideo();
         }
       });
       var probeBtn = btn(
         state.probingVideo ? "解析中…" : "解析",
         "只读解析这条视频的 BV / av 号、标题与 UP 主，不直接改库",
         probeVideo,
         { disabled: state.probingVideo }
       );
       probeBtn.id = "pb-video-probe";

       var metaNode = null;
       if (state.videoError) {
         metaNode = h("div", {
           class: "pb-video-meta pb-video-meta--err",
           id: "pb-video-meta",
           text: state.videoError
         });
       } else if (state.videoInfo && state.videoInfo.bvid) {
         var parts = ["已识别：" + state.videoInfo.bvid];
         if (state.videoInfo.aid) parts.push("av" + state.videoInfo.aid);
         if (state.videoInfo.title) parts.push("《" + state.videoInfo.title + "》");
         if (state.videoInfo.up_name) parts.push("UP " + state.videoInfo.up_name);
         var dirtyTail = videoDirty() ? "（点「保存草稿」后绑定生效）" : "（已绑定）";
         metaNode = h("div", {
           class: "pb-video-meta pb-video-meta--ok",
           id: "pb-video-meta",
           text: parts.join(" · ") + dirtyTail
         });
       } else if (state.video && (state.video.bvid || state.video.aid)) {
         var boundParts = [];
         if (state.video.bvid) boundParts.push(state.video.bvid);
         if (state.video.aid) boundParts.push("av" + state.video.aid);
         metaNode = h("div", {
           class: "pb-video-meta pb-hint",
           id: "pb-video-meta",
           text: "已绑定视频号：" + boundParts.join(" · ") + "。输入新的 BV / av 号或视频链接并保存草稿可更换。"
         });
       } else {
         metaNode = h("div", {
           class: "pb-video-meta pb-hint",
           id: "pb-video-meta",
           text: "本地导入的视频没有视频号。输入 BV 号、av 号或 B站视频链接（可回车解析核对），保存草稿后即可发布笔记。"
         });
       }

       return h("div", { class: "pb-video-wrap" }, [
         h("label", { class: "pb-field", for: "pb-video-input" }, [
           h("span", { class: "pb-field__label" }, [
             h("span", { text: "关联 B站视频（BV / av / 视频链接）" })
           ]),
           h("div", { class: "pb-video-bar" }, [input, probeBtn])
         ]),
         metaNode
       ]);
     }
     ```
   - 在 `WB.pages.publish._internals` 中导出 `probeVideo: probeVideo` 与 `parseVideoToken: parseVideoToken` 供 `frontend_test.js` 测试调用。

### 3.4 `video_workbench/web/js/mock.js` 与 `video_workbench/web/css/publish.css` 规格

1. **`video_workbench/web/js/mock.js`**：
   - 新增辅助函数 `mockParsePublishVideo(raw)`：
     - 支持从 `raw` 中识别：
       - 若含 `/bangumi/` 或 `/(?<![0-9A-Za-z])(?:ep|ss|md)\d+/i`：返回 `{ error: "番剧或影视链接不支持绑定发布笔记，请输入普通视频的 BV 号、av 号或视频链接" }`；
       - 若含 `https?://b23\.tv/([0-9A-Za-z]+)`：映射为演示视频 `{ bvid: "BV1b23411c7m", aid: 667788, title: "短链解析演示视频", up_name: "演示UP主" }`；
       - 若含 `[Bb][Vv]([0-9A-Za-z]{10})`：提取 `bvid = "BV" + match[1]`，查找 `PROJECTS` 中是否有匹配项，返回 `{ bvid: bvid, aid: matchedAid || 778899, title: matchedTitle || ("B站视频 " + bvid), up_name: matchedUp || "演示UP主" }`；
       - 若含 `(?<![0-9A-Za-z])[Aa][Vv](\d+)` 或纯数字 `/^\d+$/`：校验 `Number(digits) > 0`，返回 `{ bvid: matchedBv || ("BVmock" + String(1000000 + Number(digits)).slice(-6)), aid: Number(digits), title: matchedTitle || ("B站视频 av" + Number(digits)), up_name: matchedUp || "演示UP主" }`；
       - 其余情况返回 `{ error: "请输入普通视频的 BV 号、av 号或 B站视频链接" }`。
   - 新增 `case "publish.resolve_video":`：
     - 调用 `mockParsePublishVideo(p.video)`，若 `res.error` 则 `return fail("VALIDATION", res.error)`，否则 `return ok({ raw: String(p.video || "").trim(), bvid: res.bvid, aid: res.aid, title: res.title, up_name: res.up_name })`。
   - 升级 `case "publish.note":`（`mock.js:1812`）：
     - 若传入 `p.video` 非空：调用 `mockParsePublishVideo(p.video)`，若 `res.error` 返回 `fail("VALIDATION", res.error)`，否则设置 `project.publish_bvid = res.bvid; project.publish_aid = res.aid;`；
     - 同时保留对旧参数 `p.bvid` / `p.aid` 的处理分支。

2. **`video_workbench/web/css/publish.css`**：
   - 将原 `.pb-video` 样式升级为支持 `.pb-video-bar`（单行弹性布局：左侧输入框 `flex: 1 1 auto; min-width: 0;`，右侧「解析」按钮 `flex: 0 0 auto;`）与 `.pb-video-meta`（`font-size: 12px; line-height: 1.6;`）、`.pb-video-meta--ok`（`color: var(--text);`）、`.pb-video-meta--err`（`color: var(--danger);`）。
   - **严禁出现任何硬编码色值**（`#RRGGBB`、`rgb()`、`rgba()`），确保 `scripts/check_colors.py` 100% 通过。

---

## 四、分阶段执行流程与子代理派工指令模板（`lead` 直接复制派工）

> **执行纪律**：每个阶段遵循 `lead 派发实现子代理 → 实现子代理自测返回 DONE → lead 派发 spec-and-quality-reviewer 双阶段审查 → 审查 APPROVED → lead 向用户展示结果并等待确认 → 用户确认后 lead 执行显式 pathspec 的 git commit` 的标准闭环。

---

### 阶段 0：`lead` 开工基线与前序三单入库核查（`lead` 亲自执行，只读）
1. 检查工作区状态与最近提交：
   ```powershell
   git status --porcelain
   git log --oneline -5
   ```
   - **硬闸门**：本单是第四个任务，排在 ①「字幕样式界面重塑」（`plan-subtitle-style-ui.md`）、②「任务列表优化」（`plan-task-list.md`）、③「新建任务自定义处理模式」（`plan-newtask-modes.md`）全部完成并 commit 入库之后执行。开工前必须确认前三单均已 commit 入库且工作区干净（或仅含本单未入库的 `docs/decisions-publish-video-input.md` 与 `docs/plan-publish-video-input.md`）。若前序单尚未完成提交，**立即停下汇报用户**，绝不在半截工作区上抢跑。
2. 阅读 `docs/decisions-publish-video-input.md`、`DESIGN.md`、`AGENTS.md`。
3. 跑基线测试确认绿灯：
   ```powershell
   $env:PYTHONIOENCODING="utf-8"
   $env:PATH="C:\Program Files\Git\cmd;$env:PATH"
   .venv/Scripts/python.exe -m pytest tests/wb/test_publish_local_video.py tests/wb/test_service_publish.py tests/wb/test_publish_gates.py tests/wb/test_publish_do.py -q
   npm run test:wb
   ```

---

### 阶段 1：派发 `backend-publish-video-implementer` + 审查子代理（后端视频号集成解析、短链口令提取与双字段绑定）

#### 4.1 `lead` 派发 `backend-publish-video-implementer` 的 `SubagentContextPacket` 模板
`lead` 启动子代理 `backend-publish-video-implementer`（Role: `"Backend Publish Video Resolver & Binder Implementer"`），传入以下完整指令包：

```markdown
### 任务目标（Stage 1 · backend-publish-video-implementer）
实现总结页发布卡「本地视频绑定 B站视频号集成输入栏」的后端解析与绑定能力：支持 BV 号、av 号、纯数字 aid、B站普通视频完整链接/分P链接/移动端链接、`b23.tv` 短链及带标题的分享口令文本；前置拦截番剧（`ep/ss/md`）与非法输入；新增只读核验 RPC `publish.resolve_video`；升级 `publish.note` 支持 `video` 统一参数（并向后兼容 `bvid`/`aid`），在解析成功时同步落齐 `wb_project.publish_bvid` 与 `wb_project.publish_aid`。

### 独占可写文件（Allowed Write Scope）
1. `video_workbench/core/resolver.py`
2. `video_workbench/app/service.py`
3. `tests/wb/test_publish_local_video.py`

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改 `video_workbench/infra/db.py`、`video_workbench/infra/repo.py`、`video_workbench/core/publisher.py` 或任何前端 `.js/.css/.html` 文件。
- 严禁破坏 `tests/wb/test_publish_local_video.py` 既有 8 条用例及 `tests/wb/test_*publish*.py` 全部既有单测。特别注意：`test_invalid_bv_or_av_is_rejected_without_writing` 未注入 `FakeResolver`，因此非法格式与番剧链接（`ep/ss/md`）必须在调用 `self._resolver.resolve()` 之前通过本地格式预检直接抛 `WBError("VALIDATION", ...)`！
- 严禁对大文件（`service.py`）使用「read 全文 + write 整写」，只准用 `edit` 局部替换；改完必查 `git diff --numstat`。
- 严禁执行 `git commit`、`git checkout`、`git reset`。

### 实现规格
严格按照 `docs/plan-publish-video-input.md` 第 3.1–3.2 节实现：
1. 修改 `video_workbench/core/resolver.py`：
   - 新增 `_SHORT_IN_TEXT = re.compile(r"https?://b23\.tv/[0-9A-Za-z]+", re.IGNORECASE)`；
   - 在 `Resolver.resolve(self, raw: str)` 中，用 `_SHORT_IN_TEXT.search(text)` 提取短链 URL `short_hit.group(0)` 并调用 `self.gw.client().expand_short_link(short_url)`，使带标题的分享口令（如 `【视频标题】 https://b23.tv/AbCdEfG`）也能正常展开。
2. 修改 `video_workbench/app/service.py`：
   - 新增 `PublishResolveVideoParams(BaseModel)`（含 `video: str = ""`），在 `_register_rpc` 注册 `r.add("publish.resolve_video", self.publish_resolve_video, PublishResolveVideoParams)`；
   - 在 `PublishNoteParams` 与 `publish_note` 签名中新增 `video: str = ""`（保留 `bvid: str = ""`、`aid: str = ""`）；
   - 实现 `_identify_publish_video_token(self, raw: str) -> tuple[str, str]`：
     - 支持纯数字正整数识别为 `("av", str(int(text)))`（`<= 0` 抛 `VALIDATION`）；
     - 支持含 `b23.tv` 短链且不含直出 BV/av 的文本返回 `("short", text)`；
     - 调用 `resolver_mod.identify(text)` 识别 `bv`/`av`（含普通视频 URL、移动端 URL、分享口令）；若识别出 `ep`/`ss`/`md`（番剧/影视）或抛错，直接抛 `WBError("VALIDATION", ...)`；
   - 实现 `publish_resolve_video(self, video: str = "") -> dict[str, Any]`：
     - 只读解析，不写库；按匹配到的 `bvid`/`aid` 从 `resolution.items` 中精准挑选对应项（兼容合集多集与单测 `FakeItem`），返回 `{"raw": ..., "bvid": ..., "aid": ..., "title": ..., "up_name": ...}`；若短链展开后为 `KIND_BANGUMI` 也抛 `VALIDATION`；
   - 升级 `_bind_publish_video(self, project, *, video: str = "", bvid: str = "", aid: str = "")`：
     - 统一处理 `video` 及兼容 `bvid`/`aid`；
     - 当解析器查到了 `bvid` 和 `aid` 时，**同时将 `publish_bvid` 和 `publish_aid` 写入 `wb_project`**（若仅给 `bv` 且离线/桩未返回 `aid`，保底写 `publish_bvid`）。
3. 扩展 `tests/wb/test_publish_local_video.py`：
   - 保留原有 8 条测试全绿（并验证传 `bvid` 且 resolver 可用时 `row["publish_aid"]` 也同步落库为 `778899`）；
   - 新增测试：
     - `test_resolve_video_rpc_parses_bv_av_digits_url_and_share_text`（覆盖 `publish.resolve_video` 对 BV、av、纯数字、完整视频 URL、带标题分享口令、`b23.tv` 短链口令的只读解析，且验证不写数据库）；
     - `test_saving_video_input_accepts_url_share_text_and_digits`（覆盖 `publish.note(video=...)` 传完整视频链接、分享口令、纯数字 aid 时同时写齐 `publish_bvid` 与 `publish_aid`）；
     - `test_bangumi_and_invalid_video_inputs_are_rejected_with_validation`（覆盖 `ep12345`、`ss12345`、`md12345`、`https://www.bilibili.com/bangumi/play/ep12345`、`0`、`not-a-video` 均抛 `VALIDATION` 且零写库）。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
- `.venv/Scripts/python.exe -m pytest tests/wb/test_publish_local_video.py tests/wb/test_service_publish.py tests/wb/test_publish_gates.py tests/wb/test_publish_do.py tests/wb/test_publish_records.py tests/wb/test_publish_draft.py -q`
- `.venv/Scripts/ruff.exe check video_workbench/core/resolver.py video_workbench/app/service.py tests/wb/test_publish_local_video.py`
- `.venv/Scripts/ruff.exe format --check --diff video_workbench/core/resolver.py video_workbench/app/service.py tests/wb/test_publish_local_video.py`
- `git diff --numstat`
```

#### 4.2 阶段 1 审查与确认闸门
1. `backend-publish-video-implementer` 返回 `DONE` 后，`lead` 派发只读子代理 `spec-and-quality-reviewer` 逐条核查 §3.1–§3.2、既有测试兼容性与 `ruff` 三数。
2. 审查通过后，`lead` **暂停并向用户汇报阶段 1 改动、测试与 ruff 原始回显**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "feat(publish): 后端支持视频号/链接/短链口令集成解析与双字段同步绑定" -- docs/decisions-publish-video-input.md docs/plan-publish-video-input.md video_workbench/core/resolver.py video_workbench/app/service.py tests/wb/test_publish_local_video.py
   git log --oneline -1
   ```

---

### 阶段 2：派发 `frontend-publish-video-implementer` + 审查子代理（前端发布卡集成输入栏、解析回显与未保存门禁）

#### 4.3 `lead` 派发 `frontend-publish-video-implementer` 的 `SubagentContextPacket` 模板
`lead` 启动子代理 `frontend-publish-video-implementer`（Role: `"Frontend Publish Integrated Video Bar Implementer"`），传入以下完整指令包：

```markdown
### 任务目标（Stage 2 · frontend-publish-video-implementer）
将总结页发布卡（`publish.js`）原本分离的 `#pb-bvid` 与 `#pb-aid` 两个输入框改造为与轻量总结模式一致的单个集成输入栏（`#pb-video-input` + `#pb-video-probe` 解析按钮 + `#pb-video-meta` 状态/回显行），实现回车/点击只读解析回显、保存草稿直存、已绑定回显标准 BV 号及 `videoDirty()` 未保存防误发门禁，并同步 `mock.js` 与 `publish.css`。

### 独占可写文件（Allowed Write Scope）
1. `video_workbench/web/js/pages/publish.js`
2. `video_workbench/web/js/mock.js`
3. `video_workbench/web/css/publish.css`

### 严禁事项（Non-Goals & Hard Red Lines）
- 严禁修改任何 `.py` 文件、`video_workbench/web/js/pages/summary.js`、`video_workbench/web/css/tokens.css` 或 `tests/**`。
- `publish.css` 中严禁出现任何 `#RRGGBB` / `rgb()` / `rgba()` 硬编码颜色，只准用 `tokens.css` 语义变量；严禁手绘新 SVG 图标或使用 emoji（遵循 `DESIGN.md`）。
- 点「解析」回显线上视频标题时，**严禁覆盖 `state.editTitle`（笔记草稿标题）**（D3）。
- 严禁执行 `git commit`、`git checkout`、`git reset`。

### 实现规格
严格按照 `docs/plan-publish-video-input.md` 第 3.3–3.4 节实现：
1. `video_workbench/web/js/pages/publish.js`：
   - `state` 新增 `editVideo: ""`、`probingVideo: false`、`videoInfo: null`、`videoError: ""`；
   - `syncVideo(video)` 将 `state.editVideo` 设为 `video.bvid || (video.aid ? "av" + video.aid : "")`；
   - 实现 `parseVideoToken(raw)` 与 `videoDirty()`：当用户修改了 `#pb-video-input`（或解析了新视频）且与已落库 `state.video` 的 `bvid`/`aid` 不一致时，`videoDirty()` 返回 `true`，阻断 `publishReady()` 并给出 `"视频号改过还没保存：先点「保存草稿」"`；
   - 实现 `probeVideo()`：点击 `#pb-video-probe`（或输入框按 `Enter`）调用 `publish.resolve_video`，成功后更新 `state.videoInfo`、将 `state.editVideo` 归一为 `data.bvid`，并在 `#pb-video-meta` 显示 `"已识别：BV... · av... · 《视频标题》 · UP ..."`（绝不改 `state.editTitle`）；失败则在 `#pb-video-meta` 显示错误原因；
   - `save()` 在 `videoVisible(state.video)` 为真时，向 `publish.note` 传 `payload.video = String(state.editVideo || "").trim()`；
   - `videoField()` 渲染单行集成栏 `.pb-video-bar`（`input#pb-video-input` + `button#pb-video-probe`）与下方 `#pb-video-meta`；
   - 在 `WB.pages.publish._internals` 中导出 `probeVideo` 与 `parseVideoToken`。
2. `video_workbench/web/js/mock.js`：
   - 实现 `mockParsePublishVideo(raw)` 与 `case "publish.resolve_video":`；
   - 升级 `case "publish.note":` 支持 `p.video`（解析 BV / av / 纯数字 / 视频链接 / `b23.tv` 短链 / 分享口令，拦截番剧 `ep/ss/md` 与无效输入），同时保留 `p.bvid` / `p.aid` 兼容。
3. `video_workbench/web/css/publish.css`：
   - 实现 `.pb-video-bar`（flex 单行排布，输入框自适应伸缩，右侧解析按钮不换行）与 `.pb-video-meta`、`.pb-video-meta--ok`、`.pb-video-meta--err` 纯 token 样式。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `node -c video_workbench/web/js/pages/publish.js`
- `node -c video_workbench/web/js/mock.js`
- `$env:PYTHONIOENCODING="utf-8"; .venv/Scripts/python.exe scripts/check_colors.py`
- `$env:PYTHONIOENCODING="utf-8"; .venv/Scripts/python.exe -m pytest tests/wb/test_web_tristate.py -q`
- `git diff --numstat`
```

#### 4.4 阶段 2 审查与确认闸门
1. `frontend-publish-video-implementer` 返回 `DONE` 后，`lead` 派发 `spec-and-quality-reviewer` 核查 `DESIGN.md` 合规性（无图标、无 emoji、纯 token）、`videoDirty()` 门禁逻辑、笔记标题不覆盖契约与 `check_colors.py`。
2. 审查通过后，`lead` **暂停并向用户汇报阶段 2 改动与自检原始回显**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "feat(publish-ui): 总结页发布卡视频号输入栏改造为单框集成解析栏" -- video_workbench/web/js/pages/publish.js video_workbench/web/js/mock.js video_workbench/web/css/publish.css
   git log --oneline -1
   ```

---

### 阶段 3：派发 `parity-test-implementer` + 审查子代理（真浏览器 UI 测试、前端契约测试、牙齿验红与双皮肤截图）

#### 4.5 `lead` 派发 `parity-test-implementer` 的 `SubagentContextPacket` 模板
`lead` 启动子代理 `parity-test-implementer`（Role: `"Frontend & Browser UI Parity Verifier"`），传入以下完整指令包：

```markdown
### 任务目标（Stage 3 · parity-test-implementer）
同步更新真浏览器 UI 测试 `tests/wb/test_publish_local_video_ui.py` 与前端契约测试 `tests/wb/frontend_test.js`，覆盖总结页发布卡集成输入栏（`#pb-video-input` + `#pb-video-probe` + `#pb-video-meta`）的 BV/av/视频链接解析回显、直存绑定、笔记标题保护、未保存 `videoDirty` 门禁及番剧/非法输入报错，并在 `scripts/shoot_wb.py` 中产出双皮肤验收截图。

### 独占可写文件（Allowed Write Scope）
1. `tests/wb/test_publish_local_video_ui.py`
2. `tests/wb/frontend_test.js`
3. `scripts/shoot_wb.py`

### 严禁事项（Non-Goals & Hard Red Lines）
- **严禁修改 `video_workbench/**` 下的任何产品代码**！若测试或截图发现产品代码 bug，立即返回 `BLOCKED` + 失败原因，交 `lead` 派回给实现子代理修复。
- 严禁删减 `frontend_test.js` 中任何既有测试。
- 牙齿验红只准在 `%TEMP%` 副本或进程内临时猴补上做，严禁改坏工作区文件。
- 严禁执行 `git commit`、`git checkout`、`git reset`。

### 实现规格
1. 更新 `tests/wb/test_publish_local_video_ui.py`：
   - 将 `REAL_METHODS` 集合加入 `"publish.resolve_video"`；
   - `_Resolver.resolve` 支持 `"BV1xx411c7mD"`、`"av778899"` 及 `"https://www.bilibili.com/video/BV1xx411c7mD"`（返回带 `title="线上正式讲座录像"`、`up_name="主讲人UP"` 的 `_Resolution`）；
   - 验证完整真浏览器流程：
     1. 点「从总结生成」后，`#pb-video-input` 与 `#pb-video-probe` 可见，且旧的双框 `#pb-bvid` / `#pb-aid` 已不存在；
     2. 在 `#pb-video-input` 中填入完整视频链接 `"https://www.bilibili.com/video/BV1xx411c7mD"`，点 `#pb-video-probe`（「解析」）：
        - `#pb-video-meta` 回显包含 `"BV1xx411c7mD"`、`"av778899"`、`"线上正式讲座录像"`；
        - `#pb-video-input` 值自动归一为 `"BV1xx411c7mD"`；
        - `#pb-title` 保持原笔记草稿标题 `"本地素材：讲座录像.mp4"` 不被覆盖；
     3. 点「保存草稿」后，数据库 `wb_project.publish_bvid == "BV1xx411c7mD"` 且 `wb_project.publish_aid == 778899`，下载身份列 `bvid/aid` 仍为 `None`，门禁卡显示 `"视频 BV 号 BV1xx411c7mD"` 与 `"视频 aid（av 号）778899"` 均放行；
     4. 截图输出到 `ACCEPT_DIR / "wb_publish_local_video.png"`。
2. 在 `tests/wb/frontend_test.js` 中新增契约测试：
   - `总结页发布卡集成栏：本地项目支持输入视频链接/BV/av 点「解析」回显标题且不冲掉草稿标题，也支持不点解析直接保存草稿绑定`；
   - `总结页发布卡集成栏：视频号修改后未保存时 videoDirty 拦住发布，非法输入与番剧链接报错拦截`。
3. 在 `scripts/shoot_wb.py` 中新增或更新本地项目发布卡集成栏解析回显态截图（覆盖 `ark` 与 `exhibition` 双皮肤）。

### 必跑自检命令（返回时必须贴出完整命令与原始输出）
- `$env:PYTHONIOENCODING="utf-8"; $env:PATH="C:\Program Files\Git\cmd;$env:PATH"`
- `.venv/Scripts/python.exe scripts/check_colors.py`
- `npm run test:wb`
- `.venv/Scripts/python.exe -m pytest tests/wb/test_publish_local_video_ui.py tests/wb/test_publish_local_video.py -q`
- `.venv/Scripts/python.exe -m pytest tests/wb -q`
- `.venv/Scripts/ruff.exe check .`
- `.venv/Scripts/ruff.exe format --check --diff .`
```

#### 4.6 阶段 3 审查、`de-slop` 审图与确认闸门
1. `parity-test-implementer` 返回 `DONE` 后，`lead` 派发 `spec-and-quality-reviewer` 审查测试覆盖度、核查真浏览器截图 `wb_publish_local_video.png` 及双皮肤截图效果（对照 `DESIGN.md` 第 4 节 `de-slop` 清单：无图标/emoji、无渐变发光、单层卡片、字号 ≤4 种且 ≥12px、窄窗无横向溢出）及 `ruff` 三数。
2. 审查通过后，`lead` 按 `prove-it` 格式向用户汇报「做了什么（含各子代理分工产出）/ 测试原始输出（含 ruff 三数）/ 验收截图 / 没验证到的」，**暂停等待用户确认**。
3. 获用户确认后，`lead` 执行提交：
   ```powershell
   git commit -m "test(publish): 升级本地视频发布卡集成解析栏真浏览器 UI 测试与前端契约测试" -- tests/wb/test_publish_local_video_ui.py tests/wb/frontend_test.js scripts/shoot_wb.py
   git log --oneline -1
   ```

---

### 阶段 4：`lead` 版本发布（仅在阶段 3 获用户明确验收确认后由 `lead` 执行）
1. `lead` 读取 `video_workbench/__init__.py` 当前 `__version__`，将 patch 号 +1。
2. 跑版本一致性测试：`.venv/Scripts/python.exe -m pytest tests/wb/test_version_owner.py -q`。
3. 显式 pathspec 提交并打 tag、发 GitHub Release（注意本机代理 `http://127.0.0.1:8080`）：
   ```powershell
   git commit -m "chore(release): 抬版本号 -> vX.Y.Z" -- video_workbench/__init__.py
   git log --oneline -1
   $env:HTTP_PROXY="http://127.0.0.1:8080"
   $env:HTTPS_PROXY="http://127.0.0.1:8080"
   git tag -a vX.Y.Z -m "vX.Y.Z: 总结页发布卡本地视频绑定 B站视频号集成输入栏"
   git push origin main --tags
   gh release create vX.Y.Z --title "vX.Y.Z 总结页发布卡本地视频绑定 B站视频号集成输入栏" --notes "..."
   ```
