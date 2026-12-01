/**
 * e2e/m5/unit-checks.mjs —— M5 专业剪辑核心的纯函数单测（不依赖 Electron、不起窗口）。
 * ---------------------------------------------------------------------------
 * 唯一写者：qa-e2e-parity-implementer。只落 desktop/e2e/m5/**，绝不改产品源码。
 *
 * 为什么先打包：源码按 bundler 语义写 from "./stack"（无扩展名），node 直接
 * import 会解析失败；沿用 M4 的做法用 vite/rolldown 把 M5 纯逻辑打成一个 ESM，
 * 外部化 react / lucide / radix，产物落 e2e/m5/.out（本目录内，跑完清理）。
 *
 * 覆盖（M5-ds-kickoff.md 第 2 节 M5-4 第一条）：
 *   1. 时间轴指针锚定缩放（全片 → 帧级多步，指针对应时间点像素误差 ≤ 1px）
 *   2. 平移边界、时间码解析/格式化（HH:MM:SS:FF / MM:SS.mmm / 纯毫秒与秒）
 *   3. J/K/L 倍速状态机
 *   4. 历史栈：push 超 100 步裁剪、undo/redo、跨步 jumpTo 严格一致、新 push 截断 redo
 *   5. 自动保存：2s 防抖 + 10s 上限、dirty 快照与崩溃恢复判定
 *   6. 导出队列错误码映射：HWENC_* 展示软解入口、DISK_FULL 不展示
 *   7. 字幕编辑历史：真实 history/store 的 push/undo/redo/jumpTo + scope=subtitle 的 label/summary
 *   8. 切片快照历史：createClipSliceCommand 的深拷贝可逆性、分割边界衔接、删除还原
 *
 * 退出码：0 = 全绿；1 = 有红；2 = 模块加载/环境失败（rc 不在 (0,1) 一律按“没跑起来”报）。
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import * as path from "node:path";
import * as fs from "node:fs";

// 必须用 fileURLToPath：仓库路径里有全角括号（videoworkbench（dsh）），
// 手工解码 import.meta.url 的 pathname 会把 %EF%BC%88 留在字符串里 ⇒ 路径不存在。
const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");

const checks = [];
const uncovered = [];

/** 逐条执行断言；支持 async（自动保存与历史栈的用例需要 await）。 */
async function check(group, name, fn) {
  let pass = false;
  let detail;
  try {
    const result = await fn();
    if (result === undefined || result === true) pass = true;
    else if (result && typeof result === "object") pass = result.ok === undefined ? true : Boolean(result.ok);
    else pass = Boolean(result);
    detail = result && typeof result === "object" ? result.detail : undefined;
  } catch (error) {
    pass = false;
    detail = "threw: " + String(error && error.stack ? error.stack.split("\n").slice(0, 4).join(" | ") : error);
  }
  checks.push({ group, name, pass, detail });
  console.log((pass ? "[ok] " : "[FAIL] ") + group + " :: " + name + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
  return pass;
}

function eq(actual, expected, label) {
  if (Object.is(actual, expected)) return true;
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error((label || "value") + " expected " + b + " got " + a);
  return true;
}

function ok(condition, message) {
  if (!condition) throw new Error(message || "assertion failed");
  return true;
}

function near(actual, expected, tolerance, label) {
  if (!Number.isFinite(actual)) throw new Error((label || "value") + " not finite: " + actual);
  if (Math.abs(actual - expected) > tolerance) {
    throw new Error((label || "value") + " expected " + expected + " ± " + tolerance + " got " + actual);
  }
  return true;
}

/* ===================================================================== *
 * 打包：把 M5 纯逻辑模块打成一个 ESM（产物与入口都在 e2e/m5 内，跑完清理）
 * ===================================================================== */
const ENTRY_SOURCE = [
  'export * as viewport from "../../src/timeline/viewport-math.ts";',
  'export * as historyStack from "../../src/history/stack.ts";',
  'export * as historyStore from "../../src/history/store.tsx";',
  'export * as autoSave from "../../src/recovery/auto-save.ts";',
  'export * as draftRegistry from "../../src/recovery/draft-registry.ts";',
  'export * as queueMenu from "../../src/panels/queue-menu.ts";',
  'export * as exportPanel from "../../src/panels/ExportQueuePanel.tsx";',
  'export * as recoveryModal from "../../src/components/RecoveryModal.tsx";',
  'export * as clipCommand from "../../src/history/clip-command.ts";',
].join("\n");

async function bundleLogic() {
  const { build } = await import("vite");
  const outDir = path.join(here, ".out");
  const entryPath = path.join(here, ".entry.ts");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.writeFileSync(entryPath, ENTRY_SOURCE, "utf8");
  try {
    await build({
      configFile: false,
      logLevel: "silent",
      root: desktop,
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        target: "es2022",
        lib: {
          entry: entryPath,
          formats: ["es"],
          fileName: () => "logic.mjs",
        },
        rollupOptions: {
          // React/Radix/lucide 只在组件里用到；外部化后仍能加载。
          // 产物在 e2e/m5/.out，node 会沿目录向上找到 desktop/node_modules。
          external: ["react", "react-dom", "react/jsx-runtime", "lucide-react", /^@radix-ui\//, /^dockview/],
        },
      },
    });
  } finally {
    fs.rmSync(entryPath, { force: true });
  }
  return pathToFileURL(path.join(outDir, "logic.mjs")).href;
}

/* ===================================================================== *
 * 1. 时间轴视口数学：指针锚定缩放
 * ===================================================================== */
async function runViewportZoom(vp) {
  await check("1-viewport-zoom", "全片→帧级多步放大：6 个指针位置锚定误差均 ≤ 1px", () => {
    const width = 1200;
    const duration = 600;
    const fps = 30;
    const bounds = { duration, width, fps };
    const frameSpp = 1 / (vp.MAX_FRAME_PIXELS * fps);
    const pointers = [0, 1, width * 0.25, width * 0.5, width * 0.9, width - 1];
    let worstErrorPx = 0;
    let maxSteps = 0;
    for (const pointerX of pointers) {
      let view = vp.fitAll(duration, width, fps);
      const anchorTime = vp.xToTime(view, pointerX);
      let steps = 0;
      while (view.secondsPerPixel > frameSpp * (1 + 1e-9) && steps < 100) {
        view = vp.zoomAroundAnchor(view, pointerX, width, 1.4, bounds);
        const errorPx = Math.abs(vp.timeToX(view, anchorTime) - pointerX);
        if (errorPx > worstErrorPx) worstErrorPx = errorPx;
        steps += 1;
      }
      near(view.secondsPerPixel, frameSpp, 1e-9, "pointer " + pointerX + " 应到达帧级上限");
      ok(steps >= 8, "pointer " + pointerX + " 多步缩放步数应 >= 8，实际 " + steps);
      if (steps > maxSteps) maxSteps = steps;
    }
    ok(worstErrorPx <= 1, "最大锚定误差应 ≤ 1px，实际 " + worstErrorPx + "px");
    return { detail: { worstErrorPx: Number(worstErrorPx.toExponential(3)), maxSteps, frameSpp } };
  });

  await check("1-viewport-zoom", "帧级上限：1 帧正好 6px（MAX_FRAME_PIXELS=6）", () => {
    eq(vp.MAX_FRAME_PIXELS, 6);
    eq(vp.DEFAULT_FPS, 30);
    const fps = 30;
    const view = { start: 0, secondsPerPixel: 1 / (6 * fps) };
    near(vp.timeToX(view, 1 / fps), 6, 1e-9, "1 帧像素宽");
    near(vp.xToTime(view, 6), 1 / fps, 1e-12, "6px 反解 1 帧");
    return true;
  });

  await check("1-viewport-zoom", "缩小到全片后夹在 fitAll（start=0，secondsPerPixel=max）", () => {
    const width = 1000;
    const duration = 90;
    const fps = 30;
    const bounds = { duration, width, fps };
    let view = vp.fitAll(duration, width, fps);
    for (let index = 0; index < 12; index += 1) {
      view = vp.zoomAroundAnchor(view, width * 0.5, width, 2, bounds);
    }
    near(view.secondsPerPixel, 1 / (6 * fps), 1e-9, "先放大到帧级");
    for (let index = 0; index < 20; index += 1) {
      view = vp.zoomAroundAnchor(view, width * 0.5, width, 0.5, bounds);
    }
    const fit = vp.fitAll(duration, width, fps);
    near(view.secondsPerPixel, fit.secondsPerPixel, 1e-12, "缩到全片的上限");
    near(view.start, 0, 1e-9, "全片左边界归零");
    return true;
  });
}

/* ===================================================================== *
 * 2. 时间轴视口数学：平移边界
 * ===================================================================== */
async function runViewportPan(vp) {
  await check("2-viewport-pan", "左右平移在 start=0 与 duration-visible 处夹紧", () => {
    const width = 800;
    const duration = 120;
    const fps = 30;
    const bounds = { duration, width, fps };
    const fit = vp.fitAll(duration, width, fps);
    near(vp.panViewport(fit, -999, bounds).start, 0, 1e-9, "全片左移不越界");
    near(vp.panViewport(fit, 999, bounds).start, 0, 1e-9, "全片右移不越界（无可移空间）");
    const zoomed = vp.zoomAroundAnchor(fit, 400, width, 4, bounds);
    near(zoomed.secondsPerPixel, 0.0375, 1e-12, "4× 放大后的 spp");
    near(zoomed.start, 45, 1e-9, "4× 放大后的左边界");
    near(vp.panViewport(zoomed, 99999, bounds).start, duration - 800 * 0.0375, 1e-9, "右边界夹紧");
    near(vp.panViewport(zoomed, -99999, bounds).start, 0, 1e-9, "左边界夹紧");
    return true;
  });

  await check("2-viewport-pan", "无 bounds 时只保证 start ≥ 0；clampViewport 夹紧非法倍率", () => {
    near(vp.panViewport({ start: 0, secondsPerPixel: 0.1 }, 50).start, 5, 1e-12);
    near(vp.panViewport({ start: 0, secondsPerPixel: 0.1 }, -50).start, 0, 1e-12);
    const clamped = vp.clampViewport({ start: 999, secondsPerPixel: 999 }, { duration: 10, width: 100, fps: 30 });
    near(clamped.secondsPerPixel, 10 / 100, 1e-12, "非法倍率夹到全片上限");
    near(clamped.start, 0, 1e-12, "右越界后 start 归零");
    eq(vp.visibleRange({ start: 10, secondsPerPixel: 0.1 }, 800), { start: 10, end: 90 });
    return true;
  });
}

/* ===================================================================== *
 * 3. 时间码解析 / 格式化
 * ===================================================================== */
async function runTimecode(vp) {
  await check("3-timecode", "解析：HH:MM:SS:FF、HH:MM:SS.mmm、MM:SS、纯毫秒与秒、帧", () => {
    eq(vp.parseTimecode("00:01:02:15", 30), 62.5, "HH:MM:SS:FF");
    eq(vp.parseTimecode("01:02:03.250", 30), 3723.25, "HH:MM:SS.mmm");
    eq(vp.parseTimecode("02:03.500", 30), 123.5, "MM:SS.mmm");
    eq(vp.parseTimecode("02:03", 30), 123, "MM:SS");
    eq(vp.parseTimecode("1500ms", 30), 1.5, "纯毫秒");
    eq(vp.parseTimecode("12.5s", 30), 12.5, "带秒单位");
    eq(vp.parseTimecode("12.5", 30), 12.5, "纯秒（可带小数）");
    eq(vp.parseTimecode("90f", 30), 3, "帧数按 fps 折算");
    eq(vp.parseTimecode("90frames", 30), 3, "frames 全称");
    eq(vp.parseTimecode("1:2:3:4", 30), 3723 + 4 / 30, "四段宽松求和");
    return true;
  });

  await check("3-timecode", "非法/负数输入返回 null（不静默跳到 0）", () => {
    eq(vp.parseTimecode("", 30), null);
    eq(vp.parseTimecode("   ", 30), null);
    eq(vp.parseTimecode("abc", 30), null);
    eq(vp.parseTimecode("-1", 30), null);
    eq(vp.parseTimecode("-1:00", 30), null, "负分钟段");
    eq(vp.parseTimecode("1:2:3:4:5", 30), null);
    eq(vp.parseTimecode("1:aa", 30), null);
    eq(vp.parseTimecode("1500ms", 30), 1.5, "合法值仍然可用");
    return true;
  });

  await check("3-timecode", "格式化：HH:MM:SS:FF / MM:SS.mmm 与往返一致", () => {
    eq(vp.formatTimecode(62.5, 30), "00:01:02:15");
    eq(vp.formatTimecode(3661.5, 30), "01:01:01:15");
    eq(vp.formatTimecode(0, 30), "00:00:00:00");
    eq(vp.formatClock(123.456), "02:03.456");
    eq(vp.formatClock(0.5), "00:00.500");
    eq(vp.formatClock(null), "--:--.---");
    for (const time of [0, 1 / 30, 62.5, 3661.5]) {
      near(vp.parseTimecode(vp.formatTimecode(time, 30), 30), time, 1e-9, "round-trip " + time);
    }
    return true;
  });
}

/* ===================================================================== *
 * 4. J/K/L 倍速状态机
 * ===================================================================== */
async function runShuttle(vp) {
  await check("4-shuttle", "L 正向 1→2→4→4，J 反向 -1→-2→-4→-4，K 立即归零", () => {
    let rate = 0;
    const forward = [];
    for (const action of ["l", "l", "l", "l"]) {
      rate = vp.nextShuttleRate(rate, action);
      forward.push(rate);
    }
    eq(forward, [1, 2, 4, 4], "L 序列");
    rate = 0;
    const backward = [];
    for (const action of ["j", "j", "j", "j"]) {
      rate = vp.nextShuttleRate(rate, action);
      backward.push(rate);
    }
    eq(backward, [-1, -2, -4, -4], "J 序列");
    eq(vp.nextShuttleRate(4, "k"), 0, "K 从 4× 归零");
    eq(vp.nextShuttleRate(-4, "k"), 0, "K 从 -4× 归零");
    return true;
  });

  await check("4-shuttle", "反方向按键从 0 起算；跨方向切换符合 NLE 习惯", () => {
    eq(vp.nextShuttleRate(2, "j"), -1, "正向 2× 按 J 从 -1 起算");
    eq(vp.nextShuttleRate(-2, "l"), 1, "反向 -2× 按 L 从 1 起算");
    eq(vp.nextShuttleRate(1, "l"), 2);
    eq(vp.nextShuttleRate(-1, "j"), -2);
    eq(vp.nextShuttleRate(0, "l"), 1, "0 起 L=1");
    eq(vp.nextShuttleRate(0, "j"), -1, "0 起 J=-1");
    return true;
  });
}

/* ===================================================================== *
 * 5. 历史栈
 * ===================================================================== */
function counterCommands() {
  const model = { value: 0, log: [] };
  const make = (delta) => ({
    id: "cmd-" + delta,
    scope: "subtitle",
    label: "增量 +" + delta,
    summary: "value -> " + (model.value + delta),
    timestamp: delta,
    undo: () => {
      model.value -= delta;
      model.log.push("undo:" + delta);
    },
    redo: () => {
      model.value += delta;
      model.log.push("redo:" + delta);
    },
  });
  return { model, make };
}

async function runHistory(history) {
  await check("5-history", "push 超 100 步裁剪：只保留最新 100 条，cursor=100", () => {
    eq(history.HISTORY_LIMIT, 100);
    const stack = new history.HistoryStack();
    const { make } = counterCommands();
    for (let index = 1; index <= 105; index += 1) {
      stack.push(make(index));
    }
    const snapshot = stack.snapshot();
    eq(snapshot.entries.length, 100, "entries.length");
    eq(snapshot.index, 100, "index");
    eq(snapshot.entries[0].label, "增量 +6", "最旧保留的是第 6 条");
    eq(snapshot.entries[99].label, "增量 +105", "最新是第 105 条");
    eq(snapshot.canUndo, true);
    eq(snapshot.canRedo, false);
    return { detail: { kept: snapshot.entries.length } };
  });

  await check("5-history", "undo / redo 逐步移动且边界返回 false", async () => {
    const stack = new history.HistoryStack();
    const { model, make } = counterCommands();
    for (const delta of [1, 2, 3]) stack.push(make(delta));
    eq(model.value, 0, "push 不执行业务（命令已由业务先执行）");
    eq(stack.index, 3);
    eq(await stack.undo(), true);
    eq(model.value, -3, "undo 第三条");
    eq(await stack.undo(), true);
    eq(await stack.undo(), true);
    eq(model.value, -6);
    eq(stack.index, 0);
    eq(await stack.undo(), false, "栈底 undo 返回 false");
    eq(await stack.redo(), true);
    eq(model.value, -5, "redo 第一条");
    eq(await stack.redo(), true);
    eq(await stack.redo(), true);
    eq(stack.index, 3);
    eq(model.value, 0);
    eq(await stack.redo(), false, "栈顶 redo 返回 false");
    eq(model.log, ["undo:3", "undo:2", "undo:1", "redo:1", "redo:2", "redo:3"]);
    return true;
  });

  await check("5-history", "跨步 jumpTo 后状态严格一致（含越界夹紧与移动步数）", async () => {
    const stack = new history.HistoryStack();
    const { model, make } = counterCommands();
    for (const delta of [1, 2, 3, 4, 5]) stack.push(make(delta));
    model.value = 15; // 模拟业务已执行完五条命令后再入栈
    eq(model.value, 15);
    const entriesBefore = stack.snapshot().entries.map((entry) => entry.label);
    eq(await stack.jumpTo(0), 5, "jumpTo(0) 移动 5 步");
    eq(model.value, 0, "回到初始状态");
    eq(stack.index, 0);
    eq(stack.snapshot().entries.map((entry) => entry.label), entriesBefore, "跨步不删条目");
    eq(await stack.jumpTo(3), 3, "jumpTo(3) 前进 3 步");
    eq(model.value, 6, "前三条之和");
    eq(stack.index, 3);
    eq(await stack.jumpTo(1), 2, "jumpTo(1) 退回 2 步");
    eq(model.value, 1, "只剩第一条");
    eq(stack.index, 1);
    eq(await stack.jumpTo(99), 4, "越界目标夹紧到 5");
    eq(model.value, 15, "全做完");
    eq(stack.index, 5);
    eq(await stack.jumpTo(-3), 5, "负目标夹紧到 0");
    eq(model.value, 0);
    eq(stack.index, 0);
    return { detail: { finalIndex: stack.index } };
  });

  await check("5-history", "中途新 push 截断 redo 分支", async () => {
    const stack = new history.HistoryStack();
    const { make } = counterCommands();
    stack.push(make(1));
    stack.push(make(2));
    stack.push(make(3));
    eq(await stack.undo(), true);
    eq(stack.index, 2);
    eq(stack.canRedo, true, "撤销后应有 redo 分支");
    stack.push(make(9));
    const snapshot = stack.snapshot();
    eq(snapshot.entries.map((entry) => entry.label), ["增量 +1", "增量 +2", "增量 +9"], "旧 redo 分支被截断");
    eq(snapshot.index, 3);
    eq(snapshot.canRedo, false);
    eq(await stack.redo(), false, "被截断的旧分支不可重做");
    return true;
  });
}

/* ===================================================================== *
 * 6. 自动保存（2s 防抖 + 10s 上限）与崩溃恢复判定
 * ===================================================================== */
function createFakeClock() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let seq = 0;
  const timers = new Map();
  globalThis.setTimeout = (fn, delay = 0) => {
    const id = ++seq;
    timers.set(id, { at: now + Math.max(0, Number(delay) || 0), fn });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  return {
    get now() {
      return now;
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let chosen = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (!chosen || timer.at < chosen.timer.at || (timer.at === chosen.timer.at && id < chosen.id)) {
            chosen = { id, timer };
          }
        }
        if (!chosen) break;
        timers.delete(chosen.id);
        now = chosen.timer.at;
        chosen.timer.fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = target;
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      timers.clear();
    },
  };
}

