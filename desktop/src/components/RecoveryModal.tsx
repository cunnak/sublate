/**
 * components/RecoveryModal.tsx —— 崩溃恢复入口。
 * ---------------------------------------------------------------------------
 * 只在 workspace.recovery.get 返回 dirty=true 且带 snapshot 时挂载。
 * 一键恢复只做导航/阶段回放并清 dirty；完整字幕内容由 subtitle.save 持久化。
 */
import { useMemo, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, RotateCcw, Trash2 } from "lucide-react";

import type { JsonObject, RecoveryEnvelope } from "../../shared/ipc-contract";
import { hasI18nKey, t, type I18nKey } from "../i18n";
import { Icon } from "./ui/Icon";

export interface RecoveryModalProps {
  envelope: RecoveryEnvelope | null;
  busy?: boolean;
  onRestore: () => void;
  onDiscard: () => void;
}

function readObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function readText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function formatRecoveryTime(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function stageText(stage: string): string {
  const key = "stage." + stage + ".title";
  return stage && hasI18nKey(key) ? t(key as I18nKey) : stage;
}

export function RecoveryModal({ envelope, busy = false, onRestore, onDiscard }: RecoveryModalProps): ReactNode {
  const snapshot = envelope?.snapshot ? readObject(envelope.snapshot) : null;
  const subtitleDraft = useMemo(() => readObject(snapshot?.subtitle_draft), [snapshot]);
  const clipDraft = useMemo(() => readObject(snapshot?.clip_draft), [snapshot]);
  const historyDraft = useMemo(() => readObject(snapshot?.history), [snapshot]);
  const savedAt = envelope?.saved_at || readText(snapshot?.saved_at);
  if (!envelope?.dirty || !snapshot) return null;

  const projectTitle = readText(snapshot.project_title) || t("topbar.project.none");
  const stage = readText(snapshot.stage) || "capture";
  const body = (
    <div className="wb-dialog__overlay" data-testid="recovery-modal">
      <div className="wb-dialog__content wb-recovery__dialog" role="dialog" aria-modal="true" aria-labelledby="wb-recovery-title">
        <div className="wb-dialog__header">
          <span className="wb-recovery__badge" aria-hidden="true">
            <Icon icon={AlertTriangle} size={16} />
          </span>
          <span className="wb-dialog__title" id="wb-recovery-title">
            {t("recovery.title")}
          </span>
          <span className="wb-dialog__description">{t("recovery.description")}</span>
        </div>
        <div className="wb-dialog__body wb-recovery__body">
          <p className="wb-recovery__time tnum">{t("recovery.lastSave", { time: formatRecoveryTime(savedAt) })}</p>
          <dl className="wb-recovery__facts">
            <dt>{t("recovery.project", { title: projectTitle })}</dt>
            <dd>{t("recovery.stage", { stage: stageText(stage) })}</dd>
            <dt>{t("recovery.subtitleDraft", { count: readNumber(subtitleDraft?.count) })}</dt>
            <dd>{t("recovery.clipDraft", { count: readNumber(clipDraft?.count) })}</dd>
            <dt>{t("recovery.history", { count: readNumber(historyDraft?.count) })}</dt>
            <dd className="wb-recovery__history-index tnum">
              {t("history.position", { current: readNumber(historyDraft?.index), total: readNumber(historyDraft?.count) })}
            </dd>
          </dl>
        </div>
        <div className="wb-dialog__footer">
          <button type="button" className="wb-button wb-button--secondary" data-testid="recovery-discard" disabled={busy} onClick={onDiscard}>
            <Icon icon={Trash2} size={13} /> {busy ? t("recovery.discarding") : t("recovery.discard")}
          </button>
          <button type="button" className="wb-button wb-button--primary" data-testid="recovery-restore" disabled={busy} onClick={onRestore}>
            <Icon icon={RotateCcw} size={13} /> {busy ? t("recovery.restoring") : t("recovery.restore")}
          </button>
        </div>
      </div>
    </div>
  );
  return typeof document === "undefined" ? body : createPortal(body, document.body);
}
