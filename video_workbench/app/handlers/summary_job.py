"""WorkbenchService handler mixin: summary_job."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.app.jobs import JobContext
    from video_workbench.infra.llm import ChatClient


class SummaryJobMixin:
    def _require_llm(self, task: str = "summary") -> ChatClient:
        client = self._llm_client(task)
        if not client.configured:
            raise _S.WBError(
                "LLM_NOT_CONFIGURED",
                "还没有配置大模型",
                "在 设置 → AI 里填好 base_url / api_key / model 再来",
            )
        return client

    def _summary_frameset(self, ctx: JobContext, project_id: str) -> Any:
        """给总结抽一组画面帧；抽不出来就返回 None，整条总结照旧跑。

        **两条腿的优先级**：源视频在盘上且本地 ffmpeg 成功 -> 本地腿（零回归、不出网）；
        否则走服务端 videoshot 腿（需要 bvid 解 aid），服务端腿有磁盘缓存。两条都失败
        只记日志并返回 None——画面是加分项，不许让总结失败。

        **为什么失败不抛**：用户按下"生成总结"要的是文字稿，不是"因为 ffmpeg 抽帧失败所以
        这条视频不能总结"。

        **为什么本地腿每次重抽、服务端腿可缓存**：本地腿在项目 `frames/` 下开独占子目录、
        抽完只删那一个，不碰父目录的 `thumb.jpg`；服务端腿按 `cache_root/frames/<bvid>`
        共享缓存，写入原子替换，任务收尾绝不 rmtree 共享目录（并发采集会互删）。
        """
        cfg = self.cfg.collect.frames
        if not bool(getattr(cfg, "enabled", False)):
            ctx.log("画面帧已关（设置 → 采集 → 截帧），这次不附画面")
            return None
        project = self.repo.project_get(project_id) or {}
        sources = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        local_error = ""
        if sources:
            source = str(sources[0]["path"])
            duration_ms = int(sources[0].get("duration_ms") or 0)
            out_dir = _S.Path(str(project.get("root_dir") or "")) / "frames"
            try:
                ctx.progress(0.03, "抽画面帧")
                frameset = _S.frames_core.collect(
                    self._ffmpeg,
                    source,
                    cfg,
                    out_dir=out_dir,
                    duration_ms=duration_ms,
                    progress=ctx.log,
                )
            except _S.frames_core.FrameError as exc:
                local_error = str(exc)
                ctx.log(f"本地抽帧失败，改用服务端抽帧：{exc}")
            except Exception as exc:  # noqa: BLE001 - 画面腿任何异常都只降级
                local_error = str(exc)
                ctx.log(f"本地抽帧失败，改用服务端抽帧：{exc}")
            else:
                for note in frameset.notes:
                    ctx.log(f"画面：{note}")
                return frameset
        else:
            # 不走 self._source_file：那句文案是给封面写的（"封面抽不了帧"），
            # 从这里冒出去会让用户以为总结因为封面失败。
            local_error = "这个项目还没有源视频，先下载或导入"

        bvid = str(project.get("bvid") or "").strip()
        if not bvid:
            ctx.log(f"未附画面：{local_error}；服务端抽帧缺少 bvid")
            return None
        aid = project.get("aid")
        if not aid:
            try:
                resolution = self._resolver.resolve(bvid)
                items = list(getattr(resolution, "items", []) or [])
                aid = getattr(items[0], "aid", None) if items else None
            except Exception as exc:  # noqa: BLE001 - 解析失败也只降级
                ctx.log(f"未附画面：{local_error}；服务端抽帧 bvid 解析 aid 失败：{exc}")
                return None
        if not aid:
            ctx.log(f"未附画面：{local_error}；服务端抽帧没有解析出 aid")
            return None
        cache_dir = _S.Path(str(self.cfg.cache_root)) / "frames" / bvid
        try:
            ctx.progress(0.03, "抽画面帧")
            frameset = _S.frames_core.collect_from_api(
                self._gateway,
                _S.frames_core.fetch_sprite,
                aid,
                cfg,
                cache_dir=cache_dir,
                progress=ctx.log,
            )
        except _S.frames_core.FrameError as exc:
            ctx.log(f"未附画面：{local_error}；服务端抽帧失败：{exc}")
            return None
        except Exception as exc:  # noqa: BLE001 - 服务端腿任何异常都只降级
            ctx.log(f"未附画面：{local_error}；服务端抽帧失败：{exc}")
            return None
        for note in frameset.notes:
            ctx.log(f"画面：{note}")
        return frameset

    def _danmaku_payload(
        self, parsed: list[tuple[float, str]], project: dict[str, Any]
    ) -> dict[str, Any]:
        cfg = self.cfg.collect.danmaku
        try:
            cid = int(project.get("cid") or 0)
        except (TypeError, ValueError):
            cid = 0
        return _S.danmaku_core.build_payload(
            parsed,
            cid=cid,
            bvid=str(project.get("bvid") or ""),
            hot_items=int(getattr(cfg, "hot_items", 200) or 200),
            sample_items=int(getattr(cfg, "sample_items", 200) or 200),
            max_items=int(getattr(cfg, "max_items", 800) or 800),
        )

    def _store_danmaku_cache(self, ctx: JobContext, root: str, payload: dict[str, Any]) -> None:
        if not root:
            return
        try:
            _S.danmaku_core.write_cache(root, payload)
        except OSError as exc:
            # 缓存只是加速下一次；写不进去不影响本次已经拿到的弹幕。
            ctx.log(f"弹幕缓存写入失败（不影响本次总结）：{exc}")

    def _summary_danmaku(self, ctx: JobContext, project: dict[str, Any]) -> list[str] | None:
        """自动弹幕：缓存 > 同目录 XML > 公网抓取；任何失败都只记日志并返回 None。"""
        root = str(project.get("root_dir") or "")
        cached = _S.danmaku_core.read_cache(root) if root else None
        if cached:
            items = list(cached.get("items") or [])
            ctx.log(f"已复用本地缓存弹幕 {len(items)} 条")
            return items
        local_items = _S.danmaku_core.read_local_xml(root) if root else []
        if local_items:
            payload = self._danmaku_payload(local_items, project)
            self._store_danmaku_cache(ctx, root, payload)
            ctx.log(f"已从同目录弹幕文件解析 {len(payload['items'])} 条弹幕")
            return list(payload["items"])
        try:
            cid = int(project.get("cid") or 0)
        except (TypeError, ValueError):
            cid = 0
        if not cid:
            ctx.log("未附弹幕：本地视频无 B 站弹幕")
            return None
        try:
            client = self._gateway.client()
            raw = client.get_bytes(_S.danmaku_core.DANMAKU_XML_URL, {"oid": cid})
        except Exception as exc:  # noqa: BLE001 - 弹幕是佐料，抓不到就只降级
            ctx.log(f"弹幕拉取失败，已仅用字幕继续：{exc}")
            return None
        parsed = _S.danmaku_core.parse_bytes(raw)
        if not parsed:
            ctx.log("未附弹幕：该视频没有弹幕或弹幕解析为空")
            return None
        payload = self._danmaku_payload(parsed, project)
        self._store_danmaku_cache(ctx, root, payload)
        ctx.log(
            f"已自动附带 {len(payload['items'])} 条弹幕"
            f"（高频 {payload['hot']} + 时间轴 {payload['sampled']}）"
        )
        return list(payload["items"])

    def _summary_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        project_id = str(payload.get("project_id") or "")
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "找不到这个项目")
        row = self.repo.transcript_get(project_id)
        segments = (row or {}).get("segments") or []
        if not segments:
            raise _S.WBError("CONFLICT", "这条视频还没有字幕", msg_code="err.TRANSCRIPT_REQUIRED")
        client = self._llm_client_for(
            str(payload.get("provider") or ""),
            task="summary",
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
        # 语言只解析一次：日志、跑总结、落 md 三处必须说的是同一件事，各自再算一遍
        # 就会出现"日志说英文、正文是中文"这种没法查的分歧。
        resolved_lang = _S.summarizer.resolve_summary_language(
            str(payload.get("summary_language") or ""),
            self.cfg,
            transcript_language=str((row or {}).get("language") or ""),
            segments=segments,
        )
        ctx.log(f"用 {client.model} 生成总结（角色：{role}）")
        if resolved_lang == "en-US":
            ctx.log("总结语言：英文")
        # extra_prompt 的 None/False 之别在 jobs payload 里保着，交给 summarizer 自己
        # 按配置兜（见 core/summarizer.py 的 extra_prompt_on），这里不预折成 bool。
        want_extra = payload.get("extra_prompt")
        # 画面帧是加分项：抽不出来就是 None，总结照跑（失败原因已经在 ctx.log 里）。
        # 放在分支之前，是因为 refine 也要重抽一次——理由见 summarizer.refine 的 docstring。
        frameset = self._summary_frameset(ctx, project_id)
        # 素材来源跟着项目走（本机 ASR / B站 AI 字幕 / B站人工字幕 / 用户 srt），
        # 它决定提示词里那句「素材类型／可信度」怎么写。判据只有一处：
        # core/summary_source.py，这里不自己判。
        origin = _S.summary_source_mod.origin_of(project)
        # 弹幕是"观众反应"：旧调用显式给的列表优先（向后兼容），否则按开关自动取。
        auto_danmaku: list[str] | None = None
        if str(payload.get("kind")) != "refine":
            supplied = [str(item) for item in (payload.get("danmaku") or []) if str(item).strip()]
            if supplied:
                auto_danmaku = supplied[:400]
                ctx.log(f"附带你提供的 {len(auto_danmaku)} 条弹幕")
            else:
                wanted = payload.get("use_danmaku")
                if wanted is None:
                    wanted = bool(getattr(self.cfg.collect.danmaku, "enabled", False))
                if wanted:
                    auto_danmaku = self._summary_danmaku(ctx, project)
                else:
                    ctx.log("未附弹幕：已关闭自动弹幕")

        if str(payload.get("kind")) == "refine":
            previous = self.repo.summary_get(str(payload.get("previous_id") or ""))
            if not previous:
                raise _S.WBError("CONFLICT", "上一版总结不见了，重新生成一次")
            ctx.log(
                f"按你的要求改第 {previous.get('version')} 版："
                f"{str(payload.get('requirement') or '')[:40]}"
            )
            result = _S.summarizer.refine(
                _S._bundle_project(project),
                segments,
                dict(previous.get("content") or {}),
                str(payload.get("requirement") or ""),
                client=client,
                cfg=self.cfg,
                ctx=ctx,
                role=role,
                model=client.model,
                cache=self.notes,
                task_key=project_id,
                extra_prompt=want_extra,
                frameset=frameset,
                origin=origin,
                summary_language=resolved_lang,
            )
        else:
            result = _S.summarizer.run(
                _S._bundle_project(project),
                segments,
                client=client,
                cfg=self.cfg,
                ctx=ctx,
                role=role,
                danmaku=auto_danmaku,
                model=client.model,
                cache=self.notes,
                task_key=project_id,
                extra_prompt=want_extra,
                frameset=frameset,
                origin=origin,
                summary_language=resolved_lang,
            )
        ctx.check_cancel()
        content = dict(result["summary"])
        # 语言记在这份 content 上，而不是记在副本返回的 summary 里（那是 parity 的逐键
        # 对账对象，多一个键就不是同一个形状）。导出时 to_markdown / note_export 都从
        # 这里取；历史行没有这个键 ⇒ 仍然按中文导出，逐字节不变。
        if resolved_lang == "en-US":
            content["output_language"] = "en-US"
        saved = self.repo.summary_insert(
            project_id,
            content=content,
            content_md=_S.summarizer.to_markdown(content),
            role=str(result.get("role") or role),
            model=str(result.get("model") or client.model),
            usage=result.get("usage") or {},
            status="ready",
        )
        self._write_summary_files(project_id, saved)
        stage = str(project.get("stage") or "new")
        # 只在"还没走到后面"时推进阶段：已经切过片的项目，重出一版总结不该把它
        # 打回 summarized——那会让切片台的数据看起来"还没做"。
        if stage in ("new", "downloaded", "subtitle", "transcribed"):
            self.repo.project_update(project_id, stage="summarized")
        self.events.emit_now("library.changed", {"project_id": project_id, "reason": "summary"})
        return {
            "summary_id": saved.get("id"),
            "version": saved.get("version"),
            "role": result.get("role"),
            "model": result.get("model"),
            "chars": saved.get("chars"),
            "one_line": content.get("one_line", ""),
            "calls": result.get("calls"),
            "notes": result.get("notes") or [],
        }

    def _write_summary_files(self, project_id: str, row: dict[str, Any]) -> list[str]:
        """把一版总结落成 ``summary.json`` + ``summary.md`` 并登记成资产。

        两个文件都写：``.json`` 给程序和版本恢复用，``.md`` 给人看/贴到别处用。
        只写一个的话，用户要么没法直接读，要么下次改版得从 md 反解结构。
        """
        project = self.repo.project_get(project_id) or {}
        root = _S.Path(str(project.get("root_dir") or ""))
        if not str(root):
            return []
        json_path = root / "summary.json"
        md_path = root / "summary.md"
        payload = dict(row.get("content") or {})
        payload.setdefault("version", row.get("version"))
        payload.setdefault("model", row.get("model"))
        payload.setdefault("role", row.get("role"))
        # 版本另存一份，避免"再出一版把上一版覆盖掉"——磁盘上只有最新版是有意的，
        # 历史在库里；但每次覆盖前先把旧文件留个档，用户手动翻找时不至于全丢。
        history = root / "summary.v{}.json".format(int(row.get("version") or 1))
        try:
            root.mkdir(parents=True, exist_ok=True)
            json_path.write_text(
                _S.json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            md_path.write_text(str(row.get("content_md") or ""), encoding="utf-8")
            history.write_text(_S.json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError as exc:
            raise _S.WBError("IO", "总结写入失败", str(exc)) from exc
        paths = [str(md_path), str(json_path)]
        for path in (md_path, json_path):
            self.repo.asset_upsert(
                project_id,
                "summary",
                str(path),
                bytes=path.stat().st_size if path.exists() else None,
            )
        return paths
