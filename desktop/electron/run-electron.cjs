/**
 * Launcher that strips ELECTRON_RUN_AS_NODE from the environment before
 * starting the real Electron binary. Some CI/agent shells export it globally,
 * which would otherwise run main.js as plain Node and never boot the app.
 */
const { spawn } = require("node:child_process");
const electronPath = require("electron");

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronPath, process.argv.slice(2), {
  stdio: "inherit",
  env,
  windowsHide: false,
});

child.on("exit", (code, signal) => {
  if (code === null) {
    console.error("electron exited with signal", signal);
    process.exit(1);
  }
  process.exit(code);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
