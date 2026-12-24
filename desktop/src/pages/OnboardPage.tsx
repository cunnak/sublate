/**
 * OnboardPage.tsx —— 首次启动向导（四步闭环）。
 * ---------------------------------------------------------------------------
 * 状态只有一份真源：`app.onboard`（必须带 runtime: "electron"，否则后端按 webview2
 * 运行方式体检，会报一个壳里根本不存在的缺失项）。本页不自己推断「就绪」，
 * 只把后端那五个 step 投影成用户看得懂的四步——webview2 与 bili 不在向导里出现：
 * 前者在 Electron 壳下恒为 skipped，后者不阻塞（没登录也能本地导入素材）。
 *
 * 每一步的判定与动作都读后端那一步自己的 status / detail / action：
 *   · 第 1 步看 ffmpeg_source 的四态（configured / bundled / path / missing），
 *     只说「用的是哪一份」，不拿路径充当语义；
 *   · 第 2 步的下载/取消/选型全交给 AsrModelManager（它自己读 transcribe.model 并回读）；
 *     **底座不再单独成一步**：后端 STEP_IDS 里已经没有 cuda 了，显卡加速随模型下载
 *     一起装（model.download 是「装底座 + 下权重」二合一）。这一页只在第 2 步顶部
 *     用一行说清本机的加速现状，不堆教学废话。
 *   · 第 3 步的四态探测在 LlmProviderToolkit 里，本页只负责「没有密钥可以先跳过」；
 *   · 第 4 步导入示例素材后要把 project_id 写进 localStorage——ActiveProjectProvider
 *     只包住 WorkbenchShell，向导路由不在它下面，所以这里直接写存储键，
 *     而不是去调一个本页拿不到的 context。
 *
 * 收尾一律 app.onboard.done，然后回 #/。跳过也走同一条路（skipped=true）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Check, Download, FolderOpen, RefreshCw, Rocket } from "lucide-react";

import { t, useLocale, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { localizeOnboardStep, type JsonPrimitive } from "../i18n/semantics";
import { setLanguagePreference } from "../system/desktop-prefs";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
import {
  asRecord,
  asRows,
  ErrorLine,
  LoadingLine,
  PageFrame,
  pickString,
  StatusPill,
  type Obj,
} from "./business-shared";
import { AsrModelManager } from "../components/AsrModelManager";
import { LlmProviderToolkit } from "../components/LlmProviderToolkit";
import { BiliAccountCard } from "../components/BiliAccountCard";
import { Icon } from "../components/ui/Icon";
import { useRefreshSpin } from "../components/ui/useRefreshSpin";
import { parseRuntimeHardware } from "./asr-capabilities";
import { onboardReasonKey, parseRecommendedAsr, recommendAsrForLanguage } from "./onboard-asr";

/** 与 workspace/active-project.tsx 的 STORAGE_KEY 同一个键，故意不 import 常量：
 *  那个模块一 import 就带上整个 provider 的副作用，这里只需要一个字符串。 */
const ACTIVE_PROJECT_KEY = "wb.workspace.activeProject";

/** 动态拼出来的键（引擎名派生的推荐理由）编译期校验不到，走这个窄口子。 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}

interface WizardStep {
  key: string;
  titleKey: I18nKey;
  /** app.onboard 里对应的 step id；「完成」那一步没有后端步骤。 */
  stepId: string;
}

const STEPS: WizardStep[] = [
  { key: "ffmpeg", titleKey: "onboard.step.ffmpeg", stepId: "ffmpeg" },
  { key: "asr", titleKey: "onboard.step.asr", stepId: "model" },
  { key: "llm", titleKey: "onboard.step.llm", stepId: "llm" },
  { key: "bili", titleKey: "onboard.step.bili", stepId: "bili" },
  { key: "done", titleKey: "onboard.step.done", stepId: "" },
];

