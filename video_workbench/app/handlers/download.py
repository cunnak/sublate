"""WorkbenchService handler mixin: download."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext
    import os


class DownloadMixin:
    @staticmethod
    def _probe(path: str | os.PathLike[str]) -> Any:
        return _S.probe_file(path)

    @staticmethod
    def _thumb(video: str | os.PathLike[str], root: str) -> Any:
        """下载完抽一帧当封面。ffmpeg 不在就返回 None，绝不抛到下载链上。"""
        return _S.make_thumbnail(video, root)

    def download_resolve(self, url: str) -> dict[str, Any]:
        """解析链接，但**不建任务**：先让用户看清要下多少集再决定。"""
        if not str(url or "").strip():
            raise _S.WBError(
                "VALIDATION",
                "请先粘贴视频链接（B站或 YouTube）",
                msg_code="err.DOWNLOAD_URL_REQUIRED",
            )
        self._bind_youtube_client()
        return self._resolver.resolve(str(url).strip()).to_payload()

    def _bind_youtube_client(self) -> None:
        """每次解析前把当前配置里的 YouTube cookies/proxy 注入 Resolver。

        设置页改完立即生效，不需要重启；B 站那条路完全不受影响。
        """
        self._resolver.youtube_client = _S.youtube_core.YouTubeClient(
            cookies_file=str(self.cfg.download.youtube_cookies_file or ""),
            proxy=str(self.cfg.download.proxy or ""),
            yt_dlp_path=str(self.cfg.download.yt_dlp_path or ""),
        )

    def download_start(
        self,
        url: str = "",
        quality: str = "1080P",
        items: list[dict[str, Any]] | None = None,
        up_name: str = "",
        collection_title: str = "",
        backend: str = "",
        mode_id: str = "",
        steps: list[dict[str, Any]] | None = None,
        out_dir: str = "",
        use_auto_subtitle: bool = False,
    ) -> dict[str, Any]:
        """建一个批量下载任务。单集也走批量——只有一条代码路径才不会被漏测。"""
        quality = _S.normalize_quality(quality)
        if quality not in _S.QUALITY_VALUES:
            quality = "1080P"
        backend = str(backend or "").strip().lower()
        if backend and backend not in _S.BACKENDS:
            raise _S.WBError(
                "VALIDATION",
                "下载后端只能是 ytdlp 或 bbdown",
                backend,
                msg_code="err.DOWNLOAD_BACKEND_INVALID",
            )
        resolved_out_dir = (
            str(self._resolve_manual_out_dir(out_dir)) if str(out_dir or "").strip() else ""
        )
        rows = [dict(i) for i in (items or []) if isinstance(i, dict)]
        if items is not None and len(rows) != len(items):
            raise _S.WBError("VALIDATION", "下载条目格式不合法")
        for row in rows:
            for url_key in ("source_url", "url"):
                raw_item_url = row.get(url_key)
                if raw_item_url not in (None, ""):
                    if not isinstance(raw_item_url, str):
                        raise _S.WBError("VALIDATION", f"下载条目 {url_key} 必须是字符串")
                    row[url_key] = _S.downloader_mod.validate_download_url(raw_item_url)
        title = ""
        page_count = len(rows)
        if not rows:
            self._bind_youtube_client()
            res = self._resolver.resolve(str(url or "").strip())
            rows = [it.to_payload() for it in res.items]
            title = res.title
            up_name = up_name or res.up_name
            collection_title = collection_title or res.collection_title
            page_count = max(1, len(res.items))
        if not rows:
            raise _S.WBError(
                "BILI_ERROR", "这个链接里没有可下载的视频", msg_code="err.DOWNLOAD_NO_ITEMS"
            )
        # 父任务必须在子任务之前落库并推 job.created：反过来的话「全部」视图
        # 会先画出那张孤立的下载体卡片，几百毫秒后才被折叠栏吞掉——用户看到的是闪一下。
        # 只有调用方**明确**要跑处理模式时才解析步骤：不带 steps/mode_id 的下载
        # 是纯下载，不该因为"当前有个激活模式"就凭空多出一条流水线。
        items = (
            self.pipelines.resolve_steps(steps, mode_id)
            if steps or str(mode_id or "").strip()
            else []
        )
        run = None
        if items:
            run = self.pipelines.create_pipeline(
                mode_id=mode_id,
                source_kind="download",
                title=title or collection_title or "下载后处理",
                collection_title=collection_title,
                out_dir=resolved_out_dir,
                steps=items,
            )
        pipeline_id = run.pipeline_id if run is not None else ""
        with self.jobs.bind_pipeline(pipeline_id):
            job = self.jobs.submit(
                _S.BATCH_TYPE,
                None,
                {
                    "items": rows,
                    "quality": quality,
                    "up_name": up_name,
                    "collection_title": collection_title,
                    "page_count": page_count,
                    "title": title,
                    "backend": backend,
                    "use_auto_subtitle": bool(use_auto_subtitle),
                },
            )
        out: dict[str, Any] = {
            "job": job,
            "count": len(rows),
            "title": title or str(rows[0].get("title") or ""),
        }
        if run is not None:
            # 下载产物要等任务成功才存在，所以这里只是派一条线程盯它。
            out["pipeline"] = self.pipelines.start_for_download(
                job["id"],
                steps=items,
                mode_id=mode_id,
                out_dir=resolved_out_dir,
                pipeline_id=pipeline_id,
                title=title or collection_title or "下载后处理",
                collection_title=collection_title,
            )
        return out

    def download_backends(self) -> dict[str, Any]:
        """两个下载后端的状态（P1-08：设置页要显示 BBDown 有没有）。

        探测只回答"能不能找到"，不真起进程——设置页每切一次分区都调它，
        起子进程太贵。真跑的时候找不到会抛 ``DEPENDENCY_MISSING``。
        """
        cfg = self.cfg.download
        data_dir = self._data_dir()
        bbdown = _S.downloader_mod.bbdown_info(cfg.bbdown_path, managed_dir=data_dir)
        return {
            "default": str(cfg.backend or "ytdlp"),
            "ytdlp": _S.downloader_mod.ytdlp_info(cfg.yt_dlp_path),
            "bbdown": bbdown,
            "bbdown_managed": _S.bbdown_installer_mod.managed_info(data_dir),
        }

    def download_bbdown_install(self, force: bool = False) -> dict[str, Any]:
        """后台一键下载安装官方托管 BBDown（D7）。不阻塞 RPC，进度走 job 事件。

        连点/重入时若已有 queued 或 running 的同类型任务，直接复用而不重复入队。
        """
        for row in self.jobs.list(limit=100):
            if row.get("type") == "bbdown.install" and str(row.get("status")) in (
                "queued",
                "running",
            ):
                job_id = str(row.get("id") or "")
                if job_id:
                    return {"job": row, "job_id": job_id}
        job = self.jobs.submit("bbdown.install", None, {"force": bool(force)})
        return {"job": job, "job_id": job["id"]}

    def _bbdown_install_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """在后台任务里执行 BBDown 下载安装，代理取 ``download.proxy``。"""
        ctx.check_cancel()
        proxy = str(getattr(self.cfg.download, "proxy", "") or "")

        def progress(*args: Any) -> None:
            ratio = float(args[0]) if args else 0.5
            stage = str(args[1]) if len(args) > 1 and args[1] else "下载安装 BBDown"
            ctx.progress(max(0.0, min(1.0, ratio)), stage=stage)

        result = _S.bbdown_installer_mod.install_bbdown(
            self._data_dir(),
            proxy=proxy,
            force=bool(payload.get("force")),
            progress=progress,
            cancel=ctx.should_cancel,
        )
        ctx.progress(1.0, stage="BBDown 已就绪")
        self.events.emit_now(
            "download.backends.changed",
            {
                "found": True,
                "version": str(result.get("version") or ""),
                "path": str(result.get("path") or ""),
            },
        )
        return dict(result)

    def download_retry_failed(self, id: str, backend: str = "") -> dict[str, Any]:
        """只重跑失败项。失败项从父任务的 result 里捞，不重下已经成功的。

        ``backend="bbdown"`` 是 P1-08 的兜底入口：用户在失败项上点一下才走 BBDown，
        这里**不会**因为"yt-dlp 失败了"就自动换后端。
        """
        backend = str(backend or "").strip().lower()
        if backend and backend not in _S.BACKENDS:
            raise _S.WBError(
                "VALIDATION",
                "下载后端只能是 ytdlp 或 bbdown",
                backend,
                msg_code="err.DOWNLOAD_BACKEND_INVALID",
            )
        job = self.jobs.get(id)
        result = job.get("result") or {}
        if isinstance(result, str):
            try:
                result = _S.json.loads(result)
            except ValueError:
                result = {}
        todo = _S.failed_items(result if isinstance(result, dict) else {})
        if not todo:
            raise _S.WBError("CONFLICT", "这个任务没有失败项")
        for row in todo:
            raw_item_url = row.get("source_url")
            if raw_item_url not in (None, ""):
                if not isinstance(raw_item_url, str):
                    raise _S.WBError("VALIDATION", "下载条目 source_url 必须是字符串")
                row["source_url"] = _S.downloader_mod.validate_download_url(raw_item_url)
        payload = job.get("payload") or {}
        if isinstance(payload, str):
            try:
                payload = _S.json.loads(payload)
            except ValueError:
                payload = {}
        # D3：原下载批次若挂在处理模式流水线上，重试成功后接着原模式跑。
        old_pipeline_id = str(payload.get("pipeline_id") or "").strip()
        old_pipeline_payload: dict[str, Any] = {}
        if old_pipeline_id:
            try:
                old_pipeline = self.jobs.get(old_pipeline_id) or {}
            except Exception:  # noqa: BLE001 - 原流水线读不到就当没有
                old_pipeline = {}
            raw_old_payload = old_pipeline.get("payload") or {}
            if isinstance(raw_old_payload, str):
                try:
                    raw_old_payload = _S.json.loads(raw_old_payload)
                except ValueError:
                    raw_old_payload = {}
            if isinstance(raw_old_payload, dict):
                old_pipeline_payload = raw_old_payload
        retry_steps = list(old_pipeline_payload.get("steps") or [])
        retry_mode_id = str(old_pipeline_payload.get("mode_id") or "")
        retry_out_dir = str(old_pipeline_payload.get("out_dir") or "")
        self._trust_persisted_payload(payload, old_pipeline_payload)
        retry_run = None
        if retry_steps:
            retry_run = self.pipelines.create_pipeline(
                mode_id=retry_mode_id,
                source_kind="download",
                title=str(old_pipeline_payload.get("title") or ""),
                collection_title=str(
                    old_pipeline_payload.get("collection_title")
                    or payload.get("collection_title")
                    or ""
                ),
                out_dir=retry_out_dir,
                steps=retry_steps,
            )
        with self.jobs.bind_pipeline(retry_run.pipeline_id if retry_run is not None else ""):
            new_job = self.jobs.submit(
                _S.BATCH_TYPE,
                None,
                {
                    "items": todo,
                    "quality": payload.get("quality", "1080P"),
                    "up_name": payload.get("up_name", ""),
                    "collection_title": payload.get("collection_title", ""),
                    "page_count": len(todo),
                    "backend": backend or str(payload.get("backend") or ""),
                    "use_auto_subtitle": bool(payload.get("use_auto_subtitle")),
                },
            )
        out: dict[str, Any] = {"job": new_job, "count": len(todo)}
        if retry_run is not None:
            out["pipeline"] = self.pipelines.start_for_download(
                new_job["id"],
                steps=retry_steps,
                mode_id=retry_mode_id,
                out_dir=retry_out_dir,
                pipeline_id=retry_run.pipeline_id,
                title=str(old_pipeline_payload.get("title") or ""),
                collection_title=str(
                    old_pipeline_payload.get("collection_title")
                    or payload.get("collection_title")
                    or ""
                ),
            )
        return out

    def import_local(
        self,
        paths: list[str] | None = None,
        recursive: bool = True,
        mode_id: str = "",
        steps: list[dict[str, Any]] | None = None,
        out_dir: str = "",
    ) -> dict[str, Any]:
        """本地导入。跑在 RPC 线程里：只建库记录，慢的是抽帧，失败也不影响入库。"""
        picked = [str(p) for p in (paths or []) if str(p).strip()]
        if not picked:
            raise _S.WBError(
                "VALIDATION", "没有选择文件或文件夹", msg_code="err.IMPORT_PATHS_REQUIRED"
            )
        resolved_out_dir = (
            str(self._resolve_manual_out_dir(out_dir)) if str(out_dir or "").strip() else ""
        )
        out = _S.import_videos(
            picked,
            media_root=self.cfg.media_root,
            repo=self.repo,
            prober=self._probe,
            thumbs=self._thumb,
            make_thumbs=True,
            recursive=recursive,
        )
        items = (
            self.pipelines.resolve_steps(steps, mode_id)
            if steps or str(mode_id or "").strip()
            else []
        )
        ids = [
            str(item.get("project_id") or "")
            for item in (out.get("imported") or [])
            if str(item.get("project_id") or "")
        ]
        if items and ids:
            # 先建父任务再派子任务：顺序反了折叠栏会先闪一张孤立卡片。
            run = self.pipelines.create_pipeline(
                mode_id=mode_id,
                source_kind="local",
                title=self._pipeline_title_for(ids),
                out_dir=resolved_out_dir,
                steps=items,
                project_ids=ids,
            )
            out["pipeline"] = self.pipelines.start_for_projects(
                ids,
                steps=items,
                mode_id=mode_id,
                out_dir=resolved_out_dir,
                pipeline_id=run.pipeline_id if run is not None else "",
                source_kind="local",
            )
        return out

    def fs_probe_drop(self, paths: list[str] | None = None) -> dict[str, Any]:
        """拖拽探测（D14 §14.1）：把拖进来的路径摊平成"有什么文件、各是什么类"。

        语义唯一实现在 ``core/importer.py:probe_drop``，这里只做**参数校验 + 委托**，
        不重复一遍分类逻辑（两处口径就是两套真相）。只读、幂等、不抛：
        「拖到一半文件被删掉」是正常用户场景，记进 ``rejected`` 就够。

        空列表按参数错误回报——那不是"什么都没拖进来所以成功"，而是调用方没拿到路径，
        继续往下走只会在 UI 上表现为"拖了没反应"。
        """
        picked = paths if isinstance(paths, list) else []
        if not picked:
            raise _S.WBError("VALIDATION", "没有拖入任何路径", msg_code="err.IMPORT_PATHS_REQUIRED")
        if len(picked) > _S.MAX_DROP_PATHS:
            raise _S.WBError(
                "VALIDATION", f"一次最多 {_S.MAX_DROP_PATHS} 条路径，请分批拖入", str(len(picked))
            )
        cleaned: list[str] = []
        for item in picked:
            if not isinstance(item, str):
                raise _S.WBError("VALIDATION", "参数不合法：paths 必须是字符串数组")
            if item.strip():
                cleaned.append(item)
        if not cleaned:
            raise _S.WBError("VALIDATION", "没有拖入任何路径", msg_code="err.IMPORT_PATHS_REQUIRED")
        return _S.probe_drop_core(cleaned)

    def _pipeline_title_for(self, project_ids: list[str]) -> str:
        """流水线父卡的标题：多集要说清是「哪一批」，而不是只报第一集。

        一次导入 20 集时，父卡写着「第 1 集的名字」，用户会以为这条流水线
        只管那一集；折叠栏一收，19 集全在下面看不见。
        """
        ids = [str(pid) for pid in (project_ids or []) if str(pid).strip()]
        if not ids:
            return ""
        first = self.pipelines._project_title(ids[0], 0)
        if len(ids) == 1:
            return first
        return f"{first} 等 {len(ids)} 集"
