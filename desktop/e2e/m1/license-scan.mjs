import fs from "node:fs";
import path from "node:path";
const repo = process.cwd();
const lockPath = path.join(repo, "desktop", "package-lock.json");
const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
const denied = [/^GPL-2\.0/, /^GPL-3\.0/, /^AGPL-3\.0/, /^SSPL/];
const rows = [];
const distribution = {};
let missing = 0;
for (const [rel, meta] of Object.entries(lock.packages || {})) {
  if (!rel) continue;
  let license = meta.license;
  const pkgJsonPath = path.join(repo, "desktop", rel, "package.json");
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      if (pkg.license) license = pkg.license;
    } catch {}
  }
  let value = "UNKNOWN";
  if (typeof license === "string") value = license;
  else if (license && typeof license === "object" && typeof license.type === "string") value = license.type;
  if (value === "UNKNOWN") missing += 1;
  distribution[value] = (distribution[value] || 0) + 1;
  const tokens = value.toUpperCase().replace(/[()]/g, "").split(/\s+(?:OR|AND)\s+|[/|]/).map((token) => token.trim()).filter(Boolean);
  const hit = tokens.find((token) => denied.some((pattern) => pattern.test(token)));
  if (hit) rows.push({ path: rel, license: value, deniedToken: hit });
}
const lockText = fs.readFileSync(lockPath, "utf8");
const textHits = [];
for (const pattern of ["GPL-2.0", "GPL-3.0", "AGPL-3.0", "SSPL"]) {
  const regex = new RegExp('"' + pattern, "g");
  const count = (lockText.match(regex) || []).length;
  textHits.push({ pattern, count });
}
const result = {
  lockPath,
  packageCount: Object.keys(lock.packages || {}).length - 1,
  scannedWithLicense: Object.keys(lock.packages || {}).length - 1 - missing,
  missingLicense: missing,
  deniedCount: rows.length,
  denied: rows,
  packageLockTextHits: textHits,
  distribution: Object.fromEntries(Object.entries(distribution).sort((a, b) => b[1] - a[1])),
};
console.log(JSON.stringify(result, null, 2));
