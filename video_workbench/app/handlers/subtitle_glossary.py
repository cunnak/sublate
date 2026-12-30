"""WorkbenchService handler mixin: subtitle_glossary."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any


class SubtitleGlossaryMixin:
    def glossary_get(self) -> dict[str, Any]:
        cfg = self.cfg.subtitle.translate
        pairs = _S.translator.parse_glossary(cfg.glossary)
        return {
            "entries": list(cfg.glossary or []),
            "pairs": [{"source": a, "target": b} for a, b in pairs],
            "target": cfg.target,
            "bilingual": bool(cfg.bilingual),
            "layout": cfg.layout,
        }

    def glossary_put(self, entries: list[str] | None = None) -> dict[str, Any]:
        """整表替换术语表并落盘。非法行在这里就挡掉，别等翻译时静默少一条。"""
        raw = [str(e).strip() for e in (entries or []) if str(e).strip()]
        bad = [e for e in raw if not _S.translator.parse_glossary([e])]
        if bad:
            raise _S.WBError(
                "VALIDATION",
                "这些行不是「原文=译文」的格式",
                "；".join(bad[:3]),
            )
        self.cfg.apply({"subtitle": {"translate": {"glossary": raw}}})
        saved = self.cfg.save()
        self.events.emit_now("app.settings", {"settings": self.cfg.public_view(), "saved": saved})
        return {"entries": raw, "count": len(raw), "saved": saved}

    def glossary_import_csv(self, path: str = "", merge: bool = True) -> dict[str, Any]:
        """从 CSV 导入术语表。表头可有可无，只认「第一列=原文，第二列=译文」。"""
        if not path:
            raise _S.WBError("VALIDATION", "缺少文件路径")
        src = _S.Path(path)
        if not src.is_file():
            raise _S.WBError("NOT_FOUND", "找不到这个 CSV", str(src))
        try:
            text = src.read_text(encoding="utf-8-sig")
        except UnicodeDecodeError:
            # 国内导出的表格常见 GBK，直接失败会让用户以为是软件坏了
            text = src.read_text(encoding="gbk", errors="replace")
        except OSError as exc:
            raise _S.WBError("IO", "CSV 读不出来", str(exc)) from exc
        rows = list(_S.csv.reader(_S.io.StringIO(text)))
        entries: list[str] = []
        for row in rows:
            cells = [str(c).strip() for c in row if str(c).strip()]
            if len(cells) < 2:
                continue
            if cells[0].lower() in {"source", "原文", "term"}:
                continue  # 表头
            entries.append(f"{cells[0]}={cells[1]}")
        if not entries:
            raise _S.WBError("VALIDATION", "这个 CSV 里没有可用的术语行", str(src))
        if merge:
            have = {
                str(e).split("=", 1)[0]: i
                for i, e in enumerate(
                    [str(x).strip() for x in (self.cfg.subtitle.translate.glossary or [])]
                )
            }
            merged = [
                str(x).strip()
                for x in (self.cfg.subtitle.translate.glossary or [])
                if str(x).strip()
            ]
            for e in entries:
                key = e.split("=", 1)[0]
                if key in have:
                    merged[have[key]] = e
                else:
                    merged.append(e)
                    have[key] = len(merged) - 1
            entries = merged
        return self.glossary_put(entries)

    def glossary_export_csv(self, path: str = "") -> dict[str, Any]:
        """导出术语表 CSV。不给路径就写到项目媒体根目录下，方便直接拿走出去。"""
        target_path = _S.Path(path) if path else _S.Path(self.cfg.media_root) / "glossary.csv"
        parent = self._resolve_manual_out_dir(str(target_path.parent))
        target_path = parent / target_path.name
        rows = [["source", "target"]]
        for source, dest in _S.translator.parse_glossary(self.cfg.subtitle.translate.glossary):
            rows.append([source, dest])
        try:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            with target_path.open("w", newline="", encoding="utf-8-sig") as handle:
                _S.csv.writer(handle).writerows(rows)
        except OSError as exc:
            raise _S.WBError("IO", "CSV 写不出去", str(exc)) from exc
        return {"path": str(target_path), "count": len(rows) - 1}
