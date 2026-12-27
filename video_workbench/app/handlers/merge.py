"""WorkbenchService handler mixin: merge."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any


class MergeMixin:
    def merge_sources(self, project_id: str = "", query: str = "") -> dict[str, Any]:
        """可加进合并的来源：切片台的成片 + 素材库的源视频。

        本地文件不在这里列——那是系统选择框的事（`fs.pick` 拿到的路径直接进预检）。
        两个列表都带时长与体积，界面不用为了显示一行去逐个 probe。
        """
        needle = str(query or "").strip().lower()
        projects = self.repo.project_list(limit=500)
        if project_id:
            projects = [p for p in projects if p.get("id") == project_id]
        clips: list[dict[str, Any]] = []
        library: list[dict[str, Any]] = []
        for project in projects:
            title = str(project.get("title") or "")
            for asset in self.repo.asset_list(str(project.get("id"))):
                kind = str(asset.get("kind") or "")
                if kind not in ("export", "source"):
                    continue
                path = str(asset.get("path") or "")
                if not path:
                    continue
                name = _S.Path(path).name
                if needle and needle not in name.lower() and needle not in title.lower():
                    continue
                row = {
                    "path": path,
                    "name": name,
                    "project_id": project.get("id"),
                    "project_title": title,
                    "bytes": int(asset.get("bytes") or 0),
                    "duration_ms": int(asset.get("duration_ms") or 0),
                    "exists": _S.Path(path).is_file(),
                    "origin": "clip" if kind == "export" else "library",
                }
                (clips if kind == "export" else library).append(row)
        clips.sort(key=lambda r: (r["project_title"], r["name"]))
        library.sort(key=lambda r: (r["project_title"], r["name"]))
        return {"clips": clips, "library": library, "total": len(clips) + len(library)}

    def merge_preflight(
        self,
        paths: list[str] | None = None,
        width: int = 0,
        height: int = 0,
        fps: float = 0.0,
    ) -> dict[str, Any]:
        """预检 + 两种模式的估算 + 默认可写路径。

        探测失败的文件**留在表里带错误**，不踢掉：用户得看见是哪一条坏。
        """
        wanted = [str(p) for p in (paths or []) if str(p or "").strip()]
        if not wanted:
            raise _S.WBError("VALIDATION", "先往列表里加片段", msg_code="err.MERGE_LIST_EMPTY")
        result = _S.merger.preflight(self._ffmpeg, wanted, width=width, height=height, fps=fps)
        usable = [i for i in result["items"] if i.get("ok")]
        out_dir = _S.merger.default_output_dir(
            str(_S.Path(usable[0]["path"]).parent) if usable else "", self.cfg.media_root
        )
        return {
            **result,
            "estimate": {
                "quick": _S.merger.estimate(result, "quick"),
                "precise": _S.merger.estimate(result, "precise"),
            },
            "output": {
                "dir": str(out_dir),
                "name": _S.merger.output_name(usable),
            },
        }

    def merge_start(
        self,
        paths: list[str] | None = None,
        mode: str = "quick",
        out_dir: str = "",
        out_name: str = "",
        width: int = 0,
        height: int = 0,
        fps: float = 0.0,
    ) -> dict[str, Any]:
        """提交一次合并。

        **快速拼接在提交前就把关**：规格不一致直接 `CONFLICT` 并把差异写进 detail，
        不让一个注定失败的命令跑起来再失败——那会白占一次任务、还留下半成品。
        """
        wanted = [str(p) for p in (paths or []) if str(p or "").strip()]
        if not wanted:
            raise _S.WBError("VALIDATION", "先往列表里加片段", msg_code="err.MERGE_LIST_EMPTY")
        if mode not in ("auto", "quick", "precise"):
            raise _S.WBError("VALIDATION", "拼接模式只能是 auto / quick / precise")

        result = _S.merger.preflight(self._ffmpeg, wanted, width=width, height=height, fps=fps)
        usable = [i for i in result["items"] if i.get("ok")]
        # 预检里的"能不能快速拼接"只对 quick 是把关；precise 存在的意义就是兜住不一致，
        # auto 则先用 precise 规则拦住缺失/坏文件，再按 can_quick 自动选 quick 或 precise。
        # 缺失/坏文件在所有模式下都拦——绝不能静默丢段只合并可用子集。
        if mode == "auto":
            reason = _S.merger.block_reason(result, "precise")
            if len(usable) < 2 or reason:
                raise _S.WBError(
                    "CONFLICT",
                    reason or "至少要两个可用片段才能拼接",
                    _S.json.dumps(result.get("differences") or [], ensure_ascii=False),
                )
            resolved_mode = "quick" if result.get("can_quick") else "precise"
        else:
            reason = _S.merger.block_reason(result, "quick" if mode == "quick" else "precise")
            if len(usable) < 2 or reason:
                raise _S.WBError(
                    "CONFLICT",
                    reason or "至少要两个可用片段才能拼接",
                    _S.json.dumps(result.get("differences") or [], ensure_ascii=False),
                )
            resolved_mode = mode

        # 留空 = 走默认目录（第一个可用源文件父目录下的 `merge/`），自动建；
        # 非空 = 用户手选的目录，必须过 `_resolve_manual_out_dir` 的四条判据。
        # 默认目录也建出来：`ensure_free_space` 会往上找已存在祖先，但 ffmpeg 自己
        # 不会建父目录，不先建的话快速拼接会在收尾时才失败。
        if str(out_dir or "").strip():
            directory = self._resolve_manual_out_dir(out_dir)
        else:
            directory = _S.merger.default_output_dir(
                str(_S.Path(usable[0]["path"]).parent), self.cfg.media_root
            )
            try:
                directory.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                raise _S.WBError("IO", "输出目录建不出来", str(exc)) from exc
        suffix = "_quick" if resolved_mode == "quick" else "_precise"
        name = out_name.strip() or _S.merger.output_name(usable, suffix=suffix)
        if not name.lower().endswith(".mp4"):
            name = f"{name}.mp4"
        target = _S.unique_path(directory / _S.sanitize_name(name, max_len=120))

        estimate = _S.merger.estimate(result, resolved_mode)
        # 守卫在提交前：不足就直接拒，不留半成品。估不准是常态，宁可略高。
        # `OSError` 必须转成 `IO`：盘符不存在时 `shutil.disk_usage` 抛的是
        # `FileNotFoundError`，不接住就会经 RPC 变成 INTERNAL，用户看到"内部错误"
        # 却不知道该去改哪个路径。
        # 精确合并会先在 cache_root 下铺 N 个中间 .ts 再拼成 .mp4：同一块盘上
        # 中间文件和成片会短暂共存，所以按一块盘 2.5 倍算；跨盘时两块各自独立
        # 存放，每块 1.5 倍就够。anchor 就是盘符，路径不存在也能取到。
        estimated = int(estimate.get("size_bytes") or 0)
        same_volume = (
            _S.Path(str(directory)).resolve().anchor.casefold()
            == _S.Path(str(self.cfg.cache_root)).resolve().anchor.casefold()
        )
        try:
            _S.ensure_free_space(
                str(directory),
                int(estimated * (2.5 if same_volume else 1.5)) + 2 * 1024**3,
            )
        except OSError as exc:
            raise _S.WBError("IO", "输出目录不可写", str(exc)) from exc
        if not same_volume:
            try:
                _S.ensure_free_space(
                    str(self.cfg.cache_root),
                    int(estimated * 1.5) + 2 * 1024**3,
                )
            except OSError as exc:
                raise _S.WBError("IO", "缓存目录空间不足", str(exc)) from exc

        record = self.repo.merge_insert(
            items=[i.get("path") for i in usable],
            mode=resolved_mode,
            preflight={
                "differences": result.get("differences") or [],
                "target": result.get("target") or {},
                "total_ms": result.get("total_ms") or 0,
                "count": result.get("count") or 0,
            },
            project_id=None,
            status="running",
            output_path=str(target),
        )
        payload = {
            "merge_id": record.get("id"),
            "paths": [i.get("path") for i in usable],
            "items": [
                {
                    "path": i.get("path"),
                    "has_audio": bool(i.get("has_audio")),
                    "duration_ms": int(i.get("duration_ms") or 0),
                }
                for i in usable
            ],
            "dest": str(target),
            "expected_ms": int(result.get("total_ms") or 0),
            "target": result.get("target") or {},
            "mode": resolved_mode,
            "requested_mode": mode,
        }
        job = self.jobs.submit("merge.run", None, payload)
        return {
            "job": job,
            "merge_id": record.get("id"),
            "output": str(target),
            "name": target.name,
            "count": len(usable),
            "expected_ms": payload["expected_ms"],
            "estimate": estimate,
            "mode": resolved_mode,
            "requested_mode": mode,
        }

    def merge_list(self) -> dict[str, Any]:
        """合并历史（界面在 P4-04 用；先给验收一个能读的入口）。"""
        rows = self.repo.merge_list(limit=50)
        for row in rows:
            path = str(row.get("output_path") or "")
            row["exists"] = bool(path) and _S.Path(path).is_file()
            row["name"] = _S.Path(path).name if path else ""
            row["bytes"] = _S.Path(path).stat().st_size if row["exists"] else 0
        return {"items": rows, "total": len(rows)}

    def merge_reveal_output(self, merge_id: str = "") -> dict[str, Any]:
        """打开某次合并的成片所在目录。

        **只认 `merge_id`。** 授权来源是库里的 `wb_merge.output_path`，不是页面
        递上来的路径——`fs.reveal` 的白名单是故意收紧的（防止页面探测本机目录），
        这里不能为了一个"打开文件夹"就把它放开。

        快速拼接失败转精确时成片名会变（`_precise` 后缀），但
        `repo.merge_update` 同步更新了 `output_path`，所以这里读到的永远是
        最终那一个。
        """
        wanted = str(merge_id or "").strip()
        if not wanted:
            raise _S.WBError("VALIDATION", "要先有一次合并")
        row = self.repo.merge_get(wanted)
        if not row:
            raise _S.WBError("NOT_FOUND", "找不到这次合并记录", wanted)
        output = str(row.get("output_path") or "").strip()
        if not output:
            raise _S.WBError("NOT_FOUND", "这次合并没有记录成片路径", wanted)
        target = _S.Path(output)
        if target.is_file():
            folder = target.parent
        elif target.parent.is_dir():
            # 成片被用户挪走/删掉了：父目录还在就打开父目录，比报"找不到"有用
            folder = target.parent
        else:
            raise _S.WBError("NOT_FOUND", "成片和它所在的目录都不在了", str(target))
        try:
            if _S.os.name == "nt":
                _S.os.startfile(str(folder))  # noqa: S606 - 本机 GUI 应用，路径来自库
            else:  # pragma: no cover - 非目标平台
                opener = _S.shutil.which("open") or _S.shutil.which("xdg-open")
                if not opener:
                    raise _S.WBError("UNSUPPORTED", "这个系统没有可用的打开方式")
                _S.subprocess.Popen([opener, str(folder)])  # noqa: S603
        except OSError as exc:
            raise _S.WBError("PROCESS_FAILED", "无法打开资源管理器", str(exc)) from exc
        return {"path": str(folder)}

    def _merge_job(self, ctx: Any, payload: dict[str, Any]) -> dict[str, Any]:
        """合并本体：快速拼接优先，失败自动切精确重编码（只切一次），全程可取消。

        **为什么快速失败要自动切。** 预检判的是"规格一致"，但 `-c copy` 还会因为
        时间戳断层、moov 位置、非关键帧起点这些预检看不出来的原因失败。此时让用户
        自己发现、自己改模式、自己再点一次，纯属把技术细节甩给用户。切一次就够——
        精确也失败说明素材本身有问题，继续重试只是多等十分钟。
        """
        merge_id = str(payload.get("merge_id") or "")
        paths = [str(p) for p in (payload.get("paths") or [])]
        items = list(payload.get("items") or [])
        dest = _S.Path(str(payload.get("dest") or ""))
        expected = int(payload.get("expected_ms") or 0)
        segments = [int(i.get("duration_ms") or 0) for i in items] or [0] * len(paths)
        target_spec = payload.get("target") or {}
        requested = str(payload.get("mode") or "quick")

        tmp = _S.Path(str(self.cfg.cache_root)) / "tmp" / str(ctx.job_id)
        tmp.mkdir(parents=True, exist_ok=True)
        fallback_used = False
        note = ""

        def run_precise(out_path: Path) -> None:
            plan = _S.merger.precise_plan(
                items,
                width=int(target_spec.get("width") or 1920),
                height=int(target_spec.get("height") or 1080),
                fps=float(target_spec.get("fps") or 30.0),
                sample_rate=int(target_spec.get("sample_rate") or 48000),
                channels=int(target_spec.get("channels") or 2),
            )
            ctx.log(
                f"精确重编码：{plan['count']} 段 → {plan['width']}×{plan['height']} "
                f"· {plan['fps']:g}fps · {plan['sample_rate']}Hz"
            )

            def report(progress: dict[str, Any]) -> None:
                ctx.progress(
                    0.1 + 0.85 * float(progress.get("fraction") or 0),
                    _S.merger.progress_text(progress),
                )

            self._ffmpeg.merge_precise(
                inputs=paths,
                dest=out_path,
                plan=plan,
                segments_ms=segments,
                expected_ms=expected,
                encoder=self._encoder_name(),
                on_progress=report,
                should_cancel=ctx.should_cancel,
                # 中间 .ts 落到任务自己的 tmp 里（收尾由 _sweep_tmp 清）；
                # 把 Popen 交给 ctx，取消时才能杀掉正在跑的 ffmpeg。
                tmp_dir=tmp / "segs",
                on_proc=ctx.register_process,
            )

        try:
            if requested == "quick":
                listing = tmp / "concat.txt"
                # 快速拼接绝不写 `duration` 行：FLV 等录播源的容器头常见整秒截断
                # `onMetaData.duration`（比实际包短 0.25–1.0s），写进 concat 清单会
                # 强行前移下一段起点、把接缝压成 1-tick PTS 坍缩簇（见
                # docs/decisions-av-sync-and-merge-timestamps.md）。原样 `-c copy`
                # 交给 demuxer 按真实包时间戳推进即可。
                listing.write_text(_S.merger.concat_list_text(paths), encoding="utf-8")
                ctx.log(f"{len(paths)} 个片段，清单 {listing.name}")
                ctx.check_cancel()
                try:
                    ctx.progress(0.2, "拼接中")
                    self._ffmpeg.merge_copy(listing, dest, **ctx.guard_kwargs())
                except _S.WBError as exc:
                    if exc.code == "CANCELED":
                        raise
                    fallback_used = True
                    note = _S.merger.fallback_note()
                    ctx.log(f"{note}（原因：{exc.message}）")
                    # 失败那次的半成品先删掉，别和后面的成片混在一个目录里
                    try:
                        dest.unlink(missing_ok=True)
                    except OSError:
                        pass
                    dest = _S.unique_path(dest.with_name(f"{dest.stem}_precise{dest.suffix}"))
                    if merge_id:
                        self.repo.merge_update(
                            merge_id,
                            mode="precise",
                            fallback_used=1,
                            output_path=str(dest),
                        )
                    ctx.progress(0.1, note)
                    run_precise(dest)
            else:
                ctx.progress(0.05, "准备精确重编码")
                ctx.check_cancel()
                run_precise(dest)

            ctx.progress(0.95, "校验成片")
            info = self._ffmpeg.probe(dest)
        except _S.WBError as exc:
            if merge_id:
                status = "canceled" if exc.code == "CANCELED" else "failed"
                self.repo.merge_update(
                    merge_id,
                    status=status,
                    error="" if status == "canceled" else exc.message,
                    fallback_used=1 if fallback_used else 0,
                )
            raise
        finally:
            # 临时清单/中间文件不留：它们只对本次任务有用，留着只会占空间
            try:
                if tmp.is_dir():
                    for leftover in tmp.iterdir():
                        leftover.unlink(missing_ok=True)
                    tmp.rmdir()
            except OSError:
                pass

        actual = int(info.duration_ms or 0)
        delta = actual - expected
        mode_used = "precise" if (fallback_used or requested == "precise") else "quick"
        if merge_id:
            self.repo.merge_update(
                merge_id,
                status="succeeded",
                error="",
                mode=mode_used,
                output_path=str(dest),
            )
        self.events.emit_now("library.changed", {"reason": "merge"})
        ctx.progress(1.0, "完成")
        return {
            "merge_id": merge_id,
            "path": str(dest),
            "name": dest.name,
            "bytes": dest.stat().st_size if dest.is_file() else 0,
            "duration_ms": actual,
            "expected_ms": expected,
            "delta_ms": delta,
            "mode": mode_used,
            "requested_mode": requested,
            "fallback_used": fallback_used,
            "note": note,
            "count": len(paths),
            "target": target_spec,
        }
