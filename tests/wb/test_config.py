"""config.py 的验收：首启可用、坏值早报、保存可回读。

对应任务清单 P0-02。这里刻意只测"出错的那一类"——枚举拼错、未知键、坏 YAML、
代理漏协议。它们的共同点是：不测的话不会当场炸，而是延后到跑任务时才炸，
而且现场信息离真原因很远。
"""

from __future__ import annotations

import json
import textwrap
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.config import (
    SKIN_KEYS,
    LlmProviderConfig,
    SubtitleConfig,
    WorkbenchConfig,
    resolve_provider_execution,
    resolve_task_model,
    validate,
)


def _write(path: Path, text: str) -> Path:
    path.write_text(textwrap.dedent(text), encoding="utf-8")
    return path


# --------------------------------------------------------------- 首启


def test_missing_file_falls_back_to_defaults(tmp_path: Path):
    path = tmp_path / "nope.json"
    cfg = WorkbenchConfig.load(path)
    assert cfg.ui.skin in SKIN_KEYS
    # 单文件时代：默认库是 Workbench 自己的 wb.db，与旧 bili-scribe 库彻底分开。
    assert cfg.db_path.lower().endswith("wb.db")
    # source_path 仍然要记住"本来想读哪个文件"：save() 靠它决定写哪儿
    assert Path(str(cfg.source_path)) == path


def test_defaults_are_valid_and_absolute(tmp_path: Path):
    cfg = WorkbenchConfig.load(tmp_path / "nope.json")
    for value in (cfg.db_path, cfg.media_root, cfg.cache_root, cfg.models_root):
        assert Path(value).is_absolute(), value


def test_json_roundtrip(cfg_path: Path):
    cfg = WorkbenchConfig.load(cfg_path)
    cfg.download.concurrency = 3
    cfg.ui.skin = "exhibition"
    first = cfg.save()
    assert first["bytes"] > 0
    # 单文件 save() 就地覆盖 workbench.json：不再留 .bak / .tmp / yaml。
    assert first["backup"] is None
    assert Path(first["path"]) == cfg_path
    assert not list(cfg_path.parent.glob("*.bak*"))
    assert not list(cfg_path.parent.glob("*.tmp*"))

    again = WorkbenchConfig.load(cfg_path)
    assert again.download.concurrency == 3
    assert again.ui.skin == "exhibition"

    second = cfg.save()
    assert second["backup"] is None
    assert Path(second["path"]) == cfg_path


# --------------------------------------------------------------- 坏值


def test_bad_yaml_reports_clearly(tmp_path: Path):
    """刻意保留（旧 YAML 只读导入兼容）：显式 .yaml 仍要能读、坏 YAML 要报清楚。"""
    path = _write(
        tmp_path / "bad.yaml",
        """
        app:
          - 这不是映射
        ui: {
    """,
    )
    with pytest.raises(WBError) as info:
        WorkbenchConfig.load(path)
    assert info.value.code == "VALIDATION"
    assert "解析失败" in info.value.message


