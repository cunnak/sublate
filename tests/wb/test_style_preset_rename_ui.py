# -*- coding: utf-8 -*-
"""真浏览器：预设重命名 / 另存为必须**当场问名字**（bug: 预设无法重命名）。

## 这条守什么

原实现 `renamePreset()` 直接提交 `state.draft.name`。用户点「重命名」时不会先去
「基本」区块改那个输入框，于是提交的是原名 —— 后端保存成功、列表一字未变，
用户看到的是「点了重命名没反应」。`saveAsPreset()` 同族：另存出来的名字与当前
预设一模一样，看着像凭空多了一份副本。

## 判据的形状

不钉「弹窗长什么样」，只钉**用户能走通**：点重命名 → 出现输入框 → 改名字 → 确定
→ 列表里出现新名字、旧名字消失。名字没变时不许提交（否则又是一次「保存成功但没变」）。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

sync_api = pytest.importorskip(
    "playwright.sync_api",
    reason="没装 playwright，界面判据没跑（不是通过）",
)
from playwright.sync_api import Error as PlaywrightError  # noqa: E402
from playwright.sync_api import TimeoutError as PlaywrightTimeoutError  # noqa: E402

from test_settings_role_warning_ui import browser as browser  # noqa: E402,F401
from test_settings_role_warning_ui import web_base_url as web_base_url  # noqa: E402,F401

from video_workbench.app.service import WorkbenchService  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]

REAL_METHODS = frozenset(
    {
        "style.list",
        # style.get 必须走真后端：pickPreset 靠它把预设内容读进 draft。
        # 漏了它就会落到 mock，选中预设后 draft 还是 mock 那一份，
        # 名字不变、id 也对不上，于是「重命名」永远认不出当前是哪个预设。
        "style.get",
        "style.save",
        "style.delete",
        "style.effective.get",
        "style.effective.put",
        "style.effective.reset",
        "style.fonts",
    }
)

BRIDGE_JS = """
(spec) => {
  const real = new Set(spec.methods);
  const legacy = WB.rpc;
  WB.rpc = function (name, params, opts) {
    if (!real.has(name)) { return legacy.call(WB, name, params, opts); }
    return Promise.resolve(window.__wbRpc({method: name, params: params || {}})).then(res => {
      if (res && res.ok) { return res.data; }
      const err = (res && res.error) || {};
      const e = new Error(err.message || ("backend failed: " + name));
      if (err.code) { e.code = err.code; }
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
            "db_path": str(tmp_path / "p.db"),
            "key_path": str(tmp_path / "p.key"),
            "media_root": str(media_root),
            "cache_root": str(cache_root),
            "models_root": str(models_root),
            "ffmpeg_dir": str(ffmpeg_dir),
        },
    }
    target = tmp_path / "workbench.json"
    target.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return target


class _Service:
    def __init__(self, svc: WorkbenchService):
        self.svc = svc

    def dispatch(self, method: str, params=None) -> dict:
        return self.svc.dispatch(method, params or {})

    def call(self, method: str, params=None):
        env = self.dispatch(method, params)
        assert env.get("ok"), f"{method} 失败：{env.get('error')}"
        return env["data"]

    def close(self) -> None:
        self.svc.close()


@pytest.fixture()
def real_service(tmp_path):
    cfg = _temp_config(tmp_path)
    handle = _Service(WorkbenchService(config_path=str(cfg)))
    try:
        yield handle
    finally:
        handle.close()


def _open_styles(browser_ctx, web_base: str, service: _Service):
    page = browser_ctx.new_page(viewport={"width": 1440, "height": 960})
    errors: list[str] = []
    page.on("pageerror", lambda exc: errors.append(f"pageerror: {exc}"))

    def on_console(msg) -> None:
        if msg.type != "error":
            return
        text = msg.text or ""
        if "favicon" in text.lower():
            return
        errors.append(f"console: {text}")

    page.on("console", on_console)

    def _bridge(source, payload):
        method = (payload or {}).get("method") or ""
        try:
            return service.dispatch(method, (payload or {}).get("params") or {})
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "request_id": None, "error": {"message": str(exc)}}

    page.expose_binding("__wbRpc", _bridge)
    page.goto(f"{web_base}/index.html?mock=1", wait_until="load")
    page.wait_for_function("() => window.WB && window.WB.rpc && window.WB.router", timeout=15000)
    page.evaluate(BRIDGE_JS, {"methods": sorted(REAL_METHODS)})
    page.evaluate("() => window.WB.router.go('styles', {})")
    page.wait_for_selector("#styles-preview", timeout=15000)
    return page, errors


@pytest.fixture()
def styles_page(browser, web_base_url, real_service):
    try:
        page, errors = _open_styles(browser, web_base_url, real_service)
    except PlaywrightError as exc:
        if "chromium" not in str(exc).lower():
            raise
        pytest.skip(f"Chromium 起不来，界面判据没跑（不是通过）：{exc}")
    try:
        yield page, errors, real_service
    finally:
        page.close()


# ------------------------------------------------------------ 判据
def _preset_names(page) -> list[str]:
    return page.eval_on_selector_all(
        "#styles-preset-select option[data-preset-id]",
        "els => els.map(e => e.textContent.trim())",
    )


def _make_and_select(page, backend, name: str) -> str:
    """在后端建一个自建预设，再让页面选中它。返回预设 id。"""
    made = backend.call("style.save", {"name": name, "config": {"primary": {"size": 70}}})
    preset_id = made["style"]["id"]
    page.wait_for_selector("#styles-preset-select", timeout=15000)
    # 路由已经在 styles 上，再 go("styles") 不会重建页面（router 只在换页时 render），
    # 得直接调页面自己的 loadList 把新预设读进来。
    page.evaluate("() => window.WB.pages.styles._internals.loadList()")
    # 预设改成下拉选择：按 value 选中，change 会走 pickPreset（先 flush 再落 draft）
    page.wait_for_function(
        "(pid) => !!document.querySelector('#styles-preset-select option[data-preset-id=\"' + pid + '\"]')",
        arg=preset_id,
        timeout=15000,
    )
    page.select_option("#styles-preset-select", preset_id)
    page.wait_for_function(
        "(pid) => { var st = window.WB.pages.styles._internals.state;"
        " return !!(st.draft && st.draft.id === pid); }",
        arg=preset_id,
        timeout=15000,
    )
    return preset_id


def test_renaming_a_preset_asks_for_the_new_name_and_applies_it(styles_page):
    """点「重命名」必须当场要新名字；改名后列表里是新名字、旧名字没了。"""
    page, errors, backend = styles_page
    preset_id = _make_and_select(page, backend, "待改的名字")

    # 重命名收进了「更多」菜单：先展开菜单再点
    page.click("#styles-more-btn")
    page.click("#styles-rename")
    try:
        page.wait_for_selector("#modal-root input[data-field=prompt]", timeout=5000)
    except PlaywrightTimeoutError:
        raise AssertionError(
            "点「重命名」没有出现输入框 —— 用户没有地方输入新名字（这就是「预设无法重命名」）"
        ) from None

    field = page.locator("#modal-root input[data-field=prompt]")
    # 输入框预填当前名字，用户改一下就能提交
    assert field.input_value() == "待改的名字", field.input_value()
    field.fill("改好了")
    page.click("#modal-root .btn--primary")

    # 等后端真改掉
    got = None
    for _ in range(60):
        rows = backend.call("style.list")
        hit = [r for r in rows if r["id"] == preset_id]
        if hit and hit[0]["name"] == "改好了":
            got = hit[0]["name"]
            break
        page.wait_for_timeout(100)
    assert got == "改好了", f"后端名字没改成：{got}"
    page.wait_for_timeout(600)
    names = _preset_names(page)
    assert "改好了" in names, names
    assert "待改的名字" not in names, names
    assert errors == [], errors


def test_renaming_to_the_same_name_is_refused_in_the_dialog(styles_page):
    """名字没变时不许提交 —— 否则又是一次「保存成功但列表一字未变」。"""
    page, errors, backend = styles_page
    _make_and_select(page, backend, "原名")
    page.click("#styles-more-btn")
    page.click("#styles-rename")
    page.wait_for_selector("#modal-root input[data-field=prompt]", timeout=5000)
    # 不动名字直接点确定：弹窗必须还在，并给出一句为什么
    page.click("#modal-root .btn--primary")
    page.wait_for_timeout(300)
    assert page.locator("#modal-root input[data-field=prompt]").count() == 1, (
        "名字没变却关掉了弹窗 —— 用户会以为改成功了"
    )
    assert errors == [], errors


def test_new_style_button_creates_and_selects_the_preset(styles_page):
    """点「另存为新预设」建完后，下拉框必须自动指向新预设。

    旧版靠改「名字框」来重命名，内置预设还会把名字框禁用；现在改名收进
    「更多」菜单，新建走独立的「另存为新预设」按钮——建完不自动选中，
    用户会以为没建成。
    """
    page, errors, backend = styles_page
    before = {row["id"] for row in backend.call("style.list")}
    page.click("#styles-save-as")
    page.wait_for_selector("#modal-root input[data-field=prompt]", timeout=5000)
    page.fill("#modal-root input[data-field=prompt]", "另存出来的")
    page.click("#modal-root .btn--primary")
    page.wait_for_function(
        "() => { var sel = document.getElementById('styles-preset-select');"
        " if (!sel) return false;"
        " var hit = [...sel.options].filter(o => o.textContent.trim() === '另存出来的');"
        " if (hit.length !== 1) return false;"
        " var st = window.WB.pages.styles._internals.state;"
        " return !!(st.draft && st.draft.id === hit[0].value); }",
        timeout=15000,
    )
    rows = backend.call("style.list")
    made = [r for r in rows if r["id"] not in before and r["name"] == "另存出来的"]
    assert len(made) == 1, rows
    assert page.eval_on_selector("#styles-preset-select", "e => e.value") == made[0]["id"]
    assert errors == [], errors


def test_renaming_a_builtin_preset_offers_to_copy_it_first(styles_page):
    """点内置预设的重命名，必须当场问「复制一份再改」，而不是甩一行红字。"""
    page, errors, backend = styles_page
    page.select_option("#styles-preset-select", "default")
    page.wait_for_function(
        "() => { var st = window.WB.pages.styles._internals.state;"
        " return !!(st.draft && st.draft.id === 'default'); }",
        timeout=15000,
    )
    page.wait_for_timeout(500)
    page.click("#styles-more-btn")
    page.click("#styles-rename")
    # 先出现的是「内置预设不能改名」的确认框，而不是输入框
    page.wait_for_selector("#modal-root .modal__panel", timeout=5000)
    head = page.eval_on_selector("#modal-root .modal__head", "e => e.textContent")
    assert "内置" in head, head
    # 点「复制一份再改」→ 出现另存为的输入框
    page.click("#modal-root .btn--primary")
    page.wait_for_selector("#modal-root input[data-field=prompt]", timeout=5000)
    assert errors == [], errors
