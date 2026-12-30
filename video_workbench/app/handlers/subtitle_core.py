"""WorkbenchService handler mixin: subtitle_core."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any
    from video_workbench.infra.llm import ChatClient


class SubtitleCoreMixin:
    def subtitle_get(self, project_id: str = "") -> dict[str, Any]:
        """一次给全：段、质检、统计。编辑器首屏只发一个请求。"""
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        row = self.repo.transcript_get(project_id) or {}
        segments = _S.subtitles.normalize(row.get("segments") or [])
        translations: list[dict[str, str]] = []
        seen_langs: set[str] = set()
        for r in self.repo.subtitle_list(project_id):
            if r.get("kind") != "translation":
                continue
            lang = str(r.get("language") or "").strip()
            if not lang or lang in seen_langs:
                continue
            seen_langs.add(lang)
            translations.append(
                {
                    "language": lang,
                    "status": str(r.get("status") or "draft"),
                }
            )
        source = next(
            (a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"), {}
        )
        return {
            "cleared": False,
            "project_id": project_id,
            "title": project.get("title"),
            # 字幕台要一次 RPC 就拿齐视频预览路径与时长：source_path 为空时
            # 前端退回 library.get 的资产列表；duration_ms 供播放器显示总长。
            "source_path": self._source_file_or_empty(project_id),
            "duration_ms": int(source.get("duration_ms") or 0),
            "has_transcript": bool(row),
            "language": row.get("language") or "",
            "model": row.get("model") or "",
            "segments": segments,
            "translations": translations,
            "pending_optimize": self._pending_optimize_summary(project_id, segments),
            "pending_split": self._pending_split_summary(project_id, segments),
            "qc": _S.subtitles.qc(segments),
            "stats": _S.subtitles.stats(segments),
        }

    def subtitle_save(
        self, project_id: str = "", segments: list[dict[str, Any]] | None = None
    ) -> dict[str, Any]:
        """整份保存。前端自动保存走这条；编辑动作走 ``subtitle.op``。

        整份保存不做语义校验，只做结构归一——它是"用户已经完成的编辑结果"的落盘
        通道，服务端再校验一遍语义只会把用户的合法状态判成错。
        """
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        items = _S.subtitles.normalize(segments or [])
        if not items:
            raise _S.WBError(
                "VALIDATION",
                "字幕为空，保存会把已有字幕清掉",
                msg_code="err.SUBTITLE_EMPTY",
            )
        self._store_subtitles(project_id, items)
        return {
            "project_id": project_id,
            "count": len(items),
            "qc": _S.subtitles.qc(items),
            "stats": _S.subtitles.stats(items),
        }

    def subtitle_op(self, project_id: str = "", op: str = "", **kw: Any) -> dict[str, Any]:
        """语义编辑：一条 RPC 表达一个编辑意图，服务端算完再返回全量结果。

        支持的操作与必填字段：

        ==================  ==========================================
        ``update``          segment_id, text
        ``split``           segment_id, at_ms
        ``merge``           segment_ids（必须是相邻段）
        ``shift``           offset_ms, segment_ids（空=整份）
        ``replace``         pattern, replacement, regex, case_sensitive
        ``delete``          segment_ids
        ``insert``          segment（含 start_ms/end_ms/text）
        ==================  ==========================================
        """
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        row = self.repo.transcript_get(project_id)
        if not row:
            raise _S.WBError(
                "NOT_FOUND", "这条视频还没有字幕，先转录", msg_code="err.TRANSCRIPT_MISSING"
            )
        current = _S.subtitles.normalize(row.get("segments") or [])

        try:
            hits = 0
            if op == "update":
                items = _S.subtitles.update_text(
                    current, str(kw.get("segment_id") or ""), str(kw.get("text") or "")
                )
            elif op == "split":
                items = _S.subtitles.split(
                    current, str(kw.get("segment_id") or ""), int(kw.get("at_ms") or 0)
                )
            elif op == "merge":
                items = _S.subtitles.merge(current, kw.get("segment_ids") or [])
            elif op == "shift":
                items = _S.subtitles.shift(
                    current, int(kw.get("offset_ms") or 0), kw.get("segment_ids") or None
                )
            elif op == "replace":
                items, hits = _S.subtitles.replace_text(
                    current,
                    str(kw.get("pattern") or ""),
                    str(kw.get("replacement") or ""),
                    regex=bool(kw.get("regex")),
                    ids=kw.get("segment_ids") or None,
                    case_sensitive=kw.get("case_sensitive") is not False,
                )
            elif op == "delete":
                items = _S.subtitles.delete(current, kw.get("segment_ids") or [])
            elif op == "insert":
                payload = dict(kw.get("segment") or {})
                if not payload.get("text"):
                    raise ValueError("新段要有文本")
                payload.setdefault("start_ms", 0)
                payload.setdefault("end_ms", int(payload["start_ms"]) + 1000)
                items = _S.subtitles.insert(current, payload)
            else:
                raise _S.WBError("VALIDATION", f"不认识的字幕操作：{op}")
        except KeyError as exc:
            raise _S.WBError("NOT_FOUND", f"找不到这一段：{exc.args[0] if exc.args else ''}") from exc
        except ValueError as exc:
            raise _S.WBError("VALIDATION", str(exc)) from exc

        self._store_subtitles(project_id, items)
        return {
            "project_id": project_id,
            "op": op,
            "hits": hits,
            "segments": items,
            "qc": _S.subtitles.qc(items),
            "stats": _S.subtitles.stats(items),
        }

    def _llm_client(self, task: str = "subtitle") -> ChatClient:
        """取模型客户端：**服务商和模型都由 ``llm.tasks.<task>`` 决定**。

        这里不再自己拼 ``client.model = override``。以前只能覆盖模型名、地址永远是
        那一家；现在取值走 ``config.resolve_task_model`` 一个入口，
        ``tasks.vision = "bigmodel/glm-4.5v"`` 才会真的打到 GLM 而不是 DeepSeek。
        """
        return _S.ChatClient.from_config(self.cfg, task=task)

    def _llm_client_for(
        self,
        provider: str = "",
        base_url: str = "",
        api_key: str = "",
        task: str = "",
        model: str = "",
    ):
        """按界面上**当前**的地址/密钥造客户端，允许它们还没保存。

        设置页的用法是「敲完地址和密钥、还没点保存，就直接点测试连接 / 获取可用模型」。
        磁盘上的配置那会儿还是旧的（甚至是空的），所以这里把配置**拷一份**再改副本：
        既能让这次请求用上新填的值，又不会把 self.cfg 改脏——用户随后点「放弃改动」时，
        内存里的配置必须跟磁盘一致，否则界面回显与文件对不上。
        """
        base_url = (base_url or "").strip()
        if base_url:
            from urllib.parse import urlsplit
            parts = urlsplit(base_url)
            if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
                raise _S.WBError("VALIDATION", "大模型 base_url 只允许 http:// 或 https://", base_url)
        api_key = (api_key or "").strip()
        if provider:
            # 指名了某一家的情形，**不许**静默退到「当前生效服务商」：
            # 用户看着「本机 gateway」这张卡点「获取可用模型」，实际却打到了另一家的地址，
            # 报出来是「被 CDN 拦了」——排查方向全错。地址空就直接说这张卡缺地址。
            card = _S.find_provider(self.cfg.llm, provider)
            if card is None:
                raise _S.WBError(
                    "LLM_NOT_CONFIGURED",
                    f"找不到服务商「{provider}」（可能是刚删掉还没保存）",
                    "刷新页面后重试；或先在卡片里保存这家",
                )
            if not base_url and not (card.base_url or "").strip():
                raise _S.WBError(
                    "LLM_NOT_CONFIGURED",
                    f"「{card.name or card.id}」还没填 API 地址",
                    "填好地址和密钥再点；本机网关的地址形如 http://127.0.0.1:8080/v1",
                )
            if not api_key and not (card.api_key or "").strip():
                raise _S.WBError(
                    "LLM_NOT_CONFIGURED",
                    f"「{card.name or card.id}」还没填 API Key",
                    "填好再点",
                )
        if not base_url and not api_key and not provider:
            client = self._llm_client(task)
            if model:
                # 只选了模型、没指名服务商：还是这条早退路径，但模型照样要换
                client.model = model
            return client
        cfg = _S.copy.deepcopy(self.cfg)
        card = _S.find_provider(cfg.llm, provider) if provider else None
        if card is not None:
            if base_url:
                card.base_url = base_url
            if api_key:
                card.api_key = api_key
        else:
            # 没指名哪一家：改「当前生效那张卡」+ 扁平字段两处。
            # 只改扁平字段是不够的——``resolve_task_model`` 优先用生效卡里的地址，
            # 于是「界面上填了新地址、点测试连接」实际打到的还是老地址。
            if base_url:
                cfg.llm.base_url = base_url
            if api_key:
                cfg.llm.api_key = api_key
            try:
                from video_workbench.config import resolve_task_model

                target, _ = resolve_task_model(cfg.llm, task)
                if target is not None:
                    if base_url:
                        target.base_url = base_url
                    if api_key:
                        target.api_key = api_key
            except Exception:  # noqa: BLE001 - 取不到就退回扁平字段，不因这个把请求打死
                pass
        client = _S.ChatClient.from_config(cfg, provider=provider, task=task)
        if model:
            # 「这一次用哪个模型」是调用方的显式选择，优先级高于任务映射与默认模型
            client.model = model
        return client

    def llm_test(
        self, provider: str = "", model: str = "", base_url: str = "", api_key: str = ""
    ) -> dict[str, Any]:
        """设置页的「测试连接」。失败必须说清是没配还是连不上。

        ``provider`` 指名某张服务商卡（卡片右下角那个按钮）；留空就用当前生效那家。
        打的是这家自己的地址与密钥，不借当前生效服务商的配置——
        否则「新加的一家没填 key」会被误测成能通过。
        """
        client = self._llm_client_for(
            provider, base_url, api_key, task="" if provider else "subtitle"
        )
        if model:
            client.model = model
        # 注入的客户端不一定是 ChatClient（测试用桩、以后可能有别的实现），
        # 所以取属性一律用 getattr——直接点会撞 AttributeError，报成「内部错误」，
        # 跟真实原因（桩没有这个字段）隔着一层，最难查。
        who = str(getattr(client, "provider_name", "") or "")
        if not client.configured:
            raise _S.WBError(
                "LLM_NOT_CONFIGURED",
                "这家服务商还没配置完整" + (f"：{who}" if who else ""),
                "在 设置 → 模型 对应的服务商卡上补齐 API 地址、密钥与模型名再来测试",
            )
        started = _S.time.time()
        try:
            reply = client.chat(
                [
                    {"role": "system", "content": "你是一个连接测试。只回复 OK。"},
                    {"role": "user", "content": "ping"},
                ],
                temperature=0.0,
                # 推理型模型（gateway 的 auto/*、deepseek-reasoner）会先把预算花在思考上，
                # 给 8 个 token 的话正文必然是空的——「测试连接」会把好模型判成坏的。
                max_tokens=512,
            )
        except _S.ChatError as exc:
            raise _S.WBError(_S._llm_code(exc), str(exc), getattr(exc, "detail", "")) from exc
        # 「要求关思考却仍在思考」是端点不认参数，跟正文空不空无关：正文回了 OK
        # 也照样要告警，否则用户只看到「测试通过」，钱全花在思考上却没人说。
        warning = ""
        think = _S.thinking_warning(client)
        if think:
            warning = str(think.get("message") or "")
        elif int(getattr(client, "reasoning_tokens", 0) or 0) > 0 and not (reply or "").strip():
            warning = "模型把输出预算全花在思考上了，正文为空"
        elif bool(getattr(client, "thinking_fallback", False)):
            warning = "端点不支持思维链参数，已自动回退到普通请求"
        return {
            "ok": True,
            "model": client.model,
            "base_url": client.base_url,
            # 回显服务商名：界面上「测试的是哪张卡」必须写清楚，
            # 不然多服务商之后延迟数字对不上号。
            "provider": who,
            "latency_ms": int((_S.time.time() - started) * 1000),
            "reply": (reply or "").strip()[:40],
            # 推理型模型即使正文回了 OK，也可能把预算全烧在思考上；这三个读数是
            # 「设置页为什么显示得慢/为什么正文是空的」唯一的现场证据。
            "reasoning_tokens": int(getattr(client, "reasoning_tokens", 0) or 0),
            "thinking_protocol": str(getattr(client, "thinking_protocol", "") or ""),
            "thinking_fallback": bool(getattr(client, "thinking_fallback", False)),
            # 结构化那条（code/reasoning_tokens/message）原样给出，界面要显示细节时不用再拆字符串。
            "thinking_warning": think,
            "warning": warning,
        }

    def llm_models(
        self, provider: str = "", base_url: str = "", api_key: str = ""
    ) -> dict[str, Any]:
        """「获取可用模型」：问这家密钥能用哪些模型。

        和 ``llm.test`` 一样指名某张卡（界面上的按钮长在卡片里）。区别是
        **不需要模型名**——用户点它的时候正是还不知道有哪些模型，所以这里
        只校验地址 + 密钥，不借 ``require()``。

        码由 ``_llm_code`` 决定：``LLM_NOT_CONFIGURED`` 原样透出（界面要显示
        「这家还没填地址/密钥」），``LLM_AUTH`` / ``LLM_BAD_REQUEST`` /
        ``LLM_TIMEOUT`` / ``NETWORK`` 这几个已经分类好的也原样透出，好让界面按
        类型给不同的下一步（换密钥 / 改地址 / 等会儿再试），而不是一律「模型调用失败」。
        其余折成 ``LLM_ERROR`` + 原始文案。文案本身不丢：401 说密钥、网络说连不上。
        """
        client = self._llm_client_for(provider, base_url, api_key)
        who = str(getattr(client, "provider_name", "") or "")
        try:
            models = client.list_models()
        except _S.ChatError as exc:
            raise _S.WBError(_S._llm_code(exc), str(exc), getattr(exc, "detail", "")) from exc
        return {
            "provider": who,
            "base_url": client.base_url,
            "models": models,
            "count": len(models),
        }

    def llm_local_probe(self, ollama_url: str = "", lmstudio_url: str = "") -> dict[str, Any]:
        """本机模型探测：Ollama 与 LM Studio 同时问一遍（零 key）。

        界面上的用法是首次启动向导 / 设置页里那张「本机模型」卡片：用户没填任何
        地址密钥，程序自己去看这两家有没有在跑。语义与网络细节全在
        ``infra.llm.probe_local_models``（并发、超时、回环校验都在那边，这里只做
        编排）——两处各写一遍探测就是两套真相。

        ``ollama_url`` / ``lmstudio_url`` 是给测试注入的假端点；不传就走默认
        回环地址或 ``WB_OLLAMA_PROBE_URL`` / ``WB_LMSTUDIO_PROBE_URL``。
        **注入值同样要过回环校验**：否则这个口就成了任意地址的 SSRF 跳板。

        不抛：连不上是本机常态（用户根本没装），报 ``reachable=false`` + ``error``。
        """
        return _S.probe_local_models(
            ollama_url=str(ollama_url or ""),
            lmstudio_url=str(lmstudio_url or ""),
            proxy=str(self.cfg.download.proxy or ""),
        )

    def _parse_allow_no_words(self, value: bool | str | None) -> bool:
        """把 allow_no_words 的三种入参收成一个布尔。

        None/空串＝跟随配置；bool 原样；字符串认 estimate/true/1/yes 与
        skip/false/0/no，其它值直接报错——RPC 参数里混进别的词时静默当成 False
        会让用户以为开关没生效。
        """
        if value is None:
            return bool(getattr(self.cfg.subtitle, "split_allow_no_words", False))
        if isinstance(value, bool):
            return value
        text = str(value).strip().lower()
        if not text:
            return bool(getattr(self.cfg.subtitle, "split_allow_no_words", False))
        if text in ("estimate", "true", "1", "yes"):
            return True
        if text in ("skip", "false", "0", "no"):
            return False
        raise _S.WBError(
            "VALIDATION",
            "allow_no_words 只能是 true / false / estimate / skip",
            f"收到的是 {value!r}",
        )

    def _sync_subtitle_cache(self) -> None:
        """把字幕缓存的开关/有效期对齐到配置。每次用之前同步一次，改配置不用重启。"""
        cache = getattr(self, "subtitle_cache", None)
        if cache is None:
            return
        cache.enabled = bool(getattr(self.cfg.subtitle, "cache_enabled", True))
        cache.ttl_days = int(getattr(self.cfg.subtitle, "cache_ttl_days", 7) or 7)

    def _subtitle_execution(self, task: str = "refine") -> dict[str, Any]:
        """按当前服务商档位算并发/批量/是否本机 GPU。配置坏了就退默认档，不让界面起不来。"""
        try:
            provider, _model = _S.resolve_task_model(self.cfg.llm, task)
            return dict(_S.resolve_provider_execution(provider, getattr(self.cfg, "subtitle", None)))
        except Exception:  # noqa: BLE001 - 档位解析失败只该降级，不该冒泡到装配期
            return {
                "profile": "cloud_standard",
                "thinking_protocol": "auto",
                "concurrency": 3,
                "optimize_batch_size": 25,
                "translate_batch_size": 10,
                "json_mode": False,
                "allow_empty_key": False,
                "local_gpu": False,
            }

    def _subtitle_reference(
        self,
        project_id: str,
        items: list[dict[str, Any]],
        client: Any,
        extra_context: str = "",
    ) -> tuple[str, Any]:
        """取「专名 + 补充背景」参考块与字幕缓存。参考块是增益不是前置条件，失败就降级。"""
        project = self.repo.project_get(project_id) or {}
        self._sync_subtitle_cache()
        cache = getattr(self, "subtitle_cache", None)
        try:
            info = _S.subtitle_context.extract_context(
                items,
                client,
                title=str(project.get("title") or ""),
                description=str(project.get("description") or ""),
                extra_context=extra_context,
                cache=cache,
                auto_glossary=bool(getattr(self.cfg.subtitle, "auto_glossary", True)),
                glossary=list(getattr(self.cfg.subtitle.translate, "glossary", None) or []),
            )
            return _S.subtitle_context.format_reference_block(info), cache
        except Exception as exc:  # noqa: BLE001 - 专名识别是可选增益
            self.events.toast(f"专名参考没取到，按无参考继续：{exc}", "warning")
            return extra_context, cache

    def subtitle_cache_stats(self) -> dict[str, Any]:
        """字幕 AI 缓存占用。"""
        cache = self.subtitle_cache
        try:
            stats = cache.stats()
        except Exception as exc:  # noqa: BLE001 - 统计失败要能说人话
            raise _S.WBError("CACHE_ERROR", f"缓存统计失败：{exc}") from exc
        return {"root": str(cache.root), **stats}

    def subtitle_cache_clear(self) -> dict[str, Any]:
        """清空字幕 AI 缓存。"""
        cache = self.subtitle_cache
        try:
            cleared = cache.clear()
        except Exception as exc:  # noqa: BLE001 - 清理失败要能说人话
            raise _S.WBError("CACHE_ERROR", f"缓存清理失败：{exc}") from exc
        return {"root": str(cache.root), **cleared}

    def _snapshot_path(self, project_id: str) -> Path:
        project = self.repo.project_get(project_id) or {}
        root = _S.Path(str(project.get("root_dir") or ""))
        return root / "transcript.prev.json"

    def _write_snapshot(
        self,
        project_id: str,
        items: list[dict[str, Any]],
        *,
        reason: str = "subtitle.optimize",
    ) -> Path:
        """在项目目录里留一份改前副本。放在媒体目录而不是临时目录，是为了用户自己也能翻。"""
        path = self._snapshot_path(project_id)
        payload = {
            "at": _S.time.strftime("%Y-%m-%dT%H:%M:%S"),
            "reason": reason,
            "segments": items,
        }
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(_S.json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError as exc:
            self.events.toast(f"优化前快照没写成：{exc}", "warning")
        return path

    def subtitle_rollback(self, id: str = "") -> dict[str, Any]:
        """回到上一次「应用」之前。只保留一层，够用且不会让人猜。"""
        if not id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        path = self._snapshot_path(id)
        if not path.is_file():
            raise _S.WBError("NOT_FOUND", "没有找到可回滚的版本")
        try:
            payload = _S.json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise _S.WBError("INTERNAL", "快照文件读不出来", str(exc)) from exc
        items = _S.subtitles.normalize(payload.get("segments") or [])
        if not items:
            raise _S.WBError("CONFLICT", "快照是空的，无法回滚")
        self._store_subtitles(id, items)
        self.events.emit("library.changed", {"project_id": id, "reason": "subtitle.rollback"})
        return {
            "project_id": id,
            "segments": items,
            "qc": _S.subtitles.qc(items),
            "stats": _S.subtitles.stats(items),
            "restored_at": payload.get("at") or "",
        }
