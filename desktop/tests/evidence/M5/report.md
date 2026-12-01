# M5 真窗 E2E 证据包

- 数据源：desktop/tests/evidence/M5/e2e-metrics.json
- generatedAt: 2026-12-01T20:16:26.659Z
- 耗时：31s
- 判定：PASS
- checks: 74 / failed: 0 / blocked: 0 / consoleErrors: 0
- 环境：Electron 45.5.0 / Node v24.16.0 / Python C:\Users\b1596\Desktop\视频内容总结\.venv\Scripts\python.exe
- 隔离目录：C:\Users\b1596\AppData\Local\Temp\wb-m5-e2e-Lbiui4
- 复现命令：cd desktop; node e2e/m5/run.mjs; python desktop/e2e/m5/gen_report.py

## 断言汇总

| 组 | 总数 | 通过 | 失败 |
|---|---:|---:|---:|
| 0 起窗 | 1 | 1 | 0 |
| C 崩溃恢复 | 7 | 7 | 0 |
| F7 字幕编辑历史 | 3 | 3 | 0 |
| A 时间轴（Proxy / 缩放 / 时间码 / 飞梭） | 9 | 9 | 0 |
| B 历史栈跨步 | 14 | 14 | 0 |
| D 导出队列（HWENC 软解 / 更换目录 / 重试） | 14 | 14 | 0 |
| E 底栏硬件与诊断弹层 | 4 | 4 | 0 |
| F 三皮肤双视口 | 18 | 18 | 0 |
| S 真实配置隔离 | 4 | 4 | 0 |

合计：74 项，失败 0，console error 0，BLOCKED 0，截图 9 张。

## 关键读数（全部来自 e2e-metrics.json 与磁盘 os.stat）

- enqueue job id：q_c009940b2f26
- enqueue queued：["q_c009940b2f26"]
- 四份配置 sha256 是否逐字一致：是（4/4）
- 截图条数：9；截图字节数合计（os.stat）：1283760

## 四份配置 sha256

| 配置 | before | after | 前后一致 |
|---|---|---|---|
| .bili-scribe/config.yaml | 619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441 | 619e28cfef528d0091cf1042932bcf201e30e08162cd35de46a22a76b37bc441 | 一致 |
| .bili-scribe/workbench.json | 0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8 | 0afac4091c905abccbb7b21a161a6d985f2dcc21e176cb8bdebeb8af6428fcb8 | 一致 |
| .video-workbench/config.yaml | 83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e | 83a76d0fa01804d991caae157b0a50091aa7ed7659cb113905d14d2161bb8b0e | 一致 |
| .video-workbench/workbench.json | f23cca3dd1ef1370e3061e6ea2afdf16693ef96fc3225da9befea4e012953501 | f23cca3dd1ef1370e3061e6ea2afdf16693ef96fc3225da9befea4e012953501 | 一致 |

## 截图（字节数用 os.stat 现读）

- docs/screenshots/desktop-pro-m5/m5-f7-subtitle-history-1280.png（1280x800，112886B）
- docs/screenshots/desktop-pro-m5/m5-d-change-output-1280.png（1280x800，148900B）
- docs/screenshots/desktop-pro-m5/m5-d-real-libx264-1280.png（1280x800，148900B）
- docs/screenshots/desktop-pro-m5/m5-F-studio-1280x800-workbench.png（1280x800，149654B）
- docs/screenshots/desktop-pro-m5/m5-F-studio-1100x720-workbench.png（1100x720，141076B）
- docs/screenshots/desktop-pro-m5/m5-F-ark-1280x800-workbench.png（1280x800，149567B）
- docs/screenshots/desktop-pro-m5/m5-F-ark-1100x720-workbench.png（1100x720，140878B）
- docs/screenshots/desktop-pro-m5/m5-F-exhibition-1280x800-workbench.png（1280x800，150267B）
- docs/screenshots/desktop-pro-m5/m5-F-exhibition-1100x720-workbench.png（1100x720，141632B）

## 一致性自检

本文件由 gen_report.py 从 e2e-metrics.json 生成；--check 模式只校验不写，任何行漂移返回非 0。
