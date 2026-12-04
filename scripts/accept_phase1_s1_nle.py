#!/usr/bin/env python
"""Phase 1 S1 NLE 验收：真实 FFmpeg 样本、多段工程、伴生 SRT 与只读探测。

只写 repo/build/accept/phase1_s1/；HOME/USERPROFILE 指向隔离临时目录，
保留真实 APPDATA/LOCALAPPDATA。绝不调用真实 place_in_app=True。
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
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

PROJ = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJ))

from video_workbench.app.service import WorkbenchService  # noqa: E402
from video_workbench.core import nle  # noqa: E402

FAILS: list[str] = []
REAL_HOME = Path(os.environ.get("USERPROFILE") or os.environ.get("HOME") or Path.home()).resolve()
REAL_USERPROFILE = str(os.environ.get("USERPROFILE") or "")
REAL_LOCALAPPDATA = str(os.environ.get("LOCALAPPDATA") or "")
REAL_PROGRAMFILES = str(os.environ.get("ProgramFiles") or "")
REAL_PROGRAMFILES_X86 = str(os.environ.get("ProgramFiles(x86)") or "")
BASE = PROJ / "build" / "accept" / "phase1_s1"
SAMPLE_DIR = BASE / "premiere_ntsc_sample"
SAMPLES_DIR = BASE / "samples"
JIANYING_DIR = BASE / "jianying_probe"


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
    for prefix, label in (
        (REAL_PROGRAMFILES_X86, "<PROGRAMFILES_X86>"),
        (REAL_PROGRAMFILES, "<PROGRAMFILES>"),
    ):
        if prefix and text.lower().startswith(prefix.lower()):
            return label + text[len(prefix) :]
    return f"<UNKNOWN_ROOT>/{path.name or 'unknown'}"


def _snapshot_tree(root: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    if not root.is_dir():
        return result
    for item in sorted(root.rglob("*")):
        if item.is_file():
            result[_display_path(item)] = _sha256_file(item)
    return result


def _config_snapshot() -> dict[str, str]:
    """只扫 SPEC 点名的三处：~/.bili-scribe/config.yaml、workbench.json、~/.video-workbench/*。"""
    result: dict[str, str] = {}
    for path in (
        REAL_HOME / ".bili-scribe" / "config.yaml",
        REAL_HOME / ".bili-scribe" / "workbench.json",
    ):
        if path.is_file():
            result[_display_path(path)] = _sha256_file(path)
    result.update(_snapshot_tree(REAL_HOME / ".video-workbench"))
    return result


def _draft_roots() -> list[tuple[str, Path]]:
    apps = nle.detect_apps()
    roots: list[tuple[str, Path]] = []
    for name in ("jianying", "capcut"):
        item = apps.get(name) or {}
        if item.get("found") and item.get("root"):
            root = Path(str(item["root"]))
            if root.is_dir():
                roots.append((name, root))
    # detect_apps 只返回命中的第一个剪映/ CapCut 草稿根；再把另一个已知前缀补进来做只读哈希。
    if not REAL_LOCALAPPDATA:
        return roots
    for rel in nle._JIANYING_ROOTS:  # noqa: SLF001 - 验收脚本要覆盖两个草稿根
        root = Path(REAL_LOCALAPPDATA) / Path(rel)
        if root.is_dir() and all(root != known for _name, known in roots):
            roots.append((Path(rel).parts[0].lower(), root))
    return roots


def _draft_snapshot() -> dict[str, dict[str, str]]:
    result: dict[str, dict[str, str]] = {}
    for name, root in _draft_roots():
        label = name if name not in result else f"{name}-2"
        result[label] = _snapshot_tree(root)
    return result


def _print_snapshot(label: str, snapshot: dict[str, str]) -> None:
    print(f"[hash] {label} files={len(snapshot)}")
    if not snapshot:
        print("[hash]   (none)")
    for name, digest in snapshot.items():
        print(f"[hash]   {name} sha256={digest}")


def _print_draft_snapshot(label: str, snapshot: dict[str, dict[str, str]]) -> None:
    print(f"[hash] {label} draft_roots={len(snapshot)}")
    for root_name, files in snapshot.items():
        print(f"[hash]   {root_name}: files={len(files)}")
        for name, digest in list(files.items())[:3]:
            print(f"[hash]     {name} sha256={digest}")
        if len(files) > 3:
            print(f"[hash]     ... 其余 {len(files) - 3} 个文件见 user_draft_hashes.json")


def _isolate_home() -> Path:
    """只隔离 HOME/USERPROFILE；APPDATA/LOCALAPPDATA 保留真实值（AGENTS §4）。"""
    iso = Path(tempfile.mkdtemp(prefix="wb-accept-phase1-s1-home-"))
    os.environ["HOME"] = str(iso)
    os.environ["USERPROFILE"] = str(iso)
    return iso


def _write_config(path: Path, work: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema_version": 1,
        "ui": {"skin": "ark"},
        "storage": {
            "db_path": str(work / "wb.db"),
            "key_path": str(work / "key.bin"),
            "media_root": str(work / "media"),
            "cache_root": str(work / "cache"),
            "models_root": str(work / "models"),
            "ffmpeg_dir": str(work / "bin"),
        },
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def call(router: Any, method: str, params: dict[str, Any]) -> dict[str, Any]:
    result = router.dispatch(method, params, request_id="accept-phase1-s1-nle")
    if not result.get("ok"):
        raise SystemExit(f"{method} 失败：{json.dumps(result.get('error'), ensure_ascii=False)}")
    return result["data"]


def wait_job(service: WorkbenchService, job_id: str, timeout: float = 240.0) -> dict[str, Any]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.jobs.get(job_id)
        if job.get("status") in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.1)
    raise SystemExit(f"任务 {job_id} 超时未结束")


def _srt_cues(text: str) -> list[tuple[int, int, str]]:
    pattern = re.compile(
        r"(\d{2}):(\d{2}):(\d{2}),(\d{3}) *--> *(\d{2}):(\d{2}):(\d{2}),(\d{3})\s*\n(.*?)(?=\n\n|\Z)",
        re.S,
    )
    cues: list[tuple[int, int, str]] = []
    for match in pattern.finditer(text):

        def ms(h: str, m: str, s: str, f: str) -> int:
            return ((int(h) * 60 + int(m)) * 60 + int(s)) * 1000 + int(f)

        cues.append(
            (ms(*match.group(1, 2, 3, 4)), ms(*match.group(5, 6, 7, 8)), match.group(9).strip())
        )
    return cues


def _assert_srt(path: Path, *, min_cues: int = 1) -> None:
    check(f"{path.name} 存在", path.is_file(), str(path))
    if not path.is_file():
        return
    text = path.read_text(encoding="utf-8")
    cues = _srt_cues(text)
    check(f"{path.name} 时间戳格式合法", len(cues) >= min_cues, f"{len(cues)} 条")
    if not cues:
        return
    starts = [cue[0] for cue in cues]
    ends = [cue[1] for cue in cues]
    check(f"{path.name} 首条从 0 点开始", starts[0] == 0, str(starts[0]))
    check(
        f"{path.name} 时间单调不回退",
        all(s < e for s, e in zip(starts, ends, strict=False)),
        str(cues[:2]),
    )
    check(
        f"{path.name} 相邻条目递增", all(starts[i] <= starts[i + 1] for i in range(len(starts) - 1))
    )


def make_media(ffmpeg: str, dest: Path) -> None:
    """29.97 NTSC 彩条 + 正弦音轨；样本真文件供 NLE 引用。"""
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
            "smptehdbars=s=1280x720:r=30000/1001:d=8",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=8",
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
            "30000/1001",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-t",
            "8",
            str(dest),
        ],
        check=True,
        capture_output=True,
    )


def make_project(service: WorkbenchService, source: Path) -> tuple[str, str, str]:
    root = BASE / "projects" / "phase1_s1_case"
    root.mkdir(parents=True, exist_ok=True)
    project = service.repo.project_create(
        title="Phase1 S1 NTSC 双段",
        up_name="UP",
        source_kind="local",
        root_dir=str(root),
        stage="analyzed",
    )
    service.repo.asset_upsert(
        project["id"], "source", str(source), bytes=source.stat().st_size, duration_ms=8000
    )
    service.repo.transcript_upsert(
        project["id"],
        segments=[
            {"start_ms": 300, "end_ms": 2500, "text": "第一段：先看诊断"},
            {"start_ms": 3000, "end_ms": 5000, "text": "第二段：再拆变量"},
            {"start_ms": 5200, "end_ms": 7600, "text": "第三段：最后复现"},
        ],
        language="zh",
        model="tiny",
    )
    first = service.repo.candidate_insert(
        project["id"],
        kind="highlight",
        start_ms=800,
        end_ms=3200,
        score=90,
        title="开场诊断",
        source="ai",
    )
    second = service.repo.candidate_insert(
        project["id"],
        kind="highlight",
        start_ms=3600,
        end_ms=6800,
        score=82,
        title="变量拆解",
        source="ai",
    )
    return project["id"], first["id"], second["id"]


def deliver(
    service: WorkbenchService,
    router: Any,
    project_id: str,
    *,
    channel: str,
    candidate_id: str = "",
    candidate_ids: list[str] | None = None,
    order_mode: str = "timeline",
) -> dict[str, Any]:
    params: dict[str, Any] = {"project_id": project_id, "channel": channel, "place_in_app": False}
    if candidate_id:
        params["candidate_id"] = candidate_id
    if candidate_ids is not None:
        params["candidate_ids"] = candidate_ids
        params["order_mode"] = order_mode
    out = call(router, "clip.deliver", params)
    job = wait_job(service, out["job"]["id"])
    check(
        f"{channel} 作业成功",
        job.get("status") == "succeeded",
        f"{job.get('status')} / {job.get('error_code') or ''}",
    )
    check(f"{channel} 未开启 place_in_app", job.get("payload", {}).get("place_in_app") is False)
    result = job.get("result") or {}
    check(
        f"{channel} clip_count 正确",
        int(result.get("clip_count") or 0) == len(candidate_ids or [candidate_id]),
        str(result.get("clip_count")),
    )
    return result


def copy_sample(result: dict[str, Any], channel: str) -> Path:
    src = Path(str(result.get("path") or ""))
    suffix = {"fcpxml": ".fcpxml", "premiere_xml": ".xml", "otio": ".otio"}[channel]
    dest = SAMPLE_DIR / f"phase1_s1_{channel}{suffix}"
    SAMPLE_DIR.mkdir(parents=True, exist_ok=True)
    if src.is_file():
        shutil.copy2(src, dest)
    srt = Path(str(result.get("subtitle_path") or ""))
    if srt.is_file():
        shutil.copy2(srt, dest.with_suffix(".srt"))
    return dest


def check_fcpxml(path: Path) -> None:
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as exc:
        check(f"{path.name} XML 可解析", False, str(exc))
        return
    clips = root.findall(".//spine/asset-clip")
    check(
        f"{path.name} 根节点 fcpxml 1.10",
        root.tag == "fcpxml" and root.get("version") == "1.10",
        root.tag,
    )
    check(f"{path.name} spine 有 2 段", len(clips) == 2, str(len(clips)))
    asset = root.find("./resources/asset")
    media_rep = asset.find("media-rep") if asset is not None else None
    check(
        f"{path.name} asset 使用 FCPXML 1.10 media-rep",
        media_rep is not None
        and media_rep.get("kind") == "original-media"
        and (media_rep.get("src") or "").startswith("file:///"),
        media_rep.get("src") if media_rep is not None else "missing",
    )


def check_premiere(path: Path) -> None:
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as exc:
        check(f"{path.name} XML 可解析", False, str(exc))
        return
    check(
        f"{path.name} 根节点 xmeml v4", root.tag == "xmeml" and root.get("version") == "4", root.tag
    )
    check(
        f"{path.name} 视频/音频各 2 段",
        len(root.findall(".//video/track/clipitem")) == 2
        and len(root.findall(".//audio/track/clipitem")) == 2,
        f"v={len(root.findall('.//video/track/clipitem'))} a={len(root.findall('.//audio/track/clipitem'))}",
    )


def check_otio(path: Path) -> None:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        check(f"{path.name} JSON 可解析", False, str(exc))
        return
    check(
        f"{path.name} Timeline.1",
        doc.get("OTIO_SCHEMA") == "Timeline.1",
        str(doc.get("OTIO_SCHEMA")),
    )
    tracks = (doc.get("tracks") or {}).get("children") or []
    video = next((track for track in tracks if track.get("kind") == "Video"), {})
    audio = next((track for track in tracks if track.get("kind") == "Audio"), {})
    video_clips = video.get("children") or []
    audio_clips = audio.get("children") or []
    check(f"{path.name} V1 有 2 段", len(video_clips) == 2, str(len(video_clips)))
    check(f"{path.name} A1 有 2 段", len(audio_clips) == 2, str(len(audio_clips)))


def probe_apps() -> dict[str, Any]:
    apps = nle.detect_apps()
    payload: dict[str, Any] = {"detected_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "apps": {}}
    for name, item in apps.items():
        if not isinstance(item, dict):
            continue
        root = str(item.get("root") or "")
        payload["apps"][name] = {
            "found": bool(item.get("found")),
            "edition": str(item.get("edition") or ""),
            "version": str(item.get("version") or ""),
            "root_label": _display_path(Path(root)) if root else "",
        }
    return payload


def scan_reports() -> list[str]:
    """报告脱敏扫描：盘符 / 真实用户名 / LOCALAPPDATA 三个模式都不得命中。"""
    hits: list[str] = []
    reports = PROJ / "docs" / "reports"
    if not reports.is_dir():
        return hits
    user_name = REAL_HOME.name
    patterns = [
        re.compile(r"[A-Za-z]:[\\/]"),
        re.compile(re.escape(user_name)),
        re.compile("LOCALAPPDATA"),
    ]
    for path in sorted(reports.glob("*.md")):
        text = path.read_text(encoding="utf-8", errors="replace")
        for pattern in patterns:
            if pattern.search(text):
                hits.append(f"{path.relative_to(PROJ)} :: {pattern.pattern}")
    return hits


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        pass
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--config",
        default=str(BASE / "workbench.json"),
        help="临时 workbench.json（默认 build/accept/phase1_s1/workbench.json）",
    )
    args = parser.parse_args()

    cfg_path = Path(args.config)
    if not cfg_path.is_absolute():
        cfg_path = PROJ / cfg_path

    config_before = _config_snapshot()
    drafts_before = _draft_snapshot()
    _print_snapshot("before", config_before)
    _print_draft_snapshot("before", drafts_before)

    iso_home = _isolate_home()
    note(f"隔离 HOME={iso_home.name} · 保留 APPDATA/LOCALAPPDATA")

    for folder in (SAMPLE_DIR, SAMPLES_DIR, JIANYING_DIR, BASE / "media", BASE / "projects"):
        shutil.rmtree(folder, ignore_errors=True)
    BASE.mkdir(parents=True, exist_ok=True)
    _write_config(cfg_path, BASE / "service")

    service = WorkbenchService(config_path=str(cfg_path), picker=None)
    try:
        router = service.router
        info = call(router, "nle.info", {})
        keys = [item["key"] for item in info["channels"]]
        check(
            "nle.info 五通道顺序",
            keys == ["fcpxml", "otio", "premiere_xml", "bundle", "jianying"],
            str(keys),
        )
        check(
            "nle.info 默认通道 fcpxml",
            info.get("default_channel") == "fcpxml",
            str(info.get("default_channel")),
        )

        ffmpeg = service._ffmpeg.ffmpeg
        check("FFmpeg 可用", bool(ffmpeg), str(ffmpeg))
        if not ffmpeg:
            print("ACCEPT_PHASE1_S1=FAIL: ffmpeg unavailable")
            return 1

        source = BASE / "media" / "phase1_s1_ntsc.mp4"
        make_media(str(ffmpeg), source)
        check(
            "生成 29.97 NTSC 彩条素材",
            source.is_file() and source.stat().st_size > 10_000,
            f"{source.stat().st_size / 1024:.0f} KB",
        )

        project_id, first_id, second_id = make_project(service, source)

        fcpxml = deliver(
            service, router, project_id, channel="fcpxml", candidate_ids=[first_id, second_id]
        )
        premiere = deliver(
            service, router, project_id, channel="premiere_xml", candidate_ids=[first_id, second_id]
        )
        otio = deliver(
            service, router, project_id, channel="otio", candidate_ids=[first_id, second_id]
        )

        fcpxml_path = copy_sample(fcpxml, "fcpxml")
        premiere_path = copy_sample(premiere, "premiere_xml")
        otio_path = copy_sample(otio, "otio")

        check_fcpxml(fcpxml_path)
        check_premiere(premiere_path)
        check_otio(otio_path)
        _assert_srt(fcpxml_path.with_suffix(".srt"), min_cues=2)
        _assert_srt(premiere_path.with_suffix(".srt"), min_cues=2)
        _assert_srt(otio_path.with_suffix(".srt"), min_cues=2)

        # 勾选顺序：倒序传入，验证 order_mode=selection 不按原片时间重排。
        selection = deliver(
            service,
            router,
            project_id,
            channel="fcpxml",
            candidate_ids=[second_id, first_id],
            order_mode="selection",
        )
        selection_path = SAMPLE_DIR / "phase1_s1_selection.fcpxml"
        shutil.copy2(Path(str(selection.get("path") or "")), selection_path)
        selection_root = ET.parse(selection_path).getroot()
        names = [item.get("name") or "" for item in selection_root.findall(".//spine/asset-clip")]
        check(
            "勾选顺序模式首段为第二段",
            selection.get("order_mode") == "selection" and names and names[0] == "变量拆解",
            str(names),
        )

        # 5.9.0 模板测试草稿：只写 build/accept/phase1_s1/，不碰真实草稿箱。
        draft = deliver(service, router, project_id, channel="jianying", candidate_id=first_id)
        draft_dir = Path(str(draft.get("path") or ""))
        check(
            "jianying 草稿落在项目 export/jianying",
            draft_dir.parent.name == "jianying",
            str(draft_dir),
        )
        JIANYING_DIR.mkdir(parents=True, exist_ok=True)
        draft_copy = JIANYING_DIR / "draft"
        shutil.copytree(draft_dir, draft_copy, dirs_exist_ok=True)
        content_file = draft_copy / "draft_content.json"
        meta_file = draft_copy / "draft_meta_info.json"
        check("jianying 草稿两件套存在", content_file.is_file() and meta_file.is_file())
        if content_file.is_file():
            doc = json.loads(content_file.read_text(encoding="utf-8"))
            check(
                "jianying 草稿 JSON 可解析且 version=360000",
                doc.get("version") == 360000,
                str(doc.get("version")),
            )
            check(
                "jianying materials 槽位齐全",
                all(
                    key in (doc.get("materials") or {})
                    for key in ("videos", "audios", "texts", "speeds")
                ),
            )

        probe = probe_apps()
        (JIANYING_DIR / "probe.json").write_text(
            json.dumps(probe, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        check("只读探测输出 probe.json", (JIANYING_DIR / "probe.json").is_file())

        # 同步一份 samples/ 目录，兼容调用方按 samples 查找样本。
        SAMPLES_DIR.mkdir(parents=True, exist_ok=True)
        for item in SAMPLE_DIR.iterdir():
            if item.is_file():
                shutil.copy2(item, SAMPLES_DIR / item.name)

        report_hits = scan_reports()
        check("docs/reports/*.md 脱敏扫描 0 命中", not report_hits, str(report_hits))
    finally:
        service.close()

    config_after = _config_snapshot()
    drafts_after = _draft_snapshot()
    _print_snapshot("after", config_after)
    _print_draft_snapshot("after", drafts_after)
    check(
        "真实用户配置前后原始字节 sha256 一致",
        config_before == config_after,
        f"{len(config_before)} -> {len(config_after)}",
    )
    check(
        "真实用户草稿目录前后原始字节 sha256 一致",
        drafts_before == drafts_after,
        f"{len(drafts_before)} -> {len(drafts_after)}",
    )

    hash_payload = {
        "generated_by": "scripts/accept_phase1_s1_nle.py",
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "config": {
            "before": config_before,
            "after": config_after,
            "unchanged": config_before == config_after,
        },
        "drafts": {
            "before": drafts_before,
            "after": drafts_after,
            "unchanged": drafts_before == drafts_after,
        },
    }
    (BASE / "user_draft_hashes.json").write_text(
        json.dumps(hash_payload, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    if FAILS:
        print(f"ACCEPT_PHASE1_S1=FAIL: {len(FAILS)} 项未通过 -> {FAILS}")
        return 1
    print("ACCEPT_PHASE1_S1=PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
