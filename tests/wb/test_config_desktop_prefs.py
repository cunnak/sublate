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

from video_workbench.app.errors import WBError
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
    "language": "zh-CN",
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


def test_language_partial_update_only_touches_language(service) -> None:
    """只传 language 时，其它桌面偏好保持原样。"""
    before = service.desktop_prefs_get()
    response = service.router.dispatch("app.desktop_prefs.put", {"language": "en-US"})
    assert response["ok"] is True
    assert response["data"] == {**before, "language": "en-US"}
    assert service.desktop_prefs_get() == {**before, "language": "en-US"}


def test_language_update_syncs_app_info(service) -> None:
    """界面语言只有一个事实：desktop 更新后 app.info 必须读得到同一个值。"""
    response = service.router.dispatch("app.desktop_prefs.put", {"language": "en-US"})
    assert response["ok"] is True
    info = service.router.dispatch("app.info", {})["data"]
    assert info["language"] == "en-US"


def test_language_persists_across_reload(service, cfg_path: Path) -> None:
    response = service.router.dispatch("app.desktop_prefs.put", {"language": "en-US"})
    assert response["ok"] is True
    reloaded = WorkbenchConfig.load(str(cfg_path))
    assert reloaded.desktop.language == "en-US"
    assert reloaded.app.language == "en-US"
    assert _ext(cfg_path)["desktop"]["language"] == "en-US"


def test_invalid_language_is_rejected_without_changing_state(service) -> None:
    before_desktop = service.desktop_prefs_get()
    before_language = service.router.dispatch("app.info", {})["data"]["language"]
    response = service.router.dispatch("app.desktop_prefs.put", {"language": "fr-FR"})
    assert response["ok"] is False
    assert response["error"]["code"] == "VALIDATION"
    assert service.desktop_prefs_get() == before_desktop
    assert service.router.dispatch("app.info", {})["data"]["language"] == before_language


def test_apply_desktop_prefs_invalid_language_rolls_back_app_language(service) -> None:
    """绕过 RPC 的枚举校验也要整体回滚：app.language 不许被半截改动带走。"""
    before_desktop = service.desktop_prefs_get()
    before_language = service.cfg.app.language
    with pytest.raises(WBError) as exc:
        service.cfg.apply_desktop_prefs({"language": "fr-FR"})
    assert exc.value.code == "VALIDATION"
    assert service.cfg.app.language == before_language
    assert service.desktop_prefs_get() == before_desktop


def test_apply_app_section_language_syncs_desktop(service) -> None:
    """设置页走 app 段提交语言时，desktop 段要跟着变。"""
    service.cfg.apply({"app": {"language": "en-US"}})
    assert service.cfg.desktop.language == "en-US"


def test_load_aligns_app_language_when_desktop_field_is_absent(cfg_path: Path) -> None:
    """老 workbench.json 只有 app.language：load 后两处一致，且磁盘字节原样。"""
    ext_file = cfg_path.parent / "workbench.json"
    ext_file.write_text(
        json.dumps({"app": {"language": "en-US"}}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    before = ext_file.read_bytes()
    cfg = WorkbenchConfig.load(str(cfg_path))
    assert cfg.app.language == "en-US"
    assert cfg.desktop.language == "en-US"
    assert ext_file.read_bytes() == before


def test_load_aligns_desktop_language_when_app_field_is_absent(cfg_path: Path) -> None:
    """对称场景：老 workbench.json 只有 desktop.language。"""
    ext_file = cfg_path.parent / "workbench.json"
    ext_file.write_text(
        json.dumps({"desktop": {"language": "en-US"}}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    before = ext_file.read_bytes()
    cfg = WorkbenchConfig.load(str(cfg_path))
    assert cfg.app.language == "en-US"
    assert cfg.desktop.language == "en-US"
    assert ext_file.read_bytes() == before


def test_apply_full_settings_does_not_swallow_app_language(service) -> None:
    """settings.get 的完整视图里 desktop.language 仍是旧值：不许把 app.language 吞改回 zh-CN。"""
    assert service.cfg.app.language == "zh-CN"
    assert service.cfg.desktop.language == "zh-CN"
    values = service.cfg.settings_view()
    values["app"]["language"] = "en-US"
    service.cfg.apply(values)
    assert service.cfg.app.language == "en-US"
    assert service.cfg.desktop.language == "en-US"


def test_apply_rejects_invalid_app_language_even_when_desktop_has_valid_value(service) -> None:
    """非法 app.language 不许被同时提交的合法 desktop.language 覆盖掉。"""
    before_app = service.cfg.app.language
    before_desktop = service.cfg.desktop.language
    with pytest.raises(WBError) as exc:
        service.cfg.apply({"app": {"language": "fr-FR"}, "desktop": {"language": "en-US"}})
    assert exc.value.code == "VALIDATION"
    assert service.cfg.app.language == before_app
    assert service.cfg.desktop.language == before_desktop


def test_bili_scribe_loader_reads_the_written_config_yaml(service, cfg_path: Path) -> None:
    from bili_scribe.config import AppConfig

    service.router.dispatch("app.desktop_prefs.put", {"skin": "studio"})
    reloaded = AppConfig.load(str(cfg_path))
    assert reloaded.ui.skin == "ark"
