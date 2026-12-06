---
name: videoworkbench
description: 通过 VideoWorkbench 的 MCP stdio 服务把一条视频跑完整条流水线——入库、转录、LLM 总结、导出 Obsidian Markdown 笔记、交付达芬奇/FCPXML 剪辑时间轴。当用户要求总结 B 站/YouTube 视频、给本地视频出文字稿、把视频整理成笔记或剪出成片时间轴时使用。
---

# VideoWorkbench MCP

把工作台已有的 RPC 面翻译成 12 个 MCP 工具。业务校验、状态机、并发规则全在
`video_workbench/app/service.py` 里，这一层只做参数改名与结果包装——所以**工具不会
替你做业务判断**，它只会如实报告"现在能不能做"和"接下来该调谁"。

## 一、两条红线（违反就等于用错了这个服务）

1. **stdio 零端口。** 通信只走 stdin/stdout，一行一条 JSON-RPC 2.0 消息。
   服务不监听任何 TCP/HTTP/WS 端口，也不允许为调试顺手起一个——桌面壳的
   "零端口、只走 Named Pipe"不变量在这里同样成立。日志一律走 stderr：
   **stdout 里出现任何非 JSON 行，客户端就会把整条连接判成协议错误**，
   而且错得随机（取决于谁先刷缓冲）。
2. **零发布能力。** 工具表里不存在 `publish.*` / 评论 / 撤回 / `bili_post`
   这类工具，而且不许加。发布是不可逆的对外动作，属于桌面端人工确认的链路，
   不交给 Agent。你能做的最远一步是"把成品导出到本地目录"，把文件交给用户，
   由用户自己决定发不发。

## 二、怎么拉起

开发态（仓库根执行，无需安装）：

```json
{
  "mcpServers": {
    "videoworkbench": {
      "command": "python",
      "args": ["-m", "video_workbench.mcp_server"]
    }
  }
}
```

- 指定配置文件：`args: ["-m", "video_workbench.mcp_server", "--config", "<path>"]`。
  不给就用工作台的默认配置。
- 打包态：`VideoWorkbenchSidecar.exe --mcp`，或安装目录里的
  `resources\\videoworkbench-mcp.cmd`（它就是这条命令的垫片，转发全部参数）。
- `-h` / `--help` 只往 stderr 打一行 usage；未知参数退出码 2。

握手是懒的：`initialize` / `tools/list` / `ping` **不建库、不写盘**。
真正的第一次业务调用才装配 service。

## 三、第一步永远是 `get_workbench_info`

不要一上来就 `ingest_video`。先体检——它一次性告诉你环境缺什么、有多少项目、
默认交付通道是哪个：

```json
{ "name": "get_workbench_info", "arguments": {} }
```

返回里先看 `readiness`：

| 字段 | 含义 |
|---|---|
| `ready` | **没有阻塞项**才为 true（判据是 `app.onboard(runtime="electron")` 返回的 `blocking` 列表为空，不是"全部步骤都做完"） |
| `blocking_steps` | 真正挡路的那几步（id 列表），空数组就是齐了 |
| `optional_steps` | 没做完但**不挡路**的步骤（`bili` 登录 / `llm` 端点 / `cuda` 加速这类），每项带 `id` `status` `title` `hint`；不影响 `ready` |
| `setup_done` / `setup_total` | 引导进度（`ok_count` / `total`，含可选步骤，所以可能长期不满） |
| `first_run` | 是否首次运行 |
| `project_total` | 库里已有项目数 |
| `default_channel` | `export_nle` 不给 channel 时用的那个 |
| `deps` | 依赖探测结果（ffmpeg / ASR 等） |

再看 `next_action`，它是**机器可读**的对象，别去解析中文提示：

- `kind="onboard"`：环境没配好。`step` / `title` / `hint` / `action` 说明缺哪一步，
  这一步必须让用户在桌面端完成（配模型端点、装 ffmpeg 之类），MCP 侧没有对应工具。
- `kind="ingest"`：环境 OK 但一个项目都没有 → 调 `ingest_video`。
- `kind="list"`：都就绪 → 调 `list_projects` 挑一个 `project_id`。

`next_action` 可能多带一个 `note`：当 `llm` 端点还没配、但没到挡路程度时，
`kind` 仍是 `ingest` / `list`，同时附带一句提醒"能导入能浏览，但 `summarize_video`
会失败"。看到 `note` 不要当成阻塞项，也不要因此放弃后面的步骤。

