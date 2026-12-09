/**
 * stage-panel-handlers.ts —— 阶段面板需要的工作台级回调契约。
 * ---------------------------------------------------------------------------
 * 为什么单独一个文件：Dockview 的面板组件只能拿到 `params`（会被 `toJSON` 序列化），
 * 拿不到 React props 里的回调；而把函数塞进 params 会在序列化时炸。
 * 所以回调经 `WorkspaceDock.registerStagePanelHandlers` 走模块级注册表，
 * 这里只放类型，避免面板与外壳互相 import 成环。
 */
import type { StageKey } from "../../shared/ipc-contract";

/** 素材库右键菜单里「打开某工作区」的目标。 */
export type LibraryTargetStage = "subtitle" | "summary" | "clip";

export interface StagePanelHandlers {
  /** 切到某阶段（可带项目 id 以便顺便选中）。 */
  openStage: (stage: LibraryTargetStage | StageKey, projectId?: string) => void;
  /** 归档 / 取消归档素材。 */
  archiveLibrary: (projectId: string, archived: boolean) => void;
  /** 删除素材（M6 前只做提示，不做半截删除）。 */
  deleteLibrary: (projectId: string) => void;
  /** 代理预览生成 / 清理。 */
  proxy: (projectId: string, action: "create" | "clear") => void;
  /**
   * 打开转录弹窗前的工作台级前置动作（#3 双入口的第二个挂载点）。
   *
   * 弹窗本身由 `LibraryListPanel` 自己持有（Dockview 面板拿不到 props），
   * 外壳这一侧只需要把目标项目切成当前项目，所以这里收的是「选中 + 清提示」，
   * 不是渲染函数。
   */
  transcribeLibrary: (projectId: string) => void;
}
