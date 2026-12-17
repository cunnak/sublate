"""CrispASR 底座管理器与单文件下载器的离线判据（Batch 1）。

**这个文件全程不联网、不起真二进制、不碰用户目录。** 三条理由各自对应一种失效形状：

1. **不联网**：多源回退与断点续传的判据如果靠真下载，就会在没网/被墙的机器上「跳过」
   而不是「红」，而这类跳过在 CI 里长得和通过一模一样。这里把 ``urllib.request.urlopen``
   换成一个会按脚本吐响应的假实现，206/200/416 三种响应都能确定性地复现。
2. **不起真二进制**：36 MB 的 Vulkan 包不在仓库里，探活判据只能靠喂**实测输出原文**
   （见 ``DIAGNOSTICS_DUAL_GPU`` 等常量，逐字来自决策档 D1.2 的实机读数）来钉解析器。
   换掉的是 ``crispasr_runtime._spawn_diagnostics`` 这个单点，不是 ``subprocess.run``。
3. **不碰用户目录**：所有落盘都在 ``tmp_path`` 下；``models_root`` 一律由夹具现造。

判据分四组：下载器（回退/续传/取消/校验/原子落盘/URL 优先级）、解压安全（zip-slip、
包装目录剥离、缺文件）、探活解析（独显+核显/纯 CPU/超时/崩溃）、安装状态机
（auto 降级、按 SHA 认包、熔断置位与清除、状态查询）。
"""

from __future__ import annotations

import hashlib
import json
import urllib.error
import zipfile
from pathlib import Path

import pytest

from video_workbench.app.errors import WBError
from video_workbench.infra import crispasr_runtime as rt
from video_workbench.infra import http_download as hd

# ── 实测输出原文（逐字来自决策档 D1.2 的实机读数，别「顺手美化」） ──────────────
DIAGNOSTICS_DUAL_GPU = """crispasr v0.8.60 (windows-x86_64-vulkan)
ggml_backends: Vulkan,CPU
registered devices:
[0] gpu    name=Vulkan0 desc=NVIDIA GeForce RTX 4060 Laptop GPU mem=7188/7956 MiB id=0000:01:00.0
[1] igpu   name=Vulkan1 desc=AMD Radeon 780M Graphics mem=15464/16278 MiB id=?
"""

DIAGNOSTICS_CPU_ONLY = """crispasr v0.8.60 (windows-x86_64-cpu)
ggml_backends: CPU
registered devices:
[0] cpu    name=CPU0 desc=AMD Ryzen 7 7840HS mem=0/0 MiB id=?
"""


class _FakeResponse:
    """``urlopen`` 的返回值替身：只需要 ``status`` / ``headers`` / ``read`` / 上下文协议。"""

    def __init__(self, body: bytes, *, status: int = 200, headers: dict[str, str] | None = None):
        self._body = bytes(body)
        self.status = int(status)
        # ``headers=None`` ⇒ 默认带上真实 Content-Length；显式 ``{}`` ⇒ **真的没有**。
        # 写成 ``headers or {...}`` 会让 ``{}`` 也退回默认值，于是「未知体积」那条
        # 判据永远测不到——它拿到的其实是一个有 Content-Length 的响应。
        self.headers = (
            {"Content-Length": str(len(self._body))} if headers is None else dict(headers)
        )
        self._offset = 0

    def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            chunk = self._body[self._offset :]
            self._offset = len(self._body)
            return chunk
        chunk = self._body[self._offset : self._offset + size]
        self._offset += len(chunk)
        return chunk

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _ScriptedURLs:
    """按 URL 吐预设响应的假 ``urlopen``；记录每次调用，供断言 Range 头与调用次数。"""

    def __init__(self, script: dict[str, list[object]]):
        self.script = {key: list(value) for key, value in script.items()}
        self.calls: list[tuple[str, dict[str, str]]] = []

    def __call__(self, request, timeout=None):
        url = getattr(request, "full_url", str(request))
        headers = {str(k): str(v) for k, v in dict(getattr(request, "headers", {}) or {}).items()}
        # urllib 会把头名做 capitalize，断言时按小写键取值更稳。
        normalized = {key.lower(): value for key, value in headers.items()}
        self.calls.append((url, normalized))
        queue = self.script.get(url)
        if not queue:
            # 没编排的 URL 一律当成「连不上」。抛 URLError 而不是 AssertionError：
            # 下载器只把 URLError/OSError 当瞬时网络错，其它异常应当冒出来——
            # 用断言替代会让「回退那条腿」测不到，看起来像产品没回退。
            raise urllib.error.URLError(f"没为这个 URL 准备响应：{url}")
        item = queue.pop(0)
        # HTTPError **本身**就是异常类，但它是「服务端真的答了」的一种：把它 raise
        # 出来才是真实 urllib 的形状（416/404 都走这条路）。
        if isinstance(item, BaseException):
            raise item
        return item


@pytest.fixture
def fake_urlopen(monkeypatch):
    """把下载器唯一的出网点换成可编排的假实现。"""

    def install(script: dict[str, list[object]]) -> _ScriptedURLs:
        fake = _ScriptedURLs(script)
        monkeypatch.setattr(hd, "_urlopen", lambda request, timeout: fake(request, timeout))
        return fake

    return install


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ══ http_download：多源回退 ═══════════════════════════════════════════════════


def test_the_second_source_takes_over_when_the_first_one_fails(tmp_path, fake_urlopen, monkeypatch):
    """第一个源连不上 ⇒ 切第二个源并成功；结果要如实报「用了几个源」。"""
    payload = b"x" * 4096
    first, second = "https://a.invalid/f.bin", "https://b.invalid/f.bin"
    fake = fake_urlopen({second: [_FakeResponse(payload)]})
    monkeypatch.setattr(hd.time, "sleep", lambda _s: None)

    result = hd.download_file([first, second], tmp_path / "f.bin", timeout=1.0)

    assert (tmp_path / "f.bin").read_bytes() == payload
    assert result.url == second
    assert result.sources_tried == 2
    assert any("a.invalid" in item for item in result.attempts), result.attempts
    # 第一个源做了 1 + max_retries_per_url 次尝试才放弃（默认 2 ⇒ 3 次）。
    assert sum(1 for url, _h in fake.calls if url == first) == 3


def test_an_unreachable_url_raises_a_network_error_naming_every_source(
    tmp_path, fake_urlopen, monkeypatch
):
    """所有源都失败 ⇒ ``NETWORK``，detail 里逐源列原因（不许只说「失败」）。"""
    monkeypatch.setattr(hd.time, "sleep", lambda _s: None)
    fake_urlopen({})
    urls = ["https://a.invalid/f.bin", "https://b.invalid/f.bin"]

    with pytest.raises(WBError) as caught:
        hd.download_file(urls, tmp_path / "f.bin", timeout=1.0)

    assert caught.value.code == "NETWORK"
    assert "a.invalid" in caught.value.detail and "b.invalid" in caught.value.detail
    assert not (tmp_path / "f.bin").exists()


def test_an_empty_url_list_is_a_validation_error(tmp_path):
    """空源列表不许走到网络层：那是调用方的编程错，报 NETWORK 会误导排障。"""
    with pytest.raises(WBError) as caught:
        hd.download_file([], tmp_path / "f.bin")
    assert caught.value.code == "VALIDATION"


# ══ http_download：Range 续传 ═════════════════════════════════════════════════


def test_a_206_response_appends_to_the_existing_part_file(tmp_path, fake_urlopen):
    """``.part`` 已有前半截 + 服务端回 206 ⇒ 追加，不发 200 的全量。"""
    head, tail = b"a" * 2048, b"b" * 2048
    dest = tmp_path / "f.bin"
    part = tmp_path / "f.bin.part"
    part.write_bytes(head)
    url = "https://a.invalid/f.bin"
    fake = fake_urlopen({url: [_FakeResponse(tail, status=206)]})

    result = hd.download_file([url], dest, expected_bytes=len(head) + len(tail))

    assert dest.read_bytes() == head + tail
    assert result.resumed is True
    assert fake.calls[0][1].get("range") == f"bytes={len(head)}-"


