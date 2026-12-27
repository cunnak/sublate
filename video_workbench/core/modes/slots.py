"""Pipeline snapshot constants, slot builders, and small payload helpers."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from video_workbench.core.modes._proxy import _TM

if TYPE_CHECKING:
    from video_workbench.core.modes.tracker import PipelineRunTracker


_PIPELINE_SCHEMA_VERSION = 1

#: 父任务写库 / 推事件的节流间隔。**状态跃迁不走节流**：慢半秒的「正在跑」比不报更让人困惑。
_PIPELINE_PUSH_SECONDS = 0.5

#: 同步型模块：不产生 wb_job，快照里标 kind="sync"。
#: **summary.collection 不在这一组**：它现在真的会派一条 summary.collection
#: 子任务，槽必须按 job 走 _wait_job 拿真实进度；标成 sync 等于替它宣布
#: 「当场就完成了」，而实际那一步可能要跑几分钟。
_SYNC_MODULES = frozenset({"publish.note", "summary.export", "clip.chapters.text", "clip.cover"})

#: 共享分组的键名。**这几个字符串同时是 group_key 与前端分组的识别依据**，别就地改名。
_SHARED_DOWNLOAD_KEY = "shared_download"
_SHARED_MERGE_KEY = "shared_merge"
_SHARED_COLLECTION_KEY = "shared_collection"
_MERGED_GROUP_KEY = "merged"

#: summary 的九个状态格。顺序即前端列宽顺序，别按字母重排。
_SUMMARY_KEYS = (
    "succeeded",
    "running",
    "queued",
    "waiting_merge",
    "waiting_review",
    "failed",
    "canceled",
    "skipped",
    "pending",
)

#: 子任务 / 阶段返回的裸英文跳过原因码 → 面向用户的中文步骤说明。
_SKIP_REASON_LABELS: dict[str, str] = {
    "no_word_timestamps": "缺少词级时间戳，已跳过断句",
    "empty_segments": "没有可处理的字幕段落，已跳过",
    "no_transcript": "前置语音转录未完成，已跳过",
    "no_summary": "前置内容总结未完成，已跳过",
    "already_done": "已有产物，已跳过",
    "reused_subtitle": "已复用平台字幕，已跳过",
}


def _localize_skip_reason(reason: str) -> str:
    """把已知的裸英文原因码翻译为中文，其它文案原样透传。"""
    text = str(reason or "").strip()
    if not text:
        return ""
    return _SKIP_REASON_LABELS.get(text, text)


def _format_batch_stage(item_no: int, total: int, child_stage: str = "") -> str:
    """批量步骤进度文案：统一显示「第 k/N 条」，有非冗余子阶段时追加说明。"""
    total_i = max(1, int(total or 1))
    current_i = max(1, min(int(item_no or 1), total_i))
    prefix = f"第 {current_i}/{total_i} 条"
    detail = _localize_skip_reason(str(child_stage or "").strip())
    if not detail or detail in ("完成", "已完成", prefix) or detail.startswith(prefix):
        return prefix
    return f"{prefix} · {detail}"


def _slot_contribution(slot: dict[str, Any]) -> float:
    """一个步骤槽对总进度的贡献（D6-6A 等权）。

    - 完成 / 跳过算满分：跳过是「这一步不必做」，不是没做；
    - 进行中按子任务真实进度；
    - 失败 / 取消**保留已到达的进度**，不退回 0——退回 0 会让父条在失败瞬间往回跳；
    - 未开始（pending / queued / waiting_merge / waiting_review）是 0。
    """
    status = str(slot.get("status") or "pending")
    if status in ("succeeded", "skipped"):
        return 1.0
    if status in ("running", "failed", "canceled"):
        return max(0.0, min(1.0, float(slot.get("progress") or 0.0)))
    return 0.0


def _summary_of(slots: list[dict[str, Any]]) -> dict[str, int]:
    counts = {key: 0 for key in _TM._SUMMARY_KEYS}
    for slot in slots:
        status = str(slot.get("status") or "pending")
        if status in counts:
            counts[status] += 1
        else:
            counts["pending"] += 1
    out: dict[str, int] = {"total": len(slots)}
    out.update(counts)
    return out


def _overall_progress(slots: list[dict[str, Any]]) -> float:
    """等权连续进度。有终态失败时上限仍是 0.99，只有全绿才置 1.0。"""
    if not slots:
        return 0.0
    ratio = sum(_TM._slot_contribution(slot) for slot in slots) / len(slots)
    if ratio >= 1.0 and all(str(slot.get("status")) in ("succeeded", "skipped") for slot in slots):
        return 1.0
    return min(0.99, max(0.0, ratio))


def _pipeline_stage(
    slots: list[dict[str, Any]],
    *,
    waiting_merge: bool,
    waiting_review: bool = False,
    canceled: bool,
) -> str:
    """收起态那行摘要，优先级见计划书 3.3-3。

    它是父卡唯一不展开就能看到的信息，所以「哪一步在跑」必须出现；
    只说 N/M 会让人不知道还要等多久。进行中那一档要同时给出
    **序号 + 步名 + 百分比**（「第 2/5 步 · 语音转录 64%」）：
    只给百分比不知道是第几步，只给序号不知道在等什么，只给步名不知道还剩多久。
    多槽并行时取第一个 running —— 收起态只放得下一句。
    """
    total = len(slots)
    if waiting_merge:
        return "待确认合并 · 点击展开处理"
    done = sum(1 for slot in slots if str(slot.get("status")) in ("succeeded", "skipped"))
    if canceled:
        return f"已取消（已完成 {done}/{total} 步）"
    if waiting_review:
        return "待挑片确认 · 点击前往切片台"
    running = [slot for slot in slots if str(slot.get("status")) == "running"]
    if running:
        active = running[0]
        label = str(active.get("label") or active.get("module") or "")
        percent = int(round(float(active.get("progress") or 0.0) * 100))
        index = int(active.get("step_index") or 0)
        step_total = int(active.get("step_total") or 0)
        if index > 0 and step_total > 0:
            return f"第 {index}/{step_total} 步 · {label} {percent}%"
        if total == 1:
            return f"{label} {percent}%"
        return f"进行中 · 已完成 {done}/{total} 步"
    failed = sum(1 for slot in slots if str(slot.get("status")) == "failed")
    if failed and done:
        return f"已完成 {done}/{total} 步，{failed} 步失败"
    if failed:
        first = next(slot for slot in slots if str(slot.get("status")) == "failed")
        return str(first.get("error_message") or "失败")
    return f"已完成 {done}/{total} 步"


def _run_toast(run: PipelineRunTracker) -> str:
    """收尾那一下的 toast 文案。只在需要人知道的时候说一句。"""
    snapshot = run.snapshot()
    summary = snapshot["summary"]
    if summary["failed"]:
        return f"自动化任务部分完成：{summary['succeeded']}/{summary['total']} 步成功"
    return f"自动化任务已完成（{summary['total']} 步）"


def _slot_kind(module: str, params: dict[str, Any] | None = None) -> str:
    """这一步在折叠栏里该画成哪种槽。

    - "manual_merge"：合并要用户点确认，不是普通后台任务；
    - "sync"：调用当场返回，没有 job_id 可等（写笔记、只落字幕文件），
      前端不该给它重试/取消入口；
    - "job"：其余都是真 wb_job，进度从子任务来。

    "video.export" 两种形态差得很远：subtitles_only 只写 srt/ass 文件、
    当场返回；其余形态真起导出任务。所以它的 kind 必须看 params。
    """
    if module == "merge.run":
        return "manual_merge"
    if module == "clip.review":
        return "manual_review"
    if module in _TM._SYNC_MODULES:
        return "sync"
    if module == "video.export":
        mode = str((params or {}).get("export_mode") or "")
        if mode == "subtitles_only":
            return "sync"
    return "job"


def _slot(
    group_key: str,
    module: str,
    label: str,
    *,
    project_id: str = "",
    kind: str = "job",
    status: str = "pending",
    step_index: int = 0,
    step_total: int = 0,
) -> dict[str, Any]:
    return {
        "_key": f"{group_key}|{module}",
        "step_key": f"{group_key}:{module}",
        "module": module,
        "label": label,
        "kind": kind,
        "status": status,
        "progress": 0.0,
        "stage": "",
        "error_message": "",
        "job_id": "",
        "project_id": project_id,
        "can_retry": False,
        "can_cancel": False,
        "retried_standalone": False,
        # 这一步在所属分组里是第几步（收起态那句「第 2/5 步」靠它）。
        "step_index": int(step_index),
        "step_total": int(step_total),
        # 批量子任务槽（>1 时启用聚合进度，前端 applyChildToParent 据此避免单子覆盖）。
        "batch_total": 0,
        "batch_done": 0,
    }


def _job_id(job: Any) -> str:
    if isinstance(job, dict):
        return str(job.get("id") or job.get("job_id") or "")
    return str(job or "")


def _public_pending(pending: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in pending.items() if key != "post_steps"}


def _public_review(item: dict[str, Any]) -> dict[str, Any]:
    raw_details = item.get("remaining_step_details")
    if isinstance(raw_details, list):
        details = [dict(d) for d in raw_details if isinstance(d, dict)]
    else:
        details = _TM._build_remaining_step_details(list(item.get("post_steps") or []))
    return {
        "review_id": str(item.get("review_id") or ""),
        "pipeline_id": str(item.get("pipeline_id") or ""),
        "project_id": str(item.get("project_id") or ""),
        "project_title": str(item.get("project_title") or ""),
        "candidate_count": int(item.get("candidate_count") or 0),
        "remaining_steps": list(item.get("remaining_steps") or []),
        "remaining_labels": list(item.get("remaining_labels") or []),
        "remaining_step_details": details,
        "mode_id": str(item.get("mode_id") or ""),
        "created_at": str(item.get("created_at") or ""),
    }


def _extract_reused_project_ids(payload: Any) -> set[str]:
    """结果 items 里 reused=True 的成功项目 id（D7-6b 的按项目粒度 skip_existing）。"""
    out: set[str] = set()
    if not isinstance(payload, dict):
        return out
    items = payload.get("items")
    if not isinstance(items, list):
        return out
    for item in items:
        if not isinstance(item, dict) or item.get("reused") is not True:
            continue
        if item.get("status") is not None and str(item.get("status")) != "succeeded":
            continue
        pid = item.get("project_id")
        if pid:
            out.add(str(pid))
    return out


def _extract_project_ids(payload: Any) -> list[str]:
    """从下载/导入的返回里挖出项目 id，兼容几种历史形状。"""
    if not isinstance(payload, dict):
        return []
    for key in ("imported", "projects", "project_ids", "ids", "created", "items"):
        value = payload.get(key)
        if not isinstance(value, list):
            continue
        out: list[str] = []
        for item in value:
            if isinstance(item, str):
                out.append(item)
            elif isinstance(item, dict):
                # 部分失败的下载批次里，失败项也带 project_id（可能是空壳）。
                # 只认真正成功的条目，别把没下完的项目塞给后续流水线。
                status = item.get("status")
                if status is not None and str(status) != "succeeded":
                    continue
                pid = item.get("id") or item.get("project_id")
                if pid:
                    out.append(str(pid))
        if out:
            return out
    skipped = payload.get("skipped")
    if isinstance(skipped, list):
        out = []
        for item in skipped:
            if isinstance(item, dict):
                pid = item.get("project_id") or item.get("id")
                if pid:
                    out.append(str(pid))
        if out:
            return out
    pid = payload.get("project_id") or payload.get("id")
    return [str(pid)] if pid else []


def _model_spec(name: str | None) -> str | None:
    """模型名归一化：拿不到 models 模块时回 None，让转录自己去报错。"""
    try:
        from video_workbench.infra import models as models_mod
    except Exception:  # noqa: BLE001
        return None
    try:
        return models_mod.spec(name or models_mod.DEFAULT_MODEL).name
    except Exception:  # noqa: BLE001
        return None


def _model_ready(service: Any, name: str) -> bool:
    try:
        from video_workbench.infra import models as models_mod
    except Exception:  # noqa: BLE001
        return True
    try:
        return bool(models_mod.is_downloaded(service.cfg.models_root, name))
    except Exception:  # noqa: BLE001
        return True
