/**
 * WorkbenchShell.tsx —— 6 阶段工作台外壳（M3 唯一生产主界面 / D17.1 收口）。
 * 组合：顶栏（阶段切换 + 项目胶囊 + 布局菜单 + 皮肤）+ 阶段工作区 +
 * 三大全局活面板三态宿主 + 状态条。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Command as CommandIcon, Info, Keyboard, Search, Settings } from "lucide-react";

import type { PendingClipReviewItem, StageKey, WorkspaceLayoutPreset } from "../../shared/ipc-contract";
import { t } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { Icon } from "../components/ui/Icon";
import { SublateMark } from "../components/SublateMark";
import { ThemeMenu } from "../components/ThemeMenu";
import { KeymapModal } from "../components/KeymapModal";
import { CommandPalette, useCommandPaletteHotkey } from "../components/CommandPalette";
import { GlobalDropLayer } from "../components/DropZone";
import { TITLEBAR_HEIGHT, readTitleBarTheme } from "../theme/titlebar-theme";
import { getPopoutBridge, getDesktopShell, callSilently, isMacPlatform } from "../system/shell-bridge";
import { attachKeymapListener, scopesForStage } from "../keymap/engine";
import { hydrateKeymap, registerCommandRunner, runCommand, useKeymap } from "../keymap/store";
import { GlobalPanelHost } from "../panels/GlobalPanelHost";
import { usePanelActivity } from "../panels/use-panel-activity";
import { StatusBar } from "../components/StatusBar";
import { runTimelineCommand } from "../timeline/command-bus";
import type { FloatRect } from "../panels/FloatingPanel";
import { FLOAT_MIN_HEIGHT, FLOAT_MIN_WIDTH } from "../panels/FloatingPanel";
import { PANEL_IDS, type PanelId, type PanelMode } from "../panels/types";
import { useActiveProject } from "./active-project";
import { LayoutMenu } from "./LayoutMenu";
import { ProjectCapsule } from "./ProjectCapsule";
import { StageWorkspace, type SummaryMode, type SummaryProjectView } from "./StageWorkspace";
import { STAGES, STAGE_KEYS, readStageFromHash, readStageRoute } from "./stages";
import { registerStagePanelHandlers } from "./WorkspaceDock";
import { archiveLibraryItem } from "../panels/library-menu";
import { setPendingFocusMergeId } from "../pages/capture-logic";
import { callRawRpc, callRpc } from "../system/rpc";
import { hasUpdateNotice, useUpdaterState } from "../system/updater";
import { asRecord, pickNumber } from "../pages/business-shared";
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

// readStageFromHash 已迁到 stages.ts（纯函数、无 React 依赖），这里保留同名再导出，
// 兼容既有 e2e / 调用点；D17.1 收口后 #/publish 会归一为 summary。
export { readStageFromHash };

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

/**
 * WorkbenchShell —— 6 阶段工作台外壳（M3 唯一生产主界面 / D17.1）。
 *
 * 这里**不包 `<ActiveProjectProvider>`**：Provider 由外层 `App.tsx` 的 workbench
 * 分支提供，必须在 `WorkbenchShellChrome` 之上——因为 Chrome 的函数体里要调
 * `useActiveProject()`，而 hook 只能读到**祖先** Provider 的值。
 * 早期写法把 Provider 写在 Chrome 自己的 return JSX 里，hook 就落到了 Provider 之上，
 * 首次 render 直接抛「useActiveProject 必须在 ActiveProjectProvider 内使用」，
 * React 树卸载 ⇒ 整页白屏（M4 P0 回归）。
 *
 * 拆两层的另一个好处：Provider 挂在路由层后，clean-feed / popout / showcase 三条
 * 路由不会多跑一份 `library.list` 拉取与事件订阅。
 */
export function WorkbenchShell(): ReactNode {
  return <WorkbenchShellChrome />;
}

