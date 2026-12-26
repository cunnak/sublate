"""真后端 + 真 Chromium UI 验收：

1. 页面切换时任务进度恢复（总结页切到字幕页再切回，进度条保持可见且完成后正常收尾）。
2. 运行环境检测（含 %ENV% 环境变量模板的 models_root 下，已下载的语音模型显示「就绪」而非「待设置」）。
"""

from __future__ import annotations

import json
import threading
from pathlib import Path

import pytest

sync_api = pytest.importorskip(
    "playwright.sync_api",
    reason="没装 playwright，界面验收没跑（不是通过）。",
)
from playwright.sync_api import Error as PlaywrightError  # noqa: E402
from test_settings_role_warning_ui import apply_skin  # noqa: E402
from test_settings_role_warning_ui import browser as browser  # noqa: E402,F401
from test_settings_role_warning_ui import web_base_url as web_base_url  # noqa: E402,F401

from video_workbench.app.service import WorkbenchService  # noqa: E402
from video_workbench.app.service import summarizer as service_summarizer  # noqa: E402
from video_workbench.infra import models as models_mod  # noqa: E402


def _shots_dir(tmp_path: Path) -> Path:
    """截图落点 = pytest 的 tmp_path，不再写进仓库工作区。

    Phase 4 S1 之前这里指向 `docs/screenshots/bugfix-progress-onboard`，每跑一次本文件
    就覆写仓库里那 4 张历史验收图。改成 tmp_path 之后截图照旧产出、照旧断言非空字节，
    工作区保持干净（不再需要跑完 `git restore -- docs/screenshots`）。
    """
    target = tmp_path / "screenshots" / "bugfix-progress-onboard"
    target.mkdir(parents=True, exist_ok=True)
    return target


REAL_METHODS = frozenset(
    {
        "app.bootstrap",
        "app.info",
        "app.onboard",
        "app.onboard.done",
        "app.settings.get",
        "app.skin.set",
        "app.rail.set",
        "library.list",
        "library.get",
        "summary.get",
        "summary.roles",
        "summary.models",
        "summary.start",
        "summary.refine",
        "collection.list",
        "subtitle.get",
        "audio.peaks",
        "job.get",
        "job.list",
        "publish.get",
        "publish.records",
        "transcribe.hardware",
    }
)

BRIDGE_JS = """
(spec) => {
  const real = new Set(spec.methods);
  const legacy = WB.rpc;
  window.__realCalls = [];
  WB.rpc = function (name, params, opts) {
    if (!real.has(name)) { return legacy.call(WB, name, params, opts); }
    window.__realCalls.push(name);
    return Promise.resolve(window.__wbRpc({method: name, params: params || {}})).then(res => {
      if (res && res.ok) { return res.data; }
      const err = (res && res.error) || {};
      const e = new Error(err.message || ('后端调用失败: ' + name));
      e.code = err.code || '';
      throw e;
    });
  };
}
"""


def _temp_config(
    tmp_path: Path,
    *,
    models_root_expr: str | None = None,
    ffmpeg_dir_expr: str | None = None,
) -> Path:
    """写一份最小可用的 workbench.json（单文件真源，schema_version=1）。

    models_root_expr / ffmpeg_dir_expr 保留原语义：允许写 %ENV% 模板，
    由配置层在读取时展开（本文件用它验「环境变量目录下模型就绪」）。
    """
    media_root = tmp_path / "media"
    cache_root = tmp_path / "cache"
    models_root = tmp_path / "models"
    ffmpeg_dir = tmp_path / "tools"
    for folder in (media_root, cache_root, models_root, ffmpeg_dir):
        folder.mkdir(parents=True, exist_ok=True)
    data = {
        "schema_version": 1,
        "ui": {"skin": "ark"},
        "storage": {
            "db_path": str(tmp_path / "wb-ui-e2e.db"),
            "key_path": str(tmp_path / "wb-ui-e2e.key"),
            "media_root": str(media_root),
            "cache_root": str(cache_root),
            "models_root": models_root_expr or str(models_root),
            "ffmpeg_dir": ffmpeg_dir_expr or str(ffmpeg_dir),
        },
    }
    target = tmp_path / "workbench.json"
    target.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return target


def _mount_bridge(page, svc: WorkbenchService, errors: list[str], web_base: str) -> None:
    def _bridge(_source, payload):
        method = payload.get("method") or ""
        try:
            return svc.dispatch(method, payload.get("params") or {})
        except Exception as exc:  # noqa: BLE001
            return {
                "ok": False,
                "request_id": None,
                "error": {"message": f"{type(exc).__name__}: {exc}"},
            }

    page.expose_binding("__wbRpc", _bridge)
    page.goto(f"{web_base}/index.html?mock=1", wait_until="load")
    page.wait_for_function("() => window.WB && window.WB.rpc && window.WB.router", timeout=15000)
    page.evaluate(BRIDGE_JS, {"methods": sorted(REAL_METHODS)})
    page.evaluate(
        "() => window.WB.rpc('app.settings.get').then(s => { window.WB.state.settings = s; })"
    )
    assert errors == []


