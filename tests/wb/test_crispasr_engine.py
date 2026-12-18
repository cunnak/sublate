"""Batch 2：新模型目录、CrispASR 统一引擎、词级时间戳与原生 LID。

**全离线。** 这一批的每条腿都在真实网络之外可判：模型目录是常量与纯函数、
解析器吃内存里的 JSON、命令组装吃一个 dict、执行器的熔断靠替身进程。真权重
实跑是宿主机的验收项（决策档 D6），不是这套用例的职责。

**这份文件盯的是「形状对不对」，不是「模型准不准」。** 因此大量断言落在
「旧形状不许回来」上：tokens[] 合成不许退化成裸 words[]、Qwen3 的 --context
不许变成 --hotwords、清理旧目录不许碰 crispasr/——这些都不是风格偏好，
每一条对应一次实测事故或一次不可逆数据事故。
"""

from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import subtitles
from video_workbench.infra import model_catalog as catalog
from video_workbench.infra import models as m
from video_workbench.workers.asr_engines import crispasr as engine_mod
from video_workbench.workers.asr_engines import crispasr_parser as parser
from video_workbench.workers.asr_engines import lid as lid_mod


# ============================================================ 模型目录（D2.1）


#: 决策档 D2.1 的表格，逐字抄进来当对照物。**故意不引用 catalog 自己的值**——
#: 拿被测对象当期望值等于没测。
D21 = {
    "qwen3-asr-1.7b": (
        "cstr/qwen3-asr-1.7b-GGUF",
        "qwen3-asr-1.7b-q4_k.gguf",
        1607208832,
        "c63ddb13133829495c8317f5135b2b3a81dd5e4c5f9e3691f5e18c1b87ed8626",
        "Apache-2.0",
    ),
    "qwen3-asr-0.6b": (
        "cstr/qwen3-asr-0.6b-GGUF",
        "qwen3-asr-0.6b-q4_k.gguf",
        669367968,
        "968e5695eaa8a6cafa2da1e080869072fdba8f3509c4b8dc1f489d519629bc91",
        "Apache-2.0",
    ),
    "parakeet-tdt-0.6b-v3": (
        "cstr/parakeet-tdt-0.6b-v3-GGUF",
        "parakeet-tdt-0.6b-v3-q4_k.gguf",
        417894912,
        "addef407ab841eef45739e78920fd8c00e63f78eaa823c490e600e0ab58080a1",
        "CC-BY-4.0",
    ),
    "large-v3-turbo": (
        "ggerganov/whisper.cpp",
        "ggml-large-v3-turbo-q5_0.bin",
        574041195,
        "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        "MIT",
    ),
    "base": (
        "ggerganov/whisper.cpp",
        "ggml-base.bin",
        147951465,
        "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
        "MIT",
    ),
    "qwen3-forced-aligner-0.6b": (
        "cstr/qwen3-forced-aligner-0.6b-GGUF",
        "qwen3-forced-aligner-0.6b-q8_0.gguf",
        985594624,
        "539df5dd0fe1721e378ac13bfac9a26b1260dafb62d892c518c1f21244762636",
        "Apache-2.0",
    ),
    "silero-vad": (
        "ggml-org/whisper-vad",
        "ggml-silero-v5.1.2.bin",
        885098,
        "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf",
        "MIT",
    ),
    "lid-whisper-tiny": (
        "ggerganov/whisper.cpp",
        "ggml-tiny.bin",
        77691713,
        "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21",
        "MIT",
    ),
}


def test_the_five_main_models_match_the_decision_table_byte_for_byte():
    """5 个主模型的仓库名 / 文件名 / 字节数 / SHA256 / 许可必须逐字对齐 D2.1。"""
    assert [s.name for s in catalog.SPECS] == [
        "qwen3-asr-1.7b",
        "qwen3-asr-0.6b",
        "parakeet-tdt-0.6b-v3",
        "large-v3-turbo",
        "base",
    ]
    for found in catalog.SPECS:
        repo_id, filename, size, sha, lic = D21[found.name]
        assert found.repo == repo_id, found.name
        assert found.filename == filename, found.name
        assert found.size_bytes == size, found.name
        assert found.sha256 == sha, found.name
        assert found.license == lic, found.name


def test_the_three_companions_match_the_decision_table_byte_for_byte():
    assert [s.name for s in catalog.COMPONENT_SPECS] == [
        "qwen3-forced-aligner-0.6b",
        "silero-vad",
        "lid-whisper-tiny",
    ]
    for found in catalog.COMPONENT_SPECS:
        repo_id, filename, size, sha, lic = D21[found.name]
        assert found.repo == repo_id, found.name
        assert found.filename == filename, found.name
        assert found.size_bytes == size, found.name
        assert found.sha256 == sha, found.name
        assert found.license == lic, found.name


def test_no_main_model_is_also_a_companion():
    """主模型与伴生不许重名：重名会让「卸载主模型」把另一个主模型的文件删掉。"""
    assert not {s.name for s in catalog.SPECS} & {s.name for s in catalog.COMPONENT_SPECS}


def test_every_spec_lands_under_the_crispasr_subdir():
    """新版权重一律落在 crispasr/ 下，与旧目录物理隔离。"""
    for found in (*catalog.SPECS, *catalog.COMPONENT_SPECS):
        assert found.folder == "crispasr", found.name
        assert found.subdir == "crispasr", found.name


def test_the_single_file_shape_is_derived_from_the_filename():
    """required_files 是 filename 的派生视图，不是第二份真源。"""
    for found in (*catalog.SPECS, *catalog.COMPONENT_SPECS):
        files = found.required_files
        assert len(files) == 1, found.name
        assert files[0].relpath == found.filename
        assert files[0].sha256 == found.sha256
        # 留 5% 余量：镜像重打包会改几字节，但少 5% 就是没下完。
        assert files[0].min_bytes == int(found.size_bytes * 0.95)


def test_the_capability_matrix_matches_d3_and_d4():
    """三族能力矩阵（D3.1 / D4.2）：全系 GPU=True、compute_type=False、VAD=True。"""
    for found in catalog.SPECS:
        caps = found.capabilities
        assert caps["supports_gpu"] is True, found.name
        assert caps["supports_compute_type"] is False, found.name
        assert caps["supports_vad"] is True, found.name

    qwen = m.spec("qwen3-asr-1.7b").capabilities
    assert qwen["supports_hotwords"] is True
    assert qwen["hotwords_best_effort"] is False
    assert qwen["hotwords_limit_kind"] == "hard_cut"
    assert qwen["hotwords_max_items"] == 20
    assert qwen["hotwords_max_chars"] == 100
    assert qwen["requires_aligner"] is True
    assert qwen["native_word_timestamps"] is False

    para = m.spec("parakeet-tdt-0.6b-v3").capabilities
    assert para["supports_hotwords"] is False, "Parakeet 不消费热词，写 True 会造出空壳控件"
    assert para["hotwords_best_effort"] is False
    assert para["hotwords_limit_kind"] == ""
    assert para["hotwords_max_items"] == 0
    assert para["hotwords_max_chars"] == 0
    assert para["requires_aligner"] is False
    assert para["native_word_timestamps"] is True

    whisper = m.spec("large-v3-turbo").capabilities
    assert whisper["supports_hotwords"] is True
    assert whisper["hotwords_best_effort"] is True
    assert whisper["hotwords_limit_kind"] == "best_effort"
    assert whisper["hotwords_max_items"] == 0
    assert whisper["hotwords_max_chars"] == 200
    assert whisper["requires_aligner"] is False
    assert whisper["native_word_timestamps"] is True


def test_the_engine_names_are_normalized_and_the_legacy_alias_points_at_whisper():
    assert catalog.ENGINE_WHISPER == "whisper"
    assert catalog.ENGINE_FASTER_WHISPER == catalog.ENGINE_WHISPER
    assert catalog.normalize_engine_name("faster-whisper") == "whisper"
    assert catalog.normalize_engine_name("Faster-Whisper") == "whisper"
    assert catalog.normalize_engine_name("parakeet") == "parakeet"
    assert catalog.normalize_engine_name("qwen3-asr") == "qwen3-asr"
    # 空串与 auto 原样返回：它们不是引擎名，折成 whisper 会让「自动」变成「固定」。
    assert catalog.normalize_engine_name("") == ""
    assert catalog.normalize_engine_name("auto") == "auto"
    # 未知名字不抛：校验归 config 的枚举闸，这里只负责能折就折。
    assert catalog.normalize_engine_name("nonsense") == "nonsense"


def test_the_legacy_aliases_map_the_old_six_tiers_onto_the_new_two():
    """老模型名平滑映射（D2.1）：读旧值不报错，新写入只写规范名。"""
    assert m.spec("tiny").name == "base"
    for old in ("small", "medium", "large-v3", "large", "large-v2", "turbo", "large-v3-turbo-ct2"):
        assert m.spec(old).name == "large-v3-turbo", old
    assert m.spec("parakeet").name == "parakeet-tdt-0.6b-v3"
    assert m.spec("qwen3").name == "qwen3-asr-1.7b"
    assert m.spec("qwen3-1.7b").name == "qwen3-asr-1.7b"
    assert m.spec("qwen3-0.6b").name == "qwen3-asr-0.6b"
    assert m.spec("aligner").name == "qwen3-forced-aligner-0.6b"
    assert m.spec("lid").name == "lid-whisper-tiny"
    assert m.spec("vad").name == "silero-vad"
    # 大小写不敏感，且未知名字仍然报 UNSUPPORTED 而不是静默落回默认模型。
    assert m.spec("LARGE").name == "large-v3-turbo"
    with pytest.raises(WBError) as caught:
        m.spec("gpt-4")
    assert caught.value.code == "UNSUPPORTED"


def test_the_legacy_dirs_are_exactly_the_six_names_and_never_the_new_ones():
    assert catalog.LEGACY_MODEL_DIRS == (
        "faster-whisper",
        "parakeet",
        "qwen3-asr",
        "lid",
        "vad",
        "cuda",
    )
    # 新版落点绝不在清理名单里：删了等于把用户刚下的权重清空。
    assert "crispasr" not in catalog.LEGACY_MODEL_DIRS
    assert "runtimes" not in catalog.LEGACY_MODEL_DIRS


def test_the_companion_graph_matches_the_decision_table():
    """Aligner 由 1.7B 与 0.6B 共享；Silero 由全部五个主模型共享。"""
    assert m.spec("qwen3-asr-1.7b").companions == (
        "qwen3-forced-aligner-0.6b",
        "silero-vad",
    )
    assert m.spec("qwen3-asr-0.6b").companions == (
        "qwen3-forced-aligner-0.6b",
        "silero-vad",
    )
    for name in ("parakeet-tdt-0.6b-v3", "large-v3-turbo", "base"):
        assert m.spec(name).companions == ("silero-vad",), name
    users = [s.name for s in catalog.SPECS if "silero-vad" in s.companions]
    assert len(users) == 5, users


# ============================================== 模型状态 / 下载 / 导入 / 卸载


def _write_file(path: Path, size: int) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"0" * size)
    return path


def _fake_spec(
    monkeypatch,
    name: str,
    *,
    filename: str = "w.bin",
    size: int = 100,
    sha: str = "",
    companions: tuple[str, ...] = (),
    engine: str = catalog.ENGINE_WHISPER,
) -> catalog.ModelSpec:
    """往登记表里塞一个小模型，让「下载 / 校验 / 卸载」不必写 1.5 GB 假文件。"""
    found = catalog.ModelSpec(
        name=name,
        label=name,
        repo="fake/repo",
        filename=filename,
        size_bytes=size,
        sha256=sha,
        engine=engine,
        companions=companions,
    )
    specs = tuple(s for s in m.SPECS if s.name != name) + (found,)
    comps = tuple(s for s in m.COMPONENT_SPECS if s.name != name) + (found,)
    by_name = {s.name: s for s in (*specs, *comps)}
    monkeypatch.setattr(m, "SPECS", specs)
    monkeypatch.setattr(m, "COMPONENT_SPECS", comps)
    monkeypatch.setattr(m, "_BY_NAME", by_name)
    return found


def test_status_reports_the_new_paths_and_the_companions(tmp_path: Path):
    row = m.status(tmp_path, "base")
    assert row["filename"] == "ggml-base.bin"
    assert row["file"] == str(tmp_path / "crispasr" / "base" / "ggml-base.bin")
    assert row["path"] == str(tmp_path / "crispasr" / "base")
    assert row["downloaded"] is False
    # 伴生也要在清单里：界面要能显示「还差 0.84 MB 的 VAD」。
    assert [c["name"] for c in row["components"]] == ["silero-vad"]
    assert row["total_approx_bytes"] == m.spec("base").size_bytes + 885098


