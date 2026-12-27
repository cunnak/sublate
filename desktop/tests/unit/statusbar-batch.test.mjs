/**
 * tests/unit/statusbar-batch.test.mjs — Batch B2b frontend unit tests:
 *   - #3 StatusBar & PipelineCard bare English elimination + zh-CN ETA localization
 *   - #8 StatusBar folded pipeline dedup, standalone batch monotonic progress,
 *        running lead preference, MERGE_KEEP heartbeat preservation, and
 *        applyChildToParent batch_total > 1 guard.
 */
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
  if (cond) {
    ok += 1;
    return;
  }
  red += 1;
  fails.push("[" + group + "] " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
}

const server = await createServer({
  root: DESKTOP,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

try {
  const sbJobs = await server.ssrLoadModule("/src/components/statusbar-jobs.ts");
  const statusBar = await server.ssrLoadModule("/src/components/StatusBar.tsx");
  const sem = await server.ssrLoadModule("/src/i18n/semantics.ts");
  const i18n = await server.ssrLoadModule("/src/i18n/index.ts");
  const zh = (await server.ssrLoadModule("/src/i18n/zh-CN.ts")).zhCN;
  const en = (await server.ssrLoadModule("/src/i18n/en-US.ts")).enUS;
  const je = await server.ssrLoadModule("/src/panels/jobs/job-events.ts");
  const pc = await server.ssrLoadModule("/src/panels/jobs/PipelineCard.tsx");

  const prevLocale = i18n.getLocale();
  try {
    // ---------------------------------------------------------------- #3 Localization & Bare English Elimination
    i18n.setLocale("zh-CN");
    {
      check(
        "B2b-#3",
        "StatusBar re-exports toJobEntry pointing to statusbar-jobs",
        statusBar.toJobEntry === sbJobs.toJobEntry,
      );

      check(
        "B2b-#3",
        "zh-CN localizes statusbar.progress.eta and statusbar.progress.eta.none",
        zh["statusbar.progress.eta"] === "剩余 {eta}" &&
          zh["statusbar.progress.eta.none"] === "剩余 --" &&
          en["statusbar.progress.eta"] === "ETA {eta}" &&
          en["statusbar.progress.eta.none"] === "ETA --",
        {
          zhEta: zh["statusbar.progress.eta"],
          zhNone: zh["statusbar.progress.eta.none"],
          enEta: en["statusbar.progress.eta"],
          enNone: en["statusbar.progress.eta.none"],
        },
      );

      const exportEntry = sbJobs.toJobEntry({
        id: "j_exp_1",
        type: "clip.export",
        status: "running",
        stage: "",
        progress: 42,
      });
      const summary = sbJobs.summarizeStatusBarJobs([exportEntry]);
      check(
        "B2b-#3",
        "clip.export with empty stage renders Chinese label via jobKindKey and normalizes 0..100 progress",
        summary !== null &&
          summary.count === 1 &&
          summary.step === zh["jobs.kind.clip.export"] &&
          !summary.step.includes("clip.export") &&
          summary.percent === 42,
        summary,
      );

      const rawStageEntry = sbJobs.toJobEntry({
        id: "j_exp_2",
        type: "clip.export",
        status: "running",
        stage: "clip.export",
        progress: 0.35,
      });
      const rawPipeEntry = sbJobs.toJobEntry({
        id: "j_pipe_raw",
        type: "pipeline.run",
        status: "running",
        stage: "pipeline.run",
        progress: 0.5,
      });
      const rawSplitEntry = sbJobs.toJobEntry({
        id: "j_split_raw",
        type: "subtitle.split",
        status: "running",
        stage: "subtitle.split",
        progress: 0.1,
      });
      check(
        "B2b-#3",
        "StatusBar and localizeJobStage never render raw clip.export / pipeline.run / subtitle.split",
        sbJobs.resolveJobStepLabel(rawStageEntry) === zh["jobs.kind.clip.export"] &&
          sbJobs.resolveJobStepLabel(rawPipeEntry) === zh["jobs.kind.pipeline.run"] &&
          sbJobs.resolveJobStepLabel(rawSplitEntry) === zh["jobs.kind.subtitle.split"] &&
          sem.localizeJobStage("clip.export") === zh["jobs.kind.clip.export"] &&
          sem.localizeJobStage("pipeline.run") === zh["jobs.kind.pipeline.run"] &&
          sem.localizeJobStage("subtitle.split") === zh["jobs.kind.subtitle.split"],
        {
          clipExport: sbJobs.resolveJobStepLabel(rawStageEntry),
          pipelineRun: sbJobs.resolveJobStepLabel(rawPipeEntry),
          subtitleSplit: sbJobs.resolveJobStepLabel(rawSplitEntry),
        },
      );

      const noWordsZh = sem.localizeJobStage("no_word_timestamps");
      check(
        "B2b-#3",
        "no_word_timestamps in localizeJobStage translates to Chinese in zh-CN",
        noWordsZh === zh["job.stage.no_word_timestamps"] && !noWordsZh.includes("no_word_timestamps"),
        noWordsZh,
      );

      const cardHtml = renderToStaticMarkup(
        React.createElement(pc.PipelineCard, {
          job: {
            id: "pipe_hist",
            type: "pipeline.run",
            status: "succeeded",
            progress: 1,
            target_title: "Historical Run",
            result: {
              groups: [
                {
                  group_key: "pj_1",
                  title: "Video 1",
                  project_id: "pj_1",
                  steps: [
                    {
                      step_key: "split",
                      module: "subtitle.split",
                      label: "智能断句",
                      kind: "job",
                      status: "skipped",
                      progress: 1,
                      stage: "no_word_timestamps",
                      error_message: "",
                      job_id: "j_split_1",
                      project_id: "pj_1",
                      can_retry: false,
                      can_cancel: false,
                      retried_standalone: false,
                      step_index: 1,
                      step_total: 1,
                    },
                  ],
                },
              ],
            },
          },
          expanded: true,
          onToggle: () => {},
          onCancel: () => {},
          onResume: () => {},
          onStepCancel: () => {},
          onStepRetry: () => {},
          onStepRerun: () => {},
          onFocusPending: () => {},
          onFocusReview: () => {},
          menu: [],
        }),
      );
      check(
        "B2b-#3",
        "PipelineCard localizes historical step.stage no_word_timestamps instead of leaking raw English",
        cardHtml.includes(zh["job.stage.no_word_timestamps"]) && !cardHtml.includes("no_word_timestamps"),
        cardHtml,
      );

      i18n.setLocale("en-US");
      const noWordsEn = sem.localizeJobStage("no_word_timestamps");
      const clipExportEn = sbJobs.resolveJobStepLabel(exportEntry);
      check(
        "B2b-#3",
        "en-US translates no_word_timestamps and clip.export to readable English without raw tokens or CJK",
        noWordsEn === en["job.stage.no_word_timestamps"] &&
          !noWordsEn.includes("no_word_timestamps") &&
          !/[\u4e00-\u9fff]/.test(noWordsEn) &&
          clipExportEn === en["jobs.kind.clip.export"] &&
          !clipExportEn.includes("clip.export"),
        { noWordsEn, clipExportEn },
      );
      i18n.setLocale("zh-CN");
    }

    // ---------------------------------------------------------------- #8 MERGE_KEEP Heartbeat Preservation
    {
      const initial = sbJobs.toJobEntry({
        id: "j_keep",
        type: "clip.export",
        target_title: "Episode 1",
        status: "queued",
        progress: 0,
        payload: { batch_id: "b_keep", pipeline_id: "pipe_x" },
        result: { child_job_ids: ["c1"] },
        batch_total: 4,
      });
      const updated = sbJobs.upsertJobEntry([initial], {
        id: "j_keep",
        status: "running",
        progress: 0.45,
        stage: "",
        speed: "2.1x",
        eta: "00:12",
      });
      check(
        "B2b-#8",
        "Flat job.updated heartbeat preserves type, targetTitle, payload, result, and batchTotal",
        updated.length === 1 &&
          updated[0].type === "clip.export" &&
          updated[0].targetTitle === "Episode 1" &&
          updated[0].payload?.batch_id === "b_keep" &&
          updated[0].payload?.pipeline_id === "pipe_x" &&
          Array.isArray(updated[0].result?.child_job_ids) &&
          updated[0].batchTotal === 4 &&
          updated[0].status === "running" &&
          updated[0].progress === 0.45 &&
          updated[0].speed === "2.1x" &&
          updated[0].eta === "00:12",
        updated[0],
      );
    }

    // ---------------------------------------------------------------- #8 Pipeline + 9 Children Dedup
    {
      const childIds = Array.from({ length: 9 }, (_, i) => `c_${i + 1}`);
      const pipeline = sbJobs.toJobEntry({
        id: "pipe_9",
        type: "pipeline.run",
        target_title: "Long Lecture",
        status: "running",
        stage: "第 3/4 步 · 导出切片 50%",
        progress: 0.62,
        result: { child_job_ids: childIds },
      });
      const children = childIds.map((id, i) =>
        sbJobs.toJobEntry({
          id,
          type: "clip.export",
          status: i === 0 ? "running" : "queued",
          progress: i === 0 ? 0.74 : 0,
          payload: { pipeline_id: "pipe_9", batch_id: "b_pipe" },
        }),
      );
      const summary = sbJobs.summarizeStatusBarJobs([pipeline, ...children]);
      check(
        "B2b-#8",
        "Pipeline + 9 child clip.export jobs counts as 1 task with pipeline progress (62%, not 10 tasks at 13.6%)",
        summary !== null &&
          summary.count === 1 &&
          summary.percent === 62 &&
          summary.step === "第 3/4 步 · 导出切片 50%",
        summary,
      );

      // Single-item download.batch + 1 download.item also counts as 1 task
      const singleBatch = sbJobs.toJobEntry({
        id: "dl_batch_1",
        type: "download.batch",
        status: "running",
        progress: 0.5,
        batch_total: 1,
      });
      const singleItem = sbJobs.toJobEntry({
        id: "dl_item_1",
        type: "download.item",
        status: "running",
        progress: 0.5,
        stage: "下载中",
      });
      const dlSummary = sbJobs.summarizeStatusBarJobs([singleBatch, singleItem]);
      check(
        "B2b-#8",
        "Single-item download.batch is hidden so StatusBar counts 1 task instead of 2",
        dlSummary !== null && dlSummary.count === 1 && dlSummary.percent === 50,
        dlSummary,
      );
    }

    // ---------------------------------------------------------------- #8 Standalone Batch Monotonic Progress & Lead Selection
    {
      const batchJobs = [
        sbJobs.toJobEntry({
          id: "b1_j1",
          type: "clip.export",
          status: "succeeded",
          progress: 1,
          payload: { batch_id: "b1" },
        }),
        sbJobs.toJobEntry({
          id: "b1_j3",
          type: "clip.export",
          status: "queued",
          progress: 0,
          payload: { batch_id: "b1" },
        }),
        sbJobs.toJobEntry({
          id: "b1_j2",
          type: "clip.export",
          status: "running",
          progress: 0,
          stage: "",
          speed: "3.2x",
          eta: "00:08",
          payload: { batch_id: "b1" },
        }),
        sbJobs.toJobEntry({
          id: "b1_j4",
          type: "clip.export",
          status: "queued",
          progress: 0,
          payload: { batch_id: "b1" },
        }),
      ];
      const summary = sbJobs.summarizeStatusBarJobs(batchJobs);
      check(
        "B2b-#8",
        "Standalone batch of 4 clip.export jobs stays at 25% when job 1 succeeds & job 2 is at 0%, counts as 1, and picks running lead",
        summary !== null &&
          summary.count === 1 &&
          summary.percent === 25 &&
          summary.speed === "3.2x" &&
          summary.eta === "00:08" &&
          summary.step === `${zh["jobs.kind.clip.export"]} 2/4` &&
          !summary.step.includes("clip.export"),
        summary,
      );

      // Advance job 2 to 50% -> (1 + 0.5) / 4 = 37.5%
      const midJobs = sbJobs.upsertJobEntry(batchJobs, { id: "b1_j2", progress: 0.5, stage: "烧录字幕" });
      const midSummary = sbJobs.summarizeStatusBarJobs(midJobs);
      check(
        "B2b-#8",
        "Standalone batch advances smoothly to 37.5% and reflects running stage",
        midSummary !== null &&
          midSummary.count === 1 &&
          midSummary.percent === 37.5 &&
          midSummary.step === "烧录字幕 2/4",
        midSummary,
      );

      // Prefer running standalone job over queued job appearing earlier in list
      const mixed = [
        sbJobs.toJobEntry({ id: "q1", type: "summary.run", status: "queued", progress: 0, stage: "排队" }),
        sbJobs.toJobEntry({ id: "r1", type: "transcribe", status: "running", progress: 0.4, stage: "转录中", speed: "4.0x" }),
      ];
      const mixedSummary = sbJobs.summarizeStatusBarJobs(mixed);
      check(
        "B2b-#8",
        "Overall lead prefers running job over queued job even when queued is first",
        mixedSummary !== null &&
          mixedSummary.count === 2 &&
          mixedSummary.step === "转录中" &&
          mixedSummary.speed === "4.0x" &&
          mixedSummary.percent === 20,
        mixedSummary,
      );
    }

    // ---------------------------------------------------------------- #8 applyChildToParent batch_total > 1 guard
    {
      const parentWithBatchStep = {
        id: "pipe_batch",
        type: "pipeline.run",
        status: "running",
        result: {
          child_job_ids: ["c_exp_1", "c_exp_2", "c_exp_3"],
          groups: [
            {
              group_key: "pj_1",
              title: "Clip 1",
              project_id: "pj_1",
              steps: [
                {
                  step_key: "pj_1|clip.export",
                  module: "clip.export",
                  label: "导出切片",
                  kind: "job",
                  status: "running",
                  progress: 0.67,
                  stage: "第 3/3 条 · 导出中",
                  error_message: "",
                  job_id: "c_exp_3",
                  project_id: "pj_1",
                  can_retry: false,
                  can_cancel: true,
                  retried_standalone: false,
                  step_index: 3,
                  step_total: 3,
                  batch_total: 3,
                },
                {
                  step_key: "pj_1|transcribe",
                  module: "transcribe",
                  label: "语音转录",
                  kind: "job",
                  status: "running",
                  progress: 0.2,
                  stage: "转录中",
                  error_message: "",
                  job_id: "c_tr_1",
                  project_id: "pj_1",
                  can_retry: false,
                  can_cancel: true,
                  retried_standalone: false,
                  step_index: 1,
                  step_total: 3,
                },
              ],
            },
          ],
        },
      };

      const afterChildHeartbeat = je.applyChildToParent([parentWithBatchStep], {
        id: "c_exp_3",
        type: "clip.export",
        status: "running",
        progress: 0.05,
        stage: "准备导出",
      });
      const batchStep = afterChildHeartbeat[0].result.groups[0].steps[0];
      check(
        "B2b-#8",
        "applyChildToParent preserves aggregated progress/status/stage when step.batch_total > 1",
        batchStep.progress === 0.67 &&
          batchStep.status === "running" &&
          batchStep.stage === "第 3/3 条 · 导出中",
        batchStep,
      );

      // Even if a single child in the batch finishes ("succeeded"), do not mark the whole batch step 100% / succeeded
      const afterChildDone = je.applyChildToParent([parentWithBatchStep], {
        id: "c_exp_3",
        type: "clip.export",
        status: "succeeded",
        progress: 1,
        stage: "完成",
      });
      const batchStepAfterDone = afterChildDone[0].result.groups[0].steps[0];
      check(
        "B2b-#8",
        "applyChildToParent does not overwrite batch step status/progress when a batch child succeeds",
        batchStepAfterDone.progress === 0.67 &&
          batchStepAfterDone.status === "running" &&
          batchStepAfterDone.stage === "第 3/3 条 · 导出中",
        batchStepAfterDone,
      );

      // If a batch child fails and step has no error yet, record error_message without clobbering progress/status/stage
      const afterChildFail = je.applyChildToParent([parentWithBatchStep], {
        id: "c_exp_3",
        type: "clip.export",
        status: "failed",
        progress: 0.1,
        stage: "失败",
        error_message: "ffmpeg exited 1",
      });
      const batchStepAfterFail = afterChildFail[0].result.groups[0].steps[0];
      check(
        "B2b-#8",
        "applyChildToParent records first failure error_message on batch step without clobbering aggregated progress/status/stage",
        batchStepAfterFail.error_message === "ffmpeg exited 1" &&
          batchStepAfterFail.progress === 0.67 &&
          batchStepAfterFail.status === "running" &&
          batchStepAfterFail.stage === "第 3/3 条 · 导出中",
        batchStepAfterFail,
      );

      // Non-batch step (no batch_total) still receives child heartbeat normally
      const afterNonBatch = je.applyChildToParent(
        [{ ...parentWithBatchStep, result: { ...parentWithBatchStep.result, child_job_ids: ["c_exp_3", "c_tr_1"] } }],
        {
          id: "c_tr_1",
          type: "transcribe",
          status: "running",
          progress: 0.55,
          stage: "写入字幕",
        },
      );
      const nonBatchStep = afterNonBatch[0].result.groups[0].steps[1];
      check(
        "B2b-#8",
        "applyChildToParent still updates normal (non-batch) step progress and stage",
        nonBatchStep.progress === 0.55 && nonBatchStep.stage === "写入字幕",
        nonBatchStep,
      );
    }
  } finally {
    i18n.setLocale(prevLocale);
  }
} finally {
  await server.close();
}

console.log("ok=" + ok + " red=" + red);
if (fails.length) {
  console.log(fails.join("\n"));
  process.exitCode = 1;
}
