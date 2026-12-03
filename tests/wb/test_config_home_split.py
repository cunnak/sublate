"""D2.1 单文件配置的「家」：workbench.json + 独立 wb.db/key.bin，以及旧 YAML 的只读导入。

本文件只回答三件事：

1. 默认家在哪：~/.video-workbench/workbench.json；数据库与凭据各自独立落盘为
   wb.db / key.bin，不再与 bili-scribe 共用 bili-scribe.db。
2. 首次启动读谁：~/.video-workbench/config.yaml 优先于 ~/.bili-scribe/config.yaml；
   旧 YAML 只作只读导入源，一个字节都不回写。
3. 空 HOME/USERPROFILE 冷启动：既不建 ~/.bili-scribe/，也不建
   ~/.video-workbench/config.yaml。

判据来源全部是现读 video_workbench/config.py 的公开行为，不写死内部常量：
default_home() / default_config_path() / StorageConfig 默认值 /
WorkbenchConfig.load() 的候选顺序。

旧双文件时代的「yaml 形状白名单 / sidecar 合并」不再是契约：单文件 JSON 里
desktop、app、legacy_import 等段 bili-scribe 根本不认识，那是独立演化，
不是需要投影的形状。唯一保留的 yaml 语义是「首次启动只读导入」。
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
import yaml

from video_workbench.config import ENV_API_KEY, LEGACY_ENV_API_KEY, WorkbenchConfig

#: import 期的真实家，用来证明测试没有往用户的真目录写东西。
REAL_HOME = Path.home()


def _sha(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return "MISSING"


def _real_home_fingerprint() -> dict[str, str]:
    """真家两处配置目录的浅指纹（只读，不递归）。"""
    out: dict[str, str] = {}
    for folder in (".bili-scribe", ".video-workbench"):
        root = REAL_HOME / folder
        out[f"{folder}:exists"] = str(root.exists())
        for name in ("config.yaml", "workbench.json", "wb.db", "key.bin"):
            out[f"{folder}/{name}"] = _sha(root / name)
    return out


def _tree_snapshot(root: Path) -> dict[str, tuple[int, str, int]]:
    """目录树逐文件快照：字节数、sha256、mtime_ns。只读迁移必须一动不动。"""
    snapshot: dict[str, tuple[int, str, int]] = {}
    if not root.exists():
        return snapshot
    for path in sorted(root.rglob("*")):
        if path.is_file():
            stat = path.stat()
            snapshot[path.relative_to(root).as_posix()] = (
                stat.st_size,
                _sha(path),
                stat.st_mtime_ns,
            )
    return snapshot


def _write_yaml(path: Path, payload: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(payload, allow_unicode=True, sort_keys=False), encoding="utf-8")
    return path


@pytest.fixture
def fake_home(tmp_path: Path, monkeypatch):
    """空 HOME/USERPROFILE；每个用例一个独立假家，并在结束后核对真家没被动过。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.delenv(ENV_API_KEY, raising=False)
    monkeypatch.delenv(LEGACY_ENV_API_KEY, raising=False)
    real_before = _real_home_fingerprint()
    yield home
    assert _real_home_fingerprint() == real_before, "测试动到了真实用户目录"


# ---------------------------------------------------------------- 1. 三件套独立落盘


def test_default_home_puts_workbench_json_db_and_key_in_separate_files(fake_home: Path) -> None:
    """默认家 = ~/.video-workbench，配置/库/密钥是三个独立文件，不碰旧家。"""
    new_home = fake_home / ".video-workbench"
    cfg = WorkbenchConfig.load()

    assert Path(str(cfg.source_path)) == new_home / "workbench.json"
    assert Path(cfg.db_path) == new_home / "wb.db"
    assert Path(cfg.key_path) == new_home / "key.bin"
    assert Path(cfg.db_path) != Path(cfg.key_path)
    # 只读装载不落盘：首次启动前不在用户家里凭空建目录。
    assert not new_home.exists()
    assert not (fake_home / ".bili-scribe").exists()

    # 真正落一次盘：配置、库、密钥各自独立存在。
    cfg.save()
    from video_workbench.infra.db import open_and_migrate

    conn = open_and_migrate(cfg.db_path)
    conn.close()
    from bili_scribe.infra.store import Store

    Store(cfg.db_path, cfg.key_path)

    assert (new_home / "workbench.json").is_file()
    assert Path(cfg.db_path).is_file()
    assert Path(cfg.key_path).is_file()
    names = {p.name for p in new_home.iterdir()}
    assert {"workbench.json", "wb.db", "key.bin"} <= names
    assert "config.yaml" not in names
    assert "bili-scribe.db" not in names
    assert not (fake_home / ".bili-scribe").exists()


# ---------------------------------------------------------------- 2. 首次导入优先级


