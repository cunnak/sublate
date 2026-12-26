/**
 * LlmProviderToolkit.tsx —— 大模型服务商（首次启动向导第 4 步与设置页共用）。
 * ---------------------------------------------------------------------------
 * 两条路都要能配模型，所以只在这里写一遍：
 *   1. 本机模型：llm.local.probe 同时探 Ollama 与 LM Studio，零 key 可用。
 *   2. 云端服务商：常用预设一键建卡，或手填地址 / 密钥 / 模型。
 *
 * 探测的四态只按 reachable / available / latency_ms 三个读数判，不去匹配后端
 * 那句中文 error——那是给人看的文案，不是协议：
 *   !reachable && latency_ms === 0  地址被拒（非回环地址，请求根本没发出去）
 *   !reachable && latency_ms > 0    服务没启动
 *   reachable && !available         服务在跑，但没有已下载的模型
 *   available                       可用，models[].id 直接进模型下拉
 * 后端 error 原文照样显示（它比前端编的准），只是不参与判态。
 *
 * 建卡地址一律取 service.base_url，不用 api_url 也不自己拼：Ollama 的模型列表在
 * /api/tags，能跑 chat/completions 的前缀是 /v1，这两个值在 infra/llm.py 的
 * LOCAL_PROBE_TARGETS 里是故意分开的。
 *
 * 卡片里没有「当前模型」这个字段（LlmProviderConfig 没这个键，多写一个会被
 * _fill(strict=True) 判成未知配置项、整笔 apply 回滚）。所以选模型做两件事：
 * 把选中的排到 models 首位，若这张卡正好生效再同步 llm.model——后者正是
 * config.sync_providers 的镜像语义。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Plus, RefreshCw, Save, Trash2, Zap } from "lucide-react";

import { t, type I18nKey } from "../i18n";
import { asRpcError, resolveUnknownError } from "../i18n/error-message";
import { localizeProviderName } from "../i18n/semantics";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { asRecord, asRows, ErrorLine, pickNumber, pickString, type Obj } from "../pages/business-shared";
import { Icon } from "./ui/Icon";
import { Select } from "./ui/Select";
import { useRefreshSpin } from "./ui/useRefreshSpin";
import { THINKING_PROTOCOL_VALUES, thinkingProtocolLabelKey } from "./llm-thinking-protocol";

/**
 * 动态键入口：键名在运行时拼出来（下拉选项、字段表、标签元数据），
 * 编译期校验不到。静态键一律直接用 t()；只有拼接键走这里。
 * 它不是第二套 i18n，也不能被静态键借用。
 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}


/**
 * 本轮新加的词条还没进 i18n 字典（字典的唯一写者是 i18n-css-qa），
 * 所以这里用「字符串 → I18nKey」的窄口子调用，语义与 SettingsPage 里
 * t(("settings.llm.summaryLanguage." + value) as I18nKey) 完全一致：
 * 键在字典里就出译文，不在就原样返回键名，不会退回成别的语言。
 * 字典补齐后把这个函数删掉、调用点换回 t() 即可。
 */
export interface LlmProviderToolkitProps {
  /** 向导里默认展开「添加服务商」；设置页默认收起。 */
  mode?: "onboard" | "settings";
  /** 卡片增删改之后通知外层重读 app.onboard（向导靠它推进度）。 */
  onProvidersChanged?: () => void;
}

/** 探测四态。判据只有 reachable / available / latency_ms，见文件头。 */
type ProbeState = "available" | "empty" | "offline" | "rejected";

const PROBE_TONE: Record<ProbeState, "ok" | "warn" | "danger" | "muted"> = {
  available: "ok",
  empty: "warn",
  offline: "muted",
  rejected: "danger",
};

const PROBE_STATUS: Record<ProbeState, I18nKey> = {
  available: "onboard.status.ok",
  empty: "onboard.status.todo",
  offline: "onboard.status.missing",
  rejected: "onboard.status.missing",
};

interface Preset {
  key: string;
  labelKey: I18nKey;
  baseUrl: string;
  model: string;
}

