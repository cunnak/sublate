/**
 * tests/unit/security-r1.test.mjs -- R1 desktop security regression tests.
 * Covers media-protocol allowlist, fs-actions/shell-path-guard open-path policy,
 * SidecarClient authToken handshake, updater official-host policy, and safeRows URLs.
 * Output convention: ok=N red=M.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { createServer } from "vite";

const CWD = process.cwd();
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

function encode(frame) {
  const json = Buffer.from(JSON.stringify(frame), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(json.length, 0);
  return Buffer.concat([header, json]);
}

function decodeFrames(buf) {
  const frames = [];
  let rest = buf;
  while (rest.length >= 4) {
    const len = rest.readUInt32BE(0);
    if (rest.length < 4 + len) break;
    frames.push(JSON.parse(rest.subarray(4, 4 + len).toString("utf8")));
    rest = rest.subarray(4 + len);
  }
  return { frames, rest };
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "wb-r1-desktop-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

globalThis.__electronShellCalls = [];
const ELECTRON_STUB = path.join(TMP, "electron-stub.mjs");
fs.writeFileSync(ELECTRON_STUB, [
  "export const shell = {",
  "  openPath: async (p) => { globalThis.__electronShellCalls.push(p); return ''; },",
  "  showItemInFolder: () => {}, openExternal: async () => {},",
  "};",
  "export const clipboard = { writeText: async () => {}, readText: async () => '' };",
  "export const protocol = { handle() {}, registerSchemesAsPrivileged() {} };",
  "export const session = { fromPartition: () => ({ protocol: { handle() {} } }) };",
  "export const ipcMain = { handle() {}, on() {} };",
  "export const app = { getPath: () => '', isPackaged: false };",
].join("\n"), "utf8");

let pipeSeq = 0;
const uniquePipe = () => "\\\\.\\pipe\\wb-r1-sec-" + process.pid + "-" + ++pipeSeq;

function createAuthPipeServer(pipe, expectedToken, records) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buf = Buffer.alloc(0);
    let authed = false;
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const decoded = decodeFrames(buf);
      buf = decoded.rest;
      for (const frame of decoded.frames) {
        records.push(frame);
        if (!authed) {
          if (frame.type !== "auth" || frame.token !== expectedToken) {
            socket.end();
            return;
          }
          authed = true;
          socket.write(encode({ v: 1, type: "auth_ok" }));
          continue;
        }
        if (frame.type === "ping") {
          socket.write(encode({ v: 1, type: "pong", ts: frame.ts }));
        } else if (frame.type === "req") {
          socket.write(encode({ v: 1, type: "res", id: frame.id, ok: true, result: { method: frame.method } }));
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(pipe, () => resolve({
      server,
      close: () => new Promise((done) => {
        for (const s of sockets) s.destroy();
        server.close(() => done());
      }),
    }));
  });
}

const vite = await createServer({
  root: CWD,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  resolve: { alias: { electron: ELECTRON_STUB } },
  ssr: { noExternal: [/electron-stub/] },
});

const cleanups = [];
try {
  // ------------------------------------------------ 1. media-protocol & fs/shell guards
  const mp = await vite.ssrLoadModule("/electron/media-protocol.ts");
  const fsAct = await vite.ssrLoadModule("/electron/platform/fs-actions.ts");
  const { ShellPathGuard } = await vite.ssrLoadModule("/electron/shell-path-guard.ts");

  const rootDir = path.join(TMP, "media-root");
  const outsideDir = path.join(TMP, "outside");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const inMp4 = path.join(rootDir, "ok.mp4");
  const inTxt = path.join(rootDir, "note.txt");
  const inExe = path.join(rootDir, "run.exe");
  const outMp4 = path.join(outsideDir, "registered.mp4");
  const outMp4Unregistered = path.join(outsideDir, "unregistered.mp4");
  for (const f of [inMp4, inTxt, inExe, outMp4, outMp4Unregistered]) fs.writeFileSync(f, "x");

  check("media", "isAllowedMediaExtension rejects .txt", mp.isAllowedMediaExtension(inTxt) === false);
  check("media", "isAllowedMediaExtension accepts .mp4", mp.isAllowedMediaExtension(inMp4) === true);
  for (const ext of [".wma", ".aif", ".aiff", ".bmp", ".tif", ".tiff", ".heic", ".avif"]) {
    check("media", "MIME_BY_EXT covers importer suffix " + ext, mp.isAllowedMediaExtension("clip" + ext) === true);
  }
  for (const ext of [".txt", ".json", ".db", ".bin", ".svg", ".exe"]) {
    check("media", "non-media suffix still rejected " + ext, mp.isAllowedMediaExtension("bad" + ext) === false);
  }
  const media = new mp.MediaProtocol([rootDir]);
  check("media", "MediaProtocol rejects .txt inside allowed root", media.isAllowed(inTxt) === false);
  check("media", "MediaProtocol rejects unregistered outside mp4", media.isAllowed(outMp4Unregistered) === false);
  media.allowFile(outMp4);
  check("media", "MediaProtocol allows explicitly registered file", media.isAllowed(outMp4) === true);
  check("media", "MediaProtocol rejects UNC path", media.isAllowed("\\\\server\\share\\a.mp4") === false);
  check("media", "MediaProtocol rejects device namespace", media.isAllowed("//?/C:/Windows/a.mp4") === false);

  check("fs-actions", "openWithSystemDefault rejects .exe", (await fsAct.openWithSystemDefault(inExe)).ok === false);
  check("fs-actions", "shell.openPath never called for .exe", globalThis.__electronShellCalls.length === 0, globalThis.__electronShellCalls);
  const openOk = await fsAct.openWithSystemDefault(inMp4);
  check("fs-actions", "openWithSystemDefault allows safe .mp4", openOk.ok === true && globalThis.__electronShellCalls.length === 1, openOk);
  globalThis.__electronShellCalls.length = 0;

  const guard = new ShellPathGuard();
  guard.addRoot(rootDir);
  guard.allowFile(outMp4);
  check("shell-ipc", "guard rejects .exe inside allowed root", guard.isAllowedForOpenPath(inExe).ok === false);
  check("shell-ipc", "guard rejects unregistered open-path outside roots", guard.isAllowedForOpenPath(outMp4Unregistered).ok === false);
  check("shell-ipc", "guard allows registered artifact outside roots", guard.isAllowedForOpenPath(outMp4).ok === true);
  check("shell-ipc", "guard allows mp4 inside root", guard.isAllowedForOpenPath(inMp4).ok === true);
  const logDir = path.join(TMP, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, "app.log");
  fs.writeFileSync(logFile, "log");
  const logExe = path.join(logDir, "helper.exe");
  fs.writeFileSync(logExe, "x");
  const realLogDir = fs.realpathSync.native(logDir).toLowerCase();
  const guardInfo = new ShellPathGuard();
  guardInfo.absorbRpcResult("app.info", { log_dir: logDir, log_file: path.join(logDir, "app.log") });
  check("shell-ipc", "app.info adds log_dir to allowedRoots", guardInfo.getRoots().some((r) => r.toLowerCase() === realLogDir), guardInfo.getRoots());
  check("shell-ipc", "log_dir allows non-executable log path but blocks .exe", guardInfo.isAllowed(logFile) && !guardInfo.isAllowedForOpenPath(logExe).ok);
  const guardBoot = new ShellPathGuard();
  guardBoot.absorbRpcResult("app.bootstrap", { info: { log_dir: logDir }, settings: {} });
  check("shell-ipc", "app.bootstrap info.log_dir adds log_dir to allowedRoots", guardBoot.getRoots().some((r) => r.toLowerCase() === realLogDir));

  // ------------------------------------------------ 2. SidecarClient authToken handshake
  const { SidecarClient } = await vite.ssrLoadModule("/electron/sidecar-client.ts");
  const token = "r1-test-token-" + process.pid;
  const pipe1 = uniquePipe();
  const frames1 = [];
  const srv1 = await createAuthPipeServer(pipe1, token, frames1);
  cleanups.push(() => srv1.close());
  const c1 = new SidecarClient({ pipeName: pipe1, authToken: token, requestTimeoutMs: 3000, heartbeatMs: 30_000 });
  cleanups.push(() => c1.stop());
  c1.start();
  await c1.waitForConnection(5000);
  const rpcResult = await c1.call("app.info", undefined, 3000);
  check("sidecar-auth", "correct authToken receives auth_ok and RPC works", c1.isConnected && rpcResult.method === "app.info", rpcResult);
  check("sidecar-auth", "first client frame was auth token", frames1[0] && frames1[0].type === "auth" && frames1[0].token === token, frames1[0]);
  check("sidecar-auth", "RPC frames sent only after auth_ok", frames1.filter((f) => f.type === "req").length === 1 && frames1[0].type === "auth");
  c1.stop();

  const pipe2 = uniquePipe();
  const frames2 = [];
  const srv2 = await createAuthPipeServer(pipe2, token, frames2);
  cleanups.push(() => srv2.close());
  const c2 = new SidecarClient({ pipeName: pipe2, authToken: "wrong-token", requestTimeoutMs: 1000, maxReconnectDelayMs: 500 });
  cleanups.push(() => c2.stop());
  c2.start();
  let rejected = false;
  try {
    await c2.waitForConnection(700);
  } catch {
    rejected = true;
  }
  check("sidecar-auth", "wrong authToken rejected and never connected", rejected && !c2.isConnected);
  check("sidecar-auth", "wrong-token connection never sent RPC before auth", frames2.every((f) => f.type === "auth"), frames2);
  c2.stop();

  // ------------------------------------------------ 3. updater official-domain enforcement
  const relMod = await vite.ssrLoadModule("/electron/updater-release.ts");
  check("updater-url", "api.github.com is an official release host", relMod.isOfficialReleaseUrl("https://api.github.com/repos/cunnak/sublate/releases/latest", false) === true);
  check("updater-url", "lookalike github.com.evil host rejected", relMod.isOfficialReleaseUrl("https://github.com.evil/example/releases", false) === false);
  check("updater-url", "local loopback mock allowed when allowLocal", relMod.isLocalMockApiUrl("http://127.0.0.1:8765/releases/latest") && relMod.isOfficialReleaseUrl("http://127.0.0.1:8765/releases/latest", true));

  let spyFetches = 0;
  let probeErr = null;
  try {
    await relMod.fetchLatestRelease({
      releaseApiUrl: "https://evil.example.com/repos/cunnak/sublate/releases/latest",
      releasePageUrl: "https://evil.example.com/releases",
      userAgent: "wb-r1-test",
      fetch: async () => { spyFetches += 1; return { ok: true, url: "https://evil.example.com/", text: async () => "{}" }; },
    });
  } catch (error) {
    probeErr = error;
  }
  check("updater-url", "fetchLatestRelease rejects evil API host without fetching", probeErr && probeErr.code === "EBADURL" && spyFetches === 0, { msg: probeErr && probeErr.message, spyFetches });

  const { AppUpdater } = await vite.ssrLoadModule("/electron/updater.ts");
  let appFetches = 0;
  const externalOpens = [];
  const evilUpdater = new AppUpdater({
    currentVersion: "1.8.0",
    isPackaged: true,
    execPath: path.join(TMP, "Sublate.exe"),
    userDataDir: path.join(TMP, "user-evil"),
    releaseApiUrl: "https://evil.example.com/repos/cunnak/sublate/releases/latest",
    fallbackReleasePageUrl: "https://evil.example.com/page",
    fetchImpl: async () => { appFetches += 1; return new Response("{}"); },
    openExternal: async (u) => { externalOpens.push(u); },
    showItemInFolder: () => {},
    requestQuit: () => {},
  });
  const checked = await evilUpdater.check({ manual: true });
  check("updater-url", "AppUpdater.check on evil API host makes zero network calls", appFetches === 0 && checked.status !== "available", { appFetches, status: checked.status });
  const directErr = await evilUpdater.fetchWithTimeout("https://evil.example.com/dl.zip").then(() => null, (e) => e);
  check("updater-url", "fetchWithTimeout blocks non-official asset URL", directErr && directErr.code === "EBADURL" && appFetches === 0);
  await evilUpdater.openReleasePage();
  check("updater-url", "openReleasePage refuses non-official page URL", externalOpens.length === 0, externalOpens);

  // ------------------------------------------------ 4. safeRows href protocol filter
  const { safeRows } = await vite.ssrLoadModule("/src/pages/summary/format.ts");
  const rows = safeRows([
    { title: "js", url: "javascript:alert(1)" },
    { title: "file", url: "file:///C:/Windows/win.ini" },
    { title: "data", url: "data:text/html,<script>alert(1)</script>" },
    { title: "vb", url: "vbscript:msgbox(1)" },
    { title: "ok-https", url: "https://www.bilibili.com/video/BV1x" },
    { title: "lookalike", url: "https://github.com.evil/steal" },
  ], ["title"], []);
  check("safeRows", "javascript/file/data/vbscript hrefs are emptied", rows.slice(0, 4).every((r) => r.href === ""), rows.map((r) => r.href));
  check("safeRows", "legitimate https href preserved", rows[4].href === "https://www.bilibili.com/video/BV1x");
} catch (error) {
  check("fatal", "suite threw", false, error && (error.stack || error.message || String(error)));
} finally {
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch {}
  }
  await vite.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

for (const line of fails) process.stderr.write("FAIL " + line + "\n");
process.stdout.write("ok=" + ok + " red=" + red + "\n");
if (red > 0) process.exitCode = 1;
