"""Batch 3（#8 画质防线 + #9 复用/覆盖联动 + #10 B 站逐句字幕复用）专项测试。

全程离线：playurl 探测、媒体元信息探测与下载器均用可注入替身；字幕接口用内存假网关。
"""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from video_workbench.app.errors import WBError
from video_workbench.config import WorkbenchConfig
from video_workbench.core.bili_subs import fetch_raw_segments
from video_workbench.core.downloader import DownloadResult
from video_workbench.core.layout import SIDECAR, build_sidecar, read_sidecar, write_sidecar
from video_workbench.core.proxy import _safe_segment
from video_workbench.core.quality_guard import (
    label_from_resolution,
    parse_playurl_quality,
)
from video_workbench.infra.db import now_iso
from video_workbench.workers import download_worker as W

class FakeCtx:
    def __init__(self):
        self.logs: list[str] = []
    def log(self, line):
        self.logs.append(str(line))
    def progress(self, *a, **k):
        return None
    def check_cancel(self):
        return None
    def should_cancel(self):
        return False


def _payload(bvid="BV1GJ411x7h7", quality="1080P", **extra):
    body = {
        "item": {
            "bvid": bvid,
            "cid": 1001,
            "page": 1,
            "title": "画质防线测试片",
            "aid": 88001,
        },
        "up_name": "测试UP",
        "collection_title": "",
        "quality": quality,
    }
    body.update(extra)
    return body


def _downloader(height: int, *, ext: str = "mp4", calls: list | None = None, seed_bytes: int = 0):
    def run(**kwargs):
        if calls is not None:
            calls.append(kwargs)
        home = Path(kwargs["home"])
        target = home / f"source.{ext}"
        content = b"x" * max(W.MIN_REUSE_BYTES + 4096, seed_bytes)
        target.write_bytes(content)
        return DownloadResult(
            path=target,
            height=height,
            format_id="",
            quality_requested=str(kwargs.get("quality") or ""),
        )

    return run


def _qprober(source_max: str, avail_max: str, logged_in: bool):
    def prober(_b, _c):
        return {
            "source_max_quality": source_max,
            "available_max_quality": avail_max,
            "logged_in": logged_in,
        }

    return prober


def _prober_for(width: int, height: int, duration_ms: int = 60000):
    return lambda _p: SimpleNamespace(
        width=width, height=height, duration_ms=duration_ms, fps=30.0, vcodec="h264", acodec="aac"
    )


def _media_root_from_layout(service, bvid, cid, title="画质防线测试片"):
    from video_workbench.core.layout import allocate

    return allocate(
        service.cfg.media_root,
        up_name="测试UP",
        title=title,
        bvid=bvid,
        cid=cid,
    )


# ------------------------------------------------------------- #8 画质映射与策略


def test_quality_resolution_mapping_landscape_wide_and_vertical():
    assert label_from_resolution(1920, 1080) == "1080P"
    assert label_from_resolution(1280, 720) == "720P"
    assert label_from_resolution(854, 480) == "480P"
    assert label_from_resolution(3840, 2160) == "4K"
    # 电影宽银幕按长边判，不误降到 720P
    assert label_from_resolution(1920, 804) == "1080P"
    assert label_from_resolution(3840, 1608) == "4K"
    # 竖屏按短边与长边协同判
    assert label_from_resolution(1080, 1920) == "1080P"
    assert label_from_resolution(720, 1280) == "720P"
    assert label_from_resolution(480, 854) == "480P"


def test_playurl_truth_mapping_matches_agy_measurements():
    modern = parse_playurl_quality(
        {
            "accept_quality": [112, 80, 64, 32, 16],
            "dash": {"video": [{"id": 16}, {"id": 32}]},
        },
        logged_in=False,
    )
    assert modern["source_max_quality"] == "1080P+" and modern["source_max_qn"] == 112
    assert modern["available_max_quality"] == "480P" and modern["available_max_qn"] == 32
    old = parse_playurl_quality(
        {
            "accept_quality": [32, 16],
            "dash": {"video": [{"id": 16}, {"id": 32}]},
        },
        logged_in=False,
    )
    assert old["source_max_quality"] == "480P" and old["available_max_quality"] == "480P"


def test_download_config_policy_and_subtitle_mode_defaults_and_normalization():
    cfg = WorkbenchConfig()
    assert cfg.download.quality_downgrade_policy == "block"
    assert cfg.download.bili_subtitle_mode == "human_then_ai"
    cfg.apply({"download": {"quality_downgrade_policy": "bogus", "bili_subtitle_mode": "??"}})
    assert cfg.download.quality_downgrade_policy == "block"
    assert cfg.download.bili_subtitle_mode == "human_then_ai"
    cfg.apply({"download": {"quality_downgrade_policy": "warn", "bili_subtitle_mode": "off"}})
    assert cfg.download.quality_downgrade_policy == "warn"
    assert cfg.download.bili_subtitle_mode == "off"


