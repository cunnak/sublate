/**
 * DownloadAdvancedSection.tsx —— 设置页 · 下载与网络（组 5）。
 * ---------------------------------------------------------------------------
 * 真实消费的 RPC：
 *   - download.backends → yt-dlp / BBDown 的**活体探测**（found/path/name/module/hint）
 *   - download.bbdown.install → 后台 job 下载安装官方托管 BBDown（job.updated / job.finished 事件 + job.get 兜底）
 *   - app.settings.put  → download.{backend,codec,concurrency,dir_template,
 *                          bbdown_path,bbdown_args,yt_dlp_path,cookies_from}
 *   - fs.pick           → 两个可执行文件的路径选择
 *
 * 画质（quality）与代理（proxy）、YouTube cookies.txt 留在 SettingsPage 的下载 Tab
 * 主体里（那是既有锚点，e2e 按 testid 认它们），本组件只补「后端/编码/并发/命名模板」
 * 与两个二进制路径。**cookies_from 的浏览器选项里不写任何「从浏览器取 cookie」的
 * 命令行字面量**：取值只作为配置枚举透传，命令拼装归后端。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Download, FolderOpen, RefreshCw, Save } from "lucide-react";

import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { resolvePickedPaths } from "../../system/pick-result";
import { Select } from "../../components/ui/Select";
import { DraftNumberInput, DraftTextInput } from "./DraftInput";
import { useRefreshSpin } from "../../components/ui/useRefreshSpin";
import { truncatePathMiddle } from "../../../shared/path-utils";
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


function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }): ReactNode {
  return (
    <div className="styles__card">
      <span className="styles__card-text">
        <span className="styles__card-title">{title}</span>
        {hint ? <span className="styles__card-hint">{hint}</span> : null}
      </span>
      <span className="styles__card-control">{children}</span>
    </div>
  );
}

const BACKEND_OPTIONS = ["ytdlp", "bbdown"];

interface BbdownJobSnapshot {
  id: string;
  type: string;
  status: string;
  progress: number | null;
  result: Obj;
  message: string;
}

/** 兼容 job.created/updated/finished 事件载荷与 job.get 行对象：抽出统一快照。 */
function normalizeBbdownJob(raw: Obj): BbdownJobSnapshot {
  const nested = asRecord(raw.job);
  const merged: Obj = { ...nested, ...raw };
  const errObj = asRecord(merged.error);
  const errText = typeof merged.error === "string" ? merged.error : "";
  return {
    id: pickString(merged, ["id"]) || pickString(nested, ["id"]),
    type: pickString(merged, ["type"]) || pickString(nested, ["type"]),
    status: pickString(merged, ["status"]) || pickString(nested, ["status"]),
    progress: pickNumber(merged, ["progress"]) ?? pickNumber(nested, ["progress"]),
    result: Object.keys(asRecord(merged.result)).length > 0 ? asRecord(merged.result) : asRecord(nested.result),
    message:
      pickString(errObj, ["message"]) ||
      pickString(merged, ["error_message"]) ||
      pickString(nested, ["error_message"]) ||
      errText,
  };
}
const CODEC_OPTIONS = ["h264", "hevc", "av1"];
const COOKIES_FROM_OPTIONS = ["local", "auto", "none", "brave", "chrome", "chromium", "edge", "firefox", "opera", "safari", "vivaldi", "whale"];

