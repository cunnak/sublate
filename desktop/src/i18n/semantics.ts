/**
 * semantics.ts —— S2 语义码消费层（S3-C1）。
 * ---------------------------------------------------------------------------
 * 后端在 S2 给向导步骤、任务阶段、总结角色、素材类型补了 *_code / *_params。
 * 这里只做「有码走字典、没码回退后端原文」这一件事，五个纯函数，不发 RPC、
 * 不碰 React 状态。
 *
 * 两条硬约束（写给下一个改这里的人）：
 *   1. 认不出码时**回退后端原文**，不许把字面量 `{xxx}` 吐给用户；
 *   2. 任何一条分支都不许返回空串 —— 字典命中但模板没填满时，先剥占位符，
 *      剥完是空的就当没命中，退回原文。
 */
import { hasI18nKey, t, type I18nVars } from "./index";
import { zhCN } from "./zh-CN";
import { localizeModuleLabelText } from "./catalog-labels";
import { resolveRpcError } from "./error-message";
import { isKnownJobKind, jobKindKey } from "../panels/jobs/job-labels";

export type JsonPrimitive = string | number | boolean | null;

/** 后端 `app.onboard` 的单步载荷（只声明本层会读的字段）。 */
export interface OnboardStep {
  id?: string | null;
  title?: string | null;
  title_code?: string | null;
  title_params?: Record<string, JsonPrimitive> | null;
  detail?: string | null;
  detail_code?: string | null;
  detail_params?: Record<string, JsonPrimitive> | null;
  hint?: string | null;
  hint_code?: string | null;
  hint_params?: Record<string, JsonPrimitive> | null;
}

/** 模板里没被填上的占位符；渲染完必须清掉，不能让用户读到 `{name}`。 */
const UNFILLED = /\{(\w+)\}/g;

function toVars(raw?: Record<string, JsonPrimitive> | null): I18nVars | undefined {
  if (!raw) return undefined;
  const out: I18nVars = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) continue;
    out[key] = typeof value === "boolean" ? String(value) : value;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 查字典并清掉没填上的占位符；空串一律当成「没命中」，返回 null。 */
function render(code: string | null | undefined, vars?: I18nVars): string | null {
  if (typeof code !== "string" || !code || !hasI18nKey(code)) return null;
  const filled = t(code, vars).replace(UNFILLED, "").replace(/\s{2,}/g, " ").trim();
  return filled || null;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 字节数 → 人类可读体积（>= 1 GiB 用一位小数的 GB，否则整 MB）。 */
function humanSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + " GB";
  return Math.max(1, Math.round(bytes / 1024 ** 2)) + " MB";
}

/** 角色 key → 字典里的显示名；没有这个词条就原样把 key 交出去。 */
function roleName(key: string): string {
  return render(`summary.role.${key}.name`) ?? key;
}

/**
 * 向导单步的标题 / 详情 / 提示。
 *
 * detail 有两处「同码不同参」的变体：
 *   · `onboard.step.model.detail.missing` + detail_params.size → 带体积的那条；
 *   · `onboard.step.bili.detail.logged_in` + detail_params.who → 带用户名的那条。
 */
export function localizeOnboardStep(step: OnboardStep): { title: string; detail: string; hint: string } {
  const params = step.detail_params ?? null;
  let detailCode = step.detail_code ?? null;
  let detailVars = toVars(params);

  if (detailCode === "onboard.step.model.detail.missing" && isFiniteNumber(params?.size) && params.size > 0) {
    detailCode = "onboard.step.model.detail.missing_with_size";
    detailVars = { ...(detailVars ?? {}), size: humanSize(params.size) };
  } else if (detailCode === "onboard.step.bili.detail.logged_in" && asText(params?.who).trim()) {
    detailCode = "onboard.step.bili.detail.logged_in_who";
    detailVars = { ...(detailVars ?? {}), who: asText(params?.who).trim() };
  }

  return {
    title: render(step.title_code, toVars(step.title_params)) ?? asText(step.title),
    detail: render(detailCode, detailVars) ?? asText(step.detail),
    hint: render(step.hint_code, toVars(step.hint_params)) ?? asText(step.hint),
  };
}

/**
 * 任务阶段文案。码认不出来就原样返回后端 stage（空 stage 返回空串）。
 *
 * 三个自带占位符的码（segment / step / canceled）不再重复拼数字；
 * 其余的码按 done/total、percent、detail 追加，跟后端 `_stage_code` 的拆解一一对应。
 */
