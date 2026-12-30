/**
 * SubtitleWorkspace.tsx —— 字幕台主双栏工作区（播放器 / 虚拟化字幕表 / 时间轴 / 右侧检查器）。
 * 保留 Wave 2 SubtitleRowItem memoization 与 34/34 行高虚拟窗口。
 */
import { Fragment, type ReactNode, type RefObject } from "react";

import { VideoPlayer, type VideoSeekRequest } from "../../components/VideoPlayer";
import { t } from "../../i18n";
import { TimelinePanel } from "../../panels/TimelinePanel";
import { PageSection } from "../business-shared";
import {
  SubtitleRowItem,
  SubtitleSpacerRow,
  type useSubtitleRowCallbacks,
  type useSubtitleTableWindow,
} from "./SubtitleRowItem";
import type { EditableRow } from "./subtitle-page-helpers";

interface VisibleItem {
  segment: EditableRow;
  fullIndex: number;
}

interface SubtitleWorkspaceProps {
  projectId: string;
  sourcePath: string;
  durationMs: number;
  seekRequest: VideoSeekRequest | null;
  activeSegmentText: string;
  onTimeUpdate: (ms: number) => void;
  tableRef: RefObject<HTMLTableElement | null>;
  allChecked: boolean;
  onToggleAll: (checked: boolean) => void;
  virtualWindow: ReturnType<typeof useSubtitleTableWindow>["virtualWindow"];
  visible: VisibleItem[];
  segmentsCount: number;
  activeSegmentId: string;
  selected: Set<string>;
  onSeek: (segment: { id?: string; startMs: number }) => void;
  onEditFocus: (segmentId: string) => void;
  onEditBlur: (segmentId: string) => void;
  rowCallbacks: ReturnType<typeof useSubtitleRowCallbacks>;
  timelineBoundaries: number[];
  inspector: ReactNode;
}

export function SubtitleWorkspace({
  projectId,
  sourcePath,
  durationMs,
  seekRequest,
  activeSegmentText,
  onTimeUpdate,
  tableRef,
  allChecked,
  onToggleAll,
  virtualWindow,
  visible,
  segmentsCount,
  activeSegmentId,
  selected,
  onSeek,
  onEditFocus,
  onEditBlur,
  rowCallbacks,
  timelineBoundaries,
  inspector,
}: SubtitleWorkspaceProps): ReactNode {
  return (
    <div className="wb-vb" data-testid="subtitle-workspace">
      <div className="wb-vb__main">
        <div className="wb-vb__upper">
          <PageSection className="wb-vb__pane wb-vb__pane--preview" title={t("subtitle.preview.title")} testId="subtitle-preview-section">
            <VideoPlayer
              projectId={projectId}
              sourcePath={sourcePath}
              durationMs={durationMs}
              seekRequest={seekRequest}
              subtitleText={activeSegmentText}
              onTimeUpdate={onTimeUpdate}
              testId="subtitle-video"
            />
          </PageSection>

          <PageSection className="wb-vb__pane" title={t("subtitle.table.title")} testId="subtitle-table-section">
            <table ref={tableRef} className="wb-table wb-table--subtitle" data-testid="subtitle-table">
              <thead>
                <tr>
                  <th className="wb-table__check">
                    <input
                      type="checkbox"
                      aria-label={t("subtitle.selectAll")}
                      checked={allChecked}
                      onChange={(event) => onToggleAll(event.target.checked)}
                    />
                  </th>
                  <th>#</th>
                  <th>{t("subtitle.col.time")}</th>
                  <th>{t("subtitle.col.text")}</th>
                  <th>{t("subtitle.col.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {virtualWindow.runs.map((run) => (
                  <Fragment key={"run-" + run.start}>
                    {virtualWindow.virtualized && run.spacerBefore > 0 ? <SubtitleSpacerRow height={run.spacerBefore} /> : null}
                    {virtualWindow.indices.filter((i) => i >= run.start && i < run.end).map((visibleIdx) => {
                      const item = visible[visibleIdx];
                      if (!item) return null;
                      const segment = item.segment;
                      return (
                        <SubtitleRowItem
                          key={segment.id}
                          segment={segment}
                          fullIndex={item.fullIndex}
                          isLastSegment={item.fullIndex >= segmentsCount - 1}
                          isActive={activeSegmentId === segment.id}
                          isSelected={selected.has(segment.id)}
                          title={segment.text}
                          onSeek={onSeek}
                          onEditFocus={onEditFocus}
                          onEditBlur={onEditBlur}
                          {...rowCallbacks}
                        />
                      );
                    })}
                  </Fragment>
                ))}
                {virtualWindow.virtualized ? <SubtitleSpacerRow height={virtualWindow.bottomPad} /> : null}
              </tbody>
            </table>
          </PageSection>
        </div>

        <div className="wb-vb__lower">
          <div className="wb-vb__pane wb-vb__pane--timeline wb-timeline-dock" data-testid="subtitle-timeline-section">
            <TimelinePanel boundaries={timelineBoundaries} />
          </div>
        </div>
      </div>

      {inspector}
    </div>
  );
}
