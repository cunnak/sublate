"""Wave 3B · 字幕 AI v2 真后端界面验收（设置页 S1–S5 / 字幕页 T1–T5）。

这份文件只做一件事：在真 Chromium 里点真实产品界面，桥接到进程内真
WorkbenchService，把 v0.4.0 的字幕 AI v2 链路按用户能摸到的路径走一遍。

接缝：页面仍用 ?mock=1 起首屏，随后把本文件关心的 RPC 换成 window.__wbRpc
→ WorkbenchService.dispatch 的真信封；LLM 用桩；配置落 Temp 副本。
每个用例按 SKINS 跑两遍并断言 0 条 console/pageerror。
"""

from __future__ import annotations

import copy
import dataclasses
import json
import re
import threading
import time
from pathlib import Path

import pytest

pytest.importorskip(
    "playwright.sync_api",
    reason="没装 playwright，字幕 AI v2 界面验收没跑（不是通过）。",
)
from playwright.sync_api import Error as PlaywrightError  # noqa: E402,F401
from playwright.sync_api import TimeoutError as PlaywrightTimeoutError  # noqa: E402,F401
from test_settings_role_warning_ui import apply_skin as apply_skin  # noqa: E402,F401
from test_settings_role_warning_ui import browser as browser  # noqa: E402,F401
from test_settings_role_warning_ui import web_base_url as web_base_url  # noqa: E402,F401

from video_workbench.app.service import WorkbenchService  # noqa: E402
from video_workbench.config import LlmProviderConfig, WorkbenchConfig  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
WEB_DIR = ROOT / "video_workbench" / "web"
SKINS = ("ark", "exhibition")


