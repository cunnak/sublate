"""Qwen3-ForcedAligner-0.6B 纯 ONNX 词级对齐与降级插值（Phase 3）。

**这一层存在的理由。** Qwen3-ASR 1.7B / 0.6B 本身只吐文本（带自然标点），不出词级
时间戳；下游的 ``core/subtitle_split.py`` 与 ``core/subtitles.py`` 强依赖
``words[{start_ms, end_ms, text, seq}]``。这里用纯 ``numpy`` 128-bin Whisper log-mel
+ 现网 CPU ``onnxruntime`` + 现网 ``tokenizers`` 直接运行
``valoomba/Qwen3-ForcedAligner-0.6B-ONNX``（零 PyTorch、零 transformers）。

**两条工程纪律：**

1. **模块顶层不 import 可选依赖**（``numpy`` / ``onnxruntime`` / ``tokenizers`` 全部在
   函数或方法内部懒加载），避免只跑 Whisper 的环境因顶层导入失败而不可用。
2. **只对单条 VAD 语音段切片对齐**，绝不传入整条音频或到文件末尾的窗口（D7.4 硬坑 ②：
   整段喂入 RTF 会飙升 9.5 倍至 3.66）。单切片对齐空结果或异常时按字数线性插值补齐并打
   ``qa_flags: ["unaligned_words"]``，绝不丢词、不拖垮整条任务（D5.3）。
"""

from __future__ import annotations

import re
import unicodedata
from pathlib import Path
from typing import Any, Sequence

from ...app.errors import WBError
from .base import normalize_word_text

#: 伴生组件登记名（与 ``infra/model_catalog.py`` 同源）。
ALIGNER_COMPONENT_ID = "qwen3-forced-aligner-0.6b"

#: 伴生目录内的必需相对路径。
ALIGNER_MODEL_RELPATH = "onnx/model_q4.onnx"
ALIGNER_TOKENIZER_RELPATH = "tokenizer.json"

#: 词级时间戳未经对齐器产出（线性插值估算）时写入的质检标记（D5.3）。
UNALIGNED_FLAG = "unaligned_words"

#: Qwen3-ForcedAligner-0.6B 协议常量（来自 Phase 0 实测核验）。
TS_TOKEN_ID = 151705
TS_SEG_MS = 80.0
AUDIO_PAD_ID = 151676
AUDIO_START_ID = 151669
AUDIO_END_ID = 151670

SAMPLE_RATE = 16000
N_FFT = 400
HOP_LENGTH = 160
N_MELS = 128
MIN_WORD_MS = 20

#: 仅作为前置开括号/开引号的标点（不含语义歧义的直引号）。
_OPENING_PUNCT = frozenset("(“‘（《【[「『<〈")

#: 缓存 Mel 滤波器组，避免每个切片重复计算三角矩阵。
_MEL_CACHE: dict[tuple[int, int, int], Any] = {}


# ---------------------------------------------------------------------------
# 128-bin Whisper log-mel（纯 numpy）
# ---------------------------------------------------------------------------


def _mel_filters(
    sr: int = SAMPLE_RATE,
    n_fft: int = N_FFT,
    n_mels: int = N_MELS,
) -> Any:
    """Slaney-scale Whisper Mel 滤波器组，返回 float32 ``[n_mels, n_fft // 2 + 1]``。"""
    key = (int(sr), int(n_fft), int(n_mels))
    cached = _MEL_CACHE.get(key)
    if cached is not None:
        return cached

    import numpy as np

    fftfreqs = np.fft.rfftfreq(n=n_fft, d=1.0 / float(sr))
    mels = np.linspace(0.0, 45.245640471924965, n_mels + 2)
    f_min = 0.0
    f_sp = 200.0 / 3.0
    freqs = f_min + f_sp * mels
    min_log_hz = 1000.0
    min_log_mel = (min_log_hz - f_min) / f_sp
    logstep = float(np.log(6.4)) / 27.0
    log_t = mels >= min_log_mel
    freqs[log_t] = min_log_hz * np.exp(logstep * (mels[log_t] - min_log_mel))

    fdiff = np.diff(freqs)
    ramps = freqs.reshape(-1, 1) - fftfreqs.reshape(1, -1)
    lower = -ramps[:-2] / np.expand_dims(fdiff[:-1], axis=1)
    upper = ramps[2:] / np.expand_dims(fdiff[1:], axis=1)
    weights = np.maximum(np.zeros_like(lower), np.minimum(lower, upper))
    enorm = 2.0 / (freqs[2 : n_mels + 2] - freqs[:n_mels])
    weights *= np.expand_dims(enorm, axis=1)
    result = weights.astype(np.float32)
    _MEL_CACHE[key] = result
    return result