def test_first_start_prefers_the_new_home_yaml_over_the_legacy_home(fake_home: Path) -> None:
    """~/.video-workbench/config.yaml 优先于 ~/.bili-scribe/config.yaml。"""
    new_home = fake_home / ".video-workbench"
    new_yaml = _write_yaml(
        new_home / "config.yaml",
        {"llm": {"model": "new-home-model", "temperature": 0.42}},
    )
    _write_yaml(
        fake_home / ".bili-scribe" / "config.yaml",
        {"llm": {"model": "legacy-model", "api_key": "sk-legacy"}},
    )
    legacy_before = _tree_snapshot(fake_home / ".bili-scribe")

    cfg = WorkbenchConfig.load()

    assert cfg.llm.model == "new-home-model"
    assert cfg.llm.temperature == 0.42
    assert cfg.llm.api_key != "sk-legacy"
    assert cfg.migrated_from == str(new_yaml)
    assert Path(str(cfg.source_path)) == new_home / "workbench.json"

    payload = json.loads((new_home / "workbench.json").read_text(encoding="utf-8"))
    assert payload["schema_version"] == 1
    assert payload["llm"]["model"] == "new-home-model"
    assert _tree_snapshot(fake_home / ".bili-scribe") == legacy_before
    assert not (fake_home / ".bili-scribe" / "workbench.json").exists()


def test_first_start_falls_back_to_the_legacy_yaml_and_leaves_it_byte_identical(
    fake_home: Path,
) -> None:
    """没有新家 yaml 时读旧家 yaml；导入是只读的，旧家目录一个字节都不许变。"""
    legacy_home = fake_home / ".bili-scribe"
    legacy_yaml = _write_yaml(
        legacy_home / "config.yaml",
        {"llm": {"model": "legacy-model", "max_tokens": 4096}, "ui": {"skin": "exhibition"}},
    )
    legacy_before = _tree_snapshot(legacy_home)

    cfg = WorkbenchConfig.load()

    assert cfg.llm.model == "legacy-model"
    assert cfg.llm.max_tokens == 4096
    assert cfg.ui.skin == "exhibition"
    assert cfg.migrated_from == str(legacy_yaml)
    assert Path(str(cfg.source_path)) == fake_home / ".video-workbench" / "workbench.json"
    assert (fake_home / ".video-workbench" / "workbench.json").is_file()
    # 旧家：没有 .bak、没有 workbench.json、没有临时文件，连 mtime 都没变。
    assert _tree_snapshot(legacy_home) == legacy_before
    assert not (legacy_home / "workbench.json").exists()
    assert not list(legacy_home.glob("*.bak"))

    # 再保存一次也只写新家。
    cfg.save()
    assert _tree_snapshot(legacy_home) == legacy_before


def test_existing_workbench_json_wins_over_both_yamls(fake_home: Path) -> None:
    """新家已有 workbench.json 时直接读它：不迁移、不读任何 yaml。"""
    new_home = fake_home / ".video-workbench"
    new_home.mkdir()
    existing = new_home / "workbench.json"
    existing.write_text(
        json.dumps({"schema_version": 1, "llm": {"model": "json-home-model"}}, ensure_ascii=False),
        encoding="utf-8",
    )
    new_yaml = _write_yaml(new_home / "config.yaml", {"llm": {"model": "new-yaml-model"}})
    _write_yaml(fake_home / ".bili-scribe" / "config.yaml", {"llm": {"model": "legacy-model"}})
    new_yaml_before = new_yaml.read_bytes()
    legacy_before = _tree_snapshot(fake_home / ".bili-scribe")

    cfg = WorkbenchConfig.load()

    assert cfg.llm.model == "json-home-model"
    assert cfg.migrated_from is None
    assert Path(str(cfg.source_path)) == existing
    assert new_yaml.read_bytes() == new_yaml_before
    assert _tree_snapshot(fake_home / ".bili-scribe") == legacy_before


# ---------------------------------------------------------------- 3. 空 HOME 冷启动


def test_empty_home_cold_start_creates_no_bili_scribe_and_no_config_yaml(fake_home: Path) -> None:
    """空 HOME 首启：不建 ~/.bili-scribe/，也不建 ~/.video-workbench/config.yaml。"""
    cfg = WorkbenchConfig.load()

    assert Path.home() == fake_home
    assert not (fake_home / ".bili-scribe").exists()
    assert not (fake_home / ".video-workbench").exists()

    cfg.save()

    new_home = fake_home / ".video-workbench"
    assert new_home.is_dir()
    assert sorted(p.name for p in new_home.iterdir()) == ["workbench.json"]
    assert not (new_home / "config.yaml").exists()
    assert not list(fake_home.rglob("config.y*ml"))
    assert not (fake_home / ".bili-scribe").exists()


# ------------------------------------------- 4. 旧 yaml storage 路径重定（S3-BUG1）


