"""本地导入项目的发布视频号绑定（BV / AV）。

发布链路原来只认 wb_project.bvid：本地项目这一列永远是空的，所以「账号与视频」
第二关永远 blocked。这里用真 SQLite + 真 Repo 验：手填 BV/AV 落到 publish_*
两列、不污染下载身份列、只填一个也能工作、错的输入不写库。
"""

from __future__ import annotations

from pathlib import Path

SUMMARY_CONTENT = {
    "one_line": "这一期讲清楚本地视频怎么发布",
    "summary_md": "## 正文\n本地视频也能发笔记。",
    "key_points": ["先填视频号", "再保存草稿"],
    "timeline": [{"t": "00:10", "text": "开场"}],
    "model": "deepseek-chat",
    "role": "standard",
}


class FakeItem:
    def __init__(self, bvid: str, aid: int):
        self.bvid = bvid
        self.aid = aid


class FakeResolution:
    def __init__(self, bvid: str, aid: int):
        self.items = [FakeItem(bvid, aid)]


class FakeResolver:
    """足够覆盖 BV/AV 两条解析路径；不联网。"""

    def __init__(self, *, bvid: str = "BV1av411c7mD", aid: int = 778899):
        self.bvid = bvid
        self.aid = aid
        self.calls: list[str] = []

    def resolve(self, raw: str):
        text = str(raw or "").strip()
        self.calls.append(text)
        if text == f"av{self.aid}" or text == self.bvid:
            return FakeResolution(self.bvid, self.aid)
        if text == "BV1xx411c7mD":
            return FakeResolution(text, 778899)
        raise AssertionError(f"unexpected resolver input: {text!r}")


class FakeGateway:
    def is_logged_in(self):
        return True

    def client(self):
        return None


def make_project(service, tmp_path: Path, *, bvid=None, aid=None, source_kind="local"):
    root = tmp_path / "media" / "本地素材"
    root.mkdir(parents=True, exist_ok=True)
    (root / "transcript.json").write_text("[]", encoding="utf-8")
    return service.repo.project_create(
        title="本地素材",
        source_kind=source_kind,
        bvid=bvid,
        aid=aid,
        root_dir=str(root),
        stage="summarized",
    )


def with_summary(service, project):
    return service.repo.summary_insert(
        project["id"],
        content=SUMMARY_CONTENT,
        content_md="# 总结",
        role="standard",
    )


def call(service, method, params=None):
    return service.dispatch(method, params or {})


def ok(service, method, params=None):
    result = call(service, method, params)
    assert result["ok"] is True, result.get("error")
    return result["data"]


def fail(service, method, params=None):
    result = call(service, method, params)
    assert result["ok"] is False, result.get("data")
    return result["error"]


def account_gate(gates):
    return next(gate for gate in gates["gates"] if gate["id"] == "account")


def test_publish_binding_columns_exist_after_migration(service):
    from video_workbench.infra import db as db_mod

    names = {row[1] for row in service.repo.conn.execute("PRAGMA table_info(wb_project)")}
    assert {"publish_bvid", "publish_aid"} <= names
    # v7 加了 wb_project.subtitle_style_json（单视频字幕样式整份覆盖）。
    # 这条断言钉的是"迁移跑过之后版本号真的抬了"，不是某一个具体数字：
    # 每次升版都要把它跟着抬，否则它会红在一个与发布链路无关的地方。
    assert db_mod.SCHEMA_VERSION >= 6


def test_local_project_preview_exposes_empty_video_and_blocks_account(service, tmp_path):
    project = make_project(service, tmp_path)
    with_summary(service, project)

    data = ok(service, "publish.preview", {"project_id": project["id"]})
    assert data["video"] == {
        "bvid": "",
        "aid": 0,
        "source_kind": "local",
        "bound": False,
        "platform": "local",
        "external_id": "",
    }
    gate = account_gate(data["gates"])
    assert gate["status"] == "blocked"
    assert "视频号" in gate["reason"]


