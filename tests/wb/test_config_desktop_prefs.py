"""app.desktop_prefs.get / put 的回归测试。

覆盖契约默认值、局部更新、workbench.json 持久化、studio/system 到
bili-scribe SKIN_KEYS 的投影，以及真实 bili_scribe.config.AppConfig 加载
config.yaml 零报错。测试只写 tmp_path，不碰真实用户配置。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml

from video_workbench.config import (
    DESKTOP_PREFS_FIELDS,
    WorkbenchConfig,
    project_desktop_skin,
)

DEFAULTS = {
    "skin": "studio",
    "mica_enabled": True,
    "sound_mode": "all",
    "keymap_preset": "premiere",
    "custom_keymaps": {},
    "active_layout": "default",
    "saved_layouts": [],
    "dev_tools_visible": False,
}


@pytest.fixture(autouse=True)
def _temp_home(monkeypatch, tmp_path: Path):
    """把 HOME/USERPROFILE 指到临时目录，避免任何默认配置路径落到真实用户目录。"""
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    yield


def _ext(cfg_path: Path) -> dict:
    return json.loads((cfg_path.parent / "workbench.json").read_text(encoding="utf-8"))


def _yaml(cfg_path: Path) -> dict:
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}


def _assert_contract_shape(value: dict) -> None:
    assert set(value) == set(DESKTOP_PREFS_FIELDS)


def test_get_returns_full_contract_with_defaults(service) -> None:
    response = service.router.dispatch("app.desktop_prefs.get")
    assert response["ok"] is True
    value = response["data"]
    _assert_contract_shape(value)
    assert value == DEFAULTS


def test_put_is_partial_and_persists_to_workbench_json(service, cfg_path: Path) -> None:
    response = service.router.dispatch(
        "app.desktop_prefs.put",
        {
            "mica_enabled": False,
            "sound_mode": "background",
            "custom_keymaps": {"CommandPalette": ["ctrl+k"]},
            "saved_layouts": [
                {
                    "id": "my-layout",
                    "name": "我的布局",
                    "workspaces": {},
                    "floatingPanels": {},
                }
            ],
        },
    )
    assert response["ok"] is True
    value = response["data"]
    _assert_contract_shape(value)
    # 没传的字段保持默认，传了的字段才变。
    assert value["skin"] == "studio"
    assert value["mica_enabled"] is False
    assert value["sound_mode"] == "background"
    assert value["keymap_preset"] == "premiere"
    assert value["custom_keymaps"] == {"CommandPalette": ["ctrl+k"]}
    assert value["saved_layouts"][0]["id"] == "my-layout"

    reloaded = WorkbenchConfig.load(str(cfg_path))
    assert reloaded.desktop_prefs_view() == value
    ext = _ext(cfg_path)
    assert ext["desktop"] == value
    # desktop 段绝不进共享 config.yaml。
    assert "desktop" not in _yaml(cfg_path)
    assert not (cfg_path.parent / "workbench.json.tmp").exists()


def test_skin_projection_never_leaks_studio_or_system(service, cfg_path: Path) -> None:
    for desktop_skin, expected in (("studio", "ark"), ("exhibition", "exhibition"), ("ark", "ark")):
        response = service.router.dispatch("app.desktop_prefs.put", {"skin": desktop_skin})
        assert response["ok"] is True, response
        assert response["data"]["skin"] == desktop_skin
        assert _yaml(cfg_path)["ui"]["skin"] == expected
        assert _ext(cfg_path)["desktop"]["skin"] == desktop_skin

    assert project_desktop_skin("studio") == "ark"
    assert project_desktop_skin("exhibition") == "exhibition"


def test_system_skin_uses_resolved_theme_and_falls_back_to_ark(
    service, cfg_path: Path, monkeypatch
) -> None:
    import video_workbench.config as config_mod

    monkeypatch.setattr(config_mod, "resolve_system_theme", lambda: "light")
    response = service.router.dispatch("app.desktop_prefs.put", {"skin": "system"})
    assert response["ok"] is True
    assert _yaml(cfg_path)["ui"]["skin"] == "exhibition"

    monkeypatch.setattr(config_mod, "resolve_system_theme", lambda: "dark")
    service.router.dispatch("app.desktop_prefs.put", {"skin": "system"})
    assert _yaml(cfg_path)["ui"]["skin"] == "ark"

    monkeypatch.setattr(config_mod, "resolve_system_theme", lambda: "")
    service.router.dispatch("app.desktop_prefs.put", {"skin": "system"})
    assert _yaml(cfg_path)["ui"]["skin"] == "ark"
    assert _ext(cfg_path)["desktop"]["skin"] == "system"


def test_invalid_patch_is_rejected_without_changing_state(service, cfg_path: Path) -> None:
    before = service.desktop_prefs_get()
    for patch in ({"skin": "dark"}, {"unknown_key": 1}, {"saved_layouts": [1]}):
        response = service.router.dispatch("app.desktop_prefs.put", patch)
        assert response["ok"] is False, (patch, response)
        assert response["error"]["code"] == "VALIDATION"
    assert service.desktop_prefs_get() == before


def test_bili_scribe_loader_reads_the_written_config_yaml(service, cfg_path: Path) -> None:
    from bili_scribe.config import AppConfig

    service.router.dispatch("app.desktop_prefs.put", {"skin": "studio"})
    reloaded = AppConfig.load(str(cfg_path))
    assert reloaded.ui.skin == "ark"
