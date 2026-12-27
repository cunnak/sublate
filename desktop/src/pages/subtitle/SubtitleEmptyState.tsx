/**
 * SubtitleEmptyState.tsx —— 字幕台空字幕态聚焦卡片（唯一动作：立即转录 / 刷新）。
 */
import type { ReactNode } from "react";
import { Mic, RefreshCw } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { useRefreshSpin } from "../../components/ui/useRefreshSpin";
import { t } from "../../i18n";

interface SubtitleEmptyStateProps {
  loading: boolean;
  busy: boolean;
  onOpenTranscribe: () => void;
  state: { reload: () => void };
}

export function SubtitleEmptyState({
  loading,
  busy,
  onOpenTranscribe,
  state,
}: SubtitleEmptyStateProps): ReactNode {
  const refreshSpin = useRefreshSpin();
  return (
    <div className="wb-empty-focus" data-testid="subtitle-no-transcript">
      <div className="wb-empty-focus__card">
        {loading ? (
          <span className="wb-empty-focus__hint">{t("page.loading")}</span>
        ) : (
          <>
            <span className="wb-empty-focus__title">{t("subtitle.empty.title")}</span>
            <span className="wb-empty-focus__hint">{t("subtitle.empty.hint")}</span>
          </>
        )}
        <div className="wb-empty-focus__actions">
          <button
            type="button"
            className="wb-button wb-button--primary"
            onClick={onOpenTranscribe}
            data-testid="subtitle-transcribe-empty"
          >
            <Icon icon={Mic} size={15} />
            <span>{t("subtitle.transcribe")}</span>
          </button>
          <button
            type="button"
            className="wb-button wb-button--secondary"
            disabled={busy}
            onClick={() => refreshSpin.trigger(state.reload)}
            data-testid="subtitle-refresh"
          >
            <Icon icon={RefreshCw} size={15} className={refreshSpin.spinClassName} />
            <span>{t("subtitle.refresh")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
