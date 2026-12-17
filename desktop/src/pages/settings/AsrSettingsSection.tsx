/**
 * AsrSettingsSection.tsx —— 设置页 · 语音识别（组 3）。
 * ---------------------------------------------------------------------------
 * 真实消费的 RPC：
 *   - transcribe.hardware  → 显卡 / CUDA 就绪 / 实际生效设备（活体探测，不是读配置猜）
 *   - transcribe.cuda.install → 有 N 卡但 CUDA 没就绪时的安装任务
 *   - transcribe.languages → 默认语言下拉的真实候选
 *   - transcribe.models    → 只读 capabilities（设备 / 精度 / 热词控件按它启停）
 *   - app.settings.put → transcribe.{engine,device,compute_type,language,vad,word_timestamps,hotwords}
 *
 * **模型清单与下载源不在这里**：那两块归 <AsrModelManager>（它自己读 transcribe.models、
 * 自己写 transcribe.model / transcribe.model_mirror）。同一字段只允许一个写者。
 *
 * **引擎选择只写 transcribe.engine**：模型归 AsrModelManager，这里绝不顺手改它。
 *
 * 能力驱动（决策 D5 第 4 条）：设备 / 精度下拉能不能点，由当前生效引擎/模型的
 * `capabilities` 决定 —— 纯 CPU ONNX 引擎（Parakeet / Qwen3）给一个能点但完全无效的
 * 下拉就是空壳控件。
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Cpu, RefreshCw } from "lucide-react";

import { AsrModelManager } from "../../components/AsrModelManager";
import { t, useLocale, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { Select } from "../../components/ui/Select";
import {
  ASR_ENGINE_IDS,
  coerceEngine,
  evaluateHotwords,
  HOTWORDS_MAX_CHARS,
  HOTWORDS_MAX_ITEMS,
  hotwordsToText,
  parseAsrModelRows,
  resolveEngineControlState,
  resolveSettingsModelForEngine,
  splitHotwords,
} from "../asr-capabilities";
import { asrEngineLabelKey } from "../onboard-asr";
import {
  asRecord,
  ErrorLine,
  pickNumber,
  pickString,
  useAsyncData,
  type Obj,
} from "../business-shared";

/**
 * 动态键入口：键名在运行时拼出来（下拉选项、字段表、标签元数据），
 * 编译期校验不到。静态键一律直接用 t()；只有拼接键走这里。
 * 它不是第二套 i18n，也不能被静态键借用。
 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}

/**
 * 表单行：不再各自带一张卡的边框 —— 几项设置并成一张表，行间一条 1px 细线。
 */
function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }): ReactNode {
  return (
    <div className="settings-asr__row">
      <span className="styles__card-text">
        <span className="styles__card-title">{title}</span>
        {hint ? <span className="styles__card-hint">{hint}</span> : null}
      </span>
      <span className="styles__card-control">{children}</span>
    </div>
  );
}

function Toggle({ testId, checked, onChange, label }: { testId: string; checked: boolean; onChange: (next: boolean) => void; label: string }): ReactNode {
  return (
    <label className="wb-switch" aria-label={label}>
      <input type="checkbox" data-testid={testId} checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
    </label>
  );
}

const DEVICE_OPTIONS = ["auto", "cuda", "cpu"];
const COMPUTE_OPTIONS = ["auto", "float16", "int8_float16", "int8", "float32"];

/** 引擎侧的说明只有这四个键有词条；认不出的引擎走 `.unknown`。 */
function hotwordsNoteKey(engine: string): string {
  const known = ["qwen3-asr", "parakeet", "faster-whisper", "auto"];
  return known.includes(engine) ? `asr.hotwords.note.${engine}` : "asr.hotwords.note.unknown";
}

