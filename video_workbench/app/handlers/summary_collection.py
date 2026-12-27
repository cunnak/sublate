"""WorkbenchService handler mixin: summary_collection."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext


class SummaryCollectionMixin:
    def _collection_children(self, title: str) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for project in self.repo.project_list_by_collection(title):
            latest = self.repo.summary_latest(str(project.get("id") or ""))
            out.append({"project": project, "summary": latest or {}})
        return out

    @staticmethod
    def _collection_root(children: list[dict[str, Any]]) -> str:
        """合集目录 = 所有子项根目录的公共父目录。

        取公共父目录而不是"第一集的上一级"：万一有子项的目录被用户挪过
        （``root_dir`` 是可以改的），拿第一集的会算到别的地方去。
        """
        import os

        dirs = [str((entry.get("project") or {}).get("root_dir") or "") for entry in children]
        dirs = [item for item in dirs if item]
        if not dirs:
            return ""
        try:
            common = os.path.commonpath(dirs)
        except ValueError:
            return os.path.dirname(dirs[0])
        # commonpath 在"只有一个目录"时会返回它自己，这时候要退到上一级
        if len(dirs) == 1 or common in dirs:
            return os.path.dirname(common)
        return common

    def collection_list(self) -> dict[str, Any]:
        """界面要的两个东西：有哪些合集、每个合集里各集准备好了没。"""
        rows = self.repo.collection_titles()
        items: list[dict[str, Any]] = []
        for row in rows:
            title = str(row.get("title") or "")
            if not title:
                continue
            collection_id = self.repo.collection_id_for(title)
            latest = self.repo.collection_summary_latest(collection_id)
            children = self._collection_children(title)
            items.append(
                {
                    "title": title,
                    "collection_id": collection_id,
                    "items": len(children),
                    "summarized": sum(1 for entry in children if entry.get("summary")),
                    "ready": len(children) >= _S.overview_core.MIN_ITEMS
                    and all(entry.get("summary") for entry in children),
                    "has_overview": bool(latest),
                    "version": int((latest or {}).get("version") or 0),
                    "updated_at": (latest or {}).get("created_at") or "",
                    "children": [
                        {
                            "id": str((entry.get("project") or {}).get("id") or ""),
                            "title": str((entry.get("project") or {}).get("title") or ""),
                            "stage": str((entry.get("project") or {}).get("stage") or ""),
                            "bvid": str((entry.get("project") or {}).get("bvid") or ""),
                            "has_summary": bool(entry.get("summary")),
                            "one_line": str(
                                ((entry.get("summary") or {}).get("content") or {}).get("one_line")
                                or ""
                            ),
                        }
                        for entry in children
                    ],
                }
            )
        return {"collections": items}

    def summary_collection_overview(
        self, collection: str = "", role: str = "", extra: str = "", model: str = ""
    ) -> dict[str, Any]:
        title = (collection or "").strip()
        if not title:
            raise _S.WBError("VALIDATION", "缺少合集名", msg_code="err.COLLECTION_NAME_REQUIRED")
        children = self._collection_children(title)
        if len(children) < _S.overview_core.MIN_ITEMS:
            raise _S.WBError(
                "CONFLICT",
                f"合集至少要有 {_S.overview_core.MIN_ITEMS} 集才能出总览",
                f"「{title}」现在只有 {len(children)} 集",
                msg_code="err.COLLECTION_MIN_ITEMS",
                msg_params={"min": _S.overview_core.MIN_ITEMS, "count": len(children)},
            )
        missing = [
            str((entry.get("project") or {}).get("title") or "")
            for entry in children
            if not entry.get("summary")
        ]
        if missing:
            raise _S.WBError(
                "CONFLICT",
                f"有 {len(missing)} 集还没有总结，先给它们各出一版",
                "缺总结的：" + "、".join(missing[:5]),
                msg_code="err.COLLECTION_MISSING_SUMMARIES",
                msg_params={"count": len(missing)},
            )
        provider_id, model_name = self._pick_model(model, "collection_overview")
        client = self._llm_client_for(provider_id, task="collection_overview", model=model_name)
        if not client.configured:
            raise _S.WBError(
                "LLM_NOT_CONFIGURED", "还没有配置大模型", msg_code="err.LLM_NOT_CONFIGURED"
            )
        picked, role_notice = _S.summarizer.resolve_role(role, self.cfg.llm.role)
        # ``wb_job.project_id`` 有外键指向 ``wb_project``。合集的 ``col_xxx`` 不是项目，
        # 当 project_id 传进去会直接 FOREIGN KEY constraint failed —— 任务表就挂在这一步。
        # 合集信息全在 payload 里，任务行不挂项目（也就不会被"删项目"顺带删掉）。
        job = self.jobs.submit(
            "summary.collection",
            None,
            {
                "collection": title,
                "role": picked,
                "role_notice": role_notice,
                "extra": (extra or "").strip()[:400],
                "model": client.model,
                "provider": provider_id,
            },
        )
        return {
            "job": job,
            "collection": title,
            "items": len(children),
            "model": client.model,
            "provider": provider_id,
            "role": picked,
        }

    def summary_collection_get(self, id: str = "") -> dict[str, Any]:
        """``id`` 可以是合集名，也可以是 ``col_xxx``。界面两种都有。"""
        key = (id or "").strip()
        if not key:
            raise _S.WBError("VALIDATION", "缺少合集名", msg_code="err.COLLECTION_NAME_REQUIRED")
        row = self.repo.collection_get(key)
        title = str((row or {}).get("title") or key)
        collection_id = str((row or {}).get("id") or self.repo.collection_id_for(title))
        latest = self.repo.collection_summary_latest(collection_id)
        versions = self.repo.collection_summary_list(collection_id, limit=50)
        children = self._collection_children(title)
        return {
            "found": bool(latest),
            "collection": {
                "id": collection_id,
                "title": title,
                "root_dir": str((row or {}).get("root_dir") or ""),
            },
            "overview": latest or {},
            "versions": _S._version_rows(versions),
            "children": [
                {
                    "id": str((entry.get("project") or {}).get("id") or ""),
                    "title": str((entry.get("project") or {}).get("title") or ""),
                    "has_summary": bool(entry.get("summary")),
                }
                for entry in children
            ],
        }

    def _collection_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        title = str(payload.get("collection") or "").strip()
        children = self._collection_children(title)
        if len(children) < _S.overview_core.MIN_ITEMS:
            raise _S.WBError(
                "CONFLICT",
                f"合集至少要有 {_S.overview_core.MIN_ITEMS} 集",
                msg_code="err.COLLECTION_MIN_ITEMS",
                msg_params={"min": _S.overview_core.MIN_ITEMS},
            )
        client = self._llm_client_for(
            str(payload.get("provider") or ""),
            task="collection_overview",
            model=str(payload.get("model") or ""),
        )
        if not client.configured:
            raise _S.WBError(
                "LLM_NOT_CONFIGURED", "还没有配置大模型", msg_code="err.LLM_NOT_CONFIGURED"
            )
        # job 重放读到的 role 是**已落库**的历史值，不是这次的选择 → 按合同算 fallback：
        # 退役就回落默认角色，并把原因写进任务日志（入口算出的说明随 payload 带过来）。
        role, notice = _S.summarizer.resolve_role(
            "", str(payload.get("role") or "") or self.cfg.llm.role
        )
        notice = str(payload.get("role_notice") or "") or notice
        if notice:
            ctx.log(notice)
        ctx.log(f"用 {client.model} 出合集总览：{title}（{len(children)} 集）")
        result = _S.overview_core.run(
            title,
            children,
            client=client,
            ctx=ctx,
            role=role,
            model=client.model,
            extra=str(payload.get("extra") or ""),
            # task-59：合集总览也要把配置交给 SummaryLLM，否则坏 JSON 的补救预算与
            # llm.max_tokens 无关（见 core/overview.py 的 run() docstring 与
            # tests/wb/test_summary_llm_cfg_wiring.py 那条锁）。
            cfg=self.cfg,
        )
        ctx.check_cancel()
        content = dict(result["content"])
        root = self._collection_root(children)
        record = self.repo.collection_upsert(
            title=title,
            kind="collection",
            up_name=str((children[0].get("project") or {}).get("up_name") or ""),
            up_mid=(children[0].get("project") or {}).get("up_mid"),
            root_dir=root,
        )
        collection_id = str(record.get("id") or self.repo.collection_id_for(title))
        saved = self.repo.collection_summary_insert(
            collection_id,
            content=content,
            content_md=_S.overview_core.to_markdown(content),
            role=str(result.get("role") or role),
            model=str(result.get("model") or client.model),
            usage=result.get("usage") or {},
            status="ready",
        )
        paths = self._write_collection_files(root, record, saved)
        self.events.emit_now("library.changed", {"reason": "collection", "collection": title})
        return {
            "summary_id": saved.get("id"),
            "collection": title,
            "version": saved.get("version"),
            "items": len(children),
            "conclusions": len(content.get("conclusions") or []),
            "watch_order": len(content.get("watch_order") or []),
            "notes": result.get("notes") or [],
            "files": paths,
            "chars": saved.get("chars"),
        }

    def _write_collection_files(
        self, root: str, record: dict[str, Any], row: dict[str, Any]
    ) -> list[str]:
        """把总览写成 ``collection_overview.md`` / ``.json``（放在合集目录根上）。

        为什么不像单集那样 ``asset_upsert``：资产表挂在 ``project_id`` 上，合集不是
        项目。硬塞进某一集名下，用户删那一集就把总览带走了。
        """
        base = _S.Path(root or str(record.get("root_dir") or ""))
        if not str(base):
            return []
        payload = dict(row.get("content") or {})
        payload.setdefault("version", row.get("version"))
        payload.setdefault("collection", record.get("title"))
        md_path = base / "collection_overview.md"
        json_path = base / "collection_overview.json"
        history = base / "collection_overview.v{}.json".format(int(row.get("version") or 1))
        try:
            base.mkdir(parents=True, exist_ok=True)
            md_path.write_text(str(row.get("content_md") or ""), encoding="utf-8")
            body = _S.json.dumps(payload, ensure_ascii=False, indent=2)
            json_path.write_text(body, encoding="utf-8")
            history.write_text(body, encoding="utf-8")
        except OSError as exc:
            raise _S.WBError("IO", "合集总览写入失败", str(exc)) from exc
        return [str(md_path), str(json_path)]