const STATUS_TONE: Record<string, "ok" | "warn" | "danger" | "muted"> = {
  ok: "ok",
  todo: "warn",
  missing: "danger",
  skipped: "muted",
  optional: "muted",
};

function readStepParams(raw: unknown): Record<string, JsonPrimitive> | null {
  return raw && typeof raw === "object" ? (raw as Record<string, JsonPrimitive>) : null;
}

/**
 * 后端步骤 → 标题 / 详情 / 提示三行文案。
 * S2 给了 *_code 就走字典（英文界面下不再漏后端中文），没给就回落原文。
 */
function stepText(step: Obj | null): { title: string; detail: string; hint: string } {
  if (!step) return { title: "", detail: "", hint: "" };
  return localizeOnboardStep({
    title: pickString(step, ["title"]),
    title_code: pickString(step, ["title_code"]),
    title_params: readStepParams(step.title_params),
    detail: pickString(step, ["detail"]),
    detail_code: pickString(step, ["detail_code"]),
    detail_params: readStepParams(step.detail_params),
    hint: pickString(step, ["hint"]),
    hint_code: pickString(step, ["hint_code"]),
    hint_params: readStepParams(step.hint_params),
  });
}

const STATUS_KEY: Record<string, I18nKey> = {
  ok: "onboard.status.ok",
  todo: "onboard.status.todo",
  missing: "onboard.status.missing",
  skipped: "onboard.status.skipped",
  optional: "onboard.status.optional",
};

function statusOf(step: Obj | null): string {
  const status = pickString(step ?? {}, ["status"]);
  return STATUS_KEY[status] ? status : "todo";
}

/** 顶层 ffmpeg_source 的四种取值各有各的说法：说「哪一份」，不拿路径顶替语义。 */
function ffmpegSourceText(source: string): string {
  if (source === "configured") return t("onboard.ffmpeg.source.configured");
  if (source === "bundled") return t("onboard.ffmpeg.source.bundled");
  if (source === "path") return t("onboard.ffmpeg.source.system");
  return t("onboard.ffmpeg.source.missing");
}

