/**
 * UpdateCard.tsx —— 关于页「软件更新」卡（Batch 4B）。
 * ---------------------------------------------------------------------------
 * 状态与动作全部来自 system/updater.ts（主进程 electron/updater.ts 是唯一真源）；
 * 本文件只负责呈现与活跃任务二次确认（D9-8a）。
 */
import { useState, type ReactNode } from "react";
import { CheckCircle2, ExternalLink } from "lucide-react";

import type { UpdaterStatus } from "../../../shared/ipc-contract";
import { Dialog } from "../../components/ui/Dialog";
import { t, type I18nKey } from "../../i18n";
import { setAutoCheckUpdates, useDesktopShellPrefs } from "../../system/desktop-prefs";
import { callRawRpc } from "../../system/rpc";
import {
  cancelUpdateDownload,
  checkForUpdates,
  countActiveJobsFromList,
  downloadUpdate,
  formatUpdaterBytes,
  installUpdateAndRestart,
  openUpdaterReleasePage,
  parseReleaseNotes,
  revealDownloadedUpdate,
  useUpdaterState,
} from "../../system/updater";

/** 状态圆点与文字的语义色档：纯文本徽标，无药丸外框。 */
const STATUS_TONE: Record<UpdaterStatus, "neutral" | "accent" | "active" | "danger"> = {
  idle: "neutral",
  checking: "active",
  up_to_date: "neutral",
  available: "accent",
  downloading: "active",
  ready: "accent",
  error: "danger",
};

const STATUS_LABEL: Record<UpdaterStatus, I18nKey> = {
  idle: "updater.status.idle",
  checking: "updater.status.checking",
  up_to_date: "updater.status.up_to_date",
  available: "updater.status.available",
  downloading: "updater.status.downloading",
  ready: "updater.status.ready",
  error: "updater.status.error",
};

