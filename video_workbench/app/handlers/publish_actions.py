"""WorkbenchService handler mixin: publish_actions."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any


class PublishActionsMixin:
    def publish_preview(
        self, project_id: str, summary_id: str = "", confirmed: bool = False
    ) -> dict[str, Any]:
        project = self._publish_project(project_id)
        record = self._publish_content(project_id, summary_id)
        draft = _S.publisher_core.build_draft(
            project,
            record.get("content") or {},
            disclose=self.cfg.publish.disclose_ai,
        )
        draft["summary_id"] = record.get("id", "")
        draft["version"] = record.get("version", 1)
        note_row = self.repo.publish_for_project(project_id)
        draft["note"] = _S.publisher_core.row_view(note_row)
        draft["video"] = self._publish_video_view(project)
        draft["gates"] = self._publish_gates(
            draft, project=project, note=note_row or {}, confirmed=confirmed
        )
        return draft

    def publish_note(
        self,
        project_id: str,
        note_pk: str = "",
        summary_id: str = "",
        title: str = "",
        summary: str = "",
        content: str = "",
        video: str = "",
        bvid: str = "",
        aid: str = "",
    ) -> dict[str, Any]:
        project = self._publish_project(project_id)
        if note_pk:
            # 草稿行是按 id 更新的。id 若属于另一个项目，这次「保存」会把那个项目的
            # 草稿标题/摘要/正文整份覆盖掉（D1：跨项目覆盖）。
            target = self.repo.publish_get(note_pk)
            if target and str(target.get("project_id") or "") != str(project_id):
                raise _S.WBError("CONFLICT", "这份草稿属于另一个视频，不能在这里覆盖")
        record = self._publish_content(project_id, summary_id)
        if str(video).strip() or str(bvid).strip() or str(aid).strip():
            project = self._bind_publish_video(project, video=video, bvid=bvid, aid=aid)
        draft = _S.publisher_core.build_draft(
            project,
            record.get("content") or {},
            disclose=self.cfg.publish.disclose_ai,
            title=title,
        )
        # 用户手改过正文时以他的为准：Delta 是他能看到的最终形态，
        # 拿 Markdown 覆盖回去等于把他的编辑丢掉。
        use_content = content.strip() or draft["content"]
        draft["content"] = use_content
        draft["content_text"] = _S.publisher_core.plain_text(use_content)
        draft["chars"] = _S.publisher_core.count_chars(draft["content_text"])
        if not draft["content_text"].strip():
            draft["warnings"].append("正文是空的")
        _S.publisher_core.check_draft(draft)
        row = self.repo.publish_note_upsert(
            project_id,
            bvid=str(project.get("bvid") or ""),
            aid=self._publish_aid(project),
            title=draft["title"],
            summary=draft["summary"],
            content=use_content,
            note_pk=note_pk,
        )
        self.events.emit_now("publish.updated", {"project_id": project_id, "status": "draft"})
        view = _S.publisher_core.row_view(row)
        return {
            "note": view,
            "draft": draft,
            "warnings": draft["warnings"],
            "video": self._publish_video_view(project),
            "gates": self._publish_gates(view, project=project, note=row, confirmed=True),
        }

    def publish_records(self, limit: int = 50) -> dict[str, Any]:
        """发过 / 撤过 / 发失败的记录（草稿不算，草稿在草稿列表里）。"""
        rows = self.repo.publish_records(limit=max(1, min(200, int(limit))))
        records = [_S.publisher_core.record_view(row) for row in rows]
        counts = {"published": 0, "withdrawn": 0, "failed": 0}
        for row in records:
            key = str((row or {}).get("status") or "")
            if key in counts:
                counts[key] += 1
        return {"records": [row for row in records if row], "counts": counts, "total": len(rows)}

    def publish_list(self, project_id: str = "") -> dict[str, Any]:
        """左栏「草稿」列表：**只回草稿**。

        发过 / 撤过的行属于发布记录（`publish.records`），混进草稿列表会让人
        以为它们还能改——点开一看正文早就发出去了，改它也只改本地。
        """
        rows = [
            row
            for row in self.repo.publish_list(project_id)
            if str(row.get("status") or "draft") == "draft"
        ]
        return {
            "notes": [_S.publisher_core.row_view(row) for row in rows],
            "limits": self._publish_limits(),
        }

    def publish_get(self, id: str = "", confirmed: bool = False) -> dict[str, Any]:
        row = self.repo.publish_get(id)
        if not row:
            raise _S.WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        project = self._with_publish_video(
            self.repo.project_get(str(row.get("project_id", ""))) or {}
        )
        view = _S.publisher_core.row_view(row)
        view["project_title"] = project.get("title", "")
        view["up_name"] = project.get("up_name", "")
        return {
            "note": view,
            "limits": self._publish_limits(),
            "video": self._publish_video_view(project),
            "gates": self._publish_gates(view, project=project, note=row, confirmed=confirmed),
        }

    def publish_delete(self, id: str = "") -> dict[str, Any]:
        """只删本地草稿行。

        守卫只看一件事：**这条记录有没有真的发出去过**。发出去的笔记在 B站 上
        还挂着，删掉本地这一行只会让界面再也找不到它（撤回也撤回不了），
        所以已发布/已撤回的记录必须留着。状态是 failed 的照删 —— 那行本来就
        只说明"发失败了"，没有对应的线上对象。
        """
        row = self.repo.publish_get(id) if id else None
        if not row:
            raise _S.WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        status = str(row.get("status") or "draft")
        if status in ("published", "withdrawn"):
            raise _S.WBError(
                "CONFLICT",
                "这条已经发到 B站 了，本地记录不能删；要下架请先「撤回笔记」",
            )
        removed = self.repo.publish_delete(id)
        if not removed:
            raise _S.WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        self.events.emit_now("publish.updated", {"project_id": "", "status": "deleted"})
        return {"removed": removed}

    def publish_publish(self, id: str, confirmed: bool = False) -> dict[str, Any]:
        """把草稿发成笔记。这是全应用唯一不可撤销的动作。

        并发保护：拿到锁才算数。非阻塞——第二个请求立刻拿到 CONFLICT，
        而不是排队等着把同一份草稿再发一遍。
        """
        if not self._publish_lock.acquire(blocking=False):
            raise _S.WBError("CONFLICT", "上一次发布还没返回，等它结束再试")
        try:
            return self._publish_publish_locked(id, confirmed)
        finally:
            self._publish_lock.release()

    def _publish_publish_locked(self, id: str, confirmed: bool = False) -> dict[str, Any]:
        row = self.repo.publish_get(id)
        if not row:
            raise _S.WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        status = str(row.get("status") or "draft")
        if status == "published":
            raise _S.WBError(
                "CONFLICT",
                f"这条已经发过了（note_id={row.get('note_id') or '未知'}）",
            )
        if not confirmed:
            raise _S.WBError(
                "CONFLICT",
                "还没勾「我已阅读并确认」，这条不发布",
                msg_code="err.PUBLISH_ACK_REQUIRED",
            )

        project = self._with_publish_video(
            self.repo.project_get(str(row.get("project_id", ""))) or {}
        )
        view = _S.publisher_core.row_view(row)
        gates = self._publish_gates(view, project=project, note=row, confirmed=True)
        if not gates.get("ready"):
            blocked = [g for g in gates.get("gates", []) if g.get("status") != "ok"]
            reason = "；".join(
                f"{g.get('label')}：{g.get('reason') or g.get('status')}" for g in blocked
            )
            raise _S.WBError(
                "CONFLICT",
                f"门禁没过，先处理这几项：{reason}",
                detail=_S.json.dumps(gates, ensure_ascii=False),
                msg_code="err.PUBLISH_GATE_BLOCKED",
            )

        # aid 缺了就地补：老草稿（2026-11-07 之前存的）这一列必然是空的，
        # 而发布必须拿 aid 当 oid。补不到才报错，且报错里说清楚"哪个项目"。
        aid = row.get("aid") or self._publish_aid(project)
        if not aid:
            raise _S.WBError(
                "CONFLICT",
                "这个视频没有 aid（av 号），发不了笔记。"
                "项目目录里也找不到 source.wb.json，重新下载这一集会把它补上。",
            )
        if aid != row.get("aid"):
            # 顺手补回草稿行，下次发布不用再走一遍解析
            self.repo.publish_note_upsert(
                str(row.get("project_id") or ""),
                bvid=str(row.get("bvid") or ""),
                aid=aid,
                title=str(row.get("title") or ""),
                summary=str(row.get("summary") or ""),
                content=str(row.get("content") or ""),
                note_pk=str(row.get("id") or ""),
            )
            row = self.repo.publish_get(str(row.get("id") or "")) or row

        try:
            client = self._gateway.client()
        except _S.WBError as exc:
            raise _S.WBError(exc.code, f"登录态用不了：{exc.message}", detail=exc.detail) from exc

        try:
            out = _S.publisher_core.post_note(
                client,
                {
                    "aid": row.get("aid"),
                    "title": row.get("title"),
                    "summary": row.get("summary"),
                    "content": row.get("content"),
                },
                auto_comment=bool(self.cfg.publish.auto_comment),
                on_retry=lambda msg: self.events.emit_now(
                    "app.toast", {"level": "info", "text": msg}
                ),
            )
        except _S.WBError as exc:
            # 失败**保留草稿**：用户改两个字就能重发，不该让他从总结重来一遍
            self.repo.publish_set_status(id, "failed", error=exc.message)
            self.events.emit_now(
                "publish.updated", {"id": id, "status": "failed", "error": exc.message}
            )
            raise

        self.repo.publish_set_status(id, "published", note_id=out.get("note_id") or "")
        bvid = str(row.get("bvid") or "")
        self.events.emit_now("publish.updated", {"id": id, "status": "published"})
        return {
            "note": _S.publisher_core.row_view(self.repo.publish_get(id)),
            "note_id": out.get("note_id") or "",
            "attempts": out.get("attempts", 1),
            "url": f"https://www.bilibili.com/video/{bvid}" if bvid else "",
        }

    def publish_withdraw(self, id: str) -> dict[str, Any]:
        """撤回已发布的笔记（按 note_id 删）。"""
        row = self.repo.publish_get(id)
        if not row:
            raise _S.WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        if str(row.get("status") or "") != "published":
            raise _S.WBError("CONFLICT", "只有已发布的笔记才能撤回")
        if not row.get("note_id"):
            raise _S.WBError("CONFLICT", "这条记录没有 note_id，撤不回来（可能是发布时没拿到）")

        try:
            client = self._gateway.client()
        except _S.WBError as exc:
            raise _S.WBError(exc.code, f"登录态用不了：{exc.message}", detail=exc.detail) from exc

        aid = row.get("aid") or self._publish_aid(
            self._with_publish_video(self.repo.project_get(str(row.get("project_id", ""))) or {})
        )
        _S.publisher_core.withdraw_note(client, aid=aid, note_id=str(row["note_id"]))
        self.repo.publish_set_status(id, "withdrawn")
        self.events.emit_now("publish.updated", {"id": id, "status": "withdrawn"})
        return {
            "note": _S.publisher_core.row_view(self.repo.publish_get(id)),
            "note_id": str(row.get("note_id")),
        }

    def publish_regenerate(self, id: str, part: str = "all") -> dict[str, Any]:
        """按当前项目的最新总结重算标题与正文（**不落库**）。

        摘要字段已下线（2026-11-07），所以这里只剩两种用法：

        - `part="title"`：用户对正文满意、只想换标题 —— 标题取最新的，
          正文沿用库里那一份（他可能已经手改过）。
        - `part="all"`（或其它值）：标题与正文都按最新总结重写。
        """
        row = self.repo.publish_get(id)
        if not row:
            raise _S.WBError("NOT_FOUND", "草稿不存在", msg_code="err.PUBLISH_DRAFT_NOT_FOUND")
        project = self._with_publish_video(
            self.repo.project_get(str(row.get("project_id", ""))) or {}
        )
        record = self.repo.summary_latest(str(row.get("project_id", "")))
        if not record:
            raise _S.WBError(
                "CONFLICT",
                "这个项目还没有总结，重新生成也没有素材",
                msg_code="err.PUBLISH_SUMMARY_REQUIRED",
            )
        fresh = _S.publisher_core.build_draft(
            project,
            record.get("content") or {},
            disclose=self.cfg.publish.disclose_ai,
        )
        # 库里那份可能还带着老版本写进去的注意事项（2026-11-07 之前落的行）。
        # 读出来先洗一遍：否则「只换标题」会把那段又塞回预览，用户看着不对再点保存，
        # 就等于把已经下线的字段偷偷复活了一次。
        keep_content = _S.publisher_core.strip_caution_lines(str(row.get("content", "") or ""))
        draft = fresh
        if part == "title" and keep_content.strip():
            # 只换标题（拿最新总结的），正文保留用户已经编辑过的版本
            draft = dict(fresh)
            draft["title"] = fresh["title"]
            text = _S.publisher_core.plain_text(keep_content)
            draft["content"] = keep_content
            draft["content_text"] = text
            draft["chars"] = _S.publisher_core.count_chars(text)
            draft["title_chars"] = len(str(draft["title"] or ""))
        draft["note"] = _S.publisher_core.row_view(row)
        draft["summary_id"] = record.get("id", "")
        draft["version"] = record.get("version", 1)
        draft["video"] = self._publish_video_view(project)
        return {
            "draft": draft,
            "part": part,
            "gates": self._publish_gates(draft, project=project, note=row),
        }

    def _publish_gates(
        self,
        draft: dict[str, Any],
        *,
        project: dict[str, Any] | None = None,
        note: dict[str, Any] | None = None,
        confirmed: bool = False,
        logged_in: bool | None = None,
    ) -> dict[str, Any]:
        """算三道门禁的当前状态。

        只做本地能判断的部分：登录态读本地凭证（不发请求），"视频还能不能访问"
        要发布那一刻才知道，所以它给 ``todo``，界面上照实写"发布时再确认"。
        """
        project = project or {}
        bvid = str(project.get("bvid", "") or (note or {}).get("bvid", "") or "")
        published = self.repo.publish_published(bvid) if bvid else []
        published_note = next(
            (row for row in published if str(row.get("id", "")) != str((note or {}).get("id", ""))),
            None,
        )
        # 限流按**账号**算，不按视频算：B站 的 60 秒间隔是防连发，
        # 只盯同一个 bvid 的话，换个视频就能绕过去——那个限制等于没做。
        # 重复检查仍然只看同一个 bvid（上面那份 published）。
        last_publish_at = ""
        for row in self.repo.publish_published():
            stamp = str(row.get("published_at", "") or "")
            if stamp > last_publish_at:
                last_publish_at = stamp
        if logged_in is None:
            logged_in = self._gateway.is_logged_in()
        return _S.publisher_core.gate_report(
            draft,
            project=project,
            note=note or {},
            published_note=published_note,
            last_publish_at=last_publish_at,
            min_interval_seconds=self.cfg.publish.min_interval_seconds,
            confirmed=confirmed,
            logged_in=logged_in,
        )

    def _publish_limits(self) -> dict[str, int]:
        # 摘要字段已下线（2026-11-07）：界面上不再有摘要输入框，这里也不再回上限。
        return {"title": _S.publisher_core.TITLE_MAX}

    def _publish_aid(self, project: dict[str, Any]) -> int | None:
        """这个项目的 aid（av 号）。三条腿按代价从低到高走。

        为什么必须在这里兜底：`wb_project.aid` 历史上**从来没被写过**——
        下载 worker 组装项目字段时把解析器给的 aid 丢了（sidecar 里其实有）。
        于是发布一律死在「这条草稿没有 aid，定位不到视频」，
        而门禁只看 bvid，界面上三道门全绿，用户点下去只得到一句看不懂的报错。

        1. 项目行里的 aid（新下载的项目会有）；
        2. 项目目录下的 `source.wb.json`（老项目都有，里面写着 aid）；
        3. 拿 bvid 现问一次解析器（最贵，只在上面两条都空时才走）。
        """
        project = project or {}
        aid = project.get("aid")
        if aid:
            return int(aid)
        root = str(project.get("root_dir") or "").strip()
        if root:
            try:
                from video_workbench.core.layout import SIDECAR, read_sidecar

                side = read_sidecar(_S.Path(root) / SIDECAR)
            except Exception:  # noqa: BLE001 - 读不到 sidecar 只说明这条路不通
                side = {}
            if side.get("aid"):
                try:
                    return int(side["aid"])
                except (TypeError, ValueError):
                    pass
        bvid = str(project.get("bvid") or "").strip()
        if not bvid:
            return None
        try:
            resolution = self._resolver.resolve(bvid)
            items = list(getattr(resolution, "items", []) or [])
            found = getattr(items[0], "aid", None) if items else None
        except Exception:  # noqa: BLE001 - 解析失败就把 None 交回，让上层报原话
            return None
        try:
            return int(found) if found else None
        except (TypeError, ValueError):
            return None
