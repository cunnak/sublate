"""ChatClient 的解析与空正文守卫。"""

from __future__ import annotations

import json

import pytest

from video_workbench.infra.llm import ChatClient


def make(transport):
    return ChatClient(
        base_url="http://127.0.0.1:3425/v1",
        api_key="magpie",
        model="auto/hy4-preview",
        transport=transport,
    )


def reply(content: str, **extra) -> str:
    data = {
        "id": "x",
        "object": "chat.completion",
        "choices": [
            {
                "index": 0,
                "finish_reason": extra.pop("finish", "stop"),
                "message": {"role": "assistant", "content": content, **extra},
            }
        ],
        "usage": {},
    }
    return json.dumps(data, ensure_ascii=False)


def test_plain_content() -> None:
    client = make(lambda url, body, headers, timeout: (200, reply("收到")))
    assert client.chat([{"role": "user", "content": "hi"}]) == "收到"


def test_segmented_content_joined() -> None:
    body = json.dumps(
        {
            "choices": [
                {
                    "finish_reason": "stop",
                    "message": {
                        "content": [
                            {"type": "text", "text": "前半"},
                            {"type": "text", "text": "后半"},
                        ]
                    },
                }
            ]
        },
        ensure_ascii=False,
    )
    client = make(lambda url, b, headers, timeout: (200, body))
    assert client.chat([{"role": "user", "content": "hi"}]) == "前半后半"


def test_empty_content_from_reasoning_model_is_an_error() -> None:
    """magpie 的 auto/* 在 max_tokens 太小时：content=null、全给 reasoning_content。

    以前这里返回空串，上层（总结、翻译）会把它当成功结果写进库里。
    """
    body = json.dumps(
        {
            "choices": [
                {
                    "finish_reason": "length",
                    "message": {
                        "role": "assistant",
                        "content": None,
                        "reasoning_content": "We need answer user ...",
                    },
                }
            ],
            "usage": {
                "completion_tokens": 32,
                "completion_tokens_details": {"reasoning_tokens": 32},
            },
        },
        ensure_ascii=False,
    )
    client = make(lambda url, b, headers, timeout: (200, body))
    with pytest.raises(Exception) as excinfo:
        client.chat([{"role": "user", "content": "hi"}], max_tokens=32)
    err = excinfo.value
    assert getattr(err, "code", "") == "LLM_EMPTY"
    assert "思考" in str(err)
    assert "max_tokens" in str(getattr(err, "detail", ""))


def test_empty_content_without_reasoning_is_an_error() -> None:
    body = json.dumps({"choices": [{"finish_reason": "stop", "message": {"content": ""}}]})
    client = make(lambda url, b, headers, timeout: (200, body))
    with pytest.raises(Exception) as excinfo:
        client.chat([{"role": "user", "content": "hi"}])
    assert getattr(excinfo.value, "code", "") == "LLM_EMPTY"


def test_retries_server_error_then_succeeds() -> None:
    calls = {"n": 0}

    def transport(url, body, headers, timeout):
        calls["n"] += 1
        if calls["n"] == 1:
            return 503, "busy"
        return 200, reply("第二次成功")

    client = ChatClient(
        base_url="http://x/v1", api_key="k", model="m", transport=transport, sleep=lambda s: None
    )
    assert client.chat([{"role": "user", "content": "hi"}]) == "第二次成功"
    assert calls["n"] == 2


# ------------------------------------------------- 思考抑制 / 扩展参数（0.4.0）


def build(**kwargs):
    defaults = {
        "base_url": "http://127.0.0.1:3425/v1",
        "api_key": "magpie",
        "model": "auto/hy4-preview",
        "sleep": lambda s: None,
    }
    defaults.update(kwargs)
    return ChatClient(**defaults)


def record(replies):
    """记录每次请求体；replies 按顺序返回 (status, body)。"""
    seen: list[dict] = []

    def transport(url, body, headers, timeout):
        seen.append(json.loads(body.decode("utf-8")))
        index = min(len(seen) - 1, len(replies) - 1)
        return replies[index]

    return seen, transport


