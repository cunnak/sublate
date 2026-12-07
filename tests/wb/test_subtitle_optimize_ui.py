"""真后端 + 真 Chromium：AI 字幕优化结果恢复、100 行分页明细、忽略与自动应用开关 UI 验收。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

sync_api = pytest.importorskip(
    "playwright.sync_api",
    reason="没装 playwright，AI 优化恢复与自动应用界面验收没跑（不是通过）。",
)
from playwright.sync_api import Error as PlaywrightError  # noqa: E402
from test_settings_role_warning_ui import apply_skin  # noqa: E402
from test_settings_role_warning_ui import browser as browser  # noqa: E402,F401
from test_settings_role_warning_ui import web_base_url as web_base_url  # noqa: E402,F401

from video_workbench.app.service import WorkbenchService  # noqa: E402
from video_workbench.core.subtitles import normalize  # noqa: E402


def _shots_dir(tmp_path: Path) -> Path:
    """截图落点 = pytest 的 tmp_path，不再写进仓库工作区。

    Phase 4 S1 之前这里指向 `docs/screenshots/subtitle-optimize-0.3.15`，每跑一次本文件
    就覆写仓库里那 3 张历史验收图。改成 tmp_path 之后截图照旧产出、照旧断言非空字节，
    工作区保持干净（不再需要跑完 `git restore -- docs/screenshots`）。
    """
    target = tmp_path / "screenshots" / "subtitle-optimize-0.3.15"
    target.mkdir(parents=True, exist_ok=True)
    return target


REAL_METHODS = frozenset(
    {
        "app.bootstrap",
        "app.info",
        "app.settings.get",
        "app.settings.put",
        "app.skin.set",
        "app.rail.set",
        "library.list",
        "library.get",
        "subtitle.get",
        "subtitle.save",
        "subtitle.op",
        "subtitle.optimize",
        "subtitle.optimize.apply",
        "subtitle.optimize.dismiss",
        "subtitle.rollback",
        "summary.roles",
        "job.get",
        "job.list",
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


class _StubOptimizeClient:
    def __init__(self, reply: str, model: str = "stub-auto-model") -> None:
        self._reply = reply
        self.model = model
        self.base_url = "https://stub.local/v1"

    @property
    def configured(self) -> bool:
        return True

    def require(self) -> None:
        return None

    def chat(self, _messages, **_kwargs) -> str:
        return self._reply


def _temp_config(tmp_path: Path) -> Path:
    """写一份最小可用的 workbench.json（单文件真源，schema_version=1）。

    路径全部落在 tmp_path 内；不再依赖仓库根那份机器相关的 config.yaml。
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
            "db_path": str(tmp_path / "wb-opt-ui.db"),
            "key_path": str(tmp_path / "wb-opt-ui.key"),
            "media_root": str(media_root),
            "cache_root": str(cache_root),
            "models_root": str(models_root),
            "ffmpeg_dir": str(ffmpeg_dir),
        },
    }
    target = tmp_path / "workbench.json"
    target.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return target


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


def _mount_real_bridge(page, svc: WorkbenchService, errors: list[str], web_base: str) -> None:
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


def _reload_with_bridge(page, errors: list[str]) -> None:
    page.reload(wait_until="load")
    page.wait_for_function("() => window.WB && window.WB.rpc && window.WB.router", timeout=15000)
    page.evaluate(BRIDGE_JS, {"methods": sorted(REAL_METHODS)})
    page.evaluate(
        "() => window.WB.rpc('app.settings.get').then(s => { window.WB.state.settings = s; })"
    )
    assert errors == []


def _seed_project_with_job(svc: WorkbenchService, tmp_path: Path) -> tuple[dict, list[dict]]:
    root = tmp_path / "media" / "UP" / "长录播恢复验收"
    root.mkdir(parents=True, exist_ok=True)
    project = svc.repo.project_create(
        id="proj-opt-ui",
        title="长录播恢复验收",
        up_name="UP",
        root_dir=str(root),
        stage="transcribed",
    )
    segs = normalize(
        [
            {
                "start_ms": i * 2000,
                "end_ms": i * 2000 + 1800,
                "text": f"嗯那个第 {i + 1} 段原始识别文本没有标点",
            }
            for i in range(250)
        ]
    )
    (root / "transcript.json").write_text(
        json.dumps({"segments": segs, "language": "zh", "model": "tiny"}, ensure_ascii=False),
        encoding="utf-8",
    )
    svc.repo.transcript_upsert(
        project["id"],
        segments=segs,
        language="zh",
        model="tiny",
        srt_path=str(root / "transcript.srt"),
    )
    changes = [
        {
            "id": s["id"],
            "start_ms": s["start_ms"],
            "end_ms": s["end_ms"],
            "before": s["text"],
            "after": f"第 {i + 1} 段整理后的规范字幕。",
            "kind": "text",
        }
        for i, s in enumerate(segs)
    ]
    svc.repo.job_create(
        "job_seed_250", "subtitle.optimize", project["id"], {"project_id": project["id"]}
    )
    svc.repo.job_update(
        "job_seed_250",
        status="succeeded",
        progress=1.0,
        finished_at="2026-11-26T10:00:00+00:00",
        result={
            "changes": changes,
            "failed": [],
            "batches": 9,
            "segments": 250,
            "model": "stub-recover-model",
            "changed": 250,
        },
    )
    return project, changes