def _temp_config(tmp_path: Path) -> tuple[Path, Path]:
    """复制仓库 config.yaml 到 Temp，改 db/key；返回 (yaml, sidecar)。"""
    src = ROOT / "config.yaml"
    text = src.read_text(encoding="utf-8")
    lines: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("db_path:"):
            lines.append('  db_path: "%s"' % (tmp_path / "wb-subai.db").as_posix())
        elif stripped.startswith("key_path:"):
            lines.append('  key_path: "%s"' % (tmp_path / "wb-subai.key").as_posix())
        else:
            lines.append(line)
    yaml_path = tmp_path / "config.yaml"
    yaml_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    base = WorkbenchConfig()
    base.storage.media_root = str(tmp_path / "media")
    base.storage.cache_root = str(tmp_path / "cache")
    base.storage.models_root = str(tmp_path / "models")
    base.storage.ffmpeg_dir = str(tmp_path / "bin")
    base.storage.export_dir = ""
    base.llm.providers = [
        LlmProviderConfig(
            id="deepseek",
            name="DeepSeek",
            protocol="openai",
            base_url="http://127.0.0.1:3425/v1",
            api_key="magpie",
            models=["deepseek-chat"],
            profile="cloud_standard",
        )
    ]
    base.llm.active_provider = "deepseek"
    base.llm.base_url = "http://127.0.0.1:3425/v1"
    base.llm.api_key = "magpie"
    base.llm.model = "deepseek-chat"
    sidecar = tmp_path / "workbench.json"
    sidecar.write_text(
        json.dumps(dataclasses.asdict(base), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return yaml_path, sidecar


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

REAL_METHODS = frozenset(
    {
        "app.settings.get",
        "app.settings.put",
        "llm.test",
        "summary.roles",
        "glossary.get",
        "library.list",
        "library.get",
        "subtitle.get",
        "subtitle.save",
        "subtitle.op",
        "subtitle.split",
        "subtitle.split.apply",
        "subtitle.split.dismiss",
        "subtitle.optimize",
        "subtitle.optimize.apply",
        "subtitle.optimize.dismiss",
        "subtitle.translate",
        "subtitle.translation",
        "subtitle.translation.apply",
        "subtitle.export",
        "subtitle.cache.stats",
        "subtitle.cache.clear",
        "job.get",
    }
)


class _StubClient:
    """不联网的 ChatClient 替身：按系统提示词识别任务并返回合法结果。"""

    configured = True
    model = "stub-subtitle-model"
    provider_name = "stub"
    base_url = "http://stub.invalid/v1"
    thinking_protocol = "enable_thinking"
    reasoning_tokens = 0
    thinking_fallback = False

    def __init__(self) -> None:
        self.calls: list[dict[str, str]] = []
        self._lock = threading.Lock()
        self._prompt = 0
        self._completion = 0

    def require(self) -> None:
        return None

    def usage_summary(self) -> dict:
        with self._lock:
            return {
                "prompt_tokens": self._prompt,
                "completion_tokens": self._completion,
                "total_tokens": self._prompt + self._completion,
                "reasoning_tokens": 0,
            }

    @staticmethod
    def _system(messages) -> str:
        for item in messages or []:
            if str(item.get("role")) == "system":
                return str(item.get("content") or "")
        return ""

    @staticmethod
    def _user(messages) -> str:
        return "\n".join(
            str(item.get("content") or "")
            for item in (messages or [])
            if item.get("role") == "user"
        )

    @staticmethod
    def _break_chunks(text: str, size: int = 20) -> str:
        out: list[str] = []
        count = 0
        for ch in text:
            out.append(ch)
            if "\u4e00" <= ch <= "\u9fff":
                count += 1
                if count >= size:
                    out.append("<br>")
                    count = 0
        value = "".join(out)
        value = re.sub(r"(?:<br>)+$", "", value)
        return value

    def chat(self, messages, **kwargs) -> str:
        system = self._system(messages)
        user = self._user(messages)
        task = "unknown"
        with self._lock:
            self._prompt += max(1, len(user) // 4)
            self._completion += 20
        if "连接测试" in system:
            task = "probe"
            reply = "OK"
        elif "字幕断句器" in system:
            task = "split"
            marker = "## 待处理文本"
            text = user.split(marker, 1)[1] if marker in user else user
            text = text.strip().lstrip("：:").strip()
            reply = self._break_chunks(text)
        elif "待处理字幕" in user and "你只输出 JSON 数组" in system:
            task = "optimize"
            pairs = re.findall(r'"(s\d+)"\s*:\s*"([^"]*)"', user)
            reply = json.dumps(
                [{"id": sid, "text": "优化·" + text} for sid, text in pairs],
                ensure_ascii=False,
            )
        elif "待译（每行格式" in user and "你只输出 JSON 数组" in system:
            task = "translate"
            pairs = []
            section = user.split("待译（每行格式", 1)[-1]
            section = section.split("下文（参考，勿译）：", 1)[0]
            for line in section.splitlines():
                parts = line.strip().split("\t")
                if len(parts) >= 3 and re.fullmatch(r"s\d+", parts[0]):
                    pairs.append((parts[0], parts[2]))
            if not pairs:
                pairs = re.findall(r'"(s\d+)"\s*:\s*"([^"]*)"', user)
            reply = json.dumps(
                [{"id": sid, "translated_text": "译:" + text} for sid, text in pairs],
                ensure_ascii=False,
            )
        elif "前置分析员" in system or "本地化流程" in system:
            task = "context"
            reply = json.dumps(
                {"domain": "测试视频", "tone": "口语", "terms": []}, ensure_ascii=False
            )
        else:
            raise AssertionError(f"桩不认识这个系统提示词：{system[:80]!r}")
        with self._lock:
            self.calls.append({"task": task, "system": system[:80], "user": user[:120]})
        return reply


class _World:
    """真 service 的薄壳：记录页面发来的方法/参数，再交给真 dispatch。"""

    def __init__(self, tmp_path: Path, stub: _StubClient | None = None) -> None:
        yaml_path, _sidecar = _temp_config(tmp_path)
        self.tmp_path = tmp_path
        self.svc = WorkbenchService(config_path=str(yaml_path))
        self.stub = stub or _StubClient()
        self.calls: list[tuple[str, dict]] = []
        self.split_jobs: list[str] = []
        self.optimize_jobs: list[str] = []
        self.translate_jobs: list[str] = []
        self.export_calls: list[dict] = []
        self.split_calls: list[dict] = []
        self.translate_calls: list[dict] = []
        self.optimize_calls: list[dict] = []
        self.fail_job_get_for: set[str] = set()

    def dispatch(self, method: str, params=None) -> dict:
        params = params or {}
        self.calls.append((method, copy.deepcopy(params)))
        if method == "job.get" and str(params.get("id") or "") in self.fail_job_get_for:
            return {
                "ok": False,
                "request_id": None,
                "error": {"message": "forced job.get failure"},
            }
        if method == "subtitle.split":
            self.split_calls.append(copy.deepcopy(params))
        elif method == "subtitle.optimize":
            self.optimize_calls.append(copy.deepcopy(params))
        elif method == "subtitle.translate":
            self.translate_calls.append(copy.deepcopy(params))
        elif method == "subtitle.export":
            self.export_calls.append(copy.deepcopy(params))
        envelope = self.svc.dispatch(method, params)
        if envelope.get("ok"):
            data = envelope.get("data") or {}
            job = data.get("job") if isinstance(data, dict) else None
            if method == "subtitle.split" and job:
                self.split_jobs.append(str(job.get("id") or ""))
            elif method == "subtitle.optimize" and job:
                self.optimize_jobs.append(str(job.get("id") or ""))
            elif method == "subtitle.translate" and job:
                self.translate_jobs.append(str(job.get("id") or ""))
        return envelope

    def call(self, method: str, params=None):
        envelope = self.dispatch(method, params)
        if not envelope.get("ok"):
            raise AssertionError(f"{method} 失败：{envelope.get('error')}")
        return envelope["data"]

    def close(self) -> None:
        self.svc.close()


SEGMENTS = [
    {
        "id": "s1",
        "start_ms": 0,
        "end_ms": 4000,
        "text": "这是第一段用来测试智能断句功能的字幕内容它需要足够长才能被切成两段以上并且保持原文一个字都不改变最后再补一个句号。",
        "words": [],
    },
    {
        "id": "s2",
        "start_ms": 4000,
        "end_ms": 8000,
        "text": "这是第二段用来测试智能断句功能的字幕内容它同样需要足够长才能被切成两段以上并且保持原文一个字都不改变最后再补一个句号。",
        "words": [],
    },
    {
        "id": "s3",
        "start_ms": 8000,
        "end_ms": 12000,
        "text": "这是第三段用来测试智能断句功能的字幕内容它也需要足够长才能被切成两段以上并且保持原文一个字都不改变最后再补一个句号。",
        "words": [],
    },
    {
        "id": "s4",
        "start_ms": 12000,
        "end_ms": 16000,
        "text": "这是第四段用来测试智能断句功能的字幕内容它仍然需要足够长才能被切成两段以上并且保持原文一个字都不改变最后再补一个句号。",
        "words": [],
    },
]


@pytest.fixture()
def world(tmp_path, monkeypatch):
    stub = _StubClient()

    def fake_client(self, task: str = "subtitle"):
        return stub

    def fake_client_for(
        self,
        provider: str = "",
        base_url: str = "",
        api_key: str = "",
        task: str = "",
        model: str = "",
    ):
        return stub

    monkeypatch.setattr(WorkbenchService, "_llm_client", fake_client)
    monkeypatch.setattr(WorkbenchService, "_llm_client_for", fake_client_for)

    w = _World(tmp_path, stub)
    w.root = tmp_path / "proj-a"
    w.root.mkdir()
    (w.root / "transcript.json").write_text("{}", encoding="utf-8")
    w.svc.repo.project_create(
        id="proj-a",
        title="字幕 AI v2 验收项目",
        up_name="tester",
        root_dir=str(w.root),
        stage="new",
    )
    w.call("subtitle.save", {"project_id": "proj-a", "segments": SEGMENTS})
    try:
        yield w
    finally:
        w.close()


def _base(web_base_url: str) -> str:
    return web_base_url.split("#")[0]


def open_real_page(
    browser, web_base_url: str, world: _World, route: str, params=None, skin: str = "ark"
):
    page = browser.new_page(viewport={"width": 1440, "height": 960})
    errors: list[str] = []

    def on_console(message) -> None:
        if message.type != "error":
            return
        text = message.text or ""
        if "favicon" in text.lower():
            return
        errors.append(f"[console] {text}")

    page.on("console", on_console)
    page.on("pageerror", lambda exc: errors.append(f"[pageerror] {exc}"))

    def bridge(source, payload):
        method = payload.get("method") or ""
        try:
            return world.dispatch(method, payload.get("params") or {})
        except Exception as exc:  # noqa: BLE001 - 桥不能把页面拖死
            return {
                "ok": False,
                "request_id": None,
                "error": {"message": f"{type(exc).__name__}: {exc}"},
            }

    page.expose_binding("__wbRpc", bridge)
    page.goto(f"{_base(web_base_url)}?mock=1", wait_until="load")
    page.wait_for_function("() => window.WB && window.WB.rpc && window.WB.router", timeout=15000)
    page.evaluate(BRIDGE_JS, {"methods": sorted(REAL_METHODS)})
    apply_skin(page, skin)
    page.evaluate(
        "(p) => window.WB.router.go(p.route, p.params || {})",
        {"route": route, "params": params or {}},
    )
    return page, errors


def _settings_page(browser, web_base_url, world, skin, section="llm"):
    page, errors = open_real_page(
        browser, web_base_url, world, "settings", {"section": section}, skin
    )
    page.wait_for_selector("label.field__label", timeout=15000)
    return page, errors


def _subs_page(browser, web_base_url, world, skin):
    page, errors = open_real_page(
        browser, web_base_url, world, "subtitles", {"project": "proj-a"}, skin
    )
    page.wait_for_selector("#sub-project-select", timeout=15000)
    page.wait_for_function(
        "() => document.querySelector('#sub-project-select') && document.querySelector('#sub-project-select').value === 'proj-a'",
        timeout=10000,
    )
    return page, errors


def _field(scope, label: str):
    return scope.locator(".field").filter(has_text=label).first


def _save(page) -> None:
    page.locator(".settings__bar .btn--primary").click()
    page.wait_for_function(
        "() => (document.querySelector('.settings__bar .muted') || {}).textContent === '没有改动'",
        timeout=10000,
    )


def _wait_job(world, job_id: str, timeout: float = 15.0) -> dict:
    deadline = time.time() + timeout
    last = {}
    while time.time() < deadline:
        last = world.svc.repo.job_get(job_id) or {}
        if str(last.get("status") or "") in ("succeeded", "failed", "canceled"):
            return last
        time.sleep(0.05)
    raise AssertionError(f"任务 {job_id} 没在 {timeout}s 内结束，最后状态：{last}")


def _assert_clean(errors, page) -> None:
    assert not errors, (
        "页面出现 console/pageerror：\n" + "\n".join(errors[:12]) + f"\n当前 URL={page.url}"
    )


@pytest.mark.parametrize("skin", SKINS)
def test_s1_profile_switch_does_not_repaint_and_advanced_values_persist(
    browser, web_base_url, world, skin
):
    page, errors = _settings_page(browser, web_base_url, world, skin, "llm")
    try:
        card = page.locator(".provider-card").first
        profile = _field(card, "运行时档位").locator("select")
        profile.evaluate("el => { el.dataset.probe = 'keep'; }")
        profile.select_option("local")
        assert profile.get_attribute("data-probe") == "keep", "切档位把整张卡重绘了"
        assert (
            card.locator(".field__help")
            .filter(
                has_text="本地档默认并发 1 / 优化 15 / 翻译 8，默认占用本机 GPU（local_gpu=true）"
            )
            .is_visible()
        )
        assert (
            card.locator(".field__help")
            .filter(has_text="本地档允许留空密钥；留空时只按地址与模型判断可用")
            .is_visible()
        )

        details = card.locator("details.adv").first
        details.locator("summary").click()
        assert details.get_attribute("open") is not None
        _field(details, "并发数").locator("input[type=number]").fill("1")
        _field(details, "优化批量条数").locator("input[type=number]").fill("15")
        _field(details, "翻译批量条数").locator("input[type=number]").fill("8")
        _field(details, "要求 JSON 输出").locator("button.switch").click()
        _field(details, "本地跑用 GPU").locator(".seg__item").filter(has_text="是").click()
        _save(page)

        data = world.call("app.settings.get", {})
        provider = data["llm"]["providers"][0]
        assert provider["profile"] == "local"
        assert provider["concurrency"] == 1
        assert provider["optimize_batch_size"] == 15
        assert provider["translate_batch_size"] == 8
        assert provider["json_mode"] is True
        assert provider["local_gpu"] is True

        page.close()
        page, errors2 = _settings_page(browser, web_base_url, world, skin, "llm")
        errors.extend(errors2)
        card = page.locator(".provider-card").first
        assert _field(card, "运行时档位").locator("select").input_value() == "local"
    finally:
        _assert_clean(errors, page)
        page.close()


@pytest.mark.parametrize("skin", SKINS)
def test_s2_task_model_for_split_persists(browser, web_base_url, world, skin):
    page, errors = _settings_page(browser, web_base_url, world, skin, "llm")
    try:
        group = page.locator("details.adv").filter(has_text="上下文与长素材").first
        group.locator("summary").click()
        row = group.locator(".taskmap__row").filter(has_text="智能断句（留空跟随字幕优化）")
        assert row.count() == 1, "任务模型里没有智能断句这一行"
        row.locator("select").select_option("deepseek/deepseek-chat")
        _save(page)
        data = world.call("app.settings.get", {})
        assert data["llm"]["tasks"]["split"] == "deepseek/deepseek-chat"
    finally:
        _assert_clean(errors, page)
        page.close()


@pytest.mark.parametrize("skin", SKINS)
def test_s3_thinking_warning_is_rendered_as_text(browser, web_base_url, world, skin):
    page, errors = _settings_page(browser, web_base_url, world, skin, "llm")
    try:
        world.stub.thinking_protocol = "reasoning_budget"
        world.stub.reasoning_tokens = 412
        card = page.locator(".provider-card").first
        card.locator("button").filter(has_text="测试连接").click()
        help_node = card.locator(".field__help").filter(
            has_text="已按 thinking_protocol=reasoning_budget 要求关闭思考"
        )
        help_node.wait_for(state="visible", timeout=10000)
        text = help_node.inner_text()
        assert "412" in text
        assert "[object Object]" not in text
    finally:
        _assert_clean(errors, page)
        page.close()


@pytest.mark.parametrize("skin", SKINS)
def test_s4_split_allow_no_words_switch_saves(browser, web_base_url, world, skin):
    page, errors = _settings_page(browser, web_base_url, world, skin, "subtitle")
    try:
        row = _field(page.locator(".settings__form"), "无词级时间戳时")
        switch = row.locator("button.switch")
        assert switch.get_attribute("aria-checked") == "false"
        switch.click()
        assert switch.get_attribute("aria-checked") == "true"
        _save(page)
        data = world.call("app.settings.get", {})
        assert data["subtitle"]["split_allow_no_words"] is True
    finally:
        _assert_clean(errors, page)
        page.close()


@pytest.mark.parametrize("skin", SKINS)
def test_s4b_split_default_follows_the_saved_switch(browser, web_base_url, world, skin):
    """开关保存后，工具栏的「智能断句」不再显式传 false，由服务端按配置取默认。"""
    world.svc.cfg.subtitle.split_allow_no_words = True
    page, errors = _subs_page(browser, web_base_url, world, skin)
    try:
        _toolbar(page, "智能断句").click()
        _wait_until(lambda: len(world.split_calls) >= 1, message="断句请求")
        assert "allow_no_words" not in world.split_calls[-1]
        job_id = _wait_until(lambda: world.split_jobs[-1] if world.split_jobs else None)
        job = _wait_job(world, job_id)
        assert job["result"]["estimated_timestamps"] is True, job
    finally:
        _assert_clean(errors, page)
        page.close()


@pytest.mark.parametrize("skin", SKINS)
def test_s5_cache_stats_and_clear_are_real(browser, web_base_url, world, skin):
    world.svc.subtitle_cache.set("split", "a" * 64, {"lines": ["缓存样例"]}, model="stub")
    page, errors = _settings_page(browser, web_base_url, world, skin, "subtitle")
    try:
        row = page.locator(".settings__row").filter(has_text="翻译 / 优化缓存").first
        row.locator(".muted").filter(has_text="个文件").wait_for(state="visible", timeout=10000)
        stats = world.call("subtitle.cache.stats", {})
        root = Path(stats["root"]).resolve()
        assert root.is_relative_to(world.tmp_path.resolve()), f"缓存目录跑到 Temp 外：{root}"
        assert root.name == "subtitle-ai", f"缓存根目录不是 subtitle-ai：{root}"
        assert stats["files"] >= 1
        assert isinstance(stats["bytes"], int) and stats["bytes"] >= 0
        assert isinstance(stats["expired"], int) and stats["expired"] >= 0

        row.locator("button").filter(has_text="清空缓存").click()
        dialog = page.get_by_role("dialog")
        dialog.wait_for(state="visible", timeout=5000)
        assert "清空翻译 / 优化缓存？" in dialog.inner_text()
        dialog.get_by_role("button", name="清空", exact=True).click()
        page.wait_for_function(
            """() => {
              const row = Array.from(document.querySelectorAll('.settings__row')).find(el => el.textContent.includes('翻译 / 优化缓存'));
              return row && row.textContent.includes('0 个文件');
            }""",
            timeout=10000,
        )
        assert world.call("subtitle.cache.stats", {})["files"] == 0
    finally:
        _assert_clean(errors, page)
        page.close()


# ---------------------------------------------------------------- 字幕页工具


def _wait_until(predicate, timeout: float = 15.0, message: str = "条件"):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = predicate()
        if last:
            return last
        time.sleep(0.05)
    raise AssertionError(f"{message} 没在 {timeout}s 内满足，最后值：{last!r}")


def _toolbar(page, text: str):
    return page.locator(".sub-toolbar button").filter(has_text=text).first


def _split_btn(page, text: str):
    return page.locator("#sub-split button").filter(has_text=text).first


def _subs_data(world) -> dict:
    return world.call("subtitle.get", {"project_id": "proj-a"})


def _wait_split_summary(page, timeout: float = 15000) -> None:
    page.wait_for_function(
        "() => { const n = document.querySelector('#sub-split-note'); return !!(n && n.textContent.includes('→')); }",
        timeout=timeout,
    )


# ---------------------------------------------------------------- T1 断句全链路


@pytest.mark.parametrize("skin", SKINS)
def test_t1_split_skip_estimate_apply_refresh_stale_dismiss(browser, web_base_url, world, skin):
    page, errors = _subs_page(browser, web_base_url, world, skin)
    try:
        # 1) 没有词级时间戳：服务端拒绝硬切，界面必须解释原因并给出主动估算的出口。
        _toolbar(page, "智能断句").click()
        page.locator("#sub-split .callout--warn").filter(has_text="没有词级时间戳").wait_for(
            state="visible", timeout=10000
        )
        assert "allow_no_words" not in world.split_calls[-1]
        assert "没有改动任何字幕" in page.locator("#sub-split").inner_text()

        # 2) 点「按字数估算」：真的重发一次 allow_no_words="estimate" 的任务。
        _split_btn(page, "本次按字数估算切分并重跑").click()
        _wait_until(lambda: len(world.split_calls) >= 2, message="第二次断句请求")
        assert world.split_calls[-1]["allow_no_words"] == "estimate"
        job_id = _wait_until(lambda: world.split_jobs[-1] if world.split_jobs else None)
        settled = _wait_job(world, job_id)
        assert settled["status"] == "succeeded", settled
        assert settled["result"]["estimated_timestamps"] is True
        _wait_split_summary(page)
        assert "按字数估算的时间戳" in page.locator("#sub-split").inner_text()

        # 3) 刷新后服务端 pending_split 要能恢复统计，且明确说样例不重放。
        page.close()
        page, errors2 = _subs_page(browser, web_base_url, world, skin)
        errors.extend(errors2)
        _wait_split_summary(page)
        restored = page.locator("#sub-split").inner_text()
        assert "刷新后恢复的待应用结果" in restored
        before = _subs_data(world)
        before_count = len(before["segments"])

        # 4) 应用落库，并在项目根留下可回滚快照。
        _split_btn(page, "应用").click()
        after = _wait_until(
            lambda: (lambda d: d if len(d["segments"]) > before_count else None)(_subs_data(world)),
            message="断句应用后的分段数",
        )
        assert len(after["segments"]) > before_count
        assert (world.root / "transcript.prev.json").is_file()

        # 5) 再跑一次，改字幕制造 stale，刷新后应警告，放弃后 pending 清空且分段不动。
        _toolbar(page, "智能断句").click()
        _wait_split_summary(page)
        second_job = _wait_until(
            lambda: world.split_jobs[-1] if len(world.split_jobs) >= 2 else None
        )
        _wait_job(world, second_job)
        current = _subs_data(world)["segments"]
        extra = {
            "id": "s-extra",
            "start_ms": 16000,
            "end_ms": 17000,
            "text": "额外插入的一段用于制造待应用结果过期",
            "words": [],
        }
        world.call("subtitle.save", {"project_id": "proj-a", "segments": current + [extra]})
        page.close()
        page, errors2 = _subs_page(browser, web_base_url, world, skin)
        errors.extend(errors2)
        page.locator("#sub-split .callout--warn").filter(
            has_text="这份结果对应的字幕已被改动"
        ).wait_for(state="visible", timeout=10000)
        _split_btn(page, "放弃").click()
        _wait_until(
            lambda: _subs_data(world)["pending_split"] is None, message="放弃后的 pending_split"
        )
        assert len(_subs_data(world)["segments"]) == len(current) + 1
    finally:
        _assert_clean(errors, page)
        page.close()


# ---------------------------------------------------------------- T2 反思精译开关


@pytest.mark.parametrize("skin", SKINS)
def test_t2_translate_reflect_checkbox_sends_reflect_mode(browser, web_base_url, world, skin):
    page, errors = _subs_page(browser, web_base_url, world, skin)
    try:
        _toolbar(page, "AI 翻译").click()
        page.wait_for_selector("#tr-target", timeout=10000)
        reflect = page.locator("#sub-trans-reflect")
        assert reflect.is_checked() is False
        reflect.check()
        page.locator("#sub-trans button").filter(has_text="开始翻译").click()
        _wait_until(lambda: len(world.translate_calls) >= 1, message="翻译请求")
        params = world.translate_calls[-1]
        assert params["mode"] == "reflect", params
        assert params["target"] == "auto"
        job_id = _wait_until(lambda: world.translate_jobs[-1] if world.translate_jobs else None)
        job = _wait_job(world, job_id)
        assert job["status"] == "succeeded", json.dumps(job, ensure_ascii=False, default=str)
    finally:
        _assert_clean(errors, page)
        page.close()


# ---------------------------------------------------------------- T3 补充术语/背景


@pytest.mark.parametrize("skin", SKINS)
def test_t3_extra_context_reaches_translate_and_optimize(browser, web_base_url, world, skin):
    page, errors = _subs_page(browser, web_base_url, world, skin)
    try:
        # 翻译面板的补充背景
        _toolbar(page, "AI 翻译").click()
        page.wait_for_selector("#tr-target", timeout=10000)
        trans_details = page.locator("#sub-trans .sub-opt__details").first
        trans_details.locator("summary").click()
        page.locator("#sub-trans-extra").fill("术语：A/B 测试，主色叫品牌蓝")
        page.locator("#sub-trans button").filter(has_text="开始翻译").click()
        _wait_until(lambda: len(world.translate_calls) >= 1, message="翻译请求")
        assert world.translate_calls[-1]["extra_context"] == "术语：A/B 测试，主色叫品牌蓝"
        trans_job = _wait_until(lambda: world.translate_jobs[-1] if world.translate_jobs else None)
        assert _wait_job(world, trans_job)["status"] == "succeeded"

        # 优化面板的补充背景：先跑一轮，收起明细后填写，再点重新优化。
        _toolbar(page, "AI 优化").click()
        _wait_until(lambda: len(world.optimize_jobs) >= 1, message="优化请求")
        opt_job = world.optimize_jobs[-1]
        assert _wait_job(world, opt_job)["status"] == "succeeded"
        page.wait_for_selector("#sub-opt-note", timeout=10000)
        page.wait_for_function(
            "() => { const n = document.querySelector('#sub-opt-note'); return !!(n && n.textContent.includes('段')); }",
            timeout=10000,
        )
        if page.locator("#sub-opt-collapse").count():
            page.locator("#sub-opt-collapse").click()
        opt_extra = page.locator("#sub-opt-extra")
        opt_extra.wait_for(state="attached", timeout=10000)
        opt_extra.locator("xpath=preceding-sibling::summary[1]").click()
        opt_extra.fill("优化背景：这是产品宣传片，术语按品牌口径")
        page.locator("#sub-opt-rerun").click()
        _wait_until(lambda: len(world.optimize_calls) >= 2, message="重新优化请求")
        assert (
            world.optimize_calls[-1]["extra_context"] == "优化背景：这是产品宣传片，术语按品牌口径"
        )
        second_opt = _wait_until(
            lambda: world.optimize_jobs[-1] if len(world.optimize_jobs) >= 2 else None
        )
        assert _wait_job(world, second_opt)["status"] == "succeeded"
    finally:
        _assert_clean(errors, page)
        page.close()


# ---------------------------------------------------------------- T4 仅重跑失败批


@pytest.mark.parametrize("skin", SKINS)
def test_t4_retry_failed_batches_reuses_previous_job_id(browser, web_base_url, world, skin):
    job_id = "job-opt-failed-seed"
    world.svc.repo.job_create(job_id, "subtitle.optimize", "proj-a", {"project_id": "proj-a"})
    world.svc.repo.job_update(
        job_id,
        status="succeeded",
        result={
            "model": "stub-subtitle-model",
            "changes": [
                {"id": "s1", "before": "", "after": "补上标点。", "kind": "replace", "start_ms": 0}
            ],
            "failed": [{"ids": ["s2"], "code": "LLM_ERROR", "message": "模拟批次失败"}],
        },
        finished_at="2026-01-01T00:00:00+00:00",
    )
    page, errors = _subs_page(browser, web_base_url, world, skin)
    try:
        retry = page.locator("#sub-opt-retry-failed")
        retry.wait_for(state="visible", timeout=10000)
        assert "仅重跑失败批" in retry.inner_text()
        retry.click()
        _wait_until(lambda: len(world.optimize_calls) >= 1, message="重跑失败批请求")
        assert world.optimize_calls[-1]["retry_job_id"] == job_id
        new_job = _wait_until(lambda: world.optimize_jobs[-1] if world.optimize_jobs else None)
        assert _wait_job(world, new_job)["status"] == "succeeded"

        # 重试 job 的 changes 只有 s2；前端必须从 merged_into 指回的原任务取回 s1+s2，
        # 否则预览和「全部应用」都会丢掉上一轮已经成功的改动。
        page.wait_for_function(
            "() => { const n = document.querySelector('#sub-opt-note'); return !!(n && n.textContent.includes('2 段有改动')); }",
            timeout=15000,
        )
        page.locator("#sub-opt button").filter(has_text="应用所选").click()
        apply_call = _wait_until(
            lambda: next((p for m, p in world.calls if m == "subtitle.optimize.apply"), None),
            message="应用优化请求",
        )
        assert [c["id"] for c in apply_call["changes"]] == ["s1", "s2"], apply_call
        assert apply_call.get("job_id") == job_id, (
            "应用必须落在原任务上，否则刷新后 pending 还会从原任务回来：" + repr(apply_call)
        )
    finally:
        _assert_clean(errors, page)
        page.close()


@pytest.mark.parametrize("skin", SKINS)
def test_t4b_retry_dismiss_marks_original_job(browser, web_base_url, world, skin):
    """重试后点忽略必须落到原任务；否则刷新时 pending_optimize 会从原任务复活。"""
    job_id = "job-opt-failed-dismiss"
    world.svc.repo.job_create(job_id, "subtitle.optimize", "proj-a", {"project_id": "proj-a"})
    world.svc.repo.job_update(
        job_id,
        status="succeeded",
        result={
            "model": "stub-subtitle-model",
            "changes": [
                {"id": "s1", "before": "", "after": "补上标点。", "kind": "replace", "start_ms": 0}
            ],
            "failed": [{"ids": ["s2"], "code": "LLM_ERROR", "message": "模拟批次失败"}],
        },
        finished_at="2026-01-01T00:00:00+00:00",
    )
    page, errors = _subs_page(browser, web_base_url, world, skin)
    try:
        assert world.call("subtitle.get", {"project_id": "proj-a"}).get("pending_optimize"), (
            "种子任务没形成 pending"
        )
        page.locator("#sub-opt-retry-failed").click()
        _wait_until(lambda: len(world.optimize_calls) >= 1, message="重跑失败批请求")
        new_job = _wait_until(lambda: world.optimize_jobs[-1] if world.optimize_jobs else None)
        assert _wait_job(world, new_job)["status"] == "succeeded"
        page.wait_for_function(
            "() => { const n = document.querySelector('#sub-opt-note'); return !!(n && n.textContent.includes('2 段有改动')); }",
            timeout=15000,
        )
        page.locator("#sub-opt button").filter(has_text="忽略").click()
        dismiss_call = _wait_until(
            lambda: next((p for m, p in world.calls if m == "subtitle.optimize.dismiss"), None),
            message="忽略优化请求",
        )
        assert dismiss_call.get("job_id") == job_id, "忽略必须落在原任务上：" + repr(dismiss_call)
        assert not world.call("subtitle.get", {"project_id": "proj-a"}).get("pending_optimize"), (
            "忽略后原任务的 pending_optimize 仍存在"
        )
    finally:
        _assert_clean(errors, page)
        page.close()


@pytest.mark.parametrize("skin", SKINS)
def test_t4c_retry_merged_read_failure_does_not_present_partial_draft(
    browser, web_base_url, world, skin
):
    """原任务 job.get 失败时，重试子任务的半份草稿不能进入预览/应用路径。"""
    job_id = "job-opt-failed-readback"
    world.svc.repo.job_create(job_id, "subtitle.optimize", "proj-a", {"project_id": "proj-a"})
    world.svc.repo.job_update(
        job_id,
        status="succeeded",
        result={
            "model": "stub-subtitle-model",
            "changes": [
                {"id": "s1", "before": "", "after": "补上标点。", "kind": "replace", "start_ms": 0}
            ],
            "failed": [{"ids": ["s2"], "code": "LLM_ERROR", "message": "模拟批次失败"}],
        },
        finished_at="2026-01-01T00:00:00+00:00",
    )
    page, errors = _subs_page(browser, web_base_url, world, skin)
    try:
        assert world.call("subtitle.get", {"project_id": "proj-a"}).get("pending_optimize"), (
            "种子任务没形成 pending"
        )
        world.fail_job_get_for.add(job_id)
        page.locator("#sub-opt-retry-failed").click()
        _wait_until(lambda: len(world.optimize_calls) >= 1, message="重跑失败批请求")
        new_job = _wait_until(lambda: world.optimize_jobs[-1] if world.optimize_jobs else None)
        assert _wait_job(world, new_job)["status"] == "succeeded"
        # 原任务读失败后，面板应收起，且不能把重试子任务当完整草稿交给 apply / dismiss。
        page.wait_for_function(
            "() => { const h = document.querySelector('#sub-opt'); return !h || h.hidden; }",
            timeout=15000,
        )
        assert not [p for m, p in world.calls if m == "subtitle.optimize.apply"]
        assert not [p for m, p in world.calls if m == "subtitle.optimize.dismiss"]
    finally:
        _assert_clean(errors, page)
        page.close()


# ---------------------------------------------------------------- T5 导出参数


@pytest.mark.parametrize("skin", SKINS)
def test_t5_export_strip_punctuation_reaches_backend(browser, web_base_url, world, skin):
    page, errors = _subs_page(browser, web_base_url, world, skin)
    try:
        _toolbar(page, "导出").click()
        page.wait_for_selector("#exp-start", timeout=10000)
        strip = page.locator("#exp-strip-punct")
        assert strip.is_checked() is False
        strip.check()
        page.locator("#exp-start").click()
        _wait_until(lambda: len(world.export_calls) >= 1, message="导出请求")
        params = world.export_calls[-1]
        assert params["strip_punctuation"] is True
        assert params["mode"] == "none"
        assert "srt" in params["formats"]
        page.locator("#exp-done").wait_for(state="visible", timeout=15000)
        assert (world.root / "export" / "subtitle.orig.srt").is_file()
    finally:
        _assert_clean(errors, page)
        page.close()
