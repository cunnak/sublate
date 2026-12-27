"""WorkbenchService handler mixin: summary_rpc."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any


class SummaryRpcMixin:
    def summary_roles(self) -> dict[str, Any]:
        # 载荷本身在模块级 `roles_payload`：CLI 的 `roles` 与打包版的 `--roles` 都要读它，
        # 而它们不该为了取一份只读名单去装配数据库和日志。这里保留一层委托，
        # **owner 仍然只有一个**，设置页读的也是这一份。
        return _S.roles_payload(self.cfg)

    def summary_notes_stats(self) -> dict[str, Any]:
        """预读缓存的现状（↔ bs ``app/service.py:1512 notes_stats``）。

        让「省了多少」看得见：条目数、占用字节、目录，以及本次进程的命中/未命中。
        """
        return self.notes.stats()

    def summary_notes_clear(self) -> dict[str, Any]:
        """清空预读缓存（↔ bs ``app/service.py:1517 clear_notes``）。

        只删磁盘那一层：缓存是可以整个删掉的东西，下一次总结自己会重跑预读，产物不差
        分毫。内存里那份预读结果不动——它属于「正在打磨的那一版」，删了反而让下一轮
        多付一次预读的钱。
        """
        return {"removed": self.notes.clear()}

    def summary_prompt_list(self) -> dict[str, Any]:
        """包内提示词 txt 的清单：谁被绑成角色、谁只是躺在目录里等拍去向。

        设置页要的是"用户写的那一份到底生效了没有"，所以这里连 sha256 与字节数一起给
        （值由 prompt_source 现算，不在配置或前端里存副本）。
        """
        return {"prompts": _S.prompt_source.manifest()}

    def _pick_model(self, spec: str, task: str) -> tuple[str, str]:
        """把界面上选的模型翻成 (服务商 id, 模型名)。空串＝跟随设置。"""
        raw = (spec or "").strip()
        if not raw:
            return "", ""
        provider, model = _S.parse_model_spec(raw)
        if provider:
            card = _S.find_provider(self.cfg.llm, provider)
            if card is None:
                raise _S.WBError(
                    "VALIDATION",
                    f"没有这个服务商：{provider}",
                    "在 设置 → 模型 里添加这家，或刷新页面重选",
                )
            return card.id, model
        return "", model

    def summary_models(self) -> dict[str, Any]:
        """列出总结能选的模型：所有服务商卡里的模型 + 当前的默认选择。"""
        items: list[dict[str, Any]] = []
        for card in self.cfg.llm.providers or []:
            for name in card.models or []:
                items.append(
                    {
                        "spec": f"{card.id}/{name}",
                        "provider": card.id,
                        "provider_name": card.name or card.id,
                        "model": name,
                    }
                )
        card_default, model_default = _S.resolve_task_model(self.cfg.llm, "summary")
        default = ""
        if card_default is not None and model_default:
            default = f"{card_default.id}/{model_default}"
        return {"items": items, "default": default, "configured": bool(items)}

    def summary_start(
        self,
        project_id: str = "",
        role: str = "",
        danmaku: list[str] | None = None,
        model: str = "",
        use_danmaku: bool | None = None,
        extra_prompt: bool | None = None,
        summary_language: str = "",
    ) -> dict[str, Any]:
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        # 语言值在这里就挡，理由同 TranscribeStartParams._check_language：非法值一旦
        # 进了 jobs 队列，用户看到的是一条 PROCESS_FAILED 的"假失败"，而不是一句
        # "这个值不认识"。空串是合法输入（＝按配置/界面走），不在这里展开。
        want_language = str(summary_language or "").strip()
        if want_language and want_language not in _S.SUMMARY_LANGUAGES:
            raise _S.WBError(
                "VALIDATION",
                f"summary_language 只能是 {_S.SUMMARY_LANGUAGES} 之一，收到：{summary_language!r}",
            )
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        row = self.repo.transcript_get(project_id)
        if not row or not (row.get("segments") or []):
            raise _S.WBError(
                "CONFLICT",
                "这条视频还没有字幕，先转录",
                "总结只用素材里的信息；没有字幕就没有素材可用",
            )
        provider_id, model_name = self._pick_model(model, "summary")
        client = self._llm_client_for(provider_id, task="summary", model=model_name)
        if not client.configured:
            raise _S.WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → 模型 里填好地址与密钥再来",
            )
        # 角色取值收敛到唯一去处：显式提交的退役值/未知值在这里就抛，文案用权威层原话；
        # 配置里的退役值回落默认角色，回落原因随 payload 交给任务日志（RPC 这层没有日志）。
        # 原来这里跟着一段 `picked not in ROLE_KEYS → 没有这个角色：X` 的预校验，它排在
        # 适配层兜底前面，把「配置写着 standard」的用户直接挡在门外——那是死路，删掉。
        picked, role_notice = _S.summarizer.resolve_role(role, self.cfg.llm.role)
        job = self.jobs.submit(
            "summary.run",
            project_id,
            {
                "project_id": project_id,
                "kind": "fresh",
                "role": picked,
                "role_notice": role_notice,
                "danmaku": [str(item) for item in (danmaku or [])][:400],
                "use_danmaku": use_danmaku,
                # None 与 False 在 jobs 里是两种状态（见 SummaryStartParams 那段），
                # 所以这里原样带过去，不在这里折成 bool。
                "extra_prompt": extra_prompt,
                # 空串＝任务里按配置/界面解析；非空已经在上面校验过了。
                "summary_language": want_language,
                "model": client.model,
                "provider": provider_id,
            },
        )
        return {
            "job": job,
            "role": picked,
            "model": client.model,
            "provider": provider_id,
            "segments": len(row.get("segments") or []),
        }

    def summary_get(self, id: str = "", summary_id: str = "") -> dict[str, Any]:
        """读一版总结。

        ``id`` 是项目 id。不传 ``summary_id`` 时读当前版（库里的当前指针）；
        传了则只读那一版——**不移动当前指针**，供界面预览历史版本。
        """
        project_id = id
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少项目 id", msg_code="err.MISSING_PROJECT_ID")
        latest = self.repo.summary_latest(project_id)
        versions = self.repo.summary_list(project_id, limit=50)
        target = latest
        if summary_id:
            target = self.repo.summary_get(summary_id)
            if not target:
                raise _S.WBError("NOT_FOUND", "找不到这一版总结", msg_code="err.SUMMARY_NOT_FOUND")
            if str(target.get("project_id") or "") != project_id:
                raise _S.WBError(
                    "VALIDATION",
                    "这一版总结不属于这个项目",
                    msg_code="err.SUMMARY_VERSION_MISMATCH",
                )
        project = self.repo.project_get(project_id) or {}
        return {
            "found": bool(target),
            "summary": target or {},
            "versions": _S._version_rows(versions),
            "totals": _S._usage_totals(versions),
            "current_id": str((latest or {}).get("id") or ""),
            "danmaku": self._danmaku_status(project),
        }

    def _danmaku_status(self, project: dict[str, Any]) -> dict[str, Any]:
        """只读探测项目弹幕状态；**不发起任何网络请求**（summary.get 要秒开/离线可用）。"""
        cfg = self.cfg.collect.danmaku
        enabled = bool(getattr(cfg, "enabled", False))
        root = str(project.get("root_dir") or "")
        cache = _S.danmaku_core.read_cache(root) if root else None
        local_items = _S.danmaku_core.read_local_xml(root) if root and not cache else []
        count = len(cache.get("items") or []) if cache else len(local_items)
        can_fetch = bool(str(project.get("bvid") or "").strip() and project.get("cid"))
        if cache:
            source, note = "cache", f"已缓存 {count} 条弹幕"
        elif local_items:
            source, note = "local_xml", f"发现同目录弹幕文件，共 {count} 条，生成时自动使用"
        elif can_fetch:
            source, note = "bilibili", "生成时自动抓取 B 站弹幕"
        else:
            source, note = "none", "本地视频无 B 站弹幕"
        if not enabled:
            note = f"自动弹幕已关闭；{note}"
        return {
            "available": bool(count),
            "count": count,
            "cached": bool(cache),
            "can_fetch": can_fetch,
            "enabled": enabled,
            "source": source,
            "note": note,
        }

    def summary_versions(self, id: str = "") -> dict[str, Any]:
        if not id:
            raise _S.WBError("VALIDATION", "缺少项目 id", msg_code="err.MISSING_PROJECT_ID")
        rows = self.repo.summary_list(id, limit=100)
        return {"versions": _S._version_rows(rows)}

    def summary_refine(
        self,
        project_id: str = "",
        requirement: str = "",
        role: str = "",
        summary_id: str = "",
        model: str = "",
    ) -> dict[str, Any]:
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        demand = (requirement or "").strip()
        if len(demand) < 4:
            raise _S.WBError(
                "VALIDATION",
                "说一下你想怎么改（至少几个字）",
                msg_code="err.SUMMARY_REFINE_PROMPT_REQUIRED",
            )
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        row = self.repo.transcript_get(project_id)
        if not row or not (row.get("segments") or []):
            raise _S.WBError(
                "CONFLICT", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_REQUIRED"
            )
        base = (
            self.repo.summary_get(summary_id)
            if summary_id
            else self.repo.summary_latest(project_id)
        )
        if not base:
            raise _S.WBError(
                "CONFLICT", "还没有总结，先生成一版再改", msg_code="err.SUMMARY_REQUIRED_FOR_REFINE"
            )
        provider_id, model_name = self._pick_model(model, "summary")
        if not provider_id and not model_name:
            # 没指定就用这一版当初用的模型，别悄悄换成别的
            previous = str(base.get("model") or "")
            if previous:
                model_name = previous
        client = self._llm_client_for(provider_id, task="summary", model=model_name)
        if not client.configured:
            raise _S.WBError(
                "LLM_NOT_CONFIGURED", "还没有配置大模型", msg_code="err.LLM_NOT_CONFIGURED"
            )
        # 上一版存的 role 属于 fallback（那次不是用户此刻的选择）：退役就回落并留痕。
        picked, role_notice = _S.summarizer.resolve_role(
            role, str(base.get("role") or "") or self.cfg.llm.role
        )
        job = self.jobs.submit(
            "summary.run",
            project_id,
            {
                "project_id": project_id,
                "kind": "refine",
                "role": str(picked),
                "role_notice": role_notice,
                "requirement": demand,
                "previous_id": str(base.get("id") or ""),
                "model": client.model,
                "provider": provider_id,
            },
        )
        return {"job": job, "requirement": demand, "base": base.get("version")}

    def summary_restore(self, project_id: str = "", summary_id: str = "") -> dict[str, Any]:
        """把旧版设为当前版：只移动当前指针，不新增版本，历史仍全部保留。"""
        if not project_id or not summary_id:
            raise _S.WBError(
                "VALIDATION",
                "缺少 project_id 或 summary_id",
                msg_code="err.MISSING_PROJECT_ID",
            )
        old = self.repo.summary_get(summary_id)
        if not old:
            raise _S.WBError("NOT_FOUND", "找不到这一版总结", msg_code="err.SUMMARY_NOT_FOUND")
        if str(old.get("project_id") or "") != project_id:
            raise _S.WBError(
                "VALIDATION", "这一版不属于这个项目", msg_code="err.SUMMARY_VERSION_MISMATCH"
            )
        self.repo.summary_set_current(project_id, str(old.get("id") or ""), "video")
        self._write_summary_files(project_id, old)
        return {"summary": old, "restored_from": old.get("version")}
