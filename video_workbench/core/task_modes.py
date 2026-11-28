"""自定义处理模式：模块目录、前置依赖校验与流水线编排。

这一层只做三件事，别把业务实现抄进来：
1. 模块目录：哪些模块能拼、谁依赖谁、每个模块吃什么参数（MODULE_SPECS）。
2. 校验：用户把模块拖成什么顺序算合法（validate_steps），拖进来时该自动补哪些前置
   （ensure_prerequisites），以及落盘的配置里那批自定义模式是否还站得住
   （validate_config_modes）。
3. 编排：真正按顺序把每个模块跑完（PipelineCoordinator）。

为什么顺序校验要"合并后重置"：merge.run 产出的是**另一条视频**，合并前那条时间轴上的
字幕/总结对它一律无效。所以校验器在遇到 merge.run 时把已完成集合收成只有它自己，
这样"合并 → 转录 → 总结"合法，而"转录 → 合并 → 总结"会因为总结缺转录被拦下——
后者正是最容易让用户困惑的形状：界面上看着都排好了，跑起来总结直接读空字幕。

编排层坚持"一条项目一条线程 + 轮询任务终态"，不引入队列：现有的 JobManager 已经是
唯一的任务执行器，这里再包一层队列会出现两套重试/取消语义，排障时分不清任务到底在谁手里。
"""

from __future__ import annotations

import logging
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from video_workbench.app.errors import WBError

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 1. 模块目录
# ---------------------------------------------------------------------------

# 顺序即界面上的默认展示顺序：先取素材，再转录，再派生一切。
MODULE_ORDER: tuple[str, ...] = (
    "merge.run",
    "transcribe",
    "subtitle.split",
    "subtitle.optimize",
    "subtitle.translate",
    "video.export",
    "summary.run",
    "publish.note",
    "summary.collection",
    "clip.analyze",
    "clip.focus",
)


def _select(options: list[tuple[str, str]], default: str) -> dict[str, Any]:
    return {
        "kind": "select",
        "default": default,
        "options": [{"value": value, "label": label} for value, label in options],
    }


MODULE_SPECS: dict[str, dict[str, Any]] = {
    "merge.run": {
        "label": "合并片段",
        "desc": "把多段素材按顺序拼成一条视频，作为后续所有模块的源。",
        "requires": [],
        "manual": True,
        "params": {
            "mode": {
                **_select(
                    [
                        ("auto", "自动识别（推荐）"),
                        ("quick", "快速（直接拼接）"),
                        ("precise", "精确（重新编码）"),
                    ],
                    "auto",
                ),
                "label": "合并方式",
            }
        },
    },
    "transcribe": {
        "label": "语音转录",
        "desc": "识别语音生成字幕，是字幕、总结、切片等模块的共同前置。",
        "requires": [],
        "manual": False,
        "params": {},
    },
    "subtitle.split": {
        "label": "智能断句",
        "desc": "把过长字幕按语义重新断句，词级时间戳优先，没有时按字数估算。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {
            "allow_no_words": {
                **_select(
                    [
                        ("", "跟随设置（默认）"),
                        ("skip", "仅含词级时间戳时执行"),
                        ("estimate", "无词级时按字数估算切分"),
                    ],
                    "",
                ),
                "label": "无词级时间戳时",
            }
        },
    },
    "subtitle.optimize": {
        "label": "字幕优化",
        "desc": "调用模型校对断句与错别字，产出可应用的修改建议。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {},
    },
    "subtitle.translate": {
        "label": "字幕翻译",
        "desc": "把字幕翻译成目标语言，导出时可直接使用译文字幕。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {
            "target": {
                **_select(
                    [("", "跟随设置"), ("zh", "中文"), ("en", "英文"), ("ja", "日文")],
                    "",
                ),
                "label": "目标语言",
            }
        },
    },
    "video.export": {
        "label": "字幕 / 视频导出",
        "desc": "导出字幕文件，或把字幕烧进视频 / 生成软字幕视频。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {
            "export_mode": {
                **_select(
                    [
                        ("hard", "硬字幕视频"),
                        ("soft", "软字幕视频"),
                        ("subtitles_only", "仅字幕文件"),
                    ],
                    "hard",
                ),
                "label": "导出形式",
            }
        },
    },
    "summary.run": {
        "label": "内容总结",
        "desc": "按角色提示词生成内容总结，切片候选会拿它当挑选依据。",
        "requires": ["transcribe"],
        "manual": False,
        "params": {
            "role": {
                "kind": "role",
                "default": "",
                "label": "总结角色",
            }
        },
    },
    "publish.note": {
        "label": "生成发布草稿",
        "desc": "用总结内容生成标题、简介与标签草稿，可直接进发布页。",
        "requires": ["transcribe", "summary.run"],
        "manual": False,
        "params": {},
    },
    "summary.collection": {
        "label": "合集总览",
        "desc": "多条视频共用合集时，额外生成一篇跨视频的合集总览。",
        "requires": ["transcribe", "summary.run"],
        "manual": False,
        "params": {},
    },
    "clip.analyze": {
        "label": "切片候选生成",
        "desc": "结合内容总结大纲挑选高光/片段候选，产出可剪辑的切片建议。",
        "requires": ["transcribe", "summary.run"],
        "manual": False,
        "params": {
            "kinds": {
                **_select(
                    [("all", "高光 + 片段"), ("highlight", "只要高光"), ("segment", "只要片段")],
                    "all",
                ),
                "label": "候选类型",
            }
        },
    },
    "clip.focus": {
        "label": "主体检测",
        "desc": "检测画面主体位置，供竖屏裁切与封面取景使用。",
        "requires": [],
        "manual": False,
        "params": {},
    },
}


