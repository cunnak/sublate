"""D2.1 单文件配置（workbench.json）的落盘判据。

这里只测真实文件行为：每个用例都把 HOME / USERPROFILE 指到 tmp_path，
所有配置、迁移来源与生成物都在临时目录里；没有用替身替换存储层。

覆盖 t5 合同的 10 类行为：

1. 默认路径与「save 只写 workbench.json」
2. 首次迁移优先级 1（新家 config.yaml + workbench.llm.json sidecar）
3. 旧家 ~/.bili-scribe 回落且目录零写入
4. 显式 .json 直接读写
5. 显式 .yaml 只读导入、save 落同目录 workbench.json
6. 显式 --config 的隔离目录不变量（wb.db / key.bin）
7. schema_version 恒为 1、migrate_config 幂等
8. 未知键 load 不阻断、apply 仍 VALIDATION、日志不泄漏值
9. legacy_import 段可读写
10. 默认存储落在 ~/.video-workbench
"""

from __future__ import annotations

import json
import logging
from pathlib import Path

import pytest
import yaml

from video_workbench.app.errors import WBError
from video_workbench.config import (
    CONFIG_SCHEMA_VERSION,
    COOKIES_FROM_VALUES,
    ENV_API_KEY,
    LEGACY_ENV_API_KEY,
    LegacyImportState,
    WorkbenchConfig,
    migrate_config,
    validate,
)