/**
 * 常用服务商。base_url 一律给到 /v1 这一层：后端 _looks_like_endpoint 只校验协议
 * 与主机，但真正发请求会拼 /chat/completions，少一层就是 404。
 */
const PRESETS: Preset[] = [
  { key: "deepseek", labelKey: "llm.toolkit.preset.deepseek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { key: "openai", labelKey: "llm.toolkit.preset.openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { key: "gemini", labelKey: "llm.toolkit.preset.gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.0-flash" },
  { key: "openrouter", labelKey: "llm.toolkit.preset.openrouter", baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
  { key: "siliconflow", labelKey: "llm.toolkit.preset.siliconflow", baseUrl: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen2.5-7B-Instruct" },
];

/**
 * 新建卡的默认值。键名逐字对齐 LlmProviderConfig，多一个键就会被 strict 校验打回。
 *
 * models 收的是完整数组而不是单个模型名：llm.local.probe 一次就把本机那台服务里
 * 已下载的模型全列出来了，只写第一个等于把其余的丢了——用户回头还得自己再拉一次
 * 列表。预设那条路传的是单元素数组，形状不变。
 */
function newCard(name: string, baseUrl: string, models: string[], profile: string): Obj {
  return {
    id: "",
    name,
    protocol: "openai",
    base_url: baseUrl,
    api_key: "",
    models: models.filter(Boolean),
    profile,
    thinking_protocol: "auto",
    concurrency: 0,
    optimize_batch_size: 0,
    translate_batch_size: 0,
    json_mode: false,
    local_gpu: null,
  };
}

/**
 * 连接测试的失败归因：按错误码映射，不匹配后端那句中文。
 *
 * 码来自 infra/llm.py 的 `_error_for`：LLM_AUTH(401) / LLM_BAD_REQUEST(400·404·422) /
 * LLM_TIMEOUT / NETWORK。app/service.py 的 `_llm_code` 目前还会把其中几个揉成
 * LLM_ERROR —— 那种情况下自然落到 errOther，带后端原文，不会显示一条错的归因。
 * 这也是向后兼容点：码没放开时行为不变，放开了才逐个亮出来。
 */
const LLM_TEST_ERROR_KEYS: Record<string, I18nKey> = {
  LLM_AUTH: "onboard.llm.err401",
  LLM_BAD_REQUEST: "onboard.llm.err404",
  LLM_TIMEOUT: "onboard.llm.errTimeout",
  NETWORK: "onboard.llm.errProxy",
};

function testErrorText(caught: unknown): string {
  const err = asRpcError(caught);
  const key = err.code ? LLM_TEST_ERROR_KEYS[err.code] : undefined;
  if (key) return t(key);
  // errOther 的文案是「连接失败：{message}」，vars 键名必须是 message。
  return t("onboard.llm.errOther", { message: err.message || resolveUnknownError(caught) });
}

function probeState(service: Obj): ProbeState {
  if (service.available === true) return "available";
  if (service.reachable === true) return "empty";
  return (pickNumber(service, ["latency_ms"]) ?? 0) > 0 ? "offline" : "rejected";
}

/** 执行档与请求协议的取值来自 config.PROVIDER_PROFILES / THINKING_PROTOCOLS，逐字对齐。 */
const PROFILE_VALUES = ["cloud_standard", "cloud_high", "local"];
/* THINKING_PROTOCOL_VALUES 从 ./llm-thinking-protocol 引入：取值与可读标签必须同源，
   原来这里裸显 `enable_thinking` 这类内部枚举给用户看。 */

function modelsOf(card: Obj): string[] {
  return Array.isArray(card.models) ? card.models.map((item) => String(item)) : [];
}

function slugOf(text: string): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "service";
}

/**
 * 「拉取模型」按钮：每张服务商卡各挂自己的旋转状态。
 * 刻意不共用父组件那个 useRefreshSpin —— 那样点一张卡会让所有卡的图标一起转。
 */
function FetchModelsButton({ slug, disabled, onFetch }: { slug: string; disabled: boolean; onFetch: () => unknown }): ReactNode {
  const spin = useRefreshSpin();
  return (
    <button
      type="button"
      className="wb-button wb-button--secondary"
      onClick={() => spin.trigger(onFetch)}
      disabled={disabled}
      data-testid={"llm-provider-fetch-" + slug}
    >
      <Icon icon={RefreshCw} size={14} className={spin.spinClassName} />
      {t("onboard.llm.fetchModels")}
    </button>
  );
}

export function LlmProviderToolkit({ mode = "settings", onProvidersChanged }: LlmProviderToolkitProps): ReactNode {
  const [probed, setProbed] = useState<Obj[]>([]);
  const [probing, setProbing] = useState<boolean>(false);
  const [providers, setProviders] = useState<Obj[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [activeModel, setActiveModel] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");
  const [showAdd, setShowAdd] = useState<boolean>(mode === "onboard");
  /** 每张卡「进阶」折叠区的开合；键是 provider id，不是全局一个开关。 */
  const [showAdvanced, setShowAdvanced] = useState<Record<string, boolean>>({});
  /**
   * 连接测试的**完整**结果（不只是延迟）。llm.test 会回报 reasoning_tokens 与
   * thinking_warning —— 推理型模型把输出预算全花在思考上时正文是空的，只显示
   * 「连通 1.2s」等于把最要紧的那句藏了。
   */
  const [testDetail, setTestDetail] = useState<Record<string, Obj>>({});
  const mounted = useRef<boolean>(true);
  /** 本机模型重新探测的旋转反馈（与全站刷新按钮同一套时序）。 */
  const refreshSpin = useRefreshSpin();

  const load = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      if (!mounted.current) return;
      setLoading(false);
      setProviders([]);
      return;
    }
    try {
      const settings = asRecord(await callRawRpc("app.settings.get"));
      if (!mounted.current) return;
      const llm = asRecord(settings.llm);
      setProviders(asRows(llm.providers));
      setActiveId(pickString(llm, ["active_provider"]));
      setActiveModel(pickString(llm, ["model"]));
      setError("");
    } catch (caught) {
      if (!mounted.current) return;
      setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  const probe = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      if (!mounted.current) return;
      setProbing(false);
      setProbed([]);
      return;
    }
    setProbing(true);
    try {
      const result = asRecord(await callRawRpc("llm.local.probe"));
      if (!mounted.current) return;
      setProbed(asRows(result.probed));
    } catch (caught) {
      // 这条口后端永不抛（连不上只是 reachable=false），真抛出来就是别的问题。
      if (!mounted.current) return;
      setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setProbing(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    void probe();
    return () => {
      mounted.current = false;
    };
  }, [load, probe]);

  const reload = useCallback(async (): Promise<void> => {
    await load();
    onProvidersChanged?.();
  }, [load, onProvidersChanged]);

  /** 写 llm 段：providers 是真相，扁平 base_url/api_key/model 由后端 sync_providers 镜像。 */
  const putLlm = useCallback(
    async (patch: Record<string, unknown>): Promise<void> => {
      const settings = asRecord(await callRawRpc("app.settings.get"));
      const llm = asRecord(settings.llm);
      await callRawRpc("app.settings.put", { values: { llm: { ...llm, ...patch } } });
      await reload();
    },
    [reload],
  );

  /** 建卡并启用：同地址已有卡就只切生效，连点两次不会出两张同名卡。 */
  const ensureAndActivate = useCallback(
    async (name: string, baseUrl: string, models: string[], profile: string): Promise<void> => {
      const settings = asRecord(await callRawRpc("app.settings.get"));
      const llm = asRecord(settings.llm);
      const current = asRows(llm.providers);
      const existing = current.find((item) => pickString(item, ["base_url"]) === baseUrl);
      if (existing) {
        await callRawRpc("app.settings.put", {
          values: { llm: { ...llm, active_provider: pickString(existing, ["id"]) } },
        });
        await reload();
        setNotice(t("llm.toolkit.created"));
        return;
      }
      await callRawRpc("app.settings.put", {
        values: { llm: { ...llm, providers: [...current, newCard(name, baseUrl, models, profile)] } },
      });
      // id 是后端 provider_id() 现生成的，第二笔按 base_url 认回来再点亮它。
      const after = asRecord(await callRawRpc("app.settings.get"));
      const afterLlm = asRecord(after.llm);
      const created = asRows(afterLlm.providers).find((item) => pickString(item, ["base_url"]) === baseUrl);
      if (created) {
        await callRawRpc("app.settings.put", {
          values: { llm: { ...afterLlm, active_provider: pickString(created, ["id"]) } },
        });
      }
      await reload();
      setNotice(t("llm.toolkit.created"));
    },
    [reload],
  );

  const createFromProbe = useCallback(
    async (service: Obj): Promise<void> => {
      const baseUrl = pickString(service, ["base_url"]);
      const name = pickString(service, ["name"]);
      const models = asRows(service.models)
        .map((item) => pickString(item, ["id"]))
        .filter(Boolean);
      if (!baseUrl || !models.length) return;
      setBusy("probe:" + baseUrl);
      setError("");
      setNotice("");
      try {
        await ensureAndActivate(name, baseUrl, models, "local");
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setBusy("");
      }
    },
    [ensureAndActivate],
  );

  const createFromPreset = useCallback(
    async (preset: Preset): Promise<void> => {
      setBusy("preset:" + preset.key);
      setError("");
      setNotice("");
      try {
        await ensureAndActivate(t(preset.labelKey), preset.baseUrl, [preset.model], "cloud_standard");
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setBusy("");
      }
    },
    [ensureAndActivate],
  );

  const patchCard = useCallback(
    async (id: string, patch: Obj): Promise<void> => {
      setBusy("save:" + id);
      setError("");
      try {
        const next = providers.map((item) => (pickString(item, ["id"]) === id ? { ...item, ...patch } : item));
        await putLlm({ providers: next });
        setNotice(t("settings.saved"));
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setBusy("");
      }
    },
    [providers, putLlm],
  );

  const activate = useCallback(
    async (id: string): Promise<void> => {
      setBusy("activate:" + id);
      setError("");
      setNotice("");
      try {
        await putLlm({ active_provider: id });
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setBusy("");
      }
    },
    [putLlm],
  );

  const remove = useCallback(
    async (id: string): Promise<void> => {
      setBusy("remove:" + id);
      setError("");
      setNotice("");
      try {
        const next = providers.filter((item) => pickString(item, ["id"]) !== id);
        // 删掉的正好是生效那家就清空 active_provider，后端会退到第一张卡。
        await putLlm({ providers: next, active_provider: activeId === id ? "" : activeId });
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setBusy("");
      }
    },
    [activeId, providers, putLlm],
  );

  /** 选模型 = 排到 models 首位；生效卡再同步 llm.model（sync_providers 的镜像语义）。 */
  const selectModel = useCallback(
    async (card: Obj, value: string): Promise<void> => {
      const id = pickString(card, ["id"]);
      const rest = modelsOf(card).filter((item) => item !== value);
      const patch: Record<string, unknown> = { providers: providers.map((item) => (pickString(item, ["id"]) === id ? { ...item, models: [value, ...rest] } : item)) };
      if (id === activeId) patch.model = value;
      setBusy("model:" + id);
      setError("");
      try {
        await putLlm(patch);
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setBusy("");
      }
    },
    [activeId, providers, putLlm],
  );

  /** 拉取模型列表：顺手落盘，点完就能在下拉里选，不用再点保存。 */
  const fetchModels = useCallback(
    async (card: Obj): Promise<void> => {
      const id = pickString(card, ["id"]);
      setBusy("fetch:" + id);
      setError("");
      setNotice("");
      try {
        const result = asRecord(
          await callRawRpc("llm.models", {
            provider: id,
            base_url: pickString(card, ["base_url"]),
            api_key: pickString(card, ["api_key"]),
          }),
        );
        const models = asRows(result.models)
          .map((item) => pickString(item, ["id"]))
          .filter(Boolean);
        if (models.length) await patchCard(id, { models });
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setBusy("");
      }
    },
    [patchCard],
  );

  /** 测试连接：打这张卡自己的地址与密钥，不借当前生效那家。 */
  const testConn = useCallback(
    async (card: Obj): Promise<void> => {
      const id = pickString(card, ["id"]);
      setBusy("test:" + id);
      setError("");
      setNotice("");
      try {
        const result = asRecord(
          await callRawRpc("llm.test", {
            provider: id,
            model: modelsOf(card)[0] ?? "",
            base_url: pickString(card, ["base_url"]),
            api_key: pickString(card, ["api_key"]),
          }),
        );
        const latency = pickNumber(result, ["latency_ms"]) ?? 0;
        if (mounted.current) setTestDetail((current) => ({ ...current, [id]: result }));
        setNotice(t("llm.toolkit.tested", { latency }));
      } catch (caught) {
        setError(testErrorText(caught));
      } finally {
        if (mounted.current) setBusy("");
      }
    },
    [],
  );

  const anyAlive = useMemo(
    () => probed.some((service) => probeState(service) !== "offline" && probeState(service) !== "rejected"),
    [probed],
  );
  /** 探测跑完、一个活着的服务都没有：说明行换成「未检测到」那句。 */
  const localNone = !probing && probed.length > 0 && !anyAlive;

  return (
    <div className="llm-toolkit" data-mode={mode} data-testid="llm-toolkit">
      <div className="styles__cards">
        {/* DESIGN.md §2.1：设置卡片一律单行左右排布（左标题+说明、右操作）。
            此前挂 --stack 变体把按钮/徽标压到第二行左对齐，右半张卡空着。 */}
        <div className="styles__card">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("llm.toolkit.local.title")}</span>
            {/* DESIGN.md §2.1：说明只允许一行。未探到服务时用「未检测到」那句**顶替**默认说明，
                不叠第二行、也不另开一张无标题无控件的空卡。 */}
            <span
              className="styles__card-hint"
              data-testid={localNone ? "llm-probe-none" : undefined}
            >
              {localNone ? t("llm.toolkit.local.none") : t("llm.toolkit.local.hint")}
            </span>
          </span>
          <span className="styles__card-control">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => refreshSpin.trigger(probe)}
              disabled={probing}
              data-testid="llm-probe"
            >
              <Icon icon={RefreshCw} size={14} className={refreshSpin.spinClassName} />
              {probing ? t("onboard.llm.probing") : t("onboard.llm.probe")}
            </button>
          </span>
        </div>

        {probed.map((service) => {
          const state = probeState(service);
          const name = pickString(service, ["name"]);
          const models = asRows(service.models);
          const reason = pickString(service, ["error"]);
          return (
            <div
              className="styles__card"
              key={name || pickString(service, ["base_url"])}
              data-testid={"llm-probe-" + slugOf(name)}
            >
              <span className="styles__card-text">
                <span className="styles__card-title">{name}</span>
                <span className="styles__card-hint">
                  {state === "available"
                    ? t("onboard.llm.probeFound", { name, count: models.length })
                    : reason || t("onboard.llm.probeEmpty")}
                </span>
              </span>
              <span className="styles__card-control">
                <span className="wb-status-pill" data-tone={PROBE_TONE[state]}>
                  {t(PROBE_STATUS[state])}
                </span>
                {state === "available" ? (
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    onClick={() => void createFromProbe(service)}
                    disabled={Boolean(busy)}
                    data-testid={"llm-create-" + slugOf(name)}
                  >
                    <Icon icon={Zap} size={14} />
                    {t("onboard.llm.createAndEnable")}
                  </button>
                ) : null}
              </span>
            </div>
          );
        })}

      </div>

      <div className="llm-toolkit__head">
        <span className="styles__card-title">{t("llm.toolkit.providerList")}</span>
        <button
          type="button"
          /* 标准描边次级按钮：ghost 在 ark / exhibition 下表现不一致（浅色几乎无边无底、
             暗色对比度仅 1.05:1）。wb-button 基类自带 1px solid var(--line) + var(--panel-2) 底色。 */
          className="wb-button wb-button--secondary"
          onClick={() => setShowAdd((open) => !open)}
          data-testid="llm-add-toggle"
        >
          <Icon icon={Plus} size={14} />
          {t("llm.toolkit.addPreset")}
        </button>
      </div>

      {showAdd ? (
        <div className="llm-toolkit__presets">
          {PRESETS.map((preset) => (
            <button
              key={preset.key}
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => void createFromPreset(preset)}
              disabled={Boolean(busy)}
              data-testid={"llm-add-" + preset.key}
            >
              {t(preset.labelKey)}
            </button>
          ))}
        </div>
      ) : null}

      <div className="styles__cards">
        {providers.map((card) => {
          const id = pickString(card, ["id"]);
          const models = modelsOf(card);
          const options = models.map((model) => ({ value: model, label: model }));
          const active = id === activeId;
          const current = (active && activeModel) || models[0] || "";
          const slug = slugOf(id);
          /** 连通性测试的警告文案：`thinking_warning` 是对象，取它的 `message`。 */
          const detail = testDetail[id];
          const testWarning =
            pickString(asRecord(detail?.thinking_warning), ["message"]) || pickString(detail ?? {}, ["warning"]);
          return (
            <div className="settings-provider" key={id || pickString(card, ["name"])} data-testid={"llm-provider-" + slug}>
              <div className="settings-provider__head">
                <span className="settings-provider__name">{localizeProviderName(id, pickString(card, ["name"]))}</span>
                <span className="wb-status-pill" data-tone={active ? "ok" : "muted"}>
                  {active ? t("llm.toolkit.enabled") : t("llm.toolkit.disabled")}
                </span>
              </div>
              <label className="wb-field">
                <span className="wb-field__label">{t("llm.toolkit.baseUrl")}</span>
                <input
                  className="wb-input"
                  value={pickString(card, ["base_url"])}
                  onChange={(event) => {
                    const baseUrl = event.target.value;
                    setProviders((rows) =>
                      rows.map((item) => (pickString(item, ["id"]) === id ? { ...item, base_url: baseUrl } : item)),
                    );
                  }}
                  data-testid={"llm-base-url-" + slug}
                />
              </label>
              <label className="wb-field">
                <span className="wb-field__label">{t("llm.toolkit.apiKey")}</span>
                <input
                  className="wb-input"
                  type="password"
                  value={pickString(card, ["api_key"])}
                  onChange={(event) => {
                    const apiKey = event.target.value;
                    setProviders((rows) =>
                      rows.map((item) => (pickString(item, ["id"]) === id ? { ...item, api_key: apiKey } : item)),
                    );
                  }}
                  data-testid={"llm-api-key-" + slug}
                />
              </label>
              <div className="wb-field">
                <span className="wb-field__label">{t("llm.toolkit.model")}</span>
                <span className="wb-field__control">
                  <Select
                    value={current}
                    onValueChange={(value) => void selectModel(card, value)}
                    options={options}
                    ariaLabel={t("llm.toolkit.model")}
                    triggerTestId={"llm-model-" + slug}
                  />
                </span>
              </div>
              {/*
                进阶：执行档 / 关思考协议 / 并发 / 两档批大小 / JSON 模式 / 本地显卡。
                这些键属于 LlmProviderConfig，之前只有后端默认值、界面上没有任何入口，
                等于「配置存在但改不了」。默认收起，避免每张卡一屏全是数字。
              */}
              <div className="styles__card-text">
                <span className="styles__card-hint">
                  {t("llm.toolkit.advanced.summary", {
                    profile: tKey("llm.toolkit.profile." + (pickString(card, ["profile"]) || "cloud_standard")),
                    protocol: tKey(thinkingProtocolLabelKey(pickString(card, ["thinking_protocol"]) || "auto")),
                  })}
                </span>
              </div>
              <div className="settings-actions">
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  aria-expanded={showAdvanced[id] === true}
                  onClick={() => setShowAdvanced((current) => ({ ...current, [id]: current[id] !== true }))}
                  data-testid={"llm-provider-advanced-" + slug}
                >
                  {showAdvanced[id] === true ? t("llm.toolkit.advanced.hide") : t("llm.toolkit.advanced.show")}
                </button>
              </div>
              {showAdvanced[id] === true ? (
                <>
                  <div className="wb-field">
                    <span className="wb-field__label">{t("llm.toolkit.profile.title")}</span>
                    <span className="wb-field__control">
                      <Select
                        value={pickString(card, ["profile"]) || "cloud_standard"}
                        onValueChange={(value) => void patchCard(id, { profile: value })}
                        options={PROFILE_VALUES.map((value) => ({
                          value,
                          label: tKey("llm.toolkit.profile." + value),
                        }))}
                        ariaLabel={t("llm.toolkit.profile.title")}
                        triggerTestId={"llm-profile-" + slug}
                      />
                    </span>
                    <span className="wb-field__hint">{t("llm.toolkit.profile.hint")}</span>
                  </div>
                  <div className="wb-field">
                    <span className="wb-field__label">{t("llm.toolkit.thinkingProtocol.title")}</span>
                    <span className="wb-field__control">
                      <Select
                        value={pickString(card, ["thinking_protocol"]) || "auto"}
                        onValueChange={(value) => void patchCard(id, { thinking_protocol: value })}
                        options={THINKING_PROTOCOL_VALUES.map((value) => ({ value, label: t(thinkingProtocolLabelKey(value)) }))}
                        ariaLabel={t("llm.toolkit.thinkingProtocol.title")}
                        triggerTestId={"llm-thinking-protocol-" + slug}
                      />
                    </span>
                    <span className="wb-field__hint">{t("llm.toolkit.thinkingProtocol.hint")}</span>
                  </div>
                  <div className="wb-field">
                    <span className="wb-field__label">{t("llm.toolkit.localGpu.title")}</span>
                    <span className="wb-field__control">
                      <Select
                        value={card.local_gpu === true ? "true" : card.local_gpu === false ? "false" : "auto"}
                        onValueChange={(value) => void patchCard(id, { local_gpu: value === "auto" ? null : value === "true" })}
                        options={[
                          { value: "auto", label: t("llm.toolkit.localGpu.auto") },
                          { value: "true", label: t("llm.toolkit.localGpu.yes") },
                          { value: "false", label: t("llm.toolkit.localGpu.no") },
                        ]}
                        ariaLabel={t("llm.toolkit.localGpu.title")}
                        triggerTestId={"llm-local-gpu-" + slug}
                      />
                    </span>
                    <span className="wb-field__hint">{t("llm.toolkit.localGpu.hint")}</span>
                  </div>
                  <label className="wb-field wb-field--inline">
                    <span className="wb-field__label">{t("llm.toolkit.concurrency.title")}</span>
                    <span className="wb-field__control">
                      <input
                        className="wb-input wb-input--num"
                        type="number"
                        min={0}
                        max={32}
                        step={1}
                        value={pickNumber(card, ["concurrency"]) ?? 0}
                        onChange={(event) => {
                          const next = Number(event.target.value);
                          if (!Number.isFinite(next)) return;
                          void patchCard(id, { concurrency: Math.max(0, Math.min(32, Math.round(next))) });
                        }}
                        data-testid={"llm-concurrency-" + slug}
                      />
                    </span>
                    <span className="wb-field__hint">{t("llm.toolkit.concurrency.hint")}</span>
                  </label>
                  <label className="wb-field wb-field--inline">
                    <span className="wb-field__label">{t("llm.toolkit.optimizeBatch.title")}</span>
                    <span className="wb-field__control">
                      <input
                        className="wb-input wb-input--num"
                        type="number"
                        min={0}
                        max={80}
                        step={1}
                        value={pickNumber(card, ["optimize_batch_size"]) ?? 0}
                        onChange={(event) => {
                          const next = Number(event.target.value);
                          if (!Number.isFinite(next)) return;
                          void patchCard(id, { optimize_batch_size: Math.max(0, Math.min(80, Math.round(next))) });
                        }}
                        data-testid={"llm-optimize-batch-" + slug}
                      />
                    </span>
                    <span className="wb-field__hint">{t("llm.toolkit.optimizeBatch.hint")}</span>
                  </label>
                  <label className="wb-field wb-field--inline">
                    <span className="wb-field__label">{t("llm.toolkit.translateBatch.title")}</span>
                    <span className="wb-field__control">
                      <input
                        className="wb-input wb-input--num"
                        type="number"
                        min={0}
                        max={50}
                        step={1}
                        value={pickNumber(card, ["translate_batch_size"]) ?? 0}
                        onChange={(event) => {
                          const next = Number(event.target.value);
                          if (!Number.isFinite(next)) return;
                          void patchCard(id, { translate_batch_size: Math.max(0, Math.min(50, Math.round(next))) });
                        }}
                        data-testid={"llm-translate-batch-" + slug}
                      />
                    </span>
                    <span className="wb-field__hint">{t("llm.toolkit.translateBatch.hint")}</span>
                  </label>
                  <label className="wb-switch" aria-label={t("llm.toolkit.jsonMode.title")}>
                    <input
                      type="checkbox"
                      data-testid={"llm-json-mode-" + slug}
                      checked={card.json_mode === true}
                      onChange={(event) => void patchCard(id, { json_mode: event.target.checked })}
                    />
                    <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
                    <span className="styles__card-hint">{t("llm.toolkit.jsonMode.title")}</span>
                  </label>
                </>
              ) : null}

              {/*
                `thinking_warning` 是**对象**（`{code, message, ...}`）不是字符串：
                早先 `pickString(testDetail[id], ["thinking_warning"])` 拿到的是对象，
                被当成非空字符串塞进 React 子节点，运行期直接抛「Objects are not valid as a
                React child」；而且这个提示永远不会因为「其实没警告」而消失。
                这里显式取 `message`，退一步读老的扁平 `warning` 字符串。
              */}
              {testDetail[id] ? (
                <div className="styles__card-text" data-testid={"llm-test-detail-" + slug}>
                  <span className="styles__card-hint">
                    {t("llm.toolkit.testDetail", {
                      latency: pickNumber(testDetail[id], ["latency_ms"]) ?? 0,
                      reasoning: pickNumber(testDetail[id], ["reasoning_tokens"]) ?? 0,
                      model: pickString(testDetail[id], ["model"]) || "—",
                    })}
                  </span>
                  {testWarning ? (
                    <span className="styles__card-hint" data-testid={"llm-test-warning-" + slug}>
                      {testWarning}
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div className="settings-actions">
                <button
                  type="button"
                  className={active ? "wb-button wb-button--primary" : "wb-button wb-button--secondary"}
                  onClick={() => void patchCard(id, {})}
                  disabled={Boolean(busy)}
                  data-testid={"llm-provider-save-" + slug}
                >
                  <Icon icon={Save} size={14} />
                  {t("llm.toolkit.save")}
                </button>
                <FetchModelsButton slug={slug} disabled={Boolean(busy)} onFetch={() => fetchModels(card)} />
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  onClick={() => void testConn(card)}
                  disabled={Boolean(busy)}
                  data-testid={"llm-provider-test-" + slug}
                >
                  <Icon icon={Check} size={14} />
                  {busy === "test:" + id ? t("onboard.llm.testing") : t("onboard.llm.testConn")}
                </button>
                {active ? null : (
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    onClick={() => void activate(id)}
                    disabled={Boolean(busy)}
                    data-testid={"llm-provider-enable-" + slug}
                  >
                    {t("llm.toolkit.enable")}
                  </button>
                )}
                <button
                  type="button"
                  className="wb-button wb-button--ghost"
                  onClick={() => void remove(id)}
                  disabled={Boolean(busy)}
                  data-testid={"llm-provider-remove-" + slug}
                >
                  <Icon icon={Trash2} size={14} />
                  {t("llm.toolkit.remove")}
                </button>
              </div>
            </div>
          );
        })}
        {!loading && !providers.length ? (
          <div className="styles__card">
            <span className="styles__card-text">
              <span className="styles__card-hint">{t("llm.toolkit.empty")}</span>
            </span>
          </div>
        ) : null}
      </div>

      {notice ? (
        <div className="settings__saved" data-testid="llm-notice">
          {notice}
        </div>
      ) : null}
      {error ? <ErrorLine message={error} /> : null}
    </div>
  );
}
