/**
 * viewport-math.ts —— 专业时间轴视口纯函数引擎（M5-2）。
 * ---------------------------------------------------------------------------
 * 这个文件里**只有纯函数**：没有 DOM、没有 React、没有全局状态，任何一条都能在
 * node 里直接 import 后断言（M5-4 的 `e2e/m5/unit-checks.mjs` 就是这么用的）。
 *
 * 为什么把视口数学单独抽出来：`Alt+滚轮` 的"指针锚定"是这套时间轴唯一一处
 * **必须逐像素正确**的地方。它写在组件里就只能靠截图目测，抽成纯函数之后
 * "缩放前后指针所指时间点的屏幕像素误差 ≤ 1px" 才是一条能断言的判据。
 *
 * 视口模型只两个数：
 *   - `start`：可视窗口左边界对应的时间（秒）；
 *   - `secondsPerPixel`：每像素多少秒（越小越放大）。
 * 时间 ↔ 像素的换算全部由这两个数派生，没有第二份真源。
 */

/** 时间轴可视窗口。 */
export interface TimelineViewport {
  /** 可视窗口左边界（秒），恒 ≥ 0。 */
  start: number;
  /** 每像素秒数；越小越放大。 */
  secondsPerPixel: number;
}

/** 视口合法范围所需的上下文。 */
export interface ViewportBounds {
  /** 全片时长（秒）；≤ 0 表示时长未知。 */
  duration: number;
  /** 主画布 CSS 宽度（px）。 */
  width: number;
  /** 时间基准帧率，决定"1 帧 ≈ 6px"的上限。 */
  fps: number;
}

/** 最高放大倍率：1 帧最多占 6 个 CSS 像素（D8 第 1 条）。 */
export const MAX_FRAME_PIXELS = 6;

/** 缺省帧率（与产品导出预设一致）。 */
export const DEFAULT_FPS = 30;

/** 最短可视时长（秒）：防止 `secondsPerPixel` 退化成 0 把换算除爆。 */
export const MIN_VISIBLE_SECONDS = 0.5;

/** 时长未知（无素材/未探测）时的默认可视跨度（秒）：给一块能继续操作的 10 秒空轨。 */
export const DEFAULT_UNKNOWN_SPAN = 10;

/** 时间轴穿梭倍速（`J/K/L`）：正向 1/2/4、反向 -1/-2/-4、0 = 停止。 */
export type ShuttleRate = -4 | -2 | -1 | 0 | 1 | 2 | 4;

/** 穿梭动作：`J` 反向加速、`K` 停止、`L` 正向加速。 */
export type ShuttleAction = "j" | "k" | "l";

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function safeWidth(width: number): number {
  return Math.max(1, finiteOr(width, 1));
}

function safeFps(fps: number): number {
  const value = finiteOr(fps, DEFAULT_FPS);
  return value > 0 ? value : DEFAULT_FPS;
}

function safeDuration(duration: number): number {
  const value = finiteOr(duration, 0);
  return value > 0 ? value : 0;
}

/**
 * `secondsPerPixel` 的合法区间。
 *
 * - `min`（最放大）= `1 / (6 × fps)`：一帧正好 6px；
 * - `max`（最缩小）= 全片铺满画布。
 */
export function secondsPerPixelLimits(bounds: ViewportBounds): { min: number; max: number } {
  const fps = safeFps(bounds.fps);
  const width = safeWidth(bounds.width);
  const duration = safeDuration(bounds.duration);
  const min = 1 / (MAX_FRAME_PIXELS * fps);
  const span = duration > 0 ? Math.max(duration, MIN_VISIBLE_SECONDS) : DEFAULT_UNKNOWN_SPAN;
  return { min, max: Math.max(min, span / width) };
}

/**
 * 把视口收进合法范围。
 *
 * 时长未知（`duration <= 0`）时只保证 `start >= 0`，不臆造一个右边界——
 * 那是"没有素材"的合法态，不该被夹成 0。
 */
export function clampViewport(view: TimelineViewport, bounds: ViewportBounds): TimelineViewport {
  const { min, max } = secondsPerPixelLimits(bounds);
  const secondsPerPixel = clampNumber(view.secondsPerPixel, min, max);
  const duration = safeDuration(bounds.duration);
  const visible = secondsPerPixel * safeWidth(bounds.width);
  const maxStart = duration > 0 ? Math.max(0, duration - visible) : Math.max(0, finiteOr(view.start, 0));
  return { start: clampNumber(view.start, 0, maxStart), secondsPerPixel };
}

/** 时间（秒）→ 画布内像素 X。 */
export function timeToX(view: TimelineViewport, time: number): number {
  const spp = view.secondsPerPixel;
  if (!(spp > 0)) return 0;
  return (finiteOr(time, 0) - finiteOr(view.start, 0)) / spp;
}

/** 画布内像素 X → 时间（秒）。 */
export function xToTime(view: TimelineViewport, x: number): number {
  const spp = view.secondsPerPixel;
  if (!(spp > 0)) return finiteOr(view.start, 0);
  return finiteOr(view.start, 0) + finiteOr(x, 0) * spp;
}

