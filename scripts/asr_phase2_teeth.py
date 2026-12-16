"""Phase 2 判据的牙齿驱动：把被测实现换成「看起来能跑、但少了那个保证」的版本，
断言对应那条用例必须变红。

**为什么它住在这里而不是 `%TEMP%`。** 只活在临时目录里的验证脚本等于不存在——
下一个人既不知道要跑它，也拿不到文件（`scripts/sync_mirror_sentinel.py` 同一条教训）。

**它为什么是一个 pytest 插件。** 五条牙齿要改的都是产品侧模块属性（`ensure_sherpa_onnx`、
`segment_speech_vad`、`write_hotwords_file`、`ascii_safe_path`、`demo_state`），必须在
collection 之前打上补丁——测试模块 `from … import` 的别名在 import 期就绑死了。
`pytest_configure` 正好在那个时点之前，而且按环境变量只开一条，不会互相污染。

用法（在仓库根，单进程串行）：

```powershell
$env:PYTHONIOENCODING='utf-8'
& .venv/Scripts/python.exe -u scripts/asr_phase2_teeth.py
```

自己跑全部八条，或手动指定：`WB_P2_TEETH=1..8` 配合 `-p asr_phase2_teeth`。
环境里另有本机专用 pytest 补丁时用 `WB_PYTEST_EXTRA_PLUGINS=<插件名>` 追加，
脚本本身不点名任何本机 hack。
每条腿的判据是**它该红的那条用例红了**，而不只是「有东西红了」——前者才是牙，
后者可能只是把整个文件打崩（`rc ∉ (0,1)` 那种假红）。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TARGET = "tests/wb/test_asr_phase2_parakeet.py"

#: 每条腿：(编号, 说明, 必须变红的用例名)。
TEETH: tuple[tuple[str, str, str], ...] = (
    (
        "1",
        "先 import sherpa 再 import onnxruntime（D7.4 硬坑 ① 的错顺序）",
        "test_sherpa_is_imported_after_onnxruntime",
    ),
    (
        "2",
        "去掉 VAD 段的二次定长切分（transducer 会提前截断）",
        "test_every_vad_piece_is_forced_under_the_twenty_second_ceiling",
    ),
    (
        "3",
        "热词文件用平台默认换行（Windows 上就是 CRLF，sherpa 一条也命中不了）",
        "test_hotwords_file_is_one_per_line_with_lf_only",
    ),
    (
        "4",
        "ascii_safe_path 原样返回（中文路径下 sherpa 报 Open vocab file failed）",
        "test_a_non_ascii_path_is_copied_to_an_ascii_folder",
    ),
    (
        "5",
        "英文素材缺失时不回退（en-US 首启演示整块消失）",
        "test_a_missing_english_asset_falls_back_to_the_original",
    ),
    (
        "6",
        "跨片拼接不带上一片的 end_ms 地板（相邻片边界交叠 → qc 报 overlap 红点）",
        "test_a_word_that_spills_past_the_next_slice_start_does_not_overlap",
    ),
    (
        "7",
        "段钳制只判上一段 start 不判 end（后一段可整段落进前一段的时间窗）",
        "test_a_segment_never_starts_before_the_previous_segment_ends",
    ),
    (
        "8",
        "去掉 %PUBLIC% 那一步退让（中文用户名 + 关 8.3 短名的机器热词腿必失败）",
        "test_a_non_ascii_temp_dir_falls_back_to_the_public_root",
    ),
)


def pytest_configure(config) -> None:  # noqa: ANN001 —— pytest 钩子签名固定
    """按 `WB_P2_TEETH` 把被测实现换成缺一条保证的版本。没设就什么都不做。"""
    which = str(os.environ.get("WB_P2_TEETH") or "").strip()
    if not which:
        return
    from video_workbench.core import onboard
    from video_workbench.workers.asr_engines import onnx_utils, parakeet

    if which == "1":

        def _reversed():
            import sherpa_onnx  # noqa: F401 —— 故意先 import 它
            import onnxruntime  # noqa: F401

            return sys.modules["sherpa_onnx"]

        onnx_utils.ensure_sherpa_onnx = _reversed

    elif which == "2":

        def _no_second_pass(audio, *, vad=True, max_speech_duration_s=20.0, **_kw):
            if not vad:
                return onnx_utils.chunk_audio(audio, max_speech_duration_s=max_speech_duration_s)
            out = []
            for start, stop in onnx_utils._vad_spans(
                audio,
                max_speech_duration_s=max_speech_duration_s,
                min_silence_duration_ms=600,
                min_speech_duration_ms=250,
                speech_pad_ms=200,
                sample_rate=16000,
            ):
                out.append((start, audio[int(start * 16000) : int(stop * 16000)]))
            return out

        onnx_utils.segment_speech_vad = _no_second_pass

    elif which == "3":

        def _crlf(hotwords, folder):
            items = [str(item or "").strip() for item in (hotwords or [])]
            items = [item for item in items if item]
            if not items:
                return ""
            target = Path(folder) / "hotwords.txt"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("\n".join(items) + "\n", encoding="utf-8")
            return str(target)

        parakeet.write_hotwords_file = _crlf

    elif which == "4":
        onnx_utils.ascii_safe_path = lambda path, **_kw: str(path or "")

    elif which == "5":

        def _no_fallback(language=""):
            target = onboard.demo_path(language)
            used = "en" if onboard.wants_english(language) else "zh"
            try:
                ok = target.is_file() and target.stat().st_size > 0
            except OSError:
                ok = False
            return {"available": ok, "path": str(target), "language": used}

        onboard.demo_state = _no_fallback

    elif which == "6":

        def _decode_without_floor(self, recognizer, slices, *, runtime):
            # 片内仍然单调（words_from_subword_tokens 自己会钳），但拼接时不带
            # 上一片的 end_ms —— 第 k 片末词越过第 k+1 片起点就原样留下来。
            words = []
            empty = 0
            for offset_s, samples in slices:
                stream = recognizer.create_stream()
                stream.accept_waveform(onnx_utils.SAMPLE_RATE, samples)
                recognizer.decode_stream(stream)
                result = stream.result
                got = parakeet.words_from_subword_tokens(
                    list(getattr(result, "tokens", None) or []),
                    list(getattr(result, "timestamps", None) or []),
                    list(getattr(result, "durations", None) or []),
                    offset_s=offset_s,
                )
                if not got:
                    empty += 1
                words.extend(got)
            return words, empty

        parakeet.ParakeetEngine._decode = _decode_without_floor

    elif which == "7":

        def _segments_last_start_only(words):
            groups = []
            current = []
            for word in words:
                if current:
                    span = int(word["end_ms"]) - int(current[0]["start_ms"])
                    text = parakeet.segment_text([*current, word])
                    over_span = span > parakeet.SEGMENT_MAX_SPAN_MS
                    over_chars = len(text) > parakeet.SEGMENT_MAX_CHARS
                    if over_span or over_chars:
                        groups.append(current)
                        current = [word]
                        continue
                current.append(word)
            if current:
                groups.append(current)
            out = []
            last_start = 0
            for index, group in enumerate(groups, start=1):
                start_ms = int(group[0]["start_ms"])
                end_ms = max(int(item["end_ms"]) for item in group)
                if start_ms < last_start:
                    start_ms = last_start
                if end_ms <= start_ms:
                    end_ms = start_ms + 1
                last_start = start_ms
                out.append(
                    {
                        "id": f"s{index}",
                        "start_ms": start_ms,
                        "end_ms": end_ms,
                        "text": parakeet.segment_text(group),
                        "words": [dict(item) for item in group],
                    }
                )
            return out

        parakeet.segments_from_words = _segments_last_start_only

    elif which == "8":
        # 退回到「只有三步」的那版：复制到 tmp_dir 之后就收手，没有 %PUBLIC% 那一站。
        # 判据是 ascii_safe_path 的**返回值**，所以换掉这个函数就够；换
        # public_ascii_root 没用——用例自己 monkeypatch 了它。
        def _three_legs(path, *, tmp_dir=None, name="", created=None):
            raw = str(path or "")
            if not raw:
                return ""
            if onnx_utils.is_ascii_path(raw):
                return raw
            short = onnx_utils._short_path(raw)
            if short and onnx_utils.is_ascii_path(short):
                return short
            folder = Path(tmp_dir) if tmp_dir else Path(tempfile.mkdtemp(prefix="wb-asr-ascii-"))
            folder.mkdir(parents=True, exist_ok=True)
            target = folder / (name or (uuid.uuid4().hex + (Path(raw).suffix or "")))
            shutil.copyfile(raw, target)
            copied = str(target)
            if onnx_utils.is_ascii_path(copied):
                return copied
            return onnx_utils._short_path(copied) or copied

        onnx_utils.ascii_safe_path = _three_legs

    else:
        choices = "/".join(item[0] for item in TEETH)
        raise SystemExit(f"未知的牙齿编号：{which}（可选 {choices}）")


def _extra_plugins() -> list[str]:
    """额外要加载的 pytest 插件，从环境变量 `WB_PYTEST_EXTRA_PLUGINS` 取（逗号分隔）。

    **不在受跟踪的脚本里点名某个本机补丁。** 有些机器需要额外的 site 补丁才能让
    pytest 正常建临时目录；那是那台机器的环境事实，不是这个仓库的判据，把名字写死
    在这里等于让脚本只在那一台机器上有意义。要加就 `WB_PYTEST_EXTRA_PLUGINS=a,b`。
    """
    raw = str(os.environ.get("WB_PYTEST_EXTRA_PLUGINS") or "").strip()
    if not raw:
        return []
    out: list[str] = []
    for name in (item.strip() for item in raw.split(",")):
        if name:
            out.extend(["-p", name])
    return out


def _run(number: str) -> tuple[int, list[str], list[str]]:
    """跑一条牙齿，返回（退出码, FAILED 的用例名, ERROR 的用例名）。"""
    env = dict(os.environ)
    env["WB_P2_TEETH"] = number
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    # 把 scripts/ 放到 PYTHONPATH 最前，**但保留原有的**：本机那些注入插件住在
    # %TEMP% 里，覆盖掉会让整轮在 setup 阶段就全红，读数看起来像「牙齿没牙」。
    here = str(Path(__file__).resolve().parent)
    existing = str(env.get("PYTHONPATH") or "")
    env["PYTHONPATH"] = here + (os.pathsep + existing if existing else "")
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            TARGET,
            "-q",
            "-p",
            "no:cacheprovider",
            "-p",
            "asr_phase2_teeth",
            *_extra_plugins(),
        ],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    failed: list[str] = []
    errors: list[str] = []
    for line in (proc.stdout or "").splitlines():
        if line.startswith("FAILED "):
            failed.append(line.split("::")[-1].split(" ")[0])
        elif line.startswith("ERROR "):
            errors.append(line.split("::")[-1].split(" ")[0])
    return proc.returncode, failed, errors


def main() -> int:
    """逐条跑牙齿。全部咬中返回 0，否则返回 1。"""
    red = 0
    for number, why, must_fail in TEETH:
        code, names, errors = _run(number)
        if code not in (0, 1) or errors:
            # 跑崩了（收集失败、setup 报错）不是「没红」，是这条腿没有读数。
            # 这类读数长得和「牙齿没牙」一模一样，必须分开报。
            tail = f"，ERROR {len(errors)} 条（首个：{errors[0]}）" if errors else ""
            print(f"[{number}] BROKEN rc={code}{tail} —— 这条腿没跑起来，按失败处理：{why}")
            red += 1
            continue
        if must_fail in names:
            extra = [n for n in names if n != must_fail]
            tail = f"（另有 {len(extra)} 条连带变红）" if extra else ""
            print(f"[{number}] RED ok: {must_fail}{tail} —— {why}")
        else:
            print(f"[{number}] NO TEETH: {must_fail} 没有变红 —— {why}；实际红了 {names or '无'}")
            red += 1
    print(f"\n合计 {len(TEETH)} 条牙齿，{len(TEETH) - red} 咬中，{red} 条没牙")
    return 0 if red == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
