/**
 * M2 pure-logic selftest (no Electron window, no real powerSaveBlocker).
 * Run after build:electron: node electron/m2-selftest.cjs
 */
const assert = require("node:assert/strict");

const {
  aggregateTaskbarState,
  hasHeavyActiveJob,
  shouldFlashFrame,
  shouldShowJobNotification,
  shouldPlaySound,
  shouldPlayJobSound,
  JobActivityTracker,
} = require("../dist-electron/electron/job-activity.js");
const { PowerSaveController } = require("../dist-electron/electron/power-save.js");
const { normalizeTitleBarTheme, resolveEffectiveSkin, nativeThemeSourceForSkin, isValidCssColor } = require("../dist-electron/electron/titlebar-theme.js");
const { normalizeCleanFeedState, clampBoundsToDisplays } = require("../dist-electron/electron/clean-feed.js");

function job(id, status, progress, type) {
  return { id, status, progress, type, projectId: "", title: id };
}

const empty = aggregateTaskbarState([]);
assert.equal(empty.mode, "none");
assert.equal(empty.progress, -1);

const single = aggregateTaskbarState([job("a", "running", 0.4, "transcribe")]);
assert.equal(single.mode, "normal");
assert.equal(single.progress, 0.4);

const multi = aggregateTaskbarState([job("a", "running", 0.2, "transcribe"), job("b", "queued", 0.6, "video.export")]);
assert.equal(multi.mode, "normal");
assert.equal(multi.progress, 0.4);

assert.equal(aggregateTaskbarState([job("a", "failed", 1, "transcribe")]).mode, "error");
assert.equal(aggregateTaskbarState([job("a", "paused", 0.5, "transcribe")]).mode, "paused");
assert.equal(hasHeavyActiveJob([job("a", "running", 0.1, "model.download")]), true);
assert.equal(hasHeavyActiveJob([job("a", "running", 0.1, "dev.demo")]), false);
assert.equal(hasHeavyActiveJob([job("a", "running", 0.1, "pipeline.run")]), true);
assert.equal(hasHeavyActiveJob([job("a", "running", 0.1, "subtitle.translate")]), true);
assert.equal(hasHeavyActiveJob([job("a", "paused", 0.1, "pipeline.run")]), false);
assert.equal(hasHeavyActiveJob([job("a", "queued", 0.1, "subtitle.translate")]), true);

assert.equal(shouldFlashFrame("succeeded", false), true);
assert.equal(shouldFlashFrame("succeeded", true), false);
assert.equal(shouldFlashFrame("failed", false), true);
assert.equal(shouldShowJobNotification("failed", true), false);
assert.equal(shouldShowJobNotification("succeeded", false), true);
assert.equal(shouldShowJobNotification("canceled", false), false);
assert.equal(shouldPlaySound("all", true), true);
assert.equal(shouldPlaySound("background", true), false);
assert.equal(shouldPlaySound("background", false), true);
assert.equal(shouldPlaySound("muted", false), false);
assert.equal(shouldPlayJobSound("all", true, "succeeded"), true);
assert.equal(shouldPlayJobSound("all", true, "failed"), true);
assert.equal(shouldPlayJobSound("all", true, "canceled"), false);
assert.equal(shouldPlayJobSound("all", false, "canceled"), false);

const pipelineTracker = new JobActivityTracker();
pipelineTracker.handleEvent("job.created", {
  job: { id: "pipeline-1", status: "running", progress: 0.1, type: "pipeline.run", project_id: "project-1", target_title: "项目 A" },
});
pipelineTracker.handleEvent("job.finished", {
  id: "pipeline-1",
  status: "succeeded",
  progress: 1,
  stage: "done",
  result: { ok: true },
});
const pipelineSnapshot = pipelineTracker.get("pipeline-1");
assert.equal(pipelineSnapshot.title, "项目 A");
assert.equal(pipelineSnapshot.type, "pipeline.run");
assert.equal(pipelineSnapshot.projectId, "project-1");
assert.equal(pipelineSnapshot.status, "succeeded");

class FakeBlocker {
  constructor() {
    this.starts = 0;
    this.stops = 0;
    this.id = 0;
    this.active = false;
  }
  start() {
    this.starts += 1;
    this.id += 1;
    this.active = true;
    return this.id;
  }
  stop(id) {
    assert.equal(id, this.id);
    this.stops += 1;
    this.active = false;
  }
  isStarted(id) {
    return this.active && id === this.id;
  }
}

