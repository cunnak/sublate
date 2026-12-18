/**
 * AsrSettingsSection.tsx —— 设置页 · 语音识别（组 3）。
 * ---------------------------------------------------------------------------
 * 真实消费的 RPC：
 *   - transcribe.hardware        → 底座 / 显卡加速现状（活体读盘，不是读配置猜）
 *   - transcribe.runtime.install → 安装 / 重装推理底座（起 runtime.install 任务）
 *   - transcribe.runtime.import  → 离线导入本地底座 .zip
 *   - transcribe.languages       → 默认语言下拉的真实候选
 *   - transcribe.models          → 只读 capabilities（设备 / 热词控件按它启停）
 *   - app.settings.put           → transcribe.{engine,device,language,vad,word_timestamps,hotwords}
 *
 * **模型清单与下载源不在这里**：那两块归 <AsrModelManager>（它自己读 transcribe.models、
 * 自己写 transcribe.model / transcribe.model_mirror）。同一字段只允许一个写者。
 *
 * **引擎选择只写 transcribe.engine**：模型归 AsrModelManager，这里绝不顺手改它。
 *
 * **计算精度那一行已经删掉了**：CrispASR 的量化在 GGUF 文件里，没有「推理时算成什么
 * 精度」这一档。留一个后端一律忽略的下拉就是空壳控件。设备收口成两项：能不能试加速
 * 由底座决定，引擎只需要知道「可以试加速」还是「只准用 CPU」。
 *
 * 能力驱动（决策 D5 第 4 条）：热词输入框能不能用，由当前生效引擎的 `capabilities`
 * 决定 —— Parakeet 明确 `supports_hotwords=false`，摆一个能打字但后端一律丢弃的
 * 文本框比不给更糟。
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Cpu, FolderOpen, RefreshCw } from "lucide-react";

import { AsrModelManager } from "../../components/AsrModelManager";
import { t, useLocale, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { localizeAsrLanguage, localizeJobStage, type JsonPrimitive } from "../../i18n/semantics";
import { callRawRpc } from "../../system/rpc";
import { resolvePickedPaths } from "../../system/pick-result";
import { Select } from "../../components/ui/Select";
import { useRefreshSpin } from "../../components/ui/useRefreshSpin";
import {
  ASR_DEVICE_IDS,
  ASR_ENGINE_IDS,
  coerceDevice,
  coerceEngine,
  evaluateHotwords,
  HOTWORDS_MAX_CHARS,
  HOTWORDS_MAX_ITEMS,
  hotwordsToText,
  parseAsrModelRows,
  parseRuntimeHardware,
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

const TERMINAL = ["succeeded", "failed", "canceled"];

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

/** 引擎侧的说明只有这三个键有词条；认不出的引擎走 `.unknown`。 */
function hotwordsNoteKey(engine: string): string {
  const known = ["qwen3-asr", "whisper", "auto"];
  return known.includes(engine) ? `asr.hotwords.note.${engine}` : "asr.hotwords.note.unknown";
}

function readStageParams(raw: unknown): Record<string, JsonPrimitive> | null {
  return raw && typeof raw === "object" ? (raw as Record<string, JsonPrimitive>) : null;
}

