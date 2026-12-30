"""用户从系统对话框选过的输出目录：规范化、校验、落盘清洗（纯函数，无服务依赖）。

安全边界不在这里放宽：名单只有两个来源——
1. 系统对话框 / sidecar `register_picked_dir`（`WorkbenchService._remember_picked_dir`），
   会写进 `workbench.json` 的顶层 `picked_dirs`，重启后读回来；
2. 库里已经落盘的任务 payload 的 `out_dir`（启动时校验过的路径），续跑/重试时复用。

渲染进程递来的任意字符串两条都不沾：`app.settings.put` 认不得 `picked_dirs` 这一段，
`app.desktop_prefs.put` 的字段表里也没有它。
"""

from __future__ import annotations

import os
from typing import Any

from video_workbench.infra.files import is_device_or_unc_path, is_drive_root

#: 名单上限；与进程内名单一致。
MAX_PICKED_DIRS = 32


def _expand(raw: Any) -> str:
    return os.path.expandvars(os.path.expanduser(str(raw or "").strip()))


def _is_plain_abs(text: str) -> bool:
    if not text or "\x00" in text:
        return False
    if is_device_or_unc_path(text):
        return False
    try:
        if not os.path.isabs(text):
            return False
    except (TypeError, ValueError):
        return False
    if is_drive_root(text):
        return False
    return True


def normalize(raw: Any) -> str:
    """展开并规范成真实绝对路径（Windows 下再 normcase）；空串/设备/UNC/盘符根返回空串。"""
    text = _expand(raw)
    if not _is_plain_abs(text):
        return ""
    try:
        real = os.path.realpath(os.path.abspath(text))
    except OSError:
        return ""
    if is_device_or_unc_path(real) or is_drive_root(real):
        return ""
    return os.path.normcase(real)


def usable_dir(raw: Any) -> str:
    """绝对、非设备/UNC、非盘符根、当前确实存在的目录 -> realpath 规范路径；否则空串。"""
    target = normalize(raw)
    return target if target and os.path.isdir(target) else ""


def clean_config_list(raw: Any) -> list[str]:
    """读盘清洗：只留绝对、非设备/UNC、非盘符根的字符串，去重（保留最后一次），最多 32 条。"""
    out: list[str] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, str):
            continue
        normed = normalize(item)
        if normed:
            push(out, normed)
    return out


def load_valid(raw: Any) -> list[str]:
    """启动装载：只放行此刻仍存在的目录；缺失/失效项静默跳过。"""
    out: list[str] = []
    for item in clean_config_list(raw):
        if usable_dir(item):
            push(out, item)
    return out


def push(items: list[str], target: str) -> None:
    """把 target 记到最近一位（原地）：去重、最多留 32 个。"""
    if target in items:
        items.remove(target)
    items.append(target)
    del items[:-MAX_PICKED_DIRS]


def out_dirs_of(*objs: Any) -> list[str]:
    """从任务 payload / 复核上下文里取已落盘的 `out_dir`（含 `state.out_dir`）。

    刻意不看步骤里的 `params.out_dir`：那是处理模式的可编辑配置，不是「启动时
    校验过」的值，信任它等于让页面经由模式配置夹带路径。
    """
    found: list[str] = []
    for obj in objs:
        if not isinstance(obj, dict):
            continue
        state = obj.get("state")
        for value in (obj.get("out_dir"), state.get("out_dir") if isinstance(state, dict) else ""):
            text = str(value or "").strip()
            if text and text not in found:
                found.append(text)
    return found