/** 可视窗口的时间区间。 */
export function visibleRange(view: TimelineViewport, width: number): { start: number; end: number } {
  const start = Math.max(0, finiteOr(view.start, 0));
  return { start, end: start + safeWidth(width) * view.secondsPerPixel };
}

/**
 * `Shift+Z`：适配全片。左边界归零，`secondsPerPixel` 取上限（全片铺满画布）。
 */
export function fitAll(duration: number, width: number, fps: number = DEFAULT_FPS): TimelineViewport {
  const bounds: ViewportBounds = { duration, width, fps };
  const { max } = secondsPerPixelLimits(bounds);
  return clampViewport({ start: 0, secondsPerPixel: max }, bounds);
}

/**
 * `Alt+滚轮`：**以指针所在时间点为锚**缩放。
 *
 * `factor > 1` 放大（`secondsPerPixel` 变小），`factor < 1` 缩小。
 * 锚定式：先取指针处时间 `anchorTime`，改完 `secondsPerPixel` 后反解左边界，
 * 使 `anchorTime` 仍落在同一个像素 `pointerX` 上。
 *
 * 数学上在"从全片向帧级放大"这一段**永远不需要夹取**：
 * `start' = anchorTime - pointerX × spp'`，而 `anchorTime = start + pointerX × spp`
 * 且 `spp' < spp` ⇒ `start' ≥ 0`；右边界同理 `≤ duration`。
 * 所以锚点误差只有浮点舍入（远小于 1px），夹取只在缩小到全片之后才可能触发。
 */
export function zoomAroundAnchor(
  view: TimelineViewport,
  pointerX: number,
  width: number,
  factor: number,
  bounds?: ViewportBounds,
): TimelineViewport {
  const resolved: ViewportBounds = bounds ?? {
    duration: 0,
    width,
    fps: DEFAULT_FPS,
  };
  const anchorTime = xToTime(view, pointerX);
  const { min, max } = secondsPerPixelLimits(resolved);
  // 四参调用（不传 bounds）时没有全片时长可算"缩到全览"的上限：把当前倍率当作
  // 上限，保证 zoom-out 不会反而被夹成放大（单测正是按四参签名断言锚定误差）。
  const maxAllowed = bounds ? max : Math.max(min, finiteOr(view.secondsPerPixel, min));
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  const nextSecondsPerPixel = clampNumber(view.secondsPerPixel / safeFactor, min, maxAllowed);
  const nextStart = anchorTime - finiteOr(pointerX, 0) * nextSecondsPerPixel;
  // 无 bounds 时没有"全片"可夹：只保证左边界非负。再走 clampViewport 会把
  // 上面算出的 maxAllowed 覆盖回"10 秒默认跨度"，把缩小又夹成放大。
  if (!bounds) return { start: Math.max(0, nextStart), secondsPerPixel: nextSecondsPerPixel };
  return clampViewport({ start: nextStart, secondsPerPixel: nextSecondsPerPixel }, resolved);
}

/**
 * `Ctrl+滚轮` / Minimap 拖动：横向平移。
 *
 * `deltaPixels > 0` 表示"往更晚的时间看"（内容左移）。
 */
export function panViewport(
  view: TimelineViewport,
  deltaPixels: number,
  bounds?: ViewportBounds,
): TimelineViewport {
  const next: TimelineViewport = {
    start: finiteOr(view.start, 0) + finiteOr(deltaPixels, 0) * view.secondsPerPixel,
    secondsPerPixel: view.secondsPerPixel,
  };
  if (!bounds) return { start: Math.max(0, next.start), secondsPerPixel: next.secondsPerPixel };
  return clampViewport(next, bounds);
}

/**
 * 时间码直输解析。
 *
 * 支持（全部宽松求和，不做 60 进位校验）：
 *   - `HH:MM:SS:FF`（末段按 `fps` 折帧）
 *   - `HH:MM:SS.mmm` / `HH:MM:SS`
 *   - `MM:SS.mmm` / `MM:SS`
 *   - 纯数字（秒，可带小数）
 *   - 带单位：`1500ms` / `12.5s` / `90f`（帧）
 *
 * 无法识别或负数一律返回 `null`（调用方据此保持原播放头，不静默跳到 0）。
 */
export function parseTimecode(text: string, fps: number = DEFAULT_FPS): number | null {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const rate = safeFps(fps);

  const unit = /^([+-]?\d+(?:\.\d+)?)\s*(ms|s|f|frames?)$/i.exec(raw);
  if (unit) {
    const value = Number(unit[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    const kind = unit[2].toLowerCase();
    if (kind === "ms") return value / 1000;
    if (kind === "f" || kind.startsWith("frame")) return value / rate;
    return value;
  }

  const parts = raw.split(":");
  if (parts.length > 4 || parts.length === 0) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    const piece = part.trim();
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(piece)) return null;
    const value = Number(piece);
    if (!Number.isFinite(value) || value < 0) return null;
    numbers.push(value);
  }

  if (numbers.length === 4) {
    const [hours, minutes, seconds, frames] = numbers;
    return hours * 3600 + minutes * 60 + seconds + frames / rate;
  }
  if (numbers.length === 3) {
    const [hours, minutes, seconds] = numbers;
    return hours * 3600 + minutes * 60 + seconds;
  }
  if (numbers.length === 2) {
    const [minutes, seconds] = numbers;
    return minutes * 60 + seconds;
  }
  return numbers[0];
}

