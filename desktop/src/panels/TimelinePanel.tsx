/**
 * TimelinePanel.tsx —— 时间轴 / 片段（M4-4 第 3 类上下文的真实挂载点）。
 * ---------------------------------------------------------------------------
 * M4 只交付**右键菜单 + 播放头/入出点/吸附交互**，不交付 M5 的完整 NLE 时间轴
 * （波形、缩略导航条、缓存色条是 M5 的活）。所以这里是一条真正可拖的播放头带：
 *   - 点击/拖动灰槽移动播放头（`pointerdown/move`）；
 *   - 右键播放头带 → `timeline-menu.ts` 的菜单（分割 / 入出点 / 吸附 / 导出 / 定位）；
 *   - 右上角显示当前播放头时间码与入出点。
 *
 * 为什么要做出来而不是只在空占位上塞菜单：菜单项「在播放头分割」需要一个真实的
 * 播放头位置才有意义；把它挂在假数据上，e2e 只能验证"菜单弹出来了"，
 * 验证不了"分割点是对的"。
 */
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";

import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { ContextMenu } from "../components/ui/ContextMenu";
import { ScrubbyNumberInput } from "../components/ui/ScrubbyNumberInput";
import { useKeymap } from "../keymap/store";
import { useActiveProject } from "../workspace/active-project";
import { buildTimelineCanvasMenu, snapToNearestBoundary } from "./timeline-menu";
import { useMenuFeedback } from "./use-menu-feedback";
import { Magnet, Scissors } from "lucide-react";

/** 时间轴条带的像素/秒比例：M5 前的固定值，够拖准即可。 */
const PIXELS_PER_SECOND = 6;
const MIN_SPAN_SECONDS = 30;

export interface TimelinePanelProps {
  /** 该项目的句边界（秒），用于"吸附当前句边界"。 */
  boundaries?: number[];
}

export function TimelinePanel({ boundaries = [] }: TimelinePanelProps): ReactNode {
  const { project } = useActiveProject();
  const keymap = useKeymap();
  const feedback = useMenuFeedback();
  const [playhead, setPlayhead] = useState<number>(0);
  const [inPoint, setInPoint] = useState<number | null>(null);
  const [outPoint, setOutPoint] = useState<number | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<boolean>(false);

  const duration = Math.max(MIN_SPAN_SECONDS, project?.durationSec ?? MIN_SPAN_SECONDS);
  const pixelsPerSecond = PIXELS_PER_SECOND * zoom;

  const seekFromClientX = useCallback(
    (clientX: number): void => {
      const node = trackRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      const offset = Math.max(0, Math.min(rect.width, clientX - rect.left));
      const seconds = offset / pixelsPerSecond;
      setPlayhead(Math.min(duration, Math.round(seconds * 1000) / 1000));
    },
    [duration, pixelsPerSecond],
  );

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    seekFromClientX(event.clientX);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return;
    seekFromClientX(event.clientX);
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    draggingRef.current = false;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针已经释放 */
    }
  };

  const menuGroups = useMemo(
    () =>
      buildTimelineCanvasMenu({
        playheadMs: playhead * 1000,
        clipId: project?.id ?? null,
        sourcePath: project?.path ?? "",
        bindings: keymap.bindings,
        onSplitAtPlayhead: () => {
          // M4 没有片段模型：分割动作把当前播放头记为一个切片候选（交给 M5 的
          // 时间轴消费）。这里如实提示，不伪造一个不存在的切片。
          feedback.reportText(t("menu.action.unavailable"), "ok");
        },
        onSetIn: () => setInPoint(playhead),
        onSetOut: () => setOutPoint(playhead),
        onSnapToSentence: () => {
          const boundariesMs = boundaries.map((value) => value * 1000);
          const next = snapToNearestBoundary(playhead * 1000, boundariesMs);
          setPlayhead(Math.round((next / 1000) * 1000) / 1000);
        },
        onDeleteClip: () => undefined,
        onExportClip: () => undefined,
        onResult: feedback.report,
      }),
    [boundaries, feedback, keymap.bindings, playhead, project],
  );

  const formatSeconds = (value: number | null): string => {
    if (value === null) return "--:--.---";
    const total = Math.max(0, value);
    const minutes = Math.floor(total / 60);
    const rest = total - minutes * 60;
    const pad = (input: number, width: number): string => String(input).padStart(width, "0");
    return pad(minutes, 2) + ":" + rest.toFixed(3).padStart(6, "0");
  };

  const trackWidth = Math.max(240, Math.round(duration * pixelsPerSecond));

  return (
    <div className="wb-panel" data-panel="timeline">
      <div className="wb-panel__body wb-timeline">
        <div className="wb-timeline__head">
          <span className="wb-timeline__title">
            <Icon icon={Scissors} size={12} /> {t("menu.timelineTitle")}
          </span>
          <span className="wb-timeline__tc tnum" data-testid="timeline-playhead">
            {formatSeconds(playhead)}
          </span>
          <span className="wb-timeline__io tnum" data-testid="timeline-io">
            {formatSeconds(inPoint)} → {formatSeconds(outPoint)}
          </span>
          <span className="wb-timeline__spacer" />
          <span className="wb-timeline__snap" title={t("menu.timeline.snapToSentence")}>
            <Icon icon={Magnet} size={12} />
          </span>
          <ScrubbyNumberInput
            label={t("keymap.cmd.timeline.zoomIn")}
            value={zoom}
            defaultValue={1}
            min={0.25}
            max={16}
            step={0.25}
            precision={2}
            unit="×"
            onChange={setZoom}
            testId="timeline-zoom-scrubby"
          />
        </div>
        <ContextMenu items={menuGroups} contentTestId="timeline-context-menu" maxWidth={300}>
          <div className="wb-timeline__scroll">
            <div
              ref={trackRef}
              className="wb-timeline__track"
              data-testid="timeline-track"
              style={{ width: trackWidth + "px" }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
            >
              {inPoint !== null || outPoint !== null ? (
                <div
                  className="wb-timeline__range"
                  style={{
                    left: Math.round((inPoint ?? 0) * pixelsPerSecond) + "px",
                    width:
                      Math.max(
                        2,
                        Math.round(((outPoint ?? duration) - (inPoint ?? 0)) * pixelsPerSecond),
                      ) + "px",
                  }}
                />
              ) : null}
              {boundaries.slice(0, 400).map((boundary, index) => (
                <span
                  key={"b" + index}
                  className="wb-timeline__boundary"
                  style={{ left: Math.round(boundary * pixelsPerSecond) + "px" }}
                />
              ))}
              <div
                className="wb-timeline__playhead"
                data-testid="timeline-playhead-line"
                style={{ left: Math.round(playhead * pixelsPerSecond) + "px" }}
              />
            </div>
          </div>
        </ContextMenu>
        {feedback.node}
      </div>
    </div>
  );
}
