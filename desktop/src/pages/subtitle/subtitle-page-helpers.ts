/**
 * subtitle-page-helpers.ts —— 字幕台共享常量、类型与纯作用域判定。
 */
import type { I18nKey } from "../../i18n";
import { asRecord, asRows, pickString } from "../business-shared";
import { toEditableSegment } from "../subtitle-logic";

export type EditableRow = ReturnType<typeof toEditableSegment>;

/**
 * target 与 layout 都必须是**后端枚举的字面量**，前端不许自造词。
 *   target："" / "auto" 由源语言决定（service.subtitle_translate 的默认值就是 auto）；
 *   layout：video_workbench/config.py 的 BILINGUAL_MODES，只有这四个，
 *           早先这里写成 target_top / target_only 是自造词，后端一律按 VALIDATION 拒。
 */
export const TARGETS = [
  { value: "auto", labelKey: "subtitle.target.auto" },
  { value: "zh", labelKey: "subtitle.target.zh" },
  { value: "en", labelKey: "subtitle.target.en" },
  { value: "ja", labelKey: "subtitle.target.ja" },
] as const;

export const LAYOUTS = [
  { value: "original_top", labelKey: "subtitle.layout.originalTop" },
  { value: "translated_top", labelKey: "subtitle.layout.translatedTop" },
  { value: "original_only", labelKey: "subtitle.layout.originalOnly" },
  { value: "translated_only", labelKey: "subtitle.layout.translatedOnly" },
] as const;

/**
 * subtitle.translate 的 mode 只有两档（后端 subtitle_translate 的 mode 参数）：
 * standard 直译、reflect 先理解再翻。写死成字面量，别让界面自造第三档。
 */
export const TRANSLATE_MODES = [
  { value: "standard", labelKey: "subtitle.translate.mode.standard" },
  { value: "reflect", labelKey: "subtitle.translate.mode.reflect" },
] as const;

/** 任务终态：到这里就停止轮询。名字与后端 job 状态逐字对齐。 */
export const TERMINAL_JOB_STATUSES = new Set([
  "succeeded",
  "failed",
  "canceled",
  "cancelled",
  "interrupted",
  "skipped",
]);

export const AUTOSAVE_DELAY_MS = 700;

/**
 * 行级操作 → 历史面板标题。键必须写死成字面量：t() 的入参是 I18nKey 联合类型，
 * 拼字符串会让 tsc 认为它是任意 string 而报错。
 */
export const OP_HISTORY_LABELS: Record<string, I18nKey> = {
  update: "subtitle.history.insert",
  split: "subtitle.history.split",
  merge: "subtitle.history.merge",
  shift: "subtitle.history.shift",
  replace: "subtitle.history.replace",
  delete: "subtitle.history.delete",
  insert: "subtitle.history.insert",
};

export const QC_LEVEL_KEYS = {
  error: "subtitle.qc.level.error",
  warn: "subtitle.qc.level.warn",
  info: "subtitle.qc.level.info",
} as const;

/** 行投影：id 缺失时补一个稳定占位，其余字段一律交给纯逻辑层保留。 */
export function toRows(payload: unknown): EditableRow[] {
  return asRows(payload).map((row, index) => {
    const record = asRecord(row);
    const id = pickString(record, ["id"]);
    return toEditableSegment(id ? record : { ...record, id: "seg_" + String(index) });
  });
}

export function shouldFlushSubtitleScope(input: {
  closingProjectId: string;
  ownerProjectId: string;
  dirty: boolean;
}): boolean {
  return Boolean(input.closingProjectId) && input.dirty && input.ownerProjectId === input.closingProjectId;
}

export function shouldClearAutosaveDirty(input: {
  sentSeq: number;
  currentSeq: number;
  sentProjectId: string;
  currentProjectId: string;
}): boolean {
  return input.sentSeq === input.currentSeq && input.sentProjectId === input.currentProjectId;
}

export function isSameSubtitleProject(
  eventProjectId: unknown,
  currentProjectId: string,
): boolean {
  return (
    typeof eventProjectId === "string" &&
    eventProjectId.length > 0 &&
    Boolean(currentProjectId) &&
    eventProjectId === currentProjectId
  );
}
