"""Auto 引擎路由（Phase 4A，决策档 D4）。

**一条路由规则，三个入口。** 这个模块只回答一个问题：这一次转录该用 (engine, model)
的哪一对。它不读音频、不建会话、不碰配置，唯一的例外是 route() 在需要时才去调
workers.asr_engines.lid 做一次三点抽样——那是「猜语种」，仍然是决策输入。

**手动优先是硬优先级，不是「建议」。** 用户显式指定了引擎，这里立刻原样返回，连语种
都不看。用户点了一次「用 Parakeet 试试」，产品私自换成 Qwen3，是最难查的一类
「我没动过它自己变了」——和 _resolve_engine 不改 cfg 是同一条纪律。

**auto 的含义是「引擎和模型都可以由我定」。** 这一点必须说清，因为它推翻了
Phase 1–3 的旧语义（engine=auto ⇒ 跟着模型走）。旧语义下，一台装了 Qwen3 的机器
只要模型字段还是默认的 large-v3-turbo，就永远跑 Whisper——D4 的中文优先等于没实现。
所以 auto 现在是「路由层拥有这一对值」，代价是必须给出**零回归保证**：

    本地只有一个引擎可用的机器，auto + auto 语种的结论必须与旧语义逐字相同。

这条保证由 route() 的「单引擎短路」兑现（len(pool) <= 1 时连 LID 都不查），
由 test_asr_phase4a_routing_lid.py 的行为锁钉住，也是 D4.3「0 秒额外开销」的落点。

**只在已下载的引擎池里决策，绝不弹窗阻断。** D4.2 原文：目标主力未下载时按确定性
回退链降级，并轻提示「下载专项引擎可提升准确率」。所以这里的「路由目标」和「最终引擎」
是两件事：前者由语种/LID 决定，后者是回退链里第一个**池内**的引擎。池子为空
（一个模型都没下载）时不做任何替换——让 models.resolve_for_use 用它自己的
DEPENDENCY_MISSING 报错，那里能点名「你该下哪个模型」，比在这里编一句更准。

**模型择优只在换引擎时才发生。** 路由目标与用户当前模型的引擎一致时，模型字段原样
保留。原因很直白：用户把模型设成 tiny 是为了快，路由层顺手「升」成 large-v3-turbo
不是优化，是擅改配置。只有换了引擎才必须挑模型——那时旧模型名在新引擎上根本不成立。
"""

from __future__ import annotations

from typing import Any, Callable

from ..infra import model_catalog as catalog_mod
from ..infra import models as models_mod
from ..infra.model_catalog import (
    ENGINE_PARAKEET,
    ENGINE_QWEN3,
    ENGINE_WHISPER,
)

#: 「没指定引擎」的写法。与 core/transcriber.ENGINE_AUTO 同值。
#:
#: 故意各写一份而不是互相 import：transcriber 要 import 本模块，本模块再
#: import 回去就是循环。这个字符串不会漂——它是配置枚举里的一个值。
ENGINE_AUTO = "auto"

#: 中文系语种码。粤语用户要的是中文模型，Parakeet 压根不支持。
ZH_LIKE = ("zh", "yue")

#: 回退链（D4.2）。每一条都以自己开头，语义是「首选失败时按这个顺序找池内的」。
#:
#: 顺序不是随手排的：Whisper 永远是第二位，因为它是唯一全语种可用的兜底腿；
#: 两个专项引擎互为第三位，因为它们各自只覆盖一半语种。
FALLBACKS: dict[str, tuple[str, ...]] = {
    ENGINE_QWEN3: (ENGINE_QWEN3, ENGINE_WHISPER, ENGINE_PARAKEET),
    ENGINE_PARAKEET: (ENGINE_PARAKEET, ENGINE_WHISPER, ENGINE_QWEN3),
    ENGINE_WHISPER: (ENGINE_WHISPER, ENGINE_PARAKEET, ENGINE_QWEN3),
}