const RAW_STAGE_CODE_MAP: Record<string, string> = {
  done: "job.stage.done",
  completed: "job.stage.done",
  succeeded: "job.stage.done",
  queued: "job.stage.queued",
  summarize: "job.stage.generate",
  summary: "job.stage.generate",
  summarizing: "job.stage.generate",
  overview: "job.stage.overview",
  critique: "job.stage.critique",
  revise: "job.stage.revise",
  asr: "job.stage.transcribing",
  transcribe: "job.stage.transcribing",
  transcribing: "job.stage.transcribing",
  export: "job.stage.exporting",
  exporting: "job.stage.exporting",
  render: "job.stage.exporting",
  rendering: "job.stage.exporting",
  no_word_timestamps: "job.stage.no_word_timestamps",
  waiting_merge: "job.stage.waiting_merge",
  waiting_review: "job.stage.waiting_review",
};
let stageCodeByZhCache: Map<string, string> | null = null;
function stageCodeByZh(): Map<string, string> {
  if (stageCodeByZhCache) return stageCodeByZhCache;
  const map = new Map<string, string>();
  for (const key of Object.keys(zhCN)) {
    if (!key.startsWith("job.stage.") && !key.startsWith("jobs.status.")) continue;
    const value = (zhCN as Record<string, string>)[key];
    if (value && !value.includes("{") && !map.has(value)) map.set(value, key);
  }
  stageCodeByZhCache = map;
  return map;
}

function toPrimitiveVars(raw: unknown): Record<string, JsonPrimitive> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, JsonPrimitive> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
  }
  return out;
}

export function localizeJobStage(
  stage?: string | null,
  stageCode?: string | null,
  stageParams?: Record<string, JsonPrimitive> | null,
): string {
  const fallback = typeof stage === "string" ? stage : "";
  const explicitCode = typeof stageCode === "string" ? stageCode : "";
  const trimmed = fallback.trim();
  const rawKey = trimmed.toLowerCase();
  const rawMapped = !explicitCode && rawKey && RAW_STAGE_CODE_MAP[rawKey] ? RAW_STAGE_CODE_MAP[rawKey] : "";
  const kindMapped = !explicitCode && !rawMapped && trimmed && isKnownJobKind(trimmed) ? jobKindKey(trimmed) : "";
  const code =
    explicitCode || (fallback ? stageCodeByZh().get(fallback) ?? "" : "") || rawMapped || kindMapped;
  const paramsForRender = { ...(stageParams ?? {}) };
  if (code === "job.stage.step" && typeof paramsForRender.label === "string") {
    paramsForRender.label = localizeModuleLabelText(paramsForRender.label);
  }
  const base = render(code, toVars(paramsForRender));
  if (!base) return fallback;

  const params = paramsForRender;
  let text = base;
  if (code !== "job.stage.canceled" && isFiniteNumber(params.done) && isFiniteNumber(params.total)) {
    text += ` ${params.done}/${params.total}`;
  }
  if (code !== "job.stage.segment" && code !== "job.stage.step" && isFiniteNumber(params.percent)) {
    text += ` ${params.percent}%`;
  }
  const detail = asText(params.detail).trim();
  if (detail) text += ` · ${detail}`;
  return text;
}

/** 总结角色的一行：名称 / 标语 / 备注，全部优先走 summary.role.<key>.*。 */
export function localizeSummaryRole(role: {
  key?: string;
  name?: string;
  tagline?: string;
  note?: string;
}): { name: string; tagline: string; note: string } {
  const key = asText(role.key);
  return {
    name: (key ? render(`summary.role.${key}.name`) : null) ?? asText(role.name),
    tagline: (key ? render(`summary.role.${key}.tagline`) : null) ?? asText(role.tagline),
    note: (key ? render(`summary.role.${key}.note`) : null) ?? asText(role.note),
  };
}

/**
 * 配置里的角色被退役 / 写错时的回落提示。
 *
 * params 里的 configured / fallback 是**角色 key**，渲染前各自本地化成显示名，
 * 免得英文界面下出现一句「xueshu 已停用，已回落到 standard」。
 */
export function localizeConfiguredRoleHint(
  code?: string | null,
  params?: Record<string, JsonPrimitive> | null,
  fallback?: string,
): string {
  const source = params ?? {};
  const vars: I18nVars = {};
  const configured = asText(source.configured);
  const fallbackRole = asText(source.fallback);
  if (configured) vars.configured = roleName(configured);
  if (fallbackRole) vars.fallback = roleName(fallbackRole);
  return render(code, Object.keys(vars).length ? vars : undefined) ?? (fallback ?? "");
}

/** 素材文件类型 → 界面文案；未知一律走 asset.kind.unknown。 */
export function localizeAssetKind(kind: string): string {
  const key = String(kind ?? "").trim();
  return (key ? render(`asset.kind.${key}`) : null) ?? t("asset.kind.unknown");
}

/**
 * 语音模型一行的显示名 / 备注。
 *
 * 列表由后端 infra/models.py 下发，label 与 note 是**后端中文原文**——直接显示会在
 * 英文界面里漏中文。这里按 `asr.model.<name>.label` / `.note` 查字典，查不到才回退
 * 后端原文（后端将来加新模型时不会把界面弄空）。
 */
export function localizeAsrModel(row: { name: string; label?: string; note?: string }): {
  label: string;
  note: string;
} {
  const name = asText(row.name).trim();
  return {
    label: (name ? render(`asr.model.${name}.label`) : null) ?? asText(row.label),
    note: (name ? render(`asr.model.${name}.note`) : null) ?? asText(row.note),
  };
}

/**
 * 识别语言一行的显示名。
 *
 * 后端 `infra/languages.py` 的 `NAMES` 只有中文，英文界面直接显示会漏中文。
 * 查 `asr.language.<code>` 字典，查不到才回退后端原文（后端将来加语种不会把界面弄空）。
 */
