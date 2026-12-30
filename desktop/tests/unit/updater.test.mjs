/**
 * tests/unit/updater.test.mjs -- Batch 4A updater acceptance tests.
 * ---------------------------------------------------------------------------
 * Loads electron/updater.ts through Vite SSR (no build:electron step needed)
 * and drives the real AppUpdater against a local node:http mock server.
 * Covers pure helpers plus the full check -> download -> SHA-256 verify ->
 * install pipeline, including the negative paths.
 *
 * Output follows the repo convention: ok=N red=M.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { EventEmitter } from "node:events";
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

const NSIS_NAME = "Sublate-Setup-1.6.0-win-x64.exe";
const PORTABLE_NAME = "Sublate-1.6.0-win-x64-portable.zip";
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "wb4a-updater-"));
const DAY = 24 * 60 * 60 * 1000;

const PAYLOAD = Buffer.alloc(120_000);
for (let i = 0; i < PAYLOAD.length; i += 1) PAYLOAD[i] = (i * 31 + 7) & 0xff;
const TAMPERED = Buffer.from(PAYLOAD);
TAMPERED[0] = TAMPERED[0] ^ 0xff;

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function createMockServer() {
  const opts = {
    release: null,
    downloadPayload: PAYLOAD,
    sums: null,
    chunkDelayMs: 12,
    chunkCount: 12,
    stallAfterFirstChunk: false,
  };
  const stats = { requests: [], stalled: 0 };
  const server = http.createServer((req, res) => {
    const url = req.url || "";
    stats.requests.push(url);
    const port = server.address().port;
    const base = "http://127.0.0.1:" + port;
    if (url === "/releases/latest") {
      const release = opts.release || {
        tag_name: "v1.6.0",
        name: "Sublate 1.6.0",
        body: "Release notes for 1.6.0",
        html_url: base + "/release-page",
        draft: false,
        prerelease: false,
        assets: [
          { name: NSIS_NAME, browser_download_url: base + "/download/nsis", size: PAYLOAD.length },
          { name: PORTABLE_NAME, browser_download_url: base + "/download/portable", size: PAYLOAD.length },
          { name: "SHA256SUMS.txt", browser_download_url: base + "/SHA256SUMS.txt" },
        ],
      };
      const body = Buffer.from(JSON.stringify(release), "utf8");
      res.writeHead(200, { "content-type": "application/json", "content-length": body.length });
      res.end(body);
      return;
    }
    if (url === "/SHA256SUMS.txt") {
      const text =
        opts.sums !== null
          ? opts.sums
          : sha256(PAYLOAD) + "  " + NSIS_NAME + "\n" + sha256(PAYLOAD) + "  " + PORTABLE_NAME + "\n";
      const body = Buffer.from(text, "utf8");
      res.writeHead(200, { "content-type": "text/plain", "content-length": body.length });
      res.end(body);
      return;
    }
    if (url === "/download/nsis" || url === "/download/portable") {
      const payload = opts.downloadPayload;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": payload.length });
      if (opts.stallAfterFirstChunk) {
        const firstSize = Math.max(1, Math.ceil(payload.length / opts.chunkCount));
        res.write(payload.subarray(0, firstSize));
        stats.stalled += 1;
        // Deliberately never end: the client must abort a blocked reader.read().
        return;
      }
      const size = Math.ceil(payload.length / opts.chunkCount);
      let index = 0;
      const writeNext = () => {
        if (res.destroyed || res.writableEnded) return;
        if (index >= payload.length) {
          res.end();
          return;
        }
        const end = Math.min(payload.length, index + size);
        res.write(payload.subarray(index, end));
        index = end;
        setTimeout(writeNext, opts.chunkDelayMs);
      };
      writeNext();
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        baseUrl: "http://127.0.0.1:" + port,
        opts,
        stats,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function makeInstallDir(kind) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, kind + "-"));
  const exe = path.join(dir, "Sublate.exe");
  fs.writeFileSync(exe, "MZ");
  if (kind === "nsis") fs.writeFileSync(path.join(dir, "Uninstall Sublate.exe"), "MZ");
  return exe;
}

const server = await createServer({
  root: CWD,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

let mock = null;
const updaters = [];

try {
  const updaterMod = await server.ssrLoadModule("/electron/updater.ts");
  const {
    AppUpdater,
    compareSemver,
    parseSha256Sums,
    pickReleaseAsset,
    detectInstallKind,
    shouldRunAutoCheck,
    verifyFileSha256,
    buildNsisLauncherScript,
    isValidVersionTag,
    writeChunkWithBackpressure,
  } = updaterMod;
  const i18nMod = await server.ssrLoadModule("/electron/i18n.ts");
  const badUrlMessage = i18nMod.mt("updater.error.badUrl");
  const invalidResponseMessage = i18nMod.mt("updater.error.invalidResponse");

  check(
    "0",
    "updater module exports AppUpdater and pure helpers",
    typeof AppUpdater === "function" &&
      typeof compareSemver === "function" &&
      typeof parseSha256Sums === "function" &&
      typeof pickReleaseAsset === "function" &&
      typeof detectInstallKind === "function" &&
      typeof shouldRunAutoCheck === "function" &&
      typeof verifyFileSha256 === "function" &&
      typeof buildNsisLauncherScript === "function",
  );

  // ------------------------------------------------------------ 1. pure helpers
  check("1", "compareSemver 1.5.2 < 1.6.0", compareSemver("1.5.2", "1.6.0") < 0, compareSemver("1.5.2", "1.6.0"));
  check("1", "compareSemver v prefix equals bare", compareSemver("v1.5.2", "1.5.2") === 0);
  check("1", "compareSemver 1.10.0 > 1.9.0", compareSemver("1.10.0", "1.9.0") > 0);
  check("1", "compareSemver release > prerelease", compareSemver("1.6.0", "1.6.0-rc.1") > 0);
  check(
    "1",
    "compareSemver prerelease ordering",
    compareSemver("1.6.0-alpha", "1.6.0-beta") < 0 && compareSemver("1.6.0-rc.2", "1.6.0-rc.1") > 0,
  );
  check("1", "compareSemver numeric prerelease < alnum", compareSemver("1.0.0-1", "1.0.0-alpha") < 0);

  const hexA = "A".repeat(64);
  const hexB = "b".repeat(64);
  const bs = String.fromCharCode(92);
  const sums = parseSha256Sums(
    [
      "# comment line",
      hexA + "  " + NSIS_NAME,
      hexB + " *dist/" + PORTABLE_NAME,
      "not-a-hash  ignored.txt",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  path" + bs + "to" + bs + "win-file.exe",
    ].join("\n"),
  );
  check(
    "1",
    "parseSha256Sums two-space entry lowercases hex",
    sums.get(NSIS_NAME.toLowerCase()) === hexA.toLowerCase(),
    sums.get(NSIS_NAME.toLowerCase()),
  );
  check(
    "1",
    "parseSha256Sums star + path prefix uses basename",
    sums.get(PORTABLE_NAME.toLowerCase()) === hexB,
    sums.get(PORTABLE_NAME.toLowerCase()),
  );
  check(
    "1",
    "parseSha256Sums backslash path uses basename",
    sums.get("win-file.exe") === "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  );
  check("1", "parseSha256Sums skips malformed lines", !sums.has("ignored.txt") && sums.size === 3, sums.size);

  const assets = [
    { name: NSIS_NAME, browser_download_url: "https://example.test/nsis" },
    { name: PORTABLE_NAME, browser_download_url: "https://example.test/portable" },
    { name: "SHA256SUMS.txt", browser_download_url: "https://example.test/sums" },
  ];
  const nsisPick = pickReleaseAsset(assets, "v1.6.0", "nsis");
  check(
    "1",
    "pickReleaseAsset nsis exact match + checksums",
    Boolean(nsisPick.asset) &&
      nsisPick.asset.name === NSIS_NAME &&
      Boolean(nsisPick.checksums) &&
      nsisPick.checksums.name === "SHA256SUMS.txt",
    nsisPick,
  );
  const portablePick = pickReleaseAsset(assets, "1.6.0", "portable");
  check(
    "1",
    "pickReleaseAsset portable exact match",
    Boolean(portablePick.asset) && portablePick.asset.name === PORTABLE_NAME && portablePick.checksums !== null,
    portablePick,
  );
  const missingPick = pickReleaseAsset(assets, "1.7.0", "nsis");
  check("1", "pickReleaseAsset no match returns null asset", missingPick.asset === null, missingPick);

  const fakeDir = path.join(TMP_ROOT, "probe");
  check(
    "1",
    "detectInstallKind Uninstall Sublate.exe -> nsis",
    detectInstallKind(path.join(fakeDir, "Sublate.exe"), (p) => p === path.join(fakeDir, "Uninstall Sublate.exe")) === "nsis",
  );
  check(
    "1",
    "detectInstallKind Uninstall VideoWorkbench.exe -> nsis",
    detectInstallKind(path.join(fakeDir, "Sublate.exe"), (p) => p === path.join(fakeDir, "Uninstall VideoWorkbench.exe")) === "nsis",
  );
  check(
    "1",
    "detectInstallKind no uninstaller -> portable",
    detectInstallKind(path.join(fakeDir, "Sublate.exe"), () => false) === "portable",
  );

  check("1", "shouldRunAutoCheck disabled flag blocks", shouldRunAutoCheck(null, 1000, false) === false);
  check("1", "shouldRunAutoCheck never checked allows", shouldRunAutoCheck(null, 1000, true) === true);
  check("1", "shouldRunAutoCheck within 24h throttles", shouldRunAutoCheck(1000, 1000 + DAY - 1, true) === false);
  check("1", "shouldRunAutoCheck after 24h allows", shouldRunAutoCheck(1000, 1000 + DAY, true) === true);
  check("1", "shouldRunAutoCheck clock rollback allows one fresh check", shouldRunAutoCheck(1000, 500, true) === true);
  check(
    "1",
    "shouldRunAutoCheck custom throttle",
    shouldRunAutoCheck(1000, 1500, true, 500) === true && shouldRunAutoCheck(1000, 1499, true, 500) === false,
  );

  const installerPath = path.join(TMP_ROOT, "O'Brien", NSIS_NAME);
  const script = buildNsisLauncherScript({
    appPid: 4321,
    appExeName: "Sublate.exe",
    sidecarExeName: "VideoWorkbenchSidecar.exe",
    installerPath,
  });
  check(
    "1",
    "buildNsisLauncherScript waits on app pid and exe",
    script.includes("$appPid = 4321") && script.includes("$appExe = 'Sublate.exe'"),
  );
  check("1", "buildNsisLauncherScript waits on sidecar exe", script.includes("$sidecarExe = 'VideoWorkbenchSidecar.exe'"));
  check("1", "buildNsisLauncherScript defaults timeout to 30s", script.includes("$timeoutSec = 30"));
  check(
    "1",
    "buildNsisLauncherScript custom timeout respected",
    buildNsisLauncherScript({
      appPid: 1,
      appExeName: "a.exe",
      sidecarExeName: "b.exe",
      installerPath: "c.exe",
      timeoutSec: 12,
    }).includes("$timeoutSec = 12"),
  );
  check("1", "buildNsisLauncherScript launches installer via Start-Process", script.includes("Start-Process -FilePath $installer"));
  check("1", "buildNsisLauncherScript escapes single quotes in path", script.includes("O''Brien"));
  check("1", "buildNsisLauncherScript self-cleans its temp .ps1", script.includes("Remove-Item -LiteralPath $PSCommandPath"));

  const probeFile = path.join(TMP_ROOT, "probe.bin");
  fs.writeFileSync(probeFile, PAYLOAD);
  const goodVerify = await verifyFileSha256(probeFile, sha256(PAYLOAD).toUpperCase());
  check("1", "verifyFileSha256 matches uppercase expected", goodVerify.ok === true && goodVerify.actual === sha256(PAYLOAD), goodVerify);
  const badVerify = await verifyFileSha256(probeFile, "0".repeat(64));
  check("1", "verifyFileSha256 rejects wrong hash", badVerify.ok === false, badVerify);

  // -------------------------------------------- 2. mock server: happy path
  mock = await createMockServer();
  const progressSeen = [];
  const nsisExe = makeInstallDir("nsis");
  const nsisUserDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-nsis-"));
  const nsisUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: nsisExe,
    userDataDir: nsisUserDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    fallbackReleasePageUrl: "https://github.com/cunnak/sublate/releases",
    getProxyUrl: () => "",
    openExternal: () => {},
    showItemInFolder: () => {},
    requestQuit: () => {},
    onStateChange: (state) => {
      if (state.status === "downloading") progressSeen.push(state.progress);
    },
  });
  updaters.push(nsisUpdater);

  const checked = await nsisUpdater.check({ manual: true });
  check("2", "check reaches available with newer version", checked.status === "available" && checked.latestVersion === "1.6.0", checked);
  check(
    "2",
    "check records asset, kind, notes and release url",
    checked.assetName === NSIS_NAME &&
      checked.assetKind === "nsis" &&
      checked.releaseNotes.includes("Release notes") &&
      checked.releaseUrl.endsWith("/release-page"),
    checked,
  );
  const stateFile = path.join(nsisUserDir, "updater-state.json");
  const persistedCheck = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : null;
  check(
    "2",
    "check persists checkedAt and autoCheckUpdates",
    Boolean(persistedCheck) &&
      typeof persistedCheck.checkedAt === "number" &&
      persistedCheck.checkedAt > 0 &&
      persistedCheck.autoCheckUpdates === true,
    persistedCheck,
  );
  check("2", "mock server saw release request", mock.stats.requests.includes("/releases/latest"));

  const downloaded = await nsisUpdater.download();
  check("2", "download reaches ready with sha256Verified", downloaded.status === "ready" && downloaded.sha256Verified === true, downloaded);
  check(
    "2",
    "download path lives under updates/<ver>/<asset>",
    downloaded.downloadedPath === path.join(nsisUserDir, "updates", "1.6.0", NSIS_NAME),
    downloaded.downloadedPath,
  );
  check(
    "2",
    "downloaded file exists and matches payload bytes",
    fs.existsSync(downloaded.downloadedPath) && fs.readFileSync(downloaded.downloadedPath).equals(PAYLOAD),
  );
  check(
    "2",
    "download reports progress 1 and full byte count",
    downloaded.progress === 1 && downloaded.bytesDownloaded === PAYLOAD.length && downloaded.bytesTotal === PAYLOAD.length,
    { p: downloaded.progress, d: downloaded.bytesDownloaded, t: downloaded.bytesTotal },
  );
  const increasing =
    progressSeen.length >= 2 &&
    progressSeen.every((value, index) => index === 0 || value >= progressSeen[index - 1]) &&
    progressSeen[progressSeen.length - 1] === 1 &&
    progressSeen.some((value) => value > 0 && value < 1);
  check("2", "download emits increasing progress snapshots", increasing, progressSeen);
  check("2", "no .part file remains after verified download", !fs.existsSync(downloaded.downloadedPath + ".part"));
  check("2", "mock server saw checksum manifest fetch", mock.stats.requests.includes("/SHA256SUMS.txt"));

  // ---------------------------------------------------- 3. hash mismatch rejected
  mock.opts.downloadPayload = TAMPERED;
  mock.opts.sums = null;
  const mismatchExe = makeInstallDir("nsis");
  const mismatchDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-mismatch-"));
  const mismatchUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: mismatchExe,
    userDataDir: mismatchDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
  });
  updaters.push(mismatchUpdater);
  await mismatchUpdater.check({ manual: true });
  const mismatchState = await mismatchUpdater.download();
  check(
    "3",
    "tampered download ends in error with sha256Verified false",
    mismatchState.status === "error" && mismatchState.sha256Verified === false && mismatchState.downloadedPath === "",
    mismatchState,
  );
  check(
    "3",
    "tampered download carries a non-empty errorMessage",
    typeof mismatchState.errorMessage === "string" && mismatchState.errorMessage.length > 0,
  );
  const mismatchUpdateDir = path.join(mismatchDir, "updates", "1.6.0");
  const mismatchLeftover = fs.existsSync(mismatchUpdateDir) ? fs.readdirSync(mismatchUpdateDir) : [];
  check("3", "tampered file is deleted (no file, no .part)", mismatchLeftover.length === 0, mismatchLeftover);
  const mismatchInstall = await mismatchUpdater.installAndRestart();
  check("3", "install refused after hash mismatch", mismatchInstall.started === false && mismatchInstall.reason === "not_ready", mismatchInstall);

  // ------------------------------------------ 4. missing SHA256SUMS entry rejected
  mock.opts.downloadPayload = PAYLOAD;
  mock.opts.sums = sha256(PAYLOAD) + "  " + PORTABLE_NAME + "\n";
  const missingExe = makeInstallDir("nsis");
  const missingDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-missingsum-"));
  const missingUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: missingExe,
    userDataDir: missingDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
  });
  updaters.push(missingUpdater);
  await missingUpdater.check({ manual: true });
  const missingState = await missingUpdater.download();
  check(
    "4",
    "missing checksum entry ends in error",
    missingState.status === "error" && missingState.sha256Verified === false && missingState.errorMessage.length > 0,
    missingState,
  );
  const missingUpdateDir = path.join(missingDir, "updates", "1.6.0");
  const missingLeftover = fs.existsSync(missingUpdateDir) ? fs.readdirSync(missingUpdateDir) : [];
  check("4", "file deleted when checksum entry is missing", missingLeftover.length === 0, missingLeftover);
  const missingInstall = await missingUpdater.installAndRestart();
  check("4", "install refused when checksum entry is missing", missingInstall.started === false && missingInstall.reason === "not_ready", missingInstall);

  // -------------------------------------------- 5. throttle, persistence, dev mode
  mock.opts.sums = null;
  mock.opts.downloadPayload = PAYLOAD;
  const fixedNow = 1_800_000_000_000;
  const throttleDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-throttle-"));
  const throttleExe = makeInstallDir("portable");
  const throttleUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: throttleExe,
    userDataDir: throttleDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
    now: () => fixedNow,
  });
  updaters.push(throttleUpdater);
  await throttleUpdater.check({ manual: true });
  const reloaded = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: throttleExe,
    userDataDir: throttleDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
    now: () => fixedNow + 60 * 60 * 1000,
  });
  updaters.push(reloaded);
  const reloadedState = reloaded.getState();
  check("5", "checkedAt survives updater-state.json reload", reloadedState.checkedAt === fixedNow, reloadedState.checkedAt);
  check(
    "5",
    "24h throttle blocks within one hour after reload",
    shouldRunAutoCheck(reloadedState.checkedAt, fixedNow + 60 * 60 * 1000, reloadedState.autoCheckUpdates) === false,
  );
  check(
    "5",
    "24h throttle allows after 24 hours",
    shouldRunAutoCheck(reloadedState.checkedAt, fixedNow + DAY, reloadedState.autoCheckUpdates) === true,
  );
  const disabledState = await reloaded.setAutoCheck(false);
  const persistedDisabled = JSON.parse(fs.readFileSync(path.join(throttleDir, "updater-state.json"), "utf8"));
  check(
    "5",
    "setAutoCheck(false) persists and broadcasts",
    disabledState.autoCheckUpdates === false && persistedDisabled.autoCheckUpdates === false,
    persistedDisabled,
  );
  const reloadedDisabled = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: throttleExe,
    userDataDir: throttleDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
  });
  updaters.push(reloadedDisabled);
  check("5", "autoCheckUpdates=false survives reload", reloadedDisabled.getState().autoCheckUpdates === false);
  check(
    "5",
    "shouldRunAutoCheck respects persisted disabled flag",
    shouldRunAutoCheck(null, fixedNow + DAY * 5, reloadedDisabled.getState().autoCheckUpdates) === false,
  );

  const devUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: false,
    execPath: throttleExe,
    userDataDir: fs.mkdtempSync(path.join(TMP_ROOT, "user-dev-")),
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
  });
  updaters.push(devUpdater);
  const devInstall = await devUpdater.installAndRestart();
  check("5", "dev mode (!isPackaged) blocks install", devInstall.started === false && devInstall.reason === "dev_mode_blocked", devInstall);

  // ---------------------------------------------------------- prerelease ignored
  mock.opts.release = {
    tag_name: "v1.9.0-rc.1",
    name: "Sublate 1.9.0-rc.1",
    body: "prerelease",
    html_url: mock.baseUrl + "/release-page",
    draft: false,
    prerelease: true,
    assets: [
      { name: "Sublate-Setup-1.9.0-rc.1-win-x64.exe", browser_download_url: mock.baseUrl + "/download/nsis" },
      { name: "SHA256SUMS.txt", browser_download_url: mock.baseUrl + "/SHA256SUMS.txt" },
    ],
  };
  const prereleaseUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: throttleExe,
    userDataDir: fs.mkdtempSync(path.join(TMP_ROOT, "user-prerelease-")),
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
  });
  updaters.push(prereleaseUpdater);
  const prereleaseState = await prereleaseUpdater.check({ manual: true });
  check(
    "5",
    "prerelease release is ignored (stays up_to_date)",
    prereleaseState.status === "up_to_date" && prereleaseState.latestVersion === "1.5.2",
    prereleaseState,
  );
  mock.opts.release = null;

  // ------------------------------------------------ 6. portable + nsis install
  const portableExe = makeInstallDir("portable");
  const portableUserDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-portable-"));
  const revealed = [];
  const portableUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: portableExe,
    userDataDir: portableUserDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
    showItemInFolder: (filePath) => revealed.push(filePath),
  });
  updaters.push(portableUpdater);
  const portableCheck = await portableUpdater.check({ manual: true });
  check(
    "6",
    "portable updater picks the portable zip asset",
    portableCheck.assetKind === "portable" && portableCheck.assetName === PORTABLE_NAME,
    portableCheck,
  );
  const portableDownload = await portableUpdater.download();
  check("6", "portable download verified ready", portableDownload.status === "ready" && portableDownload.sha256Verified === true, portableDownload);
  const portableInstall = await portableUpdater.installAndRestart();
  check(
    "6",
    "portable installAndRestart reveals the verified zip",
    portableInstall.started === true &&
      portableInstall.reason === "portable_revealed" &&
      revealed.length === 1 &&
      revealed[0] === portableDownload.downloadedPath,
    { portableInstall, revealed },
  );

  const nsisScriptDir = fs.mkdtempSync(path.join(TMP_ROOT, "nsis-scripts-"));
  const spawnCalls = [];
  let quitCalls = 0;
  const nsisInstallExe = makeInstallDir("nsis");
  const nsisInstallUserDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-nsis-install-"));
  const nsisInstallUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: nsisInstallExe,
    userDataDir: nsisInstallUserDir,
    tmpDir: nsisScriptDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
    spawnInstaller: (scriptPath, installerPath) => spawnCalls.push({ scriptPath, installerPath }),
    requestQuit: () => {
      quitCalls += 1;
    },
  });
  updaters.push(nsisInstallUpdater);
  await nsisInstallUpdater.check({ manual: true });
  const nsisInstallDownload = await nsisInstallUpdater.download();
  check("6", "nsis download verified ready", nsisInstallDownload.status === "ready" && nsisInstallDownload.sha256Verified === true, nsisInstallDownload);
  const nsisInstall = await nsisInstallUpdater.installAndRestart();
  check("6", "nsis installAndRestart reports nsis_launched", nsisInstall.started === true && nsisInstall.reason === "nsis_launched", nsisInstall);
  check(
    "6",
    "nsis install invokes spawnInstaller once with script + installer",
    spawnCalls.length === 1 && spawnCalls[0].installerPath === nsisInstallDownload.downloadedPath,
    spawnCalls,
  );
  check("6", "nsis install calls requestQuit once", quitCalls === 1, quitCalls);
  const scriptFiles = fs.readdirSync(nsisScriptDir).filter((name) => name.endsWith(".ps1"));
  const scriptText = scriptFiles.length === 1 ? fs.readFileSync(path.join(nsisScriptDir, scriptFiles[0]), "utf8") : "";
  check(
    "6",
    "nsis launcher script written to tmpDir",
    scriptFiles.length === 1 && spawnCalls[0].scriptPath === path.join(nsisScriptDir, scriptFiles[0]),
    scriptFiles,
  );
  check(
    "6",
    "nsis launcher script waits for app + sidecar then launches installer",
    scriptText.includes("$appExe = 'Sublate.exe'") &&
      scriptText.includes("$sidecarExe = 'VideoWorkbenchSidecar.exe'") &&
      scriptText.includes("$timeoutSec = 30") &&
      scriptText.includes("Start-Process -FilePath $installer") &&
      scriptText.includes(nsisInstallDownload.downloadedPath) &&
      scriptText.includes("Remove-Item -LiteralPath $PSCommandPath"),
    scriptText.slice(0, 400),
  );

  // ----------------------------------------------------- 7. release page guard
  const opened = [];
  const pageUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: nsisExe,
    userDataDir: fs.mkdtempSync(path.join(TMP_ROOT, "user-page-")),
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
    openExternal: (url) => opened.push(url),
  });
  updaters.push(pageUpdater);
  await pageUpdater.openReleasePage();
  check(
    "7",
    "openReleasePage opens the https fallback release page",
    opened.length === 1 && opened[0] === "https://github.com/cunnak/sublate/releases",
    opened,
  );
  await pageUpdater.revealDownloaded();
  check("7", "revealDownloaded is a no-op when nothing is downloaded", opened.length === 1);

  // ---------------------------------------- 8. hardening: traversal / cancel / url
  check(
    "8",
    "isValidVersionTag accepts plain semver",
    isValidVersionTag("1.6.0") === true && isValidVersionTag("1.6.0-rc.1") === true,
  );
  const bsChar = String.fromCharCode(92);
  check(
    "8",
    "isValidVersionTag rejects traversal, separators and junk",
    isValidVersionTag("9.9.9/../../escape") === false &&
      isValidVersionTag("9.9.9" + bsChar + ".." + bsChar + "escape") === false &&
      isValidVersionTag("../1.0.0") === false &&
      isValidVersionTag("1.0") === false &&
      isValidVersionTag("") === false,
  );
  const prefixedAssets = [
    {
      name: "sub/" + NSIS_NAME,
      browser_download_url: "https://example.test/nsis",
    },
  ];
  check(
    "8",
    "pickReleaseAsset rejects asset names with path segments",
    pickReleaseAsset(prefixedAssets, "v1.6.0", "nsis").asset === null,
    pickReleaseAsset(prefixedAssets, "v1.6.0", "nsis"),
  );

  mock.opts.release = {
    tag_name: "v9.9.9/../../escape",
    name: "evil",
    body: "",
    html_url: mock.baseUrl + "/release-page",
    draft: false,
    prerelease: false,
    assets: [
      {
        name: "Sublate-Setup-9.9.9/../../escape-win-x64.exe",
        browser_download_url: mock.baseUrl + "/download/nsis",
      },
      { name: "SHA256SUMS.txt", browser_download_url: mock.baseUrl + "/SHA256SUMS.txt" },
    ],
  };
  const traversalDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-traversal-"));
  const traversalUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: nsisExe,
    userDataDir: traversalDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
  });
  updaters.push(traversalUpdater);
  const traversalState = await traversalUpdater.check({ manual: true });
  check(
    "8",
    "malicious tag_name is rejected as invalidResponse",
    traversalState.status === "error" && traversalState.errorMessage === invalidResponseMessage,
    traversalState,
  );
  const escapeTarget = path.join(path.dirname(traversalDir), "escape");
  const traversalUpdatesDir = path.join(traversalDir, "updates");
  check(
    "8",
    "malicious tag_name creates no out-of-bounds path",
    !fs.existsSync(escapeTarget) && !fs.existsSync(traversalUpdatesDir),
    { escapeTarget: fs.existsSync(escapeTarget), traversalUpdatesDir: fs.existsSync(traversalUpdatesDir) },
  );
  const traversalInstall = await traversalUpdater.installAndRestart();
  check(
    "8",
    "install refused after rejected tag",
    traversalInstall.started === false && traversalInstall.reason === "not_ready",
    traversalInstall,
  );
  const silentTraversalUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: nsisExe,
    userDataDir: traversalDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
  });
  updaters.push(silentTraversalUpdater);
  const silentTraversalState = await silentTraversalUpdater.check({ manual: false });
  check(
    "8",
    "silent check rejects malicious tag without surfacing an error state",
    silentTraversalState.status === "idle" && silentTraversalState.errorMessage === "",
    silentTraversalState,
  );

  // ------------------------------------------ 9. non-https download url rejected
  mock.opts.release = {
    tag_name: "v1.6.0",
    name: "Sublate 1.6.0",
    body: "notes",
    html_url: mock.baseUrl + "/release-page",
    draft: false,
    prerelease: false,
    assets: [
      { name: NSIS_NAME, browser_download_url: "file:///C:/evil/" + NSIS_NAME },
      { name: "SHA256SUMS.txt", browser_download_url: mock.baseUrl + "/SHA256SUMS.txt" },
    ],
  };
  const fileUrlDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-fileurl-"));
  const fileUrlUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: nsisExe,
    userDataDir: fileUrlDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
  });
  updaters.push(fileUrlUpdater);
  const fileUrlCheck = await fileUrlUpdater.check({ manual: true });
  check("9", "file:// asset is still offered at check time", fileUrlCheck.status === "available", fileUrlCheck);
  const fileUrlDownload = await fileUrlUpdater.download();
  check(
    "9",
    "file:// download url is rejected with badUrl",
    fileUrlDownload.status === "error" &&
      fileUrlDownload.errorMessage === badUrlMessage &&
      fileUrlDownload.downloadedPath === "",
    fileUrlDownload,
  );
  const fileUrlUpdatesDir = path.join(fileUrlDir, "updates", "1.6.0");
  check(
    "9",
    "rejected url writes nothing to disk",
    !fs.existsSync(fileUrlUpdatesDir) || fs.readdirSync(fileUrlUpdatesDir).length === 0,
  );
  const fileUrlInstall = await fileUrlUpdater.installAndRestart();
  check(
    "9",
    "install refused after rejected url",
    fileUrlInstall.started === false && fileUrlInstall.reason === "not_ready",
    fileUrlInstall,
  );
  mock.opts.release = null;

  // ---------------------------------------- 10. cancel interrupts blocked read
  mock.opts.downloadPayload = PAYLOAD;
  mock.opts.sums = null;
  mock.opts.stallAfterFirstChunk = true;
  const cancelDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-cancel-"));
  const cancelUpdater = new AppUpdater({
    currentVersion: "1.5.2",
    isPackaged: true,
    execPath: nsisExe,
    userDataDir: cancelDir,
    releaseApiUrl: mock.baseUrl + "/releases/latest",
    getProxyUrl: () => "",
  });
  updaters.push(cancelUpdater);
  await cancelUpdater.check({ manual: true });
  const stalledBefore = mock.stats.stalled;
  const stalledDownload = cancelUpdater.download();
  const waitStart = Date.now();
  while (mock.stats.stalled === stalledBefore && Date.now() - waitStart < 5000) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await new Promise((resolve) => setTimeout(resolve, 80));
  check("10", "slow stream stalls after the first chunk", mock.stats.stalled > stalledBefore, mock.stats);
  const cancelStart = Date.now();
  const cancelledState = await cancelUpdater.cancelDownload();
  const cancelElapsed = Date.now() - cancelStart;
  const stalledSettled = await stalledDownload;
  check(
    "10",
    "cancelDownload interrupts a blocked reader.read() within 2s",
    cancelElapsed < 2000,
    cancelElapsed,
  );
  check(
    "10",
    "cancelled state returns to available with empty error",
    cancelledState.status === "available" &&
      cancelledState.errorMessage === "" &&
      cancelledState.downloadedPath === "" &&
      stalledSettled.status === "available",
    { cancelledState, stalledSettled },
  );
  const cancelUpdatesDir = path.join(cancelDir, "updates", "1.6.0");
  const cancelLeftover = fs.existsSync(cancelUpdatesDir) ? fs.readdirSync(cancelUpdatesDir) : [];
  check("10", "cancelled download leaves no .part file", cancelLeftover.length === 0, cancelLeftover);
  mock.opts.stallAfterFirstChunk = false;

  // ---------------------------------------------- 10b. write backpressure error-before-drain
  {
    class ProbeWriter extends EventEmitter {
      constructor() {
        super();
        this.closed = false;
      }
      write() {
        return false;
      }
      end(cb) {
        if (typeof cb === "function") cb();
      }
      destroy() {
        if (this.closed) return;
        this.closed = true;
        queueMicrotask(() => this.emit("close"));
      }
    }

    const withTimeout = (promise, ms, label) =>
      Promise.race([
        promise,
        new Promise((resolve) => setTimeout(() => resolve({ __timeout: true, label }), ms)),
      ]);

    const failing = new ProbeWriter();
    const pendingWrite = writeChunkWithBackpressure(failing, Buffer.from("chunk-a"));
    const writeListenersAttached =
      failing.listenerCount("drain") === 1 &&
      failing.listenerCount("error") === 1 &&
      failing.listenerCount("close") === 1;
    const diskError = new Error("simulated disk write failure");
    failing.emit("error", diskError);
    const settledResult = await withTimeout(
      pendingWrite.then(
        () => ({ resolved: true }),
        (err) => ({ rejected: true, sameError: err === diskError, message: String(err?.message || "") }),
      ),
      600,
      "backpressure-write",
    );
    failing.emit("drain");
    check(
      "10b",
      "error before drain rejects promptly with original error and cleans listeners",
      writeListenersAttached &&
        settledResult?.rejected === true &&
        settledResult?.sameError === true &&
        !settledResult?.__timeout &&
        failing.listenerCount("drain") === 0 &&
        failing.listenerCount("error") === 0 &&
        failing.listenerCount("close") === 0,
      { writeListenersAttached, settledResult, counts: [failing.listenerCount("drain"), failing.listenerCount("error"), failing.listenerCount("close")] },
    );

    const closing = new ProbeWriter();
    const closingWrite = writeChunkWithBackpressure(closing, Buffer.from("chunk-b"));
    closing.emit("close");
    const closeResult = await withTimeout(
      closingWrite.then(
        () => ({ resolved: true }),
        (err) => ({ rejected: true, message: String(err?.message || "") }),
      ),
      600,
      "backpressure-close",
    );
    check(
      "10b",
      "close before drain also rejects and cleans listeners",
      closeResult?.rejected === true && closeResult.message.includes("closed") &&
        closing.listenerCount("drain") === 0 && closing.listenerCount("close") === 0,
      closeResult,
    );

    const draining = new ProbeWriter();
    const drainWrite = writeChunkWithBackpressure(draining, Buffer.from("chunk-c"));
    draining.emit("drain");
    const drainResult = await withTimeout(drainWrite.then(() => "ok", () => "fail"), 600, "backpressure-drain");
    check("10b", "normal drain still resolves cleanly", drainResult === "ok" && draining.listenerCount("error") === 0, drainResult);

    // Full AppUpdater.download() against a writer that errors before emitting drain.
    mock.opts.stallAfterFirstChunk = false;
    mock.opts.chunkDelayMs = 5;
    const bpUserDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-bp-error-"));
    let fakeWriter = null;
    const bpUpdater = new AppUpdater({
      currentVersion: "1.5.2",
      isPackaged: true,
      execPath: nsisExe,
      userDataDir: bpUserDir,
      releaseApiUrl: mock.baseUrl + "/releases/latest",
      getProxyUrl: () => "",
      createWriteStream: () => {
        fakeWriter = new ProbeWriter();
        fakeWriter.write = () => {
          if (!fakeWriter.__scheduled) {
            fakeWriter.__scheduled = true;
            setTimeout(() => fakeWriter.emit("error", new Error("simulated disk write failure")), 15);
          }
          return false;
        };
        return fakeWriter;
      },
    });
    updaters.push(bpUpdater);
    await bpUpdater.check({ manual: true });
    const bpDownloadPromise = bpUpdater.download();
    const bpState = await withTimeout(bpDownloadPromise, 4000, "download-promise");
    const bpSettled = !bpState?.__timeout && bpState?.status !== "downloading";
    const cancelAfterError = await withTimeout(bpUpdater.cancelDownload(), 1000, "cancel-after-error");
    check(
      "10b",
      "AppUpdater.download settles into error (not stuck downloading) when write errors before drain",
      bpSettled && bpState.status === "error" && String(bpState.errorMessage || "").length > 0,
      bpState,
    );
    check(
      "10b",
      "cancelDownload after write failure also settles without hanging",
      !cancelAfterError?.__timeout && cancelAfterError?.status !== "downloading",
      cancelAfterError,
    );
  }

  // ---------------------------------------------- 11. static wiring assertions
  const mainSrc = fs.readFileSync(path.join(CWD, "electron", "main.ts"), "utf8");
  const shellSrc = fs.readFileSync(path.join(CWD, "electron", "shell-ipc.ts"), "utf8");
  const updaterSrc = fs.readFileSync(path.join(CWD, "electron", "updater.ts"), "utf8");
  // The smoke-runner script strings inside main.ts use single-quoted rpc names;
  // the removed duplicate sync called client.request("app.desktop_prefs.get").
  check(
    "11",
    "main.ts no longer issues a duplicate app.desktop_prefs.get",
    !mainSrc.includes("syncUpdaterAutoCheck") &&
      !mainSrc.includes('"app.desktop_prefs.get"') &&
      !mainSrc.includes("client.request<{ auto_check_updates"),
  );
  check(
    "11",
    "main.ts arms startup check only after refreshDesktopPrefs settles",
    mainSrc.includes("shell?.refreshDesktopPrefs()") && mainSrc.includes("prefsReady.finally"),
  );
  check(
    "11",
    "shell-ipc stays the single owner of app.desktop_prefs.get",
    shellSrc.includes("app.desktop_prefs.get"),
  );
  check(
    "11",
    "proxy session sets explicit fixed_servers mode",
    updaterSrc.includes("mode: \"fixed_servers\""),
  );
  // ---------------------------------------------- B3 Track C updater regressions
  {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const userDir = fs.mkdtempSync(path.join(TMP_ROOT, "user-b3-upd-"));
    const userDir2 = fs.mkdtempSync(path.join(TMP_ROOT, "user-b3-upd2-"));
    let mode = "ok";
    let tagVersion = "v1.6.0";
    const baseApi = "https://api.github.com/repos/cunnak/sublate";
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("/releases/latest")) {
        if (mode === "checkNetworkFail") throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        const base = "https://github.com/cunnak/sublate";
        const payloadObj = {
          tag_name: tagVersion,
          name: "Sublate " + tagVersion,
          body: "notes",
          html_url: base + "/page",
          draft: false,
          prerelease: false,
          assets: [
            { name: NSIS_NAME, browser_download_url: base + "/download/nsis", size: PAYLOAD.length },
            { name: "SHA256SUMS.txt", browser_download_url: base + "/SHA256SUMS.txt" },
          ],
        };
        return new Response(JSON.stringify(payloadObj), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/SHA256SUMS.txt")) {
        return new Response(sha256(PAYLOAD) + "  " + NSIS_NAME + "\n", { status: 200 });
      }
      if (u.endsWith("/stall-reader")) {
        const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); } });
        return new Response(stream, { status: 200 });
      }
      if (u.endsWith("/download/nsis")) {
        if (mode === "resetBody") {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(PAYLOAD.subarray(0, 4096));
              controller.error(Object.assign(new Error("midstream reset"), { code: "ECONNRESET" }));
            },
          });
          return new Response(stream, { status: 200, headers: { "content-length": String(PAYLOAD.length) } });
        }
        if (mode === "stallBody") {
          const stream = new ReadableStream({
            start(controller) { controller.enqueue(PAYLOAD.subarray(0, 4096)); },
          });
          return new Response(stream, { status: 200, headers: { "content-length": String(PAYLOAD.length) } });
        }
        return new Response(PAYLOAD, { status: 200, headers: { "content-length": String(PAYLOAD.length) } });
      }
      return new Response("not found", { status: 404 });
    };
    const mk = (dir) => {
      const inst = new AppUpdater({
        currentVersion: "1.5.2",
        isPackaged: true,
        execPath: makeInstallDir("nsis"),
        userDataDir: dir,
        releaseApiUrl: baseApi + "/releases/latest",
        fallbackReleasePageUrl: "https://github.com/cunnak/sublate/releases",
        getProxyUrl: () => "",
        openExternal: () => {},
        showItemInFolder: () => {},
        requestQuit: () => {},
        onStateChange: () => {},
        requestTimeoutMs: 120, streamIdleTimeoutMs: 120,
        fetchImpl,
      });
      updaters.push(inst);
      return inst;
    };
    const u1 = mk(userDir);
    const c0 = await u1.check({ manual: true });
    check("B3U", "B3 initial check reaches available", c0.status === "available", c0);
    const r0 = await u1.download();
    check("B3U", "B3 initial download reaches ready", r0.status === "ready" && r0.sha256Verified === true && fs.existsSync(r0.downloadedPath), r0);
    const readyPath = r0.downloadedPath;

    // 1. fetchWithTimeout covers body read() hang and json() hang with ETIMEDOUT TimeoutError
    const cleanups = [];
    const stallRes = await u1.fetchWithTimeout("https://github.com/cunnak/sublate/stall-reader", { method: "GET" }, undefined, cleanups);
    const reader = stallRes.body.getReader();
    const first = await Promise.race([reader.read(), sleep(1500).then(() => "HUNG")]);
    const second = await Promise.race([reader.read().then(() => "RESOLVED", (e) => e), sleep(1500).then(() => "HUNG")]);
    check("B3U", "卡死的 body read() 在 requestTimeoutMs 内以 ETIMEDOUT TimeoutError reject",
      first !== "HUNG" && second !== "HUNG" && second && second.code === "ETIMEDOUT" && second.name === "TimeoutError", { firstDone: first && first.done, code: second && second.code, name: second && second.name });
    cleanups.forEach((fn) => fn());

    // 2. check network failure after ready preserves ready
    mode = "checkNetworkFail";
    const cFail = await u1.check({ manual: true });
    check("B3U", "ready 后手动 check 网络失败保持 ready/downloadedPath/sha256Verified",
      cFail.status === "ready" && cFail.sha256Verified === true && cFail.downloadedPath === readyPath && fs.existsSync(readyPath), cFail);
    mode = "ok";
    const cSame = await u1.check({ manual: true });
    check("B3U", "同版本同资源再次 check 保持 ready 安装包状态",
      cSame.status === "ready" && cSame.sha256Verified === true && cSame.downloadedPath === readyPath, cSame);

    // 3. non-abort mid-stream failure keeps existing finalPath and removes .part, restores ready
    mode = "resetBody";
    const dReset = await Promise.race([u1.download(), sleep(5000).then(() => ({ __timeout: true }))]);
    check("B3U", "非中止中途写失败不删已有 finalPath、清 .part 且恢复 ready",
      dReset.__timeout !== true && dReset.status === "ready" && dReset.sha256Verified === true &&
      fs.existsSync(readyPath) && fs.readFileSync(readyPath).equals(PAYLOAD) && !fs.existsSync(readyPath + ".part"), dReset);

    // 4. timeout mid-stream also settles and keeps prior finalPath
    mode = "stallBody";
    const dStall = await Promise.race([u1.download(), sleep(4000).then(() => ({ __timeout: true }))]);
    check("B3U", "下载中途卡死按时超时收尾、不删已有 finalPath 且不残留 .part",
      dStall.__timeout !== true && dStall.status === "ready" && fs.existsSync(readyPath) && !fs.existsSync(readyPath + ".part"), dStall);

    // 5. failure without prior ready never leaves a bogus finalPath or .part
    mode = "resetBody";
    const u2 = mk(userDir2);
    await u2.check({ manual: true });
    const u2Final = path.join(userDir2, "updates", "1.6.0", NSIS_NAME);
    const rFail = await u2.download();
    check("B3U", "无历史 ready 时中途失败仅清 .part 且不产生 finalPath",
      rFail.status === "error" && !fs.existsSync(u2Final) && !fs.existsSync(u2Final + ".part"), rFail);
    mode = "ok";
  }
} finally {
  for (const instance of updaters) {
    try {
      instance.dispose();
    } catch {
      /* ignore */
    }
  }
  await server.close();
  if (mock) await mock.close();
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}

console.log("ok=" + ok + " red=" + red);
if (fails.length) {
  console.log(fails.join("\n"));
  process.exitCode = 1;
}
