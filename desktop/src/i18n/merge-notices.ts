import { t, type I18nKey } from "./index";

export interface MergeNoticeMatch {
  key: string;
  params: Record<string, string | number>;
}

export function matchMergeNoticeKey(text: string): MergeNoticeMatch | null {
  const raw = String(text ?? "");
  if (!raw) return null;
  const missing = raw.match(/(\d+)\s*个文件不在了/);
  if (missing) return { key: "merge.notice.missing", params: { count: Number(missing[1]) } };
  const broken = raw.match(/(\d+)\s*个文件读不出视频流/);
  if (broken) return { key: "merge.notice.broken", params: { count: Number(broken[1]) } };
  if (raw.includes("至少要两个片段才能合并")) return { key: "merge.notice.tooFew", params: {} };
  if (raw.includes("至少要两个可用片段才能拼接")) return { key: "merge.notice.tooFewUsable", params: {} };
  if (raw.includes("规格不一致，只能精确重编码")) return { key: "merge.notice.specMismatch", params: {} };
  return null;
}

export function localizeMergeNotice(text: string): string {
  const match = matchMergeNoticeKey(text);
  return match ? t(match.key as I18nKey, match.params) : String(text ?? "");
}

