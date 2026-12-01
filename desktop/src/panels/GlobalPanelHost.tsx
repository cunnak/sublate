/**
 * GlobalPanelHost.tsx —— 三大全局工具面板三态宿主（U-01 / D3.2）。
 * 同一时刻只允许一个面板处于 popout（主进程侧同样只保留一个副窗）。
 */
import type { ReactNode } from "react";
import { ExternalLink, Maximize2 } from "lucide-react";

import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { FloatingPanel, type FloatRect } from "./FloatingPanel";
import { PanelBody } from "./PanelBody";
import { PANEL_IDS, PANEL_MODE_KEYS, PANEL_TITLE_KEYS, type PanelId, type PanelMode } from "./types";

export interface GlobalPanelHostProps {
  modes: Record<PanelId, PanelMode>;
  bounds: Record<PanelId, FloatRect>;
  popoutAvailable: boolean;
  onMode: (panel: PanelId, mode: PanelMode) => void;
  onBounds: (panel: PanelId, bounds: FloatRect) => void;
}

function DockedHead({
  panel,
  popoutAvailable,
  onMode,
}: {
  panel: PanelId;
  popoutAvailable: boolean;
  onMode: (mode: PanelMode) => void;
}): ReactNode {
  return (
    <div className="wb-panel__head">
      <span className="wb-panel__title">{t(PANEL_TITLE_KEYS[panel])}</span>
      <span className="wb-panel__spacer" />
      <button
        type="button"
        className="wb-icon-btn"
        aria-label={t("panel.action.float")}
        title={t("panel.action.float")}
        data-action="float"
        data-panel={panel}
        onClick={() => onMode("floating")}
      >
        <Icon icon={Maximize2} size={13} />
      </button>
      <button
        type="button"
        className="wb-icon-btn"
        aria-label={t("panel.action.popout")}
        title={popoutAvailable ? t("panel.action.popout") : t("panel.mode.popout.unavailable")}
        data-action="popout"
        data-panel={panel}
        disabled={!popoutAvailable}
        onClick={() => onMode("popout")}
      >
        <Icon icon={ExternalLink} size={13} />
      </button>
    </div>
  );
}

export function GlobalPanelHost({
  modes,
  bounds,
  popoutAvailable,
  onMode,
  onBounds,
}: GlobalPanelHostProps): ReactNode {
  const floating = PANEL_IDS.filter((panel) => modes[panel] === "floating");
  return (
    <>
      <aside className="wb-panel-dock" data-testid="wb-panel-dock">
        {PANEL_IDS.map((panel) => {
          const mode = modes[panel];
          if (mode === "docked") {
            return (
              <section className="wb-panel-dock__slot" key={panel} data-docked-panel={panel}>
                <DockedHead
                  panel={panel}
                  popoutAvailable={popoutAvailable}
                  onMode={(next) => onMode(panel, next)}
                />
                <div className="wb-panel__body wb-panel__body--flush">
                  <PanelBody panel={panel} />
                </div>
              </section>
            );
          }
          return (
            <div className="wb-panel-dock__recall" key={panel} data-recall-panel={panel}>
              <span className="wb-panel__title">{t(PANEL_TITLE_KEYS[panel])}</span>
              <span>{t(PANEL_MODE_KEYS[mode])}</span>
              <span className="wb-panel__spacer" />
              <button
                type="button"
                className="wb-panel-dock__recall-btn"
                data-action="recall"
                data-panel={panel}
                onClick={() => onMode(panel, "docked")}
              >
                {t("panel.action.recall")}
              </button>
            </div>
          );
        })}
      </aside>
      <div className="wb-float-layer" data-testid="wb-float-layer">
        {floating.map((panel) => (
          <FloatingPanel
            key={panel}
            panel={panel}
            bounds={bounds[panel]}
            popoutAvailable={popoutAvailable}
            onBounds={(next) => onBounds(panel, next)}
            onMode={(next) => onMode(panel, next)}
          />
        ))}
      </div>
    </>
  );
}
