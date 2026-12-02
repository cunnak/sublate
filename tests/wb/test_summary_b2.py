"""B2-1：只读版本查询 + 自动弹幕（离线单测）。

三条合同：

1. summary.get 带 summary_id 时只读那一版：返回正文/单版 usage，但**不动**
   数据库当前指针，current_id 仍是当前版；越权与不存在各有明确错误码。
2. core/danmaku.py 认 raw deflate / gzip / 明文 XML，去 HTML 实体、按
   高频 TopN + 时间轴抽样、总量封顶 400，缓存原子写入、坏缓存按未命中。
3. _summary_job 自动弹幕：缓存优先，其次同目录 XML，最后 gateway 抓取；
   use_danmaku=False 显式跳过，旧 danmaku 列表仍原样生效；任何失败只记日志。
"""

from __future__ import annotations

import gzip
import html
import json
import sys
import zlib
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import video_workbench.app.service as service_module  # noqa: E402
from video_workbench.core import danmaku as danmaku_core  # noqa: E402

GOOD = {
    "one_line": "这期讲三件事",
    "summary_md": "## 开头\n讲了三件事。",
    "key_points": ["第一件", "第二件"],
    "timeline": [{"t": "00:01", "text": "开场"}],
    "caution": "",
    "comment_short": "一句话：讲了三件事。",
}


