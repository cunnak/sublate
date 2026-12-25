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
  "capture.modeLabel.custom": "Custom Pipeline",
  "capture.modeLabel.dirty": "{mode} (adjusted)",
  "dock.sources.importedWithMode": "Imported {imported} (skipped {skipped}, failed {failed}); started \"{mode}\" pipeline",
  "dock.sources.parsedWithMode": "Resolved — ready to download and process",
  "dock.sources.needResolveWithMode": "Resolve the link first, then download and process",
  "capture.import.startAndProcess": "Import and Process",
};
