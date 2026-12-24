import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, QrCode, RefreshCw } from "lucide-react";

import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { callRawRpc } from "../system/rpc";
import { Icon } from "./ui/Icon";
import { ErrorLine, StatusPill } from "../pages/business-shared";

export interface BiliAuthStatus {
  logged_in: boolean;
  mid: string;
  uname: string;
  face: string;
  vip_status: number;
  vip_label: string;
}

interface QrSession {
  key: string;
  qrDataUrl: string;
}

export interface BiliAccountCardProps {
  mode?: "settings" | "onboard";
  onStatusChange?: (loggedIn: boolean) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function toStatus(raw: unknown): BiliAuthStatus {
  const body = asRecord(raw);
  return {
    logged_in: body.logged_in === true,
    mid: String(body.mid ?? ""),
    uname: String(body.uname ?? ""),
    face: String(body.face ?? ""),
    vip_status: Number(body.vip_status ?? 0) || 0,
    vip_label: String(body.vip_label ?? ""),
  };
}

const POLL_INTERVAL_MS = 2000;

/** Unified Bilibili account sign-in card shared by Settings → Download and Onboard. */
export function BiliAccountCard({ mode = "settings", onStatusChange }: BiliAccountCardProps): ReactNode {
  const [status, setStatus] = useState<BiliAuthStatus>({
    logged_in: false,
    mid: "",
    uname: "",
    face: "",
    vip_status: 0,
    vip_label: "",
  });
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState<string>("");
  const [qr, setQr] = useState<QrSession | null>(null);
  const [qrState, setQrState] = useState<"idle" | "waiting" | "scanned" | "expired" | "unknown">("idle");
  const [cookieOpen, setCookieOpen] = useState<boolean>(false);
  const [sessdata, setSessdata] = useState<string>("");
  const [biliJct, setBiliJct] = useState<string>("");
  const [dedeUserId, setDedeUserId] = useState<string>("");
  const [error, setError] = useState<string>("");

  const mounted = useRef<boolean>(true);
  const pollingRef = useRef<boolean>(false);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  useEffect(() => {
    mounted.current = true;
    void (async () => {
      try {
        const next = toStatus(await callRawRpc("bili.auth.status", { verify: false }));
        if (!mounted.current) return;
        setStatus(next);
        onStatusChangeRef.current?.(next.logged_in);
      } catch (caught) {
        if (mounted.current) setError(resolveUnknownError(caught));
      } finally {
        if (mounted.current) setLoading(false);
      }
    })();
    return () => {
      mounted.current = false;
    };
  }, []);

  const applyLoggedIn = useCallback((next: BiliAuthStatus): void => {
    if (!mounted.current) return;
    setQr(null);
    setQrState("idle");
    setStatus(next);
    setCookieOpen(false);
    setSessdata("");
    setBiliJct("");
    setDedeUserId("");
    setError("");
    onStatusChangeRef.current?.(true);
  }, []);

  const pollOnce = useCallback(async (key: string): Promise<void> => {
    if (pollingRef.current || !mounted.current) return;
    pollingRef.current = true;
    try {
      const raw = asRecord(await callRawRpc("bili.auth.qr.poll", { key }));
      if (!mounted.current) return;
      const state = String(raw.status ?? "unknown");
      if (state === "confirmed") {
        applyLoggedIn(toStatus(raw));
      } else if (state === "scanned") {
        setQrState("scanned");
      } else if (state === "expired") {
        setQrState("expired");
      } else if (state === "waiting") {
        setQrState("waiting");
      } else {
        setQrState("unknown");
      }
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      pollingRef.current = false;
    }
  }, [applyLoggedIn]);

  const activeKey = qr?.key ?? "";
  const pollActive = activeKey !== "" && qrState !== "expired" && !status.logged_in;
  useEffect(() => {
    if (!activeKey || !pollActive) return undefined;
    const timer = window.setInterval(() => {
      void pollOnce(activeKey);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [activeKey, pollActive, pollOnce]);

  const generateQr = useCallback(async (): Promise<void> => {
    setError("");
    setBusy("qr");
    try {
      const raw = asRecord(await callRawRpc("bili.auth.qr.generate"));
      if (!mounted.current) return;
      setQr({ key: String(raw.key ?? ""), qrDataUrl: String(raw.qr_data_url ?? "") });
      setQrState("waiting");
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setBusy("");
    }
  }, []);

  const refreshStatus = useCallback(async (): Promise<void> => {
    setError("");
    setBusy("refresh");
    try {
      const next = toStatus(await callRawRpc("bili.auth.status", { verify: true }));
      if (!mounted.current) return;
      setStatus(next);
      onStatusChangeRef.current?.(next.logged_in);
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setBusy("");
    }
  }, []);

  const logout = useCallback(async (): Promise<void> => {
    setError("");
    setBusy("logout");
    try {
      await callRawRpc("bili.auth.logout");
      if (!mounted.current) return;
      setQr(null);
      setQrState("idle");
      setStatus({ logged_in: false, mid: "", uname: "", face: "", vip_status: 0, vip_label: "" });
      onStatusChangeRef.current?.(false);
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setBusy("");
    }
  }, []);

  const submitCookies = useCallback(async (): Promise<void> => {
    setError("");
    if (!sessdata.trim() || !biliJct.trim()) {
      setError(t("bili.auth.cookie.hint"));
      return;
    }
    setBusy("cookie");
    try {
      const next = toStatus(
        await callRawRpc("bili.auth.cookies", {
          sessdata: sessdata.trim(),
          bili_jct: biliJct.trim(),
          dedeuserid: dedeUserId.trim(),
        }),
      );
      applyLoggedIn({ ...next, logged_in: true });
    } catch (caught) {
      if (mounted.current) setError(resolveUnknownError(caught));
    } finally {
      if (mounted.current) setBusy("");
    }
  }, [sessdata, biliJct, dedeUserId, applyLoggedIn]);

  return (
    <section
      className={
        mode === "onboard" ? "wb-bili-card wb-bili-card--inline" : "styles__card styles__card--stack wb-bili-card"
      }
      data-testid="bili-account-card"
      data-mode={mode}
      data-logged-in={status.logged_in ? "true" : "false"}
    >
      {mode !== "onboard" ? (
        <div className="wb-bili-card__head">
          <span className="styles__card-title">{t("settings.bili.title")}</span>
          {status.logged_in ? (
            <StatusPill tone="ok">
              <span data-testid="bili-auth-status">{t("bili.auth.loggedIn")}</span>
            </StatusPill>
          ) : (
            <StatusPill tone="muted">{t("bili.auth.notLoggedIn")}</StatusPill>
          )}
        </div>
      ) : (
        <div className="wb-bili-card__status-line">
          {status.logged_in ? (
            <StatusPill tone="ok">
              <span data-testid="bili-auth-status">{t("bili.auth.loggedIn")}</span>
            </StatusPill>
          ) : (
            <StatusPill tone="muted">{t("bili.auth.notLoggedIn")}</StatusPill>
          )}
        </div>
      )}
      {mode !== "onboard" && !status.logged_in ? (
        <span className="styles__card-hint">{t("settings.bili.subtitle")}</span>
      ) : null}

      {status.logged_in ? (
        <div className="wb-bili-card__signed-in">
          <div className="wb-bili-card__identity">
            <span className="wb-bili-card__uname" data-testid="bili-auth-uname">
              {status.uname || status.mid}
            </span>
            {status.mid ? (
              <span className="wb-bili-card__uid">{t("bili.auth.uid", { mid: status.mid })}</span>
            ) : null}
            {status.vip_label ? (
              <StatusPill tone="muted">{status.vip_label}</StatusPill>
            ) : null}
          </div>
          <div className="settings-actions">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              disabled={busy !== "" || loading}
              onClick={() => void refreshStatus()}
              data-testid="bili-auth-refresh"
            >
              <Icon icon={RefreshCw} size={14} />
              {t("bili.auth.refreshStatus")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--ghost"
              disabled={busy !== "" || loading}
              onClick={() => void logout()}
              data-testid="bili-auth-logout"
            >
              {t("bili.auth.logout")}
            </button>
          </div>
        </div>
      ) : (
        <div className="wb-bili-card__login">
          <div className={qr && qr.qrDataUrl ? "wb-bili-card__qr-col wb-bili-card__qr-col--active" : "wb-bili-card__qr-col"}>
            {qr && qr.qrDataUrl ? (
              <div className="wb-bili-card__qr-frame">
                <img
                  className="wb-bili-card__qr-img"
                  src={qr.qrDataUrl}
                  alt={t("bili.auth.qrAlt")}
                  width={144}
                  height={144}
                  data-testid="bili-qr-image"
                />
              </div>
            ) : null}
            <div className="settings-actions">
              <button
                type="button"
                className="wb-button wb-button--secondary"
                disabled={busy !== ""}
                onClick={() => void generateQr()}
                data-testid="bili-qr-generate"
              >
                {qr ? <Icon icon={RefreshCw} size={14} /> : <Icon icon={QrCode} size={14} />}
                {qr ? t("bili.auth.refreshQr") : t("bili.auth.getQr")}
              </button>
            </div>
            {qr ? (
              <span className="wb-bili-card__qr-status" data-testid="bili-qr-status">
                {qrState === "scanned"
                  ? t("bili.auth.qr.scanned")
                  : qrState === "expired"
                    ? t("bili.auth.qr.expired")
                    : t("bili.auth.qr.waiting")}
              </span>
            ) : null}
          </div>

          <div className="wb-bili-card__cookie">
            <button
              type="button"
              className="wb-button wb-button--ghost wb-bili-card__cookie-toggle"
              aria-expanded={cookieOpen}
              onClick={() => setCookieOpen((open) => !open)}
              data-testid="bili-cookie-toggle"
            >
              <span>{t("bili.auth.cookie.toggle")}</span>
              <Icon icon={ChevronDown} size={14} className="wb-bili-card__cookie-chevron" />
            </button>
            {cookieOpen ? (
              <div className="wb-bili-card__cookie-form" data-testid="bili-cookie-form">
                <span className="styles__card-hint">{t("bili.auth.cookie.hint")}</span>
                <label className="wb-field">
                  <span className="wb-field__label">SESSDATA</span>
                  <input
                    type="password"
                    className="wb-input"
                    autoComplete="off"
                    value={sessdata}
                    onChange={(event) => setSessdata(event.target.value)}
                    data-testid="bili-cookie-sessdata"
                  />
                </label>
                <label className="wb-field">
                  <span className="wb-field__label">bili_jct</span>
                  <input
                    type="password"
                    className="wb-input"
                    autoComplete="off"
                    value={biliJct}
                    onChange={(event) => setBiliJct(event.target.value)}
                    data-testid="bili-cookie-bili-jct"
                  />
                </label>
                <label className="wb-field">
                  <span className="wb-field__label">{t("bili.auth.cookie.dedeuserid")}</span>
                  <input
                    type="text"
                    className="wb-input"
                    value={dedeUserId}
                    onChange={(event) => setDedeUserId(event.target.value)}
                    data-testid="bili-cookie-dedeuserid"
                  />
                </label>
                <div className="settings-actions">
                  <button
                    type="button"
                    className="wb-button wb-button--secondary"
                    disabled={busy !== "" || !sessdata.trim() || !biliJct.trim()}
                    onClick={() => void submitCookies()}
                    data-testid="bili-cookie-submit"
                  >
                    {t("bili.auth.cookie.submit")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {error ? <ErrorLine message={error} /> : null}
    </section>
  );
}
