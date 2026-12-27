"""Wave 2 (W2-B) 提示词读取收敛与静默异常可观测性单测。

覆盖两条契约：
1. ``prompt_loader`` 与全部 9 个 Markdown 提示词调用方：
   - 真实包内 ``resources/prompts/*.md`` 正常加载；
   - ``monkeypatch.setattr(module, "PROMPT_PATH", ...)`` 补丁点 100% 生效；
   - 指向缺失文件时统一抛 ``WBError("DEPENDENCY_MISSING")``；
   - ``WB_PROMPTS_DIR`` 环境变量在未打补丁时动态重定向。
2. ``clip_refine`` / ``note_export`` / ``recovery`` 的最佳努力兜底分支：
   - 对外返回值与容错语义零漂移；
   - 底层异常在 ``DEBUG`` 级别留下日志面包屑，不再完全静默消失。
"""

from __future__ import annotations

import logging
import zipfile
from pathlib import Path
from typing import Any, Callable

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import (
    clip_longform,
    clip_refine,
    clipper,
    copywriter,
    note_export,
    overview,
    prompt_loader,
    prompt_source,
    recovery,
    subtitle_context,
    subtitle_llm,
    subtitle_split,
    translator,
)

PROMPT_CALLERS: tuple[tuple[Any, str, Callable[[], str], str], ...] = (
    (clipper, "PROMPT_PATH", clipper.load_prompt, "clip_candidates.md"),
    (clip_longform, "PROMPT_PATH", clip_longform.load_prompt, "clip_chapters.md"),
    (clip_refine, "PROMPT_PATH", clip_refine.load_prompt, "clip_refine.md"),
    (copywriter, "PROMPT_PATH", copywriter.load_prompt, "clip_copy.md"),
    (overview, "PROMPT_PATH", overview.load_prompt, "collection_overview.md"),
    (subtitle_context, "PROMPT_PATH", subtitle_context.load_prompt, "subtitle_glossary.md"),
    (subtitle_llm, "PROMPT_PATH", subtitle_llm.load_prompt, "subtitle_optimize.md"),
    (subtitle_split, "PROMPT_PATH", subtitle_split.load_prompt, "subtitle_split.md"),
    (translator, "PROMPT_PATH", translator.load_prompt, "translate.md"),
)


# ------------------------------------------------------------------ prompt_loader


def test_prompt_loader_dir_and_env_resolution(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    assert prompt_loader.PROMPTS_DIR == prompt_source.PROMPT_DIR
    assert prompt_loader.PROMPTS_DIR.is_dir()

    monkeypatch.delenv("WB_PROMPTS_DIR", raising=False)
    assert (
        prompt_loader.prompt_path("clip_candidates.md")
        == prompt_loader.PROMPTS_DIR / "clip_candidates.md"
    )

    monkeypatch.setenv("WB_PROMPTS_DIR", "   ")
    assert (
        prompt_loader.prompt_path("clip_candidates.md")
        == prompt_loader.PROMPTS_DIR / "clip_candidates.md"
    )

    monkeypatch.setenv("WB_PROMPTS_DIR", str(tmp_path))
    assert prompt_loader.prompt_path("clip_candidates.md") == tmp_path / "clip_candidates.md"


def test_load_prompt_file_reads_utf8_and_raises_dependency_missing(tmp_path: Path):
    sample = tmp_path / "sample_prompt.md"
    sample.write_text("# 标题\n请输出 JSON。", encoding="utf-8")
    assert prompt_loader.load_prompt_file(sample) == "# 标题\n请输出 JSON。"

    missing = tmp_path / "absent_prompt.md"
    with pytest.raises(WBError) as exc_info:
        prompt_loader.load_prompt_file(missing)
    assert exc_info.value.code == "DEPENDENCY_MISSING"
    assert "absent_prompt.md" in exc_info.value.message
    assert isinstance(exc_info.value.__cause__, OSError)


@pytest.mark.parametrize(
    ("module", "attr", "loader", "filename"),
    PROMPT_CALLERS,
    ids=[item[0].__name__.rsplit(".", 1)[-1] for item in PROMPT_CALLERS],
)
def test_all_nine_callers_load_real_prompt_markdown(
    monkeypatch: pytest.MonkeyPatch,
    module: Any,
    attr: str,
    loader: Callable[[], str],
    filename: str,
):
    monkeypatch.delenv("WB_PROMPTS_DIR", raising=False)
    configured = getattr(module, attr)
    assert isinstance(configured, Path)
    assert configured.name == filename
    text = loader()
    assert isinstance(text, str) and len(text.strip()) > 20
    assert text == (prompt_loader.PROMPTS_DIR / filename).read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("module", "attr", "loader", "filename"),
    PROMPT_CALLERS,
    ids=[item[0].__name__.rsplit(".", 1)[-1] for item in PROMPT_CALLERS],
)
def test_all_nine_callers_honor_monkeypatched_prompt_path_and_missing_error(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    module: Any,
    attr: str,
    loader: Callable[[], str],
    filename: str,
):
    custom = tmp_path / f"custom_{filename}"
    sentinel = f"SENTINEL::{filename}::中文UTF8"
    custom.write_text(sentinel, encoding="utf-8")
    monkeypatch.setattr(module, attr, custom)
    assert loader() == sentinel

    missing = tmp_path / f"missing_{filename}"
    monkeypatch.setattr(module, attr, missing)
    with pytest.raises(WBError) as exc_info:
        loader()
    assert exc_info.value.code == "DEPENDENCY_MISSING"
    assert missing.name in exc_info.value.message


