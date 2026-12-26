/**
 * WorkspaceDock.tsx —— 单阶段 Dockview 容器（D3.2）。
 * ---------------------------------------------------------------------------
 * 每个阶段一份独立分割树；切阶段靠 key 重挂载，布局 JSON 由外层按 StageKey 保存。
 * applyToken 变化时重放当前阶段的树（应用布局预设 / 恢复自定义布局走这条路），
 * 重放期间挂起回写，避免把刚被替换掉的旧树又写回去。
 */
import { useCallback, useEffect, useRef, type ReactNode } from "react";
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanelProps,
} from "dockview-react";

import type { StageKey } from "../../shared/ipc-contract";
import { hasI18nKey, t, useLocale, type I18nKey } from "../i18n";
import { NleDeliveryPanel } from "../panels/NleDeliveryPanel";
import { LibraryListPanel } from "../panels/LibraryListPanel";
import { SubtitleTablePanel } from "../panels/SubtitleTablePanel";
import { TimelinePanel } from "../panels/TimelinePanel";
import { ParamsPanel } from "../panels/ParamsPanel";
import { CaptureSourcesPanel } from "../panels/CaptureSourcesPanel";
import { CaptureQueuePanel } from "../panels/CaptureQueuePanel";
import { SummaryOutlinePanel } from "../panels/SummaryOutlinePanel";
import { findStage } from "./stages";
import type { StagePanelHandlers } from "./stage-panel-handlers";

interface StagePanelParams {
  titleKey?: unknown;
  kind?: unknown;
  /** 阶段 key：面板本体需要知道自己在哪个阶段（拖入过滤、右键动作都用）。 */
  stage?: unknown;
}

function StagePanelView(props: IDockviewPanelProps): ReactNode {
  const params = (props.params ?? {}) as StagePanelParams;
  const titleKey: I18nKey =
    typeof params.titleKey === "string" && hasI18nKey(params.titleKey)
      ? params.titleKey
      : "workspace.panel.empty.title";

  // 阶段由 params.stage 带进来：Dockview 的 fromJSON 恢复时组件 props 不会重新求值，
  // 只有 params 是序列化进去的，所以不能靠外层 context 传 stage。
  const stage = (typeof params.stage === "string" ? params.stage : "capture") as StageKey;

  if (params.kind === "nle") return <NleDeliveryPanel />;
  if (params.kind === "library") return <StagePanelHost kind="library" stage={stage} />;
  if (params.kind === "subtitle") return <StagePanelHost kind="subtitle" stage={stage} />;
  if (params.kind === "timeline") return <TimelinePanel />;
  if (params.kind === "params") return <ParamsPanel />;

  /*
   * #20：三个真实面板按 kind 与 api.id 双重分发。
   * 只看 kind 的话，老用户持久化布局里残留的 kind:"placeholder" + id:"capture.sources"
   * 永远停在空态；加上 api.id 这条腿，那批旧布局会自动升级成真面板。
   */
  if (params.kind === "capture-sources" || props.api.id === "capture.sources") {
    return <CaptureSourcesPanel panelId={props.api.id} />;
  }
  if (params.kind === "capture-queue" || props.api.id === "capture.queue") {
    return <CaptureQueuePanel panelId={props.api.id} />;
  }
  if (params.kind === "summary-outline" || props.api.id === "summary.outline") {
    return <SummaryOutlinePanel panelId={props.api.id} />;
  }

  return (
    <div className="wb-panel" data-dock-panel={props.api.id}>
      <div className="wb-panel__body">
        <div className="wb-empty">
          <span className="wb-empty__title">{t(titleKey)}</span>
          <span className="wb-empty__hint">{t("workspace.panel.empty.hint")}</span>
        </div>
      </div>
    </div>
  );
}

/**
 * 需要工作台级回调（切阶段、归档、删除）的面板走这一个宿主。
 * 回调用模块级注册表注入：Dockview 的面板组件只能拿到 `params`，拿不到 React props，
 * 而把回调塞进 params 会被 toJSON 序列化失败（函数不可序列化）。
 */
function StagePanelHost({ kind, stage }: { kind: "library" | "subtitle"; stage: StageKey }): ReactNode {
  const handlers = getStagePanelHandlers();
  if (kind === "library") {
    return (
      <LibraryListPanel
        onOpenStage={(target, projectId) => handlers.openStage(target, projectId)}
        onArchive={(projectId, archived) => handlers.archiveLibrary(projectId, archived)}
        onDelete={(projectId) => handlers.deleteLibrary(projectId)}
        onProxy={(projectId, action) => handlers.proxy(projectId, action)}
        onTranscribe={(projectId) => handlers.transcribeLibrary(projectId)}
      />
    );
  }
  return <SubtitleTablePanel />;
}

/* ------------------------------------------------- 面板回调注册表（模块级） */

let stagePanelHandlers: StagePanelHandlers | null = null;

export function registerStagePanelHandlers(handlers: StagePanelHandlers): () => void {
  stagePanelHandlers = handlers;
  return () => {
    if (stagePanelHandlers === handlers) stagePanelHandlers = null;
  };
}

