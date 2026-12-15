/**
 * AsrModelManager.tsx —— 语音模型管理（首次启动向导第 2 步与设置页共用）。
 * ---------------------------------------------------------------------------
 * 数据源只有三条 RPC：
 *   transcribe.models           列表（含 downloaded / approx_label / bytes_on_disk）
 *   transcribe.model.download   起下载任务（已下载时直接返回 downloaded=true 且 job=null）
 *   transcribe.model.remove     删本地模型
 * 下载进度不轮询这个组件自己的状态机，而是 job.get 的真实进度（progress 是 0–1 浮点），
 * 取消走 job.cancel——与任务中心同一个入口，不另造一套取消语义。
 *
 * 镜像（国内镜像 / 官方源）写的是 transcribe.model_mirror，只影响下一次下载：
 * 后端在 infra/models._hf_endpoint 里现取，不会重下已有模型。
 *
 * 选型写的是 transcribe.model：后端默认值就是 large-v3-turbo，但在这之前没有任何
 * 写入点，用户下了 small 也只能继续跑默认那个。切换必须回读确认——settings_put 是
 * 全量 apply，写坏了整笔回滚，只看请求发出去不算数。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Download, Trash2, X } from "lucide-react";

import { t, useLocale, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { localizeAsrModel } from "../i18n/semantics";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import {
  asRecord,
  asRows,
  ErrorLine,
  formatBytes,
  pickNumber,
  pickString,
  type Obj,
} from "../pages/business-shared";
import { Icon } from "./ui/Icon";
import { Select } from "./ui/Select";

/**
 * 本轮新加的词条还没进 i18n 字典（字典的唯一写者是 i18n-css-qa），
 * 所以这里用「字符串 → I18nKey」的窄口子调用，语义与 SettingsPage 里
 * t(("settings.llm.summaryLanguage." + value) as I18nKey) 完全一致：
 * 键在字典里就出译文，不在就原样返回键名，不会退回成别的语言。
 * 字典补齐后把这个函数删掉、调用点换回 t() 即可。
 */
export interface AsrModelManagerProps {
  /** 向导里只显示推荐的三档；设置页显示全部。 */
  mode?: "onboard" | "settings";
}

/** 向导只列这三档：默认推荐 + 两个小模型，避免首启就让人对着六个名字选。 */
const ONBOARD_MODELS = ["large-v3-turbo", "small", "base"];

const TERMINAL = ["succeeded", "failed", "canceled"];

interface ModelRow {
  name: string;
  label: string;
  note: string;
  approxBytes: number | null;
  approxLabel: string;
  downloaded: boolean;
  bytesOnDisk: number | null;
}

function toModelRow(raw: Obj): ModelRow {
  return {
    name: pickString(raw, ["name"]),
    label: pickString(raw, ["label"]) || pickString(raw, ["name"]),
    note: pickString(raw, ["note"]),
    approxBytes: pickNumber(raw, ["approx_bytes"]),
    approxLabel: pickString(raw, ["approx_label"]),
    downloaded: raw.downloaded === true,
    bytesOnDisk: pickNumber(raw, ["bytes_on_disk"]),
  };
}

