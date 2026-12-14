/**
 * pages/publish/plain-text.ts —— 发布草稿的纯文本提取与字数统计（纯函数）。
 * ---------------------------------------------------------------------------
 * 老草稿的 `content` 存的是 Quill Delta JSON（`[{"insert":"..."}]`）。直接把它塞进
 * 编辑框，用户看到的是一整串 JSON 字面量，而且改不动。extractPlainText 优先吃
 * row_view 已经算好的 `content_text`；没有就安全解析 Delta ops 拼纯文本。
 *
 * 硬规矩：**任何分支都不许把解析失败的原串吐出去**——解析不了就回空串。
 */
import { asRecord, pickString, type Obj } from "../business-shared";

export interface PlainTextResult {
  text: string;
  /** 解析 Delta 时丢掉了富文本属性或非文本 insert；界面据此提示一句。 */
  sanitized: boolean;
}

function fromOps(ops: unknown): PlainTextResult {
  if (!Array.isArray(ops)) return { text: "", sanitized: false };
  let text = "";
  let sanitized = false;
  for (const op of ops) {
    const record = asRecord(op);
    const insert = record.insert;
    if (typeof insert === "string") {
      text += insert;
      if (record.attributes && typeof record.attributes === "object") sanitized = true;
      continue;
    }
    if (insert !== undefined && insert !== null) sanitized = true;
  }
  return { text, sanitized };
}

function inspectDelta(raw: unknown): PlainTextResult | null {
  if (Array.isArray(raw)) return fromOps(raw);
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const first = trimmed.charAt(0);
  if (first !== "[" && first !== "{") return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return fromOps(parsed);
    const record = asRecord(parsed);
    if (Array.isArray(record.ops)) return fromOps(record.ops);
    return { text: "", sanitized: true };
  } catch {
    return { text: "", sanitized: false };
  }
}

/** 优先 content_text；同时检查原始 Delta 是否含富文本属性/非文本块，绝不回原始 JSON 串。 */
export function extractPlainText(note: Obj): PlainTextResult {
  const direct = pickString(note, ["content_text"]);
  const delta = inspectDelta(note.content);
  if (direct) return { text: direct, sanitized: Boolean(delta?.sanitized) };
  if (delta) return delta;
  const raw = note.content;
  if (typeof raw !== "string") return { text: "", sanitized: false };
  const trimmed = raw.trim();
  if (!trimmed) return { text: "", sanitized: false };
  return { text: trimmed, sanitized: false };
}

/** 按 Unicode 码点数标题长度（emoji / 组合字符不被算成半个字）。 */
export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

/** 正文含换行与空白的 Unicode 码点数，与后端门禁 publisher.body_char_count / B 站 cont_len 同口径。 */
export function countBodyChars(text: string): number {
  return Array.from(text.replace(/\r\n/g, "\n")).length;
}
