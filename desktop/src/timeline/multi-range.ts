/**
 * timeline/multi-range.ts —— 多段子区间的纯函数领域层（B + C 改造 · Batch 5）。
 * ---------------------------------------------------------------------------
 * 这里只有数学：命中检测、切开 / 删除 / 恢复合并、时间映射与约束。**不发 RPC、
 * 不碰 React、不画 Canvas、不写文案**——TimelinePanel 只做绘制与接线，
 * ClipPage / SubRangesPanel 只做交互。
 *
 * 坐标契约与后端 video_workbench/core/clip_ranges.py 逐条对齐：
 *   - 每段必须 end_ms > start_ms；
 *   - 严格按原片时间升序、互不重叠（r[i].end_ms <= r[i+1].start_ms）；
 *   - clip.update 收到 ranges 后以它为权威坐标，并用外包络回写 start_ms / end_ms；
 *   - clip.update 会拒绝「有效时长 < 400ms」的整份 ranges（err.CLIP_TOO_SHORT），
 *     所以这里的最小子段时长取同一个 400ms，绝不产出后端会打回的形状。
 *
 * 时间单位一律毫秒（后端与库里都是 ms）；TimelinePanel 的秒制换算留在面板里。
 */

/** 一条保留子段（与后端 ranges 元素同构）。 */
export interface ClipRange {
  startMs: number;
  endMs: number;
  label?: string;
  reason?: string;
}

/** 一条被去水剔除的段（与后端 notes.dropped_ranges 元素同构）。 */
export interface DroppedRange {
  startMs: number;
  endMs: number;
  category?: string;
  reason?: string;
}

/** 多段的外包络：与候选行上的 start_ms / end_ms 一致。 */
export interface RangeEnvelope {
  startMs: number;
  endMs: number;
}

/** 子段清单里的一行：保留段与水段按时间序交错。 */
export interface SubRangeEntry {
  kind: "keep" | "drop";
  /** keep = 在 ranges 里的下标；drop = 在 droppedRanges 里的下标。 */
  index: number;
  startMs: number;
  endMs: number;
  label: string;
  reason: string;
  category: string;
}

/** 单段子段的最短时长；与后端 clip.update 的 400ms 下限同值。 */
export const MIN_RANGE_MS = 400;

/** 把任意输入收敛成非负整数毫秒；脏值一律 0，绝不抛。 */
export function toMs(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.round(num));
}

function clampToDuration(value: number, durationMs: number): number {
  const ms = toMs(value);
  return durationMs > 0 ? Math.min(ms, durationMs) : ms;
}

function withText<T extends { label?: string; reason?: string }>(row: T, source: Record<string, unknown>): T {
  const label = typeof source.label === "string" ? source.label.trim() : "";
  const reason = typeof source.reason === "string" ? source.reason.trim() : "";
  if (label) row.label = label;
  if (reason) row.reason = reason;
  return row;
}

/**
 * 规整保留子段：夹到 [0, durationMs] → 丢掉零长/负长 → 升序 → 合并严格重叠。
 *
 * 与后端 normalize_ranges 同形：首尾相接（end == next.start）算两段，不合并。
 */
export function normalizeRanges(ranges: readonly ClipRange[] | null | undefined, durationMs = 0): ClipRange[] {
  const total = toMs(durationMs);
  const items: ClipRange[] = [];
  for (const raw of ranges ?? []) {
    if (!raw) continue;
    const startMs = clampToDuration(raw.startMs, total);
    const endMs = clampToDuration(raw.endMs, total);
    if (endMs - startMs < 1) continue;
    items.push(withText<ClipRange>({ startMs, endMs }, raw as unknown as Record<string, unknown>));
  }
  items.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const merged: ClipRange[] = [];
  for (const row of items) {
    const last = merged[merged.length - 1];
    if (last && row.startMs < last.endMs) {
      last.endMs = Math.max(last.endMs, row.endMs);
      const label = row.label && row.label !== last.label ? [last.label, row.label].filter(Boolean).join(" / ") : last.label;
      const reason = row.reason && row.reason !== last.reason ? [last.reason, row.reason].filter(Boolean).join(" / ") : last.reason;
      if (label) last.label = label;
      else delete last.label;
      if (reason) last.reason = reason;
      else delete last.reason;
      continue;
    }
    merged.push({ ...row });
  }
  return merged;
}