def test_a_200_response_rewrites_the_part_file_instead_of_appending(tmp_path, fake_urlopen):
    """镜像不认 Range、回 200 全量 ⇒ 必须**覆盖**，否则正文变成「旧半截 + 新全量」。"""
    stale, full = b"s" * 1024, b"F" * 4096
    dest = tmp_path / "f.bin"
    (tmp_path / "f.bin.part").write_bytes(stale)
    url = "https://a.invalid/f.bin"
    fake_urlopen({url: [_FakeResponse(full, status=200)]})

    result = hd.download_file([url], dest)

    assert dest.read_bytes() == full
    assert result.bytes == len(full)
    assert not (tmp_path / "f.bin.part").exists()


def test_a_416_with_a_complete_part_file_finishes_without_redownloading(tmp_path, fake_urlopen):
    """``.part`` 体积已等于目标体积 + 服务端回 416 ⇒ 认定已下完，直接收工。"""
    payload = b"z" * 3000
    dest = tmp_path / "f.bin"
    (tmp_path / "f.bin.part").write_bytes(payload)
    url = "https://a.invalid/f.bin"
    fake_urlopen({url: [_FakeResponse(b"", status=416)]})

    result = hd.download_file([url], dest, expected_bytes=len(payload))

    assert dest.read_bytes() == payload
    assert result.bytes == len(payload)


def test_a_416_with_a_wrong_sized_part_file_restarts_from_zero(tmp_path, fake_urlopen, monkeypatch):
    """体积对不上的 416 ⇒ 清空 ``.part`` 后在同一源重下，而不是切源或放弃。"""
    payload = b"R" * 5000
    dest = tmp_path / "f.bin"
    (tmp_path / "f.bin.part").write_bytes(b"too-long" * 1000)
    url = "https://a.invalid/f.bin"
    fake = fake_urlopen({url: [_FakeResponse(b"", status=416), _FakeResponse(payload)]})
    monkeypatch.setattr(hd.time, "sleep", lambda _s: None)

    hd.download_file([url], dest, expected_bytes=len(payload))

    assert dest.read_bytes() == payload
    assert len(fake.calls) == 2
    # 第二次请求不许再带 Range（起点已归零）。
    assert "range" not in fake.calls[1][1]


def test_a_real_http_error_416_with_a_complete_part_file_finishes(tmp_path, fake_urlopen):
    """**真实 urllib 在 416 时抛 HTTPError，不返回响应对象。**

    这是审码抓到的 P1：旧实现只在 `with urlopen(...) as response` 之后判
    `response.status == 416`，那条分支在真机上永远走不到——异常先被外层的
    `except (URLError, OSError, ...)` 吞成「瞬时网络错」，于是 `.part` 既不删也不重下。
    这条用例用真的 `urllib.error.HTTPError(416)` 走那条路。
    """
    payload = b"z" * 3000
    dest = tmp_path / "f.bin"
    (tmp_path / "f.bin.part").write_bytes(payload)
    url = "https://a.invalid/f.bin"
    error = urllib.error.HTTPError(url, 416, "Range Not Satisfiable", {}, None)
    fake = fake_urlopen({url: [error]})

    result = hd.download_file([url], dest, expected_bytes=len(payload), max_retries_per_url=0)

    assert dest.read_bytes() == payload
    assert result.bytes == len(payload)
    # **必须只请求一次**：旧形状把 416 当网络错，会重试/切源；新形状认出「体积已齐」
    # 当场收工。只断言最终文件对，会让「重下成功」也通过——那条腿测的不是 416。
    assert len(fake.calls) == 1, fake.calls


def test_a_real_http_error_416_with_a_wrong_sized_part_restarts_without_range(
    tmp_path, fake_urlopen, monkeypatch
):
    """真实 416 + 体积不符 ⇒ 删 ``.part``、同源无 Range 重下（不是切源、不是放弃）。"""
    payload = b"R" * 5000
    dest = tmp_path / "f.bin"
    (tmp_path / "f.bin.part").write_bytes(b"too-long" * 1000)
    url = "https://a.invalid/f.bin"
    error = urllib.error.HTTPError(url, 416, "Range Not Satisfiable", {}, None)
    fake = fake_urlopen({url: [error, _FakeResponse(payload)]})
    monkeypatch.setattr(hd.time, "sleep", lambda _s: None)

    # ``_Retry`` 的语义是「同一源再试一次」，所以至少要给 2 次尝试（1 次重试）。
    hd.download_file([url], dest, expected_bytes=len(payload), max_retries_per_url=1)

    assert dest.read_bytes() == payload
    # 恰好两次：第一次撞 416，第二次（同源、无 Range）拿全量。旧形状会在这里
    # 把 416 吞成网络错、直接判源失败，第二次请求根本不会发生。
    assert len(fake.calls) == 2, fake.calls
    # 第二次请求必须不带 Range：`.part` 若没被删，起点会是非零。
    assert "range" not in fake.calls[1][1], fake.calls


def test_a_non_416_http_error_still_reaches_the_outer_classifier(tmp_path, fake_urlopen):
    """非 416 的 HTTPError 必须原样冒出去分类，不许被 416 那条路吃掉。"""
    url = "https://a.invalid/f.bin"
    # 每个源内会重试 ``max_retries_per_url + 1`` 次（默认 3），所以**每一次**都得吐
    # 同一个 404。只备一份的话，第二、三次会落到「没编排」的兜底 URLError 上，
    # 把要验的那条腿盖成另一种错——这是假红最常见的形状。
    attempts = 3
    fake_urlopen({url: [urllib.error.HTTPError(url, 404, "Not Found", {}, None)] * attempts})

    with pytest.raises(WBError) as caught:
        hd.download_file([url], tmp_path / "f.bin", max_retries_per_url=attempts - 1)

    assert caught.value.code == "NETWORK"
    assert "404" in caught.value.detail, caught.value.detail


# ══ http_download：取消 ═══════════════════════════════════════════════════════


def test_cancel_keeps_the_part_file_and_raises_canceled(tmp_path, fake_urlopen):
    """取消 ⇒ ``CANCELED`` + ``.part`` 留着（下次点重试要能接着下）。"""
    payload = b"c" * (hd.CHUNK_BYTES * 4)
    url = "https://a.invalid/f.bin"
    fake_urlopen({url: [_FakeResponse(payload)]})
    state = {"hits": 0}

    def cancel() -> bool:
        # 放过前几次检查，让至少一块真写进 .part：取消若发生在首块之前，
        # 「保留进度」这条断言就会退化成「.part 存在但 0 字节」。
        state["hits"] += 1
        return state["hits"] > 3

    with pytest.raises(WBError) as caught:
        hd.download_file([url], tmp_path / "f.bin", cancel=cancel)

    assert caught.value.code == "CANCELED"
    part = tmp_path / "f.bin.part"
    assert part.is_file(), "取消把 .part 删了，下次只能从 0 重下"
    assert 0 < part.stat().st_size < len(payload)
    assert not (tmp_path / "f.bin").exists()


def test_a_cancelled_download_resumes_from_where_it_stopped(tmp_path, fake_urlopen):
    """取消之后重跑，请求带 Range 且正文接得上——这才是「保留 .part」的用处。"""
    head, tail = b"h" * 1024, b"t" * 1024
    url = "https://a.invalid/f.bin"
    (tmp_path / "f.bin.part").write_bytes(head)
    fake = fake_urlopen({url: [_FakeResponse(tail, status=206)]})

    hd.download_file([url], tmp_path / "f.bin", expected_bytes=len(head) + len(tail))

    assert (tmp_path / "f.bin").read_bytes() == head + tail
    assert fake.calls[0][1].get("range") == f"bytes={len(head)}-"


