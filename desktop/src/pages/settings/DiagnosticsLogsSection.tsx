/**
 * DiagnosticsLogsSection.tsx —— 设置页 · 诊断与日志（组 6 后半）。
 * ---------------------------------------------------------------------------
 * 真实消费的 RPC：
 *   - app.diagnostics  → 导出诊断 zip（环境 + 脱敏配置 + 最近日志），落本地不上传
 *   - app.log_tail     → 最近 N 行日志（已脱敏）+ 目录里有哪些日志文件
 *   - fs.reveal        → 在资源管理器中打开日志目录
 *
 * 复制走 getDesktopShell()?.copyText（主进程剪贴板），没有就退回 navigator.clipboard，
 * 两条都失败时明确显示失败态——不许把「点了没反应」当成成功。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ClipboardCopy, FileWarning, FolderOpen, RefreshCw } from "lucide-react";

import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { getDesktopShell } from "../../system/shell-bridge";
import { callRawRpc } from "../../system/rpc";
import { Select } from "../../components/ui/Select";
import { useRefreshSpin } from "../../components/ui/useRefreshSpin";
import {
  asRecord,
  asRows,
  ErrorLine,
  formatBytes,
  pickNumber,
  pickString,
  useAsyncData,
  type Obj,
} from "../business-shared";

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

const LINE_OPTIONS = ["100", "200", "500", "1000"];

export function DiagnosticsLogsSection(): ReactNode {
  const [lines, setLines] = useState<number>(200);
  /** 全站共享的刷新旋转：日志要重新拉后端，转满一圈才算给过反馈。 */
  const refreshSpin = useRefreshSpin();
  const logsState = useAsyncData(async () => asRecord(await callRawRpc("app.log_tail", { lines })), [lines]);
  const [busy, setBusy] = useState<string>("");
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [copied, setCopied] = useState<boolean>(false);
  const [copyFailed, setCopyFailed] = useState<boolean>(false);

  const notify = (text: string): void => {
    setError("");
    setMessage(text);
  };
  const fail = (caught: unknown): void => {
    setMessage("");
    setError(resolveUnknownError(caught));
  };

  useEffect(() => {
    setCopied(false);
    setCopyFailed(false);
  }, [logsState.data]);

  const text = pickString(logsState.data ?? {}, ["text"]);
  const logDir = pickString(logsState.data ?? {}, ["dir"]);
  const logFile = pickString(logsState.data ?? {}, ["file"]);
  const lineCount = pickNumber(logsState.data ?? {}, ["lines"]) ?? 0;
  const files = asRows(logsState.data?.files);

  const copy = useCallback(async (): Promise<void> => {
    if (!text) return;
    setCopied(false);
    setCopyFailed(false);
    const action = getDesktopShell()?.copyText;
    try {
      if (typeof action === "function") {
        const result = await action(text);
        if (result && result.ok === false) throw new Error("copy rejected");
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error("clipboard unavailable");
      }
      setCopied(true);
    } catch {
      setCopyFailed(true);
    }
  }, [text]);

  const exportBundle = (): void => {
    setBusy("bundle");
    setError("");
    setMessage("");
    void callRawRpc("app.diagnostics", { path: "", log_lines: Math.max(20, Math.min(5000, lines)) })
      .then((raw) => {
        const result = asRecord(raw);
        const path = pickString(result, ["path"]);
        const bytes = pickNumber(result, ["bytes"]);
        notify(t("settings.diagnostics.exported", { path: path || "—", size: formatBytes(bytes) }));
      })
      .catch(fail)
      .finally(() => setBusy(""));
  };

  const revealDir = (): void => {
    if (!logDir) return;
    void callRawRpc("fs.reveal", { path: logDir }).catch(fail);
  };

  return (
    <div className="settings__stack" data-testid="settings-diagnostics">
      {message ? <span className="settings__saved" data-testid="settings-diagnostics-message">{message}</span> : null}
      {error ? <ErrorLine message={error} /> : null}

      <div className="styles__cards">
        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.diagnostics.title")}</span>
            <span className="styles__card-hint">{t("settings.diagnostics.hint")}</span>
          </span>
          <div className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--primary"
              onClick={exportBundle}
              disabled={busy === "bundle"}
              data-testid="settings-diagnostics-export"
            >
              <FileWarning size={14} /> {t("settings.diagnostics.export")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={revealDir}
              disabled={!logDir}
              data-testid="settings-diagnostics-open-dir"
            >
              <FolderOpen size={14} /> {t("settings.diagnostics.openDir")}
            </button>
          </div>
        </div>

        <Row
          title={t("settings.logs.title")}
          hint={logFile ? t("settings.logs.file", { file: logFile }) : t("settings.logs.none")}
        >
          <span className="settings-actions">
            <Select
              value={String(lines)}
              onValueChange={(value) => setLines(Number(value) || 200)}
              options={LINE_OPTIONS.map((value) => ({ value, label: t("settings.logs.lines", { count: Number(value) }) }))}
              ariaLabel={t("settings.logs.linesLabel")}
              triggerTestId="settings-logs-lines"
            />
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => refreshSpin.trigger(logsState.reload)}
             data-testid="settings-logs-refresh"
           >
              <RefreshCw size={14} className={refreshSpin.spinClassName} /> {t("settings.logs.refresh")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              onClick={() => void copy()}
              disabled={!text}
              data-testid="settings-logs-copy"
            >
              <ClipboardCopy size={14} /> {t("settings.logs.copy")}
            </button>
            {copied ? <span className="styles__card-hint" data-testid="settings-logs-copied">{t("settings.logs.copied")}</span> : null}
            {copyFailed ? <span className="styles__card-hint" data-testid="settings-logs-copy-failed">{t("settings.logs.copyFailed")}</span> : null}
          </span>
        </Row>

        <div className="styles__card styles__card--stack">
          <span className="styles__card-text">
            <span className="styles__card-title">{t("settings.logs.tailTitle")}</span>
            <span className="styles__card-hint">{t("settings.logs.tailHint", { count: lineCount })}</span>
          </span>
          <pre className="settings-mcp__code" data-testid="settings-logs-tail">{text || t("settings.logs.none")}</pre>
        </div>

        {files.length ? (
          <div className="styles__card styles__card--stack">
            <span className="styles__card-text">
              <span className="styles__card-title">{t("settings.logs.filesTitle")}</span>
              <span className="styles__card-hint">{t("settings.logs.filesHint", { count: files.length })}</span>
            </span>
            <table className="wb-table" data-testid="settings-logs-files">
              <thead>
                <tr>
                  <th>{t("settings.logs.col.name")}</th>
                  <th>{t("settings.logs.col.size")}</th>
                </tr>
              </thead>
              <tbody>
                {files.map((row) => {
                  const name = pickString(row, ["name"]);
                  return (
                    <tr key={name}>
                      <td className="wb-mono">{name}</td>
                      <td className="wb-mono">{formatBytes(pickNumber(row, ["bytes"]))}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      {logsState.error ? <ErrorLine message={logsState.error} /> : null}
    </div>
  );
}