def test_pre_download_block_avoidable_guest_never_downloads(service, tmp_path):
    calls: list = []
    prober = _qprober("1080P+", "480P", False)
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(480, calls=calls),
        quality_prober=prober,
        quality_downgrade_policy="block",
    )
    with pytest.raises(WBError) as excinfo:
        handler(FakeCtx(), _payload())
    assert excinfo.value.code == "AUTH_REQUIRED"
    assert "设置 → 下载与网络" in excinfo.value.message
    assert calls == [], "下载前已确定可避免降级，不应发起下载"
    projects = [
        p for p in service.repo._all("SELECT * FROM wb_project") if p.get("bvid") == "BV1GJ411x7h7"
    ]
    assert len(projects) == 1 and projects[0]["status"] == "failed"
    assert projects[0]["stage"] != "downloaded"


def test_pre_download_prober_failure_is_tolerated(service, tmp_path):
    def broken_prober(_b, _c):
        raise TimeoutError("playurl timeout")

    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(1080),
        quality_prober=broken_prober,
        quality_downgrade_policy="block",
    )
    out = handler(FakeCtx(), _payload())
    assert out["reused"] is False and Path(out["path"]).is_file()


def test_post_download_block_deletes_blurry_file_and_sidecar(service, tmp_path):
    # 下载前探测误报可选 1080P（或前端临时串流异常），实得 480P 走下载后兜底阻断
    prober = _qprober("1080P+", "1080P", False)
    media = tmp_path / "media"
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=media,
        downloader=_downloader(480),
        prober=_prober_for(854, 480),
        quality_prober=prober,
        quality_downgrade_policy="block",
    )
    with pytest.raises(WBError) as excinfo:
        handler(FakeCtx(), _payload())
    assert excinfo.value.code == "AUTH_REQUIRED"
    assert not list(media.rglob("*.mp4")), "阻断后不得残留降级糊片"
    assert not list(media.rglob(SIDECAR)), "阻断后不得留下合法复用侧车"
    project = service.repo._one("SELECT * FROM wb_project WHERE bvid=?", ("BV1GJ411x7h7",))
    assert project["status"] == "failed" and project["stage"] != "downloaded"
    assert [a for a in service.repo.asset_list(project["id"]) if a["kind"] == "source"] == []


def test_post_download_block_logged_in_non_vip_raises_quality_downgraded(service, tmp_path):
    prober = _qprober("4K", "4K", True)
    cookie_file = tmp_path / "ck.txt"
    cookie_file.write_text("fake", encoding="utf-8")
    media = tmp_path / "media"
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=media,
        cookie_provider=lambda: str(cookie_file),
        downloader=_downloader(1080),
        prober=_prober_for(1920, 1080),
        quality_prober=prober,
        quality_downgrade_policy="block",
    )
    with pytest.raises(WBError) as excinfo:
        handler(FakeCtx(), _payload(quality="4K"))
    assert excinfo.value.code == "QUALITY_DOWNGRADED"
    assert "大会员" in excinfo.value.message and "仅告警继续" in excinfo.value.message
    assert not list(media.rglob("*.mp4")) and not list(media.rglob(SIDECAR))


def test_warn_policy_passes_and_marks_quality_downgraded(service, tmp_path):
    prober = _qprober("1080P+", "480P", False)
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(480),
        prober=_prober_for(854, 480),
        quality_prober=prober,
        quality_downgrade_policy="warn",
    )
    out = handler(FakeCtx(), _payload())
    sidecar = read_sidecar(Path(out["path"]).parent / SIDECAR)
    assert sidecar["source_capped"] is False
    assert sidecar["quality_downgraded"] is True
    assert sidecar["source_max_quality"] == "1080P+"
    assert sidecar["quality_actual"] == "480P"
    assert out["quality_downgraded"] is True
    assert out["source_capped"] is False
    assert out["quality_message"]


def test_source_capped_old_480p_passes_in_block_policy(service, tmp_path):
    prober = _qprober("480P", "480P", False)
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(480),
        prober=_prober_for(854, 480),
        quality_prober=prober,
        quality_downgrade_policy="block",
    )
    out = handler(FakeCtx(), _payload(bvid="BV1xx411c7mD", quality="1080P"))
    sidecar = read_sidecar(Path(out["path"]).parent / SIDECAR)
    assert sidecar["source_capped"] is True
    assert sidecar["source_max_quality"] == "480P"
    assert sidecar["quality_downgraded"] is False
    assert service.repo.project_get(out["project_id"])["stage"] == "downloaded"
    assert out["source_capped"] is True
    assert out["quality_downgraded"] is False