# ══ http_download：SHA256 / 体积 / 原子落盘 ═══════════════════════════════════


def test_a_corrupt_payload_deletes_the_part_and_falls_back(tmp_path, fake_urlopen):
    """SHA256 不符 ⇒ 删 ``.part`` 并切下一个源（留着坏字节会让下次续传拼垃圾）。"""
    good = b"good-bytes" * 512
    bad = b"bad-bytes" * 512
    first, second = "https://a.invalid/f.bin", "https://b.invalid/f.bin"
    fake = fake_urlopen({first: [_FakeResponse(bad)], second: [_FakeResponse(good)]})

    result = hd.download_file([first, second], tmp_path / "f.bin", sha256=_sha(good))

    assert (tmp_path / "f.bin").read_bytes() == good
    assert result.url == second
    assert result.sha256 == _sha(good)
    assert not (tmp_path / "f.bin.part").exists()
    # 关键：坏字节必须**在切源之前**就删掉。否则第二个源会收到 `Range: bytes=N-`，
    # 把上一源的垃圾当成前缀拼进正式文件——而最终体积/覆盖路径可能掩盖这件事。
    assert "range" not in fake.calls[1][1], fake.calls


def test_a_short_payload_under_min_bytes_is_rejected(tmp_path, fake_urlopen):
    """小于 ``min_bytes`` ⇒ 当成坏包删掉切源，不落盘。"""
    short, ok = b"s" * 100, b"o" * 5000
    first, second = "https://a.invalid/f.bin", "https://b.invalid/f.bin"
    fake = fake_urlopen({first: [_FakeResponse(short)], second: [_FakeResponse(ok)]})

    hd.download_file([first, second], tmp_path / "f.bin", min_bytes=1000)

    assert (tmp_path / "f.bin").read_bytes() == ok
    assert "range" not in fake.calls[1][1], fake.calls


def test_a_successful_download_leaves_no_part_file(tmp_path, fake_urlopen):
    """原子落盘：成功之后目录里只剩正式文件，``.part`` 一定不残留。"""
    payload = b"p" * 2048
    url = "https://a.invalid/f.bin"
    fake_urlopen({url: [_FakeResponse(payload)]})

    hd.download_file([url], tmp_path / "sub" / "f.bin", sha256=_sha(payload))

    leftovers = sorted(p.name for p in (tmp_path / "sub").iterdir())
    assert leftovers == ["f.bin"]


def test_the_progress_callback_gets_a_final_one(tmp_path, fake_urlopen):
    """进度必须收在 1.0 上：否则进度条停在 97% 看着像卡住。"""
    payload = b"g" * (hd.CHUNK_BYTES * 3)
    url = "https://a.invalid/f.bin"
    fake_urlopen({url: [_FakeResponse(payload)]})
    seen: list[float] = []

    hd.download_file([url], tmp_path / "f.bin", progress=lambda r, _m: seen.append(r))

    assert seen and seen[-1] == 1.0


def test_progress_still_fires_when_content_length_is_unknown(tmp_path, fake_urlopen, monkeypatch):
    """**服务端不给 Content-Length 时，中间进度必须是活的。**

    这是审码抓到的 P2：``total <= 0`` 时 ``pct`` 恒为 -1，首帧 ``force=True`` 把
    ``last_pct`` 写成 -1 之后，``if pct == self.last_pct: return`` 永久短路，
    于是整段中间进度一次都不回调——界面停在 0% 直到 100%，看着像卡死。

    做法：把 ``time.monotonic`` 换成每次步进 0.2s 的假时钟，再喂一个**没有**
    ``Content-Length`` 的多块响应，断言回调次数 > 2（首 + 中间 + 尾）。
    """
    payload = b"m" * (hd.CHUNK_BYTES * 4)
    url = "https://a.invalid/f.bin"
    fake_urlopen({url: [_FakeResponse(payload, headers={})]})
    ticks = {"now": 100.0}

    def step() -> float:
        ticks["now"] += 0.2
        return ticks["now"]

    monkeypatch.setattr(hd.time, "monotonic", step)
    events: list[tuple[float, str]] = []

    hd.download_file([url], tmp_path / "f.bin", progress=lambda r, m: events.append((r, m)))

    assert (tmp_path / "f.bin").read_bytes() == payload
    # **不能只数总次数**：未知体积时中间帧的 ratio 恒为 0.0，与首帧无法区分，
    # 而 force 帧（开始/完成）本来就有 3 次——只数次数的话旧写法恰好也能凑够，
    # 判据会变成恒真。区分中间帧的唯一可靠标记是它的 message：中间帧不带消息，
    # 由 ``_ProgressGate`` 兜底成「已下载 N MB」。
    middle = [msg for _r, msg in events if msg.startswith("已下载")]
    assert middle, f"未知体积时中间进度一次都没回调：{events}"
    assert events[-1][0] == 1.0


def test_a_known_total_still_throttles_by_percent(tmp_path, fake_urlopen):
    """控制组：已知总体积时仍按百分比节流，不能因为修 P2 就变成每块都回调。"""
    payload = b"k" * (hd.CHUNK_BYTES * 4)
    url = "https://a.invalid/f.bin"
    fake_urlopen({url: [_FakeResponse(payload)]})
    seen: list[float] = []

    hd.download_file([url], tmp_path / "f.bin", progress=lambda r, _m: seen.append(r))

    # 4 块 ⇒ 百分比只走过 0/25/50/75/100 五档；再加 ``_stream_once`` 尾帧 force 一次
    # 与 ``download_file`` 收尾的「下载完成」一次，共 7 次。判据取「不超过块数 + 3」：
    # 既证明百分比节流还在（否则是每块一次再加若干），又不把某个具体档数钉死。
    assert len(seen) <= len(payload) // hd.CHUNK_BYTES + 3, seen
    assert seen[-1] == 1.0


# ══ http_download：hf_file_urls 优先级 ════════════════════════════════════════


def test_hf_urls_prefer_the_mirror_then_official(monkeypatch):
    """``mirror`` 档：hf-mirror 在前、官方在后。"""
    monkeypatch.delenv("HF_ENDPOINT", raising=False)
    urls = hd.hf_file_urls("org/repo", "a.gguf")
    assert urls == [
        "https://hf-mirror.com/org/repo/resolve/main/a.gguf",
        "https://huggingface.co/org/repo/resolve/main/a.gguf",
    ]


def test_hf_urls_flip_for_the_official_profile(monkeypatch):
    """``official`` 档：顺序反过来，但两个源都在。"""
    monkeypatch.delenv("HF_ENDPOINT", raising=False)
    urls = hd.hf_file_urls("org/repo", "a.gguf", mirror="official")
    assert urls[0].startswith("https://huggingface.co/")
    assert urls[1].startswith("https://hf-mirror.com/")


def test_an_explicit_hf_endpoint_wins_over_the_config(monkeypatch):
    """显式 ``HF_ENDPOINT`` 永远第一：那是排障时最后的手段。"""
    monkeypatch.setenv("HF_ENDPOINT", "https://my.mirror/root")
    urls = hd.hf_file_urls("org/repo", "a.gguf", mirror="official")
    assert urls[0] == "https://my.mirror/root/org/repo/resolve/main/a.gguf"


def test_extra_mirrors_are_appended_and_deduplicated(monkeypatch):
    """第二镜像位排最后，重复项去重保序。"""
    monkeypatch.delenv("HF_ENDPOINT", raising=False)
    urls = hd.hf_file_urls(
        "org/repo",
        "a.gguf",
        extra_mirrors=["https://self.host/x", "https://hf-mirror.com"],
    )
    # extra_mirrors 的语义是「另一个 HF 端点」，所以补的是 resolve 路径，不是裸文件名。
    assert urls[-1] == "https://self.host/x/org/repo/resolve/main/a.gguf"
    assert len(urls) == len(set(urls))