## 四、12 个工具

顺序即 `tools/list` 的顺序。参数名逐字照抄，不要自己起别名。

| 工具 | 必填 | 主要可选参数 | 作用 |
|---|---|---|---|
| `get_workbench_info` | — | — | 环境体检 + 冷启动引导 |
| `list_projects` | — | `query` `limit`(1-200) `offset` `stage` `sort` `archived` `collection` `group` | 列项目 |
| `get_project` | `project_id` | `include_transcript_preview` | 单项目详情（字幕/总结只给概要） |
| `ingest_video` | — | `file_path` `url` `quality` `items` `backend` `recursive` `wait_seconds` | 入库本地文件或下载链接 |
| `transcribe_video` | `project_id` | `model` `language` `device` `wait_seconds` | 起转录任务 |
| `summarize_video` | `project_id` | `role` `model` `use_danmaku` `extra_prompt` `summary_language` `wait_seconds` | 起 LLM 总结任务 |
| `extract_clips` | `project_id` | `mode` `kinds` `count` `refine` `require_summary` `kind` `start_ms` `end_ms` `title` `align` `wait_seconds` | 挑片候选 / 手工建候选 |
| `export_subtitle` | `project_id` | `formats` `mode` `height` `style_id` `language` `out_dir` `strip_punctuation` `wait_seconds` | 导出 srt/ass/vtt（`mode` 为 `soft`/`hard` 时起异步任务） |
| `export_nle` | `project_id` | `channel` `candidate_id`/`clip_id` `candidate_ids`/`clip_ids` `order_mode` `place_in_app` `out_dir` `with_subtitle` `wait_seconds` | 交付剪辑工程（**始终异步**） |
| `export_markdown_note` | — | `project_id` `collection_id` `summary_id` `include_frames` `max_frames` `format` `out_dir` | 导出 Obsidian 笔记 |
| `get_job_status` | `job_id` | — | 查任务 |
| `cancel_job` | `job_id` | — | 取消任务 |

几条容易踩的：

- **`ingest_video` 必须二选一**：`file_path` 或 `url`，两个都给、都不给都会
  报 `-32602`。给 `file_path` 是同步导入，直接拿 `project_id`；
  给 `url` 是起下载任务，拿 `job_id`。
- **`export_markdown_note` 是唯一没有必填项的工具**，但 `project_id` 与
  `collection_id` 至少给一个，否则 `-32602`。`include_frames` 默认 **true**
  （会把帧图嵌进笔记，慢且费磁盘；只要文字就先显式关掉）。
- **`export_nle` 的 `out_dir` / `with_subtitle` 是预留位**：接受、回显在
  `not_forwarded` 里，但这一版不转发。别以为设了就会生效。
- **`summarize_video` 的 `extra_prompt` / `summary_language` 真实生效**，不再只是回声。
  `extra_prompt` 是**布尔开关**（对应 `config.llm.extra_prompt`，即"大概率管用"那套模板），
  不是自由文本：传字符串是参数错（`-32602`）。显式传 `false` 是**明确的关掉**，会覆盖配置里
  开着的那一项——别把"关掉"读成"没传"，不传才是跟配置走。
  `summary_language` 取 `follow_ui` / `source` / `zh-CN` / `en-US`（空串＝跟配置），非法值
  由 `summary.start` 抛 `VALIDATION`。**选定的语言会记在这一版总结上**，之后
  `export_markdown_note` 导出的标题、小标题、时间轴、页脚都跟着它走；历史中文总结没有这个
  记录，仍然按中文导出。
- **`get_project` 与 `export_markdown_note` 不会把总结正文灌给你**：
  前者只给版本数与用量，后者落成文件。要看正文就读导出的文件。

## 五、完整闭环：入库 → 转录 → 总结 → 笔记 + 时间轴

异步（返回 `job_id`，要自己轮询）的是这 6 处：`ingest_video`（`url` 模式）、
`transcribe_video`、`summarize_video`、`extract_clips`（`mode="analyze"`）、
`export_subtitle`（仅 `mode="soft"` / `"hard"`）、`export_nle`（**始终**异步）。
**只有 `export_markdown_note` 是始终同步的**：调用返回即已落盘，没有 `job_id` 可轮。
**不要在同一个工具调用里死等**（除非用 `wait_seconds`，见第六节）。