def logmel(
    wav: Any,
    *,
    n_fft: int = N_FFT,
    hop: int = HOP_LENGTH,
    sr: int = SAMPLE_RATE,
    n_mels: int = N_MELS,
) -> Any:
    """纯 numpy 提取 Whisper 128-bin log-mel 特征，返回 float32 ``[frames, n_mels]``。

    防御空音频与极短音频（``<= n_fft // 2``，如 ``< 200`` 采样）：
    * 空音频直接返回 ``(0, n_mels)``，不触发 ``np.pad(..., mode="reflect")`` 报错；
    * 极短音频改用零填充并补齐至少 2 帧 STFT 所需长度，避免 ``reflect`` 越界或
      ``spec[:-1]`` 退化为空导致 ``log.max()`` 抛 ``ValueError``。
    """
    import numpy as np

    arr = np.asarray(wav, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return np.zeros((0, n_mels), dtype=np.float32)

    window = np.hanning(n_fft + 1)[:-1].astype(np.float32)
    pad = n_fft // 2
    if arr.size <= pad:
        # 至少补到 n_fft + hop，保证 n_frames >= 2，去掉尾帧后仍有 >= 1 帧特征。
        right_pad = max(pad, n_fft + hop - pad - int(arr.size))
        padded = np.pad(arr, (pad, right_pad), mode="constant")
    else:
        padded = np.pad(arr, (pad, pad), mode="reflect")

    n_frames = 1 + (len(padded) - n_fft) // hop
    if n_frames < 2:
        need = (n_fft + hop) - len(padded)
        padded = np.pad(padded, (0, max(1, need)), mode="constant")
        n_frames = 1 + (len(padded) - n_fft) // hop

    idx = np.arange(n_fft)[None, :] + hop * np.arange(n_frames)[:, None]
    frames = padded[idx] * window
    spec = np.fft.rfft(frames, n=n_fft, axis=-1)
    mag = np.abs(spec[:-1, :]) ** 2
    mel = mag @ _mel_filters(sr=sr, n_fft=n_fft, n_mels=n_mels).T
    log_spec = np.log10(np.clip(mel, a_min=1e-10, a_max=None))
    log_spec = np.maximum(log_spec, log_spec.max() - 8.0)
    log_spec = (log_spec + 4.0) / 4.0
    return log_spec.astype(np.float32)


def feat_out_len(length: int) -> int:
    """Qwen3 音频前端卷积下采样后的 audio token 数量（每 100 帧折成 13 个 token）。"""
    total = int(length)
    if total <= 0:
        return 0
    leave = total % 100
    if leave == 0:
        return (total // 100) * 13
    feat = (leave - 1) // 2 + 1
    return ((feat - 1) // 2 + 1 - 1) // 2 + 1 + (total // 100) * 13


# ---------------------------------------------------------------------------
# 词表切分、LIS 时间戳修复与标点回映
# ---------------------------------------------------------------------------


def is_kept(ch: str) -> bool:
    """对齐器词表保留的字符：字母、数字与撇号 ``'``。"""
    if not ch:
        return False
    if ch == "'":
        return True
    cat = unicodedata.category(ch)
    return cat.startswith("L") or cat.startswith("N")


def clean_token(tok: str) -> str:
    return "".join(ch for ch in str(tok or "") if is_kept(ch))


def is_cjk(ch: str) -> bool:
    if not ch:
        return False
    code = ord(ch)
    return (
        0x4E00 <= code <= 0x9FFF
        or 0x3400 <= code <= 0x4DBF
        or 0x20000 <= code <= 0x2A6DF
        or 0x2A700 <= code <= 0x2B73F
        or 0x2B740 <= code <= 0x2B81F
        or 0x2B820 <= code <= 0x2CEAF
        or 0xF900 <= code <= 0xFAFF
    )


def split_seg(seg: str) -> list[str]:
    """把一个非空白片段按 CJK 单字 / 拉丁连续词切开。"""
    out: list[str] = []
    buf: list[str] = []
    for ch in seg:
        if is_cjk(ch):
            if buf:
                out.append("".join(buf))
                buf = []
            out.append(ch)
        else:
            buf.append(ch)
    if buf:
        out.append("".join(buf))
    return out


def word_list_of(text: str) -> list[str]:
    """与 Qwen3ForceAlignProcessor 同构的词列表，供对齐器构造 ``<timestamp>`` 序列。"""
    toks: list[str] = []
    for seg in str(text or "").split():
        cleaned = clean_token(seg)
        if cleaned:
            toks.extend(split_seg(cleaned))
    return toks


def _extract_word_spans(raw_text: str) -> list[tuple[str, int, int]]:
    """返回与 ``word_list_of(raw_text)`` 逐项对应的 ``(clean_word, raw_start, raw_end)``。"""
    text = str(raw_text or "")
    spans: list[tuple[str, int, int]] = []
    for match in re.finditer(r"\S+", text):
        kept: list[tuple[int, str]] = [
            (pos, text[pos]) for pos in range(match.start(), match.end()) if is_kept(text[pos])
        ]
        if not kept:
            continue
        buf: list[tuple[int, str]] = []
        for pos, ch in kept:
            if is_cjk(ch):
                if buf:
                    word = "".join(c for _, c in buf)
                    spans.append((word, buf[0][0], buf[-1][0] + 1))
                    buf = []
                spans.append((ch, pos, pos + 1))
            else:
                buf.append((pos, ch))
        if buf:
            word = "".join(c for _, c in buf)
            spans.append((word, buf[0][0], buf[-1][0] + 1))
    return spans


def _split_gap(gap: str) -> tuple[str, str, bool]:
    """把两个词之间的原始间隙拆成 ``(归附前词标点, 归附后词标点, 是否含空白)``。"""
    if not gap:
        return "", "", False
    if re.search(r"\s", gap):
        before, after = re.split(r"\s+", gap, maxsplit=1)
        after_clean = re.sub(r"\s+", "", after)
        # 若空白前的尾部带有明确开括号（如 "（ "），仍归附给后词。
        cut = len(before)
        while cut > 0 and before[cut - 1] in _OPENING_PUNCT:
            cut -= 1
        return before[:cut], before[cut:] + after_clean, True

    cut = len(gap)
    while cut > 0 and gap[cut - 1] in _OPENING_PUNCT:
        cut -= 1
    return gap[:cut], gap[cut:], False


def punctuated_tokens_of(raw_text: str) -> list[tuple[str, str]]:
    """把带标点原文拆成与 ``word_list_of`` 逐项对应的 ``(clean_word, display_word)``。

    * 标点归附相邻词（闭标点跟前词，开括号/开引号跟后词，段首/段尾标点不丢）；
    * 拉丁词保留前导空格（当原文词前存在空白时），CJK 词无边界空格；
    * 与 ``base.normalize_word_text`` 同口径，保证 ``"".join(display)`` 贴合原文并让
      ``subtitle_split`` 命中精确对齐路径。
    """
    text = str(raw_text or "")
    spans = _extract_word_spans(text)
    if not spans:
        return []

    displays = [text[start:end] for _clean, start, end in spans]

    prefix = text[: spans[0][1]].lstrip()
    if prefix:
        displays[0] = prefix + displays[0]

    suffix = text[spans[-1][2] :].rstrip()
    if suffix:
        displays[-1] = displays[-1] + suffix

    for idx in range(len(spans) - 1):
        gap = text[spans[idx][2] : spans[idx + 1][1]]
        left_punct, right_punct, has_space = _split_gap(gap)
        if left_punct:
            displays[idx] = displays[idx] + left_punct
        if right_punct:
            displays[idx + 1] = right_punct + displays[idx + 1]
        if has_space and not is_cjk(spans[idx + 1][0][:1]):
            displays[idx + 1] = " " + displays[idx + 1]

    out: list[tuple[str, str]] = []
    for (clean_word, _s, _e), disp in zip(spans, displays):
        norm = normalize_word_text(disp)
        out.append((clean_word, norm or clean_word))
    return out


def fix_timestamp(data: Sequence[float | int]) -> list[int]:
    """用最长非递减子序列（LIS）修复对齐器偶发的乱序时间戳；防御空输入。"""
    vals = [float(x) for x in (data or ())]
    n = len(vals)
    if n == 0:
        return []
    if n == 1:
        return [max(0, int(round(vals[0])))]

    dp = [1] * n
    parent = [-1] * n
    for i in range(1, n):
        for j in range(i):
            if vals[j] <= vals[i] and dp[j] + 1 > dp[i]:
                dp[i] = dp[j] + 1
                parent[i] = j

    max_len = max(dp)
    max_idx = dp.index(max_len)
    lis: list[int] = []
    cur = max_idx
    while cur != -1:
        lis.append(cur)
        cur = parent[cur]
    lis.reverse()

    normal = [False] * n
    for idx in lis:
        normal[idx] = True

    res = list(vals)
    i = 0
    while i < n:
        if not normal[i]:
            j = i
            while j < n and not normal[j]:
                j += 1
            cnt = j - i
            lv: float | None = None
            for k in range(i - 1, -1, -1):
                if normal[k]:
                    lv = res[k]
                    break
            rv: float | None = None
            for k in range(j, n):
                if normal[k]:
                    rv = res[k]
                    break
            if cnt <= 2:
                for k in range(i, j):
                    if lv is None:
                        res[k] = rv if rv is not None else 0.0
                    elif rv is None:
                        res[k] = lv
                    else:
                        res[k] = lv if (k - (i - 1)) <= (j - k) else rv
            else:
                if lv is not None and rv is not None:
                    step = (rv - lv) / (cnt + 1)
                    for k in range(i, j):
                        res[k] = lv + step * (k - i + 1)
                elif lv is not None:
                    for k in range(i, j):
                        res[k] = lv
                elif rv is not None:
                    for k in range(i, j):
                        res[k] = rv
            i = j
        else:
            i += 1
    return [max(0, int(round(x))) for x in res]


def map_aligned_words_to_text(
    raw_text: str,
    aligned_items: Sequence[dict[str, Any]],
    *,
    offset_s: float = 0.0,
) -> list[dict[str, Any]]:
    """将 Aligner 产出的相对秒词表回映回带标点原文，并叠加切片 ``offset_s``。

    若 ``aligned_items`` 长度与原文词表不一致，返回空表，交由调用方触发线性插值兜底，
    绝不静默丢词或错位挂标点。
    """
    tokens = punctuated_tokens_of(raw_text)
    if not tokens or len(aligned_items) != len(tokens):
        return []
    out: list[dict[str, Any]] = []
    for (_clean, display), item in zip(tokens, aligned_items):
        start_s = float(item.get("start_time", 0.0) or 0.0) + float(offset_s)
        end_s = float(item.get("end_time", start_s) or 0.0) + float(offset_s)
        start_ms = max(0, int(round(start_s * 1000.0)))
        end_ms = max(0, int(round(end_s * 1000.0)))
        if end_ms <= start_ms:
            end_ms = start_ms + MIN_WORD_MS
        out.append({"start_ms": start_ms, "end_ms": end_ms, "text": display})
    return out


def interpolate_words(
    raw_text: str,
    start_ms: int,
    end_ms: int,
    *,
    qa_flag: str = UNALIGNED_FLAG,
) -> list[dict[str, Any]]:
    """按字数线性插值生成词级时间戳，并打上 ``qa_flags``（D5.3 降级兜底）。

    与正常对齐路径共用 ``punctuated_tokens_of``，保证降级时也完整保留自然标点与空格规则。
    """
    text = str(raw_text or "").strip()
    if not text:
        return []

    tokens = punctuated_tokens_of(text)
    flags = [qa_flag] if qa_flag else []

    if not tokens:
        # 极少数只含符号/标点的非空输出：保成单条，不丢原文。
        s0 = max(0, int(start_ms))
        e0 = max(s0 + 1, int(end_ms))
        row: dict[str, Any] = {"start_ms": s0, "end_ms": e0, "text": text}
        if flags:
            row["qa_flags"] = list(flags)
        return [row]

    weights = [max(1, len(clean_word)) for clean_word, _disp in tokens]
    total_weight = sum(weights)
    base_start = max(0, int(start_ms))
    base_end = max(base_start + len(tokens), int(end_ms))
    span = base_end - base_start

    out: list[dict[str, Any]] = []
    cum = 0
    cursor = base_start
    for (_clean, display), weight in zip(tokens, weights):
        w_start = base_start + (span * cum) // total_weight
        cum += weight
        w_end = base_start + (span * cum) // total_weight
        if w_start < cursor:
            w_start = cursor
        if w_end <= w_start:
            w_end = w_start + 1
        cursor = w_end
        row = {"start_ms": w_start, "end_ms": w_end, "text": display}
        if flags:
            row["qa_flags"] = list(flags)
        out.append(row)
    return out


# ---------------------------------------------------------------------------
# 伴生目录校验与 ONNX 会话封装
# ---------------------------------------------------------------------------


def validate_aligner_dir(aligner_dir: str | Path | None) -> Path:
    """在 ASR 推理前校验伴生对齐器文件是否齐全，缺失即抛 ``DEPENDENCY_MISSING``。"""
    raw = str(aligner_dir or "").strip()
    if not raw:
        raise WBError(
            "DEPENDENCY_MISSING",
            f"缺少伴生对齐模型：{ALIGNER_COMPONENT_ID}",
            f"缺：{ALIGNER_COMPONENT_ID}（未提供伴生模型路径），请到设置页重新下载 Qwen3 模型",
        )
    root = Path(raw)
    missing: list[str] = []
    for rel in (ALIGNER_MODEL_RELPATH, ALIGNER_TOKENIZER_RELPATH):
        target = root.joinpath(*rel.split("/"))
        try:
            if not target.is_file() or target.stat().st_size <= 0:
                missing.append(rel)
        except OSError:
            missing.append(rel)
    if missing:
        raise WBError(
            "DEPENDENCY_MISSING",
            f"缺少伴生对齐模型：{ALIGNER_COMPONENT_ID}",
            f"缺：{ALIGNER_COMPONENT_ID} 的必需文件 {', '.join(missing)}（目录：{root}）",
        )
    return root


class Qwen3ForcedAligner:
    """``valoomba/Qwen3-ForcedAligner-0.6B-ONNX`` 纯 CPU ONNX 会话封装。"""

    def __init__(
        self,
        model_dir: str | Path,
        *,
        threads: int = 4,
        model_relpath: str = ALIGNER_MODEL_RELPATH,
    ) -> None:
        import onnxruntime as ort
        from tokenizers import Tokenizer

        root = Path(str(model_dir))
        model_path = root.joinpath(*model_relpath.split("/"))
        tok_path = root.joinpath(*ALIGNER_TOKENIZER_RELPATH.split("/"))

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, int(threads))
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        self._session: Any = ort.InferenceSession(
            str(model_path),
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )
        try:
            self._tokenizer: Any = Tokenizer.from_file(str(tok_path))
        except Exception:
            # 极端编码环境下回退由 Python 读取 UTF-8 原文再交给 Rust 解析。
            self._tokenizer = Tokenizer.from_str(tok_path.read_text(encoding="utf-8"))
        self.model_path = model_path

    def __enter__(self) -> "Qwen3ForcedAligner":
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()

    def close(self) -> None:
        """显式释放 ONNX 会话与分词器引用，配合 ``gc.collect()`` 回收峰值内存。"""
        self._session = None
        self._tokenizer = None

    def align(self, wav: Any, text: str) -> list[dict[str, Any]]:
        """对单条 VAD 语音段切片与对应文本执行强制对齐，返回相对秒词表。"""
        if self._session is None or self._tokenizer is None:
            raise RuntimeError("Qwen3ForcedAligner 会话已关闭")

        words = word_list_of(text)
        if not words:
            return []

        import numpy as np

        feats = logmel(wav)
        frames = int(feats.shape[0])
        if frames <= 0:
            return []

        n_audio = feat_out_len(frames)
        inner = "<timestamp><timestamp>".join(words) + "<timestamp><timestamp>"
        encoded = self._tokenizer.encode(inner, add_special_tokens=False)
        ids = [AUDIO_START_ID] + [AUDIO_PAD_ID] * n_audio + [AUDIO_END_ID] + list(encoded.ids)

        input_ids = np.array([ids], dtype=np.int64)
        attention_mask = np.ones_like(input_ids)
        feature_attention_mask = np.ones((1, frames), dtype=np.int32)
        input_features = np.ascontiguousarray(feats.T)[None, :, :].astype(np.float32)

        logits = self._session.run(
            None,
            {
                "input_ids": input_ids,
                "attention_mask": attention_mask,
                "input_features": input_features,
                "feature_attention_mask": feature_attention_mask,
            },
        )[0]

        out_ids = logits[0].argmax(-1)
        mask = input_ids[0] == TS_TOKEN_ID
        raw_ts = [int(v) for v in out_ids[mask]]
        fixed = fix_timestamp(raw_ts)
        if len(fixed) < len(words) * 2:
            return []

        items: list[dict[str, Any]] = []
        for idx, word in enumerate(words):
            start_s = round(fixed[idx * 2] * TS_SEG_MS / 1000.0, 3)
            end_s = round(fixed[idx * 2 + 1] * TS_SEG_MS / 1000.0, 3)
            items.append({"text": word, "start_time": start_s, "end_time": end_s})
        return items
