"""S3 · D3 YouTube 一等公民：身份、字幕、凭据与导出回链。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.config import DownloadConfig, WorkbenchConfig, normalize_quality, validate
from video_workbench.core import note_export, youtube
from video_workbench.core.downloader import build_command, classify_failure, ytdlp_argv
from video_workbench.core.youtube import SubtitleTrack, YouTubeInfo
from video_workbench.infra import db as wbdb
from video_workbench.infra.repo import Repo


# ------------------------------------------------------------------ schema / repo


def test_schema_v8_has_external_identity_and_index(tmp_path: Path):
    conn = wbdb.open_and_migrate(tmp_path / "wb.sqlite")
    try:
        assert wbdb.SCHEMA_VERSION >= 8
        columns = {row[1] for row in conn.execute("PRAGMA table_info(wb_project)")}
        assert {"platform", "external_id", "source_url"} <= columns
        indexes = {row[1] for row in conn.execute("PRAGMA index_list(wb_project)")}
        assert "idx_wb_project_external" in indexes
    finally:
        conn.close()


def test_v7_database_gains_columns_and_keeps_bvid(tmp_path: Path):
    path = tmp_path / "wb.sqlite"
    conn = wbdb.open_and_migrate(path)
    repo = Repo(conn)
    made = repo.project_create(title="旧项目", bvid="BV1xx411c7mD", root_dir=str(tmp_path / "p1"))
    conn.execute("DROP INDEX IF EXISTS idx_wb_project_external")
    conn.execute("ALTER TABLE wb_project DROP COLUMN platform")
    conn.execute("ALTER TABLE wb_project DROP COLUMN external_id")
    conn.execute("ALTER TABLE wb_project DROP COLUMN source_url")
    conn.execute("PRAGMA user_version=7")
    conn.commit()
    conn.close()

    conn = wbdb.open_and_migrate(path)
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(wb_project)")}
        assert {"platform", "external_id", "source_url"} <= columns
        row = Repo(conn).project_get(made["id"])
        assert row and row["bvid"] == "BV1xx411c7mD"
        assert row["platform"] == "bilibili", "老行读取要按 bvid 推断平台"
        assert row["external_id"] in (None, "")
        indexes = {item[1] for item in conn.execute("PRAGMA index_list(wb_project)")}
        assert "idx_wb_project_external" in indexes
    finally:
        conn.close()


def test_project_find_by_external_does_not_touch_bvid(tmp_path: Path):
    conn = wbdb.open_and_migrate(tmp_path / "wb.sqlite")
    try:
        repo = Repo(conn)
        yt = repo.project_create(
            title="YouTube 样本",
            platform="youtube",
            external_id="dQw4w9WgXcQ",
            source_url="https://youtu.be/dQw4w9WgXcQ",
            root_dir=str(tmp_path / "yt"),
        )
        assert repo.project_find_by_external("youtube", "dQw4w9WgXcQ")["id"] == yt["id"]
        assert repo.project_find_by_external("youtube", "") is None
        assert repo.project_find_by_bvid("dQw4w9WgXcQ") is None
        assert yt["bvid"] in (None, "")
        assert repo.project_get(yt["id"])["platform"] == "youtube"
    finally:
        conn.close()


# ------------------------------------------------------------------ URL / 封面


@pytest.mark.parametrize(
    ("raw", "kind", "video_id", "playlist_id"),
    [
        ("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "video", "dQw4w9WgXcQ", ""),
        (
            "https://www.youtube.com/watch?list=PL123456789&v=dQw4w9WgXcQ",
            "video",
            "dQw4w9WgXcQ",
            "PL123456789",
        ),
        ("https://youtu.be/dQw4w9WgXcQ?t=42", "video", "dQw4w9WgXcQ", ""),
        ("https://www.youtube.com/shorts/dQw4w9WgXcQ", "video", "dQw4w9WgXcQ", ""),
        ("https://www.youtube.com/live/dQw4w9WgXcQ", "video", "dQw4w9WgXcQ", ""),
        ("https://www.youtube.com/playlist?list=PL123456789", "playlist", "", "PL123456789"),
        ("youtube.com/watch?v=dQw4w9WgXcQ", "video", "dQw4w9WgXcQ", ""),
        ("www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s", "video", "dQw4w9WgXcQ", ""),
        ("m.youtube.com/shorts/dQw4w9WgXcQ", "video", "dQw4w9WgXcQ", ""),
        ("music.youtube.com/watch?v=dQw4w9WgXcQ", "video", "dQw4w9WgXcQ", ""),
        ("youtu.be/dQw4w9WgXcQ", "video", "dQw4w9WgXcQ", ""),
        ("//www.youtube.com/watch?v=dQw4w9WgXcQ", "video", "dQw4w9WgXcQ", ""),
        ("youtube.com/playlist?list=PL123456789", "playlist", "", "PL123456789"),
    ],
)
def test_parse_url_recognizes_all_shapes(raw: str, kind: str, video_id: str, playlist_id: str):
    parsed = youtube.parse_url(raw)
    assert parsed["kind"] == kind
    assert parsed["video_id"] == video_id
    assert parsed["playlist_id"] == playlist_id


@pytest.mark.parametrize(
    "raw",
    [
        "youtube.com/watch?v=dQw4w9WgXcQ",
        "www.youtube.com/watch?v=dQw4w9WgXcQ",
        "m.youtube.com/shorts/dQw4w9WgXcQ",
        "youtu.be/dQw4w9WgXcQ",
        "//www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
    ],
)
def test_is_youtube_url_accepts_schemeless_and_protocol_relative(raw: str):
    assert youtube.is_youtube_url(raw) is True


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "   ",
        "hello world",
        "youtube.com/watch?v=dQw4w9WgXcQ extra",
        "ftp://youtube.com/watch?v=dQw4w9WgXcQ",
        "javascript:alert(1)",
        "http://example.com/watch?v=dQw4w9WgXcQ",
    ],
)
def test_is_youtube_url_rejects_text_and_non_http_schemes(raw: str):
    assert youtube.is_youtube_url(raw) is False


@pytest.mark.parametrize(
    "raw",
    [
        "ftp://youtube.com/watch?v=dQw4w9WgXcQ",
        "javascript:alert(1)",
        "youtube.com/watch?v=dQw4w9WgXcQ extra",
    ],
)
def test_parse_url_rejects_non_http_and_whitespace(raw: str):
    with pytest.raises(WBError) as exc:
        youtube.parse_url(raw)
    assert exc.value.code == "VALIDATION"


def test_cover_hosts_are_normalized_to_https():
    assert youtube.normalize_cover("http://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg").startswith(
        "https://i.ytimg.com/"
    )
    assert youtube.normalize_cover("https://yt3.ggpht.com/abc").startswith("https://yt3.ggpht.com/")
    assert youtube.normalize_cover("http://example.com/x.jpg") == ""


# ------------------------------------------------------------------ 字幕轨 / 选轨


def test_tracks_split_human_and_auto_and_payload_has_bili_aliases():
    info = youtube.info_from_json(
        {
            "id": "dQw4w9WgXcQ",
            "title": "样本",
            "language": "en",
            "subtitles": {"en": [{"ext": "vtt", "url": "https://x/en.vtt", "name": "English"}]},
            "automatic_captions": {"zh-Hans": [{"ext": "vtt", "url": "https://x/zh.vtt"}]},
        }
    )
    assert info.video_id == "dQw4w9WgXcQ"
    assert info.auto_only is False
    tracks = [track.to_payload() for track in info.tracks]
    assert {track["language"] for track in tracks} == {"en", "zh-Hans"}
    en = next(track for track in tracks if track["language"] == "en")
    assert en["is_ai"] is False
    assert en["lan"] == "en" and en["lan_doc"] == "English"
    assert en["is_original"] is True
    auto = next(track for track in tracks if track["language"] == "zh-Hans")
    assert auto["is_ai"] is True and auto["is_original"] is False


def test_select_track_prefers_original_then_chinese_then_english():
    tracks = [
        SubtitleTrack("en", "English", auto=False),
        SubtitleTrack("zh-Hans", "中文", auto=False),
        SubtitleTrack("ja", "日本語", auto=False),
    ]
    assert youtube.select_track(tracks).language == "zh-Hans"
    assert youtube.select_track(tracks, original_language="ja").language == "ja"
    assert youtube.select_track([SubtitleTrack("en", "English", auto=False)]).language == "en"


def test_auto_only_is_skipped_unless_explicitly_allowed():
    tracks = [SubtitleTrack("en", "English", auto=True)]
    assert youtube.select_track(tracks) is None
    picked = youtube.select_track(tracks, allow_auto=True)
    assert picked is not None and picked.auto is True


def test_rolling_captions_are_deduplicated_and_merged():
    vtt = """WEBVTT