def test_unknown_keys_are_named_on_load_and_rejected_on_apply(cfg_path: Path):
    """未知键 load 不阻断（只记键名），apply 仍明确拒绝——不静默吞掉。"""
    raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    raw.setdefault("download", {})["max_frame"] = 40  # 少一个 s
    cfg_path.write_text(json.dumps(raw, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    cfg = WorkbenchConfig.load(cfg_path)
    assert "download.max_frame" in cfg.foreign_keys

    with pytest.raises(WBError) as info:
        cfg.apply({"download": {"max_frame": 40}})
    assert info.value.code == "VALIDATION"
    blob = f"{info.value.message} {info.value.detail or ''}"
    assert "max_frame" in blob


@pytest.mark.parametrize(
    "patch, needle",
    [
        ({"ui": {"skin": "nope"}}, "ui.skin"),
        ({"llm": {"proxy": "127.0.0.1:8080"}}, "llm.proxy"),
        ({"download": {"concurrency": 99}}, "download.concurrency"),
        (
            {"clip": {"highlight_min_seconds": 90, "highlight_max_seconds": 20}},
            "highlight_min_seconds",
        ),
    ],
)
def test_bad_values_rejected(cfg_path: Path, patch: dict, needle: str):
    raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    for section, values in patch.items():
        raw.setdefault(section, {}).update(values)
    cfg_path.write_text(json.dumps(raw, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    with pytest.raises(WBError) as info:
        WorkbenchConfig.load(cfg_path)
    assert info.value.code == "VALIDATION"
    assert needle in f"{info.value.message} {info.value.detail or ''}"


# --------------------------------------------------------------- 提交


def test_apply_is_all_or_nothing(cfg_path: Path):
    """一段坏值不能让别的段"改了一半"。界面最怕这种半成品状态。"""
    cfg = WorkbenchConfig.load(cfg_path)
    before_skin = cfg.ui.skin
    before_conc = cfg.download.concurrency

    with pytest.raises(WBError):
        cfg.apply({"download": {"concurrency": 2}, "ui": {"skin": "没有这个皮肤"}})

    assert cfg.ui.skin == before_skin
    assert cfg.download.concurrency == before_conc


def test_apply_marks_server_for_restart(cfg_path: Path):
    cfg = WorkbenchConfig.load(cfg_path)
    restart = cfg.apply({"server": {"port": 8811}})
    assert "server" in restart
    assert cfg.server.port == 8811


def test_views_hide_api_key_but_settings_show_it(cfg_path: Path):
    cfg = WorkbenchConfig.load(cfg_path)
    cfg.llm.api_key = "sk-secret"
    assert "api_key" not in cfg.public_view()["llm"]
    assert cfg.public_view()["llm"]["configured"] is True
    assert cfg.settings_view()["llm"]["api_key"] == "sk-secret"


# --------------------------------------------------------------- 并发与一次性迁移


def test_subtitle_concurrency_default_and_workbench_json_persistence(cfg_path: Path):
    cfg = WorkbenchConfig.load(cfg_path)
    assert cfg.subtitle.concurrency == 3

    cfg.apply({"subtitle": {"concurrency": 5}})
    cfg.save()

    saved = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert saved["subtitle"]["concurrency"] == 5

    reloaded = WorkbenchConfig.load(cfg_path)
    assert reloaded.subtitle.concurrency == 5


def test_subtitle_optimize_auto_apply_default_and_workbench_json_persistence(cfg_path: Path):
    cfg = WorkbenchConfig.load(cfg_path)
    assert cfg.subtitle.optimize_auto_apply is False

    cfg.apply({"subtitle": {"optimize_auto_apply": True}})
    cfg.save()

    saved = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert saved["subtitle"]["optimize_auto_apply"] is True

    reloaded = WorkbenchConfig.load(cfg_path)
    assert reloaded.subtitle.optimize_auto_apply is True


@pytest.mark.parametrize("bad_value", [0, 33, True, 2.5])
def test_subtitle_concurrency_rejects_invalid_values(cfg_path: Path, bad_value: object):
    cfg = WorkbenchConfig.load(cfg_path)
    with pytest.raises(WBError) as info:
        cfg.apply({"subtitle": {"concurrency": bad_value}})
    assert info.value.code == "VALIDATION"
    assert cfg.subtitle.concurrency == 3


def test_legacy_task_modes_merge_migrates_once_without_silent_write(cfg_path: Path):
    legacy_payload = json.loads(cfg_path.read_text(encoding="utf-8"))
    legacy_payload["app"] = {
        "task_modes": [
            {
                "id": "tm_quick",
                "name": "老快速模式",
                "steps": [
                    {"module": "merge.run", "params": {"mode": "quick"}},
                    {"module": "transcribe", "params": {}},
                ],
            },
            {
                "id": "tm_precise",
                "name": "老精确模式",
                "steps": [
                    {"module": "merge.run", "params": {"mode": "precise"}},
                    {"module": "transcribe", "params": {}},
                ],
            },
        ]
    }
    cfg_path.write_text(
        json.dumps(legacy_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    before_bytes = cfg_path.read_bytes()

    cfg = WorkbenchConfig.load(cfg_path)
    assert cfg.app.task_modes_merge_auto_migrated is True
    modes_by_id = {m["id"]: m for m in cfg.app.task_modes}
    assert modes_by_id["tm_quick"]["steps"][0]["params"]["mode"] == "auto"
    assert modes_by_id["tm_precise"]["steps"][0]["params"]["mode"] == "auto"

    # load() 零静默写盘：磁盘字节必须原封不动
    assert cfg_path.read_bytes() == before_bytes

    cfg.save()
    saved = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert saved["app"]["task_modes_merge_auto_migrated"] is True

    # 显式改回 quick 并保存后，再次 load 不得被二次覆盖
    updated_modes = [dict(m) for m in cfg.app.task_modes]
    for m in updated_modes:
        if m["id"] == "tm_quick":
            m["steps"] = [
                {"module": "merge.run", "params": {"mode": "quick"}},
                {"module": "transcribe", "params": {}},
            ]
    cfg.apply({"app": {"task_modes": updated_modes}})
    cfg.save()

    reloaded = WorkbenchConfig.load(cfg_path)
    reloaded_by_id = {m["id"]: m for m in reloaded.app.task_modes}
    assert reloaded.app.task_modes_merge_auto_migrated is True
    assert reloaded_by_id["tm_quick"]["steps"][0]["params"]["mode"] == "quick"
    assert reloaded_by_id["tm_precise"]["steps"][0]["params"]["mode"] == "auto"


# ------------------------------------------------- 执行档 / 思考协议（0.4.0）


def test_provider_execution_fields_default_to_zero_means_profile_default():
    provider = LlmProviderConfig()
    assert provider.profile == "cloud_standard"
    assert provider.thinking_protocol == "auto"
    assert provider.concurrency == 0
    assert provider.optimize_batch_size == 0
    assert provider.translate_batch_size == 0
    assert provider.json_mode is False
    assert provider.local_gpu is None


def test_resolve_provider_execution_cloud_standard_follows_subtitle_concurrency():
    execution = resolve_provider_execution(
        LlmProviderConfig(profile="cloud_standard"), SubtitleConfig(concurrency=7)
    )
    assert execution == {
        "profile": "cloud_standard",
        "thinking_protocol": "auto",
        "concurrency": 7,
        "optimize_batch_size": 25,
        "translate_batch_size": 10,
        "json_mode": False,
        "allow_empty_key": False,
        "local_gpu": False,
    }


def test_resolve_provider_execution_local_is_single_worker_and_keyless():
    execution = resolve_provider_execution(
        LlmProviderConfig(profile="local", json_mode=True), SubtitleConfig(concurrency=8)
    )
    assert execution["concurrency"] == 1
    assert execution["optimize_batch_size"] == 15
    assert execution["translate_batch_size"] == 8
    assert execution["allow_empty_key"] is True
    assert execution["local_gpu"] is True
    assert execution["json_mode"] is True


def test_resolve_provider_execution_cloud_high_defaults_to_twelve():
    execution = resolve_provider_execution(LlmProviderConfig(profile="cloud_high"))
    assert execution["concurrency"] == 12
    assert execution["optimize_batch_size"] == 25
    assert execution["translate_batch_size"] == 10
    assert execution["allow_empty_key"] is False


def test_resolve_provider_execution_explicit_values_win_and_are_clamped():
    execution = resolve_provider_execution(
        LlmProviderConfig(
            profile="local",
            concurrency=999,
            optimize_batch_size=999,
            translate_batch_size=999,
            local_gpu=False,
        )
    )
    assert execution["concurrency"] == 32
    assert execution["optimize_batch_size"] == 80
    assert execution["translate_batch_size"] == 50
    assert execution["local_gpu"] is False


def test_resolve_provider_execution_unknown_profile_and_protocol_fall_back():
    execution = resolve_provider_execution(
        LlmProviderConfig(profile="cloud_ultra", thinking_protocol="always")
    )
    assert execution["profile"] == "cloud_standard"
    assert execution["thinking_protocol"] == "auto"


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("profile", "cloud_ultra"),
        ("thinking_protocol", "always"),
        ("concurrency", 33),
        ("concurrency", -1),
        ("optimize_batch_size", 81),
        ("translate_batch_size", 51),
    ],
)
def test_provider_execution_rejects_bad_values(cfg_path: Path, field: str, value: object):
    cfg = WorkbenchConfig.load(cfg_path)
    cfg.llm.providers = [
        LlmProviderConfig(id="p1", name="P1", base_url="https://api.example.com/v1")
    ]
    setattr(cfg.llm.providers[0], field, value)
    with pytest.raises(WBError) as info:
        validate(cfg)
    assert info.value.code == "VALIDATION"


def test_provider_execution_accepts_boundary_values(cfg_path: Path):
    cfg = WorkbenchConfig.load(cfg_path)
    cfg.llm.providers = [
        LlmProviderConfig(
            id="p1",
            name="P1",
            base_url="https://api.example.com/v1",
            concurrency=32,
            optimize_batch_size=80,
            translate_batch_size=50,
        )
    ]
    cfg.llm.active_provider = "p1"
    validate(cfg)


# ------------------------------------------------- 字幕流水线新开关（0.4.0）


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("cache_ttl_days", 0),
        ("cache_ttl_days", 91),
        ("split_max_cjk", 7),
        ("split_max_cjk", 41),
        ("split_max_en", 4),
        ("split_max_en", 33),
    ],
)
def test_subtitle_pipeline_limits_reject_out_of_range(cfg_path: Path, field: str, value: object):
    cfg = WorkbenchConfig.load(cfg_path)
    with pytest.raises(WBError) as info:
        cfg.apply({"subtitle": {field: value}})
    assert info.value.code == "VALIDATION"


def test_new_subtitle_options_default_to_safe_values(cfg_path: Path):
    cfg = WorkbenchConfig.load(cfg_path)
    assert cfg.subtitle.auto_glossary is True
    assert cfg.subtitle.cache_enabled is True
    assert cfg.subtitle.cache_ttl_days == 7
    assert cfg.subtitle.split_max_cjk == 22
    assert cfg.subtitle.split_max_en == 16
    assert cfg.subtitle.split_allow_no_words is False


def test_split_task_falls_back_to_refine_model_before_the_default(cfg_path: Path):
    cfg = WorkbenchConfig.load(cfg_path)
    cfg.llm.providers = [
        LlmProviderConfig(
            id="p1", name="P1", base_url="http://127.0.0.1:1/v1", models=["base-model"]
        ),
        LlmProviderConfig(
            id="p2", name="P2", base_url="http://127.0.0.1:2/v1", models=["refine-model"]
        ),
    ]
    cfg.llm.active_provider = "p1"
    cfg.sync_providers()
    cfg.llm.tasks.refine = "p2/refine-model"
    provider, model = resolve_task_model(cfg.llm, "split")
    assert (provider.id, model) == ("p2", "refine-model")

    cfg.llm.tasks.split = "p1/split-model"
    provider, model = resolve_task_model(cfg.llm, "split")
    assert (provider.id, model) == ("p1", "split-model")

    cfg.llm.tasks.split = ""
    cfg.llm.tasks.refine = ""
    provider, model = resolve_task_model(cfg.llm, "split")
    assert (provider.id, model) == ("p1", "base-model")


def test_resolve_provider_execution_ignores_non_positive_and_normalizes_profile():
    execution = resolve_provider_execution(
        LlmProviderConfig(profile=" LOCAL ", thinking_protocol=" ENABLE_THINKING ", concurrency=-2),
        SubtitleConfig(concurrency=0),
    )
    assert execution["profile"] == "local"
    assert execution["thinking_protocol"] == "enable_thinking"
    assert execution["concurrency"] == 1

    cloud = resolve_provider_execution(
        LlmProviderConfig(profile="cloud_standard", concurrency=-3),
        SubtitleConfig(concurrency=0),
    )
    assert cloud["concurrency"] == 3


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("concurrency", 2.5),
        ("optimize_batch_size", 15.5),
        ("translate_batch_size", 8.5),
        ("json_mode", "yes"),
        ("local_gpu", "yes"),
    ],
)
def test_provider_execution_rejects_float_and_non_bool_values(
    cfg_path: Path, field: str, value: object
):
    cfg = WorkbenchConfig.load(cfg_path)
    cfg.llm.providers = [
        LlmProviderConfig(id="p1", name="P1", base_url="https://api.example.com/v1")
    ]
    setattr(cfg.llm.providers[0], field, value)
    with pytest.raises(WBError) as info:
        validate(cfg)
    assert info.value.code == "VALIDATION"


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("cache_ttl_days", 7.5),
        ("split_max_cjk", 20.5),
        ("split_max_en", 16.5),
        ("auto_glossary", "yes"),
        ("cache_enabled", "yes"),
        ("split_allow_no_words", "yes"),
    ],
)
def test_subtitle_pipeline_limits_reject_float_and_non_bool_values(
    cfg_path: Path, field: str, value: object
):
    cfg = WorkbenchConfig.load(cfg_path)
    with pytest.raises(WBError) as info:
        cfg.apply({"subtitle": {field: value}})
    assert info.value.code == "VALIDATION"


