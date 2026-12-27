/**
 * ClipToolbar.tsx —— 切片台顶栏单层主操作条。
 */
import type { ReactNode } from "react";
import { Film, HelpCircle, PanelRightClose, PanelRightOpen, RefreshCw } from "lucide-react";

import { Icon } from "../../components/ui/Icon";
import { Popover } from "../../components/ui/Popover";
import { useRefreshSpin } from "../../components/ui/useRefreshSpin";
import { t } from "../../i18n";
import { AnalyzePopover } from "./AnalyzePopover";
import { formatSourceDurationLabel, type ClipCandidate } from "./clip-logic";
import type { AnalyzeRequest, ChapterGranularity } from "./clip-longform-actions";
import { TopicCompileDialog } from "./TopicCompileDialog";

interface ClipToolbarProps {
  projectId: string;
  candidatesCount: number;
  durationMs: number;
  analyzing: boolean;
  defaultGranularity: ChapterGranularity;
  onStartAnalyze: (request: Omit<AnalyzeRequest, "projectId">) => void;
  chapterOptions: ClipCandidate[];
  onStartTopicCompile: (topic: string, maxDurationSec: number, chapterIds: string[] | null) => void;
  onCreate: () => void;
  onReload: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  specSummary: string;
  activeReviewPresent: boolean;
  hasSelected: boolean;
  onExportClip: () => void;
}

export function ClipToolbar({
  projectId,
  candidatesCount,
  durationMs,
  analyzing,
  defaultGranularity,
  onStartAnalyze,
  chapterOptions,
  onStartTopicCompile,
  onCreate,
  onReload,
  inspectorOpen,
  onToggleInspector,
  specSummary,
  activeReviewPresent,
  hasSelected,
  onExportClip,
}: ClipToolbarProps): ReactNode {
  const refreshSpin = useRefreshSpin();
  return (
    <div className="wb-page__toolbar wb-page__toolbar--dense" role="toolbar" aria-label={t("clip.toolbar.label")} data-testid="clip-toolbar">
      <span className="wb-page__stat" data-testid="clip-meta">{t("clip.meta", { count: candidatesCount, duration: formatSourceDurationLabel(durationMs) })}</span>
      <span className="wb-page__spacer" />
      <AnalyzePopover
        disabled={analyzing}
        defaultGranularity={defaultGranularity}
        variant={candidatesCount === 0 ? "primary" : "secondary"}
        onSubmit={onStartAnalyze}
      />
      <TopicCompileDialog chapters={chapterOptions} onSubmit={onStartTopicCompile} projectId={projectId} />
      <button type="button" className="wb-button wb-button--secondary" data-testid="clip-create" onClick={onCreate}>
        <Icon icon={Film} size={15} />
        <span>{t("clip.create")}</span>
      </button>
      <button type="button" className="wb-button wb-button--secondary wb-button--icon" data-testid="clip-refresh" aria-label={t("clip.refresh")} title={t("clip.refresh")} onClick={() => refreshSpin.trigger(onReload)}>
        <Icon icon={RefreshCw} size={15} className={refreshSpin.spinClassName} />
      </button>
      <button
        type="button"
        className={"wb-button wb-button--secondary" + (inspectorOpen ? " wb-button--icon" : "")}
        aria-pressed={inspectorOpen}
        aria-label={inspectorOpen ? t("clip.inspector.hide") : t("clip.inspector.show")}
        title={inspectorOpen ? t("clip.inspector.hide") : t("clip.inspector.show")}
        data-testid="clip-inspector-toggle"
        onClick={onToggleInspector}
      >
        <Icon icon={inspectorOpen ? PanelRightClose : PanelRightOpen} size={15} />
        {inspectorOpen ? null : <span>{t("clip.inspector.toggle")}</span>}
      </button>
      <span className="wb-toolbar__divider" aria-hidden="true" />
      <span className="wb-clip-spec" data-testid="clip-spec-summary" title={t("clip.specSummary.label")}>{specSummary}</span>
      <button
        type="button"
        className={"wb-button " + (candidatesCount > 0 && !activeReviewPresent ? "wb-button--primary" : "wb-button--secondary")}
        data-testid="clip-export"
        disabled={!hasSelected}
        onClick={onExportClip}
      >
        <Icon icon={Film} size={15} />
        <span>{t("clip.export")}</span>
      </button>
      <Popover
        align="end"
        contentTestId="clip-help-popover"
        trigger={
          <button
            type="button"
            className="wb-button wb-button--ghost wb-button--icon"
            data-testid="clip-help"
            aria-label={t("clip.help.label")}
            title={t("clip.help.label")}
          >
            <Icon icon={HelpCircle} size={15} />
          </button>
        }
      >
        <div className="wb-clip-help">
          <p className="wb-clip-help__title">{t("clip.help.title")}</p>
          <ol className="wb-clip-help__steps">
            <li>{t("clip.help.step1")}</li>
            <li>{t("clip.help.step2")}</li>
            <li>{t("clip.help.step3")}</li>
          </ol>
        </div>
      </Popover>
    </div>
  );
}
