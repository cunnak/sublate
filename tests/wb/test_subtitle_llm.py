"""字幕 LLM 优化的纯函数测试（P2-04）。

这个模块最该被测试的不是"模型好不好"，而是**模型说错话时我们怎么办**：
解析烂了、编了新行、偷偷扩写、偷偷删内容。每一条都必须退回原文，
而不是把半截结果写进用户字幕。
"""

from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from video_workbench.core import subtitle_llm as ollm
from video_workbench.core import subtitles as subs
from video_workbench.infra.llm import ChatClient, ChatError
from video_workbench.infra.subtitle_cache import SubtitleCache


def segs(*texts):
    out = []
    for i, text in enumerate(texts):
        out.append(
            {"id": f"s{i + 1}", "start_ms": i * 1000, "end_ms": i * 1000 + 900, "text": text}
        )
    return out


class StubClient:
    """按顺序吐预先准备好的回复；回复可以是 str，也可以是异常。"""

    def __init__(self, replies):
        self.replies = list(replies)
        self.model = "stub-model"
        self.base_url = "http://stub"
        self.calls = []
        self.kwargs_list = []

    @property
    def configured(self):
        return True

    def require(self):
        return None

    def chat(self, messages, **kwargs):
        self.calls.append(messages)
        self.kwargs_list.append(kwargs)
        if not self.replies:
            return "[]"
        item = self.replies.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


# ---------------------------------------------------------------- prompt


def test_prompt_contains_every_id_and_no_placeholder_left():
    items = segs("嗯那个", "我们今天讲三件事")
    text = ollm.build_prompt(items)
    assert "$count" not in text and "$lines" not in text and "$reference" not in text
    assert "s1" in text and "s2" in text
    assert "共 2 条" in text


def test_split_batches_keeps_order_and_last_short_batch():
    items = segs(*[f"第{i}句" for i in range(7)])
    groups = ollm.split_batches(items, 3)
    assert [len(g) for g in groups] == [3, 3, 1]
    assert groups[0][0]["id"] == "s1" and groups[-1][0]["id"] == "s7"


def test_split_batches_treats_zero_size_as_default():
    """0 不该切成"每行一批"，那是把 batch_size 当开关用了。"""
    assert len(ollm.split_batches(segs("a", "b"), 0)) == 1


# ---------------------------------------------------------------- 解析


def test_parse_accepts_plain_array():
    out = ollm.parse_reply('[{"id":"s1","text":"你好。"}]')
    assert out == {"s1": "你好。"}


def test_parse_accepts_fenced_and_chatty_reply():
    raw = '好的，这是结果：\n```json\n[{"id":"s1","text":"你好。"}]\n```\n以上。'
    assert ollm.parse_reply(raw) == {"s1": "你好。"}


def test_parse_rejects_empty_reply():
    with pytest.raises(ChatError) as err:
        ollm.parse_reply("   ")
    assert err.value.code == "LLM_BAD_RESPONSE"


def test_parse_rejects_non_json():
    with pytest.raises(ChatError):
        ollm.parse_reply("抱歉，我无法处理。")


def test_parse_keeps_empty_text_for_merge():
    out = ollm.parse_reply('[{"id":"s1","text":"你好"},{"id":"s2","text":""}]')
    assert out["s2"] == ""


# ---------------------------------------------------------------- 校验


def test_check_batch_ok_for_reasonable_edit():
    before = segs("嗯那个我们今天讲三件事", "然后然后第二件事")
    after = {"s1": "我们今天讲三件事。", "s2": "第二件事。"}
    assert ollm.check_batch(before, after) == []


def test_check_batch_flags_missing_and_extra_ids():
    problems = ollm.check_batch(segs("a", "b"), {"s1": "a。"})
    assert any("缺少行" in p for p in problems)
    problems = ollm.check_batch(segs("a"), {"s1": "a。", "s9": "x"})
    assert any("多出" in p for p in problems)


def test_check_batch_flags_expansion_and_loss():
    before = segs("好")
    problems = ollm.check_batch(before, {"s1": "这是一段模型自己编出来的很长很长的话。"})
    assert any("扩写" in p for p in problems)
    before = segs("我们今天来讨论一个非常重要而且复杂的问题")
    problems = ollm.check_batch(before, {"s1": "重要"})
    assert any("丢内容" in p for p in problems)


def test_check_batch_flags_newline_and_too_long():
    assert any("换行" in p for p in ollm.check_batch(segs("a"), {"s1": "a\nb"}))
    long_text = "啊" * (ollm.MAX_CHARS + 5)
    assert any("太长" in p for p in ollm.check_batch(segs(long_text), {"s1": long_text}))