@pytest.fixture()
def opt_world(tmp_path, monkeypatch):
    home_dir = tmp_path / "home"
    home_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("HOME", str(home_dir))
    monkeypatch.setenv("USERPROFILE", str(home_dir))

    cfg_path = _temp_config(tmp_path)
    svc = WorkbenchService(config_path=str(cfg_path))
    svc.cfg.override_llm(base_url="https://stub.local/v1", api_key="sk-test", model="stub-model")
    svc.cfg.save()

    project, changes = _seed_project_with_job(svc, tmp_path)
    try:
        yield {"svc": svc, "cfg_path": cfg_path, "project": project, "changes": changes}
    finally:
        svc.close()


@pytest.fixture()
def opt_page(browser, web_base_url, opt_world):  # noqa: F811 - 复用外部 pytest 夹具重导出
    try:
        page = browser.new_page(viewport={"width": 1280, "height": 800})
    except PlaywrightError as exc:
        if "chromium" not in str(exc).lower():
            raise
        pytest.skip(f"Chromium 起不来，界面验收没跑（不是通过）：{exc}")

    errors: list[str] = []
    page.on("pageerror", lambda exc: errors.append(f"pageerror: {exc}"))
    page.on(
        "console",
        lambda msg: (
            errors.append(f"console.{msg.type}: {msg.text}") if msg.type == "error" else None
        ),
    )
    try:
        _mount_real_bridge(page, opt_world["svc"], errors, web_base_url)
        skip = page.locator("#onb-skip")
        if skip.count() and skip.first.is_visible():
            skip.first.click()
        yield page, errors, opt_world
    finally:
        page.close()


