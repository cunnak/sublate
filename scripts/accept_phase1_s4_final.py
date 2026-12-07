#!/usr/bin/env python
"""Phase 1 · S4（D5）全仓联合终验脚本。

范围（与 Phase1-S4-ds-kickoff.md §二 对应）：
A.1 真实 YouTube 闭环（light probe → prepare → 结构化摘要 → Obsidian 导出；
    真实下载 + 真实本地视频 + 笔记包 1280px/POSIX/回链；5 通道 NLE + 0 点 SRT；
    仅自动字幕双路；Playlist 解析；bot/age/private 三类失败 msg_code）。
A.2 全仓硬口径（SCHEMA_VERSION=8 含 v7→v8；rpc_baseline 148 双向；
    NLE 5 通道顺位/default/29.97/0 点 SRT；Obsidian max_frames=16 首尾抽稀 + 合集 MOC；
    真实配置 sha256 前后不变；锁定资产 0 diff）。

只做验收，不改产品代码。产物落在 build/accept/phase1_s4/s4-final-report.json。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import traceback
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from PIL import Image  # noqa: E402

from video_workbench.app.service import WorkbenchService  # noqa: E402
from video_workbench.core import nle, note_export  # noqa: E402
from video_workbench.core.downloader import classify_failure  # noqa: E402
from video_workbench.infra import db as wbdb  # noqa: E402
from video_workbench.infra.repo import Repo  # noqa: E402


BASE = ROOT / "build" / "accept" / "phase1_s4"
SERVICE_DIR = BASE / "service"
MEDIA_DIR = BASE / "media"
EXPORT_DIR = BASE / "export"
HOME_DIR = BASE / "home"
REPORT_PATH = BASE / "s4-final-report.json"

REAL_HOME = Path(os.environ.get("USERPROFILE") or Path.home())
REAL_CONFIG_FILES = (
    REAL_HOME / ".bili-scribe" / "config.yaml",
    REAL_HOME / ".bili-scribe" / "workbench.json",
)

PRIMARY_URL = "https://www.youtube.com/watch?v=Y6bbMQXQ180"
AUTO_ONLY_URL = "https://www.youtube.com/watch?v=UNP03fDSj1U"
PLAYLIST_URL = "https://www.youtube.com/playlist?list=PLbpi6ZahtOH6Blw3RGYpWkSByi_T7Rygb"

CHECKS: list[dict[str, Any]] = []
SKIPS: list[dict[str, str]] = []
DETAILS: dict[str, Any] = {}
SAMPLES: dict[str, Any] = {}


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _display_path(path: Path) -> str:
    text = str(path)
    for base, label in ((str(REAL_HOME), "<USER_HOME>"), (str(ROOT), "<REPO>")):
        if base and text.lower().startswith(base.lower()):
            return label + text[len(base) :]
    return text


def _repo_rel(path: str | Path) -> str:
    try:
        return Path(path).resolve().relative_to(ROOT).as_posix()
    except Exception:  # noqa: BLE001
        return _display_path(Path(path))


def check(group: str, name: str, ok: bool, detail: str = "") -> None:
    entry = {"group": group, "name": name, "ok": bool(ok), "detail": str(detail or "")}
    CHECKS.append(entry)
    mark = "ok  " if ok else "FAIL"
    print(f"[{mark}] {group} · {name}" + (f" — {detail}" if detail else ""))


def skip(group: str, name: str, reason: str) -> None:
    SKIPS.append({"group": group, "name": name, "reason": reason})
    print(f"[skip] {group} · {name} — {reason}")


def _snapshot_configs() -> dict[str, str]:
    result: dict[str, str] = {}
    for path in REAL_CONFIG_FILES:
        if path.is_file():
            result[_display_path(path)] = _sha256_file(path)
    tree = REAL_HOME / ".video-workbench"
    if tree.is_dir():
        for item in sorted(tree.rglob("*")):
            if item.is_file():
                result[_display_path(item)] = _sha256_file(item)
    return result


def _write_config(path: Path, proxy: str) -> None:
    payload = {
        "schema_version": 1,
        "ui": {"skin": "ark"},
        "storage": {
            "db_path": str(SERVICE_DIR / "wb.db"),
            "key_path": str(SERVICE_DIR / "key.bin"),
            "media_root": str(MEDIA_DIR),
            "cache_root": str(SERVICE_DIR / "cache"),
            "models_root": str(SERVICE_DIR / "models"),
            "ffmpeg_dir": str(SERVICE_DIR / "bin"),
            "export_dir": str(EXPORT_DIR),
        },
        "download": {
            "quality": "480P",
            "proxy": proxy,
            "youtube_cookies_file": "",
            "concurrency": 1,
            "backend": "ytdlp",
        },
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def call(router: Any, method: str, params: dict[str, Any]) -> dict[str, Any]:
    request_id = f"accept-s4-{method}-{int(time.time() * 1000)}"
    result = router.dispatch(method, params, request_id=request_id)
    if not result.get("ok"):
        raise RuntimeError(f"{method} 失败：{json.dumps(result.get('error'), ensure_ascii=False)}")
    return result.get("data") or {}


def call_error(router: Any, method: str, params: dict[str, Any]) -> dict[str, Any]:
    request_id = f"accept-s4-err-{method}-{int(time.time() * 1000)}"
    result = router.dispatch(method, params, request_id=request_id)
    if result.get("ok"):
        raise AssertionError(f"{method} 本应失败却成功")
    return result.get("error") or {}


def call_retry(
    router: Any, method: str, params: dict[str, Any], *, attempts: int = 3
) -> dict[str, Any]:
    """YouTube 偶发 bot_check 是外部限流，不是产品缺陷；同一请求重试有限次。"""
    last: Exception | None = None
    for index in range(attempts):
        try:
            return call(router, method, params)
        except RuntimeError as exc:
            text = str(exc)
            last = exc
            if "err.YT_BOT_CHECK" not in text or index == attempts - 1:
                raise
            delay = 8 * (index + 1)
            print(f"[note] {method} 遇到 YouTube bot_check，{delay}s 后重试 {index + 2}/{attempts}")
            time.sleep(delay)
    raise last or RuntimeError(f"{method} 失败")


def wait_job(service: WorkbenchService, job_id: str, timeout: float = 600.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last: dict[str, Any] = {}
    while time.monotonic() < deadline:
        last = service.jobs.get(job_id)
        status = str(last.get("status") or "")
        if status in ("succeeded", "failed", "canceled"):
            return last
        time.sleep(0.25)
    raise TimeoutError(f"任务 {job_id} 在 {timeout}s 内未结束，最后状态={last.get('status')!r}")


def _probe_info(router: Any, url: str) -> dict[str, Any]:
    return call(router, "summary.light.probe", {"url": url})


def _frontmatter(text: str) -> dict[str, str]:
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    end = None
    for index in range(1, len(lines)):
        if lines[index].strip() == "---":
            end = index
            break
    if end is None:
        return {}
    out: dict[str, str] = {}
    for line in lines[1:end]:
        if not line.strip() or line.startswith((" ", "\t")):
            continue
        key, sep, value = line.partition(":")
        if sep:
            out[key.strip()] = value.strip().strip('"').strip("'")
    return out


def _srt_cues(text: str) -> list[tuple[int, int, str]]:
    cues: list[tuple[int, int, str]] = []
    for block in re.split(r"\r?\n\r?\n", text.strip()):
        lines = block.splitlines()
        if len(lines) < 3:
            continue
        match = re.match(
            r"(\d{2}):(\d{2}):(\d{2}),(\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2}),(\d{3})",
            lines[1].strip(),
        )
        if not match:
            continue
        nums = [int(value) for value in match.groups()]
        start = nums[0] * 3600000 + nums[1] * 60000 + nums[2] * 1000 + nums[3]
        end = nums[4] * 3600000 + nums[5] * 60000 + nums[6] * 1000 + nums[7]
        cues.append((start, end, "\n".join(lines[2:]).strip()))
    return cues


def _jpg_width(path: Path) -> int:
    with Image.open(path) as image:
        return int(image.width)


def _check_note_folder(package: Path, title: str, expected_frames: int) -> dict[str, Any]:
    md = package / f"{title}.md"
    assets = package / "assets"
    names = sorted(item.name for item in assets.glob("*.jpg")) if assets.is_dir() else []
    widths = [_jpg_width(assets / name) for name in names] if names else []
    return {
        "package": _repo_rel(package),
        "markdown": _repo_rel(md) if md.is_file() else "",
        "frames": len(names),
        "widths": widths,
        "all_1280": bool(widths) and all(width == 1280 for width in widths),
        "text": md.read_text(encoding="utf-8") if md.is_file() else "",
    }


def _check_zip(zip_path: Path) -> dict[str, Any]:
    with zipfile.ZipFile(zip_path) as archive:
        names = archive.namelist()
        jpgs = [name for name in names if name.lower().endswith(".jpg")]
        md_names = [name for name in names if name.lower().endswith(".md")]
        widths: list[int] = []
        tmp = BASE / "tmp_zip_check"
        if tmp.exists():
            shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True, exist_ok=True)
        for index, name in enumerate(jpgs):
            target = tmp / f"z{index}.jpg"
            with archive.open(name) as source, target.open("wb") as dest:
                shutil.copyfileobj(source, dest)
            widths.append(_jpg_width(target))
        md_bytes = archive.read(md_names[0]) if md_names else b""
        return {
            "zip": _repo_rel(zip_path),
            "names": names,
            "posix_only": all("\\" not in name for name in names),
            "md_count": len(md_names),
            "jpg_count": len(jpgs),
            "widths": widths,
            "all_1280": bool(widths) and all(width == 1280 for width in widths),
            "markdown": md_bytes.decode("utf-8", errors="replace"),
        }


def _summary_content(times: list[int], one_line: str) -> dict[str, Any]:
    return {
        "one_line": one_line,
        "summary_md": "这段用于 S4 联合终验：真实 YouTube 字幕进入结构化摘要，时间线反链与 Obsidian 包共用同一份数据。",
        "key_points": ["真实 humans 字幕轨", "时间线回链", "Obsidian 笔记包"],
        "timeline": [
            {"t": note_export.format_timecode(second), "text": f"验收时间点 {index + 1}"}
            for index, second in enumerate(times)
        ],
    }


def _insert_summary(
    repo: Repo, project_id: str, content: dict[str, Any], markdown: str
) -> dict[str, Any]:
    return repo.summary_insert(
        project_id,
        content=content,
        content_md=markdown,
        role="S4 联合终验",
        model="accept_phase1_s4_final",
        status="ready",
    )


def _git(args: list[str]) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    git_cmd = r"C:\Program Files\Git\cmd"
    env["PATH"] = git_cmd + ";" + env.get("PATH", "")
    return subprocess.run(
        ["git", *args],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
    )


def _locked_dirty() -> list[str]:
    prefixes = (
        "bili_scribe/",
        "video_workbench/resources/prompts/",
        "video_workbench/core/summary/roles.py",
        "video_workbench/core/summary/summarizer.py",
        "video_workbench/infra/notecache.py",
        "ruff.toml",
        "desktop/e2e/m3/",
        "desktop/e2e/m6/",
        "desktop/e2e/post-m6-b3/",
    )
    proc = _git(["status", "--porcelain=v1", "-z"])
    entries = [item for item in (proc.stdout or "").split("\0") if item]
    dirty: list[str] = []
    for entry in entries:
        path = entry[3:].replace("\\", "/") if len(entry) > 3 else ""
        if any(path == prefix.rstrip("/") or path.startswith(prefix) for prefix in prefixes):
            dirty.append(entry)
    return dirty


def _make_media(
    ffmpeg: str, dest: Path, *, fps_expr: str = "30000/1001", duration: int = 8
) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"smptehdbars=s=1280x720:r={fps_expr}:d={duration}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:sample_rate=48000:duration={duration}",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-pix_fmt",
            "yuv420p",
            "-r",
            fps_expr,
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-t",
            str(duration),
            str(dest),
        ],
        check=True,
        capture_output=True,
    )


def _assert_srt(path: Path) -> tuple[bool, str, int]:
    if not path.is_file():
        return False, "srt 文件不存在", 0
    cues = _srt_cues(path.read_text(encoding="utf-8", errors="replace"))
    if not cues:
        return False, "srt 无有效 cue", 0
    starts = [cue[0] for cue in cues]
    ok = starts[0] == 0 and all(starts[i] <= starts[i + 1] for i in range(len(starts) - 1))
    return ok, f"cues={len(cues)} first={starts[0]}ms last={starts[-1]}ms", len(cues)


def _deliver(
    router: Any, service: WorkbenchService, project_id: str, candidate_ids: list[str], channel: str
) -> dict[str, Any]:
    data = call(
        router,
        "clip.deliver",
        {
            "project_id": project_id,
            "candidate_ids": candidate_ids,
            "channel": channel,
            "order_mode": "timeline",
            "place_in_app": False,
        },
    )
    job = data.get("job") or {}
    final = wait_job(service, str(job.get("id") or ""), timeout=300.0)
    if str(final.get("status") or "") != "succeeded":
        raise RuntimeError(f"clip.deliver {channel} 失败：{final.get('error_message') or final}")
    return final.get("result") or {}


def _fetch_probe(router: Any, url: str, key: str) -> dict[str, Any]:
    info = _probe_info(router, url)
    SAMPLES[key] = {
        "url": url,
        "kind": info.get("kind"),
        "title": info.get("title"),
        "channel": info.get("up_name"),
        "duration_ms": info.get("duration_ms"),
        "page_count": info.get("page_count"),
        "external_id": info.get("external_id"),
        "source_url": info.get("source_url"),
        "subtitles_total": len(info.get("subtitles") or []),
        "subtitles_human": len(info.get("subtitles_human") or []),
        "subtitles_auto": len(info.get("subtitles_auto") or []),
        "subtitles_auto_only": info.get("subtitles_auto_only"),
        "chapters": len(info.get("chapters") or []),
        "chapter_titles": [str(item.get("title") or "") for item in (info.get("chapters") or [])][
            :3
        ],
    }
    return info


def run_a2(service: WorkbenchService, router: Any, ffmpeg: str) -> None:
    DETAILS["a2"] = {}
    # schema
    check("A2", "SCHEMA_VERSION == 8", wbdb.SCHEMA_VERSION == 8, f"actual={wbdb.SCHEMA_VERSION}")
    schema_path = BASE / "schema" / "v8.sqlite"
    if schema_path.exists():
        schema_path.unlink()
    schema_path.parent.mkdir(parents=True, exist_ok=True)
    conn = wbdb.open_and_migrate(schema_path)
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(wb_project)")}
        indexes = {row[1] for row in conn.execute("PRAGMA index_list(wb_project)")}
        check(
            "A2",
            "v8 身份列与索引",
            {"platform", "external_id", "source_url"} <= columns
            and "idx_wb_project_external" in indexes,
            f"columns={sorted(columns & {'platform', 'external_id', 'source_url'})} indexes={sorted(indexes)}",
        )
    finally:
        conn.close()

    # v7 -> v8 migration
    mig_path = BASE / "schema" / "v7.sqlite"
    if mig_path.exists():
        mig_path.unlink()
    conn = wbdb.open_and_migrate(mig_path)
    repo = Repo(conn)
    made = repo.project_create(
        title="旧项目", bvid="BV1xx411c7mD", root_dir=str(BASE / "schema" / "old")
    )
    conn.execute("DROP INDEX IF EXISTS idx_wb_project_external")
    conn.execute("ALTER TABLE wb_project DROP COLUMN platform")
    conn.execute("ALTER TABLE wb_project DROP COLUMN external_id")
    conn.execute("ALTER TABLE wb_project DROP COLUMN source_url")
    conn.execute("PRAGMA user_version=7")
    conn.commit()
    conn.close()
    conn = wbdb.open_and_migrate(mig_path)
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(wb_project)")}
        row = Repo(conn).project_get(str(made["id"])) or {}
        migrated = (
            {"platform", "external_id", "source_url"} <= columns
            and row.get("bvid") == "BV1xx411c7mD"
            and row.get("platform") == "bilibili"
            and "idx_wb_project_external"
            in {item[1] for item in conn.execute("PRAGMA index_list(wb_project)")}
        )
        check(
            "A2",
            "v7→v8 迁移保留 bvid 并补平台",
            migrated,
            f"platform={row.get('platform')!r} bvid={row.get('bvid')!r}",
        )
    finally:
        conn.close()

    # rpc baseline 148 双向
    baseline_path = ROOT / "tests" / "wb" / "rpc_baseline.txt"
    baseline = {
        line.strip()
        for line in baseline_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }
    actual = set(service.router.names())
    bidir = baseline == actual
    check(
        "A2",
        "rpc_baseline 148 双向一致",
        len(baseline) == 148 and bidir,
        f"baseline={len(baseline)} actual={len(actual)} missing={sorted(baseline - actual)[:5]} extra={sorted(actual - baseline)[:5]}",
    )
    DETAILS["a2"]["rpc_baseline"] = {
        "count": len(baseline),
        "actual": len(actual),
        "bidirectional": bidir,
    }

    # NLE constants
    check(
        "A2",
        "NLE 5 通道顺位",
        tuple(nle.CHANNELS) == ("fcpxml", "otio", "premiere_xml", "bundle", "jianying"),
        f"channels={nle.CHANNELS}",
    )
    check(
        "A2",
        "NLE 默认通道 fcpxml",
        nle.DEFAULT_CHANNEL == "fcpxml",
        f"actual={nle.DEFAULT_CHANNEL}",
    )
    fps = nle.rational_fps(29.97)
    check("A2", "29.97 → 30000/1001 NTSC", fps == (30000, 1001, True), f"actual={fps}")

    # direct 0-point SRT
    direct_srt = nle.build_aligned_srt(
        [
            {"start_ms": 0, "end_ms": 1200, "text": "开拍"},
            {"start_ms": 1200, "end_ms": 2600, "text": "第二句"},
        ],
        [{"name": "a", "start_ms": 0, "end_ms": 2600}],
    )
    direct_cues = _srt_cues(direct_srt)
    check(
        "A2",
        "NLE 0 点 SRT（直接构造）",
        bool(direct_cues) and direct_cues[0][0] == 0,
        f"cues={len(direct_cues)} first={direct_cues[0][0] if direct_cues else None}",
    )

    # note_export FRONTMATTER
    expected_keys = (
        "title",
        "source_url",
        "platform",
        "author",
        "duration",
        "role",
        "model",
        "summary_version",
        "exported_at",
        "tags",
    )
    check(
        "A2",
        "Obsidian frontmatter 10 字段",
        tuple(note_export.FRONTMATTER_KEYS) == expected_keys,
        f"actual={note_export.FRONTMATTER_KEYS}",
    )
    nodes = note_export.normalize_timeline(
        [
            {"t": note_export.format_timecode(index * 10), "text": f"节点 {index}"}
            for index in range(30)
        ]
    )
    picked = note_export.select_export_timestamps(nodes, 16)
    secs = [int(node.seconds or 0) for node in picked]
    check(
        "A2",
        "Obsidian max_frames=16 首尾抽稀",
        len(picked) == 16
        and secs[0] == 0
        and secs[-1] == 290
        and len(set(secs)) == 16
        and secs == sorted(secs),
        f"picked={len(picked)} first={secs[0] if secs else None} last={secs[-1] if secs else None}",
    )
    DETAILS["a2"]["thinning"] = {"count": len(picked), "seconds": secs}

    # 29.97 sample + fcpxml & 0-point srt
    sample = MEDIA_DIR / "nle-2997" / "bars.mp4"
    _make_media(ffmpeg, sample, fps_expr="30000/1001", duration=8)
    project = service.repo.project_create(
        title="S4 NLE 29.97 样本",
        source_kind="local",
        root_dir=str(sample.parent),
        stage="downloaded",
        status="ready",
    )
    pid = str(project["id"])
    service.repo.asset_upsert_singleton(
        pid,
        "source",
        str(sample),
        duration_ms=8000,
        width=1280,
        height=720,
        fps=29.97,
        vcodec="h264",
        acodec="aac",
    )
    service.repo.transcript_upsert(
        pid,
        segments=[
            {"start_ms": 0, "end_ms": 2200, "text": "零秒开始"},
            {"start_ms": 2200, "end_ms": 5000, "text": "第二段"},
        ],
        language="zh",
        model="accept_phase1_s4_final",
    )
    c1 = service.repo.candidate_insert(pid, kind="clip", start_ms=0, end_ms=4000, title="一段")
    c2 = service.repo.candidate_insert(pid, kind="clip", start_ms=4000, end_ms=7600, title="二段")
    nle_result = _deliver(router, service, pid, [str(c1["id"]), str(c2["id"])], "fcpxml")
    fcpxml_path = Path(str(nle_result.get("path") or ""))
    fcpxml_text = (
        fcpxml_path.read_text(encoding="utf-8", errors="replace") if fcpxml_path.is_file() else ""
    )
    srt_path = Path(str(nle_result.get("subtitle_path") or ""))
    srt_ok, srt_detail, srt_count = _assert_srt(srt_path)
    check(
        "A2",
        "29.97 fcpxml 帧率",
        'frameDuration="1001/30000s"' in fcpxml_text,
        f"path={_repo_rel(fcpxml_path)} frameDuration={'1001/30000s' if '1001/30000s' in fcpxml_text else 'missing'}",
    )
    check("A2", "29.97 fcpxml 伴生 SRT 0 点", srt_ok, f"{srt_detail} path={_repo_rel(srt_path)}")
    DETAILS["a2"]["nle_sample"] = {
        "project_id": pid,
        "fcpxml": _repo_rel(fcpxml_path),
        "srt": _repo_rel(srt_path),
        "srt_cues": srt_count,
    }

    # nle.info 实际返回
    info = call(router, "nle.info", {})
    channel_keys = [str(item.get("key")) for item in (info.get("channels") or [])]
    check(
        "A2",
        "nle.info 5 通道与默认值",
        channel_keys == ["fcpxml", "otio", "premiere_xml", "bundle", "jianying"]
        and info.get("default_channel") == "fcpxml",
        f"keys={channel_keys} default={info.get('default_channel')!r}",
    )

    # locked assets 0 diff
    dirty = _locked_dirty()
    check("A2", "锁定资产 0 改动", not dirty, f"dirty={dirty[:5]}")

    # real config unchanged
    before = _snapshot_configs()
    # actual comparison is done in main after service close; here only record pre snapshot.
    DETAILS["a2"]["config_before"] = before


def run_a1(service: WorkbenchService, router: Any, ffmpeg: str, proxy: str) -> None:
    DETAILS["a1"] = {}
    repo = service.repo

    # 1) real probe primary
    primary = _fetch_probe(router, PRIMARY_URL, "primary")
    check(
        "A1",
        "真实视频 probe：YouTube + 人工字幕 + 章节",
        primary.get("platform") == "youtube"
        and primary.get("kind") == "video"
        and len(primary.get("subtitles_human") or []) > 0
        and len(primary.get("chapters") or []) > 0,
        f"title={primary.get('title')!r} human={len(primary.get('subtitles_human') or [])} auto={len(primary.get('subtitles_auto') or [])} chapters={len(primary.get('chapters') or [])}",
    )

    # 2) light prepare human
    light = call_retry(router, "summary.light.prepare", {"url": PRIMARY_URL})
    light_pid = str(light.get("project_id") or "")
    light_project = repo.project_get(light_pid) or {}
    check(
        "A1",
        "summary.light.prepare 人工字幕落项目",
        light.get("origin") == "youtube_human"
        and int(light.get("segments") or 0) > 10
        and str(light_project.get("platform") or "") == "youtube"
        and bool(light.get("external_id")),
        f"origin={light.get('origin')} segments={light.get('segments')} project={light_pid}",
    )
    DETAILS["a1"]["light"] = {
        "project_id": light_pid,
        "origin": light.get("origin"),
        "segments": light.get("segments"),
        "duration_sec": light.get("duration_sec"),
        "reused": light.get("reused"),
    }

    # 3) structured summary + degraded folder export (no source asset yet)
    duration_ms = int(light.get("duration_sec") or 0) * 1000 or int(primary.get("duration_ms") or 0)
    duration_sec = max(1, duration_ms // 1000)
    times = [min(duration_sec - 1, 12), min(duration_sec - 1, 105)]
    content = _summary_content(times, "真实 YouTube 人工字幕的结构化摘要样本")
    markdown = "\n".join(
        [
            f"# {light.get('title') or primary.get('title')}",
            "",
            "## 摘要",
            content["summary_md"],
            "",
            "## 时间线",
            *[f"- [{note_export.format_timecode(second)}] 验收时间点" for second in times],
            "",
        ]
    )
    summary = _insert_summary(repo, light_pid, content, markdown)
    check(
        "A1",
        "结构化摘要写入（content + markdown）",
        bool(summary.get("id")) and bool((summary.get("content") or {}).get("timeline")),
        f"summary_id={summary.get('id')} nodes={len((summary.get('content') or {}).get('timeline') or [])}",
    )
    degraded = call(
        router,
        "summary.export",
        {"project_id": light_pid, "include_frames": True, "format": "folder"},
    )
    degraded_folder = Path(str(degraded.get("path") or ""))
    degraded_md = Path(str(degraded.get("markdown_path") or ""))
    degraded_text = (
        degraded_md.read_text(encoding="utf-8", errors="replace") if degraded_md.is_file() else ""
    )
    fm = _frontmatter(degraded_text)
    check(
        "A1",
        "无源视频时纯文本降级",
        bool(degraded.get("degraded"))
        and int(degraded.get("frames_count") or 0) == 0
        and degraded.get("note_code") == "summary.export.note.noSource",
        f"degraded={degraded.get('degraded')} frames={degraded.get('frames_count')} note_code={degraded.get('note_code')} path={_repo_rel(degraded_folder)}",
    )
    check(
        "A1",
        "笔记 YAML 10 字段 + 平台",
        len(fm) == 10 and fm.get("platform") == "youtube" and "source_url" in fm,
        f"keys={len(fm)} platform={fm.get('platform')!r} source_url={fm.get('source_url')!r}",
    )
    check(
        "A1",
        "youtu.be 时间点回链",
        "https://youtu.be/Y6bbMQXQ180?t=12" in degraded_text
        and "https://youtu.be/Y6bbMQXQ180?t=105" in degraded_text,
        f"t12={'yes' if '?t=12' in degraded_text else 'no'} t105={'yes' if '?t=105' in degraded_text else 'no'}",
    )
    DETAILS["a1"]["degraded_export"] = {
        "path": _repo_rel(degraded_folder),
        "markdown_path": _repo_rel(degraded_md),
        "frames": degraded.get("frames_count"),
        "degraded": degraded.get("degraded"),
        "frontmatter_keys": sorted(fm),
    }

    # 4) auto-only dual path
    auto_probe = _fetch_probe(router, AUTO_ONLY_URL, "auto_only")
    check(
        "A1",
        "仅自动字幕样本 probe",
        auto_probe.get("subtitles_auto_only") is True
        and len(auto_probe.get("subtitles_human") or []) == 0
        and len(auto_probe.get("subtitles_auto") or []) > 0,
        f"auto_only={auto_probe.get('subtitles_auto_only')} human={len(auto_probe.get('subtitles_human') or [])} auto={len(auto_probe.get('subtitles_auto') or [])}",
    )
    err = call_error(router, "summary.light.prepare", {"url": AUTO_ONLY_URL})
    check(
        "A1",
        "仅自动字幕默认拒绝并给 YT_AUTO_ONLY",
        err.get("msg_code") == "err.YT_AUTO_ONLY" and "Traceback" not in str(err),
        f"code={err.get('code')} msg_code={err.get('msg_code')} message={err.get('message')!r}",
    )
    auto_light = call_retry(
        router, "summary.light.prepare", {"url": AUTO_ONLY_URL, "use_auto_subtitle": True}
    )
    check(
        "A1",
        "use_auto_subtitle=True 走 youtube_auto",
        auto_light.get("origin") == "youtube_auto" and int(auto_light.get("segments") or 0) > 10,
        f"origin={auto_light.get('origin')} segments={auto_light.get('segments')} project={auto_light.get('project_id')}",
    )
    DETAILS["a1"]["auto_only"] = {
        "project_id": auto_light.get("project_id"),
        "origin": auto_light.get("origin"),
        "segments": auto_light.get("segments"),
    }

    # 5) playlist parse
    playlist = _fetch_probe(router, PLAYLIST_URL, "playlist")
    items = playlist.get("items") or []
    check(
        "A1",
        "Playlist 解析",
        playlist.get("kind") == "playlist"
        and int(playlist.get("page_count") or 0) >= 10
        and len(items) == int(playlist.get("page_count") or 0)
        and all(str(item.get("platform") or "") == "youtube" for item in items),
        f"kind={playlist.get('kind')} page_count={playlist.get('page_count')} items={len(items)} first={items[0].get('external_id') if items else None}",
    )
    resolved = call(router, "download.resolve", {"url": PLAYLIST_URL})
    resolved_items = resolved.get("items") or []
    check(
        "A1",
        "download.resolve Playlist 条目",
        int(resolved.get("count") or 0) >= 10 and len(resolved_items) >= 10,
        f"count={resolved.get('count')} items={len(resolved_items)} title={resolved.get('title')!r}",
    )
    DETAILS["a1"]["playlist"] = {
        "page_count": playlist.get("page_count"),
        "resolved": resolved.get("count"),
    }

    # 6) failure msg_code (offline classify_failure fixtures)
    cases = {
        "bot_check": "Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication.",
        "age_restricted": "This video is age-restricted and only available with a verified account. Sign in to confirm your age.",
        "private": "Private video. Sign in if you've been granted access to this video.",
    }
    failure_results: dict[str, Any] = {}
    for key, stderr in cases.items():
        exc = classify_failure(stderr)
        failure_results[key] = {
            "code": getattr(exc, "code", ""),
            "message": getattr(exc, "message", ""),
            "msg_code": getattr(exc, "msg_code", ""),
            "traceback_free": "Traceback" not in str(exc),
        }
    check(
        "A1",
        "失败语义 msg_code 三类",
        all(item["msg_code"] and item["traceback_free"] for item in failure_results.values()),
        json.dumps(failure_results, ensure_ascii=False),
    )
    DETAILS["a1"]["failures"] = failure_results

    # 7) real download (primary video; project is the same light project row)
    item = {
        "platform": "youtube",
        "external_id": primary.get("external_id"),
        "title": primary.get("title"),
        "part_title": "",
        "page": 1,
        "duration_ms": primary.get("duration_ms"),
        "source_url": primary.get("source_url"),
        "chapters": primary.get("chapters") or [],
    }
    started = call(
        router,
        "download.start",
        {
            "items": [item],
            "quality": "480P",
            "up_name": primary.get("up_name") or "",
            "collection_title": "",
        },
    )
    job = started.get("job") or {}
    final = wait_job(service, str(job.get("id") or ""), timeout=600.0)
    result = final.get("result") or {}
    row0 = (result.get("items") or [{}])[0]
    download_pid = str(row0.get("project_id") or light_pid)
    asset = next((a for a in repo.asset_list(download_pid) if a.get("kind") == "source"), {})
    source_path = Path(str(asset.get("path") or ""))
    check(
        "A1",
        "真实 YouTube 下载成功",
        str(final.get("status")) == "succeeded"
        and int(result.get("ok") or 0) == 1
        and source_path.is_file(),
        f"status={final.get('status')} ok={result.get('ok')} path={_repo_rel(source_path)} bytes={asset.get('bytes')}",
    )
    check(
        "A1",
        "真实本地视频可读 + 人工字幕仍在",
        source_path.is_file()
        and int(asset.get("duration_ms") or 0) > 200000
        and len((repo.transcript_get(download_pid) or {}).get("segments") or []) > 10,
        f"duration_ms={asset.get('duration_ms')} fps={asset.get('fps')} segments={len((repo.transcript_get(download_pid) or {}).get('segments') or [])}",
    )
    DETAILS["a1"]["download"] = {
        "job_id": job.get("id"),
        "project_id": download_pid,
        "path": _repo_rel(source_path),
        "bytes": asset.get("bytes"),
        "duration_ms": asset.get("duration_ms"),
        "fps": asset.get("fps"),
        "segments": len((repo.transcript_get(download_pid) or {}).get("segments") or []),
    }

    # 8) note package with real frames: folder (default max_frames=16) + zip
    segments = list((repo.transcript_get(download_pid) or {}).get("segments") or [])
    total_sec = max(2, int(asset.get("duration_ms") or 0) // 1000)
    nodes_times = [
        max(0, min(total_sec - 1, 1 + round(index * (total_sec - 2) / 17))) for index in range(18)
    ]
    download_content = _summary_content(nodes_times, "真实本地视频 + 人工字幕的 Obsidian 包")
    download_md = "\n".join(
        [
            f"# {primary.get('title')}",
            "",
            "## 摘要",
            download_content["summary_md"],
            "",
            "## 时间线",
            *[f"- [{note_export.format_timecode(second)}] 真实下载验收" for second in nodes_times],
            "",
        ]
    )
    download_summary = _insert_summary(repo, download_pid, download_content, download_md)
    folder_export = call(
        router,
        "summary.export",
        {"project_id": download_pid, "include_frames": True, "format": "folder"},
    )
    folder_path = Path(str(folder_export.get("path") or ""))
    folder_title = str(folder_export.get("title") or "")
    folder_check = (
        _check_note_folder(folder_path, folder_title, 16)
        if folder_path.is_dir()
        else {
            "frames": 0,
            "all_1280": False,
            "text": "",
            "markdown": "",
        }
    )
    folder_fm = _frontmatter(folder_check["text"])
    check(
        "A1",
        "Obsidian 文件夹包 16 帧",
        int(folder_export.get("frames_count") or 0) == 16
        and int(folder_check["frames"]) == 16
        and folder_check["all_1280"],
        f"frames={folder_export.get('frames_count')} files={folder_check['frames']} widths={sorted(set(folder_check['widths']))} path={_repo_rel(folder_path)}",
    )
    check(
        "A1",
        "Obsidian 文件夹包 frontmatter + 回链 + 图片引用",
        len(folder_fm) == 10
        and "youtu.be/Y6bbMQXQ180?t=" in folder_check["text"]
        and "](assets/" in folder_check["text"],
        f"keys={len(folder_fm)} backlink={'yes' if '?t=' in folder_check['text'] else 'no'} image_ref={'yes' if '](assets/' in folder_check['text'] else 'no'}",
    )
    zip_export = call(
        router,
        "summary.export",
        {"project_id": download_pid, "include_frames": True, "format": "zip"},
    )
    zip_path = Path(str(zip_export.get("path") or ""))
    zip_check = (
        _check_zip(zip_path)
        if zip_path.is_file()
        else {
            "names": [],
            "posix_only": False,
            "md_count": 0,
            "jpg_count": 0,
            "all_1280": False,
            "markdown": "",
        }
    )
    check(
        "A1",
        "Obsidian ZIP 包 POSIX 路径 + 16 帧 1280px",
        zip_export.get("format") == "zip"
        and int(zip_export.get("frames_count") or 0) == 16
        and zip_check["posix_only"]
        and zip_check["md_count"] == 1
        and zip_check["jpg_count"] == 16
        and zip_check["all_1280"],
        f"frames={zip_export.get('frames_count')} jpg={zip_check['jpg_count']} md={zip_check['md_count']} posix={zip_check['posix_only']} widths={sorted(set(zip_check['widths']))} path={_repo_rel(zip_path)}",
    )
    DETAILS["a1"]["notes"] = {
        "summary_id": download_summary.get("id"),
        "folder": _repo_rel(folder_path),
        "folder_frames": folder_export.get("frames_count"),
        "zip": _repo_rel(zip_path),
        "zip_frames": zip_export.get("frames_count"),
        "zip_names": zip_check["names"][:4],
    }

    # 9) 5-channel NLE on real downloaded video
    first_start = int((segments[0] or {}).get("start_ms") or 0) if segments else 0
    c1_start = max(0, first_start)
    c2_start = min(total_sec - 1, c1_start + max(20, total_sec // 4)) * 1000
    c2_end = min(total_sec * 1000, c2_start + 25000)
    c1_end = min(c2_start, c1_start + 25000)
    cand1 = repo.candidate_insert(
        download_pid, kind="clip", start_ms=c1_start, end_ms=c1_end, title="真实片段一"
    )
    cand2 = repo.candidate_insert(
        download_pid, kind="clip", start_ms=c2_start, end_ms=c2_end, title="真实片段二"
    )
    channel_results: dict[str, Any] = {}
    channel_srt: dict[str, Any] = {}
    for channel in ("fcpxml", "otio", "premiere_xml", "bundle", "jianying"):
        # bundle / jianying 的产品语义是"单段降级包/单段草稿"，多段拼接只有三条 NLE 工程通道支持。
        multi_clip = channel in ("fcpxml", "otio", "premiere_xml")
        ids = [str(cand1["id"]), str(cand2["id"])] if multi_clip else [str(cand1["id"])]
        delivered = _deliver(router, service, download_pid, ids, channel)
        channel_results[channel] = {
            "channel": delivered.get("channel"),
            "clip_count": delivered.get("clip_count"),
            "expected_clip_count": 2 if multi_clip else 1,
            "path": _repo_rel(str(delivered.get("path") or "")),
            "files": len(delivered.get("files") or []),
            "bytes": delivered.get("bytes"),
        }
        if channel in ("fcpxml", "otio", "premiere_xml"):
            srt = Path(str(delivered.get("subtitle_path") or ""))
            ok, detail, count = _assert_srt(srt)
            channel_srt[channel] = {
                "ok": ok,
                "detail": detail,
                "cues": count,
                "path": _repo_rel(srt),
            }
    check(
        "A1",
        "5 通道 NLE 全部交付",
        all(
            item.get("channel") == key
            and int(item.get("clip_count") or 0) == int(item.get("expected_clip_count") or 0)
            and int(item.get("files") or 0) > 0
            for key, item in channel_results.items()
        ),
        json.dumps(
            {key: item["clip_count"] for key, item in channel_results.items()}, ensure_ascii=False
        ),
    )
    check(
        "A1",
        "3 个 NLE 通道伴生 SRT 0 点",
        bool(channel_srt) and all(item["ok"] for item in channel_srt.values()),
        json.dumps({key: item["detail"] for key, item in channel_srt.items()}, ensure_ascii=False),
    )
    DETAILS["a1"]["nle"] = {"channels": channel_results, "srt": channel_srt}

    # 10) collection MOC
    collection_title = "S4 验收合集"
    repo.collection_upsert(
        title=collection_title,
        kind="collection",
        source_url="",
        up_name=primary.get("up_name") or "",
    )
    for pid in (download_pid, str(auto_light.get("project_id") or "")):
        if pid:
            repo.project_update(pid, collection_title=collection_title)
    col = repo.collection_upsert(title=collection_title, kind="collection")
    collection_summary = repo.collection_summary_insert(
        str(col["id"]),
        content={
            "theme": "S4 联合终验合集总览",
            "conclusions": ["真实 YouTube 样本与自动字幕样本均进入同一 MOC"],
            "watch_order": [{"title": primary.get("title"), "reason": "人工字幕主样本"}],
        },
        content_md="# S4 验收合集\n",
        role="S4 联合终验",
        model="accept_phase1_s4_final",
    )
    col_export = call(
        router,
        "summary.export",
        {"collection_id": str(col["id"]), "format": "folder"},
    )
    col_md = Path(str(col_export.get("markdown_path") or ""))
    col_text = col_md.read_text(encoding="utf-8", errors="replace") if col_md.is_file() else ""
    check(
        "A1",
        "合集 MOC 导出",
        col_export.get("scope") == "collection"
        and "## 分集索引" in col_text
        and col_text.count("](http") >= 2,
        f"scope={col_export.get('scope')} links={col_text.count('](http')} path={_repo_rel(Path(str(col_export.get('path') or '')))} summary={collection_summary.get('id')}",
    )
    DETAILS["a1"]["collection"] = {
        "collection_id": str(col["id"]),
        "summary_id": collection_summary.get("id"),
        "path": _repo_rel(Path(str(col_export.get("path") or ""))),
        "links": col_text.count("](http"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase 1 S4 D5 joint final acceptance")
    parser.add_argument("--config", default=str(BASE / "workbench.json"))
    parser.add_argument("--proxy", default=os.environ.get("HTTP_PROXY") or "http://127.0.0.1:8080")
    args = parser.parse_args()

    started_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    before_config = _snapshot_configs()
    print(
        f"[note] real config snapshot files={len(before_config)} sha={hashlib.sha256(json.dumps(before_config, sort_keys=True).encode()).hexdigest()[:16]}"
    )

    for directory in (SERVICE_DIR, MEDIA_DIR, EXPORT_DIR, HOME_DIR):
        if directory.exists():
            shutil.rmtree(directory, ignore_errors=True)
        directory.mkdir(parents=True, exist_ok=True)

    cfg_path = Path(args.config)
    _write_config(cfg_path, str(args.proxy))
    iso_home = HOME_DIR / f"home-{os.getpid()}-{int(time.time())}"
    iso_home.mkdir(parents=True, exist_ok=True)
    os.environ["HOME"] = str(iso_home)
    os.environ["USERPROFILE"] = str(iso_home)
    os.environ["PYTHONIOENCODING"] = "utf-8"
    if args.proxy:
        os.environ["HTTP_PROXY"] = str(args.proxy)
        os.environ["HTTPS_PROXY"] = str(args.proxy)

    service: WorkbenchService | None = None
    fatal: str = ""
    try:
        service = WorkbenchService(config_path=str(cfg_path), picker=None)
        router = service.router
        ffmpeg = str(service._ffmpeg.ffmpeg)
        check(
            "A0", "服务装配", True, f"config={_repo_rel(cfg_path)} ffmpeg={_repo_rel(Path(ffmpeg))}"
        )
        run_a2(service, router, ffmpeg)
        run_a1(service, router, ffmpeg, str(args.proxy))
    except Exception as exc:  # noqa: BLE001
        fatal = f"{type(exc).__name__}: {exc}"
        check("A0", "脚本执行", False, fatal)
        DETAILS["traceback"] = traceback.format_exc()
    finally:
        if service is not None:
            try:
                service.close()
            except Exception as exc:  # noqa: BLE001
                DETAILS["close_error"] = f"{type(exc).__name__}: {exc}"

    after_config = _snapshot_configs()
    check(
        "A2",
        "真实配置 sha256 前后一致",
        before_config == after_config,
        f"before={len(before_config)} after={len(after_config)} same={before_config == after_config}",
    )
    DETAILS.setdefault("a2", {})["config_after"] = after_config

    failures = [item["name"] for item in CHECKS if not item["ok"]]
    report = {
        "phase": "phase1-s4",
        "title": "D5 全仓终验",
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "started_at": started_at,
        "repo": {
            "branch": (_git(["rev-parse", "--abbrev-ref", "HEAD"]).stdout or "").strip(),
            "head": (_git(["rev-parse", "--short", "HEAD"]).stdout or "").strip(),
        },
        "command": {
            "argv": sys.argv,
            "python": sys.executable,
            "proxy": str(args.proxy),
            "config": _repo_rel(cfg_path),
        },
        "samples": SAMPLES,
        "checks": CHECKS,
        "skips": SKIPS,
        "summary": {
            "total": len(CHECKS),
            "passed": len(CHECKS) - len(failures),
            "failed": len(failures),
            "skipped": len(SKIPS),
            "failures": failures,
        },
        "details": DETAILS,
        "limitations": [
            "真实受限视频（bot_check / age_restricted / private）未实探；用 classify_failure 的离线回归字串验证 msg_code 映射。",
            "YouTube 样本依赖本机代理 http://127.0.0.1:8080 与网络可达性；网络不可达时对应项会失败或跳过。",
            "NLE bundle/jianying 的文件交付只校验产出存在与数量，不校验第三方软件实际导入画面。",
        ],
        "fatal": fatal,
    }
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"report": _repo_rel(REPORT_PATH), **report["summary"]}, ensure_ascii=False))
    return 0 if not failures and not fatal else 1


if __name__ == "__main__":
    raise SystemExit(main())