def test_saving_bv_binds_project_and_note(service, tmp_path):
    service._gateway = FakeGateway()
    service._resolver = FakeResolver()
    project = make_project(service, tmp_path)
    with_summary(service, project)

    data = ok(service, "publish.note", {"project_id": project["id"], "bvid": "bv1xx411c7mD"})
    assert data["note"]["bvid"] == "BV1xx411c7mD"
    assert data["note"]["aid"] == 778899
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] == "BV1xx411c7mD"
    assert row["publish_aid"] == 778899
    assert row["bvid"] is None, "发布绑定不能写进下载身份列"
    assert account_gate(data["gates"])["status"] != "blocked"


def test_saving_av_resolves_to_bv_and_aid(service, tmp_path):
    service._gateway = FakeGateway()
    service._resolver = FakeResolver()
    project = make_project(service, tmp_path)
    with_summary(service, project)

    data = ok(service, "publish.note", {"project_id": project["id"], "aid": "av778899"})
    assert data["note"]["bvid"] == "BV1av411c7mD"
    assert data["note"]["aid"] == 778899
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] == "BV1av411c7mD"
    assert row["publish_aid"] == 778899
    assert row["bvid"] is None and row["aid"] is None


def test_invalid_bv_or_av_is_rejected_without_writing(service, tmp_path):
    service._gateway = FakeGateway()
    project = make_project(service, tmp_path)
    with_summary(service, project)

    for params in ({"bvid": "not-a-bv"}, {"aid": "avabc"}):
        error = fail(
            service,
            "publish.note",
            {"project_id": project["id"], **params},
        )
        assert error["code"] == "VALIDATION"
        row = service.repo.project_get(project["id"])
        assert row["publish_bvid"] is None and row["publish_aid"] is None
        assert service.repo.publish_for_project(project["id"]) is None


def test_bv_and_av_mismatch_is_rejected(service, tmp_path):
    service._gateway = FakeGateway()
    service._resolver = FakeResolver(bvid="BV1av411c7mD", aid=778899)
    project = make_project(service, tmp_path)
    with_summary(service, project)

    error = fail(
        service,
        "publish.note",
        {"project_id": project["id"], "bvid": "BV1av411c7mD", "aid": "av999999"},
    )
    assert error["code"] == "VALIDATION"
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] is None and row["publish_aid"] is None


def test_blank_video_fields_do_not_clear_binding(service, tmp_path):
    service._gateway = FakeGateway()
    service._resolver = FakeResolver()
    project = make_project(service, tmp_path)
    with_summary(service, project)

    ok(service, "publish.note", {"project_id": project["id"], "bvid": "BV1xx411c7mD"})
    ok(service, "publish.note", {"project_id": project["id"], "bvid": "", "aid": ""})
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] == "BV1xx411c7mD"


def test_downloaded_project_keeps_using_source_bvid(service, tmp_path):
    service._gateway = FakeGateway()
    project = make_project(
        service,
        tmp_path,
        bvid="BV1down411c7",
        aid=1234,
        source_kind="bilibili",
    )
    with_summary(service, project)

    data = ok(service, "publish.note", {"project_id": project["id"]})
    assert data["note"]["bvid"] == "BV1down411c7"
    assert data["note"]["aid"] == 1234
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] is None and row["publish_aid"] is None


class _MemoryCache:
    def __init__(self):
        self._store: dict[str, object] = {}

    def get(self, key: str):
        return self._store.get(key)

    def put(self, key: str, value: object) -> None:
        self._store[key] = value


class _ShortLinkClient:
    def __init__(self, expanded_url: str):
        self.expanded_url = expanded_url
        self.expanded_inputs: list[str] = []

    def expand_short_link(self, url: str) -> str:
        self.expanded_inputs.append(url)
        return self.expanded_url


class _ShortLinkGateway:
    def __init__(self, expanded_url: str, *, bvid: str = "BV1xx411c7mD", aid: int = 778899):
        self.cache = _MemoryCache()
        self._client = _ShortLinkClient(expanded_url)
        self.bvid = bvid
        self.aid = aid

    def is_logged_in(self) -> bool:
        return True

    def client(self) -> _ShortLinkClient:
        return self._client

    def get_data(self, url: str, params: dict, action: str = "") -> dict:
        if "pgc/view" in url:
            return {
                "title": "测试番剧",
                "season_id": 12345,
                "episodes": [
                    {
                        "id": 12345,
                        "bvid": "BV1ep411c7mD",
                        "aid": 556677,
                        "cid": 11,
                        "title": "第1话",
                    }
                ],
            }
        return {
            "bvid": self.bvid,
            "aid": self.aid,
            "cid": 1001,
            "title": "线上正式视频标题",
            "owner": {"name": "测试UP主", "mid": 42},
        }


