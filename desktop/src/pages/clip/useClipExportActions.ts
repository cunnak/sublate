/**
 * useClipExportActions.ts —— 切片台导出参数、预设应用、样式同步、版式检测与单条/批量/合并导出 RPC。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";

import type { ClipExportPresetConfig } from "../../../shared/ipc-contract";
import { t } from "../../i18n";
import { localizeBuiltinStyleById } from "../../i18n/catalog-labels";
import { resolveUnknownError } from "../../i18n/error-message";
import { callRawRpc } from "../../system/rpc";
import { asRecord, asRows, pickNumber, pickString } from "../business-shared";
import {
  clampHudDurationSec,
  countMergedChapters,
  DEFAULT_CLIP_HUD_SETTINGS,
  hudLocksPrecise,
  requiresPreciseExport,
  toClipVisualLayout,
  type ClipCandidate,
  type ClipHudSettings,
} from "./clip-logic";
import { STYLE_DEFAULT } from "./clip-page-helpers";

interface UseClipExportActionsInput {
  projectId: string;
  projectIdRef: MutableRefObject<string>;
  candidates: ClipCandidate[];
  selected: ClipCandidate | null;
  checkedIds: string[];
  hasSegments: boolean;
  recommendedHudPosition: string;
  reloadCandidates: () => void;
  reloadExports: () => void;
  watchJob: (id: string, type: string) => void;
  pushMessage: (text: string, tone?: "info" | "success") => void;
  setError: (err: string) => void;
  run: (task: () => Promise<string>) => Promise<void>;
}

export function useClipExportActions({
  projectId,
  projectIdRef,
  candidates,
  selected,
  checkedIds,
  hasSegments,
  recommendedHudPosition,
  reloadCandidates,
  reloadExports,
  watchJob,
  pushMessage,
  setError,
  run,
}: UseClipExportActionsInput) {
  const [hud, setHud] = useState<ClipHudSettings>(DEFAULT_CLIP_HUD_SETTINGS);
  const hudPositionTouchedRef = useRef(false);
  const [layoutBusy, setLayoutBusy] = useState<boolean>(false);
  const detectLayoutSeqRef = useRef(0);
  const [mode, setMode] = useState<string>("precise");
  const [aspect, setAspect] = useState<string>("16x9");
  const [subtitleMode, setSubtitleMode] = useState<string>("none");
  const [stripPunctuation, setStripPunctuation] = useState<boolean>(false);
  const [verticalMode, setVerticalMode] = useState<string>("center");
  const [cropX, setCropX] = useState<number>(0.5);
  const [safeAreaOn, setSafeAreaOn] = useState<boolean>(false);
  const [styleId, setStyleId] = useState<string>(STYLE_DEFAULT);
  const [styleOptions, setStyleOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [skipExported, setSkipExported] = useState<boolean>(false);
  const [outputName, setOutputName] = useState<string>("");
  const [outDir, setOutDir] = useState<string>("");
  const [bgm, setBgm] = useState<string>("");
  const [bgmVolume, setBgmVolume] = useState<number>(25);
  const [bgmDuck, setBgmDuck] = useState<boolean>(true);
  const [fadeMs, setFadeMs] = useState<number>(200);

  const styleIdsRef = useRef<Set<string> | null>(null);
  const styleIdRef = useRef<string>(styleId);
  styleIdRef.current = styleId;

  useEffect(() => {
    detectLayoutSeqRef.current += 1;
    setLayoutBusy(false);
    return () => { detectLayoutSeqRef.current += 1; };
  }, [projectId]);

  useEffect(() => {
    if (hudPositionTouchedRef.current) return;
    if (recommendedHudPosition !== "top_left" && recommendedHudPosition !== "top_right") return;
    setHud((prev) => (prev.position === recommendedHudPosition ? prev : { ...prev, position: recommendedHudPosition }));
  }, [projectId, recommendedHudPosition]);

  useEffect(() => {
    setOutputName("");
  }, [selected?.id]);

  const refreshStyles = useCallback(async (): Promise<void> => {
    try {
      const raw = await callRawRpc("style.list", {});
      const record = asRecord(raw);
      const rows = Array.isArray(raw)
        ? asRows(raw)
        : asRows(record.items).length > 0 ? asRows(record.items) : asRows(record.styles);
      const options = [
        { value: STYLE_DEFAULT, label: t("clip.style.default") },
        ...rows
          .map((row) => ({
            value: pickString(row, ["id"]),
            label: localizeBuiltinStyleById(pickString(row, ["id"]), pickString(row, ["name"]) || pickString(row, ["id"])),
          }))
          .filter((item) => Boolean(item.value)),
      ];
      const ids = new Set(options.map((item) => item.value).filter((value) => value !== STYLE_DEFAULT));
      styleIdsRef.current = ids;
      setStyleOptions(options);
      const current = styleIdRef.current;
      if (current !== STYLE_DEFAULT && !ids.has(current)) {
        styleIdRef.current = STYLE_DEFAULT;
        setStyleId(STYLE_DEFAULT);
        pushMessage(t("clip.style.deletedFallback"), "info");
      }
    } catch {
      /* Keep the last known options when style.list is temporarily unavailable. */
    }
  }, [pushMessage]);

  useEffect(() => {
    void refreshStyles();
    const onRefreshStyles = (): void => { void refreshStyles(); };
    window.addEventListener("focus", onRefreshStyles);
    window.addEventListener("wb:style:changed", onRefreshStyles);
    return () => {
      window.removeEventListener("focus", onRefreshStyles);
      window.removeEventListener("wb:style:changed", onRefreshStyles);
    };
  }, [projectId, refreshStyles]);

  const handleDetectLayout = async (): Promise<void> => {
    if (!projectId || layoutBusy) return;
    const seq = ++detectLayoutSeqRef.current;
    const pid = projectId;
    setLayoutBusy(true);
    try {
      const res = asRecord(await callRawRpc("clip.visual.layout", { project_id: pid, force: true }));
      if (seq !== detectLayoutSeqRef.current || projectIdRef.current !== pid) return;
      const detected = toClipVisualLayout(res.visual_layout);
      if (detected) {
        const pos = detected.recommendedHudPosition;
        if (pos === "top_left" || pos === "top_right") {
          setHud((prev) => ({ ...prev, position: pos }));
          hudPositionTouchedRef.current = false;
        }
        pushMessage(
          detected.summary
            ? t("clip.hud.detectDone", { summary: detected.summary })
            : t("clip.hud.detectDonePlain"),
        );
      } else {
        pushMessage(t("clip.hud.detectDonePlain"));
      }
      reloadCandidates();
    } catch (caught) {
      if (seq !== detectLayoutSeqRef.current || projectIdRef.current !== pid) return;
      setError(resolveUnknownError(caught));
    } finally {
      if (seq === detectLayoutSeqRef.current && projectIdRef.current === pid) setLayoutBusy(false);
    }
  };

  const multiRangeLocked = useMemo(
    () =>
      (selected ? requiresPreciseExport(selected) : false)
      || candidates.some((item) => checkedIds.includes(item.id) && requiresPreciseExport(item)),
    [selected, candidates, checkedIds],
  );
  const hudLocked = hudLocksPrecise(hud);
  const preciseLocked = multiRangeLocked || hudLocked;
  const exportMode = preciseLocked ? "precise" : mode;

  const currentExportConfig = useMemo<ClipExportPresetConfig>(() => ({
    aspect: aspect === "9x16" ? "9x16" : "16x9",
    vertical_mode: (verticalMode || "center") as ClipExportPresetConfig["vertical_mode"],
    crop_x: Math.round(Math.max(0, Math.min(1, cropX)) * 100),
    mode: mode as ClipExportPresetConfig["mode"],
    subtitle_mode: subtitleMode as ClipExportPresetConfig["subtitle_mode"],
    style_id: styleId === STYLE_DEFAULT ? "" : styleId,
    strip_punctuation: stripPunctuation,
    hud_enabled: hud.enabled,
    hud_mode: hud.mode,
    hud_style: hud.style,
    hud_position: hud.position,
    hud_duration_sec: clampHudDurationSec(hud.durationSec),
    loudnorm: hud.loudnorm,
    write_chapters: hud.writeChapters,
    bgm,
    bgm_volume: bgmVolume,
    bgm_duck: bgmDuck,
    fade_ms: fadeMs,
  }), [aspect, verticalMode, cropX, mode, subtitleMode, styleId, stripPunctuation, hud, bgm, bgmVolume, bgmDuck, fadeMs]);

  const applyExportPreset = useCallback((config: ClipExportPresetConfig): void => {
    setAspect(config.aspect);
    setVerticalMode(config.vertical_mode || "center");
    setCropX(Math.max(0, Math.min(1, config.crop_x / 100)));
    setMode(config.mode);
    setSubtitleMode(config.subtitle_mode);
    const requestedStyleId = config.style_id || STYLE_DEFAULT;
    if (
      requestedStyleId !== STYLE_DEFAULT &&
      styleIdsRef.current &&
      !styleIdsRef.current.has(requestedStyleId)
    ) {
      setStyleId(STYLE_DEFAULT);
      pushMessage(t("clip.style.deletedFallback"), "info");
    } else {
      setStyleId(requestedStyleId);
    }
    setStripPunctuation(config.strip_punctuation);
    setHud({
      enabled: config.hud_enabled,
      mode: config.hud_mode,
      style: config.hud_style,
      position: config.hud_position,
      durationSec: clampHudDurationSec(config.hud_duration_sec),
      loudnorm: config.loudnorm,
      writeChapters: config.write_chapters,
    });
    setBgm(config.bgm);
    setBgmVolume(config.bgm_volume);
    setBgmDuck(config.bgm_duck);
    setFadeMs(config.fade_ms);
  }, [pushMessage]);

  const hudExportParams = {
    hud_enabled: hud.enabled,
    hud_mode: hud.mode,
    hud_style: hud.style,
    hud_position: hud.position,
    hud_duration_sec: clampHudDurationSec(hud.durationSec),
    loudnorm: hud.loudnorm,
    write_chapters: hud.writeChapters,
  };

  const pickOutDir = (): void => {
    void (async () => {
      try {
        const raw = asRecord(await callRawRpc("fs.pick", { kind: "dir" }));
        const picked = pickString(raw, ["path"]);
        if (picked) setOutDir(picked);
      } catch (caught: unknown) {
        setError(resolveUnknownError(caught));
      }
    })();
  };

  const exportClip = (): void => {
    if (!selected) return;
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.export", {
        project_id: projectId,
        candidate_id: selected.id,
        mode: exportMode,
        subtitle_mode: subtitleMode,
        aspect,
        vertical_mode: verticalMode,
        crop_x: cropX,
        style_id: styleId === STYLE_DEFAULT ? "" : styleId,
        strip_punctuation: subtitleMode !== "none" && stripPunctuation,
        bgm,
        bgm_volume: bgmVolume / 100,
        bgm_duck: bgmDuck,
        fade_ms: fadeMs,
        ...(outputName.trim() ? { output_name: outputName.trim() } : {}),
        ...(outDir.trim() ? { out_dir: outDir.trim() } : {}),
        ...hudExportParams,
      }));
      const jobId = pickString(asRecord(asRecord(raw).job), ["id"]);
      watchJob(jobId, "clip.export");
      reloadExports();
      return t("clip.export.started");
    });
  };

  const batchExport = (): void => {
    if (checkedIds.length === 0) {
      setError(t("clip.batch.empty"));
      return;
    }
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.export.batch", {
        project_id: projectId,
        candidate_ids: checkedIds,
        mode: exportMode,
        subtitle_mode: subtitleMode,
        aspect,
        vertical_mode: verticalMode,
        crop_x: cropX,
        style_id: styleId === STYLE_DEFAULT ? "" : styleId,
        strip_punctuation: subtitleMode !== "none" && stripPunctuation,
        skip_exported: skipExported,
        bgm,
        bgm_volume: bgmVolume / 100,
        bgm_duck: bgmDuck,
        fade_ms: fadeMs,
        ...(outDir.trim() ? { out_dir: outDir.trim() } : {}),
        ...hudExportParams,
      }));
      const jobs = asRows(raw.jobs);
      for (const job of jobs) {
        watchJob(pickString(job, ["job_id"]), "clip.export");
      }
      const submitted = pickNumber(raw, ["submitted"]) ?? jobs.length;
      const skipped = asRows(raw.skipped).length;
      reloadExports();
      const base = t("clip.batch.submitted", { count: submitted });
      return skipped > 0 ? base + " " + t("clip.batch.skipped", { count: skipped }) : base;
    });
  };

  const mergedExport = (): void => {
    if (!hasSegments) return;
    const ids = checkedIds.length > 0 ? checkedIds : null;
    void run(async () => {
      const raw = asRecord(await callRawRpc("clip.export.merged", {
        project_id: projectId,
        candidate_ids: ids,
        mode: exportMode,
        subtitle_mode: subtitleMode,
        aspect,
        vertical_mode: verticalMode,
        crop_x: cropX,
        style_id: styleId === STYLE_DEFAULT ? "" : styleId,
        strip_punctuation: subtitleMode !== "none" && stripPunctuation,
        bgm,
        bgm_volume: bgmVolume / 100,
        bgm_duck: bgmDuck,
        fade_ms: fadeMs,
        ...(outputName.trim() ? { output_name: outputName.trim() } : {}),
        ...(outDir.trim() ? { out_dir: outDir.trim() } : {}),
        ...hudExportParams,
      }));
      const jobId = pickString(asRecord(raw.job), ["id"]);
      const mergedCount = countMergedChapters(raw.merged_from);
      watchJob(jobId, "clip.export");
      reloadExports();
      return t("clip.merged.started", { count: mergedCount });
    });
  };

  return {
    hud,
    setHud,
    hudPositionTouchedRef,
    layoutBusy,
    mode,
    setMode,
    aspect,
    setAspect,
    subtitleMode,
    setSubtitleMode,
    stripPunctuation,
    setStripPunctuation,
    verticalMode,
    setVerticalMode,
    cropX,
    setCropX,
    safeAreaOn,
    setSafeAreaOn,
    styleId,
    setStyleId,
    styleOptions,
    skipExported,
    setSkipExported,
    outputName,
    setOutputName,
    outDir,
    setOutDir,
    bgm,
    setBgm,
    bgmVolume,
    setBgmVolume,
    bgmDuck,
    setBgmDuck,
    fadeMs,
    setFadeMs,
    multiRangeLocked,
    hudLocked,
    preciseLocked,
    exportMode,
    currentExportConfig,
    applyExportPreset,
    handleDetectLayout,
    pickOutDir,
    exportClip,
    batchExport,
    mergedExport,
  };
}
