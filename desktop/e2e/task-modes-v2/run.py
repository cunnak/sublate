"""Batch 4 端到端业务闭环 E2E 套件（Task Modes v2）。

覆盖 4 条真实前后端闭环 + 可选三皮肤多视口截屏（仅传 --shots-dir 时落盘）：
1. #/capture 模式配置器 4 分组 + 9:16 主体跟随护栏一键补齐 + 另存重启持久化校验；
2. #/library 知识视频出笔记包：智能跳过已有转录（transcribe 调用 0 次）+ 真实落盘 .md；
3. #/library 人工挑片门禁（clip.review）→ 任务中心展开待人工挑片 → 切片台横幅勾选确认 → 落盘 *chapters*.txt；
4. #/library 合并片段并全套处理：单选拦截不关窗，双选自动跳 #/capture 并生成 2 片段 pending_merges。
"""

from __future__ import annotations

import argparse
import collections
import functools
import http.server
import json
import re
import socketserver
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from playwright.sync_api import Page, sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from video_workbench.app.service import WorkbenchService  # noqa: E402
from video_workbench.core import task_modes  # noqa: E402

DIST_DIR = REPO_ROOT / "desktop" / "dist"


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return


class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _start_static_server(root: Path) -> tuple[_ThreadingHTTPServer, str]:
    handler = functools.partial(_QuietHandler, directory=str(root))
    server = _ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}/index.html"


class _StubLlmClient:
    """仅替身外部 LLM 调用，其余编排/DB/导出全部走真实实现。"""

    def __init__(self) -> None:
        self.model = "stub-e2e"
        self.configured = True
        self.provider = "stub"
        self.base_url = "http://stub.local/v1"
        self.api_key = "stub-key"
        self.calls = 0

    def chat(self, messages: Any, **_kwargs: Any) -> str:
        self.calls += 1
        joined = "\n".join(
            str(m.get("content", "")) for m in (messages or []) if isinstance(m, dict)
        )
        if "candidates" in joined or "切片" in joined or "章节" in joined:
            return json.dumps(
                {
                    "candidates": [
                        {
                            "kind": "segment",
                            "start_hint_ms": 0,
                            "end_hint_ms": 30_000,
                            "title": "候选切片甲：核心论点",
                            "reason": "开篇总括核心观点",
                            "quote": "第一句核心内容",
                            "score": 92,
                        },
                        {
                            "kind": "segment",
                            "start_hint_ms": 30_000,
                            "end_hint_ms": 60_000,
                            "title": "候选切片乙：实战案例",
                            "reason": "完整案例拆解",
                            "quote": "第二句实战演示",
                            "score": 86,
                        },
                    ]
                },
                ensure_ascii=False,
            )
        if (
            "发布" in joined
            or "小红书" in joined
            or "note" in joined.lower()
            or "title" in joined.lower()
        ):
            return json.dumps(
                {
                    "title": "知识视频笔记包实战整理",
                    "body": "这是一条由 E2E 真实编排生成的发布笔记正文。",
                    "tags": ["效率", "知识整理"],
                },
                ensure_ascii=False,
            )
        return json.dumps(
            {
                "one_line": "E2E 知识视频核心总结",
                "summary_md": "# E2E 知识视频核心总结\n\n- 要点一：跳过已有转录\n- 要点二：真实落盘笔记包\n",
            },
            ensure_ascii=False,
        )


