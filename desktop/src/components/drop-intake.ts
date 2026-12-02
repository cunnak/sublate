/**
 * drop-intake.ts —— 拖拽直入的纯逻辑层（M4-5 / D7 第 3 条 / D14 §14.1）。
 * ---------------------------------------------------------------------------
 * 这里只做三件事，且全部是可单测的纯函数（e2e unit-checks 直接 import）：
 *   1. 从 `DataTransfer` 里收集 `File` 句柄；
 *   2. 按目标阶段决定"接受哪几类"，并把 `fs.probe_drop` 的结果过滤成入栏清单；
 *   3. 把拒绝项收敛成一条可读摘要。
 *
 * **分类只认后端**：D14 §14.1 第 5 条明确要求"前端不自行判断扩展名类别，以免与后端
 * 两套口径"。所以这里一个扩展名常量都不写，只消费 `kind` 字段。
 *
 * 路径展示一律走 `shared/path-utils.ts`（`truncatePathMiddle` / `pathBasename`），
 * 本文件不出现任何 `.split("\\")` 或字符串拼盘符（预埋 3）。
 */
import type { FsProbeDropResult, StageKey } from "../../shared/ipc-contract";
import { pathBasename, truncatePathMiddle } from "../../shared/path-utils";

export type DroppedKind = "video" | "audio" | "subtitle" | "image" | "other";
export type DroppedFile = FsProbeDropResult["files"][number];

/**
 * 每个阶段接受哪些类别。D17.1 之后顶栏只剩 6 个活跃阶段，独立 `publish`
 * 已并入总结台，不再是拖入目标——历史 `publish` 数据没有对应业务页，
 * 进入时也会先归一到 summary。
 *
 * 依据 D7 第 3 条：素材/采集/合并队列/切片台收音视频；字幕台与总结台（轻量总结）
 * 收字幕文件。
 */
export const STAGE_ACCEPTS: Partial<Record<StageKey, DroppedKind[]>> = {
  capture: ["video", "audio"],
  library: ["video", "audio"],
  subtitle: ["subtitle"],
  summary: ["subtitle"],
  clip: ["video", "audio"],
  merge: ["video", "audio"],
};

/** 该阶段是否接受拖入。 */
export function stageAcceptsDrop(stage: StageKey): boolean {
  return (STAGE_ACCEPTS[stage] ?? []).length > 0;
}

/** 该阶段的 i18n 提示键（"拖入视频/音频…"）。 */
export function stageDropHintKey(stage: StageKey): string {
  return "drop.stageHint." + stage;
}

/** 该阶段接受类别的本地化描述键：`drop.kinds.media` / `.subtitle` / `.mediaAndSubtitle`。 */
export function stageKindsKey(stage: StageKey): string {
  const kinds = STAGE_ACCEPTS[stage] ?? [];
  const media = kinds.includes("video") || kinds.includes("audio");
  const subtitle = kinds.includes("subtitle");
  if (media && subtitle) return "drop.kinds.mediaAndSubtitle";
  if (subtitle) return "drop.kinds.subtitle";
  return "drop.kinds.media";
}

/** 探测结果按阶段过滤：只留该阶段能用的类别，其余进 `skipped`。 */
export interface StageFilteredDrop {
  accepted: DroppedFile[];
  /** 类别不被本阶段接受（不是错误，用户拖错了工作区）。 */
  skipped: DroppedFile[];
  rejected: FsProbeDropResult["rejected"];
}

export function filterDropForStage(result: FsProbeDropResult, stage: StageKey): StageFilteredDrop {
  const accepts = STAGE_ACCEPTS[stage] ?? [];
  const accepted: DroppedFile[] = [];
  const skipped: DroppedFile[] = [];
  for (const file of result.files ?? []) {
    if (accepts.includes(file.kind)) accepted.push(file);
    else skipped.push(file);
  }
  return { accepted, skipped, rejected: result.rejected ?? [] };
}

/* --------------------------------------------------------------- DataTransfer */

/**
 * 从一次 drop 事件的 `dataTransfer` 收集文件句柄。
 *
 * `items` 与 `files` 都要读：从资源管理器拖文件夹进来时只有 `items` 里有
 * `kind === "file"` 的条目；而某些浏览器路径（以及 Playwright 的合成事件）
 * 只填 `files`。两处都读、按 `name+size+type` 去重，避免同一文件算两遍。
 */