def _dir_snapshot(root: Path) -> list[str]:
    """目录树里的目录名快照：空目录也是「新建」，不能只看文件。"""
    if not root.exists():
        return []
    return sorted(path.relative_to(root).as_posix() for path in root.rglob("*") if path.is_dir())


def test_legacy_yaml_storage_paths_are_rerooted_to_the_new_home(fake_home: Path) -> None:
    """旧家 YAML 的库/密钥/缓存路径必须重定到 ~/.video-workbench，不能继续打开旧库。"""
    legacy_home = fake_home / ".bili-scribe"
    legacy_yaml = _write_yaml(
        legacy_home / "config.yaml",
        {
            "storage": {
                "db_path": str(legacy_home / "bili-scribe.db"),
                "key_path": str(legacy_home / "key.bin"),
                "cache_root": str(legacy_home / "cache"),
            },
            "llm": {"model": "legacy-model"},
        },
    )
    legacy_before = _tree_snapshot(legacy_home)

    cfg = WorkbenchConfig.load()

    new_home = fake_home / ".video-workbench"
    assert cfg.migrated_from == str(legacy_yaml)
    assert Path(cfg.db_path) == new_home / "wb.db"
    assert Path(cfg.key_path) == new_home / "key.bin"
    assert Path(cfg.cache_root) == new_home / "cache"
    assert cfg.storage.db_path == "~/.video-workbench/wb.db"
    assert cfg.storage.key_path == "~/.video-workbench/key.bin"
    assert cfg.storage.cache_root == "~/.video-workbench/cache"
    saved = json.loads((new_home / "workbench.json").read_text(encoding="utf-8"))
    assert saved["storage"]["db_path"] == "~/.video-workbench/wb.db"
    assert saved["storage"]["key_path"] == "~/.video-workbench/key.bin"
    assert saved["storage"]["cache_root"] == "~/.video-workbench/cache"
    assert _tree_snapshot(legacy_home) == legacy_before


def test_legacy_yaml_keeps_unrelated_absolute_storage_paths(
    fake_home: Path, tmp_path: Path
) -> None:
    """正向对照：不落在旧家里的绝对路径是用户明确选择，搬家时必须原样保留。"""
    legacy_home = fake_home / ".bili-scribe"
    external = tmp_path / "external-data"
    external.mkdir()
    custom_db = external / "custom.db"
    custom_key = external / "custom-key.bin"
    custom_cache = external / "custom-cache"
    _write_yaml(
        legacy_home / "config.yaml",
        {
            "storage": {
                "db_path": str(custom_db),
                "key_path": str(custom_key),
                "cache_root": str(custom_cache),
            },
            "llm": {"model": "legacy-model"},
        },
    )

    cfg = WorkbenchConfig.load()

    assert cfg.storage.db_path == str(custom_db)
    assert cfg.storage.key_path == str(custom_key)
    assert cfg.storage.cache_root == str(custom_cache)
    saved = json.loads(
        (fake_home / ".video-workbench" / "workbench.json").read_text(encoding="utf-8")
    )
    assert saved["storage"]["db_path"] == str(custom_db)
    assert saved["storage"]["key_path"] == str(custom_key)
    assert saved["storage"]["cache_root"] == str(custom_cache)


def test_legacy_yaml_service_start_leaves_the_old_home_untouched(
    fake_home: Path, tmp_path: Path, monkeypatch
) -> None:
    """端到端：旧家 YAML 搬家后启动 WorkbenchService，旧家递归零新建/零改动，新家 wb.db 出现。"""
    appdata = tmp_path / "appdata"
    localappdata = tmp_path / "localappdata"
    appdata.mkdir()
    localappdata.mkdir()
    monkeypatch.setenv("APPDATA", str(appdata))
    monkeypatch.setenv("LOCALAPPDATA", str(localappdata))

    legacy_home = fake_home / ".bili-scribe"
    legacy_db = legacy_home / "bili-scribe.db"
    _write_yaml(
        legacy_home / "config.yaml",
        {
            "storage": {
                "db_path": str(legacy_db),
                "key_path": str(legacy_home / "key.bin"),
                "cache_root": str(legacy_home / "cache"),
            },
            "llm": {"model": "legacy-model"},
        },
    )
    files_before = _tree_snapshot(legacy_home)
    dirs_before = _dir_snapshot(legacy_home)

    from video_workbench.app.service import WorkbenchService

    svc = WorkbenchService()
    try:
        info = svc.dispatch("app.info", {}, "legacy-storage-info")
        assert info["ok"] is True
        assert Path(info["data"]["db_path"]) == fake_home / ".video-workbench" / "wb.db"
    finally:
        svc.close()

    assert (fake_home / ".video-workbench" / "wb.db").is_file()
    assert _tree_snapshot(legacy_home) == files_before
    assert _dir_snapshot(legacy_home) == dirs_before
    assert not legacy_db.exists()
    assert not (legacy_home / "key.bin").exists()