def test_a_template_mirror_is_formatted_with_the_filename(monkeypatch):
    """模板写法（自建 Release 常见）要填 ``{filename}``，不是傻拼。"""
    monkeypatch.delenv("HF_ENDPOINT", raising=False)
    urls = hd.hf_file_urls("org/repo", "a.gguf", extra_mirrors=["https://h/{filename}"])
    assert "https://h/a.gguf" in urls


# ══ crispasr_runtime：规格与 URL ══════════════════════════════════════════════


def test_the_locked_specs_match_the_decision_record():
    """三个变体的字节数与 SHA256 逐字对齐决策档 D1.1。"""
    assert rt.CRISPASR_VERSION == "0.8.60"
    assert rt.CRISPASR_REPO == "CrispStrobe/CrispASR"
    vulkan = rt.RUNTIME_SPECS["vulkan"]
    assert vulkan.filename == "crispasr-windows-x86_64-vulkan.zip"
    # 字段名是 ``size_bytes`` 而不是 ``bytes``（内置类型名不该当属性名）。
    assert vulkan.size_bytes == 38215129
    assert vulkan.sha256 == "2cc6efa693eb5bec9cc9bce2d46f4c9e88c6af8d851b571d1f2839358fccdb3d"
    assert vulkan.required_files == ("crispasr.exe", "ggml-vulkan.dll", "crispasr.dll")
    cpu = rt.RUNTIME_SPECS["cpu"]
    assert cpu.size_bytes == 10014052
    assert cpu.required_files == ("crispasr.exe", "openblas.dll")
    legacy = rt.RUNTIME_SPECS["cpu-legacy"]
    assert legacy.size_bytes == 9424919
    assert legacy.required_files == ("crispasr.exe",)


def test_the_persisted_variant_dict_keeps_the_bytes_key(tmp_path, monkeypatch):
    """字段改名不许改掉落盘契约：``variants[<v>]["bytes"]`` 仍必须是那个字节数。

    状态文件是跨版本读的（用户可能从旧版升上来），键名一改旧字段就读不到。
    """
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: False)
    _fake_install(
        monkeypatch,
        probe_by_variant={
            "cpu": {
                "ok": True,
                "rc": 0,
                "version": "0.8.60",
                "ggml_backends": ["CPU"],
                "gpu_devices": [],
                "timed_out": False,
                "stdout": "",
                "stderr": "",
                "error": "",
            }
        },
        downloads=[],
    )

    rt.install_runtime(tmp_path / "models", "cpu")

    state = json.loads(rt.state_path(tmp_path / "models").read_text(encoding="utf-8"))
    assert state["variants"]["cpu"]["bytes"] == 10014052


def test_runtime_urls_put_the_env_mirror_first_and_release_last(monkeypatch):
    """``WB_CRISPASR_MIRROR`` > ``extra_mirrors`` > 官方直链。"""
    monkeypatch.setenv("WB_CRISPASR_MIRROR", "https://cn.mirror/asr")
    urls = rt.runtime_urls("cpu", extra_mirrors=["https://self.host/r"])
    assert urls[0] == "https://cn.mirror/asr/crispasr-windows-x86_64-cpu.zip"
    assert urls[1] == "https://self.host/r/crispasr-windows-x86_64-cpu.zip"
    assert urls[-1] == (
        "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/"
        "crispasr-windows-x86_64-cpu.zip"
    )


def test_a_mirror_template_and_a_direct_zip_url_both_work(monkeypatch):
    """镜像项支持 ``{filename}`` 模板与完整 ``.zip`` 直链两种写法。"""
    monkeypatch.setenv("WB_CRISPASR_MIRROR", "https://h/{filename}")
    assert rt.runtime_urls("cpu")[0] == "https://h/crispasr-windows-x86_64-cpu.zip"
    monkeypatch.setenv("WB_CRISPASR_MIRROR", "https://h/exact.zip")
    assert rt.runtime_urls("cpu")[0] == "https://h/exact.zip"


def test_an_unknown_variant_is_a_validation_error():
    with pytest.raises(WBError) as caught:
        rt.spec_of("tensorrt")
    assert caught.value.code == "VALIDATION"


# ══ crispasr_runtime：安全解压 ════════════════════════════════════════════════


def _make_zip(path: Path, members: dict[str, bytes]) -> Path:
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in members.items():
            archive.writestr(name, data)
    return path


@pytest.mark.parametrize(
    "evil_name",
    [
        "../escaped.exe",
        "../../escaped.exe",
        "/absolute/escaped.exe",
        "C:/Windows/escaped.exe",
        "top/../../escaped.exe",
    ],
)
def test_zip_slip_members_never_land_outside_the_target(tmp_path, evil_name):
    """路径穿越的成员一律拒绝；包内合法成员照常解出来。"""
    archive = _make_zip(
        tmp_path / "evil.zip",
        {evil_name: b"MZ", "crispasr.exe": b"EXE", "ggml-vulkan.dll": b"DLL", "crispasr.dll": b"D"},
    )
    target = tmp_path / "out"
    target.mkdir()

    report = rt.extract_runtime_zip(archive, target)

    assert any(evil_name in item for item in report["rejected"]), report["rejected"]
    assert not (tmp_path / "escaped.exe").exists()
    assert not (tmp_path.parent / "escaped.exe").exists()
    assert (target / "crispasr.exe").read_bytes() == b"EXE"


def test_a_single_wrapper_directory_is_stripped_for_vulkan(tmp_path):
    """上游 vulkan 包的 ``crispasr-windows-x86_64-vulkan/`` 前缀要剥掉。"""
    archive = _make_zip(
        tmp_path / "v.zip",
        {
            "crispasr-windows-x86_64-vulkan/crispasr.exe": b"EXE",
            "crispasr-windows-x86_64-vulkan/ggml-vulkan.dll": b"VK",
            "crispasr-windows-x86_64-vulkan/crispasr.dll": b"CORE",
        },
    )
    target = tmp_path / "out"
    target.mkdir()

    report = rt.extract_runtime_zip(archive, target)

    assert report["stripped"] is True
    assert (target / "crispasr.exe").read_bytes() == b"EXE"
    assert (target / "ggml-vulkan.dll").read_bytes() == b"VK"
    assert not (target / "crispasr-windows-x86_64-vulkan").exists()


def test_a_single_wrapper_directory_is_stripped_for_cpu(tmp_path):
    """cpu 包的布局（``crispasr.exe`` + ``openblas.dll``）同样要剥。"""
    archive = _make_zip(
        tmp_path / "c.zip",
        {
            "crispasr-windows-x86_64-cpu/crispasr.exe": b"EXE",
            "crispasr-windows-x86_64-cpu/openblas.dll": b"BLAS",
            "crispasr-windows-x86_64-cpu/licenses/THIRD_PARTY_NOTICES.txt": b"MIT",
        },
    )
    target = tmp_path / "out"
    target.mkdir()

    rt.extract_runtime_zip(archive, target)

    assert (target / "crispasr.exe").is_file()
    assert (target / "openblas.dll").is_file()
    assert (target / "licenses" / "THIRD_PARTY_NOTICES.txt").read_bytes() == b"MIT"


def test_a_flat_archive_is_not_stripped(tmp_path):
    """没有包装目录的包不许剥：剥了会把 ``crispasr.exe`` 一起剥没。"""
    archive = _make_zip(tmp_path / "flat.zip", {"crispasr.exe": b"EXE", "openblas.dll": b"B"})
    target = tmp_path / "out"
    target.mkdir()

    report = rt.extract_runtime_zip(archive, target)

    assert report["stripped"] is False
    assert (target / "crispasr.exe").read_bytes() == b"EXE"


