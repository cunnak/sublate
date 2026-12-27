"""包内 Markdown 提示词（``resources/prompts/*.md``）的共享读取口。

九个 core 模块（clipper / clip_longform / clip_refine / copywriter / overview /
subtitle_context / subtitle_llm / subtitle_split / translator）各自抄过一份
``PATH.read_text(encoding="utf-8")`` + 缺文件报错。这里收成一份：

- ``PROMPTS_DIR``：包内默认目录（与 ``core/prompt_source.PROMPT_DIR`` 同一个位置）；
- ``prompt_path(filename)``：``WB_PROMPTS_DIR`` 非空时现读现用（不缓存，测试要来回切），
  否则落在 ``PROMPTS_DIR``；
- ``resolve_prompt_path(configured, filename)``：若模块级 ``PROMPT_PATH`` 未被测试改指，
  则走 ``prompt_path(filename)`` 响应 ``WB_PROMPTS_DIR``；一旦测试 monkeypatch 了
  ``module.PROMPT_PATH``，以补丁路径为准；
- ``load_prompt_file(path)``：UTF-8 读文本，``OSError`` 一律转成
  ``WBError("DEPENDENCY_MISSING")``——缺提示词是装机错误，要在调用点立刻报出。

不在这里处理的东西：``resources/prompts/*.txt``（字节锁定的角色提示词）走
``core/prompt_source.py``，与本模块无关。
"""

from __future__ import annotations

import os
from pathlib import Path

from video_workbench.app.errors import WBError
from video_workbench.core.prompt_source import PROMPTS_DIR_ENV

#: 包内默认目录。形状与 ``prompt_source.PROMPT_DIR`` 一致。
PROMPTS_DIR = Path(__file__).resolve().parents[1] / "resources" / "prompts"

__all__ = [
    "PROMPTS_DIR",
    "PROMPTS_DIR_ENV",
    "load_prompt_file",
    "prompt_path",
    "resolve_prompt_path",
]


def prompt_path(filename: str) -> Path:
    """``WB_PROMPTS_DIR`` 设了且非空就用它，否则用包内目录。每次调用现读环境变量。"""
    override = os.environ.get(PROMPTS_DIR_ENV, "").strip()
    return (Path(override) if override else PROMPTS_DIR) / filename


def resolve_prompt_path(configured: Path, filename: str) -> Path:
    """兼顾 ``module.PROMPT_PATH`` monkeypatch 与 ``WB_PROMPTS_DIR`` 运行期重定向。"""
    target = Path(configured)
    if target == PROMPTS_DIR / filename:
        return prompt_path(filename)
    return target


def load_prompt_file(path: Path) -> str:
    """读一份提示词文本；读不到抛 ``WBError("DEPENDENCY_MISSING")``。"""
    target = Path(path)
    try:
        return target.read_text(encoding="utf-8")
    except OSError as exc:
        raise WBError("DEPENDENCY_MISSING", f"缺少提示词文件：{target.name}") from exc