def test_public_view_local_profile_configured_without_api_key(cfg_path: Path):
    cfg = WorkbenchConfig.load(cfg_path)
    cfg.llm.providers = [
        LlmProviderConfig(
            id="local",
            name="Local",
            profile="local",
            base_url="http://127.0.0.1:11434/v1",
            api_key="",
            models=["qwen3:8b"],
        )
    ]
    cfg.llm.active_provider = "local"
    cfg.sync_providers()
    assert cfg.public_view()["llm"]["configured"] is True

    cfg.llm.providers[0].base_url = "   "
    cfg.sync_providers()
    assert cfg.public_view()["llm"]["configured"] is False

    cfg.llm.providers[0].base_url = "http://127.0.0.1:11434/v1"
    cfg.llm.providers[0].models = []
    cfg.llm.model = ""
    cfg.sync_providers()
    assert cfg.public_view()["llm"]["configured"] is False


# ---------------------------------- Batch 3 复审：读旧配置当场归一


def test_loading_an_old_config_folds_the_retired_transcribe_values(tmp_path: Path):
    """**老用户升级后第一次 ``load()`` 就要把三个退役值折成规范名。**

    ``load()`` 不调 ``validate()``（那是 save 与 RPC 入参的门）。所以升级前写下的
    ``engine: "faster-whisper"`` / ``device: "cuda"`` / ``model: "large-v3"`` 会原样
    留在内存里，一路流到 ``transcribe_start``、设置页回显与下一次 ``save()``；下游
    每个消费点都得自己再折一次——那正是「一张表抄三遍，早晚有一份不一样」的开端。

    ``large-v3`` 折成 ``large-v3-turbo`` 是 ``_ALIASES`` 的事（多尺寸矩阵退役后只剩
    两档 Whisper 权重），与 engine/device 同一处归一。
    """
    path = tmp_path / "workbench.json"
    path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "transcribe": {
                    "engine": "faster-whisper",
                    "device": "cuda",
                    "model": "large-v3",
                },
            }
        ),
        encoding="utf-8",
    )
    cfg = WorkbenchConfig.load(path)
    assert cfg.transcribe.engine == "whisper"
    assert cfg.transcribe.device == "auto"
    assert cfg.transcribe.model == "large-v3-turbo"
    # 归一之后必须真的能过 validate：折的是值，不是把校验放水。
    validate(cfg)


