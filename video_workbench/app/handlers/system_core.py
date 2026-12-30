"""WorkbenchService handler mixin: system_core."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S
from video_workbench.app.handlers.app_diagnostics import (
    _abs_is_within,
    _is_device_or_unc,
    _is_drive_root,
    _real_is_within,
)

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any


class SystemCoreMixin:
    def _data_dir(self) -> Path:
        """service 的数据目录：数据库文件所在目录（D15 §15.5 的 data_dir）。"""
        return _S.Path(self.cfg.db_path).parent

    def _recovery_file(self) -> Path:
        return _S.recovery_core.session_recovery_path(self._data_dir())

    def _encoder_name(self) -> str:
        """编码器探测结论的进程内缓存。

        底栏、代理构建、导出队列共用同一结论。`detect_encoder` 自己按 ffmpeg
        路径缓存，这里再存一层是为了让 service 的生命周期内不再走属性探测；
        没有 ffmpeg 时按软编算，绝不抛错（底栏是首屏的一部分）。

        取二进制用 `getattr` 而不是直接读属性：这是同一条「没有 ffmpeg」契约的
        另一半。不完整的包装（单测里的替身、只实现几个方法的外壳）根本没有
        `ffmpeg` 属性，读属性会抛 `AttributeError`，而它等价于「拿不到路径」——
        该走软编兜底，不该炸。也**不许**因此去补一个假路径让它跑真探测：那会在
        单测里起 ffmpeg 子进程，把确定性用例变成环境相关且慢。
        """
        if not self._active_encoder:
            binary = getattr(self._ffmpeg, "ffmpeg", "") or ""
            self._active_encoder = _S.detect_encoder(binary) if binary else _S.SOFTWARE_ENCODER
        return self._active_encoder

    def _software_encoder_name(self) -> str:
        """软编探测结论的进程内缓存（与 `_encoder_name` 分开一格）。

        `_encoder_name` 是「硬编优先」，本机有 nvenc 时它返回 `h264_nvenc`——拿它当
        软编兜底，等于把硬编名写进「已降级到软编」的命令里，跑起来必然失败。所以兜底名
        必须真探测：`detect_software_encoder` 按 `SOFTWARE_ENCODER_ORDER` 逐个试，
        纯 LGPL 构建上 libx264 不存在就落到 `h264_mf`/`libopenh264`/`mpeg4`。

        没有 ffmpeg 时按 `SOFTWARE_ENCODER` 算，绝不抛错——底栏与代理预检都在首屏路径上。
        取路径同样用 `getattr`，理由见 `_encoder_name`（不完整包装没有 `ffmpeg` 属性
        等价于「没有 ffmpeg」，不是错误）。
        """
        if not self._software_encoder:
            binary = getattr(self._ffmpeg, "ffmpeg", "") or ""
            self._software_encoder = _S.detect_software_encoder(binary) if binary else _S.SOFTWARE_ENCODER
        return self._software_encoder

    def _media_info(self, path: str) -> Any:
        """按 (mtime, size) 缓存的 ffprobe 结果；文件没变就不重复解码。"""
        stat = _S.os.stat(path)
        key = (int(stat.st_mtime_ns), int(stat.st_size))
        cached = self._media_cache.get(path)
        if cached is not None and cached[0] == key:
            return cached[1]
        info = _S.probe_file(path)
        self._media_cache[path] = (key, info)
        return info

    def system_hardware_summary(self) -> dict[str, Any]:
        """底栏硬件状态条：只读、幂等、不跑慢探测（D15 §15.5）。"""
        return _S.hardware_summary(
            self.cfg.media_root,
            encoder=self._encoder_name(),
            nvidia=_S.cached_nvidia(),
        )

    def media_proxy_status(self, project_id: str = "") -> dict[str, Any]:
        """代理状态六字段（MediaProxyStatus 逐字）。"""
        pid = str(project_id or "").strip()
        if not pid:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        payload = self._proxy.status(pid)
        if payload["status"] != "none":
            return payload
        # 状态表只活在内存里：重启后按「产物在不在」重新判成 ready。
        # 这一条只做只读探测，不广播、不写状态。
        source = self._source_file_or_empty(pid)
        if not source or not _S.Path(source).is_file():
            return payload
        try:
            info = self._media_info(source)
        except (_S.WBError, OSError):
            return payload
        dest = _S.proxy_core.proxy_output_path(self.cfg.cache_root, pid, source)
        if dest.is_file() and dest.stat().st_size > 0:
            payload = dict(payload)
            payload["status"] = "ready"
            payload["progress"] = 100
            payload["proxy_path"] = str(dest)
        payload["codec"] = str(getattr(info, "vcodec", "") or "")
        return payload

    def media_proxy_ensure(self, project_id: str = "", force: bool = False) -> dict[str, Any]:
        """提交后台代理任务；重复调用幂等（building/ready 返回既有 job_id）。"""
        pid = str(project_id or "").strip()
        if not pid:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        if self.repo.project_get(pid) is None:
            raise _S.WBError(
                "NOT_FOUND",
                "项目不存在",
                pid,
                msg_code="err.PROJECT_NOT_FOUND",
                msg_params={"project_id": pid},
            )
        current = self._proxy.status(pid)
        if current["status"] in {"queued", "building"}:
            return {"job_id": self._proxy.job_id(pid)}
        if current["status"] == "ready" and current.get("proxy_path"):
            if _S.Path(str(current["proxy_path"])).is_file():
                return {"job_id": self._proxy.job_id(pid)}
        source = self._source_file_or_empty(pid)
        if not source or not _S.Path(source).is_file():
            raise _S.WBError("CONFLICT", "这个项目还没有源视频，无法生成代理")
        info = self._media_info(source)
        codec = str(getattr(info, "vcodec", "") or "")
        dest = _S.proxy_core.proxy_output_path(self.cfg.cache_root, pid, source)
        if dest.is_file() and dest.stat().st_size > 0:
            self._proxy.mark_ready(pid, proxy_path=dest, codec=codec)
            return {"job_id": self._proxy.job_id(pid)}
        need, _reason = _S.proxy_core.needs_proxy(
            codec,
            _S.Path(source).suffix,
            pix_fmt=str(getattr(info, "pix_fmt", "") or ""),
            force_always=bool(force),
        )
        if not need:
            return {"job_id": ""}
        job = self.jobs.submit(
            "media.proxy",
            pid,
            {
                "project_id": pid,
                "source": source,
                "dest": str(dest),
                "codec": codec,
                "width": int(getattr(info, "width", 0) or 0),
                "height": int(getattr(info, "height", 0) or 0),
                "duration_ms": int(getattr(info, "duration_ms", 0) or 0),
            },
        )
        job_id = str(job.get("id") or "")
        self._proxy.mark_queued(
            pid,
            job_id=job_id,
            codec=codec,
            proxy_path=str(dest),
            source_path=source,
        )
        return {"job_id": job_id}

    def media_proxy_clear(self, project_id: str = "") -> dict[str, Any]:
        """清 `<cache_root>/proxies/` 下产物；绝不碰源文件。"""
        pid = str(project_id or "").strip()
        if not pid:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        return self._proxy.clear(pid)

    def workspace_recovery_get(self) -> dict[str, Any]:
        return _S.recovery_core.read_session_recovery(self._recovery_file())

    def workspace_recovery_save(
        self, dirty: bool = False, snapshot: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        _S.recovery_core.write_session_recovery(
            self._recovery_file(), dirty=bool(dirty), snapshot=snapshot
        )
        return {"saved": True}

    def workspace_recovery_clear(self) -> dict[str, Any]:
        _S.recovery_core.clear_session_recovery(self._recovery_file())
        return {"cleared": True}

    def export_queue_list(self) -> list[dict[str, Any]]:
        return self._export_queue.items()

    def _validate_export_queue_output(self, output_path: str, source_path: str = "") -> str:
        """校验导出队列目标文件路径：防设备/UNC、越界写盘、符号链接逃逸与覆盖源文件。"""
        raw = str(output_path or "").strip()
        if not raw:
            raise _S.WBError("VALIDATION", "输出路径不能为空")
        expanded = _S.os.path.expandvars(_S.os.path.expanduser(raw))
        if _is_device_or_unc(expanded):
            raise _S.WBError("VALIDATION", "输出路径不能是设备或网络共享路径", raw)
        if not _S.os.path.isabs(expanded):
            raise _S.WBError("VALIDATION", "输出路径要给绝对路径", raw)
        target_abs = _S.os.path.abspath(expanded)
        if _is_device_or_unc(target_abs) or _is_drive_root(target_abs):
            raise _S.WBError("VALIDATION", "输出路径不能是设备、网络共享或盘符根目录", raw)
        target_name = _S.Path(target_abs).name
        parent_abs = _S.os.path.dirname(target_abs)
        if not target_name or not parent_abs or parent_abs == target_abs:
            raise _S.WBError("VALIDATION", "输出路径缺少文件名", raw)

        roots = self._allowed_roots()
        trusted = self._trusted_dirs()
        allowed_bases: list[str] = []
        for base in [*roots, *trusted]:
            if not base:
                continue
            allowed_bases.append(base)
            try:
                allowed_bases.append(_S.os.path.realpath(base))
            except OSError:
                pass
        if not any(_abs_is_within(base, parent_abs) for base in allowed_bases):
            raise _S.WBError(
                "VALIDATION",
                "输出目录要在工作区内，或者用「选择输出目录」按钮选一次",
                parent_abs,
            )

        try:
            parent_real = _S.os.path.realpath(parent_abs)
            target_real = _S.os.path.realpath(target_abs)
        except OSError as exc:
            raise _S.WBError("VALIDATION", "输出路径无法解析", str(exc)) from exc
        if _is_device_or_unc(parent_real) or _is_device_or_unc(target_real) or _is_drive_root(target_real):
            raise _S.WBError("VALIDATION", "输出路径不能指向设备、网络共享或盘符根目录", raw)
        in_workspace = any(_real_is_within(root, parent_real) for root in roots) and any(
            _real_is_within(root, target_real) for root in roots
        )
        matched_trusted = next(
            (
                td
                for td in trusted
                if _real_is_within(td, parent_real) and _real_is_within(td, target_real)
            ),
            "",
        )
        if not (in_workspace or matched_trusted):
            raise _S.WBError(
                "VALIDATION",
                "输出目录要在工作区内，或者用「选择输出目录」按钮选一次",
                parent_real,
            )

        if _S.os.path.isdir(target_real):
            raise _S.WBError("VALIDATION", "输出路径指向了一个目录", target_real)
        if _S.os.path.isfile(parent_real):
            raise _S.WBError("VALIDATION", "输出目录指向的是一个文件，不是文件夹", parent_real)
        if _S.os.path.isdir(parent_real):
            if in_workspace or _S.os.path.normcase(parent_real) in {
                _S.os.path.normcase(_S.os.path.realpath(td)) for td in trusted if td
            }:
                self._resolve_manual_out_dir(parent_real)
            else:
                self._resolve_manual_out_dir(matched_trusted)
        else:
            probe = _S.Path(parent_real)
            while not probe.exists() and probe.parent != probe:
                probe = probe.parent
            if probe.is_file():
                raise _S.WBError("VALIDATION", "输出目录指向的是一个文件，不是文件夹", str(probe))
            if in_workspace and any(_real_is_within(root, str(probe)) for root in roots):
                self._resolve_manual_out_dir(str(probe))
            elif matched_trusted:
                self._resolve_manual_out_dir(matched_trusted)
            else:
                raise _S.WBError(
                    "VALIDATION",
                    "输出目录不存在，请先创建或重新选择信任目录",
                    parent_real,
                )

        src_raw = str(source_path or "").strip()
        if src_raw:
            src_expanded = _S.os.path.expandvars(_S.os.path.expanduser(src_raw))
            if _S.os.path.normcase(_S.os.path.realpath(src_expanded)) == _S.os.path.normcase(
                target_real
            ):
                raise _S.WBError("VALIDATION", "输出路径不能与源文件相同", target_real)
        return target_real

    def export_queue_enqueue(self, items: list[dict[str, Any]] | None = None) -> dict[str, Any]:
        """整批校验后入队；缺字段或非法路径整批拒绝，磁盘不足的条目单独落 failed。"""
        rows = list(items or [])
        if not rows:
            raise _S.WBError("VALIDATION", "入队清单为空")
        problems: list[str] = []
        validated_rows: list[tuple[dict[str, Any], str, dict[str, Any]]] = []
        for index, row in enumerate(rows, start=1):
            if not isinstance(row, dict):
                problems.append(f"第 {index} 条不是对象")
                continue
            missing = [key for key in ("project_id", "title", "output_path") if not str(row.get(key) or "").strip()]
            if missing:
                problems.extend(f"第 {index} 条缺少 {key}" for key in missing)
                continue
            raw_params = row.get("params")
            if raw_params is not None and not isinstance(raw_params, dict):
                problems.append(f"第 {index} 条 params 必须是对象")
                continue
            params = dict(raw_params or {})
            if "args" in params:
                problems.append(f"第 {index} 条不允许传入 args")
                continue
            try:
                safe_output = self._validate_export_queue_output(
                    str(row["output_path"]),
                    source_path=str(params.get("source") or ""),
                )
            except _S.WBError as exc:
                problems.append(f"第 {index} 条：{exc.message}")
                continue
            validated_rows.append((row, safe_output, params))
        if problems:
            raise _S.WBError("VALIDATION", "导出队列参数不合法", "；".join(problems))
        encoder = self._encoder_name()
        queued: list[str] = []
        for row, safe_output, params in validated_rows:
            duration_sec = float(row.get("duration_sec") or 0)
            bitrate_bps = row.get("bitrate_bps")
            estimated = _S.exporter.estimate_output_bytes(duration_sec, bitrate_bps)
            ok, free, _shortfall = _S.exporter.check_disk_headroom(safe_output, estimated)
            if not ok:
                diagnosis = _S.ffmpeg_errors_core.disk_full_diagnosis(
                    free, int(estimated * _S.exporter.DISK_HEADROOM_FACTOR)
                )
                self._export_queue.add(
                    project_id=str(row["project_id"]),
                    title=str(row["title"]),
                    output_path=safe_output,
                    estimated_bytes=estimated,
                    encoder=encoder,
                    status="failed",
                    error_code=diagnosis.code,
                    error_message=diagnosis.human_reason,
                    params=params,
                    duration_sec=duration_sec,
                    bitrate_bps=bitrate_bps,
                )
                continue
            added = self._export_queue.add(
                project_id=str(row["project_id"]),
                title=str(row["title"]),
                output_path=safe_output,
                estimated_bytes=estimated,
                encoder=encoder,
                params=params,
                duration_sec=duration_sec,
                bitrate_bps=bitrate_bps,
            )
            queued.append(str(added.get("id") or ""))
        if queued:
            self._export_queue.pump()
        return {"queued": queued}

    def export_queue_control(self, id: str = "", action: str = "") -> dict[str, Any]:
        name = str(action or "").strip()
        if name not in _S.exporter.QUEUE_ACTIONS:
            raise _S.WBError("VALIDATION", f"未知队列操作：{action}")
        before = self._export_queue.raw(str(id or "")) or {}
        was_running = str(before.get("status") or "") == "running"
        job_id = str(before.get("job_id") or "")
        try:
            self._export_queue.control(str(id or ""), name)
        except ValueError as exc:
            raise _S.WBError("VALIDATION", str(exc)) from exc
        if name == "cancel" and was_running and job_id:
            try:
                self.jobs.cancel(job_id)
            except Exception:  # noqa: BLE001 - 任务可能刚结束，队列取消已生效
                pass
        if name == "resume":
            self._export_queue.pump()
        return {"ok": True}

    def export_queue_retry_software(
        self, id: str = "", apply_all_pending: bool = False
    ) -> dict[str, Any]:
        retried = self._export_queue.retry_software(
            str(id or ""), apply_all_pending=bool(apply_all_pending)
        )
        if retried:
            self._export_queue.pump()
        return {"retried": retried}

    def export_queue_change_output(
        self, item_id: str = "", output_path: str = ""
    ) -> dict[str, Any]:
        """D15-amend-1：按原条目内部 params/duration/bitrate 重建一条新任务。"""
        target = str(output_path or "").strip()
        if not target:
            raise _S.WBError("VALIDATION", "输出路径不能为空")
        source = self._export_queue.raw(str(item_id or ""))
        if source is None:
            raise _S.WBError("NOT_FOUND", "导出队列条目不存在", str(item_id))
        params = dict(source.get("params") or {})
        if "args" in params:
            raise _S.WBError("VALIDATION", "导出队列条目不允许包含 args")
        safe_target = self._validate_export_queue_output(
            target, source_path=str(params.get("source") or "")
        )
        duration_sec = float(source.get("duration_sec") or 0.0)
        if duration_sec <= 0:
            start_ms = float(params.get("start_ms") or 0)
            end_ms = float(params.get("end_ms") or 0)
            if end_ms > start_ms:
                duration_sec = (end_ms - start_ms) / 1000.0
        bitrate_bps = source.get("bitrate_bps")
        estimated = _S.exporter.estimate_output_bytes(duration_sec, bitrate_bps)
        if estimated <= 0:
            estimated = int(source.get("estimated_bytes") or 0)
        ok, free, _shortfall = _S.exporter.check_disk_headroom(safe_target, estimated)
        if not ok:
            diagnosis = _S.ffmpeg_errors_core.disk_full_diagnosis(
                free, int(estimated * _S.exporter.DISK_HEADROOM_FACTOR)
            )
            raise _S.WBError("DISK_FULL", diagnosis.human_reason, safe_target, retryable=False)
        was_running = str(source.get("status") or "") == "running"
        changed = self._export_queue.change_output(str(item_id or ""), safe_target)
        if changed is None:
            raise _S.WBError("NOT_FOUND", "导出队列条目不存在", str(item_id))
        if not was_running:
            self._export_queue.pump()
        return {"id": str(changed.get("id") or "")}

    def _broadcast_export_queue(self, items: list[dict[str, Any]]) -> None:
        """D15 §15.2：任何状态变更后广播完整队列快照。"""
        self.events.emit_now("export.queue.updated", items)

    def _launch_export_item(self, item: dict[str, Any]) -> dict[str, Any]:
        """队列泵的 launch 口：把条目交给 JobManager 的 heavy 池。"""
        item_id = str(item.get("id") or "")
        raw = self._export_queue.raw(item_id) or {}
        payload = {
            "item_id": item_id,
            "project_id": str(item.get("project_id") or ""),
            "title": str(item.get("title") or ""),
            "output_path": str(item.get("output_path") or ""),
            "force_software": bool(item.get("force_software")),
            "params": dict(raw.get("params") or {}),
        }
        return self.jobs.submit("export.queue.item", payload["project_id"], payload)