def test_missing_required_files_abort_the_install_and_leave_no_directory(tmp_path):
    """缺必需文件 ⇒ ``VALIDATION``，且正式目录**不许**被建出来（半截目录＝假就绪）。"""
    archive = _make_zip(
        tmp_path / "broken.zip",
        {"crispasr-windows-x86_64-cpu/crispasr.exe": b"EXE"},
    )

    with pytest.raises(WBError) as caught:
        rt._install_extracted(tmp_path / "models", "cpu", archive)

    assert caught.value.code == "VALIDATION"
    assert "openblas.dll" in caught.value.detail
    assert not rt.variant_dir(tmp_path / "models", "cpu").exists()


def test_a_good_install_replaces_a_previous_variant_atomically(tmp_path):
    """重装要原子替换旧目录，并且不留下 ``.staging-*`` / ``.previous-*`` 残骸。"""
    root = tmp_path / "models"
    old = rt.variant_dir(root, "cpu")
    old.mkdir(parents=True)
    (old / "crispasr.exe").write_bytes(b"OLD")
    (old / "openblas.dll").write_bytes(b"OLD")
    archive = _make_zip(
        tmp_path / "new.zip",
        {
            "crispasr-windows-x86_64-cpu/crispasr.exe": b"NEW",
            "crispasr-windows-x86_64-cpu/openblas.dll": b"NEW",
        },
    )

    rt._install_extracted(root, "cpu", archive)

    assert (old / "crispasr.exe").read_bytes() == b"NEW"
    leftovers = sorted(p.name for p in rt.runtime_root(root).iterdir())
    assert leftovers == ["cpu"], leftovers


# ══ crispasr_runtime：--diagnostics 解析 ══════════════════════════════════════


def test_dual_gpu_diagnostics_yield_one_dgpu_and_one_igpu():
    """实测的独显+核显输出：两台设备、各自的名字/显存/索引都要对。"""
    parsed = rt.parse_diagnostics(DIAGNOSTICS_DUAL_GPU)

    assert parsed["version"] == "0.8.60"
    assert parsed["ggml_backends"] == ["Vulkan", "CPU"]
    devices = parsed["gpu_devices"]
    assert len(devices) == 2
    dgpu, igpu = devices
    assert dgpu["kind"] == "gpu"
    assert dgpu["device_index"] == 0
    assert dgpu["name"] == "Vulkan0"
    assert dgpu["desc"] == "NVIDIA GeForce RTX 4060 Laptop GPU"
    assert (dgpu["mem_free_mb"], dgpu["mem_total_mb"]) == (7188, 7956)
    assert dgpu["device_id"] == "0000:01:00.0"
    assert igpu["kind"] == "igpu"
    assert igpu["device_index"] == 1
    assert igpu["desc"] == "AMD Radeon 780M Graphics"
    assert (igpu["mem_free_mb"], igpu["mem_total_mb"]) == (15464, 16278)


def test_cpu_only_diagnostics_yield_no_gpu_devices():
    """纯 CPU 版：后端只有 CPU，GPU 设备列表为空（降级判据就靠这个空）。"""
    parsed = rt.parse_diagnostics(DIAGNOSTICS_CPU_ONLY)
    assert parsed["version"] == "0.8.60"
    assert parsed["ggml_backends"] == ["CPU"]
    assert [d for d in parsed["gpu_devices"] if d["kind"] in ("gpu", "igpu")] == []


def test_garbage_output_parses_to_an_empty_shape_without_raising():
    """认不出来的输出不许抛：探活失败要由 ``rc`` 判，解析器不该当第二个裁判。"""
    parsed = rt.parse_diagnostics("completely unrelated output\n")
    assert parsed == {"version": "", "ggml_backends": ["CPU"], "gpu_devices": []}


def test_probe_reports_ok_false_when_the_binary_is_missing(tmp_path):
    """找不到 exe ⇒ ``ok=False`` 且带原因，不去起进程。"""
    probe = rt.probe_binary(tmp_path / "nope" / "crispasr.exe")
    assert probe["ok"] is False
    assert "找不到" in probe["error"]


def test_probe_parses_a_successful_diagnostics_run(tmp_path, monkeypatch):
    """``ok`` 只看「跑起来了」；有设备另算（CPU 变体本来就没有 GPU）。"""
    exe = tmp_path / "crispasr.exe"
    exe.write_bytes(b"MZ")
    monkeypatch.setattr(
        rt, "_spawn_diagnostics", lambda path, timeout: (0, DIAGNOSTICS_DUAL_GPU, "", False)
    )

    probe = rt.probe_binary(exe)

    assert probe["ok"] is True
    assert probe["rc"] == 0
    assert len(probe["gpu_devices"]) == 2


def test_probe_marks_a_timeout_as_not_ok(tmp_path, monkeypatch):
    """超时 ⇒ ``ok=False`` + ``timed_out=True``（不是「无设备」那种正常空）。"""
    exe = tmp_path / "crispasr.exe"
    exe.write_bytes(b"MZ")
    monkeypatch.setattr(rt, "_spawn_diagnostics", lambda path, timeout: (-9, "", "hung", True))

    probe = rt.probe_binary(exe, timeout=0.5)

    assert probe["ok"] is False
    assert probe["timed_out"] is True
    assert "超时" in probe["error"]


def test_probe_marks_a_crash_as_not_ok_and_keeps_the_last_stderr_line(tmp_path, monkeypatch):
    """崩溃退出 ⇒ ``ok=False``，错误摘要取 stderr 最后一行（给用户看的就这一句）。"""
    exe = tmp_path / "crispasr.exe"
    exe.write_bytes(b"MZ")
    stderr = "loading vulkan backend\nerror: vkCreateInstance failed (-9)\n"
    monkeypatch.setattr(rt, "_spawn_diagnostics", lambda path, timeout: (3, "", stderr, False))

    probe = rt.probe_binary(exe)

    assert probe["ok"] is False
    assert probe["rc"] == 3
    assert probe["error"] == "error: vkCreateInstance failed (-9)"


# ══ crispasr_runtime：变体选择与状态机 ════════════════════════════════════════


def test_requested_cpu_always_wins(tmp_path):
    """用户显式要 CPU ⇒ 不看硬件、不看熔断，直接 cpu。"""
    assert rt.pick_preferred_variant(tmp_path, "cpu") == "cpu"


def test_vulkan_is_preferred_when_the_loader_is_present(tmp_path, monkeypatch):
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    assert rt.pick_preferred_variant(tmp_path, "auto") == "vulkan"


def test_cpu_is_chosen_without_a_vulkan_loader(tmp_path, monkeypatch):
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: False)
    assert rt.pick_preferred_variant(tmp_path, "auto") == "cpu"


def test_the_unhealthy_flag_overrides_the_hardware_probe(tmp_path, monkeypatch):
    """熔断优先于硬件探测：否则每次都会重装一个已知跑不起来的 36 MB 包。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    rt.mark_vulkan_unhealthy(tmp_path, "vkCreateInstance failed")

    assert rt.pick_preferred_variant(tmp_path, "auto") == "cpu"
    status = rt.runtime_status(tmp_path)
    assert status["vulkan_unhealthy"] is True
    assert status["vulkan_unhealthy_reason"] == "vkCreateInstance failed"


def test_clear_vulkan_unhealthy_restores_the_vulkan_choice(tmp_path, monkeypatch):
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    rt.mark_vulkan_unhealthy(tmp_path, "boom")
    rt.clear_vulkan_unhealthy(tmp_path)

    assert rt.pick_preferred_variant(tmp_path, "auto") == "vulkan"
    assert rt.runtime_status(tmp_path)["vulkan_unhealthy"] is False


def test_mark_warmup_done_flips_the_hint(tmp_path):
    """预热标志决定转录时要不要提示「首次 6–15 秒」，所以必须能被读出来。"""
    assert rt.runtime_status(tmp_path)["first_vulkan_warmup_done"] is False
    rt.mark_vulkan_warmup_done(tmp_path)
    assert rt.runtime_status(tmp_path)["first_vulkan_warmup_done"] is True


def test_installed_detection_needs_every_required_file(tmp_path):
    """只有一个 exe、缺 dll ⇒ 不算已安装（防「解压到一半」被读成就绪）。"""
    root = tmp_path / "models"
    target = rt.variant_dir(root, "cpu")
    target.mkdir(parents=True)
    (target / "crispasr.exe").write_bytes(b"MZ")
    assert rt.is_variant_installed(root, "cpu") is False

    (target / "openblas.dll").write_bytes(b"BLAS")
    assert rt.is_variant_installed(root, "cpu") is True
    assert rt.runtime_status(root)["ready"] is True


def test_a_zero_byte_required_file_is_not_installed(tmp_path):
    """空文件不算：解压中断留下的 0 字节 dll 会让进程加载失败。"""
    root = tmp_path / "models"
    target = rt.variant_dir(root, "cpu")
    target.mkdir(parents=True)
    (target / "crispasr.exe").write_bytes(b"MZ")
    (target / "openblas.dll").write_bytes(b"")
    assert rt.is_variant_installed(root, "cpu") is False


def test_resolve_active_runtime_reports_not_installed(tmp_path, monkeypatch):
    """没装底座时返回 ``ok=False`` 而不是抛：首启要弹「需要下载」的提示。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    resolved = rt.resolve_active_runtime(tmp_path)
    assert resolved["ok"] is False
    assert resolved["variant"] == "none"
    assert resolved["reason"]


