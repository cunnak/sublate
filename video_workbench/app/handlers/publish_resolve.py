"""WorkbenchService handler mixin: publish_resolve."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any


class PublishResolveMixin:
    def _publish_content(self, project_id: str, summary_id: str = "") -> dict[str, Any]:
        """取一版总结的 content。没有总结就没得写草稿，直接说清楚。"""
        record = (
            self.repo.summary_get(summary_id)
            if summary_id
            else self.repo.summary_latest(project_id)
        )
        if not record:
            raise _S.WBError(
                "CONFLICT",
                "这个项目还没有总结，先去「总结」页出一版",
                msg_code="err.PUBLISH_SUMMARY_REQUIRED",
            )
        if record.get("project_id") != project_id:
            raise _S.WBError("VALIDATION", "这版总结不属于当前项目")
        return record

    def _with_publish_video(self, project: dict[str, Any]) -> dict[str, Any]:
        """把“发布用的视频号”叠加到项目副本上。

        本地导入项目的 bvid/aid 是空的；publish_bvid/publish_aid 是用户在发布卡
        手填的绑定。所有发布链路只看这个副本，不去改 wb_project.bvid/aid
        （那两列是下载去重身份，project_find_by_bvid 靠它们认“同一集”）。
        """
        if not project:
            return {}
        out = dict(project)
        out["bvid"] = str(project.get("publish_bvid") or project.get("bvid") or "")
        raw_aid = project.get("publish_aid") or project.get("aid")
        try:
            out["aid"] = int(raw_aid) if raw_aid else None
        except (TypeError, ValueError):
            out["aid"] = None
        return out

    def _publish_project(self, project_id: str) -> dict[str, Any]:
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        return self._with_publish_video(project)

    def _publish_video_view(self, project: dict[str, Any]) -> dict[str, Any]:
        project = project or {}
        try:
            aid = int(project.get("aid") or 0)
        except (TypeError, ValueError):
            aid = 0
        return {
            "bvid": str(project.get("bvid") or ""),
            "aid": aid,
            "platform": str(project.get("platform") or "bilibili"),
            "external_id": str(project.get("external_id") or ""),
            "source_kind": str(project.get("source_kind") or ""),
            "bound": bool(project.get("publish_bvid") or project.get("publish_aid")),
        }

    @staticmethod
    def _identify_publish_video_token(raw: str) -> tuple[str, str]:
        """前置识别发布绑定输入并拦截番剧与非法格式（零网络请求）。"""
        text = str(raw or "").strip()
        if not text:
            raise _S.WBError("VALIDATION", "请先输入 BV 号、av 号或 B站视频链接")
        if text.isdigit():
            av_num = int(text)
            if av_num <= 0:
                raise _S.WBError("VALIDATION", "AV 号必须大于 0")
            return "av", str(av_num)
        if _S.resolver_mod._SHORT_IN_TEXT.search(text) and not _S.resolver_mod._URL_ID.search(text):
            return "short", text
        try:
            kind, value, _ = _S.resolver_mod.identify(text)
        except _S.WBError as exc:
            raise _S.WBError(
                "VALIDATION",
                "请输入普通视频的 BV 号、av 号或 B站视频链接",
                detail=text[:200],
            ) from exc
        if kind in ("ep", "ss", "md"):
            raise _S.WBError(
                "VALIDATION",
                "番剧或影视链接不支持绑定发布笔记，请输入普通视频的 BV 号、av 号或视频链接",
                detail=text[:200],
            )
        if kind == "av":
            av_num = int(value)
            if av_num <= 0:
                raise _S.WBError("VALIDATION", "AV 号必须大于 0")
            return "av", str(av_num)
        if kind == "bv":
            return "bv", value
        raise _S.WBError(
            "VALIDATION",
            "请输入普通视频的 BV 号、av 号或 B站视频链接",
            detail=text[:200],
        )

    @staticmethod
    def _select_resolved_video_item(resolution: Any, wanted_kind: str, wanted_value: str) -> Any:
        """从 Resolution.items 中匹配目标稿件（兼容合集与单测 FakeItem）。"""
        items = list(getattr(resolution, "items", []) or [])
        if not items:
            return None
        if wanted_kind == "bv" and wanted_value:
            hit = next(
                (
                    item
                    for item in items
                    if str(getattr(item, "bvid", "") or "").lower() == wanted_value.lower()
                ),
                None,
            )
            if hit is not None:
                return hit
        elif wanted_kind == "av" and wanted_value:
            hit = next(
                (
                    item
                    for item in items
                    if str(getattr(item, "aid", "") or "") == str(wanted_value)
                ),
                None,
            )
            if hit is not None:
                return hit
        return items[0]

    def publish_resolve_video(self, video: str = "") -> dict[str, Any]:
        """只读核验发布绑定的视频号：支持 BV/av/纯数字/视频链接/短链/分享口令，不写库。"""
        kind, value = self._identify_publish_video_token(video)
        raw_text = str(video or "").strip()
        if kind == "bv":
            query = value
        elif kind == "av":
            query = f"av{value}"
        else:
            query = raw_text
        try:
            resolution = self._resolver.resolve(query)
        except _S.WBError as exc:
            raise _S.WBError(
                "BILI_ERROR", f"核对视频号失败：{exc.message}", detail=exc.detail
            ) from exc
        if getattr(resolution, "kind", "") == _S.resolver_mod.KIND_BANGUMI:
            raise _S.WBError(
                "VALIDATION",
                "番剧或影视链接不支持绑定发布笔记，请输入普通视频的 BV 号、av 号或视频链接",
                detail=raw_text[:200],
            )
        item = self._select_resolved_video_item(resolution, kind, value)
        resolved_bvid = str(getattr(item, "bvid", "") or (value if kind == "bv" else ""))
        raw_aid = getattr(item, "aid", None) or (int(value) if kind == "av" else 0)
        try:
            resolved_aid = int(raw_aid) if raw_aid else 0
        except (TypeError, ValueError):
            resolved_aid = 0
        title = str(getattr(item, "title", "") or getattr(resolution, "title", "") or "")
        up_name = str(getattr(resolution, "up_name", "") or "")
        if not resolved_bvid:
            raise _S.WBError("BILI_ERROR", "没查到这条视频的 BV 号，检查输入是否正确")
        return {
            "raw": raw_text,
            "bvid": resolved_bvid,
            "aid": resolved_aid,
            "title": title,
            "up_name": up_name,
        }

    def _bind_publish_video(
        self,
        project: dict[str, Any],
        *,
        video: str = "",
        bvid: str = "",
        aid: str = "",
    ) -> dict[str, Any]:
        """保存用户手填的 BV/AV 号或视频链接。只写 publish_bvid/publish_aid。"""
        raw_video = str(video or "").strip()
        raw_bv = str(bvid or "").strip()
        raw_av = str(aid or "").strip()
        if not raw_video and not raw_bv and not raw_av:
            return project

        bv = ""
        av: int | None = None
        if raw_video:
            kind, value = self._identify_publish_video_token(raw_video)
            if kind in ("av", "short"):
                info = self.publish_resolve_video(raw_video)
                bv = str(info.get("bvid") or "")
                resolved_aid = info.get("aid")
                av = int(resolved_aid) if resolved_aid else None
            else:
                bv = value
                try:
                    info = self.publish_resolve_video(bv)
                except _S.WBError:
                    av = None
                else:
                    resolved_aid = info.get("aid")
                    av = int(resolved_aid) if resolved_aid else None
                    if info.get("bvid"):
                        bv = str(info["bvid"])
        else:
            if raw_bv:
                try:
                    kind, value = self._identify_publish_video_token(raw_bv)
                except _S.WBError as exc:
                    raise _S.WBError(
                        "VALIDATION",
                        "BV 号格式不对：应形如 BV1xx411c7mD",
                        msg_code="err.PUBLISH_VIDEO_ID_INVALID",
                    ) from exc
                if kind != "bv":
                    raise _S.WBError(
                        "VALIDATION",
                        "BV 号格式不对：应形如 BV1xx411c7mD",
                        msg_code="err.PUBLISH_VIDEO_ID_INVALID",
                    )
                bv = value
            if raw_av:
                try:
                    kind, value = self._identify_publish_video_token(raw_av)
                except _S.WBError as exc:
                    raise _S.WBError("VALIDATION", "AV 号格式不对：应形如 av123456") from exc
                if kind != "av":
                    raise _S.WBError("VALIDATION", "AV 号格式不对：应形如 av123456")
                av = int(value)

            if bv and av:
                try:
                    resolution = self._resolver.resolve(bv)
                except _S.WBError as exc:
                    raise _S.WBError(
                        "BILI_ERROR", f"核对视频号失败：{exc.message}", detail=exc.detail
                    ) from exc
                items = list(getattr(resolution, "items", []) or [])
                found = [int(item.aid) for item in items if getattr(item, "aid", None)]
                if not found:
                    raise _S.WBError("BILI_ERROR", "没查到这条视频的 av 号，检查 BV 号是否正确")
                if av not in found:
                    raise _S.WBError("VALIDATION", "BV 号与 AV 号不是同一个视频")
            elif av is not None:
                try:
                    resolution = self._resolver.resolve(f"av{av}")
                except _S.WBError as exc:
                    raise _S.WBError(
                        "BILI_ERROR", f"核对视频号失败：{exc.message}", detail=exc.detail
                    ) from exc
                item = self._select_resolved_video_item(resolution, "av", str(av))
                bv = str(getattr(item, "bvid", "") or "") if item else ""
                if not bv:
                    raise _S.WBError("BILI_ERROR", "没查到这条视频的 BV 号，检查 av 号是否正确")
            elif bv:
                try:
                    resolution = self._resolver.resolve(bv)
                except _S.WBError:
                    av = None
                else:
                    item = self._select_resolved_video_item(resolution, "bv", bv)
                    raw_item_aid = getattr(item, "aid", None) if item else None
                    try:
                        av = int(raw_item_aid) if raw_item_aid else None
                    except (TypeError, ValueError):
                        av = None

        old_bv = str(project.get("publish_bvid") or "")
        old_aid = project.get("publish_aid")
        keep_aid = av
        if bv and keep_aid is None and old_bv == bv and old_aid:
            try:
                keep_aid = int(old_aid)
            except (TypeError, ValueError):
                keep_aid = None
        self.repo.project_set_publish_video(
            str(project.get("id") or ""), bvid=bv or None, aid=keep_aid
        )
        return self._publish_project(str(project.get("id") or ""))