#: 同一引擎内挑模型的优先序。**只是排序，不是清单**——真正有哪些模型由
#: infra/model_catalog.SPECS 决定，这里过滤一遍再用。将来加模型不会因为
#: 忘了改这张表而失效（不在表里的排在最后，仍然可选）。
PREFERENCE: dict[str, tuple[str, ...]] = {
    ENGINE_QWEN3: ("qwen3-asr-1.7b", "qwen3-asr-0.6b"),
    ENGINE_PARAKEET: ("parakeet-tdt-0.6b-v3",),
    # Batch 3 收口：目录里只剩这两份 Whisper 权重（``large-v3`` / ``medium`` /
    # ``small`` / ``tiny`` 已随多尺寸矩阵一起退役）。留在表里不会让它们回来，
    # 只会让 ``best_model`` 在池子空时给出一个永远下不到的模型名。
    ENGINE_WHISPER: ("large-v3-turbo", "base"),
}


def engine_for_language(language: str) -> str:
    """语种码 → 路由目标引擎。空串（= 自动）返回空串，表示「没有静态结论」。"""
    value = str(language or "").strip().lower()
    if not value or value == ENGINE_AUTO:
        return ""
    if value in ZH_LIKE or value.startswith("zh-"):
        return ENGINE_QWEN3
    if value in _european():
        return ENGINE_PARAKEET
    return ENGINE_WHISPER


def _european() -> frozenset[str]:
    """infra/model_catalog._EUROPEAN 的集合视图。**单一真源，不抄第二份语种表。**

    必须**现取模块属性**，不许在模块顶层 ``from ... import _EUROPEAN`` 绑死：
    别名在 import 期就把对象绑住了，登记表后来加了语种、下游却纹丝不动——那正是
    「单一 owner」退化成「两份值恰好相等」的经典形状。这里每次读一遍模块属性，
    代价是一次属性查找，换来的是行为真的跟着 owner 走。
    """
    return frozenset(str(item).strip().lower() for item in getattr(catalog_mod, "_EUROPEAN", ()))


def best_model(engine: str) -> str:
    """该引擎下最该用的模型名（全清单优先序第一名）。不判断是否已下载。"""
    order = list(PREFERENCE.get(engine, ()))
    for found in models_mod.SPECS:
        if found.engine == engine and found.name not in order:
            order.append(found.name)
    return order[0] if order else ""


def _downloaded(models_root: Any, name: str) -> bool:
    """``is_downloaded`` 的安全包装：盘读不了就当没下过。

    **宁可在池内换一个，也别赌它下过。** 赌错的代价是 ``resolve_for_use`` 在转录
    一开始就抛 ``DEPENDENCY_MISSING``，用户看到的是「点了没反应」；换一个的代价
    只是模型小一号。
    """
    if not name:
        return False
    try:
        return bool(models_mod.is_downloaded(models_root, name))
    except Exception:  # noqa: BLE001
        return False


def _pick(engine: str, models_root: Any) -> str:
    """在**已下载**的模型里挑该引擎最好的那个；一个都没有返回空串。"""
    for name in PREFERENCE.get(engine, ()):
        if models_mod.is_downloaded(models_root, name):
            return name
    for found in models_mod.SPECS:
        if found.engine == engine and models_mod.is_downloaded(models_root, found.name):
            return found.name
    return ""


def _fallback(target: str, pool: set[str]) -> str:
    """回退链里第一个池内的引擎；一个都没有返回空串。"""
    for engine in FALLBACKS.get(target, (target,)):
        if engine in pool:
            return engine
    return ""