def test_loading_an_already_normalized_config_changes_nothing(tmp_path: Path):
    """控制组：归一函数是幂等的，规范名一个字节都不许动。

    没有这一条，「折成规范名」可能被写成「怎么都改成默认值」——那会把用户显式选的
    ``cpu`` 悄悄改成 ``auto``。
    """
    path = tmp_path / "workbench.json"
    path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "transcribe": {
                    "engine": "parakeet",
                    "device": "cpu",
                    "model": "parakeet-tdt-0.6b-v3",
                },
            }
        ),
        encoding="utf-8",
    )
    cfg = WorkbenchConfig.load(path)
    assert cfg.transcribe.engine == "parakeet"
    assert cfg.transcribe.device == "cpu", "用户显式选的 cpu 被改掉了"
    assert cfg.transcribe.model == "parakeet-tdt-0.6b-v3"


def test_a_retired_engine_value_survives_a_save_roundtrip_as_the_new_name(
    tmp_path: Path,
):
    """折过的值写回去也必须是新名——否则每次启动都要再折一遍，且盘上永远留旧名。"""
    path = tmp_path / "workbench.json"
    path.write_text(
        json.dumps({"schema_version": 1, "transcribe": {"engine": "ctranslate2"}}),
        encoding="utf-8",
    )
    cfg = WorkbenchConfig.load(path)
    cfg.save()
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["transcribe"]["engine"] == "whisper"