export function DownloadAdvancedSection(): ReactNode {
  const settingsState = useAsyncData(async () => asRecord(await callRawRpc("app.settings.get")), []);
  const backendsState = useAsyncData(async () => asRecord(await callRawRpc("download.backends")), []);

  const [message, setMessage] = useState<string>("");
  /** 全站共享的刷新旋转：后端探测要打后端，转满一圈才算给过反馈。 */
  const refreshSpin = useRefreshSpin();
  const [error, setError] = useState<string>("");
  const [showPaths, setShowPaths] = useState<boolean>(false);
  const [templateDraft, setTemplateDraft] = useState<string>("");
  const [templateDirty, setTemplateDirty] = useState<boolean>(false);
  const [bbdownJobId, setBbdownJobId] = useState<string>("");
  const [installing, setInstalling] = useState<boolean>(false);
  const [installProgress, setInstallProgress] = useState<number>(0);
  const [installFeedback, setInstallFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const bbdownJobRef = useRef<string>("");
  const applyJobRef = useRef<(snap: BbdownJobSnapshot) => void>(() => undefined);
  const reloadBackendsRef = useRef<() => void>(() => undefined);

  const download = asRecord((settingsState.data ?? {}).download);

  const notify = (text: string): void => {
    setError("");
    setMessage(text);
  };
  const fail = (caught: unknown): void => {
    setMessage("");
    setError(resolveUnknownError(caught));
  };

  /** 最小嵌套补丁：只提交本屏改到的 download 键。 */
  const patch = (values: Obj): void => {
    void callRawRpc("app.settings.put", { values: { download: values } })
      .then(() => {
        settingsState.reload();
        backendsState.reload();
        notify(t("settings.saved"));
      })
      .catch(fail);
  };

  const pickBinary = (key: "yt_dlp_path" | "bbdown_path"): void => {
    void (async () => {
      setError("");
      setMessage("");
      try {
        const [path] = resolvePickedPaths(await callRawRpc("fs.pick", { kind: "file" }));
        if (!path) return;
        patch({ [key]: path });
      } catch (caught) {
        fail(caught);
      }
    })();
  };

  const backends = backendsState.data ?? {};
  const ytdlp = asRecord(backends.ytdlp);
  const bbdown = asRecord(backends.bbdown);
  const defaultBackend = pickString(backends, ["default"]);

  const ytdlpFound = ytdlp.found === true;
  const bbdownFound = bbdown.found === true;
  const ytdlpPath = pickString(ytdlp, ["path"]);
  const bbdownPath = pickString(bbdown, ["path"]);
  const ytdlpHint = pickString(ytdlp, ["hint"]);
  const managedBbdown = asRecord(backends.bbdown_managed);
  const managedVersion = pickString(managedBbdown, ["version"]);
  const managedVersionClean = managedVersion.replace(/^v/i, "");
  const defaultBackendLabel = defaultBackend === "bbdown" ? "BBDown" : "yt-dlp";

  const backendValue = pickString(download, ["backend"]) || "ytdlp";
  const codecValue = pickString(download, ["codec"]) || "h264";
  const concurrency = pickNumber(download, ["concurrency"]) ?? 2;
  const dirTemplate = pickString(download, ["dir_template"]);
  const bbdownArgs = pickString(download, ["bbdown_args"]);
  const cookiesFrom = pickString(download, ["cookies_from"]) || "local";

  const templateText = templateDirty ? templateDraft : dirTemplate;

  const applyJobSnapshot = (snap: BbdownJobSnapshot): void => {
    if (snap.type && snap.type !== "bbdown.install") return;
    const tracked = bbdownJobRef.current;
    if (!tracked || snap.id !== tracked) return;
    if (snap.status === "succeeded") {
      bbdownJobRef.current = "";
      setBbdownJobId("");
      setInstalling(false);
      setInstallProgress(0);
      const verRaw = pickString(snap.result, ["version"]).replace(/^v/i, "");
      setInstallFeedback({
        tone: "ok",
        text: verRaw
          ? t("settings.download.bbdown.success", { version: verRaw })
          : t("settings.download.bbdown.successFallback", {
              version: t("settings.download.bbdown.latestVersion"),
            }),
      });
      backendsState.reload();
      return;
    }
    if (snap.status === "failed" || snap.status === "canceled") {
      bbdownJobRef.current = "";
      setBbdownJobId("");
      setInstalling(false);
      setInstallProgress(0);
      setInstallFeedback({
        tone: "error",
        text:
          snap.message ||
          (snap.status === "canceled"
            ? t("settings.download.bbdown.canceled")
            : t("settings.download.bbdown.failed")),
      });
      backendsState.reload();
      return;
    }
    setInstalling(true);
    if (snap.progress !== null && Number.isFinite(snap.progress)) {
      const ratio = snap.progress > 1 ? snap.progress / 100 : snap.progress;
      setInstallProgress(Math.max(0, Math.min(1, ratio)));
    }
  };

  useEffect(() => {
    applyJobRef.current = applyJobSnapshot;
    reloadBackendsRef.current = () => backendsState.reload();
  });

  useEffect(() => {
    const bridge = window.wbDesktop;
    if (!bridge?.onEvent) return undefined;
    const off = bridge.onEvent((event) => {
      const name = String(event.name);
      if (name !== "job.updated" && name !== "job.finished") return;
      const snap = normalizeBbdownJob(asRecord(event.payload));
      if (name === "job.finished" && snap.type === "bbdown.install" && snap.id !== bbdownJobRef.current) {
        reloadBackendsRef.current();
        return;
      }
      applyJobRef.current(snap);
    });
    return () => {
      if (typeof off === "function") off();
    };
  }, []);

  // job.finished 是主通道；job.get 低频轮询兜底（事件漏发或窗口未订阅推送时仍能收尾）。
  useEffect(() => {
    if (!bbdownJobId) return undefined;
    let stopped = false;
    const tick = (): void => {
      void callRawRpc("job.get", { id: bbdownJobId })
        .then((row) => {
          if (!stopped) applyJobRef.current(normalizeBbdownJob(asRecord(row)));
        })
        .catch(() => undefined);
    };
    const first = window.setTimeout(tick, 150);
    const timer = window.setInterval(tick, 2000);
    return () => {
      stopped = true;
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [bbdownJobId]);

  const startBbdownInstall = (): void => {
    if (installing) return;
    setInstalling(true);
    setInstallProgress(0);
    setInstallFeedback(null);
    void callRawRpc("download.bbdown.install", { force: false })
      .then((res) => {
        const rec = asRecord(res);
        const id = pickString(rec, ["job_id"]) || pickString(asRecord(rec.job), ["id"]);
        if (!id) {
          setInstalling(false);
          setInstallFeedback({ tone: "error", text: t("settings.download.bbdown.failed") });
          return;
        }
        bbdownJobRef.current = id;
        setBbdownJobId(id);
      })
      .catch((caught: unknown) => {
        setInstalling(false);
        setInstallFeedback({ tone: "error", text: resolveUnknownError(caught) });
      });
  };

  const saveTemplate = (): void => {
    setTemplateDirty(false);
    patch({ dir_template: templateText.trim() });
  };

  return (
    <div className="settings__stack" data-testid="settings-download-advanced">
      {message ? <span className="settings__saved" data-testid="settings-download-save-message">{message}</span> : null}
      {error ? <ErrorLine message={error} /> : null}

      <div className="styles__cards">
        <div className="styles__card styles__card--stack" data-testid="settings-download-backends">
          <div className="dl-backends__head">
            <span className="styles__card-text">
              <span className="styles__card-title">{t("settings.download.backends.title")}</span>
              <span className="styles__card-hint">
                {t("settings.download.backends.default", { backend: defaultBackendLabel })}
              </span>
            </span>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => refreshSpin.trigger(backendsState.reload)}
              data-testid="settings-download-backends-refresh"
            >
              <RefreshCw size={14} className={refreshSpin.spinClassName} /> {t("settings.download.backends.refresh")}
            </button>
          </div>
          <div className="dl-backends__rows">
            <div className="dl-backends__row">
              <div className="dl-backends__info">
                <div className="dl-backends__meta">
                  <strong className="dl-backends__name">yt-dlp</strong>
                  <span className="wb-status-pill" data-tone={ytdlpFound ? "ok" : "danger"}>
                    {ytdlpFound ? t("settings.download.backends.found") : t("settings.download.backends.missing")}
                  </span>
                </div>
                <div className="dl-backends__detail">
                  {ytdlpPath ? (
                    <span className="wb-mono dl-backends__path" title={ytdlpPath}>
                      {truncatePathMiddle(ytdlpPath, 56)}
                    </span>
                  ) : (
                    <span className="dl-backends__hint" title={ytdlpHint || undefined}>
                      {t("settings.download.backends.manualPathHint")}
                    </span>
                  )}
                </div>
              </div>
            </div>
            <div className="dl-backends__row">
              <div className="dl-backends__info">
                <div className="dl-backends__meta">
                  <strong className="dl-backends__name">BBDown</strong>
                  <span
                    className="wb-status-pill"
                    data-tone={installing ? "warn" : bbdownFound ? "ok" : "muted"}
                  >
                    {installing
                      ? t("settings.download.backends.installing")
                      : bbdownFound
                        ? t("settings.download.backends.found")
                        : t("settings.download.backends.notInstalled")}
                  </span>
                  {managedVersion ? (
                    <span className="wb-mono dl-backends__ver">v{managedVersionClean}</span>
                  ) : null}
                </div>
                <div className="dl-backends__detail" data-testid="settings-download-bbdown-managed">
                  {bbdownFound && bbdownPath ? (
                    <span className="wb-mono dl-backends__path" title={bbdownPath}>
                      {truncatePathMiddle(bbdownPath, 56)}
                    </span>
                  ) : (
                    <span className="dl-backends__hint">{t("settings.download.bbdown.managedHint")}</span>
                  )}
                </div>
                {installing ? (
                  <div className="dl-backends__progress" data-testid="settings-download-bbdown-progress">
                    <span>
                      {t("settings.download.bbdown.progress", {
                        percent: Math.round(installProgress * 100),
                      })}
                    </span>
                    <div
                      className="dl-backends__bar"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(installProgress * 100)}
                    >
                      <div
                        className="dl-backends__bar-fill"
                        style={{ width: `${Math.max(4, Math.round(installProgress * 100))}%` }}
                      />
                    </div>
                  </div>
                ) : null}
              </div>
              <div className="dl-backends__actions">
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  disabled={installing}
                  onClick={startBbdownInstall}
                  data-testid="settings-download-bbdown-install"
                >
                  {installing ? (
                    <RefreshCw size={14} className="wb-spin" />
                  ) : (
                    <Download size={14} />
                  )}
                  {" "}
                  {installing
                    ? t("settings.download.bbdown.installing")
                    : bbdownFound
                      ? t("settings.download.bbdown.update")
                      : installFeedback?.tone === "error"
                        ? t("settings.download.bbdown.retry")
                        : t("settings.download.bbdown.install")}
                </button>
              </div>
            </div>
          </div>
          {installFeedback ? (
            <div
              className="dl-backends__feedback"
              data-tone={installFeedback.tone}
              data-testid={
                installFeedback.tone === "ok"
                  ? "settings-download-advanced-message"
                  : "settings-download-bbdown-error"
              }
              role="status"
            >
              {installFeedback.text}
            </div>
          ) : null}
        </div>

        <Row title={t("settings.download.backend.title")} hint={t("settings.download.backend.hint")}>
          <Select
            value={backendValue}
            onValueChange={(value) => patch({ backend: value })}
            options={BACKEND_OPTIONS.map((value) => ({ value, label: tKey("settings.download.backend." + value) }))}
            ariaLabel={t("settings.download.backend.title")}
            triggerTestId="settings-download-backend"
          />
        </Row>
        <Row title={t("settings.download.codec.title")} hint={t("settings.download.codec.hint")}>
          <Select
            value={codecValue}
            onValueChange={(value) => patch({ codec: value })}
            options={CODEC_OPTIONS.map((value) => ({ value, label: tKey("settings.download.codec." + value) }))}
            ariaLabel={t("settings.download.codec.title")}
            triggerTestId="settings-download-codec"
          />
        </Row>
        <Row title={t("settings.download.concurrency.title")} hint={t("settings.download.concurrency.hint")}>
          <DraftNumberInput testId="settings-download-concurrency" value={concurrency} min={1} max={8} onCommit={(next) => patch({ concurrency: next })} />
        </Row>
        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.download.dirTemplate.title")}</span>
            <span className="styles__card-hint">{t("settings.download.dirTemplate.hint")}</span>
          </span>
          <label className="wb-field wb-field--inline">
            <span className="wb-field__control">
              <input
                className="wb-input wb-mono"
                data-testid="settings-download-dir-template"
                value={templateText}
                placeholder={dirTemplate || "{up}/{collection}/{title}/{page_title}"}
                onChange={(event) => {
                  setTemplateDirty(true);
                  setTemplateDraft(event.target.value);
                }}
              />
            </span>
          </label>
          <div className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={saveTemplate}
              data-testid="settings-download-dir-template-save"
            >
              <Save size={14} /> {t("settings.download.dirTemplate.save")}
            </button>
          </div>
        </div>

        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.download.paths.title")}</span>
            <span className="styles__card-hint">
              {t("settings.download.paths.summary", {
                ytdlp: pickString(download, ["yt_dlp_path"]) ? truncatePathMiddle(pickString(download, ["yt_dlp_path"]), 48) : t("settings.storage.unset"),
                bbdown: pickString(download, ["bbdown_path"]) ? truncatePathMiddle(pickString(download, ["bbdown_path"]), 48) : t("settings.storage.unset"),
              })}
            </span>
          </span>
          <div className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--ghost"
              aria-expanded={showPaths}
              onClick={() => setShowPaths((open) => !open)}
              data-testid="settings-download-paths-toggle"
            >
              {showPaths ? t("settings.download.paths.hide") : t("settings.download.paths.show")}
            </button>
          </div>
          {showPaths ? (
            <>
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("settings.download.bbdownPath.title")}</span>
                <span className="wb-field__control">
                  <DraftTextInput testId="settings-download-bbdown-path" value={pickString(download, ["bbdown_path"])} onCommit={(next) => patch({ bbdown_path: next })} />
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    onClick={() => pickBinary("bbdown_path")}
                    data-testid="settings-download-bbdown-pick"
                  >
                    <FolderOpen size={14} /> {t("settings.download.browse")}
                  </button>
                </span>
              </label>
              <label className="wb-field wb-field--inline">
                <span className="wb-field__label">{t("settings.download.bbdownArgs.title")}</span>
                <span className="wb-field__control">
                  <DraftTextInput testId="settings-download-bbdown-args" value={bbdownArgs} className="wb-mono" onCommit={(next) => patch({ bbdown_args: next })} />
                </span>
              </label>
              <div className="wb-field">
                <span className="wb-field__label">{t("settings.download.cookiesFrom.title")}</span>
                <span className="wb-field__control">
                  <Select
                    value={cookiesFrom}
                    onValueChange={(value) => patch({ cookies_from: value })}
                    options={COOKIES_FROM_OPTIONS.map((value) => ({
                      value,
                      label: tKey("settings.download.cookiesFrom." + value),
                    }))}
                    ariaLabel={t("settings.download.cookiesFrom.title")}
                    triggerTestId="settings-download-cookies-from"
                  />
                </span>
                <span className="wb-field__hint">{t("settings.download.cookiesFrom.hint")}</span>
              </div>
            </>
          ) : null}
        </div>
      </div>

      {backendsState.error ? <ErrorLine message={backendsState.error} /> : null}
      {settingsState.error ? <ErrorLine message={settingsState.error} /> : null}
    </div>
  );
}