def test_is_downloaded_requires_the_single_file_and_every_companion(tmp_path: Path):
    assert m.is_downloaded(tmp_path, "base") is False
    target = m.model_file_path(tmp_path, "base")
    _write_file(target, int(m.spec("base").size_bytes * 0.96))
    # 主模型在位、VAD 缺失 ⇒ 仍然不算已下载（否则转录会崩在推理里）。
    assert m.is_downloaded(tmp_path, "base") is False
    _write_file(m.model_file_path(tmp_path, "silero-vad"), 885098)
    assert m.is_downloaded(tmp_path, "base") is True
    # 半截文件（下到一半被打断）不能算已下载。
    _write_file(target, 1024)
    assert m.is_downloaded(tmp_path, "base") is False


def test_list_status_filters_by_the_normalized_engine_name(tmp_path: Path):
    assert len(m.list_status(tmp_path)) == len(m.SPECS)
    assert [r["name"] for r in m.list_status(tmp_path, "whisper")] == ["large-v3-turbo", "base"]
    # 老配置里的 faster-whisper 必须列出同一批行，否则「改了配置反而看不到模型」。
    assert [r["name"] for r in m.list_status(tmp_path, "faster-whisper")] == [
        "large-v3-turbo",
        "base",
    ]
    assert [r["name"] for r in m.list_status(tmp_path, "auto")] == [s.name for s in m.SPECS]


def test_download_uses_the_single_file_downloader_with_the_pinned_sha(tmp_path: Path, monkeypatch):
    """下载腿必须是 http_download.download_file，且带上登记的 SHA256 与体积。"""
    calls: list[dict] = []

    def fake_download(urls, dest, **kwargs):
        calls.append({"urls": list(urls), "dest": str(dest), **kwargs})
        _write_file(Path(dest), 100)

        class _Result:
            bytes = 100
            url = urls[0]
            resumed = False
            sources_tried = 1
            attempts: list[str] = []

        return _Result()

    monkeypatch.setattr(m.http_download, "download_file", fake_download)
    found = _fake_spec(monkeypatch, "fake-main", size=100, sha="a" * 64)
    out = m.download(tmp_path, "fake-main")

    assert out["downloaded"] is True and out["cached"] is False
    assert len(calls) == 1
    call = calls[0]
    assert call["sha256"] == "a" * 64
    assert call["expected_bytes"] == 100
    assert call["min_bytes"] == int(100 * 0.95)
    assert call["dest"] == str(tmp_path / "crispasr" / found.name / "w.bin")
    # 多源回退：hf-mirror 与 huggingface.co 两个端点都要在候选里。
    assert any("hf-mirror.com" in url for url in call["urls"])
    assert any("huggingface.co" in url for url in call["urls"])


def test_download_is_idempotent_when_everything_is_already_in_place(tmp_path: Path, monkeypatch):
    found = _fake_spec(monkeypatch, "fake-main", size=100)
    _write_file(m.model_file_path(tmp_path, found.name), 100)
    called: list[str] = []
    monkeypatch.setattr(
        m.http_download, "download_file", lambda *a, **k: called.append("x") or None
    )
    out = m.download(tmp_path, "fake-main")
    assert out["cached"] is True
    assert called == [], "已下载时不该再碰下载器"


def test_download_aggregates_progress_across_main_and_companions(tmp_path: Path, monkeypatch):
    """进度是「还要下多少」的聚合，不是每个文件各跑一遍 0 到 1。"""
    _fake_spec(monkeypatch, "fake-comp", filename="c.bin", size=300)
    _fake_spec(monkeypatch, "fake-main", size=100, companions=("fake-comp",))

    def fake_download(urls, dest, *, progress=None, **kwargs):
        _write_file(Path(dest), 400)
        if progress is not None:
            progress(0.5, "半程")
            progress(1.0, "完成")

        class _Result:
            bytes = 400
            url = urls[0]
            resumed = False
            sources_tried = 1
            attempts: list[str] = []

        return _Result()

    monkeypatch.setattr(m.http_download, "download_file", fake_download)
    seen: list[float] = []
    m.download(tmp_path, "fake-main", progress=lambda r, _t: seen.append(r))

    # 主模型占 1/4、伴生占 3/4：所以第一个文件的半程是 0.125，不是 0.5。
    assert seen[0] == pytest.approx(0.125)
    assert seen[-1] == 1.0
    assert all(0.0 <= value <= 1.0 for value in seen)


def test_download_maps_a_network_error_to_network_with_actionable_detail(
    tmp_path: Path, monkeypatch
):
    _fake_spec(monkeypatch, "fake-main", size=100)

    def boom(*_a, **_k):
        raise WBError("NETWORK", "下载失败", "所有下载源都未成功")

    monkeypatch.setattr(m.http_download, "download_file", boom)
    with pytest.raises(WBError) as caught:
        m.download(tmp_path, "fake-main")
    assert caught.value.code == "NETWORK"
    joined = str(caught.value.detail)
    # 报错必须给出可操作的下一步：手动放到哪、或换镜像。
    assert "手动" in joined
    assert "model_mirror" in joined


def test_download_lets_cancel_through_untouched(tmp_path: Path, monkeypatch):
    _fake_spec(monkeypatch, "fake-main", size=100)

    def cancelled(*_a, **_k):
        raise WBError("CANCELED", "已取消")

    monkeypatch.setattr(m.http_download, "download_file", cancelled)
    with pytest.raises(WBError) as caught:
        m.download(tmp_path, "fake-main")
    # 取消不许被包装成网络错：用户主动取消不是失败。
    assert caught.value.code == "CANCELED"


def test_import_local_model_identifies_by_sha_not_by_filename(tmp_path: Path, monkeypatch):
    payload = b"real-bytes"
    sha = hashlib.sha256(payload).hexdigest()
    found = _fake_spec(monkeypatch, "fake-main", size=len(payload), sha=sha)
    source = tmp_path / "随便什么名字.gguf"
    source.write_bytes(payload)

    out = m.import_local_model(tmp_path, source)
    assert out["name"] == found.name
    assert out["sha256"] == sha
    target = m.model_file_path(tmp_path, found.name)
    assert target.read_bytes() == payload
    assert out["path"] == str(target)


def test_import_local_model_rejects_a_file_whose_sha_does_not_match(tmp_path: Path, monkeypatch):
    _fake_spec(monkeypatch, "fake-main", size=len(b"good"), sha=hashlib.sha256(b"good").hexdigest())
    source = tmp_path / "bad.gguf"
    source.write_bytes(b"evil")

    with pytest.raises(WBError) as caught:
        m.import_local_model(tmp_path, source, name="fake-main")
    assert caught.value.code == "VALIDATION"
    # 校验失败必须不落盘：留下一个「看起来下好了」的坏文件比没有更糟。
    assert not m.model_file_path(tmp_path, "fake-main").exists()


def test_import_local_model_reports_an_unrecognized_file(tmp_path: Path, monkeypatch):
    _fake_spec(monkeypatch, "fake-main", size=3, sha=hashlib.sha256(b"abc").hexdigest())
    source = tmp_path / "unknown.bin"
    source.write_bytes(b"xyz")
    with pytest.raises(WBError) as caught:
        m.import_local_model(tmp_path, source)
    assert caught.value.code == "VALIDATION"
    assert "认不出" in caught.value.message


def test_import_local_model_rejects_a_size_mismatch_before_hashing(tmp_path: Path, monkeypatch):
    _fake_spec(monkeypatch, "fake-main", size=100, sha="a" * 64)
    source = tmp_path / "short.bin"
    source.write_bytes(b"x" * 10)
    with pytest.raises(WBError) as caught:
        m.import_local_model(tmp_path, source, name="fake-main")
    assert caught.value.code == "VALIDATION"
    assert "大小" in caught.value.message


def test_removing_one_variant_keeps_a_companion_the_other_still_needs(tmp_path: Path, monkeypatch):
    """Aligner 是 1.7B 与 0.6B 共享的：只卸 1.7B 时绝不许删它。"""
    _fake_spec(monkeypatch, "fake-aligner", filename="a.bin", size=10)
    _fake_spec(monkeypatch, "fake-big", size=10, companions=("fake-aligner",))
    _fake_spec(monkeypatch, "fake-small", size=10, companions=("fake-aligner",))
    for name in ("fake-aligner", "fake-big", "fake-small"):
        _write_file(m.model_file_path(tmp_path, name), 10)

    out = m.remove(tmp_path, "fake-big")
    assert out["removed"] is True
    assert out["removed_companions"] == [], "另一个变体还在用，Aligner 不许删"
    assert m.model_file_path(tmp_path, "fake-aligner").is_file()

    # 卸掉最后一个使用者之后，伴生才该跟着走。
    out2 = m.remove(tmp_path, "fake-small")
    assert out2["removed_companions"] == ["fake-aligner"]
    assert not m.model_dir(tmp_path, "fake-aligner").exists()


def test_removing_does_not_count_an_empty_shell_as_still_using_a_companion(
    tmp_path: Path, monkeypatch
):
    """取消过一次下载会留下空壳目录。拿「目录存在」当「还在用」会永久留下 940 MB。"""
    _fake_spec(monkeypatch, "fake-aligner", filename="a.bin", size=10)
    _fake_spec(monkeypatch, "fake-big", size=10, companions=("fake-aligner",))
    _fake_spec(monkeypatch, "fake-small", size=10, companions=("fake-aligner",))
    _write_file(m.model_file_path(tmp_path, "fake-big"), 10)
    _write_file(m.model_file_path(tmp_path, "fake-aligner"), 10)
    # fake-small 只有空壳目录（下载被取消过）。
    m.model_dir(tmp_path, "fake-small").mkdir(parents=True, exist_ok=True)

    out = m.remove(tmp_path, "fake-big")
    assert out["removed_companions"] == ["fake-aligner"]


def test_remove_keeps_the_crispasr_root_directory(tmp_path: Path, monkeypatch):
    """models_root/crispasr 本身不删：它是新版固定落点。"""
    _fake_spec(monkeypatch, "fake-main", size=10)
    _write_file(m.model_file_path(tmp_path, "fake-main"), 10)
    m.remove(tmp_path, "fake-main")
    assert (tmp_path / "crispasr").is_dir(), "crispasr 根目录不许被一起收掉"
    assert not m.model_dir(tmp_path, "fake-main").exists()


def test_resolve_for_use_returns_both_the_directory_and_the_file(tmp_path: Path, monkeypatch):
    """旧调用点读 path 当目录、引擎要 file 当单文件——两个都得在。"""
    _fake_spec(monkeypatch, "fake-comp", filename="c.bin", size=10)
    _fake_spec(monkeypatch, "fake-main", size=10, companions=("fake-comp",))
    for name in ("fake-main", "fake-comp"):
        _write_file(m.model_file_path(tmp_path, name), 10)

    out = m.resolve_for_use(tmp_path, "fake-main")
    assert out["source"] == "local"
    assert Path(out["path"]).is_dir()
    assert Path(out["file"]).is_file()
    assert Path(out["companion_files"]["fake-comp"]).is_file()


def test_resolve_for_use_names_every_missing_piece(tmp_path: Path, monkeypatch):
    _fake_spec(monkeypatch, "fake-comp", filename="c.bin", size=10)
    _fake_spec(monkeypatch, "fake-main", size=10, companions=("fake-comp",))
    with pytest.raises(WBError) as caught:
        m.resolve_for_use(tmp_path, "fake-main")
    assert caught.value.code == "DEPENDENCY_MISSING"
    joined = str(caught.value.detail)
    assert "fake-main" in joined and "fake-comp" in joined


def test_verify_checksums_is_read_only_and_reports_mismatches(tmp_path: Path, monkeypatch):
    good = b"good"
    _fake_spec(monkeypatch, "fake-main", size=len(good), sha=hashlib.sha256(good).hexdigest())
    _write_file(m.model_file_path(tmp_path, "fake-main"), len(good))
    out = m.verify_checksums(tmp_path, "fake-main")
    assert out["ok"] is False and out["mismatched"] == ["w.bin"]
    # 只读：不匹配的文件不许被删（删是下载路径的语义）。
    assert m.model_file_path(tmp_path, "fake-main").is_file()

    m.model_file_path(tmp_path, "fake-main").write_bytes(good)
    assert m.verify_checksums(tmp_path, "fake-main")["ok"] is True


# ====================================================== 旧残留扫描与清理边界


