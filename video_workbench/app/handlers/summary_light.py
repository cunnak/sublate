"""WorkbenchService handler mixin: summary_light."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any
    from video_workbench.core import youtube as youtube_core


class SummaryLightMixin:
    def _light_probe(self, url: str) -> dict[str, Any]:
        """解析链接 + 列字幕轨。**不建项目、不抓字幕**。

        为什么先分一步：用户要能看见"这条视频有哪些字幕"再决定用哪一条；也要能
        在未登录时**先看到**"需要登录"而不是点下去才报错。一次把两者都做完的话，
        未登录的用户连"这个视频有没有字幕"都问不出来。
        """
        raw = str(url or "").strip()
        if not raw:
            raise _S.WBError("VALIDATION", "请先输入 av/BV 号、YouTube 链接或本地字幕")
        if _S.youtube_core.is_youtube_url(raw):
            return self._light_probe_youtube(raw)
        res = self._resolver.resolve(raw)
        items = [item.to_payload() for item in res.items]
        # Resolver 对合集返回整季，这是下载器需要的形状；轻量总结只处理用户
        # 输入的那一条。按输入里的 BV/av 找 items 里的对应项，绝不能拿 items[0]：
        # 合集里的第二集会被错拿成第一集的 cid，字幕与总结内容就会对不上。
        selected = items[0] if items else {}
        wanted_kind = ""
        wanted_value = ""
        try:
            wanted_kind, wanted_value, _ = _S.resolver_mod.identify(raw)
        except _S.WBError:
            pass
        if items and wanted_kind == "bv" and wanted_value:
            hit = next(
                (
                    item
                    for item in items
                    if str(item.get("bvid") or "").lower() == wanted_value.lower()
                ),
                None,
            )
            if hit is not None:
                selected = hit
        elif items and wanted_kind == "av" and wanted_value:
            hit = next(
                (item for item in items if str(item.get("aid") or "") == str(wanted_value)),
                None,
            )
            if hit is not None:
                selected = hit
        aid = int(selected.get("aid") or 0)
        cid = int(selected.get("cid") or 0)
        logged_in = False
        subtitles: list[dict[str, Any]] = []
        note = ""
        if aid and cid:
            logged_in = bool(self._gateway.is_logged_in())
            subtitles, note = _S.bili_subs_core.list_tracks(self._gateway, aid, cid)
        else:
            note = "这个链接里没有可用的稿件"
        return {
            "raw": raw,
            "kind": res.kind,
            "title": str(selected.get("title") or res.title or ""),
            "up_name": res.up_name,
            "up_mid": int(res.up_mid or 0),
            "collection_title": res.collection_title,
            "page_count": len(items) or 1,
            "bvid": str(selected.get("bvid") or ""),
            "aid": aid,
            "cid": cid,
            "page": int(selected.get("page") or 1),
            "duration_ms": int(selected.get("duration_ms") or 0),
            "collection_index": selected.get("collection_index"),
            "part_title": str(selected.get("part_title") or ""),
            "items": items,
            "logged_in": logged_in,
            "subtitles": subtitles,
            "note": note,
            "platform": "bilibili",
            "external_id": "",
            "source_url": raw,
            "chapters": [],
            "subtitles_auto_only": False,
        }

    def _youtube_client(self) -> youtube_core.YouTubeClient:
        return _S.youtube_core.YouTubeClient(
            cookies_file=str(self.cfg.download.youtube_cookies_file or ""),
            proxy=str(self.cfg.download.proxy or ""),
            yt_dlp_path=str(self.cfg.download.yt_dlp_path or ""),
        )

    def _light_probe_youtube(self, raw: str) -> dict[str, Any]:
        """YouTube 轻量探测：只跑 yt-dlp 元信息，不下载任何媒体。"""
        info = self._youtube_client().probe(raw)
        tracks = [track.to_payload() for track in info.tracks]
        if info.kind == "playlist" and info.entries:
            first = info.entries[0]
            selected: dict[str, Any] = {
                "title": first.get("title") or info.title,
                "bvid": "",
                "aid": 0,
                "cid": 0,
                "page": 1,
                "duration_ms": int(first.get("duration_ms") or 0),
                "collection_index": 0,
                "part_title": "",
                "platform": "youtube",
                "external_id": first.get("external_id") or "",
                "source_url": first.get("url") or raw,
                "chapters": [],
                "subtitles": [],
                "subtitles_auto_only": False,
            }
            items = [
                {
                    "bvid": "",
                    "aid": 0,
                    "cid": 0,
                    "page": index + 1,
                    "title": entry.get("title") or "",
                    "part_title": "",
                    "page_count": len(info.entries),
                    "duration_ms": int(entry.get("duration_ms") or 0),
                    "collection_index": index,
                    "cover": entry.get("cover") or "",
                    "platform": "youtube",
                    "external_id": entry.get("external_id") or "",
                    "source_url": entry.get("url") or "",
                    "chapters": [],
                    "subtitles": [],
                    "subtitles_auto_only": False,
                }
                for index, entry in enumerate(info.entries)
            ]
        else:
            selected = {
                "title": info.title,
                "bvid": "",
                "aid": 0,
                "cid": 0,
                "page": 1,
                "duration_ms": info.duration_ms,
                "collection_index": None,
                "part_title": "",
                "platform": "youtube",
                "external_id": info.video_id,
                "source_url": _S.youtube_core.canonical_url(info.video_id),
                "chapters": info.chapters,
                "subtitles": tracks,
                "subtitles_auto_only": info.auto_only,
            }
            items = [selected]
        return {
            "raw": raw,
            "kind": info.kind,
            "title": str(selected.get("title") or info.title),
            "up_name": info.channel,
            "up_mid": 0,
            "collection_title": info.title if info.kind == "playlist" else "",
            "page_count": len(items) or 1,
            "bvid": "",
            "aid": 0,
            "cid": 0,
            "page": 1,
            "duration_ms": int(selected.get("duration_ms") or 0),
            "collection_index": selected.get("collection_index"),
            "part_title": "",
            "items": items,
            "logged_in": bool(str(self.cfg.download.youtube_cookies_file or "").strip()),
            "subtitles": tracks,
            "subtitles_human": [track for track in tracks if not track.get("auto")],
            "subtitles_auto": [track for track in tracks if track.get("auto")],
            "subtitles_auto_only": info.auto_only,
            "note": "只有自动字幕：默认走 Whisper，可打开「复用自动字幕」开关"
            if info.auto_only
            else "",
            "platform": "youtube",
            "external_id": str(selected.get("external_id") or ""),
            "source_url": str(selected.get("source_url") or raw),
            "chapters": list(selected.get("chapters") or []),
        }

    def _light_project(
        self,
        *,
        bvid: str,
        aid: int,
        cid: int,
        page: int,
        title: str,
        up_name: str,
        up_mid: int,
        collection_title: str,
        collection_index: int | None,
        part_title: str,
        url: str,
        platform: str = "bilibili",
        external_id: str = "",
        source_url: str = "",
    ) -> tuple[dict[str, Any], bool]:
        """找到或建出这条视频的项目行，返回 ``(project, reused)``。

        **去重只有一个入口**：``project_find_by_bvid``。下载 worker 也用它，所以
        "轻量总结过的视频后来又下载了"与"下载过的视频又来轻量总结"落到同一行，
        不会出现两条记录抢同一份字幕。

        **为什么也写 sidecar**：``layout.allocate`` 靠 ``source.wb.json`` 判"这个目录
        是不是同一集"。写了它，之后真的去下载这一集时会**复用**这个目录；不写就会
        在旁边多出一个 " (2)" 的空目录，两份字幕各说各话。
        """
        if str(platform or "").lower() == "youtube":
            found = (
                self.repo.project_find_by_external(platform, external_id) if external_id else None
            )
            if found:
                return found, True
        elif bvid:
            found = self.repo.project_find_by_bvid(bvid, cid)
            if found:
                return found, True
        else:
            # 没有 bvid（只给了一份 srt）：目录就是身份。这里必须先查**没被避让过**的
            # 那个路径——allocate 发现目录存在会直接给出 " (2)"，拿它查库永远查不到
            # 上一行，同一个文件选两次就长出两个项目。
            base = _S.layout_mod.base_root(
                self.cfg.media_root,
                up_name=up_name,
                title=title,
                collection_title=collection_title,
                part_index=page if page > 1 else None,
                part_title=part_title,
            )
            found = self.repo.project_find_by_root(str(base))
            if found:
                return found, True
        spot = _S.layout_mod.allocate(
            self.cfg.media_root,
            up_name=up_name,
            title=title,
            collection_title=collection_title,
            part_index=page if page > 1 else None,
            part_title=part_title,
            bvid=bvid,
            cid=cid,
            platform=platform,
            external_id=external_id,
        )
        root = _S.Path(str(spot.root))
        root.mkdir(parents=True, exist_ok=True)
        try:
            _S.layout_mod.write_sidecar(
                spot,
                _S.layout_mod.build_sidecar(
                    bvid=bvid,
                    platform=platform,
                    external_id=external_id,
                    source_url=source_url or url,
                    aid=aid,
                    cid=cid,
                    page=page,
                    title=title,
                    up=up_name,
                    collection=collection_title,
                    url=url,
                    extra={"light": True},
                ),
            )
        except OSError as exc:  # pragma: no cover - 目录不可写时不该挡住总结
            self.events.toast(f"侧车文件写入失败：{exc}", "warning")
        project = self.repo.project_create(
            title=title or bvid or "未命名视频",
            # 有 bvid 就是「轻量」——它在库页归到未分组，因为它确实是一条 B站视频；
            # 没有 bvid（只给了一份 srt）就是本地素材，归本地分组才对得上它的身份。
            source_kind=(
                "youtube_light"
                if str(platform or "").lower() == "youtube"
                else ("bili_light" if bvid else "local")
            ),
            bvid=bvid,
            platform=platform,
            external_id=external_id,
            source_url=source_url or url,
            aid=aid,
            cid=cid,
            page_no=page,
            up_mid=up_mid,
            up_name=up_name,
            collection_title=collection_title,
            collection_index=collection_index,
            root_dir=str(root),
            stage="subtitle",
        )
        return project, False

    def _existing_with_subtitles(self, bvid: str, cid: int | None) -> dict[str, Any] | None:
        """这条视频已经有项目、而且已经有字幕，就返回它。

        **只认「不是轻量项目」的那一类**：轻量项目本身就是「只有字幕、没有视频」，
        它被再次命中时应当照常重取一次（用户可能换了字幕轨），而不是被当成
        「已有本地项目」挡回去。
        """
        if not bvid:
            return None
        found = self.repo.project_find_by_bvid(bvid, cid)
        if not found:
            return None
        if str(found.get("source_kind") or "") == "bili_light":
            return None
        row = self.repo.transcript_get(str(found.get("id") or "")) or {}
        if not row.get("segments"):
            return None
        root = _S.Path(str(found.get("root_dir") or ""))
        if not (root / "transcript.json").is_file():
            # 库里有行、盘上没有文件 ⇒ 页面会判 has_transcript=false，那条总结点不动。
            # 这种项目按「还没有字幕」处理，让这次轻量总结把它补齐。
            return None
        return found

    @staticmethod
    def _light_payload(
        project: dict[str, Any],
        *,
        origin: str,
        segments: int,
        duration_ms: int,
        reused: bool,
        encoding: str = "",
        warnings: list[str] | None = None,
    ) -> dict[str, Any]:
        """两个出口（复用 / 新取）共用的返回形状——写两遍必然会漂。"""
        return {
            "project_id": str(project.get("id") or ""),
            "title": str(project.get("title") or ""),
            "origin": origin,
            "segments": int(segments or 0),
            "duration_sec": round(int(duration_ms or 0) / 1000.0, 1),
            "reused": bool(reused),
            "encoding": encoding,
            "warnings": list(warnings or []),
            "platform": str(project.get("platform") or "bilibili"),
            "external_id": str(project.get("external_id") or ""),
        }

    def _light_prepare_youtube(
        self, raw: str, *, lang: str = "", use_auto_subtitle: bool = False
    ) -> dict[str, Any]:
        """YouTube 轻量链路：只拉字幕、不下载视频；无字幕才提示走 Whisper。"""
        client = self._youtube_client()
        info = client.probe(raw)
        target_url = raw
        selected_title = info.title
        selected_id = info.video_id
        collection_title = ""
        collection_index: int | None = None
        if info.kind == "playlist" and info.entries:
            first = info.entries[0]
            target_url = str(first.get("url") or raw)
            selected_title = str(first.get("title") or info.title)
            selected_id = str(first.get("external_id") or info.video_id)
            collection_title = info.title
            collection_index = 0
            info = client.probe(target_url)
        preferred = _S.youtube_core.find_track(info.tracks, lang)
        if preferred is not None and preferred.auto and not use_auto_subtitle:
            raise _S.WBError(
                "VALIDATION",
                "手选的这条是自动字幕。默认走 Whisper；要直接复用自动字幕，",
                "请打开「复用自动字幕」开关后重试",
                msg_code="err.YT_AUTO_ONLY",
            )
        track = _S.youtube_core.select_track(
            info.tracks,
            original_language=info.language,
            preferred_lang=lang,
            allow_auto=bool(use_auto_subtitle),
        )
        if track is None:
            if info.auto_only:
                raise _S.WBError(
                    "VALIDATION",
                    "这个 YouTube 视频只有自动字幕。默认走 Whisper；要直接复用自动字幕，",
                    "请打开「复用自动字幕」开关后重试",
                    msg_code="err.YT_AUTO_ONLY",
                )
            raise _S.WBError("NOT_FOUND", "这个 YouTube 视频没有可用字幕轨", raw)
        temp_dir = _S.Path(_S.tempfile.mkdtemp(prefix="wb-yt-sub-"))
        try:
            subtitle_path = client.download_subtitle(target_url, track, temp_dir)
            segments = _S.youtube_core.parse_subtitle_file(subtitle_path)
        finally:
            _S.shutil.rmtree(temp_dir, ignore_errors=True)
        origin = "youtube_human" if not track.auto else "youtube_auto"
        project, reused = self._light_project(
            bvid="",
            aid=0,
            cid=0,
            page=1,
            title=selected_title,
            up_name=info.channel,
            up_mid=0,
            collection_title=collection_title,
            collection_index=collection_index,
            part_title="",
            url=raw,
            platform="youtube",
            external_id=selected_id,
            source_url=target_url,
        )
        project_id = str(project.get("id") or "")
        self._store_subtitles(project_id, segments, origin=origin)
        return self._light_payload(
            project,
            origin=origin,
            segments=len(segments),
            duration_ms=int(info.duration_ms or 0),
            reused=reused,
            encoding="",
            warnings=["已使用 YouTube 自动字幕，未重新跑 Whisper"] if track.auto else [],
        )

    def _light_prepare(
        self,
        url: str = "",
        lang: str = "",
        path: str = "",
        use_auto_subtitle: bool = False,
    ) -> dict[str, Any]:
        """拿到素材并落成一个可总结的项目。返回给页面的只是"可以开始总结了"。"""
        file_path = str(path or "").strip()
        raw = str(url or "").strip()
        if not file_path and not raw:
            raise _S.WBError("VALIDATION", "输入 av/BV 号，或选一个字幕文件")
        # 文件这条路不强制解析链接：用户可能压根没有视频，只有一份别人给的字幕。
        # 所以链接解析失败**不拦**——它只用来把标题和时长补得好看一点。为了一个锦上添花
        # 的元信息，把用户手上那份字幕挡在门外，是最不值得的失败方式。
        info: dict[str, Any] = {}
        if raw and _S.youtube_core.is_youtube_url(raw):
            return self._light_prepare_youtube(raw, lang=lang, use_auto_subtitle=use_auto_subtitle)
        if raw:
            try:
                info = self._light_probe(raw)
            except _S.WBError:
                if not file_path:
                    raise
                info = {}
        if file_path:
            title = str(info.get("title") or "") or _S.Path(file_path).stem
            try:
                blob = _S.Path(file_path).read_bytes()
            except OSError as exc:
                raise _S.WBError("IO", f"读不了这个字幕文件：{exc}", file_path) from exc
            segments, warnings, encoding = _S.summary_source_mod.segments_from_srt(
                blob, duration_ms=int(info.get("duration_ms") or 0)
            )
            origin = "user_srt"
        else:
            aid = int(info.get("aid") or 0)
            cid = int(info.get("cid") or 0)
            if not aid or not cid:
                raise _S.WBError("BILI_ERROR", "这个链接里没有可用的稿件", raw)
            title = str(info.get("title") or "")
            # 先看这条视频是不是已经有项目、而且已经有字幕。**这一步必须在抓取之前**：
            # 已经花过 ASR 时间的本地项目，不该因为我们多点了一次就去请求平台接口——
            # 那既不省钱也不安全（一次没必要的网络往返），而且抓回来还得再判一次要不要覆盖。
            existing = self._existing_with_subtitles(str(info.get("bvid") or ""), cid)
            if existing:
                return self._light_payload(
                    existing,
                    origin=_S.summary_source_mod.origin_of(existing),
                    segments=len(
                        (self.repo.transcript_get(str(existing.get("id"))) or {}).get("segments")
                        or []
                    ),
                    duration_ms=int(info.get("duration_ms") or 0),
                    reused=True,
                    encoding="",
                    warnings=["这条视频已有本地项目，直接用它自己的字幕，没有重新抓取"],
                )
            got = _S.bili_subs_core.fetch(
                self._gateway,
                aid,
                cid,
                self.cfg.collect.prefer_subtitle_lang,
                lang=lang,
                duration_ms=int(info.get("duration_ms") or 0),
            )
            segments = got["segments"]
            warnings = []
            encoding = ""
            origin = str(got["origin"])

        project, reused = self._light_project(
            bvid=str(info.get("bvid") or ""),
            aid=int(info.get("aid") or 0),
            cid=int(info.get("cid") or 0),
            page=int(info.get("page") or 1),
            title=title,
            up_name=str(info.get("up_name") or ""),
            up_mid=int(info.get("up_mid") or 0),
            collection_title=str(info.get("collection_title") or ""),
            collection_index=info.get("collection_index"),
            part_title=str(info.get("part_title") or ""),
            url=raw or file_path,
            platform=str(info.get("platform") or "bilibili"),
            external_id=str(info.get("external_id") or ""),
            source_url=str(info.get("source_url") or raw or file_path),
        )
        project_id = str(project.get("id") or "")
        # 走到这里说明手上是刚取到的素材。已有本地项目那一支在上面就早退了，
        # 所以这里不需要再判一次「要不要覆盖」——两处都判会让后来的人以为判据有两条。
        self._store_subtitles(project_id, segments, origin=origin)
        return self._light_payload(
            project,
            origin=origin,
            segments=len(segments),
            duration_ms=int(info.get("duration_ms") or 0),
            reused=reused,
            encoding=encoding,
            warnings=list(warnings),
        )
