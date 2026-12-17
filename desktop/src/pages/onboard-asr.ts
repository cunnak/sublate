/**
 * onboard-asr.ts —— 首启向导「语音模型」那一步的纯逻辑（Phase 4B）。
 * ---------------------------------------------------------------------------
 * 后端 `app.onboard` 顶层新增 `recommended_asr`（按界面语言分流）：
 *   zh-CN → qwen3-asr / qwen3-asr-1.7b，alternatives [qwen3-asr-0.6b, large-v3-turbo]，cpu_slow_warning=true
 *   en-US → parakeet / parakeet-tdt-0.6b-v3，alternatives [large-v3-turbo]，cpu_slow_warning=false
 *
 * **i18n 红线**：后端 `recommended_asr.reason` 与 `note` 是中文原文。这里**刻意不把
 * 它们放进计划对象** —— 不是「忘了用」，是结构上不给界面渲染它们的机会。
 * 向导那几行文案一律由 `onboardReasonKey(engine)` 派发到字典键；后端多返回多少
 * 中文都不会漏到英文界面。
 */

export type JsonRecord = Record<string, unknown>;

function readString(raw: JsonRecord, key: string): string {
  const value = raw[key];
  return typeof value === "string" ? value.trim() : "";
}

function readStringList(raw: JsonRecord, key: string): string[] {
  const value = raw[key];
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) out.push(item.trim());
  }
  return out;
}

/** 后端推荐的那一档（**不含** reason / note，原因见文件头）。 */
export interface RecommendedAsr {
  engine: string;
  model: string;
  label: string;
  alternatives: string[];
  cpuSlowWarning: boolean;
  hasNvidia: boolean;
}

export function parseRecommendedAsr(raw: unknown): RecommendedAsr | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as JsonRecord;
  const model = readString(record, "model");
  if (!model) return null;
  return {
    engine: readString(record, "engine").toLowerCase(),
    model,
    label: readString(record, "label"),
    alternatives: readStringList(record, "alternatives"),
    cpuSlowWarning: record.cpu_slow_warning === true,
    hasNvidia: record.has_nvidia === true,
  };
}

export interface OnboardAsrPlan {
  engine: string;
  /** 主推模型名。一定是 `availableNames` 里存在的那个。 */
  primary: string;
  /** 同屏可选的备选（已按可用清单过滤、去重，且不含 primary）。 */
  alternatives: string[];
  cpuSlowWarning: boolean;
  hasNvidia: boolean;
  /**
   * 后端推荐的那个模型不在本地清单里（版本错位 / 清单被裁过）。
   * 界面据此换一句「未找到推荐项，已改为 X」而不是假装一切正常。
   */
  fallback: boolean;
}

/**
 * 把后端推荐落成「主推 + 同屏备选」。
 *
 * `availableNames` 是 `transcribe.models` 里真实存在的模型名 —— 推荐名单必须和它对账：
 * 后端推一个清单里没有的名字（升级错位）时，界面不能把它渲染成一个点不动的死按钮。
 * 此时退到候选里第一个真实存在的；一个都没有才退到清单首项，并把 `fallback` 置真。
 *
 * 返回 null 只在「既没有推荐、清单也是空的」时发生 —— 那种情况下向导那一步本来就无话可说。
 */
export function deriveOnboardAsrPlan(
  raw: unknown,
  availableNames: readonly string[],
): OnboardAsrPlan | null {
  const available: string[] = [];
  for (const name of availableNames) {
    if (typeof name === "string" && name.trim() && !available.includes(name.trim())) {
      available.push(name.trim());
    }
  }
  const recommended = parseRecommendedAsr(raw);
  if (!recommended && !available.length) return null;

  const wanted: string[] = [];
  if (recommended) {
    wanted.push(recommended.model, ...recommended.alternatives);
  }
  const present = wanted.filter((name) => available.includes(name));
  const deduped: string[] = [];
  for (const name of present) if (!deduped.includes(name)) deduped.push(name);

  let primary = "";
  let fallback = false;
  if (recommended && available.includes(recommended.model)) {
    primary = recommended.model;
  } else if (deduped.length) {
    primary = deduped[0];
    fallback = true;
  } else if (available.length) {
    primary = available[0];
    fallback = true;
  } else {
    /** 清单是空的却拿到了推荐：留一个空 primary，界面自己处理「没有可选模型」。 */
    primary = recommended ? recommended.model : "";
    fallback = true;
  }

  const alternatives = deduped.filter((name) => name !== primary);
  return {
    engine: recommended?.engine ?? "",
    primary,
    alternatives,
    cpuSlowWarning: recommended?.cpuSlowWarning === true,
    hasNvidia: recommended?.hasNvidia === true,
    fallback,
  };
}

/**
 * 向导里模型清单的**投影顺序**：严格按 `plan.primary → plan.alternatives`。
 *
 * 为什么不能直接 `rows.filter((row) => wanted.includes(row.name))`：
 * 后端 `SPECS` 的顺序是 Whisper 在前、Parakeet 在中、Qwen3 在后，`filter` 会保留
 * 那个顺序 —— zh-CN 向导于是把 `large-v3-turbo` 排到第一位并给它主按钮，
 * 而后端真正推荐的是 `qwen3-asr-1.7b`；en-US 同理会把 Parakeet 压到第二。
 * 「推荐」这件事在界面上必须和后端推荐的是同一个模型，否则整屏文案都在说谎。
 *
 * 一个都对不上时返回全部（后端清单被裁过），不渲染一个空向导。
 */
export function projectOnboardRows<T extends { name: string }>(
  rows: readonly T[],
  plan: OnboardAsrPlan | null,
): T[] {
  if (!plan) return [...rows];
  const wanted = [plan.primary, ...plan.alternatives].filter((name) => Boolean(name));
  const byName = new Map<string, T>();
  for (const row of rows) if (!byName.has(row.name)) byName.set(row.name, row);
  const picked: T[] = [];
  for (const name of wanted) {
    const row = byName.get(name);
    if (row && !picked.includes(row)) picked.push(row);
  }
  return picked.length ? picked : [...rows];
}

/**
 * 推荐理由走哪条字典键。
 * 引擎名 → `onboard.asr.reason.<engine>`；认不出的引擎走 `onboard.asr.reason.generic`，
 * **绝不回落成后端那句中文**。
 */
export function onboardReasonKey(engine: string): string {
  const name = (engine || "").trim().toLowerCase();
  const known = ["qwen3-asr", "parakeet", "faster-whisper", "auto"];
  return known.includes(name) ? `onboard.asr.reason.${name}` : "onboard.asr.reason.generic";
}

/** 引擎名的字典键（设置页 / 向导 / 模型管理三处共用同一份）。 */
export function asrEngineLabelKey(engine: string): string {
  const name = (engine || "").trim().toLowerCase();
  const known = ["qwen3-asr", "parakeet", "faster-whisper", "auto"];
  return known.includes(name) ? `asr.engine.${name}` : "asr.engine.unknown";
}