```text
1. get_workbench_info            → readiness.ready?  next_action.kind?
2. ingest_video(file_path=...)   → project_id（本地导入是同步的）
   或 ingest_video(url=...)      → job_id，轮询到 succeeded 后再取 project_id
3. transcribe_video(project_id)  → job_id
4. summarize_video(project_id)   → job_id
5. extract_clips(mode="analyze") → job_id，产出候选（可选，要剪片才做）
6. export_markdown_note(project_id)      → Obsidian 笔记包（同步，直接拿路径）
   export_nle(project_id, channel="fcpxml") → job_id，轮询到 succeeded 再取产物路径
```

### 5.1 入库

```json
{ "name": "ingest_video", "arguments": { "file_path": "D:/videos/demo.mp4" } }
```

本地导入同步返回：

```json
{ "mode": "local", "project_id": "pj_...", "project_ids": ["pj_..."],
  "count": 1, "imported": 1, "skipped": [], "next_action": "Call transcribe_video(...)" }
```

`file_path` 也可以是**目录**；`recursive` 默认 true 会往下扫。批量导入时
`skipped` 说明哪些被跳过了。

链接下载是异步的：

```json
{ "name": "ingest_video", "arguments": { "url": "https://www.bilibili.com/video/BV...", "quality": "1080P" } }
```

返回 `{ "mode": "download", "job_id": "job_...", "resolution": { "kind", "title", "count", "platform" }, ... }`。
**先轮询这个 job 到 `succeeded`**，从 `result` 里取 `project_id`，再做下一步
（也可以直接给 `wait_seconds` 让它当场等到终态；只有 `url` 模式才起 job，
`file_path` 模式是同步的、没有 `job_id`）。
`backend` 可选 `"ytdlp"` / `"bbdown"`；多 P 视频用 `items`（来自上一次
`download.resolve` 的条目列表）精确指定。

### 5.2 转录

```json
{ "name": "transcribe_video", "arguments": { "project_id": "pj_...", "language": "zh" } }
```

返回 `{ "job_id", "job_ids", "jobs", "count", "skipped", "next_action" }`。
`device` 只能 `""` / `"cpu"` / `"cuda"`；`skipped` 里的项目通常已经有字幕了。

### 5.3 总结

```json
{ "name": "summarize_video", "arguments": { "project_id": "pj_...", "use_danmaku": true } }
```

返回 `{ "job_id", "job", "role", "model", "provider", "segments", "next_action" }`。
`segments` 是喂进去的字幕段数，为 0 说明没字幕，先回去转录。
**总结必须先有字幕**——顺序反了会拿到 `CONFLICT`。

### 5.4 挑片（要出时间轴才做）

```json
{ "name": "extract_clips", "arguments": { "project_id": "pj_...", "mode": "analyze", "count": 6, "require_summary": true } }
```

`mode="analyze"`（默认）起 AI 挑片任务，返回 `job_id`；跑完从 `result` 里拿候选。
`mode="create"` 用显式时间范围手工建一个候选，**同步返回**：

```json
{ "name": "extract_clips", "arguments": { "project_id": "pj_...", "mode": "create",
  "start_ms": 12000, "end_ms": 45000, "title": "开场钩子", "align": "frame" } }
```

返回 `{ "mode": "create", "candidate_id": "...", "candidate": {...}, "next_action": "Call export_nle with this candidate_id to deliver the clip." }`。
`align="frame"` 会把边界吸附到帧。

### 5.5 导出 Obsidian 笔记

```json
{ "name": "export_markdown_note", "arguments": { "project_id": "pj_...", "format": "folder", "include_frames": true, "max_frames": 8 } }
```

- `format`：`"folder"`（默认，直接是一份可拖进 Obsidian 库的目录）或 `"zip"`。
- `include_frames` 默认 true，`max_frames` 控制嵌几张（最小 1）。
- `summary_id` 指定某一版总结；不给就用当前版。
- `collection_id` 换成整份合集导一份。
- `out_dir` 空则落到项目默认导出位置；返回值里的实际路径才是落点，别自己拼。
- **这是唯一始终同步的工具**：返回即已落盘，没有 `job_id`，也没有 `wait_seconds`。

### 5.6 导出达芬奇 / FCPXML 时间轴

```json
{ "name": "export_nle", "arguments": { "project_id": "pj_...", "channel": "fcpxml" } }
```

