"""启动恢复：把上一次"非正常退出"留下的烂摊子收拾干净。

**为什么必须做这件事。** 用户强制关窗、任务管理器结束进程、断电——这三种情况
在 Windows 上一点都不罕见。事后重启，如果什么都不做：

- `wb_job` 里那些 `running` 的行永远不会结束（界面上一排进度条卡在 30%）；
- `wb_merge` 里那次合并停在 `running`，用户点不了重试；
- 项目的 `stage` 已经跑到 `summarized`，可 `summary.md` 因为写到一半被杀了，
  点开就是"有总结但没有内容"。

所以启动时做三件事，每件都只依赖库里的状态，不依赖任何"崩溃前的记忆"：

1. 运行中的任务 → `failed` + 码 `INTERRUPTED`（可重试）；
2. 运行中的合并记录 → `failed`，理由写清楚；
3. 项目的进度位往回收：拿着它现在声称的阶段，逐级检查"这一步的证据还在不在"，
   不在了就退回上一个证据齐全的阶段，并把原因写进 `project.error`——
   宁可让用户看到"回退到已下载"，也不要让他看到"已总结"却打不开内容。
"""

from __future__ import annotations

import json
import logging
import os
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

from .stages import STAGE_ORDER

logger = logging.getLogger(__name__)

# 阶段顺序的唯一 owner 在 `core/stages.py`：这里**只 import，不复制第二份**。
# 保留本模块的同名属性是因为 `recover()` / `recover_stage()` 一直从模块全局取它，
# 而且测试会 patch `recovery.STAGE_ORDER` 来模拟"阶段表变了"——名字换了那些用例就失效。

#: 每个阶段成立所必需的证据。键是阶段，值是"检查函数名"。
#: 只检查本地能验证的东西（文件在不在、库里有不有行），不联网、不探测平台。
_STAGE_CHECKS = (
    "new",
    "downloaded",
    "transcribed",
    "summarized",
    "clipped",
    "merged",
    "published",
)


def _exists(path: str) -> bool:
    return bool(path) and Path(path).is_file()


