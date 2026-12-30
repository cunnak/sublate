"""WorkbenchService handler mixin: clip_focus."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any
    from video_workbench.app.jobs import JobContext


class ClipFocusMixin:
    def _project_root(self, project_id: str) -> Path:
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        return _S.Path(str(project["root_dir"]))

    def _src_crop(self, project_id: str, source: str, *, log=None) -> dict[str, int] | None:
        """素材自带黑边要不要削。结果按"路径+大小+修改时间"缓存，探一次能用很多次。

        探测失败只是"不削"，不该拦住导出——所以任何异常都吞掉、记一行日志。
        缓存文件 `black_bars.json` 放在项目目录，删了会重新探。
        """
        ffmpeg_bin = self._ffmpeg.ffmpeg
        if not ffmpeg_bin:
            return None
        try:
            stat = _S.Path(source).stat()
        except OSError:
            return None
        cache_path = self._project_root(project_id) / "black_bars.json"
        stamp = f"{_S.Path(source).name}:{stat.st_size}:{int(stat.st_mtime)}"
        cached = _S._load_json(cache_path)
        if isinstance(cached, dict) and cached.get("stamp") == stamp:
            return _S.reframe.crop_rect(cached.get("rect"))
        try:
            rect = _S.reframe.detect_crop(source, ffmpeg_bin=ffmpeg_bin, duration_ms=3000)
        except Exception:  # noqa: BLE001 —— 探测失败不该挡住导出
            rect = None
        if rect and log:
            log(f"素材有黑边（{rect['w']}×{rect['h']}），已按内容区域裁切")
        _S._dump_json(cache_path, {"stamp": stamp, "rect": rect})
        return rect

    def _focus_path(self, project_id: str) -> Path:
        return self._project_root(project_id) / "focus.json"

    def _focus_subjects_path(self, project_id: str) -> Path:
        return self._project_root(project_id) / "focus.subjects.json"

    def _load_focus(self, project_id: str) -> list[dict[str, Any]]:
        return _S.reframe.load_focus(self._focus_path(project_id))

    def _load_focus_state(self, project_id: str) -> dict[str, Any]:
        """多主体状态（各主体轨迹 + 切点）。切主体靠它重建，不必重跑检测。"""
        raw = _S._load_json(self._focus_subjects_path(project_id))
        return raw if isinstance(raw, dict) else {}

    def clip_focus(self, project_id: str = "") -> dict[str, Any]:
        """读跟随轨迹：检测出来的 + 手工点的，一起给界面画在时间轴上。"""
        root = self._project_root(project_id)
        path = self._focus_path(project_id)
        focus = _S.reframe.load_focus(path)
        meta = _S._load_json(path)
        info = meta if isinstance(meta, dict) else {}
        state = self._load_focus_state(project_id)
        return {
            "project_id": project_id,
            "focus": focus,
            "detector": str(info.get("detector") or state.get("detector") or ""),
            "notes": info.get("notes") or state.get("notes") or [],
            "safe_area": _S.reframe.safe_area(),
            "root": str(root),
            "subjects": state.get("subjects") or [],
            "subject": str(info.get("subject") or state.get("subject") or ""),
            "cuts": info.get("cuts") or state.get("cuts") or [],
            "enhance": bool(info.get("enhance", state.get("enhance", True))),
        }

    def clip_focus_save(
        self, project_id: str = "", focus: list[dict] = None, clear: bool = False
    ) -> dict[str, Any]:
        """手工关键帧：人工点的优先，检测出来的点保留（`manual=true` 标出来）。

        `clear=True` 是「删掉整条轨迹」——没有它就没法回到"没检测过"的状态，
        检测出来一条歪轨迹之后只能用新的覆盖，改不回去。
        """
        path = self._focus_path(project_id)
        if clear:
            try:
                path.unlink()
            except FileNotFoundError:
                pass
            self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "focus"})
            return {
                "project_id": project_id,
                "focus": [],
                "manual": 0,
                "cleared": True,
                "path": str(path),
            }
        points: list[dict[str, Any]] = []
        for item in focus or []:
            if not isinstance(item, dict):
                continue
            try:
                t_ms = max(0, int(item.get("t_ms") or 0))
            except (TypeError, ValueError):
                continue
            points.append({"t_ms": t_ms, "x": _S.reframe.clamp_x(item.get("x")), "manual": True})
        points.sort(key=lambda point: point["t_ms"])
        old = _S._load_json(path)
        keep = old if isinstance(old, dict) else {}
        detected = [
            point
            for point in _S.reframe.load_focus(path)
            if point.get("t_ms") not in {p["t_ms"] for p in points}
        ]
        merged = sorted(detected + points, key=lambda point: point["t_ms"])
        meta: dict[str, Any] = {
            "detector": keep.get("detector") or "manual",
            "notes": list(keep.get("notes") or []) + ["手工关键帧已保存"],
            "updated_at": _S.db_now_iso(),
        }
        # 切点与主体要跟着走：只存点会把"别在切点插值"这条信息丢掉
        for key in ("cuts", "subject", "enhance"):
            if key in keep:
                meta[key] = keep[key]
        _S.reframe.save_focus(path, merged, meta=meta)
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "focus"})
        return {
            "project_id": project_id,
            "focus": merged,
            "manual": len(points),
            "path": str(path),
        }

    def clip_focus_analyze(
        self, project_id: str = "", enhance: bool | None = None, subject: str = ""
    ) -> dict[str, Any]:
        self._project_root(project_id)
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise _S.WBError("CONFLICT", "这个项目还没有源视频，先下载或导入再检测")
        job = self.jobs.submit(
            "clip.focus",
            project_id,
            {
                "project_id": project_id,
                "enhance": enhance,
                "subject": str(subject or ""),
            },
        )
        return {"job": job}

    def clip_focus_subject(self, project_id: str = "", subject: str = "") -> dict[str, Any]:
        """切换跟随对象：从 `focus.subjects.json` 里挑一条轨迹重建，不重跑检测。

        重跑一次的代价是整段抽帧（480 秒的片子约 1 分钟），而这里只是换一条已经算好的
        轨迹——用户点一下就该立刻换，不能让他等一分钟。
        """
        path = self._focus_path(project_id)
        state = self._load_focus_state(project_id)
        subjects = list(state.get("subjects") or [])
        if not subjects:
            raise _S.WBError("CONFLICT", "还没做过多主体检测，先点「检测人脸」")
        chosen = str(subject or "")
        if not _S.reframe.subject_by_id(subjects, chosen):
            if chosen:
                raise _S.WBError("NOT_FOUND", "这个主体不在检测结果里", chosen)
            chosen = str(state.get("subject") or "") or _S.reframe.pick_subject(subjects)
        span_ms = int(state.get("span_ms") or 0) or 1
        frame_width = int(state.get("frame_width") or _S.reframe.WIDTH)
        cuts = [int(v) for v in (state.get("cuts") or [])]
        focus = _S.reframe.rebuild_focus(
            subjects,
            subject_id=chosen,
            span_ms=span_ms,
            frame_width=frame_width,
            frame_height=int(state.get("frame_height") or 0) or None,
            cuts=cuts,
        )
        if not focus:
            raise _S.WBError("NOT_FOUND", "这条主体没有可用的轨迹", chosen)
        manual = [point for point in self._load_focus(project_id) if point.get("manual")]
        merged = _S.reframe.merge_manual(focus, manual, span_ms=span_ms) if manual else focus
        found = _S.reframe.subject_by_id(subjects, chosen) or {}
        notes = list(state.get("notes") or []) + [f"已换成跟{found.get('label') or chosen}"]
        _S.reframe.save_focus(
            path,
            merged,
            meta={
                "detector": state.get("detector") or "haar",
                "notes": notes,
                "cuts": cuts,
                "subject": chosen,
                "enhance": bool(state.get("enhance", True)),
                "updated_at": _S.db_now_iso(),
            },
        )
        state["subject"] = chosen
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "focus"})
        return {
            "project_id": project_id,
            "focus": merged,
            "subject": chosen,
            "label": str(found.get("label") or ""),
            "subjects": subjects,
            "cuts": cuts,
            "notes": notes,
            "path": str(path),
        }

    def _clip_focus_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        project_id = str(payload.get("project_id") or "")
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        if not sources:
            raise _S.WBError("CONFLICT", "这个项目还没有源视频")
        source = str(sources[0]["path"])
        info = self._ffmpeg.probe(source)
        duration_ms = int(getattr(info, "duration_ms", 0) or 0)
        width = int(getattr(info, "width", 0) or 0)
        height = int(getattr(info, "height", 0) or 0)
        enhance = payload.get("enhance")
        if enhance is None:
            enhance = bool(getattr(self.cfg.clip, "follow_enhance", True))
        enhance = bool(enhance)
        if enhance:
            ctx.log("开始检测人脸（每 0.5 秒一帧，多人画面会分别跟）")
        else:
            ctx.log("开始检测人脸（跟随增强已关闭，只跟最大那张脸）")
        result = _S.reframe.detect_focus(
            source,
            start_ms=0,
            end_ms=duration_ms or 1,
            models_root=str(self.cfg.models_root),
            proxy=str(getattr(self.cfg.llm, "proxy", "") or ""),
            log=ctx.log,
            enhance=enhance,
            subject=str(payload.get("subject") or ""),
        )
        height = height or int(result.get("height") or 0)
        ctx.progress(0.7)
        span_ms = duration_ms or 1
        notes = list(result.get("notes") or [])
        subjects = list(result.get("subjects") or [])
        subject_id = str(result.get("subject") or "")
        cuts = [int(value) for value in (result.get("cuts") or [])]
        focus = list(result.get("focus") or [])
        vision_model = ""
        if enhance and len(subjects) >= 2:
            client, model = self._vision_client()
            if client is None:
                notes.append("没配 vision 模型，主体按出镜时长与脸的大小打分选")
            else:
                picked = _S.reframe.vision_pick_subject(
                    client,
                    shots=result.get("thumbs") or [],
                    subjects=subjects,
                    model=model,
                    prompt=_S.reframe.load_subject_prompt(),
                )
                if picked.get("subject"):
                    vision_model = model
                    if picked["subject"] != subject_id:
                        subject_id = str(picked["subject"])
                        focus = _S.reframe.rebuild_focus(
                            subjects,
                            subject_id=subject_id,
                            span_ms=span_ms,
                            frame_width=max(1, width),
                            frame_height=height or None,
                            cuts=cuts,
                        )
                        label = (_S.reframe.subject_by_id(subjects, subject_id) or {}).get("label")
                        notes.append(f"按画面判断该跟{label or subject_id}，已切换")
                    else:
                        notes.append("画面判断与自动打分一致")
                else:
                    notes.append("vision 没给出明确主体，沿用自动打分")
        ctx.progress(0.9)
        manual = [point for point in self._load_focus(project_id) if point.get("manual")]
        # 这里必须把 span_ms 传进去：merge_manual 的 span_ms 是必填关键字参数，
        # 漏了会在"有手工关键帧时再检测一次"这条路上直接 TypeError
        merged = _S.reframe.merge_manual(focus, manual, span_ms=span_ms) if manual else focus
        path = self._focus_path(project_id)
        _S.reframe.save_focus(
            path,
            merged,
            meta={
                "detector": result.get("detector") or "",
                "notes": notes,
                "cuts": cuts,
                "subject": subject_id,
                "enhance": enhance,
                "updated_at": _S.db_now_iso(),
            },
        )
        _S._dump_json(
            self._focus_subjects_path(project_id),
            {
                "project_id": project_id,
                "enhance": enhance,
                "subject": subject_id,
                "cuts": cuts,
                "detector": result.get("detector") or "",
                "notes": notes,
                "span_ms": span_ms,
                "frame_width": width,
                "frame_height": height,
                "subjects": subjects,
                "vision_model": vision_model,
                "updated_at": _S.db_now_iso(),
            },
        )
        self.events.emit_now("clip.updated", {"project_id": project_id, "reason": "focus"})
        return {
            "project_id": project_id,
            "detector": result.get("detector"),
            "notes": notes,
            "points": len(merged),
            "manual": len(manual),
            "hits": result.get("hits"),
            "frames": result.get("frames"),
            "subjects": subjects,
            "subject": subject_id,
            "cuts": len(cuts),
            "enhance": enhance,
            "vision_model": vision_model,
            "path": str(path),
        }