def default_params(module: str) -> dict[str, Any]:
    """取某模块的默认参数（只保留有默认值的键）。"""
    spec = MODULE_SPECS.get(module)
    if not spec:
        raise WBError("VALIDATION", f"未知模块「{module}」")
    out: dict[str, Any] = {}
    for key, meta in (spec.get("params") or {}).items():
        if "default" in meta:
            out[key] = meta["default"]
    return out


def module_label(module: str) -> str:
    spec = MODULE_SPECS.get(module)
    return str((spec or {}).get("label") or module)


def normalize_steps(steps: Any) -> list[dict[str, Any]]:
    """把任意来源的步骤列表洗成 [{"module": str, "params": dict}]。

    不抛错的部分（缺 params、多余键）在这里就地收敛，好让校验器只关心顺序与依赖，
    报错信息也就能保持"人话"。
    """
    if not isinstance(steps, list):
        raise WBError("VALIDATION", "处理步骤必须是数组")
    out: list[dict[str, Any]] = []
    for item in steps:
        if isinstance(item, str):
            module, params = item, {}
        elif isinstance(item, dict):
            module = str(item.get("module") or "").strip()
            raw = item.get("params")
            params = dict(raw) if isinstance(raw, dict) else {}
        else:
            raise WBError("VALIDATION", "处理步骤的每一项必须是模块名或对象")
        if not module:
            raise WBError("VALIDATION", "处理步骤里有空模块")
        if module not in MODULE_SPECS:
            raise WBError("VALIDATION", f"未知模块「{module}」")
        merged = default_params(module)
        merged.update(params)
        out.append({"module": module, "params": merged})
    return out


def validate_steps(steps: Any) -> list[dict[str, Any]]:
    """校验顺序是否满足硬前置依赖，返回规范化后的步骤。

    错误文案必须点名"谁需要谁"，因为用户是在拖拽排序，光说"顺序不对"他改不动。
    """
    items = normalize_steps(steps)
    done: set[str] = set()
    seen: set[str] = set()
    for item in items:
        module = item["module"]
        if module in seen:
            raise WBError("VALIDATION", f"模块「{module_label(module)}」不能重复")
        for req in MODULE_SPECS[module]["requires"]:
            if req not in done:
                raise WBError(
                    "VALIDATION",
                    f"「{module_label(module)}」需要先执行「{module_label(req)}」（且排在它前面）",
                )
        seen.add(module)
        if module == "merge.run":
            # 合并产出的是另一条视频，之前的转录/总结对新的它不算数。
            done = {"merge.run"}
        else:
            done.add(module)
    return items


def ensure_prerequisites(steps: Any, new_module: str) -> dict[str, Any]:
    """把一个模块加入步骤列表时，自动在它前面补齐缺失的前置。

    返回 {"steps": [...], "auto_added": [模块名, ...]}；auto_added 是给界面
    提示"我顺手替你加了两个模块"用的，不参与执行。
    """
    if new_module not in MODULE_SPECS:
        raise WBError("VALIDATION", f"未知模块「{new_module}」")
    items = normalize_steps(steps)
    if any(item["module"] == new_module for item in items):
        return {"steps": items, "auto_added": []}

    # 插入点固定在最后一个 merge.run 之后：合并之前的模块对新视频无效。
    anchor = 0
    for index, item in enumerate(items):
        if item["module"] == "merge.run":
            anchor = index + 1

    present = {item["module"] for item in items}
    ordered: list[str] = []

    def collect(module: str) -> None:
        for req in MODULE_SPECS[module]["requires"]:
            collect(req)
            if req not in present and req not in ordered:
                ordered.append(req)

    collect(new_module)

    auto_added: list[str] = []
    insert_at = anchor
    for module in ordered:
        items.insert(insert_at, {"module": module, "params": default_params(module)})
        insert_at += 1
        auto_added.append(module)
    items.append({"module": new_module, "params": default_params(new_module)})
    return {"steps": items, "auto_added": auto_added}


def validate_config_modes(modes: Any) -> None:
    """校验落盘的自定义模式。配置层只认这一份判据，别再抄第二份。"""
    if modes is None:
        return
    if not isinstance(modes, list):
        raise WBError("VALIDATION", "task_modes 必须是数组")
    seen_ids: set[str] = set()
    seen_names: set[str] = set()
    for item in modes:
        if not isinstance(item, dict):
            raise WBError("VALIDATION", "task_modes 的每一项必须是对象")
        mode_id = str(item.get("id") or "").strip()
        name = str(item.get("name") or "").strip()
        if not mode_id or not mode_id.startswith("tm_"):
            raise WBError("VALIDATION", f"自定义模式 id 不合法：{mode_id or '(空)'}")
        if not name:
            raise WBError("VALIDATION", "自定义模式必须有名称")
        if mode_id in seen_ids:
            raise WBError("VALIDATION", f"自定义模式 id 重复：{mode_id}")
        if name in seen_names:
            raise WBError("VALIDATION", f"自定义模式名称重复：{name}")
        seen_ids.add(mode_id)
        seen_names.add(name)
        try:
            validate_steps(item.get("steps") or [])
        except WBError as exc:
            raise WBError("VALIDATION", f"自定义模式「{name}」：{_err_text(exc)}") from exc


