import { hasI18nKey, t, type I18nKey } from "./index";
import { zhCN } from "./zh-CN";

/** Built-in task mode id -> dictionary key. Custom modes never use these reserved ids. */
export const BUILTIN_TASK_MODE_KEYS: Readonly<Record<string, I18nKey>> = {
  download_only: "task.mode.download_only",
  transcribe_summary: "task.mode.transcribe_summary",
  refine_sub_summary: "task.mode.refine_sub_summary",
  summary_clips: "task.mode.summary_clips",
  merge_full: "task.mode.merge_full",
  longform_to_nle: "task.mode.longform_to_nle",
  bilingual_hardsub: "task.mode.bilingual_hardsub",
  knowledge_obsidian: "task.mode.knowledge_obsidian",
};

/** `clip.export` `output_mode` value -> dictionary key. */
export const CLIP_OUTPUT_MODE_KEYS: Readonly<Record<string, I18nKey>> = {
  whole_chapters: "capture.exportPreset.outputMode.whole_chapters",
};

/** Built-in subtitle style id -> dictionary key. */
export const BUILTIN_STYLE_KEY_BY_ID: Readonly<Record<string, string>> = {
  default: "style.builtin.name.default",
  "rounded-default": "style.builtin.name.rounded-default",
  "clip-clean-16x9": "style.builtin.name.clip-clean-16x9",
  "clip-clean-9x16": "style.builtin.name.clip-clean-9x16",
  "clip-punch-16x9": "style.builtin.name.clip-punch-16x9",
  "clip-punch-9x16": "style.builtin.name.clip-punch-9x16",
  "clip-card-16x9": "style.builtin.name.clip-card-16x9",
  "clip-card-9x16": "style.builtin.name.clip-card-9x16",
  "clip-minimal-16x9": "style.builtin.name.clip-minimal-16x9",
  "clip-minimal-9x16": "style.builtin.name.clip-minimal-9x16",
};

/** Dictionary key for a built-in style id (used by ParamOption.labelKey). */
export function builtinStyleLabelKey(id: string): string | null {
  return BUILTIN_STYLE_KEY_BY_ID[id] ?? null;
}

function isBuiltinFlagOk(builtin: unknown): boolean {
  return builtin !== false;
}

/** Localize a built-in task mode name; custom modes pass through verbatim. */
export function localizeTaskModeName(
  mode: { id?: unknown; name?: unknown; builtin?: unknown } | string | null | undefined,
  fallbackName?: string,
): string {
  const id = typeof mode === "string" ? mode : String(mode?.id ?? "");
  const fallback = typeof mode === "string" ? String(fallbackName ?? "") : String(mode?.name ?? fallbackName ?? "");
  const key = BUILTIN_TASK_MODE_KEYS[id];
  if (key && (typeof mode === "string" || (mode != null && isBuiltinFlagOk(mode.builtin)))) return t(key);
  return fallback;
}

/** Reverse-localize a backend Chinese mode name (used by pipeline summaries). */
export function localizeTaskModeNameText(name: string): string {
  const raw = String(name ?? "");
  if (!raw) return raw;
  for (const [id, key] of Object.entries(BUILTIN_TASK_MODE_KEYS)) {
    void id;
    if (zhCN[key] === raw) return t(key);
  }
  return raw;
}

/** Localize a built-in subtitle style name; user styles pass through verbatim. */
export function localizeBuiltinStyleById(id: string, fallbackLabel: string): string {
  const key = BUILTIN_STYLE_KEY_BY_ID[id];
  if (key && hasI18nKey(key)) return t(key);
  return fallbackLabel;
}

export function localizeBuiltinStyleName(
  style: { id?: unknown; name?: unknown; builtin?: unknown } | null | undefined,
  fallbackName?: string,
): string {
  const id = String(style?.id ?? "");
  const fallback = String(style?.name ?? fallbackName ?? "");
  if (!isBuiltinFlagOk(style?.builtin)) return fallback;
  return localizeBuiltinStyleById(id, fallback);
}

/** Localize a built-in pipeline module display label by module id. */
export function localizeModuleLabel(moduleId: string, fallbackLabel?: string): string {
  const id = String(moduleId ?? "").trim();
  const key = id ? "task.module." + id : "";
  if (key && hasI18nKey(key)) return t(key);
  const raw = String(fallbackLabel ?? "");
  return raw || id;
}

/** Localize a `clip.export` `output_mode` option value (`whole_chapters`, etc.). */
export function localizeClipOutputMode(value: string, fallbackLabel?: string): string {
  const id = String(value ?? "").trim();
  const key = CLIP_OUTPUT_MODE_KEYS[id];
  if (key && hasI18nKey(key)) return t(key);
  const raw = String(fallbackLabel ?? "");
  return raw || id;
}

/** Reverse-localize a backend Chinese module label via dictionary values. */
export function localizeModuleLabelText(label: string): string {
  const raw = String(label ?? "");
  if (!raw) return raw;
  for (const key of Object.keys(zhCN) as I18nKey[]) {
    if (!key.startsWith("task.module.")) continue;
    if (zhCN[key] === raw && hasI18nKey(key)) return t(key);
  }
  return raw;
}
