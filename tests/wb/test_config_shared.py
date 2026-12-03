"""单文件 workbench.json 的形状与脱敏契约（D2.1：Q2=A 单文件）。

旧双文件时代的契约（yaml 只含 bili-scribe 认识的键 / 扩展进 sidecar / 老形状就地重写）
已随 D2.1 退场。本文件钉的是新契约：

1. 唯一落盘文件是 workbench.json：save() 不生成 config.yaml / .bak / .tmp。
2. 配置层彻底脱离 bili_scribe.config：源码不 import bili_scribe，工作台独有段
   （desktop / app / legacy_import / clip 等）在同一个 JSON 里独立演化。
3. 顶层 schema_version 恒为 1（写盘归一）。
4. desktop.skin 直接持久化四肤值，不再投影成 ark/exhibition。
5. public_view() 脱敏：llm.api_key 整个移除，providers[*].api_key 清空但保留 key_tail。
"""

from __future__ import annotations

import ast
import json
from pathlib import Path

from video_workbench import config as wb_config
from video_workbench.config import SKIN_KEYS, WorkbenchConfig, migrate_config


def _write_json(path: Path, payload: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path


def _payload(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _names(folder: Path) -> list[str]:
    return sorted(p.name for p in folder.iterdir())


# ---------------------------------------------------------------- 1. 单文件落盘


def test_save_writes_only_workbench_json_and_never_a_yaml_or_backup(tmp_path: Path) -> None:
    """save() 只原子写 workbench.json：目录里不许出现 config.yaml / .bak / .tmp。"""
    folder = tmp_path / "profile"
    folder.mkdir()
    path = folder / "workbench.json"
    cfg = WorkbenchConfig.load(str(path))
    cfg.apply({"ui": {"skin": "system"}})

    info = cfg.save()

    assert Path(info["path"]) == path
    assert info["ext"] is None
    assert info["backup"] is None
    assert info["schema_version"] == 1
    assert _names(folder) == ["workbench.json"]
    assert not (folder / "config.yaml").exists()
    assert not list(folder.glob("*.yaml"))
    assert not list(folder.glob("*.yml"))
    assert not list(folder.glob("*.bak"))
    assert not list(folder.glob("*.tmp"))

    # 连续保存也不生成备份/临时残留。
    cfg.save()
    cfg.save()
    assert _names(folder) == ["workbench.json"]


# ---------------------------------------------------------------- 2. 脱离 bili_scribe.config


def test_config_module_does_not_import_bili_scribe() -> None:
    """配置层是自持的 WorkbenchConfig，不再 import bili_scribe.config 的任何东西。"""
    source = Path(wb_config.__file__).read_text(encoding="utf-8")
    tree = ast.parse(source)
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module)
    offenders = sorted(
        name for name in imported if name == "bili_scribe" or name.startswith("bili_scribe.")
    )
    assert offenders == [], f"配置层仍在 import {offenders}"

    # 旧投影函数必须已经退场；留着它们就说明还有第二份形状真源。
    assert not hasattr(wb_config, "to_bili_config")
    assert not hasattr(wb_config, "project_desktop_skin")


def test_workbench_only_sections_round_trip_in_one_json(tmp_path: Path) -> None:
    """desktop / app / legacy_import / clip 等 bili-scribe 不认识的段，单文件里独立演化。"""
    path = _write_json(
        tmp_path / "sections" / "workbench.json",
        {
            "schema_version": 1,
            "desktop": {"skin": "studio", "mica_enabled": False, "sound_mode": "muted"},
            "app": {"language": "en-US", "active_task_mode": "custom"},
            "legacy_import": {
                "completed": True,
                "imported_at": "2026-01-02T03:04:05",
                "source_dir": "C:/old/.bili-scribe",
            },
            "clip": {"highlight_min_seconds": 20, "candidate_count": 8},
            "collect": {"frames": {"enabled": False, "max_frames": 6}},
        },
    )

    cfg = WorkbenchConfig.load(str(path))
    assert cfg.desktop.skin == "studio"
    assert cfg.desktop.mica_enabled is False
    assert cfg.desktop.sound_mode == "muted"
    assert cfg.app.language == "en-US"
    assert cfg.app.active_task_mode == "custom"
    assert cfg.legacy_import.completed is True
    assert cfg.legacy_import.source_dir == "C:/old/.bili-scribe"
    assert cfg.clip.highlight_min_seconds == 20
    assert cfg.collect.frames.enabled is False

    cfg.save()
    saved = _payload(path)
    assert saved["desktop"]["skin"] == "studio"
    assert saved["app"]["language"] == "en-US"
    assert saved["legacy_import"]["completed"] is True
    assert saved["clip"]["highlight_min_seconds"] == 20

    reloaded = WorkbenchConfig.load(str(path))
    assert reloaded.desktop.skin == "studio"
    assert reloaded.legacy_import.imported_at == "2026-01-02T03:04:05"


# ---------------------------------------------------------------- 3. desktop.skin 四值


def test_desktop_skin_persists_all_four_values_without_projection(tmp_path: Path) -> None:
    """desktop.skin 直接持久化 studio / ark / exhibition / system，不做兼容投影。"""
    path = tmp_path / "skins" / "workbench.json"
    cfg = WorkbenchConfig.load(str(path))
    assert SKIN_KEYS == ("studio", "ark", "exhibition", "system")

    for skin in SKIN_KEYS:
        result = cfg.apply_desktop_prefs({"skin": skin})
        assert result["skin"] == skin
        cfg.save()

        payload = _payload(path)
        assert payload["desktop"]["skin"] == skin
        assert payload["schema_version"] == 1
        # ui.skin 不被 desktop.skin 带着走：两者独立。
        assert payload["ui"]["skin"] == "ark"

        reloaded = WorkbenchConfig.load(str(path))
        assert reloaded.desktop.skin == skin
        assert reloaded.ui.skin == "ark"


# ---------------------------------------------------------------- 4. schema_version


def test_top_level_schema_version_is_one_after_every_save(tmp_path: Path) -> None:
    """顶层 schema_version 写盘恒为 1；旧文件里的别的版本会被归一。"""
    path = _write_json(
        tmp_path / "schema" / "workbench.json",
        {"schema_version": 42, "llm": {"model": "schema-model"}},
    )
    cfg = WorkbenchConfig.load(str(path))
    assert cfg.llm.model == "schema-model"

    info = cfg.save()
    assert info["schema_version"] == 1
    assert _payload(path)["schema_version"] == 1

    again = WorkbenchConfig.load(str(path))
    assert again.save()["schema_version"] == 1
    assert _payload(path)["schema_version"] == 1

    # migrate_config 幂等：同一份旧形状连跑两次结果完全一致。
    raw = {"schema_version": 42, "llm": {"model": "m"}, "providers": [{"id": "p"}]}
    once = migrate_config(raw)
    twice = migrate_config(once)
    assert once == twice
    assert once["schema_version"] == 1


# ---------------------------------------------------------------- 5. public_view 脱敏


def test_public_view_masks_llm_keys_and_keeps_only_the_tail(tmp_path: Path) -> None:
    """public_view 不泄露任何完整密钥；providers 只留尾 4 位供界面显示。"""
    path = _write_json(
        tmp_path / "secret" / "workbench.json",
        {
            "schema_version": 1,
            "llm": {
                "base_url": "https://api.example/v1",
                "api_key": "sk-live-SECRET-2E55",
                "model": "main-model",
                "active_provider": "p1",
                "providers": [
                    {
                        "id": "p1",
                        "name": "Provider One",
                        "base_url": "https://p1.example/v1",
                        "api_key": "sk-provider-ABCD",
                        "models": ["main-model"],
                    },
                    {
                        "id": "p2",
                        "name": "Provider Two",
                        "base_url": "https://p2.example/v1",
                        "api_key": "sk-1234",
                        "models": ["other-model"],
                    },
                ],
            },
        },
    )
    cfg = WorkbenchConfig.load(str(path))

    public = cfg.public_view()

    assert "api_key" not in public["llm"]
    providers = public["llm"]["providers"]
    assert [p["api_key"] for p in providers] == ["", ""]
    assert [p["key_tail"] for p in providers] == ["ABCD", "1234"]
    dumped = json.dumps(public, ensure_ascii=False)
    assert "sk-live-SECRET-2E55" not in dumped
    assert "sk-provider-ABCD" not in dumped
    assert "sk-1234" not in dumped
    assert public["llm"]["configured"] is True

    # public_view 只做视图，不改内存里的真值；设置页仍拿得到完整密钥。
    # load() 的 sync_providers() 会把 active_provider 的 key 同步到 llm.api_key。
    assert cfg.llm.api_key == "sk-provider-ABCD"
    settings = cfg.settings_view()
    assert settings["llm"]["api_key"] == "sk-provider-ABCD"
    assert settings["llm"]["providers"][0]["api_key"] == "sk-provider-ABCD"