export function OnboardPage(): ReactNode {
  const [report, setReport] = useState<Obj | null>(null);
  /** 全站共享的刷新旋转：环境自检要打后端，转满一圈才算给过反馈。 */
  const refreshSpin = useRefreshSpin();
  const [hardware, setHardware] = useState<Obj | null>(null);
  const [index, setIndex] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");
  const [busy, setBusy] = useState<string>("");
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);
  const [imported, setImported] = useState<boolean>(false);
  /** 用户实际的识别语言（`transcribe.languages.current`）；空串 = 读不到，按界面语言推荐。 */
  const [recognitionLanguage, setRecognitionLanguage] = useState<string>("");
  const mounted = useRef<boolean>(true);

  const bridge = hasDesktopBridge();

  const load = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      if (!mounted.current) return;
      setLoading(false);
      setReport(null);
      return;
    }
    try {
      // runtime 必须是 electron：壳里体检不该报 webview2 缺失。
      const next = asRecord(await callRawRpc("app.onboard", { runtime: "electron" }));
      if (!mounted.current) return;
      setReport(next);
      setError("");
    } catch (caught) {
      if (!mounted.current) return;
      setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  const loadHardware = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
      const next = asRecord(await callRawRpc("transcribe.hardware"));
      if (!mounted.current) return;
      setHardware(next);
    } catch {
      /* 读不到硬件信息就不显示加速现状那一行，不把整页变成错误态 */
    }
  }, []);

  /**
   * 识别语言是真源：后端那份 `recommended_asr` 是按**界面语言**分流的，英文界面会推
   * Parakeet —— 而它不支持中文。读到用户实际的识别语言后整份覆盖。
   */
  const loadLanguage = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
      const next = asRecord(await callRawRpc("transcribe.languages"));
      if (!mounted.current) return;
      setRecognitionLanguage(pickString(next, ["current"]));
    } catch {
      /* 读不到就退回按界面语言推荐，不把向导变成错误态 */
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    void loadHardware();
    void loadLanguage();
    return () => {
      mounted.current = false;
    };
  }, [load, loadHardware, loadLanguage]);

  const steps = useMemo(() => asRows(report?.steps), [report]);

  const stepById = useCallback(
    (id: string): Obj | null => {
      if (!id) return null;
      return steps.find((item) => pickString(item, ["id"]) === id) ?? null;
    },
    [steps],
  );

  // 进度按「导轨上真有后端步骤的那几项」算：后端报的是 5 步（含 webview2 与 B 站登录），
  // 向导只显示 4 项，直接摊 5 步的数会让人对着 4 条导轨数不出来。
  const checkedSteps = useMemo(() => STEPS.filter((step) => step.stepId !== ""), []);
  const total = checkedSteps.length;
  const done = checkedSteps.filter((step) => statusOf(stepById(step.stepId)) === "ok").length;
  const ready = report?.ready === true;
  // 「没就绪」就用 total − done，跟左边那个分子同源；blocking 是后端「卡死你」的那几件，
  // 只用来判 ready，不再拿来当第二套计数。
  const pending = Math.max(0, total - done);
  const percent = total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0;
  /** 本地已经有可用模型：向导第 2 步的主按钮归「下一步」，下载一律降次级。 */
  const modelReady = statusOf(stepById("model")) === "ok";

  /** 收尾：先记 onboarded，再回工作台。跳过与走完是同一条路，只是 skipped 不同。 */
  const finish = useCallback(
    async (skipped: boolean): Promise<void> => {
      setError("");
      setBusy("finish");
      try {
        await callRawRpc("app.onboard.done", { skipped });
      } catch (caught) {
        if (mounted.current) setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setBusy("");
      }
      window.location.hash = "#/";
    },
    [],
  );

  const pickFfmpegDir = useCallback(async (): Promise<void> => {
    setError("");
    setNotice("");
    try {
      const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "dir" }));
      if (!picked.length) return;
      setBusy("ffmpeg");
      await callRawRpc("app.settings.put", { values: { storage: { ffmpeg_dir: picked[0] } } });
      if (!mounted.current) return;
      setNotice(t("onboard.ffmpeg.picked"));
      await load();
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setBusy("");
    }
  }, [load]);

  const clearFfmpegDir = useCallback(async (): Promise<void> => {
    setError("");
    setNotice("");
    setBusy("ffmpeg");
    try {
      // 空串＝交回安装包自带那份，不是「指一个空目录」。
      await callRawRpc("app.settings.put", { values: { storage: { ffmpeg_dir: "" } } });
      if (!mounted.current) return;
      setNotice(t("onboard.ffmpeg.cleared"));
      await load();
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setBusy("");
    }
  }, [load]);

  /**
   * 导入示例素材。第二次点同一个按钮时后端返回 imported=0 + skipped_reason，
   * project_id 不变——那是「已经导入过」，不是失败，所以照常点亮工作台。
   */
  const importDemo = useCallback(async (): Promise<void> => {
    setError("");
    setNotice("");
    setBusy("demo");
    try {
      const result = asRecord(await callRawRpc("app.demo.import"));
      if (!mounted.current) return;
      const projectId = pickString(result, ["project_id"]);
      if (projectId) {
        try {
          window.localStorage.setItem(ACTIVE_PROJECT_KEY, projectId);
        } catch {
          /* 存储不可用时仅当前会话生效 */
        }
        setImported(true);
      }
      await load();
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setBusy("");
    }
  }, [load]);

  const current = STEPS[Math.min(index, STEPS.length - 1)];
  /** 顶栏一键切语言：当前中文时显示 English，当前英文时显示简体中文。 */
  const locale = useLocale();
  const nextLocale = locale === "zh-CN" ? "en-US" : "zh-CN";

  function renderStep1(): ReactNode {
    const step = stepById("ffmpeg");
    const source = pickString(report ?? {}, ["ffmpeg_source"]);
    const text = stepText(step);
    const path = source === "missing" ? "" : text.detail;
    return (
      <>
        <p className="onboard__lead">{text.hint || t("onboard.ffmpeg.hint")}</p>
        <div className="onboard__fact" data-testid="onboard-ffmpeg-source">
          <span className="onboard__fact-text">{ffmpegSourceText(source)}</span>
          <StatusPill tone={STATUS_TONE[statusOf(step)]}>{t(STATUS_KEY[statusOf(step)])}</StatusPill>
          {source === "missing" || statusOf(step) !== "ok" ? (
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => void pickFfmpegDir()}
              disabled={busy === "ffmpeg"}
              data-testid="onboard-ffmpeg-quick-pick"
            >
              <Icon icon={FolderOpen} size={14} />
              {t("onboard.ffmpeg.pickDir")}
            </button>
          ) : null}
        </div>
        {path ? <span className="onboard__path wb-mono">{t("onboard.ffmpeg.source.path", { path })}</span> : null}
        <div className="onboard__actions">
          <button
            type="button"
            className="wb-button wb-button--ghost"
            onClick={() => setShowAdvanced((open) => !open)}
            data-testid="onboard-ffmpeg-advanced"
          >
            {t("onboard.ffmpeg.advanced")}
          </button>
        </div>
        {showAdvanced ? (
          <div className="onboard__actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => void pickFfmpegDir()}
              disabled={busy === "ffmpeg"}
              data-testid="onboard-ffmpeg-pick"
            >
              <Icon icon={FolderOpen} size={14} />
              {t("onboard.ffmpeg.pickDir")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--ghost"
              onClick={() => void clearFfmpegDir()}
              disabled={busy === "ffmpeg"}
              data-testid="onboard-ffmpeg-clear"
            >
              {t("onboard.ffmpeg.clearOverride")}
            </button>
          </div>
        ) : null}
      </>
    );
  }

  function renderStep2(): ReactNode {
    const hw = parseRuntimeHardware(hardware);
    /**
     * 一行说清加速现状：底座装没装、这次会不会吃到显卡。
     * 后端已经没有独立的 cuda 步骤，所以这一行必须自己把三种状态说准，
     * 而不是把「没装」和「没显卡」混成同一句。
     */
    const accelKey =
      hw.backendMode === "vulkan"
        ? "onboard.asr.accel.ready"
        : hw.backendMode === "cpu"
          ? "onboard.asr.accel.cpu"
          : hw.hasNvidia
            ? "onboard.asr.accel.willInstall"
            : "onboard.asr.accel.cpuAuto";
    /** 本地已经有可用模型时不能再催「先下载一个」——那句话在已就绪时是假话。 */
    /**
     * 推荐理由并成引导句下面的一行副标题：原先那张整块「本机推荐」卡片是一层多余边框，
     * 而模型行上已经有「推荐」徽标，信息量并不重复。
     */
    const recommended = parseRecommendedAsr(report?.recommended_asr);
    /** 有具体识别语言时，整份推荐按语言走，理由也必须换成「按识别语言」那一套文案。 */
    const langRec = recommendAsrForLanguage(recognitionLanguage);
    const basis = langRec ? "language" : "ui";
    const reasonEngine = langRec ? langRec.engine : (recommended?.engine ?? "");
    const reasonText = reasonEngine ? tKey(onboardReasonKey(reasonEngine, basis)) : "";
    return (
      <>
        <p className="onboard__lead">{t(modelReady ? "onboard.asr.leadReady" : "onboard.asr.hint")}</p>
        {reasonText ? (
          <span className="onboard__path" data-testid="onboard-asr-reason">
            {reasonText}
          </span>
        ) : null}
        <div className="onboard__fact" data-testid="onboard-asr-accel">
          <span className="onboard__fact-text">{t(accelKey)}</span>
        </div>
        {/*
          recommended_asr 原样透传：主推/备选/慢速预期都由 AsrModelManager 按当前
          识别语言派生（没有具体识别语言时才回落到界面语言），
          **后端那句中文 reason / note 一行都不渲染**。
        */}
        <AsrModelManager
          mode="onboard"
          recommendedAsr={report?.recommended_asr}
          recognitionLanguage={recognitionLanguage}
          stepReady={modelReady}
        />
      </>
    );
  }

  function renderStep3(): ReactNode {
    const llmPos = STEPS.findIndex((step) => step.key === "llm");
    return (
      <>
        <p className="onboard__lead">{t("onboard.llm.hint")}</p>
        <LlmProviderToolkit mode="onboard" onProvidersChanged={() => void load()} />
        <div className="onboard__actions">
          <button
            type="button"
            className="wb-button wb-button--ghost"
            onClick={() => setIndex(Math.min(STEPS.length - 1, llmPos + 1))}
            data-testid="onboard-llm-skip"
          >
            {t("onboard.llm.skipNoKey")}
          </button>
        </div>
      </>
    );
  }

  function renderBiliStep(): ReactNode {
    return (
      <>
        <p className="onboard__lead">{t("onboard.bili.hint")}</p>
        <BiliAccountCard mode="onboard" onStatusChange={() => void load()} />
      </>
    );
  }

  function renderStep4(): ReactNode {
    const available = report?.demo_available === true;
    return (
      <>
        <p className="onboard__lead">{t("onboard.done.hint")}</p>
        {available ? (
          <div className="onboard__actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => void importDemo()}
              disabled={busy === "demo"}
              data-testid="onboard-demo-import"
            >
              <Icon icon={Download} size={14} />
              {busy === "demo" ? t("onboard.done.importing") : t("onboard.done.importDemo")}
            </button>
            {imported ? <StatusPill tone="ok">{t("onboard.done.imported")}</StatusPill> : null}
          </div>
        ) : (
          <span className="onboard__path">{t("onboard.done.demoUnavailable")}</span>
        )}
      </>
    );
  }

  function renderBody(): ReactNode {
    if (current.key === "ffmpeg") return renderStep1();
    if (current.key === "asr") return renderStep2();
    if (current.key === "llm") return renderStep3();
    if (current.key === "bili") return renderBiliStep();
    return renderStep4();
  }

  return (
    <PageFrame testId="onboard-page" className="onboard">
      <div className="onboard__head">
        <div className="onboard__head-text">
          <h2 className="onboard__title">{t("onboard.wizard.title")}</h2>
          <span className="onboard__sub">{t("onboard.wizard.hint")}</span>
        </div>
        <div className="onboard__actions">
          <button
            type="button"
            className="wb-button wb-button--ghost"
            onClick={() => setLanguagePreference(nextLocale)}
            aria-label={t("onboard.lang.aria")}
            data-testid="onboard-lang-toggle"
          >
            {locale === "zh-CN" ? t("settings.language.enUS") : t("settings.language.zhCN")}
          </button>
          <button
            type="button"
            className="wb-button wb-button--ghost"
            onClick={() => refreshSpin.trigger(load)}
            disabled={loading}
            data-testid="onboard-retry"
          >
            <Icon icon={RefreshCw} size={14} className={refreshSpin.spinClassName} />
            {t("onboard.wizard.retry")}
          </button>
        </div>
      </div>

      {!bridge ? <div className="wb-page__notice">{t("onboard.wizard.runtimeElectron")}</div> : null}

      <div className="onboard__progress">
        <span className="onboard__progress-text" data-testid="onboard-progress">
          {t("onboard.wizard.progress", { done, total })}
        </span>
        <span className="onboard__progress-note">
          {/*
            * 「全部就绪」只在分子真的等于分母时印。后端 ready 只管卡死人的那几项，
            * 选填项（llm）还是 todo 时 ready 已经是真 —— 那时印「全部就绪」与
            * 正上方的「2 / 3 项就绪」直接打架。
            */}
          {ready && done >= total
            ? t("onboard.wizard.ready")
            : ready
              ? t("onboard.wizard.coreReady")
              : t("onboard.wizard.blocked", { count: pending })}
        </span>
        <div className="m2-progress" data-state={ready ? "completed" : "running"}>
          <span className="m2-progress__fill" style={{ width: percent + "%" }} />
        </div>
      </div>

      <div className="onboard__layout">
        <nav className="onboard__rail" aria-label={t("onboard.wizard.title")}>
          {STEPS.map((step, position) => {
            const stepObj = stepById(step.stepId);
            const rawStatus = stepObj ? statusOf(stepObj) : "todo";
            const status = step.key === "bili" && rawStatus === "missing" ? "optional" : rawStatus;
            return (
              <button
                key={step.key}
                type="button"
                className="onboard__rail-item"
                data-active={position === index}
                data-testid={"onboard-step-" + step.key}
                onClick={() => {
                  setNotice("");
                  setError("");
                  setIndex(position);
                }}
              >
                <span className="onboard__rail-index wb-mono">{position + 1}</span>
                <span className="onboard__rail-title">{t(step.titleKey)}</span>
                {step.stepId ? (
                  <span className="onboard__rail-status" data-tone={STATUS_TONE[status]}>
                    {/* 状态不是按钮：圆点 + 文字，没有描边，不伪装成可点的药丸。 */}
                    <span className="onboard__rail-status-dot" aria-hidden="true" />
                    {t(STATUS_KEY[status])}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        <section className="onboard__body" data-testid="onboard-body" data-step={current.key}>
          <header className="onboard__body-head">
            <h3 className="onboard__body-title">{stepText(stepById(current.stepId)).title || t(current.titleKey)}</h3>
          </header>
          <div className="onboard__body-main">
            {loading && !report ? <LoadingLine /> : renderBody()}
            {notice ? (
              <span className="settings__saved" data-testid="onboard-notice">
                {notice}
              </span>
            ) : null}
            {error ? <ErrorLine message={error} /> : null}
          </div>
        </section>
      </div>

      <div className="onboard__footer">
        <button
          type="button"
          className="wb-button wb-button--secondary"
          onClick={() => setIndex((value) => Math.max(0, value - 1))}
          disabled={index === 0}
          data-testid="onboard-back"
        >
          <Icon icon={ArrowLeft} size={14} />
          {t("onboard.wizard.back")}
        </button>
        <span className="wb-page__spacer" />
        <button
          type="button"
          className="wb-button wb-button--ghost"
          onClick={() => void finish(true)}
          disabled={busy === "finish"}
          data-testid="onboard-skip"
        >
          {t("onboard.wizard.skip")}
        </button>
        {index < STEPS.length - 1 ? (
          <button
            type="button"
            className={
              /* 第 2 步还没有可用模型时，主按钮是推荐那一档的「下载」；有了就把主按钮
                 还给「下一步」，一屏只留一枚实心主按钮。 */
              current.key === "asr" && !modelReady
                ? "wb-button wb-button--secondary"
                : "wb-button wb-button--primary"
            }
            onClick={() => setIndex((value) => Math.min(STEPS.length - 1, value + 1))}
            data-testid="onboard-next"
          >
            {t("onboard.wizard.next")}
            <Icon icon={ArrowRight} size={14} />
          </button>
        ) : (
          <button
            type="button"
            className="wb-button wb-button--primary"
            onClick={() => void finish(false)}
            disabled={busy === "finish"}
            data-testid="onboard-finish"
          >
            {imported ? <Icon icon={Rocket} size={14} /> : <Icon icon={Check} size={14} />}
            {t("onboard.done.enterWorkbench")}
          </button>
        )}
      </div>
    </PageFrame>
  );
}
