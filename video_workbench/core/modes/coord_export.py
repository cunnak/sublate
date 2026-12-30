"""Clip export and delivery step runners."""

from __future__ import annotations

from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.core import clip_presets

from video_workbench.core.modes._proxy import _TM


class CoordExportMixin:
    def _clip_export_step(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        service = self.service
        output_mode = str(params.get("output_mode") or "batch").strip() or "batch"
        scope_ids: list[str] = []
        if output_mode == "whole_chapters":
            top_chapters = [
                row
                for row in (service.repo.candidate_list(project_id) or [])
                if str(row.get("kind") or "") == "segment"
                and not str(row.get("parent_id") or "").strip()
            ]
            if not top_chapters:
                state["skipped"].append(
                    {
                        "module": "clip.export",
                        "reason": "这个项目还没有可用于整片带章导出的顶层章节，已跳过",
                    }
                )
                return "skipped"
        else:
            scope_ids = self._resolve_clip_scope(
                project_id,
                params,
                state,
                default_scope="all",
                eligible_kinds={"segment", "highlight"},
            )
            if not scope_ids:
                reason = self._empty_scope_reason(
                    "clip.export",
                    params,
                    state,
                    default_scope="all",
                    eligible_kinds={"segment", "highlight"},
                )
                state["skipped"].append({"module": "clip.export", "reason": reason})
                return "skipped"
        effective_out_dir = str(params.get("out_dir") or state.get("out_dir", "") or "").strip()
        presets = clip_presets.all_presets(getattr(service.cfg.clip, "export_presets", None))
        try:
            valid_style_ids: set[str] | None = {
                str(row.get("id") or "") for row in service.style_list()
            }
        except Exception:  # noqa: BLE001
            valid_style_ids = None
        resolved, notes = clip_presets.resolve_clip_export_params(
            params,
            presets,
            service.cfg.clip,
            valid_style_ids=valid_style_ids,
        )
        for note in notes:
            _TM.logger.warning("project=%s %s", project_id, note)
            state["notes"].append(note)
        aspect = str(resolved["aspect"])
        mode = str(resolved["mode"])
        subtitle_mode = str(resolved["subtitle_mode"])
        style_id = str(resolved["style_id"])
        vertical_mode = str(resolved["vertical_mode"])
        crop_x = float(resolved["crop_x"]) / 100.0
        bgm = str(resolved["bgm"])
        bgm_volume = float(resolved["bgm_volume"]) / 100.0
        bgm_duck = bool(resolved["bgm_duck"])
        fade_ms = int(resolved["fade_ms"]) if bgm else -1
        hud_enabled = bool(resolved["hud_enabled"])
        hud_mode = str(resolved["hud_mode"])
        hud_style = str(resolved["hud_style"])
        hud_position = str(resolved["hud_position"])
        hud_duration_sec = float(resolved["hud_duration_sec"])
        loudnorm = bool(resolved["loudnorm"])
        write_chapters = bool(resolved["write_chapters"])
        if output_mode == "whole_chapters":
            write_chapters = True
            mode = "precise"
        strip_punctuation = bool(resolved["strip_punctuation"])
        skip_exported = _TM._to_bool(params.get("skip_exported"), False)
        output_name = str(params.get("output_name") or "").strip()

        if aspect == "9x16" and vertical_mode == "follow":
            try:
                focus_res = service.clip_focus(project_id)
            except Exception:  # noqa: BLE001
                focus_res = {}
            if not bool((focus_res or {}).get("focus")):
                note = "切片视频导出（9:16 主体跟随）未检测到主体轨迹缓存，建议先执行「主体检测」"
                _TM.logger.warning("project=%s %s", project_id, note)
                state["notes"].append(note)

        if output_mode in ("merged", "whole_chapters"):
            res = service.clip_export_merged(
                project_id=project_id,
                candidate_ids=None if output_mode == "whole_chapters" else scope_ids,
                mode=mode,
                subtitle_mode=subtitle_mode,
                aspect=aspect,
                vertical_mode=vertical_mode,
                crop_x=crop_x,
                style_id=style_id,
                bgm=bgm,
                bgm_volume=bgm_volume,
                bgm_duck=bgm_duck,
                fade_ms=fade_ms,
                hud_enabled=hud_enabled,
                hud_mode=hud_mode,
                hud_style=hud_style,
                hud_position=hud_position,
                hud_duration_sec=hud_duration_sec,
                strip_punctuation=strip_punctuation,
                loudnorm=loudnorm,
                write_chapters=write_chapters,
                output_name=output_name,
                out_dir=effective_out_dir,
                whole_chapters=(output_mode == "whole_chapters"),
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_TM._job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "切片视频导出失败"))
            return "succeeded"

        res = service.clip_export_batch(
            project_id=project_id,
            candidate_ids=scope_ids,
            mode=mode,
            subtitle_mode=subtitle_mode,
            aspect=aspect,
            vertical_mode=vertical_mode,
            crop_x=crop_x,
            style_id=style_id,
            skip_exported=skip_exported,
            bgm=bgm,
            bgm_volume=bgm_volume,
            bgm_duck=bgm_duck,
            fade_ms=fade_ms,
            hud_enabled=hud_enabled,
            hud_mode=hud_mode,
            hud_style=hud_style,
            hud_position=hud_position,
            hud_duration_sec=hud_duration_sec,
            strip_punctuation=strip_punctuation,
            loudnorm=loudnorm,
            write_chapters=write_chapters,
            out_dir=effective_out_dir,
        )
        jobs = list((res or {}).get("jobs") or []) if isinstance(res, dict) else []
        if not jobs:
            return "succeeded"
        batch_job_ids = [_TM._job_id(item) for item in jobs if _TM._job_id(item)]

        def _wait_one(item: Any) -> None:
            done = self._wait_job(_TM._job_id(item))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", str(done.get("error_message") or "切片视频导出失败"))

        return self._run_batch_isolated(
            project_id,
            jobs,
            _wait_one,
            module="clip.export",
            label="切片视频导出",
            state=state,
            job_ids=batch_job_ids,
        )

    def _clip_deliver_step(
        self, project_id: str, params: dict[str, Any], state: dict[str, Any]
    ) -> str:
        scope_ids = self._resolve_clip_scope(
            project_id,
            params,
            state,
            default_scope="chapters",
            eligible_kinds={"segment", "highlight"},
        )
        if not scope_ids:
            reason = self._empty_scope_reason(
                "clip.deliver",
                params,
                state,
                default_scope="chapters",
                eligible_kinds={"segment", "highlight"},
            )
            state["skipped"].append({"module": "clip.deliver", "reason": reason})
            return "skipped"
        channel = str(params.get("channel") or "jianying")
        place_in_app = _TM._to_bool(params.get("place_in_app"), False)
        order_mode = str(params.get("order_mode") or "timeline")

        from video_workbench.core import nle

        multi_clip = bool(
            (nle.CHANNEL_CAPABILITIES.get(channel) or {}).get("capabilities", {}).get("multi_clip")
        )
        if multi_clip:
            res = self.service.clip_deliver(
                project_id=project_id,
                candidate_ids=scope_ids,
                channel=channel,
                place_in_app=place_in_app,
                order_mode=order_mode,
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_TM._job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError(
                    "CONFLICT", str(done.get("error_message") or "交付剪辑软件 (NLE) 失败")
                )
            return "succeeded"

        if len(scope_ids) == 1:
            res = self.service.clip_deliver(
                project_id=project_id,
                candidate_id=scope_ids[0],
                channel=channel,
                place_in_app=place_in_app,
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_TM._job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError(
                    "CONFLICT", str(done.get("error_message") or "交付剪辑软件 (NLE) 失败")
                )
            return "succeeded"

        def _one(cid: str) -> None:
            res = self.service.clip_deliver(
                project_id=project_id,
                candidate_id=cid,
                channel=channel,
                place_in_app=place_in_app,
            )
            job = res.get("job") if isinstance(res, dict) else res
            done = self._wait_job(_TM._job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError(
                    "CONFLICT", str(done.get("error_message") or "交付剪辑软件 (NLE) 失败")
                )

        return self._run_batch_isolated(
            project_id,
            scope_ids,
            _one,
            module="clip.deliver",
            label="交付剪辑软件 (NLE)",
            state=state,
        )