def _err_text(exc: Exception) -> str:
    return str(getattr(exc, "message", "") or exc)


# ---------------------------------------------------------------------------
# 2. 内置模式
# ---------------------------------------------------------------------------

BUILTIN_TASK_MODES: list[dict[str, Any]] = [
    {
        "id": "download_only",
        "name": "仅下载 / 导入",
        "desc": "只把素材拿进项目库，不做任何处理。",
        "steps": [],
        "builtin": True,
    },
    {
        "id": "transcribe_summary",
        "name": "转录与总结",
        "desc": "转录后直接出一份内容总结，最常用的默认模式。",
        "steps": [
            {"module": "transcribe", "params": {}},
            {"module": "summary.run", "params": {"role": ""}},
        ],
        "builtin": True,
    },
    {
        "id": "refine_sub_summary",
        "name": "精修字幕与总结",
        "desc": "转录 → 字幕优化 → 总结 → 发布草稿，适合直接要成稿的口播视频。",
        "steps": [
            {"module": "transcribe", "params": {}},
            {"module": "subtitle.split", "params": {}},
            {"module": "subtitle.optimize", "params": {}},
            {"module": "summary.run", "params": {"role": ""}},
            {"module": "publish.note", "params": {}},
        ],
        "builtin": True,
    },
    {
        "id": "summary_clips",
        "name": "总结与切片候选",
        "desc": "先总结，再结合总结大纲挑切片候选。",
        "steps": [
            {"module": "transcribe", "params": {}},
            {"module": "summary.run", "params": {"role": ""}},
            {"module": "clip.analyze", "params": {"kinds": "all"}},
        ],
        "builtin": True,
    },
    {
        "id": "merge_full",
        "name": "合并片段并全套处理",
        "desc": "先合并多段素材，再转录、总结并生成切片候选。",
        "steps": [
            {"module": "merge.run", "params": {"mode": "auto"}},
            {"module": "transcribe", "params": {}},
            {"module": "summary.run", "params": {"role": ""}},
            {"module": "clip.analyze", "params": {"kinds": "all"}},
        ],
        "builtin": True,
    },
]

DEFAULT_TASK_MODE_ID = "transcribe_summary"


def builtin_mode(mode_id: str) -> dict[str, Any] | None:
    for mode in BUILTIN_TASK_MODES:
        if mode["id"] == mode_id:
            return mode
    return None


def all_modes(custom_modes: Any = None) -> list[dict[str, Any]]:
    """内置 + 自定义，自定义排后面（内置是稳定参照，不随用户改动浮动）。"""
    out = [dict(mode) for mode in BUILTIN_TASK_MODES]
    for item in custom_modes or []:
        if isinstance(item, dict):
            out.append(
                {
                    "id": str(item.get("id") or ""),
                    "name": str(item.get("name") or ""),
                    "desc": str(item.get("desc") or ""),
                    "steps": normalize_steps(item.get("steps") or []),
                    "builtin": False,
                }
            )
    return out


def modules_view() -> list[dict[str, Any]]:
    """给前端的模块目录（顺序即 MODULE_ORDER）。"""
    out: list[dict[str, Any]] = []
    for module in MODULE_ORDER:
        spec = MODULE_SPECS[module]
        out.append(
            {
                "module": module,
                "label": spec["label"],
                "desc": spec["desc"],
                "requires": list(spec["requires"]),
                "manual": bool(spec["manual"]),
                "params": spec["params"],
                "default_params": default_params(module),
            }
        )
    return out


# ---------------------------------------------------------------------------
# 3. 流水线编排
# ---------------------------------------------------------------------------


