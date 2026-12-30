/**
 * pages/summary/format.ts —— 总结台结构化渲染与版本行的纯函数。
 * ---------------------------------------------------------------------------
 * 全部是纯函数：输入后端载荷（JsonObject），输出给渲染层用的安全结构。
 *
 * 两条硬规矩：
 *   1. 任何字段都可能是对象 / 数组 / 字符串 / null，**绝不**把对象直接拼进 JSX
 *      （那会渲染出一行 [object Object]）。统一走 safeText / safeLines / safeRows。
 *   2. 不写死文案：这里只吐结构，标题与提示由渲染层用 t() 解析。
 */
import { asRecord, pickNumber, pickString, type Obj } from "../business-shared";

/** 把任意载荷值拍平成一行可显示文本；对象优先取常见文本键，绝不产出 [object Object]。 */
export function safeText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map((item) => safeText(item)).filter((item) => item.length > 0).join(" / ");
  }
  if (typeof value === "object") {
    const record = value as Obj;
    const known = pickString(record, ["text", "title", "reason", "one_line", "label", "name", "t", "detail"]);
    if (known) return known;
    try {
      return JSON.stringify(record);
    } catch {
      return "";
    }
  }
  return "";
}

/** 字符串数组（要点 / 结论 / 备注）：兼容对象项，取不到文本的丢掉。 */
export function safeLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    const single = safeText(value);
    return single ? [single] : [];
  }
  return value.map((item) => safeText(item)).filter((item) => item.length > 0);
}

export interface StructuredRow {
  key: string;
  title: string;
  detail: string;
  href: string;
}

/** 仅放行 http:// 与 https:// 合法链接，拒绝 javascript:/file:/data: 等危险协议。 */
export function safeHttpHref(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : "";
  } catch {
    return "";
  }
}

/** 对象数组（时间线 / 观看顺序 / 分集条目 / 覆盖）：保留标题 + 说明 + 可选链接。 */
export function safeRows(value: unknown, titleKeys: string[], detailKeys: string[]): StructuredRow[] {
  if (!Array.isArray(value)) return [];
  const out: StructuredRow[] = [];
  value.forEach((item, index) => {
    if (typeof item === "string") {
      const text = item.trim();
      if (text) out.push({ key: String(index), title: text, detail: "", href: "" });
      return;
    }
    const record = asRecord(item);
    const title = pickString(record, titleKeys);
    const detail = pickString(record, detailKeys);
    const href = safeHttpHref(pickString(record, ["url", "href", "link"]));
    if (!title && !detail) return;
    out.push({ key: String(index), title: title || detail, detail: title ? detail : "", href });
  });
  return out;
}

/** 模型下拉的显示名：provider_name · model（缺一边就退另一边）。 */
export function modelLabel(row: Obj): string {
  const provider = pickString(row, ["provider_name", "provider"]);
  const model = pickString(row, ["model", "spec"]);
  if (provider && model) return provider + " · " + model;
  return model || provider || "";
}

/** 角色跑几轮打磨；后端没给就按 1 轮算，不猜 3。 */
export function rolePasses(row: Obj): number {
  return pickNumber(row, ["passes"]) ?? 1;
}

/** 版本行的 changed_fields：null = 恢复版不参与比对；数组（可能为空）= 实际差异。 */
export function toChangedFields(value: unknown): Obj[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  return value.map((item) => asRecord(item));
}

/** 这个角色 key 是不是已下线（retired 是裸 key 列表，前端只用 indexOf）。 */
export function isRetiredRole(retired: string[], key: string): boolean {
  return key.length > 0 && retired.indexOf(key) >= 0;
}

/** 退役角色的中文显示名；载荷里没有就退回空串，调用方回落 key。 */
export function retiredRoleLabel(rows: Obj[], key: string): string {
  const found = rows.find((row) => pickString(row, ["key"]) === key);
  return found ? pickString(found, ["display"]) : "";
}

/**
 * 这条 changed_field 是不是「数值没变」的噪音。
 *
 * 后端会把每一项差异都报上来，包括 `字数 7 → 7 字`（重算一遍、四舍五入后一样）
 * 与相似度 100% 这种根本没变的项。版本行把噪音和真实差异混在一起读，
 * 用户会以为这一版改了东西。
 */
export function isNoiseChange(field: Obj): boolean {
  const ratio = pickNumber(field, ["ratio"]);
  if (ratio !== null && ratio >= 0.999) return true;
  const detail = pickString(field, ["detail"]) || pickString(field, ["example"]);
  const pair = /^\s*(\d+)\s*\u2192\s*(\d+)/.exec(detail);
  return Boolean(pair && pair[1] === pair[2]);
}

/** 相似度（0..1）→ 百分比文案；后端给 null 时返回空串。 */
export function ratioText(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "";
  return Math.round(ratio * 100) + "%";
}
