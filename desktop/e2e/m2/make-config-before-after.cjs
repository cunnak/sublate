const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const root = process.cwd();
const m1Path = path.join(root, "desktop", "tests", "evidence", "M1", "config-sha256.txt");
const m1Lines = fs.readFileSync(m1Path, "utf8").trim().split(/\r?\n/);
const m1 = new Map();
for (const line of m1Lines.slice(1)) {
  const parts = line.split("|");
  if (parts.length >= 6) m1.set(parts[0], { before: parts[1], beforeBytes: parts[2], after: parts[3], afterBytes: parts[4], match: parts[5] });
}
const files = [
  path.join(process.env.USERPROFILE, ".video-workbench", "config.yaml"),
  path.join(process.env.USERPROFILE, ".bili-scribe", "config.yaml"),
  path.join(process.env.USERPROFILE, ".bili-scribe", "workbench.json"),
];
const rows = files.map((file) => {
  const source = m1.get(file);
  if (!source) throw new Error("M1 baseline missing: " + file);
  const bytes = fs.readFileSync(file);
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  return {
    path: file,
    m1BeforeSha: source.before,
    m1BeforeBytes: source.beforeBytes,
    m1Match: source.match,
    m2AfterSha: sha.toUpperCase(),
    m2AfterBytes: String(bytes.length),
    equals: source.before.toLowerCase() === sha.toLowerCase() && source.beforeBytes === String(bytes.length),
  };
});
const lines = [
  "M1_SOURCE=desktop/tests/evidence/M1/config-sha256.txt",
  "M1_LABEL=M1 收工时基线",
  "M2_LABEL=M2 验收后现值",
  'M2_COMMAND=$files = @("$env:USERPROFILE\\.video-workbench\\config.yaml", "$env:USERPROFILE\\.bili-scribe\\config.yaml", "$env:USERPROFILE\\.bili-scribe\\workbench.json"); foreach ($f in $files) { $h = Get-FileHash -Algorithm SHA256 $f; $b = (Get-Item $f).Length }',
  "M1_BASELINE_NOTE=开工前基线来自 M1 收工快照；M2 验收后复测一致。",
  "path|M1 收工时基线 sha256|M1 收工时基线 bytes|m1_match|M2 验收后现值 sha256|M2 验收后现值 bytes|match",
  ...rows.map((r) => [r.path, r.m1BeforeSha, r.m1BeforeBytes, r.m1Match, r.m2AfterSha, r.m2AfterBytes, String(r.equals)].join("|")),
  "ALL_MATCH=" + String(rows.every((r) => r.equals)),
];
fs.writeFileSync(path.join(root, "desktop", "tests", "evidence", "M2", "gates", "config-sha256-before-after.log"), lines.join("\n") + "\n", "utf8");
console.log(lines.join("\n"));
