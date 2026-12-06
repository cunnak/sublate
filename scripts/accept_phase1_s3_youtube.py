"""S3 · D3 YouTube 一等公民端到端验收（离线，不联网）。"""

from __future__ import annotations

import hashlib
import json
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]

sys.path.insert(0, str(ROOT))

from video_workbench.app.errors import WBError  # noqa: E402
from video_workbench.config import DownloadConfig, WorkbenchConfig, normalize_quality, validate  # noqa: E402
from video_workbench.core import note_export, youtube  # noqa: E402
from video_workbench.core.downloader import build_command, classify_failure  # noqa: E402
from video_workbench.core.youtube import SubtitleTrack, YouTubeInfo  # noqa: E402
from video_workbench.infra import db as wbdb  # noqa: E402
from video_workbench.infra.repo import Repo  # noqa: E402

CHECKS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    CHECKS.append((name, bool(ok), detail))


def _sha(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return ""


def _snapshot_real_configs() -> dict[str, str]:
    paths: list[Path] = []
    home = Path.home()
    for item in (
        home / ".video-workbench" / "workbench.json",
        home / ".bili-scribe" / "config.yaml",
    ):
        paths.append(item)
    for folder in (home / ".video-workbench", home / ".bili-scribe"):
        if folder.is_dir():
            for item in folder.glob("*"):
                if item.is_file() and item.suffix.lower() in {".json", ".yaml", ".yml"}:
                    paths.append(item)
    return {str(path): _sha(path) for path in sorted(set(paths))}


def _write_config(tmp: Path) -> Path:
    data = {
        "schema_version": 1,
        "ui": {"skin": "ark"},
        "storage": {
            "db_path": str(tmp / "data" / "wb.db"),
            "key_path": str(tmp / "data" / "key.bin"),
            "media_root": str(tmp / "media"),
            "cache_root": str(tmp / "cache"),
            "models_root": str(tmp / "models"),
            "ffmpeg_dir": str(tmp / "tools"),
        },
    }
    path = tmp / "workbench.json"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for sub in ("data", "media", "cache", "models", "tools"):
        (tmp / sub).mkdir(parents=True, exist_ok=True)
    return path


class _FakeYouTubeClient:
    def __init__(self, info: YouTubeInfo, subtitle_text: str):
        self.info = info
        self.subtitle_text = subtitle_text

    def probe(self, url: str, **_kwargs: Any) -> YouTubeInfo:
        return self.info

    def download_subtitle(self, url: str, track: SubtitleTrack, dest_dir: str | Path) -> Path:
        target = Path(dest_dir) / "subtitle.vtt"
        target.write_text(self.subtitle_text, encoding="utf-8")
        return target


def _info() -> YouTubeInfo:
    return YouTubeInfo(
        kind="video",
        title="验收样本",
        channel="验收频道",
        duration_ms=65000,
        video_id="dQw4w9WgXcQ",
        language="en",
        chapters=[{"title": "开场", "start_ms": 0, "end_ms": 1000}],
        tracks=[SubtitleTrack("en", "English", auto=False)],
        raw={"id": "dQw4w9WgXcQ"},
    )


def main() -> int:
    before = _snapshot_real_configs()
    tmp = Path(tempfile.mkdtemp(prefix="wb-s3-accept-"))
    service = None
    try:
        # ---- schema / repo
        db_path = tmp / "schema" / "wb.sqlite"
        conn = wbdb.open_and_migrate(db_path)
        try:
            check("SCHEMA_VERSION == 8", wbdb.SCHEMA_VERSION == 8, str(wbdb.SCHEMA_VERSION))
            columns = {row[1] for row in conn.execute("PRAGMA table_info(wb_project)")}
            check(
                "wb_project platform/external_id/source_url",
                {"platform", "external_id", "source_url"} <= columns,
                str(sorted(columns)),
            )
            indexes = {row[1] for row in conn.execute("PRAGMA index_list(wb_project)")}
            check(
                "idx_wb_project_external",
                "idx_wb_project_external" in indexes,
                str(sorted(indexes)),
            )
            repo = Repo(conn)
            item = repo.project_create(
                title="旧 B 站项目", bvid="BV1xx411c7mD", root_dir=str(tmp / "old")
            )
            check(
                "project_create 老行 platform 推断",
                item["platform"] == "bilibili",
                str(item.get("platform")),
            )
            yt = repo.project_create(
                title="YouTube 项目",
                platform="youtube",
                external_id="dQw4w9WgXcQ",
                source_url="https://youtu.be/dQw4w9WgXcQ",
                root_dir=str(tmp / "yt"),
            )
            check(
                "project_find_by_external",
                repo.project_find_by_external("youtube", "dQw4w9WgXcQ")["id"] == yt["id"],
            )
            check("external_id 不污染 bvid", yt.get("bvid") in (None, ""), str(yt.get("bvid")))
        finally:
            conn.close()

        # ---- URL / 字幕
        for raw, kind, vid in (
            ("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "video", "dQw4w9WgXcQ"),
            ("https://youtu.be/dQw4w9WgXcQ?t=42", "video", "dQw4w9WgXcQ"),
            ("https://www.youtube.com/shorts/dQw4w9WgXcQ", "video", "dQw4w9WgXcQ"),
            ("https://www.youtube.com/live/dQw4w9WgXcQ", "video", "dQw4w9WgXcQ"),
            ("https://www.youtube.com/playlist?list=PL123456789", "playlist", ""),
        ):
            parsed = youtube.parse_url(raw)
            check(
                f"parse_url {kind} {raw[:52]}", parsed["kind"] == kind and parsed["video_id"] == vid
            )
        check(
            "YouTube 封面 http→https",
            youtube.normalize_cover("http://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg")
            == "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        )
        info = _info()
        check("字幕人工轨", any(not track.auto for track in info.tracks))
        check(
            "select_track 原声",
            youtube.select_track(info.tracks, original_language="en").language == "en",
        )
        vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n大家好\n\n00:00:01.000 --> 00:00:02.000\n大家好，欢迎\n\n00:00:08.000 --> 00:00:09.000\n今天聊 YouTube。\n"
        segments = youtube.clean_rolling_cues(youtube.parse_vtt(vtt))
        check(
            "rolling captions 去重",
            [row["text"] for row in segments] == ["大家好，欢迎", "今天聊 YouTube。"],
            str(segments),
        )

        # ---- 风控 / 凭据 / 画质
        for stderr, code in (
            ("ERROR: Sign in to confirm you're not a bot", "err.YT_BOT_CHECK"),
            ("ERROR: Sign in to confirm your age", "err.YT_AGE_RESTRICTED"),
            ("ERROR: Private video", "err.YT_PRIVATE"),
        ):
            err = classify_failure(stderr)
            check(f"classify {code}", err.code == "AUTH_REQUIRED" and err.msg_code == code)
        cookie = tmp / "cookies.txt"
        cookie.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
        cmd = build_command(
            yt_dlp_bin="yt-dlp",
            url="https://youtu.be/dQw4w9WgXcQ",
            home=tmp / "cmd",
            cookie_file=cookie,
            proxy="http://127.0.0.1:8080",
        )
        joined = " ".join(cmd)
        check("--cookies 透传", "--cookies" in cmd and str(cookie) in cmd)
        check("无 --cookies-from-browser", "--cookies-from-browser" not in joined)
        check("--proxy 透传", "--proxy" in cmd and "http://127.0.0.1:8080" in joined)
        check("quality 归一 best", normalize_quality("best") == "1080P")
        check("quality 归一 360P", normalize_quality("360P") == "480P")
        cfg = WorkbenchConfig()
        cfg.download = DownloadConfig(quality="720p", proxy="")
        validate(cfg)
        cfg.download.proxy = "ftp://bad"
        try:
            validate(cfg)
            proxy_rejected = False
        except WBError:
            proxy_rejected = True
        check("download.proxy 非法协议拒绝", proxy_rejected)

        # ---- 服务链路 + 导出无源降级
        cfg_path = _write_config(tmp)
        from video_workbench.app.service import WorkbenchService  # noqa: E402

        service = WorkbenchService(config_path=str(cfg_path), picker=None)
        fake = _FakeYouTubeClient(
            _info(),
            "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n\n00:00:04.000 --> 00:00:05.000\nworld\n",
        )
        service._youtube_client = lambda: fake  # type: ignore[method-assign]
        prepared = service._light_prepare("https://youtu.be/dQw4w9WgXcQ")
        check(
            "summary.light.prepare platform", prepared.get("platform") == "youtube", str(prepared)
        )
        check(
            "summary.light.prepare origin",
            prepared.get("origin") == "youtube_human",
            str(prepared.get("origin")),
        )
        project = service.repo.project_get(prepared["project_id"])
        check(
            "YouTube 项目 bvid 为空",
            bool(project) and project.get("bvid") in (None, ""),
            str(project.get("bvid") if project else None),
        )
        service.repo.summary_insert(
            prepared["project_id"],
            content={
                "one_line": "验收用一句话",
                "summary_md": "验收摘要正文。",
                "timeline": [{"t": "00:05", "text": "第一个节点"}],
            },
            content_md="验收摘要正文。",
            role="wengao",
            model="accept-stub",
        )
        exported = service.summary_export(
            project_id=prepared["project_id"],
            include_frames=True,
            format="folder",
            out_dir=str(Path(project["root_dir"]) / "export"),
        )
        markdown_path = Path(str(exported.get("markdown_path") or ""))
        text = markdown_path.read_text(encoding="utf-8") if markdown_path.is_file() else ""
        check(
            "summary.export note_code=noSource",
            exported.get("note_code") == "summary.export.note.noSource",
            str(exported.get("note_code")),
        )
        check(
            "summary.export youtu.be 时间点回链",
            "https://youtu.be/dQw4w9WgXcQ?t=5" in text,
            text[:400],
        )
        check("note_export platform", note_export.resolve_platform(project or {}) == "youtube")
    finally:
        if service is not None:
            service.close()
        shutil.rmtree(tmp, ignore_errors=True)

    after = _snapshot_real_configs()
    check("真实配置 sha256 不变", before == after, f"{before} -> {after}")

    failed = [row for row in CHECKS if not row[1]]
    for name, ok, detail in CHECKS:
        print(("PASS " if ok else "FAIL ") + name + (f" | {detail}" if detail and not ok else ""))
    print(f"\n{len(CHECKS) - len(failed)}/{len(CHECKS)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
