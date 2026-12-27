"""WorkbenchService handler mixin: styles."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any


class StylesMixin:
    def style_list(self) -> list[dict[str, Any]]:
        rows = self.repo.style_list()
        out = []
        for row in rows:
            conf = _S.styles_core.normalize_base(row)
            out.append(
                {
                    "id": conf["id"],
                    "name": conf["name"],
                    "mode": conf["mode"],
                    "layout": conf["layout"],
                    "builtin": bool(row.get("builtin")),
                    "size": int(conf["primary"]["size"]),
                    "font": conf["primary"]["font"],
                    "config": conf,
                }
            )
        return out

    def _style_dir(self) -> Path:
        path = _S.Path(str(self.cfg.media_root)) / "styles"
        path.mkdir(parents=True, exist_ok=True)
        return path

    def _style_file(self, style_id: str) -> Path:
        return self._style_dir() / f"{style_id}.json"

    def _unique_style_name(self, name: str, *, exclude_id: str = "") -> str:
        """样式名唯一：重名自动加「 2」「 3」……

        `wb_style.name` 上有 UNIQUE。不去重的话，"导入一个同名样式""复制两次副本"
        会直接把 `sqlite3.IntegrityError` 抛成 INTERNAL——用户看到的是一串英文，
        而不是"名字重复了"。自动改名比报错好：约定俗成的做法与文件名去重一致。
        """
        wanted = str(name or "").strip() or "新样式"
        taken = {
            str(row.get("name") or "").strip()
            for row in self.repo.style_list()
            if str(row.get("id") or "") != str(exclude_id or "")
        }
        if wanted not in taken:
            return wanted
        index = 2
        while f"{wanted} {index}" in taken:
            index += 1
        return f"{wanted} {index}"

    def _style_resolve(self, key: str) -> tuple[dict[str, Any], bool, str]:
        """按 id/名字取样式；库里没有就退到内置预设。返回 (样式, 是否内置, 文件路径)。"""
        wanted = str(key or "").strip() or str(self.cfg.subtitle.default_style or "default")
        row = self.repo.style_get(wanted)
        if row:
            conf = _S.styles_core.normalize_base(row)
            return conf, bool(row.get("builtin")), str(self._style_file(conf["id"]))
        preset_id = _S.styles_core.preset_key(wanted)
        for preset in _S.styles_core.builtin_presets():
            if preset_id in {preset["id"], preset["name"]}:
                return _S.styles_core.normalize(preset), True, str(self._style_file(preset["id"]))
        raise _S.WBError("NOT_FOUND", "样式不存在", str(key))

    def style_get(self, id: str = "") -> dict[str, Any]:
        conf, builtin, file_path = self._style_resolve(id)
        _style, warnings = _S.styles_core.validate(conf)
        return {
            "style": conf,
            "builtin": builtin,
            "warnings": warnings,
            "file": file_path,
            "canvas": _S.styles_core.canvas_size(conf),
        }

    def style_save(
        self, id: str = "", name: str = "", config: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        style_id = str(id or "").strip()
        existing: dict[str, Any] | None = None
        if style_id:
            row = self.repo.style_get(style_id)
            if row and row.get("builtin"):
                raise _S.WBError("CONFLICT", "内置样式不可修改，请先复制一份")
            existing = _S.styles_core.normalize_base(row) if row else None
        if not style_id:
            style_id = _S.new_id("sty")
        merged = _S.styles_core.normalize(
            {
                "id": style_id,
                "name": name or (existing or {}).get("name") or "新样式",
                **(config or {}),
            },
            base=existing or _S.styles_core.default_preset(),
        )
        merged["id"] = style_id
        merged["name"] = str(name or merged.get("name") or "新样式").strip() or "新样式"
        style, warnings = _S.styles_core.validate(merged)
        unique = self._unique_style_name(style["name"], exclude_id=style_id)
        renamed = unique != style["name"]
        style["name"] = unique
        row = self.repo.style_upsert(style_id, style["name"], style["mode"], style)
        file_path = self._style_file(style_id)
        _S._dump_json(file_path, style)
        return {
            "style": style,
            "builtin": False,
            "warnings": warnings,
            "file": str(file_path),
            "renamed": renamed,
            "row": {"id": row.get("id"), "name": row.get("name"), "mode": row.get("mode")},
        }

    def style_delete(self, id: str = "") -> dict[str, Any]:
        row = self.repo.style_delete(str(id or ""))
        file_path = self._style_file(str(row.get("id")))
        try:
            if file_path.is_file():
                file_path.unlink()
        except OSError:
            pass  # 库行已删，残留文件下次 save 会覆盖；不该因此让界面报错
        return {"id": row.get("id"), "removed": True}

    def style_import(self, id: str = "", path: str = "") -> dict[str, Any]:
        source = _S.Path(str(path or ""))
        if not source.is_file():
            raise _S.WBError("NOT_FOUND", "找不到样式文件", str(source))
        try:
            raw = _S.json.loads(source.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as exc:
            raise _S.WBError("VALIDATION", "样式文件不是合法 JSON", str(exc)) from exc
        if isinstance(raw, dict) and isinstance(raw.get("config"), dict):
            raw = {**raw["config"], "name": raw.get("name") or raw["config"].get("name", "")}
        if not isinstance(raw, dict):
            raise _S.WBError("VALIDATION", "样式文件应该是一个对象")
        # 导入永远生成新 id：直接覆盖同名样式会让"导入个预设看看"变成事故。
        name = str(raw.get("name") or source.stem or "导入样式").strip()
        return self.style_save(id=_S.new_id("sty"), name=name, config=raw)

    def style_export(self, id: str = "", path: str = "") -> dict[str, Any]:
        conf, builtin, _file = self._style_resolve(id)
        target = (
            _S.Path(str(path or "")).expanduser() if path else self._style_dir() / f"{conf['id']}.json"
        )
        if path:
            roots = self._allowed_roots()
            if not any(_S.is_within(root, target) for root in roots):
                raise _S.WBError("VALIDATION", "样式只能导出到媒体/缓存目录里", str(target))
        _S._dump_json(target, conf)
        return {
            "path": str(target),
            "bytes": target.stat().st_size if target.is_file() else 0,
            "builtin": builtin,
            "style": conf,
        }

    def style_fonts(self) -> dict[str, Any]:
        """系统已装字体家族（通过 OpenType name 表提取 libass 可命中的 nameID=1）。"""
        fonts = _S.fonts_mod.list_font_families()
        return {
            "fonts": fonts,
            "count": len(fonts),
            "note": "" if fonts else "读不到系统字体列表，可直接手填字体名",
        }

    def style_render(
        self,
        id: str = "",
        config: dict[str, Any] | None = None,
        text: str = "",
        project_id: str = "",
        time_ms: int = -1,
    ) -> dict[str, Any]:
        """真渲一张 PNG。失败就该失败——界面自己退画布预览，别在这里返回假图。

        project_id + time_ms 给了就抽**真实帧**（决策档 Q13）：有项目时优先用该时刻
        的真实字幕文本，没有可用字幕才回落到演示内容。抽帧失败（项目没视频、ffmpeg
        抽不出来）不抛错，退回色块背景并在 note 里说清楚——「预览」这个动作本身
        不该被素材缺失卡死。
        """
        if config:
            base = None
            if id:
                try:
                    base, _builtin, _file = self._style_resolve(id)
                except _S.WBError:
                    base = None
            style = _S.styles_core.normalize({**config, "id": id or "preview"}, base=base)
        else:
            style, _builtin, _file = self._style_resolve(id)
        style, warnings = _S.styles_core.validate(style)
        canvas = _S.styles_core.canvas_size(style)
        height = int(canvas["height"])

        note = ""
        frame_path = ""
        texts: list[str] | None = [text] if str(text or "").strip() else None
        pid = str(project_id or "").strip()
        at_ms = int(time_ms if time_ms is not None else -1)
        if pid:
            picked = self._style_preview_texts(pid, at_ms)
            if picked:
                texts = picked
            else:
                note = "这个视频还没有可用字幕，预览用的是示例文本"
            frame_path = self._style_preview_frame(pid, at_ms)

        ass_body = _S.styles_core.preview_ass(
            _S.fonts_mod.resolve_style_fonts(style), height=height, texts=texts
        )
        ffmpeg, _probe = self._ffmpeg.require()
        cache = _S.Path(str(self.cfg.cache_root)) / "previews"
        cache.mkdir(parents=True, exist_ok=True)
        # 文件名带时间戳只到秒：同一秒里连点两次「真实渲染」会互相覆盖，
        # 用户看到的可能是上一次的图。unique_path 保证每次都留一张。
        stamp = _S.time.strftime("%Y%m%d-%H%M%S")
        ass_path = _S.unique_path(cache / f"style-{stamp}.ass")
        png_path = _S.unique_path(_S.Path(str(self.cfg.media_root)) / "previews" / f"style-{stamp}.png")
        png_path.parent.mkdir(parents=True, exist_ok=True)
        ass_path.write_text(ass_body, encoding="utf-8")
        if frame_path:
            source = ["-i", frame_path]
        else:
            background = str((style.get("preview") or {}).get("background") or "dark")
            color = {"light": "0xF7F6F1", "image": "0x14181A"}.get(background, "0x14181A")
            source = [
                "-f",
                "lavfi",
                "-i",
                f"color=c={color}:s={canvas['width']}x{canvas['height']}:d=1",
            ]
        self._ffmpeg.run(
            [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                *source,
                "-vf",
                _S.subtitle_filter(ass_path),
                "-frames:v",
                "1",
                str(png_path),
            ]
        )
        if not png_path.is_file() or png_path.stat().st_size == 0:
            raise _S.WBError("PROCESS_FAILED", "渲染没有产生图片")
        return {
            "path": str(png_path),
            "width": canvas["width"],
            "height": canvas["height"],
            "style_id": str(style.get("id") or ""),
            "warnings": warnings,
            "ass": str(ass_path),
            "bytes": png_path.stat().st_size,
            "frame": frame_path,
            "real_frame": bool(frame_path),
            "note": note,
        }

    def _style_preview_texts(self, project_id: str, time_ms: int) -> list[str] | None:
        """该时刻真实字幕的两行文本；没有可用字幕返回 None（调用方退演示内容）。"""
        try:
            segments = self._candidate_segments({"project_id": project_id})
        except _S.WBError:
            return None
        if not segments:
            return None
        pick = segments[0]
        if time_ms >= 0:
            hit = [s for s in segments if int(s["start_ms"]) <= time_ms < int(s["end_ms"])]
            if hit:
                pick = hit[0]
            else:
                # 该时刻没有字幕：取时间上最近的一条，别让预览空着
                pick = min(segments, key=lambda s: abs(int(s["start_ms"]) - time_ms))
        lines = pick.get("lines")
        if isinstance(lines, list) and lines:
            return [str(line) for line in lines if str(line).strip()] or None
        text = str(pick.get("text") or "").strip()
        return [text] if text else None

    def _style_preview_frame(self, project_id: str, time_ms: int) -> str:
        """抽一张真实帧当预览底图。抽不出来就返回空串（调用方退色块）。"""
        try:
            assets = [a for a in self.repo.asset_list(project_id) if a.get("kind") == "source"]
        except Exception:  # noqa: BLE001 —— 预览不该因为读库失败整块挂掉
            return ""
        if not assets:
            return ""
        src = str(assets[0].get("path") or "")
        if not src or not _S.Path(src).is_file():
            return ""
        at = max(0.0, float(time_ms) / 1000.0) if time_ms and time_ms > 0 else 0.0
        cache = _S.Path(str(self.cfg.cache_root)) / "previews"
        cache.mkdir(parents=True, exist_ok=True)
        target = _S.unique_path(cache / f"frame-{_S.time.strftime('%Y%m%d-%H%M%S')}.png")
        ffmpeg, _probe = self._ffmpeg.require()
        try:
            self._ffmpeg.run(
                [
                    ffmpeg,
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-ss",
                    f"{at:.3f}",
                    "-i",
                    src,
                    "-frames:v",
                    "1",
                    str(target),
                ]
            )
        except _S.WBError:
            return ""
        return str(target) if target.is_file() and target.stat().st_size > 0 else ""

    def _global_style_config(self) -> dict[str, Any]:
        """全局工作配置：配过就是那份，没配过就由 default_style 现推一份。"""
        raw = getattr(self.cfg.subtitle, "default_style_config", None) or {}
        if isinstance(raw, dict) and raw:
            return _S.styles_core.normalize(raw)
        style_id = str(getattr(self.cfg.subtitle, "default_style", "") or "default")
        conf, _builtin, _file = self._style_resolve(style_id)
        return _S.styles_core.normalize(conf)

    def effective_style(
        self, project_id: str = "", style_id: str = ""
    ) -> tuple[dict[str, Any], str]:
        """取有效样式，返回 (样式, 作用域)。作用域 ∈ {style_id, project, global}。"""
        explicit = str(style_id or "").strip()
        if explicit:
            conf, _builtin, _file = self._style_resolve(explicit)
            return _S.styles_core.normalize(conf), "style_id"
        pid = str(project_id or "").strip()
        if pid:
            override = self.repo.project_style_get(pid)
            if isinstance(override, dict) and override:
                return _S.styles_core.normalize(override), "project"
        return self._global_style_config(), "global"

    @staticmethod
    def style_hash(style: dict[str, Any]) -> str:
        """样式指纹：同一份配置永远同一串，任何字段变了就变。

        任务 payload 里存这个，用来判断"这个任务的成片是按哪一版样式烧的"。
        用 sort_keys 而不是有序序列化：字段顺序不是语义，键值才是。
        """
        body = _S.json.dumps(style, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        return _S.hashlib.sha1(body.encode("utf-8")).hexdigest()[:16]

    def _actual_fonts(self, style: dict[str, Any]) -> dict[str, Any]:
        """实际会用的字体：请求的字体不在系统里就说明用了哪个后备（Q16）。

        只读注册表，不扫描字体文件——扫描要解析 TTF，慢且没必要。
        """
        available = {name.lower(): name for name in self.style_fonts().get("fonts") or []}
        fallback = _S.styles_core.FONT_FALLBACK
        used: dict[str, str] = {}
        missing: list[str] = []
        for key in ("primary", "secondary"):
            face = style.get(key) or {}
            wanted = str(face.get("font") or "").strip()
            resolved_wanted = _S.fonts_mod.resolve_font_family(wanted) if wanted else ""
            hit = available.get(resolved_wanted.lower()) or available.get(wanted.lower())
            if hit:
                used[key] = hit
                continue
            missing.append(wanted or "(空)")
            used[key] = available.get(fallback.lower(), fallback)
        rnd = style.get("rounded") or {}
        rounded_font = str(rnd.get("font") or "").strip()
        resolved_rounded = _S.fonts_mod.resolve_font_family(rounded_font) if rounded_font else ""
        if rounded_font and (
            resolved_rounded.lower() not in available and rounded_font.lower() not in available
        ):
            missing.append(rounded_font)
        return {
            "fonts": used,
            "missing": missing,
            "fallback": fallback,
            "note": (
                f"这些字体这台机器上没有：{'、'.join(missing)}；实际用 {fallback} 渲染"
                if missing
                else ""
            ),
        }

    def _style_digest(self, project_id: str = "", style_id: str = "") -> tuple[dict[str, Any], str]:
        """有效样式 + 指纹，一次算好。

        导出计划与 skip_exported 判断都从这里取：**签名只能有一个 owner**。
        两处各拼一份的后果已经出现过——签名里加了 style_hash、跳过逻辑没跟，
        于是「同样的参数」永远匹配不上，skip_exported 形同关闭。
        """
        style, _scope = self.effective_style(project_id=project_id, style_id=style_id)
        validated, _warnings = _S.styles_core.validate(style)
        return validated, self.style_hash(validated)

    def style_effective_get(self, project_id: str = "") -> dict[str, Any]:
        """当前作用域的有效样式。**只读**：查看项目不会创建覆盖（决策档补充约束）。"""
        pid = str(project_id or "").strip()
        if pid:
            self._project_or_404(pid)
        style, scope = self.effective_style(project_id=pid)
        validated, warnings = _S.styles_core.validate(style)
        global_conf = self._global_style_config()
        return {
            "config": validated,
            "scope": scope,
            "inherited": scope != "project",
            "base_preset_id": str(validated.get("base_preset_id") or ""),
            "revision": self.style_hash(validated),
            "global_revision": self.style_hash(global_conf),
            "warnings": warnings,
            "actual_fonts": self._actual_fonts(validated),
            # 两个画布不是一回事：canvas 是预览用的缩略尺寸（1280×720），
            # reference 是字号的实际基准（1920×1080）。界面要同时显示——
            # 只给 canvas，用户会以为"72 号"是按 1280 宽算的，换到成片上对不上。
            "canvas": _S.styles_core.canvas_size(validated),
            "reference": _S.styles_core.reference_canvas(validated),
        }

    def style_effective_put(
        self,
        project_id: str = "",
        config: dict[str, Any] | None = None,
        base_preset_id: str = "",
        revision: str = "",
    ) -> dict[str, Any]:
        """保存当前作用域。

        - 全局：写进 config.subtitle.default_style_config 并落盘（显式保存才写文件）。
        - 项目：写 wb_project.subtitle_style_json（整份覆盖）。

        无效输入**不落盘**：validate 先跑，错了整份拒收，上一份有效配置原样保留
        （决策档补充约束）。revision 是乐观锁，只防"旧窗口覆盖新改动"。
        """
        pid = str(project_id or "").strip()
        if pid:
            self._project_or_404(pid)
        current, scope = self.effective_style(project_id=pid)
        if str(revision or "").strip() and str(revision) != self.style_hash(current):
            raise _S.WBError(
                "CONFLICT",
                "这份样式已经被别处改过了，刷新后再改",
                {"current_revision": self.style_hash(current)},
            )
        base = _S.styles_core.normalize(current)
        merged = _S.styles_core.normalize(config or {}, base=base)
        if base_preset_id:
            merged["base_preset_id"] = str(base_preset_id)
        style, warnings = _S.styles_core.validate(merged)
        if pid:
            self.repo.project_style_put(pid, style)
            self.events.emit("library.changed", {"project_id": pid, "reason": "style.effective"})
        else:
            self.cfg.subtitle.default_style_config = style
            self.cfg.save()
            self.events.emit("config.changed", {"scope": "subtitle.default_style_config"})
        # 返回**保存后**的作用域，不是保存前解析到的那个：在项目页第一次保存时
        # 前一刻还是 global（在继承），保存完就是 project。回保存前的值会让界面
        # 继续显示"正在继承"，用户以为没存上，再点一次才发现其实存了。
        saved_scope = "project" if pid else "global"
        return {
            "config": style,
            "scope": saved_scope,
            # get / put / reset 三处返回同构：前端只看 inherited，不用各处猜 scope
            "inherited": saved_scope != "project",
            "previous_scope": scope,
            "revision": self.style_hash(style),
            "warnings": warnings,
            "saved": True,
        }

    def style_effective_reset(self, project_id: str = "") -> dict[str, Any]:
        """恢复继承：项目写 NULL（回到全局），全局清掉工作配置（回到内置 default）。"""
        pid = str(project_id or "").strip()
        if pid:
            self._project_or_404(pid)
            self.repo.project_style_clear(pid)
            self.events.emit("library.changed", {"project_id": pid, "reason": "style.effective"})
        else:
            self.cfg.subtitle.default_style_config = {}
            self.cfg.subtitle.default_style = "default"
            self.cfg.save()
            self.events.emit("config.changed", {"scope": "subtitle.default_style_config"})
        style, scope = self.effective_style(project_id=pid)
        validated, warnings = _S.styles_core.validate(style)
        return {
            "config": validated,
            "scope": scope,
            # 与 get / put 同构：前端拿同一份字段判断「还在继承吗」，
            # 少一个 inherited，页面就只能靠 scope 猜，两处判法迟早不一致。
            "inherited": scope != "project",
            "revision": self.style_hash(validated),
            "warnings": warnings,
            "reset": True,
        }

    def _style_ass_text(
        self,
        style: dict[str, Any],
        segments: list[dict[str, Any]],
        *,
        height: int = 0,
        start_ms: int = 0,
        end_ms: int = 0,
    ) -> str:
        """把样式与字幕段渲成一份 ASS 文本（导出与烧录共用同一入口）。"""
        items = segments
        if start_ms or end_ms:
            items = _S.subtitles.window(segments, start_ms, end_ms)
        return _S.subtitles.format_ass(items, style=style, height=height)