def test_scan_legacy_models_reads_the_six_old_dirs_and_ignores_the_new_ones(tmp_path: Path):
    _write_file(tmp_path / "faster-whisper" / "tiny" / "model.bin", 100)
    _write_file(tmp_path / "cuda" / "cublas64_12.dll", 200)
    # 新版落点与底座目录：绝不能被当成「旧残留」。
    _write_file(tmp_path / "crispasr" / "base" / "ggml-base.bin", 300)
    _write_file(tmp_path / "runtimes" / "crispasr" / "cpu" / "crispasr.exe", 400)
    _write_file(tmp_path / "media" / "keep.mp4", 500)

    out = m.scan_legacy_models(tmp_path)
    assert out["has_legacy"] is True
    assert sorted(item["name"] for item in out["items"]) == ["cuda", "faster-whisper"]
    assert out["total_bytes"] == 300


def test_scan_legacy_models_is_empty_on_a_clean_root(tmp_path: Path):
    _write_file(tmp_path / "crispasr" / "base" / "ggml-base.bin", 300)
    out = m.scan_legacy_models(tmp_path)
    assert out["has_legacy"] is False
    assert out["total_bytes"] == 0 and out["items"] == []


def test_scan_legacy_models_refuses_to_follow_a_symlink(tmp_path: Path):
    """跟着符号链接走，会把「删一个链接」变成「删掉链接指向的真目录」。"""
    outside = tmp_path / "outside"
    _write_file(outside / "precious.bin", 1000)
    root = tmp_path / "models"
    root.mkdir()
    try:
        (root / "faster-whisper").symlink_to(outside, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("本机不允许创建目录符号链接")

    out = m.scan_legacy_models(root)
    assert out["items"] == [], "符号链接不许被当成旧残留"
    m.clean_legacy_models(root)
    assert (outside / "precious.bin").is_file(), "链接目标绝不能被删"


def test_clean_legacy_models_removes_only_the_old_dirs(tmp_path: Path):
    _write_file(tmp_path / "faster-whisper" / "tiny" / "model.bin", 100)
    _write_file(tmp_path / "qwen3-asr" / "x.onnx", 50)
    new_model = _write_file(tmp_path / "crispasr" / "base" / "ggml-base.bin", 300)
    runtime = _write_file(tmp_path / "runtimes" / "crispasr" / "cpu" / "crispasr.exe", 400)

    out = m.clean_legacy_models(tmp_path)
    assert sorted(out["removed"]) == ["faster-whisper", "qwen3-asr"]
    assert out["bytes_freed"] == 150
    assert not (tmp_path / "faster-whisper").exists()
    assert not (tmp_path / "qwen3-asr").exists()
    # 两个新落点必须原封不动。
    assert new_model.is_file(), "crispasr/ 是用户的下载成果，绝不许删"
    assert runtime.is_file(), "runtimes/ 住着推理底座，删了转录当场失效"


def test_clean_legacy_models_is_a_no_op_on_a_clean_root(tmp_path: Path):
    out = m.clean_legacy_models(tmp_path)
    assert out["removed"] == [] and out["bytes_freed"] == 0


# ============================================================== 解析器：Whisper


def _whisper_payload(tokens: list[dict], text: str, *, start: int = 0, end: int = 1000) -> dict:
    return {
        "transcription": [{"offsets": {"from": start, "to": end}, "text": text, "tokens": tokens}]
    }


def test_whisper_chinese_inherits_the_start_of_a_split_utf8_token():
    """汉字被 UTF-8 拆开时，空字节 token 的起点必须继承给那个字。

    那个汉字自己那个 token 的 from 是 320，而空壳 token 的 from 是 300（它装着
    这个字的前一两个字节）。丢掉空壳，这个字就只剩 320 起——整句字幕往后错，
    越长错得越多。这条是本文件里最值得盯的一条。
    """
    data = _whisper_payload(
        [
            {"text": "[_BEG_]", "offsets": {"from": 0, "to": 0}},
            {"text": "你", "offsets": {"from": 100, "to": 300}},
            {"text": "", "offsets": {"from": 300, "to": 320}},
            {"text": "好", "offsets": {"from": 320, "to": 560}},
            {"text": "\ufffd", "offsets": {"from": 560, "to": 580}},
            {"text": "世", "offsets": {"from": 580, "to": 820}},
        ],
        "你好世",
        end=900,
    )
    words = parser.parse_crispasr_json(data, backend="whisper")[0]["words"]
    assert [w["text"] for w in words] == ["你", "好", "世"]
    # 「好」的起点被拉回到空壳 token 的 300，而不是它自己的 320。
    assert words[1]["start_ms"] == 300
    assert words[1]["end_ms"] == 560
    # 「世」同理：560 是它前面那个空壳的起点。
    assert words[2]["start_ms"] == 560
    # 空壳 token 自己不成词——它没有可显示的字符。
    assert all(w["text"] for w in words)


def test_whisper_skips_control_tokens_entirely():
    data = _whisper_payload(
        [
            {"text": "[_BEG_]", "offsets": {"from": 0, "to": 0}},
            {"text": "<|zh|>", "offsets": {"from": 0, "to": 10}},
            {"text": "中", "offsets": {"from": 100, "to": 400}},
            {"text": "[_TT_42]", "offsets": {"from": 400, "to": 410}},
        ],
        "中",
        end=500,
    )
    words = parser.parse_crispasr_json(data, backend="whisper")[0]["words"]
    assert [w["text"] for w in words] == ["中"]
    assert words[0]["start_ms"] == 100


def test_whisper_merges_latin_subwords_without_a_leading_space():
    """industrialized 是一个词：中间没空格说明是同一个词的 BPE 后半截。"""
    data = _whisper_payload(
        [
            {"text": " we", "offsets": {"from": 0, "to": 200}},
            {"text": " ind", "offsets": {"from": 200, "to": 500}},
            {"text": "ustrial", "offsets": {"from": 500, "to": 900}},
            {"text": "ized", "offsets": {"from": 900, "to": 1200}},
            {"text": " it", "offsets": {"from": 1200, "to": 1500}},
        ],
        "we industrialized it",
        end=1600,
    )
    words = parser.parse_crispasr_json(data, backend="whisper")[0]["words"]
    assert [w["text"] for w in words] == [" we", " industrialized", " it"]
    assert words[1]["start_ms"] == 200 and words[1]["end_ms"] == 1200


def test_whisper_japanese_keeps_every_kana_and_kanji_character():
    data = _whisper_payload(
        [
            {"text": "日", "offsets": {"from": 0, "to": 200}},
            {"text": "本", "offsets": {"from": 200, "to": 400}},
            {"text": "語", "offsets": {"from": 400, "to": 700}},
            {"text": "で", "offsets": {"from": 700, "to": 900}},
            {"text": "す", "offsets": {"from": 900, "to": 1100}},
        ],
        "日本語です",
        end=1200,
    )
    words = parser.parse_crispasr_json(data, backend="whisper")[0]["words"]
    assert [w["text"] for w in words] == ["日", "本", "語", "で", "す"]
    assert [w["start_ms"] for w in words] == [0, 200, 400, 700, 900]


def test_whisper_glues_a_trailing_punctuation_onto_the_previous_character():
    """闭标点紧跟 CJK 时粘到前一个词，否则会多出一个零时长的碎片词。"""
    data = _whisper_payload(
        [
            {"text": "好", "offsets": {"from": 0, "to": 300}},
            {"text": "，", "offsets": {"from": 300, "to": 360}},
            {"text": "对", "offsets": {"from": 360, "to": 700}},
            {"text": "。", "offsets": {"from": 700, "to": 760}},
        ],
        "好，对。",
        end=800,
    )
    words = parser.parse_crispasr_json(data, backend="whisper")[0]["words"]
    assert [w["text"] for w in words] == ["好，", "对。"]
    assert words[0]["end_ms"] == 360


def test_whisper_falls_back_to_words_when_there_are_no_tokens():
    """没有 tokens[]（没开 -dtw）时退回 words[]，而不是丢光时间轴。"""
    data = {
        "transcription": [
            {
                "offsets": {"from": 0, "to": 900},
                "text": "hello world",
                "words": [
                    {"text": " hello", "offsets": {"from": 0, "to": 400}},
                    {"text": " world", "offsets": {"from": 400, "to": 900}},
                ],
            }
        ]
    }
    words = parser.parse_crispasr_json(data, backend="whisper")[0]["words"]
    assert [w["text"] for w in words] == [" hello", " world"]


# ======================================================= 解析器：Qwen3 / 通用


def test_qwen3_adds_a_leading_space_between_latin_words():
    """Qwen3 的 Aligner 常给不带前导空格的拉丁词，不补会拼成 helloworld。"""
    data = {
        "segments": [
            {
                "offsets": {"from": 0, "to": 900},
                "text": "hello world",
                "words": [
                    {"text": "hello", "offsets": {"from": 0, "to": 400}},
                    {"text": "world", "offsets": {"from": 400, "to": 900}},
                ],
            }
        ]
    }
    words = parser.parse_crispasr_json(data, backend="qwen3-asr")[0]["words"]
    assert [w["text"] for w in words] == ["hello", " world"]


def test_qwen3_never_inserts_a_space_between_cjk_words():
    data = {
        "segments": [
            {
                "offsets": {"from": 0, "to": 600},
                "text": "中文",
                "words": [
                    {"text": "中", "offsets": {"from": 0, "to": 300}},
                    {"text": "文", "offsets": {"from": 300, "to": 600}},
                ],
            }
        ]
    }
    words = parser.parse_crispasr_json(data, backend="qwen3-asr")[0]["words"]
    assert [w["text"] for w in words] == ["中", "文"]


def test_qwen3_interpolates_missing_words_and_flags_them_unaligned():
    """没有对齐器时按字符数插值，并挂 unaligned_words 让 qc 标黄。"""
    data = {"segments": [{"offsets": {"from": 0, "to": 900}, "text": "中文测试", "words": []}]}
    seg = parser.parse_crispasr_json(data, backend="qwen3-asr")[0]
    words = seg["words"]
    assert [w["text"] for w in words] == ["中", "文", "测", "试"]
    assert [w["start_ms"] for w in words] == [0, 225, 450, 675]
    assert words[-1]["end_ms"] == 900
    for word in words:
        assert word["qa_flags"] == ["unaligned_words"]

    issues = subtitles.qc([seg])
    assert [i["kind"] for i in issues] == ["unaligned_words"]
    assert issues[0]["level"] == "warn"


def test_word_timestamps_off_produces_no_words_at_all():
    data = {
        "segments": [
            {
                "offsets": {"from": 0, "to": 900},
                "text": "中文",
                "words": [{"text": "中", "offsets": {"from": 0, "to": 300}}],
            }
        ]
    }
    seg = parser.parse_crispasr_json(data, backend="qwen3-asr", word_timestamps=False)[0]
    assert seg["words"] == []


# ==================================================== 解析器：单调与 qc 零 error


def test_segments_and_words_are_monotonic_with_zero_overlap_and_zero_negative():
    """乱序 + 重叠 + 零时长的输入必须被钳成「单调、无重叠、无负时长」。"""
    data = {
        "segments": [
            {
                "offsets": {"from": 0, "to": 1000},
                "text": "一",
                "words": [
                    {"text": " a", "offsets": {"from": 500, "to": 300}},
                    {"text": " b", "offsets": {"from": 200, "to": 200}},
                ],
            },
            {
                "offsets": {"from": 500, "to": 500},
                "text": "二",
                "words": [{"text": " c", "offsets": {"from": 400, "to": 400}}],
            },
        ]
    }
    segments = parser.parse_crispasr_json(data, backend="qwen3-asr")
    cursor = 0
    for seg in segments:
        assert seg["end_ms"] > seg["start_ms"], seg
        assert seg["start_ms"] >= cursor, seg
        cursor = seg["end_ms"]
        word_cursor = seg["start_ms"]
        for word in seg["words"]:
            assert word["end_ms"] >= word["start_ms"], word
            assert word["start_ms"] >= word_cursor, word
            word_cursor = word["end_ms"]

    kinds = {i["kind"] for i in subtitles.qc(segments)}
    assert "negative" not in kinds, "零/负时长必须被钳掉"
    assert "overlap" not in kinds, "重叠必须被钳掉"


def test_a_realistic_mixed_segment_passes_qc_with_zero_errors():
    """中英混排的一份完整样本：qc 的 error 级必须为零。"""
    data = {
        "transcription": [
            {
                "offsets": {"from": 0, "to": 2400},
                "text": "我们用 GGUF 格式",
                "tokens": [
                    {"text": "我们", "offsets": {"from": 0, "to": 400}},
                    {"text": "", "offsets": {"from": 400, "to": 420}},
                    {"text": "用", "offsets": {"from": 420, "to": 600}},
                    {"text": " GG", "offsets": {"from": 600, "to": 800}},
                    {"text": "UF", "offsets": {"from": 800, "to": 1000}},
                    {"text": "格", "offsets": {"from": 1000, "to": 1400}},
                    {"text": "式", "offsets": {"from": 1400, "to": 1800}},
                ],
            }
        ]
    }
    segments = parser.parse_crispasr_json(data, backend="whisper")
    issues = subtitles.qc(segments)
    assert [i for i in issues if i["level"] == "error"] == []
    texts = [w["text"] for w in segments[0]["words"]]
    assert "GGUF" in "".join(texts).replace(" ", "")


# ============================================================ 解析器：进度与 LID


def test_progress_lines_are_recognized_by_stage():
    assert parser.parse_progress_line("") is None
    assert parser.parse_progress_line("something unrelated") is None

    load = parser.parse_progress_line("loading model from ggml-base.bin")
    assert load is not None and load["stage"] == "加载模型"
    assert 0.0 < load["progress"] < 1.0

    vulkan = parser.parse_progress_line("ggml_vulkan: found 1 Vulkan devices")
    assert vulkan is not None and vulkan["stage"] == "显卡加速预热"
    # 首次预热的提示只挂在这一条上——别的阶段不该冒出这句话。
    assert vulkan["warmup_hint"] == parser.WARMUP_HINT
    assert parser.parse_progress_line("loading model")["warmup_hint"] == ""

    vad = parser.parse_progress_line("silero vad: 12 speech segments")
    assert vad is not None and vad["stage"] == "检测人声段"

    # 回归：Qwen3 加载与每片结束打印的 output_dim / via model output 绝不能误触发「生成字幕 92.9%」
    assert (
        parser.parse_progress_line(
            "crisp_audio: loaded dialect=qwen_omni d_model=1024 output_dim=2048 n_mels=128"
        )
        is None
    )
    assert (
        parser.parse_progress_line("crispasr[qwen3]: detected 'zh' (p=1.000) via model output")
        is None
    )

    # -pp 原生逐片进度解析（单调推进 0.25 -> 0.94）
    s0 = parser.parse_progress_line("crispasr: processing 3 slice(s)")
    s1 = parser.parse_progress_line("crispasr: progress =  33% (1/3 slices)")
    s2 = parser.parse_progress_line("crispasr: progress =  66% (2/3 slices)")
    s3 = parser.parse_progress_line("crispasr: progress = 100% (3/3 slices)")
    done = parser.parse_progress_line("crispasr: transcribed 45.0s audio in 12.6s (3.6x realtime)")
    assert s0 is not None and s0["stage"] == "语音识别与对齐 (0/3)" and s0["exact"] is True
    assert s1 is not None and s1["stage"] == "语音识别与对齐 (1/3)" and s1["exact"] is True
    assert s2 is not None and s2["stage"] == "语音识别与对齐 (2/3)"
    assert s3 is not None and s3["stage"] == "语音识别与对齐 (3/3)"
    assert done is not None and done["stage"] == "生成字幕"
    assert s0["progress"] < s1["progress"] < s2["progress"] < s3["progress"] < done["progress"]


def test_crispasr_command_enables_print_progress_and_engine_progress_is_monotonic(
    tmp_path: Path, monkeypatch
):
    """命令行恒带 -pp；Qwen3 首片初始化对齐器时重复打印 Vulkan0 绝不把进度倒拽回 15%。"""
    args = engine_mod.build_crispasr_command(_spec(), _rt_info(), out_prefix="/tmp/o")
    assert "-pp" in args

    _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan", "cpu"))
    stderr_stream = (
        "\n".join(
            [
                "ggml_vulkan: Found 1 Vulkan devices:",
                "whisper_vad_init_with_params: model type: silero-16k",
                "crispasr: processing 3 slice(s)",
                "crisp_audio: loaded dialect=qwen_omni output_dim=2048",
                "crispasr[qwen3]: detected 'zh' (p=1.000) via model output",
                "crispasr_init_gpu_backend: using preferred GPU backend: Vulkan0",
                "crispasr: progress =  33% (1/3 slices)",
                "crispasr[qwen3]: detected 'zh' (p=1.000) via model output",
                "crispasr: progress =  66% (2/3 slices)",
                "crispasr: progress = 100% (3/3 slices)",
                "crispasr: transcribed 45.0s audio in 10.0s (4.5x realtime)",
            ]
        )
        + "\n"
    )
    _install_fake_popen(monkeypatch, [_FakeProc(0, stderr_stream)])
    runtime = _Runtime()
    engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), runtime)
    values = [p for p, _stage in runtime.progresses]
    stages = [stage for _p, stage in runtime.progresses]
    assert values == sorted(values), f"进度出现倒退：{runtime.progresses}"
    assert "语音识别与对齐 (1/3)" in stages
    assert "语音识别与对齐 (2/3)" in stages
    assert "语音识别与对齐 (3/3)" in stages
    # 绝不能在第 1 片之前就冒出「生成字幕」
    assert stages.index("生成字幕") > stages.index("语音识别与对齐 (3/3)")
    # Qwen3 自动语种检测 stderr 也能被 extract_language 正确提取
    lang, prob = parser.extract_language(
        {"crispasr": {"language": "auto"}},
        "crispasr[qwen3]: detected 'zh' (p=1.000) via model output\n",
        fallback="auto",
    )
    assert lang == "zh" and prob == pytest.approx(1.0)