def test_check_batch_allows_empty_for_merge():
    assert ollm.check_batch(segs("嗯", "正文"), {"s1": "", "s2": "正文。"}) == []


# ---------------------------------------------------------------- 变化与应用


def test_build_changes_only_keeps_real_diffs():
    before = segs("嗯那个", "已正确")
    after = {"s1": "那个", "s2": "已正确。"}
    changes = ollm.build_changes(before, after)
    assert [c["id"] for c in changes] == ["s1", "s2"]
    assert changes[0]["before"] == "嗯那个" and changes[0]["after"] == "那个"
    assert changes[0]["kind"] == "text"


def test_build_changes_marks_empty_as_merge():
    changes = ollm.build_changes(segs("嗯"), {"s1": ""})
    assert changes[0]["kind"] == "merge"


def test_apply_changes_writes_text_and_merges_empty_into_previous():
    before = segs("今天讲三件事", "嗯", "第一件")
    changes = [
        {"id": "s1", "before": "今天讲三件事", "after": "今天讲三件事。", "kind": "text"},
        {"id": "s2", "before": "嗯", "after": "", "kind": "merge"},
    ]
    out = ollm.apply_changes(before, changes)
    assert [s["text"] for s in out] == ["今天讲三件事。", "第一件"]
    # 合并只吃掉被并走那段的终点，不挪后一段的起点
    assert out[0]["start_ms"] == 0
    assert out[0]["end_ms"] == 1900
    assert out[1]["start_ms"] == 2000


def test_apply_changes_honours_accepted_subset():
    before = segs("嗯", "啊")
    changes = [
        {"id": "s1", "before": "嗯", "after": "", "kind": "merge"},
        {"id": "s2", "before": "啊", "after": "", "kind": "merge"},
    ]
    out = ollm.apply_changes(before, changes, {"s2"})
    assert [s["text"] for s in out] == ["嗯"]


def test_apply_changes_without_changes_is_noop():
    before = segs("a", "b")
    assert ollm.apply_changes(before, []) == subs.normalize(before)


# ---------------------------------------------------------------- 主流程


def test_optimize_collects_changes_and_reports_progress():
    client = StubClient(
        [
            json.dumps(
                [{"id": "s1", "text": "我们今天讲三件事。"}, {"id": "s2", "text": "第一件事。"}]
            ),
        ]
    )
    progress = []
    out = ollm.optimize(
        segs("嗯那个我们今天讲三件事", "第一件事"),
        client,
        batch_size=10,
        on_progress=lambda done, total: progress.append((done, total)),
    )
    assert out["batches"] == 1 and out["segments"] == 2
    assert out["changed"] == 2 and out["failed"] == []
    assert progress == [(1, 1)]
    assert out["model"] == "stub-model"


def test_optimize_isolates_failed_batch_and_keeps_others():
    """第二批炸了，第一批的改动照样要留着——这是分批的价值。"""
    good = json.dumps([{"id": "s1", "text": "第一段。"}])
    client = StubClient([good, ChatError("LLM_ERROR", "超时了")])
    out = ollm.optimize(segs("第一段", "第二段"), client, batch_size=1)
    assert out["batches"] == 2
    assert [c["id"] for c in out["changes"]] == ["s1"]
    assert len(out["failed"]) == 1 and out["failed"][0]["code"] == "LLM_ERROR"


def test_optimize_marks_bad_reply_as_failed_not_applied():
    client = StubClient(["我觉得这段字幕没问题（但没给 JSON）"])
    out = ollm.optimize(segs("原文"), client)
    assert out["changes"] == []
    assert out["failed"][0]["code"] == "LLM_BAD_RESPONSE"


def test_optimize_cancel_stops_further_batches():
    client = StubClient([json.dumps([{"id": "s1", "text": "第一段。"}])])
    out = ollm.optimize(segs("第一段", "第二段"), client, batch_size=1, cancel=lambda: True)
    assert out["changes"] == []
    assert out["failed"][0]["code"] == "CANCELED"


def test_optimize_requires_client_configuration():
    class Bare(StubClient):
        @property
        def configured(self):
            return False

        def require(self):
            raise ChatError("LLM_NOT_CONFIGURED", "没有配置")

    with pytest.raises(ChatError) as err:
        ollm.optimize(segs("a"), Bare([]))
    assert err.value.code == "LLM_NOT_CONFIGURED"


