# M1 真窗 E2E（qa-e2e-parity-implementer）

这是 M1 的真 Electron 窗口 E2E harness，不是产品源码。

## 运行

```powershell
cd <repo>/desktop/e2e
node m1/run.mjs
```

依赖：`desktop/e2e/node_modules/playwright-core`（仅用于 `chromium.connectOverCDP`）。脚本自行 spawn `desktop/node_modules/electron`，以随机 `--remote-debugging-port` 打开真实 Electron 窗口，连接 CDP 后驱动三皮肤 × 两视口、ThemeMenu 与 Select，截图到 `docs/screenshots/desktop-pro-m1/`，同时写 `desktop/tests/evidence/M1/e2e-metrics.json`。脚本不修改产品源码；E2E 使用隔离 temp 配置文件（`WB_CONFIG`），保留真实 APPDATA/LOCALAPPDATA。

## 输出

- `desktop/tests/evidence/M1/e2e-metrics.json`：每皮肤/视口的 token、对比度、滚动、重叠、字体证据。
- `docs/screenshots/desktop-pro-m1/*.png`：14 张截图。
- `desktop/tests/evidence/M1/e2e-run.log`：运行日志（若从 PowerShell 运行时另存）。

## 判读

脚本退出码：0 = `[e2e] VERDICT PASS`；2 = 任一皮肤失败。注意：M1 的 token 全量矩阵由 `e2e-metrics.json` 单独审计；本脚本的 `allSkinsPass` 只代表实际可见文字/布局/字体/console 断言，不代表 token 全矩阵全通过。