def _settle(
    result: dict[str, Any],
    *,
    target: str,
    own_engine: str,
    said_model: str,
    pool: set[str],
    models_root: Any,
) -> dict[str, Any]:
    """把路由目标落进已下载池，定下最终 (engine, model)。

    **所有出口都必须经过这里。** 曾经有三条出口各自 ``result["engine"] = own_engine``
    就直接返回（LID 未下载 / LID 无结论 / LID 抛异常），而 own_engine 是**用户配置
    里那个模型的引擎**，它完全可能没下载：装了 parakeet + qwen3-asr 的机器、配置还
    写着 large-v3-turbo，一缺 LID 就返回未下载的 Whisper ⇒ DEPENDENCY_MISSING 崩在
    转录开头。降级路径最不该崩，所以出口只留一个。
    """
    landed = _fallback(target, pool) or _fallback(own_engine, pool)
    if not landed:
        # 池非空却一个都落不下去：把已有的还给下游，让它点名缺什么。
        result["engine"] = own_engine
        return result
    result["engine"] = landed
    if landed == own_engine and said_model and _downloaded(models_root, said_model):
        # 换引擎才换模型。目标引擎就是用户当前模型的引擎、且那个模型真下过时，
        # 模型字段一个字节都不动。
        result["model"] = said_model
    else:
        picked = _pick(landed, models_root)
        result["model"] = picked or said_model
    # 两种降级都要说，但**判据必须分开**，不能只看「模型变了」：
    #
    #   * landed != target          → 目标引擎没下载，回退链降级（真的缺件）；
    #   * landed == own_engine 且
    #     模型变了                  → 引擎没换，只是配置里那个模型本地没有。
    #
    # 少了 ``landed == own_engine`` 这一半就会**在正常路由上撒谎**：三引擎全下载、
    # 用户 auto + large-v3-turbo + zh，Auto 正常切到 qwen3-asr，模型当然从
    # large-v3-turbo 变成 qwen3-asr-1.7b —— 那是 D4 该做的事，不是缺件。旧写法
    # 在这种情况下照样写「当前模型没下载」，而 large-v3-turbo 明明就在本地。
    # 误报比不报更糟：用户会去重下那个模型，然后发现什么问题都没有。
    if landed != target:
        result["note"] = "目标引擎没下载，已按回退链降级；下载它可提升准确率"
    elif landed == own_engine and result["model"] != said_model:
        result["note"] = "当前模型没下载，已换成该引擎下已下载的模型"
    return result


def lid_ready(models_root: Any) -> bool:
    """LID 权重齐了没有。**只读目录**，不加载会话——加载是 100 MB 的事。

    **判据收归 ``lid.resolve_lid_model``。** 旧写法只认专用的
    ``lid-whisper-tiny`` 组件，于是「本地已经有 Whisper ``base``」的机器被判成
    「LID 未就绪」——界面提示去下 100 MB 的专用权重，而那份权重做的是同一件事。
    D3.1 第 4 条定的是：本地有 ``base`` 或 ``lid-whisper-tiny`` 任一即可，0 额外下载。

    这里必须调 ``resolve_lid_model`` 而不是自己判两遍：判据只能有一个 owner，
    抄第二份的结果是「界面说就绪、真跑时说缺模型」。
    """
    try:
        from ..workers.asr_engines import lid

        return bool(lid.resolve_lid_model(models_root))
    except Exception:  # noqa: BLE001 —— 解析不了就当没准备好
        return False


def _detect(audio_path: Any, models_root: Any, log: Callable[[str], None] | None) -> dict[str, Any]:
    """跑一次三点抽样 LID。**任何异常都吞掉**——它只是「猜得更准一点」。"""
    try:
        from ..workers.asr_engines import lid
    except Exception:  # noqa: BLE001
        return {"language": "", "votes": [], "reason": "lid_unavailable", "elapsed_s": 0.0}
    return lid.detect_language(audio_path, models_root=models_root, log=log)