def test_optimize_rejects_empty_input():
    with pytest.raises(ChatError):
        ollm.optimize([], StubClient([]))


# ---------------------------------------------------------------- 容错与边界增强


def test_check_batch_allows_merging_short_and_long_segments_without_false_expansion():
    short = "今天讲一讲"  # 5 字
    long_seg = "关于大模型在实际应用当中的核心落地方法吧"  # 20 字
    merged = "今天讲一讲关于大模型在实际应用当中的核心落地方法。"  # 25 字
    assert len(short) == 5 and len(long_seg) == 20 and len(merged) == 25

    before = segs(short, long_seg)
    assert ollm.check_batch(before, {"s1": merged, "s2": ""}) == []
    assert ollm.check_batch(before, {"s1": "", "s2": merged}) == []

    # 没有合并且超出原文 2x+8 的真扩写仍必须被拦截
    bloated = "今天讲一讲" + "补充废话" * 6
    problems = ollm.check_batch(before, {"s1": bloated, "s2": long_seg})
    assert any("扩写" in p for p in problems)


def test_apply_changes_carries_leading_empty_start_ms_to_next_segment():
    before = [
        {"id": "s1", "start_ms": 120, "end_ms": 900, "text": "嗯那个"},
        {"id": "s2", "start_ms": 1000, "end_ms": 2500, "text": "我们开始吧"},
        {"id": "s3", "start_ms": 2600, "end_ms": 3400, "text": "第一点"},
    ]
    changes = [
        {"id": "s1", "before": "嗯那个", "after": "", "kind": "merge"},
        {"id": "s2", "before": "我们开始吧", "after": "我们开始吧。", "kind": "text"},
    ]
    out = ollm.apply_changes(before, changes)
    assert [s["text"] for s in out] == ["我们开始吧。", "第一点"]
    assert out[0]["start_ms"] == 120
    assert out[0]["end_ms"] == 2500
    assert out[1]["start_ms"] == 2600


def test_parse_reply_repairs_unescaped_quotes_trailing_comma_and_raw_newline():
    raw_quotes_comma = '[{"id":"s1","text":"他说"别慌"继续做",},]'
    assert ollm.parse_reply(raw_quotes_comma) == {"s1": '他说"别慌"继续做'}

    raw_newline = '[{"id":"s1","text":"第一行\n第二行",}]'
    assert ollm.parse_reply(raw_newline) == {"s1": "第一行\n第二行"}


def test_optimize_forwards_max_tokens_to_client_chat():
    client = StubClient([json.dumps([{"id": "s1", "text": "第一句。"}])])
    ollm.optimize(segs("第一句"), client, max_tokens=8192)
    assert client.kwargs_list[0]["max_tokens"] == 8192


def test_optimize_retries_once_on_bad_response_and_recovers():
    client = StubClient(
        [
            "模型偶尔抽风没返回 JSON",
            json.dumps([{"id": "s1", "text": "第一句。"}, {"id": "s2", "text": "第二句。"}]),
        ]
    )
    out = ollm.optimize(segs("第一句", "第二句"), client, batch_size=10)
    assert len(client.calls) == 2
    assert out["failed"] == []
    assert [c["id"] for c in out["changes"]] == ["s1", "s2"]


def test_optimize_splits_failed_batch_and_rescues_good_half():
    items = segs("第一句", "第二句", "第三句", "第四句")
    client = StubClient(
        [
            "坏 JSON",
            json.dumps([{"id": "s1", "text": "缺行"}]),
            json.dumps([{"id": "s1", "text": "第一句。"}, {"id": "s2", "text": "第二句。"}]),
            "右半边依然坏掉",
        ]
    )
    out = ollm.optimize(items, client, batch_size=10)
    assert [c["id"] for c in out["changes"]] == ["s1", "s2"]
    assert len(out["failed"]) == 1
    assert out["failed"][0]["ids"] == ["s3", "s4"]
    assert out["failed"][0]["code"] == "LLM_BAD_RESPONSE"


def test_optimize_aggregates_failed_record_when_both_halves_fail():
    items = segs("第一句", "第二句", "第三句", "第四句")
    client = StubClient(["坏1", "坏2", "左半失败", "右半失败"])
    out = ollm.optimize(items, client, batch_size=10)
    assert out["changes"] == []
    assert len(out["failed"]) == 1
    assert out["failed"][0]["ids"] == ["s1", "s2", "s3", "s4"]
    assert out["failed"][0]["code"] == "LLM_BAD_RESPONSE"


