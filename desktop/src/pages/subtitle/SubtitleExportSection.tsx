/**
 * SubtitleExportSection.tsx —— 字幕导出区（Sublate Parity B2 · #9 D）。
 * ---------------------------------------------------------------------------
 * 原来导出按钮把 {id} 直接塞进成功文案，而 mode=none（只出文件、不烧进视频）
 * 根本不会起任务、也就没有 id —— 用户看到的是「已提交导出任务：{id}」。
 * 这里把两种结果拆成两条真实分支：
 *   ① 起任务（soft / hard）：拿到 job 才报 job id；
 *   ② 只出文件（none）：后端同步返回文件清单，直接列路径 + 打开目录。
 *
 * 校验全部走纯逻辑层的 validateExportRequest / buildExportParams：
 * 前端只是收集输入，规则与参数形状各只有一个 owner。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { FolderOpen, Palette, Upload } from "lucide-react";

import { Dialog } from "../../components/ui/Dialog";
import { Icon } from "../../components/ui/Icon";
import { Select } from "../../components/ui/Select";
import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { resolvePickedPaths } from "../../system/pick-result";
import { asRecord, asRows, ErrorLine, pickString } from "../business-shared";
import { StylesEditor } from "../settings/styles";
import {
  buildExportParams,
  EXPORT_FORMATS,
  EXPORT_MODES,
  validateExportRequest,
} from "../subtitle-logic";

/**
 * 宽松取用：样式覆盖那四个键由成员 C 统一落字典（i18n 只有一个写者）。
 * 键名先在这里写死、字典后补，避免两边同时改 zh-CN.ts。
 */
/** 语义键 → 文案键。写成静态表，键名拼错在编译期就红。 */
const PROBLEM_KEYS: Record<string, I18nKey> = {
  "formats.empty": "subtitle.export.problem.formatsEmpty",
  "formats.unknown": "subtitle.export.problem.formatsUnknown",
  "mode.invalid": "subtitle.export.problem.modeInvalid",
  "height.negative": "subtitle.export.problem.heightNegative",
  "out_dir.blank": "subtitle.export.problem.outDirBlank",
  "style_id.blank": "subtitle.export.problem.styleBlank",
};

/**
 * 分辨率只有三档：0 跟源视频、720、1080。写成常量表，别让用户手敲数字
 * （后端对 height 不做范围校验，手敲 9999 会静默产出一个怪尺寸的字幕）。
 */
const HEIGHT_OPTIONS = [
  { value: "0", labelKey: "subtitle.export.height.follow" },
  { value: "720", labelKey: "subtitle.export.height.p720" },
  { value: "1080", labelKey: "subtitle.export.height.p1080" },
] as const;

interface StyleOption {
  id: string;
  name: string;
}

export interface SubtitleExportSectionProps {
  projectId: string;
  disabled?: boolean;
  onNotice: (message: string) => void;
  /**
   * 已存在的翻译轨道语言（subtitle.get 的 translations）。语言标记只能从
   * 「原文 + 这些语言」里选：自由输入会打出 zh_CN / zh-cn 这种后端认不出的
   * 变体，导出文件名与 ass 头都会跟着歪。
   */
  translations?: string[];
  /**
   * 播放头位置（毫秒）。只给「项目样式覆盖」弹窗里的**精确预览**用：
   * 传了就抽这个时刻的真实帧 + 真实字幕，不传就退回色块背景 + 示例文本。
   * 这里不自己算时间——时间轴归字幕页，导出区只负责把它递给样式编辑器。
   */
  currentMs?: number;
}

/** subtitle.export 的两种成功形状：{job:{id}} 或 {files:[...]}。 */
function readExportOutcome(raw: Record<string, unknown>): { jobId: string; files: string[] } {
  const job = asRecord(raw.job);
  const jobId = pickString(job, ["id"]) || pickString(raw, ["job_id"]);
  const fromArray = asRows(raw.files).map((item) => {
    const nested = asRecord(item);
    return pickString(nested, ["path"]) || pickString(nested, ["file"]) || String(item ?? "");
  });
  const flat = fromArray.filter((item) => Boolean(item));
  return { jobId, files: flat };
}