def _init_bridge_script() -> str:
    return """
    (() => {
      const listeners = new Set();
      window.__wbDispatchEvent = (ev) => {
        for (const fn of Array.from(listeners)) {
          try { fn(ev); } catch (e) { console.error(e); }
        }
      };
      const pollEvents = async () => {
        if (typeof window.__wbPollEvents !== "function") return;
        try {
          const items = await window.__wbPollEvents();
          if (Array.isArray(items)) {
            for (const ev of items) window.__wbDispatchEvent(ev);
          }
        } catch (_err) {
          /* ignore transient teardown errors */
        }
      };
      setInterval(pollEvents, 120);

      const noopAsync = async () => ({ ok: true });
      const noopUnsub = () => {};
      window.wbDesktop = {
        rpc: async (method, params) => {
          const env = await window.__wbRpcCall(method, params ?? {});
          if (env && env.__wbRpcOk) return env.value;
          const detail = (env && env.error) || {};
          const err = new Error(typeof detail.message === "string" ? detail.message : "sidecar rpc failed");
          if (typeof detail.code === "string") err.code = detail.code;
          if (detail.detail !== undefined) err.detail = detail.detail;
          if (typeof detail.retryable === "boolean") err.retryable = detail.retryable;
          if (typeof detail.msg_code === "string") err.msg_code = detail.msg_code;
          if (detail.msg_params && typeof detail.msg_params === "object") err.msg_params = detail.msg_params;
          throw err;
        },
        onEvent: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        mediaUrl: (absPath) => "wb-media://local?path=" + encodeURIComponent(String(absPath || "")),
        shell: {
          platform: "win32",
          versions: { electron: "0.0.0", chrome: "0.0.0", node: "0.0.0" },
          setTitleBarTheme: async () => {},
          setTaskbarProgress: async (progress, mode) => ({ ok: true, progress, mode: mode || "normal" }),
          flashFrame: async (flashing) => ({ ok: true, flashing: Boolean(flashing) }),
          notify: async () => ({ shown: false, recorded: true, supported: false }),
          getWindowState: async () => ({ focused: true, maximized: false, minimized: false }),
          onWindowFocusChanged: () => noopUnsub,
          onNativeThemeUpdated: () => noopUnsub,
          onNotificationClick: () => noopUnsub,
          getDisplays: async () => [],
          onDisplaysChanged: () => noopUnsub,
          mockJob: noopAsync,
          openCleanFeed: noopAsync,
          closeCleanFeed: noopAsync,
          syncCleanFeed: noopAsync,
          revealInFileManager: noopAsync,
          openOutputFolder: noopAsync,
          openPath: noopAsync,
          copyText: noopAsync,
          readText: async () => ({ ok: true, text: "" }),
          getPathForFile: () => "",
          setLocale: async () => {},
          getMcpConfigInfo: async () => ({}),
          setWindowIcon: noopAsync,
        },
        cleanFeed: {
          open: noopAsync,
          close: noopAsync,
          sync: noopAsync,
          onSync: () => noopUnsub,
          getStatus: async () => ({ open: false }),
        },
        powerSave: {
          getStatus: async () => ({ active: false }),
        },
        popout: {
          open: noopAsync,
          close: noopAsync,
          getStatus: async () => ({ open: false }),
          sync: noopAsync,
          setTheme: noopAsync,
          onSync: () => noopUnsub,
          onClosed: () => noopUnsub,
        },
        layout: {
          clampBounds: async (bounds) => ({ bounds, clamped: false }),
          getDisplays: async () => [],
        },
      };
    })();
    """


def _select_radix_option(page: Page, trigger_testid: str, option_text: str) -> None:
    trigger = page.get_by_test_id(trigger_testid)
    trigger.wait_for(state="visible", timeout=10_000)
    trigger.click()
    option = page.locator('[role="option"]', has_text=option_text).first
    option.wait_for(state="visible", timeout=10_000)
    option.click()


def _list_jobs(service: WorkbenchService) -> list[dict[str, Any]]:
    listed = service.dispatch("job.list", {})
    data = listed.get("data")
    if isinstance(data, list):
        return [j for j in data if isinstance(j, dict)]
    if isinstance(data, dict):
        items = data.get("items") or data.get("jobs") or []
        return [j for j in items if isinstance(j, dict)]
    return []


def _wait_pipeline_terminal(
    service: WorkbenchService,
    known_ids: set[str],
    timeout: float = 20.0,
) -> dict[str, Any]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        for job in _list_jobs(service):
            jid = str(job.get("id") or "")
            if jid in known_ids:
                continue
            if str(job.get("type") or "") != task_modes.PIPELINE_JOB_TYPE:
                continue
            if str(job.get("status") or "") in ("succeeded", "failed", "canceled"):
                return job
        time.sleep(0.08)
    raise AssertionError(f"等待新流水线任务结束超时，当前任务：{_list_jobs(service)}")


def _wait_job_terminal(
    service: WorkbenchService, job_id: str, timeout: float = 20.0
) -> dict[str, Any]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = service.repo.job_get(job_id)
        if job and str(job.get("status") or "") in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.08)
    raise AssertionError(f"等待任务 {job_id} 结束超时：{service.repo.job_get(job_id)}")


def _wait_pending_reviews(
    service: WorkbenchService, expected: int, timeout: float = 20.0
) -> list[dict[str, Any]]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        res = service.dispatch("task_mode.pending_reviews", {})
        items = (res.get("data") or {}).get("items") or []
        if len(items) == expected:
            return items
        time.sleep(0.08)
    res = service.dispatch("task_mode.pending_reviews", {})
    raise AssertionError(f"等待 pending_reviews == {expected} 超时，当前：{res}")