# ------------------------------------------------------------- #9 复用校验与覆盖联动


def _write_sidecar_for(root: Path, **extra):
    layout = SimpleNamespace(root=root, sidecar=root / SIDECAR)
    data = build_sidecar(
        bvid="BV1GJ411x7h7",
        cid=1001,
        quality_requested=extra.pop("quality_requested", "1080P"),
        quality_actual=extra.pop("quality_actual", "1080P"),
    )
    data.update(extra)
    write_sidecar(layout, data)
    return root / SIDECAR


def test_existing_is_same_quality_guard(tmp_path):
    root = tmp_path / "dir"
    root.mkdir(parents=True)
    src = root / "source.mp4"
    src.write_bytes(b"v" * (W.MIN_REUSE_BYTES + 10))

    # 旧侧车是 480P，本次要 1080P -> 拒绝复用；不传 quality_requested 保持旧行为
    sc = _write_sidecar_for(root, quality_actual="480P")
    assert W._existing_is_same(src, sc, "BV1GJ411x7h7", 1001, quality_requested="1080P") is False
    assert W._existing_is_same(src, sc, "BV1GJ411x7h7", 1001) is True

    # source_capped=True 老片 480P -> 允许复用不死循环
    _write_sidecar_for(root, quality_actual="480P", source_capped=True, source_max_quality="480P")
    assert W._existing_is_same(src, sc, "BV1GJ411x7h7", 1001, quality_requested="1080P") is True

    # 旧侧车缺 quality_actual -> 走 prober 实测宽高判定
    _write_sidecar_for(root, quality_actual="")
    assert (
        W._existing_is_same(
            src,
            sc,
            "BV1GJ411x7h7",
            1001,
            quality_requested="1080P",
            prober=_prober_for(854, 480),
        )
        is False
    )
    assert (
        W._existing_is_same(
            src,
            sc,
            "BV1GJ411x7h7",
            1001,
            quality_requested="1080P",
            prober=_prober_for(1920, 1080),
        )
        is True
    )

    # 侧车标了 quality_downgraded=True 即使标签写高也不复用
    _write_sidecar_for(root, quality_actual="1080P", quality_downgraded=True)
    assert W._existing_is_same(src, sc, "BV1GJ411x7h7", 1001, quality_requested="1080P") is False