/**
 * 时间（秒）→ `HH:MM:SS:FF`。
 *
 * 非 drop-frame：`totalFrames = round(seconds × fps)`，再按整数帧基拆时分秒。
 */
export function formatTimecode(seconds: number, fps: number = DEFAULT_FPS): string {
  const rate = safeFps(fps);
  const base = Math.max(1, Math.round(rate));
  const totalFrames = Math.max(0, Math.round(finiteOr(seconds, 0) * rate));
  const frames = totalFrames % base;
  const totalSeconds = Math.floor(totalFrames / base);
  const secs = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const pad = (value: number, width: number): string => String(value).padStart(width, "0");
  return pad(hours, 2) + ":" + pad(minutes, 2) + ":" + pad(secs, 2) + ":" + pad(frames, 2);
}

/**
 * 时间（秒）→ `MM:SS.mmm`（入出点/游标用的短时间码）。
 *
 * `null` 是"未设入出点"的合法态，直接给缺省值而不是画成 00:00.000——
 * 两者在界面上必须能区分。
 */
export function formatClock(seconds: number | null): string {
  if (seconds === null || seconds === undefined) return "--:--.---";
  const total = Math.max(0, finiteOr(seconds, 0));
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  const pad = (value: number, width: number): string => String(value).padStart(width, "0");
  return pad(minutes, 2) + ":" + rest.toFixed(3).padStart(6, "0");
}

/**
 * `J/K/L` 穿梭状态机：`L` 正向 1×→2×→4×→4×，`J` 反向 -1×→-2×→-4×→-4×，
 * `K` 立即归零。反方向按键从 0 起算（与 Premiere/Resolve 一致）。
 */
export function nextShuttleRate(current: ShuttleRate, action: ShuttleAction): ShuttleRate {
  const key = String(action ?? "").toLowerCase();
  if (key === "k") return 0;
  if (key === "l") {
    if (current <= 0) return 1;
    if (current === 1) return 2;
    return 4;
  }
  if (current >= 0) return -1;
  if (current === -1) return -2;
  return -4;
}

/** 按帧步进（方向键 / `Alt+←→`）。 */
export function stepFrame(seconds: number, direction: -1 | 1, fps: number = DEFAULT_FPS): number {
  const frame = 1 / safeFps(fps);
  return Math.max(0, finiteOr(seconds, 0) + direction * frame);
}

/**
 * 「100% 满屏贴合」的判定容差：`secondsPerPixel` 与「全片铺满」相差 ≤ 2% 即算贴合。
 * 留 2% 是因为缩放 / 夹取都可能留下浮点尾数，写成相等会漏判。
 */
export const FULL_FIT_TOLERANCE = 0.02;

/**
 * 当前视口是否处于「全片正好铺满画布」（full-fit）。
 * full-fit 的等价条件只有一条：`secondsPerPixel` 已经顶到 `secondsPerPixelLimits().max`；
 * 此时 `visible == duration`，`clampViewport` 会把 `start` 夹回 0，所以不需要另外判 `start`。
 */
export function isFullFit(view: TimelineViewport, bounds: ViewportBounds): boolean {
  const { max } = secondsPerPixelLimits(bounds);
  if (!(max > 0)) return false;
  return finiteOr(view.secondsPerPixel, 0) >= max * (1 - FULL_FIT_TOLERANCE);
}

/**
 * 画布宽度变化（窗口缩放 / 右栏折叠）后的视口决策。
 *
 * 为什么不能只 `clampViewport`：`max = duration / width`，宽度变**窄**时 `max` 变大，
 * 旧的 full-fit `secondsPerPixel` 落在新的 `[min, max]` 区间**内部**，夹取原样放行 ——
 * 时间轴于是被锁在「只看得见 119% / 136% 那一段」并凭空多出横向滚动。
 *
 * 规则：变化前处于 full-fit ⇒ 重新贴合（用户没手动放大过，理应继续看全片）；
 * 变化前是用户自己放大 / 平移出来的视口 ⇒ 只夹取，尊重他的操作。
 */
export function refitOnWidthChange(
  current: TimelineViewport,
  previousBounds: ViewportBounds,
  nextBounds: ViewportBounds,
): TimelineViewport {
  if (safeWidth(previousBounds.width) === safeWidth(nextBounds.width)) {
    return clampViewport(current, nextBounds);
  }
  if (isFullFit(current, previousBounds)) {
    return fitAll(nextBounds.duration, nextBounds.width, nextBounds.fps);
  }
  return clampViewport(current, nextBounds);
}