class PipelineCoordinator:
    """把一条自定义模式跑成真实任务序列。

    每个项目一条后台线程，线程里逐个模块调用 service 现有的公开方法（transcribe_start
    等），再等 JobManager 里的任务到终态。这样取消、重试、进度全部沿用既有语义，
    这里只负责"下一步跑什么"。
    """

    POLL_SECONDS = 0.5
    WAIT_TIMEOUT = 6 * 3600

    def __init__(self, service: Any) -> None:
        self.service = service
        self._lock = threading.RLock()
        self._pending: dict[str, dict[str, Any]] = {}
        self._threads: list[threading.Thread] = []
        self._collections_done: set[str] = set()

    # -- 对外入口 ---------------------------------------------------------

    def start_for_projects(
        self,
        project_ids: list[str],
        steps: Any = None,
        mode_id: str = "",
        *,
        collection_title: str = "",
        out_dir: str = "",
    ) -> dict[str, Any]:
        """素材已经在项目库里之后调用：按模式把每条项目跑一遍。"""
        items = self._resolve_steps(steps, mode_id)
        ids = [str(pid) for pid in project_ids if str(pid).strip()]
        if not ids:
            return {"started": False, "projects": [], "mode_id": mode_id}
        if not items:
            return {"started": False, "projects": ids, "mode_id": mode_id}
        self._launch(ids, items, mode_id, collection_title, str(out_dir or "").strip())
        return {"started": True, "projects": ids, "mode_id": mode_id, "steps": items}

    def start_for_download(
        self,
        job_id: str,
        steps: Any = None,
        mode_id: str = "",
        *,
        out_dir: str = "",
    ) -> dict[str, Any]:
        """下载任务的产物项目在任务成功后才存在，所以先派一条线程盯它。"""
        items = self._resolve_steps(steps, mode_id)
        if not items:
            return {"started": False, "job_id": job_id, "mode_id": mode_id}
        thread = threading.Thread(
            target=self._watch_download,
            args=(str(job_id), items, mode_id, str(out_dir or "").strip()),
            name=f"wb-pipeline-download-{job_id}",
            daemon=True,
        )
        self._track(thread)
        thread.start()
        return {"started": True, "job_id": job_id, "mode_id": mode_id, "steps": items}

    def pending_merges(self) -> dict[str, Any]:
        with self._lock:
            items = [dict(item) for item in self._pending.values()]
        items.sort(key=lambda item: str(item.get("created_at") or ""))
        return {"items": items, "pending": items, "count": len(items)}

    def confirm_merge(
        self,
        pending_id: str = "",
        paths: Any = None,
        mode: str = "",
        title: str = "",
        post_steps: Any = None,
        out_dir: str = "",
    ) -> dict[str, Any]:
        """用户确认待合并片段之后：起合并任务，成功就导入成新项目再跑后续步骤。

        `pending_id` 命中待确认队列时沿用队列里登记的片段与后续步骤；「合并片段」是
        模式第一步时前端还没有队列记录，这时直接用传入的 `paths` / `post_steps` 起一条。
        """
        key = str(pending_id or "").strip()
        with self._lock:
            pending = self._pending.get(key) if key else None
        if key and pending is None:
            raise WBError("NOT_FOUND", "待合并任务不存在，可能已经启动或取消")
        override = validate_steps(post_steps) if post_steps else []
        effective_out_dir = str(out_dir or (pending or {}).get("out_dir") or "").strip()
        if pending is None:
            pending = {
                "id": key or f"pm_{uuid.uuid4().hex[:10]}",
                "title": str(title or "合并视频"),
                "mode": str(mode or "auto"),
                "out_dir": effective_out_dir,
                "segments": [],
                "post_steps": override,
                "mode_id": str(getattr(self.service.cfg.app, "active_task_mode", "") or ""),
                "collection_title": "",
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            }
        else:
            pending = dict(pending)
            pending["out_dir"] = effective_out_dir
            if override:
                pending["post_steps"] = override
        chosen = [str(path) for path in (paths or []) if str(path).strip()]
        if not chosen:
            chosen = [str(seg.get("path") or "") for seg in pending.get("segments") or []]
            chosen = [path for path in chosen if path]
        if len(chosen) < 2:
            raise WBError("VALIDATION", "合并至少需要两段素材")
        merge_mode = str(mode or pending.get("mode") or "auto")
        explicit_title = str(title or "").strip()
        pending_title = str(pending.get("title") or "").strip()
        out_name = explicit_title or (
            pending_title if pending_title not in ("", "合并视频") else ""
        )
        merge_kwargs: dict[str, Any] = {
            "paths": chosen,
            "mode": merge_mode,
            "out_name": out_name,
        }
        if effective_out_dir:
            merge_kwargs["out_dir"] = effective_out_dir
        result = self.service.merge_start(**merge_kwargs)
        job = result.get("job") if isinstance(result, dict) else None
        if not isinstance(job, dict):
            job = result if isinstance(result, dict) else {}
        if key:
            with self._lock:
                self._pending.pop(key, None)
        thread = threading.Thread(
            target=self._finish_merge,
            args=(pending, job, out_name),
            name=f"wb-pipeline-merge-{pending['id']}",
            daemon=True,
        )
        self._track(thread)
        thread.start()
        self._emit_pending()
        return {"pending_id": pending_id, "job": job, "started": True}

    def cancel_merge(self, pending_id: str) -> dict[str, Any]:
        with self._lock:
            existed = self._pending.pop(str(pending_id), None) is not None
        if not existed:
            raise WBError("NOT_FOUND", "待合并任务不存在，可能已经启动或取消")
        self._emit_pending()
        result = {"canceled": pending_id}
        result.update(self.pending_merges())
        return result

    # -- 步骤解析 ---------------------------------------------------------

    def _resolve_steps(self, steps: Any, mode_id: str) -> list[dict[str, Any]]:
        if steps:
            return validate_steps(steps)
        wanted = str(mode_id or getattr(self.service.cfg.app, "active_task_mode", "") or "").strip()
        if not wanted:
            wanted = DEFAULT_TASK_MODE_ID
        for mode in all_modes(getattr(self.service.cfg.app, "task_modes", [])):
            if mode["id"] == wanted:
                return validate_steps(mode.get("steps") or [])
        # 配置里存着一个已经不存在的模式：回默认，不在这里抛错，否则下载会整条失败。
        fallback = builtin_mode(DEFAULT_TASK_MODE_ID) or BUILTIN_TASK_MODES[0]
        return validate_steps(fallback.get("steps") or [])

    # -- 线程管理 ---------------------------------------------------------

    def _track(self, thread: threading.Thread) -> None:
        with self._lock:
            self._threads = [item for item in self._threads if item.is_alive()]
            self._threads.append(thread)

    def _spawn(self, target: Any, *args: Any, **kwargs: Any) -> threading.Thread:
        thread = threading.Thread(target=target, args=args, kwargs=kwargs, daemon=True)
        self._track(thread)
        thread.start()
        return thread

    def _watch_download(
        self, job_id: str, steps: list[dict[str, Any]], mode_id: str, out_dir: str = ""
    ) -> None:
        try:
            job = self._wait_job(job_id)
        except Exception as exc:  # noqa: BLE001 - 后台线程不能把异常抛给空气
            self._toast(f"处理模式未启动：{_err_text(exc)}", "error")
            return
        if str(job.get("status")) != "succeeded":
            self._toast("下载未成功，处理模式已跳过", "warning")
            return
        result = job.get("result") if isinstance(job.get("result"), dict) else {}
        ids = _extract_project_ids(result)
        if not ids:
            self._toast("下载完成但没找到项目，处理模式已跳过", "warning")
            return
        try:
            collection_title = ""
            for project_id in ids:
                project = self._project(project_id)
                collection_title = str(project.get("collection_title") or "").strip()
                if collection_title:
                    break
            self.start_for_projects(
                ids, steps, mode_id, collection_title=collection_title, out_dir=out_dir
            )
        except Exception as exc:  # noqa: BLE001
            self._toast(f"处理模式启动失败：{_err_text(exc)}", "error")

    def _launch(
        self,
        project_ids: list[str],
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
    ) -> None:
        collection_title = self._resolve_collection_title(project_ids, steps, collection_title)
        clean_out_dir = str(out_dir or "").strip()
        merge_index = next((i for i, step in enumerate(steps) if step["module"] == "merge.run"), -1)
        if merge_index < 0:
            if self._wants_collection_overview(project_ids, steps):
                if clean_out_dir:
                    self._spawn(
                        self._run_batch,
                        project_ids,
                        steps,
                        mode_id,
                        collection_title,
                        clean_out_dir,
                    )
                else:
                    self._spawn(self._run_batch, project_ids, steps, mode_id, collection_title)
                return
            for project_id in project_ids:
                if clean_out_dir:
                    self._spawn(
                        self._run_project,
                        project_id,
                        steps,
                        mode_id,
                        collection_title,
                        out_dir=clean_out_dir,
                    )
                else:
                    self._spawn(self._run_project, project_id, steps, mode_id, collection_title)
            return

        pre_steps = steps[:merge_index]
        merge_params = dict(steps[merge_index].get("params") or {})
        post_steps = steps[merge_index + 1 :]
        if pre_steps:
            self._spawn(
                self._run_pre_then_queue_merge,
                project_ids,
                pre_steps,
                post_steps,
                merge_params,
                mode_id,
                collection_title,
                clean_out_dir,
            )
            return
        # 合并是第一步：素材就是各项目现有的源文件，直接进待确认队列。
        segments: list[dict[str, Any]] = []
        for project_id in project_ids:
            path = self._source_path(project_id)
            if not path:
                continue
            project = self._project(project_id)
            segments.append(
                {
                    "path": path,
                    "name": str(project.get("title") or project_id),
                    "project_id": project_id,
                }
            )
        self._register_pending(
            segments, post_steps, merge_params, mode_id, collection_title, clean_out_dir
        )

    @staticmethod
    def _wants_collection_overview(project_ids: list[str], steps: list[dict[str, Any]]) -> bool:
        """合集总览只对"同一批至少两条"有意义，单条项目的模式不该触发它。"""
        if len(project_ids) < 2:
            return False
        return any(step["module"] == "summary.collection" for step in steps)

    def _resolve_collection_title(
        self, project_ids: list[str], steps: list[dict[str, Any]], collection_title: str
    ) -> str:
        """本地导入不带合集名：批次要出总览时就地补一个，并写回每条项目。"""
        title = str(collection_title or "").strip()
        if title or not self._wants_collection_overview(project_ids, steps):
            return title
        first = self._project(project_ids[0])
        title = str(first.get("title") or "").strip()
        if not title:
            title = f"批次-{time.strftime('%Y%m%d-%H%M%S')}"
        for project_id in project_ids:
            try:
                self.service.repo.project_update(project_id, collection_title=title)
            except Exception as exc:  # noqa: BLE001 - 写不回名字也要把批次跑完
                logger.warning("合集名写回失败（%s）：%s", project_id, _err_text(exc))
        return title

    def _run_batch(
        self,
        project_ids: list[str],
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
    ) -> None:
        """整批并行跑完再统一补合集总览：总览要求同合集每条都有总结。"""
        states: list[dict[str, Any]] = []
        guard = threading.Lock()
        clean_out_dir = str(out_dir or "").strip()

        def _work(project_id: str) -> None:
            kwargs: dict[str, Any] = {"return_state": True}
            if clean_out_dir:
                kwargs["out_dir"] = clean_out_dir
            state = self._run_project(project_id, steps, mode_id, collection_title, **kwargs)
            if state is not None:
                with guard:
                    states.append(state)

        threads = [
            threading.Thread(
                target=_work,
                args=(project_id,),
                name=f"wb-pipeline-{project_id}",
                daemon=True,
            )
            for project_id in project_ids
        ]
        for thread in threads:
            self._track(thread)
            thread.start()
        for thread in threads:
            thread.join()
        self._finalize_collection_overview(project_ids, steps, mode_id, collection_title, states)

    def _finalize_collection_overview(
        self,
        project_ids: list[str],
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        states: list[dict[str, Any]],
    ) -> None:
        if not self._wants_collection_overview(project_ids, steps) or not collection_title:
            return
        key = f"{mode_id}:{collection_title}"
        with self._lock:
            if key in self._collections_done:
                return
        summarized = {
            str(state.get("project_id") or "") for state in states if state.get("has_summary")
        }
        if len(summarized) < 2:
            return
        try:
            self.service.summary_collection_overview(collection=collection_title)
        except Exception as exc:  # noqa: BLE001 - 总览是锦上添花，不该让整批失败
            text = _err_text(exc)
            logger.warning("合集总览未生成（%s）：%s", collection_title, text)
            if str(getattr(exc, "code", "") or "") != "CONFLICT":
                self._toast(f"合集总览失败：{text}", "warning")
            return
        with self._lock:
            self._collections_done.add(key)

    def _run_pre_then_queue_merge(
        self,
        project_ids: list[str],
        pre_steps: list[dict[str, Any]],
        post_steps: list[dict[str, Any]],
        merge_params: dict[str, Any],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
    ) -> None:
        segments: list[dict[str, Any]] = []
        clean_out_dir = str(out_dir or "").strip()
        for project_id in project_ids:
            kwargs: dict[str, Any] = {"return_state": True}
            if clean_out_dir:
                kwargs["out_dir"] = clean_out_dir
            state = self._run_project(project_id, pre_steps, mode_id, collection_title, **kwargs)
            if not state:
                continue
            path = str(state.get("last_video_path") or "") or self._source_path(project_id)
            if not path:
                continue
            project = self._project(project_id)
            segments.append(
                {
                    "path": path,
                    "name": str(project.get("title") or project_id),
                    "project_id": project_id,
                }
            )
        self._register_pending(
            segments, post_steps, merge_params, mode_id, collection_title, clean_out_dir
        )

    def _register_pending(
        self,
        segments: list[dict[str, Any]],
        post_steps: list[dict[str, Any]],
        merge_params: dict[str, Any],
        mode_id: str,
        collection_title: str,
        out_dir: str = "",
    ) -> None:
        if len(segments) < 2:
            self._toast("待合并的片段不足两段，合并步骤已跳过", "warning")
            return
        pending = {
            "id": f"pm_{uuid.uuid4().hex[:10]}",
            "title": str(merge_params.get("out_name") or collection_title or "合并视频"),
            "mode": str(merge_params.get("mode") or "auto"),
            "out_dir": str(out_dir or "").strip(),
            "segments": segments,
            "post_steps": post_steps,
            "mode_id": mode_id,
            "collection_title": collection_title,
            "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        }
        with self._lock:
            self._pending[pending["id"]] = pending
        self._emit_pending()
        self.service.events.emit("task_mode.waiting_merge", {"pending": _public_pending(pending)})
        self._toast("前序步骤已完成，请在「新建任务」页确认待合并片段顺序并启动合并", "info")

    def _finish_merge(self, pending: dict[str, Any], job: dict[str, Any], title: str) -> None:
        job_id = str(job.get("id") or "")
        if not job_id:
            self._toast("合并任务没起来，后续步骤已跳过", "error")
            return
        try:
            done = self._wait_job(job_id)
        except Exception as exc:  # noqa: BLE001
            self._toast(f"合并失败：{_err_text(exc)}", "error")
            return
        if str(done.get("status")) != "succeeded":
            self._toast("合并失败，后续步骤已跳过", "error")
            return
        result = done.get("result") if isinstance(done.get("result"), dict) else {}
        merged_path = str((result or {}).get("path") or "")
        if not merged_path:
            self._toast("合并完成但找不到产物，后续步骤已跳过", "error")
            return
        try:
            imported = self.service.import_local([merged_path])
        except Exception as exc:  # noqa: BLE001
            self._toast(f"合并产物导入失败：{_err_text(exc)}", "error")
            return
        ids = _extract_project_ids(imported)
        if not ids:
            self._toast("合并产物没导入成项目，后续步骤已跳过", "error")
            return
        merged_id = ids[0]
        project_title = str(title or "").strip() or Path(merged_path).stem
        try:
            self.service.repo.project_update(merged_id, title=project_title)
        except Exception:  # noqa: BLE001 - 改名失败不影响主流程
            pass
        self.service.events.emit("library.changed", {"reason": "merge"})
        post_steps = list(pending.get("post_steps") or [])
        if post_steps:
            eff_out_dir = str(pending.get("out_dir") or "").strip()
            kwargs: dict[str, Any] = {}
            if eff_out_dir:
                kwargs["out_dir"] = eff_out_dir
            self._run_project(
                merged_id,
                post_steps,
                str(pending.get("mode_id") or ""),
                str(pending.get("collection_title") or ""),
                **kwargs,
            )
        else:
            self._toast("合并完成", "info")

    # -- 单项目执行 -------------------------------------------------------

    def _run_project(
        self,
        project_id: str,
        steps: list[dict[str, Any]],
        mode_id: str,
        collection_title: str,
        *,
        out_dir: str = "",
        return_state: bool = False,
    ) -> dict[str, Any] | None:
        state: dict[str, Any] = {
            "project_id": project_id,
            "has_source": False,
            "has_transcript": False,
            "has_summary": False,
            "translated_lang": "",
            "last_video_path": "",
            "out_dir": str(out_dir or "").strip(),
            "skipped": [],
            "failed": [],
        }
        try:
            state["has_transcript"] = bool(self.service.repo.transcript_get(project_id))
            state["has_summary"] = bool(self.service.repo.summary_latest(project_id))
            state["last_video_path"] = self._source_path(project_id)
            state["has_source"] = bool(state["last_video_path"])
        except Exception:  # noqa: BLE001 - 项目被删了就按空状态跑，让具体模块报错
            pass

        total = len(steps)
        for index, step in enumerate(steps, start=1):
            module = step["module"]
            params = dict(step.get("params") or {})
            self._progress(project_id, mode_id, module, index, total, "running")
            try:
                status = self._run_step(project_id, module, params, state)
            except Exception as exc:  # noqa: BLE001 - 单步失败不该把整条线程打死
                state["failed"].append({"module": module, "reason": _err_text(exc)})
                self._progress(project_id, mode_id, module, index, total, "failed", _err_text(exc))
                if module in ("transcribe", "merge.run"):
                    state["has_transcript"] = False
                elif module == "summary.run":
                    state["has_summary"] = False
                continue
            self._progress(project_id, mode_id, module, index, total, status)
        if return_state:
            return state
        return None

    def _run_step(
        self,
        project_id: str,
        module: str,
        params: dict[str, Any],
        state: dict[str, Any],
    ) -> str:
        if module == "merge.run":
            # 合并由 _launch 在批次层处理；单项目线程里出现说明配置有病，直接跳过。
            state["skipped"].append({"module": module, "reason": "合并步骤需要整批处理"})
            return "skipped"
        if module == "transcribe":
            if not state["has_source"]:
                state["skipped"].append({"module": module, "reason": "没有可转录的源视频"})
                return "skipped"
            self._transcribe(project_id)
            state["has_transcript"] = True
            return "succeeded"
        if module in (
            "subtitle.split",
            "subtitle.optimize",
            "subtitle.translate",
            "video.export",
            "summary.run",
        ):
            if not state["has_transcript"]:
                state["skipped"].append({"module": module, "reason": "前置语音转录未完成，已跳过"})
                return "skipped"
        if module in ("publish.note", "summary.collection", "clip.analyze"):
            if not state["has_summary"]:
                state["skipped"].append({"module": module, "reason": "前置内容总结未完成，已跳过"})
                return "skipped"

        if module == "subtitle.split":
            return self._split(project_id, params, state)
        if module == "subtitle.optimize":
            self._optimize(project_id, params)
        elif module == "subtitle.translate":
            state["translated_lang"] = self._translate(project_id, params)
        elif module == "video.export":
            output = self._export(
                project_id, params, state["translated_lang"], state.get("out_dir", "")
            )
            if output:
                state["last_video_path"] = output
        elif module == "summary.run":
            self._summarize(project_id, params)
            state["has_summary"] = True
        elif module == "publish.note":
            self.service.publish_note(project_id=project_id)
        elif module == "summary.collection":
            return "succeeded"  # 跨项目，由批次尾部统一处理
        elif module == "clip.analyze":
            self._analyze_clips(project_id, params)
        elif module == "clip.focus":
            self._focus(project_id, params)
        else:
            raise WBError("VALIDATION", f"未知模块「{module}」")
        return "succeeded"

    # -- 各模块落地 -------------------------------------------------------

    def _transcribe(self, project_id: str) -> None:
        service = self.service
        target = str(service.cfg.transcribe.model or "") or None
        found = _model_spec(target)
        if found is not None and not _model_ready(service, found):
            job = service.jobs.submit("model.download", None, {"name": found})
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", "语音模型下载失败，转录没有开始")
        result = service.transcribe_start(project_ids=[project_id])
        jobs = result.get("jobs") if isinstance(result, dict) else None
        if not jobs:
            # 已有字幕时 transcribe_start 会走 skipped，这算达成目标。
            return
        for job in jobs:
            done = self._wait_job(_job_id(job))
            if str(done.get("status")) != "succeeded":
                raise WBError("CONFLICT", "语音转录失败")

    def _split(self, project_id: str, params: dict[str, Any], state: dict[str, Any]) -> str:
        service = self.service
        raw_allow = str(params.get("allow_no_words") or "").strip().lower()
        if raw_allow == "estimate":
            allow = True
        elif raw_allow == "skip":
            allow = False
        elif raw_allow == "":
            # 空值 = 跟随设置 subtitle.split_allow_no_words。
            allow = bool(getattr(service.cfg.subtitle, "split_allow_no_words", False))
        else:
            # 非法值不猜：按「跳过」处理，避免字符串被当 truthy 悄悄改写时间轴。
            allow = False
        result = service.subtitle_split(project_id, allow_no_words=allow)
        job = result.get("job") if isinstance(result, dict) else result
        jid = _job_id(job)
        done = self._wait_job(jid)
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "智能断句失败")
        res = done.get("result") or {}
        if res.get("skipped"):
            state["skipped"].append(
                {"module": "subtitle.split", "reason": str(res.get("reason") or "")}
            )
            return "skipped"
        service.subtitle_split_apply(project_id, job_id=jid)
        return "succeeded"

    def _optimize(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        # 0/缺省 ＝ 跟随执行档位，由 service.subtitle_optimize 解析；不要在这里补一个魔数。
        batch = int(params.get("batch_size") or 0)
        result = service.subtitle_optimize(project_id, batch_size=batch, auto_apply=False)
        jid = _job_id(result.get("job") if isinstance(result, dict) else result)
        done = self._wait_job(jid)
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "字幕优化失败")
        res = done.get("result") or {}
        changes = res.get("changes") or []
        if changes and not res.get("auto_applied"):
            service.subtitle_optimize_apply(project_id, changes=changes, job_id=jid)

    def _translate(self, project_id: str, params: dict[str, Any]) -> str:
        service = self.service
        target = str(params.get("target") or "") or str(
            service.cfg.subtitle.translate.target or "auto"
        )
        result = service.subtitle_translate(project_id, target=target)
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "字幕翻译失败")
        resolved = str((done.get("result") or {}).get("target") or target)
        service.subtitle_translation_apply(project_id, target=resolved)
        return resolved

    def _export(
        self, project_id: str, params: dict[str, Any], language: str, out_dir: str = ""
    ) -> str:
        service = self.service
        mode = str(params.get("export_mode") or "hard")
        effective_out_dir = str(params.get("out_dir") or out_dir or "").strip()
        if mode == "subtitles_only":
            service.subtitle_export(
                project_id,
                formats=["srt", "ass"],
                mode="none",
                language=language,
                out_dir=effective_out_dir,
            )
            return ""
        height = 0
        if mode == "hard":
            height = int(params.get("height") or 0)
        result = service.subtitle_export(
            project_id,
            formats=["srt", "ass"],
            mode=mode,
            height=height,
            language=language,
            out_dir=effective_out_dir,
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "视频导出失败")
        return str((done.get("result") or {}).get("output") or "")

    def _summarize(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        result = service.summary_start(project_id=project_id, role=str(params.get("role") or ""))
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "内容总结失败")

    def _analyze_clips(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        kinds = str(params.get("kinds") or "all")
        mapping = {
            "all": ["highlight", "segment"],
            "highlight": ["highlight"],
            "segment": ["segment"],
        }
        result = service.clip_analyze(
            project_id=project_id,
            kinds=mapping.get(kinds, ["highlight", "segment"]),
            require_summary=True,
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "切片候选生成失败")

    def _focus(self, project_id: str, params: dict[str, Any]) -> None:
        service = self.service
        result = service.clip_focus_analyze(
            project_id=project_id, subject=str(params.get("subject") or "")
        )
        job = result.get("job") if isinstance(result, dict) else result
        done = self._wait_job(_job_id(job))
        if str(done.get("status")) != "succeeded":
            raise WBError("CONFLICT", "主体检测失败")

    # -- 小工具 -----------------------------------------------------------

    def _wait_job(self, job_id: str) -> dict[str, Any]:
        if not job_id:
            raise WBError("CONFLICT", "没有拿到后台任务号")
        deadline = time.time() + self.WAIT_TIMEOUT
        while True:
            job = self.service.jobs.get(job_id)
            status = str(job.get("status") or "")
            if status in ("succeeded", "failed", "canceled"):
                return job
            if time.time() >= deadline:
                raise WBError("CONFLICT", "等待后台任务超时")
            time.sleep(self.POLL_SECONDS)

    def _project(self, project_id: str) -> dict[str, Any]:
        try:
            return self.service.repo.project_get(project_id) or {}
        except Exception:  # noqa: BLE001
            return {}

    def _source_path(self, project_id: str) -> str:
        try:
            return str(self.service._source_file_or_empty(project_id) or "")
        except Exception:  # noqa: BLE001
            return ""

    def _progress(
        self,
        project_id: str,
        mode_id: str,
        module: str,
        index: int,
        total: int,
        status: str,
        message: str = "",
    ) -> None:
        payload = {
            "project_id": project_id,
            "mode_id": mode_id,
            "module": module,
            "label": module_label(module),
            "index": index,
            "total": total,
            "status": status,
            "message": message,
        }
        try:
            self.service.events.emit("task_mode.progress", payload)
        except Exception:  # noqa: BLE001
            pass

    def _emit_pending(self) -> None:
        try:
            self.service.events.emit("task_mode.pending_merges", self.pending_merges())
        except Exception:  # noqa: BLE001
            pass

    def _toast(self, text: str, level: str = "info") -> None:
        try:
            self.service.events.toast(text, level)
        except Exception:  # noqa: BLE001
            pass


def _job_id(job: Any) -> str:
    if isinstance(job, dict):
        return str(job.get("id") or job.get("job_id") or "")
    return str(job or "")


def _public_pending(pending: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in pending.items() if key != "post_steps"}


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