def _assets_by_kind(assets: Iterable[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {}
    for asset in assets:
        out.setdefault(str(asset.get("kind") or ""), []).append(asset)
    return out


def _has_source(kinds: dict[str, list[dict[str, Any]]]) -> bool:
    return any(_exists(str(a.get("path") or "")) for a in kinds.get("source", []))


def _has_subtitle_file(kinds: dict[str, list[dict[str, Any]]]) -> bool:
    return any(_exists(str(a.get("path") or "")) for a in kinds.get("subtitle", []))


def _has_transcript(repo: Any, project_id: str, kinds: dict[str, list[dict[str, Any]]]) -> bool:
    if repo.transcript_get(project_id):
        return True
    return _has_subtitle_file(kinds)


def _has_summary(repo: Any, project_id: str, kinds: dict[str, list[dict[str, Any]]]) -> bool:
    if repo.summary_latest(project_id) is None:
        return False
    # 库里有行还不够：总结的正文同时落了一份 summary.md，被杀了就是"有行没文件"
    return any(_exists(str(a.get("path") or "")) for a in kinds.get("summary", []))


def _has_candidates(repo: Any, project_id: str) -> bool:
    return bool(repo.candidate_list(project_id))


def _has_exports(repo: Any, project_id: str, kinds: dict[str, list[dict[str, Any]]]) -> bool:
    return any(_exists(str(a.get("path") or "")) for a in kinds.get("export", []))


def _has_publish(repo: Any, project_id: str) -> bool:
    row = repo.publish_for_project(project_id)
    return bool(row) and str(row.get("status") or "") in {"published", "withdrawn"}


def stage_ok(repo: Any, project: dict[str, Any], assets: list[dict[str, Any]]) -> bool:
    """这个项目现在声称的阶段，证据齐全吗。"""
    stage = str(project.get("stage") or "new")
    pid = str(project.get("id") or "")
    kinds = _assets_by_kind(assets)
    if stage == "new":
        return True
    if stage == "downloaded":
        return _has_source(kinds) or _has_subtitle_file(kinds)
    if stage in {"subtitle", "transcribed"}:
        return _has_transcript(repo, pid, kinds)
    if stage == "summarized":
        return _has_summary(repo, pid, kinds)
    if stage == "clipped":
        return _has_candidates(repo, pid)
    if stage == "merged":
        return _has_exports(repo, pid, kinds)
    if stage == "published":
        return _has_publish(repo, pid)
    # 不认识的阶段：不猜、不动它，交给人和文档去对
    return True


def recover_stage(
    repo: Any, project: dict[str, Any], assets: list[dict[str, Any]]
) -> tuple[str, str]:
    """算出应该退回到哪个阶段。

    返回 ``(stage, reason)``；不需要回退时 stage 与原值相同、reason 为空串。
    """
    stage = str(project.get("stage") or "new")
    if stage not in STAGE_ORDER:
        return stage, ""
    if stage_ok(repo, project, assets):
        return stage, ""
    # 从当前阶段往前找第一个"证据齐全"的阶段。找不到就退到 new（至少能重新下载/导入）。
    index = STAGE_ORDER.index(stage)
    for prev in reversed(STAGE_ORDER[:index]):
        probe = dict(project)
        probe["stage"] = prev
        if prev == "new" or stage_ok(repo, probe, assets):
            return prev, f"启动检查：{stage} 的产物不见了，已退回 {prev}"
    return "new", f"启动检查：{stage} 的产物不见了，已退回 new"


def recover(repo: Any, *, log: Any = None, jobs: int | None = None) -> dict[str, Any]:
    """跑完整的恢复流程，返回做了什么（数字要能被界面和验收脚本读到）。

    ``jobs`` 允许调用方把"已经收尾的任务数"喂进来：``JobManager`` 在构造时就会
    把残留任务标掉，等这里再查就只剩 0 了——数字要靠它带过来。
    """
    if jobs is None:
        jobs = repo.job_mark_interrupted()
    merges = repo.merge_mark_interrupted()
    rolled: list[dict[str, str]] = []

    for project in repo.project_list(limit=1000):
        pid = str(project.get("id") or "")
        assets = repo.asset_list(pid)
        stage, reason = recover_stage(repo, project, assets)
        if not reason:
            continue
        repo.project_update(pid, stage=stage, error=reason)
        rolled.append(
            {
                "project_id": pid,
                "from": str(project.get("stage") or ""),
                "to": stage,
                "reason": reason,
            }
        )
        if log is not None:
            log(f"{project.get('title') or pid}：{reason}")

    return {"jobs": jobs, "merges": merges, "projects": len(rolled), "rolled": rolled}


# --------------------------------------------------------------- 会话草稿恢复
#
# 上面那一套是「库里状态自愈」，不依赖任何崩溃前的记忆。这一段正相反：它保存的
# **就是**崩溃前的现场（活动项目、播放头、未保存的字幕/切片草稿、布局指针），
# 由前端 2s 防抖 + 最长 10s 定时写进来，正常关窗时清 `dirty`。
#
# 落盘位置由调用方给的 `recovery_path` 决定，本模块**不认识任何用户目录**：
# service 用 `<data_dir>/recovery/session-recovery.json` 拼好传进来，隔离夹具因此
# 天然落在临时目录里。任何一处硬编码 `~/.video-workbench/` 都会让测试污染真机。

#: 文件名（契约里的固定名字，前端不需要知道目录）。
SESSION_RECOVERY_NAME = "session-recovery.json"

#: 空信封。`saved_at` 不出现，表示「从来没保存过」，与「保存过但已清空」不同。
_EMPTY_ENVELOPE: dict[str, Any] = {"dirty": False, "snapshot": None}


def session_recovery_path(data_dir: str | Path) -> Path:
    """`<data_dir>/recovery/session-recovery.json`。"""
    return Path(data_dir) / "recovery" / SESSION_RECOVERY_NAME


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _envelope(raw: Any) -> dict[str, Any]:
    """把任意读到的 JSON 收成信封形状；形状不对就当空信封（坏文件不该挡住启动）。"""
    if not isinstance(raw, dict):
        logger.debug("会话恢复信封顶层不是对象（type=%s），按空信封回退", type(raw).__name__)
        return dict(_EMPTY_ENVELOPE)
    snapshot = raw.get("snapshot")
    out: dict[str, Any] = {
        "dirty": bool(raw.get("dirty")),
        "snapshot": snapshot if isinstance(snapshot, dict) else None,
    }
    saved_at = raw.get("saved_at")
    if isinstance(saved_at, str) and saved_at:
        out["saved_at"] = saved_at
    return out


def read_session_recovery(recovery_path: str | Path) -> dict[str, Any]:
    """读信封。文件不存在 / 读不出 / 不是 JSON / 形状不对，一律返回空信封且不抛。

    为什么不抛：这条调用在首屏，它一挂整个窗口就起不来；而「没有草稿」本来就是一个
    合法答案——用户看不到恢复卡，比看到一屏 traceback 强。
    """
    path = Path(recovery_path)
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return dict(_EMPTY_ENVELOPE)
    except (OSError, ValueError):
        logger.debug("读取会话恢复文件失败，按空信封回退：%s", path, exc_info=True)
        return dict(_EMPTY_ENVELOPE)
    try:
        raw = json.loads(text)
    except ValueError:
        logger.debug("解析会话恢复 JSON 失败，按空信封回退：%s", path, exc_info=True)
        return dict(_EMPTY_ENVELOPE)
    return _envelope(raw)


def write_session_recovery(
    recovery_path: str | Path,
    *,
    dirty: bool,
    snapshot: dict[str, Any] | None,
) -> dict[str, Any]:
    """原子写信封：同目录 `.tmp` + `os.replace`。

    临时文件必须和目标**同目录**——跨盘 `os.replace` 会退化成复制再删除，
    中途被杀就又是半截文件，正是这段代码要防的那件事。
    """
    path = Path(recovery_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    envelope = {
        "dirty": bool(dirty),
        "snapshot": snapshot if isinstance(snapshot, dict) else None,
        "saved_at": _now_iso(),
    }
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(envelope, handle, ensure_ascii=False)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            logger.debug("清理会话恢复临时文件失败：%s", tmp, exc_info=True)
        raise
    return envelope


def clear_session_recovery(recovery_path: str | Path) -> dict[str, Any]:
    """置 `dirty=False, snapshot=None`。**文件保留**：排查时还要看上次存了什么。"""
    return write_session_recovery(recovery_path, dirty=False, snapshot=None)
