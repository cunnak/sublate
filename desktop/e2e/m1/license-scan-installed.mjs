// M1 installed dependency license scan (node_modules)
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve("node_modules");
const deny = [/^GPL-2\.0/i, /^GPL-3\.0/i, /^AGPL-3\.0/i, /^SSPL/i];
const rows = [];

async function walk(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name === ".bin" || e.name === ".cache") continue;
    const p = path.join(dir, e.name);
    if (e.name.startsWith("@")) { await walk(p); continue; }
    const pkgJson = path.join(p, "package.json");
    try {
      const pkg = JSON.parse(await readFile(pkgJson, "utf8"));
      if (pkg.name && pkg.version) rows.push({ name: pkg.name, version: pkg.version, license: typeof pkg.license === "string" ? pkg.license : (pkg.license?.type || "") });
    } catch {}
    const nested = path.join(p, "node_modules");
    await walk(nested);
  }
}
await walk(root);
const unique = [...new Map(rows.map(r => [r.name + "@" + r.version, r])).values()];
const denied = unique.filter(r => deny.some(re => re.test(r.license)));
const missing = unique.filter(r => !r.license);
const dist = {};
for (const r of unique) dist[r.license || "(missing)"] = (dist[r.license || "(missing)"] || 0) + 1;
console.log(JSON.stringify({ root, packageCount: unique.length, missingLicense: missing.length, deniedCount: denied.length, denied, distribution: Object.fromEntries(Object.entries(dist).sort((a,b)=>b[1]-a[1])) }, null, 2));