# --------------------------------------------------------------- Batch 4A：desktop_prefs 更新偏好


def test_auto_check_updates_defaults_true(cfg_path: Path):
    """desktop_prefs 新字段默认开启自动检查更新。"""
    cfg = WorkbenchConfig.load(cfg_path)
    assert cfg.desktop.auto_check_updates is True
    assert cfg.desktop_prefs_view()["auto_check_updates"] is True
    validate(cfg)


def test_auto_check_updates_can_be_partially_disabled_and_persisted(cfg_path: Path):
    """局部更新为 False 只改这一个字段，并随 workbench.json 落盘。"""
    cfg = WorkbenchConfig.load(cfg_path)
    before = cfg.desktop_prefs_view()
    updated = cfg.apply_desktop_prefs({"auto_check_updates": False})
    assert updated["auto_check_updates"] is False
    assert updated == {**before, "auto_check_updates": False}
    cfg.save()
    payload = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert payload["desktop"]["auto_check_updates"] is False
    assert WorkbenchConfig.load(cfg_path).desktop.auto_check_updates is False


def test_old_config_without_auto_check_updates_falls_back_true(tmp_path: Path):
    """老配置缺 auto_check_updates 键：加载不报错，安全回落 True，且不改写原文件。"""
    path = tmp_path / "workbench.json"
    path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "desktop": {
                    "skin": "studio",
                    "mica_enabled": False,
                    "sound_mode": "background",
                    "keymap_preset": "resolve",
                },
            }
        ),
        encoding="utf-8",
    )
    before = path.read_bytes()
    cfg = WorkbenchConfig.load(path)
    assert cfg.desktop.auto_check_updates is True
    assert cfg.desktop.mica_enabled is False
    assert cfg.desktop.sound_mode == "background"
    assert cfg.desktop.keymap_preset == "resolve"
    validate(cfg)
    assert path.read_bytes() == before