def _rgb_luminance(rgb_css: str) -> float:
    nums = [int(x) for x in re.findall(r"\d+", rgb_css)[:3]]
    if len(nums) < 3:
        raise AssertionError(f"无法解析背景色 RGB：{rgb_css}")
    r, g, b = nums
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def _switch_skin_and_verify(
    page: Page,
    service: WorkbenchService,
    skin_holder: list[str],
    skin: str,
    base_url: str,
    route_hash: str,
    width: int,
    height: int,
) -> None:
    skin_holder[0] = skin
    try:
        service.dispatch("app.desktop_prefs.put", {"skin": skin, "mica_enabled": False})
    except Exception:
        pass
    page.set_viewport_size({"width": width, "height": height})
    page.evaluate(
        "(s) => { window.localStorage.setItem('wb.desktop.skin', s); window.localStorage.setItem('wb.desktop.mica', 'off'); }",
        skin,
    )
    page.goto(f"{base_url}{route_hash}", wait_until="domcontentloaded")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function(
        "(expected) => document.documentElement.dataset.skin === expected",
        arg=skin,
        timeout=10_000,
    )
    page.wait_for_timeout(180)
    actual_skin = page.evaluate("() => document.documentElement.dataset.skin")
    assert actual_skin == skin, f"皮肤未生效：期望 {skin}，实际 {actual_skin}"
    bg = page.evaluate(
        "() => { const b = getComputedStyle(document.body).backgroundColor; "
        "return b && b !== 'rgba(0, 0, 0, 0)' ? b : getComputedStyle(document.documentElement).backgroundColor; }"
    )
    assert bg and bg != "rgba(0, 0, 0, 0)", f"页面背景色透明，无法校验皮肤亮度：{bg}"
    lum = _rgb_luminance(bg)
    if skin == "exhibition":
        assert lum > 200, f"exhibition 浅色皮肤亮度应 > 200，实际 {lum:.1f} ({bg})"
    else:
        assert lum < 80, f"{skin} 深色皮肤亮度应 < 80，实际 {lum:.1f} ({bg})"


def _create_service(
    cfg_path: Path, stub_llm: _StubLlmClient, spy: dict[str, int]
) -> WorkbenchService:
    service = WorkbenchService(config_path=cfg_path, picker=None)
    service._llm_client = lambda task="subtitle": stub_llm  # type: ignore[method-assign]
    service._llm_client_for = lambda *_a, **_kw: stub_llm  # type: ignore[method-assign]

    orig_transcribe_start = service.transcribe_start

    def _spy_transcribe_start(*args: Any, **kwargs: Any) -> Any:
        spy["transcribe"] += 1
        return orig_transcribe_start(*args, **kwargs)

    service.transcribe_start = _spy_transcribe_start  # type: ignore[method-assign]

    orig_transcribe_handler = service.jobs._handlers.get("transcribe")

    def _spy_transcribe_handler(ctx: Any, payload: dict[str, Any]) -> Any:
        spy["transcribe"] += 1
        if orig_transcribe_handler:
            return orig_transcribe_handler(ctx, payload)
        return {"ok": True}

    service.jobs._handlers["transcribe"] = _spy_transcribe_handler

    def _stub_optimize_job(_ctx: Any, payload: dict[str, Any]) -> dict[str, Any]:
        spy["subtitle.optimize"] += 1
        return {"project_id": payload.get("project_id", ""), "applied": True}

    def _stub_summary_job(_ctx: Any, payload: dict[str, Any]) -> dict[str, Any]:
        spy["summary.run"] += 1
        pid = str(payload.get("project_id") or "")
        role = str(payload.get("role") or "standard")
        row = service.repo.summary_insert(
            pid,
            content={
                "one_line": "E2E 知识视频核心总结",
                "summary_md": "# E2E 知识视频核心总结\n\n这里是真实落盘的 Markdown 笔记正文。\n",
            },
            content_md="# E2E 知识视频核心总结\n\n这里是真实落盘的 Markdown 笔记正文。\n",
            role=role,
            model="stub-e2e",
        )
        return {"summary_id": row["id"], "project_id": pid}

    service.jobs._handlers["subtitle.optimize"] = _stub_optimize_job
    service.jobs._handlers["summary.run"] = _stub_summary_job
    return service


