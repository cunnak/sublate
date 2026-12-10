/**
 * pages/publish/types.ts —— 发布台的类型与字段真源。
 * ---------------------------------------------------------------------------
 * 字段集合**只**取后端真实支持的那些，来源是 video_workbench/app/service.py：
 *   publish.resolve_video -> { raw, bvid, aid, title, up_name }
 *   publish.preview       -> draft + summary_id / version / note / video / gates / limits
 *   publish.note          -> { note, draft, warnings, video, gates }
 *   publish.list          -> { notes, limits }        （**只回草稿**）
 *   publish.get           -> { note, limits, video, gates }
 *   publish.publish       -> { note, note_id, attempts, url }
 *   publish.records       -> { records, counts, total }
 *   publish.withdraw      -> { note, note_id }
 *   publish.regenerate    -> { draft, part, gates }   （不落库）
 *   publish.delete        -> { removed }
 *
 * 摘要字段（summary）已于 2026-11-07 下线：PublishNoteParams 里它仍是可选参数，
 * 但 build_draft 恒返回空串，_publish_limits 也只回 title。所以这里**没有**摘要输入，
 * 界面上也不再出现摘要输入框与摘要字数上限。
 */
import type { Obj } from "../business-shared";

/** 后端 gate_report 的一道门。items[].text 是给人看的一句话，items[].ok 是它自己的判定。 */
export interface PublishGate {
  id: string;
  label: string;
  status: string;
  reason: string;
  items: Obj[];
}

export interface PublishGates {
  ready: boolean;
  gates: PublishGate[];
}

/** publish.preview / publish.get 里的 video 视图（_publish_video_view）。 */
export interface PublishVideoView {
  bvid: string;
  aid: string;
  platform: string;
  externalId: string;
  sourceKind: string;
  bound: boolean;
}

/** publish.resolve_video 的返回。只读，不写任何东西。 */
export interface PublishResolvedVideo {
  raw: string;
  bvid: string;
  aid: string;
  title: string;
  upName: string;
}

/** 重新生成的范围：all = 标题与正文都重算，title = 只换标题、正文保留用户那份。 */
export type PublishRegeneratePart = "all" | "title";

/** 记录行状态（record_view.status_text 的中文真源在 Python 侧，这里是枚举面）。 */
export type PublishRecordStatus = "draft" | "published" | "withdrawn" | "failed";

/** 正文上限，与 publisher_core.NOTE_BODY_MAX_CHARS 对齐（count_chars 去空白后计数）。 */
export const BODY_MAX_CHARS = 20000;

/** 标题上限兜底：_publish_limits 回什么就用什么，这个只在载荷缺字段时用。 */
export const TITLE_MAX_FALLBACK = 80;

/** 重新生成范围的下拉选项值（顺序即界面顺序）。 */
export const REGENERATE_PARTS: PublishRegeneratePart[] = ["all", "title"];