def _assert_clean_and_snap(
    page, errors: list[str], shot_dir: Path, filename: str, *, skin: str
) -> Path:
    assert errors == [], f"页面存在控制台或运行报错：{errors}"
    assert page.evaluate("() => document.documentElement.dataset.skin") == skin
    overflow = page.evaluate(
        "() => ({sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth})"
    )
    assert overflow["sw"] <= overflow["cw"], (
        f"存在横向溢出：scrollWidth={overflow['sw']} > clientWidth={overflow['cw']}"
    )
    dest = shot_dir / filename
    page.screenshot(path=str(dest), full_page=False)
    assert dest.is_file(), f"截图没有落盘：{dest}"
    assert dest.stat().st_size > 0, f"截图是空文件：{dest}"
    return dest


def test_summary_route_switch_preserves_progress_with_real_backend(
    browser, web_base_url, tmp_path, monkeypatch
):
    """Bug 1 真后端 + 真 Chromium：总结进行中切到字幕页再切回总结页，进度条与状态完整恢复。"""
    home_dir = tmp_path / "home"
    home_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("HOME", str(home_dir))
    monkeypatch.setenv("USERPROFILE", str(home_dir))

    cfg_path = _temp_config(tmp_path)
    svc = WorkbenchService(config_path=str(cfg_path))
    svc.cfg.override_llm(base_url="https://stub.local/v1", api_key="sk-test", model="stub-model")
    svc.cfg.save()

    proj_root = tmp_path / "media" / "UP" / "进度恢复测试视频"
    proj_root.mkdir(parents=True, exist_ok=True)
    (proj_root / "transcript.json").write_text(
        '{"segments":[{"id":"s1","start_ms":0,"end_ms":2000,"text":"今天讲路由切换时任务进度恢复。"}]}',
        encoding="utf-8",
    )
    project = svc.repo.project_create(
        id="proj-route-prog",
        title="进度恢复测试视频",
        up_name="测试UP",
        root_dir=str(proj_root),
        stage="transcribed",
    )
    svc.dispatch(
        "subtitle.save",
        {
            "project_id": project["id"],
            "segments": [
                {
                    "id": "s1",
                    "start_ms": 0,
                    "end_ms": 2000,
                    "text": "今天讲路由切换时任务进度恢复。",
                }
            ],
        },
    )

    started = threading.Event()
    release = threading.Event()
    monkeypatch.setattr(svc, "_summary_frameset", lambda ctx, pid: None)

    def fake_run(project_bundle, segments, **kwargs):
        ctx = kwargs["ctx"]
        ctx.progress(0.45, stage="生成初稿")
        started.set()
        release.wait(timeout=20)
        return {
            "summary": {
                "one_line": "验证切页后总结任务进度恢复并在完成后展示结果。",
                "summary_md": "## 总结正文\n页面切换后再回来，进度条可从后端恢复并完成收尾。",
                "key_points": ["切走不误判结束", "切回恢复进度条"],
                "timeline": [{"t": "00:00", "text": "开场"}],
                "caution": "",
                "comment_short": "验证路由切换不丢进度。",
            },
            "role": kwargs.get("role") or "wengao",
            "model": kwargs.get("model") or "stub-model",
            "calls": 1,
            "notes": [],
            "usage": {
                "calls": 1,
                "prompt_tokens": 120,
                "completion_tokens": 60,
                "total_tokens": 180,
                "seconds": 0.2,
                "chunks": 0,
            },
        }

    monkeypatch.setattr(service_summarizer, "run", fake_run)

    try:
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 960})
        except PlaywrightError as exc:
            if "chromium" not in str(exc).lower():
                raise
            pytest.skip(f"Chromium 起不来，界面验收没跑（不是通过）：{exc}")

        errors: list[str] = []
        page.on("pageerror", lambda exc: errors.append(f"pageerror: {exc}"))
        page.on(
            "console",
            lambda msg: (
                errors.append(f"console: {msg.text}")
                if msg.type == "error" and "favicon" not in (msg.text or "")
                else None
            ),
        )
        try:
            _mount_bridge(page, svc, errors, web_base_url)
            page.evaluate("() => window.WB.router.go('summary', {})")
            page.wait_for_selector("#sum-start", timeout=10000)

            page.click("#sum-start")
            assert started.wait(timeout=10), "summary.run 后台任务没有启动"
            page.wait_for_function(
                "() => { const p = document.querySelector('#sum-prog');"
                " const pct = document.querySelector('#sum-pct');"
                " return p && p.style.display !== 'none' && pct && pct.textContent === '45%'; }",
                timeout=8000,
            )

            # 切到字幕页，等待足够一个轮询周期，确认不会误报完成
            page.click(".rail__item[data-route='subtitles']")
            page.wait_for_selector(".page--subtitles", timeout=8000)
            page.wait_for_timeout(400)
            toast_text = page.evaluate(
                "() => Array.from(document.querySelectorAll('.toast')).map(n => n.textContent).join('|')"
            )
            assert "总结好了" not in toast_text, f"切到字幕页后误弹完成提示：{toast_text}"

            # 切回总结页：进度条、百分比、阶段名与按钮状态必须恢复
            page.click(".rail__item[data-route='summary']")
            page.wait_for_function(
                "() => { const p = document.querySelector('#sum-prog');"
                " const pct = document.querySelector('#sum-pct');"
                " const st = document.querySelector('#sum-stage');"
                " const btn = document.querySelector('#sum-start');"
                " return p && p.style.display !== 'none' && pct && pct.textContent === '45%'"
                " && st && st.textContent.includes('生成初稿')"
                " && btn && btn.disabled && btn.textContent.trim() === '生成中…'; }",
                timeout=8000,
            )

            shots = _shots_dir(tmp_path)
            apply_skin(page, "ark")
            page.set_viewport_size({"width": 1440, "height": 960})
            _assert_clean_and_snap(
                page, errors, shots, "summary-progress-restored-1440-ark.png", skin="ark"
            )

            apply_skin(page, "exhibition")
            page.set_viewport_size({"width": 1100, "height": 760})
            _assert_clean_and_snap(
                page,
                errors,
                shots,
                "summary-progress-restored-1100-exhibition.png",
                skin="exhibition",
            )

            # 放行后台任务完成，确认最终能正常落版收尾
            release.set()
            page.wait_for_function(
                "() => { const p = document.querySelector('#sum-prog');"
                " const body = document.querySelector('#sum-body');"
                " return (!p || p.style.display === 'none') && body && body.textContent.includes('总结正文'); }",
                timeout=10000,
            )
            assert errors == [], f"控制台存在报错：{errors}"
        finally:
            release.set()
            page.close()
    finally:
        release.set()
        svc.close()