async function runAutoSave(autoSave, draftRegistry, recoveryModal) {
  await check("6-autosave", "常量：2s 防抖、10s 上限", () => {
    eq(autoSave.AUTO_SAVE_DEBOUNCE_MS, 2000);
    eq(autoSave.AUTO_SAVE_MAX_MS, 10000);
    return true;
  });

  await check("6-autosave", "2s 防抖：1999ms 不写、2000ms 写一次；连续动作重置防抖窗", async () => {
    const clock = createFakeClock();
    try {
      const saves = [];
      const controller = new autoSave.AutoSaveController({
        collect: () => ({ dirty: true }),
        save: async (snapshot) => {
          saves.push({ at: clock.now, snapshot });
        },
      });
      controller.noteChange();
      await clock.advance(1999);
      eq(saves.length, 0, "1999ms 不应写盘");
      await clock.advance(1);
      eq(saves.length, 1, "2000ms 应写一次");
      eq(saves[0].at, 2000);
      eq(controller.isDirty, false, "写完后不再 dirty");
      controller.noteChange();
      await clock.advance(1500);
      controller.noteChange();
      await clock.advance(1999);
      eq(saves.length, 1, "第二次动作后 1999ms 仍不应写");
      await clock.advance(1);
      eq(saves.length, 2, "从最后一次动作起满 2s 才写");
      eq(saves[1].at, 5500);
      controller.dispose();
    } finally {
      clock.restore();
    }
    return true;
  });

  await check("6-autosave", "10s 上限：每 1.5s 动作一次时第 10s 必写，之后重新计时", async () => {
    const clock = createFakeClock();
    try {
      const saves = [];
      const controller = new autoSave.AutoSaveController({
        collect: () => ({ dirty: true }),
        save: async () => {
          saves.push(clock.now);
        },
      });
      controller.noteChange();
      for (let index = 0; index < 6; index += 1) {
        await clock.advance(1500);
        controller.noteChange();
      }
      await clock.advance(999);
      eq(saves.length, 0, "9.999s 时防抖窗还没到（连续动作一直在重置）");
      await clock.advance(1);
      eq(saves.length, 1, "第 10s 必须由最长定时写一次");
      eq(saves[0], 10000);
      eq(controller.isDirty, false);
      controller.noteChange();
      await clock.advance(2000);
      eq(saves.length, 2, "上限写完后下一次动作重新按 2s 防抖");
      eq(saves[1], 12000);
      controller.dispose();
    } finally {
      clock.restore();
    }
    return true;
  });

  await check("6-autosave", "flushNow 立即写、无脏不写", async () => {
    const clock = createFakeClock();
    try {
      const saves = [];
      const controller = new autoSave.AutoSaveController({
        collect: () => ({ dirty: true }),
        save: async () => {
          saves.push(clock.now);
        },
      });
      eq(await controller.flushNow(), false, "无脏时 flushNow 返回 false");
      controller.noteChange();
      eq(await controller.flushNow(), true, "flushNow 立即写");
      eq(saves.length, 1, "立即写一次");
      await clock.advance(10000);
      eq(saves.length, 1, "flushNow 后不应重复写");
      controller.dispose();
    } finally {
      clock.restore();
    }
    return true;
  });

  await check("6-autosave", "保存失败：保持 dirty、onError 被调用、下一防抖窗重试成功", async () => {
    const clock = createFakeClock();
    try {
      let attempts = 0;
      let errors = 0;
      const controller = new autoSave.AutoSaveController({
        collect: () => ({ dirty: true }),
        save: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("disk busy");
        },
        onError: () => {
          errors += 1;
        },
      });
      controller.noteChange();
      await clock.advance(2000);
      eq(attempts, 1, "第一次尝试");
      eq(errors, 1, "onError 被调用");
      eq(controller.isDirty, true, "失败后仍 dirty");
      await clock.advance(2000);
      eq(attempts, 2, "下一防抖窗重试");
      eq(controller.isDirty, false, "成功后清 dirty");
      controller.dispose();
    } finally {
      clock.restore();
    }
    return true;
  });

  await check("6-autosave", "parseClockText：-- 占位与空串为 null，时间码文本可解析", () => {
    eq(autoSave.parseClockText("--:--.---"), null);
    eq(autoSave.parseClockText(""), null);
    eq(autoSave.parseClockText(null), null);
    eq(autoSave.parseClockText("00:00:02:15"), 2.5);
    eq(autoSave.parseClockText("02:03.500"), 123.5);
    return true;
  });

  await check("6-autosave", "buildRecoverySnapshot：dirty=true 且带项目/阶段/草稿摘要/历史", () => {
    draftRegistry.resetDraftRegistryForTests();
    draftRegistry.publishSubtitleDraft("proj-A", 12);
    draftRegistry.publishClipDraft("proj-A", 3);
    const snapshot = autoSave.buildRecoverySnapshot({ projectId: "proj-A", projectTitle: "项目 A", stage: "subtitle" });
    eq(snapshot.schema_version, 1);
    eq(snapshot.dirty, true);
    eq(snapshot.project_id, "proj-A");
    eq(snapshot.project_title, "项目 A");
    eq(snapshot.stage, "subtitle");
    eq(snapshot.subtitle_draft.count, 12);
    eq(snapshot.clip_draft.count, 3);
    eq(snapshot.history.count, 0);
    eq(snapshot.history.index, 0);
    ok(typeof snapshot.saved_at === "string" && snapshot.saved_at.length > 0, "saved_at 应为 ISO 字符串");
    draftRegistry.publishSubtitleDraft("proj-B", 99);
    const otherProject = autoSave.buildRecoverySnapshot({ projectId: "proj-A" });
    eq(otherProject.subtitle_draft.count, 0, "其它项目的字幕草稿不得串入");
    eq(otherProject.clip_draft.count, 3, "当前项目剪辑草稿仍保留");
    draftRegistry.resetDraftRegistryForTests();
    return { detail: { subtitleDraft: snapshot.subtitle_draft, clipDraft: snapshot.clip_draft } };
  });

  await check("6-autosave", "崩溃恢复判定：dirty=true 且有快照才渲染恢复卡", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const snapshot = autoSave.buildRecoverySnapshot({ projectId: "proj-A", projectTitle: "项目 A", stage: "subtitle" });
    const render = (envelope) =>
      renderToStaticMarkup(
        React.createElement(recoveryModal.RecoveryModal, {
          envelope,
          busy: false,
          onRestore: () => undefined,
          onDiscard: () => undefined,
        }),
      );
    const dirtyHtml = render({ dirty: true, snapshot, saved_at: "2026-01-02T03:04:05.000Z" });
    ok(dirtyHtml.includes('data-testid="recovery-modal"'), "dirty=true 且 snapshot 存在时必须渲染恢复卡");
    ok(dirtyHtml.includes("项目：项目 A"), "恢复卡展示项目标题");
    ok(dirtyHtml.includes("字幕草稿：0 段"), "恢复卡展示字幕草稿计数");
    ok(dirtyHtml.includes('data-testid="recovery-restore"'), "提供一键恢复按钮");
    ok(dirtyHtml.includes('data-testid="recovery-discard"'), "提供丢弃草稿按钮");
    eq(render({ dirty: false, snapshot, saved_at: "2026-01-02T03:04:05.000Z" }), "", "dirty=false 不弹恢复卡");
    eq(render({ dirty: true, snapshot: null }), "", "dirty=true 但快照为空不弹恢复卡");
    return true;
  });
}

