/**
 * ClipInspector.tsx —— 切片台右侧可收起检查器壳层（剪辑 / 导出与交付 / 封面与文案）。
 */
import type { ReactNode, RefObject } from "react";

import { t } from "../../i18n";

interface ClipInspectorProps {
  inspectorTab: "edit" | "export" | "publish";
  onInspectorTabChange: (tab: "edit" | "export" | "publish") => void;
  inspectorBodyRef: RefObject<HTMLDivElement | null>;
  editTab: ReactNode;
  exportTab: ReactNode;
  publishTab: ReactNode;
}

export function ClipInspector({
  inspectorTab,
  onInspectorTabChange,
  inspectorBodyRef,
  editTab,
  exportTab,
  publishTab,
}: ClipInspectorProps): ReactNode {
  return (
    <aside className="wb-inspector" data-testid="clip-inspector" aria-label={t("clip.inspector.title")}>
      <div className="wb-inspector__tabs" role="tablist">
        {(["edit", "export", "publish"] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={inspectorTab === tab}
            className="wb-inspector__tab"
            data-testid={"clip-inspector-tab-" + tab}
            onClick={() => onInspectorTabChange(tab)}
          >
            <span>
              {t(tab === "edit" ? "clip.inspector.tab.edit" : tab === "export" ? "clip.inspector.tab.export" : "clip.inspector.tab.publish")}
            </span>
          </button>
        ))}
      </div>
      <div className="wb-inspector__body" ref={inspectorBodyRef}>
        {inspectorTab === "edit" ? editTab : null}
        {inspectorTab === "export" ? exportTab : null}
        {inspectorTab === "publish" ? publishTab : null}
      </div>
    </aside>
  );
}
