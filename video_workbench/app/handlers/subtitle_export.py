"""WorkbenchService handler mixin: subtitle_export."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any
    from video_workbench.app.jobs import JobContext


class SubtitleExportMixin:
    def subtitle_export(
        self,
        project_id: str = "",
        formats: list[str] | None = None,
        mode: str = "none",
        height: int = 0,
        width: int = 0,
        style_id: str = "",
        language: str = "",
        out_dir: str = "",
        strip_punctuation: bool = False,
    ) -> dict[str, Any]:
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        mode = str(mode or "none").strip().lower()
        if mode not in {"none", "soft", "hard"}:
            raise _S.WBError("VALIDATION", f"不认识的导出方式：{mode}")
        formats = [f.strip().lower() for f in (formats or []) if str(f).strip()]
        formats = [f for f in dict.fromkeys(formats) if f in self.EXPORT_FORMATS]
        if mode != "none" and "ass" not in formats:
            # 软/硬字幕都要有 ASS 源文件，没选也要生成——否则任务一开始就缺输入。
            formats.append("ass")
        if not formats and mode == "none":
            raise _S.WBError("VALIDATION", "至少选一种字幕格式")

        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        row = self.repo.transcript_get(project_id) or {}
        items = _S.subtitles.normalize(row.get("segments") or [])
        if not items:
            raise _S.WBError("CONFLICT", "还没有字幕，先转录或导入字幕")
        root = _S.Path(str(project.get("root_dir") or ""))
        default_export_dir = root / "export"
        out_dir_path, is_custom = self._resolve_export_out_dir(out_dir)
        if not is_custom:
            out_dir_path = default_export_dir
        assets = self.repo.asset_list(project_id)
        source = next((a for a in assets if a.get("kind") == "source"), None)
        source_path = _S.Path(str((source or {}).get("path") or ""))

        lang = str(language or "").strip()
        layout = self.cfg.subtitle.translate.layout
        payload_items = items
        # 纯译文版本单独留一份：SRT/VTT 是单层格式，塞"原文＋译文"进去
        # 只会让播放器把两句挤在一起。ASS 才用 lines 做双行。
        plain_items = items
        if lang:
            draft = self.repo.subtitle_get(project_id, kind="translation", language=lang)
            if not draft:
                raise _S.WBError("NOT_FOUND", f"还没有 {lang} 的译文，先翻译再导出")
            draft_items = draft.get("segments") or []
            payload_items = _S.translator.merge_bilingual(draft_items, layout)
            plain_items = [
                {
                    "id": seg.get("id"),
                    "start_ms": seg.get("start_ms"),
                    "end_ms": seg.get("end_ms"),
                    "text": str(seg.get("translated_text") or seg.get("text") or ""),
                }
                for seg in _S.subtitles.normalize(draft_items)
            ]

        want = int(height or 0)
        want_w = int(width or 0)
        if want <= 0 or want_w <= 0:
            want = 0
            want_w = 0
            if source_path.is_file():
                try:
                    probe = self._ffmpeg.probe(source_path)
                    want = int(getattr(probe, "height", 0) or 0)
                    # width 用 getattr：MediaInfo 有这个字段，但测试替身可能只
                    # 给 height。取不到就退回 0（保持旧行为），不要为此报错。
                    want_w = int(getattr(probe, "width", 0) or 0)
                except _S.WBError:
                    want = 0
                    want_w = 0
            want = want or _S.styles_core.REF_HEIGHT["landscape"]
        # 有效样式：显式 style_id > 项目覆盖 > 全局 > 内置（同一入口，别在这里再拼一遍）
        style, scope = self.effective_style(project_id=project_id, style_id=style_id)
        style, style_warnings = _S.styles_core.validate(style)
        style_digest = self.style_hash(style)
        fonts = self._actual_fonts(style)

        suffix = lang or "orig"
        prefix = (
            _S.exporter.clean_title(project.get("title") or source_path.stem or project_id, "字幕")
            if is_custom
            else ""
        )
        files: list[dict[str, Any]] = []
        try:
            out_dir_path.mkdir(parents=True, exist_ok=True)
            for fmt in formats:
                if is_custom:
                    path = _S.Path(_S.unique_path(str(out_dir_path / f"{prefix}.{suffix}.{fmt}")))
                else:
                    path = out_dir_path / f"subtitle.{suffix}.{fmt}"
                if fmt == "srt":
                    # SRT 的格式化器不收 strip_punctuation，导出层自己剥（只作用于本次文件）。
                    srt_items = (
                        [
                            {
                                **seg,
                                "text": _S.subtitles.strip_trailing_punctuation(
                                    str(seg.get("text") or "")
                                ),
                            }
                            for seg in plain_items
                        ]
                        if strip_punctuation
                        else plain_items
                    )
                    body = _S.format_srt(srt_items)
                elif fmt == "vtt":
                    body = _S.subtitles.format_vtt(plain_items, strip_punctuation=strip_punctuation)
                else:
                    body = _S.subtitles.format_ass(
                        payload_items,
                        style=_S.fonts_mod.resolve_style_fonts(style),
                        height=want,
                        # 竖屏源 1080×1920：只给高度会让 PlayResX 反推成 3413，
                        # 折行按假宽度算就不折了。探到真实宽度就一起给。
                        width=want_w,
                        strip_punctuation=strip_punctuation,
                    )
                path.write_text(body, encoding="utf-8")
                self.repo.asset_upsert(
                    project_id, "subtitle", str(path), language=suffix, bytes=path.stat().st_size
                )
                files.append({"format": fmt, "path": str(path), "bytes": path.stat().st_size})
        except OSError as exc:
            raise _S.WBError("IO", "字幕文件写入失败", str(exc)) from exc

        result: dict[str, Any] = {
            "project_id": project_id,
            "mode": mode,
            "height": want,
            "style_id": str(style.get("id") or ""),
            "style_scope": scope,
            "style_hash": style_digest,
            "style_warnings": style_warnings,
            "actual_fonts": fonts,
            "files": files,
            "out_dir": str(out_dir_path),
            "custom_dir": is_custom,
            "job_id": "",
        }
        if mode == "none":
            self.events.emit(
                "library.changed", {"project_id": project_id, "reason": "subtitle.export"}
            )
            return result

        ass_path = next((_S.Path(f["path"]) for f in files if f["format"] == "ass"), None)
        if ass_path is None:
            raise _S.WBError("INTERNAL", "ASS 没写出来，无法导出视频")
        if not source_path.is_file():
            raise _S.WBError("NOT_FOUND", "找不到源视频，无法导出视频")
        if not self._ffmpeg.available:
            self._ffmpeg.require()  # 抛 DEPENDENCY_MISSING，文案统一
        if is_custom:
            output = _S.Path(_S.unique_path(str(out_dir_path / f"{prefix}.{want}p.{mode}.mp4")))
        else:
            output = out_dir_path / f"{source_path.stem}.{want}p.{mode}.mp4"
        # 任务吃的是自己那份快照，不是会被下次导出覆盖的 subtitle.orig.ass；
        # 内部快照始终留在项目默认 export/ 目录，绝不污染用户自定义导出目录。
        job_ass = self._style_snapshot_ass(ass_path, style_digest, snapshot_dir=default_export_dir)
        job = self.jobs.submit(
            "video.export",
            project_id,
            {
                "source": str(source_path),
                "subtitle": str(job_ass),
                "output": str(output),
                "mode": mode,
                "height": want,
                "language": suffix,
                "duration_ms": int((source or {}).get("duration_ms") or 0),
                # 快照：任务启动那一刻的样式与字体，后续再改样式不影响这一版成片
                "style_snapshot": style,
                "style_hash": style_digest,
                "actual_fonts": fonts,
            },
        )
        result["job_id"] = job.get("id") or ""
        result["job"] = job
        result["output"] = str(output)
        return result

    def _style_snapshot_ass(
        self, ass_path: Path, style_digest: str, snapshot_dir: Path | None = None
    ) -> Path:
        """给一个任务单独留一份 ASS，文件名带样式指纹。

        导出产物 `subtitle.orig.ass` 是**用户可见的那一份**，下次导出会被覆盖。
        任务如果直接吃它，就出现「任务启动之后改样式、又点了一次导出，先前那条
        任务烧出来的却是新样式」——成片和它记录的快照对不上。指纹写进文件名，
        同名同内容，不同样式各占一份，谁都不覆盖谁。
        """
        digest = (style_digest or "").strip()[:16] or "nohash"
        name = f"{ass_path.stem}@{digest}{ass_path.suffix}"
        if snapshot_dir is not None:
            snapshot_dir.mkdir(parents=True, exist_ok=True)
            target = snapshot_dir / name
        else:
            target = ass_path.with_name(name)
        # 落盘即冻结：存在就不再写。任务可能已经读完它开始烧了，
        # 「内容不一样就覆盖一遍」等于把正在跑的任务的输入换掉。
        if not target.is_file():
            target.write_bytes(ass_path.read_bytes())
        return target

    def _export_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        mode = str(payload.get("mode") or "soft")
        source = _S.Path(str(payload.get("source") or ""))
        subtitle = _S.Path(str(payload.get("subtitle") or ""))
        output = _S.Path(str(payload.get("output") or ""))
        if not source.is_file() or not subtitle.is_file():
            raise _S.WBError("NOT_FOUND", "导出输入缺文件")
        ctx.check_cancel()
        ctx.progress(0.05, "准备导出")
        ctx.log(f"{'软字幕' if mode == 'soft' else '硬字幕'}：{output.name}")
        try:
            if mode == "soft":
                self._ffmpeg.mux_subtitle(
                    source,
                    subtitle,
                    output,
                    language="chi",
                    title=subtitle.stem,
                    **ctx.guard_kwargs(),
                )
            else:
                duration_ms = int(payload.get("duration_ms") or 0)
                if duration_ms <= 0:
                    try:
                        duration_ms = int(self._ffmpeg.probe(source).duration_ms or 0)
                    except _S.WBError:
                        duration_ms = 0
                on_progress = _S._make_ffmpeg_progress(
                    ctx,
                    total_ms=duration_ms,
                    start=0.05,
                    end=0.90,
                    stage="烧录字幕",
                )
                ctx.progress(0.05, "烧录字幕")
                self._ffmpeg.burn_subtitle(
                    source,
                    subtitle,
                    output,
                    encoder=self._encoder_name(),
                    duration_ms=duration_ms,
                    on_progress=on_progress,
                    on_log=ctx.log,
                    **ctx.guard_kwargs(),
                )
        except _S.WBError:
            try:
                output.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        ctx.check_cancel()
        ctx.progress(0.9, "校验产物")
        info = self._ffmpeg.probe(output)
        if mode == "soft" and not self._ffmpeg.subtitle_streams(output):
            # 退出码 0 但容器里没有字幕流——只可能是 -map 写错，
            # 让用户拿到一个"看起来成功、打开没字幕"的文件比直接失败更糟。
            raise _S.WBError("PROCESS_FAILED", "软字幕没有进容器，导出文件不可用", str(output))
        project_id = ctx.project_id or str(payload.get("project_id") or "")
        if project_id:
            self.repo.asset_upsert(
                project_id,
                "export",
                str(output),
                bytes=info.bytes,
                duration_ms=info.duration_ms,
                language=str(payload.get("language") or ""),
            )
            self.events.emit(
                "library.changed", {"project_id": project_id, "reason": "subtitle.export"}
            )
        ctx.progress(1.0, "完成")
        return {
            "output": str(output),
            "mode": mode,
            "height": info.height,
            "bytes": info.bytes,
            "duration_ms": info.duration_ms,
        }

    def _store_subtitles(
        self,
        project_id: str,
        items: list[dict[str, Any]],
        *,
        origin: str = "",
        language: str = "",
    ) -> None:
        """写三处：数据库、``transcript.json``、``transcript.srt``。

        少写任何一处都会造成"界面上是对的、导出出来是旧的"这类很难查的问题，
        所以干脆一次写完。写文件失败只记日志不抛——数据库已经是最新，导出会重建。

        ``origin``（素材来源，见 ``core/summary_source.py``）只在**首次取到素材**时由
        调用方给。留空表示"沿用这份 transcript.json 里已有的值"——用户编辑字幕、优化、
        翻译之后来源没变，把 B站 AI 字幕改回"本机 ASR"会让下一版总结的可信度说明失真。
        """
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        root = _S.Path(str(project.get("root_dir") or ""))
        row = self.repo.transcript_get(project_id) or {}
        json_path = root / "transcript.json"
        srt_path = root / "transcript.srt"
        payload: dict[str, Any] = {}
        if json_path.is_file():
            try:
                payload = _S.json.loads(json_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                payload = {}
        payload["segments"] = items
        payload["duration_ms"] = items[-1]["end_ms"] if items else 0
        payload["language"] = str(language or payload.get("language") or row.get("language") or "")
        payload.setdefault("model", row.get("model") or "")
        # 来源跟着字幕走：显式给了就用新的，没给就保住盘上那份（老项目没有这个键 ⇒ asr）
        payload["origin"] = (
            _S.summary_source_mod.normalize_origin(origin)
            if str(origin or "").strip()
            else _S.summary_source_mod.normalize_origin(payload.get("origin"))
        )
        try:
            json_path.parent.mkdir(parents=True, exist_ok=True)
            json_path.write_text(
                _S.json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            srt_path.write_text(_S.format_srt(items), encoding="utf-8")
            # transcript.json 已被编辑/断句/优化/外源字幕改写，旧 ASR 缓存标记随之失效，
            # 避免后续转录误命中并把人工改过的字幕当成原始 ASR 缓存回写。
            _S.invalidate_transcribe_cache(root)
        except OSError as exc:  # pragma: no cover - 磁盘满/权限问题
            self.events.toast(f"字幕文件写入失败：{exc}", "warning")

        self.repo.transcript_upsert(
            project_id,
            segments=items,
            language=str(language or row.get("language") or ""),
            model=str(row.get("model") or ""),
            srt_path=str(srt_path),
        )
        if self.repo.project_get(project_id):
            self.repo.project_update(project_id, stage="transcribed")
        self.events.emit_now("library.changed", {"project_id": project_id, "reason": "subtitle"})

    def _probe_bili_quality(self, bvid: str, cid: int | None = None) -> dict[str, Any]:
        """下载前 playurl 画质探测（供 download_worker 注入的 quality_prober）。

        返回 ``source_max_quality`` / ``available_max_quality`` / ``logged_in``；失败返回空 dict，
        由 worker 容错不阻塞下载。
        """
        if not bvid or not cid:
            return {}
        params = {
            "bvid": str(bvid),
            "cid": int(cid),
            "qn": 120,
            "fnval": 4048,
            "fourk": 1,
        }
        data: dict[str, Any] | None = None
        for signed in (True, False):
            try:
                data = self._gateway.get_data(
                    _S.PLAYURL_ENDPOINT, params, action="探测画质", signed=signed
                )
                break
            except Exception:  # noqa: BLE001 —— 签名失败回落不签名再试一次
                continue
        if not isinstance(data, dict):
            return {}
        try:
            logged_in = bool(self._gateway.is_logged_in())
        except Exception:  # noqa: BLE001
            logged_in = False
        return _S.parse_playurl_quality(data, logged_in=logged_in)

    def _clean_bili_overwrite_proxy(self, project_id: str) -> None:
        """高画质重下覆盖后清旧编辑代理（磁盘产物 + 状态 + DB proxy 资产记录），容错不抛。"""
        try:
            self._proxy.clear(project_id)
        except Exception as exc:  # noqa: BLE001
            self.logger.warning("代理文件清理失败（不影响下载）：%s", exc)
        try:
            for row in self.repo.asset_list(project_id):
                if (
                    str(row.get("kind") or "") == "proxy"
                    and str(row.get("status") or "") != "deleted"
                ):
                    self.repo.asset_set_status(str(row.get("id") or ""), "deleted")
        except Exception as exc:  # noqa: BLE001
            self.logger.warning("代理资产记录清理失败（不影响下载）：%s", exc)

    def _fetch_bili_subtitles(
        self,
        project_id: str,
        aid: Any,
        cid: Any,
        mode: str = "human_then_ai",
        duration_ms: int = 0,
    ) -> dict[str, Any] | None:
        """下载复用 B 站逐句原始字幕：写库与 transcript.json/srt，保留 origin 与语言。"""
        try:
            aid_i, cid_i = int(aid), int(cid)
        except (TypeError, ValueError):
            return None
        prefer = list(getattr(self.cfg.collect, "prefer_subtitle_lang", None) or []) or [
            "zh-CN",
            "ai-zh",
        ]
        got = _S.bili_subs_core.fetch_raw_segments(
            self._gateway,
            aid_i,
            cid_i,
            prefer,
            mode=mode,
            duration_ms=int(duration_ms or 0),
        )
        if not got:
            return None
        segments = list(got.get("segments") or [])
        if not segments:
            return None
        origin = str(got.get("origin") or "bili_human")
        lang = str(got.get("lang") or "")
        self._store_subtitles(project_id, segments, origin=origin, language=lang)
        return {
            "origin": origin,
            "language": lang,
            "lang": lang,
            "lang_doc": str(got.get("lang_doc") or ""),
            "is_ai": bool(got.get("is_ai")),
            "segments": len(segments),
            "line_count": int(got.get("line_count") or len(segments)),
        }

    def _fetch_youtube_subtitles(
        self, project_id: str, url: str, allow_auto: bool = False
    ) -> dict[str, Any] | None:
        """下载 YouTube 字幕并写 transcript，供下载 worker 跳过 Whisper。

        这是下载链路的"可复用字幕"出口：只处理字幕，不碰已经下好的视频。
        返回摘要给 worker 记日志；没有合适字幕轨时返回 None。
        """
        client = self._youtube_client()
        info = client.probe(url)
        track = _S.youtube_core.select_track(
            info.tracks,
            original_language=info.language,
            allow_auto=bool(allow_auto),
        )
        if track is None:
            return None
        temp_dir = _S.Path(_S.tempfile.mkdtemp(prefix="wb-yt-dl-sub-"))
        try:
            subtitle_path = client.download_subtitle(url, track, temp_dir)
            segments = _S.youtube_core.parse_subtitle_file(subtitle_path)
        finally:
            _S.shutil.rmtree(temp_dir, ignore_errors=True)
        origin = "youtube_human" if not track.auto else "youtube_auto"
        self._store_subtitles(project_id, segments, origin=origin)
        return {
            "origin": origin,
            "language": track.language,
            "segments": len(segments),
        }

    def subtitle_reveal_export(self, path: str = "") -> dict[str, Any]:
        """打开字幕或烧录视频的导出目录（仅限已授权导出路径，不放宽 fs.reveal 白名单）。"""
        raw = str(path or "").strip()
        if not raw:
            raise _S.WBError("VALIDATION", "缺少导出路径")
        expanded = _S.os.path.expandvars(_S.os.path.expanduser(raw))
        if expanded.startswith("\\\\?\\") or expanded.startswith("\\\\.\\"):
            raise _S.WBError("VALIDATION", "路径不能是设备路径", raw)
        target = _S.os.path.abspath(expanded)
        if target.startswith("\\\\?\\") or target.startswith("\\\\.\\"):
            raise _S.WBError("VALIDATION", "路径不能是设备路径", raw)

        target_path = _S.Path(target)
        norm_target = _S.os.path.normcase(target)
        if target_path.is_file() or (not target_path.is_dir() and bool(target_path.suffix)):
            norm_dir = _S.os.path.normcase(str(target_path.parent))
        else:
            norm_dir = norm_target

        in_roots = any(_S.is_within(root, target) for root in self._allowed_roots())
        trusted = self._trusted_dirs()
        in_picked = (
            norm_target in trusted
            or norm_dir in trusted
            or any(_S.is_within(p, target) for p in trusted)
        )
        in_assets = False
        if not (in_roots or in_picked):
            with _S.DB_LOCK:
                row = self.conn.execute(
                    "SELECT 1 FROM wb_asset WHERE kind IN ('subtitle', 'export') AND path = ? LIMIT 1",
                    (target,),
                ).fetchone()
                if row is not None:
                    in_assets = True
                else:
                    rows = self.conn.execute(
                        "SELECT path FROM wb_asset WHERE kind IN ('subtitle', 'export')"
                    ).fetchall()
                    for asset_row in rows:
                        asset_raw = (
                            asset_row["path"] if isinstance(asset_row, dict) else asset_row[0]
                        )
                        if not asset_raw:
                            continue
                        asset_abs = _S.os.path.abspath(str(asset_raw))
                        asset_norm = _S.os.path.normcase(asset_abs)
                        asset_parent = _S.os.path.normcase(_S.os.path.dirname(asset_abs))
                        if (
                            norm_target == asset_norm
                            or norm_target == asset_parent
                            or norm_dir == asset_parent
                        ):
                            in_assets = True
                            break

        if not (in_roots or in_picked or in_assets):
            raise _S.WBError("VALIDATION", "只允许打开已授权的导出目录")

        if target_path.is_file():
            folder = target_path.parent
        elif target_path.is_dir():
            folder = target_path
        elif target_path.parent.is_dir():
            folder = target_path.parent
        else:
            raise _S.WBError("NOT_FOUND", "导出文件和所在目录都不在了", str(target_path))

        try:
            if _S.os.name == "nt":
                _S.os.startfile(str(folder))  # noqa: S606 - 本机 GUI 应用，路径已过授权校验
            else:  # pragma: no cover - 非目标平台
                opener = _S.shutil.which("open") or _S.shutil.which("xdg-open")
                if not opener:
                    raise _S.WBError("UNSUPPORTED", "这个系统没有可用的打开方式")
                _S.subprocess.Popen([opener, str(folder)])  # noqa: S603
        except OSError as exc:
            raise _S.WBError("PROCESS_FAILED", "无法打开资源管理器", str(exc)) from exc
        return {"path": str(folder)}
