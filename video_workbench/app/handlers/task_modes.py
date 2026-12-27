"""WorkbenchService handler mixin: task_modes."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from typing import Any


class TaskModesMixin:
    def _pipeline_out_dir(self, out_dir: str) -> str:
        """流水线入口先过输出目录四条判据：落进任务 payload 的 out_dir 之后会在续跑/重试时
        被自动信任，所以必须是「启动时确实校验过」的值。"""
        text = str(out_dir or "").strip()
        return str(self._resolve_manual_out_dir(text)) if text else ""

    def task_mode_list(self) -> dict[str, Any]:
        """处理模式清单：内置 + 自定义 + 可选模块目录 + 分组 + 总结角色 + 样式/模型/引擎。"""
        engine_labels = {
            "auto": "自动路由",
            "whisper": "Whisper",
            "parakeet": "Parakeet",
            "qwen3-asr": "Qwen3-ASR",
        }
        return {
            "modes": _S.task_modes_mod.all_modes(self.cfg.app.task_modes),
            "active_id": self.cfg.app.active_task_mode,
            "modules": _S.task_modes_mod.modules_view(),
            "groups": _S.task_modes_mod.groups_view(),
            "roles": _S.summarizer.roles_view(),
            "styles": [
                {"id": str(s.get("id") or ""), "name": str(s.get("name") or "")}
                for s in self.style_list()
            ],
            "models": [
                {
                    "id": str(m.get("spec") or ""),
                    "label": (
                        f"{m.get('provider_name') or m.get('provider') or ''}"
                        f" / {m.get('model') or ''}"
                    ).strip(" /"),
                }
                for m in (self.summary_models().get("items") or [])
            ],
            "engines": [
                {"id": name, "label": engine_labels.get(name, name)} for name in _S.ASR_ENGINES
            ],
            "export_presets": _S.clip_presets.all_presets(self.cfg.clip.export_presets),
        }

    def clip_export_preset_list(self) -> dict[str, Any]:
        """内置（只读）+ 自定义导出规格预设。"""
        return {"presets": _S.clip_presets.all_presets(self.cfg.clip.export_presets)}

    def clip_export_preset_save(
        self,
        id: str = "",
        name: str = "",
        desc: str = "",
        config: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """保存自定义导出规格预设：名称非空且唯一，18 项字段严格校验。"""
        clean_name = str(name or "").strip()
        if not clean_name:
            raise _S.WBError("VALIDATION", "导出预设必须有名称")
        if len(clean_name) > 40:
            raise _S.WBError("VALIDATION", "导出预设名称最多 40 个字符")
        clean_config = _S.clip_presets.normalize_preset_config(
            config if config is not None else {}, strict=True
        )
        wanted = str(id or "").strip()
        if wanted and wanted in _S.clip_presets.BUILTIN_CLIP_EXPORT_PRESET_IDS:
            raise _S.WBError("VALIDATION", "内置导出预设只读，不能覆盖")
        items = [dict(item) for item in self.cfg.clip.export_presets if isinstance(item, dict)]
        target_id = wanted
        if not target_id:
            taken = {str(item.get("id") or "").strip() for item in items}
            taken |= set(_S.clip_presets.BUILTIN_CLIP_EXPORT_PRESET_IDS)
            target_id = _S.clip_presets.new_preset_id()
            while target_id in taken:
                target_id = _S.clip_presets.new_preset_id()
        builtin_names = {
            str(item.get("name") or "").strip() for item in _S.clip_presets.BUILTIN_CLIP_EXPORT_PRESETS
        }
        if clean_name in builtin_names:
            raise _S.WBError("VALIDATION", f"已有同名导出预设：{clean_name}")
        for item in items:
            if str(item.get("id") or "").strip() == target_id:
                continue
            if str(item.get("name") or "").strip() == clean_name:
                raise _S.WBError("VALIDATION", f"已有同名导出预设：{clean_name}")
        saved = {
            "id": target_id,
            "name": clean_name,
            "desc": str(desc or "").strip(),
            "builtin": False,
            "config": clean_config,
        }
        replaced = False
        for index, item in enumerate(items):
            if str(item.get("id") or "").strip() == target_id:
                items[index] = saved
                replaced = True
                break
        if not replaced:
            items.append(saved)
        self.cfg.clip.export_presets = _S.clip_presets.validate_custom_presets(items)
        self.cfg.save()
        return {
            "preset": saved,
            "presets": _S.clip_presets.all_presets(self.cfg.clip.export_presets),
        }

    def clip_export_preset_delete(self, id: str = "") -> dict[str, Any]:
        """删除自定义导出预设；引用了它的自定义模式就地固化为解析后的 18 项。"""
        target_id = str(id or "").strip()
        if target_id in _S.clip_presets.BUILTIN_CLIP_EXPORT_PRESET_IDS:
            raise _S.WBError("VALIDATION", "内置导出预设只读，不能删除")
        items = [dict(item) for item in self.cfg.clip.export_presets if isinstance(item, dict)]
        remaining = [item for item in items if str(item.get("id") or "").strip() != target_id]
        if len(remaining) == len(items):
            raise _S.WBError("NOT_FOUND", "找不到这个导出预设", target_id)
        presets_before = _S.clip_presets.all_presets(items)
        migrated: list[dict[str, str]] = []
        for mode in self.cfg.app.task_modes or []:
            if not isinstance(mode, dict):
                continue
            steps = mode.get("steps")
            if not isinstance(steps, list):
                continue
            hit = False
            for step in steps:
                if not isinstance(step, dict) or step.get("module") != "clip.export":
                    continue
                params = step.get("params")
                if not isinstance(params, dict):
                    continue
                if str(params.get("export_preset_id") or "").strip() != target_id:
                    continue
                resolved, _notes = _S.clip_presets.resolve_clip_export_params(
                    params,
                    presets_before,
                    self.cfg.clip,
                    check_bgm_exists=False,
                )
                params.update(resolved)
                params["export_preset_id"] = ""
                params.pop("preset_overrides", None)
                hit = True
            if hit:
                migrated.append(
                    {
                        "id": str(mode.get("id") or ""),
                        "name": str(mode.get("name") or ""),
                    }
                )
        self.cfg.clip.export_presets = _S.clip_presets.validate_custom_presets(remaining)
        self.cfg.save()
        return {
            "deleted_id": target_id,
            "presets": _S.clip_presets.all_presets(self.cfg.clip.export_presets),
            "migrated_modes": migrated,
        }

    def task_mode_select(self, mode_id: str = "") -> dict[str, Any]:
        wanted = str(mode_id or "").strip()
        known = {
            str(mode.get("id") or "") for mode in _S.task_modes_mod.all_modes(self.cfg.app.task_modes)
        }
        if wanted not in known:
            raise _S.WBError("NOT_FOUND", "找不到这个处理模式", wanted)
        self.cfg.app.active_task_mode = wanted
        self.cfg.save()
        return self.task_mode_list()

    def task_mode_save(
        self,
        id: str = "",
        name: str = "",
        steps: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """保存自定义模式。

        内置模式不许原地覆盖（用户是拿它当模板用的，改了会影响所有默认路径），
        想改就先「另存为新模式」。同名再存一次时自动加序号，而不是静默覆盖别人的。
        """
        clean = _S.task_modes_mod.validate_steps(steps if steps is not None else [])
        if not clean:
            raise _S.WBError("VALIDATION", "处理模式至少要有一个模块")
        wanted = str(id or "").strip()
        modes = [dict(item) for item in self.cfg.app.task_modes]
        target: dict[str, Any] | None = None
        if wanted:
            if _S.task_modes_mod.builtin_mode(wanted):
                raise _S.WBError("CONFLICT", "内置处理模式不可直接覆盖，请点「另存为新模式」")
            target = next((item for item in modes if str(item.get("id")) == wanted), None)
            if target is None:
                raise _S.WBError("NOT_FOUND", "找不到要覆盖的处理模式", wanted)
        label = str(name or "").strip()
        if not label:
            label = " + ".join(_S.task_modes_mod.module_label(step["module"]) for step in clean)
        base = label
        used = {str(item.get("name") or "") for item in modes if item is not target}
        serial = 2
        while label in used:
            label = f"{base} {serial}"
            serial += 1
        record = {
            "id": wanted or _S.new_id("tm"),
            "name": label,
            "steps": clean,
        }
        if target is None:
            modes.append(record)
        else:
            target.update(record)
        self.cfg.app.task_modes = modes
        self.cfg.app.active_task_mode = str(record["id"])
        self.cfg.app.task_modes_merge_auto_migrated = True
        self.cfg.save()
        payload = self.task_mode_list()
        payload["mode"] = record
        return payload

    def task_mode_delete(self, id: str = "") -> dict[str, Any]:
        wanted = str(id or "").strip()
        if _S.task_modes_mod.builtin_mode(wanted):
            raise _S.WBError("CONFLICT", "内置处理模式不能删除")
        modes = [dict(item) for item in self.cfg.app.task_modes]
        kept = [item for item in modes if str(item.get("id")) != wanted]
        if len(kept) == len(modes):
            raise _S.WBError("NOT_FOUND", "找不到要删除的处理模式", wanted)
        self.cfg.app.task_modes = kept
        if self.cfg.app.active_task_mode == wanted:
            self.cfg.app.active_task_mode = _S.task_modes_mod.DEFAULT_TASK_MODE_ID
        self.cfg.save()
        payload = self.task_mode_list()
        payload["deleted"] = wanted
        return payload

    def task_mode_pending_merges(self) -> dict[str, Any]:
        return self.pipelines.pending_merges()

    def task_mode_confirm_merge(
        self,
        pending_id: str = "",
        paths: list[str] | None = None,
        mode: str = "",
        title: str = "",
        post_steps: list[dict[str, Any]] | None = None,
        out_dir: str = "",
    ) -> dict[str, Any]:
        out_dir = self._pipeline_out_dir(out_dir)
        return self.pipelines.confirm_merge(
            pending_id=pending_id,
            paths=paths,
            mode=mode,
            title=title,
            post_steps=post_steps,
            out_dir=out_dir,
        )

    def task_mode_cancel_merge(self, pending_id: str = "") -> dict[str, Any]:
        return self.pipelines.cancel_merge(pending_id)

    def task_mode_run_projects(
        self,
        project_ids: list[str] | None = None,
        mode_id: str = "",
        steps: list[dict[str, Any]] | None = None,
        out_dir: str = "",
        force_rerun: bool = False,
    ) -> dict[str, Any]:
        out_dir = self._pipeline_out_dir(out_dir)
        return self.pipelines.run_for_existing_projects(
            project_ids or [],
            mode_id=mode_id,
            steps=steps,
            out_dir=out_dir,
            force_rerun=force_rerun,
        )

    def task_mode_pending_reviews(self) -> dict[str, Any]:
        return self.pipelines.pending_reviews()

    def task_mode_confirm_review(
        self, review_id: str = "", candidate_ids: list[str] | None = None
    ) -> dict[str, Any]:
        return self.pipelines.confirm_review(review_id=review_id, candidate_ids=candidate_ids)

    def task_mode_cancel_review(self, review_id: str = "") -> dict[str, Any]:
        return self.pipelines.cancel_review(review_id=review_id)

    def task_mode_step_rerun(
        self, pipeline_id: str = "", project_id: str = "", module: str = ""
    ) -> dict[str, Any]:
        return self.pipelines.step_rerun(
            pipeline_id=pipeline_id,
            project_id=project_id,
            module=module,
        )