# ---------------------------------------------------------------- 并发、429 退避、取消与客户端线程安全


def _batch_payload(messages: list[dict]) -> dict[str, str]:
    """从 prompt 末尾那段 id 到文本的 JSON 映射里认出这一批真实输入。

    v2 的输入是 JSON 对象（模板前半段还带一段示例），所以取最后一条计数行
    「共 N 条：」之后的第一个花括号到最后一个花括号，就是真正待处理的字幕。
    """
    content = str(messages[1].get("content") or "")
    tail = content[content.rfind("共 ") :]
    start, end = tail.find("{"), tail.rfind("}")
    if start < 0 or end <= start:
        raise AssertionError(f"无法从 prompt 识别字幕载荷：{content!r}")
    payload = json.loads(tail[start : end + 1])
    return {str(k): str(v) for k, v in payload.items()}


def _batch_first_id(messages: list[dict]) -> str:
    return next(iter(_batch_payload(messages)))


def _good_batch_reply(payload: dict[str, str]) -> str:
    """给每条真实输入补一个句号，作为合格的润色结果。"""
    rows = [{"id": key, "text": f"{text}。"} for key, text in payload.items()]
    return json.dumps(rows, ensure_ascii=False)


class _ConcurrentOptimizeClient:
    model = "stub-concurrent"
    base_url = "http://stub"
    configured = True

    def __init__(self, handler) -> None:
        self._handler = handler
        self._lock = threading.Lock()
        self.active = 0
        self.max_active = 0
        self.called_ids: list[str] = []

    def require(self) -> None:
        return None

    def chat(self, messages, **_kwargs):
        payload = _batch_payload(messages)
        sid = next(iter(payload))
        with self._lock:
            self.called_ids.append(sid)
            self.active += 1
            if self.active > self.max_active:
                self.max_active = self.active
        try:
            reply = self._handler(sid)
        finally:
            with self._lock:
                self.active -= 1
        # handler 只按 id 编排时序（屏障 / 429 / 取消）；正文统一用真实输入重写成
        # 合格润色结果，免得内容校验把并发语义的用例拖红。抛异常的分支照常上抛。
        if isinstance(reply, str):
            return _good_batch_reply(payload)
        return reply


def test_optimize_runs_concurrently_and_preserves_batch_order():
    items = segs("第一句", "第二句", "第三句", "第四句")
    barrier = threading.Barrier(4, timeout=3.0)
    s4_done = threading.Event()

    def handle(sid: str) -> str:
        barrier.wait()
        if sid == "s1":
            # 故意让第一批晚于第四批返回，验证结果仍按原始批次顺序落出
            assert s4_done.wait(timeout=3.0)
        reply = json.dumps([{"id": sid, "text": f"{sid}。"}], ensure_ascii=False)
        if sid == "s4":
            s4_done.set()
        return reply

    client = _ConcurrentOptimizeClient(handle)
    out = ollm.optimize(items, client, batch_size=1, concurrency=4)
    assert client.max_active >= 2
    assert out["failed"] == []
    assert [c["id"] for c in out["changes"]] == ["s1", "s2", "s3", "s4"]


def test_optimize_429_backs_off_to_2_and_recovers():
    items = segs("第一句", "第二句", "第三句", "第四句")
    lock = threading.Lock()
    s1_hits = 0
    logs: list[str] = []
    sleeps: list[float] = []

    def handle(sid: str) -> str:
        nonlocal s1_hits
        if sid == "s1":
            with lock:
                s1_hits += 1
                first = s1_hits == 1
            if first:
                raise ChatError("LLM_RATE_LIMIT", "429", "", 429)
        return json.dumps([{"id": sid, "text": f"{sid}。"}], ensure_ascii=False)

    client = _ConcurrentOptimizeClient(handle)
    out = ollm.optimize(
        items,
        client,
        batch_size=1,
        concurrency=4,
        on_log=logs.append,
        sleep=sleeps.append,
    )
    assert any("降为 2 并发" in msg for msg in logs), logs
    assert any(2.5 <= dt <= 3.1 for dt in sleeps), sleeps
    assert out["failed"] == []
    assert [c["id"] for c in out["changes"]] == ["s1", "s2", "s3", "s4"]


