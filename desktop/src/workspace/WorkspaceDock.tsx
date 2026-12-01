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
import { hasI18nKey, t, type I18nKey } from "../i18n";
import { NleDeliveryPanel } from "../panels/NleDeliveryPanel";
import { findStage } from "./stages";

interface StagePanelParams {
  titleKey?: unknown;
  kind?: unknown;
}

function StagePanelView(props: IDockviewPanelProps): ReactNode {
  const params = (props.params ?? {}) as StagePanelParams;
  const titleKey: I18nKey =
    typeof params.titleKey === "string" && hasI18nKey(params.titleKey)
      ? params.titleKey
      : "workspace.panel.empty.title";
  if (params.kind === "nle") return <NleDeliveryPanel />;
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
    params: { titleKey: first.titleKey, kind: first.kind },
  });
  if (second) {
    api.addPanel({
      id: second.id,
      component: "stagePanel",
      title: t(second.titleKey),
      params: { titleKey: second.titleKey, kind: second.kind },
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
