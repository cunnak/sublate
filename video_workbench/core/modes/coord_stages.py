"""Media, subtitle, summary, clip-analysis, and focus step runners."""

from __future__ import annotations

from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.core.modes._proxy import _TM


class CoordStagesMixin:
    def _media_proxy(self, project_id: str) -> None:
        result = self.service.media_proxy_ensure(project_id=project_id)
        jid = _TM._job_id(result.get("job_id") if isinstance(result, dict) else result)
        if not jid:
            return
        done = self._wait_job(jid)
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "生成编辑代理失败")

    def _transcribe(
        self, project_id: str, params: dict[str, Any] | None = None, *, force: bool = False
    ) -> None:
        params = params or {}
        service = self.service
        engine = str(params.get("engine") or "").strip()
        language = str(params.get("language") or "").strip()
        if engine in ("", "auto", "whisper"):
            target = str(service.cfg.transcribe.model or "") or None
            found = _TM._model_spec(target)
            if found is not None and not _TM._model_ready(service, found):
                job = service.jobs.submit("model.download", None, {"name": found})
                model_job_id = _TM._job_id(job)
                run = self._current_run()
                # 模型下载不是「语音转录」这一步的产物：它一跑，槽上就会挂出
                # 一个跟转录无关的 job_id，取消时也会被当成转录任务去 cancel。
                # 所以先 blur 摘掉漏斗，只把任务号并进 child_job_ids（取消要能追到它）。
                slot_key = run.blur() if run is not None else ""
                if run is not None:
                    run.note_extra_job(model_job_id)
                try:
                    done = self._wait_job(model_job_id)
                finally:
                    if run is not None:
                        run.refocus(slot_key)
                if str(done.get("status")) != "succeeded":
                    raise WBError("CONFLICT", "语音模型下载失败，转录没有开始")
        transcribe_kwargs: dict[str, Any] = {
            "project_ids": [project_id],
            "engine": engine,
            "language": language,
        }
        if force:
            transcribe_kwargs["force"] = True
        result = service.transcribe_start(**transcribe_kwargs)
        jobs = result.get("jobs") if isinstance(result, dict) else None
        if not jobs:
            # 已有字幕时 transcribe_start 会走 skipped，这算达成目标。
            return
        for job in jobs:
            done = self._wait_job(_TM._job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", "语音转录失败")

    def _split(self, project_id: str, params: dict[str, Any], state: dict[str, Any]) -> str:
        service = self.service
        raw_allow = str(params.get("allow_no_words") or "").strip().lower()
        if raw_allow == "estimate":
            allow = True
        elif raw_allow == "skip":
            allow = False
        elif raw_allow == "":
            # 空值 = 跟随设置 subtitle.split_allow_no_words。
            allow = bool(getattr(service.cfg.subtitle, "split_allow_no_words", False))
        else:
            # 非法值不猜：按「跳过」处理，避免字符串被当 truthy 悄悄改写时间轴。
            allow = False
        result = service.subtitle_split(project_id, allow_no_words=allow)
        job = result.get("job") if isinstance(result, dict) else result
        jid = _TM._job_id(job)
        done = self._wait_job(jid)
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "智能断句失败")
        res = done.get("result") or {}
        if res.get("skipped"):
            reason = _TM._localize_skip_reason(str(res.get("reason") or ""))
            state["skipped"].append({"module": "subtitle.split", "reason": reason})
            return "skipped"
        service.subtitle_split_apply(project_id, job_id=jid)
        return "succeeded"

    def _optimize(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        # 0/缺省 ＝ 跟随执行档位，由 service.subtitle_optimize 解析；不要在这里补一个魔数。
        batch = int(params.get("batch_size") or 0)
        result = service.subtitle_optimize(project_id, batch_size=batch, auto_apply=False)
        jid = _TM._job_id(result.get("job") if isinstance(result, dict) else result)
        done = self._wait_job(jid)
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "字幕优化失败")
        res = done.get("result") or {}
        changes = res.get("changes") or []
        if changes and not res.get("auto_applied"):
            service.subtitle_optimize_apply(project_id, changes=changes, job_id=jid)

    def _translate(self, project_id: str, params: dict[str, Any]) -> str:
        service = self.service
        target = str(params.get("target") or "") or str(
            service.cfg.subtitle.translate.target or "auto"
        )
        mode = str(params.get("mode") or "standard")
        result = service.subtitle_translate(project_id, target=target, mode=mode)
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_TM._job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "字幕翻译失败")
        resolved = str((done.get("result") or {}).get("target") or target)
        service.subtitle_translation_apply(project_id, target=resolved)
        return resolved

    def _export(
        self, project_id: str, params: dict[str, Any], language: str, out_dir: str = ""
    ) -> str:
        service = self.service
        mode = str(params.get("export_mode") or "hard")
        effective_out_dir = str(params.get("out_dir") or out_dir or "").strip()
        fmt_map = {
            "srt+ass": ["srt", "ass"],
            "srt": ["srt"],
            "ass": ["ass"],
            "vtt": ["vtt"],
            "all": ["srt", "ass", "vtt"],
        }
        formats = list(fmt_map.get(str(params.get("formats") or "srt+ass"), ["srt", "ass"]))
        style_id = str(params.get("style_id") or "")
        strip_punctuation = bool(_TM._tri_bool(params.get("strip_punctuation"), False))
        if mode == "subtitles_only":
            service.subtitle_export(
                project_id,
                formats=formats,
                mode="none",
                style_id=style_id,
                language=language,
                out_dir=effective_out_dir,
                strip_punctuation=strip_punctuation,
            )
            return ""
        height = int(params.get("height") or 0) if mode == "hard" else 0
        result = service.subtitle_export(
            project_id,
            formats=formats,
            mode=mode,
            height=height,
            style_id=style_id,
            language=language,
            out_dir=effective_out_dir,
            strip_punctuation=strip_punctuation,
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_TM._job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "视频导出失败")
        return str((done.get("result") or {}).get("output") or "")

    def _summarize(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        use_danmaku = _TM._tri_bool(params.get("use_danmaku"), None)
        result = service.summary_start(
            project_id=project_id,
            role=str(params.get("role") or ""),
            model=str(params.get("model") or ""),
            use_danmaku=use_danmaku,
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_TM._job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "内容总结失败")

    def _summary_export(self, project_id: str, params: dict[str, Any], out_dir: str = "") -> None:
        effective_out_dir = str(params.get("out_dir") or out_dir or "").strip()
        self.service.summary_export(
            project_id=project_id,
            format=str(params.get("format") or "folder"),
            include_frames=_TM._to_bool(params.get("include_frames"), True),
            out_dir=effective_out_dir,
        )

    def _analyze_clips(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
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
        refine = _TM._tri_bool(params.get("refine"), None)
        result = service.clip_analyze(
            project_id=project_id,
            kinds=mapping.get(kinds, ["highlight", "segment"]),
            count=count,
            refine=refine,
            require_summary=False,
            stage=str(params.get("stage") or "full"),
            chapter_granularity=str(params.get("chapter_granularity") or ""),
            mode=str(params.get("mode") or ""),
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_TM._job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "切片候选生成失败")

    def _focus(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        result = service.clip_focus_analyze(
            project_id=project_id,
            enhance=_TM._to_bool(params.get("enhance"), True),
            subject=str(params.get("subject") or ""),
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_TM._job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "主体检测失败")
