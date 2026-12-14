/**
 * TranscribeDialog.tsx —— 双入口转录弹窗（Sublate Parity B2 · #3）。
 * ---------------------------------------------------------------------------
 * 两个入口共用这一个弹窗：
 *   ① 素材库（列表工具栏批量 / 右侧详情单条 / 右键菜单）；
 *   ② 字幕台（没有项目时的空态、已有项目的「重新转录」）。
 *
 * 三条硬约束（都来自后端 transcribe_start 的真实语义）：
 *   ① 一个项目一个任务 —— 所以这里传的是 project_ids 数组，不造批量父任务；
 *   ② 模型 / 语言留空 = 跟随全局设置（后端 payload 里就是空串，不是 null）；
 *   ③ 这里绝不写 app.settings.put —— 弹窗里的选择只作用于本次请求，
 *      改全局设置是设置页的事，弹窗偷偷改配置会让用户下次莫名其妙。
 *
 * 缓存口径也写在界面上（transcribe.cache.hint）：同一模型 + 同一语言命中
 * 已转写缓存，改动任一项都会重跑。这句话不是安慰剂，是后端 cache key 的形状。
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Mic, X } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { Select } from "../../components/ui/Select";
import { t } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { asRecord, asRows, ErrorLine, pickNumber, pickString } from "../business-shared";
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
  /** count = 真正提交的任务数，skipped = 后端跳过的条数（项目不存在 / 还在下载）。 */
  onStarted: (count: number, skipped: number) => void;
}

interface LanguageOption {
  code: string;
  label: string;
}

export function TranscribeDialog({
  open,
  onOpenChange,
  targets,
  onStarted,
}: TranscribeDialogProps): ReactNode {
  const [models, setModels] = useState<string[]>([]);
  const [globalModel, setGlobalModel] = useState<string>("");
  const [languages, setLanguages] = useState<LanguageOption[]>([]);
  const [globalLanguage, setGlobalLanguage] = useState<string>("");
  const [device, setDevice] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [language, setLanguage] = useState<string>("");
  const [vad, setVad] = useState<boolean>(true);
  const [words, setWords] = useState<boolean>(true);
  const [loading, setLoading] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  const projectIds = useMemo(
    () => targets.map((item) => item.id).filter((id) => Boolean(id)),
    [targets],
  );

  /**
   * 覆盖条数用纯逻辑算（countOverwriteTargets 两种键拼写都认）。
   * 不在这里自己写一遍 filter 长度：那样库里换个键名就会静默算成 0，
   * 而「会覆盖几条」正是用户点确认前最需要看到的那个数。
   */
  const overwrite = useMemo(
    () => countOverwriteTargets(targets.map((item) => ({ has_transcript: item.hasTranscript }))),
    [targets],
  );

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setError("");
    void (async () => {
      try {
        const modelRaw = asRecord(await callRawRpc("transcribe.models"));
        const languageRaw = asRecord(await callRawRpc("transcribe.languages"));
        if (!alive) return;
        const names = asRows(modelRaw.items)
          .map((item) => pickString(item, ["name"]))
          .filter((name) => Boolean(name));
        setModels(names);
        setGlobalModel(pickString(modelRaw, ["current"]));
        const options = asRows(languageRaw.all)
          .map((item) => ({
            code: pickString(item, ["code"]),
            label: pickString(item, ["label"]),
          }))
          .filter((item) => Boolean(item.code));
        setLanguages(options);
        setGlobalLanguage(pickString(languageRaw, ["current"]));
        try {
          const hardware = asRecord(await callRawRpc("transcribe.hardware"));
          if (alive) setDevice(pickString(hardware, ["effective"]));
        } catch {
          if (alive) setDevice("");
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
  }, [open]);

  const modelOptions = useMemo(
    () => [
      {
        value: "",
        label: t("transcribe.model.follow", {
          name: globalModel || t("transcribe.model.unknown"),
        }),
      },
      ...models.map((name) => ({ value: name, label: name })),
    ],
    [models, globalModel],
  );

  const languageOptions = useMemo(
    () => [
      {
        value: "",
        label: globalLanguage
          ? t("transcribe.language.follow", { name: globalLanguage })
          : t("transcribe.language.auto"),
      },
      ...languages.map((item) => ({
        value: item.code,
        label: item.label ? item.label + " · " + item.code : item.code,
      })),
    ],
    [languages, globalLanguage],
  );

  const submit = (): void => {
    if (submitting || !projectIds.length) return;
    setSubmitting(true);
    setError("");
    void (async () => {
      try {
        // 参数形状的唯一 owner 是纯逻辑层：空串代表「跟随全局」，null 代表「没表态」。
        const params = buildTranscribeStartParams({
          projectIds,
          model,
          language,
          vad,
          wordTimestamps: words,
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
                {device ? (
                  <span className="wb-status-pill" data-tone="muted">
                    {t("transcribe.device", { device })}
                  </span>
                ) : null}
              </div>

              {overwrite > 0 ? (
                <div className="wb-transcribe-warn" data-testid="transcribe-overwrite">
                  {t("transcribe.overwrite", { count: overwrite })}
                </div>
              ) : null}

              <label className="wb-field">
                <span className="wb-field__label">{t("transcribe.model")}</span>
                <Select
                  value={model}
                  onValueChange={setModel}
                  options={modelOptions}
                  ariaLabel={t("transcribe.model")}
                  triggerTestId="transcribe-model"
                />
                <span className="wb-field__hint">{t("transcribe.cache.hint")}</span>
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
                <span className="wb-field__hint">{t("transcribe.global.hint")}</span>
              </label>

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
              disabled={submitting || loading || !projectIds.length}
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