def test_resolve_active_runtime_degrades_to_the_installed_cpu(tmp_path, monkeypatch):
    """偏好 vulkan 但盘上只有 cpu ⇒ 用 cpu，并标 ``degraded=True``。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    root = tmp_path / "models"
    target = rt.variant_dir(root, "cpu")
    target.mkdir(parents=True)
    (target / "crispasr.exe").write_bytes(b"MZ")
    (target / "openblas.dll").write_bytes(b"BLAS")

    resolved = rt.resolve_active_runtime(root)

    assert resolved["ok"] is True
    assert resolved["variant"] == "cpu"
    assert resolved["preferred"] == "vulkan"
    assert resolved["degraded"] is True
    assert resolved["executable"].endswith("crispasr.exe")


def test_resolve_active_runtime_flags_the_first_vulkan_warmup(tmp_path, monkeypatch):
    """首次 Vulkan 且未预热 ⇒ ``needs_warmup_hint=True``；置位之后必须消失。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    root = tmp_path / "models"
    target = rt.variant_dir(root, "vulkan")
    target.mkdir(parents=True)
    for name in ("crispasr.exe", "ggml-vulkan.dll", "crispasr.dll"):
        (target / name).write_bytes(b"X")

    assert rt.resolve_active_runtime(root)["needs_warmup_hint"] is True
    rt.mark_vulkan_warmup_done(root)
    assert rt.resolve_active_runtime(root)["needs_warmup_hint"] is False


def _install_variant_files(models_root, variant) -> None:
    """在盘上造出一份「已安装」的变体（只写必需文件，不跑探活）。"""
    target = rt.variant_dir(models_root, variant)
    target.mkdir(parents=True, exist_ok=True)
    for name in rt.spec_of(variant).required_files:
        (target / name).write_bytes(b"X")


def test_a_quarantined_vulkan_is_never_reported_as_the_active_runtime(tmp_path, monkeypatch):
    """**熔断的 vulkan 不许以 ok=True 返回。**

    审码抓到的 P1：旧实现把 ``VARIANT_VULKAN`` 无条件放进回落链，于是「只装 vulkan +
    已熔断 + cpu 未装」会跳过 cpu 又把刚熔断的 vulkan 返回给引擎——引擎拿到的正是
    那个探活失败的可执行文件，用户看到的是「转录一点就失败」。
    """
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    root = tmp_path / "models"
    _install_variant_files(root, "vulkan")
    rt.mark_vulkan_unhealthy(root, "vkCreateInstance failed")

    resolved = rt.resolve_active_runtime(root)

    assert resolved["ok"] is False, resolved
    assert resolved["variant"] == "none"
    assert "Vulkan" in resolved["reason"] and "CPU" in resolved["reason"]
    assert "vkCreateInstance failed" in resolved["reason"]


def test_a_quarantined_vulkan_alone_is_not_a_ready_runtime(tmp_path, monkeypatch):
    """``runtime_status`` 同理：只装熔断的 vulkan ⇒ ready=False / active_variant="none"。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    root = tmp_path / "models"
    _install_variant_files(root, "vulkan")
    rt.mark_vulkan_unhealthy(root, "no devices")

    status = rt.runtime_status(root)

    assert status["ready"] is False, status
    assert status["active_variant"] == "none"
    # 盘上确实有文件，只是不能用——两个字段必须能同时表达这件事。
    assert status["installed"]["vulkan"] is True
    assert status["usable"]["vulkan"] is False


def test_installing_cpu_restores_readiness_after_a_quarantine(tmp_path, monkeypatch):
    """补装 cpu 之后立刻恢复：ok=True / variant="cpu"，且 vulkan 仍标着不可用。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    root = tmp_path / "models"
    _install_variant_files(root, "vulkan")
    rt.mark_vulkan_unhealthy(root, "no devices")
    _install_variant_files(root, "cpu")

    resolved = rt.resolve_active_runtime(root)
    status = rt.runtime_status(root)

    assert resolved["ok"] is True
    assert resolved["variant"] == "cpu"
    assert status["ready"] is True
    assert status["active_variant"] == "cpu"
    assert status["vulkan_unhealthy"] is True


def test_clearing_the_quarantine_brings_vulkan_back_as_the_choice(tmp_path, monkeypatch):
    """控制组：清熔断后 vulkan 立刻回到候选池（否则上三条可以靠「永远排除」骗过去）。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    root = tmp_path / "models"
    _install_variant_files(root, "vulkan")
    _install_variant_files(root, "cpu")
    rt.mark_vulkan_unhealthy(root, "no devices")
    rt.clear_vulkan_unhealthy(root)

    assert rt.resolve_active_runtime(root)["variant"] == "vulkan"
    assert rt.runtime_status(root)["active_variant"] == "vulkan"


def test_runtime_status_survives_a_corrupt_state_file(tmp_path):
    """状态文件坏掉 ⇒ 回落默认值，不许让设置页打不开。"""
    root = tmp_path / "models"
    rt.runtime_root(root).mkdir(parents=True)
    rt.state_path(root).write_text("{not json", encoding="utf-8")

    status = rt.runtime_status(root)

    assert status["version"] == rt.CRISPASR_VERSION
    assert status["ready"] is False
    assert status["vulkan_unhealthy"] is False


# ══ crispasr_runtime：install_runtime 的自动降级保险丝 ═══════════════════════


def _fake_install(monkeypatch, *, probe_by_variant: dict[str, dict], downloads: list[str]):
    """把「下载 + 解压 + 探活」换成记账替身，只留下状态机逻辑被测。"""

    def fake_download(models_root, variant, *, progress, cancel, extra_mirrors):
        downloads.append(variant)
        # **必须真落一个文件**：否则「消费后删除」那条判据会退化成恒真
        # （删一个不存在的路径也不抛）。
        folder = rt.runtime_root(models_root) / "_download"
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / rt.spec_of(variant).filename
        path.write_bytes(b"PK\x03\x04")
        return path

    def fake_install_extracted(models_root, variant, zip_path):
        target = rt.variant_dir(models_root, variant)
        target.mkdir(parents=True, exist_ok=True)
        for name in rt.spec_of(variant).required_files:
            (target / name).write_bytes(b"X")
        return {"files": [], "stripped": True, "rejected": []}

    def _variant_of(exe_path) -> str:
        text = str(exe_path)
        for name in sorted(rt.RUNTIME_SPECS, key=len, reverse=True):
            if f"{name}" in text:
                return name
        return ""

    def fake_probe(exe_path, timeout=15.0):
        return dict(probe_by_variant.get(_variant_of(exe_path), {}))

    monkeypatch.setattr(rt, "_download_variant", fake_download)
    monkeypatch.setattr(rt, "_install_extracted", fake_install_extracted)
    monkeypatch.setattr(rt, "probe_binary", fake_probe)


def test_auto_install_falls_back_to_cpu_when_vulkan_has_no_devices(tmp_path, monkeypatch):
    """核心保险丝：Vulkan 探活枚举不到设备 ⇒ 写 ``vulkan_unhealthy`` 并**当场**装 CPU。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    downloads: list[str] = []
    _fake_install(
        monkeypatch,
        probe_by_variant={
            "vulkan": {
                "ok": True,
                "rc": 0,
                "version": "0.8.60",
                "ggml_backends": ["Vulkan", "CPU"],
                "gpu_devices": [],
                "timed_out": False,
                "stdout": "",
                "stderr": "",
                "error": "",
            },
            "cpu": {
                "ok": True,
                "rc": 0,
                "version": "0.8.60",
                "ggml_backends": ["CPU"],
                "gpu_devices": [],
                "timed_out": False,
                "stdout": "",
                "stderr": "",
                "error": "",
            },
        },
        downloads=downloads,
    )

    result = rt.install_runtime(tmp_path / "models")

    assert downloads == ["vulkan", "cpu"], downloads
    assert result["ok"] is True
    assert result["variant"] == "cpu"
    assert result["fallback_from"] == "vulkan"
    assert result["fallback_reason"]
    assert result["vulkan_unhealthy"] is True
    state = json.loads(rt.state_path(tmp_path / "models").read_text(encoding="utf-8"))
    assert state["vulkan_unhealthy"] is True
    assert state["vulkan_unhealthy_reason"]
    assert state["active_variant"] == "cpu"


