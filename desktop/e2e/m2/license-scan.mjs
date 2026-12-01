import fs from "node:fs";
import path from "node:path";

const repo = path.resolve(process.cwd());
const lockFiles = [
  path.join(repo, "desktop", "package-lock.json"),
  path.join(repo, "desktop", "e2e", "package-lock.json"),
];
const denied = [/^GPL-2\.0/i, /^GPL-3\.0/i, /^AGPL-3\.0/i, /^SSPL/i, /^GPL-/i];
const result = { generatedAt: new Date().toISOString(), locks: [], denied: [], missingLicense: [], verdict: "pass" };

for (const lockPath of lockFiles) {
  const rel = path.relative(repo, lockPath).replace(/\\/g, "/");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  const root = path.dirname(lockPath);
  let packages = 0;
  const licenses = {};
  for (const [entry, meta] of Object.entries(lock.packages || {})) {
    if (!entry) continue;
    packages += 1;
    let license = typeof meta.license === "string" ? meta.license : "";
    const pkgJson = path.join(root, entry, "package.json");
    if (fs.existsSync(pkgJson)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgJson, "utf8"));
        if (typeof pkg.license === "string") license = pkg.license;
      } catch {
        /* keep lock metadata */
      }
    }
    if (!license) {
      result.missingLicense.push({ lock: rel, package: entry });
      continue;
    }
    for (const token of String(license).split(/\s*(?:OR|AND)\s*|[()]/i).map((value) => value.trim()).filter(Boolean)) {
      licenses[token] = (licenses[token] || 0) + 1;
      if (denied.some((pattern) => pattern.test(token))) {
        result.denied.push({ lock: rel, package: entry, license: token });
      }
    }
  }
  result.locks.push({ lock: rel, packages, licenses });
}

if (result.denied.length) result.verdict = "fail";
console.log("M2_LICENSE_SCAN=" + JSON.stringify(result));
process.exit(result.verdict === "pass" ? 0 : 1);