def test_high_quality_redownload_cleans_proxy_and_stale_source_and_preserves_creations(
    service, tmp_path
):
    bvid = "BV1OverwriteB3"
    warn_cfg = SimpleNamespace(
        quality_downgrade_policy="warn",
        bili_subtitle_mode="off",
        youtube_cookies_file="",
        proxy="",
        yt_dlp_path="",
    )
    first_handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(480, ext="mkv"),
        prober=_prober_for(854, 480, duration_ms=50000),
        download_settings=lambda: warn_cfg,
    )
    first = first_handler(FakeCtx(), _payload(bvid=bvid, quality="1080P"))
    pid = first["project_id"]
    old_mkv = Path(first["path"])
    assert old_mkv.suffix == ".mkv" and old_mkv.is_file()

    # 预置 transcript（文件 + DB）、笔记 wb_summary、切片候选 wb_candidate、旧代理文件与 DB 记录
    root = Path(first["path"]).parent
    transcript_items = [
        {"id": "s1", "start_ms": 0, "end_ms": 2000, "text": "既有字幕第一句", "words": []}
    ]
    (root / "transcript.json").write_text(
        json.dumps(
            {"segments": transcript_items, "origin": "asr", "language": "zh"}, ensure_ascii=False
        ),
        encoding="utf-8",
    )
    service.repo.transcript_upsert(
        pid,
        segments=transcript_items,
        language="zh",
        model="whisper",
        srt_path=str(root / "transcript.srt"),
    )
    service.repo._exec(
        "INSERT INTO wb_summary (id, project_id, scope, role, version, content_md, status, created_at)"
        " VALUES (?,?,?,?,?,?,?,?)",
        ("sum_b3_keep", pid, "video", "standard", 1, "用户笔记不可丢", "done", now_iso()),
    )
    service.repo._exec(
        "INSERT INTO wb_candidate (id, project_id, kind, start_ms, end_ms, score, title, source, status, created_at)"
        " VALUES (?,?,?,?,?,?,?,?,?,?)",
        (
            "cand_b3_keep",
            pid,
            "slice",
            1000,
            8000,
            88,
            "切片候选不可丢",
            "manual",
            "draft",
            now_iso(),
        ),
    )

    proxies_root = Path(service._proxy.proxies_root)
    proxies_root.mkdir(parents=True, exist_ok=True)
    proxy_file = proxies_root / f"{_safe_segment(pid, 'project')}_1080_proxy.mp4"
    proxy_file.write_bytes(b"proxy" * 100)
    proxy_asset = service.repo.asset_upsert(pid, "proxy", str(proxy_file))

    cleaner_calls: list[str] = []

    def cleaner(p_id: str):
        cleaner_calls.append(p_id)
        service._clean_bili_overwrite_proxy(p_id)

    sub_calls: list = []

    def fake_sub_fetcher(*args):
        sub_calls.append(args)
        return None

    second_handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(1080, ext="mp4"),
        prober=_prober_for(1920, 1080, duration_ms=61000),
        proxy_cleaner=cleaner,
        bili_subtitle_fetcher=fake_sub_fetcher,
        quality_downgrade_policy="block",
    )
    second = second_handler(FakeCtx(), _payload(bvid=bvid, quality="1080P"))
    assert second["reused"] is False, "480P 脏原片不得被当成 1080P 复用"
    new_mp4 = Path(second["path"])
    assert new_mp4.is_file() and new_mp4.suffix == ".mp4"
    assert not old_mkv.exists(), "扩展名不同的残留旧源视频必须清理"
    assert cleaner_calls == [pid]
    assert not proxy_file.exists(), "旧编辑代理文件必须被删除"
    p_row = service.repo._one("SELECT * FROM wb_asset WHERE id=?", (proxy_asset["id"],))
    assert p_row["status"] == "deleted", "DB 中 proxy 资产记录必须清理（标 deleted）"

    source_assets = [a for a in service.repo.asset_list(pid) if a["kind"] == "source"]
    assert source_assets and all(a["path"] == str(new_mp4) for a in source_assets)
    assert all(int(a["width"]) == 1920 and int(a["height"]) == 1080 for a in source_assets)
    assert all(int(a["duration_ms"]) == 61000 for a in source_assets)

    # 字幕、笔记、候选零丢失；已有 transcript.json 时也不触发平台字幕重拉
    disk_t = json.loads((root / "transcript.json").read_text(encoding="utf-8"))
    assert disk_t["segments"][0]["text"] == "既有字幕第一句"
    assert service.repo.transcript_get(pid)["segments"][0]["text"] == "既有字幕第一句"
    note_row = service.repo._one("SELECT * FROM wb_summary WHERE id=?", ("sum_b3_keep",))
    assert note_row and note_row["content_md"] == "用户笔记不可丢"
    cand_row = service.repo._one("SELECT * FROM wb_candidate WHERE id=?", ("cand_b3_keep",))
    assert cand_row and cand_row["title"] == "切片候选不可丢"
    assert sub_calls == [], "已有 transcript.json 时不应重复拉平台字幕"


def test_source_capped_sidecar_prevents_redownload_loop_on_old_video(service, tmp_path):
    prober = _qprober("480P", "480P", False)
    calls: list = []
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(480, calls=calls),
        prober=_prober_for(854, 480),
        quality_prober=prober,
        quality_downgrade_policy="block",
    )
    first = handler(FakeCtx(), _payload(quality="1080P"))
    second = handler(FakeCtx(), _payload(quality="1080P"))
    assert second["reused"] is True and len(calls) == 1
    assert Path(second["path"]) == Path(first["path"])


# ------------------------------------------------------------- #10 B 站逐句字幕复用

PLAYER_URL = "https://api.bilibili.com/x/player/wbi/v2"


class _SubFakeClient:
    def __init__(self, bodies: dict[str, dict], track_data: dict):
        self.bodies = bodies
        self.track_data = track_data
        self.fetched_urls: list[str] = []

    def get_data(self, url, params=None, signed=False):
        return self.track_data

    def get_json_url(self, url):
        self.fetched_urls.append(url)
        value = self.bodies.get(url)
        if isinstance(value, Exception):
            raise value
        if value is None:
            raise RuntimeError("no such subtitle body")
        return value


class _SubFakeGateway:
    def __init__(
        self,
        tracks: list[dict],
        bodies: dict[str, dict],
        *,
        logged_in: bool = True,
        fail_tracks: bool = False,
    ):
        self._logged_in = logged_in
        self.fail_tracks = fail_tracks
        self.calls: list = []
        self._client = _SubFakeClient(bodies, {"subtitle": {"subtitles": tracks}})

    def is_logged_in(self) -> bool:
        return self._logged_in

    def client(self):
        return self._client

    def get_data(self, url, params=None, action="请求", *, signed=False):
        if self.fail_tracks:
            raise RuntimeError("wbi track list failed")
        self.calls.append((url, dict(params or {}), signed))
        return self._client.get_data(url, params, signed=signed)