`channel` 五选一，顺序与能力真源见下表（`tier` 来自
`video_workbench/core/nle.py` 的 `CHANNEL_CAPABILITIES`）：

| channel | 名字 | tier | 时间线 | 字幕轨 | 多片段 | 拷素材 |
|---|---|---|---|---|---|---|
| `fcpxml` | FCPXML 工程 | recommended | ✅ | ❌ | ✅ | ❌ |
| `otio` | 达芬奇 OTIO | recommended | ✅ | ❌ | ✅ | ❌ |
| `premiere_xml` | Premiere XML | recommended | ✅ | ❌ | ✅ | ❌ |
| `bundle` | 通用降级包 | fallback | ❌ | ❌ | ❌ | ✅ |
| `jianying` | 剪映草稿 | legacy | ✅ | ✅ | ❌ | ❌ |

**达芬奇走 `fcpxml` 或 `otio`**——服务没有达芬奇的原生 API，这两个是它能读的
工程格式。`get_workbench_info` 的 `nle.apps.resolve.found` 告诉你本机有没有装
达芬奇，`channels[].note_code` 会区分 `nle.fcpxml.detected`（检测到了）与
`nle.fcpxml.fallback`（没检测到，但文件照样能导入别的软件）。

不给 `channel` 时取 `nle.info` 的 `default_channel`（当前是 `fcpxml`），
**不要在客户端写死通道名**。

选片：单个用 `candidate_id`（或别名 `clip_id`），多个用 `candidate_ids`
（或别名 `clip_ids`），`order_mode` 决定按 `"timeline"` 还是 `"selection"` 排序。
`place_in_app=true` 会顺手塞进目标 NLE（只对检测到的软件有效）。

**`export_nle` 始终是异步的**：`clip.deliver` 每次都 `jobs.submit`，所以顶层一定
返回 `job_id`，工程文件在任务跑完之后才落盘。可以给 `wait_seconds` 让它当场等到
终态，也可以拿 `job_id` 去轮询 `get_job_status`——但**不要**把这次调用当成"已经写好了"。
`out_dir` / `with_subtitle` 仍是预留位（见第四节）。

## 六、`wait_seconds`：把"起任务"和"等一会儿"合成一次调用

收 `wait_seconds` 的就是**全部会起异步 job** 的那 6 个：

| 工具 | 什么时候起 job | 顶层 `job_id` |
|---|---|---|
| `ingest_video` | 只有 `url` 模式 | 有；`file_path` 模式同步返回 `project_id`，没有 job |
| `transcribe_video` | 总是 | 有 |
| `summarize_video` | 总是 | 有 |
| `extract_clips` | 只有 `mode="analyze"` | 有；`mode="create"` 同步返回 `candidate_id` |
| `export_subtitle` | 只有 `mode="soft"` / `"hard"` | 有；`mode="none"` 同步写完文件且 `job_id: ""` |
| `export_nle` | **总是**（`clip.deliver` 每次都 `jobs.submit`） | 有 |

**只有 `export_markdown_note` 始终同步**：没有 `job_id`，也没有 `wait_seconds` 参数，
文件在调用返回时已经落盘。

- 默认 **0**：立刻返回 `job_id`，不等。
- 上限 **120**，超了自动钳到 120；负数、`NaN` 一律按 0 处理；非数字报 `-32602`。
- 等待期间每 0.25 秒读一次任务；全部到终态（`succeeded` / `failed` / `canceled`）
  就返回**终态载荷**：`timed_out: false`、真实 `result` / `error_code` /
  `error_message`、以及一句不再叫人轮询的 `next_action`。任务失败时整条工具结果
  还会翻成 `isError: true`（失败不会伪装成一次成功调用）。
- **超时绝不取消任务。** 返回的载荷会变成：

```json
{ "status": "running", "job_id": "job_...", "progress": 0.42, "stage": "...",
  "timed_out": true, "next_action": "Call get_job_status(job_id='job_...') to continue polling." }
```

看到 `timed_out: true` 就接着调 `get_job_status`，**不要重新提交同一个任务**
（那会起第二个 job，白跑一遍）。多个 job 时载荷里还会多 `job_ids` / `jobs`；
其中**任意一个失败，顶层 `status` 就是 `failed`**，`next_action` 指向那个失败的
job id，别只看第一个 job 的结局。

### 6.1 进度刻度：载荷里是 0.0..1.0，通知里是 0..100