def _zh_bgm_stderr() -> str:
    """实测 zh_bgm.wav 的形状：16 票 la(0.26-0.68) 混着 4 票 zh(0.96-0.997)。"""
    lines = []
    for index in range(16):
        conf = 0.26 + (0.68 - 0.26) * index / 15.0
        lines.append(f"crispasr[lid]: detected 'la' (p={conf:.3f})")
    for conf in (0.960, 0.981, 0.992, 0.997):
        lines.append(f"crispasr[lid]: detected 'zh' (p={conf:.3f})")
    return "\n".join(lines)


def test_lid_noise_windows_below_the_confidence_floor_are_dropped():
    """置信度地板是这条规则的出处：不滤的话票数被 16 票噪声压成多数票 la。"""
    stderr = _zh_bgm_stderr()
    kept = parser.parse_lid_stderr(stderr)
    assert [item["language"] for item in kept] == ["zh"] * 4
    assert all(item["confidence"] >= 0.75 for item in kept)

    # 对照物：不过滤时噪声票有 16 票，单纯按票数多数会判成老挝语。
    unfiltered = parser.parse_lid_stderr(stderr, min_confidence=0.0)
    assert len(unfiltered) == 20
    assert sum(1 for item in unfiltered if item["language"] == "la") == 16
    assert lid_mod._majority([item["language"] for item in unfiltered]) == "la"


def test_lid_parser_ignores_lines_that_are_not_lid_results():
    stderr = "\n".join(
        [
            "crispasr: loading model",
            "crispasr[lid]: detected 'en' (p=0.91)",
            "some other line mentioning detected",
            "crispasr[lid]: detected 'de' (p=0.5)",
        ]
    )
    kept = parser.parse_lid_stderr(stderr)
    assert [(i["language"], i["confidence"]) for i in kept] == [("en", 0.91)]


# ============================================================ 命令组装（红线）


def _rt_info(**overrides):
    base = {
        "executable": "/rt/crispasr.exe",
        "variant": "cpu",
        "gpu_devices": [],
        "ok": True,
    }
    base.update(overrides)
    return base