function WorkbenchShellChrome(): ReactNode {
  const [stage, setStage] = useState<StageKey>(() => readStageFromHash(window.location.hash));
  const [summaryMode, setSummaryMode] = useState<SummaryMode>("project");
  const [summaryProjectView, setSummaryProjectView] = useState<SummaryProjectView>(
    () => readStageRoute(window.location.hash).summaryView ?? "draft",
  );
  const [snapshot, setSnapshot] = useState<LayoutSnapshot | null>(null);
  const [modes, setModes] = useState<Record<PanelId, PanelMode>>(ALL_DOCKED);
  const [bounds, setBounds] = useState<Record<PanelId, FloatRect>>(DEFAULT_FLOAT_BOUNDS);
  const [dockLayouts, setDockLayouts] = useState<Record<string, Record<string, unknown>>>({});
  /** 右侧图标轨当前展开的抽屉（Batch C · C1）；null = 全部收起回 40px 轨。 */
  const [openPanel, setOpenPanel] = useState<PanelId | null>(null);
  /** 工作区视图（Batch C · C2）：业务页 / 自由分屏布局，唯一 owner 在外壳。 */
  const [workspaceView, setWorkspaceView] = useState<"page" | "layout">("page");
  const activity = usePanelActivity();
  /** Batch 4B：顶栏 ⓘ 的更新微提示点与关于页更新卡共用同一份更新器快照。 */
  const updater = useUpdaterState();
  const updateHint = hasUpdateNotice(updater)
    ? t("updater.topbarHint", { version: updater.latestVersion })
    : null;
  /** 递增即要求当前阶段的 Dockview 重放分割树（应用预设 / 恢复自定义布局）。 */
  const [applyToken, setApplyToken] = useState<number>(0);
  const [message, setMessage] = useState<string | null>(null);
  const appliedRef = useRef<string>("");
  /** 全局待挑片队列（D6-1）：用于在顶栏「切片台」导航项显示克制数字角标并一键直达。 */
  const [pendingReviews, setPendingReviews] = useState<PendingClipReviewItem[]>([]);

  useEffect(() => {
    let alive = true;
    const loadPending = async (): Promise<void> => {
      try {
        const res = await callRpc("task_mode.pending_reviews");
        if (alive && Array.isArray(res?.items)) {
          setPendingReviews(res.items);
        }
      } catch {
        // 老后端或离线时静默忽略。
      }
    };
    void loadPending();

    const bridge = window.wbDesktop;
    if (!bridge || typeof bridge.onEvent !== "function") {
      return () => {
        alive = false;
      };
    }
    const off = bridge.onEvent((event) => {
      if (event.name === "task_mode.pending_reviews") {
        const data = asRecord(event.payload);
        if (Array.isArray(data.items)) {
          setPendingReviews(data.items as unknown as PendingClipReviewItem[]);
        } else {
          void loadPending();
        }
        return;
      }
      if (event.name === "task_mode.waiting_review") {
        const data = asRecord(event.payload);
        const pending = data.pending as PendingClipReviewItem | undefined;
        if (pending && typeof pending.review_id === "string" && pending.review_id) {
          setPendingReviews((prev) => {
            const filtered = prev.filter((item) => item.review_id !== pending.review_id);
            return [pending, ...filtered];
          });
        } else {
          void loadPending();
        }
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  /* 顶栏阶段滑块（Batch 1 动效体系）：首帧无过渡定位，后续跟随弹簧滑行。 */
  const stageNavRef = useRef<HTMLElement | null>(null);
  const stageIndicatorReadyRef = useRef<boolean>(false);
  const [stageIndicator, setStageIndicator] = useState<{
    left: number;
    width: number;
    visible: boolean;
    ready: boolean;
  }>({ left: 0, width: 0, visible: false, ready: false });

  useLayoutEffect(() => {
    const nav = stageNavRef.current;
    if (!nav) return;
    const activeTab = nav.querySelector<HTMLElement>(`[data-stage-tab="${stage}"]`);
    if (!activeTab) return;

    const measure = (): void => {
      const left = activeTab.offsetLeft;
      const width = activeTab.offsetWidth;
      setStageIndicator((prev) =>
        prev.left === left && prev.width === width && prev.visible
          ? prev
          : { ...prev, left, width, visible: true },
      );
    };

    measure();
    let rafId: number | null = null;
    if (!stageIndicatorReadyRef.current) {
      rafId = window.requestAnimationFrame(() => {
        stageIndicatorReadyRef.current = true;
        setStageIndicator((prev) => (prev.ready ? prev : { ...prev, ready: true }));
      });
    }

    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(nav);
    observer?.observe(activeTab);
    window.addEventListener("resize", measure);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [stage, pendingReviews.length]);

  /* ------------------------------------------------------ M4 键鼠生态状态 */
  const keymap = useKeymap();
  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const [keymapOpen, setKeymapOpen] = useState<boolean>(false);
  const activeProject = useActiveProject();
  const activeProjectRef = useRef(activeProject);
  activeProjectRef.current = activeProject;

  // Keymap 偏好从后端读一次（`app.desktop_prefs.get` 的 keymap_preset / custom_keymaps）。
  useEffect(() => {
    void hydrateKeymap();
  }, []);

  // 命令执行器：热键与命令面板都走 `runCommand(commandId)`，最终落到这里。
  // 用 ref 保存最新实现，避免把整棵依赖挂进 keymap store 的模块级注册表。
  const commandRunnerRef = useRef<(commandId: string) => void>(() => undefined);
  commandRunnerRef.current = (commandId: string): void => {
    // 工作区切换：Ctrl+1..6 → STAGE_KEYS 顺序（D17.1 收口为 6 阶段）。
    const workspaceMatch = /^workspace\.([1-6])$/.exec(commandId);
    if (workspaceMatch) {
      const index = Number(workspaceMatch[1]) - 1;
      const target = STAGE_KEYS[index];
      if (target) changeStageRef.current(target);
      return;
    }
    if (commandId === "global.commandPalette") {
      // `Ctrl+Shift+P` 由下方 `useCommandPaletteHotkey` 那条固定入口**独占**。
      // 原因：Keymap 引擎（engine.ts）与那个 hook 都注册在 window 的 capture 阶段，
      // 同一次按键会被两边各处理一遍；两边都 toggle 就成了"一开一关 = 按了没反应"。
      // 保留本分支只为让命令面板里"打开命令面板"这一条也能执行（幂等置开，不 toggle）。
      return;
    }
    if (commandId === "global.search") {
      // D7：全局搜索与命令面板共用同一入口（M6 会分流到项目搜索）。
      setPaletteOpen(true);
      return;
    }
    if (commandId === "preview.cleanFeed") {
      const shell = getDesktopShell();
      callSilently(() => shell?.openCleanFeed?.({}));
      return;
    }
    if (commandId === "workspace.returnPage") {
      setWorkspaceView("page");
      return;
    }
    // M5-2：时间轴命令（J/K/L 穿梭、I/O 入出点、S 磁吸、Shift+Z 适配全片、
    // 缩放、逐帧）交给挂载中的 TimelinePanel。命令总线返回 true 表示已消费，
    // 这里不再落到兜底分支——否则"按了有角标却没反应"。
    if (runTimelineCommand(commandId)) return;
    // 其余（分割/撤销/重做…）需要 M5-3 的历史栈与片段模型：
    // 这里不伪造，命令仍可从面板搜到并有角标，执行时如实提示"尚未接入"。
    setMessage(null);
  };

  useEffect(() => registerCommandRunner((commandId) => commandRunnerRef.current(commandId)), []);

  // 全局热键：映射每次按键现取（store 里的 state），作用域随阶段切换。
  const keymapBindingsRef = useRef(keymap.bindings);
  keymapBindingsRef.current = keymap.bindings;
  const changeStageRef = useRef<(next: StageKey) => void>(() => undefined);
  const stageRef = useRef<StageKey>(stage);
  stageRef.current = stage;

  useEffect(
    () =>
      attachKeymapListener({
        getBindings: () => keymapBindingsRef.current,
        getActiveScopes: () => scopesForStage(stageRef.current),
        onCommand: (command) => runCommand(command.id),
      }),
    [],
  );

  // 命令面板的固定入口：`Ctrl+Shift+P` 不依赖 Keymap 表（D7 把它列为共识键）。
  const togglePalette = useCallback((): void => setPaletteOpen((current) => !current), []);
  useCommandPaletteHotkey(!keymapOpen, togglePalette);

  // 素材库面板要的工作台级回调（切阶段 / 归档 / 删除 / 代理）。
  const openStageFromMenu = useCallback((next: StageKey | "subtitle" | "summary" | "clip", projectId?: string) => {
    if (projectId) activeProjectRef.current.select(projectId);
    changeStageRef.current(next as StageKey);
  }, []);

  const openClipReview = useCallback(
    (projectId: string) => openStageFromMenu("clip", projectId),
    [openStageFromMenu],
  );

  useEffect(() => {
    const onOpenClipReview = (event: Event): void => {
      const detail = asRecord((event as CustomEvent).detail);
      const projectId = typeof detail.projectId === "string" ? detail.projectId : "";
      if (projectId) openClipReview(projectId);
    };
    window.addEventListener("wb:open-clip-review", onOpenClipReview);
    return () => window.removeEventListener("wb:open-clip-review", onOpenClipReview);
  }, [openClipReview]);

  useEffect(() => {
    const bridge = getPopoutBridge();
    if (typeof bridge?.onAction !== "function") return undefined;
    const stop = bridge.onAction((action) => {
      if (action.kind === "focus-pending-merge") {
        setPendingFocusMergeId(action.pendingId);
        window.dispatchEvent(
          new CustomEvent("wb:capture-focus-pending", {
            detail: { pendingId: action.pendingId },
          }),
        );
        changeStageRef.current("capture");
        return;
      }
      if (action.kind === "focus-pending-review") {
        openClipReview(action.projectId);
      }
    });
    return typeof stop === "function" ? stop : undefined;
  }, [openClipReview]);

  useEffect(
    () =>
      registerStagePanelHandlers({
        openStage: openStageFromMenu,
        archiveLibrary: (projectId, archived) => {
          void archiveLibraryItem(projectId, archived)
            .then(() => activeProjectRef.current.refresh())
            .catch((caught: unknown) => {
              setMessage(resolveUnknownError(caught));
            });
        },
        /**
         * 删除：两步确认必须走完 —— 先 `library.delete_preview` 拿真实条数，
         * 用户确认后再把同一个数当 `expect_total` 交给 `library.delete_many`。
         * 数量对不上后端会拒绝，这正是我们要的牙：中间被人加了一条就不会误删。
         */
        deleteLibrary: (projectId) => {
          void (async () => {
            try {
              const preview = asRecord(await callRawRpc("library.delete_preview", { ids: [projectId] }));
              const count = pickNumber(preview, ["total"]) ?? 1;
              if (!window.confirm(t("library.delete.confirm", { count }))) return;
              await callRawRpc("library.delete_many", { ids: [projectId], expect_total: count });
              activeProjectRef.current.refresh();
              setMessage(t("library.delete.done", { count }));
            } catch (caught) {
              setMessage(resolveUnknownError(caught));
            }
          })();
        },
        /** 代理：有就清、没有就建，读一次 media.proxy.status 决定方向。 */
        proxy: (projectId, action) => {
          void (async () => {
            try {
              if (action === "clear") {
                await callRawRpc("media.proxy.clear", { project_id: projectId });
                setMessage(t("library.proxy.cleared"));
              } else {
                await callRawRpc("media.proxy.ensure", { project_id: projectId, force: false });
                setMessage(t("library.proxy.done"));
              }
              activeProjectRef.current.refresh();
            } catch (caught) {
              setMessage(resolveUnknownError(caught));
            }
          })();
        },
        // 转录入口（#3）：右键菜单先要把目标项目切成当前项目，弹窗本身在面板里。
        transcribeLibrary: (projectId) => {
          activeProjectRef.current.select(projectId);
          setMessage(null);
        },
      }),
    [openStageFromMenu],
  );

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
    const onHash = (): void => {
      const route = readStageRoute(window.location.hash);
      setStage(route.stage);
      if (route.summaryView) {
        // #/publish：旧书签/旧布局直达总结台的「发布到 B 站」视图。
        setSummaryMode("project");
        setSummaryProjectView(route.summaryView);
      } else if (route.stage !== "summary") {
        // 离开总结台后回到默认的「总结草稿」视图，避免下次进入莫名停在发布页。
        setSummaryProjectView("draft");
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  /**
   * 「去确认合并」最小桥接（Sublate Parity 批次 1 · #17 / D 条）。
   *
   * 任务中心派 `wb:capture-focus-pending` 时，采集页可能还没挂载。这里做两件事：
   *   ① 把 `event.detail.pendingId` 写进模块级 slot —— 采集页挂载时
   *      `consumePendingFocusMergeId()` 才有东西可读；
   *   ② 把阶段切到 `capture`，让采集页真的挂载起来。
   *
   * **只写 slot + 切阶段**：滚动、高亮、认领待合并项都由采集页自己处理，这里不重复。
   * 以前只做了 ② 而漏了 ①：任务中心自己写 slot 时看不出问题，但任何**跨阶段**的
   * 外部派发（真窗 E2E 就是这样派的）挂载后读到空串，`data-focus-pending` 与高亮
   * 一个都不亮——D5 实测 `focusAttr: null` 就是这个洞。
   */
  useEffect(() => {
    const onFocusPending = (event: Event): void => {
      const pendingId = String((event as CustomEvent<{ pendingId?: string }>).detail?.pendingId ?? "");
      if (pendingId) setPendingFocusMergeId(pendingId);
      changeStageRef.current("capture");
    };
    window.addEventListener("wb:capture-focus-pending", onFocusPending as EventListener);
    return () => window.removeEventListener("wb:capture-focus-pending", onFocusPending as EventListener);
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
    // 切预设等于换工作台形态：抽屉一律先收回图标轨，由用户按需再点开。
    setOpenPanel(null);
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
  changeStageRef.current = changeStage;

  /** 命令面板「前往发布（总结台）」/ 旧布局 publish 兼容：切到总结台并打开发布视图。 */
  const openSummaryPublish = useCallback((): void => {
    setSummaryMode("project");
    setSummaryProjectView("publish");
    changeStageRef.current("summary");
  }, []);

  const onMode = (panel: PanelId, mode: PanelMode): void => {
    setModes((prev) => enforceSinglePopout({ ...prev, [panel]: mode }, mode === "popout" ? panel : undefined));
  };

  /**
   * 图标轨点击（决策 #2）：单开一个抽屉；再次点同一颗图标收起回 40px 轨。
   * 面板处于浮动 / 独立窗时，这一击是「召回」——先合回停靠再展开抽屉。
   */
  const togglePanel = (panel: PanelId): void => {
    if (modes[panel] !== "docked") {
      onMode(panel, "docked");
      setOpenPanel(panel);
      return;
    }
    setOpenPanel((current) => (current === panel ? null : panel));
  };

  /** Esc 优先收抽屉（无对话框时）：抽屉是覆盖浮层，不该只能靠点图标才能关。 */
  useEffect(() => {
    if (openPanel === null) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[role="dialog"]')) return;
      setOpenPanel(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openPanel]);

  /** 自定义分屏布局态下的逃生阀：Esc 直接回业务页（有对话框 / 抽屉开着时不抢）。 */
  useEffect(() => {
    if (workspaceView !== "layout") return undefined;
    if (openPanel !== null) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[role="dialog"]')) return;
      setWorkspaceView("page");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [workspaceView, openPanel]);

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
    <div className="wb-workbench" data-testid="wb-workbench" data-stage={stage}>
      <header className="wb-topbar wb-shell-surface" data-testid="wb-topbar">
        <span className="wb-topbar__brand">
          <SublateMark size={16} />
          <span>{t("app.name")}</span>
        </span>
        <span className="wb-topbar__divider" aria-hidden="true" />
        <nav
          ref={stageNavRef}
          className="wb-topbar__stages"
          role="tablist"
          aria-label={t("topbar.stage.rail")}
          data-testid="wb-stage-tabs"
        >
          <span
            className="wb-topbar__stage-indicator"
            aria-hidden="true"
            data-ready={stageIndicator.ready ? "true" : "false"}
            style={
              stageIndicator.visible
                ? {
                    transform: `translateX(${stageIndicator.left}px)`,
                    width: `${stageIndicator.width}px`,
                  }
                : { opacity: 0 }
            }
          />
          {STAGES.map((item) => {
            const showReviewBadge = item.key === "clip" && pendingReviews.length > 0;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={stage === item.key}
                data-stage-tab={item.key}
                className="wb-stage-tab"
                onClick={() => {
                  if (showReviewBadge) {
                    const currentId = activeProjectRef.current.project?.id ?? "";
                    const alreadyPending = pendingReviews.some((entry) => entry.project_id === currentId);
                    if (!alreadyPending && pendingReviews[0]?.project_id) {
                      activeProjectRef.current.select(pendingReviews[0].project_id);
                    }
                  }
                  changeStage(item.key);
                }}
              >
                <Icon icon={item.icon} size={13} />
                <span className="wb-stage-tab__label">{t(item.titleKey)}</span>
                {showReviewBadge ? (
                  <span
                    className="wb-stage-tab__badge"
                    data-testid="topbar-clip-review-badge"
                    title={t("topbar.clipReview.badgeHint", { count: pendingReviews.length })}
                  >
                    {pendingReviews.length}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>
        <span className="wb-topbar__divider" aria-hidden="true" />
        <ProjectCapsule />
        <span className="wb-topbar__spacer" />
        <div className="wb-topbar__actions">
          <button
            type="button"
            className="wb-icon-btn wb-topbar__palette"
            data-testid="topbar-command-palette"
            aria-label={t("palette.trigger")}
            title={t("palette.trigger")}
            onClick={() => setPaletteOpen(true)}
          >
            {isMacPlatform(getDesktopShell()?.platform ?? (typeof navigator !== "undefined" ? navigator.platform : "")) ? (
              <>
                <Icon icon={CommandIcon} size={14} />
                <span className="wb-topbar__kbd" aria-hidden="true">K</span>
              </>
            ) : (
              <>
                <Icon icon={Search} size={13} className="wb-topbar__palette-icon" />
                <span className="wb-topbar__kbd" aria-hidden="true">Ctrl K</span>
              </>
            )}
          </button>
          <button
            type="button"
            className="wb-icon-btn"
            data-testid="topbar-keymap"
            aria-label={t("keymap.modal.open")}
            title={t("keymap.modal.open")}
            onClick={() => setKeymapOpen(true)}
          >
            <Icon icon={Keyboard} size={14} />
          </button>
          <button
            type="button"
            className="wb-icon-btn"
            data-testid="topbar-settings"
            aria-label={t("settings.open")}
            title={t("settings.open")}
            onClick={() => { window.location.hash = "#/settings"; }}
          >
            <Icon icon={Settings} size={14} />
          </button>
          <button
            type="button"
            className="wb-icon-btn"
            data-testid="topbar-about"
            aria-label={updateHint ?? t("about.open")}
            title={updateHint ?? t("about.open")}
            onClick={() => { window.location.hash = "#/about"; }}
          >
            <Icon icon={Info} size={14} />
            {hasUpdateNotice(updater) ? (
              <span className="wb-topbar__update-dot" data-testid="topbar-update-dot" aria-hidden="true" />
            ) : null}
          </button>
          <span className="wb-topbar__divider" aria-hidden="true" />
          {workspaceView === "layout" ? (
            <button
              type="button"
              className="wb-button wb-button--primary wb-topbar__return"
              data-testid="topbar-return-page"
              title={t("layout.view.returnPage.hint")}
              onClick={() => setWorkspaceView("page")}
            >
              <Icon icon={ArrowLeft} size={14} />
              <span>{t("layout.view.returnPage")}</span>
            </button>
          ) : null}
          <LayoutMenu
            presets={presets}
            activeId={activeId}
            message={message}
            customView={workspaceView === "layout"}
            onToggleCustomView={() => setWorkspaceView((current) => (current === "layout" ? "page" : "layout"))}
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
          view={workspaceView}
          summaryMode={summaryMode}
          onSummaryMode={setSummaryMode}
          summaryProjectView={summaryProjectView}
          onSummaryProjectView={setSummaryProjectView}
          dockLayout={dockLayout}
          applyToken={applyToken}
          onDockLayout={handleDockLayout}
        />
        <GlobalPanelHost
          modes={modes}
          bounds={bounds}
          popoutAvailable={popoutAvailable}
          openPanel={openPanel}
          activity={activity}
          onTogglePanel={togglePanel}
          onCloseDrawer={() => setOpenPanel(null)}
          onMode={onMode}
          onBounds={onBounds}
        />
      </div>
      {/* M5-2：底栏升级为生产力状态条（进度 + 硬件徽章 + 磁盘 + 面板三态）。 */}
      <StatusBar
        stage={stage}
        modes={modes}
        activity={activity}
        openPanel={openPanel}
        onTogglePanel={togglePanel}
      />

      {/* ------------------------------------------------------ M4 键鼠生态 */}
      <GlobalDropLayer stage={stage} />
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        onStage={changeStage}
        onSummaryPublish={openSummaryPublish}
        onLayout={handleApply}
        layouts={presets}
        onCommand={(commandId) => runCommand(commandId)}
        onOpenKeymap={() => setKeymapOpen(true)}
      />
      <KeymapModal open={keymapOpen} onOpenChange={setKeymapOpen} />
    </div>
  );
}