@pytest.fixture(autouse=True)
def fake_home(tmp_path: Path, monkeypatch):
    """每个用例一个独立假家；顺带清掉会覆盖配置的环境变量。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.delenv(ENV_API_KEY, raising=False)
    monkeypatch.delenv(LEGACY_ENV_API_KEY, raising=False)
    return home


def _write_json(path: Path, payload: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return path


def _names(folder: Path) -> list[str]:
    return sorted(p.name for p in folder.iterdir())


def _tree_snapshot(root: Path) -> dict[str, tuple[int, int]]:
    """目录树的（字节数, mtime_ns）快照：只读迁移不许新增或改动任何文件。"""
    return {
        str(p.relative_to(root)): (p.stat().st_size, p.stat().st_mtime_ns)
        for p in sorted(root.rglob("*"))
        if p.is_file()
    }


# ---------------------------------------------------------------- 1. 默认路径


def test_default_path_and_save_writes_only_workbench_json(fake_home: Path) -> None:
    cfg = WorkbenchConfig.load()

    expected = fake_home / ".video-workbench" / "workbench.json"
    assert Path(str(cfg.source_path)) == expected
    assert cfg.migrated_from is None
    # 只读装载不落盘：首启不该在用户家里凭空写东西。
    assert not expected.exists()

    info = cfg.save()

    assert Path(info["path"]) == expected
    assert info["schema_version"] == CONFIG_SCHEMA_VERSION
    # 目录里只有 workbench.json：没有 .yaml / .bak / .tmp 残留。
    assert _names(expected.parent) == ["workbench.json"]
    assert not any(p.suffix in {".yaml", ".yml", ".bak", ".tmp"} for p in expected.parent.iterdir())
    payload = json.loads(expected.read_text(encoding="utf-8"))
    assert payload["schema_version"] == 1


# ---------------------------------------------------------------- 2. 首次迁移优先级 1


def test_first_migration_reads_new_home_yaml_and_sidecar(fake_home: Path) -> None:
    new_home = fake_home / ".video-workbench"
    new_home.mkdir()
    yaml_path = new_home / "config.yaml"
    yaml_path.write_text("llm:\n  model: yaml-model\n  temperature: 0.42\n", encoding="utf-8")
    yaml_before = yaml_path.read_bytes()
    sidecar = new_home / "workbench.llm.json"
    sidecar.write_text(
        json.dumps(
            {
                "providers": [
                    {
                        "id": "sideprov",
                        "name": "Side Provider",
                        "base_url": "https://side.example/v1",
                        "api_key": "sk-side",
                        "models": ["side-model"],
                    }
                ],
                "active_provider": "sideprov",
                "tasks": {"summary": "side-task-model"},
            }
        ),
        encoding="utf-8",
    )

    cfg = WorkbenchConfig.load()

    assert cfg.migrated_from == str(yaml_path)
    assert cfg.llm.tasks.summary == "side-task-model"  # sidecar 合并进来了
    assert cfg.llm.active_provider == "sideprov"
    assert cfg.llm.model == "side-model"  # 服务商模型接管扁平字段
    assert cfg.llm.temperature == 0.42  # yaml 自己的值还在

    # 旧 YAML 字节不变；新家生成 workbench.json；旧家不被创建。
    assert yaml_path.read_bytes() == yaml_before
    assert cfg.source_path == str(new_home / "workbench.json")
    payload = json.loads((new_home / "workbench.json").read_text(encoding="utf-8"))
    assert payload["schema_version"] == 1
    assert [p["id"] for p in payload["llm"]["providers"]] == ["sideprov"]
    assert not (fake_home / ".bili-scribe").exists()


def test_new_home_yaml_wins_over_the_legacy_home(fake_home: Path) -> None:
    new_home = fake_home / ".video-workbench"
    new_home.mkdir()
    (new_home / "config.yaml").write_text("llm:\n  model: new-home-model\n", encoding="utf-8")
    legacy = fake_home / ".bili-scribe"
    legacy.mkdir()
    (legacy / "config.yaml").write_text("llm:\n  model: legacy-model\n", encoding="utf-8")
    legacy_before = _tree_snapshot(legacy)

    cfg = WorkbenchConfig.load()

    assert cfg.llm.model == "new-home-model"
    assert cfg.migrated_from == str(new_home / "config.yaml")
    assert _tree_snapshot(legacy) == legacy_before


# ---------------------------------------------------------------- 3. 旧家回落


def test_legacy_home_fallback_migrates_without_writing_the_legacy_dir(fake_home: Path) -> None:
    legacy = fake_home / ".bili-scribe"
    legacy.mkdir()
    legacy_yaml = legacy / "config.yaml"
    legacy_yaml.write_text(
        "llm:\n  model: legacy-home-model\n  max_tokens: 4096\n", encoding="utf-8"
    )
    before = _tree_snapshot(legacy)

    cfg = WorkbenchConfig.load()

    assert cfg.migrated_from == str(legacy_yaml)
    assert cfg.llm.model == "legacy-home-model"
    assert cfg.llm.max_tokens == 4096

    new_json = fake_home / ".video-workbench" / "workbench.json"
    assert new_json.exists()
    # 旧家目录内文件集合与 mtime 都不变（连 .bak / 临时文件都不许多）。
    assert sorted(p.name for p in legacy.iterdir()) == ["config.yaml"]
    assert _tree_snapshot(legacy) == before


# ---------------------------------------------------------------- 4. 显式 .json


def test_explicit_json_is_read_and_written_in_place(fake_home: Path, tmp_path: Path) -> None:
    path = _write_json(
        tmp_path / "portable" / "workbench.json",
        {"llm": {"model": "explicit-model"}, "server": {"port": 9123}},
    )

    cfg = WorkbenchConfig.load(str(path))

    assert Path(str(cfg.source_path)) == path
    assert cfg.llm.model == "explicit-model"
    assert cfg.server.port == 9123
    assert cfg.migrated_from is None

    cfg.download.quality = "720p"
    info = cfg.save()

    assert Path(info["path"]) == path
    assert _names(path.parent) == ["workbench.json"]
    payload = json.loads(path.read_text(encoding="utf-8"))
    assert payload["download"]["quality"] == "720p"
    assert WorkbenchConfig.load(str(path)).download.quality == "720p"


# ---------------------------------------------------------------- 5. 显式 .yaml


def test_explicit_yaml_is_read_only_import_and_saves_to_workbench_json(
    fake_home: Path, tmp_path: Path
) -> None:
    folder = tmp_path / "portable-yaml"
    folder.mkdir()
    yaml_path = folder / "settings.yaml"
    yaml_path.write_text(
        yaml.safe_dump({"llm": {"model": "yaml-import-model"}}, allow_unicode=True),
        encoding="utf-8",
    )
    yaml_before = yaml_path.read_bytes()

    cfg = WorkbenchConfig.load(str(yaml_path))

    json_path = folder / "workbench.json"
    assert cfg.llm.model == "yaml-import-model"
    assert Path(str(cfg.source_path)) == json_path
    # 显式 yaml 只作只读导入源：装载阶段不生成 workbench.json。
    assert not json_path.exists()
    assert yaml_path.read_bytes() == yaml_before

    info = cfg.save()

    assert Path(info["path"]) == json_path
    assert yaml_path.read_bytes() == yaml_before
    assert json_path.exists()
    assert _names(folder) == ["settings.yaml", "workbench.json"]
    assert WorkbenchConfig.load(str(json_path)).llm.model == "yaml-import-model"


# ---------------------------------------------------------------- 6. 隔离目录不变量


def test_explicit_config_dir_isolates_db_and_key(fake_home: Path, tmp_path: Path) -> None:
    folder = tmp_path / "isolated"
    folder.mkdir()
    path = _write_json(folder / "workbench.json", {"app": {"language": "en-US"}})

    cfg = WorkbenchConfig.load(str(path))

    assert cfg.db_path == str(folder / "wb.db")
    assert cfg.key_path == str(folder / "key.bin")
    assert Path(cfg.db_path).parent == folder
    assert Path(cfg.key_path).parent == folder
    # 显式 --config 时数据文件跟着配置走：默认新家一个目录都不该被建出来。
    assert not (fake_home / ".video-workbench").exists()

    cfg.save()
    payload = json.loads(path.read_text(encoding="utf-8"))
    assert payload["storage"]["db_path"] == str(folder / "wb.db")
    assert payload["storage"]["key_path"] == str(folder / "key.bin")


def test_explicit_storage_paths_win_over_the_isolation_default(
    fake_home: Path, tmp_path: Path
) -> None:
    folder = tmp_path / "custom-storage"
    folder.mkdir()
    custom_db = folder / "data" / "custom.db"
    custom_key = folder / "secrets" / "custom.bin"
    path = _write_json(
        folder / "workbench.json",
        {"storage": {"db_path": str(custom_db), "key_path": str(custom_key)}},
    )

    cfg = WorkbenchConfig.load(str(path))

    assert cfg.db_path == str(custom_db)
    assert cfg.key_path == str(custom_key)


# ---------------------------------------------------------------- 7. schema_version / 幂等


def test_schema_version_is_one_and_migrate_config_is_idempotent(tmp_path: Path) -> None:
    assert CONFIG_SCHEMA_VERSION == 1

    raw = {
        "schema_version": 7,
        "providers": [{"id": "p1", "name": "P1"}],
        "active_provider": "p1",
        "tasks": {"summary": "task-model"},
        "llm": {"temperature": 0.55},
    }

    first = migrate_config(raw)
    second = migrate_config(first)

    assert first == second
    assert first["schema_version"] == 1
    assert first["llm"]["providers"] == [{"id": "p1", "name": "P1"}]
    assert first["llm"]["active_provider"] == "p1"
    assert first["llm"]["tasks"] == {"summary": "task-model"}
    assert first["llm"]["temperature"] == 0.55
    assert "providers" not in first and "tasks" not in first
    assert raw["schema_version"] == 7  # 不改调用方传进来的对象

    path = tmp_path / "schema" / "workbench.json"
    _write_json(path, {"schema_version": 99, "llm": {"model": "m"}})
    info = WorkbenchConfig.load(str(path)).save()
    assert info["schema_version"] == 1
    assert json.loads(path.read_text(encoding="utf-8"))["schema_version"] == 1


# ---------------------------------------------------------------- 8. 未知键


def test_unknown_keys_warn_by_name_and_never_leak_values(
    fake_home: Path, tmp_path: Path, caplog
) -> None:
    secret_top = "sk-TOP-SECRET-0123456789"  # allow-secret-fixture
    secret_nested = "sk-NESTED-SECRET-9876543210"  # allow-secret-fixture
    path = _write_json(
        tmp_path / "unknown" / "workbench.json",
        {
            "app": {"language": "en-US"},
            "unknown_section": {"token": secret_top},
            "storage": {"unknown_option": secret_nested},
        },
    )

    with caplog.at_level(logging.WARNING, logger="video_workbench.config"):
        cfg = WorkbenchConfig.load(str(path))

    # load 不抛：同文件里的已知值照常生效，未知键只记键名。
    assert cfg.app.language == "en-US"
    assert "unknown_section" in cfg.foreign_keys
    assert "storage.unknown_option" in cfg.foreign_keys
    assert "unknown_section" in caplog.text
    assert "storage.unknown_option" in caplog.text
    assert secret_top not in caplog.text
    assert secret_nested not in caplog.text

    # 同一份内容走 apply：未知段仍然 VALIDATION，且错误里不带值。
    with pytest.raises(WBError) as top_exc:
        cfg.apply({"unknown_section": {"token": secret_top}})
    assert top_exc.value.code == "VALIDATION"
    assert secret_top not in f"{top_exc.value.message} {top_exc.value.detail}"

    with pytest.raises(WBError) as nested_exc:
        cfg.apply({"storage": {"unknown_option": secret_nested}})
    assert nested_exc.value.code == "VALIDATION"
    assert "unknown_option" in nested_exc.value.message
    assert secret_nested not in f"{nested_exc.value.message} {nested_exc.value.detail}"


# ---------------------------------------------------------------- 9. legacy_import 段


def test_legacy_import_section_round_trips(tmp_path: Path) -> None:
    path = tmp_path / "legacy-import" / "workbench.json"
    cfg = WorkbenchConfig.load(str(path))
    assert cfg.legacy_import == LegacyImportState()

    cfg.legacy_import.completed = True
    cfg.legacy_import.imported_at = "2026-02-03T04:05:06"
    cfg.legacy_import.source_dir = str(tmp_path / "old-home")
    cfg.save()

    payload = json.loads(path.read_text(encoding="utf-8"))
    assert payload["legacy_import"] == {
        "completed": True,
        "imported_at": "2026-02-03T04:05:06",
        "source_dir": str(tmp_path / "old-home"),
    }
    again = WorkbenchConfig.load(str(path))
    assert again.legacy_import == cfg.legacy_import


# ---------------------------------------------------------------- 10. 默认存储


def test_default_storage_lives_under_the_workbench_home(fake_home: Path) -> None:
    cfg = WorkbenchConfig.load()

    workbench_home = fake_home / ".video-workbench"
    assert cfg.storage.db_path == "~/.video-workbench/wb.db"
    assert cfg.storage.key_path == "~/.video-workbench/key.bin"
    assert Path(cfg.db_path).name == "wb.db"
    assert Path(cfg.db_path).parent == workbench_home
    assert Path(cfg.key_path).name == "key.bin"
    assert Path(cfg.key_path).parent == workbench_home
    assert cfg.download.cookies_from == "local"


# ---------------------------------------------------------------- 11. cookies_from 兼容与校验


def test_legacy_cookies_from_bili_scribe_maps_to_local_and_is_idempotent(
    tmp_path: Path,
) -> None:
    """旧值只读映射：load 与 migrate_config 都归一到 local，重复迁移不变。"""
    assert "bili_scribe" not in COOKIES_FROM_VALUES  # 旧值不属于新允许集合，只由迁移映射
    path = _write_json(
        tmp_path / "legacy-cookies" / "workbench.json",
        {"download": {"cookies_from": "bili_scribe"}},
    )

    cfg = WorkbenchConfig.load(str(path))
    assert cfg.download.cookies_from == "local"

    first = migrate_config({"download": {"cookies_from": "bili_scribe"}})
    second = migrate_config(first)
    assert first["download"]["cookies_from"] == "local"
    assert second == first


def test_invalid_cookies_from_raises_validation(tmp_path: Path) -> None:
    bad = "definitely-not-allowed"

    bad_path = _write_json(
        tmp_path / "bad-cookies" / "workbench.json",
        {"download": {"cookies_from": bad}},
    )
    # load 末尾会走 validate：坏值当场报 VALIDATION，绝不静默回落。
    with pytest.raises(WBError) as load_exc:
        WorkbenchConfig.load(str(bad_path))
    assert load_exc.value.code == "VALIDATION"
    assert "download.cookies_from" in load_exc.value.message

    good_path = _write_json(tmp_path / "apply-cookies" / "workbench.json", {})
    cfg = WorkbenchConfig.load(str(good_path))
    before = cfg.download.cookies_from
    with pytest.raises(WBError) as apply_exc:
        cfg.apply({"download": {"cookies_from": bad}})
    assert apply_exc.value.code == "VALIDATION"
    assert "download.cookies_from" in apply_exc.value.message
    assert cfg.download.cookies_from == before

    cfg.download.cookies_from = bad
    with pytest.raises(WBError) as validate_exc:
        validate(cfg)
    assert validate_exc.value.code == "VALIDATION"
    assert "download.cookies_from" in validate_exc.value.message


def test_allowed_cookies_from_values_pass_through(tmp_path: Path) -> None:
    """local / auto / none / 浏览器名全部原样保留；集合取自实现常量，不抄第二份。"""
    assert COOKIES_FROM_VALUES[:3] == ("local", "auto", "none")

    path = tmp_path / "allowed-cookies" / "workbench.json"
    cfg = WorkbenchConfig.load(str(path))
    for value in COOKIES_FROM_VALUES:
        cfg.apply({"download": {"cookies_from": value}})
        assert cfg.download.cookies_from == value

        cfg.save()
        payload = json.loads(path.read_text(encoding="utf-8"))
        assert payload["download"]["cookies_from"] == value
        assert WorkbenchConfig.load(str(path)).download.cookies_from == value

        migrated = migrate_config({"download": {"cookies_from": value}})
        assert migrated["download"]["cookies_from"] == value


# ---------------------------------------------------------------- 12. cache_root 显式隔离


def test_explicit_config_dir_isolates_cache_root(tmp_path: Path, monkeypatch) -> None:
    """显式配置目录：cache_root 缺省跟配置走，显式值原样保留，APPDATA 不落盘。"""
    appdata = tmp_path / "appdata"
    appdata.mkdir()
    monkeypatch.setenv("APPDATA", str(appdata))

    isolated = tmp_path / "cache-default"
    isolated.mkdir()
    default_path = _write_json(
        isolated / "workbench.json",
        {
            "storage": {
                "db_path": str(isolated / "wb.db"),
                "key_path": str(isolated / "key.bin"),
            }
        },
    )
    default_cfg = WorkbenchConfig.load(str(default_path))

    assert default_cfg.storage.cache_root == str(isolated / "cache")
    assert default_cfg.cache_root == str(isolated / "cache")
    assert Path(default_cfg.cache_root) != appdata / "VideoWorkbench" / "cache"

    default_cfg.save()
    saved = json.loads(default_path.read_text(encoding="utf-8"))
    assert saved["storage"]["cache_root"] == str(isolated / "cache")

    explicit = tmp_path / "cache-explicit"
    explicit.mkdir()
    explicit_cache = explicit / "user-cache"
    explicit_path = _write_json(
        explicit / "workbench.json",
        {"storage": {"cache_root": str(explicit_cache)}},
    )
    explicit_cfg = WorkbenchConfig.load(str(explicit_path))

    assert explicit_cfg.storage.cache_root == str(explicit_cache)
    assert explicit_cfg.cache_root == str(explicit_cache)
    assert not (appdata / "VideoWorkbench").exists()


# ---------------------------------------------------------------- 13. migrate 先于 merge


def test_old_flat_yaml_migrates_before_merge(tmp_path: Path) -> None:
    """旧扁平 providers/active_provider/tasks 必须先迁移再合并，不能丢、不能算未知键。"""
    folder = tmp_path / "flat-yaml"
    folder.mkdir()
    yaml_path = folder / "old.yaml"
    yaml_path.write_text(
        yaml.safe_dump(
            {
                "providers": [
                    {
                        "id": "flat-provider",
                        "name": "Flat Provider",
                        "base_url": "https://flat.example/v1",
                        "api_key": "sk-flat",
                        "models": ["flat-model"],
                    }
                ],
                "active_provider": "flat-provider",
                "tasks": {"summary": "flat-summary-model"},
                "llm": {"temperature": 0.33},
            },
            allow_unicode=True,
            sort_keys=False,
        ),
        encoding="utf-8",
    )

    cfg = WorkbenchConfig.load(str(yaml_path))

    assert [p.id for p in cfg.llm.providers] == ["flat-provider"]
    assert cfg.llm.providers[0].base_url == "https://flat.example/v1"
    assert cfg.llm.providers[0].api_key == "sk-flat"
    assert cfg.llm.active_provider == "flat-provider"
    assert cfg.llm.model == "flat-model"
    assert cfg.llm.tasks.summary == "flat-summary-model"
    assert cfg.llm.temperature == 0.33
    assert "providers" not in cfg.foreign_keys
    assert "active_provider" not in cfg.foreign_keys
    assert "tasks" not in cfg.foreign_keys
    assert cfg.foreign_keys == []


# ---------------------------------------------------------------- 14. API Key 环境变量


def test_api_key_env_new_name_wins_and_falls_back(tmp_path: Path, monkeypatch) -> None:
    """VIDEO_WORKBENCH_API_KEY 优先；空则回落 BILI_SCRIBE_API_KEY；都空则用文件值/空值。"""
    folder = tmp_path / "api-key"
    folder.mkdir()
    path = _write_json(
        folder / "workbench.json",
        {
            "llm": {
                "api_key": "file-key",
                "base_url": "https://file.example/v1",
                "model": "file-model",
            }
        },
    )

    monkeypatch.setenv(ENV_API_KEY, "new-env-key")
    monkeypatch.setenv(LEGACY_ENV_API_KEY, "legacy-env-key")
    cfg_new = WorkbenchConfig.load(str(path))
    assert cfg_new.llm.api_key == "new-env-key"
    assert cfg_new.llm.providers[0].api_key == "new-env-key"

    monkeypatch.delenv(ENV_API_KEY)
    cfg_legacy = WorkbenchConfig.load(str(path))
    assert cfg_legacy.llm.api_key == "legacy-env-key"
    assert cfg_legacy.llm.providers[0].api_key == "legacy-env-key"

    monkeypatch.delenv(LEGACY_ENV_API_KEY)
    cfg_file = WorkbenchConfig.load(str(path))
    assert cfg_file.llm.api_key == "file-key"
    assert cfg_file.llm.providers[0].api_key == "file-key"

    empty_path = _write_json(tmp_path / "api-key-empty" / "workbench.json", {})
    cfg_empty = WorkbenchConfig.load(str(empty_path))
    assert cfg_empty.llm.api_key == ""
    assert cfg_empty.llm.providers[0].api_key == ""


# ---------------------------------------------------------------- 15. 空 HOME 冷启动


def test_empty_home_cold_start_writes_nothing(fake_home: Path) -> None:
    """空 HOME 首启不建 ~/.bili-scribe/、不写 config.yaml，默认根仍是 ~/.video-workbench/。"""
    cfg = WorkbenchConfig.load()

    expected_home = fake_home / ".video-workbench"
    assert Path(cfg.source_path) == expected_home / "workbench.json"
    assert Path(cfg.db_path).parent == expected_home
    assert Path(cfg.key_path).parent == expected_home
    assert _names(fake_home) == []
    assert not (fake_home / ".bili-scribe").exists()
    assert not list(fake_home.rglob("config.y*ml"))
    assert not list(fake_home.rglob("workbench.json"))