export function AsrSettingsSection(): ReactNode {
  const settingsState = useAsyncData(async () => asRecord(await callRawRpc("app.settings.get")), []);
  const hardwareState = useAsyncData(async () => asRecord(await callRawRpc("transcribe.hardware")), []);
  const languagesState = useAsyncData(async () => asRecord(await callRawRpc("transcribe.languages")), []);
  const modelsState = useAsyncData(async () => asRecord(await callRawRpc("transcribe.models")), []);

  const [busy, setBusy] = useState<string>("");
  /** 全站共享的刷新旋转：硬件重新检测要打后端，转满一圈才算给过反馈。 */
  const refreshSpin = useRefreshSpin();
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [hotwordsText, setHotwordsText] = useState<string>("");
  /** 每次改完 transcribe 配置 +1：让下方 <AsrModelManager> 重读，避免两块高亮不同步。 */
  const [settingsVersion, setSettingsVersion] = useState<number>(0);
  /** 底座安装任务：job.get 的真实进度与阶段，不是前端假进度条。 */
  const [runtimeJob, setRuntimeJob] = useState<string>("");
  const [runtimeProgress, setRuntimeProgress] = useState<number>(0);
  const [runtimeStage, setRuntimeStage] = useState<string>("");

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

  /** 底座安装任务轮询：和任务中心同一个 job.get 入口，取消走 job.cancel。 */
  useEffect(() => {
    if (!runtimeJob) return;
    const timer = window.setInterval(() => {
      void callRawRpc("job.get", { id: runtimeJob })
        .then((raw) => {
          const job = asRecord(raw);
          const status = pickString(job, ["status"]);
          setRuntimeProgress(pickNumber(job, ["progress"]) ?? 0);
          setRuntimeStage(
            localizeJobStage(pickString(job, ["stage"]), pickString(job, ["stage_code"]), readStageParams(job.stage_params)),
          );
          if (!TERMINAL.includes(status)) return;
          setRuntimeJob("");
          setRuntimeProgress(0);
          setRuntimeStage("");
          if (status === "failed") {
            setError(pickString(job, ["error_message"]) || t("err.UNKNOWN", { message: status }));
          } else if (status === "succeeded") {
            setMessage(t("settings.asr.runtime.done"));
          }
          hardwareState.reload();
        })
        .catch((caught: unknown) => {
          setRuntimeJob("");
          setRuntimeProgress(0);
          setRuntimeStage("");
          setError(resolveUnknownError(caught));
        });
    }, 1200);
    return () => {
      window.clearInterval(timer);
    };
    // hardwareState.reload 是稳定 useCallback；放进依赖会让轮询每帧重建。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeJob]);

  const startRuntimeInstall = (variant: string, force: boolean): void => {
    setBusy("runtime");
    setError("");
    setMessage("");
    void callRawRpc("transcribe.runtime.install", { variant, force })
      .then((raw) => {
        const result = asRecord(raw);
        const id = pickString(asRecord(result.job), ["id"]);
        if (!id) {
          hardwareState.reload();
          notify(t("settings.asr.runtime.ready"));
          return;
        }
        setRuntimeProgress(0);
        setRuntimeStage("");
        setRuntimeJob(id);
      })
      .catch(fail)
      .finally(() => setBusy(""));
  };

  const cancelRuntimeInstall = (): void => {
    const id = runtimeJob;
    if (!id) return;
    setRuntimeJob("");
    setRuntimeProgress(0);
    setRuntimeStage("");
    void callRawRpc("job.cancel", { id }).catch(fail);
  };

  /** 离线导入：选文件复用 fs.pick({ kind: "file" }) + resolvePickedPaths。 */
  const importRuntime = (): void => {
    setError("");
    setMessage("");
    void callRawRpc("fs.pick", { kind: "file" })
      .then(async (raw) => {
        const [path] = resolvePickedPaths(raw);
        if (!path) {
          notify(t("settings.asr.runtime.pickCanceled"));
          return;
        }
        setBusy("import");
        const result = asRecord(await callRawRpc("transcribe.runtime.import", { path, variant: "auto" }));
        hardwareState.reload();
        notify(t("settings.asr.runtime.imported", { variant: pickString(result, ["variant"]) || "—" }));
      })
      .catch(fail)
      .finally(() => setBusy(""));
  };

  const hardware = useMemo(() => parseRuntimeHardware(hardwareState.data), [hardwareState.data]);
  const vulkanUsable = hardware.runtimeInstalled.vulkan === true && !hardware.vulkanUnhealthy;
  const cpuUsable =
    hardware.runtimeInstalled.cpu === true || hardware.runtimeInstalled["cpu-legacy"] === true;
  const runtimePercent = Math.max(0, Math.min(100, Math.round(runtimeProgress * 100)));
  const runtimeGpu = hardware.vulkanGpus[0] || hardware.gpuName || "—";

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
      /* 后端只给中文 label：英文界面必须换成自己字典里的名字，否则下拉里会漏中文。 */
      rows.push({ value, label: code ? localizeAsrLanguage(code, label) || value : label || value });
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

  const deviceValue = coerceDevice(pickString(transcribe, ["device"]), "auto");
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

  const [hotwordsSaved, setHotwordsSaved] = useState<string>("");
  /**
   * 热词文本域只在设置真源换了对象时才重灌 —— 每次渲染都灌会把用户正在打的字冲掉。
   * 同一份文本也存进 hotwordsSaved，用来判断「保存热词」该不该亮。
   */
  useEffect(() => {
    const saved = (settingsState.data ?? {}) as Obj;
    const section = asRecord(saved.transcribe);
    const text = hotwordsToText(splitHotwords(section.hotwords));
    setHotwordsText(text);
    setHotwordsSaved(text);
  }, [settingsState.data]);
  /** 没改动就点不动的保存按钮：按不动本身就是「已经存好了」的信号。 */
  const hotwordsDirty = hotwordsText !== hotwordsSaved;

  /**
   * `auto` 档不做引擎侧硬拦：聚合出来的是「池里最严的那一份」（含根本没下载的 Qwen3
   * `hard_cut`），而后端 `_hotwords_for` 会按**实际落点引擎**安全裁剪，不会截断音频。
   * 拿最严值去锁死一个只装了 Whisper / Parakeet 的英文用户是纯误伤。
   */
  const hotwords = useMemo(
    () => evaluateHotwords(hotwordsText, control.capabilities, { isAuto: control.engine === "auto" }),
    [hotwordsText, control.capabilities, control.engine],
  );
  /** 当前引擎不吃热词（Parakeet）：输入与保存都禁用，并说明原因。 */
  const hotwordsDisabled = control.hotwordsEnabled === false;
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
    if (hotwordsDisabled) return;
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
        setHotwordsSaved(hotwordsToText(saved));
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
    () => ASR_DEVICE_IDS.map((value) => ({ value, label: tKey("settings.asr.device." + value) })),
    [locale],
  );

  const engineNote = control.noteKey ? tKey(control.noteKey) : "";
  const hotwordsNote = hotwordsDisabled ? "" : tKey(hotwordsNoteKey(control.engine));

  const modeText =
    hardware.backendMode === "vulkan"
      ? t("settings.asr.runtime.mode.vulkan", { gpu: runtimeGpu })
      : hardware.backendMode === "cpu"
        ? t("settings.asr.runtime.mode.cpu")
        : t("settings.asr.runtime.mode.none");
  const statusKey =
    hardware.backendMode === "vulkan"
      ? "settings.asr.runtime.status.vulkan"
      : hardware.backendMode === "cpu"
        ? "settings.asr.runtime.status.cpu"
        : "settings.asr.runtime.status.none";

  return (
    <div className="settings__stack" data-testid="settings-asr">
      {message ? <span className="settings__saved" data-testid="settings-asr-message">{message}</span> : null}
      {error ? <ErrorLine message={error} /> : null}

      <div className="styles__cards">
        <div className="styles__card styles__card--stack" data-testid="settings-asr-hardware">
          <span className="styles__card-text">
            <span className="styles__card-title">
              {t("settings.asr.runtime.title")}
              {/* 状态不是按钮：放回标题旁做成 12px 圆点 + 文字。 */}
              <span
                className="settings-asr__status"
                data-tone={hardware.backendMode === "vulkan" ? "ok" : hardware.backendMode === "none" ? "warn" : undefined}
                data-testid="settings-asr-runtime-status"
              >
                <span className="settings-asr__status-dot" aria-hidden="true" />
                {tKey(statusKey)}
              </span>
            </span>
            <span className="styles__card-hint" data-testid="settings-asr-runtime-mode">{modeText}</span>
            {hardware.runtimeVersion ? (
              <span className="styles__card-hint">
                {t("settings.asr.runtime.version", { version: hardware.runtimeVersion })}
              </span>
            ) : null}
            {hardware.vulkanUnhealthy ? (
              <span className="styles__card-hint settings-asr__hotwords-warn" data-testid="settings-asr-runtime-unhealthy">
                {t("settings.asr.runtime.unhealthy", {
                  reason: hardware.vulkanUnhealthyReason || t("statusbar.hardware.unknown"),
                })}
              </span>
            ) : null}
            {hardware.needsWarmupHint ? (
              <span className="styles__card-hint" data-testid="settings-asr-runtime-warmup">
                {t("settings.asr.runtime.warmup")}
              </span>
            ) : null}
            {runtimeJob ? (
              <>
                <span className="wb-mono" data-testid="settings-asr-runtime-progress">
                  {t("settings.asr.runtime.installing", { percent: runtimePercent })}
                </span>
                {runtimeStage ? (
                  <span className="styles__card-hint" data-testid="settings-asr-runtime-stage">{runtimeStage}</span>
                ) : null}
                <div className="m2-progress" data-state="running">
                  <span className="m2-progress__fill" style={{ width: runtimePercent + "%" }} />
                </div>
              </>
            ) : null}
          </span>
          {runtimeJob ? (
            /* 进行中只留「取消」：不摆一排点不动的死灰按钮。 */
            <span className="styles__card-control">
              <button
                type="button"
                className="wb-button wb-button--secondary"
                onClick={cancelRuntimeInstall}
                data-testid="settings-asr-runtime-cancel"
              >
                {t("settings.asr.runtime.cancel")}
              </button>
            </span>
          ) : (
            <span className="styles__card-control settings-asr__runtime-actions">
              {hardware.runtimeReady ? (
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  onClick={() => startRuntimeInstall("auto", true)}
                  disabled={busy !== ""}
                  data-testid="settings-asr-runtime-reinstall"
                >
                  <Cpu size={14} /> {t("settings.asr.runtime.reinstall")}
                </button>
              ) : (
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  onClick={() => startRuntimeInstall("auto", false)}
                  disabled={busy !== ""}
                  data-testid="settings-asr-runtime-install"
                >
                  <Cpu size={14} /> {t("settings.asr.runtime.install")}
                </button>
              )}
              {hardware.runtimeReady && !vulkanUsable ? (
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  onClick={() => startRuntimeInstall("vulkan", false)}
                  disabled={busy !== ""}
                  data-testid="settings-asr-runtime-vulkan"
                >
                  {t("settings.asr.runtime.installVulkan")}
                </button>
              ) : null}
              {hardware.runtimeReady && !cpuUsable ? (
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  onClick={() => startRuntimeInstall("cpu", false)}
                  disabled={busy !== ""}
                  data-testid="settings-asr-runtime-cpu"
                >
                  {t("settings.asr.runtime.installCpu")}
                </button>
              ) : null}
              <button
                type="button"
                className="wb-button wb-button--secondary"
                onClick={importRuntime}
                disabled={busy !== ""}
                data-testid="settings-asr-runtime-import"
              >
                <FolderOpen size={14} />
                {busy === "import" ? t("settings.asr.runtime.importing") : t("settings.asr.runtime.import")}
              </button>
              <button
                type="button"
                /* 「重新检测」是工具不是动作：无边幽灵按钮，与同卡的「重装运行时」同层，
                   把这一排读成「2 描边动作（安装 / 导入）+ 2 幽灵工具（重装 / 重新检测）」。 */
                className="wb-button wb-button--ghost"
                onClick={() => refreshSpin.trigger(hardwareState.reload)}
               data-testid="settings-asr-hardware-refresh"
             >
                <RefreshCw size={14} className={refreshSpin.spinClassName} /> {t("settings.asr.runtime.refresh")}
              </button>
            </span>
          )}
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
          <Row title={t("settings.asr.device.title")} hint={t("settings.asr.device.hint")}>
            <Select
              value={deviceValue}
              onValueChange={(value) => patch({ device: coerceDevice(value, "auto") })}
              options={deviceOptions}
              ariaLabel={t("settings.asr.device.title")}
              triggerTestId="settings-asr-device"
              disabled={!control.deviceEnabled}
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
            {hotwordsDisabled ? (
              <span
                className="styles__card-hint settings-asr__hotwords-warn"
                data-testid="settings-asr-hotwords-unsupported"
              >
                {t("asr.hotwords.unsupported", { engine: tKey(asrEngineLabelKey(control.engine)) })}
              </span>
            ) : null}
            <textarea
              className="settings-asr__hotwords-input"
              value={hotwordsText}
              onChange={(event) => setHotwordsText(event.target.value)}
              placeholder={t("settings.asr.hotwords.placeholder")}
              aria-label={t("settings.asr.hotwords.title")}
              rows={4}
              disabled={hotwordsDisabled}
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
                {/* 0 条时不印「还没有热词」——空文本框已经说明一切，再补一句是废话。
                    span 保留是为了不让「保存热词」在两种状态下左右跳。 */}
                {hotwords.items === 0 ? null : t("asr.hotwords.count", hotwordsCountVars)}
              </span>
              <button
                type="button"
                className="wb-button wb-button--secondary"
                onClick={saveHotwords}
                disabled={busy === "hotwords" || hotwords.blocked || hotwordsDisabled || !hotwordsDirty}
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