def rpc(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is True, out
    return out["data"]


def err(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok") is False, out
    return out["error"]


class FakeCtx:
    def __init__(self):
        self.logs: list[str] = []

    def progress(self, value=None, stage=None, speed=None, eta=None):
        return None

    def log(self, line):
        self.logs.append(line)

    def should_cancel(self):
        return False

    def check_cancel(self):
        return None


class DummyClient:
    model = "stub-summary"
    base_url = "http://stub.local/v1"
    configured = True


class FakeBiliClient:
    """只实现 get_bytes：弹幕抓取在 service 里走的就是这条。"""

    def __init__(self, raw: bytes):
        self.raw = raw
        self.requests: list[tuple[str, dict[str, Any]]] = []

    def get_bytes(self, url: str, params: dict[str, Any] | None = None) -> bytes:
        self.requests.append((url, dict(params or {})))
        return self.raw


def make_project(service, tmp_path: Path, *, bvid: str = "", cid: int = 0) -> dict[str, Any]:
    root = tmp_path / "media" / "UP" / "标题"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="标题",
        up_name="UP",
        root_dir=str(root),
        stage="transcribed",
        bvid=bvid,
        cid=cid or None,
    )
    service.repo.transcript_upsert(
        project["id"],
        segments=[
            {"start_ms": 0, "end_ms": 900, "text": "今天讲三件事"},
            {"start_ms": 1000, "end_ms": 1900, "text": "然后第一件事"},
        ],
        language="zh",
        model="tiny",
        srt_path=str(root / "transcript.srt"),
    )
    return project


def insert_version(service, project_id: str, *, one_line: str, prompt: int, completion: int):
    return service.repo.summary_insert(
        project_id,
        content={"one_line": one_line},
        content_md=f"## 摘要\n{one_line}",
        role="wengao",
        model="stub-summary",
        usage={
            "calls": 1,
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "total_tokens": prompt + completion,
        },
        status="ready",
    )


def patch_summary_run(monkeypatch) -> dict[str, Any]:
    captured: dict[str, Any] = {}

    def fake_run(project, segments, **kwargs):
        captured.update(kwargs)
        return {
            "summary": GOOD,
            "role": kwargs.get("role") or "wengao",
            "model": kwargs.get("model") or "stub-summary",
            "usage": {"calls": 1},
            "calls": 1,
            "notes": [],
        }

    monkeypatch.setattr(service_module.summarizer, "run", fake_run)
    return captured


def prepare_job(service, monkeypatch) -> DummyClient:
    """把总结任务的外围依赖钉住：不抽帧、不建真模型客户端。"""
    service.cfg.collect.frames.enabled = False
    client = DummyClient()
    monkeypatch.setattr(service, "_llm_client", lambda task="summary": client)
    return client


# ------------------------------------------------------------ 只读版本查询


def test_summary_get_reads_one_version_without_moving_current(service):
    project = make_project(service, Path(service.cfg.media_root))
    v1 = insert_version(service, project["id"], one_line="第一版", prompt=100, completion=10)
    v2 = insert_version(service, project["id"], one_line="第二版", prompt=200, completion=20)

    data = rpc(service, "summary.get", {"id": project["id"], "summary_id": v1["id"]})
    assert data["found"] is True
    assert data["summary"]["id"] == v1["id"]
    assert data["summary"]["content"]["one_line"] == "第一版"
    assert data["summary"]["usage"]["prompt_tokens"] == 100
    assert data["current_id"] == v2["id"]
    assert [item["id"] for item in data["versions"]] == [v2["id"], v1["id"]]
    # 全版本累计仍然是 v1+v2，不是"被选中的那一版"
    assert data["totals"]["prompt_tokens"] == 300
    # 数据库当前指针没有被这次只读查询移动
    assert service.repo.summary_latest(project["id"])["id"] == v2["id"]

    current = rpc(service, "summary.get", {"id": project["id"]})
    assert current["summary"]["id"] == v2["id"]
    assert current["current_id"] == v2["id"]


def test_summary_get_rejects_foreign_and_missing_version(service):
    one = make_project(service, Path(service.cfg.media_root))
    other = service.repo.project_create(
        title="别的", root_dir=str(Path(service.cfg.media_root) / "other")
    )
    row = insert_version(service, one["id"], one_line="一版", prompt=1, completion=1)

    foreign = err(service, "summary.get", {"id": other["id"], "summary_id": row["id"]})
    assert foreign["code"] == "VALIDATION"
    missing = err(service, "summary.get", {"id": one["id"], "summary_id": "sum_not_exist"})
    assert missing["code"] == "NOT_FOUND"


def test_summary_get_sends_no_network_request(service):
    project = make_project(service, Path(service.cfg.media_root), bvid="BV1xx", cid=123)
    insert_version(service, project["id"], one_line="一版", prompt=1, completion=1)

    def boom():
        raise AssertionError("summary.get 不该发网络请求")

    service._gateway.client = boom  # type: ignore[method-assign]
    data = rpc(service, "summary.get", {"id": project["id"]})
    assert data["danmaku"]["can_fetch"] is True


def test_summary_get_reports_danmaku_cache_and_enabled_flag(service):
    project = make_project(service, Path(service.cfg.media_root))
    danmaku_core.write_cache(
        project["root_dir"],
        {
            "cid": 0,
            "bvid": "",
            "fetched_at": "2026-01-01T00:00:00",
            "total": 2,
            "hot": 2,
            "sampled": 0,
            "items": ["弹幕一", "弹幕二"],
        },
    )
    data = rpc(service, "summary.get", {"id": project["id"]})
    status = data["danmaku"]
    assert status["available"] is True
    assert status["cached"] is True
    assert status["count"] == 2
    assert status["source"] == "cache"
    assert "已缓存 2 条弹幕" in status["note"]

    service.cfg.collect.danmaku.enabled = False
    data = rpc(service, "summary.get", {"id": project["id"]})
    assert data["danmaku"]["enabled"] is False
    assert data["danmaku"]["note"].startswith("自动弹幕已关闭")


def test_summary_get_reports_local_video_without_danmaku(service):
    project = make_project(service, Path(service.cfg.media_root))
    data = rpc(service, "summary.get", {"id": project["id"]})
    status = data["danmaku"]
    assert status["can_fetch"] is False
    assert status["source"] == "none"
    assert "本地视频无 B 站弹幕" in status["note"]


# ------------------------------------------------------------ XML 解析与缓存


def xml_bytes(entries: list[tuple[float, str]]) -> bytes:
    body = "".join(
        f'<d p="{stamp},1,25,16777215,0,0,0,0">{html.escape(text, quote=False)}</d>'
        for stamp, text in entries
    )
    return f'<?xml version="1.0" encoding="UTF-8"?><i>{body}</i>'.encode("utf-8")


def raw_deflate(data: bytes) -> bytes:
    compressor = zlib.compressobj(9, zlib.DEFLATED, -zlib.MAX_WBITS)
    return compressor.compress(data) + compressor.flush()


def test_parse_accepts_raw_deflate_gzip_and_plain():
    entries = [(1.5, "前排"), (10.0, "好听"), (65.0, "一小时")]
    xml = xml_bytes(entries)
    for raw in (raw_deflate(xml), gzip.compress(xml), xml):
        assert danmaku_core.parse_bytes(raw) == entries


def test_parse_unescapes_html_entities_and_strips_tags():
    raw = xml_bytes([(3.2, "<笑> & 好")])
    assert danmaku_core.parse_bytes(raw) == [(3.2, "<笑> & 好")]
    assert danmaku_core.parse_bytes(b"not xml at all") == []


def test_build_payload_samples_hot_and_timeline_and_caps_items():
    entries = [(float(i), f"第{i}条") for i in range(100)]
    entries += [(float(i), "名场面") for i in range(5)]
    payload = danmaku_core.build_payload(
        danmaku_core.parse_bytes(xml_bytes(entries)),
        hot_items=2,
        sample_items=5,
        max_items=20,
    )
    assert payload["total"] == 105
    assert payload["hot"] >= 1
    assert any("名场面" in item and "出现 5 次" in item for item in payload["items"])
    assert any(item.startswith("[") for item in payload["items"])
    assert len(payload["items"]) <= 20

    many = [(float(i), f"唯一{i}") for i in range(1000)]
    capped = danmaku_core.build_payload(many, hot_items=400, sample_items=400, max_items=9999)
    assert len(capped["items"]) == danmaku_core.MAX_ITEMS_CAP == 400


def test_cache_round_trip_is_atomic_and_damaged_cache_is_miss(tmp_path):
    payload = danmaku_core.build_payload([(1.0, "a"), (2.0, "b")], max_items=8)
    path = danmaku_core.write_cache(tmp_path, payload)
    assert path.name == "danmaku.json"
    assert not list(tmp_path.glob("*.tmp")), "写完不许留临时文件"
    loaded = danmaku_core.read_cache(tmp_path)
    assert loaded is not None
    assert loaded["items"] == payload["items"]
    assert loaded["total"] == 2

    (tmp_path / "danmaku.json").write_text("{bad json", encoding="utf-8")
    assert danmaku_core.read_cache(tmp_path) is None
    (tmp_path / "danmaku.json").write_text(json.dumps({"items": []}), encoding="utf-8")
    assert danmaku_core.read_cache(tmp_path) is None


# ------------------------------------------------------------ 自动弹幕


def test_summary_job_auto_uses_cached_danmaku(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    prepare_job(service, monkeypatch)
    captured = patch_summary_run(monkeypatch)
    danmaku_core.write_cache(
        project["root_dir"],
        {
            "cid": 0,
            "bvid": "",
            "fetched_at": "2026-01-01T00:00:00",
            "total": 2,
            "hot": 2,
            "sampled": 0,
            "items": ["弹幕一", "弹幕二"],
        },
    )
    ctx = FakeCtx()
    service._summary_job(ctx, {"project_id": project["id"], "kind": "fresh", "role": "wengao"})
    assert captured["danmaku"] == ["弹幕一", "弹幕二"]
    assert any("已复用本地缓存弹幕 2 条" in line for line in ctx.logs)


def test_summary_job_fetches_danmaku_and_caches_it(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path, bvid="BV1xx", cid=123)
    prepare_job(service, monkeypatch)
    captured = patch_summary_run(monkeypatch)
    fake = FakeBiliClient(xml_bytes([(1.0, "好听"), (2.0, "好听"), (3.0, "名场面")]))
    monkeypatch.setattr(service._gateway, "client", lambda: fake)
    ctx = FakeCtx()
    service._summary_job(ctx, {"project_id": project["id"], "kind": "fresh", "role": "wengao"})
    assert fake.requests and fake.requests[0][1] == {"oid": 123}
    assert captured["danmaku"]
    assert any("好听（出现 2 次）" in item for item in captured["danmaku"])
    assert any("已自动附带" in line for line in ctx.logs)
    assert danmaku_core.read_cache(project["root_dir"]) is not None


def test_summary_job_use_danmaku_false_skips_and_legacy_list_still_works(
    service, tmp_path, monkeypatch
):
    project = make_project(service, tmp_path, bvid="BV1xx", cid=123)
    prepare_job(service, monkeypatch)
    captured = patch_summary_run(monkeypatch)
    danmaku_core.write_cache(
        project["root_dir"],
        {
            "cid": 0,
            "bvid": "",
            "fetched_at": "",
            "total": 1,
            "hot": 1,
            "sampled": 0,
            "items": ["不该出现"],
        },
    )
    monkeypatch.setattr(
        service,
        "_summary_danmaku",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("不该调用")),
    )
    ctx = FakeCtx()
    service._summary_job(
        ctx,
        {"project_id": project["id"], "kind": "fresh", "role": "wengao", "use_danmaku": False},
    )
    assert captured["danmaku"] is None
    assert any("已关闭自动弹幕" in line for line in ctx.logs)

    captured.clear()
    service._summary_job(
        ctx,
        {
            "project_id": project["id"],
            "kind": "fresh",
            "role": "wengao",
            "danmaku": ["旧调用的一条"],
        },
    )
    assert captured["danmaku"] == ["旧调用的一条"]
    assert any("附带你提供的 1 条弹幕" in line for line in ctx.logs)


def test_summary_job_degrades_when_fetch_fails_or_xml_is_empty(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path, bvid="BV1xx", cid=123)
    prepare_job(service, monkeypatch)
    captured = patch_summary_run(monkeypatch)
    ctx = FakeCtx()

    class Broken:
        def get_bytes(self, url, params=None):
            raise ConnectionError("断网")

    monkeypatch.setattr(service._gateway, "client", lambda: Broken())
    service._summary_job(ctx, {"project_id": project["id"], "kind": "fresh", "role": "wengao"})
    assert captured["danmaku"] is None
    assert any("弹幕拉取失败，已仅用字幕继续" in line for line in ctx.logs)

    fake = FakeBiliClient(b"<html>no danmaku</html>")
    monkeypatch.setattr(service._gateway, "client", lambda: fake)
    service._summary_job(ctx, {"project_id": project["id"], "kind": "fresh", "role": "wengao"})
    assert captured["danmaku"] is None
    assert any("没有弹幕或弹幕解析为空" in line for line in ctx.logs)


def test_summary_job_reuses_local_xml_without_network(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path, bvid="BV1xx", cid=123)
    prepare_job(service, monkeypatch)
    captured = patch_summary_run(monkeypatch)
    Path(project["root_dir"], "弹幕.xml").write_bytes(xml_bytes([(1.0, "本地一条")]))
    monkeypatch.setattr(
        service._gateway, "client", lambda: (_ for _ in ()).throw(AssertionError("不该走网络"))
    )
    ctx = FakeCtx()
    service._summary_job(ctx, {"project_id": project["id"], "kind": "fresh", "role": "wengao"})
    assert captured["danmaku"]
    assert any("本地一条" in item for item in captured["danmaku"])
    assert any("同目录弹幕文件" in line for line in ctx.logs)
    assert danmaku_core.read_cache(project["root_dir"]) is not None


def test_summary_start_forwards_use_danmaku(service, tmp_path, monkeypatch):
    project = make_project(service, tmp_path)
    service.cfg.override_llm(base_url="http://stub.local/v1", api_key="sk-test", model="stub")
    monkeypatch.setattr(service, "_llm_client", lambda task="summary": DummyClient())
    seen: dict[str, Any] = {}

    def submit(job_type, project_id=None, payload=None):
        seen.update(payload or {})
        return {"id": "job_stub"}

    monkeypatch.setattr(service.jobs, "submit", submit)
    data = rpc(service, "summary.start", {"project_id": project["id"], "use_danmaku": False})
    assert data["job"]["id"] == "job_stub"
    assert seen["use_danmaku"] is False

    seen.clear()
    rpc(service, "summary.start", {"project_id": project["id"]})
    assert seen["use_danmaku"] is None