/* ===================================================================== *
 * 7. 导出队列错误码映射
 * ===================================================================== */
const HWENC_CODES = ["HWENC_OOM", "HWENC_DRIVER_UNSUPPORTED", "HWENC_SESSION_LIMIT", "HWENC_FAILED"];

async function runQueueMapping(queueMenu, exportPanel) {
  await check("7-queue", "toExportItem：error_code 映射为 errorCode，非法条目返回 null", () => {
    const item = exportPanel.toExportItem({
      id: "job-1",
      project_id: "p1",
      title: "导出 1",
      status: "failed",
      progress: 42.9,
      estimated_bytes: 1024,
      encoder: "h264_nvenc",
      error_code: "HWENC_SESSION_LIMIT",
      error_message: "hardware encoder session limit",
      output_path: "C:/out.mp4",
      force_software: false,
    });
    ok(item, "合法条目应返回对象");
    eq(item.errorCode, "HWENC_SESSION_LIMIT");
    eq(item.progress, 42);
    eq(item.status, "failed");
    eq(exportPanel.toExportItem(null), null);
    eq(exportPanel.toExportItem({ title: "缺 id" }), null);
    const disk = exportPanel.toExportItem({ id: "job-2", status: "failed", error_code: "DISK_FULL" });
    eq(disk.errorCode, "DISK_FULL");
    return true;
  });

  await check("7-queue", "canFallbackToSoftware：四个 HWENC_* 均为 true，DISK_FULL 与空值 false", () => {
    for (const code of HWENC_CODES) {
      eq(queueMenu.canFallbackToSoftware(code), true, code + " 应允许软解重试");
    }
    eq(queueMenu.SOFTWARE_FALLBACK_CODES.length, 4);
    eq(queueMenu.canFallbackToSoftware("DISK_FULL"), false, "DISK_FULL 软解救不了");
    eq(queueMenu.canFallbackToSoftware(undefined), false);
    eq(queueMenu.canFallbackToSoftware(""), false);
    eq(queueMenu.canFallbackToSoftware("VALIDATION"), false);
    return true;
  });

  await check("7-queue", "buildExportQueueMenu：HWENC_* 出现 queue.retrySoftware，DISK_FULL 不出现", () => {
    const deps = {
      onRetry: () => undefined,
      onRetrySoftware: () => undefined,
      onPause: () => undefined,
      onResume: () => undefined,
      onCancel: () => undefined,
      onResult: () => undefined,
    };
    for (const code of HWENC_CODES) {
      const menu = queueMenu.buildExportQueueMenu({ id: "q1", title: "t", status: "failed", errorCode: code }, deps);
      ok(menu.some((entry) => entry && entry.id === "queue.retrySoftware"), code + " 菜单应出现软解重试");
    }
    const diskMenu = queueMenu.buildExportQueueMenu({ id: "q2", title: "t", status: "failed", errorCode: "DISK_FULL" }, deps);
    ok(!diskMenu.some((entry) => entry && entry.id === "queue.retrySoftware"), "DISK_FULL 不得出现软解重试");
    ok(diskMenu.some((entry) => entry && entry.id === "queue.retry"), "普通重试仍保留");
    const okMenu = queueMenu.buildExportQueueMenu({ id: "q3", title: "t", status: "done" }, deps);
    ok(!okMenu.some((entry) => entry && entry.id === "queue.retrySoftware"), "非 HWENC 失败不出现软解重试");
    return true;
  });

  await check("7-queue", "queueStatusKey：状态枚举全部有 i18n 键，未知回落 done", () => {
    eq(exportPanel.queueStatusKey("running"), "jobs.status.running");
    eq(exportPanel.queueStatusKey("queued"), "jobs.status.queued");
    eq(exportPanel.queueStatusKey("failed"), "jobs.status.failed");
    eq(exportPanel.queueStatusKey("canceled"), "jobs.status.canceled");
    eq(exportPanel.queueStatusKey("paused"), "jobs.status.paused");
    eq(exportPanel.queueStatusKey("weird"), "jobs.status.done");
    return true;
  });
}