export function AsrModelManager({ mode = "settings" }: AsrModelManagerProps): ReactNode {
  const [rows, setRows] = useState<ModelRow[]>([]);
  const [mirror, setMirror] = useState<string>("mirror");
  const [currentModel, setCurrentModel] = useState<string>("");
  const [savingModel, setSavingModel] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");
  const [busyName, setBusyName] = useState<string>("");
  /** 删除的两步确认：值是待确认的模型名，空串＝没有待确认项。 */
  const [confirmingRemove, setConfirmingRemove] = useState<string>("");
  const [jobId, setJobId] = useState<string>("");
  const [progress, setProgress] = useState<number>(0);
  /** 设置页把冗长的模型清单收进二级折叠菜单，首屏只露默认模型与下载进度摘要；向导页保持展开。 */
  const [expanded, setExpanded] = useState<boolean>(mode === "onboard");
  const mounted = useRef<boolean>(true);

  const load = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) {
      if (!mounted.current) return;
      setLoading(false);
      setRows([]);
      return;
    }
    try {
      const result = asRecord(await callRawRpc("transcribe.models"));
      if (!mounted.current) return;
      setRows(asRows(result.items).map(toModelRow).filter((row) => Boolean(row.name)));
      setError("");
    } catch (caught) {
      if (!mounted.current) return;
      setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  const loadSettings = useCallback(async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
      const settings = asRecord(await callRawRpc("app.settings.get"));
      if (!mounted.current) return;
      const transcribe = asRecord(settings.transcribe);
      const mirrorValue = pickString(transcribe, ["model_mirror"]);
      if (mirrorValue) setMirror(mirrorValue);
      const modelValue = pickString(transcribe, ["model"]);
      if (modelValue) setCurrentModel(modelValue);
    } catch {
      /* 读不到设置就按默认值显示，不把这一步变成错误态 */
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    void loadSettings();
    return () => {
      mounted.current = false;
    };
  }, [load, loadSettings]);

  // 下载任务轮询：job.get 的 progress 是后端真实进度，不是前端假进度条。
  useEffect(() => {
    if (!jobId || !hasDesktopBridge()) return;
    const timer = window.setInterval(() => {
      void callRawRpc("job.get", { id: jobId })
        .then((raw) => {
          if (!mounted.current) return;
          const job = asRecord(raw);
          const status = pickString(job, ["status"]);
          setProgress(pickNumber(job, ["progress"]) ?? 0);
          if (!TERMINAL.includes(status)) return;
          setJobId("");
          setBusyName("");
          setProgress(0);
          if (status === "failed") {
            setError(pickString(job, ["error_message"]) || t("err.UNKNOWN", { message: status }));
          }
          void load();
        })
        .catch((caught: unknown) => {
          if (!mounted.current) return;
          setJobId("");
          setBusyName("");
          setError(resolveUnknownError(caught));
        });
    }, 1200);
    return () => {
      window.clearInterval(timer);
    };
  }, [jobId, load]);

  const startDownload = useCallback(
    async (name: string): Promise<void> => {
      setError("");
      setBusyName(name);
      setProgress(0);
      try {
        const result = asRecord(await callRawRpc("transcribe.model.download", { name }));
        if (!mounted.current) return;
        // 已经下载过时后端不给任务：downloaded=true、job=null。这不是错误。
        if (result.downloaded === true) {
          setBusyName("");
          await load();
          return;
        }
        const id = pickString(asRecord(result.job), ["id"]);
        if (!id) {
          setBusyName("");
          await load();
          return;
        }
        setJobId(id);
      } catch (caught) {
        if (!mounted.current) return;
        setBusyName("");
        setError(resolveUnknownError(caught));
      }
    },
    [load],
  );

  const cancelDownload = useCallback(async (): Promise<void> => {
    if (!jobId) return;
    try {
      await callRawRpc("job.cancel", { id: jobId });
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    }
    if (!mounted.current) return;
    setJobId("");
    setBusyName("");
    setProgress(0);
    await load();
  }, [jobId, load]);

  const removeModel = useCallback(
    async (name: string): Promise<void> => {
      setError("");
      setBusyName(name);
      try {
        await callRawRpc("transcribe.model.remove", { name });
        if (!mounted.current) return;
        await load();
      } catch (caught) {
        if (mounted.current) setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setBusyName("");
      }
    },
    [load],
  );

  const saveMirror = useCallback(async (value: string): Promise<void> => {
    const previous = mirror;
    setMirror(value);
    setError("");
    try {
      await callRawRpc("app.settings.put", { values: { transcribe: { model_mirror: value } } });
    } catch (caught) {
      if (mounted.current) {
        setMirror(previous);
        setError(resolveUnknownError(caught));
      }
    }
  }, [mirror]);

  /**
   * 切换当前模型：写完必须回读 transcribe.model。
   * settings_put 的 restart 只有 server 段才会非空，transcribe.model 属即时生效，
   * 所以这里不提示「重开程序后生效」。
   */
  const useModel = useCallback(async (name: string): Promise<void> => {
    const previous = currentModel;
    setSavingModel(name);
    setError("");
    setNotice("");
    try {
      await callRawRpc("app.settings.put", { values: { transcribe: { model: name } } });
      const settings = asRecord(await callRawRpc("app.settings.get"));
      if (!mounted.current) return;
      const saved = pickString(asRecord(settings.transcribe), ["model"]);
      if (saved !== name) {
        setCurrentModel(previous);
        setError(t("asr.manager.currentFailed"));
        return;
      }
      setCurrentModel(saved);
      setNotice(t("asr.manager.currentSaved", { name }));
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setSavingModel("");
    }
  }, [currentModel]);

  const visible = useMemo(() => {
    if (mode !== "onboard") return rows;
    const picked = rows.filter((row) => ONBOARD_MODELS.includes(row.name));
    return picked.length ? picked : rows;
  }, [mode, rows]);

  // 选项标签是 t() 的结果：语言一变就得重算，所以 locale 进依赖。
  const locale = useLocale();
  const mirrorOptions = useMemo(
    () => [
      { value: "mirror", label: t("onboard.asr.mirrorHf") },
      { value: "official", label: t("onboard.asr.mirrorOfficial") },
    ],
    [locale],
  );

  const percent = Math.max(0, Math.min(100, Math.round(progress * 100)));
  const downloadedCount = useMemo(() => visible.filter((row) => row.downloaded).length, [visible]);
  const summaryText =
    busyName && jobId
      ? t("asr.manager.summaryDownloading", { name: busyName, percent })
      : t("asr.manager.summary", {
          model: currentModel || "—",
          downloaded: downloadedCount,
          total: visible.length,
        });

  const renderModelRow = (row: ModelRow, compact: boolean): ReactNode => {
    const running = busyName === row.name && Boolean(jobId);
    // label / note 后端给的是中文原文，走字典换当前语言；查不到才回退后端原文。
    const localized = localizeAsrModel(row);
    return (
      <div
        className={compact ? "asr-manager__row" : "styles__card styles__card--stack"}
        key={row.name}
        data-current={currentModel === row.name ? "true" : undefined}
        data-testid={"asr-model-" + row.name}
      >
        <span className="styles__card-text">
          <span className="styles__card-title">
            {localized.label}
            {/* 当前模型是静态事实：标题旁 12px 灰字 + 左侧 2px 竖条，不占一颗可点的药丸。 */}
            {currentModel === row.name ? (
              <span className="asr-manager__default">{t("asr.manager.current")}</span>
            ) : null}
          </span>
          {localized.note ? <span className="styles__card-hint">{localized.note}</span> : null}
        </span>
        <span className="styles__card-control asr-manager__actions">
          {currentModel === row.name ? null : (
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => void useModel(row.name)}
              disabled={savingModel === row.name}
              data-testid={"asr-use-" + row.name}
            >
              {row.downloaded ? t("asr.manager.useThis") : t("asr.manager.setDefault")}
            </button>
          )}
          {row.downloaded ? (
            <>
              <span className="wb-mono">{formatBytes(row.bytesOnDisk)}</span>
              {/*
                删除是不可撤销的（模型要重新下载几个 G），所以走两次点击：
                第一下把按钮切成「确认删除」，再点一下才真发 transcribe.model.remove。
                不用浏览器原生确认框 —— 它在 Electron 里会阻塞渲染进程，也让 e2e
                无法用 DOM 断言这次点击到底发生了什么。
              */}
              <button
                type="button"
                className={
                  confirmingRemove === row.name
                    ? "wb-button wb-button--danger"
                    : "wb-button wb-button--ghost"
                }
                onClick={() => {
                  if (confirmingRemove !== row.name) {
                    setConfirmingRemove(row.name);
                    return;
                  }
                  setConfirmingRemove("");
                  void removeModel(row.name);
                }}
                onBlur={() => setConfirmingRemove("")}
                disabled={busyName === row.name || currentModel === row.name}
                data-testid={"asr-remove-" + row.name}
              >
                <Icon icon={Trash2} size={14} />
                {confirmingRemove === row.name
                  ? t("asr.manager.removeConfirm.action")
                  : t("asr.manager.remove")}
              </button>
            </>
          ) : running ? (
            <>
              <span className="wb-mono">{t("onboard.asr.downloading", { percent })}</span>
              <button
                type="button"
                className="wb-button wb-button--secondary"
                onClick={() => void cancelDownload()}
                data-testid={"asr-cancel-" + row.name}
              >
                <Icon icon={X} size={14} />
                {t("asr.manager.cancel")}
              </button>
            </>
          ) : (
            <>
              {row.approxLabel ? (
                <span className="styles__card-hint">
                  {t("onboard.asr.sizeHint", { size: row.approxLabel })}
                </span>
              ) : null}
              <button
                type="button"
                className={
                  currentModel === row.name
                    ? "wb-button wb-button--primary"
                    : "wb-button wb-button--secondary"
                }
                onClick={() => void startDownload(row.name)}
                disabled={Boolean(jobId) || busyName === row.name}
                data-testid={"asr-download-" + row.name}
              >
                <Icon icon={Download} size={14} />
                {t("asr.manager.download")}
              </button>
            </>
          )}
        </span>
        {running ? (
          <div className="m2-progress" data-state="running">
            <span className="m2-progress__fill" style={{ width: percent + "%" }} />
          </div>
        ) : null}
      </div>
    );
  };

  if (mode === "settings") {
    return (
      <div className="asr-manager" data-testid="asr-manager">
        <div className="asr-manager__panel" data-open={expanded ? "true" : "false"}>
          <button
            type="button"
            className="asr-manager__toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
            data-testid="asr-manager-toggle"
          >
            <span className="styles__card-text">
              <span className="styles__card-title">{t("asr.manager.title")}</span>
              <span className="styles__card-hint" data-testid="asr-manager-summary">
                {summaryText}
              </span>
            </span>
            <span className="asr-manager__toggle-meta">
              <span>{expanded ? t("asr.manager.collapse") : t("asr.manager.expand")}</span>
              <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} />
            </span>
          </button>

          {expanded ? (
            <div className="asr-manager__body" data-testid="asr-manager-body">
              <div className="asr-manager__list">
                {visible.map((row) => renderModelRow(row, true))}
                {!loading && !visible.length ? (
                  <div className="asr-manager__row">
                    <span className="styles__card-hint">{t("asr.manager.empty")}</span>
                  </div>
                ) : null}
              </div>
              <div className="asr-manager__row asr-manager__row--mirror">
                <span className="styles__card-title">{t("asr.manager.mirror")}</span>
                <span className="styles__card-control">
                  <Select
                    value={mirror}
                    onValueChange={(value) => void saveMirror(value)}
                    options={mirrorOptions}
                    ariaLabel={t("asr.manager.mirror")}
                    triggerTestId="asr-mirror"
                  />
                </span>
              </div>
            </div>
          ) : null}
        </div>

        {notice ? (
          <span className="settings__saved" data-testid="asr-notice">
            {notice}
          </span>
        ) : null}

        {error ? <ErrorLine message={error} /> : null}
      </div>
    );
  }

  return (
    <div className="asr-manager" data-testid="asr-manager">
      <div className="styles__cards">
        {visible.map((row) => renderModelRow(row, false))}
        {!loading && !visible.length ? (
          <div className="styles__card">
            <span className="styles__card-text">
              <span className="styles__card-hint">{t("asr.manager.empty")}</span>
            </span>
          </div>
        ) : null}
      </div>

      <div className="styles__card asr-manager__mirror">
        <span className="styles__card-text">
          <span className="styles__card-title">{t("asr.manager.mirror")}</span>
        </span>
        <span className="styles__card-control">
          <Select
            value={mirror}
            onValueChange={(value) => void saveMirror(value)}
            options={mirrorOptions}
            ariaLabel={t("asr.manager.mirror")}
            triggerTestId="asr-mirror"
          />
        </span>
      </div>

      {notice ? (
        <span className="settings__saved" data-testid="asr-notice">
          {notice}
        </span>
      ) : null}

      {error ? <ErrorLine message={error} /> : null}
    </div>
  );
}