def test_auto_install_keeps_vulkan_when_devices_are_enumerated(tmp_path, monkeypatch):
    """控制组：Vulkan 探活有设备 ⇒ 不降级、不写熔断标志（否则上面那条可以靠恒降级骗过去）。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    downloads: list[str] = []
    _fake_install(
        monkeypatch,
        probe_by_variant={
            "vulkan": {
                "ok": True,
                "rc": 0,
                "version": "0.8.60",
                "ggml_backends": ["Vulkan", "CPU"],
                "gpu_devices": [{"kind": "gpu", "name": "Vulkan0", "desc": "RTX 4060"}],
                "timed_out": False,
                "stdout": "",
                "stderr": "",
                "error": "",
            }
        },
        downloads=downloads,
    )

    result = rt.install_runtime(tmp_path / "models")

    assert downloads == ["vulkan"], downloads
    assert result["variant"] == "vulkan"
    assert result["fallback_from"] == ""
    assert result["vulkan_unhealthy"] is False


def test_auto_install_falls_back_when_the_vulkan_probe_crashes(tmp_path, monkeypatch):
    """``rc != 0`` 与「无设备」是同一处置：CrispASR 的 Vulkan 版不会自己退 CPU。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    downloads: list[str] = []
    _fake_install(
        monkeypatch,
        probe_by_variant={
            "vulkan": {
                "ok": False,
                "rc": 3,
                "version": "",
                "ggml_backends": [],
                "gpu_devices": [],
                "timed_out": False,
                "stdout": "",
                "stderr": "vkCreateInstance failed",
                "error": "vkCreateInstance failed",
            },
            "cpu": {
                "ok": True,
                "rc": 0,
                "version": "0.8.60",
                "ggml_backends": ["CPU"],
                "gpu_devices": [],
                "timed_out": False,
                "stdout": "",
                "stderr": "",
                "error": "",
            },
        },
        downloads=downloads,
    )

    result = rt.install_runtime(tmp_path / "models")

    assert downloads == ["vulkan", "cpu"]
    assert result["variant"] == "cpu"
    assert result["fallback_reason"] == "vkCreateInstance failed"


def test_an_explicit_vulkan_request_does_not_silently_install_cpu(tmp_path, monkeypatch):
    """显式 ``variant="vulkan"`` 时只置熔断标志、**不**偷装 CPU：那是用户的明确选择。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    downloads: list[str] = []
    _fake_install(
        monkeypatch,
        probe_by_variant={
            "vulkan": {
                "ok": True,
                "rc": 0,
                "version": "0.8.60",
                "ggml_backends": ["Vulkan", "CPU"],
                "gpu_devices": [],
                "timed_out": False,
                "stdout": "",
                "stderr": "",
                "error": "",
            }
        },
        downloads=downloads,
    )

    result = rt.install_runtime(tmp_path / "models", "vulkan")

    assert downloads == ["vulkan"]
    assert result["ok"] is False
    assert result["variant"] == "vulkan"
    assert result["fallback_from"] == ""
    assert result["vulkan_unhealthy"] is True


def test_an_unknown_requested_variant_is_rejected_before_any_download(tmp_path):
    """拼错的变体名不许落到网络层。"""
    with pytest.raises(WBError) as caught:
        rt.install_runtime(tmp_path, "rocm")
    assert caught.value.code == "VALIDATION"


# ══ crispasr_runtime：import_runtime_zip ══════════════════════════════════════


def _write_zip_with_sha(path: Path, members: dict[str, bytes], *, pad_to: int = 0) -> str:
    """造一个 zip 并返回它的 SHA256（``pad_to`` 用来凑出与锁定值不同的字节数）。"""
    _make_zip(path, members)
    if pad_to:
        with open(path, "ab") as handle:
            handle.write(b"\0" * pad_to)
    return hd.sha256_file(path)


def test_import_rejects_a_zip_whose_sha_is_not_in_the_locked_table(tmp_path, monkeypatch):
    """认不出的包 ⇒ ``VALIDATION``，且一个字节都不许解出来。"""
    archive = _make_zip(tmp_path / "unknown.zip", {"crispasr.exe": b"MZ"})
    root = tmp_path / "models"

    with pytest.raises(WBError) as caught:
        rt.import_runtime_zip(root, archive)

    assert caught.value.code == "VALIDATION"
    assert not rt.runtime_root(root).exists()


def test_import_identifies_the_variant_by_sha_when_auto(tmp_path, monkeypatch):
    """``variant="auto"`` 按 SHA256 认包——用户手动下载后改名是常态。"""
    archive = _make_zip(
        tmp_path / "renamed.zip",
        {
            "crispasr-windows-x86_64-cpu/crispasr.exe": b"EXE",
            "crispasr-windows-x86_64-cpu/openblas.dll": b"BLAS",
        },
    )
    digest = hd.sha256_file(archive)
    root = tmp_path / "models"
    monkeypatch.setitem(rt._BY_SHA, digest, "cpu")
    monkeypatch.setattr(
        rt,
        "probe_binary",
        lambda exe, timeout=15.0: {
            "ok": True,
            "rc": 0,
            "version": "0.8.60",
            "ggml_backends": ["CPU"],
            "gpu_devices": [],
            "timed_out": False,
            "stdout": "",
            "stderr": "",
            "error": "",
        },
    )

    result = rt.import_runtime_zip(root, archive)

    assert result["variant"] == "cpu"
    assert result["sha256"] == digest
    assert rt.executable_path(root, "cpu").is_file()
    assert result["active_variant"] == "cpu"


def test_import_rejects_a_sha_mismatch_for_an_explicit_variant(tmp_path, monkeypatch):
    """显式指定变体时 SHA 必须与锁定值逐字相符。"""
    archive = _make_zip(tmp_path / "cpu.zip", {"crispasr.exe": b"MZ", "openblas.dll": b"B"})

    with pytest.raises(WBError) as caught:
        rt.import_runtime_zip(tmp_path / "models", archive, variant="cpu")

    assert caught.value.code == "VALIDATION"
    assert "校验失败" in caught.value.message


def test_a_consumed_zip_is_deleted_but_a_cancelled_one_is_not(tmp_path, monkeypatch):
    """**装成功就删掉那个 zip**（38 MB 中间产物不该永久占盘）；取消时保留。"""
    root = tmp_path / "models"
    downloads: list[str] = []
    _fake_install(monkeypatch, probe_by_variant={"cpu": _probe(True, [])}, downloads=downloads)

    # _fake_install 里的假下载返回 <root>/cpu.zip；这里让假解压真的造出文件，
    # 再看它是否被消费后删除。
    rt.install_runtime(root, "cpu")

    leftover = rt.runtime_root(root) / "_download"
    zips = sorted(p.name for p in leftover.glob("*.zip")) if leftover.exists() else []
    assert zips == [], f"已消费的 zip 没被删：{zips}"


def test_a_cancelled_install_keeps_the_part_file(tmp_path, fake_urlopen, monkeypatch):
    """取消发生在下载阶段 ⇒ ``.part`` 必须留着（下次续传），zip 也没被消费。

    URL 必须经 ``WB_CRISPASR_MIRROR`` 注入：``_download_variant`` 走的是
    ``runtime_urls`` 生成的候选链，写死一个 URL 不会命中。
    """
    payload = b"c" * (hd.CHUNK_BYTES * 4)
    url = "https://a.invalid/crispasr-windows-x86_64-cpu.zip"
    monkeypatch.setenv("WB_CRISPASR_MIRROR", url)
    fake_urlopen({url: [_FakeResponse(payload)]})
    root = tmp_path / "models"
    state = {"hits": 0}

    def cancel() -> bool:
        state["hits"] += 1
        return state["hits"] > 2

    with pytest.raises(WBError) as caught:
        rt._download_variant(root, "cpu", progress=None, cancel=cancel, extra_mirrors=())

    assert caught.value.code == "CANCELED"
    folder = rt.runtime_root(root) / "_download"
    parts = sorted(p.name for p in folder.iterdir())
    assert parts == ["crispasr-windows-x86_64-cpu.zip.part"], parts


def test_a_fallback_reuses_an_already_installed_cpu_without_downloading(tmp_path, monkeypatch):
    """**降级时盘上已有 cpu ⇒ 只探活、不重复下 10 MB。**

    审码抓到的 P2：旧实现无条件 ``_install_one(VARIANT_CPU)``，于是「vulkan 探活失败 →
    降级」每次都会重新下载同一个包，用户看到的是「重装一次就再下 10 MB」。
    """
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    root = tmp_path / "models"
    _install_variant_files(root, "cpu")
    downloads: list[str] = []
    _fake_install(
        monkeypatch,
        probe_by_variant={"vulkan": _probe(True, []), "cpu": _probe(True, [])},
        downloads=downloads,
    )

    result = rt.install_runtime(root)

    assert downloads == ["vulkan"], downloads
    assert result["variant"] == "cpu"
    assert result["reused_cpu"] is True
    assert result["fallback_from"] == "vulkan"
    assert result["ok"] is True


def test_a_fallback_downloads_cpu_when_it_is_not_installed_yet(tmp_path, monkeypatch):
    """控制组：盘上没有 cpu 时必须真下载，不能因为「复用」把降级变成空转。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    root = tmp_path / "models"
    downloads: list[str] = []
    _fake_install(
        monkeypatch,
        probe_by_variant={"vulkan": _probe(True, []), "cpu": _probe(True, [])},
        downloads=downloads,
    )

    result = rt.install_runtime(root)

    assert downloads == ["vulkan", "cpu"], downloads
    assert result["reused_cpu"] is False
    assert result["variant"] == "cpu"