export function collectDroppedFiles(transfer: DataTransfer | null | undefined): File[] {
  if (!transfer) return [];
  const out: File[] = [];
  const seen = new Set<string>();

  const push = (file: File | null): void => {
    if (!file) return;
    const key = file.name + "\u0000" + String(file.size) + "\u0000" + String(file.type ?? "");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(file);
  };

  try {
    if (transfer.items && transfer.items.length) {
      for (let index = 0; index < transfer.items.length; index += 1) {
        const item = transfer.items[index];
        if (item && item.kind === "file") push(item.getAsFile());
      }
    }
  } catch {
    /* 老浏览器没有 items：下面还有 files 兜底 */
  }
  try {
    if (transfer.files && transfer.files.length) {
      for (let index = 0; index < transfer.files.length; index += 1) {
        push(transfer.files[index] ?? null);
      }
    }
  } catch {
    /* files 只读访问失败时用已收集到的 */
  }
  return out;
}

/** 拖拽内容里是否带文件（用于决定要不要显示遮罩，而不是对文本拖拽也弹层）。 */
export function transferHasFiles(transfer: DataTransfer | null | undefined): boolean {
  if (!transfer) return false;
  try {
    if (transfer.types) {
      for (let index = 0; index < transfer.types.length; index += 1) {
        if (transfer.types[index] === "Files") return true;
      }
    }
  } catch {
    /* 某些环境 types 是只读 DomStringList */
  }
  return Boolean(transfer.files && transfer.files.length);
}

/**
 * 用路径桥把 `File[]` 换成绝对路径；拿不到桥时返回空数组（调用方降级提示）。
 * `getPathForFile` 是同步的（D14 §14.2：preload 内直调 webUtils，不往返主进程）。
 */
export function resolveDroppedPaths(
  files: File[],
  getPathForFile: ((file: File) => string) | undefined,
): string[] {
  if (!getPathForFile) return [];
  const out: string[] = [];
  for (const file of files) {
    try {
      const path = getPathForFile(file);
      const text = String(path ?? "").trim();
      if (text) out.push(text);
    } catch {
      /* 单个文件取路径失败不影响其余 */
    }
  }
  return out;
}

/* ------------------------------------------------------------------- 展示 */

export interface DropDisplayRow {
  /** 折叠后的显示路径（中间省略）。 */
  displayPath: string;
  /** 文件名。 */
  name: string;
  kind: DroppedKind;
  size: number;
}

/** 入栏展示行：路径一律经 path-utils 折叠，绝不自己切字符串。 */
export function toDisplayRows(files: DroppedFile[], maxLen = 62): DropDisplayRow[] {
  return files.map((file) => ({
    displayPath: truncatePathMiddle(file.path, maxLen),
    name: file.name || pathBasename(file.path),
    kind: file.kind,
    size: file.size,
  }));
}

/** 结果摘要（i18n 键 + 变量），调用方直接 `t(key, vars)`。 */
export interface DropSummary {
  key: string;
  vars: Record<string, number>;
  tone: "ok" | "warn" | "error";
}

export function summarizeDrop(filtered: StageFilteredDrop): DropSummary {
  const acceptedCount = filtered.accepted.length;
  if (acceptedCount > 0) {
    const rejectedCount = filtered.rejected.length;
    return rejectedCount > 0
      ? { key: "drop.result.rejected", vars: { count: rejectedCount }, tone: "warn" }
      : { key: "drop.result.ok", vars: { count: acceptedCount }, tone: "ok" };
  }
  if (filtered.rejected.length > 0) {
    return { key: "drop.result.rejected", vars: { count: filtered.rejected.length }, tone: "error" };
  }
  return { key: "drop.result.empty", vars: {}, tone: "warn" };
}

/** 人类可读的大小（纯数字 → KB/MB/GB）；不引 i18n（单位是通用符号）。 */
export function formatBytes(size: number): string {
  const value = Number(size);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  let scaled = value;
  while (scaled >= 1024 && index < units.length - 1) {
    scaled /= 1024;
    index += 1;
  }
  const digits = scaled >= 100 || index === 0 ? 0 : 1;
  return scaled.toFixed(digits) + " " + units[index];
}