00:00:00.000 --> 00:00:01.000
大家好

00:00:01.000 --> 00:00:02.000
大家好，欢迎

00:00:02.000 --> 00:00:03.000
大家好，欢迎收看

00:00:08.000 --> 00:00:09.000
今天聊 YouTube。
"""
    segments = youtube.parse_vtt(vtt)
    cleaned = youtube.clean_rolling_cues(segments)
    assert [item["text"] for item in cleaned] == ["大家好，欢迎收看", "今天聊 YouTube。"]
    assert all(item["end_ms"] >= item["start_ms"] for item in cleaned)


# ------------------------------------------------------------------ 凭据 / 代理 / 失败码


def test_youtube_command_uses_cookies_file_never_browser_cookies(tmp_path: Path):
    cookie = tmp_path / "cookies.txt"
    cookie.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    cmd = build_command(
        yt_dlp_bin="yt-dlp",
        url="https://youtu.be/dQw4w9WgXcQ",
        home=tmp_path,
        quality="1080P",
        cookie_file=cookie,
        proxy="socks5://127.0.0.1:1080",
    )
    joined = " ".join(cmd)
    assert "--cookies" in cmd and str(cookie) in cmd
    assert "--cookies-from-browser" not in joined
    assert "--proxy" in cmd and "socks5://127.0.0.1:1080" in cmd


@pytest.mark.parametrize(
    ("stderr", "msg_code"),
    [
        ("ERROR: Sign in to confirm you're not a bot", "err.YT_BOT_CHECK"),
        ("ERROR: Sign in to confirm your age", "err.YT_AGE_RESTRICTED"),
        ("ERROR: Private video. Sign in if you've been granted access", "err.YT_PRIVATE"),
    ],
)
def test_youtube_failure_patterns_are_precise(stderr: str, msg_code: str):
    err = classify_failure(stderr)
    assert err.code == "AUTH_REQUIRED"
    assert err.msg_code == msg_code


def test_download_config_proxy_and_quality():
    cfg = WorkbenchConfig()
    cfg.download = DownloadConfig(quality="720p", proxy="")
    validate(cfg)
    assert normalize_quality("best") == "1080P"
    assert normalize_quality("360P") == "480P"
    cfg.download.proxy = "ftp://127.0.0.1:21"
    with pytest.raises(WBError):
        validate(cfg)
    cfg.download.proxy = "http://127.0.0.1:8080"
    validate(cfg)


# ------------------------------------------------------------------ 轻量 probe/prepare


class FakeYouTubeClient:
    def __init__(self, info: YouTubeInfo, subtitle_text: str):
        self.info = info
        self.subtitle_text = subtitle_text
        self.probes: list[str] = []
        self.downloads: list[str] = []

    def probe(self, url: str, **_kwargs) -> YouTubeInfo:
        self.probes.append(url)
        return self.info

    def download_subtitle(self, url: str, track: SubtitleTrack, dest_dir: str | Path) -> Path:
        self.downloads.append(track.language)
        target = Path(dest_dir) / "subtitle.vtt"
        target.write_text(self.subtitle_text, encoding="utf-8")
        return target


def _yt_info(*, auto: bool = False, video_id: str = "dQw4w9WgXcQ") -> YouTubeInfo:
    return YouTubeInfo(
        kind="video",
        title="YouTube 测试视频",
        channel="测试频道",
        duration_ms=65000,
        video_id=video_id,
        language="en",
        chapters=[{"title": "开场", "start_ms": 0, "end_ms": 1000}],
        tracks=[SubtitleTrack("en", "English", auto=auto)],
        raw={"id": video_id},
    )


def test_light_probe_youtube_returns_platform_and_tracks(service, monkeypatch):
    fake = FakeYouTubeClient(_yt_info(), "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n")
    monkeypatch.setattr(service, "_youtube_client", lambda: fake)
    data = service._light_probe("https://youtu.be/dQw4w9WgXcQ")
    assert data["platform"] == "youtube"
    assert data["external_id"] == "dQw4w9WgXcQ"
    assert data["subtitles"][0]["language"] == "en"
    assert data["chapters"][0]["title"] == "开场"
    assert data["logged_in"] is False


def test_light_prepare_youtube_writes_transcript_and_project(service, monkeypatch, tmp_path: Path):
    fake = FakeYouTubeClient(
        _yt_info(),
        "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n\n00:00:04.000 --> 00:00:05.000\nworld\n",
    )
    monkeypatch.setattr(service, "_youtube_client", lambda: fake)
    data = service._light_prepare("https://youtu.be/dQw4w9WgXcQ")
    assert data["platform"] == "youtube"
    assert data["origin"] == "youtube_human"
    assert data["segments"] == 2
    project = service.repo.project_get(data["project_id"])
    assert project is not None
    assert project["platform"] == "youtube"
    assert project["external_id"] == "dQw4w9WgXcQ"
    assert project["bvid"] in (None, "")
    transcript = Path(str(project["root_dir"])) / "transcript.json"
    assert transcript.is_file()
    raw = json.loads(transcript.read_text(encoding="utf-8"))
    assert raw["origin"] == "youtube_human"


def test_light_prepare_auto_only_requires_explicit_switch(service, monkeypatch):
    fake = FakeYouTubeClient(
        _yt_info(auto=True), "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n"
    )
    monkeypatch.setattr(service, "_youtube_client", lambda: fake)
    with pytest.raises(WBError) as exc:
        service._light_prepare("https://youtu.be/dQw4w9WgXcQ")
    assert exc.value.msg_code == "err.YT_AUTO_ONLY"
    data = service._light_prepare("https://youtu.be/dQw4w9WgXcQ", use_auto_subtitle=True)
    assert data["origin"] == "youtube_auto"


def test_note_export_uses_youtube_backlink():
    project = {
        "platform": "youtube",
        "external_id": "dQw4w9WgXcQ",
        "source_url": "https://youtu.be/dQw4w9WgXcQ",
        "bvid": "",
    }
    assert note_export.resolve_platform(project) == "youtube"
    assert note_export.source_url_for(project) == "https://youtu.be/dQw4w9WgXcQ"
    assert note_export.timecode_url(project, 42) == "https://youtu.be/dQw4w9WgXcQ?t=42"


# ------------------------------------------------------------------ S3 review regressions


def test_download_subtitle_runs_in_target_dir_and_finds_vtt(tmp_path: Path, monkeypatch):
    exe = tmp_path / "Program Files" / "yt-dlp" / "yt-dlp.exe"
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b"fake")
    captured: dict[str, object] = {}

    class Proc:
        returncode = 0
        stdout = ""
        stderr = ""

    def fake_run(argv, **kwargs):
        captured["argv"] = list(argv)
        captured["cwd"] = kwargs.get("cwd")
        Path(str(kwargs["cwd"]), "subtitle.en.vtt").write_text("WEBVTT\n", encoding="utf-8")
        return Proc()

    monkeypatch.setattr(youtube, "find_ytdlp", lambda *_a, **_k: str(exe))
    monkeypatch.setattr(youtube.subprocess, "run", fake_run)
    out = tmp_path / "out"
    picked = youtube.YouTubeClient().download_subtitle(
        "https://youtu.be/dQw4w9WgXcQ",
        SubtitleTrack("en", "English", auto=False),
        out,
    )
    assert captured["argv"][0] == str(exe), "带空格的 exe 路径不能被 split 截断"
    assert captured["cwd"] == str(out), "字幕必须落在目标目录，否则 glob 找不到"
    assert picked.parent == out and picked.suffix == ".vtt"


def test_ytdlp_argv_keeps_real_path_but_splits_module_command(tmp_path: Path):
    exe = tmp_path / "Program Files" / "yt-dlp.exe"
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b"fake")
    assert ytdlp_argv(str(exe)) == [str(exe)]
    assert ytdlp_argv("C:\\Python\\python.exe -m yt_dlp") == [
        "C:\\Python\\python.exe",
        "-m",
        "yt_dlp",
    ]


def test_ytdlp_argv_keeps_spaced_executable_for_both_launch_forms(tmp_path: Path):
    """带空格的可执行文件路径：.exe 直启与 <python> -m yt_dlp 都不能被空格截断。"""
    exe = tmp_path / "Program Files" / "yt-dlp" / "yt-dlp.exe"
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b"fake")
    assert ytdlp_argv(str(exe)) == [str(exe)]

    assert ytdlp_argv("C:\\Program Files\\Python311\\python.exe -m yt_dlp") == [
        "C:\\Program Files\\Python311\\python.exe",
        "-m",
        "yt_dlp",
    ]
    assert ytdlp_argv('"C:\\Program Files\\Python311\\python.exe" --ytdlp') == [
        "C:\\Program Files\\Python311\\python.exe",
        "--ytdlp",
    ]


def test_lang_bucket_keeps_non_zh_en_primary_codes_distinct():
    assert (
        youtube.select_track(
            [
                SubtitleTrack("fr", "Français", auto=False),
                SubtitleTrack("ja", "日本語", auto=False),
            ],
            original_language="ja",
        ).language
        == "ja"
    )
    assert (
        youtube.select_track(
            [
                SubtitleTrack("fr", "Français", auto=False),
                SubtitleTrack("zh-Hans", "中文", auto=False),
            ],
            original_language="de",
        ).language
        == "zh-Hans"
    )


def test_track_label_does_not_glue_language_code():
    info = youtube.info_from_json(
        {
            "id": "dQw4w9WgXcQ",
            "subtitles": {"en": [{"ext": "vtt", "name": "Englishen", "url": "https://x/en.vtt"}]},
        }
    )
    assert info.tracks[0].label == "English"


class _WorkerCtx:
    def __init__(self):
        self.logs: list[str] = []

    def progress(self, *_args, **_kwargs):
        return None

    def log(self, line: str):
        self.logs.append(line)

    def should_cancel(self):
        return False

    def check_cancel(self):
        return None


def _worker_downloader(tmp_path: Path):
    def run(**kwargs):
        target = Path(kwargs["home"]) / "source.mp4"
        target.write_bytes(b"x" * (1024 * 1024))
        kwargs["on_event"]({"type": "progress", "percent": 100.0})
        from video_workbench.core.downloader import DownloadResult

        return DownloadResult(
            path=target, height=1080, format_id="137+140", quality_requested="1080P"
        )

    return run


def _youtube_payload(*, use_auto: bool = False) -> dict:
    return {
        "item": {
            "platform": "youtube",
            "external_id": "dQw4w9WgXcQ",
            "title": "YouTube 测试视频",
            "source_url": "https://youtu.be/dQw4w9WgXcQ",
            "page": 1,
        },
        "quality": "1080P",
        "use_auto_subtitle": use_auto,
    }


def test_download_worker_reuses_human_subtitle_and_writes_transcript(
    service, monkeypatch, tmp_path
):
    from video_workbench.workers import download_worker as W

    fake = FakeYouTubeClient(
        _yt_info(),
        "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n",
    )
    monkeypatch.setattr(service, "_youtube_client", lambda: fake)
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media",
        downloader=_worker_downloader(tmp_path),
        youtube_subtitle_fetcher=service._fetch_youtube_subtitles,
    )
    result = handler(_WorkerCtx(), _youtube_payload())
    root = Path(result["path"]).parent
    transcript = root / "transcript.json"
    assert transcript.is_file()
    assert json.loads(transcript.read_text(encoding="utf-8"))["origin"] == "youtube_human"
    assert fake.downloads == ["en"]


def test_download_worker_auto_only_requires_switch(service, monkeypatch, tmp_path):
    from video_workbench.workers import download_worker as W

    fake = FakeYouTubeClient(
        _yt_info(auto=True),
        "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n",
    )
    monkeypatch.setattr(service, "_youtube_client", lambda: fake)
    handler = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media-off",
        downloader=_worker_downloader(tmp_path),
        youtube_subtitle_fetcher=service._fetch_youtube_subtitles,
    )
    result = handler(_WorkerCtx(), _youtube_payload(use_auto=False))
    assert not (Path(result["path"]).parent / "transcript.json").exists()

    handler_on = W.make_download_handler(
        repo=service.repo,
        media_root=tmp_path / "media-on",
        downloader=_worker_downloader(tmp_path),
        youtube_subtitle_fetcher=service._fetch_youtube_subtitles,
    )
    result_on = handler_on(_WorkerCtx(), _youtube_payload(use_auto=True))
    transcript = Path(result_on["path"]).parent / "transcript.json"
    assert transcript.is_file()
    assert json.loads(transcript.read_text(encoding="utf-8"))["origin"] == "youtube_auto"


def test_light_prepare_honours_hand_picked_track(service, monkeypatch):
    info = YouTubeInfo(
        kind="video",
        title="多语言",
        channel="频道",
        duration_ms=30000,
        video_id="dQw4w9WgXcQ",
        language="en",
        tracks=[
            SubtitleTrack("en", "English", auto=False),
            SubtitleTrack("zh-Hans", "中文（简体）", auto=False),
            SubtitleTrack("fr", "Français", auto=False),
        ],
        raw={"id": "dQw4w9WgXcQ"},
    )
    fake = FakeYouTubeClient(info, "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n你好\n")
    monkeypatch.setattr(service, "_youtube_client", lambda: fake)
    data = service._light_prepare("https://youtu.be/dQw4w9WgXcQ", lang="zh-Hans")
    assert fake.downloads == ["zh-Hans"]
    assert data["origin"] == "youtube_human"


def test_config_apply_normalizes_legacy_quality():
    cfg = WorkbenchConfig()
    cfg.apply({"download": {"quality": "1080p"}})
    assert cfg.download.quality == "1080P"
    cfg.apply({"download": {"quality": "4k"}})
    assert cfg.download.quality == "4K"