export function SubtitleExportSection({
  projectId,
  disabled = false,
  onNotice,
  translations = [],
  currentMs,
}: SubtitleExportSectionProps): ReactNode {
  const [formats, setFormats] = useState<string[]>(["srt"]);
  const [mode, setMode] = useState<string>("none");
  const [height, setHeight] = useState<string>("0");
  const [styleId, setStyleId] = useState<string>("");
  const [outDir, setOutDir] = useState<string>("");
  const [language, setLanguage] = useState<string>("");
  const [strip, setStrip] = useState<boolean>(false);
  const [styles, setStyles] = useState<StyleOption[]>([]);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [result, setResult] = useState<{ jobId: string; files: string[] } | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const raw = asRows(await callRawRpc("style.list"));
        if (!alive) return;
        setStyles(
          raw
            .map((item) => {
              const row = asRecord(item);
              return { id: pickString(row, ["id"]), name: pickString(row, ["name"]) };
            })
            .filter((item) => Boolean(item.id)),
        );
      } catch {
        // 样式清单取不到不影响导出：硬字幕只是少了可选样式，不编造默认值。
        if (alive) setStyles([]);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const modeOptions = useMemo(
    () => EXPORT_MODES.map((item) => ({ value: item, label: t(("subtitle.export.mode." + item) as I18nKey) })),
    [],
  );

  /** 语言标记只列「原文（空串）+ 已有翻译轨道」，不给自由输入。 */
  const languageOptions = useMemo(
    () => [
      { value: "", label: t("subtitle.export.language.original") },
      ...translations
        .map((item) => String(item ?? "").trim())
        .filter((item) => Boolean(item))
        .map((item) => ({ value: item, label: item })),
    ],
    [translations],
  );

  const styleOptions = useMemo(
    () => [
      { value: "", label: t("subtitle.export.style.default") },
      ...styles.map((item) => ({ value: item.id, label: item.name || item.id })),
    ],
    [styles],
  );

  const input = useMemo(
    () => ({
      projectId,
      formats,
      mode,
      height: Number(height) || 0,
      styleId,
      outDir,
      language,
      stripPunctuation: strip,
    }),
    [projectId, formats, mode, height, styleId, outDir, language, strip],
  );

  const toggleFormat = useCallback((value: string): void => {
    setFormats((current) =>
      current.includes(value) ? current.filter((item) => item !== value) : [...current, value],
    );
  }, []);

  const browse = (): void => {
    void (async () => {
      try {
        const picked = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "dir" }));
        if (picked.length) setOutDir(picked[0]);
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  };

  const submit = (): void => {
    const verdict = validateExportRequest(input);
    if (!verdict.ok) {
      // 前端先拦一次：空格式 / 硬字幕缺高度这类问题不该等到后端报错才让用户知道。
      setProblems(verdict.problems);
      setResult(null);
      return;
    }
    setProblems([]);
    setError("");
    setBusy(true);
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("subtitle.export", buildExportParams(input)));
        const outcome = readExportOutcome(raw);
        setResult(outcome);
        onNotice(
          outcome.jobId
            ? t("subtitle.export.started", { id: outcome.jobId })
            : t("subtitle.export.done", { count: outcome.files.length }),
        );
      } catch (caught) {
        setError(resolveUnknownError(caught));
      } finally {
        setBusy(false);
      }
    })();
  };

  const reveal = (): void => {
    const target = outDir || (result && result.files.length ? result.files[0] : "");
    if (!target) return;
    void (async () => {
      try {
        await callRawRpc("subtitle.reveal_export", { path: target });
      } catch (caught) {
        setError(resolveUnknownError(caught));
      }
    })();
  };

  return (
    <div className="wb-export">
      {/* 三组：格式与输出形态 / 内容选项 / 输出目录。组间一条 1px 细线。 */}
      <div className="wb-export__group">
      <div className="wb-export__row">
        <span className="wb-export__label">{t("subtitle.export.formats")}</span>
        <div className="wb-check-group">
          {EXPORT_FORMATS.map((item) => (
            <label className="wb-check" key={item}>
              <input
                type="checkbox"
                checked={formats.includes(item)}
                onChange={() => toggleFormat(item)}
                data-testid={"subtitle-export-format-" + item}
              />
              <span>{item.toUpperCase()}</span>
            </label>
          ))}
        </div>
      </div>

      <div className="wb-export__row">
        <span className="wb-export__label">{t("subtitle.export.mode")}</span>
        <Select
          value={mode}
          onValueChange={setMode}
          options={modeOptions}
          ariaLabel={t("subtitle.export.mode")}
          triggerTestId="subtitle-export-mode"
        />
      </div>

      {/*
        分辨率对软/硬两种模式都有效：0 = 跟着源视频走（后端 subtitle_export 对 height
        没有任何校验，0 是默认也是常态）。早先只在 hard 模式下显示，等于软字幕用户
        永远看不到这一项。
      */}
      <div className="wb-export__row">
        <span className="wb-export__label">{t("subtitle.export.height")}</span>
        <Select
          value={height}
          onValueChange={setHeight}
          options={HEIGHT_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
          ariaLabel={t("subtitle.export.height")}
          triggerTestId="subtitle-export-height"
        />
        {mode === "hard" ? (
          <Select
            value={styleId}
            onValueChange={setStyleId}
            options={styleOptions}
            ariaLabel={t("subtitle.export.style")}
            triggerTestId="subtitle-export-style"
          />
        ) : null}
      </div>

      {/*
        项目样式覆盖：入口放在导出区而不是另开一个页面，因为"这个项目的字幕
        长什么样"与"这次导出用哪个样式"是同一件事的两面。弹窗里复用设置页
        那份编辑器（同一个 StylesEditor），差别只在 projectId 非空 + 带上
        播放头位置，精确预览就会抽真实帧与真实字幕。
      */}
      <div className="wb-export__row">
        <span className="wb-export__label">{t("subtitle.export.styleOverride")}</span>
        <Dialog
          trigger={
            <button type="button" className="wb-button wb-button--secondary" disabled={disabled || !projectId}>
              <Icon icon={Palette} size={15} />
              <span>{t("subtitle.export.styleOverride.open")}</span>
            </button>
          }
          title={t("subtitle.export.styleOverride.title")}
          description={t("subtitle.export.styleOverride.hint")}
          triggerTestId="subtitle-style-override-open"
          contentTestId="subtitle-style-override-dialog"
        >
          <StylesEditor projectId={projectId} currentMs={currentMs} onNotice={onNotice} embedded />
        </Dialog>
      </div>
      </div>

      <div className="wb-export__group">
      <div className="wb-export__row">
        <span className="wb-export__label">{t("subtitle.export.language")}</span>
        <Select
          value={language}
          onValueChange={setLanguage}
          options={languageOptions}
          ariaLabel={t("subtitle.export.language")}
          triggerTestId="subtitle-export-language"
        />
        <label className="wb-check">
          <input
            type="checkbox"
            checked={strip}
            onChange={(event) => setStrip(event.target.checked)}
            data-testid="subtitle-export-strip"
          />
          <span>{t("subtitle.export.strip")}</span>
        </label>
      </div>
      </div>

      <div className="wb-export__group">
      <div className="wb-export__row">
        <span className="wb-export__label">{t("subtitle.export.outDir")}</span>
        <input
          className="wb-input wb-input--block"
          value={outDir}
          placeholder={t("subtitle.export.outDir.placeholder")}
          onChange={(event) => setOutDir(event.target.value)}
          data-testid="subtitle-export-outdir"
        />
        <button
          type="button"
          className="wb-button wb-button--secondary"
          onClick={browse}
          data-testid="subtitle-export-browse"
        >
          <Icon icon={FolderOpen} size={15} />
          <span>{t("subtitle.export.browse")}</span>
        </button>
      </div>
      </div>

      {problems.length ? (
        <ul className="wb-export__problems" data-testid="subtitle-export-problems">
          {problems.map((item) => (
            <li key={item}>{t(PROBLEM_KEYS[item] ?? "subtitle.export.problem.unknown")}</li>
          ))}
        </ul>
      ) : null}

      <div className="wb-export__actions">
        <button
          type="button"
          className="wb-button wb-button--primary"
          disabled={disabled || busy || !projectId}
          onClick={submit}
          data-testid="subtitle-export-submit"
        >
          <Icon icon={Upload} size={15} />
          <span>{t("subtitle.export.submit")}</span>
        </button>
        <button
          type="button"
          className="wb-button wb-button--secondary"
          disabled={busy || (!outDir && !(result && result.files.length))}
          onClick={reveal}
          data-testid="subtitle-export-reveal"
        >
          <Icon icon={FolderOpen} size={15} />
          <span>{t("subtitle.export.reveal")}</span>
        </button>
      </div>

      {result && result.files.length ? (
        <ul className="wb-export__files" data-testid="subtitle-export-files">
          {result.files.map((item) => (
            <li key={item} className="wb-mono">
              {item}
            </li>
          ))}
        </ul>
      ) : null}

      {error ? <ErrorLine message={error} /> : null}
    </div>
  );
}