def _capture_screenshots(
    page: Page,
    service: WorkbenchService,
    skin_holder: list[str],
    base_url: str,
    shots_dir: Path,
    p1_id: str,
    review_mode_name: str,
) -> None:
    shots_dir.mkdir(parents=True, exist_ok=True)
    # 额外触发一次停留在 clip.review 的任务，用于 03 / 04 真实界面截屏
    run_res = service.dispatch(
        "task_mode.run_projects",
        {
            "project_ids": [p1_id],
            "steps": [
                {"module": "transcribe", "params": {}},
                {"module": "clip.analyze", "params": {"stage": "chapters"}},
                {"module": "clip.review", "params": {}},
                {"module": "clip.chapters.text", "params": {}},
            ],
            "force_rerun": False,
        },
    )
    assert run_res.get("ok"), run_res
    shot_job_id = str(run_res["data"]["pipeline_id"])
    reviews = _wait_pending_reviews(service, expected=1)
    shot_review_id = str(reviews[0]["review_id"])

    try:
        for skin in ("studio", "ark", "exhibition"):
            for w, h in ((1100, 720), (1280, 800)):
                # 1. ModeConfigDialog（顶部 + 下半段）
                _switch_skin_and_verify(
                    page, service, skin_holder, skin, base_url, "#/capture", w, h
                )
                page.get_by_test_id("capture-mode-configure").click()
                page.get_by_test_id("capture-mode-dialog").wait_for(state="visible", timeout=10_000)
                if page.get_by_test_id("capture-mode-step-clip.export").count() == 0:
                    page.get_by_test_id("capture-add-step-trigger").click()
                    page.get_by_test_id("capture-add-step-popover").wait_for(
                        state="visible", timeout=10_000
                    )
                    page.get_by_test_id("capture-add-step-item-clip.export").click()
                page.get_by_test_id("capture-mode-step-clip.export").locator(
                    ".wb-capture-mode-step__title"
                ).click()
                _select_radix_option(page, "capture-step-param-clip.export-aspect", "竖屏 9:16")
                _select_radix_option(
                    page, "capture-step-param-clip.export-vertical_mode", "主体跟随"
                )
                page.get_by_test_id("capture-focus-hint").wait_for(state="visible", timeout=10_000)
                rail = page.locator(".wb-capture-mode-rail__list")
                inspector = page.locator(".wb-capture-mode-inspector__body")
                rail.evaluate("(el) => { el.scrollTop = 0; }")
                inspector.evaluate("(el) => { el.scrollTop = 0; }")
                page.wait_for_timeout(120)
                page.screenshot(path=str(shots_dir / f"01a_mode_config_top_{skin}_{w}x{h}.png"))
                inspector.evaluate("(el) => { el.scrollTop = el.scrollHeight; }")
                page.wait_for_timeout(120)
                page.screenshot(path=str(shots_dir / f"01b_mode_config_pool_{skin}_{w}x{h}.png"))

                # 2. Library RunModeDialog（选中含 clip.review 的模式）
                _switch_skin_and_verify(
                    page, service, skin_holder, skin, base_url, "#/library", w, h
                )
                page.get_by_test_id(f"library-row-{p1_id}").locator(
                    'input[type="checkbox"]'
                ).check()
                page.get_by_test_id("library-run-mode").click()
                page.get_by_test_id("library-run-mode-dialog").wait_for(
                    state="visible", timeout=10_000
                )
                _select_radix_option(page, "library-run-mode-select", review_mode_name)
                page.locator(
                    '.wb-run-mode-dialog__step--manual[data-manual="true"]'
                ).first.wait_for(state="visible", timeout=10_000)
                page.wait_for_timeout(120)
                page.screenshot(path=str(shots_dir / f"02_library_run_mode_{skin}_{w}x{h}.png"))

                # 3. ClipPage 等待人工挑片横幅（已勾选 1 段）
                page.evaluate(
                    "(pid) => window.localStorage.setItem('wb.workspace.activeProject', pid)", p1_id
                )
                _switch_skin_and_verify(page, service, skin_holder, skin, base_url, "#/clip", w, h)
                page.get_by_test_id("clip-review-banner").wait_for(state="visible", timeout=10_000)
                cb = page.get_by_test_id("clip-candidate-checkbox").first
                if not cb.is_checked():
                    cb.check()
                page.wait_for_timeout(120)
                page.screenshot(path=str(shots_dir / f"03_clip_review_banner_{skin}_{w}x{h}.png"))

                # 4. Jobs 面板展开态 waiting_review 卡片
                _switch_skin_and_verify(
                    page, service, skin_holder, skin, base_url, "#/popout?panel=jobs", w, h
                )
                toggle = page.get_by_test_id(f"jobs-pipe-toggle-{shot_job_id}")
                toggle.wait_for(state="visible", timeout=10_000)
                if toggle.get_attribute("aria-expanded") != "true":
                    toggle.click()
                page.locator('[data-testid^="jobs-pipe-step-review-"]').first.wait_for(
                    state="visible", timeout=10_000
                )
                page.wait_for_timeout(120)
                page.screenshot(path=str(shots_dir / f"04_jobs_waiting_review_{skin}_{w}x{h}.png"))
    finally:
        service.dispatch("task_mode.cancel_review", {"review_id": shot_review_id})


