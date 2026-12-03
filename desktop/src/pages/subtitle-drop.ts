/**
 * subtitle-drop.ts —— 字幕台「拖入字幕文件」的纯逻辑层（Post-M6 热修，延续 D17.3 第 5 条）。
 * ---------------------------------------------------------------------------
 * 缺陷背景：`STAGE_ACCEPTS`（`components/drop-intake.ts`）把 `subtitle` 声明成可接收
 * 拖入的阶段，但 M6 迁移只把 `<DropZone onFiles>` 接进了采集/素材库/合并/总结四页。
 * 字幕台没挂接收点 ⇒ 拖进来只有整窗层那 4 秒 toast，字幕表纹丝不动。
 *
 * 为什么单独成文件：接收点必须常驻在页面最外层（`!projectId` 的空态也要能接），而
 * 「取哪个路径、发什么参数、切不切项目、什么时候 reload」这些判断要能在不起 Electron
 * 的单测里直接跑。这里只放不依赖 React / DOM 的纯函数，UI 侧只做 setState。
 *
 * 后端零改动：复用 `summary.light.prepare({ path })`（`service._light_prepare` 的文件
 * 分支会读盘、切段、落项目并返回 `project_id`），RPC 方法名基线维持 146 不变。
 */
import { applyIfLatestDrop, beginDropRequest, isLatestDropRequest, type DropRequest } from "./drop-generation";

export { applyIfLatestDrop, beginDropRequest, isLatestDropRequest };
export type { DropRequest };

/** `DropHandled.filtered.accepted` 的结构子集，避免这里耦合 React 组件模块。 */
export interface SubtitleDropLike {
  filtered: { accepted: Array<{ path: string; name: string }> };
}

/**
 * 从一次整窗拖放里取出要载入的第一条本地字幕路径。
 *
 * 没有任何带路径的接受项时返回 `""` —— 调用方据此**不发 RPC、不切项目、不清状态**
 * （拖进来一个被拒的文件不该把用户手上的字幕表清空）。
 */
export function droppedSubtitlePaths(handled: SubtitleDropLike): string[] {
  const accepted = handled?.filtered?.accepted ?? [];
  const out: string[] = [];
  for (const file of accepted) {
    const path = String(file?.path ?? "").trim();
    if (path) out.push(path);
  }
  return out;
}

/**
 * 取第一条可用路径。
 *
 * **本页一次只处理一份**：`summary.light.prepare` 是「一份字幕 → 一个项目」，
 * 没有批量语义。所以调用方必须把「拖进来几份、实际处理几份」如实说出来
 * （见 `subtitle.drop.loadedMulti`），不能只靠整窗层那句「已导入 N 个文件」——
 * 那句话数的是 `accepted`，与实际处理数不是一回事。
 */
export function firstDroppedSubtitlePath(handled: SubtitleDropLike): string {
  return droppedSubtitlePaths(handled)[0] ?? "";
}

/**
 * `summary.light.prepare` 的参数。
 *
 * 只发 `path`：后端拿到 `url` 时会先 probe 它并把 `info["title"]` 当项目标题，
 * 字幕台的输入框里若残留着上一个链接，本地字幕的项目名就会被带偏。
 */
export function buildSubtitleLightParams(path: string): { path: string } | null {
  const trimmed = String(path ?? "").trim();
  if (!trimmed) return null;
  return { path: trimmed };
}

/** `summary.light.prepare` 返回里本页真正消费的三个字段。 */
export interface SubtitleDropPrepared {
  projectId: string;
  title: string;
  segments: number;
}

/**
 * 从 prepare 返回里读项目与段数。
 *
 * `project_id` 为空时返回 `null`：那时既不该切项目也不该 reload，页面要报一条
 * 「没能建立项目」的可读错误，而不是静默什么都不做。
 */
export function readSubtitlePrepared(payload: unknown): SubtitleDropPrepared | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const projectId = typeof record.project_id === "string" ? record.project_id.trim() : "";
  if (!projectId) return null;
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const rawSegments = record.segments;
  const segments =
    typeof rawSegments === "number" && Number.isFinite(rawSegments)
      ? Math.max(0, Math.trunc(rawSegments))
      : 0;
  return { projectId, title, segments };
}

/**
 * 载入成功后提示里显示的项目名。
 *
 * 后端 `summary.light.prepare` 的 `title` 可能为空（只从文件名/标题推），这时用本次
 * 拖入那份文件自己的名字兜底。**不许借用别的页面的兜底键**（`clip.untitled` 的值是
 * 「未命名切片」，字幕台显示成「已载入 未命名切片」语义就错了）。
 * 两者都为空时返回空串，由调用方补本页自己的兜底文案。
 */
export function subtitleDropTitle(prepared: SubtitleDropPrepared, droppedName: string): string {
  const title = String(prepared?.title ?? "").trim();
  if (title) return title;
  return String(droppedName ?? "").trim();
}

/**
 * 载入成功后要不要顺带 reload 当前页数据。
 *
 * 拖进来的字幕落成的是**另一个**项目时，本页显示的还是原项目的字幕，不该被新项目
 * 的数据顶掉；只有目标就是当前项目（重复拖同一份字幕）时才需要刷新，否则用户会看到
 * 「表里还是旧字幕、但提示说已载入」。
 */
export function shouldReloadAfterSubtitleDrop(targetId: string, currentProjectId: string): boolean {
  const target = String(targetId ?? "").trim();
  if (!target) return false;
  return target === String(currentProjectId ?? "").trim();
}
