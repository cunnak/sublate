#!/usr/bin/env python
"""Phase 1 S2 验收：D4 知识出口（Obsidian 带图笔记包 / 合集 MOC）。

只写 repo/build/accept/phase1_s2/；HOME/USERPROFILE 指向隔离临时目录，
保留真实 APPDATA/LOCALAPPDATA。真实用户配置前后 sha256 必须一致。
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
import tempfile
import time
import zipfile
from pathlib import Path
from typing import Any

PROJ = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJ))

from video_workbench.app.service import WorkbenchService  # noqa: E402
from video_workbench.core import note_export  # noqa: E402

FAILS: list[str] = []
REAL_HOME = Path(os.environ.get("USERPROFILE") or os.environ.get("HOME") or Path.home()).resolve()
REAL_USERPROFILE = str(os.environ.get("USERPROFILE") or "")
REAL_LOCALAPPDATA = str(os.environ.get("LOCALAPPDATA") or "")
BASE = PROJ / "build" / "accept" / "phase1_s2"
SERVICE_DIR = BASE / "service"
MEDIA_DIR = BASE / "media"
PROJECTS_DIR = BASE / "projects"
EXPORT_DIR = BASE / "export"
HOME_DIR = BASE / "home"


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"[{'ok  ' if ok else 'FAIL'}] {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        FAILS.append(name)


def note(text: str) -> None:
    print(f"[note] {text}")


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _display_path(path: Path) -> str:
    text = str(path)
    for base, label in (
        (REAL_USERPROFILE, "<USER_HOME>"),
        (str(REAL_HOME), "<USER_HOME>"),
        (REAL_LOCALAPPDATA, "<LOCALAPPDATA>"),
    ):
        if base and text.lower().startswith(str(base).lower()):
            return label + text[len(str(base)) :]
    return text


def _snapshot_tree(root: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    if not root.is_dir():
        return result
    for item in sorted(root.rglob("*")):
        if item.is_file():
            result[_display_path(item)] = _sha256_file(item)
    return result


def _config_snapshot() -> dict[str, str]:
    result: dict[str, str] = {}
    for path in (
        REAL_HOME / ".bili-scribe" / "config.yaml",
        REAL_HOME / ".bili-scribe" / "workbench.json",
    ):
        if path.is_file():
            result[_display_path(path)] = _sha256_file(path)
    result.update(_snapshot_tree(REAL_HOME / ".video-workbench"))
    return result


def _isolate_home() -> Path:
    HOME_DIR.mkdir(parents=True, exist_ok=True)
    iso = Path(tempfile.mkdtemp(prefix="wb-accept-phase1-s2-home-", dir=str(HOME_DIR)))
    os.environ["HOME"] = str(iso)
    os.environ["USERPROFILE"] = str(iso)
    return iso


def _write_config(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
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
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def call(
    router: Any, method: str, params: dict[str, Any], request_id: str = "accept-phase1-s2"
) -> dict[str, Any]:
    result = router.dispatch(method, params, request_id=request_id)
    if not result.get("ok"):
        raise SystemExit(f"{method} 失败：{json.dumps(result.get('error'), ensure_ascii=False)}")
    return result["data"]


def make_media(ffmpeg: str, dest: Path) -> None:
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
            "smptehdbars=s=1280x720:r=30:d=10",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=10",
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
            "30",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-t",
            "10",
            str(dest),
        ],
        check=True,
        capture_output=True,
    )


def _summary_content(one_line: str) -> dict[str, Any]:
    return {
        "one_line": one_line,
        "summary_md": "这一段用来验证笔记包导出：Frontmatter、时间线反链与配图引用都在同一个 Markdown 里。",
        "timeline": [
            {"t": "00:01", "text": "开场：为什么要做知识出口"},
            {"t": "00:04", "text": "抽帧与命名规则"},
            {"t": "00:08", "text": "把 Markdown 交给 Obsidian"},
        ],
        "key_points": ["导出目录可以自己选", "ZIP 内路径统一用 POSIX 斜杠"],
        "caution": "没有本地源视频时会降级成纯文本，并在 notes 里说明原因。",
    }


def make_project(
    service: WorkbenchService,
    *,
    title: str,
    root: Path,
    source: Path | None = None,
    collection: str = "",
    bvid: str = "",
) -> str:
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title=title,
        up_name="UP",
        source_kind="local",
        bvid=bvid or None,
        root_dir=str(root),
        stage="summarized",
        collection_title=collection or None,
    )
    if source is not None:
        service.repo.asset_upsert_singleton(
            project["id"],
            "source",
            str(source),
            bytes=source.stat().st_size,
            duration_ms=10_000,
            width=1280,
            height=720,
            fps=30,
        )
    content = _summary_content(title)
    service.repo.summary_insert(
        project["id"],
        content=content,
        content_md="# 摘要\n\n" + content["summary_md"],
        role="video-summary",
        model="accept-fixture",
    )
    return project["id"]


def _frontmatter(markdown: str) -> dict[str, str]:
    if not markdown.startswith("---\n"):
        return {}
    end = markdown.find("\n---\n", 4)
    if end < 0:
        return {}
    result: dict[str, str] = {}
    for line in markdown[4:end].splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            result[key.strip()] = value.strip().strip('"')
    return result


def _check_folder_package(result: dict[str, Any], label: str) -> dict[str, Any]:
    path = Path(str(result.get("path") or ""))
    markdown_path = Path(str(result.get("markdown_path") or ""))
    check(f"{label} 目录包存在", path.is_dir(), _display_path(path))
    check(f"{label} Markdown 存在", markdown_path.is_file(), _display_path(markdown_path))
    markdown = markdown_path.read_text(encoding="utf-8") if markdown_path.is_file() else ""
    keys = _frontmatter(markdown)
    expected = set(note_export.FRONTMATTER_KEYS)
    check(f"{label} Frontmatter 十键齐全", expected <= set(keys), f"{sorted(expected - set(keys))}")
    check(f"{label} 标题与摘要存在", markdown.startswith("---") and "## 摘要" in markdown)
    frame_count = int(result.get("frames_count") or 0)
    check(f"{label} frames_count >= 2", frame_count >= 2, str(frame_count))
    assets = sorted((path / "assets").glob("*.jpg")) if path.is_dir() else []
    check(
        f"{label} 配图文件数与 frames_count 一致",
        len(assets) == frame_count,
        f"{len(assets)} / {frame_count}",
    )
    widths: list[int] = []
    ffprobe = ""
    for item in assets:
        if item.stat().st_size <= 1000:
            continue
        if not ffprobe:
            ffprobe = os.environ.get("WB_FFPROBE", "")
        if ffprobe:
            out = subprocess.run(
                [
                    ffprobe,
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "stream=width",
                    "-of",
                    "csv=p=0",
                    str(item),
                ],
                capture_output=True,
                text=True,
            )
            if out.returncode == 0 and out.stdout.strip().isdigit():
                widths.append(int(out.stdout.strip()))
    check(
        f"{label} 导出图为 1280px 宽",
        bool(widths) and all(width == 1280 for width in widths),
        str(widths[:4]),
    )
    return {
        "path": _display_path(path),
        "markdown": _display_path(markdown_path),
        "frames": frame_count,
        "assets": len(assets),
        "frontmatter": sorted(keys),
    }


def _check_zip_package(result: dict[str, Any], label: str) -> dict[str, Any]:
    path = Path(str(result.get("path") or ""))
    check(f"{label} ZIP 存在", path.is_file(), _display_path(path))
    names: list[str] = []
    if path.is_file():
        with zipfile.ZipFile(path) as archive:
            names = archive.namelist()
    check(f"{label} ZIP 使用 POSIX /", all("\\" not in name for name in names), str(names[:3]))
    check(f"{label} ZIP 内含 Markdown", any(name.endswith(".md") for name in names), str(names[:3]))
    check(
        f"{label} ZIP 内含配图",
        sum(1 for name in names if name.endswith(".jpg")) == int(result.get("frames_count") or 0),
    )
    return {"path": _display_path(path), "names": names}


def _check_collection(result: dict[str, Any], label: str) -> dict[str, Any]:
    path = Path(str(result.get("path") or ""))
    markdown_path = Path(str(result.get("markdown_path") or ""))
    check(f"{label} 合集包存在", path.is_dir(), _display_path(path))
    check(f"{label} 合集 Markdown 存在", markdown_path.is_file(), _display_path(markdown_path))
    markdown = markdown_path.read_text(encoding="utf-8") if markdown_path.is_file() else ""
    check(f"{label} 含分集索引", "## 分集索引" in markdown)
    check(
        f"{label} 分集链接为 2 条",
        len(re.findall(r"^\d+\. \[", markdown, re.M)) >= 2,
        str(len(re.findall(r"^\d+\. \[", markdown, re.M))),
    )
    check(
        f"{label} platform=collection",
        _frontmatter(markdown).get("platform") == "collection",
        _frontmatter(markdown).get("platform", ""),
    )
    check(
        f"{label} scope=collection", result.get("scope") == "collection", str(result.get("scope"))
    )
    check(
        f"{label} 不抽帧",
        int(result.get("frames_count") or 0) == 0,
        str(result.get("frames_count")),
    )
    return {"path": _display_path(path), "markdown": _display_path(markdown_path)}


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        pass
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default=str(BASE / "workbench.json"))
    args = parser.parse_args()
    cfg_path = Path(args.config)
    if not cfg_path.is_absolute():
        cfg_path = PROJ / cfg_path

    config_before = _config_snapshot()
    print(f"[hash] before files={len(config_before)}")
    for name, digest in config_before.items():
        print(f"[hash]   {name} sha256={digest}")

    for folder in (SERVICE_DIR, MEDIA_DIR, PROJECTS_DIR, EXPORT_DIR, HOME_DIR):
        shutil.rmtree(folder, ignore_errors=True)
    BASE.mkdir(parents=True, exist_ok=True)
    _write_config(cfg_path)

    iso_home = _isolate_home()
    note(f"隔离 HOME={iso_home.name} · 保留 APPDATA/LOCALAPPDATA")
    service = WorkbenchService(config_path=str(cfg_path), picker=None)
    report: dict[str, Any] = {
        "generated_by": "scripts/accept_phase1_s2_notes.py",
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "checks": {},
    }
    try:
        router = service.router
        ffmpeg = service._ffmpeg.ffmpeg
        ffprobe = service._ffmpeg.ffprobe or ""
        os.environ["WB_FFPROBE"] = ffprobe or ""
        check("FFmpeg 可用", bool(ffmpeg), str(ffmpeg))
        if not ffmpeg:
            print("ACCEPT_PHASE1_S2=FAIL: ffmpeg unavailable")
            return 1

        source = MEDIA_DIR / "phase1_s2_bars.mp4"
        make_media(ffmpeg, source)
        check(
            "生成 10 秒彩条素材",
            source.is_file() and source.stat().st_size > 100_000,
            f"{source.stat().st_size / 1024:.0f} KB",
        )

        project_id = make_project(
            service, title="S2 带图样本", root=PROJECTS_DIR / "episode_one", source=source
        )

        folder_out = EXPORT_DIR / "explicit_folder"
        folder_result = call(
            router,
            "summary.export",
            {
                "project_id": project_id,
                "include_frames": True,
                "max_frames": 4,
                "format": "folder",
                "out_dir": str(folder_out),
            },
            "accept-s2-folder",
        )
        report["checks"]["folder"] = _check_folder_package(folder_result, "单集 folder")
        check(
            "folder scope=project",
            folder_result.get("scope") == "project",
            str(folder_result.get("scope")),
        )
        check(
            "folder 未降级",
            folder_result.get("degraded") is False,
            str(folder_result.get("degraded")),
        )

        zip_out = EXPORT_DIR / "explicit_zip"
        zip_result = call(
            router,
            "summary.export",
            {
                "project_id": project_id,
                "include_frames": True,
                "max_frames": 4,
                "format": "zip",
                "out_dir": str(zip_out),
            },
            "accept-s2-zip",
        )
        report["checks"]["zip"] = _check_zip_package(zip_result, "单集 zip")

        no_source_project = make_project(
            service, title="S2 无源降级", root=PROJECTS_DIR / "episode_no_source"
        )
        degraded_result = call(
            router,
            "summary.export",
            {
                "project_id": no_source_project,
                "include_frames": True,
                "max_frames": 4,
                "format": "folder",
                "out_dir": str(EXPORT_DIR / "degraded"),
            },
            "accept-s2-degraded",
        )
        degraded_md = Path(str(degraded_result.get("markdown_path") or ""))
        check(
            "无源降级 frames_count=0",
            int(degraded_result.get("frames_count") or 0) == 0,
            str(degraded_result.get("frames_count")),
        )
        check(
            "无源降级 degraded=true",
            degraded_result.get("degraded") is True,
            str(degraded_result.get("degraded")),
        )
        check(
            "无源降级 note_code=noSource",
            degraded_result.get("note_code") == "summary.export.note.noSource",
            str(degraded_result.get("note_code")),
        )
        check(
            "无源降级仍有 Markdown",
            degraded_md.is_file() and "## 时间线" in degraded_md.read_text(encoding="utf-8"),
        )
        report["checks"]["degraded"] = {
            "markdown": _display_path(degraded_md),
            "note_code": degraded_result.get("note_code"),
            "notes": degraded_result.get("notes"),
        }

        collection_title = "S2 验收合集"
        make_project(
            service,
            title="S2 第二集",
            root=PROJECTS_DIR / "episode_two",
            collection=collection_title,
            bvid="BV1S2ACCEPT02",
        )
        make_project(
            service,
            title="S2 第一集",
            root=PROJECTS_DIR / "episode_one_collection",
            collection=collection_title,
            bvid="BV1S2ACCEPT01",
        )
        record = service.repo.collection_upsert(title=collection_title, root_dir=str(PROJECTS_DIR))
        service.repo.collection_summary_insert(
            str(record["id"]),
            content={
                "theme": "同一个知识出口的两集样本",
                "conclusions": ["先看概念，再看落地", "两集都强调可离线复用"],
                "watch_order": [
                    {"title": "S2 第一集", "reason": "先看概念"},
                    {"title": "S2 第二集", "reason": "再看落地"},
                ],
                "overlap": [{"kind": "缺口", "text": "第三集还没录"}],
            },
            content_md="# 合集总览\n\n同一个知识出口的两集样本。",
            role="collection-overview",
            model="accept-fixture",
        )
        collection_result = call(
            router,
            "summary.export",
            {
                "collection_id": str(record["id"]),
                "format": "folder",
                "out_dir": str(EXPORT_DIR / "collection"),
            },
            "accept-s2-collection",
        )
        report["checks"]["collection"] = _check_collection(collection_result, "合集 MOC")

        # 历史版本导出：改一版后导出旧 version，证明不移动当前指针。
        old_summary = service.repo.summary_latest(project_id)
        service.repo.summary_insert(
            project_id,
            content={**_summary_content("新版"), "one_line": "新版"},
            content_md="# 新版",
            role="video-summary",
            model="accept-fixture",
        )
        historical = call(
            router,
            "summary.export",
            {
                "project_id": project_id,
                "summary_id": str((old_summary or {}).get("id") or ""),
                "include_frames": False,
                "format": "folder",
                "out_dir": str(EXPORT_DIR / "historical"),
            },
            "accept-s2-historical",
        )
        current_after = service.repo.summary_latest(project_id)
        check("历史版本导出成功", Path(str(historical.get("markdown_path") or "")).is_file())
        check(
            "历史版本导出不移动当前指针",
            str((current_after or {}).get("id") or "") != str((old_summary or {}).get("id") or ""),
            str((current_after or {}).get("version")),
        )

        check("临时服务目录存在", SERVICE_DIR.is_dir(), _display_path(SERVICE_DIR))
    finally:
        service.close()

    config_after = _config_snapshot()
    print(f"[hash] after files={len(config_after)}")
    for name, digest in config_after.items():
        print(f"[hash]   {name} sha256={digest}")
    check(
        "真实用户配置前后原始字节 sha256 一致",
        config_before == config_after,
        f"{len(config_before)} -> {len(config_after)}",
    )

    report["config"] = {
        "before": config_before,
        "after": config_after,
        "unchanged": config_before == config_after,
    }
    report["fails"] = FAILS
    (BASE / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    if FAILS:
        print(f"ACCEPT_PHASE1_S2=FAIL: {len(FAILS)} 项未通过 -> {FAILS}")
        return 1
    print("ACCEPT_PHASE1_S2=PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