def _tracks_payload(n: int, *, prefix: str = "") -> dict:
    body = [
        {
            "from": round(i * 2.0, 3),
            "to": round(i * 2.0 + 1.6, 3),
            "content": f"{prefix}第{i + 1}句字幕正文",
        }
        for i in range(n)
    ]
    return {"body": body}


def test_fetch_raw_segments_keeps_per_line_timing_and_human_first():
    tracks = [
        {"lan": "ai-zh", "lan_doc": "AI 中文", "subtitle_url": "https://sub/ai.json"},
        {"lan": "zh-CN", "lan_doc": "中文（简体）", "subtitle_url": "https://sub/human.json"},
    ]
    gw = _SubFakeGateway(
        tracks,
        {
            "https://sub/human.json": _tracks_payload(25, prefix="人"),
            "https://sub/ai.json": _tracks_payload(40, prefix="A"),
        },
    )
    got = fetch_raw_segments(gw, 88001, 1001, ["zh-CN", "ai-zh"], mode="human_then_ai")
    assert got is not None
    assert got["origin"] == "bili_human" and got["is_ai"] is False and got["lang"] == "zh-CN"
    assert got["line_count"] == 25 and len(got["segments"]) == 25, "严禁 15s/90 字聚合"
    assert got["segments"][1]["start_ms"] == 2000 and got["segments"][1]["text"].endswith(
        "第2句字幕正文"
    )
    assert gw._client.fetched_urls == ["https://sub/human.json"], "有人工轨就不该去拉 AI 轨"

    # 无人工轨才回落 AI
    gw2 = _SubFakeGateway(
        [{"lan": "ai-zh", "lan_doc": "AI", "subtitle_url": "https://sub/ai.json"}],
        {"https://sub/ai.json": _tracks_payload(18, prefix="A")},
    )
    ai_got = fetch_raw_segments(gw2, 88001, 1001, ["zh-CN"], mode="human_then_ai")
    assert ai_got is not None and ai_got["origin"] == "bili_ai" and ai_got["is_ai"] is True
    assert len(ai_got["segments"]) == 18


def test_fetch_raw_segments_human_only_off_unlogged_and_errors_return_none():
    tracks = [
        {"lan": "zh-CN", "lan_doc": "中文", "subtitle_url": "https://sub/h.json"},
        {"lan": "ai-zh", "lan_doc": "AI", "subtitle_url": "https://sub/ai.json"},
    ]
    bodies = {
        "https://sub/h.json": _tracks_payload(5),
        "https://sub/ai.json": _tracks_payload(7),
    }
    gw = _SubFakeGateway(tracks, bodies)
    human_only = fetch_raw_segments(gw, 1, 2, ["zh-CN"], mode="human_only")
    assert human_only is not None and human_only["origin"] == "bili_human"

    ai_only_gw = _SubFakeGateway(
        [{"lan": "ai-zh", "lan_doc": "AI", "subtitle_url": "https://sub/ai.json"}],
        {"https://sub/ai.json": bodies["https://sub/ai.json"]},
    )
    assert fetch_raw_segments(ai_only_gw, 1, 2, ["zh-CN"], mode="human_only") is None
    assert ai_only_gw._client.fetched_urls == [], "human_only 不得下载 AI 字幕正文"

    off_gw = _SubFakeGateway(tracks, bodies)
    assert fetch_raw_segments(off_gw, 1, 2, ["zh-CN"], mode="off") is None
    assert off_gw.calls == [], "off 模式不得请求字幕列表接口"

    guest_gw = _SubFakeGateway(tracks, bodies, logged_in=False)
    assert fetch_raw_segments(guest_gw, 1, 2, ["zh-CN"], mode="human_then_ai") is None
    assert guest_gw.calls == [] and guest_gw._client.fetched_urls == []

    err_gw = _SubFakeGateway(
        [{"lan": "zh-CN", "lan_doc": "中", "subtitle_url": "https://sub/bad.json"}],
        {"https://sub/bad.json": RuntimeError("cdn 502")},
    )
    assert fetch_raw_segments(err_gw, 1, 2, ["zh-CN"], mode="human_then_ai") is None
    fail_list_gw = _SubFakeGateway(tracks, bodies, fail_tracks=True)
    assert fetch_raw_segments(fail_list_gw, 1, 2, ["zh-CN"], mode="human_then_ai") is None