/** 规整水段：只夹边界与丢零长，不做重叠合并（水段是「被删掉的」，保持原样更好读）。 */
export function normalizeDroppedRanges(
  ranges: readonly DroppedRange[] | null | undefined,
  durationMs = 0,
): DroppedRange[] {
  const total = toMs(durationMs);
  const out: DroppedRange[] = [];
  for (const raw of ranges ?? []) {
    if (!raw) continue;
    const startMs = clampToDuration(raw.startMs, total);
    const endMs = clampToDuration(raw.endMs, total);
    if (endMs - startMs < 1) continue;
    const row: DroppedRange = { startMs, endMs };
    const category = typeof raw.category === "string" ? raw.category.trim() : "";
    const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
    if (category) row.category = category;
    if (reason) row.reason = reason;
    out.push(row);
  }
  out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return out;
}

/** 有效时长 = 各子段之和（规整后重算，避免重叠段被重复计入）。 */
export function effectiveDurationMs(ranges: readonly ClipRange[] | null | undefined): number {
  let total = 0;
  for (const row of normalizeRanges(ranges)) total += row.endMs - row.startMs;
  return total;
}

/** 外包络；空列表回退成 0–0，调用方自己判空。 */
export function envelopeOf(ranges: readonly ClipRange[] | null | undefined): RangeEnvelope {
  const norm = normalizeRanges(ranges);
  if (norm.length === 0) return { startMs: 0, endMs: 0 };
  return { startMs: norm[0].startMs, endMs: norm[norm.length - 1].endMs };
}

/** 深拷贝：历史快照与撤销栈都靠它避免共享引用。 */
export function cloneRanges(ranges: readonly ClipRange[] | null | undefined): ClipRange[] {
  return (ranges ?? []).map((row) => ({ ...row }));
}

/** 两份 ranges 的坐标是否逐段相同（label / reason 不参与比较——它们不影响播放与导出）。 */
export function rangesEqual(
  a: readonly ClipRange[] | null | undefined,
  b: readonly ClipRange[] | null | undefined,
): boolean {
  const left = normalizeRanges(a);
  const right = normalizeRanges(b);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i].startMs !== right[i].startMs || left[i].endMs !== right[i].endMs) return false;
  }
  return true;
}

/**
 * 命中检测：返回 timeMs 落在的子段下标，落在缝隙里返回 -1。
 *
 * 命中语义与编辑器一致（半开区间）：末段用闭区间，避免片尾那一帧永远点不中。
 * toleranceMs > 0 时把子段两端各放宽 toleranceMs，用在画布点击这种「差几个像素」的场景。
 */
export function hitTestRange(
  ranges: readonly ClipRange[] | null | undefined,
  timeMs: number,
  toleranceMs = 0,
): number {
  const norm = normalizeRanges(ranges);
  const ms = toMs(timeMs);
  const pad = Math.max(0, toMs(toleranceMs));
  for (let index = 0; index < norm.length; index += 1) {
    const row = norm[index];
    const isLast = index === norm.length - 1;
    const lower = row.startMs - pad;
    const upper = row.endMs + pad;
    if (isLast ? ms >= lower && ms <= upper : ms >= lower && ms < upper) return index;
  }
  return -1;
}

/** 播放头是否严格落在某段内部（用于「此处切开」是否可点）。 */
export function isInsideRange(range: ClipRange | null | undefined, timeMs: number, minMs = MIN_RANGE_MS): boolean {
  if (!range) return false;
  const ms = toMs(timeMs);
  const pad = Math.max(1, toMs(minMs));
  return ms - range.startMs >= pad && range.endMs - ms >= pad;
}

/**
 * 在 timeMs 处把第 index 段切成两段。
 *
 * 切点必须离两端至少 minMs，否则切出来的半段播不出来、也可能被后端打回 —— 返回 null，
 * 调用方据此置灰按钮，绝不静默产出一份非法 ranges。
 */
export function splitRangeAt(
  ranges: readonly ClipRange[] | null | undefined,
  index: number,
  timeMs: number,
  minMs = MIN_RANGE_MS,
): ClipRange[] | null {
  const norm = normalizeRanges(ranges);
  if (index < 0 || index >= norm.length) return null;
  const row = norm[index];
  const cut = toMs(timeMs);
  const pad = Math.max(1, toMs(minMs));
  if (cut - row.startMs < pad || row.endMs - cut < pad) return null;
  const left: ClipRange = { startMs: row.startMs, endMs: cut };
  const right: ClipRange = { startMs: cut, endMs: row.endMs };
  if (row.label) left.label = row.label;
  if (row.reason) left.reason = row.reason;
  const next = norm.slice();
  next.splice(index, 1, left, right);
  return normalizeRanges(next);
}

