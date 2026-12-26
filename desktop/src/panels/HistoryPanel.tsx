/**
 * HistoryPanel.tsx —— 可视化历史栈 + 崩溃恢复宿主。
 * ---------------------------------------------------------------------------
 * 历史面板同时承担 M5-3 的恢复入口：启动时读 workspace.recovery.get，
 * dirty=true 就在 portal 中弹出 RecoveryModal；并在这里挂自动保存控制器，
 * 因为三大全局面板中 HistoryPanel 是常驻 dock 的稳定宿主。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { History, Redo2, Undo2 } from "lucide-react";

import type { JsonObject, RecoveryEnvelope } from "../../shared/ipc-contract";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { Icon } from "../components/ui/Icon";
import { RecoveryModal } from "../components/RecoveryModal";
import { storeActiveProjectId, useOptionalActiveProject } from "../workspace/active-project";
import { getPopoutBridge } from "../system/shell-bridge";
import {
  AutoSaveController,
  bindRecoveryLifecycle,
  buildRecoverySnapshot,
  clearRecoveryEnvelope,
  loadRecoveryEnvelope,
  restoreRecoveryNavigation,
  saveRecoveryEnvelope,
} from "../recovery/auto-save";
import {
  installHistoryKeymapBridge,
  jumpHistoryTo,
  redoHistory,
  undoHistory,
  useHistory,
} from "../history/store";
import type { HistoryScope } from "../history/stack";

function formatHistoryTime(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", { hour12: false });
}

function scopeLabel(scope: HistoryScope): string {
  if (scope === "clip") return t("history.scope.clip");
  if (scope === "merge") return t("history.scope.merge");
  return t("history.scope.subtitle");
}

function readString(source: JsonObject, key: string): string {
  const value = source[key];
  return typeof value === "string" ? value : "";
}

export function HistoryPanel(): ReactNode {
  const history = useHistory();
  const activeProjectContext = useOptionalActiveProject();
  const project = activeProjectContext?.project ?? null;
  const [envelope, setEnvelope] = useState<RecoveryEnvelope | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const projectRef = useRef(project);
  projectRef.current = project;

  useEffect(() => installHistoryKeymapBridge(), []);

  useEffect(() => {
    let alive = true;
    void loadRecoveryEnvelope()
      .then((loaded) => {
        if (!alive) return;
        if (loaded.dirty && loaded.snapshot) setEnvelope(loaded);
      })
      .catch((caught: unknown) => {
        if (alive) setError(resolveUnknownError(caught));
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AutoSaveController({
      collect: () =>
        buildRecoverySnapshot({
          projectId: projectRef.current?.id,
          projectTitle: projectRef.current?.title,
        }),
      save: saveRecoveryEnvelope,
      onError: (caught: unknown) => setError(resolveUnknownError(caught)),
    });
    const onDirty = (): void => controller.noteChange();
    window.addEventListener("wb:workspace-dirty", onDirty);
    const unbindLifecycle = bindRecoveryLifecycle(controller);
    return () => {
      window.removeEventListener("wb:workspace-dirty", onDirty);
      unbindLifecycle();
      controller.dispose();
    };
  }, []);

  const jump = (target: number): void => {
    setError(null);
    void jumpHistoryTo(target).catch((caught: unknown) => setError(resolveUnknownError(caught)));
  };

  const undo = (): void => {
    setError(null);
    void undoHistory().catch((caught: unknown) => setError(resolveUnknownError(caught)));
  };

  const redo = (): void => {
    setError(null);
    void redoHistory().catch((caught: unknown) => setError(resolveUnknownError(caught)));
  };

  const restore = (): void => {
    const snapshot = envelope?.snapshot;
    if (!snapshot) return;
    setRecoveryBusy(true);
    setError(null);
    const projectId = readString(snapshot, "project_id").trim();
    if (projectId) {
      storeActiveProjectId(projectId);
    }
    if (activeProjectContext) {
      if (projectId) activeProjectContext.select(projectId);
      restoreRecoveryNavigation(snapshot, projectId);
    } else {
      const popoutBridge = getPopoutBridge();
      if (popoutBridge?.dispatchAction && projectId) {
        void popoutBridge
          .dispatchAction({
            kind: "restore-recovery",
            projectId,
            stage: readString(snapshot, "stage") || "capture",
            snapshot,
          })
          .then(() => clearRecoveryEnvelope())
          .then(() => setEnvelope(null))
          .catch((caught: unknown) => setError(resolveUnknownError(caught)))
          .finally(() => setRecoveryBusy(false));
        return;
      }
      restoreRecoveryNavigation(snapshot, projectId);
    }
    void clearRecoveryEnvelope()
      .then(() => setEnvelope(null))
      .catch((caught: unknown) => setError(resolveUnknownError(caught)))
      .finally(() => setRecoveryBusy(false));
  };

  const discard = (): void => {
    setRecoveryBusy(true);
    setError(null);
    void clearRecoveryEnvelope()
      .then(() => setEnvelope(null))
      .catch((caught: unknown) => setError(resolveUnknownError(caught)))
      .finally(() => setRecoveryBusy(false));
  };

  const total = history.entries.length;
  const current = history.index;

  return (
    <div className="wb-panel" data-panel="history">
      <div className="wb-panel__body wb-history">
        <div className="wb-history__toolbar">
          <button
            type="button"
            className="wb-button wb-button--secondary wb-button--icon"
            data-testid="history-undo"
            aria-label={t("history.undo")}
            title={t("history.undo")}
            disabled={!history.canUndo}
            onClick={undo}
          >
            <Icon icon={Undo2} size={13} />
          </button>
          <button
            type="button"
            className="wb-button wb-button--secondary wb-button--icon"
            data-testid="history-redo"
            aria-label={t("history.redo")}
            title={t("history.redo")}
            disabled={!history.canRedo}
            onClick={redo}
          >
            <Icon icon={Redo2} size={13} />
          </button>
          <span className="wb-history__spacer" />
          <span className="wb-history__position tnum" data-testid="history-position">
            {t("history.position", { current, total })}
          </span>
        </div>
        {!total ? (
          <div className="wb-empty" data-testid="history-empty">
            <span className="wb-empty__title">
              <Icon icon={History} size={13} /> {t("history.empty")}
            </span>
            <span className="wb-empty__hint">{t("history.emptyHint")}</span>
          </div>
        ) : (
          <ol className="wb-history__list" data-testid="history-list">
            <li>
              <button
                type="button"
                className="wb-history__row"
                data-testid="history-initial"
                data-step="0"
                data-current={current === 0 ? "true" : undefined}
                aria-current={current === 0 ? "step" : undefined}
                title={t("history.jump")}
                onClick={() => jump(0)}
              >
                <span className="wb-history__marker" aria-hidden="true" />
                <span className="wb-history__label">{t("history.initial")}</span>
                <span className="wb-history__summary" />
                <span className="wb-history__time tnum" />
                <span className="wb-history__scope">{t("history.steps", { count: total })}</span>
              </button>
            </li>
            {history.entries.map((entry, index) => {
              const step = index + 1;
              return (
                <li key={entry.id}>
                  <button
                    type="button"
                    className="wb-history__row"
                    data-testid="history-entry"
                    data-step={step}
                    data-scope={entry.scope}
                    data-current={current === step ? "true" : undefined}
                    aria-current={current === step ? "step" : undefined}
                    title={t("history.jump")}
                    onClick={() => jump(step)}
                  >
                    <span className="wb-history__marker" aria-hidden="true" />
                    <span className="wb-history__label">{entry.label}</span>
                    <span className="wb-history__summary">{entry.summary ?? ""}</span>
                    <span className="wb-history__time tnum">{formatHistoryTime(entry.timestamp)}</span>
                    <span className="wb-history__scope">{scopeLabel(entry.scope)}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
        {error ? <p className="wb-muted">{error}</p> : null}
        <RecoveryModal envelope={envelope} busy={recoveryBusy} onRestore={restore} onDiscard={discard} />
      </div>
    </div>
  );
}