def test_worker_reuses_bili_subtitles_via_service_store_and_preserves_origin_and_lang(
    service, tmp_path, monkeypatch
):
    tracks = [{"lan": "zh-CN", "lan_doc": "简体中文", "subtitle_url": "https://sub/h.json"}]
    gw = _SubFakeGateway(tracks, {"https://sub/h.json": _tracks_payload(30, prefix="B站")})
    monkeypatch.setattr(service, "_gateway", gw)

    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(1080),
        prober=_prober_for(1920, 1080, duration_ms=65000),
        bili_subtitle_fetcher=service._fetch_bili_subtitles,
        bili_subtitle_mode="human_then_ai",
    )
    out = handler(FakeCtx(), _payload(bvid="BVSubOkB3", quality="1080P"))
    root = Path(out["path"]).parent
    payload_json = json.loads((root / "transcript.json").read_text(encoding="utf-8"))
    assert payload_json["origin"] == "bili_human"
    assert payload_json["language"] == "zh-CN"
    assert len(payload_json["segments"]) == 30
    assert (root / "transcript.srt").is_file()
    row = service.repo.transcript_get(out["project_id"])
    assert row and len(row["segments"]) == 30 and row["language"] == "zh-CN"
    assert out["subtitle"]["origin"] == "bili_human" and out["subtitle"]["language"] == "zh-CN"

    # 复用路径：已有 transcript.json 不再拉；删掉 transcript.json 则复用命中也补拉
    gw._client.fetched_urls.clear()
    out_reuse = handler(FakeCtx(), _payload(bvid="BVSubOkB3", quality="1080P"))
    assert out_reuse["reused"] is True and gw._client.fetched_urls == []
    (root / "transcript.json").unlink()
    out_refetch = handler(FakeCtx(), _payload(bvid="BVSubOkB3", quality="1080P"))
    assert out_refetch["reused"] is True and gw._client.fetched_urls == ["https://sub/h.json"]


def test_worker_subtitle_failure_never_fails_download(service, tmp_path):
    def boom_fetcher(*args):
        raise RuntimeError("bilibili subtitle exploded")

    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(1080),
        bili_subtitle_fetcher=boom_fetcher,
        bili_subtitle_mode="human_then_ai",
    )
    ctx = FakeCtx()
    out = handler(ctx, _payload(bvid="BVSubFailB3", quality="1080P"))
    assert out["reused"] is False and Path(out["path"]).is_file()
    assert not (Path(out["path"]).parent / "transcript.json").exists()
    assert service.repo.project_get(out["project_id"])["status"] == "ready"
    assert any("字幕" in line for line in ctx.logs)


# ------------------------------------------------------------- AGY 审查 5 项回归


def test_pipeline_skips_transcribe_for_reused_bili_subtitles_and_force_rerun_transcribes(
    service, tmp_path, monkeypatch
):
    from video_workbench.core.task_modes import PipelineCoordinator

    tracks = [{"lan": "zh-CN", "lan_doc": "简体中文", "subtitle_url": "https://sub/h.json"}]
    gw = _SubFakeGateway(tracks, {"https://sub/h.json": _tracks_payload(20, prefix="复用")})
    monkeypatch.setattr(service, "_gateway", gw)
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_downloader(1080),
        prober=_prober_for(1920, 1080),
        bili_subtitle_fetcher=service._fetch_bili_subtitles,
        bili_subtitle_mode="human_then_ai",
    )
    out = handler(FakeCtx(), _payload(bvid="BVPipelineSubB3", quality="1080P"))
    assert out["reused"] is False, "必须是新下载而非 reused=True 项目"
    pid = out["project_id"]
    assert service.repo.project_get(pid)["stage"] == "transcribed"
    # 模拟进入 transcribe 步骤前的项目状态（阶段可被 reset，但平台字幕在库在盘）
    service.repo.project_update(pid, stage="downloaded")

    coord = PipelineCoordinator(service)
    transcribe_calls: list[bool] = []

    def fake_transcribe(pid_arg, _params, *, force=False):
        transcribe_calls.append(bool(force))

    def forbidden_start(*_a, **_k):
        raise AssertionError("平台字幕已复用，严禁触发 transcribe_start/模型下载")

    monkeypatch.setattr(coord, "_transcribe", fake_transcribe)
    monkeypatch.setattr(service, "transcribe_start", forbidden_start)

    steps = [{"module": "transcribe", "params": {}}]
    state = coord._run_project(pid, steps, "mode_b3", "", return_state=True, force_rerun=False)
    assert transcribe_calls == [], "新下载已复用平台字幕时必须跳过本机转录"
    assert state["has_transcript"] is True
    assert {
        "module": "transcribe",
        "reason": "已复用平台字幕，跳过本机转录",
    } in state["skipped"]
    root = Path(out["path"]).parent
    disk_t = json.loads((root / "transcript.json").read_text(encoding="utf-8"))
    assert disk_t["origin"] == "bili_human" and len(disk_t["segments"]) == 20

    # 对照：force_rerun=True 仍照常执行转录
    state_f = coord._run_project(pid, steps, "mode_b3", "", return_state=True, force_rerun=True)
    assert transcribe_calls == [True]
    assert not any(s.get("reason") == "已复用平台字幕，跳过本机转录" for s in state_f["skipped"])