/** 删除第 index 段；只剩一段时返回 null（后端不允许空 ranges，界面必须置灰）。 */
export function removeRangeAt(
  ranges: readonly ClipRange[] | null | undefined,
  index: number,
): ClipRange[] | null {
  const norm = normalizeRanges(ranges);
  if (norm.length <= 1) return null;
  if (index < 0 || index >= norm.length) return null;
  const next = norm.slice();
  next.splice(index, 1);
  const out = normalizeRanges(next);
  return out.length > 0 ? out : null;
}

/**
 * 拖动某段的一条边。
 *
 * 约束三条，缺一不可：
 *   1. 不越过左邻的 endMs / 右邻的 startMs（保持「有序且互不重叠」不变量）；
 *   2. 不越出 [0, durationMs]；
 *   3. 这一段自身仍不短于 minMs。
 * 拖过头（想越过邻段）时夹到边界上；夹完仍不合法才返回 null。
 */
export function moveRangeEdge(
  ranges: readonly ClipRange[] | null | undefined,
  index: number,
  edge: "start" | "end",
  nextMs: number,
  durationMs = 0,
  minMs = MIN_RANGE_MS,
): ClipRange[] | null {
  const norm = normalizeRanges(ranges);
  if (index < 0 || index >= norm.length) return null;
  const row = norm[index];
  const pad = Math.max(1, toMs(minMs));
  const total = toMs(durationMs);
  let value = toMs(nextMs);
  if (total > 0) value = Math.min(value, total);

  if (edge === "start") {
    const floor = index > 0 ? norm[index - 1].endMs : 0;
    const ceil = row.endMs - pad;
    if (ceil < floor) return null;
    value = Math.max(floor, Math.min(ceil, value));
    if (value === row.startMs) return null;
    const next = norm.slice();
    next[index] = { ...row, startMs: value };
    return normalizeRanges(next);
  }

  const ceil = index < norm.length - 1 ? norm[index + 1].startMs : total > 0 ? total : Number.MAX_SAFE_INTEGER;
  const floor = row.startMs + pad;
  if (ceil < floor) return null;
  value = Math.max(floor, Math.min(ceil, value));
  if (value === row.endMs) return null;
  const next = norm.slice();
  next[index] = { ...row, endMs: value };
  return normalizeRanges(next);
}

/**
 * 恢复一条水段：把它插回 ranges，并把**首尾相接**的邻段一起合并。
 *
 * 与 normalizeRanges 的差别就在这：规整只合并严格重叠，而「恢复」是用户语义上的
 * 「这段本来就在」，相接也该并成一段，否则界面上会多出一堆 0ms 缝隙。
 */
export function restoreDroppedAt(
  ranges: readonly ClipRange[] | null | undefined,
  dropped: readonly DroppedRange[] | null | undefined,
  droppedIndex: number,
  durationMs = 0,
): ClipRange[] | null {
  const norm = normalizeRanges(ranges);
  const drops = normalizeDroppedRanges(dropped, durationMs);
  if (droppedIndex < 0 || droppedIndex >= drops.length) return null;
  const row = drops[droppedIndex];
  const next = normalizeRanges([...norm, { startMs: row.startMs, endMs: row.endMs }], durationMs);
  return mergeTouching(next);
}

/** 把首尾相接（end == next.start）的相邻段并成一段；label / reason 用 " / " 拼接去重。 */
export function mergeTouching(ranges: readonly ClipRange[] | null | undefined): ClipRange[] {
  const norm = normalizeRanges(ranges);
  const out: ClipRange[] = [];
  for (const row of norm) {
    const last = out[out.length - 1];
    if (last && row.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, row.endMs);
      const label = [last.label, row.label].filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i).join(" / ");
      const reason = [last.reason, row.reason].filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i).join(" / ");
      if (label) last.label = label;
      else delete last.label;
      if (reason) last.reason = reason;
      else delete last.reason;
      continue;
    }
    out.push({ ...row });
  }
  return out;
}

/**
 * 水段对账：把已经被当前 ranges 覆盖的水段剔掉。
 *
 * 后端 notes.dropped_ranges 只在 clip.compact / restore 时改写；用户用 clip.update
 * 手动改过 ranges 之后它会变旧。直接拿旧清单渲染就会把「已经恢复的段」再画成水段，
 * 所以每次渲染前按当前 ranges 对一次账。
 */
export function reconcileDropped(
  ranges: readonly ClipRange[] | null | undefined,
  dropped: readonly DroppedRange[] | null | undefined,
  durationMs = 0,
): DroppedRange[] {
  const norm = normalizeRanges(ranges, durationMs);
  const drops = normalizeDroppedRanges(dropped, durationMs);
  const out: DroppedRange[] = [];
  for (const row of drops) {
    const covered = norm.some((keep) => row.startMs < keep.endMs && row.endMs > keep.startMs);
    if (!covered) out.push(row);
  }
  return out;
}