export function AsrSettingsSection(): ReactNode {
  const settingsState = useAsyncData(async () => asRecord(await callRawRpc("app.settings.get")), []);
  const hardwareState = useAsyncData(async () => asRecord(await callRawRpc("transcribe.hardware")), []);
  const languagesState = useAsyncData(async () => asRecord(await callRawRpc("transcribe.languages")), []);
  const modelsState = useAsyncData(async () => asRecord(await callRawRpc("transcribe.models")), []);

  const [busy, setBusy] = useState<string>("");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [hotwordsText, setHotwordsText] = useState<string>("");
  /** 每次改完 transcribe 配置 +1：让下方 <AsrModelManager> 重读，避免两块高亮不同步。 */
  const [settingsVersion, setSettingsVersion] = useState<number>(0);

  const transcribe = asRecord((settingsState.data ?? {}).transcribe);

  const notify = (text: string): void => {
    setError("");
    setMessage(text);
  };
  const fail = (caught: unknown): void => {
    setMessage("");
    setError(resolveUnknownError(caught));
  };

  /** 最小嵌套补丁：只提交本屏改到的 transcribe 键。 */
  const patch = (values: Obj): void => {
    void callRawRpc("app.settings.put", { values: { transcribe: values } })
      .then(() => {
        settingsState.reload();
        hardwareState.reload();
        notify(t("settings.saved"));
      })
      .catch(fail);
  };

  const installCuda = (): void => {
    setBusy("cuda");
    setError("");
    setMessage("");
    void callRawRpc("transcribe.cuda.install")
      .then(() => {
        notify(t("settings.asr.cuda.started"));
        hardwareState.reload();
      })
      .catch(fail)
      .finally(() => setBusy(""));
  };

  const hardware = hardwareState.data ?? {};
  const hasNvidia = hardware.has_nvidia === true;
  const cudaReady = hardware.cuda_ready === true;
  const gpuName = pickString(hardware, ["gpu_name"]);
  const effective = pickString(hardware, ["effective"]);
  const configuredDevice = pickString(hardware, ["configured"]);
  const cpuThreads = pickNumber(hardware, ["cpu_threads"]);
  const reason = pickString(hardware, ["reason"]);
  const cudaDlls = Array.isArray(hardware.cuda_dlls) ? hardware.cuda_dlls : [];
  /**
   * 后端 `reason` 只在它比上面那三句 i18n 状态更具体时才值得印出来。
   */
  const showHardwareReason = reason !== "" && !cudaReady && (!hasNvidia || cudaDlls.length > 0);

  const languageCurrent = pickString(languagesState.data ?? {}, ["current"]) || pickString(transcribe, ["language"]) || "auto";
  /**
   * 语种目录的真实形状是 `{code, label}` 对象数组（`infra/languages.catalog()`），
   * 不是字符串数组。`code === ""` 是后端的「自动」，映射成下拉值 `auto`。
   */
  const toLanguageRows = (raw: unknown): { value: string; label: string }[] => {
    if (!Array.isArray(raw)) return [];
    const rows: { value: string; label: string }[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const code = typeof record.code === "string" ? record.code : "";
      const label = typeof record.label === "string" ? record.label : "";
      const value = code || "auto";
      rows.push({ value, label: label || value });
    }
    return rows;
  };
  /** 常用语种 + 全量去重；"auto" 永远排第一。 */
  const languageOptions = (() => {
    const seen = new Set<string>();
    const rows: { value: string; label: string }[] = [{ value: "auto", label: t("settings.asr.language.auto") }];
    seen.add("auto");
    for (const item of [...toLanguageRows(languagesState.data?.common), ...toLanguageRows(languagesState.data?.all)]) {
      if (!item.value || seen.has(item.value)) continue;
      seen.add(item.value);
      rows.push(item);
    }
    return rows;
  })();

  const deviceValue = pickString(transcribe, ["device"]) || "auto";
  const computeValue = pickString(transcribe, ["compute_type"]) || "auto";
  const engineValue = coerceEngine(pickString(transcribe, ["engine"]), "auto");
  const modelValue = pickString(transcribe, ["model"]);

  const modelRows = useMemo(() => parseAsrModelRows((modelsState.data ?? {}).items), [modelsState.data]);
  const control = useMemo(
    () => resolveEngineControlState(modelRows, engineValue, modelValue),
    [modelRows, engineValue, modelValue],
  );

  /**
   * 切引擎：显式引擎下当前模型若不属于它，必须在**同一次** put 里把 model 一起改掉。
   *
   * 后端 `transcribe_start` 取 `payload.get("model") or cfg.transcribe.model`，
   * 配置里留一个不属于该引擎的模型 = 下次转录必报 VALIDATION（模型与所选引擎不匹配）。
   * 切回 `auto` 时不动 model（auto 由路由挑，配置里那份不参与自洽校验）。
   *
   * 声明在 `modelValue` / `modelRows` 之后：它读这两个绑定，写在前面只能靠闭包延后求值。
   */
  const changeEngine = (next: string): void => {
    const nextEngine = coerceEngine(next, "auto");
    const nextModel = resolveSettingsModelForEngine(modelRows, nextEngine, modelValue);
    const values: Obj = { engine: nextEngine };
    if (nextModel) values.model = nextModel;
    void callRawRpc("app.settings.put", { values: { transcribe: values } })
      .then(() => {
        settingsState.reload();
        hardwareState.reload();
        modelsState.reload();
        setSettingsVersion((current) => current + 1);
        notify(t("settings.saved"));
      })
      .catch(fail);
  };

  /**
   * 热词文本域只在设置真源换了对象时才重灌 —— 每次渲染都灌会把用户正在打的字冲掉。
   */
  useEffect(() => {
    const saved = (settingsState.data ?? {}) as Obj;
    const section = asRecord(saved.transcribe);
    setHotwordsText(hotwordsToText(splitHotwords(section.hotwords)));
  }, [settingsState.data]);

  /**
   * `auto` 档不做引擎侧硬拦：聚合出来的是「池里最严的那一份」（含根本没下载的 Qwen3
   * `hard_cut`），而后端 `_hotwords_for` 会按**实际落点引擎**安全裁剪，不会截断音频。
   * 拿最严值去锁死一个只装了 Whisper / Parakeet 的英文用户是纯误伤。
   */
  const hotwords = useMemo(
    () => evaluateHotwords(hotwordsText, control.capabilities, { isAuto: control.engine === "auto" }),
    [hotwordsText, control.capabilities, control.engine],
  );
  /** 计数条与配置层拦截：数字是配置层的 50 / 500。 */
  const hotwordsGlobalVars = {
    items: hotwords.items,
    maxItems: HOTWORDS_MAX_ITEMS,
    chars: hotwords.chars,
    maxChars: HOTWORDS_MAX_CHARS,
  };
  /** 引擎侧拦截与提示：数字必须是**该引擎自己的**上限（Qwen3 是 20 / 100，不是 50 / 500）。 */
  const hotwordsEngineVars = {
    items: hotwords.items,
    maxItems: hotwords.engineMaxItems,
    chars: hotwords.chars,
    maxChars: hotwords.engineMaxChars,
  };
  /**
   * 计数条口径：显式引擎一律印**该引擎真实上限**（否则「建议不超过 20 词」正下方
   * 会印出 `3 / 50 词`，自相矛盾）；只有 `auto` 回到配置层 50 / 500。
   * 引擎侧那一对永远 ≤ 配置层那一对（没声明时才回落），不会把口径放宽。
   */
  const hotwordsCountVars = control.engine === "auto" ? hotwordsGlobalVars : hotwordsEngineVars;

  /**
   * 保存热词：写完必须回读 —— settings_put 是全量 apply，
   * 只看请求发出去不算数；回读不一致时按失败报，不给「已保存」的假象。
   */
  const saveHotwords = (): void => {
    const words = splitHotwords(hotwordsText);
    setBusy("hotwords");
    setError("");
    setMessage("");
    void (async () => {
      try {
        await callRawRpc("app.settings.put", { values: { transcribe: { hotwords: words } } });
        const settings = asRecord(await callRawRpc("app.settings.get"));
        const saved = splitHotwords(asRecord(settings.transcribe).hotwords);
        if (saved.length !== words.length || saved.some((word, index) => word !== words[index])) {
          setError(t("settings.asr.hotwords.saveFailed"));
          return;
        }
        setHotwordsText(hotwordsToText(saved));
        settingsState.reload();
        notify(t("settings.asr.hotwords.saved", { items: saved.length }));
      } catch (caught) {
        fail(caught);
      } finally {
        setBusy("");
      }
    })();
  };

  const locale = useLocale();
  const engineOptions = useMemo(
    () => ASR_ENGINE_IDS.map((value) => ({ value, label: tKey(asrEngineLabelKey(value)) })),
    [locale],
  );
  const deviceOptions = useMemo(
    () => DEVICE_OPTIONS.map((value) => ({ value, label: tKey("settings.asr.device." + value) })),
    [locale],
  );
  const computeOptions = useMemo(
    () => COMPUTE_OPTIONS.map((value) => ({ value, label: tKey("settings.asr.compute." + value) })),
    [locale],
  );

  const engineNote = control.noteKey ? tKey(control.noteKey) : "";
  const hotwordsNote = tKey(hotwordsNoteKey(control.engine));

  return (
    <div className="settings__stack" data-testid="settings-asr">
      {message ? <span className="settings__saved" data-testid="settings-asr-message">{message}</span> : null}
      {error ? <ErrorLine message={error} /> : null}

      <div className="styles__cards">
        <div className="styles__card styles__card--stack" data-testid="settings-asr-hardware">
          <span className="styles__card-text">
            <span className="styles__card-title">
              {t("settings.asr.hardware.title")}
              {/* 状态不是按钮：放回标题旁做成 12px 圆点 + 文字。 */}
              <span className="settings-asr__status" data-tone={cudaReady ? "ok" : hasNvidia ? "warn" : "muted"}>
                <span className="settings-asr__status-dot" aria-hidden="true" />
                {cudaReady ? t("onboard.status.ok") : hasNvidia ? t("onboard.status.todo") : t("onboard.cuda.noNvidia")}
              </span>
            </span>
            <span className="styles__card-hint">
              {hasNvidia
                ? cudaReady
                  ? t("settings.asr.hardware.cudaReady", { gpu: gpuName || "—" })
                  : t("settings.asr.hardware.cudaMissing", { gpu: gpuName || "—" })
                : t("settings.asr.hardware.noNvidia")}
            </span>
            <span className="styles__card-hint">
              {t(
                effective && configuredDevice && effective === configuredDevice
                  ? "settings.asr.hardware.effective.same"
                  : "settings.asr.hardware.effective",
                {
                  effective: effective || "—",
                  configured: configuredDevice || "auto",
                  threads: cpuThreads ?? 0,
                },
              )}
            </span>
            {showHardwareReason ? <span className="styles__card-hint wb-mono">{reason}</span> : null}
          </span>
          <span className="styles__card-control">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => hardwareState.reload()}
              data-testid="settings-asr-hardware-refresh"
            >
              <RefreshCw size={14} /> {t("settings.asr.hardware.refresh")}
            </button>
            {hasNvidia && !cudaReady ? (
              <button
                type="button"
                className="wb-button wb-button--secondary"
                onClick={installCuda}
                disabled={busy === "cuda"}
                data-testid="settings-asr-cuda-install"
              >
                <Cpu size={14} /> {busy === "cuda" ? t("onboard.cuda.installing") : t("onboard.cuda.install")}
              </button>
            ) : null}
          </span>
        </div>

        <div className="settings-asr__rows">
        <Row title={t("settings.asr.engine.title")} hint={t("settings.asr.engine.hint")}>
          <Select
            value={engineValue}
            onValueChange={changeEngine}
            options={engineOptions}
            ariaLabel={t("settings.asr.engine.title")}
            triggerTestId="settings-asr-engine"
          />
        </Row>
        {/* 禁用原因统一只在下面的 settings-asr__note 出现一次；这里不再重复贴整句。 */}
        <Row title={t("settings.asr.device.title")}>
          <Select
            value={deviceValue}
            onValueChange={(value) => patch({ device: value })}
            options={deviceOptions}
            ariaLabel={t("settings.asr.device.title")}
            triggerTestId="settings-asr-device"
            disabled={!control.deviceEnabled}
          />
        </Row>
        <Row
          title={t("settings.asr.compute.title")}
          hint={control.computeEnabled ? t("settings.asr.compute.hint") : undefined}
        >
          <Select
            value={computeValue}
            onValueChange={(value) => patch({ compute_type: value })}
            options={computeOptions}
            ariaLabel={t("settings.asr.compute.title")}
            triggerTestId="settings-asr-compute"
            disabled={!control.computeEnabled}
          />
        </Row>
        {engineNote ? (
          <div className="settings-asr__note" data-testid="settings-asr-engine-note">
            {engineNote}
          </div>
        ) : null}
        <Row title={t("settings.asr.language.title")} hint={t("settings.asr.language.hint")}>
          <Select
            value={languageCurrent || "auto"}
            onValueChange={(value) => patch({ language: value })}
            options={languageOptions}
            ariaLabel={t("settings.asr.language.title")}
            triggerTestId="settings-asr-language"
          />
        </Row>
        <Row title={t("settings.asr.vad.title")} hint={t("settings.asr.vad.hint")}>
          <Toggle
            testId="settings-asr-vad"
            checked={transcribe.vad !== false}
            onChange={(next) => patch({ vad: next })}
            label={t("settings.asr.vad.title")}
          />
        </Row>
        <Row title={t("settings.asr.words.title")} hint={t("settings.asr.words.hint")}>
          <Toggle
            testId="settings-asr-words"
            checked={transcribe.word_timestamps !== false}
            onChange={(next) => patch({ word_timestamps: next })}
            label={t("settings.asr.words.title")}
          />
        </Row>
        </div>

        <div className="styles__card styles__card--stack settings-asr__hotwords" data-testid="settings-asr-hotwords">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.asr.hotwords.title")}</span>
            {/* 顶部说明压成一行：通用提示与引擎备注是同一级，不许堆成两行。 */}
            <span className="styles__card-hint settings-asr__hotwords-hint">
              {t("settings.asr.hotwords.hint")}
              {hotwordsNote ? (
                <>
                  {" · "}
                  <span data-testid="settings-asr-hotwords-note">{hotwordsNote}</span>
                </>
              ) : null}
            </span>
          </span>
          <span className="styles__card-control settings-asr__hotwords-control">
            <textarea
              className="settings-asr__hotwords-input"
              value={hotwordsText}
              onChange={(event) => setHotwordsText(event.target.value)}
              placeholder={t("settings.asr.hotwords.placeholder")}
              aria-label={t("settings.asr.hotwords.title")}
              rows={4}
              data-testid="settings-asr-hotwords-input"
            />
            {hotwords.blocked ? (
              <span className="styles__card-hint settings-asr__hotwords-error" role="alert" data-testid="settings-asr-hotwords-blocked">
                {t(
                  hotwords.blockReason === "engine"
                    ? "asr.hotwords.blocked.engine"
                    : "asr.hotwords.blocked.global",
                  hotwords.blockReason === "engine" ? hotwordsEngineVars : hotwordsGlobalVars,
                )}
              </span>
            ) : hotwords.warnKind ? (
              <span className="styles__card-hint settings-asr__hotwords-warn" data-testid="settings-asr-hotwords-warn">
                {tKey("asr.hotwords.warn." + hotwords.warnKind, hotwordsEngineVars)}
              </span>
            ) : null}
            {/* 计数条与按钮同一行左右分布：按钮按内容宽度右对齐，不许拉满整卡宽。 */}
            <span className="settings-asr__hotwords-footer">
              <span
                className="styles__card-hint settings-asr__hotwords-count"
                data-testid="settings-asr-hotwords-count"
                data-over={hotwords.blocked ? "true" : "false"}
              >
                {hotwords.items === 0
                  ? t("settings.asr.hotwords.empty")
                  : t("asr.hotwords.count", hotwordsCountVars)}
              </span>
              <button
                type="button"
                className="wb-button wb-button--secondary"
                onClick={saveHotwords}
                disabled={busy === "hotwords" || hotwords.blocked}
                data-testid="settings-asr-hotwords-save"
              >
                {t("settings.asr.hotwords.save")}
              </button>
            </span>
          </span>
        </div>
      </div>

      <AsrModelManager
        mode="settings"
        settingsVersion={settingsVersion}
        onSettingsChanged={() => {
          settingsState.reload();
          hardwareState.reload();
          modelsState.reload();
        }}
      />

      {hardwareState.error ? <ErrorLine message={hardwareState.error} /> : null}
      {languagesState.error ? <ErrorLine message={languagesState.error} /> : null}
      {modelsState.error ? <ErrorLine message={modelsState.error} /> : null}
      {settingsState.error ? <ErrorLine message={settingsState.error} /> : null}
    </div>
  );
}