def test_resolve_video_rpc_parses_bv_av_digits_url_and_share_text(service, tmp_path):
    from video_workbench.core import resolver as resolver_mod

    gw = _ShortLinkGateway("https://www.bilibili.com/video/BV1xx411c7mD")
    service._gateway = gw
    service._resolver = resolver_mod.Resolver(gw)
    project = make_project(service, tmp_path)
    with_summary(service, project)

    cases = [
        "bv1xx411c7mD",
        "av778899",
        "778899",
        "https://www.bilibili.com/video/BV1xx411c7mD/?p=2&spm_id_from=333.788",
        "https://m.bilibili.com/video/BV1xx411c7mD",
        "【带标题分享口令】 https://www.bilibili.com/video/BV1xx411c7mD?share_source=copy",
        "【手机分享口令】 https://b23.tv/AbCdEfG",
    ]
    for raw in cases:
        data = ok(service, "publish.resolve_video", {"video": raw})
        assert data == {
            "raw": raw,
            "bvid": "BV1xx411c7mD",
            "aid": 778899,
            "title": "线上正式视频标题",
            "up_name": "测试UP主",
        }

    assert gw._client.expanded_inputs == ["https://b23.tv/AbCdEfG"]
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] is None and row["publish_aid"] is None
    assert service.repo.publish_for_project(project["id"]) is None


def test_saving_video_input_accepts_url_share_text_and_digits(service, tmp_path):
    from video_workbench.core import resolver as resolver_mod

    gw = _ShortLinkGateway(
        "https://www.bilibili.com/video/BV1av411c7mD",
        bvid="BV1av411c7mD",
        aid=778899,
    )
    service._gateway = gw
    service._resolver = resolver_mod.Resolver(gw)
    project = make_project(service, tmp_path)
    with_summary(service, project)

    for raw in (
        "https://www.bilibili.com/video/BV1av411c7mD/?p=1&spm_id_from=333.788",
        "【手机分享口令】 https://b23.tv/XyZ1234",
        "778899",
    ):
        data = ok(service, "publish.note", {"project_id": project["id"], "video": raw})
        assert data["note"]["bvid"] == "BV1av411c7mD"
        assert data["note"]["aid"] == 778899
        row = service.repo.project_get(project["id"])
        assert row["publish_bvid"] == "BV1av411c7mD"
        assert row["publish_aid"] == 778899
        assert row["bvid"] is None and row["aid"] is None

    # 兼容单测 FakeResolver（FakeItem 无 to_payload/title）
    service._gateway = FakeGateway()
    service._resolver = FakeResolver()
    data = ok(
        service,
        "publish.note",
        {"project_id": project["id"], "video": "https://www.bilibili.com/video/BV1xx411c7mD"},
    )
    assert data["note"]["bvid"] == "BV1xx411c7mD"
    assert data["note"]["aid"] == 778899
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] == "BV1xx411c7mD"
    assert row["publish_aid"] == 778899


def test_bangumi_and_invalid_video_inputs_are_rejected_with_validation(service, tmp_path):
    from video_workbench.core import resolver as resolver_mod

    service._gateway = FakeGateway()
    project = make_project(service, tmp_path)
    with_summary(service, project)

    invalid_inputs = (
        "ep12345",
        "ss12345",
        "md12345",
        "https://www.bilibili.com/bangumi/play/ep12345",
        "0",
        "not-a-video",
    )
    for bad in invalid_inputs:
        err_probe = fail(service, "publish.resolve_video", {"video": bad})
        assert err_probe["code"] == "VALIDATION", f"{bad!r} -> {err_probe}"
        err_save = fail(service, "publish.note", {"project_id": project["id"], "video": bad})
        assert err_save["code"] == "VALIDATION", f"{bad!r} -> {err_save}"
        row = service.repo.project_get(project["id"])
        assert row["publish_bvid"] is None and row["publish_aid"] is None
        assert service.repo.publish_for_project(project["id"]) is None

    # 空输入调用 publish.resolve_video 也应报 VALIDATION
    assert fail(service, "publish.resolve_video", {"video": "   "})["code"] == "VALIDATION"

    # b23.tv 短链展开后若指向番剧，同样拦截为 VALIDATION 且不写库
    gw = _ShortLinkGateway("https://www.bilibili.com/bangumi/play/ep12345")
    service._gateway = gw
    service._resolver = resolver_mod.Resolver(gw)
    err_short_bangumi = fail(
        service,
        "publish.note",
        {"project_id": project["id"], "video": "【番剧短链】 https://b23.tv/Bangumi1"},
    )
    assert err_short_bangumi["code"] == "VALIDATION"
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] is None and row["publish_aid"] is None


