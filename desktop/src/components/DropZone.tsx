/**
 * DropZone.tsx —— 资源管理器拖拽直入（M4-5 / D7 第 3 条 / D14 §14.1）。
 * ---------------------------------------------------------------------------
 * 两种用法：
 *   - `<DropZone stage={...} onFiles={...}>`：把某一块区域变成拖放目标（阶段面板内用）；
 *   - `<GlobalDropLayer stage={...} onFiles={...} />`：整窗接管，覆盖全部 7 个阶段
 *     （用户从资源管理器拖进来时不用先把窗口对准某一行）。
 *
 * 数据通路（一步都不能跳）：
 *   资源管理器 → `dataTransfer` → `collectDroppedFiles` →
 *   `getDesktopShell().getPathForFile`（preload 内直调 `webUtils.getPathForFile`）→
 *   `fs.probe_drop`（后端递归展开 + 分类）→ `filterDropForStage`（按当前阶段过滤）→
 *   入栏清单。
 *
 * 前端**不判断扩展名类别**（D14 §14.1 第 5 条），只消费后端给的 `kind`。
 * 路径展示一律走 `shared/path-utils.ts`（预埋 3）。
 */
import { useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from "react";
import { FileDown, Loader2 } from "lucide-react";

import type { FsProbeDropResult, StageKey } from "../../shared/ipc-contract";
import { t, type I18nKey } from "../i18n";
import { resolveUnknownError } from "../i18n/error-message";
import { Icon } from "./ui/Icon";
import { callRpc, hasDesktopBridge } from "../system/rpc";
import { getDesktopShell } from "../system/shell-bridge";
import {
  collectDroppedFiles,
  filterDropForStage,
  resolveDroppedPaths,
  stageAcceptsDrop,
  stageKindsKey,
  summarizeDrop,
  toDisplayRows,
  transferHasFiles,
  type DropDisplayRow,
  type StageFilteredDrop,
} from "./drop-intake";

export interface DropHandled {
  stage: StageKey;
  filtered: StageFilteredDrop;
  rows: DropDisplayRow[];
  /** 后端原始结果，供上层按需二次处理。 */
  raw: FsProbeDropResult;
}

export interface DropProbeState {
  status: "idle" | "scanning" | "ok" | "warn" | "error";
  messageKey: string;
  messageVars: Record<string, string | number>;
  tone: "ok" | "warn" | "error";
}

const IDLE_STATE: DropProbeState = {
  status: "idle",
  messageKey: "",
  messageVars: {},
  tone: "ok",
};

/**
 * 执行一次真实的拖入探测（不碰 React 状态，便于复用与单测注入）。
 * 任何一步失败都收敛成 `DropProbeState`，不向 UI 抛错。
 */
export async function probeDroppedFiles(
  files: File[],
  stage: StageKey,
): Promise<{ state: DropProbeState; handled: DropHandled | null }> {
  if (!stageAcceptsDrop(stage)) {
    return {
      state: { status: "error", messageKey: "drop.result.empty", messageVars: {}, tone: "warn" },
      handled: null,
    };
  }
  const shell = getDesktopShell();
  const getPathForFile = shell?.getPathForFile;
  if (!getPathForFile) {
    return {
      state: { status: "error", messageKey: "drop.error.noPathBridge", messageVars: {}, tone: "error" },
      handled: null,
    };
  }
  const paths = resolveDroppedPaths(files, getPathForFile);
  if (!paths.length) {
    return {
      state: { status: "error", messageKey: "drop.error.noPathBridge", messageVars: {}, tone: "error" },
      handled: null,
    };
  }
  if (!hasDesktopBridge()) {
    return {
      state: { status: "error", messageKey: "drop.error.probe", messageVars: { message: t("err.OFFLINE") }, tone: "error" },
      handled: null,
    };
  }

  let raw: FsProbeDropResult;
  try {
    raw = await callRpc("fs.probe_drop", { paths });
  } catch (caught) {
    return {
      state: {
        status: "error",
        messageKey: "drop.error.probe",
        messageVars: { message: resolveUnknownError(caught) },
        tone: "error",
      },
      handled: null,
    };
  }

  const filtered = filterDropForStage(raw, stage);
  const summary = summarizeDrop(filtered);
  const rows = toDisplayRows(filtered.accepted);
  const status: DropProbeState["status"] =
    filtered.accepted.length > 0 ? "ok" : summary.tone === "error" ? "error" : "warn";  return {
    state: {
      status,
      messageKey: summary.key,
      messageVars: summary.vars,
      tone: summary.tone,
    },
    handled: { stage, filtered, rows, raw },
  };
}

/* ---------------------------------------------------------------- 共享钩子 */

interface UseDropIntakeOptions {
  stage: StageKey;
  onFiles?: (handled: DropHandled) => void;
}

interface UseDropIntakeResult {
  /** 当前是否有文件正悬停在目标上（驱动遮罩显隐）。 */
  hovering: boolean;
  /** 最近一次探测状态（扫描中 / 结果 / 错误）。 */
  state: DropProbeState;
  busy: boolean;
  /** 处理一次 drop 事件（内部已 preventDefault 并做全流程）。 */
  handleDrop: (event: ReactDragEvent<HTMLElement>) => void;
  handleDragOver: (event: ReactDragEvent<HTMLElement>) => void;
  handleDragEnter: (event: ReactDragEvent<HTMLElement>) => void;
  handleDragLeave: (event: ReactDragEvent<HTMLElement>) => void;
  clearState: () => void;
}

function useDropIntake({ stage, onFiles }: UseDropIntakeOptions): UseDropIntakeResult {
  const [hovering, setHovering] = useState<boolean>(false);
  const [state, setState] = useState<DropProbeState>(IDLE_STATE);
  const [busy, setBusy] = useState<boolean>(false);
  /** dragenter/dragleave 会在子元素间反复触发，用计数抵消。 */
  const depthRef = useRef<number>(0);
  const stageRef = useRef<StageKey>(stage);
  stageRef.current = stage;

  const clearState = useCallback((): void => {
    setState(IDLE_STATE);
  }, []);

  const handleDragEnter = useCallback((event: ReactDragEvent<HTMLElement>): void => {
    if (!transferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    depthRef.current += 1;
    setHovering(true);
  }, []);

  const handleDragOver = useCallback((event: ReactDragEvent<HTMLElement>): void => {
    if (!transferHasFiles(event.dataTransfer)) return;
    // 必须 preventDefault，否则浏览器会用默认行为（导航到该文件）。
    event.preventDefault();
    event.dataTransfer.dropEffect = stageAcceptsDrop(stageRef.current) ? "copy" : "none";
    if (!hovering) setHovering(true);
  }, [hovering]);

  const handleDragLeave = useCallback((event: ReactDragEvent<HTMLElement>): void => {
    if (!transferHasFiles(event.dataTransfer)) return;
    depthRef.current = Math.max(0, depthRef.current - 1);
    if (depthRef.current === 0) setHovering(false);
  }, []);

  const handleDrop = useCallback(
    (event: ReactDragEvent<HTMLElement>): void => {
      if (!transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      depthRef.current = 0;
      setHovering(false);
      const files = collectDroppedFiles(event.dataTransfer);
      if (!files.length) return;

      setBusy(true);
      setState({ status: "scanning", messageKey: "drop.scanning", messageVars: {}, tone: "ok" });
      void probeDroppedFiles(files, stageRef.current)
        .then(({ state: nextState, handled }) => {
          setState(nextState);
          if (handled && onFiles) onFiles(handled);
        })
        .catch((caught: unknown) => {
          setState({
            status: "error",
            messageKey: "drop.error.probe",
            messageVars: { message: resolveUnknownError(caught) },
            tone: "error",
          });
        })
        .finally(() => {
          setBusy(false);
        });
    },
    [onFiles],
  );

  return { hovering, state, busy, handleDrop, handleDragOver, handleDragEnter, handleDragLeave, clearState };
}

/* ----------------------------------------------------------------- 遮罩层 */

function DropOverlay({ stage, visible }: { stage: StageKey; visible: boolean }): ReactNode {
  if (!visible) return null;
  const kindsKey = stageKindsKey(stage) as I18nKey;
  const hintKey = ("drop.stageHint." + stage) as I18nKey;
  return (
    <div className="wb-drop__overlay" data-testid="drop-overlay" data-stage={stage} aria-hidden="true">
      <div className="wb-drop__card">
        <span className="wb-drop__icon">
          <Icon icon={FileDown} size={26} />
        </span>
        <span className="wb-drop__title">{t("drop.overlay.title")}</span>
        <span className="wb-drop__hint">{t("drop.overlay.hint", { stage: t(hintKey), kinds: t(kindsKey) })}</span>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------- 区域版 DropZone */

export interface DropZoneProps {
  stage: StageKey;
  onFiles?: (handled: DropHandled) => void;
  children: ReactNode;
  className?: string;
  /** 只在悬停时显示遮罩（否则始终显示一条提示带）。 */
  overlayOnly?: boolean;
  testId?: string;
}

export function DropZone({
  stage,
  onFiles,
  children,
  className,
  overlayOnly = true,
  testId = "wb-dropzone",
}: DropZoneProps): ReactNode {
  const intake = useDropIntake({ stage, onFiles });
  const accepts = stageAcceptsDrop(stage);
  return (
    <div
      className={["wb-drop", className].filter(Boolean).join(" ")}
      data-testid={testId}
      data-stage={stage}
      data-hovering={intake.hovering ? "true" : undefined}
      data-accepts={accepts ? "true" : "false"}
      onDragEnter={intake.handleDragEnter}
      onDragOver={intake.handleDragOver}
      onDragLeave={intake.handleDragLeave}
      onDrop={intake.handleDrop}
    >
      {children}
      {intake.hovering && accepts ? <DropOverlay stage={stage} visible /> : null}
      {!overlayOnly && accepts ? <DropStrip state={intake.state} stage={stage} /> : null}
      {intake.state.status === "scanning" ? (
        <DropStrip state={intake.state} stage={stage} />
      ) : null}
    </div>
  );
}

function DropStrip({ state, stage }: { state: DropProbeState; stage: StageKey }): ReactNode {
  if (state.status === "idle" || !state.messageKey) {
    return (
      <div className="wb-drop__strip" data-testid="drop-strip" data-tone="idle">
        <Icon icon={FileDown} size={12} />
        <span>{t(("drop.stageHint." + stage) as I18nKey)}</span>
      </div>
    );
  }
  return (
    <div className="wb-drop__strip" data-testid="drop-strip" data-tone={state.tone} role="status">
      {state.status === "scanning" ? <Loader2 className="wb-drop__spin" size={12} aria-hidden="true" /> : null}
      <span>{t(state.messageKey as I18nKey, state.messageVars)}</span>
    </div>
  );
}

/* ------------------------------------------------------------ 全窗接管版 */

export interface GlobalDropLayerProps {
  stage: StageKey;
  onFiles?: (handled: DropHandled) => void;
  /** 关闭时不接管（例如弹窗打开时）。 */
  enabled?: boolean;
}

/**
 * 整窗拖拽接管。
 *
 * 只在真正拖文件时挂遮罩：文本拖拽（选中一段字拖进窗口）不该弹"松手即可导入"。
 * 事件挂在 `window` 的捕获阶段，任何子组件都不会先吃掉 drop（例如 Dockview 的
 * 拖拽逻辑认的是它自己的 mime，与 `Files` 不冲突，但先拦更保险）。
 */
export function GlobalDropLayer({ stage, onFiles, enabled = true }: GlobalDropLayerProps): ReactNode {
  const [hovering, setHovering] = useState<boolean>(false);
  const [strip, setStrip] = useState<DropProbeState>(IDLE_STATE);
  const depthRef = useRef<number>(0);
  const stageRef = useRef<StageKey>(stage);
  stageRef.current = stage;
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;

  useEffect(() => {
    if (!enabled) {
      setHovering(false);
      depthRef.current = 0;
      return undefined;
    }

    const onDragEnter = (event: DragEvent): void => {
      if (!transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      depthRef.current += 1;
      setHovering(true);
    };
    const onDragOver = (event: DragEvent): void => {
      if (!transferHasFiles(event.dataTransfer)) return;
      // 不 preventDefault 的话 Electron 会尝试用系统默认行为打开文件。
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = stageAcceptsDrop(stageRef.current) ? "copy" : "none";
      }
      setHovering(true);
    };
    const onDragLeave = (event: DragEvent): void => {
      if (!transferHasFiles(event.dataTransfer)) return;
      depthRef.current = Math.max(0, depthRef.current - 1);
      // relatedTarget 为空才表示真的离开了窗口（拖到窗口外）。
      if (depthRef.current === 0 || !event.relatedTarget) {
        depthRef.current = 0;
        setHovering(false);
      }
    };
    const onDrop = (event: DragEvent): void => {
      if (!transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      depthRef.current = 0;
      setHovering(false);
      const files = collectDroppedFiles(event.dataTransfer);
      if (!files.length) return;
      setStrip({ status: "scanning", messageKey: "drop.scanning", messageVars: {}, tone: "ok" });
      void probeDroppedFiles(files, stageRef.current)
        .then(({ state, handled }) => {
          setStrip(state);
          if (handled) onFilesRef.current?.(handled);
        })
        .catch((caught: unknown) => {
          setStrip({
            status: "error",
            messageKey: "drop.error.probe",
            messageVars: { message: resolveUnknownError(caught) },
            tone: "error",
          });
        });
    };

    window.addEventListener("dragenter", onDragEnter, true);
    window.addEventListener("dragover", onDragOver, true);
    window.addEventListener("dragleave", onDragLeave, true);
    window.addEventListener("drop", onDrop, true);
    return () => {
      window.removeEventListener("dragenter", onDragEnter, true);
      window.removeEventListener("dragover", onDragOver, true);
      window.removeEventListener("dragleave", onDragLeave, true);
      window.removeEventListener("drop", onDrop, true);
    };
  }, [enabled]);

  // 结果条 4s 后自动消失，避免常驻占用工作区顶部。
  useEffect(() => {
    if (strip.status === "idle" || strip.status === "scanning") return undefined;
    const handle = window.setTimeout(() => setStrip(IDLE_STATE), 4000);
    return () => window.clearTimeout(handle);
  }, [strip]);

  if (!enabled) return null;
  const accepts = stageAcceptsDrop(stage);

  return (
    <>
      {hovering ? <DropOverlay stage={stage} visible={accepts} /> : null}
      {hovering && !accepts ? (
        <div className="wb-drop__overlay" data-testid="drop-overlay" data-stage={stage} aria-hidden="true">
          <div className="wb-drop__card">
            <span className="wb-drop__icon">
              <Icon icon={FileDown} size={26} />
            </span>
            <span className="wb-drop__title">{t("drop.result.empty")}</span>
            <span className="wb-drop__hint">{t(("drop.stageHint." + stage) as I18nKey)}</span>
          </div>
        </div>
      ) : null}
      {strip.status !== "idle" ? (
        <div className="wb-drop__toast" data-tone={strip.tone} data-testid="drop-toast" role="status">
          <span>{t(strip.messageKey as I18nKey, strip.messageVars)}</span>
        </div>
      ) : null}
    </>
  );
}