/* ===================================================================== *
 * 8. 字幕编辑历史（真实 store 命令，不是替身）
 * ===================================================================== */
function installHistoryWindowStub(initialSegments) {
  const calls = [];
  let current = initialSegments.map((row) => ({ ...row }));
  const previousWindow = Object.prototype.hasOwnProperty.call(globalThis, "window") ? globalThis.window : undefined;
  const previousCustomEvent = globalThis.CustomEvent;
  if (typeof globalThis.CustomEvent !== "function") {
    globalThis.CustomEvent = class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init && init.detail;
      }
    };
  }
  globalThis.window = {
    wbDesktop: {
      rpc: async (method, params) => {
        calls.push({ method, params: params === undefined ? null : params });
        if (method === "subtitle.get") return { segments: current.map((row) => ({ ...row })) };
        if (method === "subtitle.save") {
          current = Array.isArray(params && params.segments) ? params.segments.map((row) => ({ ...row })) : [];
          return { count: current.length };
        }
        if (method === "subtitle.op") {
          const ids = new Set((params && params.segment_ids) || []);
          current = current.filter((row) => !ids.has(String(row.id)));
          return { count: current.length };
        }
        return {};
      },
    },
    dispatchEvent: () => true,
  };
  return {
    calls,
    current: () => current.map((row) => ({ ...row })),
    restore: () => {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
      if (previousCustomEvent === undefined) delete globalThis.CustomEvent;
      else globalThis.CustomEvent = previousCustomEvent;
    },
  };
}

