import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { resolveEffectiveSkin } = require(path.join(here, "..", "..", "dist-electron", "electron", "titlebar-theme.js"));
const { PowerSaveController } = require(path.join(here, "..", "..", "dist-electron", "electron", "power-save.js"));

const cases = [];
for (const skin of ["studio", "ark", "exhibition"]) {
  for (const dark of [true, false]) cases.push({ skin, dark, expected: skin });
}
cases.push({ skin: "system", dark: true, expected: "studio" });
cases.push({ skin: "system", dark: false, expected: "exhibition" });
for (const item of cases) {
  assert.equal(resolveEffectiveSkin(item.skin, item.dark), item.expected, JSON.stringify(item));
}

class FakeBlocker {
  constructor() { this.starts = 0; this.stops = 0; this.id = 0; this.active = false; }
  start() { this.starts += 1; this.id += 1; this.active = true; return this.id; }
  stop(id) { if (id !== this.id) throw new Error("unexpected blocker id " + id); this.stops += 1; this.active = false; }
  isStarted(id) { return this.active && id === this.id; }
}
const fake = new FakeBlocker();
let heavy = true;
const power = new PowerSaveController(fake, () => heavy);
const powerStates = [];
powerStates.push(power.refresh("heavy-start"));
heavy = false;
powerStates.push(power.refresh("failed-terminal"));
heavy = true;
powerStates.push(power.refresh("retry-start"));
heavy = false;
powerStates.push(power.refresh("cancelled-terminal"));
power.dispose();
powerStates.push(power.getStatus());
if (fake.starts !== 2 || fake.stops !== 2 || power.getStatus().active !== false) {
  throw new Error("power transitions failed: " + JSON.stringify({ starts: fake.starts, stops: fake.stops, status: power.getStatus() }));
}
console.log(JSON.stringify({ ok: true, skinCases: cases.length, cases, power: { starts: fake.starts, stops: fake.stops, activeAfterDispose: power.getStatus().active, states: powerStates } }));
