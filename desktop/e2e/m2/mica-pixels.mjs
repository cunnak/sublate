import fs from "node:fs";
import crypto from "node:crypto";
import { readPng, pixelAt } from "./png.mjs";

const files = [
  ["on", "docs/screenshots/desktop-pro-m2/m2-mica-real-window-on.png"],
  ["off", "docs/screenshots/desktop-pro-m2/m2-mica-real-window-off.png"],
];
const samples = {};
for (const [state, file] of files) {
  const bytes = fs.readFileSync(file);
  const image = readPng(file);
  samples[state] = {
    file,
    bytes: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    width: image.width,
    height: image.height,
    titlebarDragArea: pixelAt(image, 400, 10).hex,
    nativeButtonArea: pixelAt(image, 1260, 10).hex,
  };
}
const payload = {
  method: "wincu windows_computer_use_screenshot nativeWindowHandle=14225638; sample points (400,10)/(1260,10) with desktop/e2e/m2/png.mjs",
  samples,
};
const out = "desktop/tests/evidence/M2/mica-real-window-pixels.json";
fs.writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
console.log(JSON.stringify({ out, bytes: fs.statSync(out).size, samples }, null, 2));
