"""check_colors.py 的桌面端扩展回归。"""

from __future__ import annotations

import importlib.util
from pathlib import Path


def _load_check_colors():
    path = Path(__file__).resolve().parents[2] / "scripts" / "check_colors.py"
    spec = importlib.util.spec_from_file_location("wb_check_colors", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_tsx_and_ts_color_literals_are_reported_but_tokens_css_is_allowed(tmp_path) -> None:
    module = _load_check_colors()
    root = tmp_path / "desktop" / "src"
    (root / "styles").mkdir(parents=True)
    (root / "App.tsx").write_text("const style = { color: '#ff0000' };\n", encoding="utf-8")
    (root / "widget.ts").write_text("export const tone = 'rgb(1, 2, 3)';\n", encoding="utf-8")
    (root / "styles" / "tokens.css").write_text(":root { --color: #ff0000; }\n", encoding="utf-8")

    hits = module.check(str(root))

    assert sorted(hit[0] for hit in hits) == ["App.tsx", "widget.ts"]