export function UpdateCard({ fallbackVersion = "" }: { fallbackVersion?: string }): ReactNode {
  const updater = useUpdaterState();
  const prefs = useDesktopShellPrefs();
  const [confirmOpen, setConfirmOpen] = useState<boolean>(false);
  const [activeJobs, setActiveJobs] = useState<number>(0);

  const status = updater.status;
  const showMetaCheck = status === "idle" || status === "up_to_date" || status === "checking";
  const hasNewVersion =
    (status === "available" || status === "downloading" || status === "ready") &&
    updater.latestVersion.trim() !== "";
  const rawCurrent = updater.currentVersion.trim() || fallbackVersion.trim();
  const currentVersion = rawCurrent && rawCurrent !== "—" ? rawCurrent.replace(/^v/i, "") : "";
  const percent = Math.max(0, Math.min(100, Math.round(updater.progress * 100)));
  const assetKindLabel = t(updater.assetKind === "portable" ? "updater.asset.portable" : "updater.asset.nsis");

  const noteLines = status === "available" || status === "ready"
    ? parseReleaseNotes(updater.releaseNotes, updater.latestVersion)
    : [];
  const noteBlocks: Array<{ kind: "heading" | "text" | "items"; texts: string[] }> = [];
  for (const line of noteLines) {
    const last = noteBlocks[noteBlocks.length - 1];
    if (line.kind === "item") {
      if (last && last.kind === "items") last.texts.push(line.text);
      else noteBlocks.push({ kind: "items", texts: [line.text] });
    } else {
      noteBlocks.push({ kind: line.kind, texts: [line.text] });
    }
  }

  /** 点「退出并安装更新」：先数活跃任务；数不到按 0 处理，不阻塞安装。 */
  const requestInstall = async (): Promise<void> => {
    let count = 0;
    try {
      count = countActiveJobsFromList(await callRawRpc("job.list"));
    } catch {
      count = 0;
    }
    if (count > 0) {
      setActiveJobs(count);
      setConfirmOpen(true);
      return;
    }
    await installUpdateAndRestart();
  };

  return (
    <section className="about__card about-update" data-testid="about-update-card">
      <div className="about-update__head">
        <h2 className="about__card-title">{t("updater.card.title")}</h2>
        <span
          className="about-update__badge"
          data-tone={STATUS_TONE[status]}
          data-testid="updater-status-badge"
        >
          {t(STATUS_LABEL[status])}
        </span>
      </div>

      <div className="about-update__meta">
        <span className="about-update__meta-text">
          <span>{t("updater.currentVersion")}</span>
          <span className="tnum">{currentVersion ? "v" + currentVersion : "—"}</span>
          <span className="about-update__meta-sep" aria-hidden="true">·</span>
          <span>{t("updater.lastChecked")}{t("common.colon")}</span>
          <span className="tnum" data-testid="updater-checked-at">
            {updater.checkedAt ? new Date(updater.checkedAt).toLocaleString() : t("updater.neverChecked")}
          </span>
        </span>
        {showMetaCheck ? (
          <button
            type="button"
            className="wb-button wb-button--secondary"
            data-testid="updater-check-btn"
            disabled={status === "checking"}
            onClick={() => { void checkForUpdates(true); }}
          >
            {t("updater.check")}
          </button>
        ) : null}
      </div>

      {hasNewVersion ? (
        <div className="about-update__release">
          <p className="about-update__version">
            <span className="about-update__version-number tnum">v{updater.latestVersion}</span>
            <span className="about-update__asset">
              · {assetKindLabel}
              {updater.bytesTotal > 0 ? " · " + formatUpdaterBytes(updater.bytesTotal) : ""}
            </span>
          </p>

          {noteBlocks.length > 0 ? (
            <div className="about-update__notes" data-testid="updater-release-notes">
              {noteBlocks.map((block, index) =>
                block.kind === "items" ? (
                  <ul key={index} className="about-update__notes-list">
                    {block.texts.map((text, itemIndex) => <li key={itemIndex}>{text}</li>)}
                  </ul>
                ) : (
                  <p key={index} className={block.kind === "heading" ? "about-update__notes-heading" : "about-update__notes-text"}>
                    {block.texts[0]}
                  </p>
                ),
              )}
            </div>
          ) : null}

          {status === "available" ? (
            <div className="about-update__actions">
              <button
                type="button"
                className="wb-button wb-button--primary"
                data-testid="updater-download-btn"
                onClick={() => { void downloadUpdate(); }}
              >
                {t("updater.download")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--secondary"
                data-testid="updater-open-release-btn"
                onClick={() => { void openUpdaterReleasePage(); }}
              >
                <ExternalLink size={12} /> {t("updater.openRelease")}
              </button>
              <button
                type="button"
                className="wb-button wb-button--ghost"
                data-testid="updater-check-btn"
                onClick={() => { void checkForUpdates(true); }}
              >
                {t("updater.recheck")}
              </button>
            </div>
          ) : null}

          {status === "downloading" ? (
            <div className="about-update__stack">
              <div
                className="about-update__progress"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
              >
                <span className="about-update__progress-fill" style={{ width: percent + "%" }} />
              </div>
              <div className="about-update__progress-meta tnum">
                <span>{t("updater.progress.percent", { percent })}</span>
                <span>
                  {t("updater.progress.bytes", {
                    downloaded: formatUpdaterBytes(updater.bytesDownloaded),
                    total: formatUpdaterBytes(updater.bytesTotal),
                  })}
                </span>
              </div>
              <div className="about-update__buttons">
                <button
                  type="button"
                  className="wb-button wb-button--secondary"
                  data-testid="updater-cancel-btn"
                  onClick={() => { void cancelUpdateDownload(); }}
                >
                  {t("updater.cancelDownload")}
                </button>
              </div>
            </div>
          ) : null}

          {status === "ready" ? (
            <div className="about-update__stack">
              <p className="about-update__verified" data-testid="updater-sha-verified">
                <CheckCircle2 size={14} className="about-update__verified-icon" />
                <span>{t("updater.shaVerified")}</span>
              </p>
              {updater.isPackaged ? null : (
                <p className="about-update__hint" data-testid="updater-dev-blocked">{t("updater.devBlocked")}</p>
              )}
              <div className="about-update__buttons">
                {updater.assetKind === "portable" ? (
                  <button
                    type="button"
                    className="wb-button wb-button--primary"
                    data-testid="updater-reveal-btn"
                    onClick={() => { void revealDownloadedUpdate(); }}
                  >
                    {t("updater.reveal")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="wb-button wb-button--primary"
                    data-testid="updater-install-btn"
                    disabled={!updater.isPackaged}
                    onClick={() => { void requestInstall(); }}
                  >
                    {t("updater.install")}
                  </button>
                )}
              </div>
              {updater.assetKind === "portable" ? (
                <p className="about-update__hint">{t("updater.portableHint")}</p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {status === "error" ? (
        <div className="about-update__stack">
          <p className="about-update__error" data-testid="updater-error">{updater.errorMessage}</p>
          <div className="about-update__buttons">
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="updater-retry-btn"
              onClick={() => { void checkForUpdates(true); }}
            >
              {t("updater.retry")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="updater-open-release-btn"
              onClick={() => { void openUpdaterReleasePage(); }}
            >
              <ExternalLink size={12} /> {t("updater.openRelease")}
            </button>
          </div>
        </div>
      ) : null}

      <div className="about-update__auto">
        <span className="about-update__auto-text">
          <span className="about-update__auto-title">{t("updater.autoCheck.title")}</span>
          <span className="about-update__auto-hint">{t("updater.autoCheck.hint")}</span>
        </span>
        <label className="wb-switch">
          <input
            type="checkbox"
            data-testid="updater-auto-check-toggle"
            aria-label={t("updater.autoCheck.title")}
            checked={prefs.autoCheckUpdates}
            onChange={(event) => setAutoCheckUpdates(event.target.checked)}
          />
          <span className="wb-switch__track" aria-hidden="true"><span className="wb-switch__thumb" /></span>
        </label>
      </div>

      <Dialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t("updater.activeJobs.title")}
        description={t("updater.activeJobs.body", { count: activeJobs })}
        contentTestId="updater-active-jobs-dialog"
        footer={
          <>
            <button
              type="button"
              className="wb-button wb-button--secondary"
              data-testid="updater-confirm-later-btn"
              onClick={() => setConfirmOpen(false)}
            >
              {t("updater.activeJobs.later")}
            </button>
            <button
              type="button"
              className="wb-button wb-button--primary"
              data-testid="updater-confirm-install-btn"
              onClick={() => {
                setConfirmOpen(false);
                void installUpdateAndRestart();
              }}
            >
              {t("updater.activeJobs.confirm")}
            </button>
          </>
        }
      />
    </section>
  );
}