/** 保留段与水段按时间序交错，供子段清单与画布 tooltip 使用。 */
export function interleaveSubRanges(
  ranges: readonly ClipRange[] | null | undefined,
  dropped: readonly DroppedRange[] | null | undefined,
  durationMs = 0,
): SubRangeEntry[] {
  const keeps = normalizeRanges(ranges, durationMs);
  const drops = reconcileDropped(keeps, dropped, durationMs);
  const entries: SubRangeEntry[] = [];
  keeps.forEach((row, index) => {
    entries.push({
      kind: "keep",
      index,
      startMs: row.startMs,
      endMs: row.endMs,
      label: row.label ?? "",
      reason: row.reason ?? "",
      category: "",
    });
  });
  drops.forEach((row, index) => {
    entries.push({
      kind: "drop",
      index,
      startMs: row.startMs,
      endMs: row.endMs,
      label: "",
      reason: row.reason ?? "",
      category: row.category ?? "",
    });
  });
  entries.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return entries;
}

/** 原始（未去水）时长：水段与保留段之和；没有水段时等于有效时长。 */
export function originalDurationMs(
  ranges: readonly ClipRange[] | null | undefined,
  dropped: readonly DroppedRange[] | null | undefined,
): number {
  const keeps = normalizeRanges(ranges);
  const drops = reconcileDropped(keeps, dropped);
  return effectiveDurationMs(keeps) + drops.reduce((sum, row) => sum + (row.endMs - row.startMs), 0);
}

/** 已省比例（0–1）；原始时长为 0 时回 0，不做除零。 */
export function savedRatio(effectiveMs: number, originalMs: number): number {
  const original = toMs(originalMs);
  if (original <= 0) return 0;
  const effective = Math.max(0, Math.min(original, toMs(effectiveMs)));
  return (original - effective) / original;
}

/** 磁吸：把 value 吸到 targets 里最近的那个，容差内才吸，否则原样返回。 */
export function snapToNearestMs(value: number, targets: readonly number[], toleranceMs: number): number {
  const ms = toMs(value);
  const pad = Math.max(0, toMs(toleranceMs));
  let best = ms;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const target of targets) {
    if (!Number.isFinite(target)) continue;
    const gap = Math.abs(toMs(target) - ms);
    if (gap < bestGap) {
      bestGap = gap;
      best = toMs(target);
    }
  }
  return bestGap <= pad ? best : ms;
}

/** 前端 ClipRange → 后端 clip.update 的 ranges 载荷（snake_case，label/reason 为空就不带）。 */
export function toRpcRanges(ranges: readonly ClipRange[] | null | undefined): Array<{
  start_ms: number;
  end_ms: number;
  label?: string;
  reason?: string;
}> {
  return normalizeRanges(ranges).map((row) => {
    const out: { start_ms: number; end_ms: number; label?: string; reason?: string } = {
      start_ms: row.startMs,
      end_ms: row.endMs,
    };
    if (row.label) out.label = row.label;
    if (row.reason) out.reason = row.reason;
    return out;
  });
}

/** 后端 ranges（snake_case，元素可能是 dict 或 [start, end]）→ 前端 ClipRange。坏行直接丢。 */
export function fromRpcRanges(raw: unknown): ClipRange[] {
  if (!Array.isArray(raw)) return [];
  const out: ClipRange[] = [];
  for (const item of raw) {
    if (Array.isArray(item) && item.length >= 2) {
      const startMs = toMs(item[0]);
      const endMs = toMs(item[1]);
      if (endMs > startMs) out.push({ startMs, endMs });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const startMs = toMs(row.start_ms ?? row.startMs);
    const endMs = toMs(row.end_ms ?? row.endMs);
    if (endMs <= startMs) continue;
    out.push(withText<ClipRange>({ startMs, endMs }, row));
  }
  return normalizeRanges(out);
}

/** 后端 notes.dropped_ranges → 前端 DroppedRange。坏行直接丢。 */
export function fromRpcDroppedRanges(raw: unknown): DroppedRange[] {
  if (!Array.isArray(raw)) return [];
  const out: DroppedRange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const startMs = toMs(row.start_ms ?? row.startMs);
    const endMs = toMs(row.end_ms ?? row.endMs);
    if (endMs <= startMs) continue;
    const next: DroppedRange = { startMs, endMs };
    const category = typeof row.category === "string" ? row.category.trim() : "";
    const reason = typeof row.reason === "string" ? row.reason.trim() : "";
    if (category) next.category = category;
    if (reason) next.reason = reason;
    out.push(next);
  }
  return normalizeDroppedRanges(out);
}