同一个数字有两种口径，换算只发生在**一个**地方：

- **工具返回的载荷**（`get_job_status` / 超时载荷 `timeout_payload` / 终态载荷
  `terminal_payload`）里的 `progress` 与后端一致，保持 **`0.0..1.0`**：
  一半是 `0.42`，不是 `42`。
- 只有 `notifications/progress` 通知会换算成 **`0..100`（`total: 100`）**，
  因为 MCP 客户端按百分比画进度条。

传了 `_meta.progressToken` 才会发通知；没有令牌一条都不发。

经验值：转录几分钟到十几分钟，总结几十秒到几分钟，下载看网速。`wait_seconds`
适合"我只想省一次往返"的场景；真要等长任务，老老实实轮询，别把 120 秒当超时上限用。

## 七、出错时怎么读、怎么接

业务错误走 `isError: true`，载荷是四件套：

```json
{ "code": "CONFLICT", "message": "...", "retryable": false,
  "next_action": "Resolve the reported conflict (for example transcribe first), then retry.",
  "detail": "（可选，截断到 800 字符）" }
```

`retryable` 说该不该再来一次，`next_action` 说怎么来。完整对照：

| code | next_action | 怎么办 |
|---|---|---|
| `VALIDATION` | Fix the arguments and call the tool again. | 参数错了，改参数重调 |
| `NOT_FOUND` | Call list_projects for a valid project_id, or get_job_status for a job_id. | id 不存在，先列项目/查任务 |
| `CONFLICT` | Resolve the reported conflict (for example transcribe first), then retry. | 状态机挡住了，比如没字幕就总结 |
| `UNSUPPORTED` | This backend does not expose that operation; check get_workbench_info. | 这个后端没有该能力 |
| `INTERNAL` | Check the server stderr log, then retry. | 服务端内部错，看 stderr |
| `LLM_NOT_CONFIGURED` | Configure the model endpoint in the workbench settings, then retry. | 让用户在桌面端配模型端点 |
| `CANCELED` | The job was canceled; start it again if it is still needed. | 被取消了，需要就重起 |
| `INTERRUPTED` | The job was interrupted; call the same tool again to restart it. | 中断了，**用同一个工具重调** |
| `PROCESS_FAILED` | Inspect the job error message and the stderr log, then retry. | 子进程挂了（ffmpeg/asr），看 job 的 `error_message` |
| `IO` | Check the path and the free space, then retry. | 路径或磁盘满 |
| `NETWORK` | Check the network connection, then retry. | 网络问题 |
| `RATE_LIMITED` | Wait a moment, then retry. | 限流，等一下再来 |
| 其他 | Inspect the error and retry only when 'retryable' is true. | 兜底 |

协议层错误是 JSON-RPC 标准码，**不是** `isError`，读法完全不同：

- `-32700` 解析失败：你发的不是合法 JSON。
- `-32600` 无效请求：缺 `method`，或消息不是对象。
- `-32601` 方法不存在：只认 `initialize` / `ping` / `tools/list` / `tools/call`。
- `-32602` 无效参数：缺必填、类型不对、枚举越界、`wait_seconds` 非数字。
- `-32603` 内部错误。

参数校验是**严格**的：缺必填报 `missing required argument '<key>'`，类型不对报
`argument '<key>' must be <type>`（整数参数传 `true` 也算类型错），枚举越界报
`must be one of (...)`。未知参数会被**静默忽略**——所以拼错参数名不会报错，
只会发现"怎么没生效"，对参数名要逐字核对。

任务失败要读 `get_job_status` 的 `error_code` / `error_message`，那里面才是
真正的失败原因（例如 `finish_reason=length` 这类）。`status="failed"` 之后
不要再轮询，改参数重起。

## 八、关停

客户端断开通常只是关掉 stdin，进程收不到信号。服务在 **stdin EOF /
KeyboardInterrupt / SIGTERM** 三条路上都会把本进程创建过的未终结任务全部
`job.cancel`，再 `service.close()` 回收线程与子进程。

这条保证只覆盖**本进程创建过的** job。所以：不要一边跑着长任务一边随手重启
MCP 服务，否则正在跑的 ffmpeg / asr_worker / yt-dlp 会被一起收掉（这是设计，
不是 bug——留孤儿进程比这更糟）。需要保留长任务时，用 `cancel_job` 之外的方式
确认它已经终结，再断开。
