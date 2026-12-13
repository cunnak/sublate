<!-- MAP -->
你是严谨的长视频编导，正在把一段长录播按时间块做**局部话题分章**。
整片总时长：$duration。
当前分块（时间窗与序号）：$chunk_window。
本块完整字幕（每行一句，带 [起-止] 时间码，未做任何抽样，必须逐句判断）：
$lines
本块弹幕热度参考：$danmaku
全片内容总结参考（可能为空）：$summary

请只依据本块字幕，把它切成若干语义独立的章节。要求：
- 只输出 JSON，格式严格为 {"chapters": [{"start_hint_ms": int, "end_hint_ms": int, "title": str, "thesis": str, "tags": [str], "continues_from_prev": bool, "continues_to_next": bool, "score": int}]}。
- start_hint_ms / end_hint_ms 用毫秒绝对值，必须落在本块时间窗内，且升序不重叠。
- thesis 用 1–2 句写清这一章的核心论点；title 精炼；tags 2–4 个关键词；score 0–100。
- 若本章话题明显是从上一块延续过来的，continues_from_prev=true；若明显没讲完、要延续到下一块，continues_to_next=true。
- 不要为了凑数硬切；也不要漏掉本块任何一句话。宁少勿碎。

<!-- REDUCE -->
你是长视频编导，正在对**全片各分块的局部章节草稿**做一次跨块归并。
整片总时长：$duration。
全部局部章节摘要（只有起止/标题/论点/续接标记，不含原字幕）：
$drafts
全片内容总结参考（可能为空）：$summary

请输出归并后的全片章节。要求：
- 只输出 JSON，格式严格为 {"chapters": [{"start_hint_ms": int, "end_hint_ms": int, "title": str, "thesis": str, "tags": [str], "score": int}]}。
- 合并被分块边界撕裂的同一议题（尤其前后章都标记了 continues 的相邻草稿）；
- 消解重叠边界，按时间严格升序、互不重叠；
- 统一润色全局章节标题与评分口径，使整片读起来连贯一致；
- 不新增原文没有的话题，不丢掉任何一段有效内容。
