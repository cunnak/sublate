"""转写推理设备开关（CUDA/CPU）的前端源码判据。

只做源码级断言，不启动 GUI、不连后端：

- 设置页：三态文案逐字、一键安装按钮、开关写入的 RPC 参数。
- 引导页：第 6 项 cuda、双按钮字段、跳过文案。
- mock 层：两条新 RPC 方法与可切换硬件态。

跑法：.venv/Scripts/python.exe -m pytest tests/wb/test_settings_transcribe_device_ui.py -q
"""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WEB = ROOT / "video_workbench" / "web" / "js"


def _read(relative: str) -> str:
    return (WEB / relative).read_text(encoding="utf-8")


def test_settings_page_carries_the_three_transcribe_device_states() -> None:
    source = _read("pages/settings.js")

    assert (
        "未检测到 NVIDIA 显卡，已默认使用 CPU 转录（限 {cpu_threads} 线程）" in source
    )
    assert "已检测到 NVIDIA 显卡，默认开启 CUDA；关闭则改用限线程 CPU。" in source
    assert (
        "已检测到 NVIDIA 显卡，尚未安装 CUDA 运行库（可一键安装，或关闭开关使用限线程 CPU）。"
        in source
    )
    assert "一键安装 CUDA" in source


def test_settings_switch_writes_the_device_and_repolls_hardware() -> None:
    source = _read("pages/settings.js")

    assert 'type: "transcribe-device"' in source
    assert 'field.type === "transcribe-device"' in source
    assert (
        'WB.rpc("app.settings.put", { values: { transcribe: { device: next ? "cuda" : "cpu" } } })'
        in source
    )
    assert 'WB.rpc("transcribe.hardware"' in source
    assert 'WB.rpc("transcribe.cuda.install"' in source
    assert "运行环境检测" in source
    assert "运行环境体检" not in source


def test_onboard_page_has_the_sixth_cuda_item_with_two_actions() -> None:
    source = _read("pages/onboard.js")

    assert 'id: "cuda"' in source
    assert "secondary_action" in source
    assert "以后不再显示" in source
    assert 'WB.rpc("app.onboard.done", { skipped: true })' in source
    assert "运行环境检测" in source
    assert "运行环境体检" not in source


def test_mock_layer_mocks_both_new_rpc_methods() -> None:
    source = _read("mock.js")

    assert 'case "transcribe.hardware"' in source
    assert 'case "transcribe.cuda.install"' in source
    assert "setHardware" in source


def test_mock_onboard_payload_carries_six_steps() -> None:
    source = _read("mock.js")

    assert "MOCK_ONBOARD" in source
    assert "mockCudaStep" in source
