/**
 * tests/unit/updater-release.test.mjs -- GitHub API 403/429 -> web fallback.
 * ---------------------------------------------------------------------------
 * Loads electron/updater.ts + updater-release.ts through Vite SSR and drives
 * the real AppUpdater with an in-memory fetchImpl that mimics api.github.com
 * (rate limited) and the github.com web endpoints (latest tag + expanded
 * assets HTML). Output follows the repo convention: ok=N red=M.
 */
import crypto from "node:crypto";
import fs from "node:fs";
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
const API_URL = "https://api.github.com/repos/cunnak/sublate/releases/latest";
const PAGE_URL = "https://github.com/cunnak/sublate/releases";
const DL = "/cunnak/sublate/releases/download/v1.6.0/";
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "wb-updater-release-"));
const PAYLOAD = Buffer.alloc(30_000);
for (let i = 0; i < PAYLOAD.length; i += 1) PAYLOAD[i] = (i * 13 + 5) & 0xff;
const sha = crypto.createHash("sha256").update(PAYLOAD).digest("hex");

function installExe() {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "nsis-"));
  fs.writeFileSync(path.join(dir, "Sublate.exe"), "MZ");
  fs.writeFileSync(path.join(dir, "Uninstall Sublate.exe"), "MZ");
  return path.join(dir, "Sublate.exe");
}