def run_e2e(shots_dir: Path | None = None) -> None:
    assert (DIST_DIR / "index.html").is_file(), f"缺少构建产物：{DIST_DIR / 'index.html'}"

    orig_model_ready = task_modes._model_ready
    task_modes._model_ready = lambda _svc, _name: True  # type: ignore[assignment]

    with tempfile.TemporaryDirectory(prefix="wb_e2e_tmv2_", ignore_cleanup_errors=True) as tmp:
        tmp_path = Path(tmp)
        for sub in ("data", "media", "cache", "models", "tools"):
            (tmp_path / sub).mkdir(parents=True, exist_ok=True)
        media_root = tmp_path / "media"
        cfg_path = tmp_path / "workbench.json"
        cfg_path.write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "app": {"language": "zh-CN"},
                    "storage": {
                        "db_path": str(tmp_path / "data" / "wb.db"),
                        "key_path": str(tmp_path / "data" / "key.bin"),
                        "media_root": str(media_root),
                        "cache_root": str(tmp_path / "cache"),
                        "models_root": str(tmp_path / "models"),
                        "ffmpeg_dir": str(tmp_path / "tools"),
                    },
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )

        stub_llm = _StubLlmClient()
        spy: dict[str, int] = {"transcribe": 0, "subtitle.optimize": 0, "summary.run": 0}
        service = _create_service(cfg_path, stub_llm, spy)
        service.dispatch("app.onboard.done", {})

        # 造 2 个隔离真实项目：Project 1（转录 + 2 条候选）、Project 2（转录）
        p1_dir = media_root / "proj_1"
        p2_dir = media_root / "proj_2"
        p1_dir.mkdir(parents=True, exist_ok=True)
        p2_dir.mkdir(parents=True, exist_ok=True)
        p1_src = p1_dir / "clip_source_1.mp4"
        p2_src = p2_dir / "note_source_2.mp4"
        p1_src.write_bytes(b"fake-mp4-video-1" * 32)
        p2_src.write_bytes(b"fake-mp4-video-2" * 32)

        p1 = service.repo.project_create(
            title="E2E 切片素材甲", source_kind="local", root_dir=str(p1_dir)
        )
        p2 = service.repo.project_create(
            title="E2E 知识素材乙", source_kind="local", root_dir=str(p2_dir)
        )
        p1_id = str(p1["id"])
        p2_id = str(p2["id"])

        service.repo.asset_upsert_singleton(p1_id, "source", str(p1_src))
        service.repo.asset_upsert_singleton(p2_id, "source", str(p2_src))

        for pid in (p1_id, p2_id):
            service.repo.transcript_upsert(
                pid,
                language="zh",
                model="stub",
                segments=[
                    {"id": "s1", "start_ms": 0, "end_ms": 30_000, "text": "第一句核心内容"},
                    {"id": "s2", "start_ms": 30_000, "end_ms": 60_000, "text": "第二句实战演示"},
                ],
            )

        cand1_title = "候选切片甲：核心论点"
        service.repo.candidate_insert(
            p1_id,
            kind="segment",
            start_ms=0,
            end_ms=30_000,
            title=cand1_title,
            score=92,
        )
        service.repo.candidate_insert(
            p1_id,
            kind="segment",
            start_ms=30_000,
            end_ms=60_000,
            title="候选切片乙：实战案例",
            score=86,
        )

        event_lock = threading.Lock()
        event_queue: collections.deque[dict[str, Any]] = collections.deque()

        def _event_sink(name: str, payload: Any) -> None:
            with event_lock:
                event_queue.append(
                    {"name": name, "payload": payload, "at": int(time.time() * 1000)}
                )

        service.events.set_sink(_event_sink)

        skin_holder = ["studio"]
        server, base_url = _start_static_server(DIST_DIR)
        pageerrors: list[str] = []

        try:
            with sync_playwright() as p:
                try:
                    browser = p.chromium.launch(
                        headless=True,
                        channel="chrome",
                        ignore_default_args=["--hide-scrollbars"],
                    )
                except Exception:
                    browser = p.chromium.launch(
                        headless=True,
                        ignore_default_args=["--hide-scrollbars"],
                    )

                context = browser.new_context(viewport={"width": 1280, "height": 800})
                page = context.new_page()
                page.on("pageerror", lambda err: pageerrors.append(str(err)))
                page.add_init_script(_init_bridge_script())

                def _rpc_call(method: str, params: Any = None) -> dict[str, Any]:
                    try:
                        raw = service.dispatch(
                            str(method), params if isinstance(params, dict) else {}
                        )
                    except Exception as exc:
                        print(f"[rpc-exc] {method}: {exc}", file=sys.stderr, flush=True)
                        return {"__wbRpcOk": False, "error": {"message": str(exc)}}
                    if raw.get("ok"):
                        val = raw.get("data")
                        if method == "app.desktop_prefs.get" and isinstance(val, dict):
                            val = {**val, "skin": skin_holder[0]}
                        return {"__wbRpcOk": True, "value": val}
                    return {
                        "__wbRpcOk": False,
                        "error": raw.get("error") or {"message": "rpc failed"},
                    }

                def _poll_events() -> list[dict[str, Any]]:
                    with event_lock:
                        out = list(event_queue)
                        event_queue.clear()
                        return out

                page.expose_function("__wbRpcCall", _rpc_call)
                page.expose_function("__wbPollEvents", _poll_events)

                # ===========================================================
                # 闭环 1：#/capture 模式配置器 4 分组 + 9:16 护栏补齐 + 重启回读
                # ===========================================================
                page.goto(f"{base_url}#/capture", wait_until="domcontentloaded")
                cfg_btn = page.get_by_test_id("capture-mode-configure")
                cfg_btn.wait_for(state="visible", timeout=15_000)
                page.wait_for_function(
                    "() => { const b = document.querySelector('[data-testid=\"capture-mode-configure\"]'); return Boolean(b && !b.disabled); }",
                    timeout=10_000,
                )
                cfg_btn.click()
                page.get_by_test_id("capture-mode-dialog").wait_for(state="visible", timeout=10_000)

                page.get_by_test_id("capture-add-step-trigger").click()
                popover = page.get_by_test_id("capture-add-step-popover")
                popover.wait_for(state="visible", timeout=10_000)
                pool_groups = popover.locator(".wb-capture-add-step__group")
                assert pool_groups.count() == 4, f"期望 4 个模块分组，实际 {pool_groups.count()}"

                if page.get_by_test_id("capture-mode-step-clip.export").count() == 0:
                    page.get_by_test_id("capture-add-step-item-clip.export").click()
                else:
                    page.keyboard.press("Escape")
                    popover.wait_for(state="hidden", timeout=10_000)
                page.get_by_test_id("capture-mode-step-clip.export").locator(
                    ".wb-capture-mode-step__title"
                ).click()
                _select_radix_option(page, "capture-step-param-clip.export-aspect", "竖屏 9:16")
                _select_radix_option(
                    page, "capture-step-param-clip.export-vertical_mode", "主体跟随"
                )

                focus_hint = page.get_by_test_id("capture-focus-hint")
                focus_hint.wait_for(state="visible", timeout=10_000)
                page.get_by_test_id("capture-focus-hint-add").click()
                focus_hint.wait_for(state="hidden", timeout=10_000)

                step_modules = page.locator("[data-step-module]").evaluate_all(
                    "(els) => els.map((el) => el.getAttribute('data-step-module'))"
                )
                assert "clip.focus" in step_modules and "clip.export" in step_modules, step_modules
                assert step_modules.index("clip.focus") < step_modules.index("clip.export"), (
                    step_modules
                )

                saved_name = "E2E 竖屏跟随模式"
                page.get_by_test_id("capture-mode-name").fill(saved_name)
                page.get_by_test_id("capture-mode-saveas-inline").click()
                fb = page.get_by_test_id("capture-mode-feedback")
                fb.wait_for(state="visible", timeout=10_000)
                assert fb.get_attribute("data-tone") == "ok", fb.inner_text()

                # 新建第二个 WorkbenchService 实例模拟重启回读
                service2 = WorkbenchService(config_path=cfg_path, picker=None)
                try:
                    reloaded = service2.dispatch("task_mode.list", {})
                    assert reloaded.get("ok"), reloaded
                    modes2 = reloaded["data"]["modes"]
                    matched = next((m for m in modes2 if m.get("name") == saved_name), None)
                    assert matched is not None, f"重启回读未找到模式 {saved_name}"
                    reloaded_mods = [s["module"] for s in matched["steps"]]
                    assert reloaded_mods == step_modules, (reloaded_mods, step_modules)
                    export_step = next(s for s in matched["steps"] if s["module"] == "clip.export")
                    assert export_step["params"].get("aspect") == "9x16", export_step
                    assert export_step["params"].get("vertical_mode") == "follow", export_step
                finally:
                    service2.close()

                print("[ok] 闭环 1：4 分组 + 9:16 主体跟随护栏一键补齐 + 另存重启回读一致")

                # ===========================================================
                # 闭环 2：#/library 知识视频出笔记包（智能跳过 transcribe + 落盘 .md）
                # ===========================================================
                spy["transcribe"] = 0
                known_jobs = {str(j.get("id")) for j in _list_jobs(service)}

                page.goto(f"{base_url}#/library", wait_until="domcontentloaded")
                p2_cb = page.get_by_test_id(f"library-row-{p2_id}").locator(
                    'input[type="checkbox"]'
                )
                p2_cb.wait_for(state="visible", timeout=15_000)
                p2_cb.check()

                page.get_by_test_id("library-run-mode").click()
                page.get_by_test_id("library-run-mode-dialog").wait_for(
                    state="visible", timeout=10_000
                )
                _select_radix_option(page, "library-run-mode-select", "知识视频出笔记包")
                page.get_by_test_id("library-run-mode-submit").click()
                page.get_by_test_id("library-run-mode-dialog").wait_for(
                    state="hidden", timeout=10_000
                )

                pipe2 = _wait_pipeline_terminal(service, known_jobs, timeout=20.0)
                assert pipe2["status"] == "succeeded", pipe2
                assert spy["transcribe"] == 0, (
                    f"期望 transcribe 调用 0 次（智能跳过），实际 {spy['transcribe']}"
                )

                md_files = list(p2_dir.rglob("*.md")) + list(media_root.rglob("*.md"))
                assert md_files, f"未在 {p2_dir} 或 {media_root} 找到落盘的 .md 文件"
                print(
                    f"[ok] 闭环 2：知识视频出笔记包成功，transcribe=0，落盘 .md 数量={len(md_files)}"
                )

                # ===========================================================
                # 闭环 3：clip.review 人工挑片门禁 → 任务中心展开 → 切片台确认 → *chapters*.txt
                # ===========================================================
                review_mode_name = "E2E 人工挑片章节"
                save_review = service.dispatch(
                    "task_mode.save",
                    {
                        "id": "",
                        "name": review_mode_name,
                        "steps": [
                            {"module": "transcribe", "params": {}},
                            {"module": "clip.analyze", "params": {"stage": "chapters"}},
                            {"module": "clip.review", "params": {}},
                            {"module": "clip.chapters.text", "params": {}},
                        ],
                    },
                )
                assert save_review.get("ok"), save_review

                page.goto(f"{base_url}#/library", wait_until="domcontentloaded")
                p1_cb = page.get_by_test_id(f"library-row-{p1_id}").locator(
                    'input[type="checkbox"]'
                )
                p1_cb.wait_for(state="visible", timeout=15_000)
                p2_cb_again = page.get_by_test_id(f"library-row-{p2_id}").locator(
                    'input[type="checkbox"]'
                )
                if p2_cb_again.is_checked():
                    p2_cb_again.uncheck()
                p1_cb.check()

                page.get_by_test_id("library-run-mode").click()
                page.get_by_test_id("library-run-mode-dialog").wait_for(
                    state="visible", timeout=10_000
                )
                _select_radix_option(page, "library-run-mode-select", review_mode_name)
                page.get_by_test_id("library-run-mode-submit").click()
                page.get_by_test_id("library-run-mode-dialog").wait_for(
                    state="hidden", timeout=10_000
                )

                reviews = _wait_pending_reviews(service, expected=1, timeout=20.0)
                review_parent_id = str(
                    reviews[0].get("pipeline_id")
                    or reviews[0].get("parent_job_id")
                    or reviews[0].get("job_id")
                    or ""
                )
                assert review_parent_id, f"pending_review 缺少流水线 ID：{reviews[0]}"

                # 打开任务中心 popout，展开流水线卡，断言存在 jobs-pipe-step-review-* 且 0 pageerror
                page.goto(f"{base_url}#/popout?panel=jobs", wait_until="domcontentloaded")
                toggle_btn = page.get_by_test_id(f"jobs-pipe-toggle-{review_parent_id}")
                toggle_btn.wait_for(state="visible", timeout=15_000)
                if toggle_btn.get_attribute("aria-expanded") != "true":
                    toggle_btn.click()
                review_step_btn = page.locator('[data-testid^="jobs-pipe-step-review-"]').first
                review_step_btn.wait_for(state="visible", timeout=10_000)
                assert len(pageerrors) == 0, f"任务中心存在 pageerror：{pageerrors}"

                # 打开 #/clip，断言横幅出现且 0 勾选时确认禁用，勾选第 1 条后启用并确认
                page.evaluate(
                    "(pid) => window.localStorage.setItem('wb.workspace.activeProject', pid)", p1_id
                )
                page.goto(f"{base_url}#/clip", wait_until="domcontentloaded")
                banner = page.get_by_test_id("clip-review-banner")
                banner.wait_for(state="visible", timeout=15_000)
                confirm_btn = page.get_by_test_id("clip-review-confirm")
                assert confirm_btn.is_disabled(), "0 勾选时 clip-review-confirm 应禁用"

                first_cb = page.get_by_test_id("clip-candidate-checkbox").first
                first_cb.wait_for(state="visible", timeout=10_000)
                first_cb.check()
                assert confirm_btn.is_enabled(), "勾选第 1 条候选后 clip-review-confirm 应启用"
                confirm_btn.click()
                banner.wait_for(state="hidden", timeout=15_000)

                done_review_job = _wait_job_terminal(service, review_parent_id, timeout=20.0)
                assert done_review_job["status"] == "succeeded", done_review_job

                chapter_files = list(p1_dir.rglob("*chapters*.txt")) + list(
                    media_root.rglob("*chapters*.txt")
                )
                assert chapter_files, f"未找到落盘的 *chapters*.txt 文件（检查 {p1_dir}）"
                assert any(cand1_title in f.read_text(encoding="utf-8") for f in chapter_files), (
                    f"*chapters*.txt 未包含勾中候选标题 {cand1_title}"
                )
                print(f"[ok] 闭环 3：clip.review 暂停/恢复闭环成功，落盘 {chapter_files[0].name}")

                # ===========================================================
                # 闭环 4：合并片段并全套处理（单选拦截不关窗；双选跳 #/capture + pending_merges=2）
                # ===========================================================
                page.goto(f"{base_url}#/library", wait_until="domcontentloaded")
                p1_cb4 = page.get_by_test_id(f"library-row-{p1_id}").locator(
                    'input[type="checkbox"]'
                )
                p2_cb4 = page.get_by_test_id(f"library-row-{p2_id}").locator(
                    'input[type="checkbox"]'
                )
                p1_cb4.wait_for(state="visible", timeout=15_000)
                if p2_cb4.is_checked():
                    p2_cb4.uncheck()
                if not p1_cb4.is_checked():
                    p1_cb4.check()

                page.get_by_test_id("library-run-mode").click()
                dlg = page.get_by_test_id("library-run-mode-dialog")
                dlg.wait_for(state="visible", timeout=10_000)
                _select_radix_option(page, "library-run-mode-select", "合并片段并全套处理")
                page.get_by_test_id("library-run-mode-submit").click()

                err_line = dlg.locator(".wb-error, [role='alert']").first
                err_line.wait_for(state="visible", timeout=10_000)
                assert dlg.is_visible(), "单选运行合并模式时弹窗应报错拦截不关闭"

                # 关闭弹窗，改勾选 2 个项目再运行
                page.keyboard.press("Escape")
                dlg.wait_for(state="hidden", timeout=10_000)
                p2_cb4.check()
                page.get_by_test_id("library-run-mode").click()
                dlg.wait_for(state="visible", timeout=10_000)
                _select_radix_option(page, "library-run-mode-select", "合并片段并全套处理")
                page.get_by_test_id("library-run-mode-submit").click()

                page.wait_for_function(
                    "() => window.location.hash.startsWith('#/capture')",
                    timeout=15_000,
                )
                merges = service.dispatch("task_mode.pending_merges", {})
                assert merges.get("ok"), merges
                merge_items = merges["data"].get("items") or []
                assert any(len(item.get("segments") or []) == 2 for item in merge_items), (
                    merge_items
                )
                print(
                    "[ok] 闭环 4：单选合并报错拦截 + 双选自动跳 #/capture 且 pending_merges 含 2 片段"
                )

                # ===========================================================
                # 可选：三皮肤 × 双视口截屏（仅当传 --shots-dir 时执行）
                # ===========================================================
                if shots_dir is not None:
                    _capture_screenshots(
                        page, service, skin_holder, base_url, shots_dir, p1_id, review_mode_name
                    )
                    print(f"[ok] 三皮肤截屏完成：{shots_dir}")

                assert len(pageerrors) == 0, f"全流程出现未捕获 pageerror：{pageerrors}"
                browser.close()
        finally:
            server.shutdown()
            server.server_close()
            service.close()
            task_modes._model_ready = orig_model_ready

    print("[task-modes-v2] ALL 4 E2E LOOPS PASSED (0 errors)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Task Modes v2 E2E closure suite")
    parser.add_argument(
        "--shots-dir",
        type=Path,
        default=None,
        help="可选：三皮肤双视口截屏输出目录（默认不写任何截图）",
    )
    args = parser.parse_args()
    run_e2e(shots_dir=args.shots_dir)


if __name__ == "__main__":
    main()