def test_share_text_with_av_or_bv_in_title_still_expands_b23_short_link(service, tmp_path):
    from video_workbench.core import resolver as resolver_mod

    gw = _ShortLinkGateway(
        "https://www.bilibili.com/video/BV1xx411c7mD",
        bvid="BV1xx411c7mD",
        aid=778899,
    )
    service._gateway = gw
    service._resolver = resolver_mod.Resolver(gw)
    project = make_project(service, tmp_path)
    with_summary(service, project)

    share_text = "【AV1编码画质评测】 https://b23.tv/AbCdEfG"
    probe = ok(service, "publish.resolve_video", {"video": share_text})
    assert probe["bvid"] == "BV1xx411c7mD"
    assert probe["aid"] == 778899
    assert gw._client.expanded_inputs == ["https://b23.tv/AbCdEfG"]

    saved = ok(service, "publish.note", {"project_id": project["id"], "video": share_text})
    assert saved["note"]["bvid"] == "BV1xx411c7mD"
    assert saved["note"]["aid"] == 778899
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] == "BV1xx411c7mD"
    assert row["publish_aid"] == 778899


def test_saving_bv_falls_back_to_bvid_only_when_resolver_raises_offline(service, tmp_path):
    from video_workbench.app.errors import WBError

    class _OfflineResolver:
        def resolve(self, raw: str):
            raise WBError("NETWORK", "offline")

    service._gateway = FakeGateway()
    service._resolver = _OfflineResolver()
    project = make_project(service, tmp_path)
    with_summary(service, project)

    data = ok(service, "publish.note", {"project_id": project["id"], "video": "BV1xx411c7mD"})
    assert data["note"]["bvid"] == "BV1xx411c7mD"
    assert data["note"]["aid"] is None
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] == "BV1xx411c7mD"
    assert row["publish_aid"] is None


def test_collection_items_select_matching_bvid_and_aid_not_first_item(service, tmp_path):
    from video_workbench.core import resolver as resolver_mod

    collection_res = resolver_mod.Resolution(
        kind=resolver_mod.KIND_COLLECTION,
        title="合集主标题",
        up_name="合集UP主",
        items=[
            resolver_mod.Item(bvid="BV1first1111", aid=111111, title="第1集"),
            resolver_mod.Item(bvid="BV1second222", aid=222222, title="第2集目标"),
        ],
    )

    class _CollectionResolver:
        def resolve(self, raw: str):
            return collection_res

    service._gateway = FakeGateway()
    service._resolver = _CollectionResolver()
    project = make_project(service, tmp_path)
    with_summary(service, project)

    probe_bv = ok(service, "publish.resolve_video", {"video": "BV1second222"})
    assert probe_bv["bvid"] == "BV1second222"
    assert probe_bv["aid"] == 222222
    assert probe_bv["title"] == "第2集目标"

    probe_av = ok(service, "publish.resolve_video", {"video": "222222"})
    assert probe_av["bvid"] == "BV1second222"
    assert probe_av["aid"] == 222222
    assert probe_av["title"] == "第2集目标"

    saved = ok(
        service,
        "publish.note",
        {"project_id": project["id"], "video": "https://www.bilibili.com/video/BV1second222"},
    )
    assert saved["note"]["bvid"] == "BV1second222"
    assert saved["note"]["aid"] == 222222
    row = service.repo.project_get(project["id"])
    assert row["publish_bvid"] == "BV1second222"
    assert row["publish_aid"] == 222222
