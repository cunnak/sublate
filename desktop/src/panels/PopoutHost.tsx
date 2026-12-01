/**
 * PopoutHost.tsx —— 独立 OS 副窗的渲染入口（#/popout?panel=<id>）。
 * 主进程用同一个渲染包打开原生 BrowserWindow，这里只按 hash 选面板。
 */
import { useEffect, type ReactNode } from "react";
import { X } from "lucide-react";

import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { callSilently, getPopoutBridge } from "../system/shell-bridge";
import { PanelBody } from "./PanelBody";
import { PANEL_IDS, PANEL_TITLE_KEYS, type PanelId } from "./types";

export function readPopoutPanel(hash: string): PanelId {
  const query = hash.replace(/^#\/?/, "").split("?")[1] ?? "";
  const params = new URLSearchParams(query);
  const raw = params.get("panel") ?? "";
  return (PANEL_IDS as string[]).includes(raw) ? (raw as PanelId) : "jobs";
}

/**
 * 关闭副窗。优先走主进程的 popout.close（受管、会回推 wb:popout:closed），
 * 桥接缺失时退回 window.close()：frameless 窗口的 WCO 按钮在部分 Windows
 * 版本上不出现，没有这条兜底用户会关不掉这扇窗。
 */
export function requestClosePopout(panel: PanelId): void {
  const bridge = getPopoutBridge();
  if (bridge?.close) {
    callSilently(() => bridge.close?.(panel));
    return;
  }
  try {
    window.close();
  } catch {
    /* 无法关闭时交给系统标题栏 */
  }
}

export function PopoutHost(): ReactNode {
  const panel = readPopoutPanel(window.location.hash);

  useEffect(() => {
    document.documentElement.dataset.route = "popout";
    document.documentElement.dataset.panel = panel;
  }, [panel]);

  return (
    <div className="wb-popout" data-testid="wb-popout-root" data-panel={panel}>
      <div className="wb-popout__strip">
        <span className="wb-panel__title">{t(PANEL_TITLE_KEYS[panel])}</span>
        <span className="wb-panel__spacer" />
        <span className="wb-empty__hint">{t("panel.mode.popout")}</span>
        <button
          type="button"
          className="wb-icon-btn wb-popout__close"
          aria-label={t("panel.action.close")}
          title={t("panel.action.close")}
          data-testid="wb-popout-close"
          onClick={() => requestClosePopout(panel)}
        >
          <Icon icon={X} size={13} />
        </button>
      </div>
      <div className="wb-popout__body">
        <PanelBody panel={panel} />
      </div>
    </div>
  );
}