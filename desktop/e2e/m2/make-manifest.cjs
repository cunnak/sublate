const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const repo = process.cwd();
const metrics = JSON.parse(fs.readFileSync(path.join(repo, "desktop", "tests", "evidence", "M2", "e2e-metrics.json"), "utf8"));
const rows = metrics.screenshots.map((shot) => {
  const file = path.join(repo, shot.file);
  const bytes = fs.readFileSync(file);
  return { ...shot, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
});
const out = {
  generatedAt: new Date().toISOString(),
  source: "desktop/tests/evidence/M2/e2e-metrics.json",
  policy: "PNG files live only in docs/screenshots/desktop-pro-m2; this manifest contains paths and hashes, not copies.",
  screenshots: rows,
};
fs.writeFileSync(path.join(repo, "desktop", "tests", "evidence", "M2", "screenshot-manifest.json"), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify({ count: rows.length, names: rows.map((r) => r.name) }));
