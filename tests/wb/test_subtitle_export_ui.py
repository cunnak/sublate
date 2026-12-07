"""真后端 + 真 Chromium：全局导出目录、字幕导出面板与 AI 优化/翻译 UI 验收。"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

sync_api = pytest.importorskip(
    "playwright.sync_api",
    reason="没装 playwright，字幕导出与 AI 界面验收没跑（不是通过）。",
)
from playwright.sync_api import Error as PlaywrightError  # noqa: E402
from test_settings_role_warning_ui import apply_skin  # noqa: E402
from test_settings_role_warning_ui import browser as browser  # noqa: E402,F401
from test_settings_role_warning_ui import web_base_url as web_base_url  # noqa: E402,F401

from video_workbench.app.service import WorkbenchService  # noqa: E402
from video_workbench.config import WorkbenchConfig  # noqa: E402


def _shots_dir(tmp_path: Path) -> Path:
    """截图落点 = pytest 的 tmp_path，不再写进仓库工作区。

    Phase 4 S1 之前这里指向 `docs/screenshots/subtitle-export-ai-0.3.10`，每跑一次本文件
    就覆写仓库里那 5 张历史验收图。改成 tmp_path 之后截图照旧产出、照旧断言非空字节，
    工作区保持干净（不再需要跑完 `git restore -- docs/screenshots`）。
    """
    target = tmp_path / "screenshots" / "subtitle-export-ai-0.3.10"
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
        "subtitle.rollback",
        "subtitle.translate",
        "subtitle.translation",
        "subtitle.translation.apply",
        "subtitle.export",
        "subtitle.reveal_export",
        "summary.roles",
        "job.get",
        "job.list",
        "fs.pick",
        "fs.reveal",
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
            "db_path": str(tmp_path / "wb-ui-e2e.db"),
            "key_path": str(tmp_path / "wb-ui-e2e.key"),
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


@pytest.fixture()
def ui_world(tmp_path, tmp_path_factory, monkeypatch):
    home_dir = tmp_path / "home"
    home_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("HOME", str(home_dir))
    monkeypatch.setenv("USERPROFILE", str(home_dir))

    cfg_path = _temp_config(tmp_path)
    svc = WorkbenchService(config_path=str(cfg_path))
    svc.cfg.override_llm(base_url="https://stub.local/v1", api_key="sk-test", model="stub-model")
    svc.cfg.apply({"subtitle": {"translate": {"layout": "translated_top"}}})
    svc.cfg.save()

    proj_root = tmp_path / "media" / "UP" / "导出验收视频"
    proj_root.mkdir(parents=True, exist_ok=True)
    (proj_root / "transcript.json").write_text("{}", encoding="utf-8")

    project = svc.repo.project_create(
        id="proj-exp-ui",
        title="导出验收视频",
        up_name="UP",
        root_dir=str(proj_root),
        stage="transcribed",
    )
    # 第二句故意给 23 秒时长，触发 subtitles.qc 的 too_long 警告以验证 state.qc 修复
    segments = [
        {"id": "s1", "start_ms": 0, "end_ms": 1800, "text": "嗯那个今天先讲第一点"},
        {
            "id": "s2",
            "start_ms": 2000,
            "end_ms": 25000,
            "text": "第二句时长故意超过阈值用来保留质检角标",
        },
    ]
    svc.dispatch("subtitle.save", {"project_id": project["id"], "segments": segments})
    svc.repo.subtitle_upsert(
        project["id"],
        kind="translation",
        language="en",
        format="json",
        segments=[
            {
                "id": "s1",
                "start_ms": 0,
                "end_ms": 1800,
                "text": "嗯那个今天先讲第一点",
                "translated_text": "First point today.",
            },
            {
                "id": "s2",
                "start_ms": 2000,
                "end_ms": 25000,
                "text": "第二句时长故意超过阈值用来保留质检角标",
                "translated_text": "Second line keeps QC badge.",
            },
        ],
        status="draft",
    )

    started: list[str] = []
    if os.name == "nt":
        monkeypatch.setattr(os, "startfile", lambda p: started.append(str(p)), raising=True)

    try:
        yield {
            "svc": svc,
            "cfg_path": cfg_path,
            "project": project,
            "started": started,
            "tmp_path_factory": tmp_path_factory,
        }
    finally:
        svc.close()


@pytest.fixture()
def ui_page(browser, web_base_url, ui_world):  # noqa: F811 - 复用外部 pytest 夹具重导出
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
    _mount_real_bridge(page, ui_world["svc"], errors, web_base_url)
    try:
        yield page, errors, ui_world
    finally:
        page.close()


def test_settings_export_dir_persists_and_snapshots(ui_page, tmp_path):
    page, errors, world = ui_page
    svc = world["svc"]
    cfg_path = world["cfg_path"]
    shots = _shots_dir(tmp_path)
    global_dir = world["tmp_path_factory"].mktemp("ui_global_export")

    svc.picker = lambda _kind: str(global_dir)

    page.evaluate("() => window.WB.router.go('settings', {section: 'storage'})")
    page.wait_for_selector(".settings__nav", timeout=10000)

    export_field = page.locator(".field").filter(has_text="默认字幕/烧录导出目录").first
    assert export_field.is_visible()
    export_input = export_field.locator("input.input")
    pick_btn = export_field.get_by_role("button", name="选择…")

    pick_btn.click()
    page.wait_for_function(
        "(expected) => Array.from(document.querySelectorAll('.field')).some("
        "f => f.textContent.includes('默认字幕/烧录导出目录') && "
        "f.querySelector('input') && f.querySelector('input').value === expected)",
        arg=str(global_dir),
        timeout=5000,
    )
    assert export_input.input_value() == str(global_dir)

    save_btn = page.locator(".settings__bar").get_by_role("button", name="保存")
    assert save_btn.is_enabled()
    save_btn.click()
    page.wait_for_function(
        "() => { const bar = document.querySelector('.settings__bar');"
        " return bar && bar.textContent.includes('没有改动'); }",
        timeout=8000,
    )

    payload = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert payload["schema_version"] == 1
    assert payload["storage"]["export_dir"] == str(global_dir)
    assert not (cfg_path.parent / "config.yaml").exists(), "单文件配置不许再生成 config.yaml"
    reloaded = WorkbenchConfig.load(cfg_path)
    assert reloaded.storage.export_dir == str(global_dir)

    apply_skin(page, "ark")
    page.set_viewport_size({"width": 1440, "height": 960})
    _assert_clean_and_snap(page, errors, shots, "settings-storage-1440-ark.png", skin="ark")

    apply_skin(page, "exhibition")
    page.set_viewport_size({"width": 1100, "height": 720})
    _assert_clean_and_snap(
        page, errors, shots, "settings-storage-1100-exhibition.png", skin="exhibition"
    )


def test_subtitles_export_panel_and_ai_flows_with_screenshots(ui_page, monkeypatch, tmp_path):
    page, errors, world = ui_page
    svc = world["svc"]
    project = world["project"]
    shots = _shots_dir(tmp_path)
    picked_dir = world["tmp_path_factory"].mktemp("ui_picked_export")

    # 让 refine 客户端返回一个确定性的优化结果（只改 s1，保留 s2 的超长质检问题）
    class StubRefineClient:
        model = "stub-refine"
        base_url = "https://stub.local/v1"
        configured = True

        def require(self):
            return None

        def chat(self, _messages, **_kwargs):
            return json.dumps(
                [
                    {"id": "s1", "text": "今天先讲第一点。"},
                    {"id": "s2", "text": "第二句时长故意超过阈值用来保留质检角标"},
                ],
                ensure_ascii=False,
            )

    orig_factory = svc._llm_client
    monkeypatch.setattr(
        svc,
        "_llm_client",
        lambda task="subtitle": StubRefineClient() if task == "refine" else orig_factory(task),
    )

    apply_skin(page, "ark")
    page.set_viewport_size({"width": 1440, "height": 960})
    page.evaluate("(pid) => window.WB.router.go('subtitles', {project: pid})", project["id"])
    page.wait_for_selector("#sub-project-select", timeout=10000)
    page.wait_for_selector('.sub-row[data-id="s2"] .sub-row__flag--warn', timeout=8000)

    # 1) 导出面板：默认目录展示、fs.pick 覆盖、en 双语来源、导出文件落盘、reveal_export、恢复默认
    page.locator(".sub-toolbar").get_by_role("button", name="导出").click()
    page.wait_for_selector("#exp-outdir-pick", timeout=5000)
    assert "默认：项目内 export/" in page.locator("#exp-outdir-pick").inner_text()
    assert page.locator("#exp-outdir-reset").is_disabled()

    lang_values = page.locator("#exp-lang option").evaluate_all(
        "opts => opts.map(o => ({value: o.value, text: o.textContent}))"
    )
    assert any(o["value"] == "" for o in lang_values)
    assert any(o["value"] == "en" for o in lang_values)

    svc.picker = lambda _kind: str(picked_dir)
    page.click("#exp-outdir-pick")
    page.wait_for_function(
        "(expected) => { const el = document.getElementById('exp-outdir-pick');"
        " return el && el.textContent === expected; }",
        arg=str(picked_dir),
        timeout=5000,
    )
    assert page.locator("#exp-outdir-reset").is_enabled()
    page.select_option("#exp-lang", "en")

    _assert_clean_and_snap(page, errors, shots, "subtitles-export-1440-ark.png", skin="ark")

    # 只选 srt + mode=none 立即导出到 picked_dir
    fmt_boxes = page.locator(".exp-fmt")
    for idx in range(fmt_boxes.count()):
        box = fmt_boxes.nth(idx)
        val = box.get_attribute("value")
        if val == "srt":
            if not box.is_checked():
                box.check()
        elif box.is_checked():
            box.uncheck()
    page.select_option("#exp-mode", "none")
    page.click("#exp-start")
    page.wait_for_selector("#exp-done", timeout=8000)
    page.wait_for_selector("#exp-reveal", timeout=5000)

    exported_files = list(picked_dir.glob("导出验收视频*.en.srt"))
    assert len(exported_files) == 1, list(picked_dir.iterdir())
    assert "First point today." in exported_files[0].read_text(encoding="utf-8")

    # 切到 1100x720 exhibition 浅色截完成态导出面板
    apply_skin(page, "exhibition")
    page.set_viewport_size({"width": 1100, "height": 720})
    _assert_clean_and_snap(
        page, errors, shots, "subtitles-export-1100-exhibition.png", skin="exhibition"
    )

    page.click("#exp-reveal")
    page.wait_for_timeout(300)
    if os.name == "nt":
        assert world["started"] == [str(picked_dir)], world["started"]
    assert errors == []

    # 恢复默认目录状态
    page.locator("#sub-export").get_by_role("button", name="完成").click()
    page.locator(".sub-toolbar").get_by_role("button", name="导出").click()
    page.wait_for_selector("#exp-outdir-reset", timeout=5000)
    page.click("#exp-outdir-reset")
    assert "默认：项目内 export/" in page.locator("#exp-outdir-pick").inner_text()
    assert page.locator("#exp-outdir-reset").is_disabled()
    page.locator("#sub-export").get_by_role("button", name="收起").click()

    # 2) AI 优化应用后，s2 的质检角标仍正常渲染（state.qc 未被数组覆盖坏）
    apply_skin(page, "ark")
    page.set_viewport_size({"width": 1440, "height": 960})
    opt_btn = page.locator(".sub-toolbar").get_by_role("button", name="AI 优化")
    rollback_btn = page.locator(".sub-toolbar").get_by_role("button", name="回滚优化")
    assert opt_btn.is_visible() and rollback_btn.is_visible()

    opt_btn.click()
    apply_btn = page.locator("#sub-opt").get_by_role("button", name="应用所选")
    apply_btn.wait_for(state="visible", timeout=10000)
    apply_btn.click()
    page.wait_for_function(
        "() => { const h = document.getElementById('sub-opt'); return h && h.hidden === true; }",
        timeout=8000,
    )
    assert "今天先讲第一点。" in page.locator('.sub-row[data-id="s1"]').inner_text()
    s2_flag = page.locator('.sub-row[data-id="s2"] .sub-row__flag.sub-row__flag--warn')
    assert s2_flag.is_visible()
    assert s2_flag.inner_text().strip() == "1"

    # 3) AI 翻译：预览态存在 #tr-retranslate，点开表单后 #tr-layout 预填全局默认版式
    page.locator(".sub-toolbar").get_by_role("button", name="AI 翻译").click()
    page.wait_for_selector("#tr-retranslate", timeout=8000)
    _assert_clean_and_snap(page, errors, shots, "subtitles-trans-preview-1440-ark.png", skin="ark")

    page.click("#tr-retranslate")
    page.wait_for_selector("#tr-layout", timeout=5000)
    assert page.locator("#tr-layout").input_value() == "translated_top"

    # 4) subtitle.optimize = False 刷新后，工具栏隐藏「AI 优化」与「回滚优化」
    svc.cfg.apply({"subtitle": {"optimize": False}})
    svc.cfg.save()
    _reload_with_bridge(page, errors)
    page.evaluate("(pid) => window.WB.router.go('subtitles', {project: pid})", project["id"])
    page.wait_for_selector("#sub-project-select", timeout=10000)

    opt_btn_after = page.locator(".sub-toolbar").get_by_role("button", name="AI 优化")
    rollback_btn_after = page.locator(".sub-toolbar").get_by_role("button", name="回滚优化")
    assert opt_btn_after.is_visible() is False
    assert rollback_btn_after.is_visible() is False
    assert errors == []
