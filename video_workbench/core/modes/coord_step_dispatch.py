"""Single-step unbacked module dispatch helpers for ``task_mode.step.rerun``."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.core import clip_presets
from video_workbench.core.modes._proxy import _TM

SUPPORTED_UNBACKED_MODULES = frozenset(
    {
        "media.proxy",
        "transcribe",
        "subtitle.optimize",
        "subtitle.split",
        "subtitle.translate",
        "subtitle.export",
        "summary.run",
        "summary.export",
        "video.export",
        "clip.analyze",
        "clip.focus",
        "clip.refine",
        "clip.compact",
        "clip.highlights",
        "clip.copy",
        "clip.cover",
        "clip.chapters.text",
        "clip.export",
        "clip.deliver",
        "publish.note",
    }
)


def _collect_jobs(result: Any) -> list[dict[str, Any]]:
    if isinstance(result, dict):
        if isinstance(result.get("jobs"), list):
            return [j for j in result["jobs"] if isinstance(j, dict) and j.get("id")]
        job = result.get("job")
        if isinstance(job, dict) and job.get("id"):
            return [job]
        if result.get("id"):
            return [result]
    return []


def _subtitle_export_args(
    params: dict[str, Any], out_dir: str
) -> tuple[list[str], str, str, bool]:
    fmt_map = {
        "srt+ass": ["srt", "ass"],
        "srt": ["srt"],
        "ass": ["ass"],
        "vtt": ["vtt"],
        "all": ["srt", "ass", "vtt"],
    }
    formats = list(fmt_map.get(str(params.get("formats") or "srt+ass"), ["srt", "ass"]))
    style_id = str(params.get("style_id") or "")
    effective_out_dir = str(params.get("out_dir") or out_dir or "").strip()
    strip_punctuation = bool(_TM._tri_bool(params.get("strip_punctuation"), False))
    return formats, style_id, effective_out_dir, strip_punctuation


def dispatch_unbacked_step(
    coord: Any,
    project_id: str,
    module: str,
    params: dict[str, Any],
    pipeline_out_dir: str,
    state_seed: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], str]:
    """Dispatch a single unbacked/skipped step without auto-running downstream."""
    service = coord.service
    seed = state_seed if isinstance(state_seed, dict) else {}
    state: dict[str, Any] = {
        "project_id": project_id,
        "out_dir": pipeline_out_dir,
        "selected_candidate_ids": [
            str(cid) for cid in (seed.get("selected_candidate_ids") or []) if str(cid)
        ],
        "generated_highlight_ids": [],
        "skipped": [],
        "notes": [],
        "last_chapters_path": "",
    }
    if module == "media.proxy":
        res = service.media_proxy_ensure(project_id=project_id, force=True)
        jid = _TM._job_id((res or {}).get("job_id") if isinstance(res, dict) else res)
        return ([service.jobs.get(jid)], "") if jid else ([], "代理已就绪")
    if module == "transcribe":
        res = service.transcribe_start(
            project_ids=[project_id],
            engine=str(params.get("engine") or "").strip(),
            language=str(params.get("language") or "").strip(),
            force=True,
        )
        return _collect_jobs(res), ""
    if module == "subtitle.optimize":
        batch = int(params.get("batch_size") or 0)
        return _collect_jobs(service.subtitle_optimize(project_id, batch_size=batch, auto_apply=True)), ""
    if module == "subtitle.split":
        raw_allow = str(params.get("allow_no_words") or "").strip().lower()
        if raw_allow == "estimate":
            allow = True
        elif raw_allow == "skip":
            allow = False
        elif raw_allow == "":
            allow = bool(getattr(service.cfg.subtitle, "split_allow_no_words", False))
        else:
            allow = False
        return _collect_jobs(service.subtitle_split(project_id, allow_no_words=allow)), ""
    if module == "subtitle.translate":
        target = str(params.get("target") or "") or str(
            service.cfg.subtitle.translate.target or "auto"
        )
        mode = str(params.get("mode") or "standard")
        return _collect_jobs(service.subtitle_translate(project_id, target=target, mode=mode)), ""
    if module == "subtitle.export":
        formats, style_id, eff_out, strip_p = _subtitle_export_args(params, pipeline_out_dir)
        service.subtitle_export(
            project_id,
            formats=formats,
            mode="none",
            style_id=style_id,
            language=str(params.get("language") or "").strip(),
            out_dir=eff_out,
            strip_punctuation=strip_p,
        )
        return [], "已完成"
    if module == "video.export":
        return _dispatch_video_export(service, project_id, params, pipeline_out_dir)
    if module == "summary.run":
        res = service.summary_start(
            project_id=project_id,
            role=str(params.get("role") or ""),
            model=str(params.get("model") or ""),
            use_danmaku=_TM._tri_bool(params.get("use_danmaku"), None),
        )
        return _collect_jobs(res), ""
    if module == "summary.export":
        eff_out = str(params.get("out_dir") or pipeline_out_dir or "").strip()
        service.summary_export(
            project_id=project_id,
            format=str(params.get("format") or "folder"),
            include_frames=_TM._to_bool(params.get("include_frames"), True),
            out_dir=eff_out,
        )
        return [], "已完成"
    if module == "publish.note":
        service.publish_note(project_id=project_id)
        return [], "已完成"
    if module == "clip.analyze":
        return _dispatch_clip_analyze(service, project_id, params), ""
    if module == "clip.focus":
        res = service.clip_focus_analyze(
            project_id=project_id,
            enhance=_TM._to_bool(params.get("enhance"), True),
            subject=str(params.get("subject") or ""),
        )
        return _collect_jobs(res), ""
    return _dispatch_clip_batch(coord, project_id, module, params, state)


def _dispatch_video_export(
    service: Any, project_id: str, params: dict[str, Any], pipeline_out_dir: str
) -> tuple[list[dict[str, Any]], str]:
    mode = str(params.get("export_mode") or "hard")
    formats, style_id, eff_out, strip_p = _subtitle_export_args(params, pipeline_out_dir)
    language = str(params.get("language") or "").strip()
    if mode == "subtitles_only":
        service.subtitle_export(
            project_id,
            formats=formats,
            mode="none",
            style_id=style_id,
            language=language,
            out_dir=eff_out,
            strip_punctuation=strip_p,
        )
        return [], "已完成"
    height = int(params.get("height") or 0) if mode == "hard" else 0
    res = service.subtitle_export(
        project_id,
        formats=formats,
        mode=mode,
        height=height,
        style_id=style_id,
        language=language,
        out_dir=eff_out,
        strip_punctuation=strip_p,
    )
    return _collect_jobs(res), ""


def _dispatch_clip_analyze(
    service: Any, project_id: str, params: dict[str, Any]
) -> list[dict[str, Any]]:
    kinds = str(params.get("kinds") or "all")
    mapping = {
        "all": ["highlight", "segment"],
        "highlight": ["highlight"],
        "segment": ["segment"],
    }
    count: int | None = None
    raw_count = params.get("count")
    if raw_count is not None and not isinstance(raw_count, bool):
        try:
            if str(raw_count).strip() != "":
                count = max(1, min(50, int(float(raw_count))))
        except (TypeError, ValueError):
            count = None
    res = service.clip_analyze(
        project_id=project_id,
        kinds=mapping.get(kinds, ["highlight", "segment"]),
        count=count,
        refine=_TM._tri_bool(params.get("refine"), None),
        require_summary=False,
        stage=str(params.get("stage") or "full"),
        chapter_granularity=str(params.get("chapter_granularity") or ""),
        mode=str(params.get("mode") or ""),
    )
    return _collect_jobs(res)


def _dispatch_clip_batch(
    coord: Any,
    project_id: str,
    module: str,
    params: dict[str, Any],
    state: dict[str, Any],
) -> tuple[list[dict[str, Any]], str]:
    service = coord.service
    if module == "clip.chapters.text":
        status = coord._clip_chapters_text(project_id, params, state)
        if status == "skipped":
            reason = str((state["skipped"][-1] if state["skipped"] else {}).get("reason") or "")
            raise WBError("CONFLICT", reason or "没有可导出的章节候选")
        out_path = str(state.get("last_chapters_path") or "")
        return [], f"已导出：{Path(out_path).name}" if out_path else "已完成"

    if module == "clip.compact":
        ids = coord._resolve_clip_scope(
            project_id, params, state, default_scope="chapters", eligible_kinds={"segment"}
        )
        if not ids:
            raise WBError("CONFLICT", "没有可处理的章节候选")
        level = str(params.get("compact_level") or "")
        min_keep = _TM._seconds_to_ms(params.get("min_keep_sec"))
        min_gap = _TM._seconds_to_ms(params.get("min_cut_gap_sec"))
        jobs: list[dict[str, Any]] = []
        for cid in ids:
            res = service.clip_compact(
                candidate_id=cid, level=level, min_keep_ms=min_keep, min_cut_gap_ms=min_gap
            )
            jobs.extend(_collect_jobs(res))
        return jobs, ""

    if module == "clip.highlights":
        ids = coord._resolve_clip_scope(
            project_id, params, state, default_scope="chapters", eligible_kinds={"segment"}
        )
        if not ids:
            raise WBError("CONFLICT", "没有可处理的章节候选")
        raw_count = params.get("count")
        count = 5
        if raw_count is not None and not isinstance(raw_count, bool):
            try:
                if str(raw_count).strip():
                    count = max(1, min(10, int(float(raw_count))))
            except (TypeError, ValueError):
                count = 5
        refine = _TM._tri_bool(params.get("refine"), None)
        jobs = []
        for cid in ids:
            jobs.extend(
                _collect_jobs(service.clip_highlights(candidate_id=cid, count=count, refine=refine))
            )
        return jobs, ""

    if module == "clip.refine":
        ids = coord._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="highlights",
            eligible_kinds={"segment", "highlight"},
        )
        if not ids:
            raise WBError("CONFLICT", "没有可处理的切片候选")
        jobs = []
        for cid in ids:
            jobs.extend(_collect_jobs(service.clip_refine(candidate_id=cid)))
        return jobs, ""

    if module == "clip.copy":
        ids = coord._resolve_clip_scope(
            project_id, params, state, default_scope="all", eligible_kinds={"segment", "highlight"}
        )
        if not ids:
            raise WBError("CONFLICT", "没有可处理的切片候选")
        jobs = []
        for cid in ids:
            jobs.extend(_collect_jobs(service.clip_copy(candidate_id=cid, regenerate=True)))
        return jobs, "已完成"

    if module == "clip.cover":
        ids = coord._resolve_clip_scope(
            project_id, params, state, default_scope="all", eligible_kinds={"segment", "highlight"}
        )
        if not ids:
            raise WBError("CONFLICT", "没有可处理的切片候选")
        count = int(params.get("count") or 4)
        for cid in ids:
            if count <= 1:
                service.clip_cover(candidate_id=cid)
            else:
                service.clip_cover_frames(candidate_id=cid, count=count)
        return [], "已完成"

    if module == "clip.export":
        return _dispatch_clip_export(coord, project_id, params, state), ""

    if module == "clip.deliver":
        return _dispatch_clip_deliver(coord, project_id, params, state), ""

    raise WBError("CONFLICT", f"步骤「{module}」不支持单步强制重跑")


def _dispatch_clip_export(
    coord: Any, project_id: str, params: dict[str, Any], state: dict[str, Any]
) -> list[dict[str, Any]]:
    service = coord.service
    output_mode = str(params.get("output_mode") or "batch").strip() or "batch"
    ids: list[str] | None = None
    if output_mode == "whole_chapters":
        top_chapters = [
            row
            for row in (service.repo.candidate_list(project_id) or [])
            if str(row.get("kind") or "") == "segment"
            and not str(row.get("parent_id") or "").strip()
        ]
        if not top_chapters:
            raise WBError("CONFLICT", "这个项目还没有可用于整片带章导出的顶层章节")
    else:
        ids = coord._resolve_clip_scope(
            project_id, params, state, default_scope="all", eligible_kinds={"segment", "highlight"}
        )
        if not ids:
            raise WBError("CONFLICT", "没有可导出的切片候选")
    effective_out_dir = str(params.get("out_dir") or state.get("out_dir", "") or "").strip()
    presets = clip_presets.all_presets(getattr(service.cfg.clip, "export_presets", None))
    try:
        valid_style_ids: set[str] | None = {
            str(row.get("id") or "") for row in service.style_list()
        }
    except Exception:  # noqa: BLE001
        valid_style_ids = None
    resolved, _notes = clip_presets.resolve_clip_export_params(
        params, presets, service.cfg.clip, valid_style_ids=valid_style_ids
    )
    mode = "precise" if output_mode == "whole_chapters" else str(resolved["mode"])
    write_chapters = True if output_mode == "whole_chapters" else bool(resolved["write_chapters"])
    common_kwargs: dict[str, Any] = {
        "project_id": project_id,
        "candidate_ids": None if output_mode == "whole_chapters" else ids,
        "mode": mode,
        "subtitle_mode": str(resolved["subtitle_mode"]),
        "aspect": str(resolved["aspect"]),
        "vertical_mode": str(resolved["vertical_mode"]),
        "crop_x": float(resolved["crop_x"]) / 100.0,
        "style_id": str(resolved["style_id"]),
        "bgm": str(resolved["bgm"]),
        "bgm_volume": float(resolved["bgm_volume"]) / 100.0,
        "bgm_duck": bool(resolved["bgm_duck"]),
        "fade_ms": int(resolved["fade_ms"]) if str(resolved["bgm"]) else -1,
        "hud_enabled": bool(resolved["hud_enabled"]),
        "hud_mode": str(resolved["hud_mode"]),
        "hud_style": str(resolved["hud_style"]),
        "hud_position": str(resolved["hud_position"]),
        "hud_duration_sec": float(resolved["hud_duration_sec"]),
        "strip_punctuation": bool(resolved["strip_punctuation"]),
        "loudnorm": bool(resolved["loudnorm"]),
        "write_chapters": write_chapters,
        "out_dir": effective_out_dir,
    }
    if output_mode in ("merged", "whole_chapters"):
        res = service.clip_export_merged(
            **common_kwargs,
            whole_chapters=(output_mode == "whole_chapters"),
            output_name=str(params.get("output_name") or "").strip(),
        )
        return _collect_jobs(res)
    res = service.clip_export_batch(
        **common_kwargs,
        skip_exported=_TM._to_bool(params.get("skip_exported"), False),
    )
    return _collect_jobs(res)


def _dispatch_clip_deliver(
    coord: Any, project_id: str, params: dict[str, Any], state: dict[str, Any]
) -> list[dict[str, Any]]:
    ids = coord._resolve_clip_scope(
        project_id, params, state, default_scope="chapters", eligible_kinds={"segment", "highlight"}
    )
    if not ids:
        raise WBError("CONFLICT", "没有可交付的切片候选")
    channel = str(params.get("channel") or "jianying")
    place_in_app = _TM._to_bool(params.get("place_in_app"), False)
    order_mode = str(params.get("order_mode") or "timeline")

    from video_workbench.core import nle

    multi_clip = bool(
        (nle.CHANNEL_CAPABILITIES.get(channel) or {})
        .get("capabilities", {})
        .get("multi_clip")
    )
    if multi_clip:
        res = coord.service.clip_deliver(
            project_id=project_id,
            candidate_ids=ids,
            channel=channel,
            place_in_app=place_in_app,
            order_mode=order_mode,
        )
        return _collect_jobs(res)
    jobs: list[dict[str, Any]] = []
    for cid in ids:
        res = coord.service.clip_deliver(
            project_id=project_id,
            candidate_id=cid,
            channel=channel,
            place_in_app=place_in_app,
        )
        jobs.extend(_collect_jobs(res))
    return jobs