const blocker = new FakeBlocker();
let heavy = true;
const power = new PowerSaveController(blocker, () => heavy);
assert.equal(power.refresh("first").active, true);
assert.equal(blocker.starts, 1);
power.refresh("again");
assert.equal(blocker.starts, 1);
heavy = false;
assert.equal(power.refresh("done").active, false);
assert.equal(blocker.stops, 1);
heavy = true;
assert.equal(power.refresh("again-heavy").active, true);
assert.equal(blocker.starts, 2);
power.dispose();
assert.equal(blocker.stops, 2);
assert.equal(power.getStatus().active, false);

assert.equal(isValidCssColor("rebeccapurple"), true);
assert.equal(isValidCssColor("rgb(1, 2, 3)"), true);
assert.equal(isValidCssColor("url(evil)"), false);
const theme = normalizeTitleBarTheme({ color: "rebeccapurple", symbolColor: "white", height: 999 });
assert.equal(theme.height, 64);
assert.equal(normalizeTitleBarTheme({ color: "not a color", symbolColor: "white" }), null);
const transparentTheme = normalizeTitleBarTheme({
  color: "#0000",
  symbolColor: "white",
  windowBackground: "#0000",
});
assert.equal(transparentTheme.windowBackground, "#0000");
assert.equal(
  normalizeTitleBarTheme({ color: "white", symbolColor: "white", windowBackground: "url(evil)" }),
  null,
);
assert.equal(resolveEffectiveSkin("system", true), "studio");
assert.equal(resolveEffectiveSkin("system", false), "exhibition");
assert.equal(nativeThemeSourceForSkin("studio"), "dark");
assert.equal(nativeThemeSourceForSkin("ark"), "dark");
assert.equal(nativeThemeSourceForSkin("exhibition"), "light");
assert.equal(nativeThemeSourceForSkin("system"), "system");

const minimalFeed = normalizeCleanFeedState({ playing: true, currentTime: 2, duration: 10, subtitle: null });
assert.equal(minimalFeed.videoUrl, "");
assert.equal(minimalFeed.subtitle, null);
const primary = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const moved = clampBoundsToDisplays({ x: -500, y: -500, width: 400, height: 300 }, [primary], primary);
assert.equal(moved.moved, true);
assert.equal(moved.displayId, 1);
assert.ok(moved.bounds.x >= 0 && moved.bounds.y >= 0);
const kept = clampBoundsToDisplays({ x: 10, y: 10, width: 400, height: 300 }, [primary], primary);
assert.equal(kept.moved, false);

console.log(JSON.stringify({
  ok: true,
  aggregate: { empty: empty.mode, single: single.mode, multi: multi.mode, failed: "error", paused: "paused" },
  heavy: {
    pipelineRun: hasHeavyActiveJob([job("p", "running", 0.1, "pipeline.run")]),
    subtitleTranslate: hasHeavyActiveJob([job("t", "running", 0.1, "subtitle.translate")]),
    pausedHeavy: hasHeavyActiveJob([job("x", "paused", 0.1, "pipeline.run")]),
    runningHeavy: hasHeavyActiveJob([job("y", "running", 0.1, "transcribe")]),
  },
  powerSave: { starts: blocker.starts, stops: blocker.stops, active: power.getStatus().active },
  sound: { canceled: shouldPlayJobSound("all", true, "canceled"), succeeded: shouldPlayJobSound("all", true, "succeeded") },
  pipeline: { title: pipelineSnapshot.title, type: pipelineSnapshot.type, projectId: pipelineSnapshot.projectId },
  titleBar: {
    height: theme.height,
    systemDark: "studio",
    systemLight: "exhibition",
    themeSource: {
      studio: nativeThemeSourceForSkin("studio"),
      ark: nativeThemeSourceForSkin("ark"),
      exhibition: nativeThemeSourceForSkin("exhibition"),
      system: nativeThemeSourceForSkin("system"),
    },
    transparentWindow: transparentTheme.windowBackground,
  },
  cleanFeed: { moved: moved.moved, kept: kept.moved },
}));
