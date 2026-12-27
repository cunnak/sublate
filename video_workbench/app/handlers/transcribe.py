"""WorkbenchService handler mixin: transcribe."""

from __future__ import annotations

from typing import TYPE_CHECKING

from video_workbench.app.handlers._proxy import _S

if TYPE_CHECKING:
    from pathlib import Path
    from typing import Any
    from video_workbench.app.jobs import JobContext


class TranscribeMixin:
    def transcribe_start(
        self,
        project_ids: list[str] | None = None,
        model: str = "",
        language: str = "",
        device: str = "",
        compute_type: str = "",
        vad: bool | None = None,
        word_timestamps: bool | None = None,
        engine: str = "",
        hotwords: list[str] | str | None = None,
        force: bool = False,
    ) -> dict[str, Any]:
        """一个项目一个任务。

        不给"批量父任务"的理由：转录是串行的（一份显存），父任务除了把进度加起来
        没有任何作用，反而多一层失败传递。界面上按项目看进度更直接。
        """
        ids = [str(p) for p in (project_ids or []) if str(p).strip()]
        if not ids:
            raise _S.WBError(
                "VALIDATION", "请先选择要转录的项目", msg_code="err.TRANSCRIBE_SELECT_PROJECT"
            )
        # 引擎与热词在**入队之前**挡下来。放进 payload 再让 handler 报错的代价是：
        # 用户拿到一条 PROCESS_FAILED 的"假失败"（看起来像识别崩了），而真正的错
        # 只是一个拼错的引擎名；批量选十个项目就是十条假失败。
        engine_name = str(engine or "").strip().lower()
        if engine_name and engine_name not in _S.ASR_ENGINES:
            raise _S.WBError(
                "VALIDATION",
                f"不支持的语音引擎：{engine}",
                "可用引擎：" + "、".join(_S.ASR_ENGINES),
                msg_code="err.TRANSCRIBE_ENGINE",
            )
        # 热词上限只有一份判据（config.check_hotwords）。**不截断**：第 51 条被
        # 静默吞掉，用户看到的是"我加的词没生效"，而不是"我加多了"。
        checked_hotwords = None if hotwords is None else _S.check_hotwords(hotwords)
        # 设备只认设置里的单键开关：请求里带的 auto/cuda 都按当前机器重新解析，
        # 避免换机器后老请求仍硬闯加速（没装底座时子进程会直接崩）。
        # 取值域现在只有 auto / cpu —— 引擎自己读底座状态决定走 Vulkan 还是 CPU。
        effective_device = _S.resolve_transcribe_device(
            str(self.cfg.transcribe.device or device or "auto"),
            has_nvidia=bool(_S.detect_nvidia_cuda(self.cfg.models_root).get("has_nvidia")),
        )
        payload_base: dict[str, Any] = {
            "model": model or "",
            "language": language or "",
            "device": effective_device,
            "compute_type": compute_type or "",
        }
        # 引擎与热词只进这一次的 payload，**绝不写 self.cfg.transcribe**：
        # "这一次换引擎试试"如果顺手改了默认，用户下次转录会莫名其妙换引擎。
        if engine_name:
            payload_base["engine"] = engine_name
        if checked_hotwords is not None:
            payload_base["hotwords"] = checked_hotwords
        if vad is not None:
            payload_base["vad"] = bool(vad)
        if word_timestamps is not None:
            payload_base["word_timestamps"] = bool(word_timestamps)
        if force:
            payload_base["force"] = True

        jobs: list[dict[str, Any]] = []
        skipped: list[dict[str, str]] = []
        for pid in ids:
            project = self.repo.project_get(pid)
            if not project:
                skipped.append({"project_id": pid, "reason": "项目不存在"})
                continue
            if project.get("status") == "downloading":
                skipped.append({"project_id": pid, "reason": "还在下载"})
                continue
            jobs.append(self.jobs.submit("transcribe", pid, {**payload_base, "project_id": pid}))
        if not jobs:
            reason = skipped[0]["reason"] if skipped else "没有可转录的项目"
            raise _S.WBError("CONFLICT", reason)
        return {"jobs": jobs, "count": len(jobs), "skipped": skipped}

    def transcribe_cancel(self, id: str) -> dict[str, Any]:
        """取消转录。真正的杀进程发生在 handler 的 cancel 检查里（taskkill 进程树）。"""
        return self.jobs.cancel(id)

    def transcribe_models(self, engine: str = "") -> dict[str, Any]:
        """模型清单。engine 非空时只列该引擎的行（前端切引擎标签页用）。"""
        current = str(self.cfg.transcribe.model or _S.models_mod.DEFAULT_MODEL)
        items = _S.models_mod.list_status(self.cfg.models_root, engine)
        configured_engine = str(self.cfg.transcribe.engine or "faster-whisper")
        # current 必须是"在这个清单里真存在"的那个：切到 parakeet 标签页时，
        # 配置里的 large-v3-turbo 不在筛选结果里，直接回报它会让前端高亮一个不存在的行。
        names = {i["name"] for i in items}
        if current not in names:
            current = _S.models_mod.DEFAULT_MODEL if _S.models_mod.DEFAULT_MODEL in names else ""
        return {
            "items": items,
            "current": current,
            "models_root": self.cfg.models_root,
            "engine": configured_engine,
            "engine_filter": str(engine or ""),
            "engines": list(_S.ASR_ENGINES),
            "downloaded_engines": sorted(_S.models_mod.downloaded_engines(self.cfg.models_root)),
            "hotwords": list(self.cfg.transcribe.hotwords or []),
            # Phase 4A 附加键：auto 路由要用的语种识别模型在不在。
            # 前端据此决定要不要提示「下载后 auto 更准」；**不改 items 清单**，
            # LID 是伴生组件（COMPONENT_SPECS），混进模型清单会让用户以为
            # 那是个能单独选的转录引擎。
            "lid_downloaded": self._lid_downloaded(),
        }

    def _lid_downloaded(self) -> bool:
        """语种识别权重齐了没有。

        **判据收归 ``lid.resolve_lid_model``。** 旧写法只认专用的
        ``lid-whisper-tiny`` 组件，于是「本地已经有 Whisper ``base``」的机器被判成
        「LID 未就绪」——界面提示去下 100 MB 专用权重，而那份权重做的是同一件事。
        D3.1 第 4 条定的是：本地有 ``base`` 或 ``lid-whisper-tiny`` 任一即可。

        单独一层是为了让 `transcribe_models` 保持纯只读：解析不出来就报 False，
        不抛——一个附加键不该把整份模型清单带崩。
        """
        try:
            from video_workbench.workers.asr_engines import lid

            return bool(lid.resolve_lid_model(self.cfg.models_root))
        except Exception:  # noqa: BLE001
            return False

    def transcribe_languages(self) -> dict[str, Any]:
        """源语言选项。弹窗与设置页共用这一份，别在前端手抄 100 个码。"""
        try:
            current = _S.languages.normalize(self.cfg.transcribe.language)
        except _S.WBError:
            # 老版本可能把 "zh-CN" 之类的坏值写进了配置。列个清单不该因此报错，
            # 静默降级成"自动检测"，真正的拦截在 transcribe.start 那侧。
            current = ""
        data = _S.languages.catalog()
        return {
            "common": data["common"],
            "all": data["all"],
            "current": current,
            "count": len(_S.languages.CODES),
        }

    def transcribe_model_download(self, name: str = "") -> dict[str, Any]:
        """下载模型。**权重齐了但底座没装时仍要提交 job。**

        ``model.download`` 这个 job 是「下模型 + 顺手把底座装上」二合一（首启向导
        里已经没有独立的安装底座一步了，见 ``_model_download_job``）。所以判「能不
        能空返」必须同时满足两件事：权重在盘上、**底座也就绪**。

        只看权重会漏掉一整类机器：模型是本地导入的（``transcribe.model.import``
        只拷权重，不碰底座），用户点「下载模型」得到「已下载」的空返，然后点转录
        撞上「底座未安装」——而按钮上写的就是下载，他没有任何理由怀疑是底座。
        """
        target = name or str(self.cfg.transcribe.model or _S.models_mod.DEFAULT_MODEL)
        found = _S.models_mod.spec(target)
        downloaded = _S.models_mod.is_downloaded(self.cfg.models_root, found.name)
        if downloaded and bool(self._runtime_status().get("ready")):
            return {"job": None, "downloaded": True, "name": found.name}
        job = self.jobs.submit("model.download", None, {"name": found.name})
        return {"job": job, "downloaded": downloaded, "name": found.name}

    def transcribe_model_remove(self, name: str = "") -> dict[str, Any]:
        if not name:
            raise _S.WBError("VALIDATION", "请指定要删除的模型", msg_code="err.MODEL_DELETE_REQUIRED")
        return _S.models_mod.remove(self.cfg.models_root, name)

    def transcribe_hardware(self) -> dict[str, Any]:
        """当前机器的转录硬件体检。

        只读：读底座状态文件 + 缓存里的显卡读数，**不下载、不探活、不改配置**，
        设置页可以随时反复调用。

        旧键全部保留（``has_nvidia`` / ``cuda_ready`` / ``gpu_name`` / ``reason`` /
        ``configured`` / ``effective`` / ``cpu_threads``），语义换成「有没有能加速的
        显卡」「底座装没装」。新增的 8 个键是 additive：底座版本/变体/可用性、
        显卡清单、熔断状态、首次预热标记、下载源。
        """
        probe = _S.detect_nvidia_cuda(self.cfg.models_root)
        configured = str(self.cfg.transcribe.device or "auto")
        status = self._runtime_status()
        ready = bool(status.get("ready"))
        active_variant = str(status.get("active_variant") or "none")
        unhealthy = bool(status.get("vulkan_unhealthy"))
        # ``backend_mode`` 三态必须与 ``resources.detect_asr_hardware`` 的
        # ``cuda_ready`` 同一判据：就绪 + 活跃变体是 vulkan + 未熔断才算 ``vulkan``。
        # 两处判据分开写的后果是设置页说「vulkan」而底栏说「cpu」。
        vulkan_live = bool(ready and active_variant == "vulkan" and not unhealthy)
        return {
            "has_nvidia": bool(probe.get("has_nvidia")),
            "cuda_ready": bool(probe.get("cuda_ready")),
            "configured": configured,
            "effective": _S.resolve_transcribe_device(
                configured, has_nvidia=bool(probe.get("has_nvidia"))
            ),
            "gpu_name": str(probe.get("gpu_name") or ""),
            "cpu_threads": int(probe.get("cpu_threads") or 0),
            "reason": str(probe.get("reason") or ""),
            # ---- additive（Batch 3）：底座状态 ----
            "runtime_version": str(status.get("version") or ""),
            "runtime_repo": str(status.get("repo") or ""),
            "runtime_ready": bool(status.get("ready")),
            "runtime_active_variant": str(status.get("active_variant") or "none"),
            "runtime_installed": dict(status.get("installed") or {}),
            "gpu_devices": list(status.get("gpu_devices") or []),
            "vulkan_unhealthy": unhealthy,
            "vulkan_unhealthy_reason": str(status.get("vulkan_unhealthy_reason") or ""),
            # ---- additive（Batch 3 复审）：Batch 4 前端要消费的四个规格键 ----
            "runtime_variant": active_variant,
            "vulkan_gpus": list(status.get("gpu_devices") or []),
            "backend_mode": "vulkan" if vulkan_live else ("cpu" if ready else "none"),
            "needs_warmup_hint": bool(vulkan_live and not status.get("first_vulkan_warmup_done")),
        }

    def _runtime_status(self) -> dict[str, Any]:
        """底座状态。**读不到就给空 dict**——设置页不该因为一个状态文件坏了打不开。

        单独一层是为了让所有调用点共用同一份容错，而不是各自 try/except 一遍。
        """
        try:
            return dict(_S.crispasr_runtime_mod.runtime_status(self.cfg.models_root))
        except Exception:  # noqa: BLE001
            return {}

    def transcribe_runtime_status(self) -> dict[str, Any]:
        """底座状态全量（含下载源），设置页「推理底座」那一栏直接吃这个。

        ``urls`` 是**候选下载源**，不是已经下过什么：界面拿它显示「从哪下」，
        排障时用户能一眼看出镜像有没有生效。
        """
        status = self._runtime_status()
        urls: dict[str, list[str]] = {}
        for variant in ("vulkan", "cpu"):
            try:
                urls[variant] = list(_S.crispasr_runtime_mod.runtime_urls(variant))
            except Exception:  # noqa: BLE001
                urls[variant] = []
        status["urls"] = urls
        return status

    def transcribe_runtime_install(
        self, variant: str = "auto", force: bool = False
    ) -> dict[str, Any]:
        """装底座。**不在 RPC 里同步装**：要下 36.4 MB 再解压探活，阻塞会让界面以为卡死。

        已在装的返回同一个 job，不重复起：连点两次「安装」不该下两遍。

        **「已就绪」的判据按变体分开，不能一律看 ``ready``。** 旧写法是
        ``if ready: return job=None``，于是两种真实场景被误拦成空返：

        * 已装 ``vulkan`` 的用户点「安装 CPU 底座」（``variant="cpu"``）——他要的是
          另一个变体，``ready`` 只回答「有没有任何一个变体」，答非所问；
        * Vulkan 熔断降级到 CPU 后（``ready=True``，因为 CPU 能用），用户更新驱动
          点「重装 Vulkan」——``usable["vulkan"]`` 已被熔断置 False，必须真装。

        所以：``auto`` 看 ``ready``；具名变体看 ``usable[wanted]``。``force`` 一律
        穿透——那是用户显式说的「我知道它装了，重装」。
        """
        wanted = str(variant or "auto").strip().lower()
        if wanted not in ("auto", "vulkan", "cpu", "cpu-legacy"):
            raise _S.WBError(
                "VALIDATION",
                f"未知的底座变体：{wanted}",
                "可用：auto / vulkan / cpu / cpu-legacy",
                msg_code="err.RUNTIME_VARIANT",
            )
        status = self._runtime_status()
        if wanted == "auto":
            already = bool(status.get("ready"))
        else:
            already = bool((status.get("usable") or {}).get(wanted))
        if already and not force:
            return {"job": None, "ready": True, "variant": wanted}
        job = self.jobs.submit("runtime.install", None, {"variant": wanted, "force": bool(force)})
        return {"job": job, "ready": False, "variant": wanted}

    def transcribe_runtime_import(self, path: str = "", variant: str = "auto") -> dict[str, Any]:
        """离线导入底座 ``.zip``（强墙/无网环境的兜底）。

        同步执行：本地文件解压是秒级的，没必要为它排一条 job。``variant="auto"``
        按 SHA256 认包——用户手动下载后重命名是常态。
        """
        if not str(path or "").strip():
            raise _S.WBError(
                "VALIDATION",
                "请指定底座压缩包路径",
                msg_code="err.RUNTIME_ZIP_REQUIRED",
            )
        result = _S.crispasr_runtime_mod.import_runtime_zip(
            self.cfg.models_root, path, variant=str(variant or "auto")
        )
        # 离线导入同样是一次「底座落盘」，硬件缓存必须跟着失效。
        _S.resources_mod.invalidate_hardware_cache(self.cfg.models_root)
        return result

    def transcribe_model_import(self, path: str = "", name: str = "auto") -> dict[str, Any]:
        """手动导入单个权重文件。按 SHA256 认件，不按文件名。

        同步执行：一个 GGUF 最大也就 2 GB 上下，拷贝 + 校验在本地是秒级到十几秒。
        失败抛 ``VALIDATION`` 且**不落盘**——宁可让用户重下，也不在他目录里留一个
        「看起来下好了」的坏文件。
        """
        if not str(path or "").strip():
            raise _S.WBError(
                "VALIDATION",
                "请指定要导入的模型文件",
                msg_code="err.MODEL_FILE_REQUIRED",
            )
        return _S.models_mod.import_local_model(self.cfg.models_root, path, name=str(name or "auto"))

    def transcribe_legacy_scan(self) -> dict[str, Any]:
        """只读扫描旧版残留目录（faster-whisper / sherpa / Qwen3 那几套）。

        **只认登记过的那六个名字**，不递归、不按体积猜、不扫用户的其它目录。
        """
        try:
            return _S.models_mod.scan_legacy_models(self.cfg.models_root)
        except Exception as exc:  # noqa: BLE001
            return {
                "has_legacy": False,
                "total_bytes": 0,
                "total_label": "",
                "items": [],
                "error": str(exc),
            }

    def transcribe_legacy_clean(self, confirmed: bool = False) -> dict[str, Any]:
        """删除旧版残留目录。**只删 ``scan_legacy_models`` 实读到的那几项。**

        每删一个都先重扫一次：用户可能在确认对话框开着的时候自己动了手，也可能有
        别的进程正在往里写。``crispasr/`` 与 ``runtimes/`` 永不删。

        **``confirmed`` 必为真才动手。** 这是不可撤销的磁盘删除（旧目录加起来可能
        上 GB），与 ``publish.do`` 同一个闸门形状：裸调一律 ``VALIDATION``，让
        「忘了勾」变成一次可恢复的拒绝。
        """
        if not confirmed:
            raise _S.WBError(
                "VALIDATION",
                "请先确认后再清理旧版语音引擎残留文件",
                msg_code="err.LEGACY_CLEAN_CONFIRM",
            )
        return _S.models_mod.clean_legacy_models(self.cfg.models_root)

    def transcribe_cuda_install(self) -> dict[str, Any]:
        """**旧名薄转发**：装 CrispASR 推理底座（原「一键安装 CUDA 运行库」）。

        名字留着是因为桌面壳与首启向导按它调用；语义已经换成「装底座」——底座自带
        ``ggml-vulkan.dll``，显卡走 Vulkan，不再需要单独下载 cuBLAS / cuDNN。

        不在 RPC 里同步装：要下 36.4 MB 再解压探活，阻塞会让界面以为卡死。
        """
        return self.transcribe_runtime_install("auto")

    def _cuda_install_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """旧 job 名的转发壳，实际跑 ``_runtime_install_job``。

        ``cuda.install`` 这个 job 类型仍在 ``jobs.register`` 里，是因为已经排进队列的
        老作业（升级瞬间还没跑完的那种）还要能被认领执行。
        """
        return self._runtime_install_job(ctx, payload)

    def _runtime_install_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """下载并安装 CrispASR 推理底座。**装完不改用户的 device 设置。**

        旧实现装完 CUDA 会把 ``transcribe.device`` 拨到 ``cuda``——因为那时不拨就等于
        装了不用。现在不需要：``device="auto"`` 已经表示「能加速就加速」，底座就绪后
        下一次转录自己会挑 Vulkan 变体。**替用户改一个他没动过的设置，是最难查的
        那类「我没动过它自己变了」。**
        """
        wanted = str(payload.get("variant") or "auto")

        def progress(ratio: float, text: str) -> None:
            ctx.progress(max(0.01, min(0.99, ratio)), stage=text)

        try:
            result = _S.crispasr_runtime_mod.install_runtime(
                self.cfg.models_root,
                wanted,
                progress=progress,
                cancel=ctx.should_cancel,
            )
        finally:
            # **装完/装坏都必须清硬件缓存。** ``detect_asr_hardware`` 的读数里
            # ``gpu_name`` / ``cuda_ready`` 都来自装完之后的探活；不清缓存，前端重启
            # 前一直看到装之前那份「尚未安装底座」。
            #
            # 放在 ``finally`` 里而不是「成功之后」：失败路径同样会改动盘上状态
            # （下了一半的变体目录、探活失败写进 state 的熔断标志），而失败恰恰是
            # 用户最需要看到真实读数的时候——缓存留着旧值，界面就会继续报「尚未安装」，
            # 用户重试时看不出这次到底动没动。
            _S.resources_mod.invalidate_hardware_cache(self.cfg.models_root)
        if not result.get("ok"):
            # **错误原因不在 ``reason`` 里。** ``install_runtime`` 的返回字典没有这个键：
            # 真原因在 ``fallback_reason``（vulkan 装好但探活失败、已降级到 CPU）或
            # ``probe.error``（这个变体压根没装成）。只读 ``reason`` 会让每一种失败都
            # 显示同一句「推理底座安装失败」，用户拿不到任何可行动信息。
            probe = dict(result.get("probe") or {})
            reason = str(
                result.get("reason")
                or result.get("fallback_reason")
                or probe.get("error")
                or "推理底座安装失败"
            ).strip()
            raise _S.WBError("DEPENDENCY_MISSING", reason)
        ctx.progress(1.0, stage="推理底座就绪")
        return {
            "variant": str(result.get("variant") or ""),
            "active_variant": str(result.get("active_variant") or ""),
            "fallback_from": str(result.get("fallback_from") or ""),
            "probe": dict(result.get("probe") or {}),
        }

    def _model_download_job(self, ctx: JobContext, payload: dict[str, Any]) -> dict[str, Any]:
        """下载模型，**并顺带把推理底座装上**（若还没装）。

        为什么串在一起：底座是模型能跑起来的前提，而首启向导里已经没有独立的
        「安装底座」一步了。分成两个 job 意味着用户点「下载模型」之后还得再点一次
        「安装底座」才能用——那正是 D4.2 Q3=2A 要消掉的那一步。

        进度切分：``0.01→0.15`` 底座（36.4 MB，通常比模型快一个数量级），
        ``0.15→0.99`` 模型。底座**失败不致命**：模型先下完，用户之后可以单独装
        底座；反过来让整条 job 失败等于把已经下好的 2.4 GB 白扔。
        """
        name = str(payload.get("name") or self.cfg.transcribe.model or _S.models_mod.DEFAULT_MODEL)
        found = _S.models_mod.spec(name)
        runtime_note = ""
        runtime_result: dict[str, Any] = {}
        if not bool(self._runtime_status().get("ready")):
            try:
                runtime_result = _S.crispasr_runtime_mod.install_runtime(
                    self.cfg.models_root,
                    "auto",
                    progress=lambda ratio, text: ctx.progress(
                        0.01 + 0.14 * max(0.0, min(1.0, ratio)), stage=text
                    ),
                    cancel=ctx.should_cancel,
                )
                if not runtime_result.get("ok"):
                    runtime_note = str(runtime_result.get("reason") or "推理底座安装失败")
            except Exception as exc:  # noqa: BLE001 —— 底座失败不该拖垮模型下载
                runtime_note = f"推理底座安装失败：{exc}"
            # 底座装完（或尝试过）就清一次硬件缓存：成功时让界面立刻看到「就绪」，
            # 失败时也让它别继续展示装之前那份可能已过期的读数。
            _S.resources_mod.invalidate_hardware_cache(self.cfg.models_root)

        def progress(ratio: float, text: str) -> None:
            ctx.progress(0.15 + 0.84 * max(0.0, min(1.0, ratio)), stage=text)

        result = _S.models_mod.download(
            self.cfg.models_root,
            found.name,
            model_mirror=str(self.cfg.transcribe.model_mirror or "mirror"),
            progress=progress,
            # models.download 里的是"轮询线程"的取消；job 层的取消标志直接传进去
            cancel=ctx.should_cancel,
        )
        ctx.progress(1.0, stage="模型就绪")
        if runtime_note:
            # 挂在结果里而不是抛异常：模型已经下好了，用户该看到的是「模型好了，
            # 但底座没装上」这一句可行动的话，而不是一条失败。
            result = dict(result)
            result["runtime_note"] = runtime_note
        return result

    def audio_peaks(self, project_id: str = "", refresh: bool = False) -> dict[str, Any]:
        """给编辑器画布用的峰值包络。失败返回空列表 + error，不抛。

        取媒体按 source → audio → proxy 的顺序回退：原片被移走/清理后，只要
        转录抽出的音频或代理还在，波形就不该整条消失。
        """
        if not project_id:
            raise _S.WBError("VALIDATION", "缺少 project_id", msg_code="err.MISSING_PROJECT_ID")
        project = self.repo.project_get(project_id)
        if not project:
            raise _S.WBError("NOT_FOUND", "项目不存在", msg_code="err.PROJECT_NOT_FOUND")
        root = _S.Path(str(project.get("root_dir") or ""))
        assets = self.repo.asset_list(project_id)
        selected: dict[str, Any] = {}
        media: Path | None = None
        for kind in ("source", "audio", "proxy"):
            for asset in assets:
                if asset.get("kind") != kind:
                    continue
                candidate = _S.Path(str(asset.get("path") or ""))
                if candidate.is_file():
                    selected, media = asset, candidate
                    break
            if media is not None:
                break
        if media is None:
            proxy_path = str(self._proxy.status(project_id).get("proxy_path") or "")
            if proxy_path and _S.Path(proxy_path).is_file():
                media = _S.Path(proxy_path)
                selected = {"path": proxy_path}
        # 时长只存在于 wb_asset.duration_ms（wb_project 没有这一列）；
        # 读错了整条波形就退化成"时长 0"，播放头拖不动。
        duration_ms = int(selected.get("duration_ms") or 0)
        if duration_ms == 0 and media is not None:
            try:
                info = self._media_info(str(media))
            except (_S.WBError, OSError, ValueError):
                info = None
            duration_ms = int(getattr(info, "duration_ms", 0) or 0)
        if media is None:
            return {
                "project_id": project_id,
                "peaks": [],
                "buckets": _S.waveform.BUCKETS,
                "duration_ms": duration_ms,
                "cached": False,
                "error": "找不到源文件",
            }
        return {
            "project_id": project_id,
            **_S.waveform.get_peaks(
                root,
                media,
                ffmpeg_bin=self._ffmpeg.ffmpeg,
                refresh=refresh,
                duration_ms=duration_ms,
            ),
        }
