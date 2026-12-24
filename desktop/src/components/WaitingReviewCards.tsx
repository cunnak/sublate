import { useCallback, useEffect, useState, type ReactNode } from "react";
import { X } from "lucide-react";

import { Icon } from "./ui/Icon";
import { t } from "../i18n";
import { callRpc } from "../system/rpc";
import { ACTIVE_PROJECT_CHANGED_EVENT } from "../workspace/active-project";
import {
  buildVisibleReviewCards,
  pruneDismissedSignatures,
  reduceReviewEvent,
  reviewItemsFromPayload,
  type ReviewReminderSource,
} from "../system/review-reminder";

export interface WaitingReviewCardsProps {
  stage: string;
  activeProjectId: string;
  onOpenClipReview: (projectId: string) => void;
}

/**
 * Bottom-right persistent waiting_review cards. Never auto-expire on a timer;
 * disappear when the project is opened in Clip, dismissed, or leaves waiting_review.
 */
export function WaitingReviewCards({
  stage,
  activeProjectId,
  onOpenClipReview,
}: WaitingReviewCardsProps): ReactNode {
  const [sources, setSources] = useState<ReviewReminderSource[]>([]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [eventProjectId, setEventProjectId] = useState<string>("");
  // 渲染期直接合并最新 prop 与事件推送，杜绝 effect 同步造成的一帧滞后。
  const currentProjectId = activeProjectId || eventProjectId;

  useEffect(() => {
    const onActiveChange = (event: Event): void => {
      const detail = (event as CustomEvent).detail as { projectId?: unknown } | undefined;
      if (detail && typeof detail.projectId === "string") setEventProjectId(detail.projectId);
    };
    window.addEventListener(ACTIVE_PROJECT_CHANGED_EVENT, onActiveChange);
    return () => window.removeEventListener(ACTIVE_PROJECT_CHANGED_EVENT, onActiveChange);
  }, []);

  useEffect(() => {
    let alive = true;
    void callRpc("task_mode.pending_reviews")
      .then((raw) => {
        if (alive) setSources(reviewItemsFromPayload(raw));
      })
      .catch(() => {
        /* Keep event-fed state when RPC is temporarily unavailable. */
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.wbDesktop : undefined;
    if (!bridge || typeof bridge.onEvent !== "function") return undefined;
    return bridge.onEvent((event) => {
      setSources((prev) => reduceReviewEvent(prev, event.name, event.payload));
    });
  }, []);

  // Prune stale dismissed signatures once the underlying review items leave waiting_review.
  useEffect(() => {
    setDismissed((prev) => {
      const next = pruneDismissedSignatures(sources, prev);
      return next.size === prev.size ? prev : next;
    });
  }, [sources]);

  // Entering the project in Clip stage acknowledges that review card for this entry.
  useEffect(() => {
    if (stage !== "clip" || !currentProjectId) return;
    const matching = sources.filter((row) => row.projectId === currentProjectId);
    if (!matching.length) return;
    const signatures = new Set(buildVisibleReviewCards(matching, new Set(), "", "").map((c) => c.signature));
    setDismissed((prev) => new Set([...prev, ...signatures]));
  }, [stage, currentProjectId, sources]);

  const dismiss = useCallback((signature: string) => {
    setDismissed((prev) => new Set(prev).add(signature));
  }, []);

  const openReview = useCallback(
    (projectId: string, signature: string) => {
      setDismissed((prev) => new Set(prev).add(signature));
      onOpenClipReview(projectId);
    },
    [onOpenClipReview],
  );

  const cards = buildVisibleReviewCards(sources, dismissed, stage, currentProjectId);
  if (!cards.length) return null;

  return (
    <div className="wb-review-reminders" data-testid="waiting-review-reminders">
      {cards.map((card, index) => (
        <div
          key={card.signature}
          className="wb-review-reminder"
          role="status"
          data-testid="waiting-review-card"
          data-project-id={card.projectId}
          data-pipeline-id={card.pipelineId}
        >
          <div className="wb-review-reminder__head">
            <span className="wb-review-reminder__title">{t("reviewReminder.title")}</span>
            <button
              type="button"
              className="wb-icon-button wb-review-reminder__close"
              aria-label={t("reviewReminder.dismissLabel")}
              title={t("reviewReminder.dismissLabel")}
              data-testid="waiting-review-dismiss"
              onClick={() => dismiss(card.signature)}
            >
              <Icon icon={X} size={14} />
            </button>
          </div>
          <div className="wb-review-reminder__project" data-testid="waiting-review-project">
            {card.projectTitle || t("reviewReminder.projectFallback")}
          </div>
          <div className="wb-review-reminder__footer">
            <div className="wb-review-reminder__hint">
              {card.candidateCount > 0
                ? t("reviewReminder.hint", { count: card.candidateCount })
                : t("reviewReminder.hintGeneric")}
            </div>
            <div className="wb-review-reminder__actions">
              <button
                type="button"
                className={
                  index === 0 ? "wb-button wb-button--primary" : "wb-button wb-button--secondary"
                }
                data-testid="waiting-review-open-clip"
                onClick={() => openReview(card.projectId, card.signature)}
              >
                {t("reviewReminder.openClip")}
              </button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
