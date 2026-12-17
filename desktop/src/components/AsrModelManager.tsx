/**
 * AsrModelManager.tsx —— 语音模型管理（首次启动向导第 2 步与设置页共用）。
 * ---------------------------------------------------------------------------
 * 数据源只有三条 RPC：
 *   transcribe.models           列表（含 engine / capabilities / components /
 *                               total_approx_label / downloaded_engines / lid_downloaded）
 *   transcribe.model.download   起下载任务（已下载时直接返回 downloaded=true 且 job=null）
 *   transcribe.model.remove     删本地模型
 * 下载进度不轮询这个组件自己的状态机，而是 job.get 的真实进度（progress 是 0–1 浮点），
 * 取消走 job.cancel——与任务中心同一个入口，不另造一套取消语义。LID 的引导下载复用
 * 同一套 jobId / progress / 取消逻辑，不另起第二个状态机。
 *
 * 镜像（国内镜像 / 官方源）写的是 transcribe.model_mirror，只影响下一次下载。
 *
 * 选型写的是 transcribe.model。切换必须回读确认——settings_put 是全量 apply，
 * 写坏了整笔回滚，只看请求发出去不算数。
 *
 * **伴生组件不单独成行**（决策 D3 第 1 条）：Qwen3 的强制对齐器只作为主行下面的一行
 * 紧凑说明出现，体积与占用都按 total_* 聚合在主行上。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Download, Trash2, X } from "lucide-react";

import { t, useLocale, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { localizeAsrModel } from "../i18n/semantics";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import {
  asRecord,
  ErrorLine,
  formatBytes,
  pickNumber,
  pickString,
} from "../pages/business-shared";
import {
  deriveLidHint,
  findModelRow,
  groupModelsByEngine,
  LID_MODEL_NAME,
  parseAsrModelRows,
  resolveEngineForSelectedModel,
  type AsrModelRow,
} from "../pages/asr-capabilities";
import {
  asrEngineLabelKey,
  deriveOnboardAsrPlan,
  onboardReasonKey,
  projectOnboardRows,
} from "../pages/onboard-asr";
import { Icon } from "./ui/Icon";
import { Select } from "./ui/Select";

export interface AsrModelManagerProps {
  /** 向导里只显示后端推荐的那一档 + 同屏备选；设置页显示全部并按引擎分组。 */
  mode?: "onboard" | "settings";
  /**
   * `app.onboard` 顶层的 `recommended_asr` 原样传进来。
   * 只在向导里用；设置页不传。**它的 reason / note 是中文原文，组件里一行都不渲染**
   * —— 向导那几行文案全部走 `onboardReasonKey(engine)` 派发的字典键。
   */
  recommendedAsr?: unknown;
  /**
   * 设置页每次改完 transcribe 配置就 +1：让本组件重读 `app.settings.get`，
   * 否则「引擎 + 模型」是同一次 put 写下去的，而这里的高亮还停在上一次的模型上。
   */
  settingsVersion?: number;
  /**
   * 「设为当前」写完配置后回调：设置页用它重读 `app.settings.get`，
   * 否则上方的引擎下拉与设备/精度禁用态会停在上一次的值。
   */
  onSettingsChanged?: () => void;
}

const TERMINAL = ["succeeded", "failed", "canceled"];

