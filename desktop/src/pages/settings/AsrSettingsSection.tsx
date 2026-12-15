/**
 * AsrSettingsSection.tsx —— 设置页 · 语音识别（组 3）。
 * ---------------------------------------------------------------------------
 * 真实消费的 RPC：
 *   - transcribe.hardware  → 显卡 / CUDA 就绪 / 实际生效设备（活体探测，不是读配置猜）
 *   - transcribe.cuda.install → 有 N 卡但 CUDA 没就绪时的安装任务
 *   - transcribe.languages → 默认语言下拉的真实候选
 *   - app.settings.put → transcribe.{device,compute_type,language,vad,word_timestamps}
 *
 * **模型清单与下载源不在这里**：那两块归 <AsrModelManager>（它自己读 transcribe.models、
 * 自己写 transcribe.model / transcribe.model_mirror）。同一字段只允许一个写者，
 * 所以本组件只负责「跑哪台设备、用哪种精度、默认语言」这一半。
 */
import { useState, type ReactNode } from "react";
import { Cpu, RefreshCw } from "lucide-react";

import { AsrModelManager } from "../../components/AsrModelManager";
import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { Select } from "../../components/ui/Select";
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
 * 表单行：不再各自带一张卡的边框 —— 五项设置并成一张表，行间一条 1px 细线，
 * 每行约 46px 高。原来的五张卡把同一组设置切成了五个独立块。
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

export function AsrSettingsSection(): ReactNode {
  const settingsState = useAsyncData(async () => asRecord(await callRawRpc("app.settings.get")), []);
  const hardwareState = useAsyncData(async () => asRecord(await callRawRpc("transcribe.hardware")), []);
  const languagesState = useAsyncData(async () => asRecord(await callRawRpc("transcribe.languages")), []);

  const [busy, setBusy] = useState<string>("");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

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
   * 后端 `reason` 只在它比上面那三句 i18n 状态更具体时才值得印出来：
   * · 已就绪 → 状态行已经说了，不重复；
   * · 有 N 卡但一个 CUDA DLL 都没有 → `cudaMissing` 那句 + 旁边就是安装按钮，
   *   后端那句还写着「可在设置中一键安装」，印在设置页里既重复又自指，还会把裸中文漏进英文界面；
   * · 缺具体某个 DLL / nvidia-smi 探测异常 → 没有别的行能替代，保留。
   */
  const showHardwareReason = reason !== "" && !cudaReady && (!hasNvidia || cudaDlls.length > 0);

  const languageCurrent = pickString(languagesState.data ?? {}, ["current"]) || pickString(transcribe, ["language"]) || "auto";
  /**
   * 语种目录的真实形状是 `{code, label}` 对象数组（`infra/languages.catalog()`），
   * 不是字符串数组。早先这里按 `typeof item === "string"` 过滤，100 个语种被全数滤掉，
   * 下拉里只剩一个「自动检测」——用户以为产品不支持多语种。
   *
   * 口径：`code === ""` 是后端的「自动」，映射成下拉值 `auto`；显示用后端给的
   * 本地化 `label`（中文/英文名），不是把 code 直接摆出来。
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
  /** 常用语种 + 全量去重；"auto" 永远排第一（后端 current 允许空串，这里统一按自动显示）。 */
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

  return (
    <div className="settings__stack" data-testid="settings-asr">
      {message ? <span className="settings__saved" data-testid="settings-asr-message">{message}</span> : null}
      {error ? <ErrorLine message={error} /> : null}

      <div className="styles__cards">
        <div className="styles__card styles__card--stack" data-testid="settings-asr-hardware">
          <span className="styles__card-text">
            <span className="styles__card-title">
              {t("settings.asr.hardware.title")}
              {/* 状态不是按钮：放回标题旁做成 12px 圆点 + 文字，不再和「重新检测」并排成一颗可点的药丸。 */}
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
              {/* 实际与配置一致时不说「配置为 X」——那句括号只在两者真的不同的时候才有信息量。 */}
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
        <Row title={t("settings.asr.device.title")}>
          <Select
            value={deviceValue}
            onValueChange={(value) => patch({ device: value })}
            options={DEVICE_OPTIONS.map((value) => ({ value, label: tKey("settings.asr.device." + value) }))}
            ariaLabel={t("settings.asr.device.title")}
            triggerTestId="settings-asr-device"
          />
        </Row>
        <Row title={t("settings.asr.compute.title")} hint={t("settings.asr.compute.hint")}>
          <Select
            value={computeValue}
            onValueChange={(value) => patch({ compute_type: value })}
            options={COMPUTE_OPTIONS.map((value) => ({ value, label: tKey("settings.asr.compute." + value) }))}
            ariaLabel={t("settings.asr.compute.title")}
            triggerTestId="settings-asr-compute"
          />
        </Row>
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
      </div>

      <AsrModelManager mode="settings" />

      {hardwareState.error ? <ErrorLine message={hardwareState.error} /> : null}
      {languagesState.error ? <ErrorLine message={languagesState.error} /> : null}
      {settingsState.error ? <ErrorLine message={settingsState.error} /> : null}
    </div>
  );
}
