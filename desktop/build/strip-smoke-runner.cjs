#!/usr/bin/env node
/**
 * smoke-runner 剥离的唯一入口（约束 B）。
 *
 * 背景：`electron/smoke-runner.ts` 只服务于 `npm run smoke` / `smoke:hold`。
 * 它被 tsc 编译进 `dist-electron/electron/main.js`，若不剥离就会被打进 app.asar，
 * 让发行包里出现开发期垃圾（门禁要求 asar 内 smoke-runner 零命中）。
 *
 * 历史：这段逻辑原本内联在 package.json 的 package:dir / package:nsis 里。
 * 现在抽成这一个文件，package:dir / package:nsis / package:release 三个脚本
 * 共用同一个入口 —— 不许再出现第二份拷贝。
 *
 * 契约（与内联版逐字一致，改这里就等于改三个脚本）：
 *   - 目标默认 dist-electron/electron/main.js，可用 argv[2] 覆盖；
 *   - 找不到 `const smoke_runner_1 = require("./smoke-runner");` 时
 *     打印 smoke-runner require not found 并 exit 1（不许静默通过）；
 *   - 只替换第一处，替换成 `const smoke_runner_1 = {};`。
 *
 * 用法：
 *   node build/strip-smoke-runner.cjs [path/to/main.js]
 */
"use strict";

const fs = require("fs");
const path = require("path");

const DEFAULT_MAIN = path.join("dist-electron", "electron", "main.js");
// 与 tsc 输出逐字对应，不要改成模板字面量以外的东西。
const NEEDLE =
  "const smoke_runner_1 = require(" + JSON.stringify("./smoke-runner") + ");";
const REPLACEMENT = "const smoke_runner_1 = {};";

const target = process.argv[2] || DEFAULT_MAIN;
const absolute = path.resolve(process.cwd(), target);

let source;
try {
  source = fs.readFileSync(absolute, "utf8");
} catch (error) {
  console.error("smoke-runner strip: cannot read " + target + ": " + error.message);
  process.exit(1);
}

if (!source.includes(NEEDLE)) {
  // 与历史内联脚本逐字一致：这行必须在，否则说明构建产物形状变了，直接失败。
  console.error("smoke-runner require not found");
  process.exit(1);
}

fs.writeFileSync(absolute, source.replace(NEEDLE, REPLACEMENT));
console.log("smoke-runner stripped: " + target);
