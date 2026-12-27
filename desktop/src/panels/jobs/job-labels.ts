/**
 * job-labels.ts —— 任务类型 → 界面词条（Sublate Parity 批次 1 · #17）。
 * ---------------------------------------------------------------------------
 * 映射表逐条抄自 `video_workbench/web/js/app.js` 的 `JOB_TYPE_LABELS`（24 个真实
 * type + 历史别名）。界面**不许直接显示后端英文枚举**：认不出的类型回落
 * `jobs.type.unknown`（「任务」），而不是把 `mystery.type` 摆给用户。
 *
 * 为什么单独一个文件：任务行（`JobsPanel`）与流水线步骤（`PipelineCard`）都要用，
 * 放两边就会有两份映射，后端加一个 type 必有一边漏。
 */
import type { I18nKey } from "../../i18n";

const KIND_KEYS: Readonly<Record<string, I18nKey>> = {
  "download.item": "jobs.kind.download.item",
  "download.batch": "jobs.kind.download.batch",
  "media.proxy": "jobs.kind.media.proxy",
  transcribe: "jobs.kind.transcribe",
  "transcribe.run": "jobs.kind.transcribe",
  "subtitle.optimize": "jobs.kind.subtitle.optimize",
  "subtitle.split": "jobs.kind.subtitle.split",
  "subtitle.translate": "jobs.kind.subtitle.translate",
  "subtitle.export": "jobs.kind.subtitle.export",
  "summary.run": "jobs.kind.summary.run",
  "summary.export": "jobs.kind.summary.export",
  "summary.collection": "jobs.kind.summary.collection",
  "publish.note": "jobs.kind.publish.note",
  "clip.analyze": "jobs.kind.clip.analyze",
  "clip.candidates": "jobs.kind.clip.analyze",
  "clip.review": "jobs.kind.clip.review",
  "clip.focus": "jobs.kind.clip.focus",
  "clip.copy": "jobs.kind.clip.copy",
  "clip.export": "jobs.kind.clip.export",
  "clip.compact": "jobs.kind.clip.compact",
  "clip.highlights": "jobs.kind.clip.highlights",
  "clip.refine": "jobs.kind.clip.refine",
  "clip.cover": "jobs.kind.clip.cover",
  "clip.chapters.text": "jobs.kind.clip.chapters.text",
  "clip.deliver": "jobs.kind.clip.deliver",
  "video.export": "jobs.kind.video.export",
  "merge.run": "jobs.kind.merge.run",
  "pipeline.run": "jobs.kind.pipeline.run",
  "model.download": "jobs.kind.model.download",
  "runtime.install": "jobs.kind.runtime.install",
  "bbdown.install": "jobs.kind.bbdown.install",
  "cuda.install": "jobs.kind.cuda.install",
  "transcribe.cuda.install": "jobs.kind.cuda.install",
  "dev.demo": "jobs.kind.dev.demo",
};

/** 是否属于已知的后端 job type 枚举。 */
export function isKnownJobKind(type: string): boolean {
  return Object.prototype.hasOwnProperty.call(KIND_KEYS, String(type ?? "").trim());
}

/** 后端 job type → 词条 key；认不出的回落「任务」。 */
export function jobKindKey(type: string): I18nKey {
  return KIND_KEYS[String(type ?? "").trim()] ?? "jobs.type.unknown";
}
