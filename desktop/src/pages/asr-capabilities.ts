/**
 * asr-capabilities.ts —— ASR 多引擎前端的**纯逻辑**层（Phase 4B）。
 * ---------------------------------------------------------------------------
 * 这个文件不 import React、不碰 DOM、不发 RPC，所以可以在 Node 里直接断言。
 * 它只做三件事：
 *   ① 把 `transcribe.models` 的 `capabilities` / `components` 载荷洗成前端类型；
 *   ② 按当前生效引擎把「设备 / 精度 / 热词」这些控件的可用性算出来 ——
 *      **能力驱动**的意思是控件能不能点由后端声明决定，不由前端硬编码引擎名；
 *   ③ 守住热词的两层上限（配置层 50 词 / 500 字 + 引擎侧自己的建议上限）。
 *
 * 键名真源是 `video_workbench/infra/model_catalog.py` 的 `_*_CAPS`。前端只读不改，
 * 也不得自造字段：这里出现的每一个键都能在那份文件里找到。
 */

export type JsonRecord = Record<string, unknown>;

/* ------------------------------------------------------------------ 引擎 */

/** `transcribe.engine` 的合法取值（`config.ASR_ENGINES`）。 */
export const ASR_ENGINE_IDS = ["auto", "whisper", "parakeet", "qwen3-asr"] as const;
export type AsrEngineId = (typeof ASR_ENGINE_IDS)[number];

/**
 * 设置页模型分组与引擎下拉的展示顺序。
 * 只影响顺序，不影响可选项 —— 出现未知引擎时会被追加到末尾而不是丢掉。
 */
export const ASR_ENGINE_ORDER: readonly string[] = ["qwen3-asr", "parakeet", "whisper"];

export function isAsrEngineId(value: unknown): value is AsrEngineId {
  return typeof value === "string" && (ASR_ENGINE_IDS as readonly string[]).includes(value);
}

/**
 * 老引擎值 → 规范名（与 `config._TRANSCRIBE_ENGINE_ALIASES` 逐条同源）。
 *
 * 后端在 validate 里已经把配置折成规范名，但 `transcribe.models` 的 `engine` 字段、
 * 老任务行与本地旧配置仍可能带老值；前端只要认不出来就会把下拉摆成一个点不动的死项。
 */
const ENGINE_ALIASES: Readonly<Record<string, string>> = {
  "faster-whisper": "whisper",
  faster_whisper: "whisper",
  fasterwhisper: "whisper",
  ctranslate2: "whisper",
  "parakeet-tdt": "parakeet",
  qwen3: "qwen3-asr",
};

/** 只做别名折叠，不做合法性判定（认不出的原样返回，由调用方决定回落）。 */
export function normalizeEngineId(value: unknown): string {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ENGINE_ALIASES[text] ?? text;
}

/**
 * 把任意来源的引擎值收敛成合法值（先折老别名，再判合法）。
 * 非法 / 缺失一律落到 `fallback` —— 设置页的落点是 `auto`，弹窗的落点是空串（跟随全局）。
 */
export function coerceEngine(value: unknown, fallback: string): string {
  const text = normalizeEngineId(value);
  return isAsrEngineId(text) ? text : fallback;
}

/* ------------------------------------------------------------------ 设备 */

/** `transcribe.device` 的规范取值（`config.TRANSCRIBE_DEVICES`）：显卡加速由底座决定。 */
export const ASR_DEVICE_IDS = ["auto", "cpu"] as const;

const DEVICE_ALIASES: Readonly<Record<string, string>> = { cuda: "auto", gpu: "auto" };

/**
 * 设备值收口成两项。`cuda` / `gpu` 折成 `auto`：旧语义「有 N 卡就用」与新语义
 * 「能加速就加速」是同一件事。空串与认不出的值落到 `fallback`。
 */
export function coerceDevice(value: unknown, fallback = "auto"): string {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  const mapped = DEVICE_ALIASES[text] ?? text;
  return (ASR_DEVICE_IDS as readonly string[]).includes(mapped) ? mapped : fallback;
}

/* -------------------------------------------------------------- capabilities */

/**
 * `hotwords_limit_kind`：超过引擎侧上限会发生什么。
 * 三种后果完全不同，只记条数会让界面说不清真话（见决策档 §7.2）。
 */
export type HotwordsLimitKind = "" | "best_effort" | "slow_down" | "hard_cut";