@pytest.mark.parametrize("origin", ["bili_human", "bili_ai", "youtube_human", "youtube_auto"])
def test_pipeline_skips_all_four_platform_origins_in_run_step(service, tmp_path, origin):
    from video_workbench.core.task_modes import PipelineCoordinator

    root = tmp_path / f"p_{origin}"
    root.mkdir(parents=True)
    (root / "source.mp4").write_bytes(b"v" * 1000)
    (root / "transcript.json").write_text(
        json.dumps({"origin": origin, "segments": [{"start_ms": 0, "end_ms": 1000, "text": "x"}]}),
        encoding="utf-8",
    )
    proj = service.repo.project_create(
        title="平台字幕来源测试",
        source_kind="bilibili",
        bvid="BVOrigin" + origin,
        root_dir=str(root),
        stage="downloaded",
        status="ready",
    )
    pid = proj["id"]
    service.repo.transcript_upsert(
        pid,
        segments=[{"id": "s1", "start_ms": 0, "end_ms": 1000, "text": "平台句"}],
        language="zh",
        model="",
        srt_path=str(root / "transcript.srt"),
    )
    coord = PipelineCoordinator(service)
    state = {"project_id": pid, "has_source": True, "has_transcript": False, "skipped": []}
    assert coord._run_step(pid, "transcribe", {}, state, force_rerun=False) == "skipped"
    assert state["has_transcript"] is True and len(state["skipped"]) == 1


def test_store_subtitles_emits_library_changed(service, tmp_path, monkeypatch):
    root = tmp_path / "lib_chg"
    root.mkdir(parents=True)
    proj = service.repo.project_create(
        title="字幕事件测试",
        source_kind="bilibili",
        root_dir=str(root),
    )
    pid = proj["id"]
    emitted: list[tuple] = []
    orig = service.events.emit_now

    def spy_emit(name, payload=None, *a, **k):
        emitted.append((name, payload))
        return orig(name, payload, *a, **k)

    monkeypatch.setattr(service.events, "emit_now", spy_emit)
    service._store_subtitles(
        pid,
        [{"id": "s1", "start_ms": 0, "end_ms": 1500, "text": "刷新事件"}],
        origin="bili_human",
        language="zh-CN",
    )
    assert ("library.changed", {"project_id": pid, "reason": "subtitle"}) in emitted


def test_1080p_plus_vip_allowed_and_reused_and_non_vip_intercepted(service, tmp_path):
    prober = _qprober("1080P+", "1080P+", True)
    calls: list = []
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "vip",
        downloader=_downloader(1080, calls=calls),
        prober=_prober_for(1920, 1080),
        quality_prober=prober,
        quality_downgrade_policy="block",
    )
    first = handler(FakeCtx(), _payload(quality="1080P+"))
    assert first["quality_actual"] == "1080P+"
    sc_path = Path(first["path"]).parent / SIDECAR
    assert read_sidecar(sc_path)["quality_actual"] == "1080P+"
    assert read_sidecar(sc_path)["quality_downgraded"] is False
    second = handler(FakeCtx(), _payload(quality="1080P+"))
    assert second["reused"] is True and len(calls) == 1, "1080P+ 合格原片必须可复用"

    # format_id 含 112 同样可识别（即使 available_max 未传）
    from video_workbench.core.quality_guard import evaluate_post_download

    fid_dec = evaluate_post_download(
        requested="1080P+",
        actual="1080P",
        source_max="1080P+",
        available_max="",
        format_id="112+30280",
        policy="block",
        logged_in=True,
    )
    assert fid_dec["allowed"] is True and fid_dec["quality_actual"] == "1080P+"

    # 非大会员 playurl 明确 available_max=1080P：精确裁决与 worker 拦截
    non_vip_dec = evaluate_post_download(
        requested="1080P+",
        actual="1080P",
        source_max="1080P+",
        available_max="1080P",
        policy="block",
        logged_in=True,
    )
    assert non_vip_dec["allowed"] is False and non_vip_dec["code"] == "QUALITY_DOWNGRADED"

    nv_calls: list = []
    nv_handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "nonvip",
        downloader=_downloader(1080, calls=nv_calls),
        prober=_prober_for(1920, 1080),
        quality_prober=_qprober("1080P+", "1080P", True),
        quality_downgrade_policy="block",
    )
    with pytest.raises(WBError) as excinfo:
        nv_handler(FakeCtx(), _payload(bvid="BVNonVipB3", quality="1080P+"))
    assert excinfo.value.code == "QUALITY_DOWNGRADED"
    assert nv_calls == [], "非 VIP playurl 已明确 available_max=1080P 时下载前就拦截"


