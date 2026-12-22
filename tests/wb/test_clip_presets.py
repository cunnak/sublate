"""切片共享导出规格预设（Sublate v3 · 1c / D4 / D8）验收用例。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import clip_presets, task_modes


def call(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert out.get("ok"), out
    return out["data"]


def err(service, method, params=None):
    out = service.dispatch(method, params or {})
    assert not out.get("ok"), out
    return out["error"]


def _base_config(**overrides):
    cfg = clip_presets.normalize_preset_config({})
    cfg.update(overrides)
    return cfg


def test_field_catalog_has_18_fields_with_canonical_defaults():
    fields = clip_presets.CLIP_EXPORT_PRESET_FIELDS
    assert len(fields) == 18
    assert tuple(fields) == (
        "aspect",
        "vertical_mode",
        "crop_x",
        "mode",
        "subtitle_mode",
        "style_id",
        "strip_punctuation",
        "hud_enabled",
        "hud_mode",
        "hud_style",
        "hud_position",
        "hud_duration_sec",
        "loudnorm",
        "write_chapters",
        "bgm",
        "bgm_volume",
        "bgm_duck",
        "fade_ms",
    )
    defaults = clip_presets.CLIP_EXPORT_DEFAULTS
    assert defaults["aspect"] == "16x9"
    assert defaults["vertical_mode"] == "center"
    assert defaults["crop_x"] == 50
    assert defaults["mode"] == "precise"
    assert defaults["subtitle_mode"] == "none"
    assert defaults["hud_mode"] == "chapter_card"
    assert defaults["hud_style"] == "dark"
    assert defaults["hud_position"] == "top_left"
    assert defaults["hud_duration_sec"] == 4.0
    assert defaults["bgm_volume"] == 25
    assert defaults["bgm_duck"] is True
    assert defaults["fade_ms"] == 200


def test_builtin_presets_are_two_readonly_entries():
    presets = clip_presets.all_presets([])
    builtins = [p for p in presets if p["builtin"]]
    assert [p["id"] for p in builtins] == [
        "cep_builtin_bili_longform",
        "cep_builtin_short_vertical",
    ]
    longform = builtins[0]["config"]
    assert longform["aspect"] == "16x9"
    assert longform["subtitle_mode"] == "hard"
    assert longform["hud_enabled"] is True
    assert longform["hud_mode"] == "card_and_badge"
    assert longform["loudnorm"] is True
    assert longform["write_chapters"] is True
    assert longform["fade_ms"] == 0
    vertical = builtins[1]["config"]
    assert vertical["aspect"] == "9x16"
    assert vertical["vertical_mode"] == "follow"
    assert vertical["strip_punctuation"] is True
    assert vertical["hud_enabled"] is False
    assert vertical["fade_ms"] == 200
    presets[0]["name"] = "被改了"
    assert clip_presets.BUILTIN_CLIP_EXPORT_PRESETS[0]["name"] == "B站横屏录播精剪"


def test_normalize_preset_config_soft_and_strict():
    soft = clip_presets.normalize_preset_config(
        {
            "aspect": "1x1",
            "crop_x": 180,
            "hud_duration_sec": 4.26,
            "fade_ms": 130,
            "unknown_key": 1,
        }
    )
    assert soft["aspect"] == "16x9"
    assert soft["crop_x"] == 100
    assert soft["hud_duration_sec"] == 4.5
    assert soft["fade_ms"] == 150
    assert "unknown_key" not in soft
    assert set(soft) == set(clip_presets.CLIP_EXPORT_FIELDS)
    with pytest.raises(WBError) as info:
        clip_presets.normalize_preset_config({"aspect": "1x1"}, strict=True)
    assert info.value.code == "VALIDATION"
    with pytest.raises(WBError):
        clip_presets.normalize_preset_config({"nope": 1}, strict=True)
    with pytest.raises(WBError):
        clip_presets.normalize_preset_config({"crop_x": 200}, strict=True)
    with pytest.raises(WBError):
        clip_presets.normalize_preset_config({"hud_style": "neon"}, strict=True)
    with pytest.raises(WBError):
        clip_presets.normalize_preset_config({"bgm_volume": "abc"}, strict=True)


def test_resolve_priority_and_notes():
    presets = clip_presets.all_presets([])

    class Cfg:
        vertical_mode = "blur"
        bgm_volume = 0.4
        bgm_duck = False

    resolved, notes = clip_presets.resolve_clip_export_params(
        {"export_preset_id": "cep_builtin_bili_longform", "crop_x": 20},
        presets,
        Cfg(),
        valid_style_ids=set(),
    )
    assert resolved["aspect"] == "16x9"
    assert resolved["crop_x"] == 20
    assert resolved["hud_enabled"] is True
    assert resolved["fade_ms"] == 0
    assert resolved["vertical_mode"] == "center"
    assert resolved["bgm_volume"] == 25
    assert resolved["bgm_duck"] is True
    assert notes == []
    resolved2, _ = clip_presets.resolve_clip_export_params(
        {}, presets, Cfg(), valid_style_ids=set()
    )
    assert resolved2["vertical_mode"] == "blur"
    assert resolved2["bgm_volume"] == 40
    assert resolved2["bgm_duck"] is False
    resolved3, notes3 = clip_presets.resolve_clip_export_params(
        {"export_preset_id": "cep_missing", "aspect": "9x16"},
        presets,
        Cfg(),
        valid_style_ids=set(),
    )
    assert resolved3["aspect"] == "9x16"
    assert any("找不到导出预设" in n for n in notes3)
    resolved4, notes4 = clip_presets.resolve_clip_export_params(
        {"aspect": "1x1"}, presets, Cfg(), valid_style_ids=set()
    )
    assert resolved4["aspect"] == "16x9"
    assert any("1x1" in n for n in notes4)
    resolved5, notes5 = clip_presets.resolve_clip_export_params(
        {"subtitle_mode": "hard", "style_id": "st_gone"},
        presets,
        Cfg(),
        valid_style_ids={"st_ok"},
    )
    assert resolved5["style_id"] == ""
    assert any("st_gone" in n for n in notes5)


def test_resolve_locks_precise_and_checks_bgm(tmp_path):
    class Cfg:
        vertical_mode = "center"
        bgm_volume = 0.25
        bgm_duck = True

    presets = clip_presets.all_presets([])
    resolved, _ = clip_presets.resolve_clip_export_params(
        {"mode": "fast", "hud_enabled": True}, presets, Cfg(), check_bgm_exists=False
    )
    assert resolved["mode"] == "precise"
    resolved2, _ = clip_presets.resolve_clip_export_params(
        {"mode": "fast"}, presets, Cfg(), check_bgm_exists=False
    )
    assert resolved2["mode"] == "fast"
    missing = str(tmp_path / "nope.mp3")
    with pytest.raises(WBError) as info:
        clip_presets.resolve_clip_export_params(
            {"bgm": missing}, presets, Cfg(), check_bgm_exists=True
        )
    assert info.value.code == "NOT_FOUND"
    ok_file = tmp_path / "ok.mp3"
    ok_file.write_bytes(b"0")
    resolved3, _ = clip_presets.resolve_clip_export_params(
        {"bgm": str(ok_file), "mode": "fast"}, presets, Cfg(), check_bgm_exists=True
    )
    assert resolved3["bgm"] == str(ok_file)
    assert resolved3["mode"] == "precise"


def test_preset_rpcs_save_list_delete_and_mode_migration(service, cfg_path):
    listed = call(service, "clip.export_preset.list")
    assert [p["id"] for p in listed["presets"]][:2] == [
        "cep_builtin_bili_longform",
        "cep_builtin_short_vertical",
    ]
    saved = call(
        service,
        "clip.export_preset.save",
        {
            "name": "我的竖屏",
            "desc": "测试",
            "config": _base_config(aspect="9x16", crop_x=30, fade_ms=500),
        },
    )
    preset = saved["preset"]
    assert preset["id"].startswith("cep_")
    assert preset["builtin"] is False
    assert preset["config"]["aspect"] == "9x16"
    assert preset["config"]["crop_x"] == 30
    assert preset["config"]["fade_ms"] == 500
    assert len(saved["presets"]) == 3
    disk = json.loads(Path(cfg_path).read_text(encoding="utf-8"))
    assert disk["clip"]["export_presets"][0]["id"] == preset["id"]
    assert (
        err(service, "clip.export_preset.save", {"name": "  ", "config": {}})["code"]
        == "VALIDATION"
    )
    assert (
        err(service, "clip.export_preset.save", {"name": "我的竖屏", "config": {}})["code"]
        == "VALIDATION"
    )
    assert (
        err(
            service,
            "clip.export_preset.save",
            {
                "id": "cep_builtin_bili_longform",
                "name": "想覆盖内置",
                "config": {},
            },
        )["code"]
        == "VALIDATION"
    )
    assert (
        err(
            service,
            "clip.export_preset.save",
            {"name": "非法", "config": {"aspect": "1x1"}},
        )["code"]
        == "VALIDATION"
    )
    mode = call(
        service,
        "task_mode.save",
        {
            "name": "绑定预设",
            "steps": [
                {"module": "transcribe", "params": {}},
                {"module": "clip.analyze", "params": {}},
                {
                    "module": "clip.export",
                    "params": {
                        "export_preset_id": preset["id"],
                        "output_mode": "batch",
                        "preset_overrides": {"hud_style": "minimal"},
                    },
                },
            ],
        },
    )
    mode_id = mode["mode"]["id"]
    step_params = mode["mode"]["steps"][2]["params"]
    assert set(step_params) == {"export_preset_id", "output_mode", "preset_overrides"}
    deleted = call(service, "clip.export_preset.delete", {"id": preset["id"]})
    assert deleted["deleted_id"] == preset["id"]
    assert [p["id"] for p in deleted["presets"]] == [
        "cep_builtin_bili_longform",
        "cep_builtin_short_vertical",
    ]
    assert [m["id"] for m in deleted["migrated_modes"]] == [mode_id]
    after = call(service, "task_mode.list")
    migrated_mode = next(m for m in after["modes"] if m["id"] == mode_id)
    params = migrated_mode["steps"][2]["params"]
    assert params["export_preset_id"] == ""
    assert params["aspect"] == "9x16"
    assert params["crop_x"] == 30
    assert params["fade_ms"] == 500
    assert params["output_mode"] == "batch"
    assert params["hud_style"] == "minimal"
    assert "preset_overrides" not in params
    for field in clip_presets.CLIP_EXPORT_FIELDS:
        assert field in params
    disk2 = json.loads(Path(cfg_path).read_text(encoding="utf-8"))
    assert disk2["clip"]["export_presets"] == []
    assert disk2["app"]["task_modes"][0]["steps"][2]["params"]["export_preset_id"] == ""
    assert (
        err(service, "clip.export_preset.delete", {"id": "cep_builtin_bili_longform"})["code"]
        == "VALIDATION"
    )
    assert err(service, "clip.export_preset.delete", {"id": "cep_missing"})["code"] == "NOT_FOUND"


def test_config_load_normalizes_dirty_export_presets(tmp_path):
    from video_workbench.config import WorkbenchConfig

    cfg_file = tmp_path / "workbench.json"
    payload = {
        "schema_version": 1,
        "storage": {
            "db_path": str(tmp_path / "wb.db"),
            "key_path": str(tmp_path / "key.bin"),
            "media_root": str(tmp_path / "media"),
            "cache_root": str(tmp_path / "cache"),
            "models_root": str(tmp_path / "models"),
            "ffmpeg_dir": str(tmp_path / "tools"),
        },
        "clip": {
            "export_presets": [
                "脏项",
                {"id": "cep_builtin_bili_longform", "name": "冒名内置", "config": {}},
                {"id": "cep_ok1", "name": "可用", "config": {"aspect": "1x1", "crop_x": 999}},
            ]
        },
    }
    cfg_file.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    cfg = WorkbenchConfig.load(cfg_file)
    assert [p["id"] for p in cfg.clip.export_presets] == ["cep_ok1"]
    assert cfg.clip.export_presets[0]["config"]["aspect"] == "16x9"
    assert cfg.clip.export_presets[0]["config"]["crop_x"] == 100


def test_clip_export_step_uses_preset_and_forwards_18_fields(service, monkeypatch):
    project = service.repo.project_create(
        title="预设执行",
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / "presetcase"),
    )
    service.repo.transcript_upsert(
        project["id"],
        language="zh",
        model="stub",
        segments=[{"id": "s1", "start_ms": 0, "end_ms": 20_000, "text": "第一句"}],
    )
    service.repo.candidate_insert(
        project["id"],
        kind="segment",
        start_ms=0,
        end_ms=20_000,
        title="章1",
        score=80,
    )
    seen: list[dict] = []
    monkeypatch.setattr(
        service,
        "clip_export_batch",
        lambda **kw: (seen.append(dict(kw)), {"jobs": []})[1],
    )
    state = {
        "project_id": project["id"],
        "has_source": True,
        "has_transcript": True,
        "has_summary": False,
        "translated_lang": "",
        "last_video_path": "",
        "out_dir": "",
        "skipped": [],
        "failed": [],
        "selected_candidate_ids": [],
        "generated_highlight_ids": [],
        "partial_failures": [],
        "notes": [],
        "last_chapters_path": "",
    }
    assert (
        service.pipelines._run_step(
            project["id"],
            "clip.export",
            {
                "scope": "all",
                "output_mode": "batch",
                "export_preset_id": "cep_builtin_bili_longform",
            },
            state,
        )
        == "succeeded"
    )
    assert seen, "clip_export_batch 没被调用"
    got = seen[0]
    assert got["aspect"] == "16x9"
    assert got["subtitle_mode"] == "hard"
    assert got["hud_enabled"] is True
    assert got["hud_mode"] == "card_and_badge"
    assert got["hud_style"] == "dark"
    assert got["hud_position"] == "top_left"
    assert got["hud_duration_sec"] == 4.0
    assert got["loudnorm"] is True
    assert got["write_chapters"] is True
    assert got["crop_x"] == 0.5
    assert got["bgm_volume"] == 0.25
    assert got["bgm_duck"] is True
    assert got["fade_ms"] == -1
    assert got["skip_exported"] is False


def test_clip_export_preset_param_catalog_has_no_duplicate_primary():
    export_params = task_modes.MODULE_SPECS["clip.export"]["params"]
    primaries = [key for key, meta in export_params.items() if meta["tier"] == "primary"]
    assert len(primaries) <= 2
    assert "export_preset_id" in export_params
    assert export_params["export_preset_id"]["kind"] == "export_preset"
    assert export_params["vertical_mode"]["default"] == ""
    assert [o["value"] for o in export_params["vertical_mode"]["options"]] == [
        "",
        "center",
        "follow",
        "blur",
    ]


def test_clip_highlights_batch_ignores_bool_count(service, monkeypatch):
    project = service.repo.project_create(
        title="布尔计数",
        source_kind="local",
        root_dir=str(Path(service.cfg.media_root) / "boolcount"),
    )
    service.repo.transcript_upsert(
        project["id"],
        language="zh",
        model="stub",
        segments=[{"id": "s1", "start_ms": 0, "end_ms": 20_000, "text": "第一句"}],
    )
    service.repo.candidate_insert(
        project["id"],
        kind="segment",
        start_ms=0,
        end_ms=20_000,
        title="章1",
        score=80,
    )
    seen: list[int] = []

    def fake_clip_highlights(candidate_id="", count=3, refine=None):
        seen.append(count)
        return {"job": {"id": "jb_hl_bool"}}

    monkeypatch.setattr(service, "clip_highlights", fake_clip_highlights)
    monkeypatch.setattr(
        service.pipelines,
        "_wait_job",
        lambda jid: {"id": jid, "status": "succeeded"},
    )
    state = {
        "project_id": project["id"],
        "has_source": True,
        "has_transcript": True,
        "has_summary": False,
        "translated_lang": "",
        "last_video_path": "",
        "out_dir": "",
        "skipped": [],
        "failed": [],
        "selected_candidate_ids": [],
        "generated_highlight_ids": [],
        "partial_failures": [],
        "notes": [],
        "last_chapters_path": "",
    }
    assert (
        service.pipelines._run_step(
            project["id"],
            "clip.highlights",
            {"scope": "chapters", "count": True},
            state,
        )
        == "succeeded"
    )
    assert seen == [5], "bool 型 count 必须回落默认 5，不能被 float(True) 当成 1"