function withUrl(response, url) {
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function assetsHtml(hrefs) {
  return (
    '<ul class="release-assets">' +
    hrefs.map((h) => '<li><a href="' + h + '" rel="nofollow">asset</a></li>').join("") +
    "</ul>"
  );
}

const GOOD_HTML = assetsHtml([
  DL + NSIS_NAME,
  DL + PORTABLE_NAME,
  DL + "SHA256SUMS.txt",
  DL + "SHA256SUMS.txt",
  "/cunnak/sublate/archive/refs/tags/v1.6.0.zip",
]);

/** Build a fetchImpl; `cfg` selects how each endpoint answers. */
function makeFetch(cfg) {
  const calls = [];
  const impl = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, accept: init?.headers?.Accept });
    if (u === API_URL) {
      const status = cfg.apiStatus ?? 200;
      if (status !== 200) return new Response("rate limited", { status, headers: { "x-ratelimit-remaining": "0" } });
      return new Response(JSON.stringify({ tag_name: "v1.6.0", draft: false, prerelease: false, assets: [] }), { status: 200 });
    }
    if (u === PAGE_URL + "/latest") {
      if (cfg.latestStatus) return new Response("x", { status: cfg.latestStatus });
      if (cfg.latestMode === "redirect") {
        return withUrl(new Response("<html>release page</html>", { status: 200 }), "https://github.com/cunnak/sublate/releases/tag/v1.6.0");
      }
      if (cfg.latestMode === "html") {
        return new Response('<html><a href="/cunnak/sublate/releases/tag/v1.6.0">v1.6.0</a></html>', { status: 200 });
      }
      if (cfg.latestMode === "evilRedirect") {
        return withUrl(new Response("{}", { status: 200 }), "https://evil.example/cunnak/sublate/releases/tag/v1.6.0");
      }
      return new Response(JSON.stringify({ tag_name: cfg.tag ?? "v1.6.0" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.startsWith(PAGE_URL + "/expanded_assets/")) {
      if (cfg.assetsStatus) return new Response("x", { status: cfg.assetsStatus });
      return new Response(cfg.html ?? GOOD_HTML, { status: 200 });
    }
    if (u.startsWith("https://github.com" + DL)) {
      const name = decodeURIComponent(u.slice(("https://github.com" + DL).length));
      if (name === "SHA256SUMS.txt") return new Response(sha + "  " + NSIS_NAME + "\n", { status: 200 });
      return new Response(PAYLOAD, { status: 200, headers: { "content-length": String(PAYLOAD.length) } });
    }
    return new Response("not found", { status: 404 });
  };
  return { impl, calls };
}

const server = await createServer({
  root: CWD,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});
const updaters = [];

try {
  const { AppUpdater, pickReleaseAsset, isValidVersionTag } = await server.ssrLoadModule("/electron/updater.ts");
  const rel = await server.ssrLoadModule("/electron/updater-release.ts");
  const { mt } = await server.ssrLoadModule("/electron/i18n.ts");
  const rateLimitMsg = mt("updater.error.rateLimit");
  const badUrlMsg = mt("updater.error.badUrl");
  const httpMsg500 = mt("updater.error.http", { status: "500" });

  const mk = (fetchImpl, extra) => {
    const inst = new AppUpdater({
      currentVersion: "1.5.2",
      isPackaged: true,
      execPath: installExe(),
      userDataDir: fs.mkdtempSync(path.join(TMP_ROOT, "user-")),
      releaseApiUrl: API_URL,
      fallbackReleasePageUrl: PAGE_URL,
      getProxyUrl: () => "",
      requestTimeoutMs: 2000,
      fetchImpl,
      ...extra,
    });
    updaters.push(inst);
    return inst;
  };

  check("0", "i18n rateLimit copy exists in both locales", rateLimitMsg !== "updater.error.rateLimit" && rateLimitMsg.length > 10, rateLimitMsg);
  check("0", "updater still re-exports isValidVersionTag", isValidVersionTag("1.6.0") === true && isValidVersionTag("../1.6.0") === false);

  // ---------------------------------------------- pure: URL policy + parsing
  check("1", "official url: github.com https", rel.isOfficialReleaseUrl("https://github.com/a/b", false) === true);
  check("1", "official url: objects host", rel.isOfficialReleaseUrl("https://objects.githubusercontent.com/x", false) === true);
  check("1", "official url: release-assets host", rel.isOfficialReleaseUrl("https://release-assets.githubusercontent.com/x", false) === true);
  check("1", "official url: lookalike host rejected", rel.isOfficialReleaseUrl("https://github.com.evil.example/x", false) === false);
  check("1", "official url: subdomain rejected", rel.isOfficialReleaseUrl("https://evil.github.com/x", false) === false);
  check("1", "official url: userinfo rejected", rel.isOfficialReleaseUrl("https://github.com@evil.example/x", false) === false);
  check("1", "official url: plain http rejected", rel.isOfficialReleaseUrl("http://github.com/x", false) === false);
  check("1", "official url: local http only with allowLocal", rel.isOfficialReleaseUrl("http://127.0.0.1:9/x", false) === false && rel.isOfficialReleaseUrl("http://127.0.0.1:9/x", true) === true);
  check("1", "official url: non-local http rejected even with allowLocal", rel.isOfficialReleaseUrl("http://evil.example/x", true) === false);
  check("1", "local mock detection", rel.isLocalMockApiUrl("http://localhost:8/releases/latest") === true && rel.isLocalMockApiUrl(API_URL) === false);

  const parsed = rel.parseExpandedAssets(
    assetsHtml([
      DL + NSIS_NAME,
      DL + NSIS_NAME,
      DL + PORTABLE_NAME + "?x=1&amp;y=2",
      DL + "SHA256SUMS.txt",
      DL + "..%2F..%2Fevil.exe",
      DL + "sub%2FSHA256SUMS.txt",
      DL + "Other.exe",
      "/other/repo/releases/download/v1.6.0/" + NSIS_NAME,
      "https://evil.example" + DL + "SHA256SUMS.txt",
      "/cunnak/sublate/releases/download/v9.9.9/" + PORTABLE_NAME,
    ]),
    PAGE_URL,
    "v1.6.0",
  );
  const names = parsed.map((a) => a.name).sort();
  check("2", "parseExpandedAssets keeps exactly the three wanted, deduplicated", names.join("|") === [NSIS_NAME, PORTABLE_NAME, "SHA256SUMS.txt"].sort().join("|"), names);
  check("2", "parseExpandedAssets resolves relative links on the web origin, drops query", parsed.every((a) => a.browser_download_url === "https://github.com" + DL + a.name), parsed);
  const picked = pickReleaseAsset(parsed, "v1.6.0", "nsis");
  check("2", "pickReleaseAsset works on parsed assets", picked.asset?.name === NSIS_NAME && picked.checksums?.name === "SHA256SUMS.txt");
  check("2", "tag mismatch / empty html yields no assets", rel.parseExpandedAssets("", PAGE_URL, "v1.6.0").length === 0);

  // ------------------------------------------- 3. API 403 -> JSON web tag
  {
    const f = makeFetch({ apiStatus: 403 });
    const u = mk(f.impl);
    const st = await u.check({ manual: true });
    check("3", "403 falls back to web and reaches available", st.status === "available" && st.latestVersion === "1.6.0" && st.assetName === NSIS_NAME && st.errorMessage === "", st);
    check("3", "fallback releaseUrl is <base>/tag/<tag>", st.releaseUrl === PAGE_URL + "/tag/v1.6.0", st.releaseUrl);
    const latestCall = f.calls.find((c) => c.url === PAGE_URL + "/latest");
    check("3", "web probe asks for JSON", latestCall?.accept === "application/json", f.calls);
    check("3", "expanded_assets uses encoded tag", f.calls.some((c) => c.url === PAGE_URL + "/expanded_assets/v1.6.0"), f.calls);
    const dl = await u.download();
    check("3", "fallback download passes mandatory SHA256SUMS verification", dl.status === "ready" && dl.sha256Verified === true && fs.existsSync(dl.downloadedPath), dl);
  }

  // ---------------------------------- 4. API 429 -> redirect url / html tag
  for (const mode of ["redirect", "html"]) {
    const f = makeFetch({ apiStatus: 429, latestMode: mode });
    const st = await mk(f.impl).check({ manual: true });
    check("4", "429 + " + mode + " tag resolution reaches available", st.status === "available" && st.latestVersion === "1.6.0", st);
  }

  // ------------------------------- 5. fallback not used for other failures
  {
    const f = makeFetch({ apiStatus: 500 });
    const st = await mk(f.impl).check({ manual: true });
    check("5", "HTTP 500 is reported as-is without web fallback", st.status === "error" && st.errorMessage === httpMsg500 && f.calls.length === 1, { st, calls: f.calls.length });
  }

  // ------------------------------------------------ 6. dual-path failures
  {
    const cases = [
      ["web latest 429", { apiStatus: 403, latestStatus: 429 }],
      ["web latest 403", { apiStatus: 429, latestStatus: 403 }],
      ["web latest 404", { apiStatus: 403, latestStatus: 404 }],
      ["expanded_assets 429", { apiStatus: 403, assetsStatus: 429 }],
      ["invalid tag", { apiStatus: 403, tag: "v1.6.0/../../x" }],
      ["empty tag", { apiStatus: 403, tag: "" }],
    ];
    for (const [label, cfg] of cases) {
      const st = await mk(makeFetch(cfg).impl).check({ manual: true });
      check("6", "dual failure (" + label + ") shows rate-limit copy", st.status === "error" && st.errorMessage === rateLimitMsg, st);
    }
    const unreachable = async (url) => {
      if (String(url) === API_URL) return new Response("x", { status: 403 });
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    };
    const st = await mk(unreachable).check({ manual: true });
    check("6", "API 403 + unreachable web shows rate-limit copy", st.status === "error" && st.errorMessage === rateLimitMsg, st);
    const silent = await mk(makeFetch({ apiStatus: 403, latestStatus: 429 }).impl).check({ manual: false });
    check("6", "silent check swallows the error", silent.status === "idle" && silent.errorMessage === "", silent);
  }

  // -------------------------------------------- 7. host policy / rejection
  {
    const evil = await mk(makeFetch({ apiStatus: 403, latestMode: "evilRedirect" }).impl).check({ manual: true });
    check("7", "redirect to a non-GitHub host is rejected", evil.status === "error" && evil.errorMessage === badUrlMsg, evil);
    const offHost = makeFetch({
      apiStatus: 403,
      html: assetsHtml(["https://evil.example" + DL + NSIS_NAME, "https://evil.example" + DL + "SHA256SUMS.txt"]),
    });
    const st = await mk(offHost.impl).check({ manual: true });
    check("7", "assets on a foreign host are never selected", st.assetName === "" && st.errorMessage === mt("updater.error.noAsset"), st);
    const badBase = makeFetch({ apiStatus: 403 });
    const bad = await mk(badBase.impl, { fallbackReleasePageUrl: "https://evil.example/cunnak/sublate/releases" }).check({ manual: true });
    check("7", "non-official fallback page url is refused before any web request", bad.status === "error" && bad.errorMessage === badUrlMsg && badBase.calls.length === 1, { bad, calls: badBase.calls.length });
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
