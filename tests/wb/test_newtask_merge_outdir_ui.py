"""真后端 + 真 Chromium：新建任务合并默认 auto、独立输出目录、实时等待合并事件与字幕并发设置。"""

from __future__ import annotations

import time
from pathlib import Path

import pytest
import yaml

sync_api = pytest.importorskip(
    "playwright.sync_api",
    reason="没装 playwright，新建任务与并发设置界面验收没跑（不是通过）。",
)
from playwright.sync_api import Error as PlaywrightError  # noqa: E402
from test_settings_role_warning_ui import SKINS, apply_skin, base_url  # noqa: E402
from test_settings_role_warning_ui import browser as browser  # noqa: E402,F401
from test_settings_role_warning_ui import web_base_url as web_base_url  # noqa: E402,F401

from video_workbench.app.service import WorkbenchService  # noqa: E402
from video_workbench.config import WorkbenchConfig, read_ext  # noqa: E402
from video_workbench.infra.ffmpeg import MediaInfo  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]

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
        "task_mode.list",
        "task_mode.select",
        "task_mode.save",
        "task_mode.delete",
        "task_mode.pending_merges",
        "task_mode.confirm_merge",
        "task_mode.cancel_merge",
        "merge.preflight",
        "merge.start",
        "merge.list",
        "summary.roles",
        "job.get",
        "job.list",
        "download.backends",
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


class _FakeProbeFFmpeg:
    """按文件名返回不同分辨率/编码，驱动合并预检与确认。"""

    def probe(self, path):
        name = Path(str(path)).name
        hd = "hd" in name
        return MediaInfo(
            duration_ms=4000,
            width=1920 if hd else 1280,
            height=1080 if hd else 720,
            fps=30.0 if hd else 25.0,
            vcodec="h264" if hd else "hevc",
            acodec="aac",
            has_video=True,
            has_audio=True,
            bytes=1_000_000,
            pix_fmt="yuv420p",
            sample_rate=44100,
            channels=2,
        )

    def merge_copy(self, _list_path, dest, **_kwargs):
        target = Path(dest)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"fake-quick-mp4")
        return target

    def merge_precise(self, **kwargs):
        target = Path(kwargs["dest"])
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"fake-precise-mp4")
        return target


def _temp_config(tmp_path: Path) -> Path:
    src = ROOT / "config.yaml"
    text = src.read_text(encoding="utf-8")
    media_root = tmp_path / "media"
    cache_root = tmp_path / "cache"
    models_root = tmp_path / "models"
    ffmpeg_dir = tmp_path / "tools"
    for d in (media_root, cache_root, models_root, ffmpeg_dir):
        d.mkdir(parents=True, exist_ok=True)
    lines = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("db_path:"):
            lines.append(f'  db_path: "{(tmp_path / "wb-ui-e2e.db").as_posix()}"')
        elif stripped.startswith("key_path:"):
            lines.append(f'  key_path: "{(tmp_path / "wb-ui-e2e.key").as_posix()}"')
        elif stripped.startswith("media_root:"):
            lines.append(f'  media_root: "{media_root.as_posix()}"')
        elif stripped.startswith("cache_root:"):
            lines.append(f'  cache_root: "{cache_root.as_posix()}"')
        elif stripped.startswith("models_root:"):
            lines.append(f'  models_root: "{models_root.as_posix()}"')
        elif stripped.startswith("ffmpeg_dir:"):
            lines.append(f'  ffmpeg_dir: "{ffmpeg_dir.as_posix()}"')
        else:
            lines.append(line)
    target = tmp_path / "config.yaml"
    target.write_text("\n".join(lines) + "\n", encoding="utf-8")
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
    shot_dir.mkdir(parents=True, exist_ok=True)
    dest = shot_dir / filename
    page.screenshot(path=str(dest), full_page=False)
    return dest


