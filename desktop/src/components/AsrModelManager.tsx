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
import { localizeAsrModel, localizeJobStage, type JsonPrimitive } from "../i18n/semantics";
import { callRawRpc, hasDesktopBridge } from "../system/rpc";
import { resolvePickedPaths } from "../system/pick-result";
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
  parseLegacyScan,
  resolveEngineForSelectedModel,
  type AsrModelRow,
  type LegacyScan,
} from "../pages/asr-capabilities";
import {
  asrEngineLabelKey,
  deriveOnboardAsrPlan,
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
  /**
   * 用户当前的识别语言（`transcribe.languages.current`）。向导据此覆盖后端那份
   * 按界面语言的推荐 —— 英文界面 + 中文识别语言不能推一个不吃中文的 Parakeet。
   */
  recognitionLanguage?: string;
  /**
   * 向导第 2 步是否已经有一个本地可用模型。为真时全屏唯一的主按钮是右下角「下一步」，
   * 模型卡里的「下载」一律降成次级描边按钮（DESIGN.md §3：一屏最多一枚实心主按钮）。
   */
  stepReady?: boolean;
}

const TERMINAL = ["succeeded", "failed", "canceled"];

/** 动态拼出来的键（引擎名、分组名）编译期校验不到，走这个窄口子；静态键一律直接 t()。 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}

function readStageParams(raw: unknown): Record<string, JsonPrimitive> | null {
  return raw && typeof raw === "object" ? (raw as Record<string, JsonPrimitive>) : null;
}

export function AsrModelManager({
  mode = "settings",
  recommendedAsr,
  settingsVersion = 0,
  onSettingsChanged,
  recognitionLanguage,
  stepReady = false,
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
  /** `job.get` 的真实阶段文案（底座 0.01→0.15 + 权重 0.15→0.99 是同一条任务的两段）。 */
  const [jobStage, setJobStage] = useState<string>("");
  /** 旧引擎残留扫描结果；只在设置页用。 */
  const [legacy, setLegacy] = useState<LegacyScan | null>(null);
  const [legacyConfirm, setLegacyConfirm] = useState<boolean>(false);
  const [legacyBusy, setLegacyBusy] = useState<boolean>(false);
  const [legacyNotice, setLegacyNotice] = useState<string>("");
  const [importing, setImporting] = useState<boolean>(false);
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

  /**
   * 旧引擎残留只读扫描。**扫不到就不显示横幅**：设置页不该因为一次扫描失败变成错误态。
   */
  const loadLegacy = useCallback(async (): Promise<void> => {
    if (mode !== "settings" || !hasDesktopBridge()) return;
    try {
      const raw = await callRawRpc("transcribe.legacy.scan");
      if (!mounted.current) return;
      setLegacy(parseLegacyScan(raw));
    } catch {
      /* 静默降级：不显示横幅 */
    }
  }, [mode]);

  useEffect(() => {
    mounted.current = true;
    void load();
    void loadSettings();
    void loadLegacy();
    return () => {
      mounted.current = false;
    };
  }, [load, loadSettings, loadLegacy]);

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
          setJobStage(
            localizeJobStage(
              pickString(job, ["stage"]),
              pickString(job, ["stage_code"]),
              readStageParams(job.stage_params),
            ),
          );
          if (!TERMINAL.includes(status)) return;
          setJobId("");
          setBusyName("");
          setProgress(0);
          setJobStage("");
          if (status === "failed") {
            setError(pickString(job, ["error_message"]) || t("err.UNKNOWN", { message: status }));
          }
          void load();
        })
        .catch((caught: unknown) => {
          if (!mounted.current) return;
          setJobId("");
          setBusyName("");
          setJobStage("");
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
      setJobStage("");
      try {
        const result = asRecord(await callRawRpc("transcribe.model.download", { name }));
        if (!mounted.current) return;
        /**
         * **只有后端不给任务才算「已经好了」。** `downloaded=true` 单独看是错的：
         * 权重在盘上但底座没装时（本地导入权重就是这种机器），后端仍会起一条
         * 「装底座 + 下权重」二合一任务。只按 `downloaded` 短路会让用户点「下载」
         * 得到空返，然后点转录撞上「底座未安装」——而按钮上写的就是下载。
         */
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
    setJobStage("");
    await load();
  }, [jobId, load]);

  /**
   * 清理旧引擎残留。**两步确认之后才调**，而且 `confirmed: true` 是后端的硬闸：
   * 这是不可撤销的磁盘删除，忘了勾必须变成一次可恢复的拒绝，而不是已经删掉的文件。
   */
  const cleanLegacy = useCallback(async (): Promise<void> => {
    setLegacyBusy(true);
    setError("");
    try {
      const result = asRecord(await callRawRpc("transcribe.legacy.clean", { confirmed: true }));
      if (!mounted.current) return;
      setLegacy(null);
      setLegacyConfirm(false);
      setLegacyNotice(
        t("asr.manager.legacy.freed", {
          size: pickString(result, ["bytes_freed_label"]) || formatBytes(pickNumber(result, ["bytes_freed"])),
        }),
      );
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setLegacyBusy(false);
    }
  }, []);

  /** 手动导入本地权重：按 SHA256 认件，成功后回显识别出的模型名并刷新列表。 */
  const importModel = useCallback(async (): Promise<void> => {
    setError("");
    setNotice("");
    try {
      const [path] = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "file" }));
      if (!mounted.current) return;
      if (!path) {
        setNotice(t("asr.manager.importPickCanceled"));
        return;
      }
      setImporting(true);
      const result = asRecord(await callRawRpc("transcribe.model.import", { path, name: "auto" }));
      if (!mounted.current) return;
      setNotice(t("asr.manager.imported", { name: pickString(result, ["name"]) || "—" }));
      await load();
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setImporting(false);
    }
  }, [load]);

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
    () =>
      mode === "onboard"
        ? deriveOnboardAsrPlan(recommendedAsr, rows.map((row) => row.name), { language: recognitionLanguage })
        : null,
    [mode, recommendedAsr, rows, recognitionLanguage],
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

  /** 伴生项的「名称（体积）」拼法：中文界面用全角括号，英文界面用半角。 */
  const companionItem = (label: string, size: string): string =>
    locale === "zh-CN" ? `${label}\uFF08${size}\uFF09` : `${label} (${size})`;
  const companionSep = locale === "zh-CN" ? "\u3001" : ", ";

  /**
   * 伴生提示只说**真正还会一并下载**的东西。
   *
   * 原来每张卡都逐字印一行「共用伴生 Silero VAD 已就绪，仅需下载主模型」——那是
   * 样板噪音，而且在向导里每张卡多吃一行高度，把第 3 张卡顶出可视区。现在
   * `missingCompanions` 为空就一行都不渲染；文案里也不出现「主模型」——这一行永远
   * 渲染在主模型自己的卡片上，说「随主模型下载」是同义反复。
   */
  const renderCompanions = (row: AsrModelRow): ReactNode => {
    const missingCompanions = row.components.filter((component) => !component.downloaded);
    if (!missingCompanions.length) return null;
    const items = missingCompanions
      .map((component) => {
        const localized = localizeAsrModel({ name: component.name, label: component.label });
        const label = localized.label || component.name;
        return component.approxLabel ? companionItem(label, component.approxLabel) : label;
      })
      .join(companionSep);
    return (
      <span className="asr-manager__companions">
        <span className="styles__card-hint" data-testid="asr-companion-missing">
          {t("asr.manager.companion.missing", { items })}
        </span>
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
          {row.downloaded && currentModel !== row.name ? (
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => void useModel(row.name)}
              disabled={savingModel === row.name}
              data-testid={"asr-use-" + row.name}
            >
              {t("asr.manager.setDefault")}
            </button>
          ) : null}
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
              {jobStage ? (
                <span className="styles__card-hint" data-testid={"asr-stage-" + row.name}>{jobStage}</span>
              ) : null}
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
                  /* 向导里只有「推荐那一档 + 还没有任何可用模型」才配实心主按钮；
                     一旦有模型了，主按钮归右下角的「下一步」。设置页从不给下载主按钮。 */
                  mode === "onboard" && plan?.primary === row.name && !stepReady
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
              {jobStage ? (
                <span className="styles__card-hint" data-testid="asr-lid-stage">{jobStage}</span>
              ) : null}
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

  /**
   * 只在「后端推荐的那一档不在本地清单里」时才出声 —— 那句话解释的是为什么「推荐」徽标
   * 落在另一个模型上。理由那句已经并进向导第 2 步的引导副标题，这里不再重复，
   * 也不再有那张整块「本机推荐」空壳卡片（一层多余边框）。
   */
  const renderRecommendation = (): ReactNode => {
    if (mode !== "onboard" || !plan || !plan.fallback || !plan.primary) return null;
    return (
      <div className="asr-manager__recommend" data-testid="asr-recommend">
        <span className="styles__card-hint" data-testid="asr-recommend-fallback">
          {t("onboard.asr.fallback", { name: plan.primary })}
        </span>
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

  /**
   * 旧引擎残留横幅：只在设置页、只在真的有残留时出现。
   * 删除不可撤销，所以走两步确认（先「清理释放空间」，再「确认删除」/「取消」）。
   */
  const renderLegacy = (): ReactNode => {
    if (!legacy || !legacy.hasLegacy) return null;
    const names = legacy.items.map((item) => item.name).join(" / ");
    const size = legacy.totalLabel || formatBytes(legacy.totalBytes);
    return (
      <div className="asr-manager__legacy" data-testid="asr-legacy-banner">
        <span className="styles__card-text">
          <span className="styles__card-title">{t("asr.manager.legacy.title")}</span>
          <span className="styles__card-hint" data-testid="asr-legacy-items">
            {t("asr.manager.legacy.hint", { names, size })}
          </span>
        </span>
        <span className="styles__card-control asr-manager__actions">
          {legacyConfirm ? (
            <>
              <button
                type="button"
                className="wb-button wb-button--danger"
                onClick={() => void cleanLegacy()}
                disabled={legacyBusy}
                data-testid="asr-legacy-confirm"
              >
                {legacyBusy ? t("asr.manager.legacy.cleaning") : t("asr.manager.legacy.confirm")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                onClick={() => setLegacyConfirm(false)}
                disabled={legacyBusy}
                data-testid="asr-legacy-cancel"
              >
                {t("asr.manager.legacy.cancel")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="wb-button wb-button--secondary asr-manager__legacy-danger"
              onClick={() => setLegacyConfirm(true)}
              data-testid="asr-legacy-clean"
            >
              {t("asr.manager.legacy.action")}
            </button>
          )}
        </span>
      </div>
    );
  };

  if (mode === "settings") {
    return (
      <div className="asr-manager" data-testid="asr-manager">
        <div className="asr-manager__panel" data-open={expanded ? "true" : "false"}>
          <div className="asr-manager__head">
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
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => void importModel()}
              disabled={importing || Boolean(jobId)}
              data-testid="asr-manager-import"
            >
              {importing ? t("asr.manager.importing") : t("asr.manager.import")}
            </button>
          </div>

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

        {/* 旧引擎残留横幅放在模型清单**下面**：它是省空间的便利，不该插在热词与模型
            两条核心流程中间打断视线。 */}
        {renderLegacy()}
        {legacyNotice ? (
          <span className="settings__saved" data-testid="asr-legacy-freed">
            {legacyNotice}
          </span>
        ) : null}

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
