/**
 * TranscribeDialog.tsx —— 双入口转录弹窗（Sublate Parity B2 · #3，Phase 4B 扩引擎与热词）。
 * ---------------------------------------------------------------------------
 * 两个入口共用这一个弹窗：
 *   ① 素材库（列表工具栏批量 / 右侧详情单条 / 右键菜单）；
 *   ② 字幕台（没有项目时的空态、已有项目的「重新转录」）。
 *
 * 四条硬约束（都来自后端 transcribe_start 的真实语义）：
 *   ① 一个项目一个任务 —— 所以这里传的是 project_ids 数组，不造批量父任务；
 *   ② 模型 / 语言 / 引擎留空 = 跟随全局设置（后端 payload 里就是空串，不是 null）；
 *   ③ 这里绝不写 app.settings.put —— 弹窗里的选择只作用于本次请求，
 *      改全局设置是设置页的事，弹窗偷偷改配置会让用户下次莫名其妙；
 *   ④ 引擎与模型必须匹配 —— 后端对错配报 VALIDATION，而错配一旦进了队列就是一条
 *      「识别崩了」的假失败。所以模型下拉按所选引擎过滤，切换引擎时把不兼容的模型清掉。
 *
 * 热词三态（与后端 `hotwords: list[str] | str | None` 一一对应）：
 *   · 文本域留空          → 不传（null），沿用全局；
 *   · 文本域有内容        → 覆盖成这一份；
 *   · 勾了「本次不用热词」→ 传 []，显式清空（配置里那份不会再补回来）。
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { AlertTriangle, Mic, X } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { Select } from "../../components/ui/Select";
import { t, useLocale, type I18nKey } from "../../i18n";
import { localizeAsrLanguage, localizeAsrModel } from "../../i18n/semantics";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { asRecord, asRows, ErrorLine, pickNumber, pickString } from "../business-shared";
import {
  ASR_ENGINE_IDS,
  coerceEngine,
  evaluateHotwords,
  HOTWORDS_MAX_CHARS,
  HOTWORDS_MAX_ITEMS,
  isModelInEngine,
  parseAsrModelRows,
  parseRuntimeHardware,
  resolveEngineControlState,
  resolveDialogModelForEngine,
  rowsForEngine,
  splitHotwords,
  type AsrModelRow,
} from "../asr-capabilities";
import { asrEngineLabelKey } from "../onboard-asr";
import { buildTranscribeStartParams, countOverwriteTargets } from "../subtitle-logic";

/** 弹窗要的最小项目投影；hasTranscript 只用来算「会覆盖几条」。 */
export interface TranscribeTarget {
  id: string;
  title: string;
  hasTranscript: boolean;
}

export interface TranscribeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targets: TranscribeTarget[];
  /** 是否默认勾选「忽略缓存，强制重新转录」（字幕台已有字幕「重新转录」入口传 true）。 */
  defaultForce?: boolean;
  /** count = 真正提交的任务数，skipped = 后端跳过的条数（项目不存在 / 还在下载）。 */
  onStarted: (count: number, skipped: number) => void;
}

interface LanguageOption {
  code: string;
  label: string;
}

