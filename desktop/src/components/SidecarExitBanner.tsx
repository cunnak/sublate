/**
 * SidecarExitBanner.tsx -- Semantic alert banner shown when the local Python
 * sidecar exits unexpectedly (`app.sidecar-exited`).
 * Zero bare CJK (all copy via i18n) and zero hardcoded colors (tokens.css only).
 */
import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, X } from "lucide-react";

import { useT } from "../i18n";
import { Icon } from "./ui/Icon";
import "../styles/sidecar-banner.css";

export interface SidecarExitState {
  code: number | null;
  signal: string | null;
  reason: string;
}

/** Pure payload parser so unit tests can verify event consumption without DOM. */
export function parseSidecarExitPayload(payload: unknown): SidecarExitState {
  const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const code = typeof rec.code === "number" && Number.isFinite(rec.code) ? rec.code : null;
  const signal = typeof rec.signal === "string" && rec.signal.trim() ? rec.signal.trim() : null;
  const reason = typeof rec.reason === "string" ? rec.reason.trim() : "";
  return { code, signal, reason };
}

/** Format technical exit metadata (code / signal / reason) for display. */
export function formatSidecarExitDetail(info: SidecarExitState): string {
  const parts: string[] = [];
  if (info.code !== null) parts.push("code=" + info.code);
  if (info.signal) parts.push("signal=" + info.signal);
  if (info.reason) parts.push(info.reason);
  return parts.join(", ");
}

export function SidecarExitBanner(): ReactNode {
  const t = useT();
  const [exitInfo, setExitInfo] = useState<SidecarExitState | null>(null);
  const [dismissed, setDismissed] = useState<boolean>(false);

  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.wbDesktop : undefined;
    if (!bridge || typeof bridge.onEvent !== "function") return undefined;
    const off = bridge.onEvent((event) => {
      if (event.name !== "app.sidecar-exited") return;
      setExitInfo(parseSidecarExitPayload(event.payload));
      setDismissed(false);
    });
    return () => {
      if (typeof off === "function") off();
    };
  }, []);

  if (!exitInfo || dismissed) return null;

  const detail = formatSidecarExitDetail(exitInfo);

  return (
    <div
      className="wb-sidecar-banner"
      role="alert"
      aria-live="assertive"
      data-testid="sidecar-exit-banner"
    >
      <Icon icon={AlertTriangle} size={15} className="wb-sidecar-banner__icon" />
      <div className="wb-sidecar-banner__copy">
        <strong className="wb-sidecar-banner__title">{t("sidecar.exited.title")}</strong>
        <span className="wb-sidecar-banner__body">{t("sidecar.exited.body")}</span>
        {detail ? (
          <span className="wb-sidecar-banner__detail" data-testid="sidecar-exit-detail">
            {t("sidecar.exited.detail", { detail })}
          </span>
        ) : null}
      </div>
      <button
        type="button"
        className="wb-icon-btn wb-sidecar-banner__dismiss"
        data-testid="sidecar-exit-dismiss"
        aria-label={t("sidecar.exited.dismiss")}
        title={t("sidecar.exited.dismiss")}
        onClick={() => setDismissed(true)}
      >
        <Icon icon={X} size={13} />
      </button>
    </div>
  );
}
