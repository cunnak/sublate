"""Phase 1 地基：多引擎抽象层、模型注册表、配置与缓存键（决策档 D0–D8）。

**这一层要守住的三件事。**

1. **不静默回落。** 用户选了 parakeet 就必须跑 parakeet；跑不了要报
   ``UNSUPPORTED`` 并列出可用引擎，绝不能悄悄退回 Whisper——那会让用户以为
   "新引擎效果和 Whisper 一样"。
2. **伴生组件是引用计数的。** Qwen3-ASR 1.7B 与 0.6B 共用同一份 ForcedAligner。
   只删主模型不管伴生，另一个变体当场变孤儿；无条件连伴生一起删，只卸 1.7B 的人
   会把 0.6B 弄坏。所以卸载的判据是"还有没有别的 spec 既引用它、又仍然在盘上"。
3. **配置层的默认值扩容不许作废旧缓存。** ``cache_key`` 新增三个参数全部默认空、
   空值不进键，所以老调用点拿到的键与扩容前逐字节相同。

真下载、真推理不在这里跑（Phase 2/3 的卡）；这里只测契约与文件判定。
"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.core import transcriber
from video_workbench.infra import models as models_mod

MB = 1024 * 1024


# --------------------------------------------------------------- 一、热词归一


def test_normalize_hotwords_splits_every_separator_a_chinese_keyboard_produces():
    from video_workbench.config import normalize_hotwords

    assert normalize_hotwords("张三,李四；王五、赵六\n钱七") == [
        "张三",
        "李四",
        "王五",
        "赵六",
        "钱七",
    ]
    # 全角逗号是最容易漏的那个：中文输入法下打的就是它
    assert normalize_hotwords("张三，李四") == ["张三", "李四"]


def test_normalize_hotwords_keeps_order_and_drops_duplicates():
    from video_workbench.config import normalize_hotwords

    # 保序是必须的：引擎侧按顺序吃提示词，重排会让同一份配置两次结果不同
    assert normalize_hotwords(["b", "a", "b", " a "]) == ["b", "a"]


def test_normalize_hotwords_never_raises_on_junk():
    from video_workbench.config import normalize_hotwords

    assert normalize_hotwords(None) == []
    assert normalize_hotwords("") == []
    assert normalize_hotwords("   ,,,  ") == []
    assert normalize_hotwords([None, 3, "x"]) == ["3", "x"]


def test_normalize_hotwords_truncates_but_split_does_not():
    from video_workbench.config import HOTWORDS_MAX_ITEMS, normalize_hotwords, split_hotwords

    raw = [f"w{i}" for i in range(HOTWORDS_MAX_ITEMS + 5)]
    assert len(normalize_hotwords(raw)) == HOTWORDS_MAX_ITEMS
    # 数"截断前"的真实条数是 validate 报错文案的前提，所以两条路必须分开
    assert len(split_hotwords(raw)) == HOTWORDS_MAX_ITEMS + 5


# --------------------------------------------------------- 二、引擎注册表


def test_registry_lists_the_engines_that_actually_ship():
    """三个规范引擎 + **一个过渡别名**：whisper、parakeet、qwen3-asr、faster-whisper。

    这条断言是**名单锁**：多注册一个引擎意味着「用户可以选它了」，那必须伴随
    真推理腿、打包依赖与能力字段，不能只是 import 一行。

    别名为什么算「在册」：它注册的是**同一个** ``CrispASREngine("whisper")`` 实例，
    不是第二个引擎。留在注册表里是为了让一份写着 ``faster-whisper`` 的老配置跑出
    **新引擎的行为**——把它指回旧实现才是真正的不对称：改了配置反而退回旧代码。
    新写入只写规范名，别名在 Batch 4 收口。
    """
    from video_workbench.workers import asr_engines

    assert asr_engines.list_engines() == ["faster-whisper", "parakeet", "qwen3-asr", "whisper"]
    # 别名与规范名必须是同一个类的两个实例，不是两套实现
    assert type(asr_engines.get_engine("faster-whisper")) is type(asr_engines.get_engine("whisper"))


def test_unknown_engine_raises_instead_of_falling_back_to_whisper():
    from video_workbench.workers import asr_engines

    with pytest.raises(WBError) as info:
        asr_engines.get_engine("nonexistent-engine")
    assert info.value.code == "UNSUPPORTED"
    # 文案里必须点名可用引擎：用户看到的应该是"还没有，能用的是 X"，不是"出错了"
    assert "whisper" in str(info.value.detail or "")


def test_register_engine_works_as_decorator_and_overwrites():
    from video_workbench.workers import asr_engines
    from video_workbench.workers.asr_engines import base as base_mod

    class Fake:
        name = "fake-engine"

        def transcribe(self, spec, runtime):  # pragma: no cover - 只测注册
            return {}

    try:
        # 当装饰器用
        @asr_engines.register_engine("fake-engine")
        class _Same:
            name = "fake-engine"

        assert "fake-engine" in asr_engines.list_engines()
        assert isinstance(asr_engines.get_engine("fake-engine"), _Same)
        # 重名覆盖不报错：模块重复 import 时装饰器会再跑一次
        asr_engines.register_engine("fake-engine", Fake)
        assert isinstance(asr_engines.get_engine("fake-engine"), Fake)
    finally:
        base_mod._ENGINES.pop("fake-engine", None)


def test_hotword_prompt_backs_off_on_a_whole_item_boundary():
    from video_workbench.workers.asr_engines.base import hotword_prompt

    assert hotword_prompt([]) == ""
    assert hotword_prompt(["张三", "李四"]) == "张三, 李四"
    # 超限时按条退让，不许把一个词截成半个——半个词喂进 initial_prompt 只会带偏
    text = hotword_prompt(["aaaaaaaaaa"] * 6, max_chars=25)
    assert len(text) <= 25
    assert all(part == "aaaaaaaaaa" for part in text.split(", "))


# ------------------------------------------------------------ 三、模型注册表


def test_every_engine_has_at_least_one_visible_model():
    engines = {s.engine for s in models_mod.SPECS}
    assert engines == {"whisper", "parakeet", "qwen3-asr"}
    # **5 个主模型，不是 9 个。** 旧清单里 Whisper 有六档（tiny / small / medium /
    # large-v3 等），那是 CTranslate2 多尺寸矩阵。CrispASR 只带两档 Whisper 权重，
    # 其余四档随矩阵一起退役。
    assert len(models_mod.SPECS) == 5
    # 伴生组件不许混进用户可见清单：设置页出现一行"对齐器"没人知道要不要下
    visible = {s.name for s in models_mod.SPECS}
    assert not visible & {s.name for s in models_mod.COMPONENT_SPECS}


def test_component_specs_live_in_their_own_subdirs():
    """**所有条目同住 ``crispasr/``，不再按族分目录。**

    旧版是 ``faster-whisper/``、``lid/``、``vad/`` 三个并列子目录（每个族一种
    目录布局）。CrispASR 把三族统一成单文件后，按族分目录只剩下「多一层要维护的
    映射」这一个作用；统一到 ``crispasr/<name>/`` 之后，落点、清理、扫描三处都
    只有一条规则。旧目录由 ``scan_legacy_models`` / ``clean_legacy_models`` 处理。
    """
    lid = models_mod.spec("lid-whisper-tiny")
    vad = models_mod.spec("silero-vad")
    assert lid.folder == "crispasr" and vad.folder == "crispasr"
    assert models_mod.spec("large-v3-turbo").folder == "crispasr"
    # 伴生组件与主模型同住一层，但**不许**混进用户可见清单
    assert not {s.name for s in models_mod.SPECS} & {s.name for s in models_mod.COMPONENT_SPECS}


def test_capabilities_say_whether_hotwords_really_work():
    whisper = models_mod.spec("large-v3-turbo").capabilities
    qwen = models_mod.spec("qwen3-asr-1.7b").capabilities
    parakeet = models_mod.spec("parakeet-tdt-0.6b-v3").capabilities

    # Whisper 的 ``--prompt`` 是尽力而为：实测热词常常不进输出，所以 best_effort
    # 必须写 True，界面才会把它说成「建议」而不是「保证」。
    assert whisper["supports_hotwords"] is True and whisper["hotwords_best_effort"] is True
    assert whisper["hotwords_max_items"] == 0, "0 表示引擎侧不设条数上限"
    assert qwen["hotwords_best_effort"] is False
    # D7.2 的安全上限是 ≤ 20 词 / ≤ 100 字。写成 24/200 会让界面放行一批
    # 实测会把 max_total_len 挤爆、RTF 从 0.04 飙到 0.372 的输入。
    assert qwen["hotwords_max_items"] == 20 and qwen["hotwords_max_chars"] == 100
    # **Parakeet 不吃热词**（TDT 没有 prompt 通道）。旧断言写 24 是错的：
    # 那会让界面给一个完全不生效的输入框，用户填完发现字幕没变。
    assert parakeet["supports_hotwords"] is False and parakeet["hotwords_max_items"] == 0
    # Qwen3 自己不出时间戳，词级时间轴全靠伴生对齐器
    assert qwen["native_word_timestamps"] is False and qwen["requires_aligner"] is True
    assert models_mod.spec("qwen3-asr-1.7b").companions == (
        "qwen3-forced-aligner-0.6b",
        "silero-vad",
    )


def test_every_shipped_model_claims_gpu_support():
    """**四个条目全部 supports_gpu=True**——这是迁移后唯一正确的一列。

    旧断言是「只有 Whisper 能宣称 GPU，另两个 sherpa-onnx 引擎纯 CPU」。那在
    CTranslate2 + sherpa-onnx 时代是对的：后两个确实只有 CPU 后端。

    CrispASR 换掉了整个执行层：三族都跑在同一个 ``llama.cpp`` 派生运行时上，
    显卡走 ``--gpu-backend vulkan``，与模型族无关。继续写 False 的后果不是
    「少显示一个开关」，而是**有显卡的用户永远看不到加速选项**——他会以为这个
    功能不支持，然后去查驱动。
    """
    for name in ("large-v3-turbo", "base", "parakeet-tdt-0.6b-v3", "qwen3-asr-1.7b"):
        assert models_mod.spec(name).capabilities["supports_gpu"] is True, (
            f"{name} 在 CrispASR 下能走 Vulkan，supports_gpu 不该是 False"
        )
    # compute_type 是 CTranslate2 的旋钮（int8/float16）；CrispASR 靠量化档位，
    # 没有这个概念。留着 True 会让设置页露出一个传给子进程也没人读的下拉框。
    for name in ("large-v3-turbo", "parakeet-tdt-0.6b-v3", "qwen3-asr-1.7b"):
        assert models_mod.spec(name).capabilities["supports_compute_type"] is False


def test_a_whisper_spec_is_judged_by_its_declared_size(tmp_path: Path):
    """判据从「20 MB 经验值」换成「声明大小的 95%」。

    旧实现给 Whisper 一族硬编码 ``min_bytes = 20 MB``——那是 CTranslate2 时代
    ``model.bin`` 的最小合理体积。CrispASR 每个条目只有一个权重文件，体积从 148 MB
    到 1.6 GB，一条经验值兜不住（``silero-vad`` 只有 885 KB，20 MB 会让它永远判成
    「没下完」）。现在 ``min_bytes`` 由 ``filename`` + ``size_bytes`` 派生，见
    ``model_catalog._pinned``。
    """
    found = models_mod.spec("base")
    path = models_mod.model_dir(tmp_path, "base")
    path.mkdir(parents=True)
    target = path / found.filename
    target.write_bytes(b"0" * 1024)
    assert models_mod.is_downloaded(tmp_path, "base") is False, "1 KB 是下坏了的残留"
    with open(target, "wb") as handle:
        handle.truncate(found.size_bytes)
    # 伴生也要在才算齐
    assert models_mod.is_downloaded(tmp_path, "base") is False
    for cid in found.companions:
        one = models_mod.spec(cid)
        companion = models_mod.model_file_path(tmp_path, one.name)
        companion.parent.mkdir(parents=True, exist_ok=True)
        with open(companion, "wb") as handle:
            handle.truncate(one.size_bytes)
    assert models_mod.is_downloaded(tmp_path, "base") is True


def test_a_non_whisper_spec_is_judged_by_its_own_file_list(tmp_path: Path):
    """Parakeet 只有一个 GGUF，缺了它就不算完整——不靠任何一族专属经验值。"""
    name = "parakeet-tdt-0.6b-v3"
    found = models_mod.spec(name)
    for item in (found.name, *found.companions):
        one = models_mod.spec(item)
        target = models_mod.model_file_path(tmp_path, one.name)
        target.parent.mkdir(parents=True, exist_ok=True)
        with open(target, "wb") as handle:
            handle.truncate(one.size_bytes)
    assert models_mod.is_downloaded(tmp_path, name) is True
    # 删掉伴生（VAD）就不算完整：缺了它 VAD 那一腿会静默不生效
    models_mod.model_file_path(tmp_path, "silero-vad").unlink()
    assert models_mod.is_downloaded(tmp_path, name) is False


# ------------------------------------------------ 四、伴生组件的下载与卸载


def _register_fake_specs(monkeypatch, specs):
    """把测试用的 spec 注入注册表。真模型的 sha256 对不上小文件，不能拿它测校验。"""
    by_name = dict(models_mod._BY_NAME)
    for item in specs:
        by_name[item.name] = item
    monkeypatch.setattr(models_mod, "_BY_NAME", by_name)
    monkeypatch.setattr(models_mod, "SPECS", tuple(specs))


def _spec(name: str, *, companions=(), files=None, engine="fake"):
    """造一个只活在测试里的 spec。

    **形状换成了单文件**：``ModelSpec`` 现在要 ``filename`` + ``size_bytes`` +
    ``sha256`` 三个字段（见 ``model_catalog`` 的模块 docstring），旧版的
    ``approx_bytes`` / ``required_files`` / ``allow_patterns`` 三个入参都已不存在——
    ``required_files`` 降级成由 ``filename`` 派生的只读属性，另两个随多文件快照一起退役。

    ``files`` 参数保留，是为了让校验用例能塞一个带真 sha 的 ``ModelFile``；它只用来
    覆盖 ``filename`` 与 ``sha256``，不是「多文件清单」。
    """
    pinned = tuple(files or (models_mod.ModelFile("w.bin", 1),))
    first = pinned[0]
    # ``size_bytes=1`` 不是随手写的：``_pinned`` 会派生出 ``min_bytes=1``，于是
    # 「写几个字节就算下完」在夹具里成立。写成 1000 会让 ``_write`` 那 7 字节的
    # 假载荷永远低于 95% 门槛——那种失败读起来像「模型没下完」，实际是夹具写小了。
    return models_mod.ModelSpec(
        name=name,
        label=name,
        repo=f"fake/{name}",
        filename=first.relpath,
        size_bytes=1,
        sha256=first.sha256,
        engine=engine,
        companions=companions,
    )


def _write(root: Path, spec, payload: bytes = b"payload") -> Path:
    path = models_mod.model_dir(root, spec.name)
    path.mkdir(parents=True, exist_ok=True)
    for item in models_mod._required_files(spec):
        target = path.joinpath(*item.relpath.split("/"))
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(payload)
    return path


def _spy_http(monkeypatch, *, payload: bytes = b"x") -> list[tuple[str, str]]:
    """把真正的 HTTP 腿换成记账函数，返回 ``(target 文件名, 首个 URL)`` 的序列。

    下载腿是 ``http_download.download_file(urls, target, ...)``——单文件直连，
    不再走 ``huggingface_hub.snapshot_download``。所以桩必须打在 URL 层。
    """
    seen: list[tuple[str, str]] = []

    def fake_download(urls, target, **kwargs):
        seen.append((Path(target).name, list(urls)[0]))
        target = Path(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        expected = int(kwargs.get("expected_bytes") or 0)
        target.write_bytes(payload)
        if expected > len(payload):
            with open(target, "wb") as handle:
                handle.truncate(expected)

    monkeypatch.setattr(models_mod.http_download, "download_file", fake_download)
    return seen


def _spy_bytes(monkeypatch, payload: bytes) -> list[str]:
    """把**网络流**换掉，但保留 ``download_file`` 自己的体积/哈希校验。

    校验用例必须走这条而不是 ``_spy_http``：后者把整个 ``download_file`` 换掉了，
    连带把 SHA256 那条腿也一起摘掉——于是「坏文件被删」根本不会发生，用例只剩
    一句 DID NOT RAISE。桩要打在**比被测判据更靠下**的位置。
    """
    seen: list[str] = []

    def fake_fetch(url, part, **_kwargs):
        seen.append(url)
        Path(part).parent.mkdir(parents=True, exist_ok=True)
        Path(part).write_bytes(payload)
        return len(payload)

    monkeypatch.setattr(models_mod.http_download, "_fetch_source", fake_fetch)
    return seen


def test_download_pulls_missing_companions_and_reports_one_aggregate_progress(
    tmp_path: Path, monkeypatch
):
    aligner = _spec("fake-aligner")
    main = _spec("fake-main", companions=("fake-aligner",))
    _register_fake_specs(monkeypatch, [main, aligner])

    seen = _spy_http(monkeypatch)
    ratios: list[float] = []
    out = models_mod.download(
        tmp_path, "fake-main", progress=lambda r, t: ratios.append(r), poll_seconds=0.01
    )

    assert out["downloaded"] is True and out["cached"] is False
    assert out["components"] == ["fake-aligner"]
    # 主模型与伴生都要下；顺序是主模型在前
    assert [name for name, _url in seen] == ["w.bin", "w.bin"]
    assert seen[0][1].startswith(models_mod.HF_MIRROR_ENDPOINT)
    assert "fake/fake-main" in seen[0][1]
    assert "fake/fake-aligner" in seen[1][1]
    # 进度是跨文件聚合的：单调不减，且只收一次 1.0（反复归零会让用户以为出错了）
    assert ratios == sorted(ratios)
    assert ratios[-1] == 1.0 and ratios.count(1.0) == 1
    assert models_mod.is_downloaded(tmp_path, "fake-main") is True


def test_download_skips_a_companion_that_is_already_on_disk(tmp_path: Path, monkeypatch):
    aligner = _spec("fake-aligner")
    main = _spec("fake-main", companions=("fake-aligner",))
    _register_fake_specs(monkeypatch, [main, aligner])
    _write(tmp_path, aligner)

    seen = _spy_http(monkeypatch)
    models_mod.download(tmp_path, "fake-main", poll_seconds=0.01)
    assert len(seen) == 1, "已经在盘上的伴生不许再下一遍"
    assert "fake/fake-main" in seen[0][1]


def test_checksum_mismatch_deletes_the_file_and_reports_network_error(tmp_path: Path, monkeypatch):
    good = b"good-bytes"
    pinned = _spec(
        "fake-sha",
        files=(models_mod.ModelFile("w.bin", 1, hashlib.sha256(good).hexdigest()),),
    )
    _register_fake_specs(monkeypatch, [pinned])

    # 桩必须写**合法大小**但**错误内容**：写小了会被 ``min_bytes`` 拦在
    # 「下载不完整」那一支，测不到 SHA256 那条腿。
    _spy_bytes(monkeypatch, b"tampered")
    with pytest.raises(WBError) as info:
        models_mod.download(tmp_path, "fake-sha", poll_seconds=0.01)
    assert info.value.code == "NETWORK"
    path = models_mod.model_dir(tmp_path, "fake-sha")
    # 留着哈希对不上的文件比报错更难查：状态页会显示"已下载"，转录结果全歪
    assert not (path / "w.bin").exists(), "坏文件必须被删掉待重下"


def test_checksums_pass_when_bytes_match(tmp_path: Path, monkeypatch):
    good = b"good-bytes"
    pinned = _spec(
        "fake-sha-ok",
        files=(models_mod.ModelFile("w.bin", 1, hashlib.sha256(good).hexdigest()),),
    )
    _register_fake_specs(monkeypatch, [pinned])

    _spy_bytes(monkeypatch, good)
    models_mod.download(tmp_path, "fake-sha-ok", poll_seconds=0.01)
    report = models_mod.verify_checksums(tmp_path, "fake-sha-ok")
    assert report["ok"] is True and report["checked"] == 1


def test_removing_one_variant_keeps_a_shared_companion_alive(tmp_path: Path, monkeypatch):
    aligner = _spec("fake-aligner")
    big = _spec("fake-big", companions=("fake-aligner",))
    small = _spec("fake-small", companions=("fake-aligner",))
    _register_fake_specs(monkeypatch, [big, small, aligner])
    _write(tmp_path, big)
    _write(tmp_path, small)
    _write(tmp_path, aligner)

    out = models_mod.remove(tmp_path, "fake-big")
    assert out["removed"] is True
    assert out["removed_companions"] == [], "另一个变体还在用，不许删"
    assert models_mod.model_dir(tmp_path, "fake-aligner").is_dir()
    assert models_mod.is_downloaded(tmp_path, "fake-small") is True

    # 最后一个使用者卸载时才真正清掉伴生
    out = models_mod.remove(tmp_path, "fake-small")
    assert out["removed_companions"] == ["fake-aligner"]
    assert not models_mod.model_dir(tmp_path, "fake-aligner").exists()


def test_resolve_for_use_blocks_on_a_missing_companion(tmp_path: Path, monkeypatch):
    aligner = _spec("fake-aligner")
    main = _spec("fake-main", companions=("fake-aligner",))
    _register_fake_specs(monkeypatch, [main, aligner])
    _write(tmp_path, main)

    with pytest.raises(WBError) as info:
        models_mod.resolve_for_use(tmp_path, "fake-main")
    assert info.value.code == "DEPENDENCY_MISSING"
    # 报错要点名缺哪个组件：只说"主模型没下"会让用户下完主模型再来一次
    assert "fake-aligner" in str(info.value.detail or "")

    _write(tmp_path, aligner)
    out = models_mod.resolve_for_use(tmp_path, "fake-main")
    assert out["engine"] == "fake"
    assert list(out["companions"]) == ["fake-aligner"]


def test_status_exposes_components_and_totals(tmp_path: Path, monkeypatch):
    aligner = _spec("fake-aligner")
    main = _spec("fake-main", companions=("fake-aligner",))
    _register_fake_specs(monkeypatch, [main, aligner])
    _write(tmp_path, main)

    row = models_mod.status(tmp_path, "fake-main")
    assert row["main_downloaded"] is True
    assert row["downloaded"] is False, "伴生没下完时整体不算已下载"
    assert [c["name"] for c in row["components"]] == ["fake-aligner"]
    assert row["total_approx_bytes"] == main.approx_bytes + aligner.approx_bytes


def test_download_goes_through_the_shared_http_layer(tmp_path: Path, monkeypatch):
    """下载腿必须走 ``http_download.download_file``，而不是自己拼一套请求。

    旧用例钉的是「三参假函数不许被多传一个 kwarg」——那测的是我们**自己那个**
    ``_snapshot_download`` 包装函数的签名兼容性，而那个包装函数已随
    ``huggingface_hub`` 一起退役。现在这一层换成共享 HTTP 腿，判据也跟着挪：
    断的是「真的经过 ``download_file``、且断点续传需要的两个参数都在」。
    """
    main = _spec("fake-main")
    _register_fake_specs(monkeypatch, [main])

    calls: list[dict] = []

    def spy(urls, target, **kwargs):
        calls.append({"urls": list(urls), "target": str(target), **kwargs})
        Path(target).parent.mkdir(parents=True, exist_ok=True)
        with open(target, "wb") as handle:
            handle.truncate(int(kwargs.get("expected_bytes") or 0))

    monkeypatch.setattr(models_mod.http_download, "download_file", spy)
    out = models_mod.download(tmp_path, "fake-main", poll_seconds=0.01)
    assert out["downloaded"] is True
    assert len(calls) == 1
    # 断点续传靠 expected_bytes（决定 206 的 Range 上界），完整性靠 sha256/min_bytes
    assert calls[0]["expected_bytes"] == main.size_bytes
    assert calls[0]["min_bytes"] == int(main.size_bytes * 0.95)
    assert "cancel" in calls[0] and "progress" in calls[0]


# ------------------------------------------------------- 五、配置与缓存键


def test_engine_enum_accepts_every_shipped_engine(tmp_path: Path):
    from video_workbench.config import ASR_ENGINES, WorkbenchConfig, validate

    # **规范名是 whisper，不是 faster-whisper。** 后者仍被接受（见下一条），但只作为
    # 过渡别名存在，新写入只写规范名。
    assert ASR_ENGINES == ("auto", "whisper", "parakeet", "qwen3-asr")
    cfg = WorkbenchConfig.load(tmp_path / "workbench.json")
    # 引擎与模型必须成对出现：只改 engine 不改 model 会被 _check_engine_model 拦下
    pairs = {
        "auto": "large-v3-turbo",
        "whisper": "large-v3-turbo",
        "parakeet": "parakeet-tdt-0.6b-v3",
        "qwen3-asr": "qwen3-asr-0.6b",
    }
    for engine in ASR_ENGINES:
        cfg.transcribe.engine = engine
        cfg.transcribe.model = pairs[engine]
        validate(cfg)
    cfg.transcribe.engine = "whisper.cpp"
    with pytest.raises(WBError) as info:
        validate(cfg)
    assert info.value.code == "VALIDATION"


def test_the_legacy_engine_name_is_still_accepted_and_folded(tmp_path: Path):
    """老配置里的 ``faster-whisper`` **不许报错**，而且要折成 ``whisper``。

    这是 D4.2 明写的兼容要求：读旧值不报错。归一是**原地折**（写回 cfg），
    否则下游拿到的仍是旧名——那样每个消费点都得再折一次，迟早漏一个。
    """
    from video_workbench.config import WorkbenchConfig, validate

    cfg = WorkbenchConfig.load(tmp_path / "workbench.json")
    cfg.transcribe.engine = "faster-whisper"
    cfg.transcribe.model = "large-v3-turbo"
    validate(cfg)
    assert cfg.transcribe.engine == "whisper", "校验必须把别名折成规范名"
    # device 同族：旧配置里的 cuda/gpu 一律读成 auto（显卡选哪档由引擎自己决定）
    cfg.transcribe.device = "cuda"
    validate(cfg)
    assert cfg.transcribe.device == "auto"


def test_engine_and_model_mismatch_is_caught_at_validation(tmp_path: Path):
    """选错搭配要当场报，不能等到几分钟后在子进程里炸。"""
    from video_workbench.config import WorkbenchConfig, validate

    cfg = WorkbenchConfig.load(tmp_path / "workbench.json")
    cfg.transcribe.engine = "parakeet"
    cfg.transcribe.model = "large-v3-turbo"
    with pytest.raises(WBError) as info:
        validate(cfg)
    assert info.value.code == "VALIDATION"
    assert "parakeet" in str(info.value) and "whisper" in str(info.value.detail or "")


def test_hotword_limits_are_enforced_at_the_config_layer(tmp_path: Path):
    from video_workbench.config import (
        HOTWORDS_MAX_CHARS,
        HOTWORDS_MAX_ITEMS,
        WorkbenchConfig,
        validate,
    )

    cfg = WorkbenchConfig.load(tmp_path / "workbench.json")
    cfg.transcribe.hotwords = [f"w{i}" for i in range(HOTWORDS_MAX_ITEMS + 1)]
    with pytest.raises(WBError) as info:
        validate(cfg)
    assert str(HOTWORDS_MAX_ITEMS) in str(info.value)

    cfg.transcribe.hotwords = ["x" * (HOTWORDS_MAX_CHARS + 1)]
    with pytest.raises(WBError):
        validate(cfg)

    cfg.transcribe.hotwords = ["ok"]
    validate(cfg)


def test_hotwords_written_as_a_string_still_load(tmp_path: Path):
    """用户手写 ``hotwords: "张三,李四"`` 不该让程序起不来。"""
    import json

    from video_workbench.config import WorkbenchConfig

    target = tmp_path / "workbench.json"
    target.write_text(
        json.dumps({"transcribe": {"hotwords": "张三，李四、王五"}}, ensure_ascii=False),
        encoding="utf-8",
    )
    cfg = WorkbenchConfig.load(target)
    assert cfg.transcribe.hotwords == ["张三", "李四", "王五"]


def test_hotwords_round_trip_through_save_and_load(tmp_path: Path):
    from video_workbench.config import WorkbenchConfig

    target = tmp_path / "workbench.json"
    cfg = WorkbenchConfig.load(target)
    cfg.transcribe.hotwords = ["Kubernetes", "王垠"]
    cfg.save()
    again = WorkbenchConfig.load(target)
    assert again.transcribe.hotwords == ["Kubernetes", "王垠"]


def test_old_config_without_hotwords_still_loads(tmp_path: Path):
    import json

    from video_workbench.config import WorkbenchConfig

    target = tmp_path / "workbench.json"
    target.write_text(json.dumps({"transcribe": {"model": "base"}}), encoding="utf-8")
    cfg = WorkbenchConfig.load(target)
    assert cfg.transcribe.hotwords == []
    assert cfg.transcribe.engine == "whisper"


def test_cache_key_is_unchanged_when_the_new_arguments_are_empty(tmp_path: Path):
    """扩容不能顺手把所有人已有的缓存作废一遍。"""
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"RIFF")
    base = transcriber.cache_key(audio, model="tiny", language="zh", vad=True)
    padded = transcriber.cache_key(
        audio,
        model="tiny",
        language="zh",
        vad=True,
        engine="",
        hotwords=[],
        aligner_version="",
    )
    assert base == padded
    # 与扩容前的实现逐字节一致（手工算一遍同样的 sha256）
    digest = hashlib.sha256(b"RIFF").hexdigest()
    legacy = hashlib.sha256(
        "|".join([digest, "model=tiny", "lang=zh", "vad=1", "words=1"]).encode("utf-8")
    ).hexdigest()
    assert base == legacy


def test_cache_key_changes_with_engine_hotwords_and_aligner(tmp_path: Path):
    audio = tmp_path / "a.wav"
    audio.write_bytes(b"RIFF")
    base = transcriber.cache_key(audio, model="tiny", language="zh", vad=True)
    assert (
        transcriber.cache_key(audio, model="tiny", language="zh", vad=True, engine="parakeet")
        != base
    )
    assert (
        transcriber.cache_key(audio, model="tiny", language="zh", vad=True, hotwords=["张三"])
        != base
    )
    assert (
        transcriber.cache_key(audio, model="tiny", language="zh", vad=True, aligner_version="q4")
        != base
    )
    # list 与 tuple 必须同键：前端传 list，配置里可能存的是元组
    assert transcriber.cache_key(
        audio, model="tiny", language="zh", vad=True, hotwords=["张三"]
    ) == transcriber.cache_key(audio, model="tiny", language="zh", vad=True, hotwords=("张三",))


def test_engine_and_model_must_agree():
    cfg = type("C", (), {"engine": "parakeet", "hotwords": []})()
    with pytest.raises(WBError) as info:
        transcriber._resolve_engine("large-v3-turbo", {}, cfg)
    assert info.value.code == "VALIDATION"
    # 报错要同时点名两侧，否则用户不知道该换模型还是换引擎
    assert "parakeet" in str(info.value) and "whisper" in str(info.value.detail or "")


def test_a_legacy_engine_name_in_the_config_still_resolves():
    """配置里写着 ``faster-whisper`` 时，``_resolve_engine`` 不许判成不匹配。

    不归一就会出现这种最坏情况：一份完全正常的旧配置，升级后被判 VALIDATION，
    用户什么都没改却跑不动了。入口的 ``normalize_engine_name`` 就是为这条存在的。
    """
    cfg = type("C", (), {"engine": "faster-whisper", "hotwords": []})()
    engine, _ = transcriber._resolve_engine("large-v3-turbo", {}, cfg)
    assert engine == "whisper"


def test_payload_engine_overrides_config_without_mutating_it():
    cfg = type("C", (), {"engine": "whisper", "hotwords": ["配置里的"]})()
    engine, hotwords = transcriber._resolve_engine(
        "qwen3-asr-1.7b", {"engine": "qwen3-asr", "hotwords": ["这次的"]}, cfg
    )
    assert engine == "qwen3-asr" and hotwords == ["这次的"]
    # "这一次换引擎试试"绝不能改默认，否则用户下次转录会莫名其妙换引擎
    assert cfg.engine == "whisper" and cfg.hotwords == ["配置里的"]


def test_auto_engine_follows_the_model():
    cfg = type("C", (), {"engine": "auto", "hotwords": None})()
    assert transcriber._resolve_engine("parakeet-tdt-0.6b-v3", {}, cfg)[0] == "parakeet"
    assert transcriber._resolve_engine("base", {}, cfg)[0] == "whisper"
    # 老别名 ``tiny`` 仍要能路由到 whisper：它现在指向 base
    assert transcriber._resolve_engine("tiny", {}, cfg)[0] == "whisper"


def test_hotwords_are_trimmed_to_what_the_engine_can_eat():
    # Qwen3 声明 20 条上限（D7.2），第 21 条不该被悄悄带进请求
    many = [f"w{i}" for i in range(40)]
    assert len(transcriber._hotwords_for("qwen3-asr", many)) == 20
    # Whisper 的 hotwords_max_items 是 0（引擎侧不设上限），但 200 字符上限要生效
    trimmed = transcriber._hotwords_for("whisper", ["x" * 50] * 10)
    assert sum(len(i) for i in trimmed) + 2 * (len(trimmed) - 1) <= 200


def test_engine_without_hotword_support_gets_none():
    assert transcriber._hotwords_for("whisper", []) == []
    assert transcriber._hotwords_for("no-such-engine", ["张三"]) == []


# --------------------------------------------------------- 六、service 接线


def test_transcribe_start_forwards_engine_and_hotwords_into_the_payload(service, tmp_path):
    root = tmp_path / "media" / "UP" / "标题"
    root.mkdir(parents=True, exist_ok=True)
    (root / "source.mp4").write_bytes(b"fake")
    project = service.repo.project_create(
        title="标题", up_name="UP", root_dir=str(root), stage="downloaded", status="ready"
    )
    seen: list[dict] = []
    service.jobs.submit = lambda job_type, pid=None, payload=None: (
        seen.append(payload or {}),
        {"id": "job_1", "type": job_type, "status": "queued", "payload": payload},
    )[1]

    service.dispatch(
        "transcribe.start",
        {
            "project_ids": [project["id"]],
            "engine": "qwen3-asr",
            "model": "qwen3-asr-0.6b",
            "hotwords": "张三，李四",
        },
    )
    assert seen[0]["engine"] == "qwen3-asr"
    assert seen[0]["hotwords"] == ["张三", "李四"]
    # payload 是"这一次"的，配置必须原封不动
    assert service.cfg.transcribe.engine == "whisper"
    assert service.cfg.transcribe.hotwords == []


def test_transcribe_start_omits_engine_when_not_given(service, tmp_path):
    root = tmp_path / "media" / "UP" / "标题2"
    root.mkdir(parents=True, exist_ok=True)
    (root / "source.mp4").write_bytes(b"fake")
    project = service.repo.project_create(
        title="标题2", up_name="UP", root_dir=str(root), stage="downloaded", status="ready"
    )
    seen: list[dict] = []
    service.jobs.submit = lambda job_type, pid=None, payload=None: (
        seen.append(payload or {}),
        {"id": "job_1", "type": job_type, "status": "queued", "payload": payload},
    )[1]
    service.dispatch("transcribe.start", {"project_ids": [project["id"]]})
    # 没传就不进 payload：handler 靠"没有这个键"来区分"没指定"与"显式 auto"
    assert "engine" not in seen[0]
    assert "hotwords" not in seen[0]


def test_explicit_empty_hotwords_survives_into_the_payload(service, tmp_path):
    """``[]`` 的语义是"这次不要热词"，不能被配置又补回来。"""
    service.cfg.transcribe.hotwords = ["配置里的"]
    root = tmp_path / "media" / "UP" / "标题3"
    root.mkdir(parents=True, exist_ok=True)
    (root / "source.mp4").write_bytes(b"fake")
    project = service.repo.project_create(
        title="标题3", up_name="UP", root_dir=str(root), stage="downloaded", status="ready"
    )
    seen: list[dict] = []
    service.jobs.submit = lambda job_type, pid=None, payload=None: (
        seen.append(payload or {}),
        {"id": "job_1", "type": job_type, "status": "queued", "payload": payload},
    )[1]
    service.dispatch("transcribe.start", {"project_ids": [project["id"]], "hotwords": []})
    assert seen[0]["hotwords"] == []


def test_transcribe_models_exposes_the_configured_hotwords(service):
    service.cfg.transcribe.hotwords = ["Kubernetes"]
    data = service.dispatch("transcribe.models", {})["data"]
    assert data["hotwords"] == ["Kubernetes"]


# ------------------------------------------- 七、WordToken / Segment 归一化


def test_normalize_word_text_strips_the_sentencepiece_marker():
    from video_workbench.workers.asr_engines.base import normalize_word_text

    assert normalize_word_text("\u2581Hello") == " Hello"
    assert normalize_word_text("Hello\u2581world") == "Hello world"
    # 纯空白与空词返回空串：调用方据此丢弃该词，空词进 words[] 会让
    # subtitle_split 的 SequenceMatcher 对齐退化
    assert normalize_word_text("   ") == ""
    assert normalize_word_text(None) == ""


def test_normalize_word_text_keeps_a_leading_space_but_never_a_trailing_one():
    from video_workbench.workers.asr_engines.base import normalize_word_text

    # faster-whisper 的约定是"词文本自带前导空格"，下游按空格拼词
    assert normalize_word_text("\u2581the") == " the"
    # 但尾巴上的空格是纯脏数据："\u2581foo\u2581" 折完是 " foo "，
    # 留着尾巴下游拼句会出现双空格
    assert normalize_word_text("\u2581foo\u2581") == " foo"
    assert normalize_word_text("foo ") == "foo"
    # 连续空白折成一个
    assert normalize_word_text("  the") == " the"


def test_normalize_word_text_leaves_no_boundary_space_around_cjk():
    from video_workbench.workers.asr_engines.base import normalize_word_text

    assert normalize_word_text("\u2581第一") == "第一"
    assert normalize_word_text("第一\u2581") == "第一"
    # 中英混排里，中文词两侧都不该有空格
    assert normalize_word_text("  第一  ") == "第一"
    assert normalize_word_text("\u2581中\u2581") == "中"


def test_normalize_segments_strips_segment_text_but_keeps_word_leading_space():
    """段文本是"整段话"，必须 strip；词文本保留前导空格（Whisper 契约）。

    这两条混在一起是真实 bug：拿 normalize_word_text 直接套段文本，
    "\u2581Hello\u2581world" 会变成 " Hello world"，下游按空格拼句时多一个空格。
    """
    from video_workbench.workers.asr_engines.base import normalize_segments

    out = normalize_segments(
        [
            {
                "id": "s1",
                "start_ms": 0,
                "end_ms": 900,
                "text": "\u2581Hello\u2581world\u2581",
                "words": [
                    {"start_ms": 0, "end_ms": 400, "text": "\u2581Hello"},
                    {"start_ms": 400, "end_ms": 900, "text": "\u2581world\u2581"},
                ],
            }
        ]
    )
    assert out[0]["text"] == "Hello world", "段文本两端不许留空格"
    assert [w["text"] for w in out[0]["words"]] == [" Hello", " world"]


def test_normalize_segments_clamps_timestamps_and_keeps_seq_continuous():
    from video_workbench.workers.asr_engines.base import normalize_segments

    out = normalize_segments(
        [
            {
                "id": "s1",
                "start_ms": -50,
                "end_ms": 800,
                "text": "一",
                "words": [
                    {"start_ms": -10, "end_ms": 300, "text": "a"},
                    # end < start 是真实出现过的坏数据（Whisper 的负时长词）
                    {"start_ms": 500, "end_ms": 400, "text": "b"},
                ],
            },
            {
                "id": "s2",
                "start_ms": 800,
                "end_ms": 1600,
                "text": "二",
                "words": [{"start_ms": 900, "end_ms": 1500, "text": "c"}],
            },
        ]
    )
    assert out[0]["start_ms"] == 0, "负时间戳钳到 0"
    assert out[0]["words"][0]["start_ms"] == 0
    assert out[0]["words"][1]["end_ms"] >= out[0]["words"][1]["start_ms"], "end 不许小于 start"
    # seq 跨段连续 1-based：两个引擎各排一遍就是第二份真源
    assert [w["seq"] for seg in out for w in seg["words"]] == [1, 2, 3]


def test_normalize_segments_drops_empty_words_but_keeps_empty_segments():
    from video_workbench.workers.asr_engines.base import normalize_segments

    out = normalize_segments(
        [
            {"id": "s1", "start_ms": 0, "end_ms": 100, "text": "", "words": []},
            {
                "id": "s2",
                "start_ms": 100,
                "end_ms": 200,
                "text": "有字",
                "words": [
                    {"start_ms": 100, "end_ms": 150, "text": "   "},
                    {"start_ms": 150, "end_ms": 200, "text": "有"},
                ],
            },
        ]
    )
    # 空段保留：format_srt 本来就跳过它，在这里删段会让"段数"跟旧版对不上
    assert len(out) == 2
    assert out[0]["text"] == ""
    assert [w["text"] for w in out[1]["words"]] == ["有"], "空词必须丢掉"


def test_normalize_segments_only_writes_qa_flags_when_present():
    from video_workbench.workers.asr_engines.base import normalize_segments

    out = normalize_segments(
        [
            {"id": "s1", "start_ms": 0, "end_ms": 100, "text": "甲", "words": []},
            {
                "id": "s2",
                "start_ms": 100,
                "end_ms": 200,
                "text": "乙",
                "words": [{"start_ms": 100, "end_ms": 200, "text": "乙"}],
                "qa_flags": ["unaligned_words"],
            },
        ]
    )
    # 空值不写键：现有 Whisper 的 JSON 结构必须逐字不变
    assert "qa_flags" not in out[0]
    assert out[1]["qa_flags"] == ["unaligned_words"]
    assert "qa_flags" not in out[1]["words"][0]


def test_asr_worker_transcribe_runs_the_normalizer_end_to_end(tmp_path: Path, monkeypatch):
    """全链路必须真的经过 ``normalize_segments``，否则它只是死代码。

    **桩换了一层。** 旧写法注入一个假的 ``faster_whisper.WhisperModel``，让引擎
    在进程内调它。CrispASR 是独立子进程：引擎不再 import 任何推理库，而是拼一条
    命令行去 ``subprocess.run``。所以桩打在**引擎的 ``_run``** 上——它返回的正是
    子进程会产出的那个字典（原始、未归一）。这样被测的仍然是同一件事：
    ``asr_worker.transcribe`` 有没有把引擎的裸输出过一遍归一化。
    """
    from video_workbench.infra import crispasr_runtime as rt
    from video_workbench.workers import asr_engines, asr_worker

    # 引擎在拼命令前会先 resolve 底座与权重（两条 DEPENDENCY_MISSING 都在那一步抛）。
    # 夹具把这两处都放行——这条用例测的是**归一化接没接上**，不是依赖检查。
    monkeypatch.setattr(
        rt,
        "resolve_active_runtime",
        lambda root, requested_device="auto": {
            "ok": True,
            "variant": "cpu",
            # ``executable`` 必须在：引擎把它当命令行第一项，缺了会报
            # 「CrispASR 底座未安装」——一个与底座无关的假故障。
            "executable": str(tmp_path / "crispasr.exe"),
            "gpu_devices": [],
            "reason": "",
            "needs_warmup_hint": False,
        },
    )
    monkeypatch.setattr(rt, "executable_path", lambda root, variant=None: tmp_path / "crispasr.exe")
    (tmp_path / "crispasr.exe").write_bytes(b"MZ")
    # 权重也要在位：``resolve_for_use`` 在拼命令前会核对主文件与伴生。
    for item in ("base", "silero-vad"):
        one = models_mod.spec(item)
        target = models_mod.model_file_path(tmp_path, one.name)
        target.parent.mkdir(parents=True, exist_ok=True)
        with open(target, "wb") as handle:
            handle.truncate(one.size_bytes)

    engine = asr_engines.get_engine("whisper")
    # 这是 CrispASR 会写到 ``-ojf`` 里的 JSON 形状（whisper.cpp 外壳：``transcription``
    # 包着 ``segments``，词级时间戳在 ``tokens`` 里）。
    #
    # **词边界用真空格，不用 ``\u2581``。** 那是 SentencePiece 的约定（Parakeet /
    # Qwen3 走 ``words[]`` 那条腿），whisper.cpp 的 ``tokens[]`` 里就是前导空格。
    # 拿 ``\u2581`` 喂 whisper 分支会得到一个把整句当一个词的读数——那是夹具
    # 用错了 tokenizer 约定，不是归一化坏了。
    payload = {
        "transcription": [
            {
                "offsets": {"from": 0, "to": 1000},
                "text": " Hello world ",
                "tokens": [
                    {"text": " Hello", "offsets": {"from": 0, "to": 400}},
                    {"text": " world", "offsets": {"from": 400, "to": 1000}},
                ],
            }
        ],
    }
    monkeypatch.setattr(engine, "_run", lambda *a, **k: (0, "", 0.0))
    monkeypatch.setattr(engine, "_read_output", lambda *a, **k: dict(payload))
    monkeypatch.setattr(asr_worker, "load_audio", lambda path: "decoded-audio")

    result = asr_worker.transcribe(
        {
            "audio": "a.wav",
            "engine": "whisper",
            "model": "base",
            "model_file": "m",
            "device": "cpu",
            "vad": False,
            "models_root": str(tmp_path),
        }
    )
    seg = result["segments"][0]
    assert seg["text"] == "Hello world", "段文本两端必须 strip"
    assert [w["text"] for w in seg["words"]] == [" Hello", " world"], (
        "词边界必须保住前导空格，且不许留尾随空格"
    )
    assert [w["seq"] for w in seg["words"]] == [1, 2]


# --------------------------------------- 八、Whisper 引擎消费热词（initial_prompt）


def _whisper_args(*, hotwords) -> list[str]:
    """拼一次 Whisper 族的命令行参数。

    旧写法是「注入假的 ``WhisperModel``，看引擎交给它的 ``initial_prompt`` kwarg」。
    CrispASR 不再在进程内调库——热词变成命令行开关 ``--prompt``。判据跟着挪到
    **参数列表**上：那才是子进程真正收到的东西，也是唯一还能出错的地方。
    """
    from video_workbench.workers.asr_engines.crispasr import build_crispasr_command

    return build_crispasr_command(
        {
            "engine": "whisper",
            "model": "large-v3-turbo",
            "model_file": "m.bin",
            "audio": "a.wav",
            "device": "cpu",
            "vad": False,
            "word_timestamps": False,
            "hotwords": hotwords,
        },
        {"executable": "crispasr", "variant": "cpu", "gpu_devices": []},
        out_prefix="out",
    )


def test_whisper_engine_feeds_hotwords_into_prompt(tmp_path: Path, monkeypatch):
    args = _whisper_args(hotwords=["张三", "李四"])
    assert "--prompt" in args
    assert args[args.index("--prompt") + 1] == "张三, 李四"


def test_whisper_engine_omits_prompt_when_there_are_no_hotwords(tmp_path: Path, monkeypatch):
    """空热词**不传**该开关：传空串会把 beam search 的初始上下文弄脏。"""
    args = _whisper_args(hotwords=[])
    assert "--prompt" not in args


def test_whisper_engine_backs_off_the_prompt_on_a_whole_word_boundary(tmp_path: Path, monkeypatch):
    from video_workbench.workers.asr_engines.crispasr import WHISPER_MAX_CHARS

    args = _whisper_args(hotwords=["x" * 60] * 10)
    prompt = args[args.index("--prompt") + 1]
    assert len(prompt) <= WHISPER_MAX_CHARS
    # 不许把一个词截成半个：半个词喂进 --prompt 只会带偏
    assert all(part == "x" * 60 for part in prompt.split(", "))


# ------------------------------ 九、热词变更真的会让缓存失效（handler 端到端）


def test_changing_hotwords_invalidates_the_transcript_cache(tmp_path: Path):
    from video_workbench.core import transcriber as t
    from video_workbench.infra.db import open_and_migrate
    from video_workbench.infra.repo import Repo

    repo = Repo(open_and_migrate(str(tmp_path / "wb.db")))
    root = tmp_path / "media" / "UP" / "标题"
    root.mkdir(parents=True, exist_ok=True)
    (root / "source.mp4").write_bytes(b"fake-mp4-bytes")
    project = repo.project_create(
        title="标题", up_name="UP", root_dir=str(root), stage="downloaded", status="ready"
    )
    models = tmp_path / "models"
    # 新版布局：``<models_root>/crispasr/<name>/<file>``，且伴生要在位。
    for item in ("base", "silero-vad"):
        one = models_mod.spec(item)
        target = models_mod.model_file_path(models, one.name)
        target.parent.mkdir(parents=True, exist_ok=True)
        with open(target, "wb") as handle:
            handle.truncate(one.size_bytes)

    calls: list[dict] = []

    def runner(spec, on_event, cancel):
        calls.append(dict(spec))
        payload = {
            "language": "zh",
            "duration_ms": 1000,
            "model": spec.get("model"),
            "segments": [{"id": "s1", "start_ms": 0, "end_ms": 900, "text": "第一句", "words": []}],
        }
        import json as _json

        Path(spec["out_json"]).write_text(
            _json.dumps(payload, ensure_ascii=False), encoding="utf-8"
        )
        Path(spec["out_srt"]).write_text(t.format_srt(payload["segments"]), encoding="utf-8")
        return 0

    class _FF:
        def extract_audio(self, src, dest, **_kw):
            Path(dest).parent.mkdir(parents=True, exist_ok=True)
            Path(dest).write_bytes(b"RIFF0000WAVE" + b"x" * 64)
            return Path(dest)

    handler = t.make_transcribe_handler(
        repo=repo,
        models_root=models,
        cfg=type(
            "C",
            (),
            {
                "model": "base",
                "language": "auto",
                "vad": False,
                "word_timestamps": False,
                "device": "cpu",
                "compute_type": "int8",
                "engine": "whisper",
                "hotwords": [],
            },
        )(),
        ff=_FF(),
        runner=runner,
    )

    class _Ctx:
        def progress(self, *a, **k):
            pass

        def log(self, *a, **k):
            pass

        def check_cancel(self):
            pass

        def should_cancel(self):
            return False

    handler(_Ctx(), {"project_id": project["id"]})
    # 同一份热词再跑一次必须命中缓存
    again = handler(_Ctx(), {"project_id": project["id"]})
    assert again["cached"] is True and len(calls) == 1

    # 改了热词就必须重跑：热词是影响输出的参数，拿旧结果冒充新的更糟
    handler(_Ctx(), {"project_id": project["id"], "hotwords": ["张三"]})
    assert len(calls) == 2
    assert calls[1]["hotwords"] == ["张三"]


# ------------------------------ 十、apply() 对超限热词真的报 VALIDATION


def test_apply_rejects_more_than_the_hotword_limit(tmp_path: Path):
    """apply 不许在洗的时候把第 51 条截掉——截掉就等于把校验的眼睛蒙上了。"""
    from video_workbench.config import HOTWORDS_MAX_ITEMS, WorkbenchConfig

    cfg = WorkbenchConfig.load(tmp_path / "workbench.json")
    with pytest.raises(WBError) as info:
        cfg.apply({"transcribe": {"hotwords": [f"w{i}" for i in range(HOTWORDS_MAX_ITEMS + 1)]}})
    assert info.value.code == "VALIDATION"
    assert str(HOTWORDS_MAX_ITEMS) in str(info.value)
    # 全有或全无：失败必须整体回滚，配置里不该留下半截热词
    assert cfg.transcribe.hotwords == []


def test_apply_rejects_hotwords_over_the_character_limit(tmp_path: Path):
    from video_workbench.config import HOTWORDS_MAX_CHARS, WorkbenchConfig

    cfg = WorkbenchConfig.load(tmp_path / "workbench.json")
    with pytest.raises(WBError) as info:
        cfg.apply({"transcribe": {"hotwords": ["x" * (HOTWORDS_MAX_CHARS + 1)]}})
    assert info.value.code == "VALIDATION"


def test_apply_accepts_hotwords_within_the_limit(tmp_path: Path):
    from video_workbench.config import WorkbenchConfig

    cfg = WorkbenchConfig.load(tmp_path / "workbench.json")
    cfg.apply({"transcribe": {"hotwords": "张三，李四、王五"}})
    assert cfg.transcribe.hotwords == ["张三", "李四", "王五"]


def test_load_still_silently_truncates_a_legacy_overlong_hotword_list(tmp_path: Path):
    """load 走另一条腿：旧配置里热词多几条不该让程序起不来。"""
    import json

    from video_workbench.config import HOTWORDS_MAX_ITEMS, WorkbenchConfig

    target = tmp_path / "workbench.json"
    target.write_text(
        json.dumps({"transcribe": {"hotwords": [f"w{i}" for i in range(HOTWORDS_MAX_ITEMS + 5)]}}),
        encoding="utf-8",
    )
    cfg = WorkbenchConfig.load(target)
    assert len(cfg.transcribe.hotwords) == HOTWORDS_MAX_ITEMS


# ------------------- 十一、transcribe.start 入队前就挡掉非法引擎与超限热词


def _make_service_project(service, tmp_path: Path, name: str) -> str:
    root = tmp_path / "media" / "UP" / name
    root.mkdir(parents=True, exist_ok=True)
    (root / "source.mp4").write_bytes(b"fake")
    project = service.repo.project_create(
        title=name, up_name="UP", root_dir=str(root), stage="downloaded", status="ready"
    )
    return project["id"]


def test_transcribe_start_rejects_an_unknown_engine_before_queueing(service, tmp_path):
    pid = _make_service_project(service, tmp_path, "标题E")
    submitted: list[dict] = []
    service.jobs.submit = lambda job_type, p=None, payload=None: submitted.append(payload or {})

    # dispatch 是 RPC 面：异常在这里被收成 {"ok": false, "error": {...}}，不往外抛。
    # 断言必须打在那个信封上——写成 pytest.raises 会永远不触发（真踩过）。
    out = service.dispatch("transcribe.start", {"project_ids": [pid], "engine": "whisper.cpp"})
    assert out["ok"] is False
    assert out["error"]["code"] == "VALIDATION"
    assert "whisper.cpp" in out["error"]["message"]
    # 关键：一条 job 都不许提交。否则用户会看到一条注定失败的 PROCESS_FAILED
    assert submitted == []


def test_transcribe_start_rejects_overlong_hotwords_before_queueing(service, tmp_path):
    from video_workbench.config import HOTWORDS_MAX_ITEMS

    pid = _make_service_project(service, tmp_path, "标题H")
    submitted: list[dict] = []
    service.jobs.submit = lambda job_type, p=None, payload=None: submitted.append(payload or {})

    out = service.dispatch(
        "transcribe.start",
        {
            "project_ids": [pid],
            "hotwords": [f"w{i}" for i in range(HOTWORDS_MAX_ITEMS + 1)],
        },
    )
    assert out["ok"] is False and out["error"]["code"] == "VALIDATION"
    assert submitted == [], "超限热词必须在入队前挡下来"
    # 配置也一个字都不许被改
    assert service.cfg.transcribe.hotwords == []


def test_transcribe_start_normalizes_the_engine_to_lowercase(service, tmp_path):
    pid = _make_service_project(service, tmp_path, "标题L")
    seen: list[dict] = []
    service.jobs.submit = lambda job_type, p=None, payload=None: (
        seen.append(payload or {}),
        {"id": "job_1", "type": job_type, "status": "queued", "payload": payload},
    )[1]

    service.dispatch(
        "transcribe.start",
        {"project_ids": [pid], "engine": "QWEN3-ASR", "model": "qwen3-asr-0.6b"},
    )
    assert seen[0]["engine"] == "qwen3-asr"