export function localizeAsrLanguage(code: string, label?: string): string {
  const name = asText(code).trim();
  if (!name) return "";
  return render(`asr.language.${name}`) || asText(label).trim() || name;
}

/**
 * 服务商卡片标题。
 *
 * 后端内置的那张默认卡 name 是中文原文；这里按「中文原名」或「id 为 default 且没给
 * name」两种形状换成字典词条，用户自己建的名字原样显示。
 * 判中文原名时读 zhCN 里的词条而不是在代码里裸写中文——裸中文会被零裸中文闸记进去。
 */
export function localizeProviderName(id: string, name?: string): string {
  const raw = asText(name).trim();
  const providerId = asText(id).trim();
  if (raw === zhCN["llm.toolkit.defaultProviderName"] || (!raw && providerId === "default")) {
    return t("llm.toolkit.defaultProviderName");
  }
  return raw || providerId;
}

/**
 * 总结页自动弹幕状态提示。
 *
 * 后端 `_danmaku_status` 下发的 `note` 是中文原文，英文界面直接显示会漏中文。
 * 按结构化字段 `source`（cache / local_xml / bilibili / none）、`count` 与 `enabled`
 * 查字典渲染；未知 source 时回退后端原文或默认兜底文案。
 */
export function localizeDanmakuNote(status: {
  source?: unknown;
  count?: unknown;
  enabled?: unknown;
  note?: unknown;
}): string {
  const source = asText(status.source).trim();
  const count = isFiniteNumber(status.count) ? Math.max(0, Math.trunc(status.count)) : 0;
  const base = source ? render(`summary.danmaku.source.${source}`, { count }) : null;
  if (base) {
    const hasEnabled = Object.prototype.hasOwnProperty.call(status, "enabled") && status.enabled !== undefined;
    if (hasEnabled && !status.enabled) {
      return render("summary.danmaku.disabledPrefix", { detail: base }) ?? base;
    }
    return base;
  }
  const fallback = asText(status.note).trim();
  return fallback || t("summary.danmaku.statusFallback");
}

/**
 * 素材库阶段名（#4：`new` / `subtitle` 全阶段汉化）。
 *
 * 后端 `core/stages.py` 的 `STAGE_LABELS` 与 `library.list` 的 facets 标签都是
 * **中文原文**，英文界面直接显示会漏中文。这里按 key 查 `library.stage.<key>`，
 * 查不到才回退后端原文（后端将来加阶段时界面不会空，只是短暂漏中文）。
 *
 * 空 key 走 `library.stage.unknown`，与后端 `_MISSING_LABEL` 的语义对齐。
 */
export function localizeStageLabel(key?: unknown, fallback?: unknown): string {
  const name = asText(key).trim();
  if (!name) return t("library.stage.unknown");
  return render(`library.stage.${name}`) ?? (asText(fallback).trim() || name);
}

/**
 * 素材库阶段计数 chips 的一行（facet）。
 *
 * 后端 facets 是 `{ key, label, count }`，label 为中文原文；这里只把 label 换成
 * 字典词条，key 与 count 原样透出，便于前端按 key 派发筛选。
 */
export function localizeStageFacet(facet: {
  key?: unknown;
  label?: unknown;
  count?: unknown;
}): { key: string; label: string; count: number } {
  const key = asText(facet.key).trim();
  const count = isFiniteNumber(facet.count) ? Math.max(0, Math.trunc(facet.count)) : 0;
  return { key, label: localizeStageLabel(key, facet.label), count };
}

/** 任务失败原因本地化：msg_code -> err.<code> -> 后端原文。 */
export function localizeJobErrorFromRow(row: object, fallback = ""): string {
  const r = row as Record<string, unknown>;
  const inner = r.error && typeof r.error === "object" ? (r.error as Record<string, unknown>) : {};
  const pick = (...vals: unknown[]): string => {
    for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim();
    return "";
  };
  return localizeJobError({
    code: pick(r.error_code, r.code, inner.code),
    message: pick(r.error_message, r.message, inner.message),
    msgCode: pick(r.msg_code, inner.msg_code),
    msgParams: toPrimitiveVars(r.msg_params ?? inner.msg_params),
  }) || fallback;
}

export function localizeJobError(input: { code?: string; message?: string; msgCode?: string; msgParams?: Record<string, JsonPrimitive> | null }): string {
  const code = String(input.code ?? "").trim();
  const message = String(input.message ?? "").trim();
  const msgCode = String(input.msgCode ?? "").trim();
  if (!code && !message && !msgCode) return "";
  return resolveRpcError({
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
    ...(msgCode ? { msg_code: msgCode } : {}),
    ...(input.msgParams ? { msg_params: input.msgParams } : {}),
  });
}

export function localizeJobStageFromRow(row: object): string {
  const r = row as Record<string, unknown>;
  return localizeJobStage(
    typeof r.stage === "string" ? r.stage : "",
    typeof r.stage_code === "string" ? r.stage_code : "",
    toPrimitiveVars(r.stage_params),
  );
}