@pytest.mark.parametrize(
    ("protocol", "expected"),
    [
        ("enable_thinking", {"enable_thinking": False}),
        ("chat_template", {"chat_template_kwargs": {"enable_thinking": False}}),
        ("reasoning_effort", {"reasoning_effort": "none"}),
        ("reasoning_budget", {"reasoning_budget_tokens": 0}),
    ],
)
def test_thinking_protocol_injects_its_own_switch(protocol: str, expected: dict) -> None:
    seen, transport = record([(200, reply("好"))])
    client = build(transport=transport, thinking_protocol=protocol)
    assert client.chat([{"role": "user", "content": "hi"}]) == "好"
    for key, value in expected.items():
        assert seen[0][key] == value


def test_auto_protocol_sends_no_thinking_field() -> None:
    seen, transport = record([(200, reply("好"))])
    build(transport=transport, thinking_protocol="auto").chat([{"role": "user", "content": "hi"}])
    assert "enable_thinking" not in seen[0]
    assert "chat_template_kwargs" not in seen[0]
    assert "reasoning_effort" not in seen[0]
    assert "reasoning_budget_tokens" not in seen[0]


def test_json_mode_adds_response_format() -> None:
    seen, transport = record([(200, reply('{"a": 1}'))])
    build(transport=transport).chat([{"role": "user", "content": "hi"}], json_mode=True)
    assert seen[0]["response_format"] == {"type": "json_object"}


def test_default_json_mode_from_profile_applies_without_flag() -> None:
    seen, transport = record([(200, reply("{}"))])
    build(transport=transport, default_json_mode=True).chat([{"role": "user", "content": "hi"}])
    assert seen[0]["response_format"] == {"type": "json_object"}


@pytest.mark.parametrize("status", [400, 422])
def test_bad_request_strips_extension_keys_and_retries_once(status: int) -> None:
    seen, transport = record([(status, '{"error":"unknown field"}'), (200, reply("剥离后成功"))])
    client = build(transport=transport, thinking_protocol="enable_thinking")
    assert client.chat([{"role": "user", "content": "hi"}], json_mode=True) == "剥离后成功"
    assert len(seen) == 2
    assert seen[0]["enable_thinking"] is False
    assert seen[0]["response_format"] == {"type": "json_object"}
    assert "enable_thinking" not in seen[1]
    assert "response_format" not in seen[1]
    assert seen[1]["messages"] == seen[0]["messages"]
    assert client.thinking_fallback is True


def test_bad_request_without_extension_keys_is_not_retried() -> None:
    seen, transport = record([(400, '{"error":"bad"}')])
    client = build(transport=transport, thinking_protocol="auto")
    with pytest.raises(Exception) as excinfo:
        client.chat([{"role": "user", "content": "hi"}])
    assert getattr(excinfo.value, "code", "") == "LLM_BAD_REQUEST"
    assert len(seen) == 1
    assert client.thinking_fallback is False


def test_reasoning_tokens_are_accounted_into_usage_summary() -> None:
    body = json.dumps(
        {
            "choices": [{"finish_reason": "stop", "message": {"content": "答"}}],
            "usage": {
                "prompt_tokens": 10,
                "completion_tokens": 40,
                "total_tokens": 50,
                "completion_tokens_details": {"reasoning_tokens": 24},
            },
        }
    )
    client = build(transport=lambda u, b, h, t: (200, body), thinking_protocol="enable_thinking")
    client.chat([{"role": "user", "content": "hi"}])
    summary = client.usage_summary()
    assert summary["calls"] == 1
    assert summary["prompt_tokens"] == 10
    assert summary["completion_tokens"] == 40
    assert summary["reasoning_tokens"] == 24
    assert summary["total_tokens"] == 50
    assert summary["reasoning_ratio"] == 0.6
    assert summary["thinking_protocol"] == "enable_thinking"
    assert summary["thinking_fallback"] is False


def test_thinking_warning_only_when_suppression_was_requested() -> None:
    from video_workbench.infra.llm import thinking_warning

    quiet = build(thinking_protocol="auto")
    quiet.reasoning_tokens = 12
    assert thinking_warning(quiet) is None

    silent = build(thinking_protocol="enable_thinking")
    assert thinking_warning(silent) is None

    noisy = build(thinking_protocol="enable_thinking")
    noisy.reasoning_tokens = 12
    warning = thinking_warning(noisy)
    assert warning is not None
    assert warning["code"] == "THINKING_NOT_SUPPRESSED"
    assert warning["reasoning_tokens"] == 12
    assert "enable_thinking" in warning["message"]


# ------------------------------------------------- 空密钥本地端点（0.4.0）


