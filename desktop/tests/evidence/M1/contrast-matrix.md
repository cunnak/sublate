# M1 对比度矩阵（token 全量 + Showcase 实际渲染）

生成源：`desktop/tests/evidence/M1/e2e-metrics.json`（token 修复后重跑；真 Electron 窗口 1280×800，Playwright `chromium.connectOverCDP`；页面为 `desktop/dist` 生产构建）。

## 1. Showcase 实际可见文字组合（每个文本节点独立计算有效背景）

| 皮肤 | 视口 | 可见文本节点 | 最小对比度 | 低于 4.5 的节点 | 结果 |
|---|---|---|---|---|---|
| studio | 1280×800 | 32 | 5.4 | 0 | PASS |
| studio | 1100×720 | 32 | 5.4 | 0 | PASS |
| ark | 1280×800 | 32 | 6.06 | 0 | PASS |
| ark | 1100×720 | 32 | 6.06 | 0 | PASS |
| exhibition | 1280×800 | 32 | 5.8 | 0 | PASS |
| exhibition | 1100×720 | 32 | 5.8 | 0 | PASS |

## 2. Token 全量矩阵（text / text-2 / muted / dim × bg / panel / panel-2 / panel-3）

全部 48 个组合均 ≥4.5:1（加粗无：无失败项）。

### studio

| 文字色 | --bg | --panel | --panel-2 | --panel-3 |
|---|---|---|---|---|
| --text | 15.19 | 13.98 | 12.67 | 11.20 |
| --text-2 | 10.19 | 9.38 | 8.50 | 7.51 |
| --muted | 6.47 | 5.95 | 5.40 | 4.77 |
| --dim | 6.32 | 5.81 | 5.27 | 4.66 |

### ark

| 文字色 | --bg | --panel | --panel-2 | --panel-3 |
|---|---|---|---|---|
| --text | 17.94 | 16.86 | 15.65 | 14.14 |
| --text-2 | 12.22 | 11.48 | 10.66 | 9.63 |
| --muted | 6.94 | 6.52 | 6.06 | 5.47 |
| --dim | 5.77 | 5.42 | 5.04 | 4.55 |

### exhibition

| 文字色 | --bg | --panel | --panel-2 | --panel-3 |
|---|---|---|---|---|
| --text | 16.82 | 18.04 | 16.08 | 14.68 |
| --text-2 | 10.87 | 11.66 | 10.39 | 9.48 |
| --muted | 6.07 | 6.51 | 5.80 | 5.30 |
| --dim | 5.30 | 5.68 | 5.06 | 4.62 |

## 3. system 深浅映射

| 检查 | 结果 | 差异键 |
|---|---|---|
| system + prefers-color-scheme: dark == studio | true | 无 |
| system + prefers-color-scheme: light == exhibition | true | 无 |

## 4. 布局与字体（真窗口）

| 皮肤 | 视口 | scrollWidth / clientWidth | 横向滚动 | 文字重叠对数 | Geist check | MiSans check | body font | Geist measure vs fallback |
|---|---|---|---|---|---|---|---|---|
| studio | 1280×800 | 1270 / 1270 | 无 | 0 | true | true | Geist, MiSans, "Microsoft YaHei UI", sans-serif | 123.47 vs 127.25（不同） |
| studio | 1100×720 | 1090 / 1090 | 无 | 0 | true | true | Geist, MiSans, "Microsoft YaHei UI", sans-serif | 123.47 vs 127.25（不同） |
| ark | 1280×800 | 1270 / 1270 | 无 | 0 | true | true | Geist, MiSans, "Microsoft YaHei UI", sans-serif | 123.47 vs 127.25（不同） |
| ark | 1100×720 | 1090 / 1090 | 无 | 0 | true | true | Geist, MiSans, "Microsoft YaHei UI", sans-serif | 123.47 vs 127.25（不同） |
| exhibition | 1280×800 | 1270 / 1270 | 无 | 0 | true | true | Geist, MiSans, "Microsoft YaHei UI", sans-serif | 123.47 vs 127.25（不同） |
| exhibition | 1100×720 | 1090 / 1090 | 无 | 0 | true | true | Geist, MiSans, "Microsoft YaHei UI", sans-serif | 123.47 vs 127.25（不同） |

token 修复值：studio `--muted #9A9AA1`、`--dim #9898A0`；ark `--dim #828D88`；exhibition `--dim #5F6965`；system 深/浅同步。对照 `docs/decisions-desktop-pro-redesign.md` D4.3 的 M1 对比度修订说明。