/** 动态拼出来的键（引擎名、分组名）编译期校验不到，走这个窄口子；静态键一律直接 t()。 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}

export function AsrModelManager({
  mode = "settings",
  recommendedAsr,
  settingsVersion = 0,
  onSettingsChanged,
}: AsrModelManagerProps): ReactNode {
  const [rows, setRows] = useState<AsrModelRow[]>([]);
  const [downloadedEngines, setDownloadedEngines] = useState<string[]>([]);
  const [lidDownloaded, setLidDownloaded] = useState<boolean>(false);
  const [mirror, setMirror] = useState<string>("mirror");
  const [currentModel, setCurrentModel] = useState<string>("");
  /** 配置里那份 `transcribe.engine`：「设为当前」时要不要同步切引擎全看它。 */
  const [currentEngine, setCurrentEngine] = useState<string>("");
  const [savingModel, setSavingModel] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");
  const [busyName, setBusyName] = useState<string>("");
  /** 删除的两步确认：值是待确认的模型名，空串＝没有待确认项。 */
  const [confirmingRemove, setConfirmingRemove] = useState<string>("");
  const [jobId, setJobId] = useState<string>("");
  const [progress, setProgress] = useState<number>(0);
  /** 设置页把冗长的模型清单收进二级折叠菜单；向导页保持展开。 */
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
      setRows(parseAsrModelRows(result.items));
      const engines = Array.isArray(result.downloaded_engines)
        ? result.downloaded_engines.filter((item): item is string => typeof item === "string")
        : [];
      setDownloadedEngines(engines);
      setLidDownloaded(result.lid_downloaded === true);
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
      setCurrentEngine(pickString(transcribe, ["engine"]));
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

  /** 设置页把引擎和模型写在同一次 put 里，这里必须跟着重读，否则高亮会停在上一次的模型。 */
  useEffect(() => {
    if (settingsVersion === 0) return;
    void load();
    void loadSettings();
  }, [settingsVersion, load, loadSettings]);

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
   *
   * **引擎必须同笔一起写**（与设置页的 `changeEngine` 互为镜像）：
   * 配置里若是显式引擎，而这个模型属于另一个引擎，只写 `model` 会留下
   * 「显式引擎 + 异引擎模型」，后端 `_resolve_engine` 下次直接抛 VALIDATION。
   * 判定见 `resolveEngineForSelectedModel`；`auto` / 跟随全局不动引擎。
   */
  const useModel = useCallback(async (name: string): Promise<void> => {
    const previous = currentModel;
    const previousEngine = currentEngine;
    setSavingModel(name);
    setError("");
    setNotice("");
    const row = findModelRow(rows, name);
    const nextEngine = resolveEngineForSelectedModel(currentEngine, row ? row.engine : "");
    const values: Record<string, string> = { model: name };
    if (nextEngine) values.engine = nextEngine;
    try {
      await callRawRpc("app.settings.put", { values: { transcribe: values } });
      const settings = asRecord(await callRawRpc("app.settings.get"));
      if (!mounted.current) return;
      const saved = pickString(asRecord(settings.transcribe), ["model"]);
      if (saved !== name) {
        setCurrentModel(previous);
        setCurrentEngine(previousEngine);
        setError(t("asr.manager.currentFailed"));
        return;
      }
      setCurrentModel(saved);
      setCurrentEngine(pickString(asRecord(settings.transcribe), ["engine"]));
      setNotice(t("asr.manager.currentSaved", { name }));
      onSettingsChanged?.();
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setSavingModel("");
    }
  }, [currentModel, currentEngine, rows, onSettingsChanged]);

  /**
   * 向导的候选名单来自后端推荐，不再是写死的三档。
   * 推荐名不在本地清单里（升级错位）时 deriveOnboardAsrPlan 已经退到真实存在的模型，
   * 并把 fallback 置真 —— 这里只负责渲染，不自己再挑一遍。
   */
  const plan = useMemo(
    () => (mode === "onboard" ? deriveOnboardAsrPlan(recommendedAsr, rows.map((row) => row.name)) : null),
    [mode, recommendedAsr, rows],
  );

  /**
   * 向导模式严格按推荐顺序投影（见 projectOnboardRows 的注释）：
   * 用 rows.filter 会保留后端 SPECS 的顺序，把 Whisper 顶到第一位。
   */
  const visible = useMemo(
    () => (mode === "onboard" ? projectOnboardRows(rows, plan) : rows),
    [mode, plan, rows],
  );

  const groups = useMemo(() => groupModelsByEngine(visible), [visible]);
  const lid = useMemo(() => deriveLidHint(downloadedEngines, lidDownloaded), [downloadedEngines, lidDownloaded]);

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

  /** 主行的体积口径：有伴生组件时必须用 total_*，否则用户会以为只要下主模型那一份。 */
  const approxLabelOf = (row: AsrModelRow): string => row.totalApproxLabel || row.approxLabel;
  const bytesOf = (row: AsrModelRow): number | null => row.totalBytesOnDisk ?? row.bytesOnDisk;

  const renderCompanions = (row: AsrModelRow): ReactNode => {
    if (!row.components.length) return null;
    return (
      <span className="asr-manager__companions">
        {row.components.map((component) => {
          const localized = localizeAsrModel({ name: component.name, label: component.label });
          return (
            <span
              className="styles__card-hint"
              key={component.name}
              data-testid={"asr-companion-" + component.name}
              data-ready={component.downloaded ? "true" : "false"}
            >
              {/* 伴生已下好但主模型没下：必须说清「共用 + 只差主模型」，
                  否则「已就绪」与旁边的「下载」并排会让人以为整档都齐了。 */}
              {t(
                component.downloaded
                  ? row.downloaded
                    ? "asr.manager.companion.ready"
                    : "asr.manager.companion.shared"
                  : "asr.manager.companion.pending",
                { name: localized.label || component.name, size: component.approxLabel },
              )}
            </span>
          );
        })}
      </span>
    );
  };

  const renderModelRow = (row: AsrModelRow, compact: boolean): ReactNode => {
    const running = busyName === row.name && Boolean(jobId);
    // label / note 后端给的是中文原文，走字典换当前语言；查不到才回退后端原文。
    const localized = localizeAsrModel(row);
    const approxLabel = approxLabelOf(row);
    const bytes = bytesOf(row);
    return (
      <div
        className={compact ? "asr-manager__row" : "styles__card styles__card--stack asr-manager__card"}
        key={row.name}
        data-current={currentModel === row.name ? "true" : undefined}
        data-engine={row.engine || undefined}
        data-testid={"asr-model-" + row.name}
      >
        <span className="styles__card-text">
          <span className="styles__card-title">
            {localized.label}
            {/* 当前模型是静态事实：标题旁 12px 灰字，不占一颗可点的药丸。 */}
            {currentModel === row.name ? (
              <span className="asr-manager__default">{t("asr.manager.current")}</span>
            ) : null}
            {/* 向导里的「推荐」必须挂在后端真正推荐的那一档上，而不是排在第一的那个。
                已经是当前模型时不再叠第二枚徽标：「默认 + 推荐」同行打架。 */}
            {plan && plan.primary === row.name && currentModel !== row.name ? (
              <span className="asr-manager__recommended" data-testid="asr-recommended-badge">
                {t("onboard.asr.primary")}
              </span>
            ) : null}
          </span>
          {localized.note ? <span className="styles__card-hint">{localized.note}</span> : null}
          {renderCompanions(row)}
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
              {/* 已下载与未下载调的是同一个 useModel，标签不该分裂成 Use This / Set as Default。 */}
              {t("asr.manager.setDefault")}
            </button>
          )}
          {row.downloaded ? (
            <>
              <span className="wb-mono">{formatBytes(bytes)}</span>
              {/*
                删除是不可撤销的（模型要重新下载几个 G），所以走两次点击。
                不用浏览器原生确认框 —— 它在 Electron 里会阻塞渲染进程。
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
              {approxLabel ? (
                <span className="styles__card-hint">{t("onboard.asr.sizeHint", { size: approxLabel })}</span>
              ) : null}
              <button
                type="button"
                className={
                  (mode === "onboard" ? plan?.primary === row.name : currentModel === row.name)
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

  /**
   * LID 引导条：非阻断、可一键下载、复用同一套 job 进度与取消。
   * 出现条件由 deriveLidHint 决定（已下载引擎 ≥ 2 且 LID 未就绪），就绪后自动收起。
   */
  const renderLidHint = (): ReactNode => {
    if (!lid.visible) return null;
    const running = busyName === LID_MODEL_NAME && Boolean(jobId);
    return (
      <div className="asr-manager__lid" data-testid="asr-lid-hint">
        <span className="styles__card-text">
          <span className="styles__card-title">{t("asr.manager.lid.title")}</span>
          <span className="styles__card-hint">{t("asr.manager.lid.hint")}</span>
        </span>
        <span className="styles__card-control asr-manager__actions">
          {running ? (
            <>
              <span className="wb-mono">{t("asr.manager.lid.downloading", { percent })}</span>
              <button
                type="button"
                className="wb-button wb-button--secondary"
                onClick={() => void cancelDownload()}
                data-testid="asr-lid-cancel"
              >
                <Icon icon={X} size={14} />
                {t("asr.manager.cancel")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => void startDownload(LID_MODEL_NAME)}
              disabled={Boolean(jobId) || Boolean(busyName)}
              data-testid="asr-lid-download"
            >
              <Icon icon={Download} size={14} />
              {t("asr.manager.lid.download")}
            </button>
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

  /** 向导顶部的推荐说明：理由与慢速预期都走字典，一行后端中文都不渲染。 */
  const renderRecommendation = (): ReactNode => {
    if (mode !== "onboard" || !plan) return null;
    return (
      <div className="asr-manager__recommend" data-testid="asr-recommend">
        <span className="styles__card-title">{t("onboard.asr.recommendHeading")}</span>
        <span className="styles__card-hint" data-testid="asr-recommend-reason">
          {tKey(onboardReasonKey(plan.engine))}
        </span>
        {plan.cpuSlowWarning ? (
          <span className="styles__card-hint asr-manager__fact" data-testid="asr-recommend-cpu-slow">
            {t("onboard.asr.cpuSlow")}
          </span>
        ) : null}
        {plan.fallback && plan.primary ? (
          <span className="styles__card-hint" data-testid="asr-recommend-fallback">
            {t("onboard.asr.fallback", { name: plan.primary })}
          </span>
        ) : null}
      </div>
    );
  };

  const renderMirrorCard = (compact: boolean): ReactNode => (
    <div className={compact ? "asr-manager__row asr-manager__row--mirror" : "styles__card asr-manager__mirror"}>
      <span className={compact ? "styles__card-title" : "styles__card-text"}>
        {compact ? t("asr.manager.mirror") : <span className="styles__card-title">{t("asr.manager.mirror")}</span>}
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
  );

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
              {renderLidHint()}
              {groups.map((group) => (
                <div className="asr-manager__group" key={group.engine} data-testid={"asr-group-" + group.engine}>
                  <span className="asr-manager__group-title">{tKey(asrEngineLabelKey(group.engine))}</span>
                  <div className="asr-manager__list">
                    {group.rows.map((row) => renderModelRow(row, true))}
                  </div>
                </div>
              ))}
              {!loading && !visible.length ? (
                <div className="asr-manager__row">
                  <span className="styles__card-hint">{t("asr.manager.empty")}</span>
                </div>
              ) : null}
              {renderMirrorCard(true)}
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
      {renderLidHint()}
      {renderRecommendation()}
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

      {renderMirrorCard(false)}

      {notice ? (
        <span className="settings__saved" data-testid="asr-notice">
          {notice}
        </span>
      ) : null}

      {error ? <ErrorLine message={error} /> : null}
    </div>
  );
}