function getStagePanelHandlers(): StagePanelHandlers {
  return (
    stagePanelHandlers ?? {
      openStage: () => undefined,
      archiveLibrary: () => undefined,
      deleteLibrary: () => undefined,
      proxy: () => undefined,
      transcribeLibrary: () => undefined,
    }
  );
}

const COMPONENTS = { stagePanel: StagePanelView };

/** 使用自定义主题类，屏蔽 dockview-react v8 默认注入的内层 dockview-theme-abyss 深色变量。 */
const WB_DOCK_THEME = {
  name: "wb-tokens",
  className: "wb-dock-theme",
};

/** 该阶段的默认分割：主面板 + 右侧副面板。 */
function buildDefaultLayout(api: DockviewApi, stage: StageKey): void {
  const def = findStage(stage);
  const first = def.panels[0];
  const second = def.panels[1];
  if (!first) return;
  api.addPanel({
    id: first.id,
    component: "stagePanel",
    title: t(first.titleKey),
    // stage 一起进 params：面板本体要知道自己在哪个阶段（拖入过滤 / 右键动作都用）。
    params: { titleKey: first.titleKey, kind: first.kind, stage },
  });
  if (second) {
    api.addPanel({
      id: second.id,
      component: "stagePanel",
      title: t(second.titleKey),
      params: { titleKey: second.titleKey, kind: second.kind, stage },
      position: { referencePanel: first.id, direction: "right" },
    });
  }
}

/** 先清空再还原；JSON 坏了就回落到默认分割，绝不留下空 Dock。 */
function restoreLayout(
  api: DockviewApi,
  stage: StageKey,
  json: Record<string, unknown> | null,
): void {
  api.clear();
  if (json) {
    try {
      api.fromJSON(json as unknown as Parameters<DockviewApi["fromJSON"]>[0]);
      return;
    } catch {
      /* 坏 JSON 回落到默认分割 */
    }
  }
  api.clear();
  buildDefaultLayout(api, stage);
}

export interface WorkspaceDockProps {
  stage: StageKey;
  initialLayout: Record<string, unknown> | null;
  /** 递增即要求重放 initialLayout；默认 0（只走挂载时那一次）。 */
  applyToken?: number;
  onLayout: (stage: StageKey, json: Record<string, unknown>) => void;
}

export function WorkspaceDock({
  stage,
  initialLayout,
  applyToken = 0,
  onLayout,
}: WorkspaceDockProps): ReactNode {
  const timer = useRef<number | null>(null);
  const apiRef = useRef<DockviewApi | null>(null);
  /** 重放期间挂起回写：fromJSON/clear 会触发 onDidLayoutChange，那是旧树不是用户操作。 */
  const restoringRef = useRef<boolean>(false);
  const tokenRef = useRef<number>(applyToken);
  // onReady 只在挂载时调用一次；回调与初始布局都走 ref，
  // 让 onReady 的 identity 只随 stage 变化，避免父组件每次重渲染就换一份回调
  // 导致 Dockview 重新初始化、把用户的分割树冲掉。
  const onLayoutRef = useRef(onLayout);
  onLayoutRef.current = onLayout;
  const latestRef = useRef(initialLayout);
  latestRef.current = initialLayout;

  /**
   * S3-C1：页签标题是 addPanel / fromJSON 时写进 Dockview 的字符串，语言切换后不会自己变。
   * 这里按 params.titleKey 现取一次重刷；只改标题、不动分割树，播放器与面板状态原样保留。
   */
  const locale = useLocale();
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    for (const panel of api.panels) {
      const params = (panel.params ?? {}) as StagePanelParams;
      if (typeof params.titleKey !== "string" || !hasI18nKey(params.titleKey)) continue;
      panel.api.setTitle(t(params.titleKey));
    }
  }, [locale]);

  const scheduleWrite = useCallback((api: DockviewApi): void => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (restoringRef.current) return;
      try {
        onLayoutRef.current(stage, api.toJSON() as unknown as Record<string, unknown>);
      } catch {
        /* 布局序列化失败时保留上一份 */
      }
    }, 120);
  }, [stage]);

  const onReady = useCallback(
    (event: DockviewReadyEvent): void => {
      const api: DockviewApi = event.api;
      apiRef.current = api;
      restoringRef.current = true;
      restoreLayout(api, stage, latestRef.current);
      restoringRef.current = false;
      api.onDidLayoutChange(() => scheduleWrite(api));
    },
    [stage, scheduleWrite],
  );

  // 应用布局预设 / 恢复自定义布局：重放当前阶段的树。
  useEffect(() => {
    if (tokenRef.current === applyToken) return;
    tokenRef.current = applyToken;
    const api = apiRef.current;
    if (!api) return;
    restoringRef.current = true;
    restoreLayout(api, stage, latestRef.current);
    const handle = window.setTimeout(() => {
      restoringRef.current = false;
    }, 300);
    return () => window.clearTimeout(handle);
  }, [applyToken, stage]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  return (
    <div className="wb-dock" data-testid="wb-dock" data-stage={stage}>
      <DockviewReact components={COMPONENTS} theme={WB_DOCK_THEME} onReady={onReady} />
    </div>
  );
}
