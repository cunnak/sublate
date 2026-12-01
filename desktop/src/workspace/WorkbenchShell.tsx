/**
 * WorkbenchShell.tsx —— 7 阶段工作台外壳（M3 唯一生产主界面）。
 * 组合：顶栏（阶段切换 + 项目胶囊 + 布局菜单 + 皮肤）+ 阶段工作区 +
 * 三大全局活面板三态宿主 + 状态条。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Clapperboard } from "lucide-react";

import type { StageKey, WorkspaceLayoutPreset } from "../../shared/ipc-contract";
import { t } from "../i18n";
import { Icon } from "../components/ui/Icon";
import { ThemeMenu } from "../components/ThemeMenu";
import { TITLEBAR_HEIGHT, readTitleBarTheme } from "../theme/titlebar-theme";
import { getPopoutBridge, callSilently } from "../system/shell-bridge";
import { GlobalPanelHost } from "../panels/GlobalPanelHost";
import type { FloatRect } from "../panels/FloatingPanel";
import { FLOAT_MIN_HEIGHT, FLOAT_MIN_WIDTH } from "../panels/FloatingPanel";
import { PANEL_IDS, PANEL_MODE_KEYS, type PanelId, type PanelMode } from "../panels/types";
import { ActiveProjectProvider } from "./active-project";
import { LayoutMenu } from "./LayoutMenu";
import { ProjectCapsule } from "./ProjectCapsule";
import { StageWorkspace, type SummaryMode } from "./StageWorkspace";
import { STAGES, STAGE_KEYS } from "./stages";
import {
  DEFAULT_FLOAT_BOUNDS,
  DEFAULT_LAYOUT_ID,
  createCustomLayout,
  factoryLayoutPresets,
} from "../layout/presets";
import { clampFloatToViewport, readViewport } from "../layout/viewport";
import {
  LayoutError,
  assertUniqueName,
  assertWritable,
  deleteLayout,
  loadLayouts,
  nextCustomLayoutId,
  persistLayouts,
  renameLayout,
  upsertLayout,
  type LayoutSnapshot,
} from "../layout/store";

const ALL_DOCKED: Record<PanelId, PanelMode> = {
  jobs: "docked",
  history: "docked",
  exportQueue: "docked",
};

export function readStageFromHash(hash: string): StageKey {
  const path = hash.replace(/^#\/?/, "").split("?")[0];
  return (STAGE_KEYS as string[]).includes(path) ? (path as StageKey) : "capture";
}

/** 同一时刻只允许一个面板处于 popout；keep 指定本次刚切换的那个。 */
export function enforceSinglePopout(
  modes: Record<PanelId, PanelMode>,
  keep?: PanelId,
): Record<PanelId, PanelMode> {
  const next = { ...modes };
  const popped = PANEL_IDS.filter((id) => next[id] === "popout");
  const keeper = keep && next[keep] === "popout" ? keep : popped[0];
  for (const id of popped) {
    if (id !== keeper) next[id] = "docked";
  }
  return next;
}

export function buildFloatingPanels(
  modes: Record<PanelId, PanelMode>,
  bounds: Record<PanelId, FloatRect>,
): WorkspaceLayoutPreset["floatingPanels"] {
  const out = {} as WorkspaceLayoutPreset["floatingPanels"];
  for (const id of PANEL_IDS) out[id] = { mode: modes[id], bounds: bounds[id] };
  return out;
}

function clampFloatRect(rect: FloatRect): FloatRect {
  return clampFloatToViewport(rect, readViewport(), FLOAT_MIN_WIDTH, FLOAT_MIN_HEIGHT);
}