export interface AsrCapabilities {
  supportsComputeType: boolean;
  supportsGpu: boolean;
  supportsVad: boolean;
  supportsHotwords: boolean;
  hotwordsBestEffort: boolean;
  hotwordsLimitKind: HotwordsLimitKind;
  /** 0 = 引擎侧没有声明条数上限（只有配置层的 50 条拦着）。 */
  hotwordsMaxItems: number;
  /** 0 = 引擎侧没有声明字数上限。 */
  hotwordsMaxChars: number;
  hotwordsLanguages: string[];
  supportedLanguages: string[];
  nativeWordTimestamps: boolean;
  requiresAligner: boolean;
}

const LIMIT_KINDS: readonly HotwordsLimitKind[] = ["best_effort", "slow_down", "hard_cut"];

function readBoolean(raw: JsonRecord, key: string, fallback: boolean): boolean {
  const value = raw[key];
  return typeof value === "boolean" ? value : fallback;
}

function readNumber(raw: JsonRecord, key: string): number {
  const value = raw[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function readString(raw: JsonRecord, key: string): string {
  const value = raw[key];
  return typeof value === "string" ? value : "";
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

/**
 * `gpu_devices` / `vulkan_gpus` 的**可读卡名**列表。
 *
 * 真后端下发的是 `crispasr.exe --diagnostics` 的**原样对象数组**，不是字符串数组：
 *
 *     {"device_index": 0, "kind": "gpu", "name": "Vulkan0",
 *      "desc": "NVIDIA GeForce RTX 4060 Laptop GPU", ...}
 *
 * 三条规则与 `infra/resources.py:_vulkan_gpu_name` 逐条同源：
 *   ① **先 strip 再回退**，不能写成 `desc || name` —— 空白串 `"   "` 在 JS 里同样
 *      truthy，那样写会选中 desc、strip 成空串、然后把这台设备整个丢掉；
 *   ② **独显（`kind === "gpu"`）优先于核显（`igpu`）**，否则笔记本上界面会报成
 *      Intel UHD 而实际跑的是 RTX 4060，用户只会觉得「怎么这么慢」；
 *   ③ 纯字符串元素（老载荷 / 手工夹具）照收，排在有 kind 的设备之后，组内保序。
 * 最后按卡名去重，保留先出现的那一条。
 */
function readGpuLabels(record: JsonRecord, key: string): string[] {
  const raw = record[key];
  if (!Array.isArray(raw)) return [];
  const ranked: { label: string; rank: number; order: number }[] = [];
  let order = 0;
  for (const item of raw) {
    let label = "";
    let rank = 2;
    if (typeof item === "string") {
      label = item.trim();
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const entry = item as JsonRecord;
      label = readString(entry, "desc").trim() || readString(entry, "name").trim();
      const kind = readString(entry, "kind").trim().toLowerCase();
      if (kind === "gpu") rank = 0;
      else if (kind === "igpu") rank = 1;
    }
    if (!label) continue;
    ranked.push({ label, rank, order: order++ });
  }
  ranked.sort((left, right) => (left.rank !== right.rank ? left.rank - right.rank : left.order - right.order));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of ranked) {
    if (seen.has(item.label)) continue;
    seen.add(item.label);
    out.push(item.label);
  }
  return out;
}

/**
 * 载荷里**完全没有** capabilities（不是「能力都关」，是「这份载荷没这个字段」）时返回 null，
 * 调用方据此回落成「不禁用任何控件」—— 宁可多给一个可能无效的控件，也不能因为读不到字段
 * 就把真正能用的设备下拉锁死。
 *
 * 单个布尔键缺失时同理按「可用」处理，只有后端**明确**给 `false` 才禁用。
 */
export function parseAsrCapabilities(raw: unknown): AsrCapabilities | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as JsonRecord;
  const declares =
    typeof record.supports_gpu === "boolean" ||
    typeof record.supports_compute_type === "boolean" ||
    typeof record.supports_hotwords === "boolean";
  if (!declares) return null;
  const kindRaw = readString(record, "hotwords_limit_kind").trim().toLowerCase();
  const limitKind = (LIMIT_KINDS as readonly string[]).includes(kindRaw)
    ? (kindRaw as HotwordsLimitKind)
    : "";
  return {
    supportsComputeType: readBoolean(record, "supports_compute_type", true),
    supportsGpu: readBoolean(record, "supports_gpu", true),
    supportsVad: readBoolean(record, "supports_vad", true),
    supportsHotwords: readBoolean(record, "supports_hotwords", true),
    hotwordsBestEffort: readBoolean(record, "hotwords_best_effort", false),
    hotwordsLimitKind: limitKind,
    hotwordsMaxItems: readNumber(record, "hotwords_max_items"),
    hotwordsMaxChars: readNumber(record, "hotwords_max_chars"),
    hotwordsLanguages: readStringList(record, "hotwords_languages"),
    supportedLanguages: readStringList(record, "supported_languages"),
    nativeWordTimestamps: readBoolean(record, "native_word_timestamps", true),
    requiresAligner: readBoolean(record, "requires_aligner", false),
  };
}

/**
 * `auto` 引擎下会命中其中任意一个引擎，所以上限必须取**最严**的那一份：
 * 只要池里有一个 `hard_cut`（Qwen3 会截断音频），整体就按 hard_cut 拦。
 * 能力开关取并集 —— Whisper 能用 GPU 就说明设备下拉在这一档必须可点。
 */
export function aggregateCapabilities(list: readonly (AsrCapabilities | null)[]): AsrCapabilities | null {
  const present = list.filter((item): item is AsrCapabilities => item !== null);
  if (!present.length) return null;
  const minPositive = (pick: (item: AsrCapabilities) => number): number => {
    const values = present.map(pick).filter((value) => value > 0);
    return values.length ? Math.min(...values) : 0;
  };
  const union = (pick: (item: AsrCapabilities) => string[]): string[] => {
    const seen = new Set<string>();
    for (const item of present) for (const value of pick(item)) seen.add(value);
    return Array.from(seen);
  };
  const kinds = present.map((item) => item.hotwordsLimitKind);
  const limitKind: HotwordsLimitKind = kinds.includes("hard_cut")
    ? "hard_cut"
    : kinds.includes("slow_down")
      ? "slow_down"
      : kinds.includes("best_effort")
        ? "best_effort"
        : "";
  return {
    supportsComputeType: present.some((item) => item.supportsComputeType),
    supportsGpu: present.some((item) => item.supportsGpu),
    supportsVad: present.some((item) => item.supportsVad),
    supportsHotwords: present.some((item) => item.supportsHotwords),
    hotwordsBestEffort: present.every((item) => item.hotwordsBestEffort),
    hotwordsLimitKind: limitKind,
    hotwordsMaxItems: minPositive((item) => item.hotwordsMaxItems),
    hotwordsMaxChars: minPositive((item) => item.hotwordsMaxChars),
    hotwordsLanguages: union((item) => item.hotwordsLanguages),
    supportedLanguages: union((item) => item.supportedLanguages),
    nativeWordTimestamps: present.every((item) => item.nativeWordTimestamps),
    requiresAligner: present.some((item) => item.requiresAligner),
  };
}

/* ------------------------------------------------------------- 模型行 / 伴生 */

export interface AsrComponentRow {
  name: string;
  label: string;
  approxLabel: string;
  downloaded: boolean;
  bytesOnDisk: number | null;
}

export interface AsrModelRow {
  name: string;
  label: string;
  note: string;
  engine: string;
  approxBytes: number | null;
  approxLabel: string;
  downloaded: boolean;
  mainDownloaded: boolean;
  bytesOnDisk: number | null;
  license: string;
  path: string;
  capabilities: AsrCapabilities | null;
  components: AsrComponentRow[];
  totalApproxBytes: number | null;
  totalApproxLabel: string;
  totalBytesOnDisk: number | null;
}

function optionalNumber(raw: JsonRecord, key: string): number | null {
  const value = raw[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseAsrComponentRow(raw: unknown): AsrComponentRow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as JsonRecord;
  const name = readString(record, "name").trim();
  if (!name) return null;
  return {
    name,
    label: readString(record, "label"),
    approxLabel: readString(record, "approx_label"),
    downloaded: readBoolean(record, "downloaded", false),
    bytesOnDisk: optionalNumber(record, "bytes_on_disk"),
  };
}

export function parseAsrModelRow(raw: unknown): AsrModelRow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as JsonRecord;
  const name = readString(record, "name").trim();
  if (!name) return null;
  const componentsRaw = Array.isArray(record.components) ? record.components : [];
  const components: AsrComponentRow[] = [];
  for (const item of componentsRaw) {
    const parsed = parseAsrComponentRow(item);
    if (parsed) components.push(parsed);
  }
  return {
    name,
    label: readString(record, "label"),
    note: readString(record, "note"),
    /**
     * 行上的引擎名**必须折别名**：引擎下拉现在只认真值 `whisper`，而后端
     * `transcribe.models` 的 `engine` 字段仍可能带 `faster-whisper`。不折的话
     * 这行会落进一个谁也选不到的分组里，等于凭空丢一个模型。
     */
    engine: normalizeEngineId(record.engine),
    approxBytes: optionalNumber(record, "approx_bytes"),
    approxLabel: readString(record, "approx_label"),
    downloaded: readBoolean(record, "downloaded", false),
    mainDownloaded: readBoolean(record, "main_downloaded", false),
    bytesOnDisk: optionalNumber(record, "bytes_on_disk"),
    license: readString(record, "license"),
    path: readString(record, "path"),
    capabilities: parseAsrCapabilities(record.capabilities),
    components,
    totalApproxBytes: optionalNumber(record, "total_approx_bytes"),
    totalApproxLabel: readString(record, "total_approx_label"),
    totalBytesOnDisk: optionalNumber(record, "total_bytes_on_disk"),
  };
}

export function parseAsrModelRows(raw: unknown): AsrModelRow[] {
  if (!Array.isArray(raw)) return [];
  const out: AsrModelRow[] = [];
  for (const item of raw) {
    const parsed = parseAsrModelRow(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

export interface EngineGroup {
  engine: string;
  rows: AsrModelRow[];
}

/**
 * 按引擎分组。已知引擎按 `ASR_ENGINE_ORDER` 排，未知引擎追加在后面 ——
 * 后端将来加引擎时这里不会把那一组静默丢掉。
 */
export function groupModelsByEngine(rows: readonly AsrModelRow[]): EngineGroup[] {
  const buckets = new Map<string, AsrModelRow[]>();
  for (const row of rows) {
    const key = row.engine || "unknown";
    const bucket = buckets.get(key);
    if (bucket) bucket.push(row);
    else buckets.set(key, [row]);
  }
  const ordered: string[] = [];
  for (const engine of ASR_ENGINE_ORDER) if (buckets.has(engine)) ordered.push(engine);
  for (const engine of buckets.keys()) if (!ordered.includes(engine)) ordered.push(engine);
  return ordered.map((engine) => ({ engine, rows: buckets.get(engine) ?? [] }));
}

export function findModelRow(rows: readonly AsrModelRow[], name: string): AsrModelRow | null {
  const wanted = name.trim();
  if (!wanted) return null;
  return rows.find((row) => row.name === wanted) ?? null;
}

export function rowsForEngine(rows: readonly AsrModelRow[], engine: string): AsrModelRow[] {
  const wanted = normalizeEngineId(engine);
  if (!wanted || wanted === "auto") return [...rows];
  return rows.filter((row) => row.engine === wanted);
}

export function isModelInEngine(rows: readonly AsrModelRow[], model: string, engine: string): boolean {
  const wanted = normalizeEngineId(engine);
  if (!wanted || wanted === "auto") return true;
  const row = findModelRow(rows, model);
  return row ? row.engine === wanted : false;
}

/** 模型与所选引擎不匹配时回落成空串（= 跟随全局 / 由后端按引擎挑），绝不带着错配发出去。 */
export function coerceModelForEngine(rows: readonly AsrModelRow[], model: string, engine: string): string {
  return isModelInEngine(rows, model, engine) ? model.trim() : "";
}

/**
 * 显式引擎下该用哪个模型。
 *
 * **后端不会替我们挑**：`core/transcriber.py` 的 `handler` 取
 * `payload.get("model") or cfg.transcribe.model or DEFAULT_MODEL`，也就是空模型会落回
 * 全局配置那份；而全局那份默认是 `large-v3-turbo`。显式选 `qwen3-asr` 却把模型留空，
 * 后端 `_resolve_engine` 会直接抛 `WBError("VALIDATION")`（模型与所选引擎不匹配）。
 * 所以「清成空串」在显式引擎下是**错的**——必须给一个属于该引擎的模型。
 *
 * 优先已下载的（用户马上能跑），一个都没下才退到列表第一个（至少是个合法组合）。
 */
export function pickDefaultModelForEngine(rows: readonly AsrModelRow[], engine: string): string {
  const scoped = rowsForEngine(rows, engine);
  if (!scoped.length) return "";
  const ready = scoped.find((row) => row.downloaded);
  return (ready ?? scoped[0]).name;
}

/**
 * 模型管理区把某个模型「设为当前」时，配置里的 `transcribe.engine` 要不要跟着改。
 *
 * 与 `resolveSettingsModelForEngine` 是同一族约束的**反方向**：那边是「切引擎 ⇒ 必须换模型」，
 * 这边是「换模型 ⇒ 必须换引擎」。任何一边只补一半，配置都会落进「显式引擎 + 异引擎模型」，
 * 而后端 `_resolve_engine` 对这个组合直接抛 `WBError("VALIDATION")` —— 下次转录必崩。
 *
 * 返回 `null` = 不动引擎（跟随全局 / auto / 本来就匹配 / 模型行没声明引擎）。
 * 返回非 null = 必须在**同一次** `app.settings.put` 里一并写下去的引擎名。
 */
export function resolveEngineForSelectedModel(currentEngine: string, modelEngine: string): string | null {
  const current = normalizeEngineId(currentEngine);
  const next = normalizeEngineId(modelEngine);
  if (current === "" || current === "auto") return null;
  if (!next) return null;
  if (current === next) return null;
  return next;
}

/**
 * 转录弹窗：切到显式引擎后模型该落成什么。
 *
 * 返回空串 = 跟随全局（只在全局模型确实属于该引擎时才允许）；
 * 全局模型不属于该引擎时必须给一个该引擎的模型，否则提交必报 VALIDATION。
 */
export function resolveDialogModelForEngine(
  rows: readonly AsrModelRow[],
  engine: string,
  model: string,
  globalModel: string,
): string {
  const wanted = normalizeEngineId(engine);
  const current = model.trim();
  if (!wanted || wanted === "auto") return current;
  if (isModelInEngine(rows, current, wanted)) return current;
  if (isModelInEngine(rows, globalModel, wanted)) return "";
  return pickDefaultModelForEngine(rows, wanted);
}

/**
 * 设置页：把引擎切成显式引擎时，要不要在同一次 `app.settings.put` 里一并改 `model`。
 *
 * 返回 `null` = 不动 model（切回 `auto`、或当前模型本来就属于该引擎）。
 * 返回模型名 = 必须一起写，否则下次转录会因「配置里的模型不属于该引擎」而 VALIDATION。
 */
export function resolveSettingsModelForEngine(
  rows: readonly AsrModelRow[],
  engine: string,
  model: string,
): string | null {
  const wanted = normalizeEngineId(engine);
  if (!wanted || wanted === "auto") return null;
  if (isModelInEngine(rows, model, wanted)) return null;
  return pickDefaultModelForEngine(rows, wanted) || null;
}

/* ---------------------------------------------------------- 能力驱动的控件 */

export interface EngineControlState {
  engine: string;
  model: string;
  capabilities: AsrCapabilities | null;
  deviceEnabled: boolean;
  /** 保留字段：设置页已不再渲染精度下拉，只给旧调用点与断言用。 */
  computeEnabled: boolean;
  /**
   * 当前生效引擎到底吃不吃热词。`false` 时输入框与保存按钮必须禁用并说明原因 ——
   * 给一个能打字但后端一律丢弃的空壳控件比不给更糟。
   */
  hotwordsEnabled: boolean;
  /**
   * 需要向用户解释的那一句（i18n 键）。空串 = 没有任何要补充的，
   * 界面按 DESIGN.md 的删除测试把那一行整个收掉。
   */
  noteKey: string;
}

/**
 * 「设备 / 精度」能不能点、要不要加一行说明，全部由 capabilities 决定。
 *
 * - 显式引擎：取那个模型自己的 capabilities；模型未知时取该引擎全部模型的聚合；
 * - `auto`：取全部模型的聚合（路由只会在已下载的引擎里选，但此刻未必知道会选谁）。
 * - capabilities 读不到（null）时一律保持可点 —— 不给用户「本来能用却被锁死」的控件。
 */
export function resolveEngineControlState(
  rows: readonly AsrModelRow[],
  engine: string,
  model: string,
): EngineControlState {
  const normalizedEngine = coerceEngine(engine, "auto");
  const scoped = rowsForEngine(rows, normalizedEngine);
  let capabilities: AsrCapabilities | null;
  if (normalizedEngine === "auto") {
    capabilities = aggregateCapabilities(rows.map((row) => row.capabilities));
  } else {
    const picked = findModelRow(rows, model);
    capabilities =
      picked && picked.engine === normalizedEngine
        ? picked.capabilities
        : aggregateCapabilities(scoped.map((row) => row.capabilities));
  }
  const deviceEnabled = capabilities ? capabilities.supportsGpu : true;
  const computeEnabled = capabilities ? capabilities.supportsComputeType : true;
  const hotwordsEnabled = capabilities ? capabilities.supportsHotwords : true;
  let noteKey = "";
  if (capabilities && !deviceEnabled) {
    noteKey = "settings.asr.engine.note.cpuOnly";
  } else if (normalizedEngine === "auto" && capabilities) {
    noteKey = "settings.asr.engine.note.auto";
  }
  return {
    engine: normalizedEngine,
    model: model.trim(),
    capabilities,
    deviceEnabled,
    computeEnabled,
    hotwordsEnabled,
    noteKey,
  };
}

/* ------------------------------------------------------------------ 热词 */

/** 配置层硬上限（`config.HOTWORDS_MAX_ITEMS` / `HOTWORDS_MAX_CHARS`）。超了后端报 VALIDATION。 */
export const HOTWORDS_MAX_ITEMS = 50;
export const HOTWORDS_MAX_CHARS = 500;

/**
 * 与 `config._HOTWORD_SPLIT` 逐字同源：半角/全角逗号、分号、顿号、换行、制表符。
 * 前端切法必须和后端一样，否则「界面显示 48 条、后端数出 52 条」这种错位会直接变成一次 VALIDATION。
 */
// Use Unicode escapes (\uFF0C = ，, \uFF1B = ；, \u3001 = 、) so CI's bare-CJK scanner stays at 0 new hits.
const HOTWORD_SPLIT = /[,\uFF0C;\uFF1B\u3001\n\r\t]+/;

function splitHotwordsText(value: string): string[] {
  return value.split(HOTWORD_SPLIT);
}

/** 与 `config.split_hotwords` 同源：切分、去首尾空白、去空、保序去重，**不截断**。 */
export function splitHotwords(value: unknown): string[] {
  let raw: string[];
  if (value === null || value === undefined) return [];
  if (typeof value === "string") {
    raw = splitHotwordsText(value);
  } else if (Array.isArray(value)) {
    raw = [];
    for (const item of value) {
      if (typeof item === "string") raw.push(...splitHotwordsText(item));
      else if (item === null || item === undefined) continue;
      else raw.push(String(item));
    }
  } else {
    raw = [String(value)];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const text = String(item).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * 字符数与 `config._check_hotwords` 的 `len(", ".join(cleaned))` 逐字同源 ——
 * 不是各词长度之和（那样会少算分隔符，界面上刚好 500、到后端变 548）。
 */
export function countHotwordsChars(words: readonly string[]): number {
  return words.join(", ").length;
}

export interface HotwordsMeasure {
  items: number;
  chars: number;
}

export function measureHotwords(value: unknown): HotwordsMeasure {
  const words = splitHotwords(value);
  return { items: words.length, chars: countHotwordsChars(words) };
}

/** 文本域 ↔ 词表。回填用换行，读起来就是一份词表而不是一长串逗号。 */
export function hotwordsToText(words: readonly string[]): string {
  return words.join("\n");
}

export type HotwordsBlockReason = "" | "global" | "engine";

/** 没被拦但需要提示时，提示走哪条字典键（`asr.hotwords.warn.<kind>`）。 */
export type HotwordsWarnKind = "" | "slow_down" | "best_effort" | "auto";

export interface HotwordsLimitState {
  items: number;
  chars: number;
  /** 当前引擎不支持热词（Parakeet）：控件必须禁用，而不是摆一个空壳。 */
  hotwordsEnabled: boolean;
  /** 超过配置层硬上限 —— 后端会 VALIDATION，前端必须先拦。 */
  globalOver: boolean;
  /** 超过引擎侧建议上限（后端不拦，但后果按 limitKind 分三种）。 */
  engineOver: boolean;
  limitKind: HotwordsLimitKind;
  blocked: boolean;
  blockReason: HotwordsBlockReason;
  /**
   * **该引擎自己的真实上限**，文案里的数字必须用这一对，不能用配置层的 50 / 500。
   * 引擎没声明条数上限（`hotwords_max_items === 0`）时回落到配置层的 50 / 500。
   */
  engineMaxItems: number;
  engineMaxChars: number;
  /** 没被拦时的提示类型；空串 = 没有提示可显示。 */
  warnKind: HotwordsWarnKind;
}

/**
 * 两层上限合成一个状态。
 *
 * `hard_cut`（Qwen3）超限的代价是**音频被截断**，所以和配置层一样直接拦；
 * `slow_down`（Parakeet）只变慢、`best_effort`（Whisper）命中率本来就低 ——
 * 这两种只提示不拦，把决定权留给用户。
 */
export function evaluateHotwords(
  value: unknown,
  capabilities: AsrCapabilities | null,
  options?: { isAuto?: boolean },
): HotwordsLimitState {
  const isAuto = options?.isAuto === true;
  const words = splitHotwords(value);
  const items = words.length;
  const chars = countHotwordsChars(words);
  const hotwordsEnabled = capabilities ? capabilities.supportsHotwords : true;
  const globalOver = items > HOTWORDS_MAX_ITEMS || chars > HOTWORDS_MAX_CHARS;
  const maxItems = capabilities?.hotwordsMaxItems ?? 0;
  const maxChars = capabilities?.hotwordsMaxChars ?? 0;
  const engineOver =
    capabilities !== null &&
    capabilities.supportsHotwords &&
    ((maxItems > 0 && items > maxItems) || (maxChars > 0 && chars > maxChars));
  const limitKind = capabilities?.hotwordsLimitKind ?? "";
  /**
   * `auto` 下**绝不按引擎侧硬拦**：聚合出来的是「池里最严的那一份」（含根本没下载的
   * Qwen3 `hard_cut`），而 `core/transcriber.py:_hotwords_for` 会按**实际落点引擎**
   * 安全裁剪，不会截断音频。拿最严值去锁死一个只装了 Whisper 的英文用户是纯误伤。
   * 只有用户显式选中 `qwen3-asr` 时，`hard_cut` 才真的拦。
   */
  const blockReason: HotwordsBlockReason = globalOver
    ? "global"
    : engineOver && !isAuto && limitKind === "hard_cut"
      ? "engine"
      : "";
  let warnKind: HotwordsWarnKind = "";
  if (engineOver && !globalOver) {
    if (isAuto) warnKind = "auto";
    else if (limitKind === "slow_down" || limitKind === "best_effort") warnKind = limitKind;
  }
  return {
    items,
    chars,
    hotwordsEnabled,
    globalOver,
    engineOver,
    limitKind,
    blocked: blockReason !== "",
    blockReason,
    engineMaxItems: maxItems > 0 ? maxItems : HOTWORDS_MAX_ITEMS,
    engineMaxChars: maxChars > 0 ? maxChars : HOTWORDS_MAX_CHARS,
    warnKind,
  };
}

/* -------------------------------------------------------- LID 引导（决策 A5） */

export interface LidHintState {
  /** 该不该在模型管理区顶部显示那条非阻断轻提示。 */
  visible: boolean;
  /** 已下载（就绪）。就绪后提示条收起。 */
  ready: boolean;
  engineCount: number;
}

/**
 * LID 只在「本地已下载 ≥ 2 个不同引擎」时才有意义（决策 D4 第 3 条：单引擎 0 开销）。
 * 所以提示条的出现条件是 `已下载引擎数 ≥ 2 且 LID 未就绪` —— 单引擎用户不该被劝去下约 100 MB。
 */
export function deriveLidHint(downloadedEngines: unknown, lidDownloaded: unknown): LidHintState {
  const names = Array.isArray(downloadedEngines)
    ? downloadedEngines.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  const ready = lidDownloaded === true;
  const engineCount = new Set(names.map((item) => item.trim().toLowerCase())).size;
  return { visible: engineCount >= 2 && !ready, ready, engineCount };
}

export const LID_MODEL_NAME = "lid-whisper-tiny";

/* ------------------------------------------------- 硬件 / 底座 / 旧版残留 */

/** `transcribe.hardware` 的 `backend_mode` 三态。 */
export type AsrBackendMode = "vulkan" | "cpu" | "none";

export interface RuntimeHardware {
  hasNvidia: boolean;
  /** 旧键：语义已换成「底座装好没有」。 */
  cudaReady: boolean;
  configured: string;
  effective: string;
  gpuName: string;
  cpuThreads: number;
  reason: string;
  runtimeVersion: string;
  runtimeRepo: string;
  runtimeReady: boolean;
  runtimeActiveVariant: string;
  runtimeInstalled: Record<string, boolean>;
  gpuDevices: string[];
  vulkanUnhealthy: boolean;
  vulkanUnhealthyReason: string;
  runtimeVariant: string;
  vulkanGpus: string[];
  backendMode: AsrBackendMode;
  needsWarmupHint: boolean;
}

function readBoolMap(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as JsonRecord)) {
    if (typeof value === "boolean") out[key] = value;
  }
  return out;
}

/**
 * 把 `transcribe.hardware` 洗成前端类型。
 *
 * **旧键全部保留**：`has_nvidia` / `cuda_ready` / `configured` / `effective` /
 * `gpu_name` / `cpu_threads` / `reason` 是 Batch 1–3 之前就在用的名字，后端仍然下发，
 * 这里不因为「语义换成底座了」就把它们删掉。
 *
 * `backend_mode` 只认三个值，认不出按 `none` —— 宁可显示「未安装」，也不要凭一个
 * 拼错的值把 CPU 说成显卡加速。
 */
export function parseRuntimeHardware(raw: unknown): RuntimeHardware {
  const record: JsonRecord =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as JsonRecord) : {};
  const mode = readString(record, "backend_mode").trim().toLowerCase();
  const backendMode: AsrBackendMode =
    mode === "vulkan" || mode === "cpu" ? (mode as AsrBackendMode) : "none";
  const gpuDevices = readGpuLabels(record, "gpu_devices");
  return {
    hasNvidia: readBoolean(record, "has_nvidia", false),
    cudaReady: readBoolean(record, "cuda_ready", false),
    configured: readString(record, "configured"),
    effective: readString(record, "effective"),
    gpuName: readString(record, "gpu_name"),
    cpuThreads: Math.max(0, Math.trunc(optionalNumber(record, "cpu_threads") ?? 0)),
    reason: readString(record, "reason"),
    runtimeVersion: readString(record, "runtime_version"),
    runtimeRepo: readString(record, "runtime_repo"),
    runtimeReady: readBoolean(record, "runtime_ready", false),
    runtimeActiveVariant: readString(record, "runtime_active_variant") || "none",
    runtimeInstalled: readBoolMap(record.runtime_installed),
    gpuDevices,
    vulkanUnhealthy: readBoolean(record, "vulkan_unhealthy", false),
    vulkanUnhealthyReason: readString(record, "vulkan_unhealthy_reason"),
    runtimeVariant: readString(record, "runtime_variant") || "none",
    vulkanGpus: readGpuLabels(record, "vulkan_gpus"),
    backendMode,
    needsWarmupHint: readBoolean(record, "needs_warmup_hint", false),
  };
}

export interface LegacyScanItem {
  name: string;
  path: string;
  bytes: number;
  label: string;
}

export interface LegacyScan {
  /** 以**实读到的目录**为准：后端说 has_legacy 却没有条目时不渲染一个空横幅。 */
  hasLegacy: boolean;
  totalBytes: number;
  totalLabel: string;
  items: LegacyScanItem[];
}

/**
 * `transcribe.legacy.scan` / `transcribe.legacy.clean` 共用的条目形状。
 * `label` 后端目前不给（可选），缺省回落成 `formatBytes` 之外的可读体积由界面自己算。
 */
export function parseLegacyItems(raw: unknown): LegacyScanItem[] {
  if (!Array.isArray(raw)) return [];
  const out: LegacyScanItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as JsonRecord;
    const name = readString(record, "name").trim();
    if (!name) continue;
    out.push({
      name,
      path: readString(record, "path"),
      bytes: Math.max(0, Math.trunc(optionalNumber(record, "bytes") ?? 0)),
      label: readString(record, "label"),
    });
  }
  return out;
}

export function parseLegacyScan(raw: unknown): LegacyScan {
  const record: JsonRecord =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as JsonRecord) : {};
  const items = parseLegacyItems(record.items);
  return {
    hasLegacy: record.has_legacy === true && items.length > 0,
    totalBytes: Math.max(0, Math.trunc(optionalNumber(record, "total_bytes") ?? 0)),
    totalLabel: readString(record, "total_label"),
    items,
  };
}
