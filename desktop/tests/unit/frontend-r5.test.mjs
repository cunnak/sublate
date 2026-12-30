/**
 * tests/unit/frontend-r5.test.mjs — R5 frontend crash/race/virtual-scroll contract guards.
 * Covers P0-09, P0-10, P1-17, P1-18, P1-19, P2-11, P2-12 static + pure-logic invariants.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
process.chdir(DESKTOP);

let ok = 0;
let red = 0;
const fails = [];
function check(group, name, cond, detail) {
  if (cond) { ok += 1; return; }
  red += 1;
  fails.push("[" + group + "] " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
}
const src = (rel) => fs.readFileSync(path.join(DESKTOP, rel), "utf8");

const server = await createServer({ root: DESKTOP, logLevel: "error", server: { middlewareMode: true, hmr: false }, appType: "custom" });
try {
  const vw = await server.ssrLoadModule("/src/panels/useVirtualWindow.ts");
  const jobsLogic = await server.ssrLoadModule("/src/panels/jobs-logic.ts");
  const jobEvents = await server.ssrLoadModule("/src/panels/jobs/job-events.ts");
  const statusbar = await server.ssrLoadModule("/src/components/statusbar-jobs.ts");
  const zh = (await server.ssrLoadModule("/src/i18n/zh-CN.ts")).zhCN;
  const en = (await server.ssrLoadModule("/src/i18n/en-US.ts")).enUS;
  const errMsg = await server.ssrLoadModule("/src/i18n/error-message.ts");
  const downloadQuality = await server.ssrLoadModule("/src/pages/capture/download-quality.ts");
  const recentMod = await server.ssrLoadModule("/src/pages/capture/RecentDownloadsSection.tsx");

  // ---- P0-09 PublishPage: bound-video effect hoisted before the early return, stale awaits gated
  const pub = src("src/pages/PublishPage.tsx");
  const early = pub.indexOf("if (!projectId) {");
  const head = early > 0 ? pub.slice(0, early) : "";
  check("R5-P009", "bound-video useEffect is declared before the early return", early > 0 && head.includes("boundBvid") && /useEffect\(\(\) => \{[\s\S]*boundBvid/.test(head.slice(-6000)), { early });
  check("R5-P009", "aliveRef and ownerProjectId stale-write gates exist", pub.includes("const aliveRef = useRef(true)") && pub.includes("projectIdRef.current !== ownerProjectId") && pub.includes("aliveRef.current = false"));

  // ---- P0-10 SubtitleTablePanel: request sequence + owner project guards
  const panel = src("src/panels/SubtitleTablePanel.tsx");
  check("R5-P010", "SubtitleTablePanel has loadSeqRef / projectIdRef / rawOwnerProjectIdRef", panel.includes("loadSeqRef") && panel.includes("projectIdRef") && panel.includes("rawOwnerProjectIdRef"));
  check("R5-P010", "stale load results + stale raw results are rejected", panel.includes("loadSeqRef.current") && panel.includes("rawOwnerProjectIdRef.current !== ") && panel.includes("projectIdRef.current !== "));

  // ---- P1-17 virtual window contiguous runs (spacer must sit at its real row offset)
  {
    const res = vw.computeVirtualWindow({ count: 3000, scrollTop: 52500, viewportHeight: 490, rowHeight: 35, overscan: 24, pinnedIndices: [4, 1505, 2992] });
    check("R5-P117", "pinned window yields multiple contiguous runs", Array.isArray(res.runs) && res.runs.length === 3, res.runs);
    let cursor = 0; let okRuns = true;
    for (const run of res.runs) {
      if (run.top !== run.start * 35 || run.spacerBefore !== Math.max(0, run.top - cursor)) okRuns = false;
      cursor = run.end * 35;
    }
    check("R5-P117", "runs conserve top offset + spacerBefore and bottomPad", okRuns && cursor + res.bottomPad === 3000 * 35 && res.topPad === res.runs[0].spacerBefore, { runs: res.runs, bottomPad: res.bottomPad });
    const plain = vw.computeVirtualWindow({ count: 30, scrollTop: 0, viewportHeight: 300, rowHeight: 20 });
    check("R5-P117", "non-virtualized branch emits one full run", plain.runs.length === 1 && plain.runs[0].start === 0 && plain.runs[0].end === 30 && plain.runs[0].spacerBefore === 0);
  }
  const timeline = src("src/panels/TimelinePanel.tsx");
  const m5 = src("src/styles/m5.css");
  check("R5-P117", "legacy DOM playhead cursor is gone (one playhead only)", !timeline.includes("timeline-playhead-line") && !timeline.includes("wb-timeline__cursor") && !m5.includes("wb-timeline__cursor") && timeline.includes("data-testid=\"timeline-playhead\""));
  check("R5-P117", "TimelinePanel candidate seq guard + narrow range key + clampTime stepFwd", timeline.includes("candidateSeqRef") && timeline.includes("selectedCandidateRangeKey") && timeline.includes("clampTime(stepFrame(playheadRef.current, 1, DEFAULT_FPS))"));

  // ---- P1-18 jobs: export prefix order, terminal-status monotonic guards, hidden unsupported actions
  check("R5-P118", "clip.export and merge.export classify as export", jobsLogic.jobBucket({ type: "clip.export" }) === "export" && jobsLogic.jobBucket({ type: "merge.export" }) === "export" && jobsLogic.jobBucket({ type: "clip.export.batch" }) === "export");
  check("R5-P118", "isStaleJobStatusPatch rejects terminal -> active", jobEvents.isStaleJobStatusPatch({ id: "a", status: "succeeded" }, { id: "a", status: "running" }) === true && jobEvents.isStaleJobStatusPatch({ id: "a", status: "running" }, { id: "a", status: "succeeded" }) === false);
  {
    const merged = jobEvents.mergeLoadedJobs([{ id: "a", status: "succeeded" }], [{ id: "a", status: "running" }, { id: "b", status: "running" }]);
    check("R5-P118", "mergeLoadedJobs keeps the terminal row instead of late snapshot", merged.find((r) => r.id === "a").status === "succeeded");
    const after = jobEvents.upsertJob([{ id: "a", status: "succeeded" }], { id: "a", status: "running" });
    check("R5-P118", "upsertJob keeps terminal status on late heartbeat", after[0].status === "succeeded");
    const bar = statusbar.mergeStatusBarList([{ id: "a", status: "succeeded" }], [{ id: "a", status: "running" }]);
    check("R5-P118", "mergeStatusBarList keeps the terminal entry", bar[0].status === "succeeded");
  }
  const jobsPanel = src("src/panels/JobsPanel.tsx");
  check("R5-P118", "JobsPanel hides software-only actions and tracks tombstones", jobsPanel.includes("pauseSupported: false, retrySoftwareSupported: false") && jobsPanel.includes("deletedIdsRef") && jobsPanel.includes("mergeLoadedJobs"));
  check("R5-P118", "statusbar batch denominator is batchTotal-based", src("src/components/statusbar-jobs.ts").includes("batchTotal - activeInBatch.length"));
  check("R5-P118", "use-panel-activity debounces job reloads and filters folded counts", src("src/panels/use-panel-activity.ts").includes("window.setTimeout") && src("src/panels/use-panel-activity.ts").includes("collectFoldedChildIds"));

  // ---- P1-19 SummaryPage flat job.updated + cross-project guards
  const summary = src("src/pages/SummaryPage.tsx");
  check("R5-P119", "SummaryPage job.updated reads flat payload and nested job", summary.includes("const nested = asRecord(payload.job)") && summary.includes("Object.keys(nested).length > 0 ? nested : payload"));
  check("R5-P119", "SummaryPage guards cross-project writes and collection title races", summary.includes("projectIdRef.current !== ownerProjectId") && summary.includes("collectionTitleRef") && summary.includes("setViewVersion(null)"));
  check("R5-P119", "ClipPage / clip candidate hook / clip jobs hook also guard project switches", src("src/pages/ClipPage.tsx").includes("projectIdRef.current !== ownerProjectId") && src("src/pages/clip/useClipCandidateActions.ts").includes("projectIdRef") && src("src/pages/clip/useClipJobsAndEvents.ts").includes("job.deleted"));
  check("R5-P119", "ClipChapterTextCard guards stale loads with projectIdRef", src("src/pages/clip/ClipChapterTextCard.tsx").includes("projectIdRef.current !== ownerProjectId"));

  // ---- P2-11 contract sync + missing error i18n keys + QUALITY_DOWNGRADED consumption
  const extra = src("shared/ipc-contract-extra.ts");
  for (const m of ["app.migration_notice", "app.migration_notice.dismiss", "app.rail.set", "library.delete", "transcribe.cancel"]) {
    check("R5-P211", "contract extra declares method " + m, extra.includes('"' + m + '"'));
  }
  for (const e of ["download.backends.changed", "updater.state"]) check("R5-P211", "contract extra declares event " + e, extra.includes('"' + e + '"'));
  const contract = src("shared/ipc-contract.ts");
  check("R5-P211", "missing params present: clip strip_punctuation, subtitle width, refine model, demo language", contract.includes("strip_punctuation?: boolean") && contract.includes("height?: number; width?: number;") && contract.includes("summary_id?: string; model?: string") && contract.includes("app.demo.import\": { params?: { language?: string }"));
  const errKeys = ["CONFLICT","AUTH_REQUIRED","DEPENDENCY_MISSING","PROCESS_FAILED","LLM_ERROR","LLM_FORBIDDEN","LLM_EMPTY","LLM_BAD_RESPONSE","LLM_AUTH","LLM_RATE_LIMIT","LLM_BAD_REQUEST","LLM_UPSTREAM","LLM_TIMEOUT","LLM_FAILED","BILI_ERROR","QUALITY_DOWNGRADED","GEO_BLOCKED","RATE_LIMITED","NETWORK","IO","ALL_FAILED","INTERRUPTED","UNSUPPORTED","CACHE_ERROR","TRANSCRIBE_ENGINE"];
  check("R5-P211", "all 25 previously missing err.<CODE> i18n keys exist in zh-CN and en-US", errKeys.every((c) => Boolean(zh["err." + c]) && Boolean(en["err." + c]) && !/[\u4e00-\u9fff]/.test(en["err." + c])), errKeys.filter((c) => !zh["err." + c] || !en["err." + c]));
  check("R5-P211", "QUALITY_DOWNGRADED now resolves to its localized template", errMsg.resolveRpcError({ code: "QUALITY_DOWNGRADED" }).includes("画质低于请求档位"));
  check("R5-P211", "CapturePage listens to download.backends.changed and job.deleted, and prunes recent jobs", src("src/pages/CapturePage.tsx").includes('name === "download.backends.changed"') && src("src/pages/CapturePage.tsx").includes('name === "job.deleted"') && src("src/pages/CapturePage.tsx").includes("setRecentJobs((rows) => rows.filter"));

  // ---- P2-12 SubtitlePage autosave errors, lastSavedSegmentsRef undo snapshot, visible keymap nav, FindReplaceBar guard
  const sub = src("src/pages/SubtitlePage.tsx");
  check("R5-P212", "SubtitlePage tracks lastSavedSegmentsRef and uses it for undo before snapshots", sub.includes("lastSavedSegmentsRef") && sub.includes("const before = lastSavedSegmentsRef.current.map"));
  check("R5-P212", "SubtitlePage autosave catch surfaces error and keeps dirty true", /catch\(\(caught: unknown\) => \{\s*if \(aliveRef\.current && projectIdRef\.current === sentProjectId\) setError\(resolveUnknownError\(caught\)\);\s*\}\)/.test(sub.replace(/\n/g, " ").replace(/\s+/g, " ")));
  const keymap = src("src/pages/subtitle/useSubtitleKeymap.ts");
  check("R5-P212", "keymap nav uses visibleSegments and SubtitlePage passes it", keymap.includes("visibleSegments") && sub.includes("visibleSegments: visible.map"));
  check("R5-P212", "FindReplaceBar has projectIdRef stale-request guard", src("src/pages/subtitle/FindReplaceBar.tsx").includes("projectIdRef") && src("src/pages/subtitle/FindReplaceBar.tsx").includes("projectIdRef.current !== ownerProjectId"));

  // ---- v1.8.0 review must-fix #1-2: StrictMode aliveRef re-arms; every run() task body re-checks owner after await
  const strictAt = pub.indexOf("aliveRef.current = true;");
  const strictNear = strictAt > 0 ? pub.slice(strictAt - 100, strictAt + 260) : "";
  check("R5-REV1", "PublishPage effect sets aliveRef true on every StrictMode mount", strictAt > 0 && strictNear.includes("useEffect") && strictNear.includes("return () =>") && strictNear.includes("aliveRef.current = false;"));
  check("R5-REV1", "PublishPage no longer has the cleanup-only aliveRef effect", !pub.includes("useEffect(() => () => {\n    aliveRef.current = false;"));
  const runTaskNames = ["saveDraft", "bindVideo", "regenerate", "removeDraft", "confirmWithdraw", "confirmPublish"];
  const runTaskGuards = runTaskNames.every((name) => {
    const start = pub.indexOf("const " + name + " =");
    const next = pub.indexOf("\n  const ", start + 1);
    const block = pub.slice(start, next > start ? next : start + 2000);
    return block.includes("const ownerProjectId = projectIdRef.current;") && block.includes('if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";');
  });
  check("R5-REV2", "all six PublishPage run() task bodies capture owner and guard every post-await setter", runTaskGuards);
  check("R5-REV2", "PublishPage finally blocks check aliveRef before setBinding/setPublishing(false)", pub.includes("if (aliveRef.current) setBinding(false)") && pub.includes("if (aliveRef.current) setPublishing(false)"));

  // ---- v1.8.0 review must-fix #3: SubtitleTablePanel onOptimize cross-project guard
  const optStart = panel.indexOf("const onOptimize =");
  const optBlock = panel.slice(optStart, panel.indexOf("const onToggleKey", optStart));
  const optGuards = optBlock.split("if (projectIdRef.current !== ownerProjectId) return;").length - 1;
  check("R5-REV3", "onOptimize pre-checks raw owner, captures owner, and guards then/catch", optBlock.includes("if (rawOwnerProjectIdRef.current !== projectIdRef.current) return;") && optBlock.includes("const ownerProjectId = projectIdRef.current;") && optGuards >= 2);

  // ---- v1.8.0 review must-fix #4: lastSavedSegmentsRef only from the owning, living project
  check("R5-REV4", "flushDirtyNow only stores lastSavedSegments after owner/alive check", sub.includes("if (aliveRef.current && projectIdRef.current === ownerProjectId) lastSavedSegmentsRef.current = rows;"));
  check("R5-REV4", "save returns before snapshot/dirty work when project changed or unmounted", sub.includes('if (!aliveRef.current || projectIdRef.current !== ownerProjectId) return "";\n      lastSavedSegmentsRef.current = after;'));
  check("R5-REV4", "autosave then only stores lastSavedSegments for the sent project", sub.includes("if (!aliveRef.current || projectIdRef.current !== sentProjectId) return;\n          lastSavedSegmentsRef.current = payload;"));

  // ---- v1.8.0 review must-fix #5: real UI consumption of quality_downgraded/source_capped
  const dq = downloadQuality.downloadQualityNoticeOf({ items: [{ quality_requested: "1080P", quality_actual: "480P", quality_downgraded: true, source_capped: false, quality_message: "warn" }] });
  check("R5-REV5", "download-quality helper maps quality_downgraded", Boolean(dq) && dq.kind === "downgraded" && dq.count === 1 && dq.requested === "1080P" && dq.actual === "480P");
  const dq2 = downloadQuality.downloadQualityNoticeOf({ items: [{ quality_requested: "1080P", quality_actual: "480P", quality_downgraded: false, source_capped: true }] });
  check("R5-REV5", "download-quality helper maps source_capped", Boolean(dq2) && dq2.kind === "source_capped");
  check("R5-REV5", "download-quality helper is null for clean results", downloadQuality.downloadQualityNoticeOf({ items: [{ quality_downgraded: false, source_capped: false }] }) === null);
  const rdsSource = src("src/pages/capture/RecentDownloadsSection.tsx");
  check("R5-REV5", "RecentDownloadsSection reads the helper and renders both localized badges", rdsSource.includes("const qualityNotice = downloadQualityNoticeOf(resultOf(job));") && rdsSource.includes('t("capture.recent.quality.downgraded"') && rdsSource.includes('t("capture.recent.quality.sourceCapped"'));
  check("R5-REV5", "zh/en quality i18n keys exist and en has no CJK", Boolean(zh["capture.recent.quality.downgraded"]) && Boolean(zh["capture.recent.quality.sourceCapped"]) && Boolean(en["capture.recent.quality.downgraded"]) && !/[\u4e00-\u9fff]/.test(en["capture.recent.quality.downgraded"]));
  const qualityJob = { id: "j-quality", status: "succeeded", type: "download.batch", target_title: "Q", payload: {}, result: { total: 1, ok: 1, quality: "1080P", items: [{ quality_requested: "1080P", quality_actual: "480P", quality_downgraded: true, source_capped: false, quality_message: "warn" }] } };
  let qualityHtml = "";
  try { qualityHtml = renderToStaticMarkup(React.createElement(recentMod.RecentDownloadsSection, { rows: [qualityJob], backends: null, loading: false, busyId: "", onRetry: () => {}, onRefresh: () => {}, jobs: [], onRunMode: () => {} })); } catch (error) { qualityHtml = "SSR_ERROR:" + String(error); }
  check("R5-REV5", "RecentDownloadsSection actually renders the quality badge in SSR", qualityHtml.includes('data-testid="capture-recent-quality-j-quality"') && (qualityHtml.includes("画质降级") || qualityHtml.includes("Quality downgraded")), qualityHtml.slice(0, 500));
  check("R5-REV5", "worker and batch source surface fields", src("../video_workbench/workers/download_worker.py").includes('"quality_downgraded": bool(decision.get("quality_downgraded"))') && src("../video_workbench/workers/batch_worker.py").includes('"quality_downgraded": bool(child.get("quality_downgraded"))'));

  // ---- v1.8.0 polish: index alignment and tombstones bounded
  const upa = src("src/panels/use-panel-activity.ts");
  check("R5-POLISH", "use-panel-activity iterates normalized jobRows instead of indexing raw rows", upa.includes("for (const job of jobRows)") && !upa.includes("jobRows[index]") && !upa.includes("rows[index]"));
  check("R5-POLISH", "deletedIdsRef tombstones prune oldest past 500 in both panels", jobsPanel.includes("deletedIdsRef.current.size > 500") && src("src/components/StatusBar.tsx").includes("deletedIdsRef.current.size > 500"));
} finally {
  await server.close();
}
console.log("ok=" + ok + " red=" + red);
if (fails.length) { console.log(fails.join("\n")); process.exitCode = 1; }