def test_optimize_429_exhausted_isolates_failed_batch():
    items = segs("第一句", "第二句", "第三句", "第四句")
    sleeps: list[float] = []
    logs: list[str] = []

    def handle(sid: str) -> str:
        if sid == "s1":
            raise ChatError("LLM_RATE_LIMIT", "429", "", 429)
        return json.dumps([{"id": sid, "text": f"{sid}。"}], ensure_ascii=False)

    client = _ConcurrentOptimizeClient(handle)
    out = ollm.optimize(
        items,
        client,
        batch_size=1,
        concurrency=4,
        on_log=logs.append,
        sleep=sleeps.append,
    )
    assert len(out["failed"]) == 1
    assert out["failed"][0]["ids"] == ["s1"]
    assert out["failed"][0]["code"] == "LLM_RATE_LIMIT"
    assert [c["id"] for c in out["changes"]] == ["s2", "s3", "s4"]


def test_optimize_concurrent_cancel_stops_unstarted_and_discards_inflight():
    items = segs(*[f"第{i}句" for i in range(1, 9)])
    entered_lock = threading.Lock()
    entered_count = 0
    two_entered = threading.Event()
    release_inflight = threading.Event()
    canceled = threading.Event()

    def handle(sid: str) -> str:
        nonlocal entered_count
        with entered_lock:
            entered_count += 1
            if entered_count >= 2:
                two_entered.set()
        assert release_inflight.wait(timeout=3.0)
        return json.dumps([{"id": sid, "text": f"{sid}。"}], ensure_ascii=False)

    client = _ConcurrentOptimizeClient(handle)
    box: dict[str, object] = {}

    def _run() -> None:
        box["out"] = ollm.optimize(
            items,
            client,
            batch_size=1,
            concurrency=2,
            cancel=canceled.is_set,
        )

    worker = threading.Thread(target=_run, daemon=True)
    worker.start()
    assert two_entered.wait(timeout=3.0)
    canceled.set()
    # 让调度器轮询捕获 cancel() == True 并立起取消标记后，再放行在飞请求晚返回
    time.sleep(0.12)
    release_inflight.set()
    worker.join(timeout=5.0)
    assert not worker.is_alive()

    out = box["out"]
    assert isinstance(out, dict)
    assert len(client.called_ids) < 8
    assert out["changes"] == []
    assert any(item["code"] == "CANCELED" for item in out["failed"])


def test_chat_client_thread_safe_accounting_and_session_id():
    seen_lock = threading.Lock()
    seen_sessions: list[str] = []

    def fake_transport(_url, _body, headers, _timeout):
        with seen_lock:
            seen_sessions.append(headers.get("x-opencode-session", ""))
        payload = {
            "choices": [{"message": {"content": "ok"}}],
            "usage": {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18},
        }
        return 200, json.dumps(payload)

    client = ChatClient(
        base_url="https://opencode.ai/v1",
        api_key="sk-test",
        model="gpt-test",
        transport=fake_transport,
    )
    threads = 12
    calls_per_thread = 4
    barrier = threading.Barrier(threads, timeout=3.0)

    def _worker() -> None:
        barrier.wait()
        for _ in range(calls_per_thread):
            assert client.chat([{"role": "user", "content": "hi"}]) == "ok"

    with ThreadPoolExecutor(max_workers=threads) as pool:
        futs = [pool.submit(_worker) for _ in range(threads)]
        for fut in futs:
            fut.result()

    total_calls = threads * calls_per_thread
    assert client.calls == total_calls
    assert client.prompt_tokens == total_calls * 11
    assert client.completion_tokens == total_calls * 7
    assert client.total_tokens == total_calls * 18
    assert client._session_id.startswith("wb-")
    assert len(seen_sessions) == total_calls
    assert set(seen_sessions) == {client._session_id}


# ---------------------------------------------------------------- v2 相似度门、反馈轮、缓存与导出口径


def test_check_batch_accepts_a_light_polish_that_keeps_the_original_wording():
    before = segs("嗯那个我们今天讲三件事")
    after = {"s1": "我们今天讲三件事。"}
    assert ollm.check_batch(before, after) == []


def test_check_batch_rejects_a_smooth_rewrite_that_lost_the_original_wording():
    before = segs("我们今天要讲的是字幕优化的三个原则")
    after = {"s1": "本期内容围绕字幕处理展开"}
    problems = ollm.check_batch(before, after)
    assert any("相似度" in item and "重写" in item for item in problems), problems


def test_optimize_feeds_bad_reply_problems_back_into_the_next_round():
    items = segs("第一句话", "第二句话")
    client = StubClient(
        [
            '[{"id": "s1", "text": "第一句话。"}]',
            '[{"id": "s1", "text": "第一句话。"}, {"id": "s2", "text": "第二句话。"}]',
        ]
    )
    out = ollm.optimize(items, client, concurrency=1)
    assert out["failed"] == []
    assert len(client.calls) == 2
    feedback = str(client.calls[1][-1].get("content") or "")
    assert "上一轮输出有下面这些问题" in feedback
    assert "缺少行" in feedback


