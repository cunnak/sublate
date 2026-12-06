/**
 * McpIntegrationCard.tsx —— 设置 · 模型页的「MCP 接入」卡片（S3-C1）。
 * ---------------------------------------------------------------------------
 * 只做三件事：把主进程真实解析出来的启动命令渲染成标准 MCP JSON、给一键复制、
 * 摆一句本地安全边界。**不启动任何进程、不监听端口**，探测全部走
 * `wb:shell:get-mcp-config-info` 这条只读 IPC。
 *
 * 样式沿用设置页既有的 styles__card / settings-actions / wb-button，
 * 不新增渐变、发光或装饰图标（去 AI 味：这一块是给开发者复制配置的，不是海报）。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { hasI18nKey, t } from "../../i18n";
import { getDesktopShell } from "../../system/shell-bridge";

interface ResolvedMcp {
  command: string;
  args: string[];
  mode: string;
}

export function McpIntegrationCard(): ReactNode {
  const [info, setInfo] = useState<ResolvedMcp | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [failed, setFailed] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    const read = getDesktopShell()?.getMcpConfigInfo;
    if (typeof read !== "function") return;
    void Promise.resolve(read())
      .then((raw) => {
        if (cancelled || !raw) return;
        setInfo({
          command: typeof raw.command === "string" ? raw.command : "",
          args: Array.isArray(raw.args) ? raw.args.map((item) => String(item)) : [],
          mode: typeof raw.mode === "string" ? raw.mode : "python-module",
        });
      })
      .catch(() => {
        if (!cancelled) setInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** 标准 MCP 客户端配置；args 为空时省略该键，复制出去更干净。 */
  const json = useMemo(() => {
    if (!info || !info.command) return "";
    const server: Record<string, unknown> = { command: info.command };
    if (info.args.length) server.args = info.args;
    return JSON.stringify({ mcpServers: { videoworkbench: server } }, null, 2);
  }, [info]);

  const copy = useCallback(async (): Promise<void> => {
    if (!json) return;
    setCopied(false);
    setFailed(false);
    const action = getDesktopShell()?.copyText;
    try {
      if (typeof action === "function") {
        const result = await action(json);
        if (result && result.ok === false) throw new Error("copy rejected");
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
      } else {
        throw new Error("clipboard unavailable");
      }
      setCopied(true);
    } catch {
      setFailed(true);
    }
  }, [json]);

  const modeKey = "settings.mcp.mode." + (info?.mode ?? "");
  const modeLabel = hasI18nKey(modeKey) ? t(modeKey) : info?.mode ?? "";

  return (
    <div className="styles__cards" data-testid="settings-mcp-card">
      <div className="styles__card styles__card--stack">
        <span className="styles__card-text">
          <span className="styles__card-title">{t("settings.mcp.title")}</span>
          <span className="styles__card-hint">{t("settings.mcp.subtitle")}</span>
        </span>
        {json ? (
          <>
            <span className="styles__card-hint">
              {t("settings.mcp.commandLabel")}
              {modeLabel ? " · " + modeLabel : null}
            </span>
            <pre className="settings-mcp__code" data-testid="settings-mcp-json">{json}</pre>
            <div className="settings-actions">
              <button
                type="button"
                className="wb-button wb-button--secondary"
                onClick={() => void copy()}
                data-testid="settings-mcp-copy"
              >
                {t("settings.mcp.copy")}
              </button>
              {copied ? (
                <span className="styles__card-hint" data-testid="settings-mcp-copied">{t("settings.mcp.copied")}</span>
              ) : null}
              {failed ? (
                <span className="styles__card-hint" data-testid="settings-mcp-copy-failed">{t("settings.mcp.copyFailed")}</span>
              ) : null}
            </div>
          </>
        ) : (
          <span className="styles__card-hint">{t("settings.mcp.unavailable")}</span>
        )}
        <span className="styles__card-hint">{t("settings.mcp.securityBody")}</span>
      </div>
    </div>
  );
}
