/**
 * ClipSettingsSection.tsx —— 设置页 · 切片与去水（长录播 B+C · Batch 5）。
 * ---------------------------------------------------------------------------
 * 八个字段逐字对应后端 ClipConfig（video_workbench/config.py:490）与它的校验
 * （同文件 :1573–1590）：取值范围直接照抄那一段，界面不自己发明更宽的范围。
 *
 * 写入一律走 **最小嵌套补丁** { clip: { <field>: <value> } }：后端 apply() 是深合并，
 * 整段回写会把没在这一屏上的 clip 字段（vertical_mode / bgm_volume …）一起冲掉。
 */
import { useState, type ReactNode } from "react";

import { t, type I18nKey } from "../../i18n";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { Select } from "../../components/ui/Select";
import { DraftNumberInput } from "./DraftInput";
import { asRecord, ErrorLine, pickNumber, pickString, useAsyncData, type Obj } from "../business-shared";

/** 动态键入口：下拉选项的键是拼出来的，编译期校验不到。静态键一律直接用 t()。 */
function tKey(key: string, vars?: Record<string, string | number>): string {
  return t(key as I18nKey, vars);
}

function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }): ReactNode {
  return (
    <div className="styles__card">
      <span className="styles__card-text">
        <span className="styles__card-title">{title}</span>
        {hint ? <span className="styles__card-hint">{hint}</span> : null}
      </span>
      <span className="styles__card-control">{children}</span>
    </div>
  );
}

const ANALYZE_MODES = ["auto", "chunked", "single"];
const COMPACT_LEVELS = ["light", "standard", "aggressive"];
const CHAPTER_GRANULARITIES = ["compact", "long", "natural"];

export function ClipSettingsSection(): ReactNode {
  const settingsState = useAsyncData(async () => asRecord(await callRawRpc("app.settings.get")), []);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  const clip = asRecord(asRecord(settingsState.data ?? {}).clip);

  /** 只提交这一格；后端深合并，未提交的兄弟字段保持原值。 */
  const patchClip = (patch: Obj): void => {
    setMessage("");
    setError("");
    void callRawRpc("app.settings.put", { values: { clip: patch } })
      .then(() => {
        settingsState.reload();
        setMessage(t("settings.clip.saved"));
      })
      .catch((caught: unknown) => {
        setMessage("");
        setError(t("settings.clip.saveFailed", { message: resolveUnknownError(caught) }));
      });
  };

  const mode = pickString(clip, ["analyze_mode"]) || "auto";
  const level = pickString(clip, ["compact_level"]) || "light";
  const chunkMinutes = pickNumber(clip, ["chunk_minutes"]) ?? 15;
  const chunkOverlap = pickNumber(clip, ["chunk_overlap_seconds"]) ?? 90;
  const minKeep = pickNumber(clip, ["compact_min_keep_seconds"]) ?? 15;
  const minCutGap = pickNumber(clip, ["compact_min_cut_gap_seconds"]) ?? 4;
  const maxRanges = pickNumber(clip, ["compact_max_ranges"]) ?? 10;
  const seamCrossfade = pickNumber(clip, ["seam_crossfade_ms"]) ?? 50;
  const concurrency = pickNumber(clip, ["concurrency"]) ?? 6;
  const granularity = pickString(clip, ["chapter_granularity"]) || "natural";

  return (
    <div className="settings__stack" data-testid="settings-clip">
      {message ? <span className="settings__saved" data-testid="settings-clip-message">{message}</span> : null}
      {error ? <ErrorLine message={error} /> : null}

      <div className="styles__cards">
        <Row title={t("settings.clip.mode.title")} hint={t("settings.clip.mode.hint")}>
          <Select
            value={mode}
            onValueChange={(value) => patchClip({ analyze_mode: value })}
            options={ANALYZE_MODES.map((value) => ({ value, label: tKey("settings.clip.mode." + value) }))}
            ariaLabel={t("settings.clip.mode.title")}
            triggerTestId="settings-clip-mode"
          />
        </Row>
        <Row title={t("settings.clip.concurrency.title")} hint={t("settings.clip.concurrency.hint")}>
          <DraftNumberInput testId="settings-clip-concurrency" value={concurrency} min={1} max={32} onCommit={(next) => patchClip({ concurrency: next })} />
        </Row>
        <Row title={t("settings.clip.chapterGranularity.title")} hint={t("settings.clip.chapterGranularity.hint")}>
          <Select
            value={granularity}
            onValueChange={(value) => patchClip({ chapter_granularity: value })}
            options={CHAPTER_GRANULARITIES.map((value) => ({ value, label: tKey("settings.clip.chapterGranularity." + value) }))}
            ariaLabel={t("settings.clip.chapterGranularity.title")}
            triggerTestId="settings-clip-chapter-granularity"
          />
        </Row>
        <Row title={t("settings.clip.chunkMinutes.title")} hint={t("settings.clip.chunkMinutes.hint")}>
          <DraftNumberInput testId="settings-clip-chunk-minutes" value={chunkMinutes} min={5} max={60} onCommit={(next) => patchClip({ chunk_minutes: next })} />
        </Row>
        <Row title={t("settings.clip.chunkOverlap.title")} hint={t("settings.clip.chunkOverlap.hint")}>
          <DraftNumberInput testId="settings-clip-chunk-overlap" value={chunkOverlap} min={0} max={600} onCommit={(next) => patchClip({ chunk_overlap_seconds: next })} />
        </Row>
        <Row title={t("settings.clip.compactLevel.title")} hint={t("settings.clip.compactLevel.hint")}>
          <Select
            value={level}
            onValueChange={(value) => patchClip({ compact_level: value })}
            options={COMPACT_LEVELS.map((value) => ({ value, label: tKey("settings.clip.compactLevel." + value) }))}
            ariaLabel={t("settings.clip.compactLevel.title")}
            triggerTestId="settings-clip-compact-level"
          />
        </Row>
        <Row title={t("settings.clip.minKeep.title")} hint={t("settings.clip.minKeep.hint")}>
          <DraftNumberInput testId="settings-clip-min-keep" value={minKeep} min={1} max={300} onCommit={(next) => patchClip({ compact_min_keep_seconds: next })} />
        </Row>
        <Row title={t("settings.clip.minCutGap.title")} hint={t("settings.clip.minCutGap.hint")}>
          <DraftNumberInput testId="settings-clip-min-cut-gap" value={minCutGap} min={0} max={60} onCommit={(next) => patchClip({ compact_min_cut_gap_seconds: next })} />
        </Row>
        <Row title={t("settings.clip.maxRanges.title")} hint={t("settings.clip.maxRanges.hint")}>
          <DraftNumberInput testId="settings-clip-max-ranges" value={maxRanges} min={1} max={50} onCommit={(next) => patchClip({ compact_max_ranges: next })} />
        </Row>
        <Row title={t("settings.clip.seamCrossfade.title")} hint={t("settings.clip.seamCrossfade.hint")}>
          <DraftNumberInput testId="settings-clip-seam-crossfade" value={seamCrossfade} min={0} max={300} onCommit={(next) => patchClip({ seam_crossfade_ms: next })} />
        </Row>
      </div>

      {settingsState.error ? <ErrorLine message={settingsState.error} /> : null}
    </div>
  );
}
