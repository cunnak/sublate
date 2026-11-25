# 总结页发布卡「本地视频绑定 B站视频号集成输入栏」· 决策记录

> 状态：已全部确认（D0–D5）。
> 拷打强度：3 档（细问：检查目标、约束、取舍和默认假设）。记录方式：结论 + 理由。
> 执行顺位约束：作为**第四个任务**，排在前三个任务（① 字幕样式界面重塑 `plan-subtitle-style-ui.md` → ② 任务列表优化 `plan-task-list.md` → ③ 新建任务自定义处理模式 `plan-newtask-modes.md`）全部执行并 commit 入库之后，交由 DeepSeek 智能体团队协作执行。
> 对应执行计划书：`docs/plan-publish-video-input.md`（交 DeepSeek 以智能体团队协作模式执行）。

## 已确认决策（D0–D5）

| 编号 | 议题 | 选择 | 结论与理由 |
|---|---|---|---|
| D0 | 拷打强度、决策记录与执行顺位 | 3 档（细问）+ 落盘决策记录与计划书 + 第四个任务顺位 | 采用 3 档（细问）全面对齐集成栏交互形态、支持格式与拦截边界、解析与保存的写库职责、双字段同步落库、已绑定回显与未保存门禁（`videoDirty`）及旧单测兼容契约；结论落盘 `docs/decisions-publish-video-input.md`，输出执行计划书 `docs/plan-publish-video-input.md` 排在 `plan-newtask-modes.md` 完成后由 DeepSeek 智能体团队执行。 |
| D1 | 集成栏交互形态 | 选项 A（对齐轻量总结：单框 +「解析」按钮/回车核验回显 + 直接点「保存草稿」也自动解析绑定） | 1. 将总结页下方发布卡（`publish.js`）原本拆成两格的「BV 号 (`#pb-bvid`)」「AV 号 (`#pb-aid`)」合并为与轻量总结模式一致的单个集成栏：`单输入框 (#pb-video-input) + 右侧「解析」按钮 (#pb-video-probe) + 下方状态/回显行 (#pb-video-meta)`；<br>2. 用户输入后按回车或点击「解析」，立即向后端解析并在下方回显目标线上视频信息（`已识别：BV1xx411c7mD · av778899 · 《线上视频标题》 · UP xxx`），在不可撤销的发布动作前一眼确认没有贴错视频号；<br>3. 不强制先点「解析」：用户粘贴 BV/av/视频链接后直接点「保存草稿」，后端同样自动解析并落库绑定。 |
| D2 | 支持的输入格式范围与非普通稿件拦截 | 1~4 全支持 + 5 明确拦截 | 1. **支持 4 类输入**：<br>   - ① 标准 `BV` 号（如 `BV1xx411c7mD`，大小写不敏感）；<br>   - ② `av` 号（如 `av123456` / `AV123456`）及纯数字 `aid`（如 `123456`，须 `> 0`）；<br>   - ③ B站普通视频完整链接 / 分 P 链接 / 移动端链接（如 `https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=...`、`https://www.bilibili.com/video/av123456`、`https://m.bilibili.com/video/BV...`）；<br>   - ④ `b23.tv` 短链及带标题的分享口令文本（如 `【视频标题】 https://b23.tv/xxxxxx` 或 `【视频标题】 https://www.bilibili.com/video/BV...`）；<br>2. **边界拦截**：若输入为番剧/影视链接（`ep` / `ss` / `md`）或无法识别的文本，在校验阶段直接抛 `VALIDATION`（提示仅支持普通视频的 BV 号、av 号或视频链接），绝不写入数据库。 |
| D3 | 「解析」按钮的写库边界 & 笔记草稿标题保护 | 方式 A（解析只读核验、保存草稿统一落库）+ 不自动覆盖笔记标题 | 1. **解析只读核验**：点击「解析」（或回车）调用只读 RPC `publish.resolve_video`，不写数据库；前端在下方回显识别到的 `BV 号 · av 号 · 《视频标题》 · UP 主`，并将输入框文本归一为标准 `BV` 号；真正写入数据库（`wb_project.publish_bvid / publish_aid` 与 `wb_publish_note`）统一在点击「保存草稿」（`publish.note`）时发生，既兼容尚未落库的新建草稿预览态（`state.draft`），又保持“未保存不改库”的一致性；<br>2. **保护笔记标题**：解析出线上视频标题后，仅在集成栏下方回显供用户核对，**不自动覆盖下方「标题」输入框中已有的笔记草稿标题**。 |
| D4 | 双字段同步落库（`publish_bvid` + `publish_aid`）、已绑定回显格式与未保存门禁（`videoDirty`） | 双字段同时落齐 + 回显标准 BV 号 + 保留 `videoDirty` 防误发门禁 | 1. **解决旧代码落库不对称**：此前只填 `BV` 号保存草稿时 `wb_project.publish_aid` 留了 `None`。现改为：只要解析器查到了该视频的 `bvid` 和 `aid`，保存草稿时**同时将 `publish_bvid` 与 `publish_aid` 写入 `wb_project` 与 `wb_publish_note`**（若离线/测试桩未配 resolver 但输入本身是合法 `BV` 号，则保底写入 `publish_bvid`）；<br>2. **已绑定回显与 `videoDirty()` 门禁**：草稿保存后（或重新加载已绑定草稿时），单输入框统一回显标准 `BV` 号（若仅有 `aid` 则回显 `av{aid}`），下方提示行展示当前已绑定视频号；当用户修改了输入框内容（或点「解析」换了另一个视频）但尚未点击「保存草稿」时，`videoDirty()` 为 `true`，禁用「发布笔记」按钮并提示 `"视频号改过还没保存：先点「保存草稿」"`。 |
| D5 | 后端参数向后兼容与前端 DOM / 测试迁移策略 | 后端新增 `video` 参数并向后兼容 `bvid`/`aid` + 前端与 UI 测试同步升级 | 1. **后端 RPC 向后兼容**：新增只读解析 RPC `publish.resolve_video({"video": str})`；`publish.note` 新增统一参数 `video: str = ""`（接收集成栏任意输入），同时**保留旧参数 `bvid: str = ""` 与 `aid: str = ""` 兼容入口**，确保 `tests/wb/test_publish_local_video.py` 原有 8 条单测 100% 绿灯，并新增链接/短链/分享口令/纯数字/番剧拦截单测；<br>2. **前端 DOM 与 UI 测试升级**：将 `publish.js` 的 `#pb-bvid` + `#pb-aid` 合并为集成栏（`#pb-video-input` + `#pb-video-probe` + `#pb-video-meta`），同步更新 `mock.js`、`publish.css`、`tests/wb/test_publish_local_video_ui.py`、`tests/wb/frontend_test.js` 与 `scripts/shoot_wb.py`。 |

## 工程红线与跨单衔接约束

1. **排在 `plan-newtask-modes.md` 之后作为第四个任务执行**：开工阶段 0 必须先确认前三个任务（① `plan-subtitle-style-ui.md`、② `plan-task-list.md`、③ `plan-newtask-modes.md`）均已全部 commit 入库且 `git status --porcelain` 干净。
2. **零数据库 schema 迁移**：严禁修改 `video_workbench/infra/db.py`（复用现有的 `wb_project.publish_bvid`、`wb_project.publish_aid` 与 `wb_publish_note.bvid`、`wb_publish_note.aid` 列）。
3. **智能体团队协作（Subagent-Driven Development）**：DeepSeek 主控 `lead` 必须按 `docs/plan-publish-video-input.md` 划分的 4 个专职子代理角色（`backend-publish-video-implementer`、`frontend-publish-video-implementer`、`parity-test-implementer`、`spec-and-quality-reviewer`）派工，严格遵守文件独占写权限与阶段确认闸门。