def _probe(ok: bool, devices: list[dict], *, rc: int = 0, error: str = "") -> dict:
    """造一份 ``probe_binary`` 的返回值（字段与真实实现逐字一致）。"""
    return {
        "ok": ok,
        "rc": rc,
        "version": "0.8.60",
        "ggml_backends": ["Vulkan", "CPU"] if devices else ["CPU"],
        "gpu_devices": list(devices),
        "timed_out": False,
        "stdout": "",
        "stderr": error,
        "error": error,
    }


def _import_vulkan(monkeypatch, tmp_path, probe: dict, root):
    """造一个「被认成 vulkan」的 zip 并导入，探活结果由参数给定。"""
    archive = _make_zip(
        tmp_path / "v.zip",
        {
            "crispasr-windows-x86_64-vulkan/crispasr.exe": b"EXE",
            "crispasr-windows-x86_64-vulkan/ggml-vulkan.dll": b"VK",
            "crispasr-windows-x86_64-vulkan/crispasr.dll": b"CORE",
        },
    )
    digest = hd.sha256_file(archive)
    monkeypatch.setitem(rt._BY_SHA, digest, "vulkan")
    monkeypatch.setattr(rt, "probe_binary", lambda exe, timeout=15.0: dict(probe))
    return rt.import_runtime_zip(root, archive)


def test_importing_a_vulkan_zip_with_zero_devices_is_not_ok_and_quarantines(tmp_path, monkeypatch):
    """**导入的 vulkan 探活 rc=0 但零设备 ⇒ ok=False 且置熔断。**

    审码抓到的 P1：旧 ``import_runtime_zip`` 只看 ``probe["ok"]``，于是这条形状
    （驱动能加载、枚举不到卡——实测的第二种失败）会被读成导入成功，而熔断标志
    一直没置位，``pick_preferred_variant`` 下次还会选 vulkan。
    """
    root = tmp_path / "models"

    result = _import_vulkan(monkeypatch, tmp_path, _probe(True, []), root)

    assert result["ok"] is False, result
    assert result["variant"] == "vulkan"
    state = json.loads(rt.state_path(root).read_text(encoding="utf-8"))
    assert state["vulkan_unhealthy"] is True
    assert state["vulkan_unhealthy_reason"]


def test_importing_a_vulkan_zip_with_devices_is_ok_and_clears_a_previous_quarantine(
    tmp_path, monkeypatch
):
    """**先前熔断 → 导入/重装 vulkan 且探活有设备 ⇒ 熔断必须自动翻回 False。**

    这是同一条 P1 的另一半：只置位不清除会让熔断变成单向棘轮，用户换好驱动后
    重装明明成功，``pick_preferred_variant`` 仍永远返回 cpu，显卡白装。
    """
    root = tmp_path / "models"
    rt.mark_vulkan_unhealthy(root, "旧驱动挂了")
    assert rt.runtime_status(root)["vulkan_unhealthy"] is True

    devices = [{"kind": "gpu", "name": "Vulkan0", "desc": "RTX 4060", "device_index": 0}]
    result = _import_vulkan(monkeypatch, tmp_path, _probe(True, devices), root)

    assert result["ok"] is True, result
    state = json.loads(rt.state_path(root).read_text(encoding="utf-8"))
    assert state["vulkan_unhealthy"] is False
    assert state["vulkan_unhealthy_reason"] == ""


def test_reinstalling_vulkan_successfully_clears_the_quarantine(tmp_path, monkeypatch):
    """在线重装走同一条判据：探活有设备 ⇒ 清熔断，``install_runtime`` 报 ok。"""
    monkeypatch.setattr(rt, "has_vulkan_loader", lambda: True)
    root = tmp_path / "models"
    rt.mark_vulkan_unhealthy(root, "旧驱动挂了")
    downloads: list[str] = []
    devices = [{"kind": "gpu", "name": "Vulkan0", "desc": "RTX 4060", "device_index": 0}]
    _fake_install(
        monkeypatch, probe_by_variant={"vulkan": _probe(True, devices)}, downloads=downloads
    )

    result = rt.install_runtime(root, "vulkan")

    assert downloads == ["vulkan"]
    assert result["ok"] is True
    assert result["vulkan_unhealthy"] is False
    assert rt.pick_preferred_variant(root, "auto") == "vulkan"


def test_import_of_a_missing_file_is_a_validation_error(tmp_path):
    with pytest.raises(WBError) as caught:
        rt.import_runtime_zip(tmp_path, tmp_path / "nope.zip")
    assert caught.value.code == "VALIDATION"