def _wait_job(svc: WorkbenchService, job_id: str, timeout: float = 10.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = svc.jobs.get(job_id)
        if job and job.get("status") in ("succeeded", "failed", "canceled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"后台任务 {job_id} 超时未完成")


@pytest.fixture()
def ui_world(tmp_path, monkeypatch):
    home_dir = tmp_path / "home"
    home_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("HOME", str(home_dir))
    monkeypatch.setenv("USERPROFILE", str(home_dir))

    cfg_path = _temp_config(tmp_path)
    svc = WorkbenchService(config_path=str(cfg_path))
    monkeypatch.setattr(svc, "_ffmpeg", _FakeProbeFFmpeg())
    # 本用例只验新建任务页 confirm_merge 真 RPC 入参与 merge.start 落盘，不跑后端下游转录模型下载
    monkeypatch.setattr(svc.pipelines, "_finish_merge", lambda *_a, **_kw: None)

    out_dir = tmp_path / "picked_out"
    out_dir.mkdir()
    seg_a = tmp_path / "hd_clip.mp4"
    seg_b = tmp_path / "sd_clip.mp4"
    seg_a.write_bytes(b"hd-bytes" * 32)
    seg_b.write_bytes(b"sd-bytes" * 32)

    recorded_rpcs: list[dict] = []
    try:
        yield {
            "svc": svc,
            "cfg_path": cfg_path,
            "out_dir": out_dir,
            "seg_a": seg_a,
            "seg_b": seg_b,
            "shot_dir": tmp_path / "screenshots",
            "recorded_rpcs": recorded_rpcs,
        }
    finally:
        svc.close()


@pytest.fixture()
def ui_page(browser, web_base_url, ui_world):  # noqa: F811 - 复用同目录 Playwright 夹具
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

    svc = ui_world["svc"]
    recorded_rpcs = ui_world["recorded_rpcs"]

    def _bridge(_source, payload):
        method = payload.get("method") or ""
        params = payload.get("params") or {}
        recorded_rpcs.append({"method": method, "params": params})
        try:
            return svc.dispatch(method, params)
        except Exception as exc:  # noqa: BLE001
            return {
                "ok": False,
                "request_id": None,
                "error": {"message": f"{type(exc).__name__}: {exc}"},
            }

    page.expose_binding("__wbRpc", _bridge)
    page.goto(base_url(web_base_url), wait_until="load")
    page.wait_for_function("() => window.WB && window.WB.rpc && window.WB.router", timeout=15000)
    page.evaluate(BRIDGE_JS, {"methods": sorted(REAL_METHODS)})
    page.evaluate(
        "() => window.WB.rpc('app.settings.get').then(s => { window.WB.state.settings = s; })"
    )
    assert errors == []

    try:
        yield page, errors, ui_world
    finally:
        page.close()


@pytest.mark.parametrize(
    ("skin", "viewport"),
    [
        (SKINS[0], {"width": 1440, "height": 960}),
        (SKINS[1], {"width": 1100, "height": 720}),
    ],
)
def test_newtask_merge_auto_outdir_waiting_event_and_subtitle_concurrency(
    ui_page, skin: str, viewport: dict[str, int]
):
    page, errors, world = ui_page
    svc: WorkbenchService = world["svc"]
    cfg_path: Path = world["cfg_path"]
    out_dir: Path = world["out_dir"]
    seg_a: Path = world["seg_a"]
    seg_b: Path = world["seg_b"]
    shot_dir: Path = world["shot_dir"]
    recorded_rpcs: list[dict] = world["recorded_rpcs"]

    apply_skin(page, skin)
    page.set_viewport_size(viewport)

    # 1) 新建任务页：切到 merge_full，验证默认 merge_mode="auto" 与 outdir 选择/恢复默认
    page.evaluate("() => window.WB.router.go('newtask')")
    page.wait_for_selector("#newtask-mode-select", timeout=10000)
    page.wait_for_function(
        "() => { const s = document.getElementById('newtask-mode-select'); return s && !s.disabled; }",
        timeout=5000,
    )
    page.select_option("#newtask-mode-select", "merge_full")
    page.wait_for_selector("#newtask-merge-mode", timeout=5000)
    assert page.locator("#newtask-merge-mode").input_value() == "auto"
    assert page.locator("#newtask-outdir-reset").is_disabled()

    svc.picker = lambda kind: str(out_dir) if kind == "dir" else f"{seg_a}|{seg_b}"

    page.click("#newtask-outdir-pick")
    page.wait_for_function(
        "(expected) => { const el = document.getElementById('newtask-outdir'); return el && el.value === expected; }",
        arg=str(out_dir),
        timeout=5000,
    )
    assert page.locator("#newtask-outdir-reset").is_enabled()

    page.click("#newtask-outdir-reset")
    assert page.locator("#newtask-outdir").input_value() == ""
    assert page.locator("#newtask-outdir-reset").is_disabled()

    # 再选一次目录并加入两段规格不一致的片段
    page.click("#newtask-outdir-pick")
    page.wait_for_function(
        "(expected) => { const el = document.getElementById('newtask-outdir'); return el && el.value === expected; }",
        arg=str(out_dir),
        timeout=5000,
    )

    page.click("#newtask-merge-add-local")
    page.wait_for_function(
        "() => { const el = document.getElementById('newtask-merge-preflight'); "
        "return el && el.textContent.includes('将自动精确重编码'); }",
        timeout=8000,
    )
    assert page.locator("#newtask-merge-confirm").is_enabled()
    _assert_clean_and_snap(page, errors, shot_dir, f"newtask-merge-auto-{skin}.png", skin=skin)

    # 切 quick：预检标红且禁用确认按钮；切回 auto 恢复可点
    page.select_option("#newtask-merge-mode", "quick")
    page.wait_for_selector("#newtask-merge-preflight.nt-merge__preflight--warn", timeout=5000)
    assert page.locator("#newtask-merge-confirm").is_disabled()

    page.select_option("#newtask-merge-mode", "auto")
    page.wait_for_function(
        "() => { const el = document.getElementById('newtask-merge-preflight'); "
        "return el && !el.classList.contains('nt-merge__preflight--warn') "
        "&& el.textContent.includes('将自动精确重编码'); }",
        timeout=5000,
    )
    assert page.locator("#newtask-merge-confirm").is_enabled()

    before_len = len(recorded_rpcs)
    page.click("#newtask-merge-confirm")
    page.wait_for_function(
        "() => { const b = document.getElementById('newtask-merge-confirm'); "
        "return b && b.disabled && b.textContent.includes('（0 段）'); }",
        timeout=8000,
    )

    confirm_calls = [
        call for call in recorded_rpcs[before_len:] if call["method"] == "task_mode.confirm_merge"
    ]
    assert len(confirm_calls) == 1, recorded_rpcs[before_len:]
    confirm_params = confirm_calls[0]["params"]
    assert confirm_params["mode"] == "auto"
    assert confirm_params["out_dir"] == str(out_dir)

    # 等待 merge.run 任务落盘收尾
    recent_jobs = svc.jobs.list()
    merge_jobs = [j for j in recent_jobs if j.get("type") == "merge.run"]
    if merge_jobs:
        _wait_job(svc, merge_jobs[0]["id"])

    # 提交后当前页会话内 #newtask-outdir 仍保留；切到其它页再切回新建任务页则清空
    assert page.locator("#newtask-outdir").input_value() == str(out_dir)

    page.evaluate("() => window.WB.router.go('library')")
    page.wait_for_timeout(150)
    page.evaluate("() => window.WB.router.go('newtask')")
    page.wait_for_selector("#newtask-outdir", timeout=8000)
    page.wait_for_function(
        "() => { const s = document.getElementById('newtask-mode-select'); return s && !s.disabled; }",
        timeout=5000,
    )
    assert page.locator("#newtask-outdir").input_value() == ""

    # 2) 切非合并模式确保卡片隐藏后，推送 task_mode.waiting_merge 立即呈现卡片与片段清单
    page.select_option("#newtask-mode-select", "transcribe_summary")
    page.wait_for_function("() => !document.getElementById('newtask-merge-confirm')", timeout=5000)

    pending_payload = {
        "id": "pm_realtime_1",
        "title": "实时等待合并",
        "mode": "auto",
        "out_dir": "",
        "segments": [
            {"path": str(seg_a), "title": seg_a.name},
            {"path": str(seg_b), "title": seg_b.name},
        ],
    }
    page.evaluate(
        "p => window.__wbEvent('task_mode.waiting_merge', {pending: p})",
        pending_payload,
    )
    page.wait_for_selector("#newtask-merge-confirm", timeout=5000)
    assert page.locator("#newtask-merge-card .nt-merge__row").count() == 2
    card_text = page.locator("#newtask-merge-card").inner_text()
    assert seg_a.name in card_text and seg_b.name in card_text
    _assert_clean_and_snap(page, errors, shot_dir, f"newtask-waiting-merge-{skin}.png", skin=skin)

    # 3) 设置页 → 字幕与翻译：验证「AI 批处理并发数」默认 3，改为 5 保存落 workbench.json
    page.evaluate("() => window.WB.router.go('settings', {section: 'subtitle'})")
    page.wait_for_selector(".settings__nav", timeout=10000)

    conc_field = page.locator(".field").filter(has_text="AI 批处理并发数").first
    assert conc_field.is_visible()
    conc_input = conc_field.locator("input")
    assert conc_input.input_value() == "3"

    conc_input.fill("5")
    save_btn = page.locator(".settings__bar").get_by_role("button", name="保存")
    assert save_btn.is_enabled()
    save_btn.click()
    page.wait_for_function(
        "() => { const bar = document.querySelector('.settings__bar'); "
        "return bar && bar.textContent.includes('没有改动'); }",
        timeout=8000,
    )

    ext_data = read_ext(cfg_path)
    assert ext_data["subtitle"]["concurrency"] == 5
    raw_yaml = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
    assert "subtitle" not in raw_yaml
    assert WorkbenchConfig.load(cfg_path).subtitle.concurrency == 5

    _assert_clean_and_snap(page, errors, shot_dir, f"settings-subtitle-conc-{skin}.png", skin=skin)
    assert errors == []