def route(
    *,
    engine: str,
    model: str,
    language: str,
    models_root: Any,
    audio_path: Any = None,
    log: Callable[[str], None] | None = None,
    detect: Callable[..., dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """定下这一次转录用哪一对 (engine, model)。**不改任何传入值**。

    返回形状（全部键恒在）::

        {
            "engine": str,          # 最终引擎
            "model": str,           # 最终模型（与 engine 自洽）
            "reason": str,          # manual / language / lid / lid_empty / ...
            "target": str,          # 语种/LID 想要的那个引擎（可能不在池内）
            "pool": list[str],      # 本地已下载的引擎（排序后，便于日志比对）
            "lid": dict | None,     # LID 原始读数；没跑就是 None
            "lid_used": bool,
            "requested_engine": str,
            "requested_model": str,
            "language": str,
            "note": str,            # 给用户看的一句话，空串 = 没什么好说的
        }

    reason 的取值是**可断言的事实**，不是日志文案：

    * manual：用户显式指定了引擎，原样执行。
    * language：auto + 显式语种，静态路由。
    * single_engine：池内只有一个引擎，跳过 LID（0 秒）。
    * lid：LID 给出了确定结论。
    * lid_empty：LID 跑了但没结论（无有效人声 / 多语分歧 / 未下载）。
    * lid_error：LID 抛了不该抛的异常（正常路径不该出现，出现也不许断任务）。
    * no_pool：一个模型都没下载，原样交给下游报 DEPENDENCY_MISSING。
    """
    # **入口先归一。** 老配置里的 ``faster-whisper`` 必须折成 ``whisper`` 再往下走，
    # 否则「手动优先」那一条会把 ``faster-whisper`` 原样塞进 ``result["engine"]``，
    # 下游 ``get_engine`` 查不到就抛 UNSUPPORTED——用户只是打开了一份旧配置。
    said_engine = models_mod.normalize_engine_name(engine)
    said_model = str(model or "").strip()
    said_language = str(language or "").strip().lower()
    result: dict[str, Any] = {
        "engine": "",
        "model": said_model,
        "reason": "manual",
        "target": "",
        "pool": [],
        "lid": None,
        "lid_used": False,
        "requested_engine": said_engine,
        "requested_model": said_model,
        "language": said_language,
        "note": "",
    }

    # ---- 手动优先：显式引擎一律原样执行，连语种都不看 ----
    if said_engine and said_engine != ENGINE_AUTO:
        result["engine"] = said_engine
        result["target"] = said_engine
        result["reason"] = "manual"
        return result

    try:
        own_engine = models_mod.spec(said_model).engine
    except Exception:  # noqa: BLE001 —— 未知模型名交给下游的 VALIDATION 报
        own_engine = ""

    try:
        pool = set(models_mod.downloaded_engines(models_root))
    except Exception:  # noqa: BLE001 —— 盘读不了就当池子空
        pool = set()
    result["pool"] = sorted(pool)

    # ---- 池子为空：不做任何替换，交给下游点名缺哪个模型 ----
    if not pool:
        result["engine"] = own_engine
        result["target"] = own_engine
        result["reason"] = "no_pool"
        return result

    # ---- 池内只有一个引擎：0 秒短路，但仍必须落在池内 ----
    #
    # 旧写法在这里直接返回 (own_engine, said_model)。那只在「用户配的正是池里那个
    # 引擎、且那个模型真下过」时成立。中文首启向导只下 qwen3-asr-1.7b 的新用户，
    # cfg 里模型还是默认的 large-v3-turbo（Whisper），旧写法返回
    # ("faster-whisper", "large-v3-turbo") ⇒ resolve_for_use 当场 DEPENDENCY_MISSING
    # 阻断转录，正是 D4.2「绝不阻断」的反面。所以分两种情形：
    #   * own_engine 就是池里那个引擎、且 said_model 真下过 ⇒ 一个字节不动（老用户零回归）；
    #   * 否则切到池里那个引擎，模型用池内最优（挑不到才退回 said_model，让下游点名报错）。
    if len(pool) == 1:
        only = next(iter(pool))
        result["target"] = only
        result["reason"] = "single_engine"
        result["engine"] = only
        if own_engine == only and said_model and _downloaded(models_root, said_model):
            result["model"] = said_model
        else:
            result["model"] = _pick(only, models_root) or said_model
            if result["model"] != said_model:
                # 引擎也可能一起换了（新用户只下 qwen3-asr、配置还是 Whisper）。
                # 那时说「该引擎下」是错的——用户配的那个引擎压根没装。
                if own_engine == only:
                    result["note"] = "当前模型不在本地，已换成该引擎下已下载的模型"
                else:
                    result["note"] = "当前模型不在本地，已换成本地已下载的模型"
        return result

    # ---- 静态语种路由 ----
    target = engine_for_language(said_language)
    if target:
        result["target"] = target
        result["reason"] = "language"
    else:
        # ---- 多点抽样 LID：只有 auto 引擎 + auto 语种 + ≥2 引擎才走到这里 ----
        ready = lid_ready(models_root)
        if not ready or audio_path is None:
            result["target"] = own_engine
            result["reason"] = "lid_empty"
            settled = _settle(
                result,
                target=own_engine,
                own_engine=own_engine,
                said_model=said_model,
                pool=pool,
                models_root=models_root,
            )
            if not ready:
                # 若连"当前模型"也没落住（池里只有 parakeet + qwen3-asr、配置还是
                # 未下载的 large-v3-turbo），只说「按当前模型继续」就是假话——
                # 当前模型根本没在用。两句事实分开说清。
                if settled["engine"] == own_engine and settled["model"] == said_model:
                    settled["note"] = "语种识别模型没下载，按当前模型继续"
                else:
                    settled["note"] = (
                        "语种识别模型没下载，且当前模型不在本地，已换成本地已下载模型继续"
                    )
            return settled
        run = detect or _detect
        try:
            found = run(audio_path, models_root, log)
        except Exception:  # noqa: BLE001 —— LID 不许把任务带崩（D4.2）
            found = {"language": "", "votes": [], "reason": "lid_error", "elapsed_s": 0.0}
        result["lid"] = found if isinstance(found, dict) else None
        result["lid_used"] = True
        guessed = str((found or {}).get("language") or "").strip().lower()
        target = engine_for_language(guessed) if guessed else ""
        result["language"] = guessed or said_language
        if target:
            result["target"] = target
            result["reason"] = "lid"
        else:
            result["target"] = own_engine
            # P1-2 缺陷 A：``detect()`` 抛异常时必须报 lid_error，不许被这里
            # 无条件改写成 lid_empty——那样文档与 describe() 里声明的 lid_error
            # 永远不可达，是一段假代码。
            failed = str((found or {}).get("reason") or "") == "lid_error"
            result["reason"] = "lid_error" if failed else "lid_empty"
            return _settle(
                result,
                target=own_engine,
                own_engine=own_engine,
                said_model=said_model,
                pool=pool,
                models_root=models_root,
            )

    # ---- 池内落地：目标不在池里就按确定性回退链降级 ----
    return _settle(
        result,
        target=result["target"],
        own_engine=own_engine,
        said_model=said_model,
        pool=pool,
        models_root=models_root,
    )


def describe(decision: dict[str, Any]) -> str:
    """把一次决策压成一行人话，给 ctx.log 用。

    **只陈述事实，不吹效果**：日志里写「已自动选中文最优模型」这类话，一旦路由
    因为缺件降级了，用户看到的是一句假的保证。这里只报「从谁换成谁、为什么」。
    """
    if not isinstance(decision, dict) or not decision.get("engine"):
        return ""
    engine = str(decision.get("engine") or "")
    model = str(decision.get("model") or "")
    reason = str(decision.get("reason") or "")
    lid = decision.get("lid") or {}
    guessed = str((lid or {}).get("language") or "") if isinstance(lid, dict) else ""
    head = f"引擎：{engine} / {model}"
    if reason == "manual":
        return head
    if reason == "single_engine":
        return f"{head}（本地只有一个引擎可用，跳过语种识别）"
    if reason == "no_pool":
        return f"{head}（本地没有可用的已下载模型）"
    if reason == "language":
        return f"{head}（按语种 {decision.get('language')} 静态路由）"
    if reason == "lid":
        votes = len((lid or {}).get("votes") or []) if isinstance(lid, dict) else 0
        return f"{head}（语种识别 {guessed}，{votes} 票）"
    if reason == "lid_empty":
        return f"{head}（语种识别无确定结论，按当前模型继续）"
    if reason == "lid_error":
        return f"{head}（语种识别异常，按当前模型继续）"
    return head


def describe_with_note(decision: dict[str, Any]) -> str:
    """``describe()`` + 降级提示，给 ctx.log 用。

    为什么单独一个函数而不是并进 describe：describe 是**纯事实**那一行（从谁换成谁、
    为什么），note 是**给用户的建议**（「下载它可提升准确率」）。测试要分别钉这两件事，
    混在一行里就只能整句比对，改一个标点全红。transcriber 用这个拼日志。
    """
    head = describe(decision)
    note = str((decision or {}).get("note") or "").strip() if isinstance(decision, dict) else ""
    if not head or not note:
        return head
    return f"{head}；{note}"
