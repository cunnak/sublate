/**
 * tests/unit/jobs-b2a.test.mjs — Batch B2a frontend unit tests:
 *   - #2 Active Tab ("进行中"), pipeline folding, single-batch hiding, export in More
 *   - #7 Single job delete, bulk clear terminal flags, context menu delete, job.deleted event removal
 *   - #9 Sub-job rerun (standalone rows + pipeline steps with/without job_id + manual gate exclusion)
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
  const jl = await server.ssrLoadModule("/src/panels/jobs-logic.ts");
  const jh = await server.ssrLoadModule("/src/panels/jobs/jobs-helpers.ts");
  const je = await server.ssrLoadModule("/src/panels/jobs/job-events.ts");
  const qm = await server.ssrLoadModule("/src/panels/queue-menu.ts");
  const pc = await server.ssrLoadModule("/src/panels/jobs/PipelineCard.tsx");
  const cm = await server.ssrLoadModule("/src/panels/jobs/JobsClearMenu.tsx");
  const zh = (await server.ssrLoadModule("/src/i18n/zh-CN.ts")).zhCN;
  const en = (await server.ssrLoadModule("/src/i18n/en-US.ts")).enUS;

  // ---------------------------------------------------------------- #2 Active Tab
  {
    const primary = Array.from(jl.JOB_PRIMARY_TAB_IDS);
    const more = Array.from(jl.JOB_MORE_TAB_IDS);
    check(
      "B2a-#2",
      "Primary tabs are [all, active, download, clip] and export moved into More",
      JSON.stringify(primary) === JSON.stringify(["all", "active", "download", "clip"]) &&
        JSON.stringify(more) === JSON.stringify(["transcribe", "subtitle", "summary", "merge", "export", "system"]) &&
        jl.isJobMoreTab("export") === true &&
        jl.isJobMoreTab("active") === false,
      { primary, more },
    );

    const tabIds = jh.JOB_TABS.map((t) => t.id);
    check(
      "B2a-#2",
      "JOB_TABS places active immediately after all",
      tabIds[0] === "all" && tabIds[1] === "active" && tabIds.length === 10,
      tabIds,
    );

    const sampleJobs = [
      { id: "pipe_run", type: "pipeline.run", status: "running", result: { child_job_ids: ["child_dl"] } },
      { id: "child_dl", type: "download.item", status: "running", payload: { pipeline_id: "pipe_run" } },
      { id: "child_tr", type: "transcribe", status: "queued", payload: { pipeline_id: "pipe_run" } },
      { id: "pipe_wait_merge", type: "pipeline.run", status: "running", result: { waiting_merge: true } },
      { id: "pipe_wait_review", type: "pipeline.run", status: "running", result: { waiting_review: true } },
      { id: "pipe_done", type: "pipeline.run", status: "succeeded", result: { child_job_ids: ["child_done"] } },
      { id: "child_done", type: "clip.export", status: "succeeded", payload: { pipeline_id: "pipe_done" } },
      { id: "batch_single", type: "download.batch", status: "running", batch_total: 1 },
      { id: "batch_multi", type: "download.batch", status: "running", batch_total: 3 },
      { id: "solo_q", type: "summary.run", status: "queued" },
      { id: "solo_fail", type: "subtitle.export", status: "failed" },
      { id: "solo_cancel", type: "clip.analyze", status: "canceled" },
    ];

    const activeIds = jl.filterJobsByTab(sampleJobs, "active").map((j) => j.id);
    check(
      "B2a-#2",
      "filterJobsByTab(active) folds pipeline children, hides single-batch, keeps running/queued/waiting_*",
      JSON.stringify(activeIds) ===
        JSON.stringify(["pipe_run", "pipe_wait_merge", "pipe_wait_review", "batch_multi", "solo_q"]),
      activeIds,
    );

    const counts = jl.countByTab(sampleJobs);
    check(
      "B2a-#2",
      "countByTab.active matches folded active count and countByTab.export still counts export jobs",
      counts.active === activeIds.length &&
        counts.all === jl.filterJobsByTab(sampleJobs, "all").length &&
        counts.export === 2 &&
        counts.clip === 1,
      counts,
    );
  }

  // ---------------------------------------------------------------- #7 Delete / Clear / job.deleted
  {
    check(
      "B2a-#7",
      "status predicates classify active vs terminal cleanly",
      jl.isActiveJobStatus("running") &&
        jl.isActiveJobStatus("queued") &&
        !jl.isActiveJobStatus("succeeded") &&
        !jl.isTerminalJobStatus("running") &&
        !jl.isTerminalJobStatus("queued") &&
        ["succeeded", "done", "completed", "success", "failed", "canceled"].every((s) => jl.isTerminalJobStatus(s)) &&
        jl.isFailedOrCanceledJobStatus("failed") &&
        jl.isFailedOrCanceledJobStatus("canceled") &&
        !jl.isFailedOrCanceledJobStatus("succeeded"),
    );

    const runningPipeWithSucceededChild = [
      { id: "p1", type: "pipeline.run", status: "running", result: { child_job_ids: ["c1"] } },
      { id: "c1", type: "transcribe", status: "succeeded", payload: { pipeline_id: "p1" } },
    ];
    const flagsRunning = jh.summarizeTerminalFlags(runningPipeWithSucceededChild);
    check(
      "B2a-#7",
      "summarizeTerminalFlags ignores folded succeeded child of a running pipeline",
      flagsRunning.hasTerminal === false && flagsRunning.hasFailedOrCanceled === false,
      flagsRunning,
    );

    const flagsDoneOnly = jh.summarizeTerminalFlags([{ id: "j1", type: "transcribe", status: "succeeded" }]);
    const flagsFailed = jh.summarizeTerminalFlags([
      { id: "j1", type: "transcribe", status: "succeeded" },
      { id: "j2", type: "clip.analyze", status: "failed" },
    ]);
    const flagsHiddenSingleBatchDone = jh.summarizeTerminalFlags([
      { id: "b1", type: "download.batch", status: "succeeded", batch_total: 1 },
    ]);
    const flagsHiddenSingleBatchFail = jh.summarizeTerminalFlags([
      { id: "b2", type: "download.batch", status: "failed", batch_total: 1 },
    ]);
    check(
      "B2a-#7",
      "summarizeTerminalFlags distinguishes terminal-only vs failed/canceled and includes hidden single-batch terminal rows",
      flagsDoneOnly.hasTerminal === true &&
        flagsDoneOnly.hasFailedOrCanceled === false &&
        flagsFailed.hasTerminal === true &&
        flagsFailed.hasFailedOrCanceled === true &&
        flagsHiddenSingleBatchDone.hasTerminal === true &&
        flagsHiddenSingleBatchDone.hasFailedOrCanceled === false &&
        flagsHiddenSingleBatchFail.hasTerminal === true &&
        flagsHiddenSingleBatchFail.hasFailedOrCanceled === true,
      { flagsDoneOnly, flagsFailed, flagsHiddenSingleBatchDone, flagsHiddenSingleBatchFail },
    );

    const rows = [
      { id: "p1", type: "pipeline.run", status: "succeeded" },
      { id: "c1", type: "transcribe", status: "succeeded" },
      { id: "j2", type: "download.item", status: "running" },
    ];
    const afterDelete = je.removeDeletedJobs(rows, ["p1", "c1"]);
    check(
      "B2a-#7",
      "removeDeletedJobs removes deleted parent+child IDs immutably",
      JSON.stringify(afterDelete.map((r) => r.id)) === JSON.stringify(["j2"]) && rows.length === 3,
      afterDelete,
    );
    check(
      "B2a-#7",
      "removeDeletedJobs handles empty/null ids gracefully",
      je.removeDeletedJobs(rows, []).length === 3 && je.removeDeletedJobs(rows, null).length === 3,
    );

    const deletedCalls = [];
    const retriedCalls = [];
    const deps = {
      onRetry: (id) => retriedCalls.push(id),
      onRetrySoftware: () => {},
      onPause: () => {},
      onResume: () => {},
      onCancel: () => {},
      onDelete: (id) => deletedCalls.push(id),
      onResult: () => {},
    };
    const menuOpts = { pauseSupported: false, retrySoftwareSupported: true };

    const activeMenu = qm.buildJobsMenu({ id: "j_run", title: "x", status: "running", type: "transcribe" }, deps, menuOpts);
    const queuedMenu = qm.buildJobsMenu({ id: "j_q", title: "x", status: "queued", type: "transcribe" }, deps, menuOpts);
    const doneMenu = qm.buildJobsMenu({ id: "j_ok", title: "x", status: "succeeded", type: "transcribe" }, deps, menuOpts);
    const failMenu = qm.buildJobsMenu({ id: "j_fail", title: "x", status: "failed", type: "transcribe" }, deps, menuOpts);
    const pipeDoneMenu = qm.buildJobsMenu({ id: "p_ok", title: "x", status: "succeeded", type: "pipeline.run" }, deps, menuOpts);

    const findEntry = (menu, id) => menu.find((e) => e && typeof e === "object" && e.id === id);
    check(
      "B2a-#7",
      "buildJobsMenu omits jobs.delete on running/queued jobs",
      !findEntry(activeMenu, "jobs.delete") && !findEntry(queuedMenu, "jobs.delete"),
    );
    const doneDelete = findEntry(doneMenu, "jobs.delete");
    const failDelete = findEntry(failMenu, "jobs.delete");
    const pipeDelete = findEntry(pipeDoneMenu, "jobs.delete");
    doneDelete?.onSelect?.();
    pipeDelete?.onSelect?.();
    check(
      "B2a-#7",
      "buildJobsMenu exposes danger jobs.delete on terminal jobs and invokes onDelete",
      Boolean(doneDelete?.danger && failDelete?.danger && pipeDelete?.danger) &&
        JSON.stringify(deletedCalls) === JSON.stringify(["j_ok", "p_ok"]) &&
        findEntry(doneMenu, "jobs.cancel")?.disabled === true &&
        findEntry(failMenu, "jobs.cancel")?.disabled === true,
      { deletedCalls },
    );

    const clearDisabledHtml = renderToStaticMarkup(
      React.createElement(cm.JobsClearMenu, {
        hasTerminal: false,
        hasFailedOrCanceled: false,
        onClear: () => {},
      }),
    );
    const clearEnabledHtml = renderToStaticMarkup(
      React.createElement(cm.JobsClearMenu, {
        hasTerminal: true,
        hasFailedOrCanceled: true,
        onClear: () => {},
      }),
    );
    check(
      "B2a-#7",
      "JobsClearMenu renders jobs-clear disabled when no terminal jobs and enabled when terminal jobs exist",
      clearDisabledHtml.includes('data-testid="jobs-clear"') &&
        clearDisabledHtml.includes("disabled") &&
        clearEnabledHtml.includes('data-testid="jobs-clear"') &&
        !clearEnabledHtml.includes("disabled"),
      { clearDisabledHtml, clearEnabledHtml },
    );

    // #9 context menu rerun checks
    const doneRerun = findEntry(doneMenu, "jobs.rerun");
    const failRetry = findEntry(failMenu, "jobs.retry");
    doneRerun?.onSelect?.();
    failRetry?.onSelect?.();
    check(
      "B2a-#9",
      "buildJobsMenu exposes enabled jobs.rerun on standalone succeeded jobs, jobs.retry on failed, no rerun on pipeline.run",
      Boolean(doneRerun && !doneRerun.disabled) &&
        Boolean(failRetry && !failRetry.disabled) &&
        !findEntry(pipeDoneMenu, "jobs.rerun") &&
        JSON.stringify(retriedCalls) === JSON.stringify(["j_ok", "j_fail"]),
      { retriedCalls },
    );
  }

  // ---------------------------------------------------------------- #9 Sub-job Rerun Button
  {
    const mkStep = (overrides) => ({
      step_key: "s1",
      module: "transcribe",
      label: "Transcribe",
      kind: "transcribe",
      status: "pending",
      progress: 0,
      stage: "",
      error_message: "",
      job_id: "",
      project_id: "pj_1",
      can_retry: false,
      can_cancel: false,
      retried_standalone: false,
      step_index: 1,
      step_total: 3,
      ...overrides,
    });

    check(
      "B2a-#9",
      "stepActionOf preserves waiting_merge / waiting_review / cancel / retry-step",
      jl.stepActionOf(mkStep({ status: "waiting_merge" })) === "merge" &&
        jl.stepActionOf(mkStep({ status: "waiting_review" })) === "review" &&
        jl.stepActionOf(mkStep({ status: "running", job_id: "j1" })) === "cancel" &&
        jl.stepActionOf(mkStep({ status: "queued", job_id: "j1" })) === "cancel" &&
        jl.stepActionOf(mkStep({ status: "running", job_id: "" })) === null &&
        jl.stepActionOf(mkStep({ status: "failed", job_id: "j1" })) === "retry-step" &&
        jl.stepActionOf(mkStep({ status: "canceled", job_id: "j1" })) === "retry-step" &&
        jl.stepActionOf(mkStep({ status: "failed", job_id: "" })) === null,
    );

    check(
      "B2a-#9",
      "stepActionOf returns rerun-step for succeeded with job_id and executable skipped/succeeded without job_id",
      jl.stepActionOf(mkStep({ status: "succeeded", job_id: "j_ok", project_id: "" })) === "rerun-step" &&
        jl.stepActionOf(mkStep({ status: "skipped", job_id: "", module: "transcribe", project_id: "pj_1" })) === "rerun-step" &&
        jl.stepActionOf(mkStep({ status: "skipped", job_id: "", module: "summary.run", project_id: "pj_1" })) === "rerun-step" &&
        jl.stepActionOf(mkStep({ status: "succeeded", job_id: "", module: "clip.analyze", project_id: "pj_1" })) === "rerun-step",
    );

    check(
      "B2a-#9",
      "stepActionOf excludes manual gates (clip.review, merge.run), download.batch (even with job_id), and missing project_id",
      jl.stepActionOf(mkStep({ status: "skipped", job_id: "", module: "clip.review", project_id: "pj_1" })) === null &&
        jl.stepActionOf(mkStep({ status: "skipped", job_id: "", module: "merge.run", project_id: "pj_1" })) === null &&
        jl.stepActionOf(mkStep({ status: "skipped", job_id: "", module: "download.batch", project_id: "pj_1" })) === null &&
        jl.stepActionOf(mkStep({ status: "succeeded", job_id: "j_gate", module: "clip.review", project_id: "pj_1" })) === null &&
        jl.stepActionOf(mkStep({ status: "succeeded", job_id: "j_merge", module: "merge.run", project_id: "pj_1" })) === null &&
        jl.stepActionOf(mkStep({ status: "succeeded", job_id: "j_batch", module: "download.batch", project_id: "pj_1" })) === null &&
        jl.stepActionOf(mkStep({ status: "succeeded", job_id: "", module: "clip.review", project_id: "pj_1" })) === null &&
        jl.stepActionOf(mkStep({ status: "skipped", job_id: "", module: "transcribe", project_id: "" })) === null,
    );

    const reqWithJob = jh.buildStepRerunRequest("pipe_cur", mkStep({ status: "succeeded", job_id: "j_inherited_from_old_pipe", module: "transcribe", project_id: "pj_1" }));
    const reqSkipped = jh.buildStepRerunRequest("pipe_1", mkStep({ status: "skipped", job_id: "", module: "summary.run", project_id: "pj_9" }));
    const reqUnbackedOk = jh.buildStepRerunRequest("pipe_1", mkStep({ status: "succeeded", job_id: "", module: "clip.export", project_id: "pj_9" }));
    check(
      "B2a-#9",
      "buildStepRerunRequest ALWAYS routes to task_mode.step.rerun (even when step.job_id is set) so backend binds to current pipeline",
      JSON.stringify(reqWithJob) === JSON.stringify({ method: "task_mode.step.rerun", params: { pipeline_id: "pipe_cur", project_id: "pj_1", module: "transcribe" } }) &&
        JSON.stringify(reqSkipped) === JSON.stringify({ method: "task_mode.step.rerun", params: { pipeline_id: "pipe_1", project_id: "pj_9", module: "summary.run" } }) &&
        JSON.stringify(reqUnbackedOk) === JSON.stringify({ method: "task_mode.step.rerun", params: { pipeline_id: "pipe_1", project_id: "pj_9", module: "clip.export" } }),
      { reqWithJob, reqSkipped, reqUnbackedOk },
    );

    const makePipeJob = (status) => ({
      id: "pipe_card_1",
      type: "pipeline.run",
      status,
      progress: status === "succeeded" ? 1 : 0.5,
      target_title: "Demo Pipeline",
      result: {
        groups: [
          {
            group_key: "pj_1",
            title: "Clip 1",
            project_id: "pj_1",
            steps: [
              mkStep({ step_key: "tr", module: "transcribe", status: "succeeded", job_id: "j_tr" }),
              mkStep({ step_key: "sum", module: "summary.run", status: "skipped", job_id: "", project_id: "pj_1" }),
              mkStep({ step_key: "clip", module: "clip.analyze", status: "failed", job_id: "j_clip", project_id: "pj_1" }),
              mkStep({ step_key: "rev", module: "clip.review", status: "skipped", job_id: "", project_id: "pj_1" }),
            ],
          },
        ],
      },
    });

    const commonProps = {
      expanded: true,
      onToggle: () => {},
      onCancel: () => {},
      onResume: () => {},
      onDelete: () => {},
      onStepCancel: () => {},
      onStepRetry: () => {},
      onStepRerun: () => {},
      onFocusPending: () => {},
      onFocusReview: () => {},
      menu: [],
    };
    const doneCardHtml = renderToStaticMarkup(React.createElement(pc.PipelineCard, { ...commonProps, job: makePipeJob("succeeded") }));
    const runCardHtml = renderToStaticMarkup(React.createElement(pc.PipelineCard, { ...commonProps, job: makePipeJob("running") }));
    const retryBtnTag = (html) => {
      const m = html.match(/<button[^>]*data-testid="jobs-pipe-step-retry-clip"[^>]*>/);
      return m ? m[0] : "";
    };
    const rerunBtnTag = (html) => {
      const m = html.match(/<button[^>]*data-testid="jobs-pipe-step-rerun-tr"[^>]*>/);
      return m ? m[0] : "";
    };

    check(
      "B2a-#9",
      "PipelineCard renders rerun+retry enabled on terminal pipeline, disables BOTH on active pipeline, omits manual gate",
      doneCardHtml.includes('data-testid="jobs-pipe-step-rerun-tr"') &&
        doneCardHtml.includes('data-testid="jobs-pipe-step-rerun-sum"') &&
        doneCardHtml.includes('data-testid="jobs-pipe-step-retry-clip"') &&
        !doneCardHtml.includes('data-testid="jobs-pipe-step-rerun-rev"') &&
        doneCardHtml.includes('data-testid="jobs-pipe-delete-pipe_card_1"') &&
        !retryBtnTag(doneCardHtml).includes("disabled") &&
        !rerunBtnTag(doneCardHtml).includes("disabled") &&
        !runCardHtml.includes('data-testid="jobs-pipe-delete-pipe_card_1"') &&
        retryBtnTag(runCardHtml).includes("disabled") &&
        rerunBtnTag(runCardHtml).includes("disabled"),
      {
        doneRetry: retryBtnTag(doneCardHtml),
        doneRerun: rerunBtnTag(doneCardHtml),
        runRetry: retryBtnTag(runCardHtml),
        runRerun: rerunBtnTag(runCardHtml),
      },
    );
  }

  // ---------------------------------------------------------------- Contracts & i18n
  {
    const extraContract = fs.readFileSync(path.join(DESKTOP, "shared/ipc-contract-extra.ts"), "utf8");
    const jobsPanelSrc = fs.readFileSync(path.join(DESKTOP, "src/panels/JobsPanel.tsx"), "utf8");
    check(
      "B2a-contract",
      "IPC extra contract declares job.delete, job.clear, task_mode.step.rerun, and job.deleted",
      extraContract.includes('"job.delete"') &&
        extraContract.includes('"job.clear"') &&
        extraContract.includes('"task_mode.step.rerun"') &&
        extraContract.includes('"job.deleted"'),
    );
    check(
      "B2a-panel",
      "JobsPanel wires job.deleted removal, standalone rerun/delete testids, and JobsClearMenu",
      jobsPanelSrc.includes('name === "job.deleted"') &&
        jobsPanelSrc.includes("removeDeletedJobs") &&
        jobsPanelSrc.includes('"jobs-rerun-"') &&
        jobsPanelSrc.includes('"jobs-delete-"') &&
        jobsPanelSrc.includes("<JobsClearMenu"),
    );

    const requiredKeys = [
      "jobs.tab.active",
      "jobs.empty.active",
      "jobs.empty.activeHint",
      "menu.jobs.rerun",
      "menu.jobs.delete",
      "jobs.action.rerun",
      "jobs.action.rerunStep",
      "jobs.action.rerunStepHint",
      "jobs.action.rerunPipelineActive",
      "jobs.reran",
      "jobs.reranStep",
      "jobs.rerunFailed",
      "jobs.deleted",
      "jobs.deleteFailed",
      "jobs.clear.trigger",
      "jobs.clear.terminal",
      "jobs.clear.failedCanceled",
      "jobs.cleared",
      "jobs.clearEmpty",
      "jobs.clearFailed",
    ];
    const missing = requiredKeys.filter((k) => !zh[k] || !en[k]);
    check("B2a-i18n", "All B2a i18n keys exist and are non-empty in zh-CN and en-US", missing.length === 0, missing);
  }
} finally {
  await server.close();
}

console.log("ok=" + ok + " red=" + red);
if (fails.length) {
  console.log(fails.join("\n"));
  process.exitCode = 1;
}