def test_optimize_reuses_cached_result_without_asking_again(tmp_path):
    items = segs("第一句话", "第二句话")
    cache = SubtitleCache(tmp_path)
    good = '[{"id": "s1", "text": "第一句话。"}, {"id": "s2", "text": "第二句话。"}]'
    first = StubClient([good])
    out_first = ollm.optimize(items, first, cache=cache, concurrency=1)
    assert out_first["failed"] == []
    assert len(first.calls) == 1

    second = StubClient([])
    out_second = ollm.optimize(items, second, cache=cache, concurrency=1)
    assert second.calls == []
    assert out_second["changes"] == out_first["changes"]


def test_export_strips_trailing_punctuation_without_touching_stored_segments():
    items = [
        {"id": "s1", "start_ms": 0, "end_ms": 900, "text": "第一句话。"},
        {"id": "s2", "start_ms": 1000, "end_ms": 1900, "text": "第二句话？"},
        {"id": "s3", "start_ms": 2000, "end_ms": 2900, "text": "第三句……"},
        {"id": "s4", "start_ms": 3000, "end_ms": 3900, "text": "第四句话,"},
    ]
    snapshot = [dict(seg) for seg in items]

    ass_plain = subs.format_ass(items)
    ass_strip = subs.format_ass(items, strip_punctuation=True)
    vtt_strip = subs.format_vtt(items, strip_punctuation=True)

    # 只有句号 / 逗号这类收尾标点会被去掉，问号和省略号是语气，必须留着
    assert "第一句话。" in ass_plain
    assert "第一句话。" not in ass_strip
    assert "第一句话" in ass_strip
    assert "第二句话？" in ass_strip
    assert "第三句……" in ass_strip
    assert "第四句话," not in ass_strip

    assert "第一句话。" not in vtt_strip
    assert "第二句话？" in vtt_strip
    assert "第三句……" in vtt_strip

    # 导出格式只是渲染层：传进来的段落一个字都不许被改写
    assert items == snapshot


def test_prompt_is_pure_error_correction_without_merge_or_blanking() -> None:
    text = ollm.load_prompt()

    # 1:1 改错：合并、留空、置空这些动作一个都不许再出现
    assert "合并" not in text
    assert "留空" not in text
    assert "置空" not in text
    # 「间隔超过 3 秒就不合并」那条规则随合并一起下线
    assert "3 秒" not in text and "三秒" not in text
    # 参考信息由 format_reference_block 自己带标签，模板里不许再手写一层
    assert "<reference>" not in text
    assert "</reference>" not in text
    assert "$reference" in text


def test_parse_unwraps_an_items_wrapped_object() -> None:
    raw = json.dumps({"items": [{"id": "s1", "text": "第一句"}, {"id": "s2", "text": "第二句"}]})

    parsed = ollm.parse_reply(raw)

    assert parsed == {"s1": "第一句", "s2": "第二句"}


def test_parse_unwraps_an_id_to_text_mapping() -> None:
    raw = json.dumps({"s1": "第一句", "s2": "第二句"})

    parsed = ollm.parse_reply(raw)

    assert parsed == {"s1": "第一句", "s2": "第二句"}


def test_optimize_reports_thinking_warning() -> None:
    """告警必须读**本轮跑完**的 reasoning_tokens，不能读起跑前的值。

    这里让 reasoning_tokens 从 0 开始、只在 chat() 里涨到 800：谁把
    thinking_warning() 挪回并发段之前，读到的就是 0，这条立刻红。
    """

    class ThinkingStubClient(StubClient):
        def __init__(self, replies):
            super().__init__(replies)
            self.thinking_protocol = "off"
            self.reasoning_tokens = 0

        def chat(self, messages, **kwargs):
            reply = super().chat(messages, **kwargs)
            self.reasoning_tokens += 800
            return reply

    client = ThinkingStubClient([json.dumps([{"id": "s1", "text": "第一句话。"}])])

    out = ollm.optimize(segs("第一句话。"), client, concurrency=1)

    codes = [item["code"] for item in out["warnings"] if isinstance(item, dict)]
    assert codes == ["THINKING_NOT_SUPPRESSED"]
    assert out["warnings"][0]["reasoning_tokens"] == 800
