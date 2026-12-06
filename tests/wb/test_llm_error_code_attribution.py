"""``_llm_code`` 的归因：已经分好的码不许在出口处又揉回一句。

``infra/llm.py`` 的 ``_error_for`` 早按 HTTP 状态分好类了（401 → ``LLM_AUTH``、
400/404/422 → ``LLM_BAD_REQUEST``、超时 → ``LLM_TIMEOUT``、连不上 → ``NETWORK``），
这四个码在 ``app/errors.py`` 里都已在册、各有中文标签。但 ``service._llm_code`` 原先只放行
三个码，其余一律折成 ``LLM_ERROR`` —— 界面拿到的是一句「模型调用失败」，于是
「key 填错了」和「模型名写错了」显示成同一行字，用户没有任何下一步可走。

这份用例守两件事：

1. **该放行的四个码真的到得了载荷**（走真 ``dispatch``，不是只调私有函数）。
2. **放行是一张明确的名单，不是「只要在 ERROR_CODES 里就放」**：``LLM_RATE_LIMIT`` /
   ``LLM_BAD_RESPONSE`` 这些同样在册、但可行动性还没定的码，必须继续回落 ``LLM_ERROR``。
   没有这条控制组，「把 keep 换成 ``ERROR_CODES.keys()``」也能让上面四条全绿。
"""

from __future__ import annotations

import pytest

from video_workbench.app.errors import ERROR_CODES
from video_workbench.app.service import _llm_code
from video_workbench.infra.llm import ChatError

# ---------------------------------------------------------------- 名单本身

#: 这四个码是 infra 侧真会抛、且界面对每一种都有不同下一步的。
RELEASED = ("LLM_AUTH", "LLM_BAD_REQUEST", "LLM_TIMEOUT", "NETWORK")

#: 原先就在名单里的三个，不许因为这次放开而被挤掉。
ALREADY_RELEASED = ("LLM_NOT_CONFIGURED", "LLM_FORBIDDEN", "LLM_EMPTY")


@pytest.mark.parametrize("code", RELEASED)
def test_a_classified_code_survives_the_exit(code):
    """401 / 400 / 超时 / 连不上：码必须原样出来，不许折。"""
    exc = ChatError(code, "原始文案", "原始 detail")
    assert _llm_code(exc) == code


@pytest.mark.parametrize("code", ALREADY_RELEASED)
def test_the_three_original_codes_are_not_crowded_out(code):
    """放开名单时最容易踩的是「新加的写进去、旧的漏了」。"""
    assert _llm_code(ChatError(code, "原始文案", "")) == code


@pytest.mark.parametrize("code", ("LLM_RATE_LIMIT", "LLM_BAD_RESPONSE", "LLM_UPSTREAM"))
def test_a_registered_but_unreleased_code_still_falls_back(code):
    """控制组：在册 ≠ 放行。把 keep 换成 ERROR_CODES 就能让这里变红。"""
    assert code in ERROR_CODES, "这条用例的前提是这些码确实在册"
    assert _llm_code(ChatError(code, "原始文案", "")) == "LLM_ERROR"


def test_an_unregistered_code_falls_back_too():
    """连 ERROR_CODES 都不认识的码：兜底，且不许抛 ValueError。

    ``ChatError`` 的基类 ``WBError.__init__`` 遇到未知码会当场抛 ``ValueError``，
    所以这条用一个只有 ``code`` 属性的普通异常 —— 真实世界里那是别的实现，
    不是 ChatError。
    """

    class OtherClientError(Exception):
        code = "SOMETHING_NEW"

    assert _llm_code(OtherClientError("x")) == "LLM_ERROR"


def test_a_missing_code_is_llm_error():
    """没有 ``code`` 属性的异常（老实现 / 桩）不许让出口崩在 getattr 上。"""
    assert _llm_code(RuntimeError("没有 code")) == "LLM_ERROR"


# ---------------------------------------------------------------- 走真 dispatch


class StubModelsClient:
    """只实现 ``llm_models`` 真正会碰的那三个属性。"""

    provider_name = "默认服务商"
    base_url = "http://stub.local/v1"

    def __init__(self, error: Exception) -> None:
        self.error = error

    def list_models(self):
        raise self.error


@pytest.mark.parametrize("code", RELEASED)
def test_the_code_reaches_the_rpc_payload(service, monkeypatch, code):
    """这条才是界面看得见的那一环：码必须出现在 ``error.code`` 上。

    只调 ``_llm_code`` 证明不了它接在出口上 —— 私有函数改对了、调用点还用着
    字面量 ``"LLM_ERROR"`` 的话，上一组全绿而用户什么都没变。
    """
    stub = StubModelsClient(ChatError(code, "原始文案", "原始 detail"))
    monkeypatch.setattr(service, "_llm_client", lambda task="": stub)

    out = service.dispatch("llm.models", {})

    assert out["ok"] is False
    assert out["error"]["code"] == code
    # 载荷里的 message 是 `str(exc)`，而 `WBError.__str__` 逐字是 `[{code}] {message}`
    # —— 这个前缀是既有形状，不是这次改动带来的，断言照它写而不是照裸文案写。
    assert out["error"]["message"] == f"[{code}] 原始文案"
    assert out["error"]["detail"] == "原始 detail"


def test_the_unreleased_code_reaches_the_payload_as_llm_error(service, monkeypatch):
    """控制组的端到端版：``LLM_RATE_LIMIT`` 到界面仍然是 ``LLM_ERROR``。"""
    stub = StubModelsClient(ChatError("LLM_RATE_LIMIT", "被限流了", "429"))
    monkeypatch.setattr(service, "_llm_client", lambda task="": stub)

    out = service.dispatch("llm.models", {})

    assert out["ok"] is False
    assert out["error"]["code"] == "LLM_ERROR"
    # 文案不许跟着码一起丢：用户看不到码的时候，那句话是唯一的线索。
    # 注意这里的不对称是**既有**的、这次不改：code 折成了 LLM_ERROR，而 message
    # 仍是 `str(exc)` ⇒ 文本里还带着 `[LLM_RATE_LIMIT]`。真要统一得动 service 的
    # `str(exc)`，那是另一笔；这条只钉「码回落、文案不丢」。
    assert out["error"]["message"] == "[LLM_RATE_LIMIT] 被限流了"


@pytest.mark.parametrize("code", RELEASED)
def test_the_released_code_is_a_known_error_code(code):
    """放行的码必须在 ``ERROR_CODES`` 里，否则 ``WBError`` 会当场抛 ValueError。"""
    assert code in ERROR_CODES


@pytest.mark.parametrize("code", RELEASED)
def test_the_released_codes_keep_their_chinese_label(code):
    """界面查的就是这张表的中文标签；空标签等于把码又变回一句空话。"""
    assert ERROR_CODES[code].strip()
