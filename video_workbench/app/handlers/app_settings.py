"""WorkbenchService handler mixin: app_settings."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext


class AppSettingsMixin:
    def app_info(self) -> dict[str, Any]:
        """首屏需要的一切元信息。

        ``deps`` 报的是"装了没有"，不是"能用"——真实可用性要等到真调用才知道，
        但先把"没装"标出来能省掉一大半"点了没反应"的困惑。
        """
        return {
            "name": _S.APP_NAME,
            "version": _S.__version__,
            "config_path": self.cfg.source_path,
            "db_path": self.cfg.db_path,
            "legacy_import": _S.legacy_import.view(self.cfg, self.repo.conn),
            "log_dir": self.logs["dir"],
            "log_file": self.logs["file"],
            "media_root": self.cfg.media_root,
            # 代理视频落 `<cache_root>/proxies/`：桌面壳要把这个根也加进
            # wb-media:// 白名单，否则代理预览必吃 403。
            "cache_root": self.cfg.cache_root,
            "skin": self.cfg.ui.skin,
            # 界面语言：桌面壳据此切换文案；旧字段缺省时前端按 zh-CN 处理。
            "language": self.cfg.app.language,
            "rail_collapsed": self.cfg.ui.rail_collapsed,
            # 首屏据此决定要不要浮出"五件事体检"（看过就不再弹）
            "onboarded": self.cfg.ui.onboarded,
            "uptime": round(_S.time.time() - self.started_at, 1),
            # 上次退出留下的东西收拾了多少：界面据此决定要不要提醒"有 N 个任务被中断"
            "recovery": getattr(self, "recovery", {}),
            # 生效配置里「bili-scribe 不认识的键」的**键名**（值一律不给，里面可能有密钥）。
            # `load()` 以前会把这些键顺手重写掉，现在只报（见 config.py 那段注释），所以
            # 这里必须给一个能看见的地方：`info` / `--check` 的 json 里能看到，
            # 启动日志里同一条是 warning。空列表 = 干净，界面无需为此多画一栏。
            "foreign_keys": list(getattr(self.cfg, "foreign_keys", [])),
            # 素材盘剩余空间：状态条那一格今天恒显示「磁盘 —」，因为从来没人给过数。
            # 探测失败一律 None（盘拔了 / 网络盘断线 / 目录权限被改），界面画成
            # 「磁盘 ?」——看得懂是「读不到」，不是「没空间」。绝不在这里抛：
            # app.info 一挂，界面连"哪里出错"都显示不出来。
            "disk": _S.disk_usage(self.cfg.media_root),
            "deps": {
                "ffmpeg": bool(self._ffmpeg.ffmpeg),
                "yt_dlp": _S.find_spec("yt_dlp") is not None,
                # **``faster_whisper`` 这个键曾用 ``find_spec`` 判 Python 包在不在。
                # Batch 3 之后那个包已经不需要了（CrispASR 是外部二进制），继续
                # ``find_spec`` 会**恒为 False**，界面就一直挂着「缺 faster-whisper」
                # ——那是个真 bug，不是文案问题。
                # 现在判的是「推理底座装好没有」，键名换成 ``asr_runtime``。
                "asr_runtime": bool(self._runtime_status().get("ready")),
                # 旧键保留并指向同一个值：外部脚本/旧前端读它不会拿到 KeyError，
                # 而拿到的布尔也终于是对的。
                "faster_whisper": bool(self._runtime_status().get("ready")),
            },
        }

    def app_bootstrap(self) -> dict[str, Any]:
        """首屏一次拿全。分四次调用会让界面在弱机器上闪四帧空状态。"""
        return {
            "info": self.app_info(),
            "settings": self.cfg.public_view(),
            "library": self.library_list("", 50, 0),
            "jobs": self.jobs.list(limit=100),
            "styles": self.style_list(),
        }

    def app_legacy_import_run(self, include_credential: bool = False) -> dict[str, Any]:
        """把旧目录的 12 张 wb_* 表分层只读复制进当前连接。"""
        with _S.DB_LOCK:
            result = _S.legacy_import.run(
                self.cfg,
                self.repo.conn,
                include_credential=include_credential,
            )
        if result["credential_imported"]:
            # Store 刚拿到旧 key 与 credential 行，重建登录链路让登录态免重启生效。
            self._gateway = _S.default_gateway(self.cfg.db_path, self.cfg.key_path)
            self._resolver = _S.resolver_mod.Resolver(self._gateway)
        self.events.toast("已从旧目录导入", "success")
        return result

    def settings_get(self) -> dict[str, Any]:
        return self.cfg.settings_view()

    def settings_put(self, values: dict[str, Any]) -> dict[str, Any]:
        _S._reject_dotted(values)
        restarted, saved = self.cfg.apply_and_save(values)
        self._reload_ffmpeg_if_needed(values)
        # 先落盘再通知：通知里带着新皮肤，界面会立刻重绘；
        # 如果落盘失败，前面已经 raise，界面不会显示成"已保存"。
        self.events.emit_now(
            "app.settings",
            {"settings": self.cfg.public_view(), "saved": saved, "restart": restarted},
        )
        if restarted:
            self.events.toast("服务端配置已保存，重开程序后生效", "warning")
        else:
            self.events.toast("设置已保存", "success")
        return {"settings": self.cfg.settings_view(), "saved": saved, "restart": restarted}

    def _reload_ffmpeg_if_needed(self, values: dict[str, Any]) -> bool:
        """改过 FFmpeg 目录就重建 ``self._ffmpeg``，并把两处编码器缓存清空。

        为什么必须在保存后立刻做：``self._ffmpeg`` 是装配时按当时的
        ``cfg.ffmpeg_dir`` 造好的，编码器探测结果（``_active_encoder`` /
        ``_software_encoder``）也一起缓存在实例上。用户在设置页把目录指到另一份
        FFmpeg 之后，若不重建，界面会一直显示「重开程序后生效」，而实际上
        抽帧/合成会继续用旧那份二进制——那是两个不同版本的 FFmpeg 在跑同一份任务。

        返回是否真的重建了（测试要能拿到布尔读数，不必去猜内部状态）。
        """
        storage = values.get("storage") if isinstance(values, dict) else None
        if not isinstance(storage, dict) or "ffmpeg_dir" not in storage:
            return False
        self._ffmpeg = _S.FFmpeg(prefer_dir=self.cfg.ffmpeg_dir)
        self._active_encoder = ""
        self._software_encoder = ""
        return True

    def desktop_prefs_get(self) -> dict[str, Any]:
        """返回完整的桌面壳偏好对象（workbench.json -> desktop）。"""
        return self.cfg.desktop_prefs_view()

    def desktop_prefs_put(self, **patch: Any) -> dict[str, Any]:
        """局部更新桌面偏好；只有显式给出的字段才会被改动。"""
        clean = {key: value for key, value in patch.items() if value is not None}
        result = self.cfg.apply_desktop_prefs_and_save(clean)
        return result

    def skin_set(self, skin: str) -> dict[str, Any]:
        """切皮肤是高频操作，走独立接口：不整份提交设置，也不弹"已保存"。

        仍然要落盘——否则下次启动会闪一下默认皮肤。
        """
        if skin == self.cfg.ui.skin:
            return {"skin": skin}
        self.cfg.apply({"ui": {"skin": skin}})
        self.cfg.save()
        self.events.emit_now("app.skin", {"skin": skin})
        return {"skin": skin}

    def rail_set(self, collapsed: bool) -> dict[str, Any]:
        self.cfg.apply({"ui": {"rail_collapsed": bool(collapsed)}})
        self.cfg.save()
        return {"collapsed": bool(collapsed)}

    def job_list(self) -> list[dict[str, Any]]:
        # 任务中心一屏要看的是"最近干了什么"。批量下载一次能生出几十条子任务，
        # 50 条不到一天就被翻过去，用户会以为更早的任务丢了。100 条是上限：
        # wb_job 每行只有几百字节，一次 100 行仍然是一次索引扫描。
        # app_bootstrap 的首屏摘要同样走 100：状态条只数内存里那份 jobs，
        # 首屏若只给 20 条，排在第 21 位之后的长任务会让底栏误报「无进行中任务」。
        return self.jobs.list(limit=100)

    def job_get(self, id: str) -> dict[str, Any]:
        return self.jobs.get(id)

    def job_cancel(self, id: str) -> dict[str, Any]:
        """取消。pipeline.run 要连带撤掉它派出去的一整串子任务。

        为什么不直接走 jobs.cancel：父任务不在 JobManager 的线程表里
        （它自己写库、不占信号量），jobs.cancel 只能把库里那行标一下，
        真正在跑的下载/转录一条都不会停。
        """
        job = self.jobs.get(id)
        if str(job.get("type") or "") == _S.PIPELINE_JOB_TYPE:
            return self.pipelines.cancel_pipeline(id)
        return self.jobs.cancel(id)

    def job_retry(
        self, id: str, payload_overrides: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """重试。父任务走「续跑」，子任务走「重试 + 回挂」。"""
        job = self.jobs.get(id)
        if str(job.get("type") or "") == _S.PIPELINE_JOB_TYPE:
            return self.pipelines.resume_pipeline(id)
        # 子任务 payload 里落盘的 out_dir（当初校验过）重启后要重新登记。
        self._trust_persisted_payload(job.get("payload"))
        new_job = self.jobs.retry(id, payload_overrides=payload_overrides)
        payload = new_job.get("payload") if isinstance(new_job.get("payload"), dict) else {}
        pipeline_id = str((payload or {}).get("pipeline_id") or "")
        if pipeline_id:
            # 单步重试出来的新任务必须接回原父卡，否则折叠栏里会多一张孤立卡片。
            self.pipelines.attach_retried_child(pipeline_id, id, new_job)
        return new_job

    _JOB_ACTIVE_STATUSES = frozenset({"queued", "running"})
    _JOB_CLEAR_SCOPES: dict[str, frozenset[str]] = {
        "terminal": frozenset({"succeeded", "failed", "canceled"}),
        "failed_canceled": frozenset({"failed", "canceled"}),
        "succeeded": frozenset({"succeeded"}),
    }

    def _prune_deleted_jobs_cache(self, deleted_ids: list[str]) -> None:
        if not deleted_ids:
            return
        with self.jobs._lock:
            for jid in deleted_ids:
                self.jobs._logs.pop(jid, None)
                self.jobs._procs.pop(jid, None)

    @staticmethod
    def _job_parent_link(job: dict[str, Any]) -> str:
        payload = job.get("payload")
        job_id = str(job.get("id") or "")
        if not isinstance(payload, dict):
            return ""
        for key in ("parent_job_id", "batch_job_id", "pipeline_id"):
            parent_id = str(payload.get(key) or "").strip()
            if parent_id and parent_id != job_id:
                return parent_id
        return ""

    def _job_active_parent(self, job: dict[str, Any]) -> str:
        parent_id = self._job_parent_link(job)
        if not parent_id:
            return ""
        try:
            parent = self.repo.job_get(parent_id)
        except Exception:  # noqa: BLE001 - 读不到父行时不阻断删除
            return ""
        if parent and str(parent.get("status") or "") in self._JOB_ACTIVE_STATUSES:
            return parent_id
        return ""

    @staticmethod
    def _batch_children_map(rows: list[dict[str, Any]]) -> dict[str, set[str]]:
        by_id = {str(row.get("id") or ""): row for row in rows}
        children: dict[str, set[str]] = {}
        for row in rows:
            rid = str(row.get("id") or "")
            payload = row.get("payload")
            if isinstance(payload, dict):
                for key in ("parent_job_id", "batch_job_id"):
                    pid = str(payload.get(key) or "").strip()
                    if pid and pid != rid and pid in by_id:
                        children.setdefault(pid, set()).add(rid)
            result = row.get("result")
            if isinstance(result, dict):
                for item in result.get("items") or []:
                    if not isinstance(item, dict):
                        continue
                    jid = str(item.get("job_id") or "").strip()
                    if jid and jid != rid and jid in by_id:
                        children.setdefault(rid, set()).add(jid)
        return children

    @staticmethod
    def _pipeline_referenced_job_ids(row: dict[str, Any]) -> set[str]:
        """收集一条 pipeline.run 引用到的所有 job_id（含 child_job_ids 与各步骤槽 job_id）。"""
        refs: set[str] = set()
        rid = str(row.get("id") or "").strip()
        result = row.get("result")
        if not isinstance(result, dict):
            return refs
        for cid in result.get("child_job_ids") or []:
            cid_s = str(cid or "").strip()
            if cid_s and cid_s != rid:
                refs.add(cid_s)
        for group in result.get("groups") or []:
            if not isinstance(group, dict):
                continue
            for slot in group.get("steps") or []:
                if not isinstance(slot, dict):
                    continue
                jid = str(slot.get("job_id") or "").strip()
                if jid and jid != rid:
                    refs.add(jid)
        return refs

    def job_delete(self, id: str) -> dict[str, Any]:
        """删除单条已结束任务（仅删 wb_job 行，绝不碰磁盘文件）。"""
        job = self.jobs.get(id)
        if str(job.get("status") or "") in self._JOB_ACTIVE_STATUSES:
            raise _S.WBError("CONFLICT", "进行中的任务不能删除，请先取消")
        target_id = str(job["id"])
        to_delete: list[str] = [target_id]
        try:
            if str(job.get("type") or "") != _S.PIPELINE_JOB_TYPE:
                if self._job_active_parent(job):
                    raise _S.WBError("CONFLICT", "所属批次仍在进行，不能删除其中的子任务")
            if str(job.get("type") or "") == _S.PIPELINE_JOB_TYPE:
                child_ids: list[str] = []
                result = job.get("result")
                if isinstance(result, dict):
                    for cid in result.get("child_job_ids") or []:
                        cid_s = str(cid or "").strip()
                        if cid_s and cid_s != target_id:
                            child_ids.append(cid_s)
                for row in self.repo.job_find_children_by_pipeline(target_id):
                    cid_s = str(row.get("id") or "").strip()
                    if cid_s and cid_s != target_id:
                        child_ids.append(cid_s)
                child_ids = list(dict.fromkeys(child_ids))
                if child_ids:
                    child_rows = self.repo.job_get_many(child_ids)
                    for crow in child_rows:
                        if str(crow.get("status") or "") in self._JOB_ACTIVE_STATUSES:
                            raise _S.WBError("CONFLICT", "进行中的任务不能删除，请先取消")
                    # 保护被其他仍存活流水线引用（如续跑 inherit 继承）的子任务行。
                    surviving_refs: set[str] = set()
                    for prow in self.repo.job_list_pipelines_cleanup():
                        if str(prow.get("id") or "") == target_id:
                            continue
                        surviving_refs.update(self._pipeline_referenced_job_ids(prow))
                    to_delete.extend(
                        str(crow["id"])
                        for crow in child_rows
                        if str(crow["id"]) not in surviving_refs
                    )
            else:
                rows = self.repo.job_all_cleanup_rows()
                children = self._batch_children_map(rows).get(target_id, set())
                by_id = {str(row.get("id") or ""): row for row in rows}
                for cid in children:
                    crow = by_id.get(cid) or {}
                    if str(crow.get("status") or "") in self._JOB_ACTIVE_STATUSES:
                        raise _S.WBError("CONFLICT", "批次内仍有进行中的子任务，不能删除")
                to_delete.extend(cid for cid in children if cid not in to_delete)
            deleted = self.repo.job_delete_many(to_delete)
        except _S.RepoClosed:
            raise _S.exit_conflict_error() from None
        self._prune_deleted_jobs_cache(deleted)
        if deleted:
            for jid in deleted:
                self.events.mark_terminal(f"job.updated:{jid}")
            self.events.emit("job.deleted", {"ids": deleted})
        return {"deleted": deleted, "count": len(deleted)}

    def job_clear(self, scope: str = "terminal") -> dict[str, Any]:
        """按范围批量清理已结束任务（仅删 wb_job 行，绝不碰磁盘文件）。"""
        key = str(scope or "").strip()
        target_statuses = self._JOB_CLEAR_SCOPES.get(key)
        if target_statuses is None:
            raise _S.WBError(
                "VALIDATION",
                f"不支持的清理范围：{scope}",
                "可选：terminal / failed_canceled / succeeded",
            )
        try:
            rows = self.repo.job_all_cleanup_rows()
        except _S.RepoClosed:
            raise _S.exit_conflict_error() from None
        by_id = {str(r["id"]): r for r in rows}
        pipeline_children: dict[str, set[str]] = {}
        pipeline_refs: dict[str, set[str]] = {}
        for row in rows:
            rid = str(row["id"])
            if str(row.get("type") or "") == _S.PIPELINE_JOB_TYPE:
                children = pipeline_children.setdefault(rid, set())
                result = row.get("result")
                if isinstance(result, dict):
                    for cid in result.get("child_job_ids") or []:
                        cid_s = str(cid or "").strip()
                        if cid_s and cid_s != rid and cid_s in by_id:
                            children.add(cid_s)
                pipeline_refs[rid] = self._pipeline_referenced_job_ids(row) & set(by_id)
        for row in rows:
            rid = str(row["id"])
            if str(row.get("type") or "") == _S.PIPELINE_JOB_TYPE:
                continue
            payload = row.get("payload")
            if isinstance(payload, dict):
                pid = str(payload.get("pipeline_id") or "").strip()
                if pid and pid in pipeline_children:
                    pipeline_children[pid].add(rid)
        batch_children = self._batch_children_map(rows)

        deleted_pipelines: set[str] = set()
        kept_pipelines: set[str] = set()
        for pid, children in pipeline_children.items():
            prow = by_id[pid]
            p_status = str(prow.get("status") or "")
            has_active_child = any(
                str(by_id[cid].get("status") or "") in self._JOB_ACTIVE_STATUSES
                for cid in children
                if cid in by_id
            )
            if p_status in target_statuses and not has_active_child:
                deleted_pipelines.add(pid)
            else:
                kept_pipelines.add(pid)

        protected_children: set[str] = set()
        for pid in kept_pipelines:
            protected_children.update(pipeline_children.get(pid, ()))
            protected_children.update(pipeline_refs.get(pid, ()))

        # 批次父子关联（download.batch / 其他派生子任务的父卡）：父任务仍在跑、
        # 未被选中清理、或仍有活跃子任务时必须保留其子任务行。
        for parent_id, children in batch_children.items():
            prow = by_id.get(parent_id)
            if not prow:
                continue
            p_status = str(prow.get("status") or "")
            has_active_child = any(
                str((by_id.get(cid) or {}).get("status") or "") in self._JOB_ACTIVE_STATUSES
                for cid in children
            )
            if p_status in self._JOB_ACTIVE_STATUSES or has_active_child or p_status not in target_statuses:
                protected_children.update(children)
                if has_active_child:
                    protected_children.add(parent_id)

        cascade_children: set[str] = set()
        for pid in deleted_pipelines:
            for cid in pipeline_children.get(pid, ()):
                if (
                    cid not in protected_children
                    and str(by_id[cid].get("status") or "") not in self._JOB_ACTIVE_STATUSES
                ):
                    cascade_children.add(cid)
        for parent_id, children in batch_children.items():
            if parent_id in protected_children or parent_id in cascade_children:
                continue
            prow = by_id.get(parent_id) or {}
            p_status = str(prow.get("status") or "")
            if p_status in self._JOB_ACTIVE_STATUSES or p_status not in target_statuses:
                continue
            for cid in children:
                if (
                    cid not in protected_children
                    and str((by_id.get(cid) or {}).get("status") or "")
                    not in self._JOB_ACTIVE_STATUSES
                ):
                    cascade_children.add(cid)

        to_delete: list[str] = []
        for row in rows:
            rid = str(row["id"])
            status = str(row.get("status") or "")
            if status in self._JOB_ACTIVE_STATUSES:
                continue
            if str(row.get("type") or "") == _S.PIPELINE_JOB_TYPE:
                if rid in deleted_pipelines:
                    to_delete.append(rid)
                continue
            if rid in protected_children:
                continue
            if rid in cascade_children or status in target_statuses:
                to_delete.append(rid)

        try:
            deleted = self.repo.job_delete_many(to_delete)
        except _S.RepoClosed:
            raise _S.exit_conflict_error() from None
        self._prune_deleted_jobs_cache(deleted)
        if deleted:
            for jid in deleted:
                self.events.mark_terminal(f"job.updated:{jid}")
            self.events.emit("job.deleted", {"ids": deleted})
        return {"deleted": deleted, "count": len(deleted)}

    def job_demo_submit(self, seconds: float = 10.0) -> dict[str, Any]:
        return self.jobs.submit("dev.demo", payload={"seconds": float(seconds)})

    def _demo_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """Phase 0 的验收替身：验证进度 / 取消 / 重试三条链路都通。

        Phase 1 起真实任务（download / transcribe / …）陆续注册进同一个 JobManager，
        这个 handler 保留为"环境自检"入口。
        """
        total = max(0.5, float(payload.get("seconds", 10.0)))
        steps = max(1, int(total * 10))
        for index in range(steps + 1):
            ctx.check_cancel()
            ctx.progress(index / steps, stage=f"演示任务 {index * 100 // steps}%")
            if index % 10 == 0:
                ctx.log(f"[demo] {index // 10}s / {total:.0f}s")
            _S.time.sleep(0.1)
        return {"seconds": total}