def test_wide_cinema_1920x720_prefers_prober_dimensions_and_804p_label(service, tmp_path):
    from video_workbench.core.quality_guard import normalize_quality_label

    assert normalize_quality_label("804P") == "720P"
    assert normalize_quality_label("2200P") == "4K" and normalize_quality_label("360P") == "360P"
    # prober 实测 1920x720 宽银幕，即使 DownloaderResult.height=720 也不误判 720P
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "wide",
        downloader=_downloader(720),
        prober=_prober_for(1920, 720),
        quality_prober=_qprober("1080P", "1080P", True),
        quality_downgrade_policy="block",
    )
    out = handler(FakeCtx(), _payload(bvid="BVWideB3", quality="1080P"))
    assert out["quality_actual"] == "1080P"
    assert read_sidecar(Path(out["path"]).parent / SIDECAR)["quality_actual"] == "1080P"


def test_downstream_stage_not_reverted_on_overwrite_or_reuse_or_quality_block(service, tmp_path):
    # A. 覆盖成功 + 复用命中都保留 summarized stage
    first = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "stage_a",
        downloader=_downloader(480),
        prober=_prober_for(854, 480),
    )(FakeCtx(), _payload(bvid="BVStageA", quality="480P"))
    pid = first["project_id"]
    service.repo.project_update(pid, stage="summarized")

    second_handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "stage_a",
        downloader=_downloader(1080),
        prober=_prober_for(1920, 1080),
        quality_downgrade_policy="block",
    )
    second = second_handler(FakeCtx(), _payload(bvid="BVStageA", quality="1080P"))
    assert second["reused"] is False
    assert service.repo.project_get(pid)["stage"] == "summarized"
    assert service.repo.project_get(pid)["status"] == "ready"
    third = second_handler(FakeCtx(), _payload(bvid="BVStageA", quality="1080P"))
    assert third["reused"] is True
    assert service.repo.project_get(pid)["stage"] == "summarized"

    # B. 已有旧源片 stage="summarized"，高画质重下被拦截：不删旧片、不删旧侧车、不回退 stage
    first_b = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "stage_b",
        downloader=_downloader(480, ext="mkv"),
        prober=_prober_for(854, 480),
    )(FakeCtx(), _payload(bvid="BVStageB", quality="480P"))
    pid_b = first_b["project_id"]
    old_mkv = Path(first_b["path"])
    assert old_mkv.suffix == ".mkv" and old_mkv.is_file()
    service.repo.project_update(pid_b, stage="summarized")

    block_handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "stage_b",
        downloader=_downloader(480, ext="mp4"),
        prober=_prober_for(854, 480),
        quality_prober=_qprober("1080P+", "1080P", False),
        quality_downgrade_policy="block",
    )
    with pytest.raises(WBError) as excinfo:
        block_handler(FakeCtx(), _payload(bvid="BVStageB", quality="1080P"))
    assert excinfo.value.code == "AUTH_REQUIRED"
    assert old_mkv.is_file(), "拦截高画质重下时绝不能误删原本保留的旧源片"
    temp_mp4 = old_mkv.parent / "source.mp4"
    assert not temp_mp4.exists(), "本次下回的临时 480P 文件应被删除"
    sidecar_p = old_mkv.parent / SIDECAR
    assert sidecar_p.is_file(), "有旧源片时旧侧车不得被删"
    assert read_sidecar(sidecar_p)["quality_actual"] == "480P"
    after = service.repo.project_get(pid_b)
    assert after["stage"] == "summarized" and after["status"] == "failed"


def test_parse_playurl_non_dash_quality_field_fallback():
    got = parse_playurl_quality(
        {
            "accept_quality": [80, 64, 32, 16],
            "quality": 32,
            "durl": [{"url": "https://upos/durl.m4s"}],
        },
        logged_in=False,
    )
    assert got["source_max_quality"] == "1080P" and got["source_max_qn"] == 80
    assert got["available_max_qn"] == 32 and got["available_max_quality"] == "480P"
    with_dash = parse_playurl_quality(
        {
            "accept_quality": [112, 32, 16],
            "quality": 16,
            "dash": {"video": [{"id": 16}, {"id": 32}]},
        },
        logged_in=False,
    )
    assert with_dash["available_max_qn"] == 32