def test_local_profile_without_key_is_configured_and_calls() -> None:
    client = build(
        api_key="", allow_empty_key=True, transport=lambda u, b, h, t: (200, reply("本地"))
    )
    assert client.configured is True
    client.require()
    assert client.chat([{"role": "user", "content": "hi"}]) == "本地"


def test_empty_key_without_permission_is_not_configured() -> None:
    client = build(api_key="", allow_empty_key=False)
    assert client.configured is False
    with pytest.raises(Exception) as excinfo:
        client.require()
    assert getattr(excinfo.value, "code", "") == "LLM_NOT_CONFIGURED"


def test_bad_request_retry_failure_keeps_thinking_fallback_false() -> None:
    seen, transport = record([(400, '{"error":"unknown"}'), (400, '{"error":"bad model"}')])
    client = build(transport=transport, thinking_protocol="enable_thinking")
    with pytest.raises(Exception) as excinfo:
        client.chat([{"role": "user", "content": "hi"}])
    assert getattr(excinfo.value, "code", "") == "LLM_BAD_REQUEST"
    assert len(seen) == 2
    assert client.thinking_fallback is False


def test_bad_request_after_transient_errors_still_strips_and_retries() -> None:
    seen, transport = record(
        [
            (503, "busy"),
            (503, "busy"),
            (400, '{"error":"unknown field"}'),
            (200, reply("第三次重试剥离成功")),
        ]
    )
    client = build(transport=transport, thinking_protocol="enable_thinking")
    assert client.chat([{"role": "user", "content": "hi"}], json_mode=True) == "第三次重试剥离成功"
    assert len(seen) == 4
    assert "enable_thinking" in seen[2]
    assert "enable_thinking" not in seen[3]
    assert "response_format" not in seen[3]
    assert client.thinking_fallback is True


def test_local_profile_without_key_omits_authorization_and_lists_models() -> None:
    seen_chat_headers: list[dict[str, str]] = []
    seen_get_headers: list[dict[str, str]] = []

    def transport(url, body, headers, timeout):
        seen_chat_headers.append(dict(headers))
        return 200, reply("本地")

    def getter(url, headers, timeout):
        seen_get_headers.append(dict(headers))
        return 200, json.dumps({"data": [{"id": "qwen3:8b"}]})

    client = build(
        api_key="",
        allow_empty_key=True,
        transport=transport,
        getter=getter,
    )
    assert client.chat([{"role": "user", "content": "hi"}]) == "本地"
    models = client.list_models()
    assert [m["id"] for m in models] == ["qwen3:8b"]
    assert "Authorization" not in seen_chat_headers[0]
    assert "Authorization" not in seen_get_headers[0]


def test_from_config_local_task_provider_does_not_leak_active_cloud_key(tmp_path) -> None:
    from video_workbench.config import LlmProviderConfig, WorkbenchConfig

    cfg = WorkbenchConfig.load(tmp_path / "nope.yaml")
    cfg.llm.providers = [
        LlmProviderConfig(
            id="cloud",
            name="Cloud",
            base_url="https://api.example.com/v1",
            api_key="sk-cloud",
            models=["cloud-model"],
        ),
        LlmProviderConfig(
            id="local",
            name="Local",
            profile="local",
            base_url="http://127.0.0.1:11434/v1",
            api_key="",
            models=["qwen3:8b"],
        ),
    ]
    cfg.llm.active_provider = "cloud"
    cfg.llm.tasks.refine = "local/qwen3:8b"
    cfg.sync_providers()

    seen_headers: list[dict[str, str]] = []

    def transport(url, body, headers, timeout):
        seen_headers.append(dict(headers))
        return 200, reply("ok")

    client = ChatClient.from_config(cfg, task="refine", transport=transport)
    assert client.api_key == ""
    assert client.allow_empty_key is True
    assert client.provider_profile == "local"
    assert client.chat([{"role": "user", "content": "hi"}]) == "ok"
    assert "Authorization" not in seen_headers[0]


def test_flat_reasoning_tokens_fallback_is_accounted() -> None:
    body = json.dumps(
        {
            "choices": [{"finish_reason": "stop", "message": {"content": "答"}}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 20, "reasoning_tokens": 18},
        }
    )
    client = build(transport=lambda u, b, h, t: (200, body), thinking_protocol="reasoning_effort")
    client.chat([{"role": "user", "content": "hi"}])
    assert client.usage_summary()["reasoning_tokens"] == 18