def test_secondary_prompt_entrypoints_and_env_override(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    # translator 第二轮审校模板
    assert len(translator.load_reflect_prompt().strip()) > 20
    custom_reflect = tmp_path / "reflect_override.md"
    custom_reflect.write_text("REFLECT_SENTINEL", encoding="utf-8")
    monkeypatch.setattr(translator, "REFLECT_PROMPT_PATH", custom_reflect)
    assert translator.load_reflect_prompt() == "REFLECT_SENTINEL"

    monkeypatch.setattr(translator, "REFLECT_PROMPT_PATH", tmp_path / "no_reflect.md")
    with pytest.raises(WBError) as exc_info:
        translator.load_reflect_prompt()
    assert exc_info.value.code == "DEPENDENCY_MISSING"

    # copywriter 显式 path 参数
    with pytest.raises(WBError) as copy_exc:
        copywriter.load_prompt(tmp_path / "no_copy.md")
    assert copy_exc.value.code == "DEPENDENCY_MISSING"

    # clip_longform 的 _PROMPT_PATH / _load_templates 与 _PROMPTS_DIR / _load_prompt_file
    assert len(clip_longform._load_prompt_file("clip_compact.md").strip()) > 20
    assert len(clip_longform._load_prompt_file("clip_topic_compile.md").strip()) > 20
    chapters_override = tmp_path / "chapters_override.md"
    chapters_override.write_text("<!-- MAP -->\nMAP_BODY\n<!-- REDUCE -->\nREDUCE_BODY", "utf-8")
    monkeypatch.setattr(clip_longform, "_PROMPT_PATH", chapters_override)
    assert clip_longform._load_templates() == ("MAP_BODY", "REDUCE_BODY")

    monkeypatch.setattr(clip_longform, "_PROMPTS_DIR", tmp_path)
    with pytest.raises(WBError) as lf_exc:
        clip_longform._load_prompt_file("missing_compact.md")
    assert lf_exc.value.code == "DEPENDENCY_MISSING"

    # WB_PROMPTS_DIR 运行期重定向（未 monkeypatch PROMPT_PATH 的模块）
    env_dir = tmp_path / "env_prompts"
    env_dir.mkdir()
    (env_dir / "clip_candidates.md").write_text("FROM_ENV_DIR", encoding="utf-8")
    monkeypatch.setenv("WB_PROMPTS_DIR", str(env_dir))
    assert clipper.load_prompt() == "FROM_ENV_DIR"


# ------------------------------------------------------------------ 日志面包屑


def test_clip_refine_fallbacks_emit_debug_diagnostics(
    caplog: pytest.LogCaptureFixture, tmp_path: Path
):
    logger_name = "video_workbench.core.clip_refine"
    bad_layout = tmp_path / clip_refine.VISUAL_LAYOUT_FILENAME
    bad_layout.write_text("{not-valid-json", encoding="utf-8")

    with caplog.at_level(logging.DEBUG, logger=logger_name):
        assert clip_refine.read_visual_layout(tmp_path) is None
    assert any("视觉版式缓存" in rec.getMessage() for rec in caplog.records)
    caplog.clear()

    class BrokenFFmpeg:
        def require(self) -> tuple[str, str]:
            return "ffmpeg", "ffprobe"

        def thumbnail(self, *args: Any, **kwargs: Any) -> None:
            raise RuntimeError("simulated thumbnail failure")

        def run(self, *args: Any, **kwargs: Any) -> str:
            raise RuntimeError("simulated audio decode failure")

    ff = BrokenFFmpeg()
    src = tmp_path / "src.mp4"
    src.write_bytes(b"fake")

    with caplog.at_level(logging.DEBUG, logger=logger_name):
        frames = clip_refine.extract_frames(
            ff, src, start_ms=0, end_ms=6000, out_dir=tmp_path / "frames", stem="c00"
        )
        wav = clip_refine.extract_audio_snippet(
            ff, src, tmp_path / "c00.wav", start_ms=0, end_ms=6000
        )
    assert frames == []
    assert wav is None
    messages = [rec.getMessage() for rec in caplog.records]
    assert any("精析抽帧失败" in msg for msg in messages)
    assert any("提取精析音频片段失败" in msg for msg in messages)
    caplog.clear()

    bad_wav = tmp_path / "corrupt.wav"
    bad_wav.write_bytes(b"not-a-riff-wave")
    bad_jpg = tmp_path / "corrupt.jpg"
    bad_jpg.write_bytes(b"not-a-jpeg")

    with caplog.at_level(logging.DEBUG, logger=logger_name):
        assert clip_refine.audio_features(bad_wav) == {}
        local = clip_refine.analyze_frames_local([bad_jpg], [1200])
    assert local["decoded_count"] == 0
    messages = [rec.getMessage() for rec in caplog.records]
    assert any("音频" in msg for msg in messages)
    assert any("解码单帧失败" in msg or "静态帧预筛" in msg for msg in messages)


def test_note_export_fallbacks_emit_debug_diagnostics(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, tmp_path: Path
):
    logger_name = "video_workbench.core.note_export"
    with caplog.at_level(logging.DEBUG, logger=logger_name):
        nodes = note_export.normalize_timeline([{"t": "00:10", "text": "正常"}, 99999])
        pkg = note_export.write_note_package(
            base_dir=tmp_path,
            title="导出诊断测试",
            markdown="# 标题\n",
            assets=[str(tmp_path / "nonexistent_frame.jpg")],
            format="folder",
        )
    assert len(nodes) == 1
    assert pkg["assets"] == 0
    messages = [rec.getMessage() for rec in caplog.records]
    assert any("未知形状的时间线节点" in msg for msg in messages)
    assert any("跳过不存在的截图资源" in msg for msg in messages)
    caplog.clear()

    # 模拟 zip 写出失败且清理临时文件/目录时报 OSError：主异常照抛，清理失败记 DEBUG
    class BoomZip:
        def __init__(self, path: Path, *args: Any, **kwargs: Any):
            Path(path).write_bytes(b"partial")

        def __enter__(self) -> BoomZip:
            raise OSError("simulated zip write failure")

        def __exit__(self, *exc: Any) -> bool:
            return False

    orig_unlink = Path.unlink

    def locked_unlink(self: Path, *args: Any, **kwargs: Any) -> None:
        if self.name.endswith(".tmp.zip"):
            raise OSError("simulated locked tmp zip")
        orig_unlink(self, *args, **kwargs)

    monkeypatch.setattr(zipfile, "ZipFile", BoomZip)
    monkeypatch.setattr(Path, "unlink", locked_unlink)
    with caplog.at_level(logging.DEBUG, logger=logger_name):
        with pytest.raises(WBError) as exc_info:
            note_export.write_note_package(
                base_dir=tmp_path, title="压缩失败", markdown="# 标题\n", format="zip"
            )
    assert exc_info.value.code == "IO"
    assert any("清理笔记导出临时压缩包失败" in rec.getMessage() for rec in caplog.records)


def test_recovery_fallbacks_emit_debug_diagnostics(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, tmp_path: Path
):
    logger_name = "video_workbench.core.recovery"

    # 冷启动文件不存在属于常态：返回空信封且不刷错误日志
    missing = tmp_path / "none" / "session-recovery.json"
    with caplog.at_level(logging.DEBUG, logger=logger_name):
        assert recovery.read_session_recovery(missing) == {"dirty": False, "snapshot": None}
    assert caplog.records == []

    # 损坏 JSON 与非对象顶层：回退空信封并记 DEBUG
    corrupt = tmp_path / "corrupt-recovery.json"
    corrupt.write_text("{truncated", encoding="utf-8")
    wrong_shape = tmp_path / "list-recovery.json"
    wrong_shape.write_text("[1, 2, 3]", encoding="utf-8")

    with caplog.at_level(logging.DEBUG, logger=logger_name):
        assert recovery.read_session_recovery(corrupt) == {"dirty": False, "snapshot": None}
        assert recovery.read_session_recovery(wrong_shape) == {"dirty": False, "snapshot": None}
    messages = [rec.getMessage() for rec in caplog.records]
    assert any("解析会话恢复 JSON 失败" in msg for msg in messages)
    assert any("顶层不是对象" in msg for msg in messages)
    caplog.clear()

    # 原子写替换失败且临时文件被锁：主异常原样抛出，unlink 失败留 DEBUG 面包屑
    def fail_replace(src: Any, dst: Any) -> None:
        raise OSError("simulated replace failure")

    def fail_unlink(target: Any) -> None:
        raise OSError("simulated unlink failure")

    monkeypatch.setattr(recovery.os, "replace", fail_replace)
    monkeypatch.setattr(recovery.os, "unlink", fail_unlink)
    with caplog.at_level(logging.DEBUG, logger=logger_name):
        with pytest.raises(OSError, match="simulated replace failure"):
            recovery.write_session_recovery(
                tmp_path / "recovery" / "session-recovery.json",
                dirty=True,
                snapshot={"playhead": 12},
            )
    assert any("清理会话恢复临时文件失败" in rec.getMessage() for rec in caplog.records)