/** 动态拼出来的键（引擎名、说明键）编译期校验不到，走这个窄口子。 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}

function hotwordsNoteKey(engine: string): string {
  const known = ["qwen3-asr", "whisper", "auto"];
  return known.includes(engine) ? `asr.hotwords.note.${engine}` : "asr.hotwords.note.unknown";
}

export function TranscribeDialog({
  open,
  onOpenChange,
  targets,
  defaultForce = false,
  onStarted,
}: TranscribeDialogProps): ReactNode {
  const [rows, setRows] = useState<AsrModelRow[]>([]);
  const [globalModel, setGlobalModel] = useState<string>("");
  const [globalEngine, setGlobalEngine] = useState<string>("");
  const [globalHotwords, setGlobalHotwords] = useState<string[]>([]);
  const [languages, setLanguages] = useState<LanguageOption[]>([]);
  const [globalLanguage, setGlobalLanguage] = useState<string>("");
  /** 后端给的全局语言中文名；只在字典查不到时当 `localizeAsrLanguage` 的回退。 */
  const [globalLanguageLabel, setGlobalLanguageLabel] = useState<string>("");
  /** 机器级真实加速模式（backend_mode）+ 实际生效设备（effective）。 */
  const [accelerator, setAccelerator] = useState<{ mode: string; effective: string }>({
    mode: "none",
    effective: "",
  });
  const [engine, setEngine] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [language, setLanguage] = useState<string>("");
  const [vad, setVad] = useState<boolean>(true);
  const [words, setWords] = useState<boolean>(true);
  const [force, setForce] = useState<boolean>(Boolean(defaultForce));
  const [hotwordsText, setHotwordsText] = useState<string>("");
  const [hotwordsIgnored, setHotwordsIgnored] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  const projectIds = useMemo(
    () => targets.map((item) => item.id).filter((id) => Boolean(id)),
    [targets],
  );

  /**
   * 覆盖条数用纯逻辑算（countOverwriteTargets 两种键拼写都认）。
   */
  const overwrite = useMemo(
    () => countOverwriteTargets(targets.map((item) => ({ has_transcript: item.hasTranscript }))),
    [targets],
  );

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setForce(Boolean(defaultForce));
    setLoading(true);
    setError("");
    void (async () => {
      try {
        const modelRaw = asRecord(await callRawRpc("transcribe.models"));
        const languageRaw = asRecord(await callRawRpc("transcribe.languages"));
        if (!alive) return;
        setRows(parseAsrModelRows(modelRaw.items));
        setGlobalModel(pickString(modelRaw, ["current"]));
        setGlobalEngine(coerceEngine(pickString(modelRaw, ["engine"]), "auto"));
        setGlobalHotwords(splitHotwords(modelRaw.hotwords));
        const options = asRows(languageRaw.all)
          .map((item) => ({
            code: pickString(item, ["code"]),
            label: pickString(item, ["label"]),
          }))
          .filter((item) => Boolean(item.code));
        setLanguages(options);
        setGlobalLanguage(pickString(languageRaw, ["current"]));
        setGlobalLanguageLabel(options.find((item) => item.code === pickString(languageRaw, ["current"]))?.label ?? "");
        try {
          const hardware = asRecord(await callRawRpc("transcribe.hardware"));
          if (alive) {
            setAccelerator({
              mode: parseRuntimeHardware(hardware).backendMode,
              effective: pickString(hardware, ["effective"]),
            });
          }
        } catch {
          if (alive) setAccelerator({ mode: "none", effective: "" });
        }
      } catch (caught) {
        if (alive) setError(resolveUnknownError(caught));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [open, defaultForce]);

  /**
   * 引擎与模型错配会被后端 VALIDATION 拒，而且后端**不会替我们挑模型**：
   * `payload.get("model") or cfg.transcribe.model` 会落回全局那份（默认 large-v3-turbo），
   * 显式选 qwen3-asr 却留空模型 = 必报 VALIDATION。
   * 所以这里只在「全局模型确实属于该引擎」时才允许留空跟随全局，
   * 否则必须落到该引擎自己的模型上（见 resolveDialogModelForEngine）。
   */
  useEffect(() => {
    setModel((current) => resolveDialogModelForEngine(rows, engine, current, globalModel));
  }, [rows, engine, globalModel]);

  /** 能力说明按「实际会跑的引擎」算：选「跟随全局」时生效的是全局引擎。 */
  const effectiveEngine = engine || globalEngine || "auto";
  const control = useMemo(
    () => resolveEngineControlState(rows, effectiveEngine, model || globalModel),
    [rows, effectiveEngine, model, globalModel],
  );

  /**
   * 顶部算力胶囊显示**真实加速模式**（Vulkan 加速 / CPU 模式 / 自动），不再印 CUDA：
   * 显卡加速由推理底座自带的 Vulkan 决定，`backend_mode` 才是「这次会不会吃到显卡」的真源。
   *
   * 两种情况必须压成 CPU：引擎自己不吃显卡（deviceEnabled=false），或用户全局配置
   * 就是「仅 CPU」——那时即使底座装了 Vulkan，这次请求也不会用它。
   */
  const rawMode =
    control.deviceEnabled === false || accelerator.effective === "cpu" ? "cpu" : accelerator.mode;

  const locale = useLocale();
  const engineOptions = useMemo(
    () => [
      {
        value: "",
        label: t("transcribe.engine.follow", {
          name: tKey(asrEngineLabelKey(coerceEngine(globalEngine, "auto"))),
        }),
      },
      ...ASR_ENGINE_IDS.map((value) => ({ value, label: tKey(asrEngineLabelKey(value)) })),
    ],
    [locale, globalEngine],
  );

  /**
   * 「跟随全局」这一项只在全局模型确实属于所选引擎时才提供 ——
   * 否则选它等于把一个必然 VALIDATION 的组合送出去。
   */
  const canFollowGlobal =
    engine === "" || engine === "auto" || isModelInEngine(rows, globalModel, engine);
  const modelOptions = useMemo(
    () => [
      ...(canFollowGlobal
        ? [
            {
              value: "",
              label: t("transcribe.model.follow", {
                name: globalModel || t("transcribe.model.unknown"),
              }),
            },
          ]
        : []),
      ...rowsForEngine(rows, engine).map((row) => {
        const localized = localizeAsrModel(row);
        return { value: row.name, label: localized.label || row.name };
      }),
    ],
    [rows, engine, globalModel, locale, canFollowGlobal],
  );

  const languageOptions = useMemo(
    () => [
      {
        value: "",
        label: globalLanguage
          ? t("transcribe.language.follow", { name: localizeAsrLanguage(globalLanguage, globalLanguageLabel) })
          : t("transcribe.language.auto"),
      },
      ...languages.map((item) => ({
        value: item.code,
        label: localizeAsrLanguage(item.code, item.label) || item.code,
      })),
    ],
    [languages, globalLanguage, globalLanguageLabel, locale],
  );

  /**
   * `auto` 档不做引擎侧硬拦：聚合出来的是「池里最严的那一份」（含没下载的 Qwen3），
   * 而后端会按实际落点引擎安全裁剪。拿最严值锁死一个只装了 Whisper 的用户是纯误伤。
   */
  /**
   * 全局一条热词都没有时「忽略全局热词」不渲染，残留的 true 必须失效 ——
   * 否则文本框会被无声禁用、提交还会发一份空数组，而界面上没有任何解释。
   */
  const hotwordsCleared = hotwordsIgnored && globalHotwords.length > 0;
  const hotwords = useMemo(
    () =>
      evaluateHotwords(hotwordsCleared ? [] : hotwordsText, control.capabilities, {
        isAuto: control.engine === "auto",
      }),
    [hotwordsCleared, hotwordsText, control.capabilities, control.engine],
  );
  /** 当前引擎不吃热词（Parakeet）：文本框与「本次不用热词」都禁用，提交时也不发这份热词。 */
  const hotwordsDisabled = control.hotwordsEnabled === false;
  /** 计数条与配置层拦截：数字是配置层的 50 / 500。 */
  const hotwordsGlobalVars = {
    items: hotwords.items,
    maxItems: HOTWORDS_MAX_ITEMS,
    chars: hotwords.chars,
    maxChars: HOTWORDS_MAX_CHARS,
  };
  /** 引擎侧拦截与提示：数字必须是**该引擎自己的**上限，否则会出现「超过 50 词，当前 21 词」。 */
  const hotwordsEngineVars = {
    items: hotwords.items,
    maxItems: hotwords.engineMaxItems,
    chars: hotwords.chars,
    maxChars: hotwords.engineMaxChars,
  };
  const hotwordsNote = hotwordsDisabled ? "" : tKey(hotwordsNoteKey(control.engine));
  const engineNote = control.noteKey ? tKey(control.noteKey) : "";

  const submit = (): void => {
    if (submitting || !projectIds.length || (!hotwordsDisabled && hotwords.blocked)) return;
    setSubmitting(true);
    setError("");
    void (async () => {
      try {
        /**
         * 热词三态在组参数那一刻才定：
         * 勾了清空 → []；文本域有内容 → 那一份；两者都没有 → null（沿用全局）。
         * **引擎不吃热词时一律发 null**：把一份后端必然丢弃的热词塞进载荷，
         * 只会让「这次没生效」变成一个查不出来的差异。
         */
        const override: string[] | null = hotwordsDisabled
          ? null
          : hotwordsCleared
            ? []
            : splitHotwords(hotwordsText).length
              ? splitHotwords(hotwordsText)
              : null;
        // 参数形状的唯一 owner 是纯逻辑层：空串代表「跟随全局」，null 代表「没表态」。
        const params = buildTranscribeStartParams({
          projectIds,
          model,
          language,
          engine,
          hotwords: override,
          vad,
          wordTimestamps: words,
          force,
        });
        const raw = asRecord(await callRawRpc("transcribe.start", params));
        const count = pickNumber(raw, ["count"]) ?? projectIds.length;
        const skipped = asRows(raw.skipped).length;
        onStarted(count, skipped);
        onOpenChange(false);
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        setSubmitting(false);
      }
    })();
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="wb-dialog__overlay" />
        <DialogPrimitive.Content
          className="wb-dialog__content wb-dialog__content--wide"
          data-testid="transcribe-dialog"
        >
          <div className="wb-dialog__header">
            <DialogPrimitive.Title className="wb-dialog__title">
              {t("transcribe.title")}
            </DialogPrimitive.Title>
            <DialogPrimitive.Description className="wb-dialog__description">
              {t("transcribe.desc")}
            </DialogPrimitive.Description>
          </div>

          <div className="wb-dialog__body">
            <div className="wb-transcribe-body">
              <div className="wb-transcribe-scope" data-testid="transcribe-scope">
                <span className="wb-mono">
                  {t("transcribe.scope", { count: projectIds.length })}
                </span>
                {/* 三档标签走字典：全大写像调试输出，「算力 VULKAN」更是不通顺的中文。 */}
                <span className="wb-page__stat" data-testid="transcribe-device-stat">
                  ·{" "}
                  {t(
                    rawMode === "vulkan"
                      ? "transcribe.device.vulkan"
                      : rawMode === "cpu"
                        ? "transcribe.device.cpu"
                        : "transcribe.device.auto",
                  )}
                </span>
              </div>

              {overwrite > 0 ? (
                <div className="wb-transcribe-warn" data-testid="transcribe-overwrite" role="alert">
                  <Icon icon={AlertTriangle} size={14} className="wb-transcribe-warn__icon" />
                  <span>{t("transcribe.overwrite", { count: overwrite })}</span>
                </div>
              ) : null}

              <label className="wb-field">
                <span className="wb-field__label">{t("transcribe.engine")}</span>
                <Select
                  value={engine}
                  onValueChange={setEngine}
                  options={engineOptions}
                  ariaLabel={t("transcribe.engine")}
                  triggerTestId="transcribe-engine"
                />
                {engineNote ? (
                  <span className="wb-field__hint" data-testid="transcribe-engine-hint">
                    {engineNote}
                  </span>
                ) : null}
              </label>

              <label className="wb-field">
                <span className="wb-field__label">{t("transcribe.model")}</span>
                <Select
                  value={model}
                  onValueChange={setModel}
                  options={modelOptions}
                  ariaLabel={t("transcribe.model")}
                  triggerTestId="transcribe-model"
                />
                <span className="wb-field__hint">
                  {force
                    ? t("transcribe.cache.forceHint")
                    : engine
                      ? t("transcribe.engine.hint")
                      : t("transcribe.cache.hint")}
                </span>
              </label>

              <label className="wb-field">
                <span className="wb-field__label">{t("transcribe.language")}</span>
                <Select
                  value={language}
                  onValueChange={setLanguage}
                  options={languageOptions}
                  ariaLabel={t("transcribe.language")}
                  triggerTestId="transcribe-language"
                />
              </label>

              <div className="wb-field">
                <span className="wb-field__label">{t("transcribe.hotwords")}</span>
                {hotwordsDisabled ? (
                  <span className="wb-transcribe-warn" data-testid="transcribe-hotwords-unsupported">
                    {t("asr.hotwords.unsupported", { engine: tKey(asrEngineLabelKey(control.engine)) })}
                  </span>
                ) : null}
                <textarea
                  className="wb-transcribe-hotwords"
                  value={hotwordsCleared ? "" : hotwordsText}
                  onChange={(event) => setHotwordsText(event.target.value)}
                  placeholder={t("transcribe.hotwords.placeholder")}
                  aria-label={t("transcribe.hotwords")}
                  rows={3}
                  disabled={hotwordsCleared || hotwordsDisabled}
                  data-testid="transcribe-hotwords"
                />
                <span className="wb-field__hint" data-testid="transcribe-hotwords-count">
                  {hotwordsDisabled
                    ? t("transcribe.hotwords.unsupportedCount")
                    : hotwordsCleared
                    ? t("transcribe.hotwords.cleared")
                    : hotwords.items > 0
                      ? t("asr.hotwords.count", hotwordsGlobalVars)
                      : globalHotwords.length > 0
                        ? t("transcribe.hotwords.follow", { items: globalHotwords.length })
                        : null}
                </span>
                {hotwordsNote ? <span className="wb-field__hint">{hotwordsNote}</span> : null}
                {hotwordsDisabled ? null : hotwords.blocked ? (
                  <span className="wb-transcribe-warn" role="alert" data-testid="transcribe-hotwords-blocked">
                    {t(
                      hotwords.blockReason === "engine"
                        ? "asr.hotwords.blocked.engine"
                        : "asr.hotwords.blocked.global",
                      hotwords.blockReason === "engine" ? hotwordsEngineVars : hotwordsGlobalVars,
                    )}
                  </span>
                ) : hotwords.warnKind ? (
                  <span className="wb-field__hint" data-testid="transcribe-hotwords-warn">
                    {tKey("asr.hotwords.warn." + hotwords.warnKind, hotwordsEngineVars)}
                  </span>
                ) : null}
                {/* 全局一条热词都没有时，「忽略全局热词」是个没有对象的动作：勾不勾结果一样，
                    摆出来只是让人多读一个选项。只有全局真有余量时才给这个开关。 */}
                {!hotwordsDisabled && globalHotwords.length > 0 ? (
                  <label className="wb-check">
                    <input
                      type="checkbox"
                      checked={hotwordsCleared}
                      onChange={(event) => setHotwordsIgnored(event.target.checked)}
                      data-testid="transcribe-hotwords-clear"
                    />
                    <span>{t("transcribe.hotwords.clear")}</span>
                  </label>
                ) : null}
              </div>

              <div className="wb-check-group">
                <label className="wb-check">
                  <input
                    type="checkbox"
                    checked={vad}
                    onChange={(event) => setVad(event.target.checked)}
                    data-testid="transcribe-vad"
                  />
                  <span>{t("transcribe.vad")}</span>
                </label>
                <label className="wb-check">
                  <input
                    type="checkbox"
                    checked={words}
                    onChange={(event) => setWords(event.target.checked)}
                    data-testid="transcribe-words"
                  />
                  <span>{t("transcribe.words")}</span>
                </label>
                <label className="wb-check">
                  <input
                    type="checkbox"
                    checked={force}
                    onChange={(event) => setForce(event.target.checked)}
                    data-testid="transcribe-force"
                  />
                  <span>{t("transcribe.force")}</span>
                </label>
              </div>

              {loading ? <div className="wb-page__loading">{t("transcribe.loading")}</div> : null}
              {error ? <ErrorLine message={error} /> : null}
            </div>
          </div>

          <div className="wb-dialog__footer">
            <DialogPrimitive.Close asChild>
              <button type="button" className="wb-button wb-button--secondary">
                {t("transcribe.cancel")}
              </button>
            </DialogPrimitive.Close>
            <button
              type="button"
              className="wb-button wb-button--primary"
              disabled={
                submitting ||
                loading ||
                !projectIds.length ||
                (!hotwordsDisabled && hotwords.blocked)
              }
              onClick={submit}
              data-testid="transcribe-start"
            >
              <Icon icon={Mic} size={15} />
              <span>{t("transcribe.start")}</span>
            </button>
          </div>

          <DialogPrimitive.Close asChild>
            <button
              type="button"
              className="wb-icon-btn wb-dialog__close"
              aria-label={t("transcribe.cancel")}
              title={t("transcribe.cancel")}
            >
              <Icon icon={X} size={16} />
            </button>
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
