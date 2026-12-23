"""desktop 偏好与 language 双向同步的配置层回归（D2.1 单文件 workbench.json）。

S1 时代的这些用例跑在旧项目的 AppConfig 与共享 config.yaml 上；
D2.1 之后配置只有一个真源：workbench.json（默认在 ~/.video-workbench/，显式路径
同样直接读那份 JSON）。因此本文件：

- 不再依赖旧配置包，也不对任何「投影成 ark / exhibition」做断言；
- 夹具直接写 workbench.json，不依赖 conftest 里 S3 才迁移的 config.yaml；
- skin 四值直接持久化：studio / ark / exhibition / system 原样进出。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.config import (
    DESKTOP_PREFS_FIELDS,
    SKIN_KEYS,
    WorkbenchConfig,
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
    "auto_check_updates": True,
}


@pytest.fixture(autouse=True)
def fake_home(tmp_path: Path, monkeypatch):
    """把 HOME / USERPROFILE 指到临时目录，避免默认配置路径落到真实用户目录。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    return home


@pytest.fixture
def cfg_file(tmp_path: Path) -> Path:
    """直接写 workbench.json——D2.1 的唯一真源，不走 config.yaml 旧夹具。"""
    folder = tmp_path / "profile"
    folder.mkdir()
    path = folder / "workbench.json"
    path.write_text(
        json.dumps({"schema_version": 1}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return path


@pytest.fixture
def cfg(cfg_file: Path) -> WorkbenchConfig:
    return WorkbenchConfig.load(str(cfg_file))


def _names(folder: Path) -> list[str]:
    return sorted(p.name for p in folder.iterdir())


def _assert_contract_shape(value: dict) -> None:
    assert set(value) == set(DESKTOP_PREFS_FIELDS)


def test_get_returns_full_contract_with_defaults(cfg: WorkbenchConfig) -> None:
    value = cfg.desktop_prefs_view()
    _assert_contract_shape(value)
    assert value == DEFAULTS


def test_put_is_partial_and_persists_to_workbench_json(
    cfg: WorkbenchConfig, cfg_file: Path
) -> None:
    value = cfg.apply_desktop_prefs(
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
        }
    )
    _assert_contract_shape(value)
    # 没传的字段保持默认，传了的字段才变。
    assert value["skin"] == "studio"
    assert value["mica_enabled"] is False
    assert value["sound_mode"] == "background"
    assert value["keymap_preset"] == "premiere"
    assert value["custom_keymaps"] == {"CommandPalette": ["ctrl+k"]}
    assert value["saved_layouts"][0]["id"] == "my-layout"

    cfg.save()
    # save() 只产出 workbench.json：没有 .bak / .tmp / config.yaml。
    assert _names(cfg_file.parent) == ["workbench.json"]

    reloaded = WorkbenchConfig.load(str(cfg_file))
    assert reloaded.desktop_prefs_view() == value
    payload = json.loads(cfg_file.read_text(encoding="utf-8"))
    assert payload["desktop"] == value


def test_save_writes_only_workbench_json(cfg: WorkbenchConfig, cfg_file: Path) -> None:
    cfg.desktop.mica_enabled = False
    cfg.save()
    assert _names(cfg_file.parent) == ["workbench.json"]
    assert not (cfg_file.parent / "config.yaml").exists()


def test_invalid_patch_is_rejected_without_changing_state(cfg: WorkbenchConfig) -> None:
    before = cfg.desktop_prefs_view()
    for patch in ({"skin": "dark"}, {"unknown_key": 1}, {"saved_layouts": [1]}):
        with pytest.raises(WBError) as exc:
            cfg.apply_desktop_prefs(patch)
        assert exc.value.code == "VALIDATION"
    assert cfg.desktop_prefs_view() == before


def test_skin_four_values_persist_verbatim(cfg_file: Path) -> None:
    """skin 四值直接进 workbench.json，不再投影成 ark / exhibition。"""
    assert SKIN_KEYS == ("studio", "ark", "exhibition", "system")

    for skin in SKIN_KEYS:
        cfg = WorkbenchConfig.load(str(cfg_file))
        cfg.apply_desktop_prefs({"skin": skin})
        cfg.save()
        payload = json.loads(cfg_file.read_text(encoding="utf-8"))
        assert payload["desktop"]["skin"] == skin
        # desktop 段不再往 ui.skin 做兼容投影：ui.skin 仍是它自己的值。
        assert payload["ui"]["skin"] == "ark"
        assert WorkbenchConfig.load(str(cfg_file)).desktop.skin == skin

    for skin in SKIN_KEYS:
        cfg = WorkbenchConfig.load(str(cfg_file))
        cfg.apply({"ui": {"skin": skin}})
        cfg.save()
        payload = json.loads(cfg_file.read_text(encoding="utf-8"))
        assert payload["ui"]["skin"] == skin


# ---------------------------------------------------------------- language 双向同步


def test_load_aligns_desktop_language_when_app_field_is_absent(cfg_file: Path) -> None:
    """老 workbench.json 只有 app.language：load 后两处一致，且磁盘字节原样。"""
    cfg_file.write_text(
        json.dumps({"app": {"language": "en-US"}}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    before = cfg_file.read_bytes()

    cfg = WorkbenchConfig.load(str(cfg_file))

    assert cfg.app.language == "en-US"
    assert cfg.desktop.language == "en-US"
    assert cfg_file.read_bytes() == before


def test_load_aligns_app_language_when_desktop_field_is_absent(cfg_file: Path) -> None:
    """对称场景：老 workbench.json 只有 desktop.language。"""
    cfg_file.write_text(
        json.dumps({"desktop": {"language": "en-US"}}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    before = cfg_file.read_bytes()

    cfg = WorkbenchConfig.load(str(cfg_file))

    assert cfg.app.language == "en-US"
    assert cfg.desktop.language == "en-US"
    assert cfg_file.read_bytes() == before


def test_apply_app_section_language_syncs_desktop(cfg: WorkbenchConfig, cfg_file: Path) -> None:
    """设置页走 app 段提交语言时，desktop 段要跟着变。"""
    cfg.apply({"app": {"language": "en-US"}})

    assert cfg.app.language == "en-US"
    assert cfg.desktop.language == "en-US"
    cfg.save()
    assert WorkbenchConfig.load(str(cfg_file)).desktop.language == "en-US"


def test_apply_desktop_section_language_syncs_app(cfg: WorkbenchConfig, cfg_file: Path) -> None:
    """桌面壳走 desktop 段提交语言时，app 段跟着变，其它桌面偏好不动。"""
    before = cfg.desktop_prefs_view()

    cfg.apply({"desktop": {"language": "en-US"}})

    assert cfg.app.language == "en-US"
    assert cfg.desktop.language == "en-US"
    assert cfg.desktop_prefs_view() == {**before, "language": "en-US"}
    cfg.save()
    assert WorkbenchConfig.load(str(cfg_file)).app.language == "en-US"


def test_apply_both_languages_changed_differently_raises_and_rolls_back(
    cfg: WorkbenchConfig,
) -> None:
    """两侧同时被改成不同值：判不出以哪边为准，必须整体回滚。"""
    cfg.desktop.language = "en-US"  # 模拟历史文件里两边不一致的旧状态
    before_app = cfg.app.language
    before_desktop = cfg.desktop.language

    with pytest.raises(WBError) as exc:
        cfg.apply({"app": {"language": "en-US"}, "desktop": {"language": "zh-CN"}})

    assert exc.value.code == "VALIDATION"
    assert (cfg.app.language, cfg.desktop.language) == (before_app, before_desktop)


def test_invalid_language_is_rejected_without_changing_state(cfg: WorkbenchConfig) -> None:
    before_desktop = cfg.desktop_prefs_view()
    before_app = cfg.app.language

    with pytest.raises(WBError) as exc:
        cfg.apply({"app": {"language": "fr-FR"}})

    assert exc.value.code == "VALIDATION"
    assert cfg.desktop_prefs_view() == before_desktop
    assert cfg.app.language == before_app


def test_apply_desktop_prefs_invalid_language_rolls_back_app_language(
    cfg: WorkbenchConfig,
) -> None:
    """绕过 Settings 的枚举校验也要整体回滚：app.language 不许被半截改动带走。"""
    before_desktop = cfg.desktop_prefs_view()
    before_app = cfg.app.language

    with pytest.raises(WBError) as exc:
        cfg.apply_desktop_prefs({"language": "fr-FR"})

    assert exc.value.code == "VALIDATION"
    assert cfg.app.language == before_app
    assert cfg.desktop_prefs_view() == before_desktop


def test_apply_full_settings_does_not_swallow_app_language(cfg: WorkbenchConfig) -> None:
    """settings_view 的完整视图里 desktop.language 仍是旧值：不许把 app.language 吞改回 zh-CN。"""
    assert cfg.app.language == "zh-CN"
    assert cfg.desktop.language == "zh-CN"
    values = cfg.settings_view()
    values["app"]["language"] = "en-US"

    cfg.apply(values)

    assert cfg.app.language == "en-US"
    assert cfg.desktop.language == "en-US"


def test_apply_rejects_invalid_app_language_even_when_desktop_has_valid_value(
    cfg: WorkbenchConfig,
) -> None:
    """非法 app.language 不许被同时提交的合法 desktop.language 覆盖掉。"""
    before_app = cfg.app.language
    before_desktop = cfg.desktop.language

    with pytest.raises(WBError) as exc:
        cfg.apply({"app": {"language": "fr-FR"}, "desktop": {"language": "en-US"}})

    assert exc.value.code == "VALIDATION"
    assert cfg.app.language == before_app
    assert cfg.desktop.language == before_desktop
