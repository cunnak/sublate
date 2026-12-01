/* Real-Electron probe for PowerSaveController + native powerSaveBlocker. */
const path = require("node:path");
const { app, powerSaveBlocker } = require("electron");
const { PowerSaveController } = require(path.join(__dirname, "..", "..", "dist-electron", "electron", "power-save.js"));

app.whenReady().then(() => {
  let heavy = false;
  const controller = new PowerSaveController(powerSaveBlocker, () => heavy);
  const idle = controller.getStatus();
  heavy = true;
  const started = controller.refresh("probe-heavy");
  const nativeIsStartedAfterStart = started.id === null ? null : powerSaveBlocker.isStarted(started.id);
  const startedAgain = controller.refresh("probe-heavy-again");
  heavy = false;
  const stopped = controller.refresh("probe-idle");
  const nativeIsStartedAfterStop = started.id === null ? null : powerSaveBlocker.isStarted(started.id);
  controller.dispose();
  const payload = {
    idle,
    started,
    startedAgain,
    stopped,
    nativeIsStartedAfterStart,
    nativeIsStartedAfterStop,
    nativeIsStartedAfterDispose: started.id === null ? null : powerSaveBlocker.isStarted(started.id),
  };
  console.log("M2_POWER_SAVE_PROBE=" + JSON.stringify(payload));
  app.exit(0);
}).catch((error) => {
  console.error("M2_POWER_SAVE_PROBE_ERROR=" + (error && error.stack ? error.stack : String(error)));
  app.exit(1);
});
