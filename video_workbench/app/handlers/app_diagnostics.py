"""WorkbenchService handler mixin: app_diagnostics."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any


class AppDiagnosticsMixin:
    def _sweep_tmp(self) -> list[str]:
        """开机清 `cache_root/tmp`：里面只有"某次任务自己建的临时目录"。

        `JobManager.__init__` 已经把上次没结束的任务标成失败，所以这些目录在没有
        对应运行中任务的情况下一定是垃圾。崩过一次之后不清理，磁盘上会攒下一堆
        `job_xxx` 空目录，用户翻缓存目录时只会以为程序在乱写东西。
        """
        root = _S.Path(str(self.cfg.cache_root)) / "tmp"
        removed: list[str] = []
        if not root.is_dir():
            return removed
        for entry in root.iterdir():
            try:
                if entry.is_dir():
                    for child in entry.rglob("*"):
                        if child.is_file():
                            child.unlink()
                    for child in sorted(entry.rglob("*"), reverse=True):
                        if child.is_dir():
                            child.rmdir()
                    entry.rmdir()
                else:
                    entry.unlink()
                removed.append(entry.name)
            except OSError:
                continue
        return removed

    def _allowed_roots(self) -> list[str]:
        roots = [
            self.cfg.media_root,
            self.cfg.cache_root,
            self.cfg.models_root,
            _S.os.path.dirname(self.cfg.db_path),
            # 日志目录：界面上「打开日志目录」要做 fs.reveal，不在白名单里会被拒
            self.logs["dir"],
        ]
        if self.cfg.source_path:
            roots.append(_S.os.path.dirname(self.cfg.source_path))
        if self.cfg.export_dir:
            roots.append(_S.os.path.abspath(self.cfg.export_dir))
        return [_S.os.path.abspath(r) for r in roots if r]

    def _remember_picked_dir(self, path: str | None) -> None:
        """记下用户从系统对话框亲手选的目录（最多留 32 个），并落盘到 workbench.json。

        **为什么要有这份名单。** 输出目录可以落在工作区外（用户的素材盘），
        但 `merge_start` 不能因此接受页面递来的任意字符串——那就成了一个
        「往任意目录写文件」的原语。判据是「这个人真的在系统对话框里点过它」，
        而对话框是桌面层弹的，只有服务端这边记得住。

        落盘只发生在这里（对话框 / `sidecar.register_picked_dir` 两个入口），
        页面经 `app.settings.put` / `app.desktop_prefs.put` 写不进 `picked_dirs`。
        落盘失败只记日志：这次选择在进程内照样生效。
        """
        target = _S.picked_dirs_mod.normalize(path)
        if not target:
            return
        _S.picked_dirs_mod.push(self._picked_dirs, target)
        cfg = getattr(self, "cfg", None)
        if cfg is None or not cfg.source_path:
            return
        saved = list(cfg.picked_dirs)
        _S.picked_dirs_mod.push(saved, target)
        cfg.picked_dirs = saved
        try:
            cfg.save()
        except Exception as exc:  # noqa: BLE001 - 落盘失败不该拦住用户这次选择
            self.logger.warning("已选输出目录写入配置失败：%s", exc)

    def _trust_persisted_out_dir(self, out_dir: str | None) -> bool:
        """把库里已落盘任务的 `out_dir` 重新登记为可信（进独立内存集合，不挤占 A 层 32 槽）。

        续跑 / 重启恢复 / 重试走的是「早先已校验过」的路径，不是页面新递来的字符串；
        进名单前仍要过三条判据：绝对、非设备路径、此刻确实存在的目录。
        """
        target = _S.picked_dirs_mod.usable_dir(out_dir)
        if not target:
            return False
        self._trusted_persisted_dirs.add(target)
        return True

    def _trusted_dirs(self) -> set[str]:
        """合并 A 层系统对话框目录与 B 层库内历史任务目录，供各导出边界统一查询。"""
        trusted = getattr(self, "_trusted_persisted_dirs", None)
        return set(self._picked_dirs) | (set(trusted) if trusted else set())

    def _trust_persisted_payload(self, *payloads: Any) -> None:
        """对任务 payload / 复核上下文里的 `out_dir`（含 `state.out_dir`）逐个登记可信。"""
        for out_dir in _S.picked_dirs_mod.out_dirs_of(*payloads):
            self._trust_persisted_out_dir(out_dir)

    def _resolve_manual_out_dir(self, out_dir: str) -> Path:
        """校验用户手选/手填的输出目录，返回规范化后的 Path。

        四条判据缺一不可：绝对路径、不是设备命名空间伪路径、是已存在的目录、
        在工作区内或本次进程里被对话框选过。失败一律 `VALIDATION`——这是用户
        能自己改的错，不该报成内部错误。
        """
        from video_workbench.infra.files import is_within

        raw = str(out_dir or "").strip()
        expanded = _S.os.path.expandvars(_S.os.path.expanduser(raw))
        if not _S.os.path.isabs(expanded):
            raise _S.WBError("VALIDATION", "输出目录要给绝对路径", raw)
        if expanded.startswith("\\\\?\\") or expanded.startswith("\\\\.\\"):
            raise _S.WBError("VALIDATION", "输出目录不能是设备路径", raw)
        target = _S.os.path.abspath(expanded)
        if _S.os.path.isfile(target):
            raise _S.WBError("VALIDATION", "输出目录指向的是一个文件，不是文件夹", target)
        if not _S.os.path.isdir(target):
            raise _S.WBError("VALIDATION", "输出目录不存在，先在资源管理器里建好", target)
        in_roots = any(is_within(root, target) for root in self._allowed_roots())
        picked = _S.os.path.normcase(target) in self._trusted_dirs()
        if not (in_roots or picked):
            raise _S.WBError(
                "VALIDATION",
                "输出目录要在工作区内，或者用「选择输出目录」按钮选一次",
                target,
            )
        return _S.Path(target)

    def _resolve_export_out_dir(self, out_dir: str = "") -> tuple[Path, bool]:
        """解析字幕/视频导出目录，返回 ``(目标目录 Path, 是否为自定义目录 bool)``。"""
        if str(out_dir or "").strip():
            return self._resolve_manual_out_dir(out_dir), True

        raw_cfg_dir = str(getattr(self.cfg.storage, "export_dir", "") or "").strip()
        cfg_dir = str(self.cfg.export_dir or "").strip()
        if raw_cfg_dir or cfg_dir:
            raw_val = cfg_dir or raw_cfg_dir
            expanded = _S.os.path.expandvars(_S.os.path.expanduser(raw_val))
            if (
                not expanded
                or not _S.os.path.isabs(expanded)
                or expanded.startswith("\\\\?\\")
                or expanded.startswith("\\\\.\\")
            ):
                raise _S.WBError("VALIDATION", "默认导出目录路径不合法", raw_val)
            target = _S.os.path.abspath(expanded)
            if target.startswith("\\\\?\\") or target.startswith("\\\\.\\"):
                raise _S.WBError("VALIDATION", "默认导出目录不能是设备路径", raw_val)
            if _S.os.path.isfile(target):
                raise _S.WBError("VALIDATION", "默认导出目录指向的是一个文件，不是文件夹", target)
            if not _S.os.path.isdir(target):
                raise _S.WBError("VALIDATION", "默认导出目录不存在，请先创建或在设置中修改", target)
            return _S.Path(target), True

        return _S.Path("export"), False

    def fs_reveal(self, path: str) -> dict[str, Any]:
        """在资源管理器里定位一个文件。

        **只允许已存在的、落在已知根目录内的路径。** 这个接口的参数来自页面，
        不加约束的话它就是一个"打开任意路径"的原语——虽然只是打开，
        但足以用来探测本机目录结构。
        """
        from video_workbench.infra.files import is_within

        target = _S.os.path.abspath(_S.os.path.expandvars(_S.os.path.expanduser(str(path))))
        if not any(is_within(root, target) for root in self._allowed_roots()):
            raise _S.WBError("VALIDATION", "只允许打开工作区内的路径")
        if not _S.os.path.exists(target):
            raise _S.WBError("NOT_FOUND", "路径不存在", target)
        try:
            if _S.os.name == "nt":
                # /select 会打开父目录并选中该文件，比单纯 open 更符合"定位到"的意图
                _S.os.startfile(  # noqa: S606 - 本机 GUI 应用，非不可信输入
                    _S.os.path.dirname(target) if _S.os.path.isfile(target) else target
                )
            else:  # pragma: no cover - 非目标平台
                _S.shutil.which("open") or _S.shutil.which("xdg-open")
        except OSError as exc:
            raise _S.WBError("PROCESS_FAILED", "无法打开资源管理器", str(exc)) from exc
        return {"path": target}

    def _diagnostics_sections(self) -> list[tuple[str, str]]:
        """诊断包的正文分段。全部纯文本，方便人直接读，不依赖任何工具。"""
        deps = {
            "ffmpeg": self._ffmpeg.ffmpeg or "(未找到)",
            "ffprobe": self._ffmpeg.ffprobe or "(未找到)",
            "yt_dlp": "已装" if _S.find_spec("yt_dlp") is not None else "未装",
            "asr_runtime": "已装" if self._runtime_status().get("ready") else "未装",
        }
        db_info = {
            "path": self.cfg.db_path,
            "exists": _S.os.path.isfile(self.cfg.db_path),
            "schema_version": _S.schema_version(self.conn),
        }
        errors = chr(10).join(f"{code}: {text}" for code, text in sorted(_S.ERROR_CODES.items()))
        counts = {
            "projects": self.repo.project_count()
            if hasattr(self.repo, "project_count")
            else "(未统计)",
        }
        return [
            ("环境", chr(10).join(_S.log_mod.environment_lines())),
            (
                "应用",
                chr(10).join(
                    [
                        f"name: {_S.APP_NAME}",
                        f"version: {_S.__version__}",
                        f"skin: {self.cfg.ui.skin}",
                        f"language: {self.cfg.app.language}",
                        f"media_server: {self.cfg.app.media_server}",
                        f"config: {self.cfg.source_path or '(默认)'}",
                        f"uptime_seconds: {round(_S.time.time() - self.started_at, 1)}",
                    ]
                ),
            ),
            ("依赖", chr(10).join(f"{key}: {value}" for key, value in deps.items())),
            (
                "数据库",
                chr(10).join(f"{key}: {value}" for key, value in db_info.items()),
            ),
            (
                "目录",
                chr(10).join(
                    [
                        f"media: {self.cfg.media_root}",
                        f"cache: {self.cfg.cache_root}",
                        f"models: {self.cfg.models_root}",
                        f"logs: {self.logs['dir']}",
                    ]
                ),
            ),
            ("错误码表", errors),
            ("统计", chr(10).join(f"{key}: {value}" for key, value in counts.items())),
            (
                "启动恢复",
                _S.json.dumps(getattr(self, "recovery", {}), ensure_ascii=False, indent=2),
            ),
        ]

    def app_onboard(self, runtime: str = "") -> dict[str, Any]:
        """五件事体检 + 是不是第一次来。

        纯只读：不改配置、不下载、不发请求（登录态读的是本地 key 文件）。

        ``runtime`` 由窗口外壳传（``"electron"`` / ``""``）。Electron 壳自带浏览器
        内核，WebView2 那项不算阻塞——透传给 ``onboard_core.report``，判定只有一份。
        """
        report = _S.onboard_core.report(
            cfg=self.cfg,
            gateway=self._gateway,
            command_line=_S.Path(getattr(__import__("sys"), "executable", "")).name or "python",
            runtime=str(runtime or ""),
        )
        report["first_run"] = not bool(self.cfg.ui.onboarded)
        return report

    def app_onboard_done(self, skipped: bool = False) -> dict[str, Any]:
        """记下"看过了"。跳过一次也算看过——否则每次启动都弹窗，属于骚扰。"""
        self.cfg.apply({"ui": {"onboarded": True}})
        self.cfg.save()
        return {"onboarded": True, "skipped": bool(skipped)}

    def app_demo_import(self, language: str = "") -> dict[str, Any]:
        """把内置示例素材导入素材库，返回那个项目的 id（首次启动向导用）。

        为什么要有它：干净机器上「导入 → 转录 → 总结 → 导出」这条闭环没有输入，
        用户第一步就得自己找一个视频。这一段 15–20 秒带语音的短片让向导能在
        三分钟里把闭环走完一次。

        **``language`` 缺省读界面语言。** 英文界面配的是英文语音素材，因为那条路的
        默认引擎是 Parakeet（只支持英文与欧洲语言，D7.5 第 2 条）——拿中文语音喂它
        转出乱码，用户第一次见到这个产品就学到"它不准"。显式传参只是给测试与
        「临时切一下语言试试」留的口子；``language=""`` 时读 ``cfg.app.language``，
        所以零参调用点的行为与加参数之前一致（中文界面仍然拿原版素材）。

        **不另写导入器**：拷一份到 ``media_root/demo/`` 之后原路交给
        ``core.importer.import_videos``（与 ``import.local`` 同一个 owner）。库记录里
        记的必须是用户自己那棵树下的那份——安装目录里的原件会被卸载/升级带走。

        素材不在就报 ``skipped_reason``，**不抛**：示例素材是加分项，不是可用前提，
        不能因为打包漏了一个文件就让向导整页报错。
        """
        want = str(language or "").strip() or str(getattr(self.cfg.app, "language", "") or "")
        asset = _S.onboard_core.demo_path(want)
        payload: dict[str, Any] = {
            "project_id": "",
            "name": "",
            "path": str(asset),
            "imported": 0,
            "skipped_reason": "",
            # 实际用的那份素材的语种（``zh`` / ``en``）。英文版不在包里时这里会是
            # ``zh``，界面能据此说清"本该是英文那份，但包里没有"。
            "language": "en" if _S.onboard_core.wants_english(want) else "zh",
        }
        try:
            present = asset.is_file() and asset.stat().st_size > 0
        except OSError:
            present = False
        if not present and payload["language"] == "en":
            # 英文版缺失就平滑回退到原版：少一个 mp4 不该让英文界面的演示整块消失。
            asset = _S.onboard_core.demo_path("")
            payload["path"] = str(asset)
            payload["language"] = "zh"
            try:
                present = asset.is_file() and asset.stat().st_size > 0
            except OSError:
                present = False
        if not present:
            payload["skipped_reason"] = f"内置示例素材不在：{asset}"
            return payload
        stage = _S.Path(str(self.cfg.media_root)) / "demo"
        target = stage / asset.name
        try:
            stage.mkdir(parents=True, exist_ok=True)
            if not target.is_file() or target.stat().st_size != asset.stat().st_size:
                _S.shutil.copy2(asset, target)
        except OSError as exc:
            payload["skipped_reason"] = f"示例素材拷贝失败：{exc}"
            return payload
        try:
            out = _S.import_videos(
                [str(target)],
                media_root=self.cfg.media_root,
                repo=self.repo,
                prober=self._probe,
                thumbs=self._thumb,
                make_thumbs=True,
                recursive=False,
            )
        except _S.WBError as exc:
            payload["skipped_reason"] = exc.message
            return payload
        imported = out.get("imported") or []
        skipped = out.get("skipped") or []
        failed = out.get("failed") or []
        row = (imported or skipped or failed or [{}])[0]
        path = str(row.get("path") or target)
        payload["project_id"] = str(row.get("project_id") or "")
        payload["path"] = path
        payload["name"] = _S.Path(path).stem
        payload["imported"] = len(imported)
        if not imported:
            payload["skipped_reason"] = str(
                row.get("reason") or row.get("message") or "没有导入任何文件"
            )
        return payload

    def app_migration_notice(self) -> dict[str, Any]:
        """搬家提示已随旧配置层退场：保留 RPC 只为旧前端兼容，恒返回空态。"""
        return {"notice": None, "dismissed": False}

    def app_migration_notice_dismiss(self) -> dict[str, Any]:
        """没有提示可确认，也不写配置；保留 RPC 只为旧前端兼容。"""
        return {"notice": None, "dismissed": True}

    def app_diagnostics(self, path: str = "", log_lines: int = 400) -> dict[str, Any]:
        """导出一个诊断 zip：环境 + 脱敏配置 + 最近日志。

        不联网、不上传：包落在本地，用户自己去发。
        """
        target = str(path or "").strip()
        if target:
            resolved = _S.Path(_S.os.path.abspath(_S.os.path.expanduser(target)))
            inside = any(_S.is_within(root, str(resolved)) for root in self._allowed_roots())
            if not inside:
                raise _S.WBError("VALIDATION", "诊断包只能写到媒体/缓存/日志目录里", str(resolved))
            if resolved.suffix.lower() != ".zip":
                resolved = resolved.with_suffix(".zip")
        else:
            folder = _S.Path(self.cfg.media_root) / "diagnostics"
            folder.mkdir(parents=True, exist_ok=True)
            stamp = _S.db_now_iso().replace(":", "").replace("-", "")[:15]
            resolved = _S.Path(_S.unique_path(str(folder / f"diagnostics-{stamp}.zip")))
        try:
            bundle = _S.log_mod.write_bundle(
                resolved,
                title=f"{_S.APP_NAME} 诊断包",
                sections=self._diagnostics_sections(),
                config_yaml=_S.render_config_text(self.cfg),
                log_file=self.logs["file"],
                log_lines=max(20, min(5000, int(log_lines or 400))),
            )
        except OSError as exc:
            raise _S.WBError("IO", "诊断包写不出去（目录可能没权限或满了）", str(exc)) from exc
        self.logger.info("诊断包已导出 %s（%s 字节）", bundle["path"], bundle["bytes"])
        return bundle

    def app_log_tail(self, lines: int = 200) -> dict[str, Any]:
        """最近若干行日志（已脱敏）。界面的"复制日志"用它。"""
        limit = max(1, min(2000, int(lines or 200)))
        rows = _S.log_mod.tail_lines(self.logs["file"], limit)
        text = _S.log_mod.redact(chr(10).join(rows))
        return {
            "file": self.logs["file"],
            "dir": self.logs["dir"],
            "lines": len(rows),
            "text": text,
            "files": _S.log_mod.list_logs(self.logs["dir"]),
        }

    def open_url(self, url: str) -> dict[str, Any]:
        """用系统浏览器打开一个链接（发布记录里的「打开视频」）。

        只放 http/https：这个接口的参数来自页面，放开 `file:` 之类就等于
        给了一个"打开本机任意东西"的原语。
        """
        from urllib.parse import urlparse

        target = str(url or "").strip()
        parsed = urlparse(target)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise _S.WBError("VALIDATION", "只允许打开 http/https 链接")
        try:
            if _S.os.name == "nt":
                _S.os.startfile(target)  # noqa: S606 - 用户点出来的链接
            else:  # pragma: no cover - 非目标平台
                opener = _S.shutil.which("open") or _S.shutil.which("xdg-open")
                if not opener:
                    raise _S.WBError("UNSUPPORTED", "这个系统没有可用的打开方式")
                _S.subprocess.Popen([opener, target])  # noqa: S603
        except OSError as exc:
            raise _S.WBError("PROCESS_FAILED", "打不开这个链接", str(exc)) from exc
        return {"url": target}

    def fs_media(self) -> dict[str, Any]:
        """媒体根目录。页面要知道"打开媒体目录"开的是哪儿，而不是自己拼。"""
        return {
            "path": self.cfg.media_root,
            "exists": _S.os.path.isdir(self.cfg.media_root),
        }

    def fs_pick(self, kind: str = "dir") -> dict[str, Any]:
        """打开系统选择框。桌面层注入的 ``picker`` 才有实现。

        选文件夹时顺手记一笔（见 `_remember_picked_dir`）：`merge.start` 之后
        才敢接受这个目录当输出位置。选文件不记——那是素材，不是写盘目标。
        """
        if self.picker is None:
            raise _S.WBError("UNSUPPORTED", "当前运行方式不支持系统对话框")
        normalized = str(kind or "").strip().lower() or "dir"
        picked = self.picker(normalized)
        if normalized == "dir":
            self._remember_picked_dir(picked)
        return {"path": picked}