def test_real_ui_recover_paginate_apply_rollback_dismiss_and_auto_apply(opt_page, tmp_path):
    shots = _shots_dir(tmp_path)
    page, errors, world = opt_page
    svc: WorkbenchService = world["svc"]
    cfg_path: Path = world["cfg_path"]
    project: dict = world["project"]
    changes: list[dict] = world["changes"]
    root = Path(project["root_dir"])

    # 1) 进字幕页：自动恢复出 250 段未应用优化摘要条（ark 1280x800）
    apply_skin(page, "ark")
    page.set_viewport_size({"width": 1280, "height": 800})
    page.evaluate("(pid) => window.WB.router.go('subtitles', {project: pid})", project["id"])
    page.wait_for_selector("#sub-opt-apply-all", timeout=10000)
    assert "250" in page.locator("#sub-opt-note").inner_text()
    _assert_clean_and_snap(page, errors, shots, "01-recover-summary-ark.png", skin="ark")

    # 2) 展开明细：每页 100 行，切下一页（exhibition 1100x720）
    page.click("#sub-opt-details")
    page.wait_for_selector("#sub-opt-page-info", timeout=10000)
    assert page.locator("#sub-opt .sub-opt__row").count() == 100
    assert "1 / 3" in page.locator("#sub-opt-page-info").inner_text()
    page.click("#sub-opt-next")
    assert "2 / 3" in page.locator("#sub-opt-page-info").inner_text()
    assert "第 101 段整理后的规范字幕。" in page.locator("#sub-opt .sub-opt__list").inner_text()

    apply_skin(page, "exhibition")
    page.set_viewport_size({"width": 1100, "height": 720})
    _assert_clean_and_snap(
        page, errors, shots, "02-paginated-preview-exhibition.png", skin="exhibition"
    )

    # 3) 收起明细 → 点「全部应用」→ 真实 DB 与 UI 同步更新，并写好回滚快照
    page.click("#sub-opt-collapse")
    page.wait_for_selector("#sub-opt-apply-all", timeout=5000)
    page.click("#sub-opt-apply-all")
    page.wait_for_function(
        "() => { const h = document.getElementById('sub-opt'); return h && h.hidden === true; }",
        timeout=10000,
    )
    assert "第 1 段整理后的规范字幕。" in page.locator('.sub-row[data-id="s1"]').inner_text()
    assert (root / "transcript.prev.json").is_file()
    stored = svc.repo.transcript_get(project["id"])["segments"]
    assert stored[0]["text"] == "第 1 段整理后的规范字幕。"

    # 刷新页面重进：pending_optimize 已清空，不再弹出摘要条
    _reload_with_bridge(page, errors)
    page.evaluate("(pid) => window.WB.router.go('subtitles', {project: pid})", project["id"])
    page.wait_for_selector('.sub-row[data-id="s1"]', timeout=10000)
    assert page.locator("#sub-opt").is_hidden()

    # 点「回滚优化」：恢复原字幕
    page.locator(".sub-toolbar").get_by_role("button", name="回滚优化").click()
    page.wait_for_function(
        "() => { const r = document.querySelector('.sub-row[data-id=\"s1\"]'); return r && r.innerText.includes('嗯那个第 1 段'); }",
        timeout=8000,
    )
    assert (
        svc.repo.transcript_get(project["id"])["segments"][0]["text"]
        == "嗯那个第 1 段原始识别文本没有标点"
    )

    # 4) 忽略按钮：再种一条未应用任务，点「忽略」后刷新页面仍不再出现
    svc.repo.job_create(
        "job_seed_dismiss", "subtitle.optimize", project["id"], {"project_id": project["id"]}
    )
    svc.repo.job_update(
        "job_seed_dismiss",
        status="succeeded",
        progress=1.0,
        finished_at="2026-11-26T10:05:00+00:00",
        result={
            "changes": changes,
            "failed": [],
            "batches": 9,
            "segments": 250,
            "model": "stub-recover-model",
            "changed": 250,
        },
    )
    _reload_with_bridge(page, errors)
    page.evaluate("(pid) => window.WB.router.go('subtitles', {project: pid})", project["id"])
    page.wait_for_selector("#sub-opt-dismiss", timeout=10000)
    page.click("#sub-opt-dismiss")
    page.wait_for_function(
        "() => { const h = document.getElementById('sub-opt'); return h && h.hidden === true; }",
        timeout=8000,
    )
    _reload_with_bridge(page, errors)
    page.evaluate("(pid) => window.WB.router.go('subtitles', {project: pid})", project["id"])
    page.wait_for_selector('.sub-row[data-id="s1"]', timeout=10000)
    assert page.locator("#sub-opt").is_hidden()

    # 5) 设置页开启「优化完成后自动应用」并保存，仅落 workbench.json，再触发真实优化任务自动生效
    apply_skin(page, "ark")
    page.set_viewport_size({"width": 1280, "height": 800})
    page.evaluate("() => window.WB.router.go('settings', {})")
    page.wait_for_selector(".settings__nav-item[data-key='subtitle']", timeout=10000)
    page.click(".settings__nav-item[data-key='subtitle']")
    switch_btn = page.locator(".field", has_text="优化完成后自动应用").locator(
        "button[role='switch']"
    )
    switch_btn.wait_for(state="visible", timeout=5000)
    assert switch_btn.get_attribute("aria-checked") == "false"
    switch_btn.click()
    assert switch_btn.get_attribute("aria-checked") == "true"
    page.locator(".settings__bar").get_by_role("button", name="保存").click()
    page.wait_for_function(
        "() => document.querySelector('.settings__bar button.btn--primary')?.disabled === true",
        timeout=8000,
    )
    _assert_clean_and_snap(page, errors, shots, "03-settings-auto-apply-ark.png", skin="ark")
    payload = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert payload["schema_version"] == 1
    assert payload["subtitle"]["optimize_auto_apply"] is True
    assert not (cfg_path.parent / "config.yaml").exists(), "单文件配置不许再生成 config.yaml"

    # 新建一个 2 段小项目，用桩 LLM 走真实 job 队列触发「AI 优化」自动落库
    small_root = cfg_path.parent / "media" / "UP" / "自动应用验证"
    small_root.mkdir(parents=True, exist_ok=True)
    small_proj = svc.repo.project_create(
        id="proj-auto-ui",
        title="自动应用验证",
        up_name="UP",
        root_dir=str(small_root),
        stage="transcribed",
    )
    small_segs = normalize(
        [
            {"start_ms": 0, "end_ms": 1200, "text": "嗯先说第一句"},
            {"start_ms": 1300, "end_ms": 2600, "text": "然后第二句"},
        ]
    )
    (small_root / "transcript.json").write_text(
        json.dumps({"segments": small_segs, "language": "zh", "model": "tiny"}, ensure_ascii=False),
        encoding="utf-8",
    )
    svc.repo.transcript_upsert(
        small_proj["id"],
        segments=small_segs,
        language="zh",
        model="tiny",
        srt_path=str(small_root / "transcript.srt"),
    )
    stub = _StubOptimizeClient(
        json.dumps(
            [
                {"id": "s1", "text": "先说第一句。"},
                {"id": "s2", "text": "第二句。"},
            ],
            ensure_ascii=False,
        )
    )
    svc._llm_client = lambda task="refine": stub  # type: ignore[method-assign]

    page.evaluate("(pid) => window.WB.router.go('subtitles', {project: pid})", small_proj["id"])
    page.wait_for_selector('.sub-row[data-id="s1"]', timeout=10000)
    page.locator(".sub-toolbar").get_by_role("button", name="AI 优化").click()
    page.wait_for_function(
        "() => { const r = document.querySelector('.sub-row[data-id=\"s1\"]'); return r && r.innerText.includes('先说第一句。'); }",
        timeout=10000,
    )
    assert page.locator("#sub-opt").is_hidden()
    assert (small_root / "transcript.prev.json").is_file()
    assert svc.repo.transcript_get(small_proj["id"])["segments"][0]["text"] == "先说第一句。"
    assert errors == []