def _touch(path: Path) -> str:
    """建一个真文件并返回绝对路径。

    **必须是真的。** ``_companion_file`` 会 ``Path(got).is_file()``——传一个盘上不存在的
    路径等于没传，伴生会被静默丢掉，于是这些用例就变成在测「什么都没配」。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"w")
    return str(path)


def _spec(**overrides):
    base = {
        "engine": "whisper",
        "model": "base",
        "model_file": "/models/crispasr/base/ggml-base.bin",
        "audio": "/tmp/audio.wav",
        "models_root": "/models",
        "threads": 4,
        "language": "auto",
        "device": "auto",
        "vad": True,
        "word_timestamps": True,
        "hotwords": [],
        "companion_files": {},
    }
    base.update(overrides)
    return base


def test_the_command_always_carries_the_red_line_flags():
    """每一条红线都在命令行上：绝对路径、-ojf、--lid-backend off、不传 --auto-download。"""
    args = engine_mod.build_crispasr_command(_spec(), _rt_info(), out_prefix="/tmp/out")
    assert args[0] == "/rt/crispasr.exe"
    assert args[args.index("-m") + 1] == "/models/crispasr/base/ggml-base.bin"
    assert args[args.index("-f") + 1] == "/tmp/audio.wav"
    assert args[args.index("-of") + 1] == "/tmp/out"
    assert args[args.index("-t") + 1] == "4"
    assert "-ojf" in args
    assert args[args.index("--lid-backend") + 1] == "off"
    assert "--auto-download" not in args
    assert "--hotwords" not in args


def test_the_lid_backend_is_off_for_every_family(tmp_path: Path):
    """三族都恒定关掉内置 LID：语种识别是单独一次显式调用，混进来就是每次都多跑一遍。"""
    companions = {
        "silero-vad": _touch(tmp_path / "v" / "silero.bin"),
        "qwen3-forced-aligner-0.6b": _touch(tmp_path / "v" / "aligner.gguf"),
    }
    for engine in ("whisper", "parakeet", "qwen3-asr"):
        args = engine_mod.build_crispasr_command(
            _spec(engine=engine, model="base", companion_files=companions),
            _rt_info(),
            out_prefix="/tmp/o",
        )
        assert args[args.index("--lid-backend") + 1] == "off", engine


def test_a_cpu_variant_gets_the_cpu_backend_and_no_gpu_flag():
    args = engine_mod.build_crispasr_command(_spec(), _rt_info(variant="cpu"), out_prefix="/tmp/o")
    assert args[args.index("--gpu-backend") + 1] == "cpu"
    assert "-ng" in args
    assert "-dev" not in args


def test_the_vulkan_variant_prefers_the_discrete_gpu_over_the_igpu():
    """一台笔记本同时有独显与核显时必须选独显：核显跑 GGUF 慢一个数量级。"""
    devices = [
        {"kind": "igpu", "device_index": 1},
        {"kind": "gpu", "device_index": 0},
    ]
    args = engine_mod.build_crispasr_command(
        _spec(), _rt_info(variant="vulkan", gpu_devices=devices), out_prefix="/tmp/o"
    )
    assert args[args.index("--gpu-backend") + 1] == "vulkan"
    assert args[args.index("-dev") + 1] == "0"


def test_requesting_cpu_explicitly_overrides_an_installed_vulkan():
    devices = [{"kind": "gpu", "device_index": 0}]
    args = engine_mod.build_crispasr_command(
        _spec(device="cpu"),
        _rt_info(variant="vulkan", gpu_devices=devices),
        out_prefix="/tmp/o",
    )
    assert args[args.index("--gpu-backend") + 1] == "cpu"
    assert "-dev" not in args


def test_vulkan_without_any_enumerated_device_is_a_clear_dependency_error():
    with pytest.raises(WBError) as caught:
        engine_mod.build_crispasr_command(
            _spec(), _rt_info(variant="vulkan", gpu_devices=[]), out_prefix="/tmp/o"
        )
    assert caught.value.code == "DEPENDENCY_MISSING"
    assert "显卡" in caught.value.message


def test_whisper_gets_the_dtw_flag_matching_the_model():
    turbo = engine_mod.build_crispasr_command(
        _spec(model="large-v3-turbo"), _rt_info(), out_prefix="/tmp/o"
    )
    assert turbo[turbo.index("-dtw") + 1] == "large.v3.turbo"
    base = engine_mod.build_crispasr_command(_spec(model="base"), _rt_info(), out_prefix="/tmp/o")
    assert base[base.index("-dtw") + 1] == "base"


def test_whisper_has_no_dtw_flag_when_word_timestamps_are_off():
    args = engine_mod.build_crispasr_command(
        _spec(word_timestamps=False), _rt_info(), out_prefix="/tmp/o"
    )
    assert "-dtw" not in args


def test_whisper_hotwords_go_through_prompt_and_are_cut_to_200_chars():
    many = [f"术语{index}" for index in range(40)]
    args = engine_mod.build_crispasr_command(_spec(hotwords=many), _rt_info(), out_prefix="/tmp/o")
    prompt = args[args.index("--prompt") + 1]
    assert len(prompt) <= engine_mod.WHISPER_MAX_CHARS
    assert "--context" not in args
    # 截断落在条边界上：不许出现半个术语。
    assert prompt.split(", ")[-1] in many


def test_parakeet_never_gets_hotwords_or_context():
    """实测 Parakeet 不消费热词：传了也不会生效，界面上却像个能用的开关。"""
    args = engine_mod.build_crispasr_command(
        _spec(engine="parakeet", model="parakeet-tdt-0.6b-v3", hotwords=["机器翻译", "ASR"]),
        _rt_info(),
        out_prefix="/tmp/o",
    )
    assert "--hotwords" not in args
    assert "--context" not in args
    assert "--prompt" not in args


def test_parakeet_still_gets_silero_vad_when_present(tmp_path: Path):
    silero = _touch(tmp_path / "v" / "ggml-silero-v5.1.2.bin")
    args = engine_mod.build_crispasr_command(
        _spec(
            engine="parakeet",
            model="parakeet-tdt-0.6b-v3",
            companion_files={"silero-vad": silero},
        ),
        _rt_info(),
        out_prefix="/tmp/o",
    )
    assert args[args.index("-vm") + 1] == silero
    assert "--vad" in args


def test_qwen3_forces_silero_vad_and_fails_loudly_without_it(tmp_path: Path):
    """Qwen3 缺 Silero 时必须报错：实测没有它时 255s 纯 BGM 会复读热词 9 遍。"""
    with pytest.raises(WBError) as caught:
        engine_mod.build_crispasr_command(
            _spec(
                engine="qwen3-asr",
                model="qwen3-asr-1.7b",
                models_root=str(tmp_path / "empty"),
            ),
            _rt_info(),
            out_prefix="/tmp/o",
        )
    assert caught.value.code == "DEPENDENCY_MISSING"
    assert "silero-vad" in caught.value.message


def test_qwen3_requires_the_aligner_when_word_timestamps_are_on(tmp_path: Path):
    """VAD 在、Aligner 不在时必须报错：没有 Aligner 就没有词级时间轴。"""
    with pytest.raises(WBError) as caught:
        engine_mod.build_crispasr_command(
            _spec(
                engine="qwen3-asr",
                model="qwen3-asr-1.7b",
                companion_files={"silero-vad": _touch(tmp_path / "v" / "silero.bin")},
            ),
            _rt_info(),
            out_prefix="/tmp/o",
        )
    assert caught.value.code == "DEPENDENCY_MISSING"
    assert "qwen3-forced-aligner-0.6b" in caught.value.message


def test_qwen3_accepts_no_aligner_when_word_timestamps_are_off(tmp_path: Path):
    silero = _touch(tmp_path / "v" / "silero.bin")
    args = engine_mod.build_crispasr_command(
        _spec(
            engine="qwen3-asr",
            model="qwen3-asr-1.7b",
            word_timestamps=False,
            companion_files={"silero-vad": silero},
        ),
        _rt_info(),
        out_prefix="/tmp/o",
    )
    assert "-am" not in args
    assert args[args.index("-vm") + 1] == silero


def test_qwen3_hotwords_go_through_context_and_are_hard_cut_to_20_items(tmp_path: Path):
    many = [f"词{index}" for index in range(40)]
    args = engine_mod.build_crispasr_command(
        _spec(
            engine="qwen3-asr",
            model="qwen3-asr-1.7b",
            hotwords=many,
            companion_files={
                "silero-vad": _touch(tmp_path / "v" / "silero.bin"),
                "qwen3-forced-aligner-0.6b": _touch(tmp_path / "v" / "aligner.gguf"),
            },
        ),
        _rt_info(),
        out_prefix="/tmp/o",
    )
    context = args[args.index("--context") + 1]
    items = context.split(",")
    assert len(items) <= engine_mod.QWEN3_MAX_ITEMS
    assert len(context) <= engine_mod.QWEN3_MAX_CHARS
    # 绝不走 --hotwords：那条路会吐英文引导句。
    assert "--hotwords" not in args


def test_qwen3_context_respects_the_char_cap_before_the_item_cap():
    long_items = ["很长的热词条目" * 5 for _ in range(10)]
    context = engine_mod._qwen3_context(long_items)
    assert len(context) <= engine_mod.QWEN3_MAX_CHARS
    assert len(context.split(",")) <= engine_mod.QWEN3_MAX_ITEMS


def test_an_explicit_language_is_passed_through():
    args = engine_mod.build_crispasr_command(_spec(language="zh"), _rt_info(), out_prefix="/tmp/o")
    assert args[args.index("-l") + 1] == "zh"


def test_auto_language_is_not_passed_as_a_literal():
    """-l auto 会让二进制去找一个叫 auto 的语种。不传才是「自动」。"""
    args = engine_mod.build_crispasr_command(
        _spec(language="auto"), _rt_info(), out_prefix="/tmp/o"
    )
    assert "-l" not in args


# ============================================================ 执行器：熔断与降级


class _FakeProc:
    """替身子进程：按预设的退出码与 stderr 播放一次。"""

    def __init__(
        self,
        rc: int = 0,
        stderr: str = "",
        *,
        json_payload: dict | None = None,
        write_json: bool = True,
    ):
        self.returncode = rc
        self._write_json = write_json
        self._stderr = stderr
        self._payload = (
            json_payload
            if json_payload is not None
            else {
                "transcription": [
                    {
                        "offsets": {"from": 0, "to": 900},
                        "text": "你好",
                        "tokens": [
                            {"text": "你", "offsets": {"from": 0, "to": 400}},
                            {"text": "好", "offsets": {"from": 400, "to": 900}},
                        ],
                    }
                ]
            }
        )
        self.pid = 4242
        self._lines = stderr.splitlines(keepends=True)
        self._index = 0
        self._rc = rc
        self.stdout = None

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    @property
    def stderr(self):
        return self

    def __iter__(self):
        return self

    def __next__(self):
        if self._index >= len(self._lines):
            raise StopIteration
        line = self._lines[self._index]
        self._index += 1
        return line

    def poll(self):
        return self._rc

    def wait(self):
        return self._rc


def _install_fake_popen(monkeypatch, procs):
    """把 Popen 换成按顺序吐替身的桩，并记账每次的 argv。"""
    calls: list[list[str]] = []
    queue = list(procs)

    def fake_popen(args, **kwargs):
        calls.append(list(args))
        proc = queue.pop(0) if queue else _FakeProc(0)
        # 让引擎能读到 JSON：按 -of 前缀落一份。
        prefix = args[args.index("-of") + 1] if "-of" in args else ""
        if prefix and proc.returncode == 0 and proc._write_json:
            Path(prefix + ".json").parent.mkdir(parents=True, exist_ok=True)
            Path(prefix + ".json").write_text(
                json.dumps(proc._payload, ensure_ascii=False), encoding="utf-8"
            )
        assert kwargs.get("stdin") is subprocess.DEVNULL, "stdin 必须被 DEVNULL 掉"
        return proc

    monkeypatch.setattr(engine_mod.subprocess, "Popen", fake_popen)
    return calls


def _patch_runtime(monkeypatch, tmp_path, *, variant="cpu", installed=("cpu",)):
    """把底座判定换成一个可控的替身，并让 executable_path 指向 tmp。"""
    exe = tmp_path / "rt" / variant / "crispasr.exe"
    exe.parent.mkdir(parents=True, exist_ok=True)
    exe.write_bytes(b"")
    state: dict = {"unhealthy": [], "warmup_done": 0}

    monkeypatch.setattr(
        engine_mod.rt,
        "resolve_active_runtime",
        lambda _root, requested_device="auto": {
            "ok": True,
            "variant": variant,
            "executable": str(exe),
            "gpu_devices": [{"kind": "gpu", "device_index": 0}] if variant == "vulkan" else [],
            "needs_warmup_hint": variant == "vulkan",
            "reason": "",
        },
    )
    monkeypatch.setattr(
        engine_mod.rt, "is_variant_installed", lambda _root, name: name in installed
    )
    monkeypatch.setattr(
        engine_mod.rt,
        "executable_path",
        lambda _root, name: tmp_path / "rt" / name / "crispasr.exe",
    )
    monkeypatch.setattr(
        engine_mod.rt,
        "mark_vulkan_unhealthy",
        lambda _root, reason: state["unhealthy"].append(reason),
    )
    monkeypatch.setattr(
        engine_mod.rt,
        "mark_vulkan_warmup_done",
        lambda _root: state.__setitem__("warmup_done", state["warmup_done"] + 1),
    )
    return state


def _engine_spec(tmp_path, **overrides):
    model = tmp_path / "models" / "crispasr" / "base" / "ggml-base.bin"
    model.parent.mkdir(parents=True, exist_ok=True)
    model.write_bytes(b"w")
    base = {
        "engine": "whisper",
        "model": "base",
        "model_file": str(model),
        "audio": str(tmp_path / "audio.wav"),
        "models_root": str(tmp_path / "models"),
        "device": "auto",
        "language": "auto",
        "vad": False,
        "word_timestamps": True,
        "hotwords": [],
        "duration_ms": 1000,
        "companion_files": {},
    }
    base.update(overrides)
    return base


class _Runtime:
    """EngineRuntime 的最小替身：只记账，不发射任何东西。"""

    cpu_limit = staticmethod(lambda: 4)
    load_audio = None
    apply_native_thread_env = None
    register_cuda_dirs = None
    pick_device = None

    def __init__(self):
        self.logs: list[str] = []
        self.progresses: list[tuple[float, str]] = []

    def log(self, message: str) -> None:
        self.logs.append(str(message))

    def progress(self, value: float, stage: str = "", text: str = "") -> None:
        self.progresses.append((float(value), str(stage)))


def test_a_successful_vulkan_run_marks_the_warmup_done(tmp_path: Path, monkeypatch):
    """「首次预热提示」只该在真的跑过之后消失，不许凭「装了 vulkan」推断。"""
    state = _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan", "cpu"))
    _install_fake_popen(monkeypatch, [_FakeProc(0, "ggml_vulkan: found 1 devices\n")])
    out = engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert state["warmup_done"] == 1
    assert state["unhealthy"] == []
    assert out["device"] == "vulkan"
    assert out["segments"][0]["words"][0]["text"] == "你"


def test_a_vulkan_crash_trips_the_fuse_and_retries_on_cpu(tmp_path: Path, monkeypatch):
    """运行期 Vulkan 崩溃：先熔断，再当场切 CPU 重试一次，用户仍拿到字幕。"""
    state = _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan", "cpu"))
    calls = _install_fake_popen(
        monkeypatch,
        [_FakeProc(-1073741819, "ggml_vulkan: device lost\n"), _FakeProc(0, "")],
    )
    runtime = _Runtime()
    out = engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), runtime)

    assert len(state["unhealthy"]) == 1, "崩溃必须置熔断"
    assert "device lost" in state["unhealthy"][0]
    assert len(calls) == 2, "必须重试一次"
    assert calls[0][calls[0].index("--gpu-backend") + 1] == "vulkan"
    assert calls[1][calls[1].index("--gpu-backend") + 1] == "cpu"
    assert out["device"] == "cpu"
    assert out["segments"], "降级后仍然要产出字幕"
    # 熔断之后不许再写 warmup_done：那次 Vulkan 根本没跑成。
    assert state["warmup_done"] == 0
    assert any("切换到" in line for line in runtime.logs)


def test_a_vulkan_crash_without_a_cpu_base_gives_an_actionable_error(tmp_path: Path, monkeypatch):
    _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan",))
    _install_fake_popen(monkeypatch, [_FakeProc(-1, "vulkan boom\n")])
    with pytest.raises(WBError) as caught:
        engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert caught.value.code == "PROCESS_FAILED"
    assert "CPU 底座" in caught.value.message
    assert "安装" in str(caught.value.detail)


def test_the_illegal_instruction_exit_code_switches_to_the_legacy_cpu(tmp_path: Path, monkeypatch):
    """0xC000001D 不是崩溃，是「这个二进制跑不了这台机器」。"""
    _patch_runtime(monkeypatch, tmp_path, variant="cpu", installed=("cpu", "cpu-legacy"))
    calls = _install_fake_popen(
        monkeypatch,
        [_FakeProc(-1073741795, "illegal instruction\n"), _FakeProc(0, "")],
    )
    out = engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert len(calls) == 2
    assert "cpu-legacy" in calls[1][0]
    assert out["segments"]


def test_the_illegal_instruction_without_a_legacy_base_explains_the_fix(
    tmp_path: Path, monkeypatch
):
    _patch_runtime(monkeypatch, tmp_path, variant="cpu", installed=("cpu",))
    _install_fake_popen(monkeypatch, [_FakeProc(3221225477, "illegal instruction\n")])
    with pytest.raises(WBError) as caught:
        engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert caught.value.code == "PROCESS_FAILED"
    assert "AVX2" in caught.value.message


def test_a_missing_runtime_is_a_dependency_error_not_a_crash(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(
        engine_mod.rt,
        "resolve_active_runtime",
        lambda _root, requested_device="auto": {
            "ok": False,
            "variant": "none",
            "executable": "",
            "reason": "尚未安装 CrispASR 推理底座",
        },
    )
    with pytest.raises(WBError) as caught:
        engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert caught.value.code == "DEPENDENCY_MISSING"
    assert "底座" in caught.value.message


def test_a_nonzero_exit_without_any_recovery_reports_the_tail(tmp_path: Path, monkeypatch):
    _patch_runtime(monkeypatch, tmp_path, variant="cpu", installed=("cpu",))
    _install_fake_popen(monkeypatch, [_FakeProc(3, "boom one\nboom two\n")])
    with pytest.raises(WBError) as caught:
        engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert caught.value.code == "PROCESS_FAILED"
    assert "boom two" in str(caught.value.detail), "最后几行 stderr 必须进报错"


def test_the_engine_registers_all_three_families_and_the_legacy_alias():
    from video_workbench.workers.asr_engines import get_engine, list_engines

    names = list_engines()
    for name in ("whisper", "parakeet", "qwen3-asr", "faster-whisper"):
        assert name in names, name
    # 旧别名必须跑新引擎：指向旧类会让「改了配置反而退回旧实现」。
    assert get_engine("faster-whisper").family == "whisper"
    assert get_engine("whisper").family == "whisper"
    assert get_engine("parakeet").family == "parakeet"
    assert get_engine("qwen3-asr").family == "qwen3-asr"


# ============================================================ 原生 LID（重写）


def test_lid_module_has_no_heavy_top_level_imports():
    """LID 只是路由的可选输入，它 import 失败不该让整条转录链起不来。"""
    source = Path(lid_mod.__file__).read_text(encoding="utf-8")
    body = source.split('"""', 2)[-1] if source.startswith('"""') else source
    for banned in ("import numpy", "import onnxruntime", "import sherpa_onnx", "import tokenizers"):
        assert banned not in body, f"lid.py 顶层不许出现 {banned}"


def test_lid_prefers_an_already_downloaded_base(tmp_path: Path, monkeypatch):
    """有 base 就复用它，等于 0 额外下载——这是 resolve_lid_model 的理由。"""
    seen: list[str] = []

    def is_downloaded(_root, name):
        seen.append(name)
        return name == "base"

    monkeypatch.setattr(lid_mod.models_mod, "is_downloaded", is_downloaded)
    monkeypatch.setattr(
        lid_mod.models_mod, "model_file_path", lambda _root, name: tmp_path / f"{name}.bin"
    )
    (tmp_path / "base.bin").write_bytes(b"w")

    assert lid_mod.resolve_lid_model(tmp_path) == str(tmp_path / "base.bin")
    assert seen[0] == "base", "必须先试 base，不该先去碰 lid-whisper-tiny"


def test_lid_falls_back_to_the_tiny_component_when_base_is_absent(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(
        lid_mod.models_mod, "is_downloaded", lambda _root, name: name == "lid-whisper-tiny"
    )
    monkeypatch.setattr(
        lid_mod.models_mod, "model_file_path", lambda _root, name: tmp_path / f"{name}.bin"
    )
    (tmp_path / "lid-whisper-tiny.bin").write_bytes(b"w")
    assert lid_mod.resolve_lid_model(tmp_path) == str(tmp_path / "lid-whisper-tiny.bin")


def test_lid_returns_empty_when_nothing_is_downloaded(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(lid_mod.models_mod, "is_downloaded", lambda _root, _name: False)
    assert lid_mod.resolve_lid_model(tmp_path) == ""


def test_lid_degrades_quietly_when_the_audio_is_missing(tmp_path: Path):
    out = lid_mod.detect_language(tmp_path / "nope.wav", models_root=tmp_path)
    assert out["language"] == "" and out["reason"] == "audio_missing"


def test_lid_degrades_quietly_when_the_runtime_is_missing(tmp_path: Path, monkeypatch):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"RIFF")
    monkeypatch.setattr(lid_mod.rt, "resolve_active_runtime", lambda *_a, **_k: {"ok": False})
    out = lid_mod.detect_language(audio, models_root=tmp_path)
    assert out["language"] == "" and out["reason"] == "runtime_missing"


def test_lid_degrades_quietly_when_the_model_is_missing(tmp_path: Path, monkeypatch):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"RIFF")
    monkeypatch.setattr(
        lid_mod.rt,
        "resolve_active_runtime",
        lambda *_a, **_k: {"ok": True, "executable": str(tmp_path / "crispasr.exe")},
    )
    monkeypatch.setattr(lid_mod, "resolve_lid_model", lambda _root: "")
    out = lid_mod.detect_language(audio, models_root=tmp_path)
    assert out["language"] == "" and out["reason"] == "model_missing"


def _patch_lid_run(monkeypatch, tmp_path, *, stderr: str = "", rc: int = 0, raises=None):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"RIFF")
    monkeypatch.setattr(
        lid_mod.rt,
        "resolve_active_runtime",
        lambda *_a, **_k: {"ok": True, "executable": str(tmp_path / "crispasr.exe")},
    )
    monkeypatch.setattr(lid_mod, "resolve_lid_model", lambda _root: str(tmp_path / "base.bin"))
    calls: list[list[str]] = []

    def fake_run(args, **kwargs):
        calls.append(list(args))
        if raises is not None:
            raise raises
        assert kwargs.get("stdin") is subprocess.DEVNULL
        assert kwargs.get("timeout") in (30.0, 5.0)

        class _Done:
            returncode = rc
            stdout = ""

        done = _Done()
        done.stderr = stderr
        return done

    monkeypatch.setattr(lid_mod.subprocess, "run", fake_run)
    return audio, calls


def test_lid_judges_zh_correctly_after_dropping_the_noise_windows(tmp_path: Path, monkeypatch):
    audio, calls = _patch_lid_run(monkeypatch, tmp_path, stderr=_zh_bgm_stderr())

    logs: list[str] = []
    out = lid_mod.detect_language(audio, models_root=tmp_path, log=logs.append)
    assert out["language"] == "zh"
    assert out["windows"] == 20
    assert out["skipped"] == 16
    assert [v["language"] for v in out["votes"]] == ["zh"] * 4
    assert out["reason"] == ""

    argv = calls[0]
    assert argv[argv.index("--backend") + 1] == "whisper"
    assert argv[argv.index("-m") + 1] == str(tmp_path / "base.bin")
    assert argv[argv.index("--lid-model") + 1] == str(tmp_path / "base.bin")
    assert "--lid-full-recording" in argv
    assert "-dl" in argv
    assert "--auto-download" not in argv
    assert any("zh" in line for line in logs)


def test_lid_reports_no_confident_window_instead_of_guessing(tmp_path: Path, monkeypatch):
    stderr = "\n".join(f"crispasr[lid]: detected 'la' (p=0.{index:02d})" for index in range(1, 10))
    audio, _calls = _patch_lid_run(monkeypatch, tmp_path, stderr=stderr)
    out = lid_mod.detect_language(audio, models_root=tmp_path)
    assert out["language"] == ""
    assert out["reason"] == "no_confident_window"
    assert out["skipped"] == 9


def test_lid_never_raises_when_the_subprocess_times_out(tmp_path: Path, monkeypatch):
    audio, _calls = _patch_lid_run(
        monkeypatch, tmp_path, raises=subprocess.TimeoutExpired(cmd="crispasr", timeout=30.0)
    )
    out = lid_mod.detect_language(audio, models_root=tmp_path, timeout=5.0)
    assert out["language"] == "" and out["reason"] == "timeout"


def test_lid_never_raises_when_the_binary_cannot_start(tmp_path: Path, monkeypatch):
    audio, _calls = _patch_lid_run(monkeypatch, tmp_path, raises=OSError("no such file"))
    out = lid_mod.detect_language(audio, models_root=tmp_path)
    assert out["language"] == "" and out["reason"] == "spawn_failed"


def test_lid_aggregate_rules_are_unchanged():
    assert lid_mod.aggregate(["zh", "en", "en"]) == "zh"
    assert lid_mod.aggregate(["en", "yue", "en"]) == "zh"
    assert lid_mod.aggregate(["en", "en", "de"]) == "en"
    assert lid_mod.aggregate(["de", "de", "en"]) == "de"
    assert lid_mod.aggregate(["ja", "ja", "ja"]) == "ja"
    assert lid_mod.aggregate([]) == ""
    assert lid_mod.aggregate(["", "", ""]) == ""
    assert lid_mod.aggregate(["en", "ja"]) == ""


# ================================================ 阶段审查打回：7 个真实缺陷回归


def _install_variant(models_root: Path, variant: str) -> Path:
    """按**真实** ``required_files`` 落一个能过 ``is_variant_installed`` 的底座。"""
    from video_workbench.infra import crispasr_runtime as rt

    spec = rt.spec_of(variant)
    root = rt.variant_dir(models_root, variant)
    root.mkdir(parents=True, exist_ok=True)
    for name in spec.required_files:
        (root / name).write_bytes(b"MZ")
    return root


def test_the_runtime_reports_gpu_devices_so_a_real_vulkan_run_can_pick_a_card(tmp_path: Path):
    """**不 mock ``resolve_active_runtime``。** 用真实落盘的 ``runtime.json`` 走完整条链。

    这是 P0-1 的出处：``resolve_active_runtime`` 曾经漏返回 ``gpu_devices``，引擎读到
    ``[]`` 就抛「没有枚举到可用显卡」——100% 必现的假故障，只在真装了 vulkan 的机器上
    出现。单测当时 mock 了带这个键的假字典，所以完全没看见。
    """
    from video_workbench.infra import crispasr_runtime as rt

    models_root = tmp_path / "models"
    _install_variant(models_root, rt.VARIANT_VULKAN)
    state = rt._read_state(models_root)
    state["gpu_devices"] = [
        {"kind": "igpu", "device_index": 1, "name": "Intel UHD"},
        {"kind": "gpu", "device_index": 0, "name": "RTX 4060"},
    ]
    rt._write_state(models_root, state)

    info = rt.resolve_active_runtime(str(models_root), "auto")
    assert info["ok"] is True and info["variant"] == rt.VARIANT_VULKAN
    # 键必须在，且内容与落盘的一致——这是引擎唯一的取数口。
    assert "gpu_devices" in info, "缺这个键，真 Vulkan 转录 100% 崩在命令组装"
    assert [d["kind"] for d in info["gpu_devices"]] == ["igpu", "gpu"]

    args = engine_mod.build_crispasr_command(_spec(), info, out_prefix="/tmp/o")
    # 独显优先：igpu 索引是 1、gpu 是 0，必须选 0。
    assert args[args.index("--gpu-backend") + 1] == "vulkan"
    assert args[args.index("-dev") + 1] == "0"


def test_the_runtime_keeps_the_key_present_when_nothing_is_installed(tmp_path: Path):
    """``ok=False`` 时也要有 ``gpu_devices``：调用方不必为「有没有这个键」分支。"""
    from video_workbench.infra import crispasr_runtime as rt

    info = rt.resolve_active_runtime(str(tmp_path / "empty"), "auto")
    assert info["ok"] is False
    assert info["gpu_devices"] == []


def test_a_cpu_variant_never_reports_gpu_devices(tmp_path: Path):
    """CPU 变体即使状态文件里留着旧的显卡枚举，也不许把它带出去。"""
    from video_workbench.infra import crispasr_runtime as rt

    models_root = tmp_path / "models"
    _install_variant(models_root, rt.VARIANT_CPU)
    state = rt._read_state(models_root)
    state["gpu_devices"] = [{"kind": "gpu", "device_index": 0}]
    rt._write_state(models_root, state)

    info = rt.resolve_active_runtime(str(models_root), "auto")
    assert info["variant"] == rt.VARIANT_CPU
    assert info["gpu_devices"] == [], "CPU 变体不该带着显卡清单，那会让 -dev 被误传"


def test_parakeet_keeps_the_leading_space_on_every_latin_word():
    """真实 ``pk_hw_test.json`` 的形状：六个裸拉丁词，每个都要有前导空格。

    改坏前拼出来是 ``"CHAPTER Iof Prideand Prejudice"``——**隔一个词丢一次空格**。
    根因是先拼空格再判首字符，拼完首字符成了 ``" "``，判定恒为「非拉丁」。
    """
    data = {
        "segments": [
            {
                "offsets": {"from": 0, "to": 4000},
                "text": "CHAPTER I of Pride and Prejudice",
                "words": [
                    {"text": "CHAPTER", "offsets": {"from": 160, "to": 560}},
                    {"text": "I", "offsets": {"from": 720, "to": 960}},
                    {"text": "of", "offsets": {"from": 1200, "to": 1280}},
                    {"text": "Pride", "offsets": {"from": 1520, "to": 1840}},
                    {"text": "and", "offsets": {"from": 2000, "to": 2240}},
                    {"text": "Prejudice", "offsets": {"from": 2240, "to": 3280}},
                ],
            }
        ]
    }
    words = parser.parse_crispasr_json(data, backend="parakeet")[0]["words"]
    assert [w["text"] for w in words] == [
        "CHAPTER",
        " I",
        " of",
        " Pride",
        " and",
        " Prejudice",
    ]
    # 拼句必须真的能读：这是这条判据的用户可见后果。
    assert " ".join(item.strip() for item in (w["text"] for w in words)) == (
        "CHAPTER I of Pride and Prejudice"
    )


def test_a_word_that_already_has_a_leading_space_is_not_doubled():
    data = {
        "segments": [
            {
                "offsets": {"from": 0, "to": 900},
                "text": "hello world",
                "words": [
                    {"text": " hello", "offsets": {"from": 0, "to": 400}},
                    {"text": " world", "offsets": {"from": 400, "to": 900}},
                ],
            }
        ]
    }
    words = parser.parse_crispasr_json(data, backend="parakeet")[0]["words"]
    assert [w["text"] for w in words] == [" hello", " world"]


def test_cjk_after_a_latin_word_gets_no_space():
    """中英混排：拉丁词后面的汉字不许被补空格。"""
    data = {
        "segments": [
            {
                "offsets": {"from": 0, "to": 900},
                "text": "用GGUF格式",
                "words": [
                    {"text": "用", "offsets": {"from": 0, "to": 200}},
                    {"text": "GGUF", "offsets": {"from": 200, "to": 600}},
                    {"text": "格式", "offsets": {"from": 600, "to": 900}},
                ],
            }
        ]
    }
    words = parser.parse_crispasr_json(data, backend="qwen3-asr")[0]["words"]
    # 原子自带前导空格是 Qwen3 的形状；这里三个原子都没带，所以一个都不补。
    # 红线在最后一格：**拉丁词后面的汉字不许被补空格**（补了就是「GGUF 格式」）。
    assert [w["text"] for w in words] == ["用", "GGUF", "格式"]


def test_a_latin_atom_that_carries_its_own_space_keeps_it_before_cjk():
    """对照物：原子自带前导空格时必须原样保留，别把空格吃掉。"""
    data = {
        "segments": [
            {
                "offsets": {"from": 0, "to": 900},
                "text": "用 GGUF 格式",
                "words": [
                    {"text": "用", "offsets": {"from": 0, "to": 200}},
                    {"text": " GGUF", "offsets": {"from": 200, "to": 600}},
                    {"text": " 格式", "offsets": {"from": 600, "to": 900}},
                ],
            }
        ]
    }
    words = parser.parse_crispasr_json(data, backend="qwen3-asr")[0]["words"]
    # 拉丁原子自带的前导空格保留；汉字原子的前导空格被剥掉（汉字之间不需要空格，
    # 这是既有且正确的行为，不是本轮的改动对象）。
    assert [w["text"] for w in words] == ["用", " GGUF", "格式"]


def test_a_latin_word_after_a_whitespace_atom_keeps_its_leading_space():
    """纯空白原子是「下一个拉丁词有前导空格」的标记，不许被提前清零。

    改坏前：``space_pending = False`` 写在判断之前，标志永远是 False，
    ``"hello"`` + ``" "`` + ``"world"`` 会拼成 ``"helloworld"``。
    """
    data = _whisper_payload(
        [
            {"text": " hello", "offsets": {"from": 0, "to": 400}},
            {"text": " ", "offsets": {"from": 400, "to": 440}},
            {"text": "world", "offsets": {"from": 440, "to": 900}},
        ],
        "hello world",
        end=900,
    )
    words = parser.parse_crispasr_json(data, backend="whisper")[0]["words"]
    assert [w["text"] for w in words] == [" hello", " world"]
    assert words[-1]["start_ms"] == 440


def test_a_whitespace_atom_still_separates_two_latin_words_without_a_leading_space():
    data = _whisper_payload(
        [
            {"text": "alpha", "offsets": {"from": 0, "to": 300}},
            {"text": " ", "offsets": {"from": 300, "to": 320}},
            {"text": "beta", "offsets": {"from": 320, "to": 700}},
        ],
        "alpha beta",
        end=700,
    )
    words = parser.parse_crispasr_json(data, backend="whisper")[0]["words"]
    assert [w["text"] for w in words] == ["alpha", " beta"]


def test_the_unrecognized_model_error_keeps_its_guidance_and_is_not_retryable(tmp_path: Path):
    """``WBError`` 的第 4 个位置参数是 ``retryable``，不是第二个指引串。

    传错的后果有两层：指引文案丢失（用户不知道支持哪些文件），以及 ``VALIDATION``
    被标成可重试——重试必然还是同一个哈希，等于让用户白等一次。
    """
    source = tmp_path / "mystery.bin"
    source.write_bytes(b"totally-unknown-bytes")
    with pytest.raises(WBError) as caught:
        m.import_local_model(tmp_path, source)
    err = caught.value
    assert err.code == "VALIDATION"
    assert err.retryable is False, "哈希不匹配是确定性的，标成可重试只会让用户白等"
    assert "SHA256=" in err.detail
    assert "支持的模型：" in err.detail, "指引文案必须还在 detail 里"


def test_the_missing_runtime_error_keeps_its_guidance_and_is_not_retryable(
    tmp_path: Path, monkeypatch
):
    monkeypatch.setattr(
        engine_mod.rt,
        "resolve_active_runtime",
        lambda _root, requested_device="auto": {
            "ok": False,
            "variant": "none",
            "executable": "",
            "gpu_devices": [],
            "reason": "尚未安装 CrispASR 推理底座",
        },
    )
    with pytest.raises(WBError) as caught:
        engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    err = caught.value
    assert err.code == "DEPENDENCY_MISSING"
    assert err.retryable is False, "没装底座重试一百次也还是没装"
    assert "尚未安装 CrispASR 推理底座" in err.detail
    assert "安装推理底座" in err.detail, "指引文案必须还在 detail 里"


def test_no_wberror_call_passes_more_than_three_positional_arguments():
    """机械闸：``WBError`` 的位置参数上限是 3（code / message / detail）。

    这条缺陷在正常路径的全量回归里**完全看不见**——只有真失败才会踩到，而且现场是
    一个 ``TypeError`` 把原始错误盖掉。所以必须用 AST 静态扫，而不是等某条用例撞上。
    """
    import ast
    import warnings

    root = Path(engine_mod.__file__).resolve().parents[3]
    offenders: list[str] = []
    for path in root.rglob("*.py"):
        try:
            # 仓库里既有文件带无效转义（``\,``），解析时会发 SyntaxWarning。
            # 它跟本判据无关，压掉——否则这条用例的输出会被几十行警告淹没。
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", SyntaxWarning)
                tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"))
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            name = getattr(func, "id", None) or getattr(func, "attr", None)
            if name != "WBError":
                continue
            if len(node.args) > 3 or any(isinstance(a, ast.Starred) for a in node.args):
                offenders.append(f"{path.relative_to(root)}:{node.lineno}")
    assert offenders == [], "这些 WBError 调用会把指引串塞进 retryable 位：" + str(offenders)


def test_the_backend_is_passed_explicitly_for_every_family(tmp_path: Path):
    """不传 ``--backend`` 时 whisper.cpp 旧写出器会吐非法 UTF-8 裸字节。

    实测：``read_text(encoding="utf-8")`` 当场 ``UnicodeDecodeError``。显式传之后三族
    统一输出合法 UTF-8，且 Whisper 仍保留 ``flash_attn=1`` 与毫秒 ``tokens[]``。
    """
    cases = {
        "whisper": "whisper",
        "parakeet": "parakeet",
        "qwen3-asr": "qwen3",
    }
    companions = {
        "silero-vad": _touch(tmp_path / "v" / "silero.bin"),
        "qwen3-forced-aligner-0.6b": _touch(tmp_path / "v" / "aligner.gguf"),
    }
    for engine, expected in cases.items():
        args = engine_mod.build_crispasr_command(
            _spec(engine=engine, model="base", companion_files=companions),
            _rt_info(),
            out_prefix="/tmp/o",
        )
        assert "--backend" in args, engine
        assert args[args.index("--backend") + 1] == expected, engine


def test_the_dtw_flag_survives_an_old_model_alias():
    """老配置里的 ``turbo`` / ``tiny`` 必须先归一再查 ``-dtw``。

    不归一的话 ``_DTW_BY_MODEL`` 查不到，``-dtw`` 静默不传——**词级时间戳整段消失**，
    而命令行看起来一切正常。
    """
    for alias, expected in (
        ("turbo", "large.v3.turbo"),
        ("large-v3", "large.v3.turbo"),
        ("LARGE", "large.v3.turbo"),
        ("tiny", "base"),
    ):
        args = engine_mod.build_crispasr_command(
            _spec(model=alias), _rt_info(), out_prefix="/tmp/o"
        )
        assert "-dtw" in args, alias
        assert args[args.index("-dtw") + 1] == expected, alias


def test_the_output_reader_survives_a_broken_utf8_byte(tmp_path: Path):
    """纵深防御：就算二进制还是吐了坏字节，也不许把整次转录判死。"""
    workdir = tmp_path / "w"
    workdir.mkdir()
    # 坏字节必须在**字符串内部**。追加在 JSON 之后是「多余数据」，那是另一种错误
    # （真二进制坏字节就是这种形状：某个 token 的 text 里有半截 UTF-8 序列）。
    raw = b'{"crispasr": {"language": "zh", "note": "' + bytes([255, 254]) + b'"}}'
    (workdir / "out.json").write_bytes(raw)

    engine = engine_mod.CrispASREngine("whisper")
    out = engine._read_output(str(workdir), "")
    assert out["crispasr"]["language"] == "zh"


def test_stdout_is_devnull_so_a_long_recording_cannot_deadlock(tmp_path: Path, monkeypatch):
    """``crispasr.exe`` 把全部正文打到 stdout。只读 stderr 不读它，长视频必死锁。

    Windows 管道缓冲约 64 KB：子进程写满就阻塞，我们读 stderr 也阻塞，双方互等。
    """
    seen: dict = {}

    def fake_popen(args, **kwargs):
        seen.update(kwargs)
        proc = _FakeProc(0, "")
        prefix = args[args.index("-of") + 1]
        Path(prefix + ".json").parent.mkdir(parents=True, exist_ok=True)
        Path(prefix + ".json").write_text(
            json.dumps(proc._payload, ensure_ascii=False), encoding="utf-8"
        )
        return proc

    monkeypatch.setattr(engine_mod.subprocess, "Popen", fake_popen)
    _patch_runtime(monkeypatch, tmp_path, variant="cpu", installed=("cpu",))
    engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())

    assert seen["stdout"] is subprocess.DEVNULL, "stdout 必须 DEVNULL，否则长音频死锁"
    assert seen["stdin"] is subprocess.DEVNULL
    assert seen["stderr"] is subprocess.PIPE


def test_the_workdir_lands_next_to_the_output_when_temp_is_unusable(tmp_path: Path):
    """受限 ``%TEMP%`` 下 ``crispasr.exe`` 报 ``cannot write JSON``。

    所以工作目录优先落在我们自己的路径旁边，系统临时区只是最后一档。
    """
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"RIFF")

    engine = engine_mod.CrispASREngine("whisper")
    workdir = engine._workdir({"out_json": str(out_dir / "result.json"), "audio": str(audio)})
    try:
        assert workdir.parent == out_dir, "应优先落在 out_json 的父目录"
        assert workdir.name.startswith(".crispasr-")
        assert workdir.is_dir()
    finally:
        import shutil as _shutil

        _shutil.rmtree(workdir, ignore_errors=True)


def test_the_workdir_falls_back_to_the_audio_directory(tmp_path: Path):
    audio_dir = tmp_path / "media"
    audio_dir.mkdir()
    audio = audio_dir / "a.wav"
    audio.write_bytes(b"RIFF")

    engine = engine_mod.CrispASREngine("whisper")
    workdir = engine._workdir({"audio": str(audio)})
    try:
        assert workdir.parent == audio_dir
    finally:
        import shutil as _shutil

        _shutil.rmtree(workdir, ignore_errors=True)


def test_the_workdir_is_cleaned_up_after_a_run(tmp_path: Path, monkeypatch):
    """跑完必须自己收掉，不在用户目录里留 ``.crispasr-xxxx`` 垃圾。"""
    _patch_runtime(monkeypatch, tmp_path, variant="cpu", installed=("cpu",))
    _install_fake_popen(monkeypatch, [_FakeProc(0, "")])
    audio = tmp_path / "media" / "a.wav"
    audio.parent.mkdir()
    audio.write_bytes(b"RIFF")

    engine_mod.CrispASREngine("whisper").transcribe(
        _engine_spec(tmp_path, audio=str(audio), out_json=str(audio.parent / "r.json")),
        _Runtime(),
    )
    leftovers = [p for p in audio.parent.iterdir() if p.name.startswith(".crispasr-")]
    assert leftovers == [], f"临时目录没被清掉：{leftovers}"


def test_the_language_comes_from_the_crispasr_block():
    language, probability = parser.extract_language(
        {"crispasr": {"language": "zh", "language_probability": 0.994}}, ""
    )
    assert language == "zh" and probability == pytest.approx(0.994)


def test_the_auto_literal_is_not_reported_as_a_language():
    """自动检测时那个字段逐字是 ``"auto"``。直接返回会让上层把 "auto" 存成语种。"""
    language, probability = parser.extract_language(
        {"crispasr": {"language": "auto"}},
        "whisper_full_with_state: auto-detected language: ja (p = 0.881000)",
    )
    assert language == "ja" and probability == pytest.approx(0.881)


def test_the_language_falls_back_to_the_result_block_then_the_caller():
    assert parser.extract_language({"result": {"language": "en"}}, "")[0] == "en"
    assert parser.extract_language({}, "") == ("", 0.0)
    assert parser.extract_language({}, "", "zh") == ("zh", 0.0)
    # 调用方给的 fallback 也不能是字面量 auto。
    assert parser.extract_language({}, "", "auto") == ("", 0.0)


def test_the_engine_backfills_the_detected_language(tmp_path: Path, monkeypatch):
    """端到端：真实 JSON 里的语言要回填进 transcribe 的返回值。"""
    _patch_runtime(monkeypatch, tmp_path, variant="cpu", installed=("cpu",))
    payload = {
        "crispasr": {"language": "auto"},
        "transcription": [{"offsets": {"from": 0, "to": 900}, "text": "你好", "tokens": []}],
    }
    _install_fake_popen(
        monkeypatch,
        [
            _FakeProc(
                0,
                "whisper_full_with_state: auto-detected language: zh (p = 0.993999)",
                json_payload=payload,
            )
        ],
    )
    out = engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert out["language"] == "zh"
    assert out["language_probability"] == pytest.approx(0.993999)


def test_an_explicit_cpu_request_does_not_trip_the_vulkan_fuse(tmp_path: Path, monkeypatch):
    """用户显式选「仅 CPU」时跑的是 ``--gpu-backend cpu -ng``，失败与显卡无关。

    照旧熔断会让只装了 vulkan 底座的机器被永久打上「显卡不可用」，而原因是一次
    CPU 推理失败——下次自动选设备时它再也不会用显卡。
    """
    state = _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan",))
    calls = _install_fake_popen(monkeypatch, [_FakeProc(3, "cpu boom\n")])

    with pytest.raises(WBError):
        engine_mod.CrispASREngine("whisper").transcribe(
            _engine_spec(tmp_path, device="cpu"), _Runtime()
        )
    assert state["unhealthy"] == [], "显式 CPU 失败不许熔断 Vulkan"
    assert len(calls) == 1, "也不该重试一次 CPU——本来就在跑 CPU"
    assert calls[0][calls[0].index("--gpu-backend") + 1] == "cpu"


def test_an_auto_request_on_vulkan_still_trips_the_fuse(tmp_path: Path, monkeypatch):
    """对照物：真的用了 GPU 的失败必须照旧熔断，否则 P1-6 的修法会把熔断废掉。"""
    state = _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan", "cpu"))
    _install_fake_popen(monkeypatch, [_FakeProc(3, "gpu boom\n"), _FakeProc(0, "")])
    engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert len(state["unhealthy"]) == 1, "真的动了 GPU 就必须熔断"


class _Done:
    """``subprocess.run`` 的最小返回值替身。"""

    def __init__(self, payload: dict):
        self.returncode = int(payload.get("returncode") or 0)
        self.stdout = str(payload.get("stdout") or "")
        self.stderr = str(payload.get("stderr") or "")


def _lid_runtime(variant: str, devices: list[dict]):
    return {
        "ok": True,
        "variant": variant,
        "executable": "crispasr.exe",
        "gpu_devices": devices,
    }


def test_lid_uses_vulkan_when_a_gpu_is_available(tmp_path: Path, monkeypatch):
    """实测 300s 音频：CPU 无 ``-t`` 要 19.21s，Vulkan + ``-t 4`` 只要 2.18s。

    LID 的超时是 30s：按 CPU 那个速度，10 分钟音频必然超时，而超时的后果是
    静默不识别——用户只会觉得语种判断时灵时不灵。
    """
    audio, calls = _patch_lid_run(
        monkeypatch, tmp_path, stderr="crispasr[lid]: detected 'zh' (p=0.97)"
    )
    monkeypatch.setattr(
        lid_mod.rt,
        "resolve_active_runtime",
        lambda *_a, **_k: _lid_runtime(
            "vulkan",
            [{"kind": "igpu", "device_index": 1}, {"kind": "gpu", "device_index": 0}],
        ),
    )
    out = lid_mod.detect_language(audio, models_root=tmp_path)
    assert out["language"] == "zh"

    argv = calls[0]
    assert argv[argv.index("--gpu-backend") + 1] == "vulkan"
    assert argv[argv.index("-dev") + 1] == "0", "独显优先"
    assert argv[argv.index("-t") + 1] == "4", "必须显式给线程数"


def test_lid_falls_back_to_cpu_and_still_passes_threads(tmp_path: Path, monkeypatch):
    audio, calls = _patch_lid_run(
        monkeypatch, tmp_path, stderr="crispasr[lid]: detected 'en' (p=0.95)"
    )
    monkeypatch.setattr(
        lid_mod.rt,
        "resolve_active_runtime",
        lambda *_a, **_k: _lid_runtime("cpu", []),
    )
    out = lid_mod.detect_language(audio, models_root=tmp_path)
    assert out["language"] == "en"
    argv = calls[0]
    assert argv[argv.index("--gpu-backend") + 1] == "cpu"
    assert "-ng" in argv
    assert argv[argv.index("-t") + 1] == "4", "CPU 那条腿最大的浪费就是没指定线程数"


def test_lid_retries_on_cpu_when_the_vulkan_run_fails(tmp_path: Path, monkeypatch):
    """显卡这条腿在 LID 上跑不了，不该把整个识别判死——CPU 一定跑得动。"""
    audio, calls = _patch_lid_run(
        monkeypatch, tmp_path, stderr="crispasr[lid]: detected 'zh' (p=0.96)"
    )
    monkeypatch.setattr(
        lid_mod.rt,
        "resolve_active_runtime",
        lambda *_a, **_k: _lid_runtime("vulkan", [{"kind": "gpu", "device_index": 0}]),
    )
    # 第一次（vulkan）返回非零，第二次（cpu）成功。
    results = [
        {"returncode": 1, "stdout": "", "stderr": "vulkan boom"},
        {"returncode": 0, "stdout": "", "stderr": "crispasr[lid]: detected 'zh' (p=0.96)"},
    ]

    def fake_run(args, **kwargs):
        calls.append(list(args))
        return _Done(results.pop(0))

    monkeypatch.setattr(lid_mod.subprocess, "run", fake_run)

    out = lid_mod.detect_language(audio, models_root=tmp_path)
    assert out["language"] == "zh", "CPU 重试成功后仍要给结论"
    assert len(calls) == 2
    assert calls[1][calls[1].index("--gpu-backend") + 1] == "cpu"


def test_the_warmup_hint_is_logged_at_most_once_per_run(tmp_path: Path, monkeypatch):
    """**预热提示整次调用最多一条。**

    真机跑 Vulkan 时 stderr 里每行含 ``vulkan`` 的日志都会命中
    ``parse_progress_line`` 的「显卡加速预热」阶段，而那个阶段挂着 ``warmup_hint``
    ——实测 1 秒内同一句话被记了 9 次，把真正的错误行全冲出了视野。

    这条钉两件事：①stderr 刷十几行同阶段日志时只出一条；②启动前那条
    （``needs_warmup_hint`` 为真）已经算数，stderr 那条不再重复。
    """
    _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan", "cpu"))
    noisy = "".join(f"ggml_vulkan: compiling shader {i}\n" for i in range(12))
    _install_fake_popen(monkeypatch, [_FakeProc(0, noisy)])
    runtime = _Runtime()
    engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), runtime)
    hits = [line for line in runtime.logs if line == engine_mod.crispasr_parser.WARMUP_HINT]
    assert len(hits) == 1, f"预热提示被记了 {len(hits)} 次，应当只记 1 次：{runtime.logs}"


def test_the_stderr_warmup_hint_is_silent_once_the_warmup_was_done(tmp_path: Path, monkeypatch):
    """控制组：**已经预热过**（``needs_warmup_hint`` 为假）时一条都不许出。

    没有这一条，上面那条的 ``len(hits) == 1`` 可能来自「启动前那条固定出一次」，
    而不是闸门真的挡住了 stderr 的刷屏。这里把启动前那条关掉，stderr 仍在刷同一
    阶段，正确行为是**零条**。
    """
    _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan", "cpu"))
    # 预热已完成：把 needs_warmup_hint 拨成假。
    monkeypatch.setattr(
        engine_mod.rt,
        "resolve_active_runtime",
        lambda _root, requested_device="auto": {
            "ok": True,
            "variant": "vulkan",
            "executable": str(tmp_path / "rt" / "vulkan" / "crispasr.exe"),
            "gpu_devices": [{"kind": "gpu", "device_index": 0}],
            "needs_warmup_hint": False,
            "reason": "",
        },
    )
    _install_fake_popen(monkeypatch, [_FakeProc(0, "ggml_vulkan: shader ok\n" * 9)])
    runtime = _Runtime()
    engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), runtime)
    assert [
        line for line in runtime.logs if line == engine_mod.crispasr_parser.WARMUP_HINT
    ] == [], "预热已完成却又刷了提示"


def test_the_warmup_gate_reopens_on_the_next_transcribe(tmp_path: Path, monkeypatch):
    """闸门只活在一次调用里——单例引擎不许把提示永久关死。

    ``register_engine`` 注册的是**模块级单例**，把闸门挂在 ``self`` 上会让「本进程
    第一次转录」把它关死，之后所有机器、所有后续转录都不再提示。这里连跑两次，
    两次都该各出一条。
    """
    _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan", "cpu"))
    _install_fake_popen(monkeypatch, [_FakeProc(0, "ggml_vulkan: warm\n")] * 2)
    engine = engine_mod.CrispASREngine("whisper")
    first, second = _Runtime(), _Runtime()
    engine.transcribe(_engine_spec(tmp_path), first)
    engine.transcribe(_engine_spec(tmp_path), second)
    hint = engine_mod.crispasr_parser.WARMUP_HINT
    assert len([line for line in first.logs if line == hint]) == 1
    assert len([line for line in second.logs if line == hint]) == 1, (
        "第二次转录没提示 —— 闸门被挂在单例上了"
    )


def test_vad_no_speech_detected_returns_empty_segments_instead_of_crashing(
    tmp_path: Path, monkeypatch
):
    """纯 BGM / 静音经 Silero VAD 过滤后 CrispASR 退出 0 且不写 JSON，应返回空字幕而非 PROCESS_FAILED。"""
    _patch_runtime(monkeypatch, tmp_path, variant="vulkan", installed=("vulkan", "cpu"))
    no_speech_err = (
        "whisper_vad_segments_from_probs: Final speech segments after filtering: 0\n"
        "crispasr: warning: no speech detected in 'bgm.wav'\n"
    )
    _install_fake_popen(monkeypatch, [_FakeProc(0, no_speech_err, write_json=False)])
    out = engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert out["segments"] == []

    # 对照：没有 no-speech 信号却缺 JSON 时，仍必须抛 PROCESS_FAILED（绝不吞掉真异常）。
    _install_fake_popen(monkeypatch, [_FakeProc(0, "unexpected silent exit\n", write_json=False)])
    with pytest.raises(WBError) as caught:
        engine_mod.CrispASREngine("whisper").transcribe(_engine_spec(tmp_path), _Runtime())
    assert caught.value.code == "PROCESS_FAILED"
