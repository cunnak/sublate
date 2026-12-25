import type { I18nKey } from "./zh-CN";
import { enUSShell } from "./en-US-shell";
import { enUSPages } from "./en-US-pages";
import { enUSPhase3 } from "./en-US-phase3";

export const enUS: Record<I18nKey, string> = {
  ...enUSShell,
  ...enUSPages,
  ...enUSPhase3,
  "capture.enqueueAndProcess": "Download and Process",
  "capture.enqueue.doneWithMode": "Task submitted (Download + {mode}); check progress in Jobs",
  "clip.chapters.overLimitWarn": "Currently {current} chapters, exceeding the Bilibili {max}-chapter limit by {over}",
  "clip.chapters.compact": "Merge to ≤{max} chapters",
  "clip.chapters.compacting": "Merging chapters…",
  "clip.chapters.compactDone": "Merged {merged} adjacent chapter pairs; within the limit now",
  "clip.chapters.compactPartial": "Merged {merged} adjacent chapter pairs; {remaining} chapters still exceed the limit (locked or cross-parent items need manual handling)",
  "clip.hud.detectLayout": "Detect layout safe area",
  "clip.hud.detectingLayout": "Detecting…",
  "clip.hud.detectDone": "Layout suggestion applied: {summary}",
  "clip.hud.detectDonePlain": "Layout detection complete",
  "clip.refine.statusVisionShort": "Vision refined",
  "clip.refine.statusStaticShort": "Static skipped",
  "clip.refineInfo.statusVision": "Vision refined",
  "clip.refineInfo.statusStatic": "Static skipped · cover frame picked",
  "clip.refineInfo.statusNone": "Not visually refined",
  "clip.refineInfo.bestCover": "Best cover frame: {time}",
  "clip.refineInfo.terms": "Visual terms: {terms}",
  "clip.refineInfo.summary": "Visual summary: {summary}",
  "capture.modeLabel.custom": "Custom Pipeline",
  "capture.modeLabel.dirty": "{mode} (adjusted)",
  "dock.sources.importedWithMode": "Imported {imported} (skipped {skipped}, failed {failed}); started \"{mode}\" pipeline",
  "dock.sources.parsedWithMode": "Resolved — ready to download and process",
  "dock.sources.needResolveWithMode": "Resolve the link first, then download and process",
  "capture.import.startAndProcess": "Import and Process",
};
