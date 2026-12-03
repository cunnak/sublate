/**
 * clip-drop.ts —— 切片台「拖入视频/音频」的纯逻辑层（Post-M6 热修，延续 D17.3 第 5 条）。
 * ---------------------------------------------------------------------------
 * 缺陷背景：`STAGE_ACCEPTS`（`components/drop-intake.ts`）把 `clip` 声明成可接收拖入的
 * 阶段，但 M6 迁移只把 `<DropZone onFiles>` 接进了采集/素材库/合并/总结四页。切片台没挂
 * 接收点 ⇒ 拖进来只有整窗层那 4 秒 toast，媒体箱纹丝不动。
 *
 * 后端零改动：复用 `import.local({ paths, recursive: true })`（`service.import_local` →
 * `core/importer.import_videos`，返回 `{ imported, skipped, failed, total }`）。
 *
 * 这里只放不依赖 React / DOM 的纯函数，UI 侧只做 setState。代际守卫复用
 * `drop-generation.ts`（与字幕台同一份实现，不各写一套）。
 */
import { applyIfLatestDrop, beginDropRequest, isLatestDropRequest, type DropRequest } from "./drop-generation";

export { applyIfLatestDrop, beginDropRequest, isLatestDropRequest };
export type { DropRequest };

/** `DropHandled.filtered.accepted` 的结构子集，避免这里耦合 React 组件模块。 */
export interface ClipDropLike {
  filtered: { accepted: Array<{ path: string; name: string }> };
}

/**
 * 从一次整窗拖放里取出要导入的路径列表。
 *
 * 去重按「去空白后的原字符串」做：同一次拖放里同一个文件可能同时出现在 `items` 与
 * `files` 两条通道（`collectDroppedFiles` 已按 name+size+type 去过一次，这里再按路径
 * 兜一层，因为后端 `import_videos` 只按 resolve 后的路径判重）。空路径直接丢掉；
 * 全部为空时返回空数组，调用方据此**不发 RPC**。
 */
export function collectClipDropPaths(handled: ClipDropLike): string[] {
  const accepted = handled?.filtered?.accepted ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const file of accepted) {
    const path = String(file?.path ?? "").trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/** `import.local` 的入参：路径非空才返回，否则 `null`（调用方不发 RPC）。 */
export function buildClipImportParams(paths: string[]): { paths: string[]; recursive: boolean } | null {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const item of paths ?? []) {
    const path = String(item ?? "").trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    cleaned.push(path);
  }
  if (!cleaned.length) return null;
  return { paths: cleaned, recursive: true };
}

/** `import.local` 返回的三种落点 + 本页要显示的那一类结果。 */
export interface ClipImportOutcome {
  /** 切过去的目标项目；空串表示这批素材没有可用项目。 */
  targetId: string;
  /** 本次真正新建的素材数。 */
  imported: number;
  /** 因为已在库里而跳过、但带回了 project_id 的数量。 */
  skipped: number;
  /** 失败条数。 */
  failed: number;
  /**
   * 提示走哪一条文案：
   *   - `imported`：有新素材入库（哪怕同时有失败，也先说清导入了几个）；
   *   - `reused`：一个新素材都没有，全部是「已在库里」，此时切到那个已有项目；
   *   - `noProject`：一条 project_id 都没拿到，不许切项目，页面要报可读错误。
   */
  status: "imported" | "reused" | "noProject";
}

function pickProjectId(row: unknown): string {
  if (!row || typeof row !== "object" || Array.isArray(row)) return "";
  const value = (row as Record<string, unknown>).project_id;
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 把 `import.local` 的返回收敛成页面要的一行结论。
 *
 * 优先级：`imported[0].project_id` → `skipped[0].project_id`。
 * 前者是刚建出来的项目，后者是「这个文件早就在库里」时后端带回来的既有项目 id ——
 * 两者都没有时**不许**拿当前项目顶替：那会让用户以为拖进来的东西进了当前项目。
 */
export function readClipImportOutcome(payload: unknown): ClipImportOutcome {
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const importedRows = Array.isArray(record.imported) ? record.imported : [];
  const skippedRows = Array.isArray(record.skipped) ? record.skipped : [];
  const failedRows = Array.isArray(record.failed) ? record.failed : [];

  let targetId = "";
  for (const row of importedRows) {
    targetId = pickProjectId(row);
    if (targetId) break;
  }
  if (!targetId) {
    for (const row of skippedRows) {
      targetId = pickProjectId(row);
      if (targetId) break;
    }
  }

  const imported = importedRows.length;
  const skipped = skippedRows.length;
  const failed = failedRows.length;
  const status: ClipImportOutcome["status"] = !targetId
    ? "noProject"
    : imported > 0
      ? "imported"
      : "reused";
  return { targetId, imported, skipped, failed, status };
}

/**
 * 导入完成后要不要顺带 reload 当前页数据。
 *
 * 与字幕台同一口径：拖进来的素材落成的是另一个项目时，本页显示的还是原项目的候选，
 * 不该被新项目的数据顶掉；只有目标就是当前项目时才刷新。
 */
export function shouldReloadAfterClipDrop(targetId: string, currentProjectId: string): boolean {
  const target = String(targetId ?? "").trim();
  if (!target) return false;
  return target === String(currentProjectId ?? "").trim();
}