def test_onboard_model_ready_with_env_models_root_in_browser(
    browser, web_base_url, tmp_path, monkeypatch
):
    """Bug 2 真后端 + 真 Chromium：models_root 含 %ENV% 且模型完整时，运行环境检测显示「就绪」。"""
    home_dir = tmp_path / "home"
    home_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("HOME", str(home_dir))
    monkeypatch.setenv("USERPROFILE", str(home_dir))
    monkeypatch.setenv("WB_TEST_ENV_BASE", str(tmp_path))

    # 真实目录落盘一个符合要求的 large-v3-turbo（含伴生组件），但配置文件里写 %WB_TEST_ENV_BASE%/models
    models_root = tmp_path / "models"
    main_spec = models_mod.spec("large-v3-turbo")
    for entry in (main_spec, *(models_mod.spec(cid) for cid in main_spec.companions)):
        entry_dir = models_mod.model_dir(models_root, entry.name)
        entry_dir.mkdir(parents=True, exist_ok=True)
        for item in entry.required_files:
            target = entry_dir.joinpath(*item.relpath.split("/"))
            target.parent.mkdir(parents=True, exist_ok=True)
            with open(target, "wb") as fh:
                fh.truncate(item.min_bytes)

    cfg_path = _temp_config(
        tmp_path,
        models_root_expr="%WB_TEST_ENV_BASE%/models",
    )
    svc = WorkbenchService(config_path=str(cfg_path))
    try:
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 960})
        except PlaywrightError as exc:
            if "chromium" not in str(exc).lower():
                raise
            pytest.skip(f"Chromium 起不来，界面验收没跑（不是通过）：{exc}")

        errors: list[str] = []
        page.on("pageerror", lambda exc: errors.append(f"pageerror: {exc}"))
        page.on(
            "console",
            lambda msg: (
                errors.append(f"console: {msg.text}")
                if msg.type == "error" and "favicon" not in (msg.text or "")
                else None
            ),
        )
        try:
            _mount_bridge(page, svc, errors, web_base_url)
            page.evaluate("() => window.WB.router.go('onboard', {})")
            page.wait_for_selector(".onb-row[data-step='model']", timeout=10000)

            model_row = page.locator(".onb-row[data-step='model']")
            pill_text = model_row.locator(".onb-pill").inner_text().strip()
            detail_text = model_row.locator(".onb-row__detail").inner_text().strip()
            assert pill_text == "就绪", f"语音模型状态不对：{pill_text!r} / {detail_text!r}"
            assert "large-v3-turbo 已就绪" in detail_text
            assert model_row.locator("button").count() == 0, "已就绪的语音模型不应再出现下载按钮"

            shots = _shots_dir(tmp_path)
            apply_skin(page, "ark")
            page.set_viewport_size({"width": 1440, "height": 960})
            _assert_clean_and_snap(
                page, errors, shots, "onboard-model-ready-1440-ark.png", skin="ark"
            )

            apply_skin(page, "exhibition")
            page.set_viewport_size({"width": 1100, "height": 760})
            _assert_clean_and_snap(
                page,
                errors,
                shots,
                "onboard-model-ready-1100-exhibition.png",
                skin="exhibition",
            )
            assert errors == [], f"控制台存在报错：{errors}"
        finally:
            page.close()
    finally:
        svc.close()
