"""Step normalization, DAG prerequisite validation, and config checks."""

from __future__ import annotations

from typing import Any

from video_workbench.app.errors import WBError
from video_workbench.core.modes._proxy import _TM


def normalize_steps(steps: Any) -> list[dict[str, Any]]:
    """把任意来源的步骤列表洗成 [{"module": str, "params": dict}]。

    不抛错的部分（缺 params、多余键）在这里就地收敛，好让校验器只关心顺序与依赖，
    报错信息也就能保持"人话"。
    """
    if not isinstance(steps, list):
        raise WBError("VALIDATION", "处理步骤必须是数组")
    out: list[dict[str, Any]] = []
    seen_review = False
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
        if module not in _TM.MODULE_SPECS:
            raise WBError("VALIDATION", f"未知模块「{module}」")
        if module == "merge.run":
            seen_review = False
        explicit_scope = str(params.get("scope") or "").strip()
        if module == "clip.export" and str(params.get("export_preset_id") or "").strip():
            # 绑定了导出规格预设的 clip.export：只保留显式给出的键，不注入默认值。
            # 否则预设里被用户改过的项会被默认值盖掉（例如 fade_ms 默认 200）。
            merged = dict(params)
            if seen_review and not explicit_scope:
                merged["scope"] = "picked"
        else:
            merged = _TM.default_params(module)
            merged.update(params)
            if seen_review and module in _TM._PICKED_SCOPE_MODULES and not explicit_scope:
                # 兼容老自定义模式：位于 clip.review 之后且未显式指定 scope 的下游步骤默认跟随人工挑片。
                merged["scope"] = "picked"
        if module == "clip.review":
            seen_review = True
        out.append({"module": module, "params": merged})
    return out


def validate_steps(steps: Any) -> list[dict[str, Any]]:
    """校验顺序是否满足硬前置依赖，返回规范化后的步骤。

    错误文案必须点名"谁需要谁"，因为用户是在拖拽排序，光说"顺序不对"他改不动。
    """
    items = _TM.normalize_steps(steps)
    done: set[str] = set()
    seen: set[str] = set()
    for item in items:
        module = item["module"]
        if module in seen:
            raise WBError("VALIDATION", f"模块「{_TM.module_label(module)}」不能重复")
        for req in _TM.MODULE_SPECS[module]["requires"]:
            if req not in done:
                raise WBError(
                    "VALIDATION",
                    f"「{_TM.module_label(module)}」需要先执行「{_TM.module_label(req)}」（且排在它前面）",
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
    if new_module not in _TM.MODULE_SPECS:
        raise WBError("VALIDATION", f"未知模块「{new_module}」")
    items = _TM.normalize_steps(steps)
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
        for req in _TM.MODULE_SPECS[module]["requires"]:
            collect(req)
            if req not in present and req not in ordered:
                ordered.append(req)

    collect(new_module)

    auto_added: list[str] = []
    insert_at = anchor
    for module in ordered:
        items.insert(insert_at, {"module": module, "params": _TM.default_params(module)})
        insert_at += 1
        auto_added.append(module)
    new_params = _TM.default_params(new_module)
    if new_module in _TM._PICKED_SCOPE_MODULES and any(
        item["module"] == "clip.review" for item in items[anchor:]
    ):
        new_params["scope"] = "picked"
    items.append({"module": new_module, "params": new_params})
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
            _TM.validate_steps(item.get("steps") or [])
        except WBError as exc:
            raise WBError("VALIDATION", f"自定义模式「{name}」：{_TM._err_text(exc)}") from exc


def _err_text(exc: Exception) -> str:
    return str(getattr(exc, "message", "") or exc)