async function runSubtitleHistory(historyStore) {
  await check("8-subtitle-history", "createSubtitleSnapshotCommand：scope/label/summary 保留，undo/redo 真实写回 before/after", async () => {
    const before = [
      { id: "seg-1", start_ms: 0, end_ms: 1800, text: "第一段" },
      { id: "seg-2", start_ms: 1800, end_ms: 3600, text: "第二段" },
    ];
    const after = [...before, { id: "seg-3", start_ms: 3600, end_ms: 4400, text: "插入段" }];
    const stub = installHistoryWindowStub(after);
    try {
      const command = historyStore.createSubtitleSnapshotCommand({
        projectId: "p-subtitle",
        label: "插入字幕",
        summary: "2 段 → 3 段",
        before,
        after,
      });
      eq(command.scope, "subtitle", "scope");
      eq(command.label, "插入字幕", "label");
      eq(command.summary, "2 段 → 3 段", "summary");
      await command.undo();
      const undoCall = stub.calls[stub.calls.length - 1];
      eq(undoCall.method, "subtitle.save", "undo 走 subtitle.save");
      eq(undoCall.params.segments, before, "undo 写回 before 快照");
      await command.redo();
      const redoCall = stub.calls[stub.calls.length - 1];
      eq(redoCall.method, "subtitle.save", "redo 走 subtitle.save");
      eq(redoCall.params.segments, after, "redo 写回 after 快照");
      return { detail: { undo: undoCall.params.segments.length, redo: redoCall.params.segments.length } };
    } finally {
      stub.restore();
    }
  });

  await check("8-subtitle-history", "createSubtitleSnapshotCommand：before 为空快照走 subtitle.op delete 清空分支", async () => {
    const after = [{ id: "seg-1", start_ms: 0, end_ms: 1000, text: "唯一段" }];
    const stub = installHistoryWindowStub(after);
    try {
      const command = historyStore.createSubtitleSnapshotCommand({
        projectId: "p-subtitle",
        label: "删除字幕",
        summary: "1 段 → 0 段",
        before: [],
        after,
      });
      await command.undo();
      const methods = stub.calls.map((call) => call.method);
      ok(methods.includes("subtitle.get"), "空快照 undo 先读当前字幕");
      const deleteCall = stub.calls.find((call) => call.method === "subtitle.op");
      ok(deleteCall, "空快照 undo 必须走 subtitle.op delete");
      eq(deleteCall.params.op, "delete", "op=delete");
      eq(deleteCall.params.segment_ids, ["seg-1"], "按当前段 id 删除");
      eq(stub.current().length, 0, "stub 当前字幕被清空");
      await command.redo();
      const last = stub.calls[stub.calls.length - 1];
      eq(last.method, "subtitle.save", "空快照 redo 走 subtitle.save");
      eq(last.params.segments, after, "redo 恢复 after");
      return true;
    } finally {
      stub.restore();
    }
  });

  await check("8-subtitle-history", "push/undo/redo/jumpTo 与字幕 scope 的 label/summary 在真实 store 栈上一致", async () => {
    historyStore.resetHistoryForTests();
    const stub = installHistoryWindowStub([{ id: "seg-1", start_ms: 0, end_ms: 1000, text: "原段" }]);
    try {
      const first = historyStore.createSubtitleSnapshotCommand({
        projectId: "p-subtitle",
        label: "插入字幕",
        summary: "1 段 → 2 段",
        before: [{ id: "seg-1", start_ms: 0, end_ms: 1000, text: "原段" }],
        after: [{ id: "seg-1", start_ms: 0, end_ms: 1000, text: "原段" }, { id: "seg-2", start_ms: 1000, end_ms: 2000, text: "新增" }],
      });
      const second = historyStore.createSubtitleSnapshotCommand({
        projectId: "p-subtitle",
        label: "删除字幕",
        summary: "2 段 → 1 段",
        before: [{ id: "seg-1", start_ms: 0, end_ms: 1000, text: "原段" }, { id: "seg-2", start_ms: 1000, end_ms: 2000, text: "新增" }],
        after: [{ id: "seg-1", start_ms: 0, end_ms: 1000, text: "原段" }],
      });
      historyStore.pushHistoryCommand(first);
      historyStore.pushHistoryCommand(second);
      let state = historyStore.getHistoryState();
      eq(state.entries.length, 2, "push 后两条");
      eq(state.entries.map((entry) => entry.scope), ["subtitle", "subtitle"], "scope");
      eq(state.entries.map((entry) => entry.label), ["插入字幕", "删除字幕"], "label");
      eq(state.entries.map((entry) => entry.summary), ["1 段 → 2 段", "2 段 → 1 段"], "summary");
      eq(await historyStore.undoHistory(), true, "undo 成功");
      eq(historyStore.getHistoryState().index, 1, "undo 后 index=1");
      eq(await historyStore.redoHistory(), true, "redo 成功");
      eq(historyStore.getHistoryState().index, 2, "redo 后 index=2");
      eq(await historyStore.jumpHistoryTo(0), 2, "jumpTo(0) 前移两条");
      eq(historyStore.getHistoryState().index, 0, "jumpTo(0) 后 index=0");
      eq(await historyStore.jumpHistoryTo(2), 2, "jumpTo(2) 回两条");
      eq(historyStore.getHistoryState().index, 2, "jumpTo(2) 后 index=2");
      return { detail: { storeCalls: stub.calls.map((call) => call.method) } };
    } finally {
      historyStore.resetHistoryForTests();
      stub.restore();
    }
  });
}