export function WorkbenchShell(): ReactNode {
  const [stage, setStage] = useState<StageKey>(() => readStageFromHash(window.location.hash));
  const [summaryMode, setSummaryMode] = useState<SummaryMode>("project");
  const [snapshot, setSnapshot] = useState<LayoutSnapshot | null>(null);
  const [modes, setModes] = useState<Record<PanelId, PanelMode>>(ALL_DOCKED);
  const [bounds, setBounds] = useState<Record<PanelId, FloatRect>>(DEFAULT_FLOAT_BOUNDS);
  const [dockLayouts, setDockLayouts] = useState<Record<string, Record<string, unknown>>>({});
  /** 递增即要求当前阶段的 Dockview 重放分割树（应用预设 / 恢复自定义布局）。 */
  const [applyToken, setApplyToken] = useState<number>(0);
  const [message, setMessage] = useState<string | null>(null);
  const appliedRef = useRef<string>("");

  useEffect(() => {
    let alive = true;
    void loadLayouts().then((loaded) => {
      if (alive) setSnapshot(loaded);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const onHash = (): void => setStage(readStageFromHash(window.location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const applyPreset = useCallback((preset: WorkspaceLayoutPreset): void => {
    const nextModes: Record<PanelId, PanelMode> = { ...ALL_DOCKED };
    const nextBounds: Record<PanelId, FloatRect> = { ...DEFAULT_FLOAT_BOUNDS };
    for (const id of PANEL_IDS) {
      const entry = preset.floatingPanels ? preset.floatingPanels[id] : undefined;
      if (entry && entry.mode) nextModes[id] = entry.mode;
      if (entry && entry.bounds) {
        nextBounds[id] = clampFloatRect({
          x: entry.bounds.x,
          y: entry.bounds.y,
          width: entry.bounds.width,
          height: entry.bounds.height,
        });
      }
    }
    setModes(enforceSinglePopout(nextModes));
    setBounds(nextBounds);
    setDockLayouts((preset.workspaces ?? {}) as Record<string, Record<string, unknown>>);
    setApplyToken((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!snapshot) return;
    if (appliedRef.current === snapshot.activeId) return;
    appliedRef.current = snapshot.activeId;
    const preset =
      snapshot.presets.find((item) => item.id === snapshot.activeId) ?? snapshot.presets[0];
    if (preset) applyPreset(preset);
  }, [snapshot, applyPreset]);

  const poppedPanel = useMemo(
    () => PANEL_IDS.find((id) => modes[id] === "popout") ?? null,
    [modes],
  );

  useEffect(() => {
    const bridge = getPopoutBridge();
    if (!bridge) return;
    if (!poppedPanel) {
      callSilently(() => bridge.close?.());
      return;
    }
    const theme = readTitleBarTheme();
    callSilently(() =>
      bridge.open?.({
        panel: poppedPanel,
        bounds: bounds[poppedPanel],
        theme: {
          color: theme.color,
          symbolColor: theme.symbolColor,
          windowBackground: theme.windowBackground,
          height: TITLEBAR_HEIGHT,
          backgroundMaterial: document.documentElement.dataset.mica === "on" ? "mica" : "none",
        },
      }),
    );
  }, [poppedPanel, bounds]);

  useEffect(() => {
    const bridge = getPopoutBridge();
    if (!bridge || !bridge.onClosed) return undefined;
    const off = bridge.onClosed((status) => {
      if (status && status.open) return;
      setModes((prev) => {
        const next = { ...prev };
        for (const id of PANEL_IDS) if (next[id] === "popout") next[id] = "docked";
        return next;
      });
    });
    return () => {
      if (typeof off === "function") off();
    };
  }, []);

  // 窗口尺寸变化后把浮窗收回视口：否则缩小窗口会让面板永久跑到可见区外。
  useEffect(() => {
    const onResize = (): void => {
      setBounds((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const id of PANEL_IDS) {
          const clamped = clampFloatRect(prev[id]);
          const before = prev[id];
          if (
            clamped.x !== before.x ||
            clamped.y !== before.y ||
            clamped.width !== before.width ||
            clamped.height !== before.height
          ) {
            next[id] = clamped;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const handleDockLayout = useCallback((key: StageKey, json: Record<string, unknown>): void => {
    setDockLayouts((prev) => ({ ...prev, [key]: json }));
  }, []);

  const changeStage = (next: StageKey): void => {
    setStage(next);
    const nextHash = "#/" + next;
    if (window.location.hash !== nextHash) window.location.hash = nextHash;
  };

  const onMode = (panel: PanelId, mode: PanelMode): void => {
    setModes((prev) => enforceSinglePopout({ ...prev, [panel]: mode }, mode === "popout" ? panel : undefined));
  };

  const onBounds = (panel: PanelId, next: FloatRect): void => {
    setBounds((prev) => ({ ...prev, [panel]: clampFloatRect(next) }));
  };

  const commit = useCallback(
    async (presets: WorkspaceLayoutPreset[], activeId: string): Promise<void> => {
      setSnapshot((prev) => (prev ? { ...prev, presets, activeId } : prev));
      appliedRef.current = activeId;
      await persistLayouts(presets, activeId);
    },
    [],
  );

  const presets = snapshot ? snapshot.presets : factoryLayoutPresets();
  const activeId = snapshot ? snapshot.activeId : DEFAULT_LAYOUT_ID;

  const handleApply = (id: string): void => {
    const preset = presets.find((item) => item.id === id);
    if (!preset) return;
    applyPreset(preset);
    void commit(presets, id);
    setMessage(null);
  };

  const handleSaveAs = (name: string): void => {
    const trimmed = name.trim();
    try {
      assertUniqueName(presets, trimmed);
      const preset = createCustomLayout(nextCustomLayoutId(), trimmed);
      preset.workspaces = dockLayouts as WorkspaceLayoutPreset["workspaces"];
      preset.floatingPanels = buildFloatingPanels(modes, bounds);
      const next = upsertLayout(presets, preset);
      void commit(next, preset.id);
      setMessage(t("layout.saved"));
    } catch (caught) {
      setMessage(caught instanceof LayoutError ? caught.message : t("layout.error.save"));
    }
  };

  const handleOverwrite = (): void => {
    const active = presets.find((item) => item.id === activeId);
    if (!active) return;
    try {
      // 覆盖与删除/重命名共用同一道 store 守卫，避免 UI 一处判、store 一处漏。
      assertWritable(presets, activeId);
      const next = upsertLayout(presets, {
        ...active,
        workspaces: dockLayouts as WorkspaceLayoutPreset["workspaces"],
        floatingPanels: buildFloatingPanels(modes, bounds),
      });
      void commit(next, activeId);
      setMessage(t("layout.saved"));
    } catch (caught) {
      setMessage(caught instanceof LayoutError ? caught.message : t("layout.error.save"));
    }
  };

  const handleRename = (id: string, name: string): void => {
    try {
      const next = renameLayout(presets, id, name);
      void commit(next, activeId);
      setMessage(t("layout.saved"));
    } catch (caught) {
      setMessage(caught instanceof LayoutError ? caught.message : t("layout.error.save"));
    }
  };

  const handleDelete = (id: string): void => {
    try {
      const next = deleteLayout(presets, id);
      const nextActive = activeId === id ? DEFAULT_LAYOUT_ID : activeId;
      void commit(next, nextActive);
      const fallback = next.find((item) => item.id === nextActive);
      if (fallback) applyPreset(fallback);
      setMessage(t("layout.deleted"));
    } catch (caught) {
      setMessage(caught instanceof LayoutError ? caught.message : t("layout.error.save"));
    }
  };

  const handleReset = (): void => {
    const preset = factoryLayoutPresets().find((item) => item.id === DEFAULT_LAYOUT_ID);
    if (!preset) return;
    applyPreset(preset);
    void commit(presets, DEFAULT_LAYOUT_ID);
    setMessage(null);
  };

  const popoutAvailable = Boolean(getPopoutBridge()?.open);
  const dockLayout = dockLayouts[stage] ?? null;

  return (
    <ActiveProjectProvider>
      <div className="wb-workbench" data-testid="wb-workbench" data-stage={stage}>
        <header className="wb-topbar wb-shell-surface" data-testid="wb-topbar">
          <span className="wb-topbar__brand">
            <Icon icon={Clapperboard} size={15} />
            <span>{t("app.name")}</span>
          </span>
          <span className="wb-topbar__divider" aria-hidden="true" />
          <nav className="wb-topbar__stages" role="tablist" aria-label={t("topbar.stage.rail")} data-testid="wb-stage-tabs">
            {STAGES.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={stage === item.key}
                data-stage-tab={item.key}
                className="wb-stage-tab"
                onClick={() => changeStage(item.key)}
              >
                <Icon icon={item.icon} size={13} />
                <span className="wb-stage-tab__label">{t(item.titleKey)}</span>
              </button>
            ))}
          </nav>
          <span className="wb-topbar__divider" aria-hidden="true" />
          <ProjectCapsule />
          <span className="wb-topbar__spacer" />
          <div className="wb-topbar__actions">
            <LayoutMenu
              presets={presets}
              activeId={activeId}
              message={message}
              onApply={handleApply}
              onSaveAs={handleSaveAs}
              onOverwrite={handleOverwrite}
              onRename={handleRename}
              onDelete={handleDelete}
              onReset={handleReset}
            />
            <ThemeMenu />
          </div>
          <div className="wb-topbar__reserve" aria-hidden="true" />
        </header>
        <div className="wb-workspace" data-testid="wb-workspace">
          <StageWorkspace
            stage={stage}
            summaryMode={summaryMode}
            onSummaryMode={setSummaryMode}
            dockLayout={dockLayout}
            applyToken={applyToken}
            onDockLayout={handleDockLayout}
          />
          <GlobalPanelHost
            modes={modes}
            bounds={bounds}
            popoutAvailable={popoutAvailable}
            onMode={onMode}
            onBounds={onBounds}
          />
        </div>
        <footer className="wb-status" data-testid="wb-status">
          <span className="wb-status__dot wb-status__dot--ok" data-state="ok" />
          <span data-testid="wb-status-stage">{t(STAGES.find((item) => item.key === stage)?.titleKey ?? "app.name")}</span>
          <span className="wb-status__spacer" />
          {PANEL_IDS.map((id) => (
            <span key={id} data-panel-mode={id}>
              {t(PANEL_MODE_KEYS[modes[id]])}
            </span>
          ))}
        </footer>
      </div>
    </ActiveProjectProvider>
  );
}
