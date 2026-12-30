/**
 * tests/unit/virtual-window.test.mjs -- Wave 2 frontend rendering hot-path unit tests.
 * Verifies threshold passthrough, 3,000-row slicing + height conservation, pinned active/editing
 * row inclusion, scroll-into-view math, and TimelinePanel dual-canvas playhead decoupling.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
process.chdir(DESKTOP);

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

const isStrictlyAscending = (list) => list.every((val, idx) => idx === 0 || val > list[idx - 1]);

const server = await createServer({
  root: DESKTOP,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

try {
  const vw = await server.ssrLoadModule("/src/panels/useVirtualWindow.ts");
  const po = await server.ssrLoadModule("/src/timeline/playhead-overlay.ts");

  // 1. Threshold <= 120 and viewportHeight <= 0 passthrough
  for (const count of [0, 1, 50, 120]) {
    const res = vw.computeVirtualWindow({ count, scrollTop: 200, viewportHeight: 480, rowHeight: 35 });
    check(
      "VW-1",
      "count=" + count + " <= 120 bypasses virtualization",
      !res.virtualized && res.start === 0 && res.end === count && res.topPad === 0 && res.bottomPad === 0 && res.indices.length === count,
      res,
    );
  }
  for (const vh of [0, -25]) {
    const res = vw.computeVirtualWindow({ count: 3000, scrollTop: 500, viewportHeight: vh, rowHeight: 35 });
    check(
      "VW-1",
      "viewportHeight=" + vh + " falls back to full render for headless tests",
      !res.virtualized && res.start === 0 && res.end === 3000 && res.topPad === 0 && res.bottomPad === 0 && res.indices.length === 3000,
    );
  }

  // 2. 3,000-row slicing & spacer height conservation
  const COUNT = 3000;
  const ROW_H = 35;
  const VIEW_H = 490;
  for (const scrollTop of [0, 700, 35000, 70000, 105000, 999999]) {
    const res = vw.computeVirtualWindow({ count: COUNT, scrollTop, viewportHeight: VIEW_H, rowHeight: ROW_H, overscan: 24 });
    const conserved = res.topPad + res.indices.length * ROW_H + res.bottomPad === COUNT * ROW_H;
    check(
      "VW-2",
      "3000 rows @ scrollTop=" + scrollTop + " slices <=90 rows and conserves height",
      res.virtualized && res.indices.length > 0 && res.indices.length <= 90 && conserved && isStrictlyAscending(res.indices),
      { len: res.indices.length, topPad: res.topPad, bottomPad: res.bottomPad },
    );
  }

  // 3. Pinned active/editing row safety + offset conservation
  {
    const res = vw.computeVirtualWindow({
      count: COUNT, scrollTop: 52500, viewportHeight: VIEW_H, rowHeight: ROW_H, overscan: 24,
      pinnedIndices: [-3, 4, 4, 1505, 2992, 9999],
    });
    let cursor = 0;
    let runsConserved = Array.isArray(res.runs) && res.runs.length === 3;
    for (const run of res.runs) {
      runsConserved = runsConserved && run.top === run.start * ROW_H &&
        run.spacerBefore === Math.max(0, run.top - cursor);
      cursor = run.end * ROW_H;
    }
    const conserved = runsConserved && cursor + res.bottomPad === COUNT * ROW_H &&
      res.runs.reduce((n, run) => n + (run.end - run.start), 0) === res.indices.length;
    const startRun = res.runs.find((run) => run.start === res.start);
    check(
      "VW-3",
      "pinned leading/in-window/trailing indices stay mounted and contiguous runs conserve offsets",
      res.virtualized &&
        res.indices.includes(4) && res.indices.includes(1505) && res.indices.includes(2992) &&
        !res.indices.includes(-3) && !res.indices.includes(9999) &&
        isStrictlyAscending(res.indices) && conserved && Boolean(startRun) &&
        startRun.top === res.start * ROW_H && res.topPad === res.runs[0].spacerBefore,
      { start: res.start, runs: res.runs, bottomPad: res.bottomPad },
    );
  }

  // 4. Scroll-into-view minimal delta math
  check(
    "VW-4",
    "computeScrollTopForIndex returns null when row is visible",
    vw.computeScrollTopForIndex({ index: 5, count: 500, rowHeight: 35, scrollTop: 100, viewportHeight: 400, headerOffset: 32 }) === null,
  );
  check(
    "VW-4",
    "computeScrollTopForIndex scrolls up minimally when above viewport",
    vw.computeScrollTopForIndex({ index: 2, count: 500, rowHeight: 35, scrollTop: 300, viewportHeight: 400, headerOffset: 32 }) === 70,
  );
  check(
    "VW-4",
    "computeScrollTopForIndex scrolls down minimally accounting for sticky header",
    vw.computeScrollTopForIndex({ index: 20, count: 500, rowHeight: 35, scrollTop: 0, viewportHeight: 382, headerOffset: 32 }) === 21 * 35 - 350,
  );

  // 5. Playhead X coordinate math & overlay drawing
  {
    const viewport = { start: 10, secondsPerPixel: 0.1 };
    const mid = po.computePlayheadX(viewport, 25, 800);
    const leftEdge = po.computePlayheadX(viewport, 10, 800);
    const offLeft = po.computePlayheadX(viewport, 5, 800);
    const offRight = po.computePlayheadX(viewport, 120, 800);
    check(
      "PO-1",
      "computePlayheadX half-pixel alignment and stage bounds",
      mid.cssX === 150 && mid.strokeX === 150.5 && mid.visible &&
        leftEdge.cssX === 0 && leftEdge.strokeX === 0.5 && leftEdge.visible &&
        !offLeft.visible && !offRight.visible,
      { mid, leftEdge, offLeft, offRight },
    );

    const ops = [];
    const mockCtx = {
      strokeStyle: "", lineWidth: 0,
      setTransform: (...args) => ops.push(["setTransform", ...args]),
      clearRect: (...args) => ops.push(["clearRect", ...args]),
      beginPath: () => ops.push(["beginPath"]),
      moveTo: (...args) => ops.push(["moveTo", ...args]),
      lineTo: (...args) => ops.push(["lineTo", ...args]),
      stroke: () => ops.push(["stroke"]),
    };
    const mockCanvas = { width: 0, height: 0, style: { width: "", height: "" }, getContext: () => mockCtx };
    const drawn = po.drawPlayheadOverlay(mockCanvas, {
      viewport, playhead: 25, stageWidth: 800, stageHeight: 96, dpr: 2, accentColor: "var(--accent)",
    });
    check(
      "PO-2",
      "drawPlayheadOverlay scales buffer by DPR and strokes 1px vertical line",
      drawn && drawn.strokeX === 150.5 && mockCanvas.width === 1600 && mockCanvas.height === 192 &&
        ops.some((op) => op[0] === "clearRect" && op[3] === 800 && op[4] === 96) &&
        ops.some((op) => op[0] === "moveTo" && op[1] === 150.5 && op[2] === 0) &&
        ops.some((op) => op[0] === "lineTo" && op[1] === 150.5 && op[2] === 96) &&
        ops.some((op) => op[0] === "stroke"),
      { width: mockCanvas.width, height: mockCanvas.height, ops },
    );
  }

  // 6. Base/overlay canvas useEffect decoupling in TimelinePanel.tsx
  const timelineSrc = fs.readFileSync(path.join(DESKTOP, "src/panels/TimelinePanel.tsx"), "utf8");
  const baseEffectStart = timelineSrc.indexOf("const canvas = canvasRef.current;");
  const overlayEffectStart = timelineSrc.indexOf("const overlay = playheadCanvasRef.current;");
  const baseEffectBlock = baseEffectStart > 0 && overlayEffectStart > baseEffectStart
    ? timelineSrc.slice(baseEffectStart, overlayEffectStart)
    : "";
  const baseDeps = (baseEffectBlock.match(/},\s*\[([\s\S]*?)\]\);/) || [])[1] || "";
  check(
    "PO-3",
    "TimelinePanel base canvas useEffect omits playhead and delegates cursor to playheadCanvasRef",
    baseEffectStart > 0 && overlayEffectStart > baseEffectStart && baseDeps.length > 0 &&
      !/\bplayhead\b/.test(baseDeps) && timelineSrc.includes("ref={playheadCanvasRef}"),
    { baseDeps },
  );
} finally {
  await server.close();
}

console.log("ok=" + ok + " red=" + red);
if (fails.length) {
  console.log(fails.join("\n"));
  process.exitCode = 1;
}