async function runClipSlice(clipCommand) {
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const beforeSplit = {
    projectId: "p-clip",
    candidates: [{ id: "c1", startMs: 0, endMs: 8000, title: "M5 初始候选", kind: "highlight", status: "draft" }],
    selectedCandidateId: "c1",
  };
  const afterSplit = {
    projectId: "p-clip",
    candidates: [
      { id: "c1", startMs: 0, endMs: 4000, title: "M5 初始候选", kind: "highlight", status: "draft" },
      { id: "c2", startMs: 4000, endMs: 8000, title: "M5 初始候选·后段", kind: "highlight", status: "draft" },
    ],
    selectedCandidateId: "c2",
  };
  const beforeDelete = clone(afterSplit);
  const afterDelete = {
    projectId: "p-clip",
    candidates: [afterSplit.candidates[0]],
    selectedCandidateId: "c1",
  };

  await check("9-clip-slice", "候选快照可逆性：undo/redo 写回 before/after 的完整深拷贝", async () => {
    const applied = [];
    const mutableBefore = clone(beforeSplit);
    const command = clipCommand.createClipSliceCommand({
      before: mutableBefore,
      after: afterSplit,
      label: "在播放头分割片段",
      summary: "00:00.000 → 00:04.000",
      apply: (snapshot) => { applied.push(clone(snapshot)); },
    });
    eq(command.scope, "clip", "scope=clip");
    eq(command.label, "在播放头分割片段", "label");
    eq(command.summary, "00:00.000 → 00:04.000", "summary");
    mutableBefore.candidates[0].endMs = 9999;
    await command.undo();
    eq(applied[0].candidates[0].endMs, 8000, "undo 回到 before 深拷贝，不受外部 mutation 影响");
    await command.redo();
    eq(applied[1].candidates.map((candidate) => [candidate.id, candidate.startMs, candidate.endMs]), [["c1", 0, 4000], ["c2", 4000, 8000]], "redo 回到 after 深拷贝");
    return { detail: { applied: applied.length, beforeEnd: applied[0].candidates[0].endMs } };
  });

  await check("9-clip-slice", "分割后两段边界衔接：0-4 / 4-8 无缝且两个 candidate id 均在快照", async () => {
    const applied = [];
    const command = clipCommand.createClipSliceCommand({
      before: beforeSplit,
      after: afterSplit,
      label: "在播放头分割片段",
      apply: (snapshot) => { applied.push(clone(snapshot)); },
    });
    await command.redo();
    const candidates = applied[0].candidates;
    eq(candidates.length, 2, "分割后候选数");
    eq(candidates[0].startMs, 0, "前段 start");
    eq(candidates[0].endMs, 4000, "前段 end");
    eq(candidates[1].startMs, 4000, "后段 start 接前段 end");
    eq(candidates[1].endMs, 8000, "后段 end");
    eq(candidates.map((candidate) => candidate.id), ["c1", "c2"], "两个 candidate id");
    return { detail: { ranges: candidates.map((candidate) => [candidate.startMs, candidate.endMs]) } };
  });

  await check("9-clip-slice", "删除后还原：undo 恢复被删候选，redo 再删除且选中项复原", async () => {
    const applied = [];
    const command = clipCommand.createClipSliceCommand({
      before: beforeDelete,
      after: afterDelete,
      label: "删除切片",
      summary: "2 段 → 1 段",
      apply: (snapshot) => { applied.push(clone(snapshot)); },
    });
    await command.undo();
    eq(applied[0].candidates.map((candidate) => candidate.id), ["c1", "c2"], "undo 恢复被删候选");
    eq(applied[0].selectedCandidateId, "c2", "undo 恢复原选中项");
    await command.redo();
    eq(applied[1].candidates.map((candidate) => candidate.id), ["c1"], "redo 再删除");
    eq(applied[1].selectedCandidateId, "c1", "redo 选中项回到剩余候选");
    return { detail: { undoCount: applied[0].candidates.length, redoCount: applied[1].candidates.length } };
  });
}

/* ===================================================================== *
 * 汇总
 * ===================================================================== */
async function main() {
  console.log("[info] node " + process.version + " | desktop=" + desktop);

  let logic;
  try {
    const href = await bundleLogic();
    console.log("[bundle] " + href);
    logic = await import(href);
  } catch (error) {
    console.error("[fatal] 无法打包/加载 M5 纯逻辑模块：" + String(error && error.stack ? error.stack : error));
    process.exitCode = 2;
    return;
  }

  const { viewport, historyStack, historyStore, autoSave, draftRegistry, queueMenu, exportPanel, recoveryModal, clipCommand } = logic;
  if (!viewport || !historyStack || !historyStore || !autoSave || !queueMenu || !exportPanel || !recoveryModal || !clipCommand) {
    console.error("[fatal] 打包产物缺少必要命名空间: " + JSON.stringify(Object.keys(logic)));
    process.exitCode = 2;
    return;
  }

  await runViewportZoom(viewport);
  await runViewportPan(viewport);
  await runTimecode(viewport);
  await runShuttle(viewport);
  await runHistory(historyStack);
  await runAutoSave(autoSave, draftRegistry, recoveryModal);
  await runQueueMapping(queueMenu, exportPanel);
  await runSubtitleHistory(historyStore);
  await runClipSlice(clipCommand);

  uncovered.push("ExportQueuePanel 行内 HWENC_ 前缀两个按钮（改用 CPU 软解 / 后续全部降级）是组件内部逻辑（isHwencFailure 未导出），本文件覆盖其数据映射 toExportItem 与菜单级 canFallbackToSoftware/buildExportQueueMenu，真窗行内按钮由 e2e/m5/run.mjs D 组覆盖。");
  uncovered.push("Alt+滚轮 / Shift+Z / 时间码输入框的真实 DOM 事件与像素测量：由 e2e/m5/run.mjs A 组覆盖。");
  uncovered.push("历史面板点击跨步跳转的真实 DOM 交互与 UI 高亮：由 e2e/m5/run.mjs B 组覆盖。");
  uncovered.push("切片台右键 timeline.split 与真实历史回退/前进：由 e2e/m5/run.mjs B 组覆盖。");
  uncovered.push("崩溃恢复卡在真实 Electron 首屏的挂载与 workspace.recovery.clear 闭环：由 e2e/m5/run.mjs C 组覆盖。");
  uncovered.push("字幕右键插入 + Ctrl+Z/Ctrl+Shift+Z 真窗键盘链路：由 e2e/m5/run.mjs F7 组覆盖。");

  const failed = checks.filter((entry) => !entry.pass);
  console.log("");
  console.log("未覆盖（纯函数层覆盖不到，需真窗 E2E）：");
  for (const line of uncovered) console.log("  - " + line);
  console.log("");
  console.log("ok=" + (checks.length - failed.length) + " red=" + failed.length + " total=" + checks.length);
  for (const entry of failed) console.log("[red] " + entry.group + " :: " + entry.name + " :: " + JSON.stringify(entry.detail));
  console.log("[m5-unit] VERDICT " + (failed.length === 0 ? "PASS" : "FAIL"));

  // 清理打包产物（都在 e2e/m5 内；失败不改变判定）
  try {
    fs.rmSync(path.join(here, ".out"), { recursive: true, force: true });
  } catch (error) {
    console.log("[warn] 清理 .out 失败：" + String(error && error.message ? error.message : error));
  }

  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error("[fatal] " + String(error && error.stack ? error.stack : error));
  process.exitCode = 2;
});
